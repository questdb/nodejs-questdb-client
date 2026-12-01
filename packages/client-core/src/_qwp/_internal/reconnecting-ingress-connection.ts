import {
  decodeQwpFrame,
  decodeQwpIngressResponse,
  decodeQwpIngressSymbolDictionaryDelta,
  encodeQwpIngressSymbolDictionaryFrame,
  QWP_FLAG_DEFER_COMMIT,
  QWP_FLAG_DELTA_SYMBOL_DICTIONARY,
  QWP_FLAG_DURABLE_ACK_POLL,
  QWP_HEADER_SIZE,
  QWP_STATUS,
  QwpProtocolError,
  qwpVarintSize,
  utf8Length,
} from "../_core";
import {
  QWP_INITIAL_CONNECT_MODE,
  QWP_RECONNECT_EVENT_KIND,
  QWP_UPGRADE_ERROR_KIND,
  QwpConnectionCloseInfo,
  QwpDurableAckUnavailableError,
  QwpFailoverError,
  QwpHandshakeMetadata,
  QwpIngressReconnectOptions,
  QwpInitialConnectMode,
  QwpMemoryReplayAppendTimeoutError,
  QwpMemoryReplayBatchTooLargeError,
  QwpMemoryReplayFrameTooLargeError,
  QwpReconnectEvent,
  QwpReconnectExhaustedError,
  QwpReplayDictionaryError,
  QwpReplayDictionaryPersistenceError,
  QwpReplayRejectedError,
  QwpSendClosedError,
  QwpUnrecoverableReplayDictionaryError,
  QwpUpgradeError,
} from "../transport";
import { QwpOwnedByMismatchError } from "../owned-by";
import type {
  QwpBinaryConnection,
  QwpConnectionFactory,
  QwpIngressTransportMetrics,
} from "./binary-connection";
import { defersCommit, isDurableAckPoll } from "./frame-flags";
import type {
  QwpIngressReplayRecord,
  QwpIngressReplayReference,
  QwpIngressReplayStore,
} from "./replay-store";
import { redactQwpEndpointFields } from "./redact-endpoint";
import { QwpAsyncQueue } from "./async-queue";
import { monotonicNowMs } from "./monotonic-clock";
import {
  jitterReconnectDelayMs,
  validateQwpIngressReconnectBackoffs,
} from "./reconnect-backoff";
import { awaitReconnectDeadline } from "./reconnect-deadline";
import { createSweepFailureReporter } from "./sweep-events";
import { hasQwpFinalUpgradeVerdict } from "./upgrade-verdict";
import { QwpNotificationDispatcher } from "./notification-dispatcher";
import {
  createQwpDataLossSenderError,
  createQwpProtocolViolationSenderError,
  createQwpSenderError,
  defaultQwpSenderErrorHandler,
  qwpSenderErrorCategory,
  QWP_SENDER_ERROR_CATEGORY,
  type QwpSenderError,
} from "../sender-error";

/**
 * The ingress reconnect policy applied when a field is not configured.
 *
 * QwpIngressSession.connect() spreads this under the caller's options, and the
 * constructor below reads every field from the merged result, so the two layers
 * cannot disagree. They used to: the session default object was replaced
 * wholesale by any partial `reconnect`, and the constructor's own per-field
 * fallbacks then supplied a 30-second budget instead of the 5-minute
 * synchronous-startup policy the session promises.
 *
 * No field bounds a session that has connected: as in the Java, Rust and
 * Python clients, its reconnects retry until close() or a terminal error.
 */
export const QWP_DEFAULT_INGRESS_RECONNECT_OPTIONS: Readonly<
  Required<Omit<QwpIngressReconnectOptions, "onEvent">>
> = {
  reconnectInitialBackoffMs: 100,
  reconnectMaxBackoffMs: 5_000,
  /** Bounds a synchronous initial connect only. */
  reconnectMaxDurationMs: 300_000,
  maxFrameRejections: 4,
  poisonMinEscalationWindowMs: 5_000,
};

/**
 * Whether a reconnect policy makes the first connect synchronous and retrying
 * when no initial connect mode is given. Only the three settings that tune
 * retrying do: a policy that only observes events through onEvent, or only
 * sets the poison-frame limits, leaves the first connect a single attempt.
 *
 * This follows the Java client, which applies the rule to pooled senders as
 * well. The Rust and Python clients apply it to a standalone sender only;
 * their connection pools honour only an explicit mode.
 */
export function selectsQwpSyncInitialConnect(
  reconnect: QwpIngressReconnectOptions | false | null | undefined,
): boolean {
  return (
    !!reconnect &&
    (reconnect.reconnectMaxDurationMs !== undefined ||
      reconnect.reconnectInitialBackoffMs !== undefined ||
      reconnect.reconnectMaxBackoffMs !== undefined)
  );
}

/**
 * Rejects a startup mode outside QWP_INITIAL_CONNECT_MODE. Without this an
 * unknown value fell through every comparison against the three modes and ran
 * as a synchronous startup. `option` names the spelling the caller used.
 */
export function validateQwpInitialConnectMode(
  value: unknown,
  option = "initialConnectMode",
): void {
  if (
    value !== undefined &&
    value !== QWP_INITIAL_CONNECT_MODE.OFF &&
    value !== QWP_INITIAL_CONNECT_MODE.SYNC &&
    value !== QWP_INITIAL_CONNECT_MODE.ASYNC
  ) {
    throw new RangeError(`${option} must be 'off', 'sync', or 'async'`);
  }
}

const DEFAULT_CATCH_UP_CAP_GAP_MIN_ESCALATION_WINDOW_MS = 300_000;
const MAX_CATCH_UP_CAP_GAP_ATTEMPTS = 16;
/**
 * Bounds of an orphan's capability-gap episode: consecutive sweeps that found
 * only writable endpoints lacking a capability the slot's replay needs, a
 * durable ACK or a confirmed owner (see capabilityGapCause()). Both bounds
 * have to be reached before the slot is quarantined.
 */
const DEFAULT_ORPHAN_CAPABILITY_GAP_MAX_DURATION_MS = 300_000;
const MAX_ORPHAN_CAPABILITY_GAP_ATTEMPTS = 16;
const DEFAULT_MEMORY_REPLAY_MAX_BYTES = 128 * 1024 * 1024;
const DEFAULT_MEMORY_REPLAY_APPEND_DEADLINE_MS = 30_000;
/**
 * @internal What the memory replay queue charges each frame on top of its
 * payload, so that its byte cap bounds the memory a backlog of small frames
 * takes as well as a backlog of large ones.
 *
 * It stands for what a queued frame keeps in memory besides its payload
 * bytes: the payload's array objects, the replay record, the connection's
 * bookkeeping for the frame and, until the background drainer has sent it,
 * its step in the drain. On Node that is about 800 bytes for a frame not yet
 * sent and about 450 for one awaiting its ACK. The queue used to charge 64,
 * so an outage let one-row flushes fill about 1 GiB of heap before the
 * default 128 MiB cap applied any backpressure, and a process with a 512 MB
 * heap ran out of memory first.
 */
export const QWP_MEMORY_REPLAY_RECORD_OVERHEAD_BYTES = 1024;

/**
 * How long one connectLoop() keeps trying.
 *
 * - `single`: one sweep of the endpoints -- an initial connect in
 *   QWP_INITIAL_CONNECT_MODE.OFF.
 * - `deadline`: retries until reconnectMaxDurationMs elapses -- a synchronous
 *   initial connect. A zero budget makes one sweep, like `single`.
 * - `unbounded`: retries until close() or a terminal error -- an initial
 *   connect that runs in the background, and every reconnect after a
 *   connection was established.
 */
type ConnectAttemptPolicy = "single" | "deadline" | "unbounded";

export class QwpCatchUpCapGapError extends RangeError {
  constructor(
    readonly symbolId: number,
    readonly frameLength: number,
    readonly maxBatchSizeBytes: number,
    details?: {
      attempt: number;
      episodeMs: number;
      minEscalationWindowMs: number;
      exhausted: boolean;
    },
  ) {
    super(
      `symbol dictionary entry exceeds reconnect target batch cap [id=${symbolId}, frameLength=${frameLength}, max=${maxBatchSizeBytes}` +
        (details
          ? `, attempt=${details.attempt}/${MAX_CATCH_UP_CAP_GAP_ATTEMPTS}, episodeMs=${details.episodeMs}/${details.minEscalationWindowMs}]${
              details.exhausted
                ? "; the data must be resent after the cap is raised"
                : "; retrying because a larger-cap node may return"
            }`
          : "]"),
    );
    this.name = "QwpCatchUpCapGapError";
  }
}

/**
 * A recovered frame refused by the connected endpoint's own negotiated cap.
 *
 * Separated from the plain RangeError the same check throws for a frame above
 * this client's cap, because only this one is transient: the byte-identical
 * frame is accepted by a larger-cap node, so the endpoint has been
 * deprioritized and a further failover sweep can still place it. The message is
 * the one both cases have always reported, so the failure that finally escapes
 * still names the cap mismatch.
 */
class QwpEndpointReplayCapError extends RangeError {
  constructor(payloadLength: number, maxBatchSizeBytes: number) {
    super(
      `persisted QWP frame exceeds reconnect target batch cap [size=${payloadLength}, max=${maxBatchSizeBytes}]`,
    );
    this.name = "QwpEndpointReplayCapError";
  }
}

function orphanCapabilityGapMessage(
  attempts: number,
  episodeMs: number,
  cause: Error,
): string {
  return `QWP orphan replay capability gap persisted [attempts=${attempts}/${MAX_ORPHAN_CAPABILITY_GAP_ATTEMPTS}, episodeMs=${episodeMs}]; final sweep: ${cause.message}`;
}

export class QwpDurableAckPersistentFailureError extends Error {
  constructor(
    readonly attempts: number,
    readonly episodeMs: number,
    readonly cause: QwpDurableAckUnavailableError,
  ) {
    super(orphanCapabilityGapMessage(attempts, episodeMs, cause));
    this.name = "QwpDurableAckPersistentFailureError";
  }
}

/**
 * An orphan slot's capability-gap episode ran out on an endpoint set that
 * still did not confirm its sender's `ownedBy`. The orphan drainer quarantines
 * the slot, as it does for a durable ACK that stays unavailable: replaying it
 * anywhere else would auto-create tables without the owner.
 */
export class QwpOwnedByPersistentFailureError extends Error {
  constructor(
    readonly attempts: number,
    readonly episodeMs: number,
    readonly cause: QwpOwnedByMismatchError,
  ) {
    super(orphanCapabilityGapMessage(attempts, episodeMs, cause));
    this.name = "QwpOwnedByPersistentFailureError";
  }
}

/** A writable endpoint without a capability the session asked for. */
type QwpCapabilityGap = QwpDurableAckUnavailableError | QwpOwnedByMismatchError;

interface ReplayFrame extends Omit<QwpIngressReplayReference, "frameSequence"> {
  // Assigned inside send()'s serialized tail, immediately before the journal
  // append, so a frame that never reaches the store consumes no sequence.
  frameSequence: bigint;
  payload?: Uint8Array;
  readonly clientSequence?: bigint;
  ackDelivered: boolean;
  transmitted: boolean;
  durableTargets?: Map<string, bigint>;
  dictionaryCatchup?: boolean;
  /** A table-less durable-ACK poll; it carries no rows. */
  durableAckPoll?: boolean;
  /**
   * A newer poll superseded this one, so it left the replay queue while its
   * OK may still be due; see discardSupersededDurableAckPolls().
   */
  discarded?: boolean;
  /**
   * A poll sent straight to the socket, ahead of a publication waiting for
   * replay-queue capacity; see sendDurableAckPoll(). It never entered the
   * replay queue and has no frame sequence of its own: `frameSequence` is the
   * last frame published before it, the frame its cumulative OK covers. It is
   * always also `discarded`, which is how its OK is handled.
   */
  wireOnlyPoll?: boolean;
  /**
   * The frame carries QWP_FLAG_DEFER_COMMIT, so QuestDB deliberately withholds
   * its cumulative ACK until the transaction commits. Read from the frame
   * header rather than passed in, so it survives a journal round-trip and is
   * still known for frames recovered after a restart.
   */
  deferCommit?: boolean;
}

type LoadedReplayRecord = QwpIngressReplayReference & {
  readonly payload?: Uint8Array;
};

type LazyReplayStore = QwpIngressReplayStore &
  Required<Pick<QwpIngressReplayStore, "loadReferences" | "readPayload">>;

interface RecoveredDiscardTail {
  readonly startSequence: bigint;
  readonly tipSequence: bigint;
  readonly predecessorSequence?: bigint;
}

interface CapacityWaiter {
  resolve: () => void;
  reject: (error: Error) => void;
  // Assigned immediately after the waiter is built: the timeout callback
  // closes over the waiter, so the object has to exist first. Optional
  // rather than asserted, because between those two statements it genuinely
  // holds no timer, and clearTimeout() accepts undefined.
  timer?: ReturnType<typeof setTimeout>;
}

interface PreparedTransactionCloseBatch {
  readonly frames: readonly {
    readonly payloadLength: number;
    readonly deferCommit: boolean;
  }[];
  nextFrame: number;
}

class RetriableIngressNackError extends Error {
  constructor(
    readonly frameSequence: bigint,
    readonly status: number,
    readonly retryDelayMs: number,
    message?: string,
  ) {
    super(
      `QuestDB temporarily rejected QWP frame [frameSequence=${frameSequence}, status=0x${status.toString(16)}]${
        message ? `: ${message}` : ""
      }`,
    );
    this.name = "RetriableIngressNackError";
  }
}

class RetriableIngressConnectionError extends Error {
  readonly cause: unknown;

  constructor(
    readonly retryDelayMs: number,
    cause: unknown,
  ) {
    super(
      cause instanceof Error
        ? cause.message
        : `QWP ingress connection was lost: ${cause}`,
    );
    this.name = "RetriableIngressConnectionError";
    this.cause = cause;
  }
}

class QwpMemoryReplayStore implements QwpIngressReplayStore {
  private readonly records = new Map<bigint, Uint8Array>();
  private readonly symbols: string[] = [];
  private readonly capacityWaiters = new Set<CapacityWaiter>();
  private usedBytes = 0;
  private closing = false;
  private totalBackpressureStalls = 0;
  private totalAppendTimeouts = 0;
  /** Whether the most recently journalled frame left a transaction open. */
  private transactionOpen = false;
  /**
   * One preflighted logical batch that closes an already-open transaction.
   * QuestDB cannot ACK its retained prefix before this suffix is sent, so the
   * suffix is a bounded liveness exception to the normal memory target.
   */
  private preparedTransactionClose?: PreparedTransactionCloseBatch;

  constructor(
    readonly maxBytes = DEFAULT_MEMORY_REPLAY_MAX_BYTES,
    private readonly appendDeadlineMs = DEFAULT_MEMORY_REPLAY_APPEND_DEADLINE_MS,
  ) {}

  /** Whether an append, or a batch preflight, is waiting for capacity. */
  get hasWaitingAppends(): boolean {
    return this.capacityWaiters.size > 0;
  }

  get metrics() {
    return {
      maxBytes: this.maxBytes,
      usedBytes: this.usedBytes,
      waitingAppends: this.capacityWaiters.size,
      totalBackpressureStalls: this.totalBackpressureStalls,
      totalAppendTimeouts: this.totalAppendTimeouts,
    } as const;
  }

  async load(): Promise<readonly QwpIngressReplayRecord[]> {
    return Array.from(this.records, ([frameSequence, payload]) => ({
      frameSequence,
      payload: payload.slice(),
    }));
  }

  async append(record: QwpIngressReplayRecord): Promise<void> {
    if (this.closing) throw new QwpSendClosedError();
    if (this.records.has(record.frameSequence)) {
      throw new Error(
        `QWP memory replay sequence already exists [frameSequence=${record.frameSequence}]`,
      );
    }
    const requiredBytes =
      record.payload.byteLength + QWP_MEMORY_REPLAY_RECORD_OVERHEAD_BYTES;
    const deferCommit = defersCommit(record.payload);
    // A durable-ACK poll is a fixed-size control frame, and the durable
    // progress it asks for is what trims a queue full of frames awaiting
    // durability. Making it wait for that trimming could never succeed, so it
    // is admitted above the target like a transaction-closing frame. The
    // session keeps at most one poll that has not reached the socket, and the
    // connection discards each poll a newer one supersedes; see
    // discardSupersededDurableAckPolls().
    const durableAckPoll = isDurableAckPoll(record.payload);
    if (requiredBytes > this.maxBytes && !durableAckPoll) {
      throw new QwpMemoryReplayFrameTooLargeError(
        this.maxBytes,
        record.payload.byteLength,
        requiredBytes,
      );
    }
    const preparedCloseFrame = this.matchesPreparedTransactionClose(
      record.payload,
    );
    const changesTransaction = !durableAckPoll;
    const closesOpenTransaction =
      this.transactionOpen && changesTransaction && !deferCommit;
    if (
      this.usedBytes + requiredBytes > this.maxBytes &&
      !preparedCloseFrame &&
      !closesOpenTransaction &&
      !durableAckPoll
    ) {
      this.totalBackpressureStalls++;
      // Elapsed time, so a clock step cannot expire an append that has been
      // waiting for milliseconds -- nor extend one past its deadline.
      const deadline = monotonicNowMs() + this.appendDeadlineMs;
      while (this.usedBytes + requiredBytes > this.maxBytes) {
        const remainingMs = deadline - monotonicNowMs();
        if (remainingMs <= 0) {
          this.totalAppendTimeouts++;
          throw new QwpMemoryReplayAppendTimeoutError(
            this.maxBytes,
            this.usedBytes,
            requiredBytes,
            this.appendDeadlineMs,
          );
        }
        await this.waitForCapacity(remainingMs, requiredBytes);
        if (this.closing) throw new QwpSendClosedError();
      }
    }
    // send() already made the replay-owned payload copy. Sharing it between
    // the connection and this accounting store avoids doubling the backlog.
    this.records.set(record.frameSequence, record.payload);
    this.usedBytes += requiredBytes;
    if (changesTransaction) this.transactionOpen = deferCommit;
    if (preparedCloseFrame) {
      const prepared = this.preparedTransactionClose!;
      prepared.nextFrame++;
      if (prepared.nextFrame === prepared.frames.length) {
        this.preparedTransactionClose = undefined;
      }
    }
  }

  async prepareAppendBatch(payloads: readonly Uint8Array[]): Promise<void> {
    if (this.closing) throw new QwpSendClosedError();
    let requiredBytes = 0;
    for (const payload of payloads) {
      const recordBytes =
        payload.byteLength + QWP_MEMORY_REPLAY_RECORD_OVERHEAD_BYTES;
      if (recordBytes > this.maxBytes) {
        throw new QwpMemoryReplayFrameTooLargeError(
          this.maxBytes,
          payload.byteLength,
          recordBytes,
        );
      }
      requiredBytes += recordBytes;
    }
    if (requiredBytes > this.maxBytes) {
      throw new QwpMemoryReplayBatchTooLargeError(
        this.maxBytes,
        payloads.length,
        requiredBytes,
      );
    }
    if (this.usedBytes + requiredBytes <= this.maxBytes) return;

    // A deferred prefix receives no server ACK, so waiting for ACK-driven
    // trimming before its commit-bearing suffix is journalled can never make
    // progress. The batch itself is still limited to maxBytes above; allowing
    // it beside the retained prefix therefore caps the temporary liveness
    // usage at twice the configured target.
    if (
      this.transactionOpen &&
      payloads.length > 0 &&
      !isDurableAckPoll(payloads[payloads.length - 1]) &&
      !defersCommit(payloads[payloads.length - 1])
    ) {
      this.preparedTransactionClose = {
        frames: payloads.map((payload) => ({
          payloadLength: payload.byteLength,
          deferCommit: defersCommit(payload),
        })),
        nextFrame: 0,
      };
      return;
    }

    this.totalBackpressureStalls++;
    const deadline = monotonicNowMs() + this.appendDeadlineMs;
    while (this.usedBytes + requiredBytes > this.maxBytes) {
      const remainingMs = deadline - monotonicNowMs();
      if (remainingMs <= 0) {
        this.totalAppendTimeouts++;
        throw new QwpMemoryReplayAppendTimeoutError(
          this.maxBytes,
          this.usedBytes,
          requiredBytes,
          this.appendDeadlineMs,
        );
      }
      await this.waitForCapacity(remainingMs, requiredBytes);
      if (this.closing) throw new QwpSendClosedError();
    }
  }

  async acknowledgeThrough(frameSequence: bigint): Promise<void> {
    this.removeThrough(frameSequence);
  }

  async discardThrough(frameSequence: bigint): Promise<void> {
    this.removeThrough(frameSequence);
  }

  /**
   * Drops one record that a newer one superseded, wherever it sits in the
   * queue; see discardSupersededDurableAckPolls().
   */
  discard(frameSequence: bigint): void {
    const payload = this.records.get(frameSequence);
    if (!payload) return;
    this.usedBytes -=
      payload.byteLength + QWP_MEMORY_REPLAY_RECORD_OVERHEAD_BYTES;
    this.records.delete(frameSequence);
    this.releaseCapacityWaiters();
  }

  private removeThrough(frameSequence: bigint): void {
    for (const sequence of this.records.keys()) {
      if (sequence > frameSequence) break;
      const payload = this.records.get(sequence)!;
      this.usedBytes -=
        payload.byteLength + QWP_MEMORY_REPLAY_RECORD_OVERHEAD_BYTES;
      this.records.delete(sequence);
    }
    this.releaseCapacityWaiters();
  }

  async loadSymbolDictionary(): Promise<readonly string[]> {
    return this.symbols.slice();
  }

  async appendSymbolDictionary(
    startId: number,
    entries: readonly string[],
  ): Promise<void> {
    if (startId !== this.symbols.length) {
      throw new QwpReplayDictionaryError(
        `memory replay dictionary is not dense [expected=${this.symbols.length}, received=${startId}]`,
      );
    }
    this.symbols.push(...entries);
  }

  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    const error = new QwpSendClosedError();
    for (const waiter of this.capacityWaiters) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.capacityWaiters.clear();
    this.records.clear();
    this.symbols.length = 0;
    this.usedBytes = 0;
    this.transactionOpen = false;
    this.preparedTransactionClose = undefined;
  }

  private matchesPreparedTransactionClose(payload: Uint8Array): boolean {
    const prepared = this.preparedTransactionClose;
    if (!prepared) return false;
    const expected = prepared.frames[prepared.nextFrame];
    const matches =
      expected !== undefined &&
      expected.payloadLength === payload.byteLength &&
      expected.deferCommit === defersCommit(payload);
    if (!matches) this.preparedTransactionClose = undefined;
    return matches;
  }

  private waitForCapacity(
    timeoutMs: number,
    requiredBytes: number,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const waiter: CapacityWaiter = {
        resolve: () => {
          clearTimeout(waiter.timer);
          this.capacityWaiters.delete(waiter);
          resolve();
        },
        reject: (error: Error) => {
          clearTimeout(waiter.timer);
          this.capacityWaiters.delete(waiter);
          reject(error);
        },
        timer: undefined,
      };
      waiter.timer = setTimeout(() => {
        this.totalAppendTimeouts++;
        waiter.reject(
          new QwpMemoryReplayAppendTimeoutError(
            this.maxBytes,
            this.usedBytes,
            requiredBytes,
            this.appendDeadlineMs,
          ),
        );
      }, timeoutMs);
      this.capacityWaiters.add(waiter);
    });
  }

  private releaseCapacityWaiters(): void {
    for (const waiter of [...this.capacityWaiters]) waiter.resolve();
  }
}

/**
 * Reconnects an ingress wire and translates its per-connection ACK sequence
 * back to stable replay records. Replay is deliberately at-least-once: a frame
 * accepted by the server whose ACK was lost may be sent again.
 */
export class QwpReconnectingIngressConnection implements QwpBinaryConnection {
  private readonly messagesQueue = new QwpAsyncQueue<Uint8Array>();
  private readonly frames = new Map<bigint, ReplayFrame>();
  // Maintained alongside `frames` rather than summed on demand. This is
  // observability-only, but getIngressMetrics() sits on the flush path -- three
  // times per flush through publishedFrameSequence, plus once per published
  // frame through emitProgress -- so summing it made each flush O(backlog) and
  // an outage O(n^2): 13.4k flush/s at 8k pending frames fell to 0.7k at 70k.
  // payloadLength is readonly and every frame is inserted under a fresh
  // sequence, so the counter cannot drift from what the scan reported.
  private pendingReplayBytes = 0;
  private readonly durableWatermarks = new Map<string, bigint>();
  private readonly symbolDictionary: string[];
  private readonly store: QwpIngressReplayStore;
  private readonly lazyReplayStore?: LazyReplayStore;
  private readonly initialBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly reconnectMaxDurationMs: number;
  private readonly maxFrameRejections: number;
  private readonly poisonMinEscalationWindowMs: number;
  private readonly catchUpCapGapMinEscalationWindowMs: number;
  /**
   * The duration half of an orphan's capability-gap budget. Named for the
   * durable-ACK gap it first bounded, it bounds an unconfirmed owner too.
   */
  private readonly orphanDurableAckMismatchMaxDurationMs: number;
  private readonly localMaxBatchSizeBytes?: number;
  private readonly connectionDispatcher?: QwpNotificationDispatcher<QwpReconnectEvent>;
  private readonly errorDispatcher?: QwpNotificationDispatcher<QwpSenderError>;
  private readonly resolveClosed: (info: QwpConnectionCloseInfo) => void;
  private connection?: QwpBinaryConnection;
  private connectingCandidate?: QwpBinaryConnection;
  private connectAbort?: AbortController;
  private lastHandshake?: QwpHandshakeMetadata;
  private lastEndpoint?: string | URL;
  // Wire log for the current connection, indexed by wire sequence minus
  // wireFramesBase. Acknowledged frames are dropped and the base advances, so
  // the log stays proportional to what is still unacknowledged rather than to
  // everything ever sent on the connection.
  private wireFrames: ReplayFrame[] = [];
  private wireFramesBase = 0;
  private nextFrameSequence = 0n;
  private nextClientSequence = 0n;
  private publishedFrameSequence = -1n;
  /** See getRecoveredCommitFrameSequence(). Fixed once recovery has run. */
  private readonly recoveredCommitFrameSequence: bigint;
  /** Highest frame sequence the replay store has acknowledged. */
  private storeAcknowledgedFrameSequence = -1n;
  /**
   * The ACK watermark the owning session sees. It catches up with the store's
   * only once the response carrying the acknowledgement is queued for the
   * session, or, when no response will carry it, just before the session is
   * told directly. Publishing it as soon as the store had acknowledged let a
   * waiter -- or close() -- finish while the response was still in flight
   * here; close() then ended the message stream, and the response was lost
   * together with its onResponse and ACKNOWLEDGED notifications.
   */
  private acknowledgedFrameSequence = -1n;
  private acknowledgedFrameSequenceListener?: () => void;
  /** abandonedFrameRanges entries the session has already been woken for. */
  private notifiedAbandonedRanges = 0;
  /**
   * Frames published to the replay queue whose drain has not yet handed them
   * to the socket. With the in-memory store these are lost if the connection
   * closes, so a fast QwpSender.close() waits for them; see
   * waitForPendingSends().
   */
  private unsentFrames = 0;
  private highestOkFrameSequence = -1n;
  private poisonFrameSequence?: bigint;
  private poisonFirstStrikeMs = 0;
  private poisonStrikes = 0;
  /** Elapsed connection-outage time withheld from the escalation window. */
  private poisonOutageMs = 0;
  private poisonOutageStartedMs = 0;
  private catchUpCapGapAttempts = 0;
  private catchUpCapGapFirstMs = 0;
  private capabilityGapAttempts = 0;
  private capabilityGapFirstMs = 0;
  private progressAtLastExemptRecycle = -1n;
  private zeroProgressRecycles = 0;
  private recoveredDiscardTail?: RecoveredDiscardTail;
  private readonly abandonedFrameRanges: Array<{
    readonly fromFsn: bigint;
    readonly toFsn: bigint;
  }> = [];
  private generation = 0;
  private sendTail: Promise<void> = Promise.resolve();
  private drainTail: Promise<void> = Promise.resolve();
  private reconnectTask?: Promise<void>;
  private storeClosePromise?: Promise<void>;
  private terminalError?: Error;
  private cancelBackoff?: () => void;
  private closing = false;
  private closedSettled = false;
  private totalFramesSent = 0;
  private totalBytesSent = 0;
  private totalFramesReplayed = 0;
  private totalBytesReplayed = 0;
  private totalReconnectAttempts = 0;
  private totalReconnectsSucceeded = 0;
  private totalFailovers = 0;
  private totalReconnectErrors = 0;
  private totalServerNacks = 0;
  private hasEverConnected = false;
  private deltaSymbolDictionaryEnabled: boolean;
  readonly messages: AsyncIterable<Uint8Array> = this.messagesQueue;
  readonly closed: Promise<QwpConnectionCloseInfo>;
  readonly managesIngressSenderErrors = true;
  ping?: () => Promise<void>;

  private constructor(
    private readonly factory: QwpConnectionFactory,
    private readonly reconnectOptions: QwpIngressReconnectOptions,
    store: QwpIngressReplayStore,
    records: readonly LoadedReplayRecord[],
    symbolDictionary: readonly string[],
    recoveredDiscardTail: RecoveredDiscardTail | undefined,
    localMaxBatchSizeBytes?: number,
    private readonly backgroundStoreAndForward = false,
    private readonly orphanStoreAndForward = false,
    orphanDurableAckMismatchMaxDurationMs = DEFAULT_ORPHAN_CAPABILITY_GAP_MAX_DURATION_MS,
    catchUpCapGapMinEscalationWindowMs = DEFAULT_CATCH_UP_CAP_GAP_MIN_ESCALATION_WINDOW_MS,
    connectionListenerInboxCapacity = 64,
    errorInboxCapacity = 256,
    onSenderError?: (error: QwpSenderError) => void,
    /**
     * Whether the caller actually asked for durable progress. The handshake
     * flag alone is the server's answer, not the client's question, and only
     * the question decides which watermark this connection maintains.
     */
    private readonly durableAckTracked = true,
  ) {
    this.store = store;
    this.lazyReplayStore = isLazyReplayStore(store) ? store : undefined;
    this.symbolDictionary = [...symbolDictionary];
    this.deltaSymbolDictionaryEnabled =
      store.loadSymbolDictionary !== undefined &&
      store.appendSymbolDictionary !== undefined;
    this.recoveredDiscardTail = recoveredDiscardTail;
    this.localMaxBatchSizeBytes = localMaxBatchSizeBytes;
    const defaults = QWP_DEFAULT_INGRESS_RECONNECT_OPTIONS;
    this.initialBackoffMs =
      reconnectOptions.reconnectInitialBackoffMs ??
      defaults.reconnectInitialBackoffMs;
    this.maxBackoffMs =
      reconnectOptions.reconnectMaxBackoffMs ?? defaults.reconnectMaxBackoffMs;
    this.reconnectMaxDurationMs =
      reconnectOptions.reconnectMaxDurationMs ??
      defaults.reconnectMaxDurationMs;
    this.maxFrameRejections =
      reconnectOptions.maxFrameRejections ?? defaults.maxFrameRejections;
    // WRITE_ERROR and INTERNAL_ERROR are RETRIABLE by policy, so the only
    // thing separating "this frame is poison" from "the server cannot write
    // right now" is how long the rejection persists. The 5-second default
    // matches the Java, Rust and Python clients; a server whose transient
    // faults -- a concurrent DDL, a checkpoint, a briefly full volume --
    // outlast it needs a longer window.
    this.poisonMinEscalationWindowMs =
      reconnectOptions.poisonMinEscalationWindowMs ??
      defaults.poisonMinEscalationWindowMs;
    this.catchUpCapGapMinEscalationWindowMs =
      catchUpCapGapMinEscalationWindowMs;
    this.orphanDurableAckMismatchMaxDurationMs =
      orphanDurableAckMismatchMaxDurationMs;
    if (reconnectOptions.onEvent) {
      this.connectionDispatcher = new QwpNotificationDispatcher(
        reconnectOptions.onEvent,
        connectionListenerInboxCapacity,
      );
    }
    this.errorDispatcher = new QwpNotificationDispatcher(
      onSenderError ?? defaultQwpSenderErrorHandler,
      errorInboxCapacity,
    );
    validateReconnectPolicy(
      this.initialBackoffMs,
      this.maxBackoffMs,
      this.reconnectMaxDurationMs,
      this.maxFrameRejections,
      this.poisonMinEscalationWindowMs,
      this.catchUpCapGapMinEscalationWindowMs,
    );
    let resolveClosed!: (info: QwpConnectionCloseInfo) => void;
    this.closed = new Promise((resolve) => {
      resolveClosed = resolve;
    });
    this.resolveClosed = resolveClosed;

    let previous = -1n;
    for (const record of records) {
      if (record.frameSequence < 0n || record.frameSequence <= previous) {
        throw new Error(
          "QWP replay store records must have strictly increasing non-negative sequences",
        );
      }
      if (
        !Number.isSafeInteger(record.payloadLength) ||
        record.payloadLength < 0 ||
        (record.payload !== undefined &&
          record.payload.byteLength !== record.payloadLength)
      ) {
        throw new Error(
          `QWP replay store returned an invalid payload length [frameSequence=${record.frameSequence}, payloadLength=${record.payloadLength}]`,
        );
      }
      const frame: ReplayFrame = {
        frameSequence: record.frameSequence,
        payloadLength: record.payloadLength,
        payload: record.payload?.slice(),
        ackDelivered: true,
        transmitted: true,
      };
      this.trackFrame(frame);
      previous = frame.frameSequence;
    }
    if (records.length > 0) {
      this.acknowledgedFrameSequence = records[0].frameSequence - 1n;
      this.storeAcknowledgedFrameSequence = this.acknowledgedFrameSequence;
    }
    this.nextFrameSequence = previous + 1n;
    this.publishedFrameSequence = previous;
    // A recovered tail after the last commit is retired rather than
    // acknowledged, so the commit before it is the last frame an ACK covers.
    this.recoveredCommitFrameSequence = recoveredDiscardTail
      ? (recoveredDiscardTail.predecessorSequence ?? -1n)
      : previous;
  }

  static async connect(
    factory: QwpConnectionFactory,
    reconnectOptions: QwpIngressReconnectOptions,
    replayStore?: QwpIngressReplayStore,
    localMaxBatchSizeBytes?: number,
    memoryReplayMaxBytes = DEFAULT_MEMORY_REPLAY_MAX_BYTES,
    memoryReplayAppendDeadlineMs = DEFAULT_MEMORY_REPLAY_APPEND_DEADLINE_MS,
    backgroundStoreAndForward = false,
    initialConnectMode: QwpInitialConnectMode = backgroundStoreAndForward
      ? QWP_INITIAL_CONNECT_MODE.ASYNC
      : QWP_INITIAL_CONNECT_MODE.SYNC,
    orphanStoreAndForward = false,
    orphanDurableAckMismatchMaxDurationMs = DEFAULT_ORPHAN_CAPABILITY_GAP_MAX_DURATION_MS,
    catchUpCapGapMinEscalationWindowMs = DEFAULT_CATCH_UP_CAP_GAP_MIN_ESCALATION_WINDOW_MS,
    initialConnection?: Promise<QwpBinaryConnection>,
    connectionListenerInboxCapacity = 64,
    errorInboxCapacity = 256,
    onSenderError?: (error: QwpSenderError) => void,
    signal?: AbortSignal,
    durableAckTracked = true,
  ): Promise<QwpReconnectingIngressConnection> {
    const store: QwpIngressReplayStore =
      replayStore ??
      new QwpMemoryReplayStore(
        memoryReplayMaxBytes,
        memoryReplayAppendDeadlineMs,
      );
    let connection: QwpReconnectingIngressConnection | undefined;
    // close() aborts this while a connect is still negotiating. Without it the
    // caller returns from close() and this keeps going: a persistent store
    // takes its slot lock after the sender is gone and holds it for the rest
    // of the connect budget, and the abandoned session goes on to send frames
    // and even quarantine directories.
    const abortError = () =>
      signal?.reason ?? new Error("QWP connect was aborted");
    // The caller started `initialConnection` eagerly and nothing observes it
    // until connectLoop's first attempt awaits it, so every path that leaves
    // before that has to disown it here. Skipping this left the promise
    // floating: its rejection became an unhandled rejection -- which Node
    // turns into process exit by default -- fired *after* the caller had
    // already handled the rejection connect() itself returned, and a
    // connection it resolved anyway was leaked instead of closed.
    //
    // Deliberately not awaited. Attaching the handlers is what stops the
    // unhandled rejection, and it takes effect synchronously; waiting for the
    // attempt to settle would let a factory that ignores its signal turn an
    // abort into a hang -- the failure the store-and-forward slot-release
    // test exists to prevent. Nothing is left to sequence after it either:
    // the connection is disowned, so closing it is pure cleanup.
    const disownInitialConnection = (): void => {
      void initialConnection?.then(
        (opened) => opened.close().catch(() => undefined),
        () => undefined,
      );
    };
    if (signal?.aborted) {
      disownInitialConnection();
      throw abortError();
    }
    try {
      const lazyStore = isLazyReplayStore(store) ? store : undefined;
      const records: readonly LoadedReplayRecord[] = lazyStore
        ? await lazyStore.loadReferences()
        : (await store.load()).map((record) => ({
            ...record,
            payloadLength: record.payload.byteLength,
          }));
      const sortedRecords = [...records].sort((a, b) =>
        a.frameSequence < b.frameSequence
          ? -1
          : a.frameSequence > b.frameSequence
            ? 1
            : 0,
      );
      let persistedSymbolDictionary: readonly string[] = [];
      let persistedSymbolDictionaryFailure: unknown;
      if (store.loadSymbolDictionary) {
        try {
          persistedSymbolDictionary = await store.loadSymbolDictionary();
        } catch (error) {
          if (!store.replaceSymbolDictionary) throw error;
          persistedSymbolDictionaryFailure = error;
        }
      }
      const loadPayload = (record: LoadedReplayRecord) =>
        record.payload
          ? Promise.resolve(record.payload)
          : lazyStore!.readPayload(record.frameSequence);
      const recoveredDiscardTail = await analyzeRecoveredDiscardTail(
        sortedRecords,
        loadPayload,
      );
      const symbolDictionary = await recoverSymbolDictionary(
        sortedRecords,
        loadPayload,
        persistedSymbolDictionary,
        recoveredDiscardTail,
        store,
        persistedSymbolDictionaryFailure,
      );
      connection = new QwpReconnectingIngressConnection(
        factory,
        reconnectOptions,
        store,
        sortedRecords,
        symbolDictionary,
        recoveredDiscardTail,
        localMaxBatchSizeBytes,
        backgroundStoreAndForward,
        orphanStoreAndForward,
        orphanDurableAckMismatchMaxDurationMs,
        catchUpCapGapMinEscalationWindowMs,
        connectionListenerInboxCapacity,
        errorInboxCapacity,
        onSenderError,
        durableAckTracked,
      );
      // The store's lock is held from here on, so an abort has something to
      // release and must reach the connect that is about to run.
      if (signal?.aborted) throw abortError();
      const onAbort = () => {
        void connection?.close().catch(() => undefined);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        await connection.retireRecoveredDiscardTailIfReady();
        if (
          backgroundStoreAndForward &&
          initialConnectMode === QWP_INITIAL_CONNECT_MODE.ASYNC
        ) {
          connection.startBackgroundConnect();
        } else {
          await connection.connectLoopOrCatchUp(
            initialConnectMode,
            initialConnection,
            backgroundStoreAndForward,
            orphanStoreAndForward,
          );
        }
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
      if (signal?.aborted) throw abortError();
      return connection;
    } catch (error) {
      await connection?.close().catch(() => undefined);
      // Unconditional: an abort landing after the connection was constructed
      // -- the aborted() check below it, or the onAbort that closes it out
      // from under connectLoop -- leaves before attempt 1 awaits
      // initialConnection just as surely as a failure before it. Guarding
      // this on `!connection` is what let those two paths orphan it. The
      // connection above is already closed by the time this runs, so closing
      // a candidate it had adopted is a no-op rather than a double free.
      disownInitialConnection();
      if (!connection) {
        await store.close().catch(() => undefined);
      }
      throw error;
    }
  }

  /** The foreground connect, with Java's catch-up fallback around it. */
  private async connectLoopOrCatchUp(
    initialConnectMode: QwpInitialConnectMode,
    initialConnection: Promise<QwpBinaryConnection> | undefined,
    backgroundStoreAndForward: boolean,
    orphanStoreAndForward: boolean,
  ): Promise<void> {
    try {
      await this.connectLoop(
        undefined,
        false,
        initialConnectMode === QWP_INITIAL_CONNECT_MODE.OFF
          ? "single"
          : "deadline",
        initialConnection,
      );
    } catch (error) {
      if (
        backgroundStoreAndForward &&
        !orphanStoreAndForward &&
        error instanceof QwpCatchUpCapGapError
      ) {
        // Java returns the foreground sender once the wire has connected,
        // then moves recovered-dictionary catch-up to its unbounded I/O
        // loop. Do the same instead of making OFF/SYNC construction wait
        // forever for a larger-cap node.
        this.startBackgroundConnect();
      } else {
        throw error;
      }
    }
  }

  get handshake(): QwpHandshakeMetadata {
    if (!this.lastHandshake) {
      if (this.backgroundStoreAndForward) return { qwpVersion: 1 };
      throw new Error("QWP connection is not established");
    }
    return this.lastHandshake;
  }

  get endpoint(): string | URL | undefined {
    return this.lastEndpoint;
  }

  get ingressSymbolDictionary(): readonly string[] {
    return this.symbolDictionary.slice();
  }

  get ingressDeltaSymbolDictionaryEnabled(): boolean {
    return this.deltaSymbolDictionaryEnabled;
  }

  /**
   * The published watermark on its own, without building a metrics snapshot.
   *
   * Callers on the flush path want this one field; going through
   * getIngressMetrics() for it froze a 25-field object per read.
   */
  getPublishedFrameSequence(): bigint {
    return this.publishedFrameSequence;
  }

  /**
   * The last frame recovered from the replay store that a server ACK will
   * cover, or -1n. Recovered frames count as published, but a deferred tail
   * that recovery retires is never acknowledged.
   */
  getRecoveredCommitFrameSequence(): bigint {
    return this.recoveredCommitFrameSequence;
  }

  getIngressMetrics(): QwpIngressTransportMetrics {
    const pendingReplayBytes = this.pendingReplayBytes;
    const memoryMetrics =
      this.store instanceof QwpMemoryReplayStore
        ? this.store.metrics
        : undefined;
    return Object.freeze({
      publishedFrameSequence: this.publishedFrameSequence,
      acknowledgedFrameSequence: this.acknowledgedFrameSequence,
      abandonedFrameRanges: Object.freeze(
        this.abandonedFrameRanges.map((range) => Object.freeze({ ...range })),
      ),
      pendingReplayFrames: this.frames.size,
      pendingReplayBytes,
      memoryReplayMaxBytes: memoryMetrics?.maxBytes,
      memoryReplayUsedBytes: memoryMetrics?.usedBytes,
      waitingMemoryReplayAppends: memoryMetrics?.waitingAppends ?? 0,
      totalMemoryReplayBackpressureStalls:
        memoryMetrics?.totalBackpressureStalls ?? 0,
      totalMemoryReplayAppendTimeouts: memoryMetrics?.totalAppendTimeouts ?? 0,
      totalFramesSent: this.totalFramesSent,
      totalBytesSent: this.totalBytesSent,
      totalFramesReplayed: this.totalFramesReplayed,
      totalBytesReplayed: this.totalBytesReplayed,
      totalReconnectAttempts: this.totalReconnectAttempts,
      totalReconnectsSucceeded: this.totalReconnectsSucceeded,
      totalFailovers: this.totalFailovers,
      totalReconnectErrors: this.totalReconnectErrors,
      totalServerNacks: this.totalServerNacks,
      deliveredConnectionNotifications:
        this.connectionDispatcher?.metrics.delivered ?? 0,
      droppedConnectionNotifications:
        this.connectionDispatcher?.metrics.dropped ?? 0,
      deliveredErrorNotifications: this.errorDispatcher?.metrics.delivered ?? 0,
      droppedErrorNotifications: this.errorDispatcher?.metrics.dropped ?? 0,
    });
  }

  /** @internal Notifies the owning session even when a replayed OK is hidden. */
  setAcknowledgedFrameSequenceListener(listener: () => void): void {
    this.acknowledgedFrameSequenceListener = listener;
  }

  getIngressFrameSequence(clientSequence: bigint): bigint | undefined {
    for (const frame of this.frames.values()) {
      if (frame.clientSequence === clientSequence) return frame.frameSequence;
    }
    return undefined;
  }

  skipIngressClientSequence(): void {
    // Only the client sequence is reserved. The skipped frame never reaches
    // the journal, so consuming a frame sequence here would leave a hole that
    // makes every later append non-contiguous.
    this.nextClientSequence++;
  }

  prepareIngressBatch(payloads: readonly Uint8Array[]): Promise<void> {
    if (payloads.length < 2 || !this.store.prepareAppendBatch) {
      return Promise.resolve();
    }
    const preparing = this.sendTail.then(async () => {
      this.throwIfUnavailable();
      // Dictionary blocks consume the same journal budget. Persist them before
      // checking frame capacity; send() will see the overlap and make no second
      // sidecar append when the prepared frames are published.
      for (const payload of payloads) {
        const delta = readSymbolDictionaryDelta(payload);
        if (delta) await this.persistSymbolDictionaryDelta(delta);
      }
      await this.store.prepareAppendBatch!(payloads);
    });
    this.sendTail = preparing.catch(() => undefined);
    return preparing;
  }

  send(payload: Uint8Array): Promise<void> {
    if (this.terminalError) return Promise.reject(this.terminalError);
    if (this.closing) return Promise.reject(new QwpSendClosedError());
    const frame: ReplayFrame = {
      // Placeholder; the real sequence is allocated in the tail below, once
      // the journal has accepted the frame.
      frameSequence: -1n,
      clientSequence: this.nextClientSequence++,
      payload: payload.slice(),
      payloadLength: payload.byteLength,
      ackDelivered: false,
      transmitted: false,
      deferCommit: defersCommit(payload),
      durableAckPoll: isDurableAckPoll(payload),
    };
    const publishing = this.sendTail.then(async () => {
      this.throwIfUnavailable();
      const delta = readSymbolDictionaryDelta(frame.payload!);
      if (delta) {
        if (!this.deltaSymbolDictionaryEnabled) {
          throw new QwpReplayDictionaryError(
            "QWP delta symbol dictionaries are disabled because replay dictionary persistence is unavailable; encode symbols with full inline dictionaries",
          );
        }
        await this.persistSymbolDictionaryDelta(delta);
      }
      // Sends are serialized on sendTail, so allocating here rather than at
      // call time keeps frame sequences dense and in append order. A rejected
      // append -- an exhausted journal, a missed append deadline -- must not
      // consume one: the store enforces contiguity, so a hole would make every
      // later append fail until the journal drained completely.
      const frameSequence = this.nextFrameSequence;
      await this.store.append({
        frameSequence,
        payload: frame.payload!,
      });
      this.nextFrameSequence = frameSequence + 1n;
      frame.frameSequence = frameSequence;
      this.trackFrame(frame);
      this.publishedFrameSequence = frame.frameSequence;
      if (frame.durableAckPoll) this.discardSupersededDurableAckPolls(frame);
      if (
        this.backgroundStoreAndForward ||
        this.store instanceof QwpMemoryReplayStore
      ) {
        if (this.lazyReplayStore) frame.payload = undefined;
        // Local publication is the completion boundary for RAM replay too.
        // The serialized drain continues independently during reconnects.
        this.enqueueDrain(frame);
        return;
      }
      try {
        await this.transmit(frame);
      } catch (error) {
        this.failTerminal(error);
        throw error;
      }
    });
    this.sendTail = publishing.catch(() => undefined);
    return publishing;
  }

  private enqueueDrain(frame: ReplayFrame): void {
    this.unsentFrames++;
    const draining = this.drainTail.then(async () => {
      if (this.closing) return;
      await this.transmit(frame);
      this.unsentFrames--;
    });
    this.drainTail = draining.catch((error: unknown) => {
      if (!this.closing) this.failTerminal(error);
    });
  }

  /**
   * @internal Whether a frame published to the replay queue is still waiting
   * for its background drain to hand it to the socket: during an outage, or
   * while a backlog drains.
   */
  get hasUnsentFrames(): boolean {
    return this.unsentFrames > 0;
  }

  /**
   * @internal Whether a frame the server has acknowledged still waits for its
   * durable ACK. The owning session tracks only the targets of the OKs it is
   * handed, and an OK covering only recovered frames is not handed to it.
   */
  get hasPendingDurableTargets(): boolean {
    for (const frame of this.frames.values()) {
      if (frame.durableTargets) return true;
      // Only an acknowledged frame carries targets.
      if (frame.frameSequence >= this.highestOkFrameSequence) return false;
    }
    return false;
  }

  /**
   * @internal Whether a publication is waiting for the in-memory replay queue
   * to make room for it. It holds the publication queue meanwhile, so nothing
   * published after it reaches the socket until it gets that room or its
   * append deadline expires.
   */
  get publicationAwaitsCapacity(): boolean {
    return (
      this.store instanceof QwpMemoryReplayStore && this.store.hasWaitingAppends
    );
  }

  /**
   * @internal Sends a durable-ACK poll straight to the socket, ahead of a
   * publication waiting for replay-queue capacity.
   *
   * When the queue is full of frames awaiting their durable upload, only
   * durable progress can free the room that publication waits for, and
   * QuestDB reports durable progress only in reply to inbound traffic. A poll
   * published through the queue waited behind the publication, so it reached
   * the server only after the publication had waited out its append deadline
   * and failed, against a server that had durable progress to report.
   *
   * Like Node's WebSocket PING, this poll stays out of the replay queue. It
   * takes no frame or client sequence -- the waiting publication has already
   * claimed the next frame sequence -- and is not replayed after a reconnect;
   * the next keepalive tick polls again. It does take a wire sequence, so the
   * wire log records it, as a discarded poll whose OK covers the frames
   * published before it.
   */
  async sendDurableAckPoll(payload: Uint8Array): Promise<void> {
    let connection: QwpBinaryConnection;
    try {
      connection = await this.requireConnection();
    } catch (error) {
      // A closing connection has nothing left to poll for.
      if (this.closing) return;
      throw error;
    }
    // Re-checked after the wait: a reconnect can have replaced the connection,
    // and frames still waiting for the drain reach the server first and draw
    // the durable progress themselves.
    if (
      this.closing ||
      this.connection !== connection ||
      this.unsentFrames > 0
    ) {
      return;
    }
    const poll: ReplayFrame = {
      frameSequence: this.publishedFrameSequence,
      payloadLength: payload.byteLength,
      ackDelivered: true,
      transmitted: true,
      deferCommit: false,
      durableAckPoll: true,
      discarded: true,
      wireOnlyPoll: true,
    };
    this.wireFrames.push(poll);
    try {
      await this.sendPhysical(connection, payload, false);
    } catch (error) {
      try {
        await this.requestReconnect(error, connection);
      } catch (reconnectError) {
        if (!this.closing) throw reconnectError;
      }
    }
  }

  /**
   * @internal Waits until every frame published to the in-memory replay queue
   * has been handed to the socket -- not for its ACK. A persistent journal
   * keeps unsent frames, so this resolves at once for one.
   *
   * Rejects with the transport's failure only when frames remain that it can
   * no longer send. A failure with nothing left to send was already reported
   * where it happened; rethrowing it here made a fast close() reject after
   * every frame had been sent and acknowledged.
   */
  async waitForPendingSends(): Promise<void> {
    if (!(this.store instanceof QwpMemoryReplayStore)) return;
    // A publication racing this call extends drainTail, so wait for the tail
    // that is current once the previous one settles. Comparing identities
    // stops the loop should the counter and the tail ever disagree.
    let awaited: Promise<void> | undefined;
    while (
      this.unsentFrames > 0 &&
      !this.terminalError &&
      !this.closing &&
      awaited !== this.drainTail
    ) {
      awaited = this.drainTail;
      await awaited;
    }
    if (this.unsentFrames > 0) this.throwIfUnavailable();
  }

  private startBackgroundConnect(): void {
    const connecting = this.connectLoop(undefined, false, "unbounded");
    this.reconnectTask = connecting;
    void connecting
      .catch((error: unknown) => {
        if (!this.closing) this.failTerminal(error);
      })
      .finally(() => {
        if (this.reconnectTask === connecting) this.reconnectTask = undefined;
      });
  }

  async close(code = 1000, reason = ""): Promise<void> {
    if (this.closing) {
      await this.closed;
      return;
    }
    this.closing = true;
    this.cancelBackoff?.();
    this.messagesQueue.end();
    const connection = this.connection;
    const reconnectTask = this.reconnectTask;
    // Tears down a connect that is still negotiating. Without this the socket
    // and its deadline outlive close(), keeping the event loop open for up to
    // connectTimeoutMs/authTimeoutMs after close() has already resolved.
    this.connectAbort?.abort();
    const connectingCandidate = this.connectingCandidate;
    this.connection = undefined;
    this.connectingCandidate = undefined;
    let closeInfo: QwpConnectionCloseInfo = {
      code,
      reason,
      wasClean: code === 1000,
    };
    if (connection) {
      try {
        await connection.close(code, reason);
        closeInfo = await connection.closed;
      } catch {
        // The persistent store still has to close after a transport close race.
      }
    }
    if (connectingCandidate && connectingCandidate !== connection) {
      await connectingCandidate.close(code, reason).catch(() => undefined);
    }
    // A factory may legally ignore the optional AbortSignal. Join the active
    // reconnect so connectLoop() closes any candidate it returns late before
    // this close operation advertises completion.
    if (reconnectTask) await reconnectTask.catch(() => undefined);
    try {
      await this.closeStore();
    } finally {
      this.releaseMemoryReplayReferences();
      await Promise.all([
        this.connectionDispatcher?.close(),
        this.errorDispatcher?.close(),
      ]);
      this.settleClosed(closeInfo);
    }
  }

  private async connectLoop(
    initialCause: unknown,
    reconnecting: boolean,
    attemptPolicy: ConnectAttemptPolicy,
    initialConnection?: Promise<QwpBinaryConnection>,
  ): Promise<void> {
    // Monotonic for the same reason recordPoisonStrike() is: a clock step
    // must not exhaust a startup budget that has not actually elapsed.
    const outageStarted = monotonicNowMs();
    // A zero startup budget allows one sweep and no retries, as in the Rust and
    // Python clients. It sets no deadline: one that had already passed would
    // cut that sweep short before it could connect even to a healthy server.
    const singleSweep =
      attemptPolicy === "single" ||
      (attemptPolicy === "deadline" && this.reconnectMaxDurationMs === 0);
    const reconnectDeadlineMs =
      attemptPolicy === "deadline" && this.reconnectMaxDurationMs > 0
        ? outageStarted + this.reconnectMaxDurationMs
        : undefined;
    const previousEndpoint = this.lastEndpoint;
    let attempt = 0;
    let backoffMs = this.initialBackoffMs;
    let lastError = initialCause;
    let primaryUnavailableAttempts = 0;
    // Endpoints whose own batch cap refused the recovered frame in this loop.
    // Bounds the extra sweeps granted below to one per endpoint.
    const endpointCapRejections = new Set<string>();
    if (reconnecting) {
      this.emitEvent({
        kind: QWP_RECONNECT_EVENT_KIND.DISCONNECTED,
        attempt: 0,
        previousEndpoint,
        cause: initialCause,
      });
    }

    const initialRetryDelayMs = reconnectDelayMs(initialCause);
    if (initialRetryDelayMs > 0) {
      await this.waitForBackoffWithinDeadline(
        jitterReconnectDelayMs(initialRetryDelayMs),
        reconnectDeadlineMs,
        attempt,
      );
    } else if (reconnecting && backoffMs > 0) {
      await this.waitForBackoffWithinDeadline(
        jitterReconnectDelayMs(backoffMs),
        reconnectDeadlineMs,
        attempt,
      );
      backoffMs = Math.min(Math.max(backoffMs * 2, 1), this.maxBackoffMs);
    }

    try {
      while (!this.closing) {
        if (attempt > 0) {
          // The wait runs on every retry, including a zero backoff. It is the
          // loop's only macrotask, and a factory that rejects without an I/O
          // turn -- a caller-supplied webSocketFactory, or a browser WebSocket
          // constructor that throws SecurityError on mixed content -- otherwise
          // left the loop spinning in microtasks with reconnectInitialBackoffMs
          // 0, which starves timers, I/O and close() for as long as connecting
          // fails.
          // A zero delay still means "retry immediately"; it just yields first.
          await this.waitForBackoffWithinDeadline(
            backoffMs > 0 ? jitterReconnectDelayMs(backoffMs) : 0,
            reconnectDeadlineMs,
            attempt,
          );
          if (backoffMs > 0) {
            backoffMs = Math.min(Math.max(backoffMs * 2, 1), this.maxBackoffMs);
          }
        }
        this.throwIfUnavailable();
        attempt++;
        if (reconnecting) this.totalReconnectAttempts++;
        const sweep = createSweepFailureReporter(
          (event) => this.emitEvent(event),
          attempt,
          previousEndpoint,
          () => this.closing,
        );
        let candidate: QwpBinaryConnection | undefined;
        try {
          if (attempt === 1 && initialConnection) {
            candidate = await awaitReconnectDeadline(
              initialConnection,
              reconnectDeadlineMs,
              attempt,
              () => undefined,
              (opened) => void opened.close().catch(() => undefined),
            );
          } else {
            const abort = new AbortController();
            this.connectAbort = abort;
            try {
              candidate = await awaitReconnectDeadline(
                this.factory(abort.signal, sweep.onEndpointFailure),
                reconnectDeadlineMs,
                attempt,
                () => abort.abort(),
                (opened) => void opened.close().catch(() => undefined),
              );
            } finally {
              if (this.connectAbort === abort) this.connectAbort = undefined;
            }
          }
          this.hasEverConnected = true;
          this.connectingCandidate = candidate;
          if (this.closing) {
            await candidate.close().catch(() => undefined);
            throw new QwpSendClosedError();
          }
          const replayed = await awaitReconnectDeadline(
            this.replayInto(candidate),
            reconnectDeadlineMs,
            attempt,
            () => void candidate?.close().catch(() => undefined),
          );
          if (this.closing) throw new QwpSendClosedError();
          this.install(candidate, replayed);
          // The server is reachable again, so the escalation window resumes.
          this.endPoisonOutage();
          this.resetCatchUpCapGapEpisode();
          this.resetCapabilityGapEpisode();
          this.connectingCandidate = undefined;
          if (reconnecting) {
            this.totalReconnectsSucceeded++;
            const failedOver =
              previousEndpoint !== undefined &&
              String(previousEndpoint) !== String(candidate.endpoint);
            if (failedOver) this.totalFailovers++;
            this.emitEvent({
              kind: failedOver
                ? QWP_RECONNECT_EVENT_KIND.FAILED_OVER
                : QWP_RECONNECT_EVENT_KIND.RECONNECTED,
              attempt,
              endpoint: candidate.endpoint,
              previousEndpoint,
            });
          } else {
            this.emitEvent({
              kind: QWP_RECONNECT_EVENT_KIND.CONNECTED,
              attempt: 0,
              endpoint: candidate.endpoint,
            });
          }
          return;
        } catch (error) {
          // A poison frame is meant to identify a connection that repeatedly
          // accepts the same replay head and then rejects it or disappears. A
          // failed connection/replay attempt breaks that sequence, so the
          // outage must not supply the escalation dwell time -- but the strikes
          // already earned have to survive it. Wiping the episode here made the
          // canonical poison case unreachable: a frame that takes the server
          // down guarantees the next connect fails, which reset the count
          // before it could ever reach maxFrameRejections.
          this.beginPoisonOutage();
          if (reconnecting) this.totalReconnectErrors++;
          // An expired deadline is not an attempt failure, and letting it
          // land here overwrote the real cause with the synthetic error the
          // deadline helper builds -- which is exactly the cause the catch
          // below has to restore.
          if (!(error instanceof QwpReconnectExhaustedError)) lastError = error;
          if (this.connectingCandidate === candidate) {
            this.connectingCandidate = undefined;
          }
          if (candidate) await candidate.close().catch(() => undefined);
          sweep.sweepFailed(error, candidate);
          if (error instanceof QwpReconnectExhaustedError) throw error;
          const capGapError =
            error instanceof QwpCatchUpCapGapError
              ? this.applyCatchUpCapGapPolicy(error)
              : undefined;
          if (!capGapError) this.resetCatchUpCapGapEpisode();
          if (capGapError?.exhausted) throw capGapError.error;
          if (
            capGapError &&
            !this.orphanStoreAndForward &&
            attemptPolicy !== "unbounded" &&
            // A cap gap is only terminal when no endpoint could ever take the
            // frame, which means it also exceeds this client's own cap. A gap
            // against the *endpoint's* cap is transient by definition: the
            // byte-identical frame is accepted by a larger-cap node, so failing
            // here abandons producer data over a rejection that replay can
            // satisfy -- the one thing this client's error policy says must not
            // go terminal. Falling through hands it to the normal retry loop,
            // which now deprioritizes the endpoint in replayInto() and retries
            // within this loop's attempt policy.
            !this.canAnotherEndpointAcceptCatchUp(capGapError.error.frameLength)
          ) {
            throw capGapError.error;
          }
          // A missing durable ACK and an unconfirmed owner are one class of
          // failure: writable endpoints without a capability this session
          // asked for, which a rolling upgrade clears. A blocking startup
          // fails with it at once, and so does a reconnect without background
          // replay; background replay rides it out, an orphan within one
          // budget that both kinds draw on.
          const capabilityGap = capabilityGapCause(error);
          if (
            capabilityGap &&
            (!this.backgroundStoreAndForward || attemptPolicy !== "unbounded")
          ) {
            this.resetCapabilityGapEpisode();
            throw capabilityGap;
          }
          const capabilityGapPolicy =
            capabilityGap &&
            this.backgroundStoreAndForward &&
            attemptPolicy === "unbounded"
              ? this.applyCapabilityGapPolicy(capabilityGap)
              : undefined;
          if (!capabilityGapPolicy) this.resetCapabilityGapEpisode();
          if (capabilityGapPolicy?.exhausted) throw capabilityGapPolicy.error;
          if (
            this.orphanStoreAndForward &&
            attemptPolicy === "unbounded" &&
            isPrimaryUnavailableError(error)
          ) {
            primaryUnavailableAttempts++;
            this.emitEvent({
              kind: QWP_RECONNECT_EVENT_KIND.PRIMARY_UNAVAILABLE,
              attempt: primaryUnavailableAttempts,
              previousEndpoint,
              cause: error,
            });
          }
          if (!capabilityGapPolicy && !this.isRetryableReconnectError(error)) {
            throw error;
          }
          // A single-attempt startup -- the Node store-and-forward default --
          // spends its one attempt on one endpoint. An endpoint that connected
          // and then refused the recovered frame on its own cap has reported
          // nothing about the rest of the cluster: replayInto() has already
          // deprioritized it, so the next factory sweep opens a different node
          // that may take the byte-identical frame. Exhausting here left a
          // configured larger-cap endpoint unopened and failed construction
          // with the frame still pending. Each endpoint buys at most one extra
          // sweep, so a cluster that refuses the frame everywhere terminates on
          // the first endpoint that repeats, with the cap error as its cause.
          let sweepsAnotherEndpointForCap = false;
          if (singleSweep && error instanceof QwpEndpointReplayCapError) {
            const capRejectedEndpoint = String(candidate?.endpoint);
            sweepsAnotherEndpointForCap =
              !endpointCapRejections.has(capRejectedEndpoint);
            endpointCapRejections.add(capRejectedEndpoint);
          }
          if (singleSweep && !sweepsAnotherEndpointForCap) {
            // A spent budget reports exhaustion, with this failure as its
            // cause; QWP_INITIAL_CONNECT_MODE.OFF reports the failure itself.
            if (attemptPolicy === "single") throw error;
            throw new QwpReconnectExhaustedError(attempt, lastError);
          }
          if (
            attemptPolicy === "deadline" &&
            this.reconnectMaxDurationMs > 0 &&
            monotonicNowMs() - outageStarted >= this.reconnectMaxDurationMs
          ) {
            throw new QwpReconnectExhaustedError(attempt, lastError);
          }
        }
      }
    } catch (error) {
      // awaitReconnectDeadline() builds its own cause because it cannot see the
      // attempt failures, and that synthetic error escapes here from the backoff
      // waits above -- which sit outside the try -- and from the verbatim
      // rethrow inside it. Both bypassed the exhaustion branch that already
      // carries lastError, so an expired duration budget reported "QWP
      // reconnect deadline elapsed" and nothing else: a bad certificate, a
      // wrong port and a DNS failure were indistinguishable.
      // Ingress has no attempt budget, so the startup deadline is the only
      // exhaustion it reaches.
      if (
        error instanceof QwpReconnectExhaustedError &&
        lastError !== undefined &&
        error.cause !== lastError
      ) {
        throw new QwpReconnectExhaustedError(attempt, lastError);
      }
      throw error;
    }
    throw new QwpSendClosedError();
  }

  private applyCatchUpCapGapPolicy(error: QwpCatchUpCapGapError): {
    exhausted: boolean;
    error: QwpCatchUpCapGapError;
  } {
    // Foreground SF owns producer data and must wait for a larger-cap node.
    if (!this.orphanStoreAndForward) {
      return { exhausted: false, error };
    }
    const now = monotonicNowMs();
    if (this.catchUpCapGapAttempts === 0) {
      this.catchUpCapGapFirstMs = now;
    }
    this.catchUpCapGapAttempts++;
    const episodeMs = Math.max(0, now - this.catchUpCapGapFirstMs);
    const exhausted =
      this.catchUpCapGapAttempts >= MAX_CATCH_UP_CAP_GAP_ATTEMPTS &&
      episodeMs >= this.catchUpCapGapMinEscalationWindowMs;
    return {
      exhausted,
      error: new QwpCatchUpCapGapError(
        error.symbolId,
        error.frameLength,
        error.maxBatchSizeBytes,
        {
          attempt: this.catchUpCapGapAttempts,
          episodeMs,
          minEscalationWindowMs: this.catchUpCapGapMinEscalationWindowMs,
          exhausted,
        },
      ),
    };
  }

  private resetCatchUpCapGapEpisode(): void {
    this.catchUpCapGapAttempts = 0;
    this.catchUpCapGapFirstMs = 0;
  }

  /**
   * Counts one sweep of a capability-gap episode. A missing durable ACK and an
   * unconfirmed owner draw on one budget, as in the Java client: each is a
   * sweep that found the cluster still short of a capability this session's
   * replay needs, so sweeps that alternate between the two are one episode.
   * The durable-ACK events report durable ACK only.
   */
  private applyCapabilityGapPolicy(error: QwpCapabilityGap): {
    exhausted: boolean;
    error:
      | QwpCapabilityGap
      | QwpDurableAckPersistentFailureError
      | QwpOwnedByPersistentFailureError;
  } {
    const now = monotonicNowMs();
    if (this.capabilityGapAttempts === 0) {
      this.capabilityGapFirstMs = now;
    }
    this.capabilityGapAttempts++;
    const episodeMs = Math.max(0, now - this.capabilityGapFirstMs);
    // Both bounds, like the capability-gap episode above. As a disjunction the
    // fixed 16-attempt cap always fired first -- roughly 26s at the default
    // backoff -- so the configured duration ceiling, 300s by default, could
    // never bind and a brief capability gap during a rolling restart
    // quarantined an orphan slot's journalled rows behind `.failed`. The
    // attempt cap is not configurable, so it must not be the sole trigger.
    const durationExhausted =
      this.orphanDurableAckMismatchMaxDurationMs <= 0 ||
      episodeMs >= this.orphanDurableAckMismatchMaxDurationMs;
    const exhausted =
      this.orphanStoreAndForward &&
      this.capabilityGapAttempts >= MAX_ORPHAN_CAPABILITY_GAP_ATTEMPTS &&
      durationExhausted;
    // Tested this way round: a durable-ACK gap carries no field the owner gap
    // lacks, so the owner gap is a structural subtype of it.
    if (error instanceof QwpOwnedByMismatchError) {
      return exhausted
        ? {
            exhausted: true,
            error: new QwpOwnedByPersistentFailureError(
              this.capabilityGapAttempts,
              episodeMs,
              error,
            ),
          }
        : { exhausted: false, error };
    }
    if (exhausted) {
      const persistent = new QwpDurableAckPersistentFailureError(
        this.capabilityGapAttempts,
        episodeMs,
        error,
      );
      this.emitEvent({
        kind: QWP_RECONNECT_EVENT_KIND.DURABLE_ACK_PERSISTENT_FAILURE,
        attempt: this.capabilityGapAttempts,
        previousEndpoint: this.lastEndpoint,
        cause: persistent,
        episodeMs,
      });
      return { exhausted: true, error: persistent };
    }
    this.emitEvent({
      kind: QWP_RECONNECT_EVENT_KIND.DURABLE_ACK_UNAVAILABLE,
      attempt: this.capabilityGapAttempts,
      previousEndpoint: this.lastEndpoint,
      cause: error,
      episodeMs,
    });
    return { exhausted: false, error };
  }

  private resetCapabilityGapEpisode(): void {
    this.capabilityGapAttempts = 0;
    this.capabilityGapFirstMs = 0;
  }

  private isRetryableReconnectError(error: unknown): boolean {
    // Ahead of the store-and-forward rules below: those retry a server's
    // rejection, and this is the client's own -- see upgrade-verdict.ts.
    if (hasQwpFinalUpgradeVerdict(error)) return false;
    if (this.backgroundStoreAndForward && !this.orphanStoreAndForward) {
      // Once this sender has connected even once, every endpoint policy
      // failure is retried indefinitely, so a credential can rotate or a
      // capability can change under a running producer without stranding its
      // journal.
      if (this.hasEverConnected && isEndpointPolicyFailure(error)) return true;
      // Before that, a rejection the whole cluster would repeat -- a bad
      // credential, an unsupported version -- is the caller's to fix and stays
      // terminal, which is the documented contract. A rejection the endpoint
      // scoped to itself is not that: `tryNextEndpoint` is set for exactly the
      // statuses a healthy peer may still accept, such as the 404 one node
      // returns mid-deploy, and the orphan drainer already treats those as
      // transient. Latching the sender terminal on the first of them ended a
      // producer whose connect() had already resolved and whose first flush()
      // had already been accepted -- and under the documented `lazy_connect`
      // default of memory replay, took its buffered frames with it.
      if (
        isEndpointPolicyFailure(error) &&
        !hasClusterWideUpgradeRejection(error)
      ) {
        return true;
      }
    }
    return isRetryableReconnectError(error);
  }

  private async replayInto(
    connection: QwpBinaryConnection,
  ): Promise<ReplayFrame[]> {
    const replayed: ReplayFrame[] = [];
    const cap = minimumDefined(
      connection.handshake.maxBatchSizeBytes,
      this.localMaxBatchSizeBytes,
    );
    this.durableWatermarks.clear();
    // Same rule the persisted-frame branch below applies, and for the same
    // reason: a catch-up frame only this endpoint refuses is an endpoint
    // problem, not a data problem. Without the deprioritize the endpoint stayed
    // ranked HEALTHY -- its connect succeeded, and a client-initiated close
    // records no mid-stream failure -- so it outranked every untried endpoint
    // on each later sweep and a cluster holding a larger-cap node never reached
    // it. Measured before this: 301 reconnect attempts, all to the small-cap
    // node, zero rotations.
    let catchUpFrames: Uint8Array[];
    try {
      catchUpFrames = dictionaryCatchupFrames(this.symbolDictionary, cap);
    } catch (error) {
      if (
        error instanceof QwpCatchUpCapGapError &&
        this.isEndpointSpecificCap(connection, error.frameLength)
      ) {
        connection.deprioritizeEndpoint?.();
      }
      throw error;
    }
    for (const payload of catchUpFrames) {
      const frame: ReplayFrame = {
        frameSequence: -1n,
        payload,
        payloadLength: payload.byteLength,
        ackDelivered: true,
        transmitted: true,
        dictionaryCatchup: true,
      };
      replayed.push(frame);
      await this.sendPhysical(connection, payload, false);
    }
    for (const frame of this.frames.values()) {
      if (!frame.transmitted) continue;
      if (this.isRecoveredDiscardFrame(frame.frameSequence)) continue;
      frame.durableTargets = undefined;
      if (cap !== undefined && frame.payloadLength > cap) {
        // The frame is valid for the journal but not for this endpoint. Keep the
        // endpoint usable for smaller work while making the shared failover
        // tracker try a different node on the next reconnect attempt, and report
        // the rejection as the transient class so a single-attempt startup
        // reaches that node instead of ending on this endpoint's verdict.
        if (this.isEndpointSpecificCap(connection, frame.payloadLength)) {
          connection.deprioritizeEndpoint?.();
          throw new QwpEndpointReplayCapError(frame.payloadLength, cap);
        }
        throw new RangeError(
          `persisted QWP frame exceeds reconnect target batch cap [size=${frame.payloadLength}, max=${cap}]`,
        );
      }
      const payload = await this.readFramePayload(frame);
      frame.deferCommit = defersCommit(payload);
      replayed.push(frame);
      await this.sendPhysical(connection, payload, true);
    }
    return replayed;
  }

  private install(
    connection: QwpBinaryConnection,
    wireFrames: ReplayFrame[],
  ): void {
    this.hasEverConnected = true;
    this.connection = connection;
    this.lastHandshake = connection.handshake;
    this.lastEndpoint = connection.endpoint;
    this.wireFrames = wireFrames;
    this.wireFramesBase = 0;
    if (connection.ping && !this.ping) {
      // Assigned only when the initial transport supports PING so browser
      // connections keep the optional capability genuinely absent.
      this.ping = () => this.pingWithReconnect();
    }
    const generation = ++this.generation;
    void this.pump(connection, generation);
  }

  private async pump(
    connection: QwpBinaryConnection,
    generation: number,
  ): Promise<void> {
    try {
      for await (const payload of connection.messages) {
        if (
          this.closing ||
          this.connection !== connection ||
          generation !== this.generation
        ) {
          return;
        }
        let translated: Uint8Array | undefined;
        try {
          translated = await this.translateResponse(payload);
        } catch (error) {
          if (
            error instanceof RetriableIngressNackError ||
            error instanceof QwpProtocolError ||
            error instanceof QwpReplayRejectedError
          ) {
            throw error;
          }
          // The wire payload decoded successfully. Failures from this point
          // are local replay-store/bookkeeping failures, not evidence that
          // the server rejected the head frame.
          if (isRetryableReconnectError(error)) {
            // A journal fault here is usually transient: a briefly full or
            // read-only filesystem parks maintenanceFailure for about a
            // second and the store clears it on the next successful batch.
            // failTerminal() is permanent, so latching would brick a running
            // producer for the rest of the process lifetime -- the outcome
            // the store-level retry exists to prevent. transmitOnce() routes
            // the identical class to requestReconnect() for that reason and
            // this path has to agree. acknowledgeThrough() persists its
            // cursor before it mutates anything, so a failure here leaves
            // exactly the state a crash at this instant would leave, and
            // replay resumes from the persisted watermark.
            await this.requestReconnect(error, connection).catch(
              (reconnectError) => this.failTerminal(reconnectError),
            );
            return;
          }
          this.failTerminal(error);
          await connection
            .close(1011, "QWP ingress response processing failed")
            .catch(() => undefined);
          return;
        }
        const advanced = this.publishAcknowledgedFrameSequence();
        if (translated) this.messagesQueue.push(translated);
        else if (advanced || this.hasPendingDurableTargets) {
          // An unforwarded OK can also leave durable targets the session
          // has to poll for; see hasPendingDurableTargets.
          this.notifyUnforwardedAcknowledgement();
        }
        if (this.terminalError) return;
      }
      if (
        this.closing ||
        this.connection !== connection ||
        generation !== this.generation
      ) {
        return;
      }
      const info = await connection.closed;
      const cause = this.classifyConnectionLoss(
        new QwpSendClosedError(info),
        info,
      );
      if (cause instanceof QwpProtocolError) {
        this.failTerminal(cause);
        await connection
          .close(1002, "poisoned QWP ingress frame")
          .catch(() => undefined);
        return;
      }
      await this.requestReconnect(cause, connection).catch((reconnectError) =>
        this.failTerminal(reconnectError),
      );
      return;
    } catch (error) {
      if (
        this.closing ||
        this.connection !== connection ||
        generation !== this.generation
      ) {
        return;
      }
      if (
        error instanceof QwpProtocolError ||
        error instanceof QwpReplayRejectedError
      ) {
        this.failTerminal(error);
        await connection
          .close(1002, "terminal QWP response")
          .catch(() => undefined);
        return;
      }
      const cause =
        error instanceof RetriableIngressNackError
          ? error
          : this.classifyConnectionLoss(
              error,
              error instanceof QwpSendClosedError ? error.closeInfo : undefined,
            );
      if (cause instanceof QwpProtocolError) {
        this.failTerminal(cause);
        await connection
          .close(1002, "poisoned QWP ingress frame")
          .catch(() => undefined);
        return;
      }
      await this.requestReconnect(cause, connection).catch((reconnectError) => {
        this.failTerminal(reconnectError);
      });
    }
  }

  private async translateResponse(
    payload: Uint8Array,
  ): Promise<Uint8Array | undefined> {
    const response = decodeQwpIngressResponse(payload);
    if (response.status === QWP_STATUS.DURABLE_ACK) {
      for (const table of response.tables) {
        const current = this.durableWatermarks.get(table.name);
        if (current === undefined || table.sequenceTransaction > current) {
          this.durableWatermarks.set(table.name, table.sequenceTransaction);
        }
      }
      try {
        await this.trimDurablePrefix();
      } catch (error) {
        // As on the OK path: the store may have acknowledged and trimmed
        // frames before a later step (recovered tail retirement) failed.
        // Those frames are not replayed, so no later response would publish
        // their watermark; publish it now or waitForAck() and the close drain
        // report durable data as pending.
        if (this.publishAcknowledgedFrameSequence()) {
          this.notifyUnforwardedAcknowledgement();
        }
        throw error;
      }
      return payload;
    }
    if (response.sequence === null) {
      throw new QwpProtocolError("QWP response is missing its wire sequence");
    }
    if (response.sequence < 0n) {
      throw new QwpProtocolError(
        `QWP response sequence is negative: ${response.sequence}`,
      );
    }
    const highestWireIndex = this.wireFramesBase + this.wireFrames.length - 1;
    if (response.sequence > BigInt(highestWireIndex)) {
      // Reject an over-range sequence rather than clamping it, matching the null
      // and negative guards above. A frame is logged here before it is sent, so
      // a conforming server can only acknowledge a sequence it has received,
      // never one beyond the last frame sent. Clamping a bogus over-range value
      // onto the newest in-flight frame would retire every unacknowledged frame
      // below it and delete journal records the server never confirmed -- the
      // watermark must never advance past an unacknowledged frame.
      throw new QwpProtocolError(
        `QWP response sequence is beyond the last frame sent: ${response.sequence} > ${highestWireIndex}`,
      );
    }
    const wireIndex = Number(response.sequence);
    const localIndex = wireIndex - this.wireFramesBase;
    const frame = localIndex >= 0 ? this.wireFrames[localIndex] : undefined;
    if (!frame) {
      // Either nothing has been sent on this connection yet, or this sequence
      // was covered by an earlier cumulative ACK and trimmed. A duplicate OK
      // has already been delivered; a NACK still has to be reported.
      if (response.status === QWP_STATUS.OK) return undefined;
      this.totalServerNacks++;
      const pending = this.pendingFsnRange();
      this.emitSenderError(
        createQwpSenderError(response, {
          messageSequence: response.sequence ?? undefined,
          fromFsn: pending?.from,
          toFsn: pending?.to,
        }),
      );
      if (isRetriableIngressStatus(response.status)) {
        throw new RetriableIngressNackError(
          -1n,
          response.status,
          this.nextExemptRecycleDelay(),
          response.errorMessage,
        );
      }
      throw new QwpProtocolError(
        `QuestDB rejected ingress before any frame was sent [status=0x${response.status.toString(16)}]${
          response.errorMessage ? `: ${response.errorMessage}` : ""
        }`,
      );
    }

    if (response.status === QWP_STATUS.OK) {
      if (frame.dictionaryCatchup) return undefined;
      // localIndex indexes this log. A reconnect during the await below
      // installs the replacement connection's log in its place, which the
      // trim at the end must then leave alone.
      const wireFrames = this.wireFrames;
      const covered = wireFrames.slice(0, localIndex + 1);
      const clientTarget = findLastClientFrame(covered);
      // Evaluated only after the ACK is persisted, never before the await: a
      // reconnect that runs while the store is persisting replays these same
      // frames, and the replacement connection's OK may deliver them first.
      // A verdict captured before the await would then deliver the OK twice.
      const hasUndelivered = (): boolean =>
        covered.some(
          (candidate) =>
            candidate.clientSequence !== undefined && !candidate.ackDelivered,
        );
      // ackDelivered is set only once the ACK is persisted. If persisting
      // fails, pump() reconnects and replays every frame still in the
      // journal; marking them delivered up front made the replacement
      // connection's OK look like a duplicate and dropped it, so the session
      // never observed that acknowledgement.
      const markDelivered = (): void => {
        for (const candidate of covered) candidate.ackDelivered = true;
      };
      if (frame.frameSequence > this.highestOkFrameSequence) {
        this.highestOkFrameSequence = frame.frameSequence;
      }
      this.clearPoisonThrough(frame.frameSequence);
      // Gated on the request, not on the handshake flag alone. A server that
      // reports durable-ACK support the caller never asked for switched this
      // connection onto a watermark that only DURABLE_ACK frames advance --
      // and nothing polls for those unless the caller asked, so the watermark
      // stalled at -1n while cumulative OKs kept arriving. close() then failed
      // with "pending data may be lost" on a fully acknowledged sender, and
      // durableTargets accumulated one map per frame with nothing to drain it.
      try {
        if (this.handshake.durableAckEnabled && this.durableAckTracked) {
          const targets = new Map(
            response.tables.map((table) => [
              table.name,
              table.sequenceTransaction,
            ]),
          );
          if (frame.discarded) this.keepDiscardedPollTargets(frame, targets);
          else frame.durableTargets = targets;
          await this.trimDurablePrefix();
        } else {
          await this.acknowledgeThrough(frame.frameSequence);
        }
      } catch (error) {
        // A step after the store accepted the ACK can still fail. The frame
        // is then already retired and will not be replayed, so no
        // replacement OK will arrive for it: deliver this one now.
        const advanced = this.publishAcknowledgedFrameSequence();
        if (
          !this.frames.has(frame.frameSequence) &&
          hasUndelivered() &&
          clientTarget?.clientSequence !== undefined
        ) {
          markDelivered();
          this.messagesQueue.push(
            rewriteResponseSequence(payload, clientTarget.clientSequence),
          );
        } else if (advanced) {
          this.notifyUnforwardedAcknowledgement();
        }
        throw error;
      }
      const shouldDeliver = hasUndelivered();
      markDelivered();
      // ACKs are cumulative, so nothing reads the covered prefix again.
      // Dropping it keeps both the log and the payloads it pins bounded, and
      // keeps each ACK proportional to the frames it actually covers.
      // Only this connection's log is trimmed. If a reconnect replaced it
      // while the ACK was persisting, localIndex means nothing in the new
      // log: trimming it there dropped replayed frames the new connection
      // had not had acknowledged, so their OKs were discarded as duplicates.
      if (this.wireFrames === wireFrames) {
        wireFrames.splice(0, localIndex + 1);
        this.wireFramesBase += localIndex + 1;
      }
      if (!shouldDeliver || clientTarget?.clientSequence === undefined) {
        return undefined;
      }
      return rewriteResponseSequence(payload, clientTarget.clientSequence);
    }

    this.totalServerNacks++;
    // Neither a dictionary catch-up frame nor a poll sent ahead of the queue
    // is a replay record, so neither is the frame to blame: the rejection
    // concerns the frames still pending, and earns none of them a strike.
    const controlFrame =
      frame.dictionaryCatchup === true || frame.wireOnlyPoll === true;
    const pending = controlFrame ? this.pendingFsnRange() : undefined;
    this.emitSenderError(
      createQwpSenderError(response, {
        messageSequence: response.sequence,
        fromFsn: pending?.from ?? frame.frameSequence,
        toFsn: pending?.to ?? frame.frameSequence,
      }),
    );

    if (isRetriableIngressStatus(response.status)) {
      const exempt =
        controlFrame ||
        response.status === QWP_STATUS.NOT_WRITABLE ||
        // A DICTIONARY_GAP is the server asking for symbol catch-up, not a
        // verdict on this frame. The catch-up it triggers has not been sent
        // yet, so charging the frame a strike condemns it before the recovery
        // it asked for has been attempted.
        response.status === QWP_STATUS.DICTIONARY_GAP ||
        qwpSenderErrorCategory(response.status) ===
          QWP_SENDER_ERROR_CATEGORY.UNKNOWN;
      if (exempt) {
        this.resetPoisonEpisode();
        throw new RetriableIngressNackError(
          frame.wireOnlyPoll ? -1n : frame.frameSequence,
          response.status,
          this.nextExemptRecycleDelay(),
          response.errorMessage,
        );
      }
      if (this.recordPoisonStrike(frame.frameSequence)) {
        this.emitSenderError(
          createQwpProtocolViolationSenderError(
            `frame remained rejected after ${this.poisonStrikes} attempts${
              response.errorMessage ? `: ${response.errorMessage}` : ""
            }`,
            frame.frameSequence,
          ),
        );
        throw new QwpReplayRejectedError(
          frame.frameSequence,
          response.status,
          `frame remained rejected after ${this.poisonStrikes} attempts${
            response.errorMessage ? `: ${response.errorMessage}` : ""
          }`,
        );
      }
      throw new RetriableIngressNackError(
        frame.frameSequence,
        response.status,
        cappedExponentialBackoff(
          this.initialBackoffMs,
          this.maxBackoffMs,
          this.poisonStrikes - 1,
        ),
        response.errorMessage,
      );
    }

    if (controlFrame) {
      const error = new QwpProtocolError(
        `QuestDB rejected ${
          frame.dictionaryCatchup
            ? "QWP symbol dictionary catch-up"
            : "a QWP durable-ACK poll"
        } [status=0x${response.status.toString(16)}]${
          response.errorMessage ? `: ${response.errorMessage}` : ""
        }`,
      );
      this.failTerminal(error);
      return undefined;
    }

    const replayError = new QwpReplayRejectedError(
      frame.frameSequence,
      response.status,
      response.errorMessage,
    );
    if (frame.clientSequence === undefined) {
      this.failTerminal(replayError);
      return undefined;
    }
    const translated = rewriteResponseSequence(payload, frame.clientSequence);
    this.messagesQueue.push(translated);
    this.failTerminal(replayError);
    return undefined;
  }

  private async trimDurablePrefix(): Promise<void> {
    let lastCovered: bigint | undefined;
    for (const frame of this.frames.values()) {
      // Successful ingress ACKs are cumulative. Deferred frames therefore
      // have no checkpoint of their own; a later commit-bearing ACK covers
      // them and its durable targets retire the whole preceding range.
      if (!frame.durableTargets) continue;
      if (!areTargetsCovered(frame.durableTargets, this.durableWatermarks)) {
        break;
      }
      lastCovered = frame.frameSequence;
    }
    if (lastCovered !== undefined) await this.acknowledgeThrough(lastCovered);
    this.pruneCompletedDurableWatermarks();
  }

  /** Do not carry a completed table incarnation into a later same-name table. */
  private pruneCompletedDurableWatermarks(): void {
    const pendingTables = new Set<string>();
    for (const frame of this.frames.values()) {
      if (!frame.durableTargets) continue;
      for (const table of frame.durableTargets.keys()) pendingTables.add(table);
    }
    for (const table of this.durableWatermarks.keys()) {
      if (!pendingTables.has(table)) this.durableWatermarks.delete(table);
    }
  }

  private clearPoisonThrough(frameSequence: bigint): void {
    if (
      this.poisonFrameSequence === undefined ||
      frameSequence < this.poisonFrameSequence
    ) {
      return;
    }
    this.resetPoisonEpisode();
  }

  private resetPoisonEpisode(): void {
    this.poisonFrameSequence = undefined;
    this.poisonFirstStrikeMs = 0;
    this.poisonStrikes = 0;
    this.poisonOutageMs = 0;
    this.poisonOutageStartedMs = 0;
  }

  /**
   * Marks the start of a connection-establishment outage. The strikes a frame
   * has already earned survive it -- otherwise a frame that takes the server
   * down can never escalate, because the very crash it causes makes the next
   * connect fail and wipes the episode. Only the dwell the outage would have
   * contributed is withheld, which is what the escalation window is for.
   */
  private beginPoisonOutage(): void {
    if (this.poisonFrameSequence === undefined) return;
    if (this.poisonOutageStartedMs === 0) {
      this.poisonOutageStartedMs = monotonicNowMs();
    }
  }

  /** Banks the elapsed outage so it cannot count toward the escalation window. */
  private endPoisonOutage(): void {
    if (this.poisonOutageStartedMs === 0) return;
    this.poisonOutageMs += monotonicNowMs() - this.poisonOutageStartedMs;
    this.poisonOutageStartedMs = 0;
  }

  private recordPoisonStrike(frameSequence: bigint): boolean {
    // Elapsed time, not a point in time: the dwell this window measures is how
    // long a frame has stayed suspect while the client could reach a server,
    // so a wall-clock correction -- an NTP step, a VM or container resume --
    // must not satisfy it. It used to, collapsing the window to zero and
    // turning a transient rejection burst into a terminal sender or a
    // quarantined orphan slot. The two sibling episode policies in this file
    // already measure their windows this way.
    const now = monotonicNowMs();
    this.endPoisonOutage();
    if (this.poisonFrameSequence === frameSequence) {
      this.poisonStrikes++;
    } else {
      this.poisonFrameSequence = frameSequence;
      this.poisonStrikes = 1;
      this.poisonFirstStrikeMs = now;
      this.poisonOutageMs = 0;
      this.poisonOutageStartedMs = 0;
    }
    const connectedDwellMs =
      now - this.poisonFirstStrikeMs - this.poisonOutageMs;
    return (
      this.poisonStrikes >= this.maxFrameRejections &&
      connectedDwellMs >= this.poisonMinEscalationWindowMs
    );
  }

  private classifyConnectionLoss(
    cause: unknown,
    closeInfo?: QwpConnectionCloseInfo,
  ): Error {
    const exempt =
      closeInfo?.code === 1000 ||
      closeInfo?.code === 1001 ||
      closeInfo?.code === 1012 ||
      closeInfo?.code === 1013;
    if (exempt) this.resetPoisonEpisode();
    const head = exempt ? undefined : this.currentPoisonHead();
    if (!head) {
      return new RetriableIngressConnectionError(
        this.nextExemptRecycleDelay(),
        cause,
      );
    }
    if (this.recordPoisonStrike(head.frameSequence)) {
      const closeDetail = closeInfo
        ? `code=${closeInfo.code}, reason=${closeInfo.reason}`
        : "transport ended without an orderly close";
      const message = `QWP ingress frame repeatedly caused a non-orderly connection loss [frameSequence=${head.frameSequence}, strikes=${this.poisonStrikes}, ${closeDetail}]`;
      this.emitSenderError(
        createQwpProtocolViolationSenderError(
          message,
          head.frameSequence,
          this.nextFrameSequence - 1n,
        ),
      );
      return new QwpProtocolError(message);
    }
    return new RetriableIngressConnectionError(
      cappedExponentialBackoff(
        this.initialBackoffMs,
        this.maxBackoffMs,
        this.poisonStrikes - 1,
      ),
      cause,
    );
  }

  /**
   * The frame a non-orderly close is charged against, or undefined when the
   * close says nothing about any particular frame.
   *
   * This path infers suspicion from a frame sitting past the ACK watermark
   * when the connection died, so it may only consider frames the server was
   * expected to answer. A deferred frame is not one: QuestDB withholds its
   * cumulative OK for the life of the open transaction, so "unacknowledged" is
   * the protocol's normal state for it and carries no evidence about the
   * frame. Charging it meant four ordinary transport drops during one
   * transaction latched a running sender terminal. This is the same reasoning
   * translateResponse() applies to dictionary catch-up and DICTIONARY_GAP; a
   * NACK naming the frame still escalates it there, because that is a real
   * verdict rather than an inference.
   */
  private currentPoisonHead(): ReplayFrame | undefined {
    const progress =
      this.highestOkFrameSequence > this.storeAcknowledgedFrameSequence
        ? this.highestOkFrameSequence
        : this.storeAcknowledgedFrameSequence;
    return this.wireFrames.find(
      (frame) =>
        !frame.dictionaryCatchup &&
        !frame.wireOnlyPoll &&
        !frame.deferCommit &&
        frame.frameSequence > progress,
    );
  }

  private nextExemptRecycleDelay(): number {
    const progress =
      this.highestOkFrameSequence > this.storeAcknowledgedFrameSequence
        ? this.highestOkFrameSequence
        : this.storeAcknowledgedFrameSequence;
    if (progress > this.progressAtLastExemptRecycle) {
      this.zeroProgressRecycles = 0;
    }
    this.progressAtLastExemptRecycle = progress;
    const level = this.zeroProgressRecycles++;
    if (level === 0) return 0;
    return cappedExponentialBackoff(
      this.initialBackoffMs,
      this.maxBackoffMs,
      level - 1,
    );
  }

  private async acknowledgeThrough(frameSequence: bigint): Promise<void> {
    await this.acknowledgeStoredFramesThrough(frameSequence);
    await this.retireRecoveredDiscardTailIfReady();
  }

  private async acknowledgeStoredFramesThrough(
    frameSequence: bigint,
  ): Promise<void> {
    await this.store.acknowledgeThrough(frameSequence);
    this.removeFramesThrough(frameSequence);
    if (frameSequence > this.storeAcknowledgedFrameSequence) {
      this.storeAcknowledgedFrameSequence = frameSequence;
    }
  }

  /**
   * Publishes the store's ACK watermark to the session. Called only once the
   * response that carries the acknowledgement is about to be queued for the
   * session, or is known not to be forwarded at all, and after any recovered
   * tail retirement it triggered has recorded its abandoned range.
   */
  private publishAcknowledgedFrameSequence(): boolean {
    let changed = false;
    if (this.storeAcknowledgedFrameSequence > this.acknowledgedFrameSequence) {
      this.acknowledgedFrameSequence = this.storeAcknowledgedFrameSequence;
      changed = true;
    }
    // A retired tail does not move the watermark, but waiters on its frames
    // still have to wake up to be rejected as abandoned.
    if (this.abandonedFrameRanges.length !== this.notifiedAbandonedRanges) {
      this.notifiedAbandonedRanges = this.abandonedFrameRanges.length;
      changed = true;
    }
    return changed;
  }

  /**
   * Wakes the session's ACK waiters for progress no forwarded response will
   * report: an OK that covers only recovered frames, or one already delivered
   * through a replacement connection. The session wakes waiters itself for
   * every response it is handed, once it has processed it. The barrier keeps
   * that order here too: the responses already queued are processed before
   * this wake-up.
   */
  private notifyUnforwardedAcknowledgement(): void {
    void this.messagesQueue.barrier().then(
      () => this.acknowledgedFrameSequenceListener?.(),
      // The queue failed because the transport did; the session's waiters
      // are rejected through that failure instead.
      () => undefined,
    );
  }

  /** Inserts a frame and charges its bytes to the pending-backlog counter. */
  private trackFrame(frame: ReplayFrame): void {
    this.frames.set(frame.frameSequence, frame);
    this.pendingReplayBytes += frame.payloadLength;
  }

  private removeFramesThrough(frameSequence: bigint): void {
    for (const [sequence, frame] of this.frames) {
      if (sequence > frameSequence) break;
      this.frames.delete(sequence);
      this.pendingReplayBytes -= frame.payloadLength;
    }
  }

  /**
   * Drops from the in-memory replay queue the durable-ACK polls that `newest`
   * supersedes.
   *
   * A poll carries no rows, so replaying one achieves nothing, yet each used to
   * stay queued until the durable prefix reached it. While an acknowledged
   * commit waited for its durable upload -- during an object-store outage, say
   * -- every keepalive tick therefore added a frame nothing could trim: about
   * 18,000 an hour at the default 200ms, each OK taking time proportional to
   * the backlog, and a reconnect resent them all.
   *
   * Only polls already handed to the socket go; the newest poll stays, so the
   * published sequence remains one an ACK can still cover. A poll whose OK
   * named table transactions -- QuestDB coalesced it with an earlier frame's --
   * hands them to the newest frame still queued before it. Frames between the
   * two are discarded polls, so retiring that frame once the targets are
   * durable retires exactly what retiring the poll would have. Only a session
   * tracking durable ACKs polls, and only there does a poll wait for the
   * durable prefix. A persistent journal keeps its polls: only browsers poll,
   * and they have no journal.
   */
  private discardSupersededDurableAckPolls(newest: ReplayFrame): void {
    if (
      !this.durableAckTracked ||
      !(this.store instanceof QwpMemoryReplayStore)
    ) {
      return;
    }
    let retained: ReplayFrame | undefined;
    for (const frame of this.frames.values()) {
      if (frame === newest) break;
      if (!frame.durableAckPoll || !frame.transmitted) {
        retained = frame;
        continue;
      }
      if (frame.durableTargets !== undefined && frame.durableTargets.size > 0) {
        if (!retained) {
          retained = frame;
          continue;
        }
        retained.durableTargets = mergeDurableTargets(
          retained.durableTargets,
          frame.durableTargets,
        );
      }
      frame.discarded = true;
      this.frames.delete(frame.frameSequence);
      this.pendingReplayBytes -= frame.payloadLength;
      this.store.discard(frame.frameSequence);
    }
  }

  /**
   * Keeps the table transactions an OK names for a poll that has already been
   * discarded. They belong to frames the OK covers, so the newest frame still
   * queued before the poll takes them, as when a poll is discarded after its
   * OK. With none queued, every frame the OK covers has already been retired,
   * which in durable mode happens only once it is durable.
   */
  private keepDiscardedPollTargets(
    poll: ReplayFrame,
    targets: ReadonlyMap<string, bigint>,
  ): void {
    if (targets.size === 0) return;
    let retained: ReplayFrame | undefined;
    for (const frame of this.frames.values()) {
      if (frame.frameSequence > poll.frameSequence) break;
      retained = frame;
    }
    if (retained) {
      retained.durableTargets = mergeDurableTargets(
        retained.durableTargets,
        targets,
      );
    }
  }

  private isRecoveredDiscardFrame(frameSequence: bigint): boolean {
    const tail = this.recoveredDiscardTail;
    return (
      tail !== undefined &&
      frameSequence >= tail.startSequence &&
      frameSequence <= tail.tipSequence
    );
  }

  private async retireRecoveredDiscardTailIfReady(): Promise<void> {
    const tail = this.recoveredDiscardTail;
    if (!tail) return;
    if (
      tail.predecessorSequence !== undefined &&
      this.frames.has(tail.predecessorSequence)
    ) {
      return;
    }
    const frameCount = tail.tipSequence - tail.startSequence + 1n;
    if (this.store.discardThrough) {
      await this.store.discardThrough(tail.tipSequence);
    } else {
      // Compatibility for custom stores implementing the original interface.
      // This still must not advance the transport's public ACK watermark.
      await this.store.acknowledgeThrough(tail.tipSequence);
    }
    this.removeFramesThrough(tail.tipSequence);
    this.abandonedFrameRanges.push({
      fromFsn: tail.startSequence,
      toFsn: tail.tipSequence,
    });
    this.recoveredDiscardTail = undefined;
    // Retiring the tail is correct: it belongs to a transaction the producer
    // never committed, the server rolled it back on disconnect, and replaying
    // it would rebuild half a transaction. Doing it silently is not. This is
    // the one path that empties journalled frames with no NACK, no quarantine
    // and no recovery report, so it must reach the same channel as every other
    // abandonment -- otherwise a crash discards the tail with nothing for an
    // operator to see. The Java client logs the same fact on this path.
    this.emitSenderError(
      createQwpDataLossSenderError(
        `recovered store-and-forward journal ends with ${frameCount} deferred frame(s) ` +
          `whose transaction was never committed [fsn=${tail.startSequence}..${tail.tipSequence}]; ` +
          `the tail was retired without being transmitted`,
      ),
    );
  }

  private async persistSymbolDictionaryDelta(
    delta: NonNullable<ReturnType<typeof readSymbolDictionaryDelta>>,
  ): Promise<void> {
    if (
      !this.store.loadSymbolDictionary ||
      !this.store.appendSymbolDictionary
    ) {
      throw new QwpReplayDictionaryError(
        "QWP delta symbol dictionaries require a replay store with dictionary persistence",
      );
    }
    if (delta.startId > this.symbolDictionary.length) {
      throw new QwpReplayDictionaryError(
        `QWP symbol dictionary has a gap [expectedAtMost=${this.symbolDictionary.length}, received=${delta.startId}]`,
      );
    }
    const overlap = Math.min(
      this.symbolDictionary.length - delta.startId,
      delta.entries.length,
    );
    for (let index = 0; index < overlap; index++) {
      const id = delta.startId + index;
      if (this.symbolDictionary[id] !== delta.entries[index]) {
        throw new QwpReplayDictionaryError(
          `QWP symbol dictionary conflicts at ID ${id}`,
        );
      }
    }
    const firstNewEntry = Math.max(
      this.symbolDictionary.length - delta.startId,
      0,
    );
    const newEntries = delta.entries.slice(firstNewEntry);
    if (newEntries.length === 0) return;
    const startId = this.symbolDictionary.length;
    try {
      await this.store.appendSymbolDictionary(startId, newEntries);
    } catch (error) {
      this.deltaSymbolDictionaryEnabled = false;
      throw new QwpReplayDictionaryPersistenceError(error);
    }
    this.symbolDictionary.push(...newEntries);
  }

  private async transmit(frame: ReplayFrame): Promise<void> {
    // Loops when a reconnect completes while this frame's payload is being
    // read; see the currency check below.
    for (;;) {
      if (await this.transmitOnce(frame)) return;
    }
  }

  /** Returns false when a reconnect invalidated the captured connection. */
  private async transmitOnce(frame: ReplayFrame): Promise<boolean> {
    const connection = await this.requireConnection();
    const generation = this.generation;
    const cap = minimumDefined(
      connection.handshake.maxBatchSizeBytes,
      this.localMaxBatchSizeBytes,
    );
    if (cap !== undefined && frame.payloadLength > cap) {
      // Data the producer already handed over is never reclassified as
      // unsendable because a failover landed on a smaller-cap node: that would
      // invent a terminal for a frame an earlier node would have taken. Treat
      // it as a connection-level failure, exactly as replayInto() does with the
      // identical check, so the reconnect loop keeps looking for a node that
      // can take it. Marking it transmitted is what puts it in replayInto()'s
      // resend set; it is deliberately not pushed onto the wire log, because
      // nothing reached the wire and the log is indexed by wire sequence.
      frame.transmitted = true;
      if (this.isEndpointSpecificCap(connection, frame.payloadLength)) {
        connection.deprioritizeEndpoint?.();
      }
      await this.requestReconnect(
        new RangeError(
          `QWP frame exceeds reconnect target batch cap [size=${frame.payloadLength}, max=${cap}]`,
        ),
        connection,
      );
      return true;
    }
    let payload: Uint8Array;
    try {
      payload = await this.readFramePayload(frame);
    } catch (error) {
      // A journal read can fail transiently: a briefly full or read-only
      // filesystem parks maintenanceFailure for about a second, and the store
      // clears it on the next successful batch. enqueueDrain's only handler is
      // failTerminal, so letting this escape would brick a running producer for
      // the rest of the process lifetime -- the very outcome the store-level
      // retry was added to prevent. replayInto() makes the identical read and
      // connectLoop retries its failures, so route this one the same way.
      // Deterministic corruption still escapes and stays terminal.
      if (!isRetryableReconnectError(error)) throw error;
      // The same currency check as the success path below. A reconnect that
      // completed during the read has already replayed every transmitted frame
      // and skipped this one, so marking it transmitted here would leave it
      // with no sender at all: requestReconnect() ignores the dead connection,
      // and the replacement's next cumulative ACK would delete its journal
      // record. Retry the read against the current connection instead.
      if (this.connection !== connection || this.generation !== generation) {
        return false;
      }
      // Nothing reached the wire, so the frame is deliberately kept off the
      // wire log; marking it transmitted is what puts it in replayInto()'s
      // resend set, exactly as the batch-cap branch above does.
      frame.transmitted = true;
      await this.requestReconnect(error, connection);
      return true;
    }
    // The journal read above yields, and with a lazy store it can park behind
    // an fsyncing append for longer than a jittered reconnect takes. install()
    // swaps this.wireFrames wholesale and resets wireFramesBase, while
    // replayInto() skipped this frame because it was not transmitted yet.
    // Pushing it now would log it against the replacement connection's wire
    // sequence while sending it on the dead one, so the replacement's next
    // cumulative ACK would retire a frame no server ever received and delete
    // its journal record. Retry against the current connection instead.
    if (this.connection !== connection || this.generation !== generation) {
      return false;
    }
    frame.transmitted = true;
    this.wireFrames.push(frame);
    try {
      await this.sendPhysical(connection, payload, false);
      if (this.lazyReplayStore) frame.payload = undefined;
    } catch (error) {
      await this.requestReconnect(error, connection);
      if (this.lazyReplayStore) frame.payload = undefined;
    }
    return true;
  }

  private isEndpointSpecificCap(
    connection: QwpBinaryConnection,
    payloadLength: number,
  ): boolean {
    const endpointCap = connection.handshake.maxBatchSizeBytes;
    return (
      endpointCap !== undefined &&
      payloadLength > endpointCap &&
      this.canAnotherEndpointAcceptCatchUp(payloadLength)
    );
  }

  /**
   * Whether a frame this endpoint refused could still be taken elsewhere. The
   * client's own cap applies to every endpoint, so a frame above it is refused
   * by all of them and the rejection is deterministic under replay; below it,
   * only this endpoint's negotiated cap stood in the way and another node may
   * be larger.
   */
  private canAnotherEndpointAcceptCatchUp(payloadLength: number): boolean {
    return (
      this.localMaxBatchSizeBytes === undefined ||
      payloadLength <= this.localMaxBatchSizeBytes
    );
  }

  private async readFramePayload(frame: ReplayFrame): Promise<Uint8Array> {
    let payload = frame.payload;
    if (!payload) {
      if (!this.lazyReplayStore) {
        throw new QwpProtocolError(
          `QWP replay payload is unavailable [frameSequence=${frame.frameSequence}]`,
        );
      }
      payload = await this.lazyReplayStore.readPayload(frame.frameSequence);
    }
    if (payload.byteLength !== frame.payloadLength) {
      throw new QwpProtocolError(
        `persisted QWP frame length changed [frameSequence=${frame.frameSequence}, expected=${frame.payloadLength}, received=${payload.byteLength}]`,
      );
    }
    return payload;
  }

  private async sendPhysical(
    connection: QwpBinaryConnection,
    payload: Uint8Array,
    replayed: boolean,
  ): Promise<void> {
    this.totalFramesSent++;
    this.totalBytesSent += payload.byteLength;
    if (replayed) {
      this.totalFramesReplayed++;
      this.totalBytesReplayed += payload.byteLength;
    }
    await connection.send(payload);
  }

  private async requireConnection(): Promise<QwpBinaryConnection> {
    if (this.reconnectTask) await this.reconnectTask;
    this.throwIfUnavailable();
    if (!this.connection) throw new QwpSendClosedError();
    return this.connection;
  }

  private async requestReconnect(
    cause: unknown,
    failedConnection: QwpBinaryConnection,
  ): Promise<void> {
    if (this.closing) throw new QwpSendClosedError();
    if (this.connection && this.connection !== failedConnection) return;
    if (this.reconnectTask) {
      const activeReconnect = this.reconnectTask;
      await activeReconnect;
      if (this.connection === failedConnection && !this.closing) {
        await this.requestReconnect(cause, failedConnection);
      }
      return;
    }

    if (
      cause instanceof RetriableIngressNackError &&
      cause.status === QWP_STATUS.NOT_WRITABLE
    ) {
      // NOT_WRITABLE describes this node, not the replayed frame. Preserve the
      // frame and make the next factory sweep start at another endpoint.
      failedConnection.deprioritizeEndpoint?.();
    }
    this.connection = undefined;
    void failedConnection.close().catch(() => undefined);
    // Unbounded, as in the Java, Rust and Python clients: once a session has
    // connected, no configured limit ends it. reconnectMaxDurationMs bounds a
    // synchronous initial connect only; an outage after that is retried until
    // close() or a terminal error.
    const reconnecting = this.connectLoop(cause, true, "unbounded");
    this.reconnectTask = reconnecting;
    try {
      await reconnecting;
    } finally {
      if (this.reconnectTask === reconnecting) this.reconnectTask = undefined;
    }
  }

  private async pingWithReconnect(): Promise<void> {
    const connection = await this.requireConnection();
    if (!connection.ping) {
      throw new Error("QWP reconnect target does not support WebSocket PING");
    }
    try {
      await connection.ping();
    } catch (error) {
      await this.requestReconnect(error, connection);
      const replacement = await this.requireConnection();
      if (!replacement.ping) {
        throw new Error("QWP reconnect target does not support WebSocket PING");
      }
      await replacement.ping();
    }
  }

  private async waitForBackoff(delayMs: number): Promise<void> {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (this.cancelBackoff === cancel) this.cancelBackoff = undefined;
        resolve();
      }, delayMs);
      const cancel = (): void => {
        clearTimeout(timer);
        if (this.cancelBackoff === cancel) this.cancelBackoff = undefined;
        resolve();
      };
      this.cancelBackoff = cancel;
    });
  }

  private waitForBackoffWithinDeadline(
    delayMs: number,
    deadlineMs: number | undefined,
    attempts: number,
  ): Promise<void> {
    return awaitReconnectDeadline(
      this.waitForBackoff(delayMs),
      deadlineMs,
      attempts,
      () => this.cancelBackoff?.(),
    );
  }

  private emitEvent(event: Omit<QwpReconnectEvent, "timestampMs">): void {
    // Redacted here rather than at each call site: every endpoint on these
    // events originates from the connection factory's URL, and the sibling
    // error types scrub the identical string.
    this.connectionDispatcher?.offer(
      redactQwpEndpointFields({
        ...event,
        timestampMs: Date.now(),
      }),
    );
  }

  private emitSenderError(error: QwpSenderError): void {
    this.errorDispatcher?.offer(error);
  }

  private pendingFsnRange(): { from: bigint; to: bigint } | undefined {
    const iterator = this.frames.keys();
    const first = iterator.next();
    if (first.done) return undefined;
    let to = first.value;
    for (const frameSequence of iterator) to = frameSequence;
    return { from: first.value, to };
  }

  private throwIfUnavailable(): void {
    if (this.terminalError) throw this.terminalError;
    if (this.closing) throw new QwpSendClosedError();
  }

  private failTerminal(error: unknown): void {
    if (this.terminalError) return;
    this.terminalError =
      error instanceof Error
        ? error
        : new Error(`QWP reconnect failed: ${error}`);
    this.cancelBackoff?.();
    this.messagesQueue.fail(this.terminalError);
    this.settleClosed({
      code: 1011,
      reason: this.terminalError.message,
      wasClean: false,
    });
    void this.closeStore()
      .catch(() => undefined)
      .finally(() => this.releaseMemoryReplayReferences());
    void this.connection
      ?.close(1011, "QWP reconnect failed")
      .catch(() => undefined);
  }

  private settleClosed(info: QwpConnectionCloseInfo): void {
    if (this.closedSettled) return;
    this.closedSettled = true;
    this.resolveClosed(info);
  }

  private closeStore(): Promise<void> {
    if (!this.storeClosePromise) {
      this.storeClosePromise = Promise.resolve().then(() => this.store.close());
    }
    return this.storeClosePromise;
  }

  private releaseMemoryReplayReferences(): void {
    if (!(this.store instanceof QwpMemoryReplayStore)) return;
    this.frames.clear();
    this.pendingReplayBytes = 0;
    this.wireFrames = [];
    this.wireFramesBase = 0;
    this.symbolDictionary.length = 0;
    this.durableWatermarks.clear();
  }
}

function isLazyReplayStore(
  store: QwpIngressReplayStore,
): store is LazyReplayStore {
  return (
    typeof store.loadReferences === "function" &&
    typeof store.readPayload === "function"
  );
}

function readSymbolDictionaryDelta(payload: Uint8Array) {
  // Preserve support for opaque/custom payloads used with the low-level API.
  if (
    payload.byteLength < QWP_HEADER_SIZE ||
    (payload[5] & QWP_FLAG_DELTA_SYMBOL_DICTIONARY) === 0
  ) {
    return undefined;
  }
  return decodeQwpIngressSymbolDictionaryDelta(payload);
}

async function analyzeRecoveredDiscardTail(
  records: readonly LoadedReplayRecord[],
  loadPayload: (record: LoadedReplayRecord) => Promise<Uint8Array>,
): Promise<RecoveredDiscardTail | undefined> {
  let boundaryIndex = -1;
  for (let index = 0; index < records.length; index++) {
    if (isRecoveredCommitBarrier(await loadPayload(records[index]))) {
      boundaryIndex = index;
    }
  }
  if (boundaryIndex === records.length - 1) return undefined;
  return {
    startSequence: records[boundaryIndex + 1].frameSequence,
    tipSequence: records[records.length - 1].frameSequence,
    predecessorSequence:
      boundaryIndex < 0 ? undefined : records[boundaryIndex].frameSequence,
  };
}

function isRecoveredCommitBarrier(payload: Uint8Array): boolean {
  try {
    const frame = decodeQwpFrame(payload);
    if ((frame.flags & QWP_FLAG_DEFER_COMMIT) !== 0) return false;
    // A durable-ACK poll is side-effect-free and cannot cover deferred data
    // before it. Treat an exact poll as transparent during the recovery scan.
    if (
      frame.flags === QWP_FLAG_DURABLE_ACK_POLL &&
      frame.tableCount === 0 &&
      frame.payloadLength === 0
    ) {
      return false;
    }
    return true;
  } catch {
    // Opaque low-level payloads and malformed QWP records are never silently
    // retired. They remain replay barriers and preserve the existing behavior.
    return true;
  }
}

async function recoverSymbolDictionary(
  records: readonly LoadedReplayRecord[],
  loadPayload: (record: LoadedReplayRecord) => Promise<Uint8Array>,
  persistedDictionary: readonly string[],
  discardTail: RecoveredDiscardTail | undefined,
  store: QwpIngressReplayStore,
  persistedDictionaryFailure?: unknown,
): Promise<readonly string[]> {
  const hasDictionaryPersistence =
    store.loadSymbolDictionary !== undefined &&
    store.appendSymbolDictionary !== undefined;
  let recoveredFromPersisted = true;
  let dictionary: string[];
  try {
    dictionary = await reconstructSymbolDictionary(
      records,
      loadPayload,
      persistedDictionary,
      discardTail,
      hasDictionaryPersistence,
      persistedDictionaryFailure,
    );
  } catch (error) {
    if (!store.replaceSymbolDictionary || persistedDictionary.length === 0) {
      throw error;
    }
    // A structurally valid sidecar can still belong to an older dictionary
    // generation. Only discard it when the committed frames independently
    // reconstruct a complete dense dictionary from ID zero.
    dictionary = await reconstructSymbolDictionary(
      records,
      loadPayload,
      [],
      discardTail,
      hasDictionaryPersistence,
      error,
    );
    recoveredFromPersisted = false;
  }
  const replacePersistedDictionary =
    persistedDictionaryFailure !== undefined || !recoveredFromPersisted;
  if (replacePersistedDictionary) {
    try {
      await store.replaceSymbolDictionary!(dictionary);
    } catch (error) {
      throw new QwpReplayDictionaryError(
        "could not replace the unusable QWP symbol dictionary from surviving frame deltas",
        error,
      );
    }
  } else if (dictionary.length > persistedDictionary.length) {
    try {
      await store.appendSymbolDictionary!(
        persistedDictionary.length,
        dictionary.slice(persistedDictionary.length),
      );
    } catch (error) {
      throw new QwpReplayDictionaryError(
        "could not heal the recovered QWP symbol dictionary from surviving frame deltas",
        error,
      );
    }
  }
  return dictionary;
}

async function reconstructSymbolDictionary(
  records: readonly LoadedReplayRecord[],
  loadPayload: (record: LoadedReplayRecord) => Promise<Uint8Array>,
  baseline: readonly string[],
  discardTail: RecoveredDiscardTail | undefined,
  hasDictionaryPersistence: boolean,
  recoveryCause?: unknown,
): Promise<string[]> {
  const dictionary = [...baseline];
  const dictionaryIds = new Map(dictionary.map((entry, id) => [entry, id]));
  for (const record of records) {
    // A wholly deferred recovery tail is retired locally and never replayed.
    // Its dictionary additions therefore cannot make a committed prefix safe.
    if (
      discardTail !== undefined &&
      record.frameSequence >= discardTail.startSequence
    ) {
      break;
    }
    let delta: ReturnType<typeof readSymbolDictionaryDelta>;
    try {
      delta = readSymbolDictionaryDelta(await loadPayload(record));
    } catch (error) {
      throw new QwpUnrecoverableReplayDictionaryError(
        `persisted QWP frame contains an invalid symbol dictionary delta [sequence=${record.frameSequence}]`,
        recoveryCause ?? error,
      );
    }
    if (!delta) continue;
    if (!hasDictionaryPersistence) {
      throw new QwpUnrecoverableReplayDictionaryError(
        "persisted QWP delta frames require a replay store with dictionary persistence",
      );
    }
    if (delta.startId > dictionary.length) {
      throw new QwpUnrecoverableReplayDictionaryError(
        `persisted QWP frame references a symbol dictionary gap that cannot be reconstructed [startId=${delta.startId}, dictionarySize=${dictionary.length}]`,
        recoveryCause,
      );
    }
    delta.entries.forEach((entry, index) => {
      const id = delta.startId + index;
      const existing = dictionary[id];
      if (existing !== undefined && existing !== entry) {
        throw new QwpUnrecoverableReplayDictionaryError(
          `persisted QWP frame conflicts with symbol dictionary at ID ${id}`,
          recoveryCause,
        );
      }
      if (id === dictionary.length) {
        const duplicateId = dictionaryIds.get(entry);
        if (duplicateId !== undefined) {
          throw new QwpUnrecoverableReplayDictionaryError(
            `persisted QWP frame assigns symbol dictionary value ${JSON.stringify(entry)} to both ID ${duplicateId} and ID ${id}`,
            recoveryCause,
          );
        }
        dictionary.push(entry);
        dictionaryIds.set(entry, id);
      }
    });
  }
  return dictionary;
}

function dictionaryCatchupFrames(
  entries: readonly string[],
  maxBatchSizeBytes?: number,
): Uint8Array[] {
  if (entries.length === 0) return [];
  if (maxBatchSizeBytes === undefined) {
    return [encodeQwpIngressSymbolDictionaryFrame(0, entries)];
  }
  const result: Uint8Array[] = [];
  let startId = 0;
  while (startId < entries.length) {
    let count = 0;
    let entriesSize = 0;
    while (startId + count < entries.length) {
      const entryLength = utf8Length(entries[startId + count]);
      const nextEntriesSize =
        entriesSize + qwpVarintSize(entryLength) + entryLength;
      const nextCount = count + 1;
      const size =
        QWP_HEADER_SIZE +
        qwpVarintSize(startId) +
        qwpVarintSize(nextCount) +
        nextEntriesSize;
      if (size > maxBatchSizeBytes) break;
      count = nextCount;
      entriesSize = nextEntriesSize;
    }
    if (count === 0) {
      const entryLength = utf8Length(entries[startId]);
      const frameLength =
        QWP_HEADER_SIZE +
        qwpVarintSize(startId) +
        qwpVarintSize(1) +
        qwpVarintSize(entryLength) +
        entryLength;
      throw new QwpCatchUpCapGapError(startId, frameLength, maxBatchSizeBytes);
    }
    result.push(
      encodeQwpIngressSymbolDictionaryFrame(
        startId,
        entries.slice(startId, startId + count),
      ),
    );
    startId += count;
  }
  return result;
}

function minimumDefined(
  first: number | undefined,
  second: number | undefined,
): number | undefined {
  return first === undefined
    ? second
    : second === undefined
      ? first
      : Math.min(first, second);
}

function validateReconnectPolicy(
  initialBackoffMs: number,
  maxBackoffMs: number,
  reconnectMaxDurationMs: number,
  maxFrameRejections: number,
  poisonMinEscalationWindowMs: number,
  catchUpCapGapMinEscalationWindowMs: number,
): void {
  validateQwpIngressReconnectBackoffs({
    reconnectInitialBackoffMs: initialBackoffMs,
    reconnectMaxBackoffMs: maxBackoffMs,
  });
  for (const [name, value] of [
    ["reconnectMaxDurationMs", reconnectMaxDurationMs],
    ["poisonMinEscalationWindowMs", poisonMinEscalationWindowMs],
    ["catchUpCapGapMinEscalationWindowMs", catchUpCapGapMinEscalationWindowMs],
  ] as const) {
    if (!Number.isFinite(value) || value < 0) {
      throw new RangeError(
        `reconnect ${name} must be a non-negative finite number`,
      );
    }
  }
  if (maxBackoffMs < initialBackoffMs) {
    throw new RangeError(
      "reconnect reconnectMaxBackoffMs must be greater than or equal to reconnectInitialBackoffMs",
    );
  }
  if (!Number.isSafeInteger(maxFrameRejections) || maxFrameRejections < 1) {
    throw new RangeError(
      "reconnect maxFrameRejections must be a positive safe integer",
    );
  }
}

function isRetryableReconnectError(error: unknown): boolean {
  if (error instanceof QwpUpgradeError) return error.retryable !== false;
  if (error instanceof QwpFailoverError) {
    return error.attempts.some((attempt) =>
      isRetryableReconnectError(attempt.error),
    );
  }
  if (
    error instanceof QwpReplayRejectedError ||
    error instanceof QwpProtocolError
  ) {
    return false;
  }
  // Replay-store errors are declared in the Node-only layer, so the journal's
  // own verdict -- structural corruption, or a slot lock another process took
  // over -- is read structurally through the `retryable` flag those classes
  // carry. Every reconnect/replay path must honour the same verdict.
  return (
    (error as { retryable?: unknown } | null | undefined)?.retryable !== false
  );
}

function isEndpointPolicyFailure(error: unknown): boolean {
  if (error instanceof QwpUpgradeError) return true;
  return (
    error instanceof QwpFailoverError &&
    error.attempts.some((attempt) => isEndpointPolicyFailure(attempt.error))
  );
}

/**
 * Whether a rejection anywhere in `error` is one every endpoint would repeat.
 *
 * `tryNextEndpoint` is the connector's own verdict on that: it is cleared only
 * for the statuses that describe the cluster rather than the node, so an
 * upgrade error without it is a configuration fault a peer cannot resolve. A
 * failover aggregate is cluster-wide as soon as one attempt is, and transport
 * failures inside it carry no verdict either way -- they are already retryable
 * on their own account.
 */
function hasClusterWideUpgradeRejection(error: unknown): boolean {
  if (error instanceof QwpUpgradeError) return error.tryNextEndpoint !== true;
  return (
    error instanceof QwpFailoverError &&
    error.attempts.some((attempt) =>
      hasClusterWideUpgradeRejection(attempt.error),
    )
  );
}

/**
 * Returns the first capability gap -- a missing durable ACK or an unconfirmed
 * owner -- only when gaps account for the whole failure. A sweep that also met
 * a transport error or a role reject may yet reach an endpoint with the
 * capability, so it is not a gap but an ordinary retryable failure.
 */
function capabilityGapCause(error: unknown): QwpCapabilityGap | undefined {
  if (
    error instanceof QwpDurableAckUnavailableError ||
    error instanceof QwpOwnedByMismatchError
  ) {
    return error;
  }
  if (!(error instanceof QwpFailoverError) || error.attempts.length === 0) {
    return undefined;
  }
  let cause: QwpCapabilityGap | undefined;
  for (const attempt of error.attempts) {
    const attemptCause = capabilityGapCause(attempt.error);
    if (!attemptCause) return undefined;
    cause ??= attemptCause;
  }
  return cause;
}

function isPrimaryUnavailableError(error: unknown): boolean {
  if (error instanceof QwpUpgradeError) {
    return error.kind === QWP_UPGRADE_ERROR_KIND.ROLE_REJECTED;
  }
  return (
    error instanceof QwpFailoverError &&
    error.attempts.length > 0 &&
    error.attempts.every((attempt) => isPrimaryUnavailableError(attempt.error))
  );
}

function reconnectDelayMs(error: unknown): number {
  return error instanceof RetriableIngressNackError ||
    error instanceof RetriableIngressConnectionError
    ? error.retryDelayMs
    : 0;
}

function isRetriableIngressStatus(status: number): boolean {
  return (
    status !== QWP_STATUS.SCHEMA_MISMATCH &&
    status !== QWP_STATUS.PARSE_ERROR &&
    status !== QWP_STATUS.SECURITY_ERROR
  );
}

function cappedExponentialBackoff(
  initialMs: number,
  maximumMs: number,
  exponent: number,
): number {
  if (initialMs === 0 || maximumMs === 0) return 0;
  return Math.min(initialMs * 2 ** Math.min(exponent, 52), maximumMs);
}

function findLastClientFrame(
  frames: readonly ReplayFrame[],
): ReplayFrame | undefined {
  for (let index = frames.length - 1; index >= 0; index--) {
    if (frames[index].clientSequence !== undefined) return frames[index];
  }
  return undefined;
}

function rewriteResponseSequence(
  payload: Uint8Array,
  sequence: bigint,
): Uint8Array {
  const translated = payload.slice();
  new DataView(
    translated.buffer,
    translated.byteOffset,
    translated.byteLength,
  ).setBigUint64(1, sequence, true);
  return translated;
}

function areTargetsCovered(
  targets: ReadonlyMap<string, bigint>,
  watermarks: ReadonlyMap<string, bigint>,
): boolean {
  for (const [table, target] of targets) {
    const watermark = watermarks.get(table);
    if (watermark === undefined || watermark < target) return false;
  }
  return true;
}

/** The union of two durable target sets, keeping each table's higher target. */
function mergeDurableTargets(
  into: ReadonlyMap<string, bigint> | undefined,
  from: ReadonlyMap<string, bigint>,
): Map<string, bigint> {
  const merged = new Map(into);
  for (const [table, target] of from) {
    const current = merged.get(table);
    if (current === undefined || target > current) merged.set(table, target);
  }
  return merged;
}
