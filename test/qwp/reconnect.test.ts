import {
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  stat,
  truncate,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  QWP_ORPHAN_FAILED_SENTINEL,
  QWP_SF_BACKPRESSURE_POLICY,
  QWP_SF_DURABILITY,
  QwpReplayStoreAppendTimeoutError,
  QwpReplayStoreBatchTooLargeError,
  QwpReplayStoreCheckpointError,
  QwpReplayStoreCorruptionError,
  QwpReplayStoreError,
  QwpReplayStoreFullError,
  QwpReplayStoreLockedError,
  QwpReplayStoreLockLostError,
  QwpReplayStoreSegmentTooLargeError,
  QwpOwnedByMismatchError,
  type QwpNodeReplayDataLossReport,
} from "../../packages/nodejs-client/src";
import {
  QWP_RECONNECT_EVENT_KIND,
  QWP_COLUMN_TYPE,
  QWP_DEFAULT_EGRESS_BUFFER_POOL_SIZE,
  QWP_EGRESS_CAPABILITY,
  QWP_EGRESS_MAX_VERSION,
  QWP_FLAG_DEFER_COMMIT,
  QWP_EGRESS_MESSAGE,
  QWP_QUERY_FLAG_COUNT_ROWS,
  QWP_QUERY_FLAG_DESIGNATED_TIMESTAMP,
  QWP_QUERY_FLAG_ERROR_POSITION,
  QWP_QUERY_FLAG_MAX_ROWS,
  QWP_QUERY_FLAG_OMIT_BINARY_VALUES,
  QWP_QUERY_FLAG_RESET_DICTIONARY,
  QWP_QUERY_FLAG_SERVICE_ACCOUNT,
  QWP_QUERY_FLAG_VARIABLES,
  QWP_QUERY_FLAG_SKIP_ROWS,
  QWP_QUERY_FLAG_STATS,
  QWP_HEADER_SIZE,
  QWP_SERVER_ROLE,
  QWP_STATUS,
  QWP_VERSION,
  QWP_SENDER_ERROR_CATEGORY,
  QWP_SENDER_ERROR_POLICY,
  QWP_UPGRADE_ERROR_KIND,
  QwpBatchTooLargeError,
  QwpByteWriter,
  QwpConnectionCloseInfo,
  QwpDurableAckUnavailableError,
  QwpFailoverError,
  type QwpSenderError,
  QwpEgressQueryError,
  QwpEgressQueryTimeoutError,
  QwpEgressRowWindowUnsupportedError,
  QwpEgressServiceAccountUnsupportedError,
  QwpEgressVariablesUnsupportedError,
  QwpEgressSessionClosedError,
  QWP_INGRESS_PROGRESS_KIND,
  QwpIngressAckAbandonedError,
  QwpIngressSessionClosedError,
  QwpHandshakeMetadata,
  QwpMemoryReplayAppendTimeoutError,
  QwpMemoryReplayBatchTooLargeError,
  QwpMemoryReplayFrameTooLargeError,
  QwpProtocolError,
  QwpSymbolDictionary,
  QwpTableBuffer,
  QwpReconnectEvent,
  QwpReconnectExhaustedError,
  QwpReplayRejectedError,
  QwpReplayDictionaryPersistenceError,
  QwpSendClosedError,
  QwpUnrecoverableReplayDictionaryError,
  QwpUpgradeError,
  encodeQwpFrame,
  encodeQwpDurableAckPollFrame,
  encodeQwpIngressFrame,
  encodeQwpQueryRequest,
  encodeQwpCredit,
  decodeQwpIngressSymbolDictionaryDelta,
  writeQwpVarint,
} from "../../packages/client-core/src/qwp";
// Internal: neither package root exports the sender factory.
import { createQwpSender } from "../../packages/client-core/src/_qwp/sender";
// Internal: neither package root exports these.
import { connectQwpEgressSession } from "../../packages/client-core/src/_qwp/egress-session";
import type { QwpBinaryConnection } from "../../packages/client-core/src/_qwp/_internal/binary-connection";
import {
  publishAndWait,
  publishTablesDeltaAndWait,
  waitForPublished,
} from "./publish-and-wait";
// Internal: neither package root exports the ingress session or its factory.
import { connectQwpNodeIngress } from "../../packages/nodejs-client/src/qwp";
import { QwpIngressSession } from "../../packages/client-core/src/_qwp/ingress-session";
// Internal: the package root does not export the orphan drainer.
import { QwpNodeOrphanDrainer } from "../../packages/nodejs-client/src/qwp-node/orphan-drainer";
import { QwpNodeAdvisoryLock } from "../../packages/nodejs-client/src/qwp-node/advisory-lock";
// Internal: the package root exports neither the store-and-forward journal nor
// the replay store contract it implements.
import {
  quarantineQwpNodeReplayStore,
  qwpSegmentFileSize,
  QwpNodeFileReplayStore,
} from "../../packages/nodejs-client/src/qwp-node/file-replay-store";
import type {
  QwpIngressReplayRecord,
  QwpIngressReplayReference,
  QwpIngressReplayStore,
} from "../../packages/client-core/src/_qwp/_internal/replay-store";
import { QwpAsyncQueue } from "../../packages/client-core/src/_qwp/_internal/async-queue";
import {
  QWP_MEMORY_REPLAY_RECORD_OVERHEAD_BYTES,
  QwpOwnedByPersistentFailureError,
  QwpReconnectingIngressConnection,
} from "../../packages/client-core/src/_qwp/_internal/reconnecting-ingress-connection";
import { validateQwpWebSocketTimeouts } from "../../packages/client-core/src/_qwp/_internal/websocket-connection";
import {
  isIgnorableQwpDirectorySyncError,
  qwpSegmentMaintenanceWorker,
} from "../../packages/nodejs-client/src/qwp-node/segment-maintenance-worker";
import { createQwpEgressFailoverConnectionFactory } from "../../packages/client-core/src/_qwp/_internal/egress-routing";
import {
  createQwpFailoverConnectionFactory,
  createQwpFailoverHealthTracker,
} from "../../packages/client-core/src/_qwp/_internal/failover";

async function expectOnlyJavaSlotLockMetadata(
  directory: string,
): Promise<void> {
  expect((await readdir(directory)).sort()).toEqual([".lock", ".lock.pid"]);
}

function ingressResponse(
  status: number,
  sequence: bigint,
  tables: readonly [string, bigint][] = [],
): Uint8Array {
  const writer = new QwpByteWriter()
    .writeUint8(status)
    .writeBigUint64(sequence);
  if (status === QWP_STATUS.OK) writeIngressTables(writer, tables);
  else writer.writeUint16(0);
  return writer.toUint8Array();
}

function durableResponse(tables: readonly [string, bigint][]): Uint8Array {
  const writer = new QwpByteWriter().writeUint8(QWP_STATUS.DURABLE_ACK);
  writeIngressTables(writer, tables);
  return writer.toUint8Array();
}

function writeIngressTables(
  writer: QwpByteWriter,
  tables: readonly [string, bigint][],
): void {
  writer.writeUint16(tables.length);
  for (const [name, transaction] of tables) {
    const bytes = new TextEncoder().encode(name);
    writer
      .writeUint16(bytes.length)
      .writeBytes(bytes)
      .writeBigInt64(transaction);
  }
}

function writeUint16String(writer: QwpByteWriter, value: string): void {
  const bytes = new TextEncoder().encode(value);
  writer.writeUint16(bytes.length).writeBytes(bytes);
}

function serverInfo(
  node: string,
  role: number = QWP_SERVER_ROLE.STANDALONE,
  zone?: string,
  capabilities: number = QWP_EGRESS_CAPABILITY.QUERY_FLAGS,
  cluster = "cluster",
): Uint8Array {
  const advertisedCapabilities =
    capabilities | (zone === undefined ? 0 : QWP_EGRESS_CAPABILITY.ZONE);
  const payload = new QwpByteWriter()
    .writeUint8(QWP_EGRESS_MESSAGE.SERVER_INFO)
    .writeUint8(role)
    .writeBigUint64(1n)
    .writeUint32(advertisedCapabilities)
    .writeBigInt64(123n);
  writeUint16String(payload, cluster);
  writeUint16String(payload, node);
  if (zone !== undefined) writeUint16String(payload, zone);
  return encodeQwpFrame(payload.toUint8Array());
}

function emptyResultBatch(requestId = 0n, batchSequence = 0): Uint8Array {
  const payload = new QwpByteWriter()
    .writeUint8(QWP_EGRESS_MESSAGE.RESULT_BATCH)
    .writeBigUint64(requestId);
  writeQwpVarint(payload, batchSequence);
  writeQwpVarint(payload, 0); // table name
  writeQwpVarint(payload, 0); // row count
  if (batchSequence === 0) writeQwpVarint(payload, 0); // column count
  return encodeQwpFrame(payload.toUint8Array(), 0, 1);
}

/** A batch declaring a column type no QWP client build knows how to decode. */
function undecodableResultBatch(requestId = 0n): Uint8Array {
  const payload = new QwpByteWriter()
    .writeUint8(QWP_EGRESS_MESSAGE.RESULT_BATCH)
    .writeBigUint64(requestId);
  writeQwpVarint(payload, 0); // batch sequence
  writeQwpVarint(payload, 0); // table name
  writeQwpVarint(payload, 1); // row count
  writeQwpVarint(payload, 1); // column count
  writeQwpVarint(payload, 1);
  payload.writeUint8(0x63); // column name "c"
  payload.writeUint8(0xfe); // column type
  payload.writeUint8(0x00); // encoding
  return encodeQwpFrame(payload.toUint8Array(), 0, 1);
}

function resultEnd(
  requestId = 0n,
  finalSequence = 0n,
  totalRows = 0n,
): Uint8Array {
  const payload = new QwpByteWriter()
    .writeUint8(QWP_EGRESS_MESSAGE.RESULT_END)
    .writeBigUint64(requestId);
  writeQwpVarint(payload, finalSequence);
  writeQwpVarint(payload, totalRows);
  return encodeQwpFrame(payload.toUint8Array());
}

function symbolTable(symbol: string): QwpTableBuffer {
  const table = new QwpTableBuffer("trades");
  table
    .getOrCreateColumn("symbol", QWP_COLUMN_TYPE.SYMBOL)!
    .values.push(symbol);
  table.nextRow();
  return table;
}

function symbolRows(symbols: readonly string[]): QwpTableBuffer {
  const table = new QwpTableBuffer("trades");
  for (const symbol of symbols) {
    table
      .getOrCreateColumn("symbol", QWP_COLUMN_TYPE.SYMBOL)!
      .values.push(symbol);
    table.nextRow();
  }
  return table;
}

class FakeConnection implements QwpBinaryConnection {
  readonly messages: AsyncIterable<Uint8Array>;
  readonly sent: Uint8Array[] = [];
  readonly closed: Promise<QwpConnectionCloseInfo>;
  private readonly incoming = new QwpAsyncQueue<Uint8Array>();
  private readonly resolveClosed: (info: QwpConnectionCloseInfo) => void;
  private closedSettled = false;
  onSend?: (payload: Uint8Array) => Promise<void>;

  constructor(
    readonly endpoint: string,
    readonly handshake: QwpHandshakeMetadata = { qwpVersion: 1 },
  ) {
    this.messages = this.incoming;
    let resolveClosed!: (info: QwpConnectionCloseInfo) => void;
    this.closed = new Promise((resolve) => {
      resolveClosed = resolve;
    });
    this.resolveClosed = resolveClosed;
  }

  send(payload: Uint8Array): Promise<void> {
    this.sent.push(payload.slice());
    return this.onSend?.(payload) ?? Promise.resolve();
  }

  close(code = 1000, reason = ""): Promise<void> {
    this.finish({ code, reason, wasClean: code === 1000 });
    return Promise.resolve();
  }

  receive(payload: Uint8Array): void {
    this.incoming.push(payload);
  }

  drop(code = 1006, reason = "connection lost"): void {
    this.finish({ code, reason, wasClean: false });
  }

  transportError(): void {
    this.incoming.fail(new Error("WebSocket transport error"));
  }

  private finish(info: QwpConnectionCloseInfo): void {
    if (this.closedSettled) return;
    this.closedSettled = true;
    this.incoming.end();
    this.resolveClosed(info);
  }
}

/** The version byte of the QWP header, after the four-byte magic. */
const FRAME_VERSION_OFFSET = 4;
/** The payload length of the QWP header, a uint32 after the table count. */
const FRAME_PAYLOAD_LENGTH_OFFSET = 8;

/**
 * Appends the `service_account` a server reports to a whole RESULT_END,
 * EXEC_DONE or QUERY_ERROR frame: UTF-8 after its length as a varint, "" for
 * the user.
 */
function reportingServiceAccount(
  frame: Uint8Array,
  account: string,
): Uint8Array {
  const writer = new QwpByteWriter();
  const name = new TextEncoder().encode(account);
  writeQwpVarint(writer, name.length);
  writer.writeBytes(name);
  const trailer = writer.toUint8Array();
  const grown = new Uint8Array(frame.length + trailer.length);
  grown.set(frame);
  grown.set(trailer, frame.length);
  new DataView(grown.buffer).setUint32(
    FRAME_PAYLOAD_LENGTH_OFFSET,
    grown.length - QWP_HEADER_SIZE,
    true,
  );
  return grown;
}

/**
 * A connection to a server that negotiated QWP `version`: every frame it
 * receives carries that version, SERVER_INFO included, as every frame of
 * such a server does.
 */
class VersionedFakeConnection extends FakeConnection {
  /**
   * The account the server reports, as one does after each query of a
   * version 3 connection with QUERY_FLAGS, on which the session names its
   * account with every query: each RESULT_END, EXEC_DONE and QUERY_ERROR
   * received then ends with it. Undefined receives the frames as built.
   */
  serviceAccountReport?: string;

  constructor(
    endpoint: string,
    private readonly version: number,
  ) {
    super(endpoint, { qwpVersion: version });
  }

  override receive(payload: Uint8Array): void {
    const kind = payload[QWP_HEADER_SIZE];
    const frame =
      this.serviceAccountReport !== undefined &&
      (kind === QWP_EGRESS_MESSAGE.RESULT_END ||
        kind === QWP_EGRESS_MESSAGE.EXEC_DONE ||
        kind === QWP_EGRESS_MESSAGE.QUERY_ERROR)
        ? reportingServiceAccount(payload, this.serviceAccountReport)
        : payload.slice();
    frame[FRAME_VERSION_OFFSET] = this.version;
    super.receive(frame);
  }
}

/**
 * A connection that can PING, as Node's can. A ping delivers the durable
 * progress staged in `uploaded`, since QuestDB reports durable progress only
 * in reply to inbound traffic.
 */
class DurablePollConnection extends FakeConnection {
  pings = 0;
  uploaded?: [string, bigint][];

  ping(): Promise<void> {
    this.pings++;
    if (this.uploaded) this.receive(durableResponse(this.uploaded));
    this.uploaded = undefined;
    return Promise.resolve();
  }
}

class TrackingReplayStore implements QwpIngressReplayStore {
  readonly records = new Map<bigint, Uint8Array>();
  closeCount = 0;

  async load(): Promise<readonly QwpIngressReplayRecord[]> {
    return Array.from(this.records, ([frameSequence, payload]) => ({
      frameSequence,
      payload,
    }));
  }

  async append(record: QwpIngressReplayRecord): Promise<void> {
    this.records.set(record.frameSequence, record.payload.slice());
  }

  async acknowledgeThrough(frameSequence: bigint): Promise<void> {
    for (const sequence of this.records.keys()) {
      if (sequence <= frameSequence) this.records.delete(sequence);
    }
  }

  async close(): Promise<void> {
    this.closeCount++;
  }
}

/** Mirrors QwpNodeFileReplayStore.close() rethrowing a teardown failure. */
class CloseFaultStore extends TrackingReplayStore {
  closeAttempts = 0;

  override async close(): Promise<void> {
    this.closeAttempts++;
    throw new Error("could not release QWP advisory lock");
  }
}

/** Fails the next acknowledgeThrough() once armed, before it trims anything. */
class AckFaultStore extends TrackingReplayStore {
  failNextAck = false;
  ackFailures = 0;

  constructor(private readonly faultMessage: string) {
    super();
  }

  override async acknowledgeThrough(frameSequence: bigint): Promise<void> {
    if (this.failNextAck) {
      this.failNextAck = false;
      this.ackFailures++;
      throw new QwpReplayStoreError(this.faultMessage);
    }
    return super.acknowledgeThrough(frameSequence);
  }
}

/** Holds the next acknowledgeThrough() open until release() once armed. */
class GatedAckStore extends TrackingReplayStore {
  private gate?: Promise<void>;
  private openGate?: () => void;
  gated = false;

  holdNextAck(): void {
    this.gate = new Promise((resolve) => {
      this.openGate = resolve;
    });
  }

  release(): void {
    this.openGate?.();
  }

  override async acknowledgeThrough(frameSequence: bigint): Promise<void> {
    const gate = this.gate;
    this.gate = undefined;
    if (gate) {
      this.gated = true;
      await gate;
    }
    return super.acknowledgeThrough(frameSequence);
  }
}

class LazyTrackingReplayStore extends TrackingReplayStore {
  readonly reads: bigint[] = [];
  loadCalls = 0;

  override async load(): Promise<readonly QwpIngressReplayRecord[]> {
    this.loadCalls++;
    throw new Error("eager replay load must not be used");
  }

  async loadReferences(): Promise<readonly QwpIngressReplayReference[]> {
    return Array.from(this.records, ([frameSequence, payload]) => ({
      frameSequence,
      payloadLength: payload.byteLength,
    }));
  }

  async readPayload(frameSequence: bigint): Promise<Uint8Array> {
    this.reads.push(frameSequence);
    const payload = this.records.get(frameSequence);
    if (!payload) throw new Error(`missing replay frame ${frameSequence}`);
    return payload.slice();
  }
}

class FailOnceDictionaryReplayStore extends TrackingReplayStore {
  readonly symbols: string[] = [];
  appendAttempts = 0;

  constructor(private readonly failOnAppendAttempt = 1) {
    super();
  }

  override async append(record: QwpIngressReplayRecord): Promise<void> {
    this.appendAttempts++;
    if (this.appendAttempts === this.failOnAppendAttempt) {
      throw new Error("journal is full");
    }
    await super.append(record);
  }

  async loadSymbolDictionary(): Promise<readonly string[]> {
    return this.symbols.slice();
  }

  async appendSymbolDictionary(
    startId: number,
    entries: readonly string[],
  ): Promise<void> {
    if (startId !== this.symbols.length) throw new Error("dictionary gap");
    this.symbols.push(...entries);
  }
}

/** Rejects sequence holes the way QwpNodeFileReplayStore does. */
class ContiguousReplayStore extends TrackingReplayStore {
  appendAttempts = 0;
  private lastSequence?: bigint;

  constructor(private readonly failOnAppendAttempt = 1) {
    super();
  }

  override async append(record: QwpIngressReplayRecord): Promise<void> {
    this.appendAttempts++;
    if (this.appendAttempts === this.failOnAppendAttempt) {
      throw new Error("journal is full");
    }
    const expected =
      this.lastSequence === undefined ? 0n : this.lastSequence + 1n;
    if (record.frameSequence !== expected) {
      throw new Error(
        "QWP store-and-forward sequence must be contiguous " +
          `[previous=${this.lastSequence ?? -1n}, received=${record.frameSequence}]`,
      );
    }
    this.lastSequence = record.frameSequence;
    await super.append(record);
  }
}

class FailingDictionaryPersistenceReplayStore extends TrackingReplayStore {
  appendSymbolDictionaryCalls = 0;

  async loadSymbolDictionary(): Promise<readonly string[]> {
    return [];
  }

  async appendSymbolDictionary(): Promise<void> {
    this.appendSymbolDictionaryCalls++;
    throw new Error("symbol dictionary disk is full");
  }
}

describe("QWP endpoint failover", () => {
  it("shares live health without sharing concurrent sweep cursors", async () => {
    const tracker = createQwpFailoverHealthTracker("primary", ["secondary"]);
    const attempts: string[] = [];
    const createFactory = (walker: string) =>
      createQwpFailoverConnectionFactory(
        "primary",
        ["secondary"],
        async (endpoint) => {
          attempts.push(`${walker}:${endpoint}`);
          return new FakeConnection(String(endpoint));
        },
        { healthTracker: tracker },
      );
    const first = createFactory("first");
    const second = createFactory("second");

    await Promise.all([first(), second()]);
    expect(attempts).toEqual(["first:primary", "second:primary"]);

    const primary = await first();
    primary.deprioritizeEndpoint!();
    const sharedObservation = await second();
    expect(sharedObservation.endpoint).toBe("secondary");
  });

  it("keeps only the newest same-zone success sticky across resets", () => {
    const tracker = createQwpFailoverHealthTracker(
      "older-local",
      ["newer-local", "remote"],
      { target: "replica", zone: "zone-a" },
    );
    tracker.recordZone(0, "zone-a");
    tracker.recordSuccess(0);
    tracker.recordZone(1, "zone-a");
    tracker.recordSuccess(1);
    tracker.recordZone(2, "zone-b");
    tracker.recordSuccess(2);

    tracker.forgetClassifications();
    const cursor = tracker.newRoundCursor();
    expect([
      cursor.next(),
      cursor.next(),
      cursor.next(),
      cursor.next(),
    ]).toEqual([1, 0, 2, undefined]);
  });

  it("lets background walkers retain shared classifications across sweeps", async () => {
    const run = async (resetClassificationsAfterExhaustion: boolean) => {
      const attempts: string[] = [];
      const factory = createQwpFailoverConnectionFactory(
        "topology-reject",
        ["transport-error"],
        async (endpoint) => {
          attempts.push(String(endpoint));
          if (endpoint === "topology-reject") {
            throw new QwpUpgradeError("wrong role", {
              kind: QWP_UPGRADE_ERROR_KIND.ROLE_REJECTED,
              retryable: true,
              tryNextEndpoint: true,
              serverRole: "REPLICA",
            });
          }
          throw new Error("unreachable");
        },
        { resetClassificationsAfterExhaustion },
      );
      await expect(factory()).rejects.toBeDefined();
      attempts.length = 0;
      await expect(factory()).rejects.toBeDefined();
      return attempts;
    };

    await expect(run(true)).resolves.toEqual([
      "topology-reject",
      "transport-error",
    ]);
    await expect(run(false)).resolves.toEqual([
      "transport-error",
      "topology-reject",
    ]);
  });

  it("keeps a healthy endpoint sticky until a mid-stream failure", async () => {
    const attempts: string[] = [];
    let primaryAvailable = false;
    let lastSecondary: FakeConnection | undefined;
    const factory = createQwpFailoverConnectionFactory(
      "primary",
      ["secondary"],
      async (endpoint) => {
        attempts.push(String(endpoint));
        if (endpoint === "primary" && !primaryAvailable) {
          throw new QwpUpgradeError("primary unavailable", {
            kind: QWP_UPGRADE_ERROR_KIND.TRANSPORT,
            retryable: true,
            tryNextEndpoint: true,
          });
        }
        const connection = new FakeConnection(String(endpoint));
        if (endpoint === "secondary") lastSecondary = connection;
        return connection;
      },
    );

    await expect(factory()).resolves.toMatchObject({ endpoint: "secondary" });
    primaryAvailable = true;
    const healthy = await factory();
    expect(healthy).toMatchObject({ endpoint: "secondary" });
    lastSecondary!.drop();
    await Promise.resolve();
    await expect(factory()).resolves.toMatchObject({ endpoint: "primary" });
    expect(attempts).toEqual(["primary", "secondary", "secondary", "primary"]);
  });

  it("validates target roles and continues the same endpoint sweep", async () => {
    const attempts: string[] = [];
    const primary = new FakeConnection("primary", {
      qwpVersion: 1,
      serverRole: "PRIMARY",
      serverZone: "eu-west-1b",
    });
    const replica = new FakeConnection("replica", {
      qwpVersion: 1,
      serverRole: "REPLICA",
      serverZone: "eu-west-1a",
    });
    const factory = createQwpFailoverConnectionFactory(
      "primary",
      ["replica"],
      async (endpoint) => {
        attempts.push(String(endpoint));
        return endpoint === "primary" ? primary : replica;
      },
      { target: "replica", zone: "EU-WEST-1A" },
    );

    await expect(factory()).resolves.toMatchObject({ endpoint: "replica" });
    await expect(primary.closed).resolves.toMatchObject({ code: 1000 });
    expect(attempts).toEqual(["primary", "replica"]);
  });

  it("ranks health before zone and zone before endpoint order", async () => {
    const attempts: string[] = [];
    const factory = createQwpFailoverConnectionFactory(
      "remote",
      ["local"],
      async (endpoint) => {
        attempts.push(String(endpoint));
        return new FakeConnection(String(endpoint), {
          qwpVersion: 1,
          serverRole: "REPLICA",
          serverZone: endpoint === "remote" ? "eu-west-1b" : "eu-west-1a",
        });
      },
      { target: "replica", zone: "eu-west-1a" },
    );

    await expect(factory()).resolves.toMatchObject({ endpoint: "remote" });
    await expect(factory()).resolves.toMatchObject({ endpoint: "remote" });
    expect(attempts).toEqual(["remote", "remote"]);

    const rejectedAttempts: string[] = [];
    const rejected = createQwpFailoverConnectionFactory(
      "remote",
      ["local"],
      async (endpoint) => {
        rejectedAttempts.push(String(endpoint));
        throw new QwpUpgradeError("role rejected", {
          kind: QWP_UPGRADE_ERROR_KIND.ROLE_REJECTED,
          retryable: true,
          tryNextEndpoint: true,
          serverRole: "PRIMARY",
          serverZone: endpoint === "remote" ? "eu-west-1b" : "eu-west-1a",
        });
      },
      { target: "replica", zone: "eu-west-1a" },
    );
    await expect(rejected()).rejects.toBeDefined();
    rejectedAttempts.length = 0;
    await expect(rejected()).rejects.toBeDefined();
    expect(rejectedAttempts).toEqual(["local", "remote"]);
  });

  it("demotes an endpoint when a send fails before the socket closes", async () => {
    const attempts: string[] = [];
    const primary = new FakeConnection("primary");
    vi.spyOn(primary, "send").mockRejectedValueOnce(new Error("send failed"));
    const factory = createQwpFailoverConnectionFactory(
      "primary",
      ["secondary"],
      async (endpoint) => {
        attempts.push(String(endpoint));
        return endpoint === "primary"
          ? primary
          : new FakeConnection("secondary");
      },
    );

    const connection = await factory();
    await expect(connection.send(Uint8Array.of(1))).rejects.toThrow(
      "send failed",
    );
    await expect(factory()).resolves.toMatchObject({ endpoint: "secondary" });
    expect(attempts).toEqual(["primary", "secondary"]);
  });

  it("rotates away from an endpoint that responds NOT_WRITABLE", async () => {
    const attempts: string[] = [];
    const connections: FakeConnection[] = [];
    const factory = createQwpFailoverConnectionFactory(
      "primary",
      ["secondary"],
      async (endpoint) => {
        attempts.push(String(endpoint));
        const connection = new FakeConnection(String(endpoint));
        connections.push(connection);
        return connection;
      },
    );
    const session = await QwpIngressSession.connect(factory, {
      reconnect: {
        reconnectInitialBackoffMs: 0,
        reconnectMaxBackoffMs: 0,
      },
    });

    const pending = publishAndWait(session, Uint8Array.of(9));
    const primary = connections[0];
    await vi.waitFor(() => expect(primary.sent).toHaveLength(1));
    primary.receive(ingressResponse(QWP_STATUS.NOT_WRITABLE, 0n));
    await vi.waitFor(() =>
      expect(
        connections.find((connection) => connection.endpoint === "secondary")
          ?.sent,
      ).toHaveLength(1),
    );
    const secondary = connections.find(
      (connection) => connection.endpoint === "secondary",
    )!;
    secondary.receive(ingressResponse(QWP_STATUS.OK, 0n));

    await expect(pending).resolves.toBe(0n);
    expect(attempts).toEqual(["primary", "secondary"]);
    await session.close();
  });

  it("rotates after a preferred endpoint closes cleanly before its ACK", async () => {
    const attempts: string[] = [];
    const connections: FakeConnection[] = [];
    const factory = createQwpFailoverConnectionFactory(
      "primary",
      ["secondary"],
      async (endpoint) => {
        attempts.push(String(endpoint));
        const connection = new FakeConnection(String(endpoint));
        connections.push(connection);
        return connection;
      },
    );
    const session = await QwpIngressSession.connect(factory, {
      reconnect: {
        reconnectInitialBackoffMs: 0,
        reconnectMaxBackoffMs: 0,
      },
    });

    const pending = publishAndWait(session, Uint8Array.of(9));
    const primary = connections[0];
    await vi.waitFor(() => expect(primary.sent).toHaveLength(1));
    // Invoke the underlying connection directly to model a peer-initiated
    // clean WebSocket closing handshake rather than an owner-requested close.
    await primary.close(1000, "server restart");
    await vi.waitFor(() =>
      expect(
        connections.find((connection) => connection.endpoint === "secondary")
          ?.sent,
      ).toHaveLength(1),
    );
    const secondary = connections.find(
      (connection) => connection.endpoint === "secondary",
    )!;
    secondary.receive(ingressResponse(QWP_STATUS.OK, 0n));

    await expect(pending).resolves.toBe(0n);
    expect(attempts).toEqual(["primary", "secondary"]);
    await session.close();
  });

  it("uses a NOT_WRITABLE endpoint only after other endpoints fail", async () => {
    const attempts: string[] = [];
    let secondaryAvailable = true;
    const factory = createQwpFailoverConnectionFactory(
      "primary",
      ["secondary"],
      async (endpoint) => {
        attempts.push(String(endpoint));
        if (endpoint === "secondary" && !secondaryAvailable) {
          throw new Error("secondary unavailable");
        }
        return new FakeConnection(String(endpoint));
      },
    );

    const primary = await factory();
    primary.deprioritizeEndpoint!();
    secondaryAvailable = false;
    await expect(factory()).resolves.toMatchObject({ endpoint: "primary" });
    expect(attempts).toEqual(["primary", "secondary", "primary"]);
  });

  it("uses SERVER_INFO for browser-compatible role validation", async () => {
    const primary = new FakeConnection("primary");
    primary.receive(serverInfo("primary", QWP_SERVER_ROLE.PRIMARY, "zone-b"));
    const replica = new FakeConnection("replica");
    replica.receive(serverInfo("replica", QWP_SERVER_ROLE.REPLICA, "zone-a"));
    const factory = createQwpEgressFailoverConnectionFactory(
      "primary",
      ["replica"],
      async (endpoint) => (endpoint === "primary" ? primary : replica),
      { target: "replica", zone: "zone-a" },
      100,
    );

    const connection = await factory();
    expect(connection.endpoint).toBe("replica");
    expect(connection.handshake).toMatchObject({
      serverRole: "REPLICA",
      serverZone: "zone-a",
    });
    const first = await connection.messages[Symbol.asyncIterator]().next();
    expect(first.done).toBe(false);
    await expect(primary.closed).resolves.toMatchObject({ code: 1000 });
  });

  it("does not leak invalid credentials to another endpoint", async () => {
    const attempts: string[] = [];
    const authenticationError = new QwpUpgradeError("unauthorized", {
      kind: QWP_UPGRADE_ERROR_KIND.AUTHENTICATION,
      retryable: false,
      tryNextEndpoint: false,
    });
    const factory = createQwpFailoverConnectionFactory(
      "primary",
      ["secondary"],
      async (endpoint) => {
        attempts.push(String(endpoint));
        throw authenticationError;
      },
    );

    await expect(factory()).rejects.toBe(authenticationError);
    expect(attempts).toEqual(["primary"]);
  });

  it("reports each failed endpoint before trying the next one", async () => {
    // The session raises endpoint-attempt-failed from these reports. Reporting
    // the endpoints only when the sweep ends would delay each one by every
    // endpoint after it, connect timeouts included.
    const log: string[] = [];
    const factory = createQwpFailoverConnectionFactory(
      "primary",
      ["secondary", "tertiary"],
      async (endpoint) => {
        log.push(`connect ${endpoint}`);
        if (endpoint === "tertiary") return new FakeConnection("tertiary");
        throw new Error(`${endpoint} unreachable`);
      },
    );

    await expect(
      factory(undefined, (endpoint, error) =>
        log.push(`failed ${endpoint}: ${(error as Error).message}`),
      ),
    ).resolves.toMatchObject({ endpoint: "tertiary" });
    expect(log).toEqual([
      "connect primary",
      "failed primary: primary unreachable",
      "connect secondary",
      "failed secondary: secondary unreachable",
      "connect tertiary",
    ]);
  });

  it("does not report the endpoints of an aborted sweep", async () => {
    // An abort is the session closing or its deadline expiring, not a verdict
    // on any endpoint, so the attempts it ends are not endpoint failures.
    const abort = new AbortController();
    const reported: string[] = [];
    const factory = createQwpFailoverConnectionFactory(
      "primary",
      ["secondary"],
      async (endpoint, signal) => {
        if (endpoint === "primary") abort.abort();
        if (signal?.aborted) throw new Error("aborted");
        return new FakeConnection(String(endpoint));
      },
    );

    await expect(
      factory(abort.signal, (endpoint) => reported.push(String(endpoint))),
    ).rejects.toBeInstanceOf(QwpFailoverError);
    expect(reported).toEqual([]);
  });
});

describe("QWP reconnect timer bounds", () => {
  const timerCeiling = 0x7fffffff;
  const overTimerCeiling = timerCeiling + 1;

  it.each([
    [
      "reconnectInitialBackoffMs",
      { reconnectInitialBackoffMs: overTimerCeiling },
    ],
    [
      "reconnectMaxBackoffMs",
      { reconnectInitialBackoffMs: 1, reconnectMaxBackoffMs: overTimerCeiling },
    ],
  ] as const)(
    "rejects an ingress %s above the host timer ceiling before ownership transfer",
    async (name, reconnect) => {
      const factory = vi.fn(async () => new FakeConnection("primary"));
      const replayStore = new TrackingReplayStore();
      const load = vi.spyOn(replayStore, "load");
      const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
      try {
        await expect(
          QwpIngressSession.connect(factory, { reconnect, replayStore }),
        ).rejects.toThrow(
          `reconnect ${name} must be no greater than ${timerCeiling}`,
        );
        expect(factory).not.toHaveBeenCalled();
        expect(load).not.toHaveBeenCalled();
        expect(replayStore.closeCount).toBe(0);
        expect(setTimeoutSpy).not.toHaveBeenCalled();
      } finally {
        setTimeoutSpy.mockRestore();
      }
    },
  );

  it.each([
    [
      "failoverBackoffInitialMs",
      { failoverBackoffInitialMs: overTimerCeiling },
    ],
    [
      "failoverBackoffMaxMs",
      { failoverBackoffInitialMs: 1, failoverBackoffMaxMs: overTimerCeiling },
    ],
  ] as const)(
    "rejects an egress %s above the host timer ceiling before connecting",
    async (name, reconnect) => {
      const factory = vi.fn(async () => new FakeConnection("primary"));
      const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
      try {
        await expect(
          connectQwpEgressSession(factory, { reconnect }),
        ).rejects.toThrow(
          `reconnect ${name} must be no greater than ${timerCeiling}`,
        );
        expect(factory).not.toHaveBeenCalled();
        expect(setTimeoutSpy).not.toHaveBeenCalled();
      } finally {
        setTimeoutSpy.mockRestore();
      }
    },
  );

  it("accepts the timer ceiling and longer non-backoff windows for ingress", async () => {
    const connection = new FakeConnection("primary");
    const session = await QwpIngressSession.connect(async () => connection, {
      reconnect: {
        reconnectInitialBackoffMs: timerCeiling,
        reconnectMaxBackoffMs: timerCeiling,
        reconnectMaxDurationMs: overTimerCeiling,
        poisonMinEscalationWindowMs: overTimerCeiling,
      },
      catchUpCapGapMinEscalationWindowMs: overTimerCeiling,
    });
    await session.close();
    await expect(connection.closed).resolves.toMatchObject({ wasClean: true });
  });

  it("accepts the timer ceiling and longer maxDuration for egress", async () => {
    const connection = new FakeConnection("primary");
    const session = await connectQwpEgressSession(
      async () => {
        queueMicrotask(() => connection.receive(serverInfo("primary")));
        return connection;
      },
      {
        reconnect: {
          failoverBackoffInitialMs: timerCeiling,
          failoverBackoffMaxMs: timerCeiling,
          failoverMaxDurationMs: overTimerCeiling,
        },
      },
    );
    await session.close();
    await expect(connection.closed).resolves.toMatchObject({ wasClean: true });
  });

  // Every option below hands its value straight to a raw setTimeout/setInterval.
  // Hosts clamp a delay above the ceiling to ~1ms, so accepting one inverts the
  // request: the longest budget a caller can ask for becomes the shortest.
  it.each([
    [
      "ackTimeoutMs",
      { ackTimeoutMs: overTimerCeiling },
      `ackTimeoutMs must be a positive finite number no greater than ${timerCeiling}`,
    ],
    [
      "durableAckKeepaliveMs",
      { durableAckKeepaliveMs: overTimerCeiling },
      `durableAckKeepaliveMs must be a non-negative finite number no greater than ${timerCeiling}`,
    ],
  ] as const)(
    "rejects an ingress %s above the host timer ceiling before any timer is armed",
    async (_name, options, message) => {
      const factory = vi.fn(async () => new FakeConnection("primary"));
      const replayStore = new TrackingReplayStore();
      const load = vi.spyOn(replayStore, "load");
      const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
      try {
        await expect(
          QwpIngressSession.connect(factory, { ...options, replayStore }),
        ).rejects.toThrow(message);
        expect(factory).not.toHaveBeenCalled();
        expect(load).not.toHaveBeenCalled();
        expect(setTimeoutSpy).not.toHaveBeenCalled();
      } finally {
        setTimeoutSpy.mockRestore();
      }
    },
  );

  it("accepts ingress timer options at the inclusive ceiling, and zero", async () => {
    const connection = new FakeConnection("primary");
    const session = await QwpIngressSession.connect(async () => connection, {
      ackTimeoutMs: timerCeiling,
      durableAckKeepaliveMs: 0,
    });
    await session.close();
    await expect(connection.closed).resolves.toMatchObject({ wasClean: true });
  });

  it.each([
    [
      "serverInfoTimeoutMs",
      { serverInfoTimeoutMs: overTimerCeiling },
      `serverInfoTimeoutMs must be a positive finite number no greater than ${timerCeiling}`,
    ],
    [
      "queryTimeoutMs",
      { queryTimeoutMs: overTimerCeiling },
      `queryTimeoutMs must be a non-negative finite number no greater than ${timerCeiling}`,
    ],
    [
      "cancelDrainTimeoutMs",
      { cancelDrainTimeoutMs: overTimerCeiling },
      `cancelDrainTimeoutMs must be a positive finite number no greater than ${timerCeiling}`,
    ],
  ] as const)(
    "rejects an egress %s above the host timer ceiling before connecting",
    async (_name, options, message) => {
      const factory = vi.fn(async () => new FakeConnection("primary"));
      const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
      try {
        await expect(connectQwpEgressSession(factory, options)).rejects.toThrow(
          message,
        );
        expect(factory).not.toHaveBeenCalled();
        expect(setTimeoutSpy).not.toHaveBeenCalled();
      } finally {
        setTimeoutSpy.mockRestore();
      }
    },
  );

  it("accepts egress timer options at the inclusive ceiling, and zero", async () => {
    const connection = new FakeConnection("primary");
    const session = await connectQwpEgressSession(
      async () => {
        queueMicrotask(() => connection.receive(serverInfo("primary")));
        return connection;
      },
      {
        serverInfoTimeoutMs: timerCeiling,
        queryTimeoutMs: 0,
        cancelDrainTimeoutMs: timerCeiling,
      },
    );
    await session.close();
    await expect(connection.closed).resolves.toMatchObject({ wasClean: true });
  });

  it("rejects an over-ceiling explicit ACK-wait timeout argument", async () => {
    const connection = new FakeConnection("primary");
    const session = await QwpIngressSession.connect(async () => connection, {});
    try {
      await expect(session.waitForAck(1n, overTimerCeiling)).rejects.toThrow(
        `QWP ACK watermark timeout must be finite and no greater than ${timerCeiling}`,
      );
    } finally {
      await session.close();
    }
  });
});

describe("QWP connection events", () => {
  // The kinds, and the order they fire in, are the connection-listener contract
  // the Java, Rust, Go and Python clients share.
  const summary = (events: readonly QwpReconnectEvent[]) =>
    events.map(({ kind, attempt, endpoint }) => ({ kind, attempt, endpoint }));
  const unauthorized = (url?: string) =>
    new QwpUpgradeError("unauthorized", {
      kind: QWP_UPGRADE_ERROR_KIND.AUTHENTICATION,
      retryable: false,
      tryNextEndpoint: false,
      statusCode: 401,
      url,
    });

  it("reports each failed endpoint, then the failed sweep", async () => {
    const events: QwpReconnectEvent[] = [];
    let opens = 0;
    const factory = createQwpFailoverConnectionFactory(
      "ws://alice:s3cr3t@primary:9000/write/v4",
      ["ws://alice:s3cr3t@secondary:9000/write/v4"],
      async (endpoint) => {
        // The first sweep finds both endpoints down; the second connects.
        if (++opens <= 2) throw new Error("connection refused");
        return new FakeConnection(String(endpoint));
      },
    );
    const session = await QwpIngressSession.connect(factory, {
      reconnect: {
        reconnectInitialBackoffMs: 0,
        reconnectMaxBackoffMs: 0,
        onEvent: (event) => events.push(event),
      },
    });

    await vi.waitFor(() => expect(events).toHaveLength(4));
    const primary = "ws://primary:9000/write/v4";
    const secondary = "ws://secondary:9000/write/v4";
    expect(summary(events)).toEqual([
      {
        kind: QWP_RECONNECT_EVENT_KIND.ENDPOINT_ATTEMPT_FAILED,
        attempt: 1,
        endpoint: primary,
      },
      {
        kind: QWP_RECONNECT_EVENT_KIND.ENDPOINT_ATTEMPT_FAILED,
        attempt: 1,
        endpoint: secondary,
      },
      {
        kind: QWP_RECONNECT_EVENT_KIND.ALL_ENDPOINTS_UNREACHABLE,
        attempt: 1,
        endpoint: secondary,
      },
      {
        kind: QWP_RECONNECT_EVENT_KIND.CONNECTED,
        attempt: 0,
        endpoint: primary,
      },
    ]);
    expect(events[2].cause).toBeInstanceOf(QwpFailoverError);
    // The endpoint-attempt-failed events carry the configured endpoint, which
    // is where a credential would be.
    expect(JSON.stringify(events)).not.toContain("s3cr3t");
    await session.close();
  });

  it("reports an authentication rejection as auth-failed alone", async () => {
    // The rejection ends the sweep at the endpoint that returned it, so it
    // takes the place of all-endpoints-unreachable rather than preceding it.
    const events: QwpReconnectEvent[] = [];
    const attempts: string[] = [];
    const rejection = unauthorized();
    const factory = createQwpFailoverConnectionFactory(
      "primary",
      ["secondary"],
      async (endpoint) => {
        attempts.push(String(endpoint));
        throw rejection;
      },
    );

    await expect(
      QwpIngressSession.connect(factory, {
        reconnect: {
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
          onEvent: (event) => events.push(event),
        },
      }),
    ).rejects.toBe(rejection);
    expect(attempts).toEqual(["primary"]);
    expect(summary(events)).toEqual([
      {
        kind: QWP_RECONNECT_EVENT_KIND.AUTH_FAILED,
        attempt: 1,
        endpoint: "primary",
      },
    ]);
    expect(events[0].cause).toBe(rejection);
  });

  it("reports auth-failed from a factory that does not walk endpoints", async () => {
    const events: QwpReconnectEvent[] = [];
    const rejection = unauthorized("ws://primary:9000/write/v4");

    await expect(
      QwpIngressSession.connect(
        async () => {
          throw rejection;
        },
        {
          reconnect: {
            reconnectInitialBackoffMs: 0,
            reconnectMaxBackoffMs: 0,
            onEvent: (event) => events.push(event),
          },
        },
      ),
    ).rejects.toBe(rejection);
    expect(summary(events)).toEqual([
      {
        kind: QWP_RECONNECT_EVENT_KIND.AUTH_FAILED,
        attempt: 1,
        endpoint: "ws://primary:9000/write/v4",
      },
    ]);
  });

  it("reports a verdict that stops the sweep as that endpoint's failure alone", async () => {
    // A verdict that tells the sweep not to try the next endpoint -- here the
    // one a server echoing the browser credential earns -- leaves the other
    // endpoints untried, so none of them is unreachable.
    const verdict = (url?: string) =>
      new QwpUpgradeError("echoed the credential", {
        kind: QWP_UPGRADE_ERROR_KIND.CAPABILITY_MISMATCH,
        retryable: false,
        tryNextEndpoint: false,
        url,
      });
    const reconnect = (events: QwpReconnectEvent[]) => ({
      reconnectInitialBackoffMs: 0,
      reconnectMaxBackoffMs: 0,
      onEvent: (event: QwpReconnectEvent) => events.push(event),
    });

    const walked: QwpReconnectEvent[] = [];
    const attempts: string[] = [];
    const rejection = verdict();
    await expect(
      QwpIngressSession.connect(
        createQwpFailoverConnectionFactory(
          "primary",
          ["secondary"],
          async (endpoint) => {
            attempts.push(String(endpoint));
            throw rejection;
          },
        ),
        { reconnect: reconnect(walked) },
      ),
    ).rejects.toBe(rejection);
    expect(attempts).toEqual(["primary"]);
    expect(summary(walked)).toEqual([
      {
        kind: QWP_RECONNECT_EVENT_KIND.ENDPOINT_ATTEMPT_FAILED,
        attempt: 1,
        endpoint: "primary",
      },
    ]);
    expect(walked[0].cause).toBe(rejection);

    // A factory that does not walk endpoints reports the endpoint once, here.
    const direct: QwpReconnectEvent[] = [];
    const directRejection = verdict("ws://primary:9000/write/v4");
    await expect(
      QwpIngressSession.connect(
        async () => {
          throw directRejection;
        },
        { reconnect: reconnect(direct) },
      ),
    ).rejects.toBe(directRejection);
    expect(summary(direct)).toEqual([
      {
        kind: QWP_RECONNECT_EVENT_KIND.ENDPOINT_ATTEMPT_FAILED,
        attempt: 1,
        endpoint: "ws://primary:9000/write/v4",
      },
    ]);
  });

  it("reports an endpoint that fails after opening without failing the sweep", async () => {
    // The success events wait until the unacknowledged frames are replayed, so
    // an endpoint that opens and then fails that replay has failed its
    // attempt. The sweep did reach an endpoint, so none of them is unreachable.
    const first = new FakeConnection("primary");
    const refusing = new FakeConnection("secondary");
    refusing.onSend = () => Promise.reject(new Error("replay write failed"));
    const third = new FakeConnection("primary");
    const connections = [first, refusing, third];
    const events: QwpReconnectEvent[] = [];
    const session = await QwpIngressSession.connect(
      async () => {
        const connection = connections.shift();
        if (!connection) throw new Error("no connection available");
        return connection;
      },
      {
        reconnect: {
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
          onEvent: (event) => events.push(event),
        },
      },
    );

    const pending = publishAndWait(session, Uint8Array.of(1));
    await vi.waitFor(() => expect(first.sent).toHaveLength(1));
    first.drop();
    await vi.waitFor(() => expect(third.sent).toEqual([Uint8Array.of(1)]));
    third.receive(ingressResponse(QWP_STATUS.OK, 0n));
    await expect(pending).resolves.toBe(0n);

    await vi.waitFor(() => expect(events).toHaveLength(4));
    expect(summary(events)).toEqual([
      {
        kind: QWP_RECONNECT_EVENT_KIND.CONNECTED,
        attempt: 0,
        endpoint: "primary",
      },
      { kind: QWP_RECONNECT_EVENT_KIND.DISCONNECTED, attempt: 0 },
      {
        kind: QWP_RECONNECT_EVENT_KIND.ENDPOINT_ATTEMPT_FAILED,
        attempt: 1,
        endpoint: "secondary",
      },
      {
        kind: QWP_RECONNECT_EVENT_KIND.RECONNECTED,
        attempt: 2,
        endpoint: "primary",
      },
    ]);
    expect(events[1].previousEndpoint).toBe("primary");
    expect(events[2].cause).toMatchObject({ message: "replay write failed" });
    await session.close();
  });

  it("reports no failure for a sweep that close() interrupts", async () => {
    const first = new FakeConnection("primary");
    const events: QwpReconnectEvent[] = [];
    let opens = 0;
    const factory = createQwpFailoverConnectionFactory(
      "primary",
      ["secondary"],
      (_endpoint, signal) => {
        if (opens++ === 0) return Promise.resolve(first);
        // Every later attempt is still negotiating when close() aborts it.
        return new Promise<QwpBinaryConnection>((_resolve, reject) => {
          const abort = () => reject(new Error("aborted"));
          if (signal?.aborted) abort();
          else signal?.addEventListener("abort", abort, { once: true });
        });
      },
    );
    const session = await QwpIngressSession.connect(factory, {
      reconnect: {
        reconnectInitialBackoffMs: 0,
        reconnectMaxBackoffMs: 0,
        onEvent: (event) => events.push(event),
      },
    });

    first.drop();
    await vi.waitFor(() => expect(opens).toBe(2));
    await session.close();
    expect(events.map((event) => event.kind)).toEqual([
      QWP_RECONNECT_EVENT_KIND.CONNECTED,
      QWP_RECONNECT_EVENT_KIND.DISCONNECTED,
    ]);
  });

  it("reports no sweep failure when the startup deadline cuts a sweep short", async () => {
    // The sweep never finished, so it cannot say every endpoint was refused;
    // the caller learns of the deadline from the rejected connect instead.
    const events: QwpReconnectEvent[] = [];
    const factory = createQwpFailoverConnectionFactory(
      "primary",
      ["secondary"],
      (_endpoint, signal) =>
        new Promise<QwpBinaryConnection>((_resolve, reject) => {
          const abort = () => reject(new Error("aborted"));
          if (signal?.aborted) abort();
          else signal?.addEventListener("abort", abort, { once: true });
        }),
    );

    await expect(
      QwpIngressSession.connect(factory, {
        reconnect: {
          reconnectMaxDurationMs: 50,
          onEvent: (event) => events.push(event),
        },
      }),
    ).rejects.toBeInstanceOf(QwpReconnectExhaustedError);
    expect(events).toEqual([]);
  });

  it("reports egress endpoint and sweep failures the same way", async () => {
    const events: QwpReconnectEvent[] = [];
    let opens = 0;
    const session = await connectQwpEgressSession(
      createQwpFailoverConnectionFactory(
        "primary",
        ["secondary"],
        async (endpoint) => {
          if (++opens <= 2) throw new Error("connection refused");
          const connection = new FakeConnection(String(endpoint));
          queueMicrotask(() =>
            connection.receive(serverInfo(String(endpoint))),
          );
          return connection;
        },
      ),
      {
        reconnect: {
          failoverBackoffInitialMs: 0,
          failoverBackoffMaxMs: 0,
          onEvent: (event) => events.push(event),
        },
      },
    );

    await vi.waitFor(() => expect(events).toHaveLength(4));
    expect(summary(events)).toEqual([
      {
        kind: QWP_RECONNECT_EVENT_KIND.ENDPOINT_ATTEMPT_FAILED,
        attempt: 1,
        endpoint: "primary",
      },
      {
        kind: QWP_RECONNECT_EVENT_KIND.ENDPOINT_ATTEMPT_FAILED,
        attempt: 1,
        endpoint: "secondary",
      },
      {
        kind: QWP_RECONNECT_EVENT_KIND.ALL_ENDPOINTS_UNREACHABLE,
        attempt: 1,
        endpoint: "secondary",
      },
      {
        kind: QWP_RECONNECT_EVENT_KIND.CONNECTED,
        attempt: 0,
        endpoint: "primary",
      },
    ]);
    await session.close();
  });

  it("reports an egress verdict that stops the sweep as that endpoint's failure alone", async () => {
    const events: QwpReconnectEvent[] = [];
    const attempts: string[] = [];
    const rejection = new QwpUpgradeError("echoed the credential", {
      kind: QWP_UPGRADE_ERROR_KIND.CAPABILITY_MISMATCH,
      retryable: false,
      tryNextEndpoint: false,
    });

    await expect(
      connectQwpEgressSession(
        createQwpFailoverConnectionFactory(
          "primary",
          ["secondary"],
          async (endpoint) => {
            attempts.push(String(endpoint));
            throw rejection;
          },
        ),
        {
          reconnect: {
            failoverBackoffInitialMs: 0,
            failoverBackoffMaxMs: 0,
            onEvent: (event) => events.push(event),
          },
        },
      ),
    ).rejects.toBe(rejection);
    expect(attempts).toEqual(["primary"]);
    expect(summary(events)).toEqual([
      {
        kind: QWP_RECONNECT_EVENT_KIND.ENDPOINT_ATTEMPT_FAILED,
        attempt: 1,
        endpoint: "primary",
      },
    ]);
  });

  it("reports an egress authentication rejection as auth-failed alone", async () => {
    const events: QwpReconnectEvent[] = [];
    const rejection = unauthorized();

    await expect(
      connectQwpEgressSession(
        createQwpFailoverConnectionFactory(
          "primary",
          ["secondary"],
          async () => {
            throw rejection;
          },
        ),
        {
          reconnect: {
            failoverBackoffInitialMs: 0,
            failoverBackoffMaxMs: 0,
            onEvent: (event) => events.push(event),
          },
        },
      ),
    ).rejects.toBe(rejection);
    expect(summary(events)).toEqual([
      {
        kind: QWP_RECONNECT_EVENT_KIND.AUTH_FAILED,
        attempt: 1,
        endpoint: "primary",
      },
    ]);
  });
});

describe("QWP ingress reconnect and replay", () => {
  it("yields the event loop between zero-backoff reconnect attempts", async () => {
    // The backoff wait is the reconnect loop's only macrotask, and it used to
    // sit behind `backoffMs > 0`. With reconnectInitialBackoffMs 0 -- a value
    // this suite passes everywhere and validateReconnectPolicy accepts -- a
    // factory that rejects without an I/O turn then spun the loop in
    // microtasks and starved timers, I/O and close() for as long as connecting
    // kept failing.
    // A caller-supplied webSocketFactory produces that shape, and so does a
    // browser WebSocket constructor throwing SecurityError on mixed content.
    // Counts macrotask turns. A self-rescheduling zero-delay timer interleaves
    // with the loop's own backoff timer, so it advances once per retry when
    // the loop yields and not at all while it spins.
    let turns = 0;
    let pumping = true;
    const pump = (): void => {
      if (!pumping) return;
      turns++;
      setTimeout(pump, 0);
    };
    setTimeout(pump, 0);

    const connections: FakeConnection[] = [];
    const turnsPerRefusal: number[] = [];
    const session = await QwpIngressSession.connect(
      async () => {
        if (connections.length > 0 && turnsPerRefusal.length < 10) {
          turnsPerRefusal.push(turns);
          // Rejects in a microtask, exactly like a constructor that throws.
          throw new Error("connect refused");
        }
        const connection = new FakeConnection("primary");
        connections.push(connection);
        return connection;
      },
      {
        backgroundStoreAndForward: true,
        memoryReplayMaxBytes: 1024 * 1024,
        reconnect: { reconnectInitialBackoffMs: 0, reconnectMaxBackoffMs: 0 },
      },
    );

    try {
      connections[0].drop();
      await vi.waitFor(() => expect(connections).toHaveLength(2));
      expect(turnsPerRefusal).toHaveLength(10);
      // No two attempts share a macrotask turn. Every refusal used to land in
      // the same one, because the loop never returned to the event loop.
      expect(new Set(turnsPerRefusal).size).toBe(turnsPerRefusal.length);
    } finally {
      pumping = false;
      await session.close();
    }
  });

  it("keeps publish cost off the pending-replay backlog", async () => {
    // getIngressMetrics() summed every pending frame, and the flush path read
    // it several times per frame -- once per publish through emitProgress even
    // with no observer, and again per publishedFrameSequence read. That made a
    // publish O(backlog) and an outage O(n^2). Nothing here may scale with the
    // number of frames already waiting.
    const connection = new FakeConnection("primary");
    const snapshots = vi.spyOn(
      QwpReconnectingIngressConnection.prototype,
      "getIngressMetrics",
    );
    const session = await QwpIngressSession.connect(async () => connection, {
      memoryReplayMaxBytes: 1024 * 1024,
    });

    // FakeConnection answers nothing unless told to, so every frame stays
    // pending and the backlog grows across the publishes below.
    const payload = Uint8Array.of(1, 2, 3, 4);
    snapshots.mockClear();
    for (let i = 0; i < 64; i++) await session.publishFrame(payload);

    // No onProgress observer is configured, so publishing must not build a
    // snapshot at all. It used to build one per frame, each scanning the whole
    // backlog, because `metrics` was an argument evaluated before the
    // dispatcher could early-return.
    expect(snapshots).not.toHaveBeenCalled();

    // The incrementally maintained counter still reports what the scan did.
    expect(session.metrics).toMatchObject({
      pendingReplayFrames: 64,
      pendingReplayBytes: 64 * payload.byteLength,
    });

    snapshots.mockRestore();
    await session.close();
  });

  it("keeps sender flushes off the pending-replay backlog", async () => {
    // flushNow() reads publishedFrameSequence several times per flush. That
    // getter went through getIngressMetrics(), so each read froze a 25-field
    // snapshot after scanning every pending frame.
    const connection = new FakeConnection("primary");
    const snapshots = vi.spyOn(
      QwpReconnectingIngressConnection.prototype,
      "getIngressMetrics",
    );
    const session = await QwpIngressSession.connect(async () => connection, {
      memoryReplayMaxBytes: 1024 * 1024,
    });
    const sender = createQwpSender(async () => session, {
      autoFlush: false,
      // The fake endpoint never acknowledges, so close() must not sit out its
      // full drain budget waiting for ACKs this test deliberately withholds.
      closeFlushTimeoutMs: 10,
    });

    snapshots.mockClear();
    for (let i = 0; i < 32; i++) {
      await sender.table("events").longColumn("value", BigInt(i)).atNow();
      await sender.flush();
    }
    expect(connection.sent.length).toBeGreaterThan(0);
    expect(snapshots).not.toHaveBeenCalled();

    snapshots.mockRestore();
    await sender.close().catch(() => undefined);
    await session.close();
  });

  it("counts pending replay bytes down again as ACKs arrive", async () => {
    const connection = new FakeConnection("primary");
    const session = await QwpIngressSession.connect(async () => connection, {
      memoryReplayMaxBytes: 1024 * 1024,
    });

    const payload = Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8);
    for (let i = 0; i < 5; i++) await session.publishFrame(payload);
    expect(session.metrics).toMatchObject({
      pendingReplayFrames: 5,
      pendingReplayBytes: 5 * payload.byteLength,
    });

    // ACKs are cumulative: acknowledging frame 2 retires the first three.
    connection.receive(ingressResponse(QWP_STATUS.OK, 2n));
    await vi.waitFor(() => expect(session.metrics.pendingReplayFrames).toBe(2));
    // A drained prefix must debit the counter, not leave a residue that the
    // old full scan would have recomputed away.
    expect(session.metrics.pendingReplayBytes).toBe(2 * payload.byteLength);

    connection.receive(ingressResponse(QWP_STATUS.OK, 4n));
    await vi.waitFor(() => expect(session.metrics.pendingReplayFrames).toBe(0));
    expect(session.metrics.pendingReplayBytes).toBe(0);

    await session.close();
  });

  it("waits for a late reconnect candidate before close resolves", async () => {
    const first = new FakeConnection("primary");
    const late = new FakeConnection("secondary");
    let factoryCalls = 0;
    let releaseLate!: () => void;
    const session = await QwpIngressSession.connect(
      async () => {
        factoryCalls++;
        if (factoryCalls === 1) return first;
        return new Promise<QwpBinaryConnection>((resolve) => {
          releaseLate = () => resolve(late);
        });
      },
      {
        reconnect: {
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
        },
      },
    );

    first.drop();
    await vi.waitFor(() => expect(factoryCalls).toBe(2));
    let closeResolved = false;
    const closing = session.close().then(() => {
      closeResolved = true;
    });
    await Promise.resolve();
    expect(closeResolved).toBe(false);

    releaseLate();
    await closing;
    await expect(late.closed).resolves.toMatchObject({ code: 1000 });
  });

  it("enforces the initial-connect deadline during an in-flight connect", async () => {
    let attemptSignal: AbortSignal | undefined;
    const startedAt = Date.now();
    const connecting = QwpIngressSession.connect(
      (signal) => {
        attemptSignal = signal;
        return new Promise<QwpBinaryConnection>(() => undefined);
      },
      {
        reconnect: {
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
          reconnectMaxDurationMs: 25,
        },
      },
    );

    await expect(connecting).rejects.toBeInstanceOf(QwpReconnectExhaustedError);
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(attemptSignal?.aborted).toBe(true);
  });

  it("reports the last attempt failure when the initial-connect deadline expires", async () => {
    // awaitReconnectDeadline() cannot see the attempt failures, so it builds a
    // synthetic "deadline elapsed" cause. That error escapes connectLoop from
    // the backoff waits, which sit outside its try, and from the verbatim
    // rethrow inside it -- both bypassing the exhaustion branch that already
    // carries lastError. An expired duration budget therefore named nothing.
    // Ingress has no attempt budget, so this deadline is the only exhaustion
    // it can reach.
    const attemptFailure = new Error("upgrade refused by the endpoint");
    const connecting = QwpIngressSession.connect(
      () => Promise.reject(attemptFailure),
      {
        reconnect: {
          reconnectInitialBackoffMs: 1,
          reconnectMaxBackoffMs: 1,
          reconnectMaxDurationMs: 25,
        },
        initialConnectMode: "sync",
      },
    );

    const error = await connecting.then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(QwpReconnectExhaustedError);
    expect((error as QwpReconnectExhaustedError).cause).toBe(attemptFailure);
  });

  it("makes one attempt when the initial-connect budget is zero", async () => {
    // As in the Rust and Python clients: a zero budget gives the synchronous
    // initial connect one sweep and no retries.
    const attemptFailure = new Error("connection refused");
    let factoryCalls = 0;
    const error = await QwpIngressSession.connect(
      async () => {
        factoryCalls++;
        throw attemptFailure;
      },
      {
        reconnect: {
          reconnectInitialBackoffMs: 1,
          reconnectMaxBackoffMs: 1,
          reconnectMaxDurationMs: 0,
        },
      },
    ).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(error).toBeInstanceOf(QwpReconnectExhaustedError);
    expect(error).toMatchObject({ attempts: 1, cause: attemptFailure });
    expect(factoryCalls).toBe(1);
  });

  it("lets a zero-budget initial connect finish its attempt and reconnect later", async () => {
    // The one attempt is not cut short by a deadline that has already passed,
    // and the budget does not reach the reconnects after the first connection.
    const first = new FakeConnection("primary");
    const replacement = new FakeConnection("secondary");
    let factoryCalls = 0;
    const session = await QwpIngressSession.connect(
      async () => {
        factoryCalls++;
        if (factoryCalls === 1) {
          await new Promise((resolve) => setTimeout(resolve, 20));
          return first;
        }
        if (factoryCalls === 2) throw new Error("connection refused");
        return replacement;
      },
      {
        reconnect: {
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
          reconnectMaxDurationMs: 0,
        },
      },
    );
    try {
      const pending = publishAndWait(session, Uint8Array.of(1));
      await vi.waitFor(() => expect(first.sent).toHaveLength(1));
      first.drop();
      await vi.waitFor(() => expect(replacement.sent).toEqual(first.sent));
      replacement.receive(ingressResponse(QWP_STATUS.OK, 0n));
      await expect(pending).resolves.toBe(0n);
      expect(factoryCalls).toBe(3);
    } finally {
      await session.close();
    }
  });

  it("disowns the eager first connect when the attempt is aborted", async () => {
    // connect() starts the first transport eagerly and nothing observes that
    // promise until connectLoop's first attempt awaits it. An abort leaves
    // before then, so the cleanup has to disown it on every such path -- not
    // only when the reconnecting connection was never constructed. Without
    // that the promise floated: a transport that opened anyway was never
    // closed, and a failing one surfaced as an unhandled rejection, which
    // Node turns into process exit by default, *after* the caller had already
    // handled the rejection connect() itself returned.
    const controller = new AbortController();
    controller.abort();

    // A factory that ignores the signal and opens anyway must still be closed.
    const opened = new FakeConnection("primary");
    await expect(
      QwpIngressSession.connect(async () => opened, {}, controller.signal),
    ).rejects.toThrow();
    await expect(
      Promise.race([
        opened.closed.then(() => "closed"),
        new Promise((resolve) => setTimeout(() => resolve("leaked"), 1_000)),
      ]),
    ).resolves.toBe("closed");

    // A factory that fails must leave no unhandled rejection behind it.
    const unhandled: unknown[] = [];
    const observe = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", observe);
    try {
      await expect(
        QwpIngressSession.connect(
          async () => {
            throw new Error("first connect failed");
          },
          {},
          controller.signal,
        ),
      ).rejects.toThrow();
      await new Promise((resolve) => setTimeout(resolve, 50));
    } finally {
      process.off("unhandledRejection", observe);
    }
    expect(unhandled).toEqual([]);
  });

  it("bounds memory replay and resumes publication after ACK trimming", async () => {
    const connection = new FakeConnection("primary");
    const twoFrames = 2 * (1 + QWP_MEMORY_REPLAY_RECORD_OVERHEAD_BYTES);
    const session = await QwpIngressSession.connect(async () => connection, {
      memoryReplayMaxBytes: twoFrames,
      memoryReplayAppendDeadlineMs: 1_000,
    });

    await session.publishFrame(Uint8Array.of(1));
    await session.publishFrame(Uint8Array.of(2));
    const blocked = session.publishFrame(Uint8Array.of(3));

    await vi.waitFor(() =>
      expect(session.metrics).toMatchObject({
        memoryReplayMaxBytes: twoFrames,
        memoryReplayUsedBytes: twoFrames,
        waitingMemoryReplayAppends: 1,
        totalMemoryReplayBackpressureStalls: 1,
        totalMemoryReplayAppendTimeouts: 0,
      }),
    );
    expect(connection.sent).toEqual([Uint8Array.of(1), Uint8Array.of(2)]);

    connection.receive(ingressResponse(QWP_STATUS.OK, 0n));
    await expect(blocked).resolves.toBeUndefined();
    expect(connection.sent).toEqual([
      Uint8Array.of(1),
      Uint8Array.of(2),
      Uint8Array.of(3),
    ]);
    expect(session.metrics).toMatchObject({
      memoryReplayUsedBytes: twoFrames,
      waitingMemoryReplayAppends: 0,
      totalMemoryReplayBackpressureStalls: 1,
      totalMemoryReplayAppendTimeouts: 0,
    });
    await session.close();
  });

  it("backpressures offline RAM publications only when the replay queue is full", async () => {
    const first = new FakeConnection("primary");
    const replacement = new FakeConnection("secondary");
    let releaseReconnect!: (connection: QwpBinaryConnection) => void;
    const reconnecting = new Promise<QwpBinaryConnection>((resolve) => {
      releaseReconnect = resolve;
    });
    let calls = 0;
    const session = await QwpIngressSession.connect(
      async () => (calls++ === 0 ? first : reconnecting),
      {
        memoryReplayMaxBytes: 1 + QWP_MEMORY_REPLAY_RECORD_OVERHEAD_BYTES,
        memoryReplayAppendDeadlineMs: 50,
      },
    );
    try {
      first.drop();
      await vi.waitFor(() => expect(calls).toBe(2));
      await expect(
        session.publishFrame(Uint8Array.of(1)),
      ).resolves.toBeUndefined();
      expect(session.metrics.pendingReplayFrames).toBe(1);
      await expect(
        session.publishFrame(Uint8Array.of(2)),
      ).rejects.toBeInstanceOf(QwpMemoryReplayAppendTimeoutError);
      expect(session.metrics.pendingReplayFrames).toBe(1);
    } finally {
      releaseReconnect(replacement);
      await session.close();
    }
  });

  it("charges each offline RAM frame for the memory it keeps beside its payload", async () => {
    // Publication completes while the sender is disconnected, so the cap is
    // the only bound on an outage's backlog. A queued frame keeps about 800
    // bytes of heap on Node beside its payload, and charging it only 64 let
    // one-row flushes fill about 1 GiB of heap before the default 128 MiB cap
    // engaged; a process with a 512 MB heap ran out of memory first.
    expect(QWP_MEMORY_REPLAY_RECORD_OVERHEAD_BYTES).toBeGreaterThanOrEqual(
      1024,
    );
    const frameBytes = 1 + QWP_MEMORY_REPLAY_RECORD_OVERHEAD_BYTES;
    const first = new FakeConnection("primary");
    let releaseReconnect!: (connection: QwpBinaryConnection) => void;
    const reconnecting = new Promise<QwpBinaryConnection>((resolve) => {
      releaseReconnect = resolve;
    });
    let calls = 0;
    const session = await QwpIngressSession.connect(
      async () => (calls++ === 0 ? first : reconnecting),
      {
        memoryReplayMaxBytes: 4 * frameBytes,
        memoryReplayAppendDeadlineMs: 50,
      },
    );
    try {
      first.drop();
      await vi.waitFor(() => expect(calls).toBe(2));
      for (const value of [1, 2, 3, 4]) {
        await session.publishFrame(Uint8Array.of(value));
      }
      expect(session.metrics).toMatchObject({
        pendingReplayFrames: 4,
        pendingReplayBytes: 4,
        memoryReplayUsedBytes: 4 * frameBytes,
      });
      await expect(
        session.publishFrame(Uint8Array.of(5)),
      ).rejects.toBeInstanceOf(QwpMemoryReplayAppendTimeoutError);
      expect(session.metrics.pendingReplayFrames).toBe(4);
    } finally {
      releaseReconnect(new FakeConnection("secondary"));
      await session.close();
    }
  });

  it("keeps durable-ACK polls from making a full replay queue fatal during an outage", async () => {
    // FakeConnection has no ping(), so durable progress is polled with
    // table-less frames that pass through the replay queue, as in browsers.
    // The three acknowledged frames await durable upload and fill the queue,
    // so a poll that had to wait for trimming would wait for the very
    // progress only a poll can report, and its failure ended the session.
    vi.useFakeTimers();
    let session: QwpIngressSession | undefined;
    let releaseReconnect!: (connection: QwpBinaryConnection) => void;
    const reconnecting = new Promise<QwpBinaryConnection>((resolve) => {
      releaseReconnect = resolve;
    });
    const durable = { qwpVersion: 1, durableAckEnabled: true };
    const replacement = new FakeConnection("secondary", durable);
    try {
      const first = new FakeConnection("primary", durable);
      let calls = 0;
      const terminalErrors: Error[] = [];
      session = await QwpIngressSession.connect(
        async () => (calls++ === 0 ? first : reconnecting),
        {
          durableAckKeepaliveMs: 100,
          memoryReplayMaxBytes:
            3 * (1 + QWP_MEMORY_REPLAY_RECORD_OVERHEAD_BYTES),
          memoryReplayAppendDeadlineMs: 50,
          onError: (event) => {
            if (event.terminal) terminalErrors.push(event.error);
          },
        },
      );
      const poll = encodeQwpDurableAckPollFrame();
      for (const value of [1, 2, 3]) {
        await session.publishFrame(Uint8Array.of(value));
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(first.sent).toHaveLength(3);
      first.receive(ingressResponse(QWP_STATUS.OK, 2n, [["events", 1n]]));
      await vi.advanceTimersByTimeAsync(0);
      expect(session.metrics.pendingDurableTables).toBe(1);
      first.drop();
      await vi.advanceTimersByTimeAsync(0);

      // The first poll of the outage enters the full queue.
      await vi.advanceTimersByTimeAsync(100);
      expect(session.metrics.pendingReplayFrames).toBe(4);
      expect(first.sent).toHaveLength(3);
      // Ordinary frames still meet backpressure, which is not terminal.
      const blocked = expect(
        session.publishFrame(Uint8Array.of(4)),
      ).rejects.toBeInstanceOf(QwpMemoryReplayAppendTimeoutError);
      await vi.advanceTimersByTimeAsync(50);
      await blocked;
      // Later ticks find that poll still waiting for the socket and queue
      // nothing behind it.
      await vi.advanceTimersByTimeAsync(350);
      expect(session.metrics.pendingReplayFrames).toBe(4);
      expect(terminalErrors).toEqual([]);

      releaseReconnect(replacement);
      await vi.advanceTimersByTimeAsync(0);
      expect(replacement.sent).toEqual([
        Uint8Array.of(1),
        Uint8Array.of(2),
        Uint8Array.of(3),
        poll,
      ]);
      replacement.receive(ingressResponse(QWP_STATUS.OK, 3n, [["events", 1n]]));
      replacement.receive(durableResponse([["events", 1n]]));
      await vi.advanceTimersByTimeAsync(0);
      expect(session.acknowledgedFrameSequence).toBe(3n);
      await expect(
        session.publishFrame(Uint8Array.of(5)),
      ).resolves.toBeUndefined();
      expect(terminalErrors).toEqual([]);
    } finally {
      releaseReconnect(replacement);
      vi.useRealTimers();
      await session?.close();
    }
  });

  it("sends a durable-ACK poll ahead of a publication waiting for replay capacity", async () => {
    // The three acknowledged frames await durable upload and fill the queue,
    // so the fourth publication waits for room only durable progress can
    // make. It holds the publication queue meanwhile, and QuestDB reports
    // durable progress only in reply to inbound traffic: a poll published
    // behind it reached the server only after the publication had waited out
    // its append deadline and failed.
    vi.useFakeTimers();
    let session: QwpIngressSession | undefined;
    try {
      const connection = new FakeConnection("primary", {
        qwpVersion: 1,
        durableAckEnabled: true,
      });
      const terminalErrors: Error[] = [];
      session = await QwpIngressSession.connect(async () => connection, {
        durableAckKeepaliveMs: 100,
        memoryReplayMaxBytes: 3 * (1 + QWP_MEMORY_REPLAY_RECORD_OVERHEAD_BYTES),
        memoryReplayAppendDeadlineMs: 1_000,
        onError: (event) => {
          if (event.terminal) terminalErrors.push(event.error);
        },
      });
      const poll = encodeQwpDurableAckPollFrame();
      for (const value of [1, 2, 3]) {
        await session.publishFrame(Uint8Array.of(value));
      }
      await vi.advanceTimersByTimeAsync(0);
      connection.receive(ingressResponse(QWP_STATUS.OK, 2n, [["events", 1n]]));
      await vi.advanceTimersByTimeAsync(0);

      let published = false;
      const fourth = session.publishFrame(Uint8Array.of(4)).then(() => {
        published = true;
      });
      await vi.advanceTimersByTimeAsync(100);
      // The poll left at the first keepalive tick, outside the replay queue,
      // which the waiting frame still finds full.
      expect(connection.sent).toEqual([
        Uint8Array.of(1),
        Uint8Array.of(2),
        Uint8Array.of(3),
        poll,
      ]);
      expect(session.metrics.pendingReplayFrames).toBe(3);
      expect(published).toBe(false);

      // QuestDB answers the poll, and its durable progress makes the room.
      connection.receive(ingressResponse(QWP_STATUS.OK, 3n));
      connection.receive(durableResponse([["events", 1n]]));
      await vi.advanceTimersByTimeAsync(0);
      await fourth;
      expect(session.acknowledgedFrameSequence).toBe(2n);
      expect(connection.sent).toHaveLength(5);
      expect(connection.sent[4]).toEqual(Uint8Array.of(4));

      // The poll took a wire sequence but no frame sequence: the fourth frame
      // is wire sequence 4 and frame sequence 3.
      connection.receive(ingressResponse(QWP_STATUS.OK, 4n, [["events", 2n]]));
      connection.receive(durableResponse([["events", 2n]]));
      await vi.advanceTimersByTimeAsync(0);
      expect(session.acknowledgedFrameSequence).toBe(3n);
      expect(session.metrics.pendingReplayFrames).toBe(0);
      expect(terminalErrors).toEqual([]);
    } finally {
      vi.useRealTimers();
      await session?.close();
    }
  });

  it("blames no frame when QuestDB rejects a poll sent ahead of the queue", async () => {
    // One strike would end the session with these limits, so recycling the
    // connection and replaying the frames shows the rejection earned none.
    vi.useFakeTimers();
    let session: QwpIngressSession | undefined;
    try {
      const durable = { qwpVersion: 1, durableAckEnabled: true };
      const first = new FakeConnection("primary", durable);
      const second = new FakeConnection("primary", durable);
      const connections = [first, second];
      const terminalErrors: Error[] = [];
      session = await QwpIngressSession.connect(
        async () => connections.shift()!,
        {
          reconnect: {
            reconnectInitialBackoffMs: 0,
            reconnectMaxBackoffMs: 0,
            maxFrameRejections: 1,
            poisonMinEscalationWindowMs: 0,
          },
          durableAckKeepaliveMs: 100,
          memoryReplayMaxBytes:
            3 * (1 + QWP_MEMORY_REPLAY_RECORD_OVERHEAD_BYTES),
          memoryReplayAppendDeadlineMs: 1_000,
          onError: (event) => {
            if (event.terminal) terminalErrors.push(event.error);
          },
        },
      );
      const poll = encodeQwpDurableAckPollFrame();
      for (const value of [1, 2, 3]) {
        await session.publishFrame(Uint8Array.of(value));
      }
      await vi.advanceTimersByTimeAsync(0);
      first.receive(ingressResponse(QWP_STATUS.OK, 2n, [["events", 1n]]));
      await vi.advanceTimersByTimeAsync(0);
      const fourth = session.publishFrame(Uint8Array.of(4));
      await vi.advanceTimersByTimeAsync(100);
      expect(first.sent.at(-1)).toEqual(poll);

      first.receive(ingressResponse(QWP_STATUS.WRITE_ERROR, 3n));
      await vi.advanceTimersByTimeAsync(0);
      // The queued frames are replayed on the replacement; the poll is not.
      expect(second.sent).toEqual([
        Uint8Array.of(1),
        Uint8Array.of(2),
        Uint8Array.of(3),
      ]);
      second.receive(ingressResponse(QWP_STATUS.OK, 2n, [["events", 1n]]));
      second.receive(durableResponse([["events", 1n]]));
      await vi.advanceTimersByTimeAsync(0);
      await expect(fourth).resolves.toBeUndefined();
      expect(second.sent.at(-1)).toEqual(Uint8Array.of(4));
      expect(terminalErrors).toEqual([]);
    } finally {
      vi.useRealTimers();
      await session?.close();
    }
  });

  it("ends the session when QuestDB refuses a poll sent ahead of the queue", async () => {
    vi.useFakeTimers();
    let session: QwpIngressSession | undefined;
    try {
      const connection = new FakeConnection("primary", {
        qwpVersion: 1,
        durableAckEnabled: true,
      });
      const terminalErrors: Error[] = [];
      session = await QwpIngressSession.connect(async () => connection, {
        durableAckKeepaliveMs: 100,
        memoryReplayMaxBytes: 3 * (1 + QWP_MEMORY_REPLAY_RECORD_OVERHEAD_BYTES),
        memoryReplayAppendDeadlineMs: 1_000,
        onError: (event) => {
          if (event.terminal) terminalErrors.push(event.error);
        },
      });
      for (const value of [1, 2, 3]) {
        await session.publishFrame(Uint8Array.of(value));
      }
      await vi.advanceTimersByTimeAsync(0);
      connection.receive(ingressResponse(QWP_STATUS.OK, 2n, [["events", 1n]]));
      await vi.advanceTimersByTimeAsync(0);
      const fourth = session.publishFrame(Uint8Array.of(4));
      void fourth.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(100);

      connection.receive(ingressResponse(QWP_STATUS.PARSE_ERROR, 3n));
      await vi.advanceTimersByTimeAsync(0);
      await vi.waitFor(() => expect(terminalErrors).toHaveLength(1));
      // The rejection names the poll, not the last frame published before it.
      expect(terminalErrors[0]).toBeInstanceOf(QwpProtocolError);
      expect(terminalErrors[0].message).toContain("durable-ACK poll");
      await expect(fourth).rejects.toBeDefined();
    } finally {
      vi.useRealTimers();
      await session?.close().catch(() => undefined);
    }
  });

  it("keeps one durable-ACK poll queued while a commit's durable upload stalls", async () => {
    // QuestDB acknowledges every poll, but no poll can be trimmed before the
    // commit ahead of it is durable, so each keepalive tick used to add a
    // replay frame for as long as the upload stalled.
    vi.useFakeTimers();
    let session: QwpIngressSession | undefined;
    try {
      const connection = new FakeConnection("primary", {
        qwpVersion: 1,
        durableAckEnabled: true,
      });
      session = await QwpIngressSession.connect(async () => connection, {
        durableAckKeepaliveMs: 100,
      });
      const poll = encodeQwpDurableAckPollFrame();
      await session.publishFrame(Uint8Array.of(1));
      await vi.advanceTimersByTimeAsync(0);
      connection.receive(ingressResponse(QWP_STATUS.OK, 0n, [["events", 1n]]));
      await vi.advanceTimersByTimeAsync(0);
      for (let tick = 0; tick < 50; tick++) {
        await vi.advanceTimersByTimeAsync(100);
        connection.receive(
          ingressResponse(QWP_STATUS.OK, BigInt(connection.sent.length - 1)),
        );
        await vi.advanceTimersByTimeAsync(0);
      }

      expect(connection.sent).toHaveLength(51);
      expect(connection.sent.slice(1)).toEqual(Array(50).fill(poll));
      expect(session.metrics.pendingReplayFrames).toBe(2);
      expect(session.metrics.memoryReplayUsedBytes).toBe(
        1 + poll.byteLength + 2 * QWP_MEMORY_REPLAY_RECORD_OVERHEAD_BYTES,
      );
      expect(session.acknowledgedFrameSequence).toBe(-1n);

      connection.receive(durableResponse([["events", 1n]]));
      await vi.advanceTimersByTimeAsync(0);
      expect(session.metrics.pendingReplayFrames).toBe(0);
      expect(session.metrics.memoryReplayUsedBytes).toBe(0);
      expect(session.acknowledgedFrameSequence).toBe(50n);
    } finally {
      vi.useRealTimers();
      await session?.close();
    }
  });

  it("keeps one durable-ACK poll queued while a transaction is open", async () => {
    // QuestDB withholds a poll's OK while deferred rows are uncommitted, and
    // only the commit's OK covers the polls sent meanwhile.
    vi.useFakeTimers();
    let session: QwpIngressSession | undefined;
    try {
      const connection = new FakeConnection("primary", {
        qwpVersion: 1,
        durableAckEnabled: true,
      });
      session = await QwpIngressSession.connect(async () => connection, {
        durableAckKeepaliveMs: 100,
      });
      await session.publishFrame(Uint8Array.of(1));
      await vi.advanceTimersByTimeAsync(0);
      connection.receive(ingressResponse(QWP_STATUS.OK, 0n, [["a", 1n]]));
      await session.publishFrame(
        encodeQwpFrame(Uint8Array.of(2), QWP_FLAG_DEFER_COMMIT, 0),
      );
      await vi.advanceTimersByTimeAsync(1_000);
      expect(connection.sent).toHaveLength(12);
      expect(session.metrics.pendingReplayFrames).toBe(3);

      await session.publishFrame(Uint8Array.of(3));
      await vi.advanceTimersByTimeAsync(0);
      connection.receive(ingressResponse(QWP_STATUS.OK, 12n, [["b", 1n]]));
      connection.receive(
        durableResponse([
          ["a", 1n],
          ["b", 1n],
        ]),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(session.metrics.pendingReplayFrames).toBe(0);
      expect(session.acknowledgedFrameSequence).toBe(12n);
    } finally {
      vi.useRealTimers();
      await session?.close();
    }
  });

  it("keeps the durable targets an OK names for a discarded poll", async () => {
    // A frame QuestDB acknowledged only through a later poll's OK has no
    // targets of its own. When that poll has already been discarded, its
    // targets have to reach the frame they belong to, or the next table-less
    // OK lets the durable watermark pass rows that are not durable.
    vi.useFakeTimers();
    let session: QwpIngressSession | undefined;
    try {
      const connection = new FakeConnection("primary", {
        qwpVersion: 1,
        durableAckEnabled: true,
      });
      session = await QwpIngressSession.connect(async () => connection, {
        durableAckKeepaliveMs: 100,
      });
      await session.publishFrame(Uint8Array.of(1));
      await vi.advanceTimersByTimeAsync(0);
      connection.receive(ingressResponse(QWP_STATUS.OK, 0n, [["a", 1n]]));
      await session.publishFrame(Uint8Array.of(2));
      await vi.advanceTimersByTimeAsync(200);
      // Frame 1 and the first poll are unacknowledged, and the second poll
      // has replaced the first in the queue.
      expect(connection.sent).toHaveLength(4);
      expect(session.metrics.pendingReplayFrames).toBe(3);

      connection.receive(ingressResponse(QWP_STATUS.OK, 2n, [["b", 5n]]));
      connection.receive(ingressResponse(QWP_STATUS.OK, 3n));
      connection.receive(durableResponse([["a", 1n]]));
      await vi.advanceTimersByTimeAsync(0);
      expect(session.acknowledgedFrameSequence).toBe(0n);

      connection.receive(durableResponse([["b", 5n]]));
      await vi.advanceTimersByTimeAsync(0);
      expect(session.acknowledgedFrameSequence).toBe(3n);
      expect(session.metrics.pendingReplayFrames).toBe(0);
    } finally {
      vi.useRealTimers();
      await session?.close();
    }
  });

  it("keeps the durable targets a poll's OK names before a newer poll supersedes it", async () => {
    // The sibling of the test above: here the OK reaches the poll before the
    // next keepalive tick discards it, so the poll already holds the targets
    // and has to hand them to the frame its OK covered. Dropping them would let
    // the next table-less OK carry the durable watermark past rows that are not
    // durable.
    vi.useFakeTimers();
    let session: QwpIngressSession | undefined;
    try {
      const connection = new FakeConnection("primary", {
        qwpVersion: 1,
        durableAckEnabled: true,
      });
      session = await QwpIngressSession.connect(async () => connection, {
        durableAckKeepaliveMs: 100,
      });
      await session.publishFrame(Uint8Array.of(1));
      await vi.advanceTimersByTimeAsync(0);
      connection.receive(ingressResponse(QWP_STATUS.OK, 0n, [["a", 1n]]));
      await session.publishFrame(Uint8Array.of(2));
      await vi.advanceTimersByTimeAsync(100);
      expect(connection.sent).toHaveLength(3);
      // QuestDB folds frame 1's commit into the first poll's OK.
      connection.receive(ingressResponse(QWP_STATUS.OK, 2n, [["b", 5n]]));
      await vi.advanceTimersByTimeAsync(100);
      // The second poll has replaced the first: frame 0, frame 1 and the
      // second poll remain queued.
      expect(connection.sent).toHaveLength(4);
      expect(session.metrics.pendingReplayFrames).toBe(3);

      connection.receive(ingressResponse(QWP_STATUS.OK, 3n));
      connection.receive(durableResponse([["a", 1n]]));
      await vi.advanceTimersByTimeAsync(0);
      expect(session.acknowledgedFrameSequence).toBe(0n);
      expect(session.metrics.pendingReplayFrames).toBe(2);

      connection.receive(durableResponse([["b", 5n]]));
      await vi.advanceTimersByTimeAsync(0);
      expect(session.acknowledgedFrameSequence).toBe(3n);
      expect(session.metrics.pendingReplayFrames).toBe(0);
    } finally {
      vi.useRealTimers();
      await session?.close();
    }
  });

  it("admits a transaction commit when its deferred prefix fills memory replay", async () => {
    // QuestDB intentionally sends no ACK for the auto-flushed deferred frame.
    // With a strict per-append cap, the tiny group-closing frame then waited
    // for an ACK that could only be produced after that same frame was sent.
    const connection = new FakeConnection("primary");
    // Room for the deferred frame alone, not for the frame that closes it.
    const capacity = 46 + QWP_MEMORY_REPLAY_RECORD_OVERHEAD_BYTES;
    const session = await QwpIngressSession.connect(async () => connection, {
      memoryReplayMaxBytes: capacity,
      memoryReplayAppendDeadlineMs: 50,
    });
    const sender = createQwpSender(async () => session, {
      autoFlushRows: 1,
      autoFlushIntervalMs: 0,
      transactional: true,
    });

    await sender.table("events").longColumn("value", 42n).atNow();
    expect(connection.sent).toHaveLength(1);
    expect(connection.sent[0][5] & QWP_FLAG_DEFER_COMMIT).toBe(
      QWP_FLAG_DEFER_COMMIT,
    );
    expect(session.metrics.memoryReplayUsedBytes).toBeLessThanOrEqual(capacity);

    // flush() resolves once memory replay admits the closing frame, even
    // though only that frame's ACK can trim the deferred prefix.
    await expect(sender.flush()).resolves.toBe(true);
    await vi.waitFor(() => expect(connection.sent).toHaveLength(2));
    expect(connection.sent[1][5] & QWP_FLAG_DEFER_COMMIT).toBe(0);
    expect(session.metrics.memoryReplayUsedBytes).toBeGreaterThan(capacity);
    const waiting = sender.flushAndWait();
    connection.receive(ingressResponse(QWP_STATUS.OK, 1n, [["events", 1n]]));

    await expect(waiting).resolves.toBe(true);
    await vi.waitFor(() =>
      expect(session.metrics.memoryReplayUsedBytes).toBe(0),
    );
    expect(sender.metrics.totalTransactionsCommitted).toBe(1);
    await sender.close();
  });

  it("bounds memory replay waits with typed capacity errors", async () => {
    const connection = new FakeConnection("primary");
    const oneFrame = 1 + QWP_MEMORY_REPLAY_RECORD_OVERHEAD_BYTES;
    const session = await QwpIngressSession.connect(async () => connection, {
      memoryReplayMaxBytes: oneFrame,
      memoryReplayAppendDeadlineMs: 50,
    });

    await session.publishFrame(Uint8Array.of(1));
    await expect(session.publishFrame(Uint8Array.of(2))).rejects.toMatchObject({
      name: "QwpMemoryReplayAppendTimeoutError",
      maxBytes: oneFrame,
      usedBytes: oneFrame,
      requiredBytes: oneFrame,
      timeoutMs: 50,
    } satisfies Partial<QwpMemoryReplayAppendTimeoutError>);
    expect(session.metrics).toMatchObject({
      pendingReplayFrames: 1,
      pendingReplayBytes: 1,
      waitingMemoryReplayAppends: 0,
      totalMemoryReplayBackpressureStalls: 1,
      totalMemoryReplayAppendTimeouts: 1,
    });

    await expect(
      QwpIngressSession.connect(async () => new FakeConnection("other"), {
        memoryReplayMaxBytes: QWP_MEMORY_REPLAY_RECORD_OVERHEAD_BYTES,
      }).then((tooSmall) =>
        tooSmall.publishFrame(Uint8Array.of(1)).finally(() => tooSmall.close()),
      ),
    ).rejects.toBeInstanceOf(QwpMemoryReplayFrameTooLargeError);
    await session.close();
  });

  it("interrupts a memory replay capacity wait on close", async () => {
    const connection = new FakeConnection("primary");
    const session = await QwpIngressSession.connect(async () => connection, {
      memoryReplayMaxBytes: 1 + QWP_MEMORY_REPLAY_RECORD_OVERHEAD_BYTES,
      memoryReplayAppendDeadlineMs: 60_000,
    });

    await session.publishFrame(Uint8Array.of(1));
    const blocked = session.publishFrame(Uint8Array.of(2));
    const rejected = expect(blocked).rejects.toMatchObject({
      name: "QwpSendClosedError",
    });
    await vi.waitFor(() =>
      expect(session.metrics.waitingMemoryReplayAppends).toBe(1),
    );

    await session.close();
    await rejected;
    expect(session.metrics).toMatchObject({
      pendingReplayFrames: 0,
      pendingReplayBytes: 0,
      memoryReplayUsedBytes: 0,
      waitingMemoryReplayAppends: 0,
    });
  });

  it("validates memory replay capacity controls", async () => {
    await expect(
      QwpIngressSession.connect(async () => new FakeConnection("primary"), {
        memoryReplayMaxBytes: 0,
      }),
    ).rejects.toThrow(/memoryReplayMaxBytes must be a positive safe integer/);
    await expect(
      QwpIngressSession.connect(async () => new FakeConnection("primary"), {
        memoryReplayAppendDeadlineMs: 0,
      }),
    ).rejects.toThrow(
      /memoryReplayAppendDeadlineMs must be a positive safe integer/,
    );
    await expect(
      QwpIngressSession.connect(async () => new FakeConnection("primary"), {
        memoryReplayMaxBytes: 1024,
        replayStore: new TrackingReplayStore(),
      }),
    ).rejects.toThrow(/cannot be combined with a custom replayStore/);
  });

  it("keeps default ingress initial connection establishment fail-fast", async () => {
    const failure = new Error("offline");
    let factoryCalls = 0;

    await expect(
      QwpIngressSession.connect(async () => {
        factoryCalls++;
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(factoryCalls).toBe(1);
  });

  // As in the Java, Rust and Python clients, only the settings that tune
  // retrying make the first connect retry. A policy object used only to
  // observe events, or to set the poison-frame limits, used to make it wait
  // up to five minutes as well.
  it.each([
    ["an empty reconnect object", {}],
    ["only onEvent", { onEvent: () => undefined }],
    ["only the poison-frame limits", { maxFrameRejections: 2 }],
  ] as const)(
    "keeps the first connect a single attempt with %s",
    async (_name, reconnect) => {
      const failure = new Error("offline");
      let factoryCalls = 0;
      await expect(
        QwpIngressSession.connect(
          async () => {
            factoryCalls++;
            throw failure;
          },
          { reconnect },
        ),
      ).rejects.toBe(failure);
      expect(factoryCalls).toBe(1);
    },
  );

  it.each([
    ["reconnectMaxDurationMs", { reconnectMaxDurationMs: 60_000 }],
    ["reconnectInitialBackoffMs", { reconnectInitialBackoffMs: 0 }],
    ["reconnectMaxBackoffMs", { reconnectMaxBackoffMs: 100 }],
  ] as const)(
    "retries the first connect when %s is set",
    async (_name, reconnect) => {
      const connection = new FakeConnection("primary");
      let factoryCalls = 0;
      const session = await QwpIngressSession.connect(
        async () => {
          if (factoryCalls++ === 0) throw new Error("offline");
          return connection;
        },
        { reconnect },
      );
      expect(factoryCalls).toBe(2);
      await session.close();
    },
  );

  it("accepts null reconnect options as it did before unbounded recovery", async () => {
    const connection = new FakeConnection("primary");
    const session = await QwpIngressSession.connect(async () => connection, {
      reconnect: null,
    });
    expect(session.publishedFrameSequence).toBe(-1n);
    await session.close();
  });

  it("completes RAM publication before a stalled physical send", async () => {
    const connection = new FakeConnection("primary");
    let releaseSend!: () => void;
    connection.onSend = () =>
      new Promise<void>((resolve) => {
        releaseSend = resolve;
      });
    const session = await QwpIngressSession.connect(async () => connection);
    try {
      await expect(
        session.publishFrame(Uint8Array.of(1)),
      ).resolves.toBeUndefined();
      expect(session.metrics.pendingReplayFrames).toBe(1);
      await vi.waitFor(() => expect(connection.sent).toHaveLength(1));
    } finally {
      releaseSend?.();
      await session.close();
    }
  });

  it("publishes RAM-backed flushes while disconnected and drains them in order", async () => {
    const first = new FakeConnection("primary");
    const replacement = new FakeConnection("secondary");
    let releaseReconnect!: (connection: QwpBinaryConnection) => void;
    const reconnecting = new Promise<QwpBinaryConnection>((resolve) => {
      releaseReconnect = resolve;
    });
    let factoryCalls = 0;
    const session = await QwpIngressSession.connect(async () =>
      factoryCalls++ === 0 ? first : reconnecting,
    );
    const sender = createQwpSender(async () => session, {
      autoFlush: false,
      closeFlushTimeoutMs: 0,
    });
    try {
      await sender.table("events").longColumn("value", 1n).atNow();
      await sender.flush();
      await vi.waitFor(() => expect(first.sent).toHaveLength(1));
      first.drop();
      await vi.waitFor(() => expect(factoryCalls).toBe(2));

      await sender.table("events").longColumn("value", 2n).atNow();
      const publishing = sender.flush();
      await vi.waitFor(() =>
        expect(session.metrics.pendingReplayFrames).toBe(2),
      );
      // No replacement connection exists yet. A local RAM append still owns
      // these rows and flush must complete without waiting for the network.
      await expect(publishing).resolves.toBe(true);
      await sender.table("events").longColumn("value", 3n).atNow();
      await expect(sender.flush()).resolves.toBe(true);
      expect(sender.publishedSequence).toBe(2n);
      expect(replacement.sent).toHaveLength(0);

      releaseReconnect(replacement);
      await vi.waitFor(() => expect(replacement.sent).toHaveLength(3));
      expect(replacement.sent[0]).toEqual(first.sent[0]);
      replacement.receive(ingressResponse(QWP_STATUS.OK, 2n));
      await expect(sender.waitForAck(2n, 1_000)).resolves.toBe(true);
      expect(session.metrics.pendingReplayFrames).toBe(0);
    } finally {
      releaseReconnect(replacement);
      await sender.close();
    }
  });

  it("sends RAM-published frames before a fast close during reconnect", async () => {
    const first = new FakeConnection("primary");
    const replacement = new FakeConnection("secondary");
    let releaseReconnect!: (connection: QwpBinaryConnection) => void;
    const reconnecting = new Promise<QwpBinaryConnection>((resolve) => {
      releaseReconnect = resolve;
    });
    let factoryCalls = 0;
    const session = await QwpIngressSession.connect(
      async () => (factoryCalls++ === 0 ? first : reconnecting),
      { reconnect: { reconnectInitialBackoffMs: 0, reconnectMaxBackoffMs: 0 } },
    );
    const sender = createQwpSender(async () => session, {
      autoFlush: false,
      closeFlushTimeoutMs: 0,
    });
    try {
      first.drop();
      await vi.waitFor(() => expect(factoryCalls).toBe(2));
      await sender.table("events").longColumn("value", 1n).atNow();
      await expect(sender.flush()).resolves.toBe(true);
      expect(replacement.sent).toHaveLength(0);

      const closing = sender.close();
      let closed = false;
      void closing.then(
        () => {
          closed = true;
        },
        () => {
          closed = true;
        },
      );
      await Promise.resolve();
      expect(closed).toBe(false);
      releaseReconnect(replacement);
      await expect(closing).resolves.toBeUndefined();
      expect(replacement.sent).toHaveLength(1);
      // Fast close does not need a server ACK, only a physical send.
      expect(session.metrics.totalAcks).toBe(0);
    } finally {
      releaseReconnect(replacement);
      await sender.close().catch(() => undefined);
    }
  });

  it("reports undelivered RAM frames when fast close exceeds its send deadline", async () => {
    const first = new FakeConnection("primary");
    const replacement = new FakeConnection("secondary");
    let releaseReconnect!: (connection: QwpBinaryConnection) => void;
    const reconnecting = new Promise<QwpBinaryConnection>((resolve) => {
      releaseReconnect = resolve;
    });
    let factoryCalls = 0;
    const session = await QwpIngressSession.connect(
      async () => (factoryCalls++ === 0 ? first : reconnecting),
      { reconnect: { reconnectInitialBackoffMs: 0, reconnectMaxBackoffMs: 0 } },
    );
    const sender = createQwpSender(async () => session, {
      autoFlush: false,
      closeFlushTimeoutMs: 0,
    });
    try {
      first.drop();
      await vi.waitFor(() => expect(factoryCalls).toBe(2));
      await sender.table("events").longColumn("value", 1n).atNow();
      await sender.flush();
      vi.useFakeTimers();
      const outcome = sender.close().then(
        () => undefined,
        (reason: unknown) => reason,
      );
      await vi.advanceTimersByTimeAsync(5_001);
      releaseReconnect(replacement);
      // The error reports the 5 s it waited, not the configured zero.
      expect(await outcome).toMatchObject({
        name: "QwpSenderCloseTimeoutError",
        timeoutMs: 5_000,
        message: expect.stringContaining("timed out after 5000ms"),
      });
      expect(replacement.sent).toHaveLength(0);
      expect(sender.metrics.closed).toBe(true);
    } finally {
      releaseReconnect(replacement);
      vi.useRealTimers();
      await sender.close().catch(() => undefined);
    }
  });

  it("fast-closes quietly after a terminal failure that left nothing unsent", async () => {
    // The failure was already reported where it happened. Rethrowing it from
    // the fast close's send drain made close() reject after every frame had
    // been sent and acknowledged, while the default close resolved.
    const first = new FakeConnection("primary");
    let calls = 0;
    const session = await QwpIngressSession.connect(
      async () => {
        if (calls++ === 0) return first;
        // Terminal: a connected session retries a transport outage forever.
        throw new QwpUpgradeError("unauthorized", {
          kind: QWP_UPGRADE_ERROR_KIND.AUTHENTICATION,
          retryable: false,
          tryNextEndpoint: false,
        });
      },
      { reconnect: { reconnectInitialBackoffMs: 0, reconnectMaxBackoffMs: 0 } },
    );
    const sender = createQwpSender(async () => session, {
      autoFlush: false,
      closeFlushTimeoutMs: 0,
    });
    await sender.table("events").longColumn("value", 1n).atNow();
    const delivered = sender.flushAndWait(1_000);
    await vi.waitFor(() => expect(first.sent).toHaveLength(1));
    first.receive(ingressResponse(QWP_STATUS.OK, 0n));
    await expect(delivered).resolves.toBe(true);

    first.drop();
    await vi.waitFor(() =>
      expect(() => session.waitForAck(-1n)).toThrow("unauthorized"),
    );
    await expect(sender.close()).resolves.toBeUndefined();
  });

  it("rejects a fast close with the failure that stranded unsent frames", async () => {
    const first = new FakeConnection("primary");
    let failReconnect!: () => void;
    const reconnectFails = new Promise<void>((resolve) => {
      failReconnect = resolve;
    });
    let calls = 0;
    const session = await QwpIngressSession.connect(
      async () => {
        if (calls++ === 0) return first;
        await reconnectFails;
        // Terminal: a connected session retries a transport outage forever.
        throw new QwpUpgradeError("unauthorized", {
          kind: QWP_UPGRADE_ERROR_KIND.AUTHENTICATION,
          retryable: false,
          tryNextEndpoint: false,
        });
      },
      { reconnect: { reconnectInitialBackoffMs: 0, reconnectMaxBackoffMs: 0 } },
    );
    const sender = createQwpSender(async () => session, {
      autoFlush: false,
      closeFlushTimeoutMs: 0,
    });
    first.drop();
    await vi.waitFor(() => expect(calls).toBe(2));
    // Published to memory while no connection exists, so never sent.
    await sender.table("events").longColumn("value", 1n).atNow();
    await expect(sender.flush()).resolves.toBe(true);

    failReconnect();
    await expect(sender.close()).rejects.toMatchObject({
      name: "QwpUpgradeError",
      message: "unauthorized",
    });
    expect(first.sent).toHaveLength(0);
  });

  it("sends earlier RAM frames when a fast close discards an over-cap batch", async () => {
    // close() discards a batch the cap can never accept, but the frames that
    // earlier flushes published are not part of it. They were still waiting
    // for the drainer, and closing the session without the send drain dropped
    // them while close() reported only the discarded batch.
    const connection = new FakeConnection("primary");
    // As with ws, a send completes on a later I/O turn, so the frames flushed
    // just before close() are still queued when it runs.
    connection.onSend = () =>
      new Promise<void>((resolve) => setImmediate(resolve));
    const session = await QwpIngressSession.connect(async () => connection, {
      maxBatchSizeBytes: 200,
    });
    const sender = createQwpSender(async () => session, {
      autoFlush: false,
      closeFlushTimeoutMs: 0,
    });
    for (let value = 1n; value <= 3n; value++) {
      await sender.table("events").longColumn("value", value).atNow();
      await expect(sender.flush()).resolves.toBe(true);
    }
    await sender.table("events").stringColumn("v", "x".repeat(500)).atNow();

    await expect(sender.close()).rejects.toBeInstanceOf(QwpBatchTooLargeError);
    expect(connection.sent).toHaveLength(3);
    expect(sender.metrics.pendingRows).toBe(0);
  });

  it("waits for earlier frames' ACK when close() discards an over-cap batch", async () => {
    const first = new FakeConnection("primary");
    const replacement = new FakeConnection("secondary");
    let releaseReconnect!: (connection: QwpBinaryConnection) => void;
    const reconnecting = new Promise<QwpBinaryConnection>((resolve) => {
      releaseReconnect = resolve;
    });
    let factoryCalls = 0;
    const session = await QwpIngressSession.connect(
      async () => (factoryCalls++ === 0 ? first : reconnecting),
      {
        reconnect: { reconnectInitialBackoffMs: 0, reconnectMaxBackoffMs: 0 },
        maxBatchSizeBytes: 200,
      },
    );
    const sender = createQwpSender(async () => session, { autoFlush: false });
    try {
      first.drop();
      await vi.waitFor(() => expect(factoryCalls).toBe(2));
      // Published to memory while no connection exists.
      await sender.table("events").longColumn("value", 1n).atNow();
      await expect(sender.flush()).resolves.toBe(true);
      await sender.table("events").stringColumn("v", "x".repeat(500)).atNow();

      const outcome = sender.close().then(
        () => undefined,
        (reason: unknown) => reason,
      );
      releaseReconnect(replacement);
      await vi.waitFor(() => expect(replacement.sent).toHaveLength(1));
      replacement.receive(ingressResponse(QWP_STATUS.OK, 0n));
      expect(await outcome).toBeInstanceOf(QwpBatchTooLargeError);
      expect(sender.ackedSequence).toBe(0n);
    } finally {
      releaseReconnect(replacement);
      await sender.close().catch(() => undefined);
    }
  });

  it("keeps default RAM replay alive past the five-minute reconnect budget", async () => {
    vi.useFakeTimers();
    let session: QwpIngressSession | undefined;
    try {
      const first = new FakeConnection("primary");
      let attempts = 0;
      session = await QwpIngressSession.connect(
        async () => {
          if (attempts++ === 0) return first;
          throw new Error("offline");
        },
        {
          reconnect: {
            reconnectInitialBackoffMs: 5_000,
            reconnectMaxBackoffMs: 5_000,
          },
        },
      );
      let closed = false;
      void session.closed.then(() => {
        closed = true;
      });
      first.drop();
      await vi.advanceTimersByTimeAsync(300_100);
      expect(attempts).toBeGreaterThan(2);
      expect(closed).toBe(false);
      await expect(
        session.publishFrame(Uint8Array.of(9)),
      ).resolves.toBeUndefined();
      expect(session.metrics.pendingReplayFrames).toBe(1);
    } finally {
      await session?.close();
      vi.useRealTimers();
    }
  });

  it("keeps a connected session retrying past reconnectMaxDurationMs", async () => {
    // As in the Java, Rust and Python clients, the budget bounds only the
    // synchronous initial connect. It used to bound every later reconnect of
    // a foreground session too, which then failed with
    // QwpReconnectExhaustedError once an outage outlasted it.
    vi.useFakeTimers();
    let session: QwpIngressSession | undefined;
    try {
      const first = new FakeConnection("primary");
      const replacement = new FakeConnection("secondary");
      let online = false;
      let attempts = 0;
      session = await QwpIngressSession.connect(
        async () => {
          if (attempts++ === 0) return first;
          if (!online) throw new Error("offline");
          return replacement;
        },
        {
          reconnect: {
            reconnectInitialBackoffMs: 10,
            reconnectMaxBackoffMs: 10,
            reconnectMaxDurationMs: 100,
          },
        },
      );
      const events: string[] = [];
      void session.closed.then(() => events.push("closed"));
      await session.publishFrame(Uint8Array.of(1));
      first.drop();

      await vi.advanceTimersByTimeAsync(1_000);
      expect(attempts).toBeGreaterThan(20);
      expect(events).toEqual([]);
      expect(() => session!.waitForAck(-1n)).not.toThrow();

      online = true;
      await vi.advanceTimersByTimeAsync(20);
      expect(replacement.sent).toEqual([Uint8Array.of(1)]);
      replacement.receive(ingressResponse(QWP_STATUS.OK, 0n));
      await vi.waitFor(() =>
        expect(session!.acknowledgedFrameSequence).toBe(0n),
      );
    } finally {
      await session?.close().catch(() => undefined);
      vi.useRealTimers();
    }
  });

  it("defaults memory-mode ingress reconnect on and replays an unacknowledged frame", async () => {
    const first = new FakeConnection("primary");
    const second = new FakeConnection("secondary");
    const connections = [first, second];
    const session = await QwpIngressSession.connect(async () => {
      const connection = connections.shift();
      if (!connection) throw new Error("no connection available");
      return connection;
    });

    const pending = publishAndWait(session, Uint8Array.of(9));
    await vi.waitFor(() => expect(first.sent).toHaveLength(1));
    first.drop();

    await vi.waitFor(() => expect(second.sent).toEqual(first.sent));
    second.receive(ingressResponse(QWP_STATUS.OK, 0n));
    await expect(pending).resolves.toBe(0n);
    expect(session.metrics.totalFramesReplayed).toBe(1);
    await session.close();
  });

  it("allows automatic ingress reconnect to be disabled", async () => {
    const connection = new FakeConnection("primary");
    let factoryCalls = 0;
    const session = await QwpIngressSession.connect(
      async () => {
        factoryCalls++;
        return connection;
      },
      { reconnect: false },
    );
    const pending = publishAndWait(session, Uint8Array.of(9));
    await vi.waitFor(() => expect(connection.sent).toHaveLength(1));
    connection.drop();

    await expect(pending).rejects.toBeInstanceOf(QwpIngressSessionClosedError);
    expect(factoryCalls).toBe(1);
    await session.close();
  });

  it("applies full jitter to ingress reconnect backoff", async () => {
    vi.useFakeTimers();
    const random = vi.spyOn(Math, "random").mockReturnValue(0.25);
    try {
      const connection = new FakeConnection("primary");
      let factoryCalls = 0;
      const connecting = QwpIngressSession.connect(
        async () => {
          factoryCalls++;
          if (factoryCalls === 1) {
            throw new QwpUpgradeError("offline", {
              kind: QWP_UPGRADE_ERROR_KIND.TRANSPORT,
              retryable: true,
              tryNextEndpoint: true,
            });
          }
          return connection;
        },
        {
          reconnect: {
            reconnectInitialBackoffMs: 100,
            reconnectMaxBackoffMs: 100,
          },
        },
      );

      await vi.advanceTimersByTimeAsync(0);
      expect(factoryCalls).toBe(1);
      await vi.advanceTimersByTimeAsync(24);
      expect(factoryCalls).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      const session = await connecting;
      expect(factoryCalls).toBe(2);
      expect(random).toHaveBeenCalledTimes(1);
      await session.close();
    } finally {
      random.mockRestore();
      vi.useRealTimers();
    }
  });

  it("supports fail-fast and bounded blocking persistent startup", async () => {
    const failFastStore = new TrackingReplayStore();
    let failFastCalls = 0;
    await expect(
      QwpIngressSession.connect(
        async () => {
          failFastCalls++;
          throw new QwpUpgradeError("offline", {
            kind: QWP_UPGRADE_ERROR_KIND.TRANSPORT,
            retryable: true,
            tryNextEndpoint: true,
          });
        },
        {
          backgroundStoreAndForward: true,
          initialConnectMode: "off",
          // A startup budget does not override the single attempt.
          reconnect: {
            reconnectMaxDurationMs: 60_000,
            reconnectInitialBackoffMs: 0,
            reconnectMaxBackoffMs: 0,
          },
          replayStore: failFastStore,
        },
      ),
    ).rejects.toThrow("offline");
    expect(failFastCalls).toBe(1);

    const connected = new FakeConnection("primary");
    const synchronousStore = new TrackingReplayStore();
    let synchronousCalls = 0;
    const session = await QwpIngressSession.connect(
      async () => {
        if (synchronousCalls++ === 0) {
          throw new QwpUpgradeError("starting", {
            kind: QWP_UPGRADE_ERROR_KIND.TRANSPORT,
            retryable: true,
            tryNextEndpoint: true,
          });
        }
        return connected;
      },
      {
        backgroundStoreAndForward: true,
        initialConnectMode: "sync",
        reconnect: {
          reconnectMaxDurationMs: 1_000,
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
        },
        replayStore: synchronousStore,
      },
    );
    expect(synchronousCalls).toBe(2);
    expect(session.handshake).toEqual({ qwpVersion: 1 });
    await session.close();
  });

  it("reconnects instead of latching when an ACK meets a transient journal fault", async () => {
    // A parked maintenance or checkpoint failure surfaces out of the store on
    // the next call and clears itself on the next successful batch. Reaching
    // it while applying a server ACK used to run failTerminal(), which is
    // permanent -- so a filesystem hiccup of about a second ended a healthy
    // producer for the rest of the process lifetime. transmitOnce() already
    // routed the identical class to a reconnect for that reason.
    const connections = [
      new FakeConnection("primary"),
      new FakeConnection("replacement"),
    ];
    let factoryCalls = 0;
    const replayStore = new AckFaultStore(
      "could not trim QWP store-and-forward segment [firstSequence=0]",
    );
    const session = await QwpIngressSession.connect(
      async () => connections[Math.min(factoryCalls++, connections.length - 1)],
      {
        replayStore,
        reconnect: {
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
        },
      },
    );

    await session.publishFrame(Uint8Array.of(1));
    expect(connections[0].sent).toEqual([Uint8Array.of(1)]);

    replayStore.failNextAck = true;
    connections[0].receive(ingressResponse(QWP_STATUS.OK, 0n));

    await vi.waitFor(() => expect(factoryCalls).toBe(2));
    expect(replayStore.ackFailures).toBe(1);
    // acknowledgeThrough() threw before it could retire the frame, so the
    // journal still holds it and the replacement connection replays it. The
    // real store persists its cursor before mutating anything, so this is the
    // same state a crash at this instant would leave.
    expect(Array.from(replayStore.records.keys())).toEqual([0n]);
    await vi.waitFor(() =>
      expect(connections[1].sent).toEqual([Uint8Array.of(1)]),
    );

    // The producer survives. Before the fix every later publish rejected with
    // the journal error for the lifetime of the process.
    connections[1].receive(ingressResponse(QWP_STATUS.OK, 0n));
    await expect(
      session.publishFrame(Uint8Array.of(2)),
    ).resolves.toBeUndefined();
    await session.close();
  });

  it("delivers the replacement ACK to a waiter whose first ACK failed to persist", async () => {
    // The OK marked its frames delivered before acknowledgeThrough() had
    // saved the watermark. When saving failed, the reconnect replayed the
    // frame and the replacement OK was then dropped as a duplicate, so an
    // otherwise idle caller timed out on an already-accepted frame -- and a
    // retry wrote the rows twice.
    const connections: FakeConnection[] = [];
    const replayStore = new AckFaultStore(
      "could not persist QWP ack watermark: EACCES",
    );
    const session = await QwpIngressSession.connect(
      async () => {
        const next = new FakeConnection(`endpoint-${connections.length}`);
        connections.push(next);
        return next;
      },
      {
        replayStore,
        ackTimeoutMs: 5_000,
        reconnect: {
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
        },
      },
    );

    const pending = publishAndWait(session, Uint8Array.of(1));
    await vi.waitFor(() => expect(connections[0].sent).toHaveLength(1));
    replayStore.failNextAck = true;
    connections[0].receive(ingressResponse(QWP_STATUS.OK, 0n));

    await vi.waitFor(() =>
      expect(connections[1]?.sent).toEqual([Uint8Array.of(1)]),
    );
    expect(replayStore.ackFailures).toBe(1);
    // The failed OK must not settle the caller: its ACK was never persisted,
    // so the frame is replayed and only the replacement OK may deliver it.
    let settledEarly = false;
    const markSettled = (): void => {
      settledEarly = true;
    };
    void pending.then(markSettled, markSettled);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settledEarly).toBe(false);
    connections[1].receive(ingressResponse(QWP_STATUS.OK, 0n));

    // No later frame is sent: the replacement ACK alone must settle it.
    await expect(pending).resolves.toBe(0n);
    expect(Array.from(replayStore.records.keys())).toEqual([]);
    await session.close();
  });

  it("delivers an OK once when a reconnect replays its frame while the ACK is persisting", async () => {
    // The OK's frames are marked delivered only after the ACK is persisted.
    // A reconnect during that wait replays the same frames, and the
    // replacement connection's OK can deliver them first. Deciding whether
    // to deliver before the wait made the original OK deliver them again.
    // The stale OK must also leave the replacement connection's log alone:
    // trimming it there dropped the replayed second frame, so the server's
    // OK for that frame was discarded as a duplicate.
    const connections: FakeConnection[] = [];
    const replayStore = new GatedAckStore();
    const okSequences: bigint[] = [];
    const session = await QwpIngressSession.connect(
      async () => {
        const next = new FakeConnection(`endpoint-${connections.length}`);
        connections.push(next);
        return next;
      },
      {
        replayStore,
        ackTimeoutMs: 5_000,
        onResponse: (response) => {
          if (response.status === QWP_STATUS.OK) {
            okSequences.push(response.sequence);
          }
        },
        reconnect: {
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
        },
      },
    );

    const first = publishAndWait(session, Uint8Array.of(1));
    await vi.waitFor(() => expect(connections[0].sent).toHaveLength(1));
    replayStore.holdNextAck();
    connections[0].receive(ingressResponse(QWP_STATUS.OK, 0n));
    await vi.waitFor(() => expect(replayStore.gated).toBe(true));

    // A failed send reconnects while that OK is still being persisted.
    connections[0].onSend = () => Promise.reject(new Error("socket reset"));
    const second = publishAndWait(session, Uint8Array.of(2));
    await vi.waitFor(() =>
      expect(connections[1]?.sent).toEqual([
        Uint8Array.of(1),
        Uint8Array.of(2),
      ]),
    );
    connections[1].receive(ingressResponse(QWP_STATUS.OK, 0n));
    await expect(first).resolves.toBe(0n);

    replayStore.release();
    // The store is in-memory, so the stale OK finishes within the
    // microtasks that follow release(), ahead of this timer.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(okSequences).toEqual([0n]);
    expect(session.metrics.totalAcks).toBe(1);

    // The replayed second frame is still acknowledgeable on the new wire.
    connections[1].receive(ingressResponse(QWP_STATUS.OK, 1n));
    await expect(second).resolves.toBe(1n);
    await vi.waitFor(() => expect(okSequences).toEqual([0n, 1n]));
    expect(Array.from(replayStore.records.keys())).toEqual([]);
    await session.close();
  });

  it("keeps the replacement wire log aligned when a stale OK finishes after a cumulative one", async () => {
    // The replacement connection acknowledges both replayed frames before
    // the original OK finishes persisting. Trimming the new log again by the
    // stale OK's index shifted it by one, so the next frame's OK was dropped
    // and the one after it was applied to the wrong frame.
    const connections: FakeConnection[] = [];
    const replayStore = new GatedAckStore();
    const okSequences: bigint[] = [];
    const session = await QwpIngressSession.connect(
      async () => {
        const next = new FakeConnection(`endpoint-${connections.length}`);
        connections.push(next);
        return next;
      },
      {
        replayStore,
        ackTimeoutMs: 5_000,
        onResponse: (response) => {
          if (response.status === QWP_STATUS.OK) {
            okSequences.push(response.sequence);
          }
        },
        reconnect: {
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
        },
      },
    );

    const first = publishAndWait(session, Uint8Array.of(1));
    await vi.waitFor(() => expect(connections[0].sent).toHaveLength(1));
    replayStore.holdNextAck();
    connections[0].receive(ingressResponse(QWP_STATUS.OK, 0n));
    await vi.waitFor(() => expect(replayStore.gated).toBe(true));

    connections[0].onSend = () => Promise.reject(new Error("socket reset"));
    const second = publishAndWait(session, Uint8Array.of(2));
    await vi.waitFor(() =>
      expect(connections[1]?.sent).toEqual([
        Uint8Array.of(1),
        Uint8Array.of(2),
      ]),
    );
    connections[1].receive(ingressResponse(QWP_STATUS.OK, 1n));
    await expect(second).resolves.toBe(1n);
    await expect(first).resolves.toBe(0n);

    replayStore.release();
    await new Promise((resolve) => setTimeout(resolve, 20));

    const third = publishAndWait(session, Uint8Array.of(3));
    await vi.waitFor(() => expect(connections[1].sent).toHaveLength(3));
    connections[1].receive(ingressResponse(QWP_STATUS.OK, 2n));
    await expect(third).resolves.toBe(2n);
    await vi.waitFor(() => expect(okSequences).toEqual([1n, 2n]));
    expect(Array.from(replayStore.records.keys())).toEqual([]);
    await session.close();
  });

  it("delivers the ACK when persisting fails after the store retired the frame", async () => {
    // The complementary case: the store accepted the ACK and retired the
    // frame, then retiring the recovered uncommitted tail failed. The frame is
    // gone from the journal and is not replayed, so no replacement OK will
    // arrive and this one must be delivered.
    class DiscardFaultStore extends TrackingReplayStore {
      discardCalls = 0;

      async discardThrough(): Promise<void> {
        this.discardCalls++;
        throw new QwpReplayStoreError("could not persist QWP discard: EIO");
      }
    }

    const committed = encodeQwpIngressFrame([symbolTable("ETH-USD")]);
    const replayStore = new DiscardFaultStore();
    replayStore.records.set(5n, committed);
    replayStore.records.set(
      6n,
      encodeQwpIngressFrame([symbolTable("BTC-USD")], { deferCommit: true }),
    );
    const connections: FakeConnection[] = [];
    const session = await QwpIngressSession.connect(
      async () => {
        const next = new FakeConnection(`endpoint-${connections.length}`);
        connections.push(next);
        return next;
      },
      {
        replayStore,
        ackTimeoutMs: 5_000,
        reconnect: {
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
        },
      },
    );

    expect(connections[0].sent).toEqual([committed]);
    const pending = publishAndWait(session, Uint8Array.of(1));
    await vi.waitFor(() => expect(connections[0].sent).toHaveLength(2));
    // One cumulative OK covers the recovered prefix and the live frame, so
    // the tail's predecessor is retired by this ACK and the tail with it.
    connections[0].receive(ingressResponse(QWP_STATUS.OK, 1n));

    // Frame sequences continue after the recovered frames 5 and 6.
    await expect(pending).resolves.toBe(7n);
    await vi.waitFor(() => expect(connections.length).toBe(2));
    expect(connections[1].sent).toEqual([]);
    expect(replayStore.discardCalls).toBe(1);
    await session.close();
  });

  it("wakes an ACK waiter on a recovered frame when retiring the recovered tail fails", async () => {
    // The OK covers recovered frames only, so it has no publication to
    // deliver. The store retired the frame before the tail discard failed, so
    // nothing is replayed and no later response would wake a waiter parked on
    // it: the failure path itself has to, or the waiter stalled to its timeout.
    class DiscardFaultStore extends TrackingReplayStore {
      discardCalls = 0;

      async discardThrough(): Promise<void> {
        this.discardCalls++;
        throw new QwpReplayStoreError("could not persist QWP discard: EIO");
      }
    }

    const committed = encodeQwpIngressFrame([symbolTable("ETH-USD")]);
    const replayStore = new DiscardFaultStore();
    replayStore.records.set(5n, committed);
    replayStore.records.set(
      6n,
      encodeQwpIngressFrame([symbolTable("BTC-USD")], { deferCommit: true }),
    );
    const connections: FakeConnection[] = [];
    const session = await QwpIngressSession.connect(
      async () => {
        const next = new FakeConnection(`endpoint-${connections.length}`);
        connections.push(next);
        return next;
      },
      {
        replayStore,
        ackTimeoutMs: 5_000,
        reconnect: {
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
        },
      },
    );

    expect(connections[0].sent).toEqual([committed]);
    // Its timeout outlasts the test's, so a missed wake-up fails the test
    // rather than resolving late.
    const parked = session.waitForAck(5n, 60_000);
    connections[0].receive(ingressResponse(QWP_STATUS.OK, 0n));

    await expect(parked).resolves.toBe(true);
    await vi.waitFor(() => expect(connections.length).toBe(2));
    expect(replayStore.discardCalls).toBe(1);
    expect(session.acknowledgedFrameSequence).toBe(5n);
    expect(connections[1].sent).toEqual([]);
    await session.close();
  });

  it("publishes a durable trim's watermark when retiring the recovered tail fails", async () => {
    // The durable counterpart: a DURABLE_ACK trims the journal, then retiring
    // the recovered uncommitted tail fails. Nothing is left to replay, so no
    // later response would publish the watermark and the waiter stalled.
    class DiscardFaultStore extends TrackingReplayStore {
      discardCalls = 0;

      async discardThrough(): Promise<void> {
        this.discardCalls++;
        throw new QwpReplayStoreError("could not persist QWP discard: EIO");
      }
    }

    const committed = encodeQwpIngressFrame([symbolTable("ETH-USD")]);
    const replayStore = new DiscardFaultStore();
    replayStore.records.set(5n, committed);
    replayStore.records.set(
      6n,
      encodeQwpIngressFrame([symbolTable("BTC-USD")], { deferCommit: true }),
    );
    const connections: FakeConnection[] = [];
    const session = await QwpIngressSession.connect(
      async () => {
        const next = new FakeConnection(`endpoint-${connections.length}`, {
          qwpVersion: 1,
          durableAckEnabled: true,
        });
        connections.push(next);
        return next;
      },
      {
        replayStore,
        ackTimeoutMs: 5_000,
        durableAckKeepaliveMs: 0,
        reconnect: {
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
        },
      },
    );

    expect(connections[0].sent).toEqual([committed]);
    await session.publishFrame(Uint8Array.of(1));
    await vi.waitFor(() => expect(connections[0].sent).toHaveLength(2));
    // Parked before the trim, so publishing the watermark is not enough: the
    // waiter has to be woken too. Its timeout outlasts the test's, so a missed
    // wake-up fails the test rather than resolving late. Frame sequences
    // continue after the recovered frames 5 and 6.
    const parked = session.waitForAck(7n, 60_000);
    connections[0].receive(
      ingressResponse(QWP_STATUS.OK, 1n, [["trades", 9n]]),
    );
    connections[0].receive(durableResponse([["trades", 9n]]));

    await expect(parked).resolves.toBe(true);
    await vi.waitFor(() => expect(connections.length).toBe(2));
    expect(replayStore.discardCalls).toBe(1);
    expect(Array.from(replayStore.records.keys())).toEqual([]);
    // A waiter arriving after the trim sees the published watermark at once.
    await expect(session.waitForAck(7n, 1_000)).resolves.toBe(true);
    expect(session.acknowledgedFrameSequence).toBe(7n);
    expect(connections[1].sent).toEqual([]);
    await session.close();
  });

  it("delivers a retired frame's ACK once when a stale OK also fails after retiring it", async () => {
    // Both OKs for the frame reach the catch block's delivery: the stale one
    // was persisting when a reconnect replayed the frame, and each fails to
    // retire the recovered tail after the store has retired the frame. The
    // replacement OK delivers first, so the stale one must find nothing left
    // to deliver rather than delivering the frame a second time.
    class GatedDiscardFaultStore extends GatedAckStore {
      discardCalls = 0;

      async discardThrough(): Promise<void> {
        this.discardCalls++;
        throw new QwpReplayStoreError("could not persist QWP discard: EIO");
      }
    }

    const committed = encodeQwpIngressFrame([symbolTable("ETH-USD")]);
    const replayStore = new GatedDiscardFaultStore();
    replayStore.records.set(5n, committed);
    replayStore.records.set(
      6n,
      encodeQwpIngressFrame([symbolTable("BTC-USD")], { deferCommit: true }),
    );
    const connections: FakeConnection[] = [];
    const okSequences: bigint[] = [];
    const session = await QwpIngressSession.connect(
      async () => {
        const next = new FakeConnection(`endpoint-${connections.length}`);
        connections.push(next);
        return next;
      },
      {
        replayStore,
        ackTimeoutMs: 5_000,
        onResponse: (response) => {
          if (response.status === QWP_STATUS.OK) {
            okSequences.push(response.sequence);
          }
        },
        reconnect: {
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
        },
      },
    );

    expect(connections[0].sent).toEqual([committed]);
    const first = publishAndWait(session, Uint8Array.of(1));
    await vi.waitFor(() => expect(connections[0].sent).toHaveLength(2));
    replayStore.holdNextAck();
    connections[0].receive(ingressResponse(QWP_STATUS.OK, 1n));
    await vi.waitFor(() => expect(replayStore.gated).toBe(true));

    // A failed send reconnects while that OK is still being persisted.
    connections[0].onSend = () => Promise.reject(new Error("socket reset"));
    const second = publishAndWait(session, Uint8Array.of(2));
    await vi.waitFor(() =>
      expect(connections[1]?.sent).toEqual([
        committed,
        Uint8Array.of(1),
        Uint8Array.of(2),
      ]),
    );
    // The replacement OK retires the frame, fails on the tail, and delivers.
    connections[1].receive(ingressResponse(QWP_STATUS.OK, 1n));
    // Frame sequences continue after the recovered frames 5 and 6.
    await expect(first).resolves.toBe(7n);
    await vi.waitFor(() =>
      expect(connections[2]?.sent).toEqual([Uint8Array.of(2)]),
    );
    expect(replayStore.discardCalls).toBe(1);

    // The stale OK now fails on the tail too, with its frame already retired.
    replayStore.release();
    await vi.waitFor(() => expect(replayStore.discardCalls).toBe(2));
    // The in-memory store settles the rest within microtasks; one macrotask
    // lets a wrongly delivered OK reach onResponse before the check.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(okSequences).toEqual([0n]);
    expect(session.metrics.totalAcks).toBe(1);

    connections[2].receive(ingressResponse(QWP_STATUS.OK, 0n));
    await expect(second).resolves.toBe(8n);
    await vi.waitFor(() => expect(okSequences).toEqual([0n, 1n]));
    expect(session.metrics.totalAcks).toBe(2);
    await session.close();
  });

  it("stays terminal when an ACK meets a journal verdict rather than a fault", async () => {
    // Corrupt bytes read the same way on every attempt, so reconnecting would
    // spin. The store marks such failures non-retryable and this path honours
    // that rather than retrying everything that is not a server rejection.
    class CorruptOnAckStore extends TrackingReplayStore {
      override async acknowledgeThrough(): Promise<void> {
        throw new QwpReplayStoreCorruptionError(
          "QWP store-and-forward segment is corrupt",
        );
      }
    }

    const connection = new FakeConnection("primary");
    let factoryCalls = 0;
    const session = await QwpIngressSession.connect(
      async () => {
        factoryCalls++;
        return connection;
      },
      { replayStore: new CorruptOnAckStore() },
    );

    await session.publishFrame(Uint8Array.of(1));
    connection.receive(ingressResponse(QWP_STATUS.OK, 0n));
    await expect(session.closed).resolves.toMatchObject({ code: 1011 });

    // A failed session rejects synchronously, so go through a thunk.
    await expect(async () =>
      session.publishFrame(Uint8Array.of(2)),
    ).rejects.toThrow(/corrupt/);
    // No replacement was sought: retrying corrupt bytes only spins.
    expect(factoryCalls).toBe(1);
    await session.close().catch(() => undefined);
  });

  it("publishes while initially offline and drains after a background connection", async () => {
    const connection = new FakeConnection("primary");
    const replayStore = new TrackingReplayStore();
    let releaseOnline!: () => void;
    const online = new Promise<void>((resolve) => {
      releaseOnline = resolve;
    });
    let factoryCalls = 0;
    const session = await QwpIngressSession.connect(
      async () => {
        if (factoryCalls++ === 0) {
          throw new QwpUpgradeError("offline", {
            kind: QWP_UPGRADE_ERROR_KIND.TRANSPORT,
            retryable: true,
            tryNextEndpoint: true,
          });
        }
        await online;
        return connection;
      },
      {
        backgroundStoreAndForward: true,
        reconnect: {
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
        },
        replayStore,
      },
    );

    await expect(
      session.publishFrame(Uint8Array.of(1)),
    ).resolves.toBeUndefined();
    await expect(
      session.publishFrame(Uint8Array.of(2)),
    ).resolves.toBeUndefined();
    expect(Array.from(replayStore.records.keys())).toEqual([0n, 1n]);
    expect(connection.sent).toEqual([]);
    expect(session.metrics).toMatchObject({
      pendingReplayFrames: 2,
      totalFramesSent: 0,
    });
    expect(session.publishedFrameSequence).toBe(1n);
    expect(session.acknowledgedFrameSequence).toBe(-1n);
    const acknowledged = session.waitForAck(1n, 1_000);

    releaseOnline();
    await vi.waitFor(() =>
      expect(connection.sent).toEqual([Uint8Array.of(1), Uint8Array.of(2)]),
    );
    connection.receive(ingressResponse(QWP_STATUS.OK, 1n));
    await expect(acknowledged).resolves.toBe(true);
    await vi.waitFor(() => expect(replayStore.records.size).toBe(0));
    expect(session.acknowledgedFrameSequence).toBe(1n);
    expect(session.metrics).toMatchObject({
      ackedSequence: 1n,
      pendingReplayFrames: 0,
      totalFramesSent: 2,
    });
    await session.close();
  });

  it("drops background payloads after persistence and reads them lazily for drain", async () => {
    const connection = new FakeConnection("primary");
    const replayStore = new LazyTrackingReplayStore();
    let releaseOnline!: () => void;
    const online = new Promise<void>((resolve) => {
      releaseOnline = resolve;
    });
    let factoryCalls = 0;
    const session = await QwpIngressSession.connect(
      async () => {
        if (factoryCalls++ === 0) {
          throw new QwpUpgradeError("offline", {
            kind: QWP_UPGRADE_ERROR_KIND.TRANSPORT,
            retryable: true,
            tryNextEndpoint: true,
          });
        }
        await online;
        return connection;
      },
      {
        backgroundStoreAndForward: true,
        reconnect: {
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
        },
        replayStore,
      },
    );

    await session.publishFrame(Uint8Array.of(1));
    await session.publishFrame(Uint8Array.of(2));
    expect(replayStore.loadCalls).toBe(0);
    expect(replayStore.reads).toEqual([]);

    releaseOnline();
    await vi.waitFor(() =>
      expect(connection.sent).toEqual([Uint8Array.of(1), Uint8Array.of(2)]),
    );
    expect(replayStore.reads).toEqual([0n, 1n]);
    await session.close();
  });

  it("does not log a frame against a connection installed during its journal read", async () => {
    // With a lazy store the drain always reads from disk, and that read can
    // park behind an fsyncing append for longer than a jittered reconnect
    // takes. install() swaps the wire log wholesale, so a frame pushed after
    // the swap occupies the replacement's wire slot while being written to the
    // dead socket: the replacement's next cumulative ACK then retires a frame
    // no server ever received, and its journal record is deleted.
    let releaseRead!: () => void;
    const parked = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    class ParkingReadStore extends LazyTrackingReplayStore {
      parkNextRead = false;

      override async readPayload(frameSequence: bigint): Promise<Uint8Array> {
        if (this.parkNextRead) {
          this.parkNextRead = false;
          await parked;
        }
        return super.readPayload(frameSequence);
      }
    }

    const connections: FakeConnection[] = [];
    const replayStore = new ParkingReadStore();
    const session = await QwpIngressSession.connect(
      async () => {
        const connection = new FakeConnection(`node-${connections.length}`);
        connections.push(connection);
        return connection;
      },
      {
        backgroundStoreAndForward: true,
        reconnect: {
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
        },
        replayStore,
      },
    );

    await session.publishFrame(Uint8Array.of(1));
    await vi.waitFor(() => expect(connections[0].sent).toHaveLength(1));

    // Park the next drain read, then drop the connection underneath it.
    replayStore.parkNextRead = true;
    await session.publishFrame(Uint8Array.of(2));
    connections[0].drop();
    await vi.waitFor(() => expect(connections.length).toBe(2));
    releaseRead();

    // Frame 2 must reach the live connection, not the dropped one.
    await vi.waitFor(() =>
      expect(
        connections[1].sent.some(
          (payload) => payload[payload.length - 1] === 2,
        ),
      ).toBe(true),
    );
    await session.close();
  });

  it("sends a frame whose journal read fails after a reconnect installed the replacement", async () => {
    // The same parked read, but failing transiently once it resumes. The
    // replacement had nothing to replay -- the frame was not on the wire yet --
    // so marking the frame transmitted and asking the dead connection to
    // reconnect stranded it: it never reached the replacement, whose next
    // cumulative OK then deleted its journal record as acknowledged.
    let failRead!: (error: Error) => void;
    const parked = new Promise<never>((_resolve, reject) => {
      failRead = reject;
    });
    void parked.catch(() => undefined);
    class FailingParkedReadStore extends LazyTrackingReplayStore {
      parkNextRead = false;

      override async readPayload(frameSequence: bigint): Promise<Uint8Array> {
        if (this.parkNextRead) {
          this.parkNextRead = false;
          await parked;
        }
        return super.readPayload(frameSequence);
      }
    }

    const connections: FakeConnection[] = [];
    const replayStore = new FailingParkedReadStore();
    const session = await QwpIngressSession.connect(
      async () => {
        const connection = new FakeConnection(`node-${connections.length}`);
        connections.push(connection);
        return connection;
      },
      {
        backgroundStoreAndForward: true,
        reconnect: {
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
        },
        replayStore,
      },
    );

    // Acknowledge frame 1 first, so the replacement has nothing to replay.
    await session.publishFrame(Uint8Array.of(1));
    await vi.waitFor(() => expect(connections[0].sent).toHaveLength(1));
    connections[0].receive(ingressResponse(QWP_STATUS.OK, 0n));
    await vi.waitFor(() => expect(replayStore.records.size).toBe(0));

    replayStore.parkNextRead = true;
    await session.publishFrame(Uint8Array.of(2));
    connections[0].drop();
    await vi.waitFor(() => expect(connections.length).toBe(2));
    failRead(
      new QwpReplayStoreError(
        "could not trim QWP store-and-forward segment [firstSequence=0]",
      ),
    );

    await session.publishFrame(Uint8Array.of(3));
    await vi.waitFor(() =>
      expect(
        connections[1].sent.map((payload) => payload[payload.length - 1]),
      ).toEqual([2, 3]),
    );
    connections[1].receive(ingressResponse(QWP_STATUS.OK, 1n));
    await vi.waitFor(() => expect(replayStore.records.size).toBe(0));
    await session.close();
  });

  it("retries a transient journal read instead of latching the sender", async () => {
    // A store read can fail transiently -- a briefly full or read-only
    // filesystem parks the trim failure for about a second and the store
    // clears it on the next successful batch. enqueueDrain's only handler is
    // failTerminal, so before the fix that transient condition ended the
    // producer for the rest of the process lifetime with its frames stranded
    // on disk, which is exactly what the store-level retry exists to prevent.
    class FlakyReadStore extends LazyTrackingReplayStore {
      failNextRead = true;

      override async readPayload(frameSequence: bigint): Promise<Uint8Array> {
        if (this.failNextRead) {
          this.failNextRead = false;
          throw new QwpReplayStoreError(
            "could not trim QWP store-and-forward segment [firstSequence=0]",
          );
        }
        return super.readPayload(frameSequence);
      }
    }

    const connections: FakeConnection[] = [];
    const replayStore = new FlakyReadStore();
    const session = await QwpIngressSession.connect(
      async () => {
        const connection = new FakeConnection(`node-${connections.length}`);
        connections.push(connection);
        return connection;
      },
      {
        backgroundStoreAndForward: true,
        reconnect: {
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
        },
        replayStore,
      },
    );

    await session.publishFrame(Uint8Array.of(1));

    // The frame is still journalled, so a reconnect replays it once the store
    // recovers rather than the sender going terminal.
    await vi.waitFor(() =>
      expect(
        connections.some((connection) =>
          connection.sent.some((payload) => payload[payload.length - 1] === 1),
        ),
      ).toBe(true),
    );
    // The producer never sees the transient failure.
    await expect(
      session.publishFrame(Uint8Array.of(2)),
    ).resolves.toBeUndefined();
    await session.close();
  });

  it("stays terminal when a replay read reports that the journal lock was lost", async () => {
    const lockLost = new QwpReplayStoreLockLostError("/qwp/sender-0");
    class LockLostReadStore extends LazyTrackingReplayStore {
      override async readPayload(): Promise<Uint8Array> {
        throw lockLost;
      }
    }

    const replayStore = new LockLostReadStore();
    let factoryCalls = 0;
    const session = await QwpIngressSession.connect(
      async () => {
        factoryCalls++;
        return new FakeConnection(`node-${factoryCalls}`);
      },
      {
        backgroundStoreAndForward: true,
        reconnect: {
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
        },
        replayStore,
      },
    );

    await session.publishFrame(Uint8Array.of(1));
    await expect(session.closed).resolves.toMatchObject({ code: 1011 });
    expect(session.metrics.lastError).toBe(lockLost);
    expect(factoryCalls).toBe(1);
    await vi.waitFor(() => expect(replayStore.closeCount).toBe(1));
    await session.close().catch(() => undefined);
  });

  it("starts an async session in the background without the internal flag", async () => {
    // Only the Node adapter used to set backgroundStoreAndForward beside the
    // mode. The browser adapter passes session options straight through, so
    // "async" ran a synchronous startup there: connect() blocked until
    // reconnectMaxDurationMs ran out and then threw QwpReconnectExhaustedError.
    let online = false;
    let factoryCalls = 0;
    const connections: FakeConnection[] = [];
    const session = await QwpIngressSession.connect(
      async () => {
        factoryCalls++;
        if (!online) throw new Error("connection refused");
        const connection = new FakeConnection(`node-${factoryCalls}`);
        connections.push(connection);
        return connection;
      },
      {
        initialConnectMode: "async",
        reconnect: {
          // Exhausts a synchronous startup at once; a background one does
          // not read it.
          reconnectMaxDurationMs: 1,
          reconnectInitialBackoffMs: 1,
          reconnectMaxBackoffMs: 1,
        },
      },
    );
    // Accepted while every attempt still fails: memory replay holds it.
    await session.publishFrame(Uint8Array.of(7));
    await vi.waitFor(() => expect(factoryCalls).toBeGreaterThan(3));
    expect(connections).toEqual([]);

    online = true;
    await vi.waitFor(() =>
      expect(connections[0]?.sent).toEqual([Uint8Array.of(7)]),
    );
    connections[0].receive(ingressResponse(QWP_STATUS.OK, 0n));
    await session.waitForAck(session.publishedFrameSequence);
    await session.close();
  });

  it("validates initialConnectMode before the first connection attempt", async () => {
    // An unknown mode fell through every comparison and ran as "sync", and
    // a retrying mode on a fixed connection silently ran as "off".
    let factoryCalls = 0;
    const factory = async (): Promise<QwpBinaryConnection> => {
      factoryCalls++;
      throw new Error("connection refused");
    };
    await expect(
      QwpIngressSession.connect(factory, {
        initialConnectMode: "later" as never,
      }),
    ).rejects.toThrow("initialConnectMode must be 'off', 'sync', or 'async'");
    for (const initialConnectMode of ["sync", "async"] as const) {
      await expect(
        QwpIngressSession.connect(factory, {
          initialConnectMode,
          reconnect: false,
        }),
      ).rejects.toThrow(
        `initialConnectMode '${initialConnectMode}' requires ingress reconnect`,
      );
      expect(
        () =>
          new QwpIngressSession(new FakeConnection("fixed"), {
            initialConnectMode,
          }),
      ).toThrow(
        "an initialConnectMode other than 'off' requires QwpIngressSession.connect(factory, options)",
      );
    }
    expect(factoryCalls).toBe(0);

    // "off" is what a fixed connection does anyway: one attempt.
    await expect(
      QwpIngressSession.connect(factory, {
        initialConnectMode: "off",
        reconnect: false,
      }),
    ).rejects.toThrow("connection refused");
    expect(factoryCalls).toBe(1);
  });

  it("keeps an asynchronous initial authentication rejection terminal", async () => {
    const replayStore = new TrackingReplayStore();
    let factoryCalls = 0;
    const session = await QwpIngressSession.connect(
      async () => {
        factoryCalls++;
        throw new QwpUpgradeError("unauthorized", {
          kind: QWP_UPGRADE_ERROR_KIND.AUTHENTICATION,
          retryable: false,
          tryNextEndpoint: false,
        });
      },
      {
        backgroundStoreAndForward: true,
        initialConnectMode: "async",
        reconnect: {
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
        },
        replayStore,
      },
    );
    await session.closed;
    await vi.waitFor(() =>
      expect(session.metrics.lastError?.message).toBe("unauthorized"),
    );
    expect(factoryCalls).toBe(1);
    await session.close();
  });

  it("retries an initial per-endpoint upgrade rejection instead of latching", async () => {
    // The sibling of the case above, and the line between them is whether the
    // whole cluster would repeat the rejection. A 404 is the one node mid-
    // deploy returns while its peers are healthy -- the connector says so by
    // setting tryNextEndpoint -- so it must not end a producer whose connect()
    // has already resolved and whose first flush() has already been accepted.
    // It used to: the retry-forever exemption was gated on having connected
    // once, so attempt 1 went terminal and, under the documented lazy_connect
    // default of memory replay, took the buffered frames with it.
    const replayStore = new TrackingReplayStore();
    let factoryCalls = 0;
    const session = await QwpIngressSession.connect(
      async () => {
        factoryCalls++;
        throw new QwpUpgradeError("not found", {
          kind: QWP_UPGRADE_ERROR_KIND.HTTP_REJECTED,
          statusCode: 404,
          retryable: false,
          tryNextEndpoint: true,
        });
      },
      {
        backgroundStoreAndForward: true,
        initialConnectMode: "async",
        reconnect: {
          reconnectInitialBackoffMs: 1,
          reconnectMaxBackoffMs: 1,
        },
        replayStore,
      },
    );
    await vi.waitFor(() => expect(factoryCalls).toBeGreaterThan(3));
    await session.close();
  });

  it("fails fast on a configuration fault instead of retrying it", async () => {
    // Option validation runs inside the per-attempt callback, so the reconnect
    // loop met a permanently invalid option exactly as it meets a refused
    // connection: the classifier retries anything carrying no `retryable`
    // flag, so this burned the whole budget -- five minutes on the shipped
    // ingress defaults, silently -- and then reported a generic exhaustion
    // whose cause named the deadline rather than the option.
    let factoryCalls = 0;
    await expect(
      QwpIngressSession.connect(
        async () => {
          factoryCalls++;
          validateQwpWebSocketTimeouts({ connectTimeoutMs: 0 });
          throw new Error("validation should have rejected this call");
        },
        {
          initialConnectMode: "sync",
          reconnect: {
            reconnectMaxDurationMs: 2_000,
            reconnectInitialBackoffMs: 1,
            reconnectMaxBackoffMs: 1,
          },
        },
      ),
    ).rejects.toThrow(/connectTimeoutMs must be a positive finite number/);
    expect(factoryCalls).toBe(1);
  });

  it("keeps durable-ACK mismatch fail-fast for blocking SF startup", async () => {
    for (const initialConnectMode of ["off", "sync"] as const) {
      let factoryCalls = 0;
      await expect(
        QwpIngressSession.connect(
          async () => {
            factoryCalls++;
            throw new QwpDurableAckUnavailableError("ws://primary/write/v4");
          },
          {
            backgroundStoreAndForward: true,
            initialConnectMode,
            // Room for many retries, so a retried mismatch would show.
            reconnect: {
              reconnectMaxDurationMs: 200,
              reconnectInitialBackoffMs: 0,
              reconnectMaxBackoffMs: 0,
            },
            replayStore: new TrackingReplayStore(),
          },
        ),
      ).rejects.toBeInstanceOf(QwpDurableAckUnavailableError);
      expect(factoryCalls).toBe(1);
    }
  });

  it("keeps a mixed durable-ACK and transport failure sweep retryable", async () => {
    let factoryCalls = 0;
    await expect(
      QwpIngressSession.connect(
        async () => {
          factoryCalls++;
          throw new QwpFailoverError([
            {
              endpoint: "ws://old-primary/write/v4",
              error: new QwpDurableAckUnavailableError(
                "ws://old-primary/write/v4",
              ),
            },
            {
              endpoint: "ws://offline/write/v4",
              error: new Error("connection refused"),
            },
          ]);
        },
        {
          backgroundStoreAndForward: true,
          initialConnectMode: "sync",
          reconnect: {
            reconnectMaxDurationMs: 50,
            reconnectInitialBackoffMs: 1,
            reconnectMaxBackoffMs: 1,
          },
          replayStore: new TrackingReplayStore(),
        },
      ),
    ).rejects.toBeInstanceOf(QwpReconnectExhaustedError);
    // Retried until the startup budget ran out, not failed on the first sweep.
    expect(factoryCalls).toBeGreaterThan(1);
  });

  it("strips endpoint credentials from events handed to onEvent", async () => {
    // QwpUpgradeError and QwpFailoverError scrub the identical endpoint, and
    // test/qwp/session.test.ts pins that. The reconnect events did not, and
    // the documented use of onEvent is to log the whole event -- so a
    // credential-bearing endpoint, which the browser entry point accepts and
    // which any custom connection factory can supply on either runtime,
    // reached the console and whatever telemetry follows it.
    const credentialed = "wss://alice:s3cr3t@questdb.example:9000/write/v4";
    const redacted = "wss://questdb.example:9000/write/v4";
    const events: QwpReconnectEvent[] = [];
    const connection = new FakeConnection(credentialed);
    const session = await QwpIngressSession.connect(async () => connection, {
      reconnect: {
        reconnectInitialBackoffMs: 0,
        reconnectMaxBackoffMs: 0,
        onEvent: (event) => events.push(event),
      },
    });
    await vi.waitFor(() => expect(events.length).toBeGreaterThan(0));
    for (const event of events) {
      expect(JSON.stringify(event), event.kind).not.toContain("s3cr3t");
      if (event.endpoint !== undefined) {
        expect(event.endpoint, event.kind).toBe(redacted);
      }
    }
    await session.close();
  });

  it("retries durable-ACK mismatch during asynchronous foreground startup", async () => {
    const connection = new FakeConnection("primary", {
      qwpVersion: 1,
      durableAckEnabled: true,
    });
    const events: QwpReconnectEvent[] = [];
    let factoryCalls = 0;
    const session = await QwpIngressSession.connect(
      async () => {
        factoryCalls++;
        if (factoryCalls <= 2) {
          throw new QwpDurableAckUnavailableError("ws://primary/write/v4");
        }
        return connection;
      },
      {
        backgroundStoreAndForward: true,
        initialConnectMode: "async",
        reconnect: {
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
          onEvent: (event) => events.push(event),
        },
        replayStore: new TrackingReplayStore(),
      },
    );

    await session.publishFrame(Uint8Array.of(7));
    await vi.waitFor(() => expect(connection.sent).toEqual([Uint8Array.of(7)]));
    await vi.waitFor(() =>
      expect(
        events
          .filter(
            (event) =>
              event.kind === QWP_RECONNECT_EVENT_KIND.DURABLE_ACK_UNAVAILABLE,
          )
          .map((event) => event.attempt),
      ).toEqual([1, 2]),
    );
    expect(
      events.some(
        (event) =>
          event.kind ===
          QWP_RECONNECT_EVENT_KIND.DURABLE_ACK_PERSISTENT_FAILURE,
      ),
    ).toBe(false);
    await session.close();
  });

  it("bounds consecutive orphan durable-ACK mismatch episodes", async () => {
    const events: QwpReconnectEvent[] = [];
    let factoryCalls = 0;
    const session = await QwpIngressSession.connect(
      async () => {
        factoryCalls++;
        throw new QwpDurableAckUnavailableError("ws://primary/write/v4");
      },
      {
        backgroundStoreAndForward: true,
        initialConnectMode: "async",
        orphanStoreAndForward: true,
        orphanDurableAckMismatchMaxDurationMs: 0,
        reconnect: {
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
          onEvent: (event) => events.push(event),
        },
        replayStore: new TrackingReplayStore(),
      },
    );

    await session.closed;
    await vi.waitFor(() =>
      expect(
        events.filter(
          (event) =>
            event.kind ===
            QWP_RECONNECT_EVENT_KIND.DURABLE_ACK_PERSISTENT_FAILURE,
        ),
      ).toHaveLength(1),
    );
    const unavailable = events.filter(
      (event) =>
        event.kind === QWP_RECONNECT_EVENT_KIND.DURABLE_ACK_UNAVAILABLE,
    );
    expect(factoryCalls).toBe(16);
    expect(unavailable).toHaveLength(15);
    expect(unavailable.map((event) => event.attempt)).toEqual(
      Array.from({ length: 15 }, (_, index) => index + 1),
    );
    expect(session.metrics.lastError).toMatchObject({
      name: "QwpDurableAckPersistentFailureError",
      attempts: 16,
    });
    await session.close();
  });

  it("does not count mixed endpoint sweeps as orphan durable-ACK mismatches", async () => {
    const connection = new FakeConnection("primary", {
      qwpVersion: 1,
      durableAckEnabled: true,
    });
    const events: QwpReconnectEvent[] = [];
    let factoryCalls = 0;
    const session = await QwpIngressSession.connect(
      async () => {
        factoryCalls++;
        if (factoryCalls <= 16) {
          throw new QwpFailoverError([
            {
              endpoint: "ws://old-primary/write/v4",
              error: new QwpDurableAckUnavailableError(
                "ws://old-primary/write/v4",
              ),
            },
            {
              endpoint: "ws://offline/write/v4",
              error: new Error("connection refused"),
            },
          ]);
        }
        return connection;
      },
      {
        backgroundStoreAndForward: true,
        initialConnectMode: "async",
        orphanStoreAndForward: true,
        orphanDurableAckMismatchMaxDurationMs: 0,
        reconnect: {
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
          onEvent: (event) => events.push(event),
        },
        replayStore: new TrackingReplayStore(),
      },
    );

    await vi.waitFor(() => expect(factoryCalls).toBe(17));
    expect(
      events.some(
        (event) =>
          event.kind === QWP_RECONNECT_EVENT_KIND.DURABLE_ACK_UNAVAILABLE ||
          event.kind ===
            QWP_RECONNECT_EVENT_KIND.DURABLE_ACK_PERSISTENT_FAILURE,
      ),
    ).toBe(false);
    expect(session.metrics.lastError).toBeUndefined();
    await session.close();
  });

  it("holds an orphan durable-ACK episode open for its whole window", async () => {
    // The attempt cap and the duration window are both required, exactly as
    // for a capability-gap episode. As alternatives the fixed 16-attempt cap
    // always won -- about 26s at the default backoff -- so the window could
    // never bind and a brief gap during a rolling restart quarantined an
    // orphan slot. The cap is not configurable, so it must not act alone.
    const events: QwpReconnectEvent[] = [];
    let factoryCalls = 0;
    const session = await QwpIngressSession.connect(
      async () => {
        factoryCalls++;
        await new Promise((resolve) => setTimeout(resolve, 5));
        throw new QwpDurableAckUnavailableError("ws://primary/write/v4");
      },
      {
        backgroundStoreAndForward: true,
        initialConnectMode: "async",
        orphanStoreAndForward: true,
        // 16 attempts at ~5ms each land well inside this window.
        orphanDurableAckMismatchMaxDurationMs: 400,
        reconnect: {
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
          onEvent: (event) => events.push(event),
        },
        replayStore: new TrackingReplayStore(),
      },
    );

    // Reaching the attempt cap alone must not escalate.
    await vi.waitFor(() => expect(factoryCalls).toBeGreaterThan(16));
    expect(
      events.some(
        (event) =>
          event.kind ===
          QWP_RECONNECT_EVENT_KIND.DURABLE_ACK_PERSISTENT_FAILURE,
      ),
    ).toBe(false);

    await session.closed;
    await vi.waitFor(() =>
      expect(
        events.filter(
          (event) =>
            event.kind ===
            QWP_RECONNECT_EVENT_KIND.DURABLE_ACK_PERSISTENT_FAILURE,
        ),
      ).toHaveLength(1),
    );
    // Escalation waited for the window, so it took more than the cap's tries.
    expect(factoryCalls).toBeGreaterThan(16);
    expect(session.metrics.lastError).toMatchObject({
      name: "QwpDurableAckPersistentFailureError",
      attempts: factoryCalls,
    });
    await session.close();
  });

  it("resets an orphan durable-ACK episode after primary unavailability", async () => {
    const connection = new FakeConnection("primary", {
      qwpVersion: 1,
      durableAckEnabled: true,
    });
    const events: QwpReconnectEvent[] = [];
    let factoryCalls = 0;
    const session = await QwpIngressSession.connect(
      async () => {
        factoryCalls++;
        if (factoryCalls <= 15 || (factoryCalls >= 17 && factoryCalls <= 31)) {
          throw new QwpDurableAckUnavailableError("ws://primary/write/v4");
        }
        if (factoryCalls === 16) {
          throw new QwpUpgradeError("all endpoints are replicas", {
            kind: QWP_UPGRADE_ERROR_KIND.ROLE_REJECTED,
            retryable: true,
            tryNextEndpoint: true,
            serverRole: "REPLICA",
          });
        }
        return connection;
      },
      {
        backgroundStoreAndForward: true,
        initialConnectMode: "async",
        orphanStoreAndForward: true,
        orphanDurableAckMismatchMaxDurationMs: 0,
        reconnect: {
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
          onEvent: (event) => events.push(event),
        },
        replayStore: new TrackingReplayStore(),
      },
    );

    await vi.waitFor(() => expect(factoryCalls).toBe(32));
    await vi.waitFor(() =>
      expect(
        events.filter(
          (event) =>
            event.kind === QWP_RECONNECT_EVENT_KIND.PRIMARY_UNAVAILABLE,
        ),
      ).toHaveLength(1),
    );
    await vi.waitFor(() =>
      expect(
        events.filter(
          (event) =>
            event.kind === QWP_RECONNECT_EVENT_KIND.DURABLE_ACK_UNAVAILABLE,
        ),
      ).toHaveLength(30),
    );
    const unavailableAttempts = events
      .filter(
        (event) =>
          event.kind === QWP_RECONNECT_EVENT_KIND.DURABLE_ACK_UNAVAILABLE,
      )
      .map((event) => event.attempt);
    expect(unavailableAttempts).toEqual([
      ...Array.from({ length: 15 }, (_, index) => index + 1),
      ...Array.from({ length: 15 }, (_, index) => index + 1),
    ]);
    expect(
      events.some(
        (event) =>
          event.kind ===
          QWP_RECONNECT_EVENT_KIND.DURABLE_ACK_PERSISTENT_FAILURE,
      ),
    ).toBe(false);
    await session.close();
  });

  it("resets an orphan durable-ACK episode after a transport outage", async () => {
    const connection = new FakeConnection("primary", {
      qwpVersion: 1,
      durableAckEnabled: true,
    });
    const events: QwpReconnectEvent[] = [];
    let factoryCalls = 0;
    const session = await QwpIngressSession.connect(
      async () => {
        factoryCalls++;
        if (factoryCalls <= 15 || (factoryCalls >= 17 && factoryCalls <= 31)) {
          throw new QwpDurableAckUnavailableError("ws://primary/write/v4");
        }
        if (factoryCalls === 16) {
          throw new Error("cluster temporarily unreachable");
        }
        return connection;
      },
      {
        backgroundStoreAndForward: true,
        initialConnectMode: "async",
        orphanStoreAndForward: true,
        orphanDurableAckMismatchMaxDurationMs: 0,
        reconnect: {
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
          onEvent: (event) => events.push(event),
        },
        replayStore: new TrackingReplayStore(),
      },
    );

    await vi.waitFor(() => expect(factoryCalls).toBe(32));
    await vi.waitFor(() =>
      expect(
        events.filter(
          (event) =>
            event.kind === QWP_RECONNECT_EVENT_KIND.DURABLE_ACK_UNAVAILABLE,
        ),
      ).toHaveLength(30),
    );
    expect(
      events
        .filter(
          (event) =>
            event.kind === QWP_RECONNECT_EVENT_KIND.DURABLE_ACK_UNAVAILABLE,
        )
        .map((event) => event.attempt),
    ).toEqual([
      ...Array.from({ length: 15 }, (_, index) => index + 1),
      ...Array.from({ length: 15 }, (_, index) => index + 1),
    ]);
    expect(
      events.some(
        (event) =>
          event.kind ===
          QWP_RECONNECT_EVENT_KIND.DURABLE_ACK_PERSISTENT_FAILURE,
      ),
    ).toBe(false);
    await session.close();
  });

  it("keeps an unconfirmed owner fail-fast for a blocking startup", async () => {
    // Like a missing durable ACK: a writable endpoint without the feature is
    // the caller's to see when it starts, with a journal or without one.
    for (const backgroundStoreAndForward of [false, true]) {
      for (const initialConnectMode of ["off", "sync"] as const) {
        let factoryCalls = 0;
        await expect(
          QwpIngressSession.connect(
            async () => {
              factoryCalls++;
              throw new QwpOwnedByMismatchError(
                "ws://primary/write/v4",
                "team_a",
                undefined,
              );
            },
            {
              backgroundStoreAndForward,
              initialConnectMode,
              // Room for many retries, so a retried gap would show.
              reconnect: {
                reconnectMaxDurationMs: 200,
                reconnectInitialBackoffMs: 0,
                reconnectMaxBackoffMs: 0,
              },
              replayStore: backgroundStoreAndForward
                ? new TrackingReplayStore()
                : undefined,
            },
          ),
        ).rejects.toBeInstanceOf(QwpOwnedByMismatchError);
        expect(factoryCalls).toBe(1);
      }
    }
  });

  it("rides out an unconfirmed owner during asynchronous foreground startup", async () => {
    const connection = new FakeConnection("primary");
    const events: QwpReconnectEvent[] = [];
    let factoryCalls = 0;
    const session = await QwpIngressSession.connect(
      async () => {
        factoryCalls++;
        if (factoryCalls <= 2) {
          throw new QwpOwnedByMismatchError(
            "ws://primary/write/v4",
            "team_a",
            undefined,
          );
        }
        return connection;
      },
      {
        backgroundStoreAndForward: true,
        initialConnectMode: "async",
        reconnect: {
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
          onEvent: (event) => events.push(event),
        },
        replayStore: new TrackingReplayStore(),
      },
    );

    await session.publishFrame(Uint8Array.of(7));
    await vi.waitFor(() => expect(connection.sent).toEqual([Uint8Array.of(7)]));
    expect(factoryCalls).toBe(3);
    await session.close(); // drain onEvent before inspecting the sweeps
    expect(session.metrics.droppedConnectionNotifications).toBe(0);
    // Each refused sweep is reported with the owner gap as its cause, without
    // a durable-ACK event.
    expect(
      events
        .filter(
          (event) =>
            event.kind === QWP_RECONNECT_EVENT_KIND.ALL_ENDPOINTS_UNREACHABLE,
        )
        .map((event) => event.cause),
    ).toEqual([
      expect.any(QwpOwnedByMismatchError),
      expect.any(QwpOwnedByMismatchError),
    ]);
    expect(
      events.some(
        (event) =>
          event.kind === QWP_RECONNECT_EVENT_KIND.DURABLE_ACK_UNAVAILABLE ||
          event.kind ===
            QWP_RECONNECT_EVENT_KIND.DURABLE_ACK_PERSISTENT_FAILURE,
      ),
    ).toBe(false);
  });

  it("rides out an unconfirmed owner once foreground SF connected", async () => {
    // A rolling upgrade, or a failover to a node it has not reached yet, must
    // not strand a running producer's journal.
    const first = new FakeConnection("primary");
    const replacement = new FakeConnection("primary");
    const replayStore = new TrackingReplayStore();
    let factoryCalls = 0;
    const session = await QwpIngressSession.connect(
      async () => {
        factoryCalls++;
        if (factoryCalls === 1) return first;
        if (factoryCalls <= 4) {
          throw new QwpOwnedByMismatchError(
            "ws://primary/write/v4",
            "team_a",
            "other",
          );
        }
        return replacement;
      },
      {
        backgroundStoreAndForward: true,
        initialConnectMode: "off",
        reconnect: { reconnectInitialBackoffMs: 0, reconnectMaxBackoffMs: 0 },
        replayStore,
      },
    );

    await session.publishFrame(Uint8Array.of(7));
    await vi.waitFor(() => expect(first.sent).toEqual([Uint8Array.of(7)]));
    first.drop();
    await vi.waitFor(() => {
      expect(factoryCalls).toBe(5);
      expect(replacement.sent).toEqual([Uint8Array.of(7)]);
    });
    replacement.receive(ingressResponse(QWP_STATUS.OK, 0n));
    await vi.waitFor(() => expect(replayStore.records.size).toBe(0));
    expect(session.metrics.lastError).toBeUndefined();
    await session.close();
  });

  it("ends a memory-replay sender on an unconfirmed owner, as on a missing durable ACK", async () => {
    // Without a journal or an asynchronous startup, a reconnect fails on a
    // capability gap as it fails on any rejection that is not retryable.
    const first = new FakeConnection("primary");
    let factoryCalls = 0;
    const session = await QwpIngressSession.connect(
      async () => {
        factoryCalls++;
        if (factoryCalls === 1) return first;
        throw new QwpOwnedByMismatchError(
          "ws://primary/write/v4",
          "team_a",
          undefined,
        );
      },
      {
        initialConnectMode: "off",
        reconnect: { reconnectInitialBackoffMs: 0, reconnectMaxBackoffMs: 0 },
      },
    );

    first.drop();
    await session.closed;
    expect(factoryCalls).toBe(2);
    expect(session.metrics.lastError).toBeInstanceOf(QwpOwnedByMismatchError);
    await session.close();
  });

  it.each([0, 15])(
    "reports the last owner gap separately from the shared budget (%i earlier ACK gaps)",
    async (ackGaps) => {
      // The writable endpoints lack the feature, which a rolling upgrade clears,
      // so an orphan rides the gap out within the settle budget and quarantines
      // the slot only once it runs out: replaying it elsewhere would auto-create
      // tables without the owner the adopting sender requested.
      const events: QwpReconnectEvent[] = [];
      let factoryCalls = 0;
      const session = await QwpIngressSession.connect(
        async () => {
          if (++factoryCalls <= ackGaps) {
            throw new QwpDurableAckUnavailableError("ws://primary/write/v4");
          }
          throw new QwpOwnedByMismatchError(
            "ws://primary/write/v4",
            "team_a",
            undefined,
          );
        },
        {
          backgroundStoreAndForward: true,
          initialConnectMode: "async",
          orphanStoreAndForward: true,
          orphanDurableAckMismatchMaxDurationMs: 0,
          reconnect: {
            reconnectInitialBackoffMs: 0,
            reconnectMaxBackoffMs: 0,
            onEvent: (event) => events.push(event),
          },
          replayStore: new TrackingReplayStore(),
        },
      );

      await session.closed;
      expect(factoryCalls).toBe(16);
      const failure = session.metrics.lastError;
      expect(failure).toBeInstanceOf(QwpOwnedByPersistentFailureError);
      expect(failure).toMatchObject({
        attempts: 16,
        cause: expect.any(QwpOwnedByMismatchError),
      });
      expect(failure?.message).toMatch(
        /^QWP orphan replay capability gap persisted \[attempts=16\/16, episodeMs=[\d.]+\]; final sweep: QWP server did not confirm owned_by/,
      );
      // session.closed does not wait for onEvent. Drain the inbox and verify
      // close didn't drop the notification we're checking for.
      await session.close();
      expect(session.metrics.droppedConnectionNotifications).toBe(0);
      expect(
        events.filter(
          (event) =>
            event.kind === QWP_RECONNECT_EVENT_KIND.DURABLE_ACK_UNAVAILABLE,
        ),
      ).toHaveLength(ackGaps);
      expect(
        events.some(
          (event) =>
            event.kind ===
            QWP_RECONNECT_EVENT_KIND.DURABLE_ACK_PERSISTENT_FAILURE,
        ),
      ).toBe(false);
    },
  );

  it("shares one orphan capability-gap budget between durable ACK and owned_by", async () => {
    // Either gap is a sweep that found the cluster short of a capability the
    // replay needs, so sweeps that alternate between them are one uninterrupted
    // episode, not two budgets of their own.
    const events: QwpReconnectEvent[] = [];
    let factoryCalls = 0;
    const session = await QwpIngressSession.connect(
      async () => {
        factoryCalls++;
        throw factoryCalls % 2 === 1
          ? new QwpOwnedByMismatchError(
              "ws://primary/write/v4",
              "team_a",
              undefined,
            )
          : new QwpDurableAckUnavailableError("ws://primary/write/v4");
      },
      {
        backgroundStoreAndForward: true,
        initialConnectMode: "async",
        orphanStoreAndForward: true,
        orphanDurableAckMismatchMaxDurationMs: 0,
        reconnect: {
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
          onEvent: (event) => events.push(event),
        },
        replayStore: new TrackingReplayStore(),
      },
    );

    await session.closed;
    expect(factoryCalls, "the two gaps must share one budget").toBe(16);
    // Only the durable-ACK sweeps, the even ones, report durable ACK, numbered
    // within the shared episode. The last sweep is one of them, so it reports
    // the persistent failure instead of the unavailability.
    await vi.waitFor(() =>
      expect(
        events
          .filter(
            (event) =>
              event.kind ===
              QWP_RECONNECT_EVENT_KIND.DURABLE_ACK_PERSISTENT_FAILURE,
          )
          .map((event) => event.attempt),
      ).toEqual([16]),
    );
    expect(
      events
        .filter(
          (event) =>
            event.kind === QWP_RECONNECT_EVENT_KIND.DURABLE_ACK_UNAVAILABLE,
        )
        .map((event) => event.attempt),
    ).toEqual([2, 4, 6, 8, 10, 12, 14]);
    expect(session.metrics.lastError).toMatchObject({
      name: "QwpDurableAckPersistentFailureError",
      attempts: 16,
      message: expect.stringMatching(
        /capability gap persisted \[attempts=16\/16, .*\]; final sweep: QWP durable ACK was requested/,
      ),
    });
    await session.close();
  });

  it("does not count a sweep that also met a transport failure as an owner gap", async () => {
    // The offline endpoint may come back with the feature, so the sweep is an
    // ordinary retryable failure that spends none of the orphan's budget.
    const connection = new FakeConnection("primary");
    let factoryCalls = 0;
    const session = await QwpIngressSession.connect(
      async () => {
        factoryCalls++;
        if (factoryCalls <= 16) {
          throw new QwpFailoverError([
            {
              endpoint: "ws://old-primary/write/v4",
              error: new QwpOwnedByMismatchError(
                "ws://old-primary/write/v4",
                "team_a",
                undefined,
              ),
            },
            {
              endpoint: "ws://offline/write/v4",
              error: new Error("connection refused"),
            },
          ]);
        }
        return connection;
      },
      {
        backgroundStoreAndForward: true,
        initialConnectMode: "async",
        orphanStoreAndForward: true,
        orphanDurableAckMismatchMaxDurationMs: 0,
        reconnect: { reconnectInitialBackoffMs: 0, reconnectMaxBackoffMs: 0 },
        replayStore: new TrackingReplayStore(),
      },
    );

    await vi.waitFor(() => expect(factoryCalls).toBe(17));
    expect(session.metrics.lastError).toBeUndefined();
    await session.close();
  });

  it.each([
    [
      "owner then owner",
      (endpoint: string): Error =>
        new QwpOwnedByMismatchError(endpoint, "team_a", undefined),
    ],
    [
      "owner then durable ACK",
      (endpoint: string): Error => new QwpDurableAckUnavailableError(endpoint),
    ],
  ] as const)(
    "treats a sweep in which every endpoint lacks a capability as one gap (%s)",
    async (_gaps, secondGap) => {
      // Every endpoint completed the upgrade without a capability the session
      // asked for, so the sweep is a capability gap as a whole, named by its
      // first endpoint: a blocking startup fails at once, and an orphan spends
      // its shared budget on such sweeps before it quarantines the slot.
      const sweep = (): QwpFailoverError =>
        new QwpFailoverError([
          {
            endpoint: "ws://node-a/write/v4",
            error: new QwpOwnedByMismatchError(
              "ws://node-a/write/v4",
              "team_a",
              undefined,
            ),
          },
          {
            endpoint: "ws://node-b/write/v4",
            error: secondGap("ws://node-b/write/v4"),
          },
        ]);

      let startupCalls = 0;
      await expect(
        QwpIngressSession.connect(
          async () => {
            startupCalls++;
            throw sweep();
          },
          {
            backgroundStoreAndForward: true,
            initialConnectMode: "sync",
            // Room for many retries, so a retried gap would show.
            reconnect: {
              reconnectMaxDurationMs: 200,
              reconnectInitialBackoffMs: 0,
              reconnectMaxBackoffMs: 0,
            },
            replayStore: new TrackingReplayStore(),
          },
        ),
      ).rejects.toBeInstanceOf(QwpOwnedByMismatchError);
      expect(startupCalls).toBe(1);

      let orphanCalls = 0;
      const session = await QwpIngressSession.connect(
        async () => {
          orphanCalls++;
          throw sweep();
        },
        {
          backgroundStoreAndForward: true,
          initialConnectMode: "async",
          orphanStoreAndForward: true,
          orphanDurableAckMismatchMaxDurationMs: 0,
          reconnect: { reconnectInitialBackoffMs: 0, reconnectMaxBackoffMs: 0 },
          replayStore: new TrackingReplayStore(),
        },
      );
      await session.closed;
      expect(orphanCalls).toBe(16);
      expect(session.metrics.lastError).toBeInstanceOf(
        QwpOwnedByPersistentFailureError,
      );
      await session.close();
    },
  );

  it("retries endpoint-policy failures forever after foreground SF connected once", async () => {
    const first = new FakeConnection("primary");
    const replacement = new FakeConnection("primary");
    const replayStore = new TrackingReplayStore();
    let factoryCalls = 0;
    const session = await QwpIngressSession.connect(
      async () => {
        factoryCalls++;
        if (factoryCalls === 1) return first;
        if (factoryCalls === 2) {
          throw new QwpUpgradeError("credentials are rotating", {
            kind: QWP_UPGRADE_ERROR_KIND.AUTHENTICATION,
            retryable: false,
            tryNextEndpoint: false,
          });
        }
        return replacement;
      },
      {
        backgroundStoreAndForward: true,
        initialConnectMode: "off",
        reconnect: {
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
        },
        replayStore,
      },
    );

    await session.publishFrame(Uint8Array.of(7));
    await vi.waitFor(() => expect(first.sent).toEqual([Uint8Array.of(7)]));
    first.drop();
    await vi.waitFor(() => {
      expect(factoryCalls).toBe(3);
      expect(replacement.sent).toEqual([Uint8Array.of(7)]);
    });
    replacement.receive(ingressResponse(QWP_STATUS.OK, 0n));
    await vi.waitFor(() => expect(replayStore.records.size).toBe(0));
    await session.close();
  });

  it("retries endpoint-policy failures forever after an async in-memory sender connected once", async () => {
    // "async" runs the background replay loop without a journal too, which is
    // how every pooled sender starts under lazy_connect=on.
    const first = new FakeConnection("primary");
    const replacement = new FakeConnection("primary");
    let factoryCalls = 0;
    const session = await QwpIngressSession.connect(
      async () => {
        factoryCalls++;
        if (factoryCalls === 1) return first;
        if (factoryCalls <= 3) {
          throw new QwpUpgradeError("credentials are rotating", {
            kind: QWP_UPGRADE_ERROR_KIND.AUTHENTICATION,
            retryable: false,
            tryNextEndpoint: false,
          });
        }
        return replacement;
      },
      {
        initialConnectMode: "async",
        reconnect: {
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
        },
      },
    );

    await session.publishFrame(Uint8Array.of(7));
    await vi.waitFor(() => expect(first.sent).toEqual([Uint8Array.of(7)]));
    first.drop();
    await vi.waitFor(() => {
      expect(factoryCalls).toBe(4);
      expect(replacement.sent).toEqual([Uint8Array.of(7)]);
    });
    replacement.receive(ingressResponse(QWP_STATUS.OK, 0n));
    await expect(session.waitForAck(0n, 1_000)).resolves.toBe(true);
    await session.close();
  });

  it("quarantines only orphan symbol catch-up cap gaps after count and dwell", async () => {
    const foregroundStore = new FailOnceDictionaryReplayStore();
    foregroundStore.symbols.push("x".repeat(64));
    foregroundStore.records.set(0n, Uint8Array.of(1));
    let foregroundCalls = 0;
    let recovered!: FakeConnection;
    const foreground = await QwpIngressSession.connect(
      async () => {
        foregroundCalls++;
        const cap = foregroundCalls <= 16 ? 16 : 1024;
        const candidate = new FakeConnection("primary", {
          qwpVersion: 1,
          maxBatchSizeBytes: cap,
        });
        if (cap === 1024) recovered = candidate;
        return candidate;
      },
      {
        backgroundStoreAndForward: true,
        // A blocking startup returns after its first successful WebSocket
        // connection, even when recovered dictionary catch-up must move to
        // the unbounded foreground replay loop.
        initialConnectMode: "sync",
        catchUpCapGapMinEscalationWindowMs: 0,
        reconnect: {
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
        },
        replayStore: foregroundStore,
      },
    );
    await vi.waitFor(() => {
      expect(foregroundCalls).toBe(17);
      expect(recovered.sent).toHaveLength(2);
    });
    expect(foreground.metrics.lastError).toBeUndefined();
    await foreground.close();

    const rootDirectory = await createTemporaryDirectory();
    const orphanDirectory = join(rootDirectory, "orphan");
    await mkdir(orphanDirectory);
    const segment = Buffer.alloc(32);
    segment.write("SF01", 0, "ascii");
    segment.writeUInt8(1, 4);
    segment.writeUInt8(1, 24);
    await writeFile(join(orphanDirectory, "sf-0000000000000000.sfa"), segment);

    const orphanStore = new FailOnceDictionaryReplayStore();
    orphanStore.symbols.push("x".repeat(64));
    orphanStore.records.set(0n, Uint8Array.of(1));
    const senderErrors: QwpSenderError[] = [];
    let orphanCalls = 0;
    const drainer = new QwpNodeOrphanDrainer({
      rootDirectory,
      scanIntervalMs: 0,
      durableAckPollIntervalMs: 0,
      createSession: async () =>
        QwpIngressSession.connect(
          async () => {
            orphanCalls++;
            return new FakeConnection("primary", {
              qwpVersion: 1,
              maxBatchSizeBytes: 16,
            });
          },
          {
            backgroundStoreAndForward: true,
            initialConnectMode: "async",
            orphanStoreAndForward: true,
            catchUpCapGapMinEscalationWindowMs: 0,
            reconnect: {
              reconnectInitialBackoffMs: 0,
              reconnectMaxBackoffMs: 0,
            },
            replayStore: orphanStore,
          },
        ),
      onSenderError: (error) => senderErrors.push(error),
    });
    try {
      drainer.start();
      await vi.waitFor(() => expect(drainer.metrics.failed).toBe(1));
      expect(drainer.metrics.retrying).toBe(0);
      expect(orphanCalls).toBe(16);
      expect(await readdir(orphanDirectory)).toContain(
        QWP_ORPHAN_FAILED_SENTINEL,
      );
      await vi.waitFor(() => expect(senderErrors).toHaveLength(1));
      expect(senderErrors[0]).toMatchObject({
        category: QWP_SENDER_ERROR_CATEGORY.DATA_LOSS,
        appliedPolicy: QWP_SENDER_ERROR_POLICY.ABANDONED,
        quarantinedPath: orphanDirectory,
        serverMessage: expect.stringMatching(
          /attempt=16\/16.*data must be resent/,
        ),
      });
    } finally {
      await drainer.close();
      await rm(rootDirectory, { recursive: true, force: true });
    }
  });

  it("preserves durable dictionary IDs after frame journal backpressure", async () => {
    const replayStore = new FailOnceDictionaryReplayStore();
    const session = await QwpIngressSession.connect(
      async () => {
        throw new QwpUpgradeError("offline", {
          kind: QWP_UPGRADE_ERROR_KIND.TRANSPORT,
          retryable: true,
          tryNextEndpoint: true,
        });
      },
      {
        backgroundStoreAndForward: true,
        reconnect: {
          reconnectInitialBackoffMs: 10_000,
          reconnectMaxBackoffMs: 10_000,
        },
        replayStore,
      },
    );

    await expect(
      session.publishTablesDelta([symbolTable("ETH-USD")]),
    ).rejects.toThrow("journal is full");
    expect(replayStore.symbols).toEqual(["ETH-USD"]);
    expect(replayStore.records.size).toBe(0);

    await expect(
      session.publishTablesDelta([symbolTable("BTC-USD")]),
    ).resolves.toBeUndefined();
    expect(replayStore.appendAttempts).toBe(2);
    expect(replayStore.symbols).toEqual(["ETH-USD", "BTC-USD"]);
    // The rejected append consumed no frame sequence, so the surviving record
    // is the journal's first. A hole here would make the store reject every
    // later append as non-contiguous.
    expect([...replayStore.records.keys()]).toEqual([0n]);
    expect(
      decodeQwpIngressSymbolDictionaryDelta(replayStore.records.get(0n)!),
    ).toEqual({ startId: 0, entries: ["ETH-USD", "BTC-USD"] });
    await session.close();
  });

  it("trims the wire log as cumulative ACKs arrive", async () => {
    const connection = new FakeConnection("primary");
    const session = await QwpIngressSession.connect(async () => connection);
    // The wire log is indexed by wire sequence and is not part of the public
    // surface, but the invariant it has to hold is: it stays proportional to
    // what is unacknowledged, never to everything ever sent on the connection.
    const wireLog = () =>
      (
        session as unknown as {
          connection: { wireFrames: readonly { payload?: Uint8Array }[] };
        }
      ).connection.wireFrames;

    const payload = new Uint8Array(1024).fill(7);
    for (let index = 0; index < 200; index++) {
      // Publication now completes at the memory buffer; wait for physical
      // delivery before injecting an ACK a real server could only send then.
      await session.publishFrame(payload);
      await vi.waitFor(() => expect(connection.sent).toHaveLength(index + 1));
      connection.receive(ingressResponse(QWP_STATUS.OK, BigInt(index)));
    }

    // Retaining the acknowledged prefix pinned every payload for the life of
    // the connection and made each ACK scan it three times over.
    await vi.waitFor(() => expect(wireLog().length).toBeLessThanOrEqual(2));
    expect(
      wireLog().reduce(
        (total, frame) => total + (frame.payload?.byteLength ?? 0),
        0,
      ),
    ).toBeLessThanOrEqual(payload.byteLength * 2);

    await session.close();
  });

  it("keeps journal appends contiguous after a rejected append", async () => {
    const replayStore = new ContiguousReplayStore();
    const session = await QwpIngressSession.connect(
      async () => {
        throw new QwpUpgradeError("offline", {
          kind: QWP_UPGRADE_ERROR_KIND.TRANSPORT,
          retryable: true,
          tryNextEndpoint: true,
        });
      },
      {
        backgroundStoreAndForward: true,
        reconnect: {
          reconnectInitialBackoffMs: 10_000,
          reconnectMaxBackoffMs: 10_000,
        },
        replayStore,
      },
    );

    await expect(session.publishFrame(Uint8Array.of(1))).rejects.toThrow(
      "journal is full",
    );

    // Journal exhaustion is the one error a producer may see, and it must be
    // survivable: once there is room again every later frame has to be
    // accepted. Consuming a sequence for the rejected append would leave a
    // hole and make the store reject everything that followed until the
    // journal drained completely.
    await expect(
      session.publishFrame(Uint8Array.of(2)),
    ).resolves.toBeUndefined();
    await expect(
      session.publishFrame(Uint8Array.of(3)),
    ).resolves.toBeUndefined();
    expect([...replayStore.records.keys()]).toEqual([0n, 1n]);

    await session.close();
  });

  it("retains high-level rows until journal publication succeeds, then waits for their ACK", async () => {
    const connection = new FakeConnection("primary");
    const replayStore = new FailOnceDictionaryReplayStore();
    const session = await QwpIngressSession.connect(async () => connection, {
      ackTimeoutMs: 1_000,
      reconnect: {},
      replayStore,
    });
    const sender = createQwpSender(async () => session, { autoFlush: false });
    await sender.table("trades").symbol("symbol", "ETH-USD").atNow();

    await expect(sender.flush()).rejects.toThrow("journal is full");
    expect(sender.metrics).toMatchObject({
      pendingRows: 1,
      totalRowsPublished: 0,
      totalFlushFailures: 1,
    });
    expect(sender.publishedSequence).toBe(-1n);
    expect(replayStore.symbols).toEqual(["ETH-USD"]);
    expect(replayStore.records.size).toBe(0);

    const retried = sender.flushAndWait();
    await vi.waitFor(() => expect(connection.sent).toHaveLength(1));
    expect(decodeQwpIngressSymbolDictionaryDelta(connection.sent[0])).toEqual({
      startId: 0,
      entries: ["ETH-USD"],
    });
    expect(sender.metrics.pendingRows).toBe(0);
    connection.receive(ingressResponse(QWP_STATUS.OK, 0n));
    await expect(retried).resolves.toBe(true);
    expect(sender.ackedSequence).toBe(0n);
    expect(sender.metrics).toMatchObject({
      pendingRows: 0,
      totalRowsPublished: 1,
      totalFlushes: 2,
    });
    await sender.close();
  });

  it("stops a split batch after a failed journal prefix", async () => {
    const connection = new FakeConnection("primary");
    const replayStore = new FailOnceDictionaryReplayStore(2);
    const symbols = ["symbol-0000", "symbol-1111", "symbol-2222"];
    const sizingDictionary = new QwpSymbolDictionary();
    const cap = encodeQwpIngressFrame([symbolTable(symbols[0])], {
      dictionary: sizingDictionary,
      confirmedMaxSymbolId: -1,
    }).byteLength;
    const session = await QwpIngressSession.connect(async () => connection, {
      ackTimeoutMs: 1_000,
      reconnect: {},
      replayStore,
      maxBatchSizeBytes: cap,
    });

    await expect(
      session.publishTablesDelta([symbolRows(symbols)]),
    ).rejects.toThrow("journal is full");
    expect([...replayStore.records.keys()]).toEqual([0n]);
    expect(connection.sent).toHaveLength(1);
    expect(decodeQwpIngressSymbolDictionaryDelta(connection.sent[0])).toEqual({
      startId: 0,
      entries: [symbols[0]],
    });
    // The failed second frame persisted its sidecar entry before its frame
    // append failed; the suppressed third frame persisted neither.
    expect(replayStore.symbols).toEqual(symbols.slice(0, 2));

    await expect(
      session.publishTablesDelta([symbolRows(symbols)]),
    ).resolves.toBeUndefined();
    expect(connection.sent).toHaveLength(4);
    expect(connection.sent.slice(1).every((frame) => frame.length <= cap)).toBe(
      true,
    );
    expect(decodeQwpIngressSymbolDictionaryDelta(connection.sent[1])).toEqual({
      startId: 1,
      entries: [symbols[1]],
    });
    connection.receive(
      ingressResponse(QWP_STATUS.OK, BigInt(connection.sent.length - 1)),
    );
    await expect(waitForPublished(session)).resolves.toBe(3n);
    await session.close();
  });

  it.each([QWP_SF_BACKPRESSURE_POLICY.ERROR, QWP_SF_BACKPRESSURE_POLICY.WAIT])(
    "preflights split batches against retained-dictionary capacity under %s",
    async (backpressurePolicy) => {
      const directory = await createTemporaryDirectory();
      const connection = new FakeConnection("primary");
      const maxBytes = 460;
      const replayStore = new QwpNodeFileReplayStore({
        directory,
        maxSegmentBytes: 297,
        maxBytes,
        durability: QWP_SF_DURABILITY.MEMORY,
        backpressurePolicy,
        appendDeadlineMs: 50,
      });
      const session = await QwpIngressSession.connect(async () => connection, {
        reconnect: {},
        replayStore,
        maxBatchSizeBytes: 297,
      });
      const table = new QwpTableBuffer("events");
      for (const [symbol, fill] of [
        ["alpha", "a"],
        ["beta", "b"],
      ] as const) {
        table
          .getOrCreateColumn("kind", QWP_COLUMN_TYPE.SYMBOL)!
          .values.push(symbol);
        table
          .getOrCreateColumn("payload", QWP_COLUMN_TYPE.VARCHAR)!
          .values.push(fill.repeat(150));
        table.nextRow();
      }

      try {
        await expect(
          session.publishTablesDelta([table], { deferCommit: true }),
        ).resolves.toBeUndefined();
        expect(connection.sent).toHaveLength(2);
        expect(
          connection.sent.every(
            (frame) => (frame[5] & QWP_FLAG_DEFER_COMMIT) !== 0,
          ),
        ).toBe(true);
        expect(await replayStore.loadSymbolDictionary()).toEqual([
          "alpha",
          "beta",
        ]);
        expect(replayStore.metrics).toMatchObject({
          pendingRecords: 2,
          pendingSegments: 2,
          totalBackpressureStalls: 0,
          totalAppendTimeouts: 0,
        });
        expect(replayStore.metrics.totalBytes).toBeGreaterThan(maxBytes);
      } finally {
        await session.close();
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it("preflights a split batch before publishing a deferred journal prefix", async () => {
    const directory = await createTemporaryDirectory();
    const connection = new FakeConnection("primary");
    const replayStore = new QwpNodeFileReplayStore({
      directory,
      maxSegmentBytes: 128,
      // One fixed segment: 24-byte segment header, 8-byte record header,
      // and the configured 128-byte maximum frame payload.
      maxBytes: 160,
    });
    const session = await QwpIngressSession.connect(async () => connection, {
      backgroundStoreAndForward: true,
      reconnect: {},
      replayStore,
      maxBatchSizeBytes: 128,
    });
    const table = new QwpTableBuffer("t");
    for (const suffix of ["a", "b", "c"]) {
      table
        .getOrCreateColumn("value", QWP_COLUMN_TYPE.VARCHAR)!
        .values.push(suffix.repeat(60));
      table.nextRow();
    }

    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        await expect(session.publishTables([table])).rejects.toBeInstanceOf(
          QwpReplayStoreBatchTooLargeError,
        );
        expect(replayStore.metrics.pendingRecords).toBe(0);
        expect(connection.sent).toHaveLength(0);
      }
      const recovered = publishAndWait(session, Uint8Array.of(7));
      await vi.waitFor(() => expect(connection.sent).toHaveLength(1));
      connection.receive(ingressResponse(QWP_STATUS.OK, 0n));
      await expect(recovered).resolves.toBe(0n);
      await vi.waitFor(() =>
        expect(replayStore.metrics.pendingRecords).toBe(0),
      );
    } finally {
      await session.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("preflights split batches against the in-memory replay budget", async () => {
    const connection = new FakeConnection("primary");
    const session = await QwpIngressSession.connect(async () => connection, {
      backgroundStoreAndForward: true,
      reconnect: {},
      // Room for any one frame of the batch, not for all three.
      memoryReplayMaxBytes: 136 + QWP_MEMORY_REPLAY_RECORD_OVERHEAD_BYTES,
      maxBatchSizeBytes: 128,
    });
    const table = new QwpTableBuffer("t");
    for (const suffix of ["a", "b", "c"]) {
      table
        .getOrCreateColumn("value", QWP_COLUMN_TYPE.VARCHAR)!
        .values.push(suffix.repeat(60));
      table.nextRow();
    }

    try {
      await expect(session.publishTables([table])).rejects.toBeInstanceOf(
        QwpMemoryReplayBatchTooLargeError,
      );
      expect(session.metrics.pendingReplayFrames).toBe(0);
      expect(connection.sent).toHaveLength(0);
      const recovered = publishAndWait(session, Uint8Array.of(7));
      await vi.waitFor(() => expect(connection.sent).toHaveLength(1));
      connection.receive(ingressResponse(QWP_STATUS.OK, 0n));
      await expect(recovered).resolves.toBe(0n);
    } finally {
      await session.close();
    }
  });

  it("falls back to full symbols after dictionary persistence fails", async () => {
    const connection = new FakeConnection("primary");
    const replayStore = new FailingDictionaryPersistenceReplayStore();
    const session = await QwpIngressSession.connect(async () => connection, {
      ackTimeoutMs: 1_000,
      reconnect: {},
      replayStore,
    });

    await expect(
      session.publishTablesDelta([symbolTable("ETH-USD")]),
    ).rejects.toBeInstanceOf(QwpReplayDictionaryPersistenceError);
    expect(replayStore.appendSymbolDictionaryCalls).toBe(1);
    expect(replayStore.records.size).toBe(0);
    expect(connection.sent).toEqual([]);

    await expect(
      session.publishTablesDelta([symbolTable("BTC-USD")]),
    ).resolves.toBeUndefined();
    expect(connection.sent).toHaveLength(1);
    expect(decodeQwpIngressSymbolDictionaryDelta(connection.sent[0])).toBe(
      undefined,
    );
    expect(replayStore.appendSymbolDictionaryCalls).toBe(1);
    expect(replayStore.records.size).toBe(1);
    await session.close();
  });

  it("acknowledges a retry after dictionary persistence fails", async () => {
    const connection = new FakeConnection("primary");
    const replayStore = new FailingDictionaryPersistenceReplayStore();
    const session = await QwpIngressSession.connect(async () => connection, {
      ackTimeoutMs: 1_000,
      reconnect: {},
      replayStore,
    });

    await expect(
      publishTablesDeltaAndWait(session, [symbolTable("ETH-USD")]),
    ).rejects.toBeInstanceOf(QwpReplayDictionaryPersistenceError);
    const retried = publishTablesDeltaAndWait(session, [
      symbolTable("BTC-USD"),
    ]);
    await vi.waitFor(() => expect(connection.sent).toHaveLength(1));
    expect(decodeQwpIngressSymbolDictionaryDelta(connection.sent[0])).toBe(
      undefined,
    );
    connection.receive(ingressResponse(QWP_STATUS.OK, 0n));
    // The failed attempt never entered the journal, so it consumed no frame
    // sequence.
    await expect(retried).resolves.toBe(0n);
    await session.close();
  });

  it("serializes concurrent delta planning across a journal publication failure", async () => {
    const connection = new FakeConnection("primary");
    const replayStore = new FailOnceDictionaryReplayStore();
    const session = await QwpIngressSession.connect(async () => connection, {
      ackTimeoutMs: 1_000,
      reconnect: {},
      replayStore,
    });

    const first = session.publishTablesDelta([symbolTable("A")]);
    const second = session.publishTablesDelta([symbolTable("B")]);
    await expect(first).rejects.toThrow("journal is full");
    await expect(second).resolves.toBeUndefined();
    expect(replayStore.symbols).toEqual(["A", "B"]);
    expect(decodeQwpIngressSymbolDictionaryDelta(connection.sent[0])).toEqual({
      startId: 0,
      entries: ["A", "B"],
    });

    await expect(
      session.publishTablesDelta([symbolTable("C")]),
    ).resolves.toBeUndefined();
    expect(replayStore.symbols).toEqual(["A", "B", "C"]);
    expect(decodeQwpIngressSymbolDictionaryDelta(connection.sent[1])).toEqual({
      startId: 2,
      entries: ["C"],
    });
    await session.close();
  });

  it("uses full symbols when a replay store has no dictionary sidecar", async () => {
    const connection = new FakeConnection("primary");
    const replayStore = new TrackingReplayStore();
    const session = await QwpIngressSession.connect(async () => connection, {
      reconnect: {},
      replayStore,
    });

    await expect(
      session.publishTablesDelta([symbolTable("ETH-USD")]),
    ).resolves.toBeUndefined();
    expect(connection.sent).toHaveLength(1);
    expect(decodeQwpIngressSymbolDictionaryDelta(connection.sent[0])).toBe(
      undefined,
    );
    expect(replayStore.records.size).toBe(1);
    await session.close();
  });

  it("replays only unacknowledged browser frames and translates wire ACKs", async () => {
    const first = new FakeConnection("primary");
    const second = new FakeConnection("secondary");
    const connections = [first, second];
    const events: QwpReconnectEvent[] = [];
    const session = await QwpIngressSession.connect(
      async () => {
        const connection = connections.shift();
        if (!connection) throw new Error("no connection available");
        return connection;
      },
      {
        ackTimeoutMs: 1_000,
        reconnect: {
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
          onEvent: (event) => events.push(event),
        },
      },
    );

    const acknowledged = publishAndWait(session, Uint8Array.of(1));
    await vi.waitFor(() => expect(first.sent).toHaveLength(1));
    first.receive(ingressResponse(QWP_STATUS.OK, 0n));
    await expect(acknowledged).resolves.toBe(0n);

    const pending = publishAndWait(session, Uint8Array.of(2));
    await vi.waitFor(() => expect(first.sent).toHaveLength(2));
    first.drop();
    await vi.waitFor(() => expect(second.sent).toEqual([Uint8Array.of(2)]));
    second.receive(ingressResponse(QWP_STATUS.OK, 0n));

    await expect(pending).resolves.toBe(1n);
    expect(events.map((event) => event.kind)).toEqual([
      QWP_RECONNECT_EVENT_KIND.CONNECTED,
      QWP_RECONNECT_EVENT_KIND.DISCONNECTED,
      QWP_RECONNECT_EVENT_KIND.FAILED_OVER,
    ]);
    expect(events.every((event) => event.timestampMs > 0)).toBe(true);
    expect(session.metrics).toMatchObject({
      publishedSequence: 1n,
      ackedSequence: 1n,
      totalFramesPublished: 2,
      totalFramesSent: 3,
      totalBytesSent: 3,
      totalFramesReplayed: 1,
      totalBytesReplayed: 1,
      totalReconnectAttempts: 1,
      totalReconnectsSucceeded: 1,
      totalFailovers: 1,
      totalReconnectErrors: 0,
      replayPublishedFrameSequence: 1n,
      replayAcknowledgedFrameSequence: 1n,
      pendingReplayFrames: 0,
      pendingReplayBytes: 0,
      memoryReplayMaxBytes: 128 * 1024 * 1024,
      memoryReplayUsedBytes: 0,
      waitingMemoryReplayAppends: 0,
      totalMemoryReplayBackpressureStalls: 0,
      totalMemoryReplayAppendTimeouts: 0,
    });
    await session.close();
  });

  it("restores browser-memory symbol dictionaries before replay", async () => {
    const first = new FakeConnection("primary");
    const second = new FakeConnection("secondary");
    const connections = [first, second];
    const session = await QwpIngressSession.connect(
      async () => {
        const connection = connections.shift();
        if (!connection) throw new Error("no connection available");
        return connection;
      },
      {
        ackTimeoutMs: 1_000,
        reconnect: {
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
        },
      },
    );

    const firstTable = symbolTable("ETH-USD");
    const acknowledged = publishTablesDeltaAndWait(session, [firstTable]);
    await vi.waitFor(() => expect(first.sent).toHaveLength(1));
    expect(decodeQwpIngressSymbolDictionaryDelta(first.sent[0])).toEqual({
      startId: 0,
      entries: ["ETH-USD"],
    });
    first.receive(ingressResponse(QWP_STATUS.OK, 0n));
    await acknowledged;

    const pending = publishTablesDeltaAndWait(session, [
      symbolTable("BTC-USD"),
    ]);
    await vi.waitFor(() => expect(first.sent).toHaveLength(2));
    expect(decodeQwpIngressSymbolDictionaryDelta(first.sent[1])).toEqual({
      startId: 1,
      entries: ["BTC-USD"],
    });
    first.drop();

    await vi.waitFor(() => expect(second.sent).toHaveLength(2));
    expect(decodeQwpIngressSymbolDictionaryDelta(second.sent[0])).toEqual({
      startId: 0,
      entries: ["ETH-USD", "BTC-USD"],
    });
    expect(second.sent[1]).toEqual(first.sent[1]);
    second.receive(ingressResponse(QWP_STATUS.OK, 0n));
    second.receive(ingressResponse(QWP_STATUS.OK, 1n));
    await expect(pending).resolves.toBe(1n);
    await session.close();
  });

  it("waits for a larger-cap node instead of failing a journalled frame", async () => {
    // A frame journalled while offline was never transmitted, so replayInto()
    // skips it and the drain loop calls transmit() -- the path that used to
    // treat a smaller-cap node as terminal. The Java client retries a
    // foreground sender forever rather than reclassifying data the producer
    // already handed over as unsendable.
    const tooSmall = new FakeConnection("small-cap", {
      qwpVersion: 1,
      maxBatchSizeBytes: 4,
    });
    const large = new FakeConnection("large-cap");
    const attempts: unknown[] = [];
    const session = await QwpIngressSession.connect(
      async () => {
        attempts.push(1);
        if (attempts.length === 1) {
          throw new QwpUpgradeError("offline", {
            kind: QWP_UPGRADE_ERROR_KIND.TRANSPORT,
            retryable: true,
            tryNextEndpoint: true,
          });
        }
        return attempts.length === 2 ? tooSmall : large;
      },
      {
        backgroundStoreAndForward: true,
        ackTimeoutMs: 1_000,
        reconnect: { reconnectInitialBackoffMs: 0, reconnectMaxBackoffMs: 0 },
      },
    );

    const payload = Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8);
    await expect(session.publishFrame(payload)).resolves.toBeUndefined();

    // The small-cap node cannot take the journalled frame; the session must
    // roll on to one that can rather than going terminal.
    await vi.waitFor(() => expect(large.sent).toHaveLength(1), {
      timeout: 5_000,
    });
    expect(large.sent[0]).toEqual(payload);
    large.receive(ingressResponse(QWP_STATUS.OK, 0n));

    await session.close();
  }, 20_000);

  it("deprioritizes a healthy endpoint below the recovered frame cap", async () => {
    const payload = Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8);
    const store = new TrackingReplayStore();
    store.records.set(0n, payload);
    const attempted: string[] = [];
    const smallConnections: FakeConnection[] = [];
    const largeConnections: FakeConnection[] = [];
    const factory = createQwpFailoverConnectionFactory(
      "small-cap",
      ["large-cap"],
      async (endpoint) => {
        attempted.push(String(endpoint));
        const connection = new FakeConnection(String(endpoint), {
          qwpVersion: 1,
          maxBatchSizeBytes: endpoint === "small-cap" ? 4 : 64,
        });
        if (endpoint === "small-cap") smallConnections.push(connection);
        else largeConnections.push(connection);
        return connection;
      },
    );

    const session = await QwpIngressSession.connect(factory, {
      replayStore: store,
      ackTimeoutMs: 1_000,
      reconnect: { reconnectInitialBackoffMs: 0, reconnectMaxBackoffMs: 0 },
    });

    expect(attempted).toEqual(["small-cap", "large-cap"]);
    expect(smallConnections).toHaveLength(1);
    expect(smallConnections[0].sent).toHaveLength(0);
    expect(largeConnections).toHaveLength(1);
    expect(largeConnections[0].sent).toEqual([payload]);
    largeConnections[0].receive(ingressResponse(QWP_STATUS.OK, 0n));
    await session.close();
  });

  it("sweeps past a cap-incompatible endpoint during fail-fast startup", async () => {
    // These options are exactly what connectQwpNodeIngress({ storeAndForward })
    // selects when the caller sets neither `reconnect` nor `initialConnectMode`:
    // background replay, fail-fast startup and the default reconnect policy.
    // Fail-fast means one *endpoint* verdict, not one sweep: the first endpoint
    // connects and then refuses the recovered frame on its own cap, which says
    // nothing about the configured larger-cap node. Ending startup there failed
    // construction with the frame still journalled and the second endpoint
    // never opened.
    const payload = Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8);
    const store = new TrackingReplayStore();
    store.records.set(0n, payload);
    const attempted: string[] = [];
    const connections = new Map<string, FakeConnection>();
    const factory = createQwpFailoverConnectionFactory(
      "small-cap",
      ["large-cap"],
      async (endpoint) => {
        attempted.push(String(endpoint));
        const connection = new FakeConnection(String(endpoint), {
          qwpVersion: 1,
          maxBatchSizeBytes: endpoint === "small-cap" ? 4 : 64,
        });
        connections.set(String(endpoint), connection);
        return connection;
      },
    );

    const session = await QwpIngressSession.connect(factory, {
      backgroundStoreAndForward: true,
      initialConnectMode: "off",
      replayStore: store,
      ackTimeoutMs: 1_000,
    });

    expect(attempted).toEqual(["small-cap", "large-cap"]);
    expect(connections.get("small-cap")!.sent).toHaveLength(0);
    const large = connections.get("large-cap")!;
    expect(large.sent).toEqual([payload]);
    expect(store.records.has(0n)).toBe(true);
    large.receive(ingressResponse(QWP_STATUS.OK, 0n));
    await vi.waitFor(() => expect(store.records.size).toBe(0));
    await session.close();
  });

  it("fails fail-fast startup once every endpoint refuses the frame", async () => {
    // The extra sweep the sibling test relies on is bought per endpoint, so a
    // cluster that refuses the recovered frame everywhere still terminates --
    // on the first endpoint that repeats -- rather than sweeping forever.
    const payload = Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8);
    const store = new TrackingReplayStore();
    store.records.set(0n, payload);
    const attempted: string[] = [];
    const connections: FakeConnection[] = [];
    const factory = createQwpFailoverConnectionFactory(
      "small-a",
      ["small-b"],
      async (endpoint) => {
        attempted.push(String(endpoint));
        const connection = new FakeConnection(String(endpoint), {
          qwpVersion: 1,
          maxBatchSizeBytes: 4,
        });
        connections.push(connection);
        return connection;
      },
    );

    await expect(
      QwpIngressSession.connect(factory, {
        backgroundStoreAndForward: true,
        initialConnectMode: "off",
        replayStore: store,
        ackTimeoutMs: 1_000,
        reconnect: { reconnectInitialBackoffMs: 0, reconnectMaxBackoffMs: 0 },
      }),
    ).rejects.toThrow(
      "persisted QWP frame exceeds reconnect target batch cap [size=8, max=4]",
    );

    expect(attempted).toEqual(["small-a", "small-b", "small-a"]);
    for (const connection of connections) expect(connection.sent).toEqual([]);
    expect(store.records.get(0n)).toEqual(payload);
  });

  it("keeps one fail-fast attempt when the frame exceeds the client cap", async () => {
    // The client's own cap applies to every endpoint, so this rejection is
    // deterministic under replay and must not buy the extra endpoint sweep.
    const store = new TrackingReplayStore();
    store.records.set(0n, Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8));
    let factoryCalls = 0;

    await expect(
      QwpIngressSession.connect(
        async () => {
          factoryCalls++;
          return new FakeConnection(`endpoint-${factoryCalls}`);
        },
        {
          backgroundStoreAndForward: true,
          initialConnectMode: "off",
          replayStore: store,
          maxBatchSizeBytes: 4,
          ackTimeoutMs: 1_000,
          reconnect: { reconnectInitialBackoffMs: 0, reconnectMaxBackoffMs: 0 },
        },
      ),
    ).rejects.toThrow(
      "persisted QWP frame exceeds reconnect target batch cap [size=8, max=4]",
    );

    expect(factoryCalls).toBe(1);
  });

  it("deprioritizes an endpoint whose cap cannot fit dictionary catch-up", async () => {
    // The sibling test above covers a *data* frame that a small-cap endpoint
    // refuses. The dictionary catch-up path threw without deprioritizing, so
    // the endpoint stayed HEALTHY -- its connect had succeeded -- and outranked
    // the untried larger-cap node on every later sweep. Measured before the
    // fix: 301 reconnect attempts, all to the small-cap node, zero rotations.
    const symbol = "S".repeat(200);
    const attempted: string[] = [];
    const large: FakeConnection[] = [];
    let seed!: FakeConnection;
    const factory = createQwpFailoverConnectionFactory(
      "seed",
      ["small-cap", "large-cap"],
      async (endpoint) => {
        attempted.push(String(endpoint));
        if (endpoint === "seed") {
          seed = new FakeConnection("seed");
          return seed;
        }
        const connection = new FakeConnection(String(endpoint), {
          qwpVersion: 1,
          // 64 bytes cannot hold the 200-byte entry's catch-up frame; 4096 can.
          maxBatchSizeBytes: endpoint === "small-cap" ? 64 : 4096,
        });
        if (endpoint === "large-cap") large.push(connection);
        return connection;
      },
    );

    const session = await QwpIngressSession.connect(factory, {
      ackTimeoutMs: 1_000,
      reconnect: { reconnectInitialBackoffMs: 0, reconnectMaxBackoffMs: 0 },
    });

    const pending = publishTablesDeltaAndWait(session, [symbolTable(symbol)]);
    await vi.waitFor(() => expect(seed.sent).toHaveLength(1));
    seed.receive(ingressResponse(QWP_STATUS.OK, 0n));
    await pending;

    seed.drop();

    // The large-cap endpoint is reached, and it receives the catch-up frame
    // the small-cap one could not take.
    await vi.waitFor(() => expect(large).toHaveLength(1));
    await vi.waitFor(() => expect(large[0].sent.length).toBeGreaterThan(0));
    expect(attempted).toContain("small-cap");
    expect(decodeQwpIngressSymbolDictionaryDelta(large[0].sent[0])).toEqual({
      startId: 0,
      entries: [symbol],
    });
    await session.close();
  });

  it("chunks reconnect dictionary catch-up under the negotiated batch cap", async () => {
    const first = new FakeConnection("primary");
    const second = new FakeConnection("secondary", {
      qwpVersion: 1,
      maxBatchSizeBytes: 22,
    });
    const connections = [first, second];
    const session = await QwpIngressSession.connect(
      async () => {
        const connection = connections.shift();
        if (!connection) throw new Error("no connection available");
        return connection;
      },
      {
        ackTimeoutMs: 1_000,
        reconnect: {
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
        },
      },
    );
    for (const [index, symbol] of ["ETH-USD", "BTC-USD"].entries()) {
      const pending = publishTablesDeltaAndWait(session, [symbolTable(symbol)]);
      await vi.waitFor(() => expect(first.sent).toHaveLength(index + 1));
      first.receive(ingressResponse(QWP_STATUS.OK, BigInt(index)));
      await pending;
    }

    first.drop();
    await vi.waitFor(() => expect(second.sent).toHaveLength(2));
    expect(second.sent.every((frame) => frame.byteLength <= 22)).toBe(true);
    expect(decodeQwpIngressSymbolDictionaryDelta(second.sent[0])).toEqual({
      startId: 0,
      entries: ["ETH-USD"],
    });
    expect(decodeQwpIngressSymbolDictionaryDelta(second.sent[1])).toEqual({
      startId: 1,
      entries: ["BTC-USD"],
    });
    await session.close();
  });

  it("does not double-send a frame queued while replay is connecting", async () => {
    const first = new FakeConnection("primary");
    const second = new FakeConnection("secondary");
    let releaseSecond!: () => void;
    const secondReady = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    let factoryCalls = 0;
    const session = await QwpIngressSession.connect(
      async () => {
        if (factoryCalls++ === 0) return first;
        await secondReady;
        return second;
      },
      {
        reconnect: {
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
        },
      },
    );

    const ambiguous = publishAndWait(session, Uint8Array.of(1));
    await vi.waitFor(() => expect(first.sent).toEqual([Uint8Array.of(1)]));
    first.drop();
    await vi.waitFor(() => expect(factoryCalls).toBe(2));
    const queued = publishAndWait(session, Uint8Array.of(2));
    releaseSecond();

    await vi.waitFor(() =>
      expect(second.sent).toEqual([Uint8Array.of(1), Uint8Array.of(2)]),
    );
    second.receive(ingressResponse(QWP_STATUS.OK, 1n));
    // One cumulative ACK covers both frames.
    await expect(Promise.all([ambiguous, queued])).resolves.toEqual([0n, 1n]);
    expect(session.acknowledgedFrameSequence).toBe(1n);
    await session.close();
  });

  it("processes an OK before the ACK waiter it satisfies can close the session", async () => {
    // The replay transport used to wake ACK waiters while it was still
    // persisting the OK, before handing the OK to the session. A caller that
    // closed as soon as its wait resolved ended the message stream first, so
    // the OK -- with its onResponse and ACKNOWLEDGED notifications -- was lost.
    const connection = new FakeConnection("primary");
    const kinds: string[] = [];
    const responses: (bigint | null)[] = [];
    const session = await QwpIngressSession.connect(async () => connection, {
      reconnect: {},
      onProgress: (event) => kinds.push(event.kind),
      onResponse: (response) => responses.push(response.sequence),
    });
    await session.publishFrame(Uint8Array.of(1));
    await vi.waitFor(() => expect(connection.sent).toHaveLength(1));

    let acknowledgedAtWake: bigint | undefined;
    const closing = session.waitForAck(0n, 1_000).then(() => {
      acknowledgedAtWake = session.metrics.ackedSequence;
      return session.close();
    });
    connection.receive(ingressResponse(QWP_STATUS.OK, 0n));
    await closing;

    expect(acknowledgedAtWake).toBe(0n);
    expect(responses).toEqual([0n]);
    expect(kinds).toEqual([
      QWP_INGRESS_PROGRESS_KIND.PUBLISHED,
      QWP_INGRESS_PROGRESS_KIND.ACKNOWLEDGED,
    ]);
  });

  it("delivers the final OK's notifications to a sender's close drain", async () => {
    const connection = new FakeConnection("primary");
    const kinds: string[] = [];
    const session = await QwpIngressSession.connect(async () => connection, {
      reconnect: {},
      onProgress: (event) => kinds.push(event.kind),
    });
    const sender = createQwpSender(async () => session, { autoFlush: false });
    await sender.table("events").longColumn("value", 1n).atNow();
    await sender.flush();
    await vi.waitFor(() => expect(connection.sent).toHaveLength(1));

    const closing = sender.close();
    await new Promise((resolve) => setTimeout(resolve, 20));
    connection.receive(ingressResponse(QWP_STATUS.OK, 0n));
    await expect(closing).resolves.toBeUndefined();
    expect(session.metrics.ackedSequence).toBe(0n);
    expect(kinds).toContain(QWP_INGRESS_PROGRESS_KIND.ACKNOWLEDGED);
  });

  it("publishes an ACK only after its response and any tail retirement are done", async () => {
    // Retiring the recovered tail is a journal write. The watermark used to
    // become visible before it, which both let waiters finish ahead of the OK
    // and made a waiter on the retired tail succeed instead of being told the
    // frame was abandoned.
    let releaseDiscard!: () => void;
    const discardGate = new Promise<void>((resolve) => {
      releaseDiscard = resolve;
    });
    class GatedDiscardStore extends TrackingReplayStore {
      discarding = false;

      async discardThrough(frameSequence: bigint): Promise<void> {
        this.discarding = true;
        await discardGate;
        await this.acknowledgeThrough(frameSequence);
      }
    }
    const committed = encodeQwpIngressFrame([symbolTable("ETH-USD")]);
    const replayStore = new GatedDiscardStore();
    replayStore.records.set(5n, committed);
    replayStore.records.set(
      6n,
      encodeQwpIngressFrame([symbolTable("BTC-USD")], { deferCommit: true }),
    );
    const connection = new FakeConnection("primary");
    const session = await QwpIngressSession.connect(async () => connection, {
      replayStore,
      reconnect: {},
      onSenderError: () => undefined,
    });
    expect(connection.sent).toEqual([committed]);
    await session.publishFrame(Uint8Array.of(1));
    await vi.waitFor(() => expect(connection.sent).toHaveLength(2));
    expect(session.publishedFrameSequence).toBe(7n);

    const tail = session.waitForAck(6n, 1_000).then(
      () => "acknowledged",
      (error: Error) => error.name,
    );
    const current = session
      .waitForAck(7n, 1_000)
      .then(() => session.metrics.ackedSequence);
    // One cumulative OK covers the recovered prefix and the new frame.
    connection.receive(ingressResponse(QWP_STATUS.OK, 1n));
    await vi.waitFor(() => expect(replayStore.discarding).toBe(true));
    // The store has acknowledged frame 7, but its OK is still in flight.
    expect(session.acknowledgedFrameSequence).toBe(4n);

    releaseDiscard();
    await expect(tail).resolves.toBe("QwpIngressAckAbandonedError");
    // Woken only once the session had processed the OK itself.
    await expect(current).resolves.toBe(0n);
    expect(session.acknowledgedFrameSequence).toBe(7n);
    await session.close();
  });

  it("returns false from flushAndWait() during an outage and still delivers the rows", async () => {
    const first = new FakeConnection("primary");
    const second = new FakeConnection("secondary");
    let releaseSecond!: () => void;
    const secondReady = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    let factoryCalls = 0;
    const session = await QwpIngressSession.connect(
      async () => {
        if (factoryCalls++ === 0) return first;
        await secondReady;
        return second;
      },
      { reconnect: { reconnectInitialBackoffMs: 0, reconnectMaxBackoffMs: 0 } },
    );
    const sender = createQwpSender(async () => session, { autoFlush: false });
    try {
      await sender.table("events").longColumn("value", 1n).atNow();
      const outage = sender.flushAndWait(50);
      await vi.waitFor(() => expect(first.sent).toHaveLength(1));
      first.drop();

      // No ACK can arrive while the replacement is pending, so the wait runs
      // out -- with the frame still queued for replay rather than lost.
      await expect(outage).resolves.toBe(false);
      expect(session.metrics.pendingReplayFrames).toBe(1);

      releaseSecond();
      await vi.waitFor(() => expect(second.sent).toEqual(first.sent));
      const delivered = sender.flushAndWait(1_000);
      second.receive(ingressResponse(QWP_STATUS.OK, 0n));
      await expect(delivered).resolves.toBe(true);
      // Nothing was published twice: the replay delivered the only copy.
      expect(session.metrics.totalFramesPublished).toBe(1);
      expect(sender.ackedSequence).toBe(0n);
    } finally {
      await sender.close();
    }
  });

  it("fails pending sends with the terminal error that ends a reconnect", async () => {
    // A connected session retries transport failures until close(), so only a
    // terminal error ends its reconnect -- here an authentication rejection
    // after one retryable failure.
    const first = new FakeConnection("primary");
    const replayStore = new TrackingReplayStore();
    let factoryCalls = 0;
    const session = await QwpIngressSession.connect(
      async () => {
        factoryCalls++;
        if (factoryCalls === 1) return first;
        if (factoryCalls === 2) {
          throw new QwpUpgradeError("offline", {
            kind: QWP_UPGRADE_ERROR_KIND.TRANSPORT,
            retryable: true,
            tryNextEndpoint: true,
          });
        }
        throw new QwpUpgradeError("unauthorized", {
          kind: QWP_UPGRADE_ERROR_KIND.AUTHENTICATION,
          retryable: false,
          tryNextEndpoint: false,
        });
      },
      {
        replayStore,
        reconnect: {
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
        },
      },
    );
    const pending = publishAndWait(session, Uint8Array.of(1));
    await vi.waitFor(() => expect(first.sent).toHaveLength(1));
    first.drop();

    await expect(pending).rejects.toMatchObject({
      name: "QwpUpgradeError",
      message: "unauthorized",
    });
    expect(factoryCalls).toBe(3);
    await vi.waitFor(() => expect(replayStore.closeCount).toBe(1));
    await session.close();
    expect(replayStore.closeCount).toBe(1);
  });

  // The terminal set is a cross-client contract: the Java client's policy maps
  // SCHEMA_MISMATCH, PARSE_ERROR and SECURITY_ERROR to TERMINAL ("deterministic:
  // same bytes, same mismatch") and everything else -- including status bytes it
  // does not recognise -- to a retriable category, failing open on a newer
  // server. Only the retriable direction had coverage, so the whole terminal
  // branch could be deleted with a green suite.
  it.each([
    ["SCHEMA_MISMATCH", QWP_STATUS.SCHEMA_MISMATCH],
    ["PARSE_ERROR", QWP_STATUS.PARSE_ERROR],
    ["SECURITY_ERROR", QWP_STATUS.SECURITY_ERROR],
  ])(
    "fails the connection on a %s NACK without replaying",
    async (_name, status) => {
      const first = new FakeConnection("primary");
      const second = new FakeConnection("secondary");
      const connections = [first, second];
      const session = await QwpIngressSession.connect(
        async () => connections.shift() ?? new FakeConnection("extra"),
        {
          reconnect: { reconnectInitialBackoffMs: 0, reconnectMaxBackoffMs: 0 },
        },
      );

      const pending = publishAndWait(session, Uint8Array.of(9));
      await vi.waitFor(() => expect(first.sent).toHaveLength(1));
      first.receive(ingressResponse(status, 0n));

      await expect(pending).rejects.toMatchObject({
        name: "QwpIngressNackError",
        response: { status },
      });
      // A deterministic rejection must not be replayed: the same bytes would be
      // rejected again on every node in turn.
      expect(second.sent).toEqual([]);
      await session.close().catch(() => undefined);
    },
  );

  it.each([
    ["INTERNAL_ERROR", QWP_STATUS.INTERNAL_ERROR],
    ["DICTIONARY_GAP", QWP_STATUS.DICTIONARY_GAP],
    ["an unrecognised status", 0x7f],
  ])("replays after a %s NACK", async (_name, status) => {
    const first = new FakeConnection("primary");
    const second = new FakeConnection("secondary");
    const connections = [first, second];
    const session = await QwpIngressSession.connect(
      async () => connections.shift() ?? new FakeConnection("extra"),
      { reconnect: { reconnectInitialBackoffMs: 0, reconnectMaxBackoffMs: 0 } },
    );

    const pending = publishAndWait(session, Uint8Array.of(9));
    await vi.waitFor(() => expect(first.sent).toHaveLength(1));
    first.receive(ingressResponse(status, 0n));

    await vi.waitFor(() => expect(second.sent).toEqual([Uint8Array.of(9)]));
    second.receive(ingressResponse(QWP_STATUS.OK, 0n));
    await expect(pending).resolves.toBe(0n);
    await session.close();
  });

  // An unrecognised status must fail open, and a DICTIONARY_GAP is the server
  // asking for symbol catch-up rather than a verdict on the frame -- neither
  // may consume a poison strike, or a recoverable rejection would escalate to
  // a terminal one.
  it.each([
    ["an unrecognised status", 0x7f],
    ["DICTIONARY_GAP", QWP_STATUS.DICTIONARY_GAP],
  ])("keeps retrying repeated %s NACKs", async (_name, status) => {
    const first = new FakeConnection("primary");
    const second = new FakeConnection("secondary");
    const third = new FakeConnection("primary");
    const connections = [first, second, third];
    const session = await QwpIngressSession.connect(
      async () => {
        const connection = connections.shift();
        if (!connection) throw new Error("no connection available");
        return connection;
      },
      {
        reconnect: {
          maxFrameRejections: 2,
          poisonMinEscalationWindowMs: 0,
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
        },
      },
    );

    const pending = publishAndWait(session, Uint8Array.of(9));
    await vi.waitFor(() => expect(first.sent).toHaveLength(1));
    first.receive(ingressResponse(status, 0n));
    await vi.waitFor(() => expect(second.sent).toHaveLength(1));
    second.receive(ingressResponse(status, 0n));
    await vi.waitFor(() => expect(third.sent).toHaveLength(1));
    third.receive(ingressResponse(QWP_STATUS.OK, 0n));

    await expect(pending).resolves.toBe(0n);
    expect(session.metrics).toMatchObject({
      totalNacks: 2,
      totalFramesSent: 3,
      totalFramesReplayed: 2,
      totalReconnectsSucceeded: 2,
    });
    await session.close();
  });

  it("reconnects and replays a transient ingress NACK without advancing", async () => {
    const first = new FakeConnection("primary");
    const second = new FakeConnection("secondary");
    const connections = [first, second];
    const senderErrors: QwpSenderError[] = [];
    const session = await QwpIngressSession.connect(
      async () => {
        const connection = connections.shift();
        if (!connection) throw new Error("no connection available");
        return connection;
      },
      {
        onSenderError: (error) => senderErrors.push(error),
        reconnect: {
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
        },
      },
    );
    const pending = publishAndWait(session, Uint8Array.of(9));
    await vi.waitFor(() => expect(first.sent).toHaveLength(1));
    first.receive(ingressResponse(QWP_STATUS.WRITE_ERROR, 0n));
    await vi.waitFor(() => expect(second.sent).toEqual([Uint8Array.of(9)]));
    second.receive(ingressResponse(QWP_STATUS.OK, 0n));

    await expect(pending).resolves.toBe(0n);
    await vi.waitFor(() => expect(senderErrors).toHaveLength(1));
    expect(senderErrors[0]).toMatchObject({
      category: QWP_SENDER_ERROR_CATEGORY.WRITE_ERROR,
      appliedPolicy: QWP_SENDER_ERROR_POLICY.RETRIABLE,
      serverStatusByte: QWP_STATUS.WRITE_ERROR,
      messageSequence: 0n,
      fromFsn: 0n,
      toFsn: 0n,
    });
    expect(session.metrics).toMatchObject({
      totalNacks: 1,
      totalFramesSent: 2,
      totalFramesReplayed: 1,
      totalReconnectAttempts: 1,
      totalReconnectsSucceeded: 1,
      deliveredErrorNotifications: 1,
      droppedErrorNotifications: 0,
    });
    await session.close();
  });

  it("stops replaying a repeatedly rejected poison frame", async () => {
    const first = new FakeConnection("primary");
    const second = new FakeConnection("secondary");
    const connections = [first, second];
    const session = await QwpIngressSession.connect(
      async () => {
        const connection = connections.shift();
        if (!connection) throw new Error("no connection available");
        return connection;
      },
      {
        reconnect: {
          maxFrameRejections: 2,
          poisonMinEscalationWindowMs: 0,
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
        },
      },
    );
    const pending = publishAndWait(session, Uint8Array.of(9));
    await vi.waitFor(() => expect(first.sent).toHaveLength(1));
    first.receive(ingressResponse(QWP_STATUS.WRITE_ERROR, 0n));
    await vi.waitFor(() => expect(second.sent).toHaveLength(1));
    second.receive(ingressResponse(QWP_STATUS.WRITE_ERROR, 0n));

    await expect(pending).rejects.toBeInstanceOf(QwpReplayRejectedError);
    expect(connections).toHaveLength(0);
    await session.close();
  });

  it("allows a suspect frame to recover inside the poison dwell window", async () => {
    const first = new FakeConnection("primary");
    const second = new FakeConnection("secondary");
    const third = new FakeConnection("primary");
    const connections = [first, second, third];
    const session = await QwpIngressSession.connect(
      async () => {
        const connection = connections.shift();
        if (!connection) throw new Error("no connection available");
        return connection;
      },
      {
        reconnect: {
          maxFrameRejections: 2,
          poisonMinEscalationWindowMs: 10_000,
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
        },
      },
    );
    const pending = publishAndWait(session, Uint8Array.of(9));
    await vi.waitFor(() => expect(first.sent).toHaveLength(1));
    first.receive(ingressResponse(QWP_STATUS.WRITE_ERROR, 0n));
    await vi.waitFor(() => expect(second.sent).toHaveLength(1));
    second.receive(ingressResponse(QWP_STATUS.WRITE_ERROR, 0n));
    await vi.waitFor(() => expect(third.sent).toHaveLength(1));
    third.receive(ingressResponse(QWP_STATUS.OK, 0n));

    await expect(pending).resolves.toBe(0n);
    await vi.waitFor(() =>
      expect(session.metrics.deliveredErrorNotifications).toBe(2),
    );
    await session.close();
  });

  it("does not count NOT_WRITABLE as a poison-frame strike", async () => {
    const first = new FakeConnection("replica");
    const second = new FakeConnection("primary");
    const connections = [first, second];
    const session = await QwpIngressSession.connect(
      async () => {
        const connection = connections.shift();
        if (!connection) throw new Error("no connection available");
        return connection;
      },
      {
        reconnect: {
          maxFrameRejections: 1,
          poisonMinEscalationWindowMs: 0,
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
        },
      },
    );
    const pending = publishAndWait(session, Uint8Array.of(9));
    await vi.waitFor(() => expect(first.sent).toHaveLength(1));
    first.receive(ingressResponse(QWP_STATUS.NOT_WRITABLE, 0n));
    await vi.waitFor(() => expect(second.sent).toHaveLength(1));
    second.receive(ingressResponse(QWP_STATUS.OK, 0n));

    await expect(pending).resolves.toBe(0n);
    await session.close();
  });

  it.each([
    ["close code 1006", (connection: FakeConnection) => connection.drop()],
    [
      "close code 1011",
      (connection: FakeConnection) =>
        connection.drop(1011, "internal server error"),
    ],
    [
      "no close information",
      (connection: FakeConnection) => connection.transportError(),
    ],
  ] as const)(
    "stops replaying a head frame that repeatedly causes %s",
    async (_failure, fail) => {
      const first = new FakeConnection("primary");
      const second = new FakeConnection("secondary");
      const connections = [first, second];
      const replayStore = new TrackingReplayStore();
      const session = await QwpIngressSession.connect(
        async () => {
          const connection = connections.shift();
          if (!connection) throw new Error("no connection available");
          return connection;
        },
        {
          replayStore,
          reconnect: {
            maxFrameRejections: 2,
            poisonMinEscalationWindowMs: 0,
            reconnectInitialBackoffMs: 0,
            reconnectMaxBackoffMs: 0,
          },
        },
      );
      const pending = publishAndWait(session, Uint8Array.of(9));
      await vi.waitFor(() => expect(first.sent).toHaveLength(1));
      fail(first);
      await vi.waitFor(() => expect(second.sent).toHaveLength(1));
      fail(second);

      await expect(pending).rejects.toThrow(/frameSequence=0, strikes=2/);
      await expect(pending).rejects.toBeInstanceOf(QwpProtocolError);
      expect(connections).toHaveLength(0);
      expect(Array.from(replayStore.records.keys())).toEqual([0n]);
      await session.close();
    },
  );

  it.each([
    [1000, "normal closure"],
    [1001, "going away"],
    [1012, "service restart"],
    [1013, "try again later"],
  ] as const)(
    "close code %i breaks a poison-frame strike episode",
    async (code, reason) => {
      const firstSuspect = new FakeConnection("suspect-1");
      const exempt = new FakeConnection("restarting");
      const secondSuspect = new FakeConnection("suspect-2");
      const healthy = new FakeConnection("healthy");
      const connections = [firstSuspect, exempt, secondSuspect, healthy];
      const session = await QwpIngressSession.connect(
        async () => {
          const connection = connections.shift();
          if (!connection) throw new Error("no connection available");
          return connection;
        },
        {
          reconnect: {
            maxFrameRejections: 2,
            poisonMinEscalationWindowMs: 0,
            reconnectInitialBackoffMs: 0,
            reconnectMaxBackoffMs: 0,
          },
        },
      );
      const pending = publishAndWait(session, Uint8Array.of(9));
      await vi.waitFor(() => expect(firstSuspect.sent).toHaveLength(1));
      firstSuspect.drop();
      await vi.waitFor(() => expect(exempt.sent).toHaveLength(1));
      exempt.drop(code, reason);
      await vi.waitFor(() => expect(secondSuspect.sent).toHaveLength(1));
      secondSuspect.drop();
      await vi.waitFor(() => expect(healthy.sent).toHaveLength(1));
      healthy.receive(ingressResponse(QWP_STATUS.OK, 0n));

      await expect(pending).resolves.toBe(0n);
      await session.close();
    },
  );

  it("does not charge an open transaction's deferred frame for a non-orderly close", async () => {
    // The close path infers suspicion from a frame still sitting past the ACK
    // watermark when the connection died, so it may only consider frames the
    // server was expected to answer. A deferred frame is not one: QuestDB
    // withholds its cumulative OK for the life of the open transaction, so no
    // ACK can ever clear the episode while the transaction is open and every
    // drop stacked another strike. Four ordinary transport drops during one
    // transaction therefore latched a running sender terminal.
    //
    // The test directly above is the control: an ordinary frame under exactly
    // the same drops is still condemned at maxFrameRejections.
    const handedOut: FakeConnection[] = [];
    const session = await QwpIngressSession.connect(
      async () => {
        const connection = new FakeConnection(`deferred-${handedOut.length}`);
        handedOut.push(connection);
        return connection;
      },
      {
        reconnect: {
          maxFrameRejections: 2,
          poisonMinEscalationWindowMs: 0,
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
        },
      },
    );

    const pending = publishAndWait(
      session,
      encodeQwpFrame(Uint8Array.of(1), QWP_FLAG_DEFER_COMMIT, 0),
    );
    const dropNext = async (index: number) => {
      await vi.waitFor(() => {
        expect(handedOut).toHaveLength(index + 1);
        expect(handedOut[index].sent).toHaveLength(1);
      });
      handedOut[index].drop();
    };
    // Two more drops than maxFrameRejections allows for a chargeable frame.
    await dropNext(0);
    await dropNext(1);
    await dropNext(2);

    // Still replaying rather than condemned, and the frame completes as soon
    // as the transaction's commit-bearing ACK arrives.
    await vi.waitFor(() => {
      expect(handedOut).toHaveLength(4);
      expect(handedOut[3].sent).toHaveLength(1);
    });
    handedOut[3].receive(ingressResponse(QWP_STATUS.OK, 0n));
    await expect(pending).resolves.toBe(0n);
    await session.close();
  });

  it("tunes the ingress reconnect defaults instead of replacing them", async () => {
    // A partial reconnect object used to replace the session's default policy
    // wholesale, leaving the connection's own per-field fallbacks -- three
    // attempts and 30 seconds -- to cap a running sender. Setting one
    // documented key, such as `reconnect_max_duration_millis`, therefore
    // latched a sender terminal during a transient outage. A connected session
    // now has no attempt or duration bound at all, partial object or not.
    const primary = new FakeConnection("primary");
    const replacement = new FakeConnection("replacement");
    let factoryCalls = 0;
    const session = await QwpIngressSession.connect(
      async () => {
        factoryCalls++;
        if (factoryCalls === 1) return primary;
        if (factoryCalls <= 6) {
          throw new QwpUpgradeError("offline", {
            kind: QWP_UPGRADE_ERROR_KIND.TRANSPORT,
            retryable: true,
            tryNextEndpoint: true,
          });
        }
        return replacement;
      },
      {
        // Deliberately partial: reconnectMaxDurationMs keeps its default.
        reconnect: {
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
          poisonMinEscalationWindowMs: 600_000,
        },
      },
    );

    const pending = publishAndWait(session, Uint8Array.of(9));
    await vi.waitFor(() => expect(primary.sent).toHaveLength(1));
    primary.drop();

    // Five failed sweeps, past the old fallback ceiling of three, and the
    // sixth still reconnects and delivers the frame.
    await vi.waitFor(() => expect(replacement.sent).toEqual(primary.sent));
    expect(factoryCalls).toBe(7);
    replacement.receive(ingressResponse(QWP_STATUS.OK, 0n));
    await expect(pending).resolves.toBe(0n);
    await session.close();
  });

  it("escalates a frame that keeps taking the connection down across reconnect failures", async () => {
    // The canonical poison case is a frame that crashes the server, which
    // guarantees the following connect attempt fails. Wiping the episode on
    // that failure made this case the one the detector could never reach:
    // the strike count reset before it ever met maxFrameRejections, and the
    // frame replayed without bound. Strikes now survive the outage.
    // Every delivery attempt is followed by a refused connect, so the old
    // wipe-on-connect-failure rule reset the count after every single strike
    // and the frame could never accumulate two.
    const handedOut: FakeConnection[] = [];
    let factoryCalls = 0;
    const session = await QwpIngressSession.connect(
      async () => {
        factoryCalls++;
        if (factoryCalls % 2 === 0) throw new Error("connection refused");
        const connection = new FakeConnection(`terminating-${factoryCalls}`);
        handedOut.push(connection);
        return connection;
      },
      {
        reconnect: {
          maxFrameRejections: 2,
          poisonMinEscalationWindowMs: 0,
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
        },
      },
    );
    const pending = publishAndWait(session, Uint8Array.of(9));
    const dropNext = async (index: number) => {
      await vi.waitFor(() => {
        expect(handedOut).toHaveLength(index + 1);
        expect(handedOut[index].sent).toHaveLength(1);
      });
      handedOut[index].drop();
    };
    await dropNext(0);
    await dropNext(1);

    await expect(pending).rejects.toBeInstanceOf(QwpProtocolError);
    // Exactly two strikes were needed; no third connection was handed out.
    expect(handedOut).toHaveLength(2);
    await session.close().catch(() => undefined);
  });

  it("withholds connection-outage time from the poison escalation window", async () => {
    // The window exists to prove a rejection persists while the client can
    // actually reach a server. Time spent unable to connect must not count
    // toward it, or an outage alone would satisfy the dwell. Real elapsed
    // time, because the window is measured on the monotonic clock: a faked
    // system clock would move neither side of the comparison and prove
    // nothing about the banking.
    const first = new FakeConnection("terminating-1");
    const second = new FakeConnection("terminating-2");
    const healthy = new FakeConnection("healthy");
    let factoryCalls = 0;
    const session = await QwpIngressSession.connect(
      async () => {
        factoryCalls++;
        if (factoryCalls === 1) return first;
        if (factoryCalls === 2) throw new Error("connection refused");
        if (factoryCalls === 3) {
          // Hold the outage open past the dwell window. Banked as outage, it
          // leaves the connected dwell far below it; counted as dwell, the
          // second strike below escalates and the frame fails.
          await new Promise((resolve) => setTimeout(resolve, 450));
          return second;
        }
        return healthy;
      },
      {
        reconnect: {
          maxFrameRejections: 2,
          poisonMinEscalationWindowMs: 300,
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
        },
      },
    );
    const pending = publishAndWait(session, Uint8Array.of(9));
    await vi.waitFor(() => expect(first.sent).toHaveLength(1));
    first.drop();
    await vi.waitFor(() => expect(second.sent).toHaveLength(1), {
      timeout: 5_000,
    });
    second.drop();
    await vi.waitFor(() => expect(healthy.sent).toHaveLength(1));
    healthy.receive(ingressResponse(QWP_STATUS.OK, 0n));

    await expect(pending).resolves.toBe(0n);
    await session.close();
  }, 15_000);

  it("does not let a system-clock step satisfy the poison escalation window", async () => {
    // The dwell is elapsed time, not a point in time, so an NTP correction or
    // a VM/container resume must not satisfy it. Measured on Date.now() it
    // did: one forward step collapsed the five-minute guard to zero and turned
    // a burst of retriable rejections -- exactly what the window exists to
    // ride out -- into a terminal verdict, which fails a running sender or
    // quarantines an adopted orphan slot with its rows reported lost.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const first = new FakeConnection("primary");
      const second = new FakeConnection("secondary");
      const third = new FakeConnection("primary");
      const connections = [first, second, third];
      const session = await QwpIngressSession.connect(
        async () => {
          const connection = connections.shift();
          if (!connection) throw new Error("no connection available");
          return connection;
        },
        {
          reconnect: {
            maxFrameRejections: 2,
            poisonMinEscalationWindowMs: 300_000,
            reconnectInitialBackoffMs: 0,
            reconnectMaxBackoffMs: 0,
          },
        },
      );
      const pending = publishAndWait(session, Uint8Array.of(9));
      await vi.waitFor(() => expect(first.sent).toHaveLength(1));
      first.receive(ingressResponse(QWP_STATUS.WRITE_ERROR, 0n));

      await vi.waitFor(() => expect(second.sent).toHaveLength(1));
      // The step lands while connected, which is the half outage banking
      // cannot absorb: measured on the wall clock, the next strike escalates.
      vi.setSystemTime(Date.now() + 6 * 60_000);
      second.receive(ingressResponse(QWP_STATUS.WRITE_ERROR, 0n));
      await vi.waitFor(() => expect(third.sent).toHaveLength(1));
      third.receive(ingressResponse(QWP_STATUS.OK, 0n));

      await expect(pending).resolves.toBe(0n);
      await session.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not reconnect after a malformed ingress response", async () => {
    const connection = new FakeConnection("primary");
    let factoryCalls = 0;
    const session = await QwpIngressSession.connect(
      async () => {
        factoryCalls++;
        return connection;
      },
      {
        reconnect: {
          reconnectInitialBackoffMs: 0,
          reconnectMaxBackoffMs: 0,
        },
      },
    );
    const pending = publishAndWait(session, Uint8Array.of(9));
    await vi.waitFor(() => expect(connection.sent).toHaveLength(1));
    connection.receive(Uint8Array.of(QWP_STATUS.OK));

    await expect(pending).rejects.toBeInstanceOf(QwpProtocolError);
    expect(factoryCalls).toBe(1);
    await session.close();
  });

  it("rejects an over-range ingress ACK instead of clamping it onto in-flight frames", async () => {
    const connection = new FakeConnection("primary");
    const session = await QwpIngressSession.connect(async () => connection, {
      reconnect: {},
    });
    const first = publishAndWait(session, Uint8Array.of(9));
    const second = publishAndWait(session, Uint8Array.of(8));
    await vi.waitFor(() => expect(connection.sent).toHaveLength(2));
    // Only wire sequences 0 and 1 were sent. Clamping 999 onto the newest
    // in-flight frame would retire both frames and delete journal records the
    // server never acknowledged, so an over-range ACK must be rejected.
    connection.receive(ingressResponse(QWP_STATUS.OK, 999n));

    await expect(first).rejects.toBeInstanceOf(QwpProtocolError);
    await expect(second).rejects.toBeInstanceOf(QwpProtocolError);
    expect(session.acknowledgedFrameSequence).toBe(-1n);
    await session.close();
  });

  it("does not leak an unhandled rejection when a store close fails on the protocol-error path", async () => {
    // The protocol-error branch closes the connection for its side effect. A
    // reconnecting transport's close() awaits the replay store, and
    // QwpNodeFileReplayStore rethrows a checkpoint, segment-handle or lock
    // release failure -- so discarding that promise made a read-only or full
    // journal volume terminate the host process with an unhandled rejection.
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const connection = new FakeConnection("primary");
      const replayStore = new CloseFaultStore();
      const session = await QwpIngressSession.connect(async () => connection, {
        replayStore,
        reconnect: {},
      });
      const pending = publishAndWait(session, Uint8Array.of(9));
      await vi.waitFor(() => expect(connection.sent).toHaveLength(1));
      // A one-byte payload cannot carry an ingress response, so decoding it
      // raises QwpProtocolError inside consumeMessages().
      connection.receive(Uint8Array.of(QWP_STATUS.OK));

      await expect(pending).rejects.toBeInstanceOf(QwpProtocolError);
      await vi.waitFor(() => expect(replayStore.closeAttempts).toBe(1));
      // Give any escaping rejection a turn of the microtask and macrotask
      // queues to reach the process handler.
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(unhandled).toEqual([]);

      // The protocol error itself still reaches the caller through the
      // rejected send above; only the secondary teardown failure is absorbed.
      await session.close().catch(() => undefined);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("rejects an over-range ingress NACK instead of charging the wrong frame", async () => {
    const connection = new FakeConnection("primary");
    const session = await QwpIngressSession.connect(async () => connection, {
      reconnect: {},
    });
    const first = publishAndWait(session, Uint8Array.of(9));
    const second = publishAndWait(session, Uint8Array.of(8));
    await vi.waitFor(() => expect(connection.sent).toHaveLength(2));
    // Clamping this WRITE_ERROR onto the newest in-flight frame would charge the
    // poison strike to the tail frame instead of the head. An over-range NACK is
    // a protocol violation, so it must terminate rather than drive a retry.
    connection.receive(ingressResponse(QWP_STATUS.WRITE_ERROR, 999n));

    await expect(first).rejects.toBeInstanceOf(QwpProtocolError);
    await expect(second).rejects.toBeInstanceOf(QwpProtocolError);
    expect(session.metrics.totalNacks).toBe(0);
    await session.close();
  });

  it("durably trims cumulative transaction ranges at ordered ACK checkpoints", async () => {
    const connection = new FakeConnection("primary", {
      qwpVersion: 1,
      durableAckEnabled: true,
    });
    const replayStore = new TrackingReplayStore();
    const session = await QwpIngressSession.connect(async () => connection, {
      ackTimeoutMs: 1_000,
      durableAckKeepaliveMs: 0,
      reconnect: {},
      replayStore,
    });
    const deferred = encodeQwpIngressFrame([symbolTable("ETH-USD")], {
      deferCommit: true,
    });
    const transactionCommit = encodeQwpIngressFrame([symbolTable("BTC-USD")]);
    const laterCommit = encodeQwpIngressFrame([symbolTable("SOL-USD")]);

    await session.publishFrame(deferred);
    await session.publishFrame(transactionCommit);
    await session.publishFrame(laterCommit);
    await vi.waitFor(() => expect(connection.sent).toHaveLength(3));
    connection.receive(ingressResponse(QWP_STATUS.OK, 1n, [["trades", 42n]]));
    connection.receive(ingressResponse(QWP_STATUS.OK, 2n, [["trades", 50n]]));
    // The ordinary OKs arrive, but with durable tracking only durable progress
    // advances the ACK watermark and trims the journal.
    await vi.waitFor(() => expect(session.metrics.ackedSequence).toBe(2n));
    expect(Array.from(replayStore.records.keys())).toEqual([0n, 1n, 2n]);
    expect(session.acknowledgedFrameSequence).toBe(-1n);
    let watermarkSettled = false;
    const watermark = session.waitForAck(2n, 1_000).then(() => {
      watermarkSettled = true;
    });

    connection.receive(durableResponse([["trades", 41n]]));
    await vi.waitFor(() => expect(session.metrics.totalDurableAcks).toBe(1));
    expect(Array.from(replayStore.records.keys())).toEqual([0n, 1n, 2n]);
    expect(watermarkSettled).toBe(false);

    connection.receive(durableResponse([["trades", 42n]]));
    await vi.waitFor(() =>
      expect(Array.from(replayStore.records.keys())).toEqual([2n]),
    );
    expect(session.metrics.replayAcknowledgedFrameSequence).toBe(1n);
    expect(watermarkSettled).toBe(false);

    connection.receive(durableResponse([["trades", 50n]]));
    await watermark;
    await vi.waitFor(() => expect(replayStore.records.size).toBe(0));
    expect(session.metrics.replayAcknowledgedFrameSequence).toBe(2n);
    expect(session.acknowledgedFrameSequence).toBe(2n);
    await session.close();
  });

  it("does not reuse completed durability across table incarnations", async () => {
    const connection = new FakeConnection("primary", {
      qwpVersion: 1,
      durableAckEnabled: true,
    });
    const replayStore = new TrackingReplayStore();
    const session = await QwpIngressSession.connect(async () => connection, {
      ackTimeoutMs: 1_000,
      durableAckKeepaliveMs: 0,
      reconnect: {},
      replayStore,
    });

    // With durable tracking the ACK watermark advances only on durability.
    const oldDurable = publishAndWait(session, Uint8Array.of(1));
    await vi.waitFor(() => expect(connection.sent).toHaveLength(1));
    connection.receive(ingressResponse(QWP_STATUS.OK, 0n, [["trades", 100n]]));
    connection.receive(durableResponse([["trades", 100n]]));
    await expect(oldDurable).resolves.toBe(0n);
    await vi.waitFor(() => expect(replayStore.records.size).toBe(0));

    await session.publishFrame(Uint8Array.of(2));
    await vi.waitFor(() => expect(connection.sent).toHaveLength(2));
    connection.receive(ingressResponse(QWP_STATUS.OK, 1n, [["trades", 1n]]));
    await vi.waitFor(() => expect(session.metrics.ackedSequence).toBe(1n));
    expect(Array.from(replayStore.records.keys())).toEqual([1n]);

    let durable = false;
    const waiting = session.waitForAck(1n).then(() => {
      durable = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(durable).toBe(false);
    expect(Array.from(replayStore.records.keys())).toEqual([1n]);

    connection.receive(durableResponse([["trades", 1n]]));
    await waiting;
    await vi.waitFor(() => expect(replayStore.records.size).toBe(0));
    await session.close();
  });

  it("continues recovered dictionary IDs until a drained close retires them", async () => {
    const directory = await createTemporaryDirectory();
    const dictionary = new QwpSymbolDictionary();
    const seededTable = new QwpTableBuffer("trades");
    for (const symbol of ["ETH-USD", "BTC-USD"]) {
      seededTable
        .getOrCreateColumn("symbol", QWP_COLUMN_TYPE.SYMBOL)!
        .values.push(symbol);
      seededTable.nextRow();
    }
    const replayFrame = encodeQwpIngressFrame([seededTable], {
      dictionary,
      confirmedMaxSymbolId: -1,
    });
    const seed = new QwpNodeFileReplayStore({ directory });
    await seed.load();
    await seed.appendSymbolDictionary(0, dictionary.entriesFrom(0));
    await seed.append({ frameSequence: 5n, payload: replayFrame });
    await seed.close();

    const connection = new FakeConnection("primary");
    const session = await QwpIngressSession.connect(async () => connection, {
      ackTimeoutMs: 1_000,
      reconnect: {},
      replayStore: new QwpNodeFileReplayStore({ directory }),
    });
    expect(connection.sent).toHaveLength(2);
    expect(decodeQwpIngressSymbolDictionaryDelta(connection.sent[0])).toEqual({
      startId: 0,
      entries: ["ETH-USD", "BTC-USD"],
    });
    expect(connection.sent[1]).toEqual(replayFrame);
    connection.receive(ingressResponse(QWP_STATUS.OK, 0n));
    connection.receive(ingressResponse(QWP_STATUS.OK, 1n));
    await vi.waitFor(async () =>
      expect(await assignedReplaySegments(directory)).toEqual([]),
    );

    const current = publishTablesDeltaAndWait(session, [
      symbolTable("SOL-USD"),
    ]);
    await vi.waitFor(() => expect(connection.sent).toHaveLength(3));
    expect(decodeQwpIngressSymbolDictionaryDelta(connection.sent[2])).toEqual({
      startId: 2,
      entries: ["SOL-USD"],
    });
    connection.receive(ingressResponse(QWP_STATUS.OK, 2n));
    // Frame sequences continue after the recovered frame 5.
    await expect(current).resolves.toBe(6n);
    await session.close();

    const verify = new QwpNodeFileReplayStore({ directory });
    await expect(verify.load()).resolves.toEqual([]);
    await expect(verify.loadSymbolDictionary()).resolves.toEqual([]);
    await expect(
      verify.appendSymbolDictionary(0, ["BTC-USD"]),
    ).resolves.toBeUndefined();
    await verify.close();
    await expectOnlyJavaSlotLockMetadata(directory);
    await rm(directory, { recursive: true, force: true });
  });

  it("reconstructs and heals a truncated symbol dictionary from surviving deltas", async () => {
    const directory = await createTemporaryDirectory();
    const dictionary = new QwpSymbolDictionary();
    encodeQwpIngressFrame([symbolTable("ETH-USD")], {
      dictionary,
      confirmedMaxSymbolId: -1,
    });

    const seed = new QwpNodeFileReplayStore({ directory });
    await seed.load();
    await seed.appendSymbolDictionary(0, dictionary.entriesFrom(0));
    const persistedPrefixSize = (await stat(join(directory, ".symbol-dict")))
      .size;

    const replayFrame = encodeQwpIngressFrame([symbolTable("BTC-USD")], {
      dictionary,
      confirmedMaxSymbolId: 0,
    });
    await seed.appendSymbolDictionary(1, dictionary.entriesFrom(1));
    await seed.append({ frameSequence: 5n, payload: replayFrame });
    await seed.close();
    await truncate(join(directory, ".symbol-dict"), persistedPrefixSize);

    const connection = new FakeConnection("primary");
    const session = await QwpIngressSession.connect(async () => connection, {
      reconnect: {},
      replayStore: new QwpNodeFileReplayStore({ directory }),
    });
    expect(connection.sent).toHaveLength(2);
    expect(decodeQwpIngressSymbolDictionaryDelta(connection.sent[0])).toEqual({
      startId: 0,
      entries: ["ETH-USD", "BTC-USD"],
    });
    expect(connection.sent[1]).toEqual(replayFrame);
    await session.close();

    const verify = new QwpNodeFileReplayStore({ directory });
    await expect(verify.load()).resolves.toHaveLength(1);
    await expect(verify.loadSymbolDictionary()).resolves.toEqual([
      "ETH-USD",
      "BTC-USD",
    ]);
    await verify.close();
    await rm(directory, { recursive: true, force: true });
  });

  it.each(["structurally corrupt", "stale but valid"] as const)(
    "rebuilds a %s symbol sidecar from self-contained committed frames",
    async (failureKind) => {
      const directory = await createTemporaryDirectory();
      const dictionary = new QwpSymbolDictionary();
      const replayFrame = encodeQwpIngressFrame([symbolTable("ETH-USD")], {
        dictionary,
        confirmedMaxSymbolId: -1,
      });
      const seed = new QwpNodeFileReplayStore({ directory });
      await seed.load();
      await seed.appendSymbolDictionary(
        0,
        failureKind === "stale but valid"
          ? ["STALE-SYMBOL"]
          : dictionary.entriesFrom(0),
      );
      await seed.append({ frameSequence: 5n, payload: replayFrame });
      await seed.close();
      if (failureKind === "structurally corrupt") {
        await writeFile(join(directory, ".symbol-dict"), Uint8Array.of(0));
      }

      const connection = new FakeConnection("primary");
      const session = await QwpIngressSession.connect(async () => connection, {
        reconnect: {},
        replayStore: new QwpNodeFileReplayStore({ directory }),
      });
      expect(connection.sent).toHaveLength(2);
      expect(decodeQwpIngressSymbolDictionaryDelta(connection.sent[0])).toEqual(
        {
          startId: 0,
          entries: ["ETH-USD"],
        },
      );
      expect(connection.sent[1]).toEqual(replayFrame);
      await session.close();

      const verify = new QwpNodeFileReplayStore({ directory });
      await expect(verify.load()).resolves.toHaveLength(1);
      await expect(verify.loadSymbolDictionary()).resolves.toEqual(["ETH-USD"]);
      await verify.close();
      await rm(directory, { recursive: true, force: true });
    },
  );

  it("rejects corrupt sidecar recovery when committed frames are not self-contained", async () => {
    const directory = await createTemporaryDirectory();
    const dictionary = new QwpSymbolDictionary();
    dictionary.getOrAdd("ETH-USD");
    const replayFrame = encodeQwpIngressFrame([symbolTable("BTC-USD")], {
      dictionary,
      confirmedMaxSymbolId: 0,
    });
    const seed = new QwpNodeFileReplayStore({ directory });
    await seed.load();
    await seed.appendSymbolDictionary(0, dictionary.entriesFrom(0));
    await seed.append({ frameSequence: 5n, payload: replayFrame });
    await seed.close();
    await writeFile(join(directory, ".symbol-dict"), Uint8Array.of(0));

    await expect(
      QwpIngressSession.connect(async () => new FakeConnection("primary"), {
        reconnect: {},
        replayStore: new QwpNodeFileReplayStore({ directory }),
      }),
    ).rejects.toBeInstanceOf(QwpUnrecoverableReplayDictionaryError);

    const verify = new QwpNodeFileReplayStore({ directory });
    await expect(verify.load()).resolves.toHaveLength(1);
    await expect(verify.loadSymbolDictionary()).rejects.toBeInstanceOf(
      QwpReplayStoreCorruptionError,
    );
    await verify.close();
    await rm(directory, { recursive: true, force: true });
  });

  it("rejects a surviving delta with an unreconstructable dictionary gap", async () => {
    const directory = await createTemporaryDirectory();
    const dictionary = new QwpSymbolDictionary();
    dictionary.getOrAdd("ETH-USD");
    dictionary.getOrAdd("BTC-USD");
    const replayFrame = encodeQwpIngressFrame([symbolTable("SOL-USD")], {
      dictionary,
      confirmedMaxSymbolId: 1,
    });
    const seed = new QwpNodeFileReplayStore({ directory });
    await seed.load();
    await seed.appendSymbolDictionary(0, ["ETH-USD"]);
    await seed.append({ frameSequence: 5n, payload: replayFrame });
    await seed.close();

    await expect(
      QwpIngressSession.connect(async () => new FakeConnection("primary"), {
        reconnect: {},
        replayStore: new QwpNodeFileReplayStore({ directory }),
      }),
    ).rejects.toBeInstanceOf(QwpUnrecoverableReplayDictionaryError);
    await rm(directory, { recursive: true, force: true });
  });

  it("wakes a sender ACK waiter for a frame replayed from a Node journal", async () => {
    const directory = await createTemporaryDirectory();
    const seed = new QwpNodeFileReplayStore({ directory });
    await seed.load();
    await seed.append({ frameSequence: 0n, payload: Uint8Array.of(5) });
    await seed.close();

    const connection = new FakeConnection("primary");
    const onResponse = vi.fn();
    const session = await QwpIngressSession.connect(async () => connection, {
      reconnect: {},
      replayStore: new QwpNodeFileReplayStore({ directory }),
      onResponse,
    });
    const sender = createQwpSender(async () => session, { autoFlush: false });
    try {
      await sender.connect();
      await vi.waitFor(() =>
        expect(connection.sent).toEqual([Uint8Array.of(5)]),
      );
      expect(sender.publishedSequence).toBe(0n);
      expect(sender.ackedSequence).toBe(-1n);

      // Longer than the test timeout, so only the OK itself can settle this
      // wait. The wait's own deadline re-checks the watermark before it
      // expires, which with a shorter timeout resolved true even when nothing
      // woke the waiter for the hidden OK.
      const waiting = sender.waitForAck(sender.publishedSequence, 60_000);
      connection.receive(ingressResponse(QWP_STATUS.OK, 0n));
      await expect(waiting).resolves.toBe(true);
      expect(sender.ackedSequence).toBe(0n);
      // Recovered frames have no live send waiter, so their OK stays hidden
      // from the session even though its ACK watermark waiter must wake.
      expect(session.metrics.ackedSequence).toBe(-1n);
      expect(onResponse).not.toHaveBeenCalled();
    } finally {
      await sender.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("waits in flushAndWait() for the backlog a Node journal recovered", async () => {
    const directory = await createTemporaryDirectory();
    const seed = new QwpNodeFileReplayStore({ directory });
    await seed.load();
    await seed.append({ frameSequence: 0n, payload: Uint8Array.of(5) });
    await seed.append({ frameSequence: 1n, payload: Uint8Array.of(6) });
    await seed.close();

    const connection = new FakeConnection("primary");
    const session = await QwpIngressSession.connect(async () => connection, {
      reconnect: {},
      replayStore: new QwpNodeFileReplayStore({ directory }),
    });
    const sender = createQwpSender(async () => session, { autoFlush: false });
    try {
      await sender.connect();
      await vi.waitFor(() =>
        expect(connection.sent).toEqual([Uint8Array.of(5), Uint8Array.of(6)]),
      );
      expect(sender.publishedSequence).toBe(1n);
      // Nothing new to flush, but the recovered frames count as published, as
      // they do for Java's drain(). A zero timeout checks without waiting.
      await expect(sender.flushAndWait(0)).resolves.toBe(false);

      const waiting = sender.flushAndWait(60_000);
      connection.receive(ingressResponse(QWP_STATUS.OK, 1n));
      await expect(waiting).resolves.toBe(true);
      expect(sender.ackedSequence).toBe(1n);
    } finally {
      await sender.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("waits in flushAndWait() for a recovered commit but not for its retired tail", async () => {
    const directory = await createTemporaryDirectory();
    const committed = encodeQwpIngressFrame([symbolTable("ETH-USD")]);
    const deferred = encodeQwpIngressFrame([symbolTable("BTC-USD")], {
      deferCommit: true,
    });
    const seed = new QwpNodeFileReplayStore({ directory });
    await seed.load();
    await seed.append({ frameSequence: 5n, payload: committed });
    await seed.append({ frameSequence: 6n, payload: deferred });
    await seed.close();

    const connection = new FakeConnection("primary");
    const session = await QwpIngressSession.connect(async () => connection, {
      reconnect: {},
      replayStore: new QwpNodeFileReplayStore({ directory }),
    });
    const sender = createQwpSender(async () => session, { autoFlush: false });
    try {
      await sender.connect();
      expect(connection.sent).toEqual([committed]);
      expect(sender.publishedSequence).toBe(6n);
      await expect(sender.flushAndWait(0)).resolves.toBe(false);

      // The commit is acknowledged. The deferred frame after it is retired
      // rather than acknowledged, so it must neither hold the wait open nor
      // reject it as abandoned.
      const waiting = sender.flushAndWait(60_000);
      connection.receive(ingressResponse(QWP_STATUS.OK, 0n));
      await expect(waiting).resolves.toBe(true);
      expect(sender.ackedSequence).toBe(5n);
    } finally {
      await sender.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("polls for the durable ACK of a frame the journal recovered", async () => {
    // QuestDB reports durable progress only in reply to inbound traffic, and
    // the OK of a recovered frame is not forwarded to the session, which has
    // no publication to resolve with it. The poll has to run on the
    // transport's account, or a wait covering that frame never ends.
    const store = new TrackingReplayStore();
    store.records.set(0n, Uint8Array.of(5));
    const connection = new DurablePollConnection("primary", {
      qwpVersion: 1,
      durableAckEnabled: true,
    });
    const session = await QwpIngressSession.connect(async () => connection, {
      reconnect: {},
      replayStore: store,
      durableAckKeepaliveMs: 5,
    });
    const sender = createQwpSender(async () => session, {
      autoFlush: false,
      closeFlushTimeoutMs: 0,
    });
    try {
      await sender.connect();
      await vi.waitFor(() =>
        expect(connection.sent).toEqual([Uint8Array.of(5)]),
      );
      // The recovered frame wrote table A, whose upload is still running.
      connection.receive(ingressResponse(QWP_STATUS.OK, 0n, [["A", 1n]]));
      await sender.table("B").longColumn("v", 1n).atNow();
      const waiting = sender.flushAndWait(2_000);
      await vi.waitFor(() => expect(connection.sent).toHaveLength(2));
      connection.receive(ingressResponse(QWP_STATUS.OK, 1n, [["B", 1n]]));
      await vi.waitFor(() =>
        expect(session.metrics.pendingDurableTables).toBe(1),
      );
      // This sender's own frame becomes durable first, leaving the session
      // with nothing of its own to poll for.
      connection.uploaded = [["B", 1n]];
      await vi.waitFor(() => expect(session.metrics.totalDurableAcks).toBe(1));
      expect(session.metrics.pendingDurableTables).toBe(0);
      expect(sender.ackedSequence).toBe(-1n);

      const pings = connection.pings;
      connection.uploaded = [["A", 1n]];
      await expect(waiting).resolves.toBe(true);
      expect(connection.pings).toBeGreaterThan(pings);
      expect(sender.ackedSequence).toBe(1n);
      expect(store.records.size).toBe(0);
    } finally {
      await sender.close();
    }
  });

  it("polls for the durable ACK of recovered frames when nothing new is published", async () => {
    // The test above publishes a frame of its own, whose forwarded OK starts
    // the poll anyway. Here only the recovered frame's OK arrives, and it is
    // not forwarded, so the transport has to wake the session to poll.
    const store = new TrackingReplayStore();
    store.records.set(0n, Uint8Array.of(5));
    const connection = new DurablePollConnection("primary", {
      qwpVersion: 1,
      durableAckEnabled: true,
    });
    const session = await QwpIngressSession.connect(async () => connection, {
      reconnect: {},
      replayStore: store,
      durableAckKeepaliveMs: 5,
    });
    const sender = createQwpSender(async () => session, {
      autoFlush: false,
      closeFlushTimeoutMs: 0,
    });
    try {
      await sender.connect();
      await vi.waitFor(() =>
        expect(connection.sent).toEqual([Uint8Array.of(5)]),
      );
      connection.uploaded = [["A", 1n]];
      connection.receive(ingressResponse(QWP_STATUS.OK, 0n, [["A", 1n]]));

      await expect(sender.flushAndWait(1_000)).resolves.toBe(true);
      expect(connection.pings).toBeGreaterThan(0);
      expect(connection.sent).toHaveLength(1);
      expect(sender.ackedSequence).toBe(0n);
      expect(store.records.size).toBe(0);
    } finally {
      await sender.close();
    }
  });

  it("recovers a Node journal before new frames and removes it after ACK", async () => {
    const directory = await createTemporaryDirectory();
    const seed = new QwpNodeFileReplayStore({ directory });
    await seed.load();
    await seed.append({ frameSequence: 5n, payload: Uint8Array.of(5) });
    await seed.close();

    const connection = new FakeConnection("primary");
    const session = await QwpIngressSession.connect(async () => connection, {
      reconnect: {},
      replayStore: new QwpNodeFileReplayStore({ directory }),
    });
    expect(connection.sent).toEqual([Uint8Array.of(5)]);

    connection.receive(ingressResponse(QWP_STATUS.OK, 0n));
    const current = publishAndWait(session, Uint8Array.of(6));
    await vi.waitFor(() => expect(connection.sent).toHaveLength(2));
    connection.receive(ingressResponse(QWP_STATUS.OK, 1n));
    // Frame sequences continue after the recovered frame 5.
    await expect(current).resolves.toBe(6n);
    await session.close();

    const verify = new QwpNodeFileReplayStore({ directory });
    await expect(verify.load()).resolves.toEqual([]);
    await verify.close();
    await rm(directory, { recursive: true, force: true });
  });

  it("retires a wholly deferred recovered transaction without replaying it", async () => {
    const directory = await createTemporaryDirectory();
    const firstDeferred = encodeQwpIngressFrame([symbolTable("ETH-USD")], {
      deferCommit: true,
    });
    const secondDeferred = encodeQwpIngressFrame([symbolTable("BTC-USD")], {
      deferCommit: true,
    });
    const seed = new QwpNodeFileReplayStore({ directory });
    await seed.load();
    await seed.append({ frameSequence: 5n, payload: firstDeferred });
    await seed.append({ frameSequence: 6n, payload: secondDeferred });
    await seed.append({
      frameSequence: 7n,
      payload: encodeQwpDurableAckPollFrame(),
    });
    await seed.close();

    const connection = new FakeConnection("primary");
    const senderErrors: QwpSenderError[] = [];
    const session = await QwpIngressSession.connect(async () => connection, {
      reconnect: {},
      replayStore: new QwpNodeFileReplayStore({ directory }),
      onSenderError: (error) => senderErrors.push(error),
    });
    expect(connection.sent).toEqual([]);
    await vi.waitFor(async () =>
      expect(await assignedReplaySegments(directory)).toEqual([]),
    );
    // Retiring the tail is right, but it empties the journal with no NACK and
    // no quarantine, so it has to be announced on the abandonment channel.
    await vi.waitFor(() => expect(senderErrors).toHaveLength(1));
    expect(senderErrors[0]).toMatchObject({
      category: QWP_SENDER_ERROR_CATEGORY.DATA_LOSS,
      appliedPolicy: QWP_SENDER_ERROR_POLICY.ABANDONED,
    });
    expect(senderErrors[0].serverMessage).toContain(
      "3 deferred frame(s) whose transaction was never committed",
    );
    expect(senderErrors[0].serverMessage).toContain("[fsn=5..7]");
    expect(session.metrics).toMatchObject({
      replayPublishedFrameSequence: 7n,
      replayAcknowledgedFrameSequence: 4n,
      pendingReplayFrames: 0,
      totalFramesReplayed: 0,
    });
    await expect(session.waitForAck(7n, 1_000)).rejects.toMatchObject({
      name: "QwpIngressAckAbandonedError",
      targetSequence: 7n,
      fromFsn: 5n,
      toFsn: 7n,
    } satisfies Partial<QwpIngressAckAbandonedError>);
    // The watermark outlives the segments on purpose: maintenance removes it
    // only once their deletion is durable, after an ownership check and a
    // directory sync. So wait for it like the segments above; a single read
    // here raced that tail on slow CI runners.
    await vi.waitFor(async () =>
      expect(await readdir(directory)).not.toContain(".ack-watermark"),
    );

    const currentFrame = encodeQwpIngressFrame([symbolTable("SOL-USD")]);
    const current = publishAndWait(session, currentFrame);
    await vi.waitFor(() => expect(connection.sent).toEqual([currentFrame]));
    connection.receive(ingressResponse(QWP_STATUS.OK, 0n));
    // Frame sequences continue after the retired frames 5 to 7.
    await expect(current).resolves.toBe(8n);
    await session.close();

    const verify = new QwpNodeFileReplayStore({ directory });
    await expect(verify.load()).resolves.toEqual([]);
    await verify.close();
    await rm(directory, { recursive: true, force: true });
  });

  it("replays a committed prefix before retiring its deferred recovery tail", async () => {
    const directory = await createTemporaryDirectory();
    const committed = encodeQwpIngressFrame([symbolTable("ETH-USD")]);
    const deferred = encodeQwpIngressFrame([symbolTable("BTC-USD")], {
      deferCommit: true,
    });
    const seed = new QwpNodeFileReplayStore({ directory });
    await seed.load();
    await seed.append({ frameSequence: 5n, payload: committed });
    await seed.append({ frameSequence: 6n, payload: deferred });
    await seed.append({
      frameSequence: 7n,
      payload: encodeQwpDurableAckPollFrame(),
    });
    await seed.close();

    const connection = new FakeConnection("primary", {
      qwpVersion: 1,
      durableAckEnabled: true,
    });
    const session = await QwpIngressSession.connect(async () => connection, {
      reconnect: {},
      replayStore: new QwpNodeFileReplayStore({ directory }),
      durableAckKeepaliveMs: 0,
    });
    expect(connection.sent).toEqual([committed]);

    connection.receive(ingressResponse(QWP_STATUS.OK, 0n, [["trades", 42n]]));
    await vi.waitFor(() => expect(session.metrics.pendingReplayFrames).toBe(3));
    connection.receive(durableResponse([["trades", 42n]]));
    await vi.waitFor(async () =>
      expect(await assignedReplaySegments(directory)).toEqual([]),
    );
    expect(session.metrics).toMatchObject({
      replayAcknowledgedFrameSequence: 5n,
      pendingReplayFrames: 0,
      totalFramesReplayed: 1,
    });
    expect(session.publishedFrameSequence).toBe(7n);
    await vi.waitFor(() => expect(session.acknowledgedFrameSequence).toBe(5n));
    await expect(session.waitForAck(6n, 1_000)).rejects.toBeInstanceOf(
      QwpIngressAckAbandonedError,
    );

    const currentFrame = encodeQwpIngressFrame([symbolTable("SOL-USD")]);
    await session.publishFrame(currentFrame);
    await vi.waitFor(() =>
      expect(connection.sent).toEqual([committed, currentFrame]),
    );
    expect(session.publishedFrameSequence).toBe(8n);
    connection.receive(ingressResponse(QWP_STATUS.OK, 1n, [["trades", 43n]]));
    connection.receive(durableResponse([["trades", 43n]]));
    await vi.waitFor(async () =>
      expect(await assignedReplaySegments(directory)).toEqual([]),
    );
    await vi.waitFor(() => expect(session.acknowledgedFrameSequence).toBe(8n));
    await expect(session.waitForAck(8n, 1_000)).resolves.toBe(true);
    await session.close();
    await rm(directory, { recursive: true, force: true });
  });

  it("does not resurrect a retired deferred tail on the next process start", async () => {
    // The two tests above retire the tail while `records` is already empty, so
    // the segment is unlinked and removeAcknowledgedThrough() runs -- which
    // hides the actual durability question. Publishing one frame *before* the
    // ACK keeps a live record in that segment, so nothing unlinks it, and the
    // retired tail's bytes stay on disk. discardThrough() must therefore
    // persist the recovery watermark: without it the next process start
    // recovered frames this client had already reported abandoned through a
    // DATA_LOSS QwpSenderError, and re-sent them still flagged DEFER_COMMIT so
    // the following frame committed half a transaction the server had rolled
    // back.
    const directory = await createTemporaryDirectory();
    const committed = encodeQwpIngressFrame([symbolTable("ETH-USD")]);
    const firstDeferred = encodeQwpIngressFrame([symbolTable("BTC-USD")], {
      deferCommit: true,
    });
    const secondDeferred = encodeQwpIngressFrame([symbolTable("SOL-USD")], {
      deferCommit: true,
    });
    const seed = new QwpNodeFileReplayStore({ directory });
    await seed.load();
    await seed.append({ frameSequence: 5n, payload: committed });
    await seed.append({ frameSequence: 6n, payload: firstDeferred });
    await seed.append({ frameSequence: 7n, payload: secondDeferred });
    await seed.close();

    const connection = new FakeConnection("primary");
    const senderErrors: QwpSenderError[] = [];
    const session = await QwpIngressSession.connect(async () => connection, {
      reconnect: {},
      replayStore: new QwpNodeFileReplayStore({ directory }),
      onSenderError: (error) => senderErrors.push(error),
    });
    expect(connection.sent).toEqual([committed]);

    // Store-and-forward send() returns at the journal boundary, so a producer
    // reaches this point long before the recovered prefix is acknowledged.
    // Frame 8 is deliberately left unacknowledged: it is the live record that
    // keeps the tail's segment from being unlinked, which is the whole point.
    const currentFrame = encodeQwpIngressFrame([symbolTable("BTC-ETH")]);
    await session.publishFrame(currentFrame);
    await vi.waitFor(() =>
      expect(connection.sent).toEqual([committed, currentFrame]),
    );

    connection.receive(ingressResponse(QWP_STATUS.OK, 0n, [["trades", 42n]]));
    await vi.waitFor(() => expect(senderErrors).toHaveLength(1));
    expect(senderErrors[0]).toMatchObject({
      category: QWP_SENDER_ERROR_CATEGORY.DATA_LOSS,
      appliedPolicy: QWP_SENDER_ERROR_POLICY.ABANDONED,
    });
    await session.close();

    const reopened = new QwpNodeFileReplayStore({ directory });
    const recovered = await reopened.load();
    await reopened.close();
    // Frame 8 is the only one still owed to the server. The abandoned tail was
    // reported lost, so it must not come back.
    expect(recovered.map((record) => record.frameSequence)).toEqual([8n]);
    await rm(directory, { recursive: true, force: true });
  });

  it("replays deferred recovery frames when a commit frame covers them", async () => {
    const directory = await createTemporaryDirectory();
    const deferred = encodeQwpIngressFrame([symbolTable("ETH-USD")], {
      deferCommit: true,
    });
    const commit = encodeQwpIngressFrame([symbolTable("BTC-USD")]);
    const seed = new QwpNodeFileReplayStore({ directory });
    await seed.load();
    await seed.append({ frameSequence: 5n, payload: deferred });
    await seed.append({ frameSequence: 6n, payload: commit });
    await seed.close();

    const connection = new FakeConnection("primary", {
      qwpVersion: 1,
      durableAckEnabled: true,
    });
    const session = await QwpIngressSession.connect(async () => connection, {
      reconnect: {},
      replayStore: new QwpNodeFileReplayStore({ directory }),
      durableAckKeepaliveMs: 0,
    });
    expect(connection.sent).toEqual([deferred, commit]);
    connection.receive(ingressResponse(QWP_STATUS.OK, 1n, [["trades", 42n]]));
    await vi.waitFor(async () =>
      expect(await assignedReplaySegments(directory)).toHaveLength(1),
    );
    connection.receive(durableResponse([["trades", 42n]]));
    await vi.waitFor(async () =>
      expect(await assignedReplaySegments(directory)).toEqual([]),
    );
    await session.close();
    await rm(directory, { recursive: true, force: true });
  });

  it("retains Node journal records until a negotiated durable ACK", async () => {
    const directory = await createTemporaryDirectory();
    const connection = new FakeConnection("primary", {
      qwpVersion: 1,
      durableAckEnabled: true,
    });
    const session = await QwpIngressSession.connect(async () => connection, {
      reconnect: {},
      replayStore: new QwpNodeFileReplayStore({ directory }),
      durableAckKeepaliveMs: 0,
    });
    const pending = publishAndWait(session, Uint8Array.of(7));
    await vi.waitFor(() => expect(connection.sent).toHaveLength(1));
    connection.receive(ingressResponse(QWP_STATUS.OK, 0n, [["trades", 42n]]));
    await vi.waitFor(() => expect(session.metrics.ackedSequence).toBe(0n));
    expect(await assignedReplaySegments(directory)).toHaveLength(1);

    // The durable ACK, not the ordinary OK, completes the wait.
    connection.receive(durableResponse([["trades", 42n]]));
    await expect(pending).resolves.toBe(0n);
    await vi.waitFor(async () =>
      expect(await assignedReplaySegments(directory)).toEqual([]),
    );
    await session.close();
    await rm(directory, { recursive: true, force: true });
  });
});

describe("QWP egress reconnect and replay", () => {
  it("delivers reconnect events off the reconnect stack", async () => {
    // The ingress connection routes reconnect.onEvent through a bounded
    // inbox; the egress one invoked it inline, so a user observer ran on the
    // reconnect stack and the time it spent was charged to the outage it was
    // reporting -- enough, against a tightened failoverMaxDurationMs, to
    // exhaust the budget and end a session that would otherwise have recovered.
    const first = new FakeConnection("primary");
    const second = new FakeConnection("primary");
    const connections = [first, second];
    const order: string[] = [];
    const session = await connectQwpEgressSession(
      async () => {
        const connection = connections.shift();
        if (!connection) throw new Error("no connection available");
        order.push("factory");
        queueMicrotask(() => connection.receive(serverInfo("primary")));
        return connection;
      },
      {
        reconnect: {
          failoverMaxAttempts: 2,
          failoverBackoffInitialMs: 0,
          failoverBackoffMaxMs: 0,
          onEvent: (event) => order.push(`event:${event.kind}`),
        },
      },
    );

    first.drop();
    await vi.waitFor(() =>
      expect(order.filter((entry) => entry === "factory")).toHaveLength(2),
    );
    await vi.waitFor(() =>
      expect(order.some((entry) => entry.startsWith("event:"))).toBe(true),
    );

    // Both connect attempts complete before the first observer call, which is
    // only possible when the events are queued rather than invoked inline --
    // inline, `disconnected` is emitted before the second factory call.
    const firstEventAt = order.findIndex((entry) => entry.startsWith("event:"));
    expect(order.slice(0, firstEventAt)).toEqual(["factory", "factory"]);
    await session.close();
  });

  it("counts reconnect notifications the observer could not keep up with", async () => {
    // The inbox drops its oldest pending entry under overflow, and nothing
    // reported that. `attempt` resets to one on every success, so a delivered
    // stream that lost events reads exactly like a healthy one. Ingress has
    // published these counters all along; egress incremented them and exposed
    // no reader.
    const handed: FakeConnection[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = 0;
    const session = await connectQwpEgressSession(
      async () => {
        const connection = new FakeConnection("primary");
        handed.push(connection);
        queueMicrotask(() => connection.receive(serverInfo("primary")));
        return connection;
      },
      {
        connectionListenerInboxCapacity: 1,
        reconnect: {
          failoverMaxAttempts: 8,
          failoverBackoffInitialMs: 0,
          failoverBackoffMaxMs: 0,
          onEvent: async () => {
            entered++;
            await gate;
          },
        },
      },
    );

    expect(session.metrics).toEqual({
      deliveredConnectionNotifications: 0,
      droppedConnectionNotifications: 0,
    });

    // The first event occupies the gated observer; the rest queue into a
    // single slot, so each new one discards the entry before it.
    handed[handed.length - 1].drop();
    await vi.waitFor(() => expect(entered).toBe(1));
    await vi.waitFor(() => expect(handed.length).toBeGreaterThan(1));
    handed[handed.length - 1].drop();
    await vi.waitFor(() =>
      expect(session.metrics.droppedConnectionNotifications).toBeGreaterThan(0),
    );
    expect(session.metrics.deliveredConnectionNotifications).toBe(1);

    release();
    await session.close();
  });

  it("waits for a late reconnect candidate before close resolves", async () => {
    const first = new FakeConnection("primary");
    const late = new FakeConnection("secondary");
    let factoryCalls = 0;
    let releaseLate!: () => void;
    const session = await connectQwpEgressSession(
      async () => {
        factoryCalls++;
        if (factoryCalls === 1) {
          queueMicrotask(() => first.receive(serverInfo("primary")));
          return first;
        }
        return new Promise<QwpBinaryConnection>((resolve) => {
          releaseLate = () => resolve(late);
        });
      },
      {
        reconnect: {
          failoverMaxAttempts: 1,
          failoverBackoffInitialMs: 0,
          failoverBackoffMaxMs: 0,
        },
      },
    );

    first.drop();
    await vi.waitFor(() => expect(factoryCalls).toBe(2));
    let closeResolved = false;
    const closing = session.close().then(() => {
      closeResolved = true;
    });
    await Promise.resolve();
    expect(closeResolved).toBe(false);

    releaseLate();
    await closing;
    await expect(late.closed).resolves.toMatchObject({ code: 1000 });
  });

  it("does not start another attempt when the deadline expires in backoff", async () => {
    const random = vi.spyOn(Math, "random").mockReturnValue(0.999);
    let factoryCalls = 0;
    try {
      await expect(
        connectQwpEgressSession(
          async () => {
            factoryCalls++;
            throw new QwpUpgradeError("offline", {
              kind: QWP_UPGRADE_ERROR_KIND.TRANSPORT,
              retryable: true,
              tryNextEndpoint: true,
            });
          },
          {
            reconnect: {
              failoverMaxAttempts: 0,
              failoverBackoffInitialMs: 1_000,
              failoverBackoffMaxMs: 1_000,
              failoverMaxDurationMs: 25,
            },
          },
        ),
      ).rejects.toBeInstanceOf(QwpReconnectExhaustedError);
      expect(factoryCalls).toBe(1);
    } finally {
      random.mockRestore();
    }
  });

  it("enforces the total reconnect deadline while awaiting SERVER_INFO", async () => {
    const connection = new FakeConnection("primary");
    const startedAt = Date.now();
    const connecting = connectQwpEgressSession(async () => connection, {
      serverInfoTimeoutMs: 5_000,
      reconnect: {
        failoverMaxAttempts: 0,
        failoverBackoffInitialMs: 0,
        failoverBackoffMaxMs: 0,
        failoverMaxDurationMs: 25,
      },
    });

    await expect(connecting).rejects.toBeInstanceOf(QwpReconnectExhaustedError);
    expect(Date.now() - startedAt).toBeLessThan(1_000);
    await expect(connection.closed).resolves.toMatchObject({ code: 1000 });
  });

  it("keeps default initial connection establishment fail-fast", async () => {
    const failure = new Error("offline");
    let factoryCalls = 0;

    await expect(
      connectQwpEgressSession(async () => {
        factoryCalls++;
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(factoryCalls).toBe(1);
  });

  it("applies full jitter to egress reconnect backoff", async () => {
    vi.useFakeTimers();
    const random = vi.spyOn(Math, "random").mockReturnValue(0.25);
    try {
      const connection = new FakeConnection("primary");
      let factoryCalls = 0;
      const connecting = connectQwpEgressSession(
        async () => {
          factoryCalls++;
          if (factoryCalls === 1) {
            throw new QwpUpgradeError("offline", {
              kind: QWP_UPGRADE_ERROR_KIND.TRANSPORT,
              retryable: true,
              tryNextEndpoint: true,
            });
          }
          queueMicrotask(() => connection.receive(serverInfo("primary")));
          return connection;
        },
        {
          serverInfoTimeoutMs: 1_000,
          reconnect: {
            failoverMaxAttempts: 2,
            failoverBackoffInitialMs: 100,
            failoverBackoffMaxMs: 100,
          },
        },
      );

      await vi.advanceTimersByTimeAsync(0);
      expect(factoryCalls).toBe(1);
      await vi.advanceTimersByTimeAsync(24);
      expect(factoryCalls).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      const session = await connecting;
      expect(factoryCalls).toBe(2);
      expect(random).toHaveBeenCalledTimes(1);
      await session.close();
    } finally {
      random.mockRestore();
      vi.useRealTimers();
    }
  });

  it("stops replaying a query whose response cannot be decoded", async () => {
    // Reconnecting replays the same QUERY_REQUEST, so an undecodable response
    // reproduces on every replacement connection. Each connect SUCCEEDS, so
    // connectLoop's own budget is never consumed: without charging these
    // recoveries to the failover budget the loop runs forever and the query
    // never settles.
    const connections: FakeConnection[] = [];
    const session = await connectQwpEgressSession(
      async () => {
        const connection = new FakeConnection(`node-${connections.length}`);
        connections.push(connection);
        queueMicrotask(() =>
          connection.receive(serverInfo(connection.endpoint)),
        );
        return connection;
      },
      {
        reconnect: {
          failoverMaxAttempts: 3,
          failoverMaxDurationMs: 0,
          failoverBackoffInitialMs: 0,
          failoverBackoffMaxMs: 0,
        },
      },
    );

    const query = await session.query("select 1");
    for (const connection of connections) {
      connection.receive(undecodableResultBatch());
    }
    const drain = (async () => {
      for await (const _batch of query) void _batch;
    })();
    await vi.waitFor(() => expect(connections.length).toBeGreaterThan(1));
    // Every replacement gets the same undecodable batch.
    const feed = setInterval(() => {
      for (const connection of connections) {
        connection.receive(undecodableResultBatch());
      }
    }, 1);
    try {
      await expect(drain).rejects.toBeInstanceOf(QwpReconnectExhaustedError);
    } finally {
      clearInterval(feed);
    }
    // Bounded by the failover budget rather than looping without limit.
    expect(connections.length).toBeLessThanOrEqual(6);
    await session.close().catch(() => undefined);
  });

  it("stops replaying a query whose response frame cannot be decoded", async () => {
    // The test above covers a result batch that fails inside the session.
    // An outer frame that does not decode fails in the transport's pump,
    // which reconnected directly and never charged the recovery budget:
    // every reconnect succeeded, so the query was re-sent without limit.
    const connections: FakeConnection[] = [];
    const session = await connectQwpEgressSession(
      async () => {
        const connection = new FakeConnection(`node-${connections.length}`);
        connections.push(connection);
        queueMicrotask(() =>
          connection.receive(serverInfo(connection.endpoint)),
        );
        return connection;
      },
      {
        reconnect: {
          failoverMaxAttempts: 3,
          failoverMaxDurationMs: 0,
          failoverBackoffInitialMs: 0,
          failoverBackoffMaxMs: 0,
        },
      },
    );

    const query = await session.query("select 1");
    const poisoned = new Set<FakeConnection>();
    // Every connection that has received the (replayed) query answers it
    // with a frame that fails to decode.
    const feed = setInterval(() => {
      for (const connection of connections) {
        if (connection.sent.length > 0 && !poisoned.has(connection)) {
          poisoned.add(connection);
          connection.receive(Uint8Array.of(0xff));
        }
      }
    }, 1);
    try {
      await expect(query.completion).rejects.toBeInstanceOf(
        QwpReconnectExhaustedError,
      );
    } finally {
      clearInterval(feed);
    }
    // The initial connection plus failoverMaxAttempts recoveries, then
    // exhaustion.
    expect(connections).toHaveLength(4);
    await session.close().catch(() => undefined);
  });

  it("does not charge undecodable frames on an idle connection to a query budget", async () => {
    // With no query in flight nothing is replayed, so a reconnect cannot
    // reproduce the frame. Nothing resets the per-query budget while idle
    // either, so charging these would end the session after
    // failoverMaxAttempts unrelated bad frames.
    const connections: FakeConnection[] = [];
    const session = await connectQwpEgressSession(
      async () => {
        const connection = new FakeConnection(`node-${connections.length}`);
        connections.push(connection);
        queueMicrotask(() =>
          connection.receive(serverInfo(connection.endpoint)),
        );
        return connection;
      },
      {
        reconnect: {
          failoverMaxAttempts: 1,
          failoverMaxDurationMs: 0,
          failoverBackoffInitialMs: 0,
          failoverBackoffMaxMs: 0,
        },
      },
    );

    for (let index = 0; index < 3; index++) {
      connections[index].receive(Uint8Array.of(0xff));
      await vi.waitFor(() => expect(connections).toHaveLength(index + 2));
    }
    const latest = connections[3];
    const query = await session.query("select 1");
    await vi.waitFor(() => expect(latest.sent).toHaveLength(1));
    latest.receive(resultEnd());
    await expect(query.completion).resolves.toMatchObject({
      kind: "result-end",
    });
    expect(connections).toHaveLength(4);
    await session.close();
  });

  it("does not charge an undecodable frame that follows a queued terminal", async () => {
    // The terminal is awaiting the session's verdict when the bad frame
    // arrives. Once accepted, the reconnect replays nothing, so this
    // recovery cannot repeat and must not spend the query's budget.
    const connections: FakeConnection[] = [];
    const session = await connectQwpEgressSession(
      async () => {
        const connection = new FakeConnection(`node-${connections.length}`);
        connections.push(connection);
        queueMicrotask(() =>
          connection.receive(serverInfo(connection.endpoint)),
        );
        return connection;
      },
      {
        reconnect: {
          failoverMaxAttempts: 1,
          failoverMaxDurationMs: 0,
          failoverBackoffInitialMs: 0,
          failoverBackoffMaxMs: 0,
        },
      },
    );

    const query = await session.query("select 1");
    // Spend the query's single recovery on a frame that is charged.
    connections[0].receive(Uint8Array.of(0xff));
    await vi.waitFor(() => expect(connections[1]?.sent).toHaveLength(1));

    connections[1].receive(resultEnd());
    connections[1].receive(Uint8Array.of(0xff));
    await expect(query.completion).resolves.toMatchObject({
      kind: "result-end",
    });
    await vi.waitFor(() => expect(connections).toHaveLength(3));
    expect(connections[2].sent).toEqual([]);
    await session.close();
  });

  it("retries the initial connection until one provides SERVER_INFO", async () => {
    const first = new FakeConnection("primary");
    const second = new FakeConnection("secondary");
    const connections = [first, second];
    const connecting = connectQwpEgressSession(
      async () => {
        const connection = connections.shift();
        if (!connection) throw new Error("no connection available");
        queueMicrotask(() => {
          if (connection === first) connection.drop();
          else connection.receive(serverInfo("two"));
        });
        return connection;
      },
      {
        serverInfoTimeoutMs: 100,
        reconnect: {
          failoverMaxAttempts: 2,
          failoverBackoffInitialMs: 0,
          failoverBackoffMaxMs: 0,
        },
      },
    );

    await expect(connecting).resolves.toMatchObject({
      handshake: { qwpVersion: 1 },
    });
    const session = await connecting;
    await session.close();
  });

  it("refreshes the negotiated Zstd level after failover", async () => {
    const first = new FakeConnection("primary", {
      qwpVersion: 1,
      contentEncoding: "zstd;level=5",
      negotiatedCompression: { codec: "zstd", level: 5 },
    });
    const second = new FakeConnection("secondary", {
      qwpVersion: 1,
      contentEncoding: "zstd;level=1",
      negotiatedCompression: { codec: "zstd", level: 1 },
    });
    const connections = [first, second];
    const session = await connectQwpEgressSession(
      async () => {
        const connection = connections.shift();
        if (!connection) throw new Error("no connection available");
        queueMicrotask(() =>
          connection.receive(serverInfo(connection.endpoint)),
        );
        return connection;
      },
      {
        reconnect: {
          failoverMaxAttempts: 1,
          failoverBackoffInitialMs: 0,
          failoverBackoffMaxMs: 0,
        },
      },
    );
    expect(session.negotiatedZstdLevel).toBe(5);

    first.drop();
    await vi.waitFor(() => expect(session.negotiatedZstdLevel).toBe(1));
    expect(session.handshake.contentEncoding).toBe("zstd;level=1");
    await session.close();
  });

  it("re-encodes a query queued during a capability downgrade", async () => {
    const first = new FakeConnection("primary");
    const second = new FakeConnection("secondary");
    const connections = [first, second];
    let releaseSecondInfo!: () => void;
    const secondInfoReady = new Promise<void>((resolve) => {
      releaseSecondInfo = resolve;
    });
    const session = await connectQwpEgressSession(
      async () => {
        const connection = connections.shift();
        if (!connection) throw new Error("no connection available");
        if (connection === second) await secondInfoReady;
        queueMicrotask(() =>
          connection.receive(
            serverInfo(
              connection.endpoint,
              QWP_SERVER_ROLE.STANDALONE,
              undefined,
              connection === first ? QWP_EGRESS_CAPABILITY.QUERY_FLAGS : 0,
            ),
          ),
        );
        return connection;
      },
      {
        reconnect: {
          failoverMaxAttempts: 1,
          failoverBackoffInitialMs: 0,
          failoverBackoffMaxMs: 0,
        },
      },
    );

    first.drop();
    await vi.waitFor(() => expect(connections).toHaveLength(0));
    const querying = session.query("select 1", {
      initialCredit: 0,
      resetDictionary: true,
    });
    releaseSecondInfo();
    const query = await querying;
    expect(second.sent).toEqual([
      encodeQwpQueryRequest({
        requestId: 0n,
        sql: "select 1",
        initialCredit: 0,
      }),
    ]);
    second.receive(resultEnd());
    await expect(query.completion).resolves.toMatchObject({
      kind: "result-end",
    });
    await session.close();
  });

  it("re-encodes an active query after a capability downgrade", async () => {
    const first = new FakeConnection("primary");
    const second = new FakeConnection("secondary");
    const connections = [first, second];
    const resets: bigint[] = [];
    let bindCalls = 0;
    const session = await connectQwpEgressSession(
      async () => {
        const connection = connections.shift();
        if (!connection) throw new Error("no connection available");
        queueMicrotask(() =>
          connection.receive(
            serverInfo(
              connection.endpoint,
              QWP_SERVER_ROLE.STANDALONE,
              undefined,
              connection === first ? QWP_EGRESS_CAPABILITY.QUERY_FLAGS : 0,
            ),
          ),
        );
        return connection;
      },
      {
        reconnect: {
          failoverMaxAttempts: 1,
          failoverBackoffInitialMs: 0,
          failoverBackoffMaxMs: 0,
        },
        onFailoverReset: (event) => {
          resets.push(event.requestId);
          expect(event.serverInfo).toMatchObject({
            nodeId: "secondary",
            capabilities: 0,
          });
        },
      },
    );
    const query = await session.query("select $1", {
      initialCredit: 0,
      resetDictionary: true,
      binds: (binds) => {
        bindCalls++;
        binds.setInt(0, 42);
      },
    });
    expect(first.sent).toHaveLength(1);
    expect(first.sent[0].at(-1)).toBe(QWP_QUERY_FLAG_RESET_DICTIONARY);

    first.drop();
    await vi.waitFor(() => expect(resets).toEqual([0n]));
    await vi.waitFor(() => expect(second.sent).toHaveLength(1));
    expect(second.sent[0]).toEqual(first.sent[0].subarray(0, -1));
    expect(bindCalls).toBe(1);

    second.receive(resultEnd());
    await expect(query.completion).resolves.toMatchObject({
      kind: "result-end",
    });
    await session.close();
  });

  describe("query details", () => {
    const DETAILS =
      QWP_EGRESS_CAPABILITY.QUERY_FLAGS | QWP_EGRESS_CAPABILITY.QUERY_DETAILS;
    const RECONNECT_ONCE = {
      failoverMaxAttempts: 1,
      failoverBackoffInitialMs: 0,
      failoverBackoffMaxMs: 0,
    };

    /** RESULT_END with the trailers of QWP_QUERY_FLAG_COUNT_ROWS and _STATS. */
    function detailedResultEnd(
      requestId: bigint,
      rowCount: number,
      executeNanos: number,
    ): Uint8Array {
      const payload = new QwpByteWriter()
        .writeUint8(QWP_EGRESS_MESSAGE.RESULT_END)
        .writeBigUint64(requestId);
      writeQwpVarint(payload, 0); // final sequence
      writeQwpVarint(payload, 0); // total rows
      writeQwpVarint(payload, rowCount);
      for (const nanos of [10, executeNanos, 0, 0]) {
        writeQwpVarint(payload, nanos);
      }
      payload.writeUint8(0x01); // stats_flags: JIT-compiled
      return encodeQwpFrame(payload.toUint8Array());
    }

    /**
     * The first QUERY_REQUEST of a session, for "select 1" with `queryFlags`,
     * as a version 3 endpoint with QUERY_FLAGS is sent it: naming the account
     * the query runs as, the user's empty name here.
     */
    function namingUser(queryFlags = 0): Uint8Array {
      return encodeQwpQueryRequest({
        requestId: 0n,
        sql: "select 1",
        queryFlags: queryFlags | QWP_QUERY_FLAG_SERVICE_ACCOUNT,
        serviceAccount: "",
      });
    }

    /**
     * A session whose endpoints advertise `capabilities` and negotiate
     * `versions`, version 1 where it names none, and whose connections open
     * as `openingServiceAccount`, as a browser's sessionBootstrap cookie
     * opens them. A replacement connects once `replacementReady` settles.
     */
    async function failoverSession(
      capabilities: readonly number[],
      onFailoverReset?: (requestId: bigint) => void,
      versions: readonly number[] = [],
      openingServiceAccount?: string,
      replacementReady?: Promise<void>,
    ): Promise<{
      session: Awaited<ReturnType<typeof connectQwpEgressSession>>;
      connections: FakeConnection[];
      opened: () => number;
    }> {
      const connections = capabilities.map((advertised, index) => {
        const version = versions[index];
        if (version === undefined) return new FakeConnection(`node-${index}`);
        const connection = new VersionedFakeConnection(
          `node-${index}`,
          version,
        );
        // The session names its account with every query there, the user's
        // too, and the server reports the account after each.
        if (
          version >= 3 &&
          (advertised & QWP_EGRESS_CAPABILITY.QUERY_FLAGS) !== 0
        ) {
          connection.serviceAccountReport = "";
        }
        return connection;
      });
      let opened = 0;
      const session = await connectQwpEgressSession(
        async () => {
          const index = opened++;
          const connection = connections[index];
          if (!connection) throw new Error("no connection available");
          if (index > 0) await replacementReady;
          queueMicrotask(() =>
            connection.receive(
              serverInfo(
                connection.endpoint,
                QWP_SERVER_ROLE.STANDALONE,
                undefined,
                capabilities[index],
              ),
            ),
          );
          return connection;
        },
        {
          reconnect: RECONNECT_ONCE,
          onFailoverReset: (event) => onFailoverReset?.(event.requestId),
        },
        undefined,
        openingServiceAccount,
      );
      return { session, connections, opened: () => opened };
    }

    it("passes terminal trailers through the reconnecting transport", async () => {
      // The transport reads every message before the session does. Decoded
      // without the request's flags, a RESULT_END with trailers looked
      // malformed, and each replay of the query met the same frame until the
      // recovery budget ran out.
      const {
        session,
        connections: [connection],
        opened,
      } = await failoverSession([DETAILS]);
      const query = await session.query("select x from t", {
        countRows: true,
        stats: true,
      });
      connection.receive(emptyResultBatch(query.requestId));
      connection.receive(detailedResultEnd(query.requestId, 42, 99));
      await expect(query.completion).resolves.toMatchObject({
        kind: "result-end",
        rowCount: 42n,
        stats: { compileNanos: 10n, executeNanos: 99n, jitCompiled: true },
      });

      const failing = await session.query("select nope from t", {
        errorPosition: true,
      });
      const message = new TextEncoder().encode("Invalid column: nope");
      connection.receive(
        encodeQwpFrame(
          new QwpByteWriter()
            .writeUint8(QWP_EGRESS_MESSAGE.QUERY_ERROR)
            .writeBigUint64(failing.requestId)
            .writeUint8(QWP_STATUS.PARSE_ERROR)
            .writeUint16(message.length)
            .writeBytes(message)
            .writeInt32(7)
            .toUint8Array(),
        ),
      );
      const error = await failing.completion.catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(QwpEgressQueryError);
      expect(error).toMatchObject({
        message: "Invalid column: nope",
        position: 7,
      });
      // No reconnect: the one connection served both queries.
      expect(opened()).toBe(1);
      expect(connection.sent).toHaveLength(2);
      await session.close();
    });

    it("asks a replacement endpoint for the details it supports", async () => {
      // From an endpoint with QUERY_DETAILS to one without: the reports are
      // dropped, and the baseline RESULT_END the replacement sends decodes.
      {
        const {
          session,
          connections: [first, second],
        } = await failoverSession([DETAILS, QWP_EGRESS_CAPABILITY.QUERY_FLAGS]);
        const query = await session.query("select 1", {
          errorPosition: true,
          stats: true,
          countRows: true,
        });
        expect(first.sent[0].at(-1)).toBe(
          QWP_QUERY_FLAG_ERROR_POSITION |
            QWP_QUERY_FLAG_STATS |
            QWP_QUERY_FLAG_COUNT_ROWS,
        );
        first.drop();
        await vi.waitFor(() => expect(second.sent).toHaveLength(1));
        expect(second.sent[0]).toEqual(
          encodeQwpQueryRequest({ requestId: 0n, sql: "select 1" }),
        );
        second.receive(resultEnd(query.requestId));
        const completion = await query.completion;
        expect(completion).toMatchObject({ kind: "result-end" });
        expect(completion).not.toHaveProperty("rowCount");
        expect(completion).not.toHaveProperty("stats");
        await session.close();
      }
      // And back: the replay asks for them, and the trailers decode.
      {
        const {
          session,
          connections: [first, second],
        } = await failoverSession([QWP_EGRESS_CAPABILITY.QUERY_FLAGS, DETAILS]);
        const query = await session.query("select 1", {
          stats: true,
          countRows: true,
        });
        expect(first.sent[0]).toEqual(
          encodeQwpQueryRequest({ requestId: 0n, sql: "select 1" }),
        );
        first.drop();
        await vi.waitFor(() => expect(second.sent).toHaveLength(1));
        expect(second.sent[0]).toEqual(
          encodeQwpQueryRequest({
            requestId: 0n,
            sql: "select 1",
            queryFlags: QWP_QUERY_FLAG_STATS | QWP_QUERY_FLAG_COUNT_ROWS,
          }),
        );
        second.receive(detailedResultEnd(query.requestId, 5, 1_000));
        await expect(query.completion).resolves.toMatchObject({
          rowCount: 5n,
          stats: { executeNanos: 1_000n },
        });
        await session.close();
      }
    });

    it("asks a replacement endpoint for the designated timestamp it supports", async () => {
      // A flag without a field of its own: dropped for an endpoint without
      // QUERY_DETAILS, and for one that advertises it at version 1, whose
      // baseline RESULT_END then decodes, and asked for again from a version
      // 3 endpoint with it.
      const v3 = QWP_EGRESS_MAX_VERSION;
      const designatedResultEnd = (requestId: bigint, index: number) => {
        const payload = new QwpByteWriter()
          .writeUint8(QWP_EGRESS_MESSAGE.RESULT_END)
          .writeBigUint64(requestId);
        writeQwpVarint(payload, 0); // final sequence
        writeQwpVarint(payload, 0); // total rows
        payload.writeInt32(index);
        return encodeQwpFrame(payload.toUint8Array());
      };
      const designated = namingUser(QWP_QUERY_FLAG_DESIGNATED_TIMESTAMP);
      const baseline = encodeQwpQueryRequest({
        requestId: 0n,
        sql: "select 1",
      });
      for (const [capabilities, versions, after] of [
        [[DETAILS, QWP_EGRESS_CAPABILITY.QUERY_FLAGS], [v3, v3], namingUser()],
        [[DETAILS, DETAILS], [v3, QWP_VERSION], baseline],
      ] as const) {
        const {
          session,
          connections: [first, second],
        } = await failoverSession([...capabilities], undefined, [...versions]);
        const query = await session.query("select 1", {
          designatedTimestamp: true,
        });
        expect(first.sent[0]).toEqual(designated);
        first.drop();
        await vi.waitFor(() => expect(second.sent).toHaveLength(1));
        expect(second.sent[0]).toEqual(after);
        second.receive(resultEnd(query.requestId));
        const completion = await query.completion;
        expect(completion).toMatchObject({ kind: "result-end" });
        expect(completion).not.toHaveProperty("designatedTimestamp");
        await session.close();
      }
      for (const [capabilities, versions, before] of [
        [[QWP_EGRESS_CAPABILITY.QUERY_FLAGS, DETAILS], [v3, v3], namingUser()],
        [[DETAILS, DETAILS], [QWP_VERSION, v3], baseline],
      ] as const) {
        const {
          session,
          connections: [first, second],
        } = await failoverSession([...capabilities], undefined, [...versions]);
        const query = await session.query("select 1", {
          designatedTimestamp: true,
        });
        expect(first.sent[0]).toEqual(before);
        first.drop();
        await vi.waitFor(() => expect(second.sent).toHaveLength(1));
        expect(second.sent[0]).toEqual(designated);
        second.receive(designatedResultEnd(query.requestId, 0));
        await expect(query.completion).resolves.toMatchObject({
          kind: "result-end",
          designatedTimestamp: 0,
        });
        await session.close();
      }
    });

    it("asks a replacement endpoint to omit BINARY values where it can", async () => {
      // A flag without a field or a trailer of its own: dropped for an endpoint
      // without QUERY_DETAILS, and for one that advertises it at version 1,
      // which send the values, and asked for again from a version 3 endpoint
      // with it.
      const v3 = QWP_EGRESS_MAX_VERSION;
      const omitted = namingUser(QWP_QUERY_FLAG_OMIT_BINARY_VALUES);
      const baseline = encodeQwpQueryRequest({
        requestId: 0n,
        sql: "select 1",
      });
      for (const [capabilities, versions, before, after] of [
        [
          [DETAILS, QWP_EGRESS_CAPABILITY.QUERY_FLAGS],
          [v3, v3],
          omitted,
          namingUser(),
        ],
        [
          [QWP_EGRESS_CAPABILITY.QUERY_FLAGS, DETAILS],
          [v3, v3],
          namingUser(),
          omitted,
        ],
        [[DETAILS, DETAILS], [v3, QWP_VERSION], omitted, baseline],
        [[DETAILS, DETAILS], [QWP_VERSION, v3], baseline, omitted],
      ] as const) {
        const {
          session,
          connections: [first, second],
        } = await failoverSession([...capabilities], undefined, [...versions]);
        const query = await session.query("select 1", {
          omitBinaryValues: true,
        });
        expect(first.sent[0]).toEqual(before);
        first.drop();
        await vi.waitFor(() => expect(second.sent).toHaveLength(1));
        expect(second.sent[0]).toEqual(after);
        second.receive(resultEnd(query.requestId));
        await expect(query.completion).resolves.toMatchObject({
          kind: "result-end",
        });
        await session.close();
      }
    });

    it("replays a row-window query with its window where QUERY_DETAILS is", async () => {
      // The ordinary failover of a paged query: the replacement is sent the
      // same window, flags and values alike, and its trailers decode.
      const resets: bigint[] = [];
      const {
        session,
        connections: [first, second],
      } = await failoverSession([DETAILS, DETAILS], (requestId) =>
        resets.push(requestId),
      );
      const query = await session.query("select x from t", {
        skipRows: 300,
        maxRows: 50,
        countRows: true,
        stats: true,
      });
      expect(first.sent[0].slice(-4)).toEqual(
        Uint8Array.of(
          QWP_QUERY_FLAG_STATS |
            QWP_QUERY_FLAG_COUNT_ROWS |
            QWP_QUERY_FLAG_SKIP_ROWS |
            QWP_QUERY_FLAG_MAX_ROWS,
          0xac, // 300, in two varint bytes
          0x02,
          50,
        ),
      );

      first.drop();
      await vi.waitFor(() => expect(second.sent).toHaveLength(1));
      expect(second.sent[0]).toEqual(first.sent[0]);
      expect(resets).toEqual([query.requestId]);
      second.receive(emptyResultBatch(query.requestId));
      second.receive(detailedResultEnd(query.requestId, 1_000, 77));
      await expect(query.completion).resolves.toMatchObject({
        kind: "result-end",
        rowCount: 1_000n,
        stats: { executeNanos: 77n, jitCompiled: true },
      });
      await session.close();
    });

    it.each([
      [
        "row-window",
        { skipRows: 100, maxRows: 50, countRows: true },
        [
          QWP_QUERY_FLAG_COUNT_ROWS |
            QWP_QUERY_FLAG_SKIP_ROWS |
            QWP_QUERY_FLAG_MAX_ROWS,
          100,
          50,
        ],
      ],
      // maxRows: 0 is a row window too, one that asks for no rows at all.
      ["schema-only", { maxRows: 0 }, [QWP_QUERY_FLAG_MAX_ROWS, 0]],
    ] as const)(
      "fails a %s query rather than replay it without QUERY_DETAILS",
      async (_kind, options, tail) => {
        // The replacement would ignore the window and stream every row.
        const resets: bigint[] = [];
        const {
          session,
          connections: [first, second],
        } = await failoverSession(
          [DETAILS, QWP_EGRESS_CAPABILITY.QUERY_FLAGS],
          (requestId) => resets.push(requestId),
        );
        const query = await session.query("select x from t", options);
        expect(first.sent).toHaveLength(1);
        expect(first.sent[0].slice(-tail.length)).toEqual(
          Uint8Array.of(...tail),
        );

        first.drop();
        const error = await query.completion.catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(QwpEgressRowWindowUnsupportedError);
        expect(error).toMatchObject({ requestId: query.requestId });

        // Only the query fails. The session carries on with the replacement,
        // which was never sent the windowed request nor asked to reset for it.
        const next = await session.query("select 1");
        await vi.waitFor(() => expect(second.sent).toHaveLength(1));
        expect(second.sent).toEqual([
          encodeQwpQueryRequest({
            requestId: next.requestId,
            sql: "select 1",
          }),
        ]);
        second.receive(resultEnd(next.requestId));
        await expect(next.completion).resolves.toMatchObject({
          kind: "result-end",
        });
        expect(resets).toEqual([]);
        await session.close();
      },
    );

    it("reports a cancelled row-window query it does not replay as cancelled", async () => {
      const {
        session,
        connections: [first, second],
      } = await failoverSession([DETAILS, QWP_EGRESS_CAPABILITY.QUERY_FLAGS]);
      const query = await session.query("select x from t", { maxRows: 50 });
      // The CANCEL is sent, but the connection goes before the server answers.
      await query.cancel();
      expect(first.sent.map((payload) => payload[0])).toEqual([
        QWP_EGRESS_MESSAGE.QUERY_REQUEST,
        QWP_EGRESS_MESSAGE.CANCEL,
      ]);
      first.drop();
      await expect(query.completion).rejects.toMatchObject({
        name: "QwpEgressQueryError",
        status: QWP_STATUS.CANCELLED,
      });
      const next = await session.query("select 1");
      await vi.waitFor(() => expect(second.sent).toHaveLength(1));
      expect(second.sent[0][0]).toBe(QWP_EGRESS_MESSAGE.QUERY_REQUEST);
      second.receive(resultEnd(next.requestId));
      await next.completion;
      await session.close();
    });

    it("withdraws a queued row-window query when the replacement lacks QUERY_DETAILS", async () => {
      const first = new FakeConnection("primary");
      const second = new FakeConnection("secondary");
      const connections = [first, second];
      let releaseSecondInfo!: () => void;
      const secondInfoReady = new Promise<void>((resolve) => {
        releaseSecondInfo = resolve;
      });
      const session = await connectQwpEgressSession(
        async () => {
          const connection = connections.shift();
          if (!connection) throw new Error("no connection available");
          if (connection === second) await secondInfoReady;
          queueMicrotask(() =>
            connection.receive(
              serverInfo(
                connection.endpoint,
                QWP_SERVER_ROLE.STANDALONE,
                undefined,
                connection === first
                  ? DETAILS
                  : QWP_EGRESS_CAPABILITY.QUERY_FLAGS,
              ),
            ),
          );
          return connection;
        },
        { reconnect: RECONNECT_ONCE },
      );

      first.drop();
      await vi.waitFor(() => expect(connections).toHaveLength(0));
      // Issued during the outage, against the capable endpoint's SERVER_INFO,
      // so it waits for the replacement -- which cannot run it.
      const querying = session.query("select 1", { maxRows: 10 });
      releaseSecondInfo();
      const query = await querying;
      await expect(query.completion).rejects.toBeInstanceOf(
        QwpEgressRowWindowUnsupportedError,
      );

      const next = await session.query("select 2");
      await vi.waitFor(() => expect(second.sent).toHaveLength(1));
      expect(second.sent).toEqual([
        encodeQwpQueryRequest({ requestId: next.requestId, sql: "select 2" }),
      ]);
      second.receive(resultEnd(next.requestId));
      await next.completion;
      await session.close();
    });

    describe("service accounts", () => {
      const v3 = QWP_EGRESS_MAX_VERSION;
      const FLAGS = QWP_EGRESS_CAPABILITY.QUERY_FLAGS;

      function naming(
        requestId: bigint,
        sql: string,
        serviceAccount: string,
      ): Uint8Array {
        return encodeQwpQueryRequest({
          requestId,
          sql,
          queryFlags: QWP_QUERY_FLAG_SERVICE_ACCOUNT,
          serviceAccount,
        });
      }

      it("names the session's account on the endpoints it fails over to", async () => {
        // ASSUME SERVICE ACCOUNT changes the account of one connection only.
        // The session names it with every query, so a replay runs as it, and
        // so does the next query once the session has moved on while idle.
        const resets: bigint[] = [];
        const { session, connections } = await failoverSession(
          [FLAGS, FLAGS, FLAGS],
          (requestId) => resets.push(requestId),
          [v3, v3, v3],
        );
        const [first, second, third] = connections as VersionedFakeConnection[];
        first.serviceAccountReport = "analytics";
        const assume = await session.query("assume service account analytics");
        first.receive(resultEnd(assume.requestId));
        await assume.completion;
        expect(session.serviceAccount).toBe("analytics");

        const query = await session.query("select 1");
        expect(first.sent[1]).toEqual(
          naming(query.requestId, "select 1", "analytics"),
        );
        first.drop();
        await vi.waitFor(() => expect(second.sent).toHaveLength(1));
        expect(second.sent[0]).toEqual(first.sent[1]);
        expect(resets).toEqual([query.requestId]);
        second.serviceAccountReport = "analytics";
        second.receive(resultEnd(query.requestId));
        await expect(query.completion).resolves.toMatchObject({
          kind: "result-end",
          serviceAccount: "analytics",
        });

        second.drop();
        await vi.waitFor(() =>
          expect(session.serverInfo?.nodeId).toBe("node-2"),
        );
        const next = await session.query("select 2");
        await vi.waitFor(() => expect(third.sent).toHaveLength(1));
        expect(third.sent[0]).toEqual(
          naming(next.requestId, "select 2", "analytics"),
        );
        third.serviceAccountReport = "analytics";
        third.receive(resultEnd(next.requestId));
        await next.completion;
        expect(session.serviceAccount).toBe("analytics");
        await session.close();
      });

      it("sends a query as the account it names, and replays it as that one", async () => {
        // A reconnecting session encodes the request again for each connection
        // it sends it on: each time as the account the query named, whatever
        // the session runs as, then or since.
        const { session, connections } = await failoverSession(
          [FLAGS, FLAGS],
          undefined,
          [v3, v3],
        );
        const [first, second] = connections as VersionedFakeConnection[];
        session.setServiceAccount("analytics");
        const query = await session.query("select 1", {
          serviceAccount: "reporting",
        });
        const named = naming(query.requestId, "select 1", "reporting");
        expect(first.sent).toEqual([named]);
        session.setServiceAccount("writer");

        first.drop();
        await vi.waitFor(() => expect(second.sent).toEqual([named]));
        second.serviceAccountReport = "reporting";
        second.receive(resultEnd(query.requestId));
        await expect(query.completion).resolves.toMatchObject({
          serviceAccount: "reporting",
        });
        expect(session.serviceAccount).toBe("writer");
        await session.close();
      });

      describe("set during an outage", () => {
        /**
         * A session that names `before`, or the user, on a version 3 endpoint
         * that drop() takes away. The replacement, of `version`, connects once
         * connect() is called.
         */
        async function outage(version: number, before: string | null = null) {
          let connect!: () => void;
          const { session, connections, opened } = await failoverSession(
            [FLAGS, FLAGS],
            undefined,
            [v3, version],
            undefined,
            new Promise<void>((resolve) => {
              connect = resolve;
            }),
          );
          const [first, second] = connections as VersionedFakeConnection[];
          session.setServiceAccount(before);
          /** Lets a query start, and a reconnect begin. */
          const settle = () =>
            new Promise<void>((resolve) => setTimeout(resolve, 0));
          const drop = async () => {
            first.drop();
            await settle();
            expect(opened()).toBe(2);
          };
          return { session, first, second, connect, settle, drop };
        }

        it.each([
          ["a service account", null, "svc", "svc"],
          ["the user", "svc", null, ""],
        ] as const)(
          "runs a query that waits for the reconnect as %s",
          async (_kind, before, set, named) => {
            // query() is still pending and nothing has been sent, as when a
            // query waits for an earlier one to drain, so it runs as the
            // account set last. It used to run as the one the session had
            // when query() was called, while the session read the new one.
            const { session, second, connect, settle, drop } = await outage(
              v3,
              before,
            );
            await drop();
            const sql = "insert into t values (1)";
            const starting = session.query(sql);
            await settle();
            session.setServiceAccount(set);
            connect();
            const query = await starting;
            expect(second.sent).toEqual([naming(query.requestId, sql, named)]);
            second.serviceAccountReport = named;
            second.receive(resultEnd(query.requestId));
            await expect(query.completion).resolves.toMatchObject({
              serviceAccount: named,
            });
            expect(session.serviceAccount).toBe(set);
            await session.close();
          },
        );

        it("takes the report of a query that ran as the account set while it waited", async () => {
          // The query names the newest choice, so nothing is newer than its
          // report: the server refuses the account, and the session runs as
          // the user.
          const { session, second, connect, settle, drop } = await outage(v3);
          await drop();
          const starting = session.query("select 1");
          await settle();
          session.setServiceAccount("svc");
          connect();
          const query = await starting;
          expect(second.sent).toEqual([
            naming(query.requestId, "select 1", "svc"),
          ]);
          second.receive(
            ending(QWP_EGRESS_MESSAGE.QUERY_ERROR, query.requestId),
          );
          await expect(query.completion).rejects.toBeInstanceOf(
            QwpEgressQueryError,
          );
          expect(session.serviceAccount).toBeNull();
          await session.close();
        });

        it("leaves a waiting query the account its options name", async () => {
          const { session, second, connect, settle, drop } = await outage(v3);
          await drop();
          const starting = session.query("select 1", {
            serviceAccount: "reporting",
          });
          await settle();
          session.setServiceAccount("svc");
          connect();
          const query = await starting;
          expect(second.sent).toEqual([
            naming(query.requestId, "select 1", "reporting"),
          ]);
          second.serviceAccountReport = "reporting";
          second.receive(resultEnd(query.requestId));
          await query.completion;
          expect(session.serviceAccount).toBe("svc");
          await session.close();
        });

        it("keeps its account when a query that names another never left", async () => {
          // Its timeout ended it while the reconnect held its request, so no
          // server ran anything as the account it names.
          const { session, second, connect, drop } = await outage(
            v3,
            "analytics",
          );
          await drop();
          await expect(
            session.query("select 1", {
              serviceAccount: "reporting",
              timeoutMs: 20,
            }),
          ).rejects.toBeInstanceOf(QwpEgressQueryTimeoutError);
          connect();
          const next = await session.query("select 2");
          await vi.waitFor(() =>
            expect(second.sent).toEqual([
              naming(next.requestId, "select 2", "analytics"),
            ]),
          );
          expect(session.serviceAccount).toBe("analytics");
          await session.close();
        });

        it("replays a query already sent as the account it was sent as", async () => {
          // The server may have run it as that account before the connection
          // was lost, so its replay does not take another.
          const { session, first, second, connect, drop } = await outage(
            v3,
            "analytics",
          );
          const query = await session.query("select 1");
          const sent = naming(query.requestId, "select 1", "analytics");
          expect(first.sent).toEqual([sent]);
          await drop();
          session.setServiceAccount("writer");
          connect();
          await vi.waitFor(() => expect(second.sent).toEqual([sent]));
          second.serviceAccountReport = "analytics";
          second.receive(resultEnd(query.requestId));
          await query.completion;
          expect(session.serviceAccount).toBe("writer");
          await session.close();
        });

        it("sends a waiting query to an endpoint that cannot name the account given up", async () => {
          const { session, second, connect, settle, drop } = await outage(
            QWP_VERSION,
            "svc",
          );
          await drop();
          const starting = session.query("select 1");
          await settle();
          session.setServiceAccount(null);
          connect();
          const query = await starting;
          expect(second.sent).toEqual([
            encodeQwpQueryRequest({
              requestId: query.requestId,
              sql: "select 1",
            }),
          ]);
          second.receive(resultEnd(query.requestId));
          await expect(query.completion).resolves.toMatchObject({
            kind: "result-end",
          });
          await session.close();
        });

        it("does not take the account set for the one its connection opened as", async () => {
          // A version 1 endpoint is sent a query without a name when it runs
          // as the account the session only read from its connection. The
          // account set since is a choice, which such an endpoint cannot be
          // held to: it would run the query as the cookie's.
          const { session, first, second, connect, settle, drop } =
            await outage(QWP_VERSION);
          first.serviceAccountReport = "cookie";
          const opening = await session.query("select 1");
          first.receive(resultEnd(opening.requestId));
          await opening.completion;
          expect(session.serviceAccount).toBe("cookie");
          await drop();
          const starting = session.query("select 2");
          await settle();
          session.setServiceAccount("svc");
          connect();
          const query = await starting;
          await expect(query.completion).rejects.toMatchObject({
            name: "QwpEgressServiceAccountUnsupportedError",
            serviceAccount: "svc",
          });
          expect(second.sent).toEqual([]);
          await session.close();
        });

        it("withdraws a waiting query from an endpoint that cannot name the account set", async () => {
          // The replacement is checked once it connects, and the request
          // leaves a few turns later. Whenever the account is set in between,
          // the query is withdrawn or has left as the user already: encoding
          // it for an endpoint that cannot name its account would fail the
          // whole session.
          let withdrawn = 0;
          let sent = 0;
          for (let turns = 0; turns < 60; turns++) {
            const { session, second, connect, settle, drop } =
              await outage(QWP_VERSION);
            await drop();
            const starting = session.query("select 1");
            await settle();
            connect();
            for (let turn = 0; turn < turns; turn++) await Promise.resolve();
            session.setServiceAccount("svc");
            const query = await starting;
            const outcome = query.completion.catch((caught: unknown) => caught);
            if (second.sent.length === 0) {
              withdrawn++;
              await expect(outcome).resolves.toBeInstanceOf(
                QwpEgressServiceAccountUnsupportedError,
              );
            } else {
              sent++;
              expect(second.sent).toEqual([
                encodeQwpQueryRequest({
                  requestId: query.requestId,
                  sql: "select 1",
                }),
              ]);
              second.receive(resultEnd(query.requestId));
              await expect(outcome).resolves.toMatchObject({
                kind: "result-end",
              });
            }

            // Either way the session goes on.
            session.setServiceAccount(null);
            const next = await session.query("select 2");
            second.receive(resultEnd(next.requestId));
            await expect(next.completion).resolves.toMatchObject({
              kind: "result-end",
            });
            await session.close();
          }
          // The sweep covers both sides of the turn the request leaves in.
          expect(withdrawn).toBeGreaterThan(0);
          expect(sent).toBeGreaterThan(0);
        });
      });

      describe("of a query whose connection ends before the server reports it", () => {
        // A query cancelled while it runs counts like one that succeeded, so
        // the session goes on as the account its options named. The server
        // reports that account with the query's last frame, which never comes
        // once the connection is lost, or replaced for not draining the query.
        // The session used to keep the account it had then: how soon the
        // server ended the query decided whose rights the next statement had.
        const SQL = "insert into t values (1)";

        it.each([
          ["leaving its iteration", "not drained", "reporting", null],
          ["leaving its iteration", "not drained", null, "analytics"],
          ["leaving its iteration", "lost", "reporting", null],
          ["leaving its iteration", "lost", null, "analytics"],
          ["its timeout", "not drained", "reporting", null],
          ["its timeout", "not drained", null, "analytics"],
          ["its timeout", "lost", "reporting", null],
          ["its timeout", "lost", null, "analytics"],
          // A lost query ended with cancel() is replayed with its CANCEL.
          ["cancel()", "not drained", "reporting", null],
          ["cancel()", "not drained", null, "analytics"],
        ] as const)(
          "takes it after %s, connection %s, option %s",
          async (how, connectionEnd, option, before) => {
            vi.useFakeTimers();
            try {
              const { session, connections } = await failoverSession(
                [FLAGS, FLAGS],
                undefined,
                [v3, v3],
              );
              const [first, second] = connections as VersionedFakeConnection[];
              session.setServiceAccount(before);
              const query = await session.query("select * from x", {
                serviceAccount: option,
                ...(how === "its timeout" ? { timeoutMs: 25 } : {}),
              });
              const outcome = query.completion.catch(
                (caught: unknown) => caught,
              );
              if (how === "its timeout") {
                await vi.advanceTimersByTimeAsync(25);
              } else if (how === "cancel()") {
                await query.cancel();
              } else {
                await query[Symbol.asyncIterator]().return!();
              }
              if (connectionEnd === "lost") first.drop();
              // The grace period of a timeout, then the drain bound.
              else await vi.advanceTimersByTimeAsync(10_000);
              await expect(outcome).resolves.toBeInstanceOf(Error);

              const next = await session.query(SQL);
              expect(second.sent).toEqual([
                naming(next.requestId, SQL, option ?? ""),
              ]);
              expect(session.serviceAccount).toBe(option);
              await session.close();
            } finally {
              vi.useRealTimers();
            }
          },
        );

        it.each([
          ["not drained", "reporting", null],
          ["not drained", null, "analytics"],
          ["lost", "reporting", null],
          ["lost", null, "analytics"],
        ] as const)(
          "takes it after a queryViews() callback threw, connection %s, option %s",
          async (connectionEnd, option, before) => {
            // The callback's error cancels the query, as leaving iteration does.
            vi.useFakeTimers();
            try {
              const { session, connections } = await failoverSession(
                [FLAGS, FLAGS],
                undefined,
                [v3, v3],
              );
              const [first, second] = connections as VersionedFakeConnection[];
              session.setServiceAccount(before);
              const thrown = new Error("consumer failed");
              const query = await session.queryViews(
                "select * from x",
                () => {
                  throw thrown;
                },
                { serviceAccount: option },
              );
              first.receive(emptyResultBatch(query.requestId));
              await expect(query.completion).rejects.toBe(thrown);
              if (connectionEnd === "lost") first.drop();
              else await vi.advanceTimersByTimeAsync(5_000); // the drain bound

              const next = await session.query(SQL);
              expect(second.sent).toEqual([
                naming(next.requestId, SQL, option ?? ""),
              ]);
              expect(session.serviceAccount).toBe(option);
              await session.close();
            } finally {
              vi.useRealTimers();
            }
          },
        );

        /** Runs a query whose report tells the session the cookie's account. */
        async function readFromConnection(
          session: Awaited<ReturnType<typeof connectQwpEgressSession>>,
          connection: VersionedFakeConnection,
        ) {
          connection.serviceAccountReport = "cookie";
          const opening = await session.query("select 1");
          connection.receive(resultEnd(opening.requestId));
          await opening.completion;
          expect(session.serviceAccount).toBe("cookie");
        }

        it("takes it from a cancelled query that the replacement cannot run", async () => {
          // The cancellation is the outcome, not the endpoint, so the query
          // counts like any other cancelled one. Its account is a choice, which
          // the endpoint cannot be held to: unlike the cookie's before it, it
          // is refused there rather than sent without a name.
          const { session, connections } = await failoverSession(
            [FLAGS, FLAGS],
            undefined,
            [v3, QWP_VERSION],
          );
          const [first, second] = connections as VersionedFakeConnection[];
          await readFromConnection(session, first);
          const query = await session.query("select * from x", {
            serviceAccount: "reporting",
          });
          await query.cancel();
          first.drop();
          await expect(query.completion).rejects.toMatchObject({
            name: "QwpEgressQueryError",
            status: QWP_STATUS.CANCELLED,
          });
          expect(session.serviceAccount).toBe("reporting");
          await expect(session.query(SQL)).rejects.toBeInstanceOf(
            QwpEgressServiceAccountUnsupportedError,
          );
          expect(second.sent).toEqual([]);
          await session.close();
        });

        it("leaves the session's own alone when the query fails on the replacement", async () => {
          // Nobody cancelled the query: it fails, as the replacement cannot run
          // it as the account it names, and a failed query changes no account.
          const { session, connections } = await failoverSession(
            [FLAGS, FLAGS],
            undefined,
            [v3, QWP_VERSION],
          );
          const [first, second] = connections as VersionedFakeConnection[];
          const query = await session.query("select * from x", {
            serviceAccount: "reporting",
          });
          first.drop();
          await expect(query.completion).rejects.toBeInstanceOf(
            QwpEgressServiceAccountUnsupportedError,
          );
          expect(session.serviceAccount).toBeNull();
          const next = await session.query(SQL);
          await vi.waitFor(() =>
            expect(second.sent).toEqual([
              encodeQwpQueryRequest({ requestId: next.requestId, sql: SQL }),
            ]),
          );
          await session.close();
        });

        it("does not let a refusal read late undo it", async () => {
          const { session, connections } = await failoverSession(
            [FLAGS, FLAGS],
            undefined,
            [v3, v3],
          );
          const [first, second] = connections as VersionedFakeConnection[];
          session.setServiceAccount("analytics");
          const refused = await session.query("select 1");
          first.receive(
            ending(QWP_EGRESS_MESSAGE.QUERY_ERROR, refused.requestId),
          );
          await vi.waitFor(() => expect(refused.isDone()).toBe(true));
          const query = await session.query("select * from x", {
            serviceAccount: "reporting",
          });
          await query[Symbol.asyncIterator]().return!();
          first.drop();
          await vi.waitFor(() =>
            expect(session.serviceAccount).toBe("reporting"),
          );
          await expect(refused.completion).rejects.toBeInstanceOf(
            QwpEgressQueryError,
          );
          const next = await session.query(SQL);
          await vi.waitFor(() =>
            expect(second.sent).toEqual([
              naming(next.requestId, SQL, "reporting"),
            ]),
          );
          expect(session.serviceAccount).toBe("reporting");
          await session.close();
        });

        it("keeps the account set since", async () => {
          const { session, connections } = await failoverSession(
            [FLAGS, FLAGS],
            undefined,
            [v3, v3],
          );
          const [first, second] = connections as VersionedFakeConnection[];
          const query = await session.query("select * from x", {
            serviceAccount: "reporting",
          });
          session.setServiceAccount("writer");
          await query[Symbol.asyncIterator]().return!();
          first.drop();
          const next = await session.query(SQL);
          await vi.waitFor(() =>
            expect(second.sent).toEqual([
              naming(next.requestId, SQL, "writer"),
            ]),
          );
          expect(session.serviceAccount).toBe("writer");
          await session.close();
        });

        it("leaves the session's own alone when the query's options name none", async () => {
          // The session only read its account from the connection, so a version
          // 1 endpoint is sent its queries without a name. Taken as if the
          // options had chosen it, the account would be refused there.
          const { session, connections } = await failoverSession(
            [FLAGS, FLAGS],
            undefined,
            [v3, QWP_VERSION],
          );
          const [first, second] = connections as VersionedFakeConnection[];
          await readFromConnection(session, first);
          const query = await session.query("select * from x");
          await query[Symbol.asyncIterator]().return!();
          first.drop();
          const next = await session.query(SQL);
          await vi.waitFor(() =>
            expect(second.sent).toEqual([
              encodeQwpQueryRequest({ requestId: next.requestId, sql: SQL }),
            ]),
          );
          expect(session.serviceAccount).toBe("cookie");
          await session.close();
        });

        it("keeps the session's own when the endpoint reports none anyway", async () => {
          // A version 1 endpoint reads and reports no account, so there a query
          // changes the session's however it ends.
          const { session, connections } = await failoverSession(
            [FLAGS, FLAGS],
            undefined,
            [QWP_VERSION, v3],
          );
          const [first, second] = connections as VersionedFakeConnection[];
          session.setServiceAccount("analytics");
          const query = await session.query("select * from x", {
            serviceAccount: null,
          });
          await query[Symbol.asyncIterator]().return!();
          first.drop();
          await vi.waitFor(() => expect(session.serverInfo?.version).toBe(v3));
          const next = await session.query(SQL);
          await vi.waitFor(() =>
            expect(second.sent).toEqual([
              naming(next.requestId, SQL, "analytics"),
            ]),
          );
          expect(session.serviceAccount).toBe("analytics");
          await session.close();
        });
      });

      it("keeps its account when a query that named another had failed before its connection was lost", async () => {
        // The error has arrived, but waits behind more batches than the session
        // decodes ahead of the consumer, who leaves once the connection is lost.
        // It still decides: the query failed, so it changes no account. Taken
        // for a query the server never ended, which counts like one that
        // succeeded, it would run the next statement as the account it named.
        const { session, connections, opened } = await failoverSession(
          [FLAGS, FLAGS],
          undefined,
          [v3, v3],
        );
        const [first, second] = connections as VersionedFakeConnection[];
        session.setServiceAccount("analytics");
        const query = await session.query("select * from x", {
          serviceAccount: "reporting",
        });
        const batches = QWP_DEFAULT_EGRESS_BUFFER_POOL_SIZE + 1;
        for (let sequence = 0; sequence < batches; sequence++) {
          first.receive(emptyResultBatch(query.requestId, sequence));
        }
        first.serviceAccountReport = "reporting";
        first.receive(ending(QWP_EGRESS_MESSAGE.QUERY_ERROR, query.requestId));
        first.drop();
        await vi.waitFor(() => expect(opened()).toBe(2));
        expect(query.isDone()).toBe(false);
        await query[Symbol.asyncIterator]().return!();

        const sql = "insert into t values (1)";
        const next = await session.query(sql);
        await vi.waitFor(() =>
          expect(second.sent).toEqual([
            naming(next.requestId, sql, "analytics"),
          ]),
        );
        expect(session.serviceAccount).toBe("analytics");
        await session.close();
      });

      it("replays a query as the account its connections open as on an endpoint that cannot name it", async () => {
        // A browser's sessionBootstrap cookie opens every connection as its
        // service account, which a version 3 endpoint reports. A version 1
        // endpoint runs a query as that account too, without the name, so
        // the session must not refuse it there.
        const resets: bigint[] = [];
        const { session, connections } = await failoverSession(
          [FLAGS, FLAGS],
          (requestId) => resets.push(requestId),
          [v3, QWP_VERSION],
          "svc",
        );
        const [first, second] = connections as VersionedFakeConnection[];
        first.serviceAccountReport = "svc";
        const opening = await session.query("select 1");
        expect(first.sent[0]).toEqual(
          naming(opening.requestId, "select 1", ""),
        );
        first.receive(resultEnd(opening.requestId));
        await opening.completion;
        expect(session.serviceAccount).toBe("svc");

        // The application chooses it, too. An account the session only read from
        // its connection goes to such an endpoint without a name whatever its
        // connections open as, so it would not show that this one does.
        session.setServiceAccount("svc");
        const query = await session.query("select 2");
        expect(first.sent[1]).toEqual(
          naming(query.requestId, "select 2", "svc"),
        );
        first.drop();
        await vi.waitFor(() => expect(second.sent).toHaveLength(1));
        expect(second.sent[0]).toEqual(
          encodeQwpQueryRequest({
            requestId: query.requestId,
            sql: "select 2",
          }),
        );
        expect(resets).toEqual([query.requestId]);
        second.receive(resultEnd(query.requestId));
        await expect(query.completion).resolves.toMatchObject({
          kind: "result-end",
        });

        const next = await session.query("select 3");
        await vi.waitFor(() => expect(second.sent).toHaveLength(2));
        expect(second.sent[1]).toEqual(
          encodeQwpQueryRequest({ requestId: next.requestId, sql: "select 3" }),
        );
        second.receive(resultEnd(next.requestId));
        await next.completion;
        expect(session.serviceAccount).toBe("svc");

        // Any other account still needs an endpoint that can name it.
        await expect(
          session.query("select 4", { serviceAccount: "analytics" }),
        ).rejects.toBeInstanceOf(QwpEgressServiceAccountUnsupportedError);
        expect(second.sent).toHaveLength(2);
        await session.close();
      });

      /** The last frame of a statement, EXEC_DONE, or of a failed query. */
      function ending(kind: number, requestId: bigint): Uint8Array {
        const payload = new QwpByteWriter()
          .writeUint8(kind)
          .writeBigUint64(requestId);
        if (kind === QWP_EGRESS_MESSAGE.QUERY_ERROR) {
          payload.writeUint8(QWP_STATUS.PARSE_ERROR).writeUint16(0);
        } else {
          payload.writeUint8(0); // op type, or the final sequence
          writeQwpVarint(payload, 0); // rows affected, or the total rows
        }
        return encodeQwpFrame(payload.toUint8Array());
      }

      it.each([
        ["a result", "select 1", QWP_EGRESS_MESSAGE.RESULT_END, undefined],
        [
          "a statement",
          "insert into t values (1)",
          QWP_EGRESS_MESSAGE.EXEC_DONE,
          undefined,
        ],
        [
          "a failed query",
          "select nosuch",
          QWP_EGRESS_MESSAGE.QUERY_ERROR,
          undefined,
        ],
        // No ASSUME SERVICE ACCOUNT ends with a result, whatever its SQL holds.
        [
          "a result whose SQL holds the word ASSUME",
          "select 'assume' /* ASSUME service account other */",
          QWP_EGRESS_MESSAGE.RESULT_END,
          undefined,
        ],
        // Null asks for the account the connection opened as, so it chooses none.
        [
          "a result of a query whose option is null",
          "select 1",
          QWP_EGRESS_MESSAGE.RESULT_END,
          null,
        ],
      ] as const)(
        "replays a query as an account it only read from %s on an endpoint that cannot name it",
        async (_kind, sql, kind, serviceAccount) => {
          // The cookie of an application's own bootstrapQwpBrowserSession()
          // call opens every connection as its service account, which the
          // session learns from the report of its first query alone. The
          // application chose no account for the session, and a version 1
          // endpoint runs its queries as the cookie's, as it did before the
          // session knew it.
          const resets: bigint[] = [];
          const { session, connections } = await failoverSession(
            [FLAGS, FLAGS],
            (requestId) => resets.push(requestId),
            [v3, QWP_VERSION],
          );
          const [first, second] = connections as VersionedFakeConnection[];
          first.serviceAccountReport = "svc";
          const opening = await session.query(sql, { serviceAccount });
          first.receive(ending(kind, opening.requestId));
          await opening.completion.catch(() => undefined);
          expect(session.serviceAccount).toBe("svc");
          // A version 3 endpoint is sent the name, which it checks, and the
          // account stays the connection's own.
          const named = await session.query("select 2");
          expect(first.sent[1]).toEqual(
            naming(named.requestId, "select 2", "svc"),
          );
          first.receive(resultEnd(named.requestId));
          await named.completion;
          // So it does after a query that fails as that account, which nothing
          // refused.
          const failing = await session.query("select nosuch");
          first.receive(
            ending(QWP_EGRESS_MESSAGE.QUERY_ERROR, failing.requestId),
          );
          await expect(failing.completion).rejects.toBeInstanceOf(
            QwpEgressQueryError,
          );
          expect(session.serviceAccount).toBe("svc");

          const query = await session.query("select 3");
          first.drop();
          await vi.waitFor(() => expect(second.sent).toHaveLength(1));
          expect(second.sent[0]).toEqual(
            encodeQwpQueryRequest({
              requestId: query.requestId,
              sql: "select 3",
            }),
          );
          expect(resets).toEqual([query.requestId]);
          second.receive(resultEnd(query.requestId));
          await expect(query.completion).resolves.toMatchObject({
            kind: "result-end",
          });

          const next = await session.query("select 4");
          await vi.waitFor(() => expect(second.sent).toHaveLength(2));
          expect(second.sent[1]).toEqual(
            encodeQwpQueryRequest({
              requestId: next.requestId,
              sql: "select 4",
            }),
          );
          second.receive(resultEnd(next.requestId));
          await next.completion;
          expect(session.serviceAccount).toBe("svc");

          // Naming it is a choice, which such an endpoint cannot be held to.
          await expect(
            session.query("select 5", { serviceAccount: "svc" }),
          ).rejects.toBeInstanceOf(QwpEgressServiceAccountUnsupportedError);
          session.setServiceAccount("svc");
          await expect(session.query("select 6")).rejects.toBeInstanceOf(
            QwpEgressServiceAccountUnsupportedError,
          );
          expect(second.sent).toHaveLength(2);
          await session.close();
        },
      );

      it.each([
        ["assumed in SQL", "ASSUME service account svc", undefined],
        [
          "assumed in SQL behind a comment",
          "/* nightly job */ assume service account svc",
          undefined,
        ],
        ["named by a query", "select 1", "svc"],
      ] as const)(
        "refuses an account %s on an endpoint that cannot name it",
        async (_choice, sql, serviceAccount) => {
          // The report reads the same as that of an account the connection
          // opened as, but the replacement opens as the user.
          const { session, connections } = await failoverSession(
            [FLAGS, FLAGS],
            undefined,
            [v3, QWP_VERSION],
          );
          const [first, second] = connections as VersionedFakeConnection[];
          first.serviceAccountReport = "svc";
          const choosing = await session.query(sql, { serviceAccount });
          first.receive(
            ending(QWP_EGRESS_MESSAGE.EXEC_DONE, choosing.requestId),
          );
          await choosing.completion;
          expect(session.serviceAccount).toBe("svc");
          // Reports of the same account do not make it the connection's.
          const same = await session.query("select 2");
          first.receive(resultEnd(same.requestId));
          await same.completion;

          const query = await session.query("select 3");
          first.drop();
          await expect(query.completion).rejects.toBeInstanceOf(
            QwpEgressServiceAccountUnsupportedError,
          );
          await expect(session.query("select 4")).rejects.toBeInstanceOf(
            QwpEgressServiceAccountUnsupportedError,
          );
          expect(second.sent).toEqual([]);
          await session.close();
        },
      );

      it("refuses an account assumed in place of the one its connection opened as", async () => {
        const { session, connections } = await failoverSession(
          [FLAGS, FLAGS],
          undefined,
          [v3, QWP_VERSION],
        );
        const [first, second] = connections as VersionedFakeConnection[];
        first.serviceAccountReport = "svc";
        const opening = await session.query("select 1");
        first.receive(resultEnd(opening.requestId));
        await opening.completion;
        first.serviceAccountReport = "analytics";
        const assume = await session.query("assume service account analytics");
        first.receive(ending(QWP_EGRESS_MESSAGE.EXEC_DONE, assume.requestId));
        await assume.completion;
        expect(session.serviceAccount).toBe("analytics");

        const query = await session.query("select 2");
        first.drop();
        await expect(query.completion).rejects.toMatchObject({
          name: "QwpEgressServiceAccountUnsupportedError",
          serviceAccount: "analytics",
        });
        expect(second.sent).toEqual([]);
        await session.close();
      });

      it.each([
        ["a version 1 endpoint", [FLAGS, FLAGS], [v3, QWP_VERSION]],
        ["an endpoint without QUERY_FLAGS", [FLAGS, 0], [v3, v3]],
      ] as const)(
        "fails a query that runs as a service account rather than replay it on %s",
        async (_endpoint, capabilities, versions) => {
          // The replacement would run the query as the user.
          const resets: bigint[] = [];
          const {
            session,
            connections: [first, second],
          } = await failoverSession(
            [...capabilities],
            (requestId) => resets.push(requestId),
            [...versions],
          );
          session.setServiceAccount("analytics");
          const query = await session.query("select 1");
          expect(first.sent).toEqual([
            naming(query.requestId, "select 1", "analytics"),
          ]);

          first.drop();
          const error = await query.completion.catch(
            (caught: unknown) => caught,
          );
          expect(error).toBeInstanceOf(QwpEgressServiceAccountUnsupportedError);
          expect(error).toMatchObject({
            requestId: query.requestId,
            serviceAccount: "analytics",
          });
          expect(resets).toEqual([]);

          // The session keeps its account, so it runs no query there until
          // it runs as the user.
          expect(session.serviceAccount).toBe("analytics");
          await expect(session.query("select 2")).rejects.toBeInstanceOf(
            QwpEgressServiceAccountUnsupportedError,
          );
          session.setServiceAccount(null);
          const next = await session.query("select 3");
          await vi.waitFor(() => expect(second.sent).toHaveLength(1));
          expect(second.sent).toEqual([
            encodeQwpQueryRequest({
              requestId: next.requestId,
              sql: "select 3",
            }),
          ]);
          second.receive(resultEnd(next.requestId));
          await next.completion;
          await session.close();
        },
      );
    });

    describe("variables", () => {
      const v3 = QWP_EGRESS_MAX_VERSION;
      const FLAGS = QWP_EGRESS_CAPABILITY.QUERY_FLAGS;
      const VARIABLES = "@lo := 10";

      /** The request of a query that declares VARIABLES, as the user. */
      function declaring(requestId: bigint, sql: string): Uint8Array {
        return encodeQwpQueryRequest({
          requestId,
          sql,
          queryFlags: QWP_QUERY_FLAG_SERVICE_ACCOUNT | QWP_QUERY_FLAG_VARIABLES,
          serviceAccount: "",
          variables: VARIABLES,
        });
      }

      it("replays the variables on the endpoint it fails over to", async () => {
        const resets: bigint[] = [];
        const { session, connections } = await failoverSession(
          [FLAGS, FLAGS],
          (requestId) => resets.push(requestId),
          [v3, v3],
        );
        const [first, second] = connections as VersionedFakeConnection[];
        const query = await session.query("select @lo", {
          variables: VARIABLES,
        });
        expect(first.sent[0]).toEqual(declaring(query.requestId, "select @lo"));
        first.drop();
        await vi.waitFor(() => expect(second.sent).toHaveLength(1));
        expect(second.sent[0]).toEqual(first.sent[0]);
        expect(resets).toEqual([query.requestId]);
        second.serviceAccountReport = "";
        second.receive(resultEnd(query.requestId));
        await expect(query.completion).resolves.toMatchObject({
          kind: "result-end",
        });
        await session.close();
      });

      it.each([
        ["a version 1 endpoint", [FLAGS, FLAGS], [v3, QWP_VERSION]],
        ["an endpoint without QUERY_FLAGS", [FLAGS, 0], [v3, v3]],
      ] as const)(
        "fails a query that declares variables rather than replay it on %s",
        async (_endpoint, capabilities, versions) => {
          // The replacement would run the query without them.
          const resets: bigint[] = [];
          const {
            session,
            connections: [first, second],
          } = await failoverSession(
            [...capabilities],
            (requestId) => resets.push(requestId),
            [...versions],
          );
          const query = await session.query("select @lo", {
            variables: VARIABLES,
          });
          expect(first.sent).toEqual([
            declaring(query.requestId, "select @lo"),
          ]);

          first.drop();
          const error = await query.completion.catch(
            (caught: unknown) => caught,
          );
          expect(error).toBeInstanceOf(QwpEgressVariablesUnsupportedError);
          expect(error).toMatchObject({ requestId: query.requestId });
          expect(resets).toEqual([]);

          // A query that declares none runs there.
          const next = await session.query("select 1");
          await vi.waitFor(() => expect(second.sent).toHaveLength(1));
          expect(second.sent).toEqual([
            encodeQwpQueryRequest({
              requestId: next.requestId,
              sql: "select 1",
            }),
          ]);
          second.receive(resultEnd(next.requestId));
          await next.completion;
          await session.close();
        },
      );
    });
  });

  it("discards queued batches, invokes reset, and replays an opted-in query", async () => {
    const first = new FakeConnection("primary");
    const second = new FakeConnection("secondary");
    const connections = [first, second];
    const resets: bigint[] = [];
    const session = await connectQwpEgressSession(
      async () => {
        const connection = connections.shift();
        if (!connection) throw new Error("no connection available");
        queueMicrotask(() =>
          connection.receive(
            serverInfo(connection.endpoint === "primary" ? "one" : "two"),
          ),
        );
        return connection;
      },
      {
        reconnect: {
          failoverMaxAttempts: 1,
          failoverBackoffInitialMs: 0,
          failoverBackoffMaxMs: 0,
        },
        bufferPoolSize: 1,
        onFailoverReset: (event) => void resets.push(event.requestId),
      },
    );
    const query = await session.query("select * from x");
    expect(first.sent).toHaveLength(1);

    // Leave this batch queued; reconnect must discard it before replay.
    first.receive(emptyResultBatch());
    const iterator = query[Symbol.asyncIterator]();
    await expect(iterator.next()).resolves.toMatchObject({ done: false });
    // Queue another stale prefix batch to exercise queue clearing.
    first.receive(emptyResultBatch(0n, 1));
    // Fill the decoded pool, then block the receive loop on one more stale
    // batch. Reset must wake the waiter without publishing either batch.
    first.receive(emptyResultBatch(0n, 2));
    await Promise.resolve();
    await Promise.resolve();
    first.drop();

    await vi.waitFor(() => expect(resets).toEqual([0n]));
    await vi.waitFor(() => expect(second.sent).toEqual(first.sent));
    second.receive(emptyResultBatch());
    // One replayed batch, so the terminal ends at batch sequence 0.
    second.receive(resultEnd(0n, 0n, 0n));

    await expect(iterator.next()).resolves.toMatchObject({ done: false });
    await expect(iterator.next()).resolves.toEqual({
      value: undefined,
      done: true,
    });
    await expect(query.completion).resolves.toMatchObject({
      kind: "result-end",
    });
    await session.close();
  });

  it("reconstructs successful manual credit grants in a replayed request", async () => {
    // Replay restarts the request from row zero. Manual credit is application
    // intent rather than consumption-driven replenishment, so dropping grants
    // that succeeded before failover can leave an autoCredit:false query with
    // no remaining window and no result from which the caller can grant more.
    // Reconstruct it in the replayed QUERY_REQUEST without retaining CREDIT
    // frames or replaying automatic replenishment.
    const first = new FakeConnection("primary");
    const second = new FakeConnection("secondary");
    const connections = [first, second];
    const session = await connectQwpEgressSession(
      async () => {
        const connection = connections.shift();
        if (!connection) throw new Error("no connection available");
        queueMicrotask(() =>
          connection.receive(
            serverInfo(connection.endpoint === "primary" ? "one" : "two"),
          ),
        );
        return connection;
      },
      {
        reconnect: {
          failoverMaxAttempts: 1,
          failoverBackoffInitialMs: 0,
          failoverBackoffMaxMs: 0,
        },
      },
    );
    const query = await session.query("select * from x", {
      initialCredit: 1,
      autoCredit: false,
    });
    const iterator = query[Symbol.asyncIterator]();

    // Grants against the live connection, the way a consuming reader produces
    // them one per batch.
    for (let grant = 0; grant < 25; grant++) await query.grantCredit(4096);
    const creditKind = QWP_EGRESS_MESSAGE.CREDIT;
    await vi.waitFor(() =>
      expect(first.sent.filter((frame) => frame[0] === creditKind).length).toBe(
        25,
      ),
    );

    first.drop();
    await vi.waitFor(() => expect(second.sent.length).toBeGreaterThan(0));

    // Exactly the request, with the successful manual grants folded into its
    // initial window and no retained CREDIT frame backlog.
    expect(second.sent[0]).toEqual(
      encodeQwpQueryRequest({
        requestId: 0n,
        sql: "select * from x",
        initialCredit: 1 + 25 * 4096,
      }),
    );
    expect(second.sent.filter((frame) => frame[0] === creditKind)).toEqual([]);

    second.receive(resultEnd(0n, 0n, 0n));
    await expect(iterator.next()).resolves.toEqual({
      value: undefined,
      done: true,
    });
    await session.close();
  });

  it("replays manual credit when its own send starts reconnect", async () => {
    const first = new FakeConnection("primary");
    const second = new FakeConnection("secondary");
    const connections = [first, second];
    first.onSend = async (payload) => {
      if (payload[0] === QWP_EGRESS_MESSAGE.CREDIT) {
        throw new Error("credit send failed");
      }
    };
    const session = await connectQwpEgressSession(
      async () => {
        const connection = connections.shift();
        if (!connection) throw new Error("no connection available");
        queueMicrotask(() =>
          connection.receive(serverInfo(connection.endpoint)),
        );
        return connection;
      },
      {
        reconnect: {
          failoverMaxAttempts: 1,
          failoverBackoffInitialMs: 0,
          failoverBackoffMaxMs: 0,
        },
      },
    );
    const query = await session.query("select * from x", {
      initialCredit: 1,
      autoCredit: false,
    });

    await query.grantCredit(4096);
    await vi.waitFor(() => expect(second.sent).toHaveLength(1));
    expect(second.sent[0]).toEqual(
      encodeQwpQueryRequest({
        requestId: query.requestId,
        sql: "select * from x",
        initialCredit: 4097,
      }),
    );
    expect(
      second.sent.filter((payload) => payload[0] === QWP_EGRESS_MESSAGE.CREDIT),
    ).toEqual([]);

    second.receive(resultEnd(query.requestId));
    await expect(query.completion).resolves.toMatchObject({
      kind: "result-end",
    });
    await session.close();
  });

  it("lets a view callback finish when its credit send starts reconnect", async () => {
    const first = new FakeConnection("primary");
    const second = new FakeConnection("secondary");
    const connections = [first, second];
    first.onSend = async (payload) => {
      if (payload[0] === QWP_EGRESS_MESSAGE.CREDIT) {
        throw new Error("credit send failed");
      }
    };
    const session = await connectQwpEgressSession(
      async () => {
        const connection = connections.shift();
        if (!connection) throw new Error("no connection available");
        queueMicrotask(() =>
          connection.receive(serverInfo(connection.endpoint)),
        );
        return connection;
      },
      {
        reconnect: {
          failoverMaxAttempts: 1,
          failoverBackoffInitialMs: 0,
          failoverBackoffMaxMs: 0,
          failoverMaxDurationMs: 500,
        },
      },
    );
    let callbackCalls = 0;
    const query = await session.queryViews(
      "select * from x",
      async (_batch, control) => {
        callbackCalls++;
        if (callbackCalls === 1) await control.grantCredit(4096);
      },
      { initialCredit: 1, autoCredit: false },
    );

    first.receive(emptyResultBatch(query.requestId));
    await vi.waitFor(() => expect(second.sent).toHaveLength(1));
    second.receive(emptyResultBatch(query.requestId));
    second.receive(resultEnd(query.requestId));
    await expect(query.completion).resolves.toMatchObject({
      kind: "result-end",
    });
    expect(callbackCalls).toBe(2);
    await session.close();
  });

  it("replays credit granted while a reconnect is already running", async () => {
    // The reconnect drains in-flight views before it encodes the replacement
    // request, and a view callback may grant credit while that reset waits for
    // it. Holding the grant until the reconnect finishes made the two wait on
    // each other: no request ever reached the healthy replacement and the
    // query died on the reconnect deadline instead of replaying.
    const first = new FakeConnection("primary");
    const second = new FakeConnection("secondary");
    const connections = [first, second];
    const session = await connectQwpEgressSession(
      async () => {
        const connection = connections.shift();
        if (!connection) throw new Error("no connection available");
        queueMicrotask(() =>
          connection.receive(serverInfo(connection.endpoint)),
        );
        return connection;
      },
      {
        reconnect: {
          failoverMaxAttempts: 2,
          failoverBackoffInitialMs: 0,
          failoverBackoffMaxMs: 0,
          failoverMaxDurationMs: 500,
        },
      },
    );
    let releaseCallback!: () => void;
    const callbackReleased = new Promise<void>((resolve) => {
      releaseCallback = resolve;
    });
    let enterCallback!: () => void;
    const callbackEntered = new Promise<void>((resolve) => {
      enterCallback = resolve;
    });
    let callbackCalls = 0;
    let granted = false;
    const query = await session.queryViews(
      "select * from x",
      async (_batch, control) => {
        callbackCalls++;
        if (callbackCalls !== 1) return;
        enterCallback();
        await callbackReleased;
        await control.grantCredit(4096);
        granted = true;
      },
      { initialCredit: 1, autoCredit: false },
    );

    first.receive(emptyResultBatch(query.requestId));
    await callbackEntered;
    // A transport failure unrelated to the grant, so the reconnect is already
    // running when the callback resumes.
    first.drop();
    await vi.waitFor(() => expect(connections).toHaveLength(0));
    releaseCallback();

    await vi.waitFor(() => expect(second.sent).toHaveLength(1));
    expect(granted).toBe(true);
    // The grant travels in the replayed request's initial window, exactly
    // once: a CREDIT frame as well would hand the server the same window
    // twice, and no grant at all would stall an autoCredit:false reader.
    expect(second.sent[0]).toEqual(
      encodeQwpQueryRequest({
        requestId: query.requestId,
        sql: "select * from x",
        initialCredit: 1 + 4096,
      }),
    );
    expect(
      second.sent.filter((payload) => payload[0] === QWP_EGRESS_MESSAGE.CREDIT),
    ).toEqual([]);

    second.receive(emptyResultBatch(query.requestId));
    second.receive(resultEnd(query.requestId));
    await expect(query.completion).resolves.toMatchObject({
      kind: "result-end",
    });
    await session.close();
  });

  it("recovers when a callback grants credit repeatedly and the first send fails", async () => {
    // A failed send hands recovery to a reconnect and releases its queue slot.
    // Every replayable grant accepted behind it must do the same: retaining
    // even one slot blocks the next grant while replay waits to drain the
    // callback that is awaiting that grant.
    const first = new FakeConnection("primary");
    const second = new FakeConnection("secondary");
    const connections = [first, second];
    let failedOnce = false;
    first.onSend = async (payload) => {
      if (payload[0] === QWP_EGRESS_MESSAGE.CREDIT && !failedOnce) {
        failedOnce = true;
        throw new Error("credit send failed");
      }
    };
    const session = await connectQwpEgressSession(
      async () => {
        const connection = connections.shift();
        if (!connection) throw new Error("no connection available");
        queueMicrotask(() =>
          connection.receive(serverInfo(connection.endpoint)),
        );
        return connection;
      },
      {
        reconnect: {
          failoverMaxAttempts: 2,
          failoverBackoffInitialMs: 0,
          failoverBackoffMaxMs: 0,
          failoverMaxDurationMs: 500,
        },
      },
    );
    let callbackCalls = 0;
    let grantsAccepted = 0;
    const query = await session.queryViews(
      "select * from x",
      async (_batch, control) => {
        callbackCalls++;
        if (callbackCalls !== 1) return;
        for (let grant = 0; grant < 3; grant++) {
          await control.grantCredit(4096);
          grantsAccepted++;
        }
      },
      { initialCredit: 1, autoCredit: false },
    );

    first.receive(emptyResultBatch(query.requestId));
    await vi.waitFor(() => expect(second.sent).toHaveLength(1));
    expect(grantsAccepted).toBe(3);
    // Every grant rides the replayed request's initial window.
    expect(second.sent[0]).toEqual(
      encodeQwpQueryRequest({
        requestId: query.requestId,
        sql: "select * from x",
        initialCredit: 1 + 4096 * 3,
      }),
    );

    second.receive(emptyResultBatch(query.requestId));
    second.receive(resultEnd(query.requestId));
    await expect(query.completion).resolves.toMatchObject({
      kind: "result-end",
    });
    await session.close();
  });

  it("carries a public credit grant once across a pending reconnect", async () => {
    // The grant is recorded in the replayable request before its frame is
    // sent. Sending the frame to the replacement as well handed the server
    // the same window twice: once in the replayed QUERY_REQUEST and again in
    // CREDIT, so an autoCredit:false reader lost the bound it had set.
    const first = new FakeConnection("primary");
    const second = new FakeConnection("secondary");
    let releaseFactory!: () => void;
    const factoryReleased = new Promise<void>((resolve) => {
      releaseFactory = resolve;
    });
    let connectCalls = 0;
    const session = await connectQwpEgressSession(
      async () => {
        const connection = connectCalls++ === 0 ? first : second;
        // Hold the reconnect open so the grant is issued while it runs.
        if (connection === second) await factoryReleased;
        queueMicrotask(() =>
          connection.receive(serverInfo(connection.endpoint)),
        );
        return connection;
      },
      {
        reconnect: {
          failoverMaxAttempts: 2,
          failoverBackoffInitialMs: 0,
          failoverBackoffMaxMs: 0,
          failoverMaxDurationMs: 2_000,
        },
      },
    );
    const query = await session.query("select * from x", {
      initialCredit: 1,
      autoCredit: false,
    });

    first.drop();
    await vi.waitFor(() => expect(connectCalls).toBe(2));
    // The public grant, not the view-callback control: it resolves as soon as
    // the reconnect owns it rather than waiting out the outage.
    await query.grantCredit(4096);
    releaseFactory();

    await vi.waitFor(() => expect(second.sent).toHaveLength(1));
    expect(second.sent[0]).toEqual(
      encodeQwpQueryRequest({
        requestId: query.requestId,
        sql: "select * from x",
        initialCredit: 1 + 4096,
      }),
    );

    second.receive(resultEnd(query.requestId));
    await expect(query.completion).resolves.toMatchObject({
      kind: "result-end",
    });
    expect(
      second.sent.filter((payload) => payload[0] === QWP_EGRESS_MESSAGE.CREDIT),
    ).toEqual([]);
    await session.close();
  });

  it("bounds close() while a reconnect waits for a view callback", async () => {
    // A reconnect parks on the session's terminal verdict, and only the
    // session settles it -- after the view callback returns. close() joined
    // that reconnect unbounded, so shutdown inherited an application
    // callback's latency with the sockets already gone, and a reconnect
    // deadline of zero removed the last ceiling on it.
    const first = new FakeConnection("primary");
    const second = new FakeConnection("secondary");
    const connections = [first, second];
    const session = await connectQwpEgressSession(
      async () => {
        const connection = connections.shift();
        if (!connection) throw new Error("no connection available");
        queueMicrotask(() =>
          connection.receive(serverInfo(connection.endpoint)),
        );
        return connection;
      },
      {
        cancelDrainTimeoutMs: 20,
        reconnect: {
          failoverMaxAttempts: 2,
          failoverBackoffInitialMs: 0,
          failoverBackoffMaxMs: 0,
          // Documented as disabling the deadline entirely.
          failoverMaxDurationMs: 0,
        },
      },
    );
    let releaseCallback!: () => void;
    const callbackReleased = new Promise<void>((resolve) => {
      releaseCallback = resolve;
    });
    let enterCallback!: () => void;
    const callbackEntered = new Promise<void>((resolve) => {
      enterCallback = resolve;
    });
    const query = await session.queryViews("select * from x", async () => {
      enterCallback();
      await callbackReleased;
    });

    first.receive(emptyResultBatch(query.requestId));
    await callbackEntered;
    first.receive(resultEnd(query.requestId));
    await Promise.resolve();
    first.drop();
    await vi.waitFor(() => expect(connections).toHaveLength(0));

    const startedAt = Date.now();
    await expect(session.close()).resolves.toBeUndefined();
    expect(Date.now() - startedAt).toBeLessThan(2_000);

    releaseCallback();
    await expect(query.completion).rejects.toBeDefined();
  });

  it("waits for an active reusable view before resetting it for replay", async () => {
    const first = new FakeConnection("primary");
    const second = new FakeConnection("secondary");
    const connections = [first, second];
    const resets: bigint[] = [];
    let releaseFirstView!: () => void;
    const firstViewReleased = new Promise<void>((resolve) => {
      releaseFirstView = resolve;
    });
    let viewCalls = 0;
    const session = await connectQwpEgressSession(
      async () => {
        const connection = connections.shift();
        if (!connection) throw new Error("no connection available");
        queueMicrotask(() =>
          connection.receive(
            serverInfo(connection.endpoint === "primary" ? "one" : "two"),
          ),
        );
        return connection;
      },
      {
        reconnect: {
          failoverMaxAttempts: 1,
          failoverBackoffInitialMs: 0,
          failoverBackoffMaxMs: 0,
        },
        onFailoverReset: (event) => void resets.push(event.requestId),
      },
    );
    const query = await session.queryViews("select * from x", async () => {
      viewCalls++;
      if (viewCalls === 1) await firstViewReleased;
    });
    first.receive(emptyResultBatch());
    await vi.waitFor(() => expect(viewCalls).toBe(1));

    first.drop();
    await Promise.resolve();
    expect(resets).toEqual([]);
    expect(second.sent).toEqual([]);
    releaseFirstView();

    await vi.waitFor(() => expect(resets).toEqual([0n]));
    await vi.waitFor(() => expect(second.sent.length).toBeGreaterThan(0));
    expect(second.sent[0]).toEqual(first.sent[0]);
    second.receive(emptyResultBatch());
    second.receive(resultEnd(0n, 0n, 0n));
    await expect(query.completion).resolves.toMatchObject({
      kind: "result-end",
    });
    expect(viewCalls).toBe(2);
    await session.close();
  });

  it("awaits a query-scoped reset before replaying a view query", async () => {
    const first = new FakeConnection("primary");
    const second = new FakeConnection("secondary");
    const connections = [first, second];
    let releaseReset!: () => void;
    const resetReleased = new Promise<void>((resolve) => {
      releaseReset = resolve;
    });
    const reset = vi.fn(async (event: { requestId: bigint }) => {
      expect(event.requestId).toBe(0n);
      await resetReleased;
    });
    const session = await connectQwpEgressSession(async () => {
      const connection = connections.shift();
      if (!connection) throw new Error("no connection available");
      queueMicrotask(() => connection.receive(serverInfo(connection.endpoint)));
      return connection;
    });
    const query = await session.queryViews("select 1", () => {}, {
      onFailoverReset: reset,
    });
    first.drop();

    await vi.waitFor(() => expect(reset).toHaveBeenCalledOnce());
    expect(second.sent).toEqual([]);
    releaseReset();
    await vi.waitFor(() => expect(second.sent).toEqual(first.sent));
    second.receive(resultEnd());
    await expect(query.completion).resolves.toMatchObject({
      kind: "result-end",
    });
    await session.close();
  });

  it("defaults failover on and replays an active operation without a reset callback", async () => {
    const first = new FakeConnection("primary");
    const second = new FakeConnection("secondary");
    const connections = [first, second];
    const session = await connectQwpEgressSession(async () => {
      const connection = connections.shift();
      if (!connection) throw new Error("no connection available");
      queueMicrotask(() => connection.receive(serverInfo(connection.endpoint)));
      return connection;
    });
    const query = await session.query("update x set n = n + 1");
    first.drop();

    await vi.waitFor(() => expect(second.sent).toEqual(first.sent));
    second.receive(resultEnd());
    await expect(query.completion).resolves.toMatchObject({
      kind: "result-end",
    });
    await session.close();
  });

  it("allows automatic egress failover to be disabled", async () => {
    const first = new FakeConnection("primary");
    let factoryCalls = 0;
    const session = await connectQwpEgressSession(
      async () => {
        factoryCalls++;
        queueMicrotask(() => first.receive(serverInfo("primary")));
        return first;
      },
      { reconnect: false },
    );
    const query = await session.query("select 1");
    first.drop();

    await expect(query.completion).rejects.toBeInstanceOf(
      QwpEgressSessionClosedError,
    );
    expect(factoryCalls).toBe(1);
    await session.close();
  });

  it("fails over and replays after a result decoder protocol error", async () => {
    const first = new FakeConnection("primary");
    const second = new FakeConnection("secondary");
    const connections = [first, second];
    const session = await connectQwpEgressSession(
      async () => {
        const connection = connections.shift();
        if (!connection) throw new Error("no connection available");
        queueMicrotask(() =>
          connection.receive(serverInfo(connection.endpoint)),
        );
        return connection;
      },
      {
        reconnect: {
          failoverMaxAttempts: 1,
          failoverBackoffInitialMs: 0,
          failoverBackoffMaxMs: 0,
        },
      },
    );
    const query = await session.query("select * from x");
    first.receive(emptyResultBatch(0n, 1));

    await vi.waitFor(() => expect(second.sent).toEqual(first.sent));
    second.receive(emptyResultBatch());
    second.receive(resultEnd(0n, 0n, 0n));
    const iterator = query[Symbol.asyncIterator]();
    await expect(iterator.next()).resolves.toMatchObject({ done: false });
    await expect(iterator.next()).resolves.toEqual({
      value: undefined,
      done: true,
    });
    await expect(query.completion).resolves.toMatchObject({
      kind: "result-end",
    });
    await session.close();
  });

  it("does not send a statement again because its error is not valid UTF-8", async () => {
    // An error message can quote a string that SQL cut inside a surrogate pair,
    // which QuestDB sends as three bytes that are not UTF-8. The transport
    // reads the message first, and took the frame for a corrupt one: a failing
    // INSERT ran again on one connection after another, until the session
    // failed with the UTF-8 error in place of the server's.
    const connections = [
      new FakeConnection("primary"),
      new FakeConnection("secondary"),
    ];
    let opened = 0;
    const session = await connectQwpEgressSession(
      async () => {
        const connection = connections[opened++];
        if (!connection) throw new Error("no connection available");
        queueMicrotask(() =>
          connection.receive(serverInfo(connection.endpoint)),
        );
        return connection;
      },
      {
        reconnect: {
          failoverMaxAttempts: 1,
          failoverBackoffInitialMs: 0,
          failoverBackoffMaxMs: 0,
        },
      },
    );
    const query = await session.query(
      "insert into prices select left(label, 4) from items",
    );
    const text = Uint8Array.of(0x60, 0x6f, 0x6b, 0x20, 0xed, 0xa0, 0xbd, 0x60);
    connections[0].receive(
      encodeQwpFrame(
        new QwpByteWriter()
          .writeUint8(QWP_EGRESS_MESSAGE.QUERY_ERROR)
          .writeBigUint64(query.requestId)
          .writeUint8(QWP_STATUS.PARSE_ERROR)
          .writeUint16(text.length)
          .writeBytes(text)
          .toUint8Array(),
      ),
    );
    await expect(query.completion).rejects.toMatchObject({
      name: "QwpEgressQueryError",
      message: "`ok \uFFFD\uFFFD\uFFFD`",
    });
    expect(connections[0].sent).toHaveLength(1);
    expect(opened).toBe(1);

    // The session goes on, on the same connection.
    const next = await session.query("select 1");
    connections[0].receive(resultEnd(next.requestId));
    await expect(next.completion).resolves.toMatchObject({
      kind: "result-end",
    });
    await session.close();
  });

  it("replays after a malformed RESULT_END even when its socket closes", async () => {
    const first = new FakeConnection("primary");
    const second = new FakeConnection("secondary");
    const connections = [first, second];
    const session = await connectQwpEgressSession(
      async () => {
        const connection = connections.shift();
        if (!connection) throw new Error("no connection available");
        queueMicrotask(() =>
          connection.receive(serverInfo(connection.endpoint)),
        );
        return connection;
      },
      {
        reconnect: {
          failoverMaxAttempts: 2,
          failoverBackoffInitialMs: 0,
          failoverBackoffMaxMs: 0,
        },
      },
    );
    const query = await session.query("select * from x");

    // No batch was decoded, so a terminal naming batch sequence 1 cannot be
    // consistent with this stream. Closing immediately exercises the
    // transport/session verdict handshake: replay state must survive until
    // finish() accepts the aggregate totals.
    first.receive(resultEnd(query.requestId, 1n, 0n));
    first.drop();

    await vi.waitFor(() => expect(second.sent).toEqual(first.sent));
    second.receive(emptyResultBatch(query.requestId));
    second.receive(resultEnd(query.requestId, 0n, 0n));
    await expect(query.completion).resolves.toMatchObject({
      kind: "result-end",
      finalSequence: 0n,
      totalRows: 0n,
    });
    await session.close();
  });

  describe("terminal validation delayed by a full batch pool", () => {
    async function openSession(replacementReady?: Promise<void>) {
      const connections: FakeConnection[] = [];
      const session = await connectQwpEgressSession(
        async () => {
          const connection = new FakeConnection(`node-${connections.length}`);
          connections.push(connection);
          if (connections.length > 1 && replacementReady) {
            await replacementReady;
          }
          queueMicrotask(() =>
            connection.receive(serverInfo(connection.endpoint)),
          );
          return connection;
        },
        {
          bufferPoolSize: 1,
          reconnect: {
            failoverMaxAttempts: 1,
            failoverMaxDurationMs: 0,
            failoverBackoffInitialMs: 0,
            failoverBackoffMaxMs: 0,
          },
        },
      );
      return { session, connections };
    }

    function endWithMalformedTrailer(
      connection: FakeConnection,
      requestId: bigint,
      duplicateTerminal = false,
    ): void {
      // With no consumer yet, the first batch fills the pool and the second
      // parks the session before it can validate the terminal. The transport
      // still reads its envelope and observes the socket loss.
      connection.receive(emptyResultBatch(requestId, 0));
      connection.receive(emptyResultBatch(requestId, 1));
      const payload = new QwpByteWriter()
        .writeUint8(QWP_EGRESS_MESSAGE.RESULT_END)
        .writeBigUint64(requestId);
      writeQwpVarint(payload, 1); // final sequence matches both batches
      writeQwpVarint(payload, 0); // total rows matches both empty batches
      payload.writeUint8(0); // an unrequested trailer inside the framed payload
      const terminal = encodeQwpFrame(payload.toUint8Array());
      connection.receive(terminal);
      if (duplicateTerminal) connection.receive(terminal);
      connection.drop();
    }

    it.each([false, true])(
      "reuses socket-loss recovery after a buffered terminal rejection (duplicate terminal: %s)",
      async (duplicateTerminal) => {
        vi.useFakeTimers();
        let releaseReplacement!: () => void;
        const replacementReady = new Promise<void>((resolve) => {
          releaseReplacement = resolve;
        });
        try {
          const { session, connections } = await openSession(replacementReady);
          try {
            const query = await session.query("select * from x");
            endWithMalformedTrailer(
              connections[0],
              query.requestId,
              duplicateTerminal,
            );
            // Reconnect has removed the installed connection, but cannot replay
            // until the session accepts or rejects the queued terminal.
            await vi.advanceTimersByTimeAsync(0);
            expect(connections).toHaveLength(2);
            expect(connections[1].sent).toEqual([]);
            const draining = (async () => {
              for await (const _batch of query) void _batch;
            })();
            void draining.catch(() => undefined);

            // Let validation run while opening is held. A duplicate queued
            // behind the bad terminal must be discarded now, not charged as
            // another recovery while we wait for the replacement to open.
            await vi.advanceTimersByTimeAsync(0);
            releaseReplacement();
            await vi.advanceTimersByTimeAsync(0);
            expect(connections[1].sent).toEqual(connections[0].sent);
            connections[1].receive(emptyResultBatch(query.requestId));
            connections[1].receive(resultEnd(query.requestId));
            await expect(draining).resolves.toBeUndefined();
            await expect(query.completion).resolves.toMatchObject({
              kind: "result-end",
              finalSequence: 0n,
              totalRows: 0n,
            });

            // The recovery must not leave a failure latched on the session.
            const next = await session.query("select 2");
            expect(connections[1].sent).toEqual([
              connections[0].sent[0],
              encodeQwpQueryRequest({
                requestId: next.requestId,
                sql: "select 2",
              }),
            ]);
            connections[1].receive(resultEnd(next.requestId));
            await expect(next.completion).resolves.toMatchObject({
              kind: "result-end",
            });
            expect(connections).toHaveLength(2);
          } finally {
            releaseReplacement();
            await session.close();
          }
        } finally {
          vi.useRealTimers();
        }
      },
    );

    it("charges delayed terminal rejections to the query recovery budget", async () => {
      vi.useFakeTimers();
      try {
        const { session, connections } = await openSession();
        try {
          const query = await session.query("select * from x");
          const iterator = query[Symbol.asyncIterator]();
          for (let attempt = 0; attempt < 2; attempt++) {
            endWithMalformedTrailer(connections[attempt], query.requestId);
            await vi.advanceTimersByTimeAsync(0);
            expect(connections).toHaveLength(attempt + 2);
            expect(connections[attempt + 1].sent).toEqual([]);

            // Resume only after socket-loss recovery has started, on each
            // attempt. A successful reconnect must not reset this budget.
            await expect(iterator.next()).resolves.toMatchObject({
              done: false,
            });
            await vi.advanceTimersByTimeAsync(0);
            if (attempt === 0) {
              expect(connections[1].sent).toEqual(connections[0].sent);
              expect(query.isDone()).toBe(false);
            }
          }

          expect(query.isDone()).toBe(true);
          await expect(query.completion).rejects.toMatchObject({
            name: "QwpReconnectExhaustedError",
            attempts: 2,
            cause: expect.any(QwpProtocolError),
          });
          // Already decoded batches precede the failure in iteration.
          await expect(iterator.next()).resolves.toMatchObject({
            done: false,
            value: { batchSequence: 1n },
          });
          await expect(iterator.next()).rejects.toBeInstanceOf(
            QwpReconnectExhaustedError,
          );
          // The second rejection exhausts the single allowed recovery before
          // another replay can leave on the already-opened candidate.
          expect(connections[2].sent).toEqual([]);
        } finally {
          await session.close();
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps recovery moving when the consumer retires before the replacement opens", async () => {
      vi.useFakeTimers();
      let releaseReplacement!: () => void;
      const replacementReady = new Promise<void>((resolve) => {
        releaseReplacement = resolve;
      });
      try {
        const { session, connections } = await openSession(replacementReady);
        try {
          const query = await session.query("select * from x");
          const iterator = query[Symbol.asyncIterator]();
          endWithMalformedTrailer(connections[0], query.requestId);
          await vi.advanceTimersByTimeAsync(0);
          expect(connections).toHaveLength(2);
          await expect(iterator.next()).resolves.toMatchObject({ done: false });
          await vi.advanceTimersByTimeAsync(0);

          // Validation has rejected the terminal, but opening is still held.
          // Retiring now withdraws the replay. An idle reconnect waits for the
          // session's receive loop to cross its queue barrier, so that loop
          // must not await the very reconnect it needs to unblock.
          await iterator.return!();
          await expect(query.completion).rejects.toMatchObject({
            name: "QwpEgressQueryAbandonedError",
          });
          releaseReplacement();
          const starting = session.query("select 2");
          void starting.catch(() => undefined);
          await vi.advanceTimersByTimeAsync(0);
          expect(connections[1].sent).toEqual([
            encodeQwpQueryRequest({ requestId: 1n, sql: "select 2" }),
          ]);
          const next = await starting;
          connections[1].receive(resultEnd(next.requestId));
          await expect(next.completion).resolves.toMatchObject({
            kind: "result-end",
          });
        } finally {
          releaseReplacement();
          await session.close();
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it.each(["abandoned", "timed out"] as const)(
      "does not replay a query %s before its terminal is rejected",
      async (how) => {
        vi.useFakeTimers();
        let releaseReplacement!: () => void;
        const replacementReady = new Promise<void>((resolve) => {
          releaseReplacement = resolve;
        });
        try {
          const { session, connections } = await openSession(replacementReady);
          try {
            const query = await session.query(
              "select * from x",
              how === "timed out" ? { timeoutMs: 1_000 } : {},
            );
            let outcome: unknown;
            query.completion.catch((error: unknown) => {
              outcome = error;
            });
            const iterator = query[Symbol.asyncIterator]();
            endWithMalformedTrailer(connections[0], query.requestId);
            await vi.advanceTimersByTimeAsync(0);
            expect(connections).toHaveLength(2);

            // The query stops needing a server while its terminal still waits
            // behind the full pool, so the pending verdict holds it in the
            // replay. Retiring or expiring it frees the pool, and the session
            // then rejects the terminal with the socket already gone.
            if (how === "abandoned") await iterator.return!();
            else await vi.advanceTimersByTimeAsync(1_000);
            await vi.advanceTimersByTimeAsync(0);
            // A timed-out query reports its timeout at the deadline, not one
            // grace period later.
            expect(outcome).toMatchObject({
              name:
                how === "abandoned"
                  ? "QwpEgressQueryAbandonedError"
                  : "QwpEgressQueryTimeoutError",
            });

            // The replacement receives the next query alone: no request or
            // CANCEL for the old one, and no drain for the next to wait out.
            releaseReplacement();
            const starting = session.query("select 2");
            void starting.catch(() => undefined);
            await vi.advanceTimersByTimeAsync(0);
            expect(connections[1].sent).toEqual([
              encodeQwpQueryRequest({ requestId: 1n, sql: "select 2" }),
            ]);
            const next = await starting;
            connections[1].receive(resultEnd(next.requestId));
            await expect(next.completion).resolves.toMatchObject({
              kind: "result-end",
            });
            expect(connections).toHaveLength(2);
          } finally {
            releaseReplacement();
            await session.close();
          }
        } finally {
          vi.useRealTimers();
        }
      },
    );

    it("reports a replay failure from the ongoing reconnect", async () => {
      const { session, connections } = await openSession();
      try {
        const query = await session.query("select * from x");
        endWithMalformedTrailer(connections[0], query.requestId);
        await vi.waitFor(() => expect(connections).toHaveLength(2));
        const failure = new Error("replacement replay failed");
        connections[1].onSend = async () => {
          throw failure;
        };
        const draining = (async () => {
          for await (const _batch of query) void _batch;
        })();
        await expect(draining).rejects.toMatchObject({
          name: "QwpReconnectExhaustedError",
          attempts: 1,
          cause: failure,
        });
        await expect(query.completion).rejects.toMatchObject({
          name: "QwpReconnectExhaustedError",
          cause: failure,
        });
        expect(connections[1].sent).toEqual(connections[0].sent);
        await expect(connections[1].closed).resolves.toMatchObject({
          code: 1000,
        });
      } finally {
        await session.close();
      }
    });
  });

  it("rotates endpoints after a malformed egress frame", async () => {
    const attempts: string[] = [];
    const connections = new Map<string, FakeConnection>();
    const factory = createQwpEgressFailoverConnectionFactory(
      "primary",
      ["secondary"],
      async (endpoint) => {
        const name = String(endpoint);
        attempts.push(name);
        const connection = new FakeConnection(name);
        connections.set(name, connection);
        connection.receive(serverInfo(name));
        return connection;
      },
      {},
      100,
    );
    const session = await connectQwpEgressSession(factory, {
      reconnect: {
        failoverMaxAttempts: 1,
        failoverBackoffInitialMs: 0,
        failoverBackoffMaxMs: 0,
      },
    });
    const primary = connections.get("primary")!;
    const query = await session.query("select 1");
    primary.receive(Uint8Array.of(0xff));

    await vi.waitFor(() =>
      expect(connections.get("secondary")?.sent).toEqual(primary.sent),
    );
    const secondary = connections.get("secondary")!;
    secondary.receive(resultEnd());
    await expect(query.completion).resolves.toMatchObject({
      kind: "result-end",
    });
    expect(attempts).toEqual(["primary", "secondary"]);
    await session.close();
  });

  it("tries another endpoint after reconnect rejects a different cluster", async () => {
    const attempts: string[] = [];
    const connections = new Map<string, FakeConnection>();
    const factory = createQwpEgressFailoverConnectionFactory(
      "primary",
      ["wrong-cluster", "compatible"],
      async (endpoint) => {
        const name = String(endpoint);
        attempts.push(name);
        const connection = new FakeConnection(name);
        connections.set(name, connection);
        const cluster = name === "wrong-cluster" ? "other" : "wanted";
        connection.receive(
          serverInfo(
            name,
            QWP_SERVER_ROLE.STANDALONE,
            undefined,
            QWP_EGRESS_CAPABILITY.QUERY_FLAGS,
            cluster,
          ),
        );
        return connection;
      },
      {},
      100,
    );
    const session = await connectQwpEgressSession(factory, {
      reconnect: {
        failoverMaxAttempts: 3,
        failoverBackoffInitialMs: 0,
        failoverBackoffMaxMs: 0,
      },
    });
    const query = await session.query("select 1");
    connections.get("primary")!.drop();

    await vi.waitFor(() =>
      expect(connections.get("compatible")?.sent).toHaveLength(1),
    );
    connections.get("compatible")!.receive(resultEnd(query.requestId));
    await expect(query.completion).resolves.toMatchObject({
      kind: "result-end",
    });
    expect(attempts).toEqual(["primary", "wrong-cluster", "compatible"]);
    await session.close();
  });

  it("recovers an idle session after an invalid terminal response", async () => {
    const first = new FakeConnection("primary");
    const second = new FakeConnection("secondary");
    const connections = [first, second];
    const session = await connectQwpEgressSession(
      async () => {
        const connection = connections.shift();
        if (!connection) throw new Error("no connection available");
        queueMicrotask(() =>
          connection.receive(serverInfo(connection.endpoint)),
        );
        return connection;
      },
      {
        reconnect: {
          failoverMaxAttempts: 1,
          failoverBackoffInitialMs: 0,
          failoverBackoffMaxMs: 0,
        },
      },
    );

    first.receive(resultEnd());
    await vi.waitFor(() => expect(connections).toHaveLength(0));
    const query = await session.query("select 1");
    expect(second.sent).toHaveLength(1);
    second.receive(resultEnd());
    await expect(query.completion).resolves.toMatchObject({
      kind: "result-end",
    });
    await session.close();
  });

  describe("endpoints that negotiated different QWP versions", () => {
    // A rolling upgrade: the client asks every endpoint for version 3, and a
    // node still on a release that speaks only version 1 negotiates 1. Each
    // frame carries the version its connection negotiated, and the session
    // checks it against that connection's SERVER_INFO, so a failover between
    // the two has to move the check to the replacement's version.

    /** Stamps `frame` with the QWP version its connection negotiated. */
    function atVersion(frame: Uint8Array, version: number): Uint8Array {
      frame[4] = version; // the byte after the four-byte magic
      return frame;
    }

    /**
     * A query's last frame as an endpoint of `version` sends it: on version
     * 3, where the session names its account with every query, it reports
     * the account the connection runs as, the user's.
     */
    function endingAt(frame: Uint8Array, version: number): Uint8Array {
      return atVersion(
        version >= 3 ? reportingServiceAccount(frame, "") : frame,
        version,
      );
    }

    /** The QUERY_REQUEST for `sql` as an endpoint of `version` is sent it. */
    function requestAt(
      requestId: bigint,
      sql: string,
      version: number,
    ): Uint8Array {
      return encodeQwpQueryRequest(
        version >= 3
          ? {
              requestId,
              sql,
              queryFlags: QWP_QUERY_FLAG_SERVICE_ACCOUNT,
              serviceAccount: "",
            }
          : { requestId, sql },
      );
    }

    /**
     * A session over `primary`, which negotiates `primaryVersion`, that fails
     * over to `secondary`, which negotiates `secondaryVersion`, through the
     * endpoint walker both runtimes use. Each node serves one connection: the
     * one that goes away is down for its upgrade, so a session that cannot
     * use the replacement runs out of endpoints instead of waiting.
     */
    async function versionedFailoverSession(
      primaryVersion: number,
      secondaryVersion: number,
    ) {
      const versions: Record<string, number> = {
        primary: primaryVersion,
        secondary: secondaryVersion,
      };
      const connections = new Map<string, FakeConnection>();
      const resets: bigint[] = [];
      const factory = createQwpEgressFailoverConnectionFactory(
        "primary",
        ["secondary"],
        async (endpoint) => {
          const name = String(endpoint);
          if (connections.has(name)) {
            throw new QwpUpgradeError(`${name} is down`, {
              kind: QWP_UPGRADE_ERROR_KIND.TRANSPORT,
              retryable: true,
              tryNextEndpoint: true,
            });
          }
          const connection = new FakeConnection(name);
          connections.set(name, connection);
          connection.receive(atVersion(serverInfo(name), versions[name]));
          return connection;
        },
        {},
        100,
      );
      const session = await connectQwpEgressSession(factory, {
        reconnect: {
          failoverMaxAttempts: 1,
          failoverBackoffInitialMs: 0,
          failoverBackoffMaxMs: 0,
        },
        onFailoverReset: (event) => void resets.push(event.requestId),
      });
      return { session, connections, resets };
    }

    it.each([
      [3, 1],
      [1, 3],
    ] as const)(
      "replays a query from a version %i endpoint on a version %i one",
      async (from, to) => {
        const { session, connections, resets } = await versionedFailoverSession(
          from,
          to,
        );
        expect(session.serverInfo?.version).toBe(from);
        expect(session.handshake.qwpVersion).toBe(from);
        const query = await session.query("select 1");
        const primary = connections.get("primary")!;
        expect(primary.sent).toEqual([
          requestAt(query.requestId, "select 1", from),
        ]);
        // The old connection's last frame arrives, at its version, just
        // before the connection is lost.
        primary.receive(atVersion(emptyResultBatch(query.requestId), from));
        primary.drop();

        // The replay names the account only where the endpoint reads it.
        await vi.waitFor(() =>
          expect(connections.get("secondary")?.sent).toEqual([
            requestAt(query.requestId, "select 1", to),
          ]),
        );
        const secondary = connections.get("secondary")!;
        secondary.receive(atVersion(emptyResultBatch(query.requestId), to));
        secondary.receive(endingAt(resultEnd(query.requestId), to));
        await expect(query.completion).resolves.toMatchObject({
          kind: "result-end",
          version: to,
        });
        expect(resets).toEqual([query.requestId]);
        expect(session.serverInfo?.version).toBe(to);
        expect(session.handshake.qwpVersion).toBe(to);
        await session.close();
      },
    );

    it("passes over an endpoint whose SERVER_INFO carries version 2", async () => {
      // A node of QuestDB 9.4.0 to 9.4.2 negotiates version 2 for an earlier
      // wire format. The walker reads the version from SERVER_INFO, as a
      // browser has to, refuses it there, and connects to the next node.
      const { session, connections } = await versionedFailoverSession(2, 3);
      expect(session.serverInfo?.version).toBe(3);
      expect(session.handshake.qwpVersion).toBe(3);
      const primary = connections.get("primary")!;
      await expect(primary.closed).resolves.toBeDefined();

      const query = await session.query("select 1");
      const secondary = connections.get("secondary")!;
      await vi.waitFor(() => expect(secondary.sent).toHaveLength(1));
      secondary.receive(endingAt(resultEnd(query.requestId), 3));
      await expect(query.completion).resolves.toMatchObject({
        kind: "result-end",
        version: 3,
      });
      expect(primary.sent).toEqual([]);
      await session.close();
    });

    it.each([
      [3, 1],
      [1, 3],
    ] as const)(
      "moves an idle session from a version %i endpoint to a version %i one",
      async (from, to) => {
        const { session, connections } = await versionedFailoverSession(
          from,
          to,
        );
        const first = await session.query("select 1");
        const primary = connections.get("primary")!;
        primary.receive(endingAt(resultEnd(first.requestId), from));
        // The node goes away right behind its last terminal response.
        primary.drop();
        await expect(first.completion).resolves.toMatchObject({
          kind: "result-end",
          version: from,
        });
        await vi.waitFor(() => expect(session.serverInfo?.version).toBe(to));

        const next = await session.query("select 2");
        await vi.waitFor(() =>
          expect(connections.get("secondary")?.sent).toHaveLength(1),
        );
        expect(connections.get("secondary")!.sent).toEqual([
          requestAt(next.requestId, "select 2", to),
        ]);
        connections
          .get("secondary")!
          .receive(endingAt(resultEnd(next.requestId), to));
        await expect(next.completion).resolves.toMatchObject({
          kind: "result-end",
          version: to,
        });
        expect(session.handshake.qwpVersion).toBe(to);
        await session.close();
      },
    );
  });

  describe("query timeouts and drains across a lost connection", () => {
    /**
     * A session over `primary` whose replacement connection is held back
     * until `releaseReplacement()`, so a test can act while there is none.
     */
    async function sessionWithHeldReplacement(
      options: Parameters<typeof connectQwpEgressSession>[1] = {},
    ) {
      const primary = new FakeConnection("primary");
      const replacement = new FakeConnection("secondary");
      let releaseReplacement!: () => void;
      const replacementHeld = new Promise<void>((resolve) => {
        releaseReplacement = resolve;
      });
      const resets: bigint[] = [];
      let opened = 0;
      const session = await connectQwpEgressSession(
        async () => {
          const connection = opened++ === 0 ? primary : replacement;
          if (connection === replacement) await replacementHeld;
          queueMicrotask(() =>
            connection.receive(serverInfo(connection.endpoint)),
          );
          return connection;
        },
        {
          reconnect: {
            failoverMaxAttempts: 1,
            failoverBackoffInitialMs: 0,
            failoverBackoffMaxMs: 0,
          },
          onFailoverReset: (event) => void resets.push(event.requestId),
          ...options,
        },
      );
      return { session, primary, replacement, releaseReplacement, resets };
    }

    const kinds = (connection: FakeConnection): number[] =>
      connection.sent.map((payload) => payload[0]);

    const requestIdOf = (payload: Uint8Array): bigint =>
      new DataView(
        payload.buffer,
        payload.byteOffset,
        payload.byteLength,
      ).getBigUint64(1, true);

    function cancelled(requestId: bigint): Uint8Array {
      const message = new TextEncoder().encode("cancelled by client");
      return encodeQwpFrame(
        new QwpByteWriter()
          .writeUint8(QWP_EGRESS_MESSAGE.QUERY_ERROR)
          .writeBigUint64(requestId)
          .writeUint8(QWP_STATUS.CANCELLED)
          .writeUint16(message.length)
          .writeBytes(message)
          .toUint8Array(),
      );
    }

    it("ends a query whose timeout expires while the connection is down", async () => {
      vi.useFakeTimers();
      try {
        const { session, primary, replacement, releaseReplacement, resets } =
          await sessionWithHeldReplacement();
        const query = await session.query("select * from x", {
          timeoutMs: 25,
        });
        const completion = query.completion.catch((error: unknown) => error);
        primary.drop();

        await vi.advanceTimersByTimeAsync(25);
        // No server can answer, so the timeout is reported at the deadline.
        await expect(completion).resolves.toMatchObject({
          name: "QwpEgressQueryTimeoutError",
          requestId: query.requestId,
          timeoutMs: 25,
        });

        releaseReplacement();
        const next = await session.query("select 2");
        // The expired query is not run again on the replacement connection.
        expect(resets).toEqual([]);
        expect(kinds(replacement)).toEqual([QWP_EGRESS_MESSAGE.QUERY_REQUEST]);
        expect(requestIdOf(replacement.sent[0])).toBe(next.requestId);
        replacement.receive(resultEnd(next.requestId));
        await expect(next.completion).resolves.toMatchObject({
          kind: "result-end",
        });
        await session.close();
      } finally {
        vi.useRealTimers();
      }
    });

    it("withdraws a query whose timeout expires during its failover reset", async () => {
      // The replacement is up, but its replay waits for onFailoverReset. A
      // statement replayed then and cancelled at once could still run again.
      vi.useFakeTimers();
      try {
        const { session, primary, replacement, releaseReplacement, resets } =
          await sessionWithHeldReplacement();
        let releaseReset!: () => void;
        const resetHeld = new Promise<void>((resolve) => {
          releaseReset = resolve;
        });
        const query = await session.query("insert into t select * from s", {
          timeoutMs: 25,
          onFailoverReset: async (event) => {
            resets.push(event.requestId);
            await resetHeld;
          },
        });
        const completion = query.completion.catch((error: unknown) => error);
        primary.drop();
        releaseReplacement();
        await vi.advanceTimersByTimeAsync(0);
        expect(resets).toEqual([query.requestId]);

        await vi.advanceTimersByTimeAsync(25);
        // Nothing has been sent, so the timeout is reported at the deadline.
        await expect(completion).resolves.toMatchObject({
          name: "QwpEgressQueryTimeoutError",
          requestId: query.requestId,
          timeoutMs: 25,
        });

        releaseReset();
        const next = await session.query("select 2");
        // The expired statement never reached the replacement connection.
        expect(kinds(replacement)).toEqual([QWP_EGRESS_MESSAGE.QUERY_REQUEST]);
        expect(requestIdOf(replacement.sent[0])).toBe(next.requestId);
        replacement.receive(resultEnd(next.requestId));
        await expect(next.completion).resolves.toMatchObject({
          kind: "result-end",
        });
        await session.close();
      } finally {
        vi.useRealTimers();
      }
    });

    it("withdraws a query whose timeout expires while its view callback holds the reset", async () => {
      vi.useFakeTimers();
      try {
        const { session, primary, replacement, releaseReplacement, resets } =
          await sessionWithHeldReplacement();
        let enterCallback!: () => void;
        const callbackEntered = new Promise<void>((resolve) => {
          enterCallback = resolve;
        });
        let releaseCallback!: () => void;
        const callbackReleased = new Promise<void>((resolve) => {
          releaseCallback = resolve;
        });
        const query = await session.queryViews(
          "select * from x",
          async () => {
            enterCallback();
            await callbackReleased;
          },
          { timeoutMs: 25 },
        );
        const completion = query.completion.catch((error: unknown) => error);
        primary.receive(emptyResultBatch(query.requestId));
        await callbackEntered;
        // The replacement connects, and its reset waits for the callback.
        primary.drop();
        releaseReplacement();
        await vi.advanceTimersByTimeAsync(0);

        await vi.advanceTimersByTimeAsync(25);
        await expect(completion).resolves.toMatchObject({
          name: "QwpEgressQueryTimeoutError",
          requestId: query.requestId,
        });

        releaseCallback();
        const next = await session.query("select 2");
        expect(resets).toEqual([]);
        expect(kinds(replacement)).toEqual([QWP_EGRESS_MESSAGE.QUERY_REQUEST]);
        expect(requestIdOf(replacement.sent[0])).toBe(next.requestId);
        replacement.receive(resultEnd(next.requestId));
        await next.completion;
        await session.close();
      } finally {
        vi.useRealTimers();
      }
    });

    it("bounds an application cancel issued during the failover reset", async () => {
      vi.useFakeTimers();
      try {
        const { session, primary, replacement, releaseReplacement, resets } =
          await sessionWithHeldReplacement({ cancelDrainTimeoutMs: 50 });
        let releaseReset!: () => void;
        const resetHeld = new Promise<void>((resolve) => {
          releaseReset = resolve;
        });
        const query = await session.query("select * from x", {
          onFailoverReset: async (event) => {
            resets.push(event.requestId);
            await resetHeld;
          },
        });
        const completion = query.completion.catch((error: unknown) => error);
        primary.drop();
        releaseReplacement();
        await vi.advanceTimersByTimeAsync(0);
        expect(resets).toEqual([query.requestId]);

        // The reconnect owns the CANCEL, so cancel() returns while the reset
        // that holds up the replay is still running.
        await query.cancel();
        expect(kinds(replacement)).toEqual([]);
        releaseReset();
        await vi.advanceTimersByTimeAsync(0);
        // The CANCEL follows the replayed request.
        expect(kinds(replacement)).toEqual([
          QWP_EGRESS_MESSAGE.QUERY_REQUEST,
          QWP_EGRESS_MESSAGE.CANCEL,
        ]);
        // The replacement never answers; the drain bound still applies.
        await vi.advanceTimersByTimeAsync(50);
        await expect(completion).resolves.toMatchObject({
          name: "QwpEgressQueryCancelTimeoutError",
          requestId: query.requestId,
        });
        await session.close().catch(() => undefined);
      } finally {
        vi.useRealTimers();
      }
    });

    it("still ends an expired query after a replacement fails before its replay", async () => {
      // A replacement that answers the upgrade and then cannot take the replay
      // -- a node shutting down during a rolling restart -- has already run the
      // session's reset, which marks the connection present again. The outage
      // went on, yet the expired query then waited out the grace period and
      // was replayed on the next replacement.
      vi.useFakeTimers();
      try {
        const primary = new FakeConnection("primary");
        const failing = new FakeConnection("failing");
        failing.onSend = () => Promise.reject(new QwpSendClosedError());
        const replacement = new FakeConnection("secondary");
        let releaseReplacement!: () => void;
        const replacementHeld = new Promise<void>((resolve) => {
          releaseReplacement = resolve;
        });
        const resets: bigint[] = [];
        const opened = [primary, failing, replacement];
        let next = 0;
        const session = await connectQwpEgressSession(
          async () => {
            const connection = opened[Math.min(next++, opened.length - 1)];
            if (connection === replacement) await replacementHeld;
            queueMicrotask(() =>
              connection.receive(serverInfo(connection.endpoint)),
            );
            return connection;
          },
          {
            reconnect: {
              failoverMaxAttempts: 3,
              failoverBackoffInitialMs: 0,
              failoverBackoffMaxMs: 0,
            },
            onFailoverReset: (event) => void resets.push(event.requestId),
          },
        );
        const query = await session.query("select * from x", {
          timeoutMs: 25,
        });
        const completion = query.completion.catch((error: unknown) => error);
        primary.drop();

        await vi.advanceTimersByTimeAsync(25);
        // The failing replacement took the reset, and its replay never left.
        expect(resets).toEqual([query.requestId]);
        expect(kinds(failing)).toEqual([QWP_EGRESS_MESSAGE.QUERY_REQUEST]);
        // Still no server can answer, so the timeout is reported at the
        // deadline rather than after the grace period.
        expect(query.isDone()).toBe(true);
        await expect(completion).resolves.toMatchObject({
          name: "QwpEgressQueryTimeoutError",
          requestId: query.requestId,
        });

        releaseReplacement();
        const following = await session.query("select 2");
        // The expired query is not run again on the replacement connection.
        expect(resets).toEqual([query.requestId]);
        expect(kinds(replacement)).toEqual([QWP_EGRESS_MESSAGE.QUERY_REQUEST]);
        expect(requestIdOf(replacement.sent[0])).toBe(following.requestId);
        replacement.receive(resultEnd(following.requestId));
        await expect(following.completion).resolves.toMatchObject({
          kind: "result-end",
        });
        await session.close();
      } finally {
        vi.useRealTimers();
      }
    });

    it("reports an expired query at once when its connection is lost", async () => {
      vi.useFakeTimers();
      try {
        const { session, primary, replacement, releaseReplacement, resets } =
          await sessionWithHeldReplacement();
        const query = await session.query("select * from x", {
          timeoutMs: 25,
        });
        const completion = query.completion.catch((error: unknown) => error);
        await vi.advanceTimersByTimeAsync(25);
        expect(kinds(primary)).toEqual([
          QWP_EGRESS_MESSAGE.QUERY_REQUEST,
          QWP_EGRESS_MESSAGE.CANCEL,
        ]);
        expect(query.isDone()).toBe(false);

        // The grace period would wait for a server that can no longer answer.
        primary.drop();
        await expect(completion).resolves.toMatchObject({
          name: "QwpEgressQueryTimeoutError",
          requestId: query.requestId,
        });

        releaseReplacement();
        const next = await session.query("select 2");
        expect(resets).toEqual([]);
        expect(kinds(replacement)).toEqual([QWP_EGRESS_MESSAGE.QUERY_REQUEST]);
        expect(requestIdOf(replacement.sent[0])).toBe(next.requestId);
        replacement.receive(resultEnd(next.requestId));
        await next.completion;
        await session.close();
      } finally {
        vi.useRealTimers();
      }
    });

    it("drops a draining query with its connection instead of failing the session", async () => {
      // A query whose consumer is gone needs no replay, and its drain bound
      // has nothing to wait on while there is no connection. Left running,
      // an outage longer than the bound failed the whole session.
      vi.useFakeTimers();
      try {
        const { session, primary, replacement, releaseReplacement, resets } =
          await sessionWithHeldReplacement({ cancelDrainTimeoutMs: 50 });
        const query = await session.query("select * from x");
        primary.receive(emptyResultBatch(query.requestId));
        for await (const _batch of query) break;
        expect(kinds(primary)).toEqual([
          QWP_EGRESS_MESSAGE.QUERY_REQUEST,
          QWP_EGRESS_MESSAGE.CANCEL,
        ]);

        primary.drop();
        await vi.advanceTimersByTimeAsync(200);
        releaseReplacement();
        const next = await session.query("select 2");
        expect(resets).toEqual([]);
        expect(kinds(replacement)).toEqual([QWP_EGRESS_MESSAGE.QUERY_REQUEST]);
        expect(requestIdOf(replacement.sent[0])).toBe(next.requestId);
        replacement.receive(resultEnd(next.requestId));
        await next.completion;
        await session.close();
      } finally {
        vi.useRealTimers();
      }
    });

    it("replays an application cancel without charging the outage to its drain", async () => {
      vi.useFakeTimers();
      try {
        const { session, primary, replacement, releaseReplacement, resets } =
          await sessionWithHeldReplacement({ cancelDrainTimeoutMs: 50 });
        const query = await session.query("select * from x");
        await query.cancel();
        expect(kinds(primary)).toEqual([
          QWP_EGRESS_MESSAGE.QUERY_REQUEST,
          QWP_EGRESS_MESSAGE.CANCEL,
        ]);

        primary.drop();
        await vi.advanceTimersByTimeAsync(200);
        releaseReplacement();
        // The replay still carries the request and its CANCEL, once each.
        await vi.waitFor(
          () =>
            expect(kinds(replacement)).toEqual([
              QWP_EGRESS_MESSAGE.QUERY_REQUEST,
              QWP_EGRESS_MESSAGE.CANCEL,
            ]),
          { interval: 1 },
        );
        expect(resets).toEqual([query.requestId]);
        replacement.receive(cancelled(query.requestId));
        await expect(query.completion).rejects.toMatchObject({
          name: "QwpEgressQueryError",
          status: QWP_STATUS.CANCELLED,
        });
        await session.close();
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([false, true])(
      "releases a cancelling view callback when its CREDIT send starts reconnect (autoCredit: %s)",
      async (autoCredit) => {
        vi.useFakeTimers();
        let session: Awaited<ReturnType<typeof connectQwpEgressSession>>;
        try {
          const connected = await sessionWithHeldReplacement({
            cancelDrainTimeoutMs: 50,
            reconnect: {
              failoverMaxAttempts: 1,
              failoverBackoffInitialMs: 0,
              failoverBackoffMaxMs: 0,
              failoverMaxDurationMs: 500,
            },
          });
          session = connected.session;
          const { primary, replacement, releaseReplacement, resets } =
            connected;
          releaseReplacement();
          primary.onSend = async (payload) => {
            if (payload[0] === QWP_EGRESS_MESSAGE.CREDIT) {
              throw new Error("cancellation credit send failed");
            }
          };
          const seen: bigint[] = [];
          let cancelReturned = false;
          const query = await session.queryViews(
            "select * from x",
            async (batch, control) => {
              seen.push(batch.batchSequence);
              await control.cancel();
              cancelReturned = true;
            },
            { initialCredit: 4096, autoCredit },
          );
          primary.receive(emptyResultBatch(query.requestId));
          await vi.advanceTimersByTimeAsync(0);

          // CANCEL succeeds, but its wake-up CREDIT starts reconnect, and the
          // replay reset cannot run until this callback returns. cancel()
          // settles once its CANCEL is sent; were it to wait for the CREDIT,
          // the connection loss would still release it, so the early-exit test
          // below is the one that pins the CREDIT being queued, not awaited.
          expect(kinds(primary)).toEqual([
            QWP_EGRESS_MESSAGE.QUERY_REQUEST,
            QWP_EGRESS_MESSAGE.CANCEL,
            QWP_EGRESS_MESSAGE.CREDIT,
          ]);
          expect(cancelReturned).toBe(true);
          expect(resets).toEqual([query.requestId]);
          expect(kinds(replacement).slice(0, 2)).toEqual([
            QWP_EGRESS_MESSAGE.QUERY_REQUEST,
            QWP_EGRESS_MESSAGE.CANCEL,
          ]);
          expect(requestIdOf(replacement.sent[0])).toBe(query.requestId);
          expect(query.isDone()).toBe(false);

          // Replay preserves cancellation: late batches are credited without
          // invoking the callback, even when automatic credit is disabled.
          const lateBatch = emptyResultBatch(query.requestId);
          replacement.receive(lateBatch);
          await vi.advanceTimersByTimeAsync(0);
          expect(replacement.sent.at(-1)).toEqual(
            encodeQwpCredit(query.requestId, lateBatch.byteLength),
          );
          replacement.receive(cancelled(query.requestId));
          await expect(query.completion).rejects.toMatchObject({
            name: "QwpEgressQueryError",
            status: QWP_STATUS.CANCELLED,
          });
          expect(seen).toEqual([0n]);

          const next = await session.query("select 2");
          expect(requestIdOf(replacement.sent.at(-1)!)).toBe(next.requestId);
          replacement.receive(resultEnd(next.requestId));
          await expect(next.completion).resolves.toMatchObject({
            kind: "result-end",
          });
        } finally {
          const closing = session?.close();
          await vi.advanceTimersByTimeAsync(1_000);
          await closing;
          vi.useRealTimers();
        }
      },
    );

    it("reports exhausted recovery after a cancellation CREDIT send fails", async () => {
      vi.useFakeTimers();
      let session: Awaited<ReturnType<typeof connectQwpEgressSession>>;
      try {
        const connected = await sessionWithHeldReplacement({
          cancelDrainTimeoutMs: 50,
          reconnect: {
            failoverMaxAttempts: 1,
            failoverBackoffInitialMs: 0,
            failoverBackoffMaxMs: 0,
            failoverMaxDurationMs: 500,
          },
        });
        session = connected.session;
        const { primary, replacement, releaseReplacement } = connected;
        releaseReplacement();
        primary.onSend = async (payload) => {
          if (payload[0] === QWP_EGRESS_MESSAGE.CREDIT) {
            throw new Error("cancellation credit send failed");
          }
        };
        const replayFailure = new Error("replay send failed");
        replacement.onSend = async () => {
          throw replayFailure;
        };
        let cancelReturned = false;
        const query = await session.queryViews(
          "select * from x",
          async (_batch, control) => {
            await control.cancel();
            cancelReturned = true;
          },
          // Manual credit, so the CREDIT that follows the CANCEL is the only
          // one sent: the callback's own batch would otherwise add a CREDIT
          // that fails the same way.
          { initialCredit: 4096, autoCredit: false },
        );
        const completion = query.completion.catch((error: unknown) => error);
        primary.receive(emptyResultBatch(query.requestId));
        await vi.advanceTimersByTimeAsync(0);
        expect(kinds(primary)).toEqual([
          QWP_EGRESS_MESSAGE.QUERY_REQUEST,
          QWP_EGRESS_MESSAGE.CANCEL,
          QWP_EGRESS_MESSAGE.CREDIT,
        ]);

        // Releasing cancel() must not swallow the send failure: exhaustion
        // still belongs to the query and session, not the view callback.
        expect(cancelReturned).toBe(true);
        const failure = await completion;
        expect(failure).toBeInstanceOf(QwpReconnectExhaustedError);
        expect(failure).toMatchObject({ cause: replayFailure });
        await expect(session.query("select 2")).rejects.toBe(failure);
      } finally {
        const closing = session?.close();
        await vi.advanceTimersByTimeAsync(1_000);
        await closing;
        vi.useRealTimers();
      }
    });

    it("releases an early exit when its cancellation CREDIT send starts reconnect", async () => {
      // Leaving iteration early awaits abandon(), which settles once the CANCEL
      // has been sent. The CREDIT behind it is queued, not awaited: a send that
      // fails hands it to a reconnect, and awaiting that held the loop's break
      // until the reconnect finished, up to failoverMaxDurationMs. Connection
      // loss releases cancel() but not abandon(), so only the queued CREDIT
      // keeps the break prompt.
      vi.useFakeTimers();
      try {
        const { session, primary, replacement, releaseReplacement } =
          await sessionWithHeldReplacement({ cancelDrainTimeoutMs: 50 });
        primary.onSend = async (payload) => {
          if (payload[0] === QWP_EGRESS_MESSAGE.CREDIT) {
            throw new Error("cancellation credit send failed");
          }
        };
        const query = await session.query("select * from x", {
          initialCredit: 4096,
          autoCredit: false,
        });
        void query.completion.catch(() => undefined);
        primary.receive(emptyResultBatch(query.requestId));
        const iterator = query[Symbol.asyncIterator]();
        await iterator.next();
        let returned = false;
        void iterator.return!().then(() => {
          returned = true;
        });
        await vi.advanceTimersByTimeAsync(0);

        // The CREDIT failed, and the reconnect it started is still held.
        expect(kinds(primary)).toEqual([
          QWP_EGRESS_MESSAGE.QUERY_REQUEST,
          QWP_EGRESS_MESSAGE.CANCEL,
          QWP_EGRESS_MESSAGE.CREDIT,
        ]);
        expect(kinds(replacement)).toEqual([]);
        expect(returned).toBe(true);

        releaseReplacement();
        const next = await session.query("select 2");
        expect(kinds(replacement)).toEqual([QWP_EGRESS_MESSAGE.QUERY_REQUEST]);
        expect(requestIdOf(replacement.sent[0])).toBe(next.requestId);
        replacement.receive(resultEnd(next.requestId));
        await expect(next.completion).resolves.toMatchObject({
          kind: "result-end",
        });
        await session.close();
      } finally {
        vi.useRealTimers();
      }
    });

    it.each(["its CANCEL send fails", "a reconnect is waiting for it"])(
      "releases a view callback awaiting cancel() when %s",
      async (trigger) => {
        vi.useFakeTimers();
        let session: Awaited<ReturnType<typeof connectQwpEgressSession>>;
        try {
          const connected = await sessionWithHeldReplacement({
            cancelDrainTimeoutMs: 50,
            reconnect: {
              failoverMaxAttempts: 1,
              failoverBackoffInitialMs: 0,
              failoverBackoffMaxMs: 0,
              failoverMaxDurationMs: 500,
            },
          });
          session = connected.session;
          const { primary, replacement, releaseReplacement, resets } =
            connected;
          releaseReplacement();
          const cancelSendFails = trigger === "its CANCEL send fails";
          if (cancelSendFails) {
            primary.onSend = async (payload) => {
              if (payload[0] === QWP_EGRESS_MESSAGE.CANCEL) {
                throw new Error("cancel send failed");
              }
            };
          }
          let releaseCallback!: () => void;
          const callbackHeld = new Promise<void>((resolve) => {
            releaseCallback = resolve;
          });
          let cancelReturned = false;
          const query = await session.queryViews(
            "select * from x",
            async (_batch, control) => {
              if (!cancelSendFails) await callbackHeld;
              await control.cancel();
              cancelReturned = true;
            },
            // Manual credit keeps the callback's own batch from adding a
            // CREDIT of its own behind the cancellation's.
            { initialCredit: 4096, autoCredit: false },
          );
          primary.receive(emptyResultBatch(query.requestId));
          await vi.advanceTimersByTimeAsync(0);
          if (!cancelSendFails) {
            // The replacement is up, and its reset waits for the callback.
            primary.drop();
            await vi.advanceTimersByTimeAsync(0);
            expect(replacement.sent).toEqual([]);
            releaseCallback();
            await vi.advanceTimersByTimeAsync(0);
          }

          // The reconnect owns the CANCEL, so the callback returns and the
          // reset it held up replays the query, with the CANCEL and its CREDIT
          // behind it. Waiting inside cancel() for that frame to be sent left
          // the two waiting on each other until the reconnect budget ran out
          // and failed the session.
          expect(cancelReturned).toBe(true);
          expect(resets).toEqual([query.requestId]);
          expect(kinds(replacement)).toEqual([
            QWP_EGRESS_MESSAGE.QUERY_REQUEST,
            QWP_EGRESS_MESSAGE.CANCEL,
            QWP_EGRESS_MESSAGE.CREDIT,
          ]);
          expect(requestIdOf(replacement.sent[0])).toBe(query.requestId);
          replacement.receive(cancelled(query.requestId));
          await expect(query.completion).rejects.toMatchObject({
            name: "QwpEgressQueryError",
            status: QWP_STATUS.CANCELLED,
          });

          const next = await session.query("select 2");
          expect(requestIdOf(replacement.sent.at(-1)!)).toBe(next.requestId);
          replacement.receive(resultEnd(next.requestId));
          await expect(next.completion).resolves.toMatchObject({
            kind: "result-end",
          });
        } finally {
          const closing = session?.close();
          await vi.advanceTimersByTimeAsync(1_000);
          await closing;
          vi.useRealTimers();
        }
      },
    );

    it("replaces a connection that cannot drain a cancelled query instead of failing the session", async () => {
      // Without flow control QuestDB does not read the connection while it
      // streams a result, so a CANCEL reaches it only after the last batch,
      // and a long result cannot drain within the bound. Failing the session
      // then refused every later query, although closing the connection is
      // what ends the query on the server.
      vi.useFakeTimers();
      try {
        const events: QwpReconnectEvent[] = [];
        const { session, primary, replacement, releaseReplacement, resets } =
          await sessionWithHeldReplacement({
            cancelDrainTimeoutMs: 50,
            reconnect: {
              failoverMaxAttempts: 1,
              failoverBackoffInitialMs: 0,
              failoverBackoffMaxMs: 0,
              onEvent: (event) => void events.push(event),
            },
          });
        releaseReplacement();
        const query = await session.query("select * from x");
        const completion = query.completion.catch((error: unknown) => error);
        primary.receive(emptyResultBatch(query.requestId));
        await query.cancel();
        expect(kinds(primary)).toEqual([
          QWP_EGRESS_MESSAGE.QUERY_REQUEST,
          QWP_EGRESS_MESSAGE.CANCEL,
        ]);
        // The server streams on and never answers.
        primary.receive(emptyResultBatch(query.requestId, 1));
        await vi.advanceTimersByTimeAsync(49);
        expect(query.isDone()).toBe(false);

        await vi.advanceTimersByTimeAsync(1);
        await expect(completion).resolves.toMatchObject({
          name: "QwpEgressQueryCancelTimeoutError",
          requestId: query.requestId,
          timeoutMs: 50,
        });
        // A normal closure: the endpoint keeps its standing.
        await expect(primary.closed).resolves.toMatchObject({
          code: 1000,
          reason: "QWP cancellation drain timed out",
        });

        const next = await session.query("select 2");
        // The cancelled query is not run again on the replacement.
        expect(resets).toEqual([]);
        expect(kinds(replacement)).toEqual([QWP_EGRESS_MESSAGE.QUERY_REQUEST]);
        expect(requestIdOf(replacement.sent[0])).toBe(next.requestId);
        replacement.receive(resultEnd(next.requestId));
        await expect(next.completion).resolves.toMatchObject({
          kind: "result-end",
        });

        // The observer hears of it as of any other outage, and of its cause.
        await vi.advanceTimersByTimeAsync(10);
        expect(events.map((event) => event.kind)).toEqual([
          QWP_RECONNECT_EVENT_KIND.CONNECTED,
          QWP_RECONNECT_EVENT_KIND.DISCONNECTED,
          // The fake replacement carries another endpoint name.
          QWP_RECONNECT_EVENT_KIND.FAILED_OVER,
        ]);
        expect(events[1].cause).toMatchObject({
          name: "QwpEgressQueryCancelTimeoutError",
        });
        await session.close();
      } finally {
        vi.useRealTimers();
      }
    });

    it("fails the session when no replacement for an undrained connection can be opened", async () => {
      // The replacement is an ordinary reconnect, and one that cannot reach a
      // server fails the session with the exhausted reconnect. If that failure
      // were dropped, the retired query would keep the session busy, and every
      // later query would wait out its own timeout, or until close() if it had
      // none.
      vi.useFakeTimers();
      try {
        const primary = new FakeConnection("primary");
        const refused = new Error("replacement refused");
        let opened = 0;
        const session = await connectQwpEgressSession(
          async () => {
            if (opened++ > 0) throw refused;
            queueMicrotask(() => primary.receive(serverInfo(primary.endpoint)));
            return primary;
          },
          {
            cancelDrainTimeoutMs: 50,
            reconnect: {
              failoverMaxAttempts: 1,
              failoverBackoffInitialMs: 0,
              failoverBackoffMaxMs: 0,
            },
          },
        );
        const query = await session.query("select * from x");
        const completion = query.completion.catch((error: unknown) => error);
        primary.receive(emptyResultBatch(query.requestId));
        await query.cancel();

        // The server never ends the query, and the replacement is refused.
        await vi.advanceTimersByTimeAsync(50);
        await expect(completion).resolves.toMatchObject({
          name: "QwpEgressQueryCancelTimeoutError",
          requestId: query.requestId,
        });
        expect(opened).toBe(2);

        // A later query is refused at once, not when its own timeout expires.
        let outcome: unknown = "pending";
        void session.query("select 2", { timeoutMs: 1_000 }).then(
          () => (outcome = "started"),
          (error: unknown) => (outcome = error),
        );
        await vi.advanceTimersByTimeAsync(0);
        expect(outcome).toBeInstanceOf(QwpReconnectExhaustedError);
        expect(outcome).toMatchObject({ cause: refused });
        await session.close();
      } finally {
        vi.useRealTimers();
      }
    });

    it.each(["timed-out", "abandoned"])(
      "replaces the connection when the %s query cannot drain",
      async (ending) => {
        // The bound also covers a query whose caller has already been
        // released, by its timeout or by leaving iteration. Without flow
        // control a timed-out long result normally ends there: QuestDB reads
        // the CANCEL only once it has sent the rest of the result. The query
        // keeps the error it was released with, and the session continues on
        // a new connection, as it does after cancel().
        vi.useFakeTimers();
        try {
          const { session, primary, replacement, releaseReplacement, resets } =
            await sessionWithHeldReplacement({ cancelDrainTimeoutMs: 50 });
          releaseReplacement();
          const query = await session.query(
            "select * from x",
            ending === "timed-out" ? { timeoutMs: 25 } : {},
          );
          const completion = query.completion.catch((error: unknown) => error);
          if (ending === "timed-out") {
            // The timeout, then its grace period, release the caller.
            await vi.advanceTimersByTimeAsync(75);
          } else {
            primary.receive(emptyResultBatch(query.requestId));
            for await (const _batch of query) break;
          }
          await expect(completion).resolves.toMatchObject({
            name:
              ending === "timed-out"
                ? "QwpEgressQueryTimeoutError"
                : "QwpEgressQueryAbandonedError",
            requestId: query.requestId,
          });
          expect(kinds(primary)).toEqual([
            QWP_EGRESS_MESSAGE.QUERY_REQUEST,
            QWP_EGRESS_MESSAGE.CANCEL,
          ]);

          // The server never ends the query.
          await vi.advanceTimersByTimeAsync(50);
          await expect(primary.closed).resolves.toMatchObject({
            code: 1000,
            reason: "QWP cancellation drain timed out",
          });
          const next = await session.query("select 2");
          expect(resets).toEqual([]);
          expect(kinds(replacement)).toEqual([
            QWP_EGRESS_MESSAGE.QUERY_REQUEST,
          ]);
          expect(requestIdOf(replacement.sent[0])).toBe(next.requestId);
          replacement.receive(resultEnd(next.requestId));
          await expect(next.completion).resolves.toMatchObject({
            kind: "result-end",
          });
          await session.close();
        } finally {
          vi.useRealTimers();
        }
      },
    );

    /**
     * Cancels a result-view query whose callback is still running when the
     * drain bound expires, on a session whose reconnect has no deadline of
     * its own, so only the drain bound can end a wait for that callback.
     */
    async function cancelPastDrainInViewCallback(serverEndsQuery: boolean) {
      const connected = await sessionWithHeldReplacement({
        cancelDrainTimeoutMs: 50,
        reconnect: {
          failoverMaxAttempts: 1,
          failoverBackoffInitialMs: 0,
          failoverBackoffMaxMs: 0,
          failoverMaxDurationMs: 0,
        },
      });
      connected.releaseReplacement();
      let releaseCallback!: () => void;
      const callbackHeld = new Promise<void>((resolve) => {
        releaseCallback = resolve;
      });
      const view = await connected.session.queryViews(
        "select * from x",
        () => callbackHeld,
        { initialCredit: 4096 },
      );
      const completion = view.completion.catch((error: unknown) => error);
      connected.primary.receive(emptyResultBatch(view.requestId));
      await vi.advanceTimersByTimeAsync(0);
      await view.cancel();
      // Received, but the terminal waits for the callback like any batch.
      if (serverEndsQuery) connected.primary.receive(cancelled(view.requestId));
      let primaryClosed: QwpConnectionCloseInfo | undefined;
      void connected.primary.closed.then((info) => {
        primaryClosed = info;
      });

      await vi.advanceTimersByTimeAsync(50);
      // The bound releases the caller although the callback still runs.
      await expect(completion).resolves.toMatchObject({
        name: "QwpEgressQueryCancelTimeoutError",
        requestId: view.requestId,
      });
      return {
        ...connected,
        releaseCallback,
        primaryClosed: () => primaryClosed,
      };
    }

    it("fails the session when a result-view callback outlasts the drain by another period", async () => {
      // The reset before a replacement drains the callback first, because its
      // views read the connection's symbol dictionary. Replacing at once left
      // that reset, and every later query, waiting on the callback -- with no
      // bound at all here -- where a session without reconnect fails at the
      // drain bound. The callback gets one more period.
      vi.useFakeTimers();
      try {
        const { session, replacement, releaseCallback, primaryClosed } =
          await cancelPastDrainInViewCallback(false);
        let outcome: unknown = "pending";
        void session.query("select 2").then(
          () => (outcome = "started"),
          (error: unknown) => (outcome = error),
        );
        await vi.advanceTimersByTimeAsync(49);
        expect(outcome).toBe("pending");
        expect(primaryClosed()).toBeUndefined();

        await vi.advanceTimersByTimeAsync(1);
        expect(outcome).toMatchObject({
          name: "QwpEgressQueryCancelTimeoutError",
        });
        expect(primaryClosed()).toMatchObject({
          code: 1011,
          reason: "QWP cancellation drain timed out",
        });
        expect(replacement.sent).toEqual([]);
        releaseCallback();
        await session.close();
      } finally {
        vi.useRealTimers();
      }
    });

    it("fails the session when a result-view callback outlasts another period in which the connection is lost", async () => {
      // A lost connection clears the drain, and the reconnect that follows
      // drains the same callback before it resets the session. The callback's
      // extra period was cleared along with the drain, which left that reset,
      // and every later query, waiting on the callback -- with no bound at all
      // here, and for failoverMaxDurationMs otherwise.
      vi.useFakeTimers();
      try {
        const { session, primary, replacement, releaseCallback } =
          await cancelPastDrainInViewCallback(false);
        let outcome: unknown = "pending";
        void session.query("select 2").then(
          () => (outcome = "started"),
          (error: unknown) => (outcome = error),
        );
        await vi.advanceTimersByTimeAsync(10);
        primary.drop();
        await vi.advanceTimersByTimeAsync(39);
        expect(outcome).toBe("pending");

        await vi.advanceTimersByTimeAsync(1);
        expect(outcome).toMatchObject({
          name: "QwpEgressQueryCancelTimeoutError",
        });
        expect(replacement.sent).toEqual([]);
        releaseCallback();
        await session.close();
      } finally {
        vi.useRealTimers();
      }
    });

    it("reconnects once a result-view callback returns within another period in which the connection is lost", async () => {
      vi.useFakeTimers();
      try {
        const { session, primary, replacement, resets, releaseCallback } =
          await cancelPastDrainInViewCallback(false);
        const next = session.query("select 2");
        await vi.advanceTimersByTimeAsync(10);
        primary.drop();
        await vi.advanceTimersByTimeAsync(15);
        // The reconnect's reset waits for the callback.
        expect(replacement.sent).toEqual([]);

        releaseCallback();
        await vi.advanceTimersByTimeAsync(0);
        const started = await next;
        // The retired query is dropped rather than replayed, and the bound it
        // was held under ends with it: the session outlives that deadline.
        expect(resets).toEqual([]);
        expect(kinds(replacement)).toEqual([QWP_EGRESS_MESSAGE.QUERY_REQUEST]);
        expect(requestIdOf(replacement.sent[0])).toBe(started.requestId);
        await vi.advanceTimersByTimeAsync(50);
        replacement.receive(resultEnd(started.requestId));
        await expect(started.completion).resolves.toMatchObject({
          kind: "result-end",
        });
        await session.close();
      } finally {
        vi.useRealTimers();
      }
    });

    it("replaces the connection once a result-view callback returns within another period", async () => {
      vi.useFakeTimers();
      try {
        const { session, replacement, resets, releaseCallback, primaryClosed } =
          await cancelPastDrainInViewCallback(false);
        const next = session.query("select 2");
        await vi.advanceTimersByTimeAsync(25);
        // The connection is replaced only after the callback returns.
        expect(primaryClosed()).toBeUndefined();

        releaseCallback();
        await vi.advanceTimersByTimeAsync(0);
        expect(primaryClosed()).toMatchObject({
          code: 1000,
          reason: "QWP cancellation drain timed out",
        });
        const started = await next;
        expect(resets).toEqual([]);
        expect(kinds(replacement)).toEqual([QWP_EGRESS_MESSAGE.QUERY_REQUEST]);
        expect(requestIdOf(replacement.sent[0])).toBe(started.requestId);
        replacement.receive(resultEnd(started.requestId));
        await expect(started.completion).resolves.toMatchObject({
          kind: "result-end",
        });
        await session.close();
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps the connection when the server ends the query while a result-view callback holds it", async () => {
      // The server answered within the bound; only the callback held up the
      // terminal. Once it returns, the connection has drained.
      vi.useFakeTimers();
      try {
        const {
          session,
          primary,
          replacement,
          releaseCallback,
          primaryClosed,
        } = await cancelPastDrainInViewCallback(true);
        const next = session.query("select 2");
        releaseCallback();
        await vi.advanceTimersByTimeAsync(0);
        const started = await next;
        expect(primaryClosed()).toBeUndefined();
        expect(replacement.sent).toEqual([]);
        expect(requestIdOf(primary.sent.at(-1)!)).toBe(started.requestId);
        primary.receive(resultEnd(started.requestId));
        await expect(started.completion).resolves.toMatchObject({
          kind: "result-end",
        });
        await session.close();
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps reading a replaced connection until it closes", async () => {
      // A server streaming a result does not read its socket, so it answers no
      // closing handshake, and the old connection keeps receiving until its
      // close times out. Left unread, all of that piled up in its queue.
      class LingeringConnection extends FakeConnection {
        read = 0;

        constructor(endpoint: string) {
          super(endpoint);
          const source = this.messages;
          (this as { messages: AsyncIterable<Uint8Array> }).messages = {
            [Symbol.asyncIterator]: () => {
              const iterator = source[Symbol.asyncIterator]();
              return {
                next: async () => {
                  const next = await iterator.next();
                  if (!next.done) this.read++;
                  return next;
                },
              };
            },
          };
        }

        // The closing handshake stays pending, as the server never reads it.
        override close(): Promise<void> {
          return Promise.resolve();
        }
      }
      vi.useFakeTimers();
      try {
        const primary = new LingeringConnection("primary");
        const replacement = new FakeConnection("secondary");
        let opened = 0;
        const session = await connectQwpEgressSession(
          async () => {
            const connection = opened++ === 0 ? primary : replacement;
            queueMicrotask(() =>
              connection.receive(serverInfo(connection.endpoint)),
            );
            return connection;
          },
          {
            cancelDrainTimeoutMs: 50,
            reconnect: {
              failoverMaxAttempts: 1,
              failoverBackoffInitialMs: 0,
              failoverBackoffMaxMs: 0,
            },
          },
        );
        const query = await session.query("select * from x");
        primary.receive(emptyResultBatch(query.requestId));
        await query.cancel();
        await vi.advanceTimersByTimeAsync(50);
        await expect(query.completion).rejects.toMatchObject({
          name: "QwpEgressQueryCancelTimeoutError",
        });
        expect(opened).toBe(2);

        const read = primary.read;
        for (let sequence = 1; sequence <= 100; sequence++) {
          primary.receive(emptyResultBatch(query.requestId, sequence));
        }
        await vi.advanceTimersByTimeAsync(0);
        expect(primary.read).toBe(read + 100);

        primary.drop();
        const next = await session.query("select 2");
        replacement.receive(resultEnd(next.requestId));
        await next.completion;
        await session.close();
      } finally {
        vi.useRealTimers();
      }
    });

    it("replaces the connection a reconnect installs when the drain bound expires during its replay", async () => {
      // The bound restarts once a reconnect has restored the session, but the
      // reconnect installs its connection only after the replayed request has
      // been sent. A bound that expired in between found no connection to
      // replace: the cancelled query then held the session with no bound at
      // all, and a query without a timeout of its own waited until the server
      // ended the replayed one.
      vi.useFakeTimers();
      try {
        const primary = new FakeConnection("primary");
        const replacement = new FakeConnection("secondary");
        const third = new FakeConnection("tertiary");
        const connections = [primary, replacement, third];
        let opened = 0;
        const session = await connectQwpEgressSession(
          async () => {
            const connection = connections[opened++];
            queueMicrotask(() =>
              connection.receive(serverInfo(connection.endpoint)),
            );
            return connection;
          },
          {
            cancelDrainTimeoutMs: 50,
            reconnect: {
              failoverMaxAttempts: 1,
              failoverBackoffInitialMs: 0,
              failoverBackoffMaxMs: 0,
            },
          },
        );
        const query = await session.query("select * from x");
        const completion = query.completion.catch((error: unknown) => error);
        primary.receive(emptyResultBatch(query.requestId));
        await query.cancel();
        // The replacement takes longer than the bound to accept the replay.
        let releaseReplay!: () => void;
        const replayHeld = new Promise<void>((resolve) => {
          releaseReplay = resolve;
        });
        replacement.onSend = (payload) =>
          payload[0] === QWP_EGRESS_MESSAGE.QUERY_REQUEST
            ? replayHeld
            : Promise.resolve();
        primary.drop();
        await vi.advanceTimersByTimeAsync(0);
        expect(kinds(replacement)).toEqual([QWP_EGRESS_MESSAGE.QUERY_REQUEST]);

        await vi.advanceTimersByTimeAsync(50);
        await expect(completion).resolves.toMatchObject({
          name: "QwpEgressQueryCancelTimeoutError",
          requestId: query.requestId,
          timeoutMs: 50,
        });
        releaseReplay();
        await vi.advanceTimersByTimeAsync(0);
        // The connection the reconnect installed is replaced in turn, and the
        // cancelled query is not replayed onto the next one.
        expect(opened).toBe(3);
        await expect(replacement.closed).resolves.toMatchObject({
          code: 1000,
          reason: "QWP cancellation drain timed out",
        });

        const next = await session.query("select 2");
        expect(kinds(third)).toEqual([QWP_EGRESS_MESSAGE.QUERY_REQUEST]);
        expect(requestIdOf(third.sent[0])).toBe(next.requestId);
        third.receive(resultEnd(next.requestId));
        await expect(next.completion).resolves.toMatchObject({
          kind: "result-end",
        });
        await session.close();
      } finally {
        vi.useRealTimers();
      }
    });

    it.each([false, true])(
      "keeps the clean connection when a retired query's replay fails (next query waiting: %s)",
      async (nextQueryWaiting) => {
        vi.useFakeTimers();
        try {
          const primary = new FakeConnection("primary");
          const replacement = new FakeConnection("secondary");
          const third = new FakeConnection("tertiary");
          const fourth = new FakeConnection("quaternary");
          const connections = [primary, replacement, third, fourth];
          const closeThird = vi.spyOn(third, "close");
          const resets: bigint[] = [];
          const events: QwpReconnectEvent[] = [];
          let opened = 0;
          const session = await connectQwpEgressSession(
            async () => {
              const connection = connections[opened++];
              queueMicrotask(() =>
                connection.receive(serverInfo(connection.endpoint)),
              );
              return connection;
            },
            {
              cancelDrainTimeoutMs: 50,
              reconnect: {
                failoverMaxAttempts: 3,
                failoverBackoffInitialMs: 0,
                failoverBackoffMaxMs: 0,
                onEvent: (event) => void events.push(event),
              },
              onFailoverReset: (event) => void resets.push(event.requestId),
            },
          );
          const query = await session.query("select * from x");
          const completion = query.completion.catch((error: unknown) => error);
          await query.cancel();

          let rejectReplay!: (error: Error) => void;
          const replayHeld = new Promise<void>((_resolve, reject) => {
            rejectReplay = reject;
          });
          replacement.onSend = (payload) =>
            payload[0] === QWP_EGRESS_MESSAGE.QUERY_REQUEST
              ? replayHeld
              : Promise.resolve();
          primary.drop();
          await vi.advanceTimersByTimeAsync(0);
          expect(kinds(replacement)).toEqual([
            QWP_EGRESS_MESSAGE.QUERY_REQUEST,
          ]);

          // The drain expires while the reconnect is still sending the
          // replay. Its replacement request waits for that reconnect.
          await vi.advanceTimersByTimeAsync(50);
          await expect(completion).resolves.toMatchObject({
            name: "QwpEgressQueryCancelTimeoutError",
            requestId: query.requestId,
            timeoutMs: 50,
          });
          const waiting = nextQueryWaiting
            ? session.query("select 2")
            : undefined;

          // This attempt fails, so the next one drops the retired query
          // instead of replaying it. The waiting replacement must not close
          // that clean connection, whether idle or carrying a new query.
          rejectReplay(new QwpSendClosedError());
          await vi.advanceTimersByTimeAsync(10);
          expect(opened).toBe(3);
          expect(closeThird).not.toHaveBeenCalled();
          expect(resets).toEqual([query.requestId]);
          expect(kinds(fourth)).toEqual([]);
          expect(events.map((event) => event.kind)).toEqual([
            QWP_RECONNECT_EVENT_KIND.CONNECTED,
            QWP_RECONNECT_EVENT_KIND.DISCONNECTED,
            QWP_RECONNECT_EVENT_KIND.ENDPOINT_ATTEMPT_FAILED,
            QWP_RECONNECT_EVENT_KIND.FAILED_OVER,
          ]);
          if (!nextQueryWaiting) expect(kinds(third)).toEqual([]);

          const next = await (waiting ?? session.query("select 2"));
          expect(kinds(third)).toEqual([QWP_EGRESS_MESSAGE.QUERY_REQUEST]);
          expect(requestIdOf(third.sent[0])).toBe(next.requestId);
          third.receive(resultEnd(next.requestId));
          await expect(next.completion).resolves.toMatchObject({
            kind: "result-end",
          });
          expect(closeThird).not.toHaveBeenCalled();
          await session.close();
        } finally {
          vi.useRealTimers();
        }
      },
    );

    it("lets a terminal that arrived before the connection was lost decide an expired query", async () => {
      vi.useFakeTimers();
      try {
        const { session, primary, replacement, releaseReplacement, resets } =
          await sessionWithHeldReplacement();
        let enterCallback!: () => void;
        const callbackEntered = new Promise<void>((resolve) => {
          enterCallback = resolve;
        });
        let releaseCallback!: () => void;
        const callbackReleased = new Promise<void>((resolve) => {
          releaseCallback = resolve;
        });
        const query = await session.queryViews(
          "select * from x",
          async () => {
            enterCallback();
            await callbackReleased;
          },
          { timeoutMs: 25 },
        );
        primary.receive(emptyResultBatch(query.requestId));
        await callbackEntered;
        await vi.advanceTimersByTimeAsync(25);

        // The server completes past the deadline while the session still
        // waits on the callback, and then the connection goes.
        primary.receive(resultEnd(query.requestId));
        await vi.advanceTimersByTimeAsync(0);
        primary.drop();
        await vi.advanceTimersByTimeAsync(0);
        releaseCallback();
        // The batch reached the callback before the deadline, so the result
        // is complete.
        await expect(query.completion).resolves.toMatchObject({
          kind: "result-end",
        });

        releaseReplacement();
        const next = await session.query("select 2");
        expect(resets).toEqual([]);
        expect(kinds(replacement)).toEqual([QWP_EGRESS_MESSAGE.QUERY_REQUEST]);
        replacement.receive(resultEnd(next.requestId));
        await next.completion;
        await session.close();
      } finally {
        vi.useRealTimers();
      }
    });

    it("withdraws a request whose timeout expires while a reconnect holds it", async () => {
      vi.useFakeTimers();
      try {
        const { session, primary, replacement, releaseReplacement, resets } =
          await sessionWithHeldReplacement();
        primary.drop();
        await vi.advanceTimersByTimeAsync(0);
        const querying = session
          .query("select 1", { timeoutMs: 25 })
          .catch((error: unknown) => error);

        await vi.advanceTimersByTimeAsync(25);
        // Released at its deadline rather than when the connection returns.
        await expect(querying).resolves.toMatchObject({
          name: "QwpEgressQueryTimeoutError",
          timeoutMs: 25,
        });

        releaseReplacement();
        const next = await session.query("select 2");
        // Its request never reached the replacement connection.
        expect(kinds(replacement)).toEqual([QWP_EGRESS_MESSAGE.QUERY_REQUEST]);
        expect(requestIdOf(replacement.sent[0])).toBe(next.requestId);
        expect(resets).toEqual([]);
        replacement.receive(resultEnd(next.requestId));
        await next.completion;
        await session.close();
      } finally {
        vi.useRealTimers();
      }
    });

    it("releases an iterator returning credit when the timeout expires during the outage", async () => {
      // With flow control on, next() first returns the credit of the batch it
      // consumed. Without a connection that CREDIT waits for the replacement,
      // and next() used to wait with it: until the reconnect settled, up to
      // failoverMaxDurationMs after completion had reported the timeout.
      vi.useFakeTimers();
      try {
        const { session, primary, replacement, releaseReplacement, resets } =
          await sessionWithHeldReplacement();
        const query = await session.query("select * from x", {
          timeoutMs: 25,
          initialCredit: 1 << 20,
        });
        const completion = query.completion.catch((error: unknown) => error);
        const iterator = query[Symbol.asyncIterator]();
        primary.receive(emptyResultBatch(query.requestId));
        await expect(iterator.next()).resolves.toMatchObject({ done: false });

        primary.drop();
        await vi.advanceTimersByTimeAsync(0);
        let advanced: unknown = "pending";
        void iterator.next().then(
          (result) => (advanced = result),
          (error: unknown) => (advanced = error),
        );
        await vi.advanceTimersByTimeAsync(25);
        await expect(completion).resolves.toMatchObject({
          name: "QwpEgressQueryTimeoutError",
          requestId: query.requestId,
        });
        await vi.advanceTimersByTimeAsync(0);
        // Released with the timeout at the deadline, while the replacement
        // connection is still being held back.
        expect(advanced).toMatchObject({
          name: "QwpEgressQueryTimeoutError",
          requestId: query.requestId,
        });

        releaseReplacement();
        const next = await session.query("select 2");
        expect(resets).toEqual([]);
        replacement.receive(resultEnd(next.requestId));
        await expect(next.completion).resolves.toMatchObject({
          kind: "result-end",
        });
        await session.close();
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

describe("QWP Node file replay store", () => {
  const directories: string[] = [];

  afterEach(async () => {
    await Promise.all(
      directories
        .splice(0)
        .map((directory) => rm(directory, { recursive: true, force: true })),
    );
  });

  async function trackedDirectory(): Promise<string> {
    const directory = await createTemporaryDirectory();
    directories.push(directory);
    return directory;
  }

  it("validates durability, checkpoint, and disk-backpressure controls", async () => {
    const directory = await trackedDirectory();

    expect(
      () =>
        new QwpNodeFileReplayStore({
          directory,
          durability: "unsupported" as "append",
        }),
    ).toThrow(/unsupported store-and-forward durability/);
    expect(
      () =>
        new QwpNodeFileReplayStore({
          directory,
          backpressurePolicy: "unsupported" as "error",
        }),
    ).toThrow(/unsupported store-and-forward backpressurePolicy/);
    expect(
      () => new QwpNodeFileReplayStore({ directory, checkpointIntervalMs: 1 }),
    ).toThrow(/requires durability='periodic'/);
    expect(
      () =>
        new QwpNodeFileReplayStore({
          directory,
          durability: QWP_SF_DURABILITY.PERIODIC,
          checkpointIntervalMs: 0,
        }),
    ).toThrow(/checkpointIntervalMs must be a positive safe integer/);
    expect(
      () => new QwpNodeFileReplayStore({ directory, appendDeadlineMs: 0 }),
    ).toThrow(/appendDeadlineMs must be a positive safe integer/);
    expect(
      () => new QwpNodeFileReplayStore({ directory, maxSegmentBytes: 0 }),
    ).toThrow(/maxSegmentBytes must be a positive safe integer/);

    const segmented = new QwpNodeFileReplayStore({
      directory,
      maxSegmentBytes: 2,
    });
    await segmented.load();
    await expect(
      segmented.append({
        frameSequence: 0n,
        payload: Uint8Array.of(1, 2, 3),
      }),
    ).rejects.toBeInstanceOf(QwpReplayStoreSegmentTooLargeError);
    await segmented.close();

    // A typed storeAndForward object with nothing set gets the connect
    // string's defaults: page-cache durability, and appends that wait out a
    // full journal.
    const defaults = new QwpNodeFileReplayStore({ directory });
    expect(defaults.metrics).toMatchObject({
      durability: QWP_SF_DURABILITY.MEMORY,
      backpressurePolicy: QWP_SF_BACKPRESSURE_POLICY.WAIT,
      totalCheckpoints: 0,
      totalBackpressureStalls: 0,
    });
    await defaults.close();
  });

  it("bounds retained segment handles during rotation and recovery", async () => {
    const directory = await trackedDirectory();
    const first = new QwpNodeFileReplayStore({
      directory,
      maxSegmentBytes: 1,
    });
    const openSegmentHandles = (store: QwpNodeFileReplayStore) =>
      [
        ...(
          store as unknown as {
            segments: Map<unknown, { handle?: unknown }>;
          }
        ).segments.values(),
      ].filter((segment) => segment.handle !== undefined).length;

    await first.loadReferences();
    for (let sequence = 0n; sequence < 12n; sequence++) {
      await first.append({
        frameSequence: sequence,
        payload: Uint8Array.of(Number(sequence)),
      });
      expect(openSegmentHandles(first)).toBeLessThanOrEqual(1);
    }
    expect(first.metrics.pendingSegments).toBe(12);
    await first.close();

    const probe = await open(join(directory, ".handle-prototype"), "w+");
    const fileHandlePrototype = Object.getPrototypeOf(probe) as {
      read(...args: unknown[]): Promise<unknown>;
    };
    await probe.close();
    await unlink(join(directory, ".handle-prototype"));
    const observedScanHandles = new Set<object>();
    const patchedHandles = new WeakSet<object>();
    let peakScanHandles = 0;
    const originalRead = fileHandlePrototype.read;
    const read = vi
      .spyOn(fileHandlePrototype, "read")
      .mockImplementation(function (this: object, ...args: unknown[]) {
        const handle = this as object & { close(): Promise<void> };
        observedScanHandles.add(handle);
        if (!patchedHandles.has(handle)) {
          patchedHandles.add(handle);
          const originalClose = handle.close.bind(handle);
          handle.close = async () => {
            try {
              await originalClose();
            } finally {
              observedScanHandles.delete(handle);
            }
          };
        }
        peakScanHandles = Math.max(peakScanHandles, observedScanHandles.size);
        return originalRead.apply(this, args);
      });

    const recovered = new QwpNodeFileReplayStore({
      directory,
      maxSegmentBytes: 1,
    });
    let references: readonly QwpIngressReplayReference[] = [];
    try {
      references = await recovered.loadReferences();
    } finally {
      read.mockRestore();
    }
    expect(references).toHaveLength(12);
    // The lock plus the one segment currently being scanned stay bounded; the
    // previous implementation retained all twelve scan handles until this
    // method had finished scanning the complete backlog.
    expect(peakScanHandles).toBeLessThanOrEqual(3);
    expect(openSegmentHandles(recovered)).toBeLessThanOrEqual(1);
    for (const reference of references) {
      await expect(
        recovered.readPayload(reference.frameSequence),
      ).resolves.toEqual(Uint8Array.of(Number(reference.frameSequence)));
      expect(openSegmentHandles(recovered)).toBeLessThanOrEqual(1);
    }
    await recovered.close();
  });

  it("retries a post-write dictionary sync at the same file offset", async () => {
    const directory = await trackedDirectory();
    const store = new QwpNodeFileReplayStore({
      directory,
      durability: QWP_SF_DURABILITY.APPEND,
      appendDeadlineMs: 2_500,
    });
    await store.loadReferences();
    await store.appendSymbolDictionary(0, ["alpha"]);

    const probe = await open(join(directory, ".sync-prototype"), "w+");
    const fileHandlePrototype = Object.getPrototypeOf(probe) as {
      sync(): Promise<void>;
    };
    await probe.close();
    await unlink(join(directory, ".sync-prototype"));
    const sync = vi
      .spyOn(fileHandlePrototype, "sync")
      .mockRejectedValueOnce(
        Object.assign(new Error("sync interrupted"), { code: "EIO" }),
      );
    try {
      await expect(
        store.appendSymbolDictionary(1, ["beta"]),
      ).resolves.toBeUndefined();
      expect(sync).toHaveBeenCalledTimes(2);
    } finally {
      sync.mockRestore();
    }
    await store.append({ frameSequence: 0n, payload: Uint8Array.of(7) });
    await store.close();

    const recovered = new QwpNodeFileReplayStore({ directory });
    await expect(recovered.loadReferences()).resolves.toEqual([
      { frameSequence: 0n, payloadLength: 1 },
    ]);
    await expect(recovered.loadSymbolDictionary()).resolves.toEqual([
      "alpha",
      "beta",
    ]);
    await expect(recovered.readPayload(0n)).resolves.toEqual(Uint8Array.of(7));
    await recovered.close();
  });

  it("shares portable directory-sync error handling with the maintenance worker", async () => {
    // One platform-independent allowlist: a directory handle that cannot be
    // synced at all is not a durability failure, but ENOENT and EIO are, and
    // the worker used to swallow every error on win32.
    for (const code of ["EINVAL", "ENOTSUP", "EISDIR"]) {
      expect(
        isIgnorableQwpDirectorySyncError(
          Object.assign(new Error(code), { code }),
        ),
      ).toBe(true);
    }
    for (const code of ["ENOENT", "EIO", undefined]) {
      expect(
        isIgnorableQwpDirectorySyncError(
          Object.assign(new Error(String(code)), { code }),
        ),
      ).toBe(false);
    }

    const directory = await trackedDirectory();
    await expect(
      qwpSegmentMaintenanceWorker.syncDirectory(join(directory, "missing")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    // A failed request is isolated; the shared worker still processes the next
    // maintenance barrier rather than fencing all later store operations.
    await expect(
      qwpSegmentMaintenanceWorker.syncDirectory(directory),
    ).resolves.toBeUndefined();
  });

  it("refuses to quarantine a slot acquired by a successor", async () => {
    const directory = await trackedDirectory();
    const successor = new QwpNodeFileReplayStore({ directory });
    await successor.load();
    await successor.append({ frameSequence: 0n, payload: Uint8Array.of(1) });

    await expect(
      quarantineQwpNodeReplayStore(directory, new Error("predecessor failed")),
    ).rejects.toBeInstanceOf(QwpReplayStoreLockedError);
    await expect(stat(directory)).resolves.toBeDefined();
    await expect(
      successor.append({ frameSequence: 1n, payload: Uint8Array.of(2) }),
    ).resolves.toBeUndefined();
    expect(successor.metrics.pendingRecords).toBe(2);
    await successor.close();
  });

  it("survives restart and deletes only the acknowledged prefix", async () => {
    const directory = await trackedDirectory();
    const first = new QwpNodeFileReplayStore({ directory });
    await expect(first.load()).resolves.toEqual([]);
    await first.append({ frameSequence: 0n, payload: Uint8Array.of(1, 2) });
    await first.append({ frameSequence: 1n, payload: Uint8Array.of(3, 4) });
    await first.close();
    expect(await assignedReplaySegments(directory)).toHaveLength(1);

    const second = new QwpNodeFileReplayStore({ directory });
    await expect(second.load()).resolves.toEqual([
      { frameSequence: 0n, payload: Uint8Array.of(1, 2) },
      { frameSequence: 1n, payload: Uint8Array.of(3, 4) },
    ]);
    await second.acknowledgeThrough(0n);
    await second.close();
    expect(await readdir(directory)).toEqual(
      expect.arrayContaining([".ack-watermark"]),
    );

    const third = new QwpNodeFileReplayStore({ directory });
    await expect(third.load()).resolves.toEqual([
      { frameSequence: 1n, payload: Uint8Array.of(3, 4) },
    ]);
    await third.close();
  });

  it("indexes recovered frames without materializing their payloads", async () => {
    const directory = await trackedDirectory();
    const seed = new QwpNodeFileReplayStore({ directory });
    await seed.load();
    await seed.append({
      frameSequence: 0n,
      payload: Uint8Array.of(1, 2, 3),
    });
    await seed.append({ frameSequence: 1n, payload: Uint8Array.of(4) });
    await seed.close();

    const recovered = new QwpNodeFileReplayStore({ directory });
    await expect(recovered.loadReferences()).resolves.toEqual([
      { frameSequence: 0n, payloadLength: 3 },
      { frameSequence: 1n, payloadLength: 1 },
    ]);
    await expect(recovered.readPayload(1n)).resolves.toEqual(Uint8Array.of(4));
    await expect(recovered.readPayload(2n)).rejects.toThrow(
      /frame is not available/,
    );
    await recovered.close();
  });

  it("validates a recovered payload again when lazy replay reads it", async () => {
    const directory = await trackedDirectory();
    const seed = new QwpNodeFileReplayStore({ directory });
    await seed.load();
    await seed.append({
      frameSequence: 0n,
      payload: Uint8Array.of(1, 2, 3, 4),
    });
    await seed.close();

    const recovered = new QwpNodeFileReplayStore({ directory });
    await expect(recovered.loadReferences()).resolves.toEqual([
      { frameSequence: 0n, payloadLength: 4 },
    ]);
    const [segment] = await assignedReplaySegments(directory);
    const file = await open(join(directory, segment), "r+");
    try {
      await file.write(Uint8Array.of(0xff), 0, 1, 24 + 8);
      await file.sync();
    } finally {
      await file.close();
    }

    await expect(recovered.readPayload(0n)).rejects.toBeInstanceOf(
      QwpReplayStoreCorruptionError,
    );
    await recovered.close();
  });

  it("preserves lazy-read corruption when closing its handle also fails", async () => {
    const directory = await trackedDirectory();
    const seed = new QwpNodeFileReplayStore({
      directory,
      maxSegmentBytes: 1,
    });
    await seed.loadReferences();
    await seed.append({ frameSequence: 0n, payload: Uint8Array.of(1) });
    await seed.append({ frameSequence: 1n, payload: Uint8Array.of(2) });
    await seed.close();

    const recovered = new QwpNodeFileReplayStore({
      directory,
      maxSegmentBytes: 1,
    });
    await recovered.loadReferences();
    const [inactiveSegment] = await assignedReplaySegments(directory);
    const file = await open(join(directory, inactiveSegment), "r+");
    const fileHandlePrototype = Object.getPrototypeOf(file) as {
      read(...args: unknown[]): Promise<unknown>;
    };
    await file.write(Uint8Array.of(0xff), 0, 1, 24 + 8);
    await file.sync();
    await file.close();

    const originalRead = fileHandlePrototype.read;
    let patched = false;
    const read = vi
      .spyOn(fileHandlePrototype, "read")
      .mockImplementation(function (this: object, ...args: unknown[]) {
        const handle = this as object & { close(): Promise<void> };
        if (!patched) {
          patched = true;
          const originalClose = handle.close.bind(handle);
          handle.close = async () => {
            await originalClose();
            throw Object.assign(new Error("close failed"), { code: "EIO" });
          };
        }
        return originalRead.apply(this, args);
      });
    try {
      await expect(recovered.readPayload(0n)).rejects.toMatchObject({
        name: "QwpReplayStoreCorruptionError",
        retryable: false,
      });
    } finally {
      read.mockRestore();
    }
    await recovered.close();
  });

  it("ignores an ack-watermark slot whose checksum does not match", async () => {
    const directory = await trackedDirectory();
    const store = new QwpNodeFileReplayStore({ directory, maxSegmentBytes: 1 });
    await store.load();
    for (let sequence = 0n; sequence < 4n; sequence++) {
      await store.append({
        frameSequence: sequence,
        payload: Uint8Array.of(Number(sequence)),
      });
    }
    // Two acknowledgements fill both alternating slots, the second carrying the
    // higher generation and the live watermark.
    await store.acknowledgeThrough(0n);
    await store.acknowledgeThrough(1n);
    await store.close();

    // Tear the winning slot the way a crash between write and fsync would:
    // move the watermark past every retained frame and leave its CRC32C stale.
    // Without the checksum this record still wins on generation, and its
    // watermark retires frames the server never acknowledged -- silent data
    // loss on exactly the crash-recovery path store-and-forward exists for.
    const ackPath = join(directory, ".ack-watermark");
    const bytes = await readFile(ackPath);
    const slotSize = 4 * 1024;
    const winner =
      bytes.readBigInt64LE(8) >= bytes.readBigInt64LE(slotSize + 8)
        ? 0
        : slotSize;
    bytes.writeBigInt64LE(9n, winner + 16);
    await writeFile(ackPath, bytes);

    // The checksum rejects it, so recovery falls back to the intact slot, whose
    // watermark is older than the segments on disk. That mismatch is caught and
    // the journal is quarantined -- fail closed. Accepting the torn record
    // instead would have resolved, silently dropping frames 2 and 3.
    const recovered = new QwpNodeFileReplayStore({ directory });
    await expect(recovered.load()).rejects.toBeInstanceOf(
      QwpReplayStoreCorruptionError,
    );
    await recovered.close();
  });

  it("recovers from a transient background maintenance failure", async () => {
    const directory = await trackedDirectory();
    const store = new QwpNodeFileReplayStore({ directory, maxSegmentBytes: 1 });
    await store.load();
    for (let sequence = 0n; sequence < 3n; sequence++) {
      await store.append({
        frameSequence: sequence,
        payload: Uint8Array.of(Number(sequence)),
      });
    }

    // Trimming an emptied segment is background work. Fail it once, the way a
    // briefly read-only or full filesystem, or a restarted maintenance worker,
    // would. The spy falls back to the real implementation afterwards, so the
    // condition is genuinely transient.
    const unlink = vi
      .spyOn(qwpSegmentMaintenanceWorker, "unlink")
      .mockRejectedValueOnce(
        Object.assign(new Error("EACCES: permission denied"), {
          code: "EACCES",
        }),
      );

    await store.acknowledgeThrough(0n);
    await vi.waitFor(() => expect(unlink).toHaveBeenCalled());

    // The failure must not latch. Before the fix it was cleared only by
    // close(), so every later append, acknowledgeThrough and readPayload threw
    // the trim error for the rest of the process lifetime.
    // waitFor surfaces the store's own error if it never recovers, so a
    // regression reports the latched trim failure rather than a bare timeout.
    await vi.waitFor(() => store.loadSymbolDictionary(), {
      timeout: 4_000,
      interval: 100,
    });
    await expect(
      store.append({ frameSequence: 3n, payload: Uint8Array.of(3) }),
    ).resolves.toBeUndefined();
    await expect(store.acknowledgeThrough(1n)).resolves.toBeUndefined();

    unlink.mockRestore();
    await store.close();
  }, 15_000);

  it("retries append-mode maintenance finalization after its directory sync fails", async () => {
    const directory = await trackedDirectory();
    const store = new QwpNodeFileReplayStore({
      directory,
      maxSegmentBytes: 1,
      durability: QWP_SF_DURABILITY.APPEND,
    });
    await store.load();
    for (let sequence = 0n; sequence < 3n; sequence++) {
      await store.append({
        frameSequence: sequence,
        payload: Uint8Array.of(Number(sequence)),
      });
    }
    const syncDirectory = vi
      .spyOn(qwpSegmentMaintenanceWorker, "syncDirectory")
      .mockRejectedValueOnce(new Error("transient directory sync failure"));
    const internals = store as unknown as {
      pendingTrimSegments: unknown[];
      maintenanceFinalizationPending: boolean;
      maintenanceFailure?: unknown;
    };

    await store.acknowledgeThrough(2n);
    await vi.waitFor(() => {
      expect(internals.pendingTrimSegments).toHaveLength(0);
      expect(internals.maintenanceFinalizationPending).toBe(true);
      expect(internals.maintenanceFailure).toBeDefined();
    });
    await vi.waitFor(
      () => {
        expect(syncDirectory.mock.calls.length).toBeGreaterThanOrEqual(2);
        expect(internals.maintenanceFinalizationPending).toBe(false);
        expect(internals.maintenanceFailure).toBeUndefined();
      },
      { timeout: 4_000, interval: 100 },
    );
    await expect(
      store.append({ frameSequence: 3n, payload: Uint8Array.of(3) }),
    ).resolves.toBeUndefined();

    syncDirectory.mockRestore();
    await store.close();
  }, 10_000);

  it.each([
    QWP_SF_DURABILITY.APPEND,
    QWP_SF_DURABILITY.PERIODIC,
    QWP_SF_DURABILITY.MEMORY,
  ])(
    "retries empty-queue %s ACK finalization",
    async (durability) => {
      const directory = await trackedDirectory();
      const store = new QwpNodeFileReplayStore({
        directory,
        maxSegmentBytes: 1,
        durability,
      });
      await store.load();
      for (let sequence = 0n; sequence < 3n; sequence++) {
        await store.append({
          frameSequence: sequence,
          payload: Uint8Array.of(Number(sequence)),
        });
      }
      const internals = store as unknown as {
        pendingTrimSegments: unknown[];
        maintenanceFinalizationPending: boolean;
        maintenanceFailure?: unknown;
        removeAcknowledgedThrough(): Promise<void>;
      };
      const removeAcknowledgedThrough = vi
        .spyOn(internals, "removeAcknowledgedThrough")
        .mockRejectedValueOnce(new Error("transient ACK cleanup failure"));

      await store.acknowledgeThrough(2n);
      await vi.waitFor(() => {
        expect(internals.pendingTrimSegments).toHaveLength(0);
        expect(internals.maintenanceFinalizationPending).toBe(true);
        expect(internals.maintenanceFailure).toBeDefined();
      });
      await vi.waitFor(
        () => {
          expect(removeAcknowledgedThrough.mock.calls.length).toBeGreaterThan(
            1,
          );
          expect(internals.maintenanceFinalizationPending).toBe(false);
          expect(internals.maintenanceFailure).toBeUndefined();
        },
        { timeout: 4_000, interval: 100 },
      );
      await expect(
        stat(join(directory, ".ack-watermark")),
      ).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(
        store.append({ frameSequence: 3n, payload: Uint8Array.of(3) }),
      ).resolves.toBeUndefined();

      removeAcknowledgedThrough.mockRestore();
      await store.close();
    },
    10_000,
  );

  it("keeps the producer alive when that failure surfaces while applying an ACK", async () => {
    // The test above proves the store self-heals. Nothing connected that to
    // the connection, which reached the parked failure through
    // assertReady() on the next ACK and ran failTerminal() -- permanent, so a
    // filesystem hiccup of about a second ended a healthy producer for the
    // rest of the process lifetime.
    const directory = await trackedDirectory();
    const store = new QwpNodeFileReplayStore({ directory, maxSegmentBytes: 1 });
    const connections: FakeConnection[] = [];
    const session = await QwpIngressSession.connect(
      async () => {
        // A fresh connection per attempt; handing back a closed one makes the
        // transport look like it keeps dying and trips poison escalation.
        const next = new FakeConnection(`endpoint-${connections.length}`);
        connections.push(next);
        return next;
      },
      { replayStore: store, reconnect: {} },
    );

    for (let sequence = 0; sequence < 3; sequence++) {
      await session.publishFrame(Uint8Array.of(sequence));
    }

    const unlink = vi
      .spyOn(qwpSegmentMaintenanceWorker, "unlink")
      .mockRejectedValueOnce(
        Object.assign(new Error("EACCES: permission denied"), {
          code: "EACCES",
        }),
      );

    // The first ACK schedules the trim that fails; the parked failure then
    // surfaces out of the store on the next one.
    connections[0].receive(ingressResponse(QWP_STATUS.OK, 0n));
    await vi.waitFor(() => expect(unlink).toHaveBeenCalled());
    connections[0].receive(ingressResponse(QWP_STATUS.OK, 1n));

    // A reconnect, not a terminal latch. Default backoff bounds the attempts
    // to the second or so the store needs to clear the failure.
    await vi.waitFor(() => expect(connections.length).toBeGreaterThan(1), {
      timeout: 5_000,
    });
    unlink.mockRestore();
    await vi.waitFor(() => store.loadSymbolDictionary(), {
      timeout: 5_000,
      interval: 100,
    });

    await expect(
      session.publishFrame(Uint8Array.of(9)),
    ).resolves.toBeUndefined();
    await session.close().catch(() => undefined);
    await store.close().catch(() => undefined);
  }, 20_000);

  it.each([
    QWP_SF_DURABILITY.APPEND,
    QWP_SF_DURABILITY.PERIODIC,
    QWP_SF_DURABILITY.MEMORY,
  ])(
    "preserves a possibly published %s hot spare for recovery",
    async (durability) => {
      const directory = await trackedDirectory();
      const store = new QwpNodeFileReplayStore({
        directory,
        durability,
      });
      await store.load();
      await store.append({ frameSequence: 0n, payload: Uint8Array.of(7) });
      const internals = store as unknown as {
        hotSpare?: { path: string };
        activateHotSpare(firstSequence: bigint): Promise<unknown>;
        advanceManifestForActivation(firstSequence: bigint): Promise<void>;
      };
      await vi.waitFor(() => expect(internals.hotSpare).toBeDefined());
      const advance = internals.advanceManifestForActivation.bind(internals);
      vi.spyOn(
        internals,
        "advanceManifestForActivation",
      ).mockImplementationOnce(async (firstSequence) => {
        await advance(firstSequence);
        throw new Error("fault after manifest publication");
      });

      await expect(internals.activateHotSpare(1n)).rejects.toThrow(
        /could not activate/,
      );
      const publishedPath = internals.hotSpare!.path;
      await store.close();
      await expect(stat(publishedPath)).resolves.toBeDefined();

      const recovered = new QwpNodeFileReplayStore({
        directory,
        durability,
      });
      await expect(recovered.load()).resolves.toMatchObject([
        { frameSequence: 0n },
      ]);
      await recovered.close();
    },
  );

  it("closes segment handles even when the hot spare cannot be discarded", async () => {
    // discardHotSpare() rethrows anything but ENOENT from the spare's unlink
    // or the directory fsync. It shared a try with closeSegmentHandles(), so a
    // read-only or full volume skipped the second and stranded one descriptor
    // per live segment -- unreachable afterwards, because close() memoizes
    // closePromise and marks the store closed regardless.
    const directory = await trackedDirectory();
    const store = new QwpNodeFileReplayStore({ directory });
    await store.load();
    await store.append({ frameSequence: 0n, payload: Uint8Array.of(1) });

    const internals = store as unknown as {
      segments: Map<unknown, { handle?: unknown }>;
      hotSpare?: { path: string };
    };
    const openHandles = () =>
      [...internals.segments.values()].filter(
        (segment) => segment.handle !== undefined,
      ).length;
    // The spare is provisioned in the background after the first append.
    await vi.waitFor(() => expect(internals.hotSpare).toBeDefined());
    const sparePath = internals.hotSpare!.path;
    expect(openHandles()).toBeGreaterThan(0);

    // Only the spare's own unlink fails; every other maintenance path is
    // left alone so the failure is unambiguously discardHotSpare()'s.
    const realUnlink = qwpSegmentMaintenanceWorker.unlink.bind(
      qwpSegmentMaintenanceWorker,
    );
    const unlink = vi
      .spyOn(qwpSegmentMaintenanceWorker, "unlink")
      .mockImplementation(async (path: string) => {
        if (path !== sparePath) return realUnlink(path);
        throw Object.assign(new Error("EACCES: permission denied"), {
          code: "EACCES",
        });
      });

    // The failure is still reported rather than swallowed...
    await expect(store.close()).rejects.toThrow(/could not discard/);
    // ...and the segment handles are released anyway.
    expect(openHandles()).toBe(0);

    unlink.mockRestore();
  });

  it("detects a replay gap immediately after a persisted ACK watermark", async () => {
    const directory = await trackedDirectory();
    const first = new QwpNodeFileReplayStore({
      directory,
      maxSegmentBytes: 1,
    });
    await first.load();
    for (let sequence = 0n; sequence < 3n; sequence++) {
      await first.append({
        frameSequence: sequence,
        payload: Uint8Array.of(Number(sequence)),
      });
    }
    await first.acknowledgeThrough(0n);
    await first.close();

    const segments = await assignedReplaySegments(directory);
    const path = join(directory, segments[segments.length - 1]);
    const file = await open(path, "r+");
    try {
      const sequence = Buffer.alloc(8);
      sequence.writeBigUInt64LE(3n);
      // SFA derives frame sequences from each segment's durable base.
      await file.write(sequence, 0, sequence.byteLength, 8);
      await file.sync();
    } finally {
      await file.close();
    }

    const recovered = new QwpNodeFileReplayStore({ directory });
    await expect(recovered.load()).rejects.toBeInstanceOf(
      QwpReplayStoreCorruptionError,
    );
    await recovered.close();
  });

  it("keeps the corruption verdict when the failed load's unwind also fails", async () => {
    // A failing load unwinds by closing handles and releasing the directory
    // lock. Both ran unguarded in a finally, so a fault there -- EMFILE, EIO,
    // an NFS ESTALE, exactly what QwpReplayStoreLockUnprovableError exists for
    // -- replaced the corruption verdict with a generic error.
    // isQuarantinableReplayRecoveryError then said no, so the slot was never
    // moved aside and the producer could not start on any later restart.
    const directory = await trackedDirectory();
    const first = new QwpNodeFileReplayStore({ directory, maxSegmentBytes: 1 });
    await first.load();
    for (let sequence = 0n; sequence < 3n; sequence++) {
      await first.append({
        frameSequence: sequence,
        payload: Uint8Array.of(Number(sequence)),
      });
    }
    await first.acknowledgeThrough(0n);
    await first.close();

    const segments = await assignedReplaySegments(directory);
    const path = join(directory, segments[segments.length - 1]);
    const file = await open(path, "r+");
    try {
      const sequence = Buffer.alloc(8);
      sequence.writeBigUInt64LE(3n);
      await file.write(sequence, 0, sequence.byteLength, 8);
      await file.sync();
    } finally {
      await file.close();
    }

    const originalRelease = QwpNodeAdvisoryLock.prototype.release;
    let releases = 0;
    const release = vi
      .spyOn(QwpNodeAdvisoryLock.prototype, "release")
      .mockImplementation(function (this: QwpNodeAdvisoryLock) {
        // load() releases the parent-anchored logical lock first, as part of
        // its own lock protocol; faulting that is a genuine acquisition
        // failure and a different case. Only the slot lock released by the
        // teardown -- every release after the first -- is faulted here.
        return ++releases === 1
          ? originalRelease.call(this)
          : Promise.reject(
              Object.assign(new Error("stale NFS handle"), { code: "ESTALE" }),
            );
      });
    try {
      const recovered = new QwpNodeFileReplayStore({ directory });
      // The verdict the caller acts on, not the teardown's complaint.
      await expect(recovered.load()).rejects.toMatchObject({
        name: "QwpReplayStoreCorruptionError",
        retryable: false,
      });
      expect(release).toHaveBeenCalled();
    } finally {
      release.mockRestore();
    }
  });

  it("coalesces many replay frames into bounded segment files", async () => {
    const directory = await trackedDirectory();
    const store = new QwpNodeFileReplayStore({
      directory,
      maxSegmentBytes: 256,
    });
    await store.load();
    for (let sequence = 0n; sequence < 100n; sequence++) {
      await store.append({
        frameSequence: sequence,
        payload: Uint8Array.of(1),
      });
    }
    const segments = await assignedReplaySegments(directory);
    expect(segments.length).toBeGreaterThan(1);
    expect(segments.length).toBeLessThan(100);
    expect(store.metrics).toMatchObject({
      pendingRecords: 100,
      pendingSegments: segments.length,
    });
    for (const segment of segments) {
      expect((await stat(join(directory, segment))).size).toBe(24 + 8 + 256);
    }
    await store.close();
  });

  it("recovers SFA segments after maxSegmentBytes changes", async () => {
    const directory = await trackedDirectory();
    const first = new QwpNodeFileReplayStore({
      directory,
      maxSegmentBytes: 1,
    });
    await first.load();
    await first.append({ frameSequence: 0n, payload: Uint8Array.of(1) });
    await first.close();

    const second = new QwpNodeFileReplayStore({
      directory,
      maxSegmentBytes: 256,
    });
    await expect(second.load()).resolves.toEqual([
      { frameSequence: 0n, payload: Uint8Array.of(1) },
    ]);
    await second.append({ frameSequence: 1n, payload: Uint8Array.of(2) });
    await second.close();

    const third = new QwpNodeFileReplayStore({
      directory,
      maxSegmentBytes: 512,
    });
    await expect(third.load()).resolves.toEqual([
      { frameSequence: 0n, payload: Uint8Array.of(1) },
      { frameSequence: 1n, payload: Uint8Array.of(2) },
    ]);
    await third.close();
  });

  it("repairs a torn append at the tail of the active segment", async () => {
    const directory = await trackedDirectory();
    const first = new QwpNodeFileReplayStore({ directory });
    await first.load();
    await first.append({ frameSequence: 0n, payload: Uint8Array.of(1, 2, 3) });
    await first.close();
    const [segment] = await assignedReplaySegments(directory);
    const validSize = (await stat(join(directory, segment))).size;
    const file = await open(join(directory, segment), "r+");
    try {
      await file.write(Uint8Array.of(0x51, 0x57), 0, 2, 24 + 8 + 3);
      await file.sync();
    } finally {
      await file.close();
    }

    const recovered = new QwpNodeFileReplayStore({ directory });
    await expect(recovered.load()).resolves.toEqual([
      { frameSequence: 0n, payload: Uint8Array.of(1, 2, 3) },
    ]);
    expect((await stat(join(directory, segment))).size).toBe(validSize);
    await recovered.close();
  });

  it("reports a CRC-failing record at the active segment tail", async () => {
    // A zero-filled active tail may be an append that never completed, but a
    // complete record whose payload no longer matches its CRC proves that
    // journal bytes were abandoned. This is especially important for memory
    // durability, where page-cache writeback can persist those pieces out of
    // order after append already returned to the producer.
    const directory = await trackedDirectory();
    const first = new QwpNodeFileReplayStore({
      directory,
      durability: QWP_SF_DURABILITY.MEMORY,
    });
    await first.load();
    await first.append({ frameSequence: 0n, payload: Uint8Array.of(1, 1, 1) });
    await first.append({ frameSequence: 1n, payload: Uint8Array.of(2, 2, 2) });
    await first.close();

    const [segment] = await assignedReplaySegments(directory);
    const recordSize = 8 + 3;
    const secondPayload = 24 + recordSize + 8;
    const file = await open(join(directory, segment), "r+");
    try {
      await file.write(Uint8Array.of(0xff), 0, 1, secondPayload);
      await file.sync();
    } finally {
      await file.close();
    }

    const reports: QwpNodeReplayDataLossReport[] = [];
    const recovered = new QwpNodeFileReplayStore({
      directory,
      durability: QWP_SF_DURABILITY.MEMORY,
      onRecoveryDataLoss: (report) => reports.push(report),
    });
    await expect(recovered.loadReferences()).resolves.toEqual([
      { frameSequence: 0n, payloadLength: 3 },
    ]);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      directory,
      segmentFile: segment,
      reason: expect.stringContaining("CRC32C"),
    });
    // Exactly the abandoned record, not the segment's preallocated tail.
    // Measuring to EOF reported the whole 4 MiB segment for this one lost
    // record, which tells an operator nothing about the real loss.
    expect(reports[0].discardedBytes).toBe(recordSize);
    await recovered.close();
  });

  it.each([
    ["a zeroed record", "hole"],
    ["a flipped payload byte", "bitrot"],
  ] as const)(
    "preserves a journal when %s has intact records behind it",
    async (_label, shape) => {
      // Replay cannot cross the missing sequence, but a CRC-valid record after
      // the damage proves this is not an interrupted tail append. Preserve the
      // original bytes so the high-level connection can quarantine the slot.
      const directory = await trackedDirectory();
      const first = new QwpNodeFileReplayStore({ directory });
      await first.load();
      for (let sequence = 0; sequence < 5; sequence++) {
        await first.append({
          frameSequence: BigInt(sequence),
          payload: Uint8Array.of(sequence, sequence, sequence),
        });
      }
      await first.close();

      const [segment] = await assignedReplaySegments(directory);
      const recordSize = 8 + 3;
      const secondRecord = 24 + recordSize * 2;
      const file = await open(join(directory, segment), "r+");
      try {
        await file.write(
          shape === "hole" ? new Uint8Array(recordSize) : Uint8Array.of(0xff),
          0,
          shape === "hole" ? recordSize : 1,
          shape === "hole" ? secondRecord : secondRecord + 8,
        );
        await file.sync();
      } finally {
        await file.close();
      }
      const beforeRecovery = await readFile(join(directory, segment));

      const reports: QwpNodeReplayDataLossReport[] = [];
      const recovered = new QwpNodeFileReplayStore({
        directory,
        onRecoveryDataLoss: (report) => reports.push(report),
      });
      await expect(recovered.load()).rejects.toThrow(/interior damage/);
      expect(reports).toEqual([]);
      expect(
        Buffer.compare(
          await readFile(join(directory, segment)),
          beforeRecovery,
        ),
      ).toBe(0);
    },
  );

  it("reports a tail segment whose records never reached disk", async () => {
    // The one damage shape that stayed silent. A record region reading back as
    // zeros all the way to EOF scans as an ordinary unwritten tail -- no torn
    // record, no CRC mismatch, no bytes to count -- so recovery returned the
    // surviving prefix and called it success. It is also exactly what an
    // unordered page-cache writeback leaves after a host crash: the header
    // survives because activateHotSpare fsyncs it, while the records do not,
    // because the connect-string default durability never fsyncs them. A whole
    // segment of accepted frames could vanish with no callback and no log.
    const directory = await trackedDirectory();
    const first = new QwpNodeFileReplayStore({
      directory,
      maxSegmentBytes: 4096,
      durability: "memory",
    });
    await first.load();
    for (let sequence = 0; sequence < 12; sequence++) {
      await first.append({
        frameSequence: BigInt(sequence),
        payload: new Uint8Array(600).fill(sequence + 1),
      });
    }
    await first.close();

    const segments = await assignedReplaySegments(directory);
    expect(segments.length).toBeGreaterThan(1);
    const tail = segments[segments.length - 1];
    const path = join(directory, tail);
    const size = (await stat(path)).size;
    const file = await open(path, "r+");
    try {
      // Header intact, every record byte lost.
      await file.write(Buffer.alloc(size - 24, 0), 0, size - 24, 24);
      await file.sync();
    } finally {
      await file.close();
    }

    const reports: QwpNodeReplayDataLossReport[] = [];
    const recovered = new QwpNodeFileReplayStore({
      directory,
      maxSegmentBytes: 4096,
      durability: "memory",
      onRecoveryDataLoss: (report) => reports.push(report),
    });
    const frames = await recovered.load();
    expect(frames.length).toBeLessThan(12);
    expect(reports).toHaveLength(1);
    expect(reports[0].segmentFile).toBe(tail);
    // No readable record survives, so there is nothing to measure: zero here
    // means "extent unknown", which the reason has to spell out.
    expect(reports[0].discardedBytes).toBe(0);
    expect(reports[0].reason).toMatch(/no readable records/);
    await recovered.close();
  });

  it("reports trailing records that never reached disk", async () => {
    // The one silent shape. A lost trailing page reads back as zeros, exactly
    // like a segment's unwritten reservation, so it leaves no torn record, no
    // CRC mismatch and no bytes to count -- while every other damage shape
    // reports. The durable append high-water mark in the ACK record is the
    // only witness that those sequences ever existed.
    const directory = await trackedDirectory();
    const first = new QwpNodeFileReplayStore({
      directory,
      maxSegmentBytes: 4096,
      durability: "memory",
    });
    await first.load();
    for (let sequence = 0; sequence < 12; sequence++) {
      await first.append({
        frameSequence: BigInt(sequence),
        payload: new Uint8Array(600).fill(sequence + 1),
      });
    }
    // Persists the watermark, and with it the high-water mark of 11.
    await first.acknowledgeThrough(2n);
    await first.close();

    const segments = await assignedReplaySegments(directory);
    const tail = segments[segments.length - 1];
    const path = join(directory, tail);
    const size = (await stat(path)).size;
    const file = await open(path, "r+");
    try {
      // Only the final record's bytes: the rest of the segment survives, so
      // nothing in the file itself hints that anything is missing.
      await file.write(Buffer.alloc(size - 24, 0), 0, size - 24, 24);
      await file.sync();
    } finally {
      await file.close();
    }

    const reports: QwpNodeReplayDataLossReport[] = [];
    const recovered = new QwpNodeFileReplayStore({
      directory,
      maxSegmentBytes: 4096,
      durability: "memory",
      onRecoveryDataLoss: (report) => reports.push(report),
    });
    const frames = await recovered.load();
    expect(frames.length).toBeLessThan(12);
    expect(
      reports.some((report) => /never reached disk/.test(report.reason)),
    ).toBe(true);
    await recovered.close();
  });

  it("does not report a loss when the journal drains cleanly", async () => {
    // The false-positive guard for the check above: a fully acknowledged and
    // trimmed journal has nothing left to read back, and must not be mistaken
    // for one whose tail went missing.
    const directory = await trackedDirectory();
    const store = new QwpNodeFileReplayStore({
      directory,
      maxSegmentBytes: 4096,
      durability: "memory",
    });
    await store.load();
    for (let sequence = 0; sequence < 8; sequence++) {
      await store.append({
        frameSequence: BigInt(sequence),
        payload: new Uint8Array(600).fill(sequence + 1),
      });
    }
    await store.acknowledgeThrough(7n);
    await store.close();

    const reports: QwpNodeReplayDataLossReport[] = [];
    const reopened = new QwpNodeFileReplayStore({
      directory,
      maxSegmentBytes: 4096,
      durability: "memory",
      onRecoveryDataLoss: (report) => reports.push(report),
    });
    await reopened.load();
    expect(reports).toEqual([]);
    await reopened.close();
  });

  it("reopens a multi-segment journal after retiring its manifest active base", async () => {
    // The reopen the test above stops short of. Recovery retires the flagged,
    // record-free active segment, but the manifest still named it as the
    // active base and the monotonic clamp in writeManifest() would not let the
    // boundary retract, so nothing was rewritten. The next load then rejected
    // the whole journal as a chain mismatch and abandoned the frames in the
    // segments that were intact. Blind SIGKILL trials hit this on 7.8% of
    // crashes. The single-segment sibling below passes because the store
    // removes the manifest outright when no segment is left.
    const directory = await trackedDirectory();
    const first = new QwpNodeFileReplayStore({
      directory,
      maxSegmentBytes: 4096,
      durability: "memory",
    });
    await first.load();
    for (let sequence = 0; sequence < 12; sequence++) {
      await first.append({
        frameSequence: BigInt(sequence),
        payload: new Uint8Array(600).fill(sequence + 1),
      });
    }
    await first.close();

    const segments = await assignedReplaySegments(directory);
    expect(segments.length).toBeGreaterThan(1);
    const tail = segments[segments.length - 1];
    const path = join(directory, tail);
    const size = (await stat(path)).size;
    const file = await open(path, "r+");
    try {
      await file.write(Buffer.alloc(size - 24, 0), 0, size - 24, 24);
      await file.sync();
    } finally {
      await file.close();
    }

    const recovered = new QwpNodeFileReplayStore({
      directory,
      maxSegmentBytes: 4096,
      durability: "memory",
      onRecoveryDataLoss: () => undefined,
    });
    const firstLoad = await recovered.load();
    expect(firstLoad.length).toBeGreaterThan(0);
    await recovered.close();

    // The frames the first load recovered are still on disk and must still be
    // replayable. Before the fix this threw a corruption error naming the
    // boundary recovery had just invalidated.
    const reopened = new QwpNodeFileReplayStore({
      directory,
      maxSegmentBytes: 4096,
      durability: "memory",
    });
    const secondLoad = await reopened.load();
    expect(secondLoad.map((frame) => frame.frameSequence)).toEqual(
      firstLoad.map((frame) => frame.frameSequence),
    );
    await reopened.close();
  });

  it("retires an empty lost segment after reporting it once", async () => {
    const directory = await trackedDirectory();
    const first = new QwpNodeFileReplayStore({
      directory,
      maxSegmentBytes: 4096,
      durability: "memory",
    });
    await first.load();
    await first.append({
      frameSequence: 0n,
      payload: new Uint8Array(600).fill(1),
    });
    await first.close();

    const [segment] = await assignedReplaySegments(directory);
    const path = join(directory, segment);
    const size = (await stat(path)).size;
    const file = await open(path, "r+");
    try {
      await file.write(Buffer.alloc(size - 24, 0), 0, size - 24, 24);
      await file.sync();
    } finally {
      await file.close();
    }

    const reports: QwpNodeReplayDataLossReport[] = [];
    const recovered = new QwpNodeFileReplayStore({
      directory,
      maxSegmentBytes: 4096,
      durability: "memory",
      onRecoveryDataLoss: (report) => reports.push(report),
    });
    await expect(recovered.load()).resolves.toEqual([]);
    expect(reports).toHaveLength(1);
    expect(reports[0].segmentFile).toBe(segment);
    await recovered.close();
    await expect(assignedReplaySegments(directory)).resolves.toEqual([]);

    const repeatedReports: QwpNodeReplayDataLossReport[] = [];
    const reopened = new QwpNodeFileReplayStore({
      directory,
      maxSegmentBytes: 4096,
      durability: "memory",
      onRecoveryDataLoss: (report) => repeatedReports.push(report),
    });
    await expect(reopened.load()).resolves.toEqual([]);
    expect(repeatedReports).toEqual([]);
    await reopened.close();
  });

  it("leaves a freshly activated segment unflagged until its first record", async () => {
    // MANIFEST_REQUIRED_FLAG is the entire basis for reading an empty active
    // segment as "records were written and lost", so any moment in which the
    // flag is durable and no record is forges that verdict. activateHotSpare
    // used to stamp and fsync it, then run a whole trimSegment of the previous
    // segment -- a manifest write, its fsync, a directory fsync and a
    // cross-thread unlink -- and only then return to appendOnce for the record.
    // A kill anywhere in that stretch reported abandoned data to a producer
    // whose first append had not returned. The stamp belongs to the append.
    const directory = await trackedDirectory();
    const store = new QwpNodeFileReplayStore({
      directory,
      maxSegmentBytes: 4096,
      durability: "append",
    });
    await store.load();
    await store.append({
      frameSequence: 0n,
      payload: new Uint8Array(512).fill(1),
    });

    const rotate = store as unknown as {
      activateHotSpare(firstSequence: bigint): Promise<unknown>;
    };
    await rotate.activateHotSpare(1n);

    const flagOf = async (segment: string): Promise<number> => {
      const file = await open(join(directory, segment), "r");
      try {
        const byte = Buffer.alloc(1);
        await file.read(byte, 0, 1, 5);
        return byte.readUInt8(0);
      } finally {
        await file.close();
      }
    };
    const segments = await assignedReplaySegments(directory);
    const activated = segments[segments.length - 1];
    expect(await flagOf(activated), "activation must not stamp the flag").toBe(
      0,
    );

    await store.append({
      frameSequence: 1n,
      payload: new Uint8Array(512).fill(2),
    });
    expect(await flagOf(activated), "the first record stamps it").toBe(1);
    await store.close();
  });

  it("does not invent a loss on the restart after an empty active segment", async () => {
    // Recovery stamped MANIFEST_REQUIRED_FLAG onto every surviving segment,
    // including the empty active one it had just proved carries no flag -- and
    // that flag is the whole basis for reading "empty" as "records were lost".
    // The next restart therefore read back evidence recovery had forged and
    // reported a data loss that never happened. The stamp now belongs to the
    // next append, immediately before the first record, which is also where
    // activateHotSpare now leaves it.
    const directory = await trackedDirectory();
    const first = new QwpNodeFileReplayStore({
      directory,
      maxSegmentBytes: 8192,
      durability: "memory",
    });
    await first.load();
    for (let sequence = 0; sequence < 8; sequence++) {
      await first.append({
        frameSequence: BigInt(sequence),
        payload: new Uint8Array(600).fill(sequence + 1),
      });
    }
    await first.close();

    // A crash inside activateHotSpare's window: the manifest already names
    // this segment, but no record and no flag ever reached it.
    const [segment] = await assignedReplaySegments(directory);
    const path = join(directory, segment);
    const size = (await stat(path)).size;
    const file = await open(path, "r+");
    try {
      await file.write(Buffer.alloc(size - 24, 0), 0, size - 24, 24);
      await file.write(Buffer.of(0), 0, 1, 5);
      await file.sync();
    } finally {
      await file.close();
    }

    for (const pass of ["first", "second"]) {
      const reports: QwpNodeReplayDataLossReport[] = [];
      const reopened = new QwpNodeFileReplayStore({
        directory,
        maxSegmentBytes: 8192,
        durability: "memory",
        onRecoveryDataLoss: (report) => reports.push(report),
      });
      await expect(reopened.load()).resolves.toEqual([]);
      expect(reports, `${pass} recovery reported a loss`).toEqual([]);
      await reopened.close();
    }
  });

  it("retires an empty active segment that outlived its sequence origin", async () => {
    // activateHotSpare() writes a segment's base, fsyncs the manifest that
    // names it, and only then stamps the manifest-required flag. A crash in
    // that window leaves a real segment carrying a non-zero base, no records
    // and no flag -- and recovery is required to retain exactly that shape
    // (see the test above) rather than forge the flag.
    //
    // Retaining the base was the problem. Once the journal has drained, the
    // ACK watermark is gone and a reconnecting transport restarts its frame
    // numbering at 0, so the retained base belonged to a numbering nothing
    // else remembered. appendOnce()'s segment contiguity check then rejected
    // every frame, non-retryably and identically after each restart, while
    // load() went on resolving successfully with no data loss reported.
    const directory = await trackedDirectory();
    const first = new QwpNodeFileReplayStore({
      directory,
      maxSegmentBytes: 8192,
      durability: "memory",
    });
    await first.load();
    for (let sequence = 0; sequence < 8; sequence++) {
      await first.append({
        frameSequence: BigInt(sequence),
        payload: new Uint8Array(600).fill(sequence + 1),
      });
    }
    // Drain it: the caught-up steady state, where trimming retires the spent
    // segments and drops the watermark. The next frame then activates a fresh
    // segment at a base above zero, which is what makes this state reachable.
    await first.acknowledgeThrough(7n);
    await first.append({
      frameSequence: 8n,
      payload: new Uint8Array(600).fill(9),
    });
    await first.close();

    const segments = await assignedReplaySegments(directory);
    expect(segments).toHaveLength(1);
    const path = join(directory, segments[0]);
    const size = (await stat(path)).size;
    const file = await open(path, "r+");
    try {
      await file.write(Buffer.alloc(size - 24, 0), 0, size - 24, 24);
      await file.write(Buffer.of(0), 0, 1, 5);
      await file.sync();
      // Guard the premise: a zero base would let this pass without the fix,
      // because the transport also restarts at zero.
      const header = Buffer.alloc(24);
      await file.read(header, 0, 24, 0);
      expect(header.readBigUInt64LE(8)).toBeGreaterThan(0n);
      expect(header.readUInt8(5)).toBe(0);
    } finally {
      await file.close();
    }

    const reports: QwpNodeReplayDataLossReport[] = [];
    const reopened = new QwpNodeFileReplayStore({
      directory,
      maxSegmentBytes: 8192,
      durability: "memory",
      onRecoveryDataLoss: (report) => reports.push(report),
    });
    await expect(reopened.load()).resolves.toEqual([]);
    expect(reports).toEqual([]);
    // The frame the restarted transport actually offers.
    await reopened.append({
      frameSequence: 0n,
      payload: new Uint8Array(600).fill(1),
    });
    await reopened.close();

    // ...and the journal is genuinely usable again, not merely accepting one
    // append: the frame comes back on the next restart.
    const replayed = new QwpNodeFileReplayStore({
      directory,
      maxSegmentBytes: 8192,
      durability: "memory",
    });
    await expect(replayed.load()).resolves.toEqual([
      { frameSequence: 0n, payload: new Uint8Array(600).fill(1) },
    ]);
    await replayed.close();
  });

  it("reports an undetermined-extent loss as such through onSenderError", async () => {
    // The store's own logger words this correctly; the onSenderError bridge
    // interpolated discardedBytes instead, so a whole lost segment reached an
    // alerting consumer as "discarded 0 journal byte(s)" -- which reads as
    // nothing lost. Both channels format through the same helper now.
    const root = await trackedDirectory();
    // The slot a session opens below its configured directory.
    const directory = join(root, "default");
    const first = new QwpNodeFileReplayStore({
      directory,
      maxSegmentBytes: 4096,
      durability: "memory",
    });
    await first.load();
    for (let sequence = 0; sequence < 12; sequence++) {
      await first.append({
        frameSequence: BigInt(sequence),
        payload: new Uint8Array(600).fill(sequence + 1),
      });
    }
    await first.close();

    const segments = (await readdir(directory))
      .filter((name) => name.endsWith(".sfa"))
      .sort();
    const tail = segments[segments.length - 1];
    const path = join(directory, tail);
    const size = (await stat(path)).size;
    const file = await open(path, "r+");
    try {
      await file.write(Buffer.alloc(size - 24, 0), 0, size - 24, 24);
      await file.sync();
    } finally {
      await file.close();
    }

    const senderErrors: QwpSenderError[] = [];
    const session = await connectQwpNodeIngress({
      // Nothing listens here; `async` startup resolves regardless, and the
      // recovery report is what this test is after.
      url: "ws://127.0.0.1:1/write/v4",
      storeAndForward: {
        directory: root,
        maxSegmentBytes: 4096,
        durability: "memory",
      },
      initialConnectMode: "async",
      onSenderError: (error) => senderErrors.push(error),
      reconnect: {
        reconnectInitialBackoffMs: 10_000,
        reconnectMaxBackoffMs: 10_000,
      },
    });
    try {
      await vi.waitFor(() => expect(senderErrors).not.toHaveLength(0));
      const dataLoss = senderErrors.find(
        (error) => error.category === "data-loss",
      );
      expect(dataLoss?.serverMessage).toMatch(
        /lost journalled data of undetermined size/,
      );
      expect(dataLoss?.serverMessage).not.toMatch(/discarded 0 journal byte/);
    } finally {
      await session.close().catch(() => undefined);
    }
  });

  it("stays silent when an undamaged journal is reopened", async () => {
    // The counterpart to the test above: an ordinary reopen must not report a
    // loss, or the notification means nothing.
    const directory = await trackedDirectory();
    const first = new QwpNodeFileReplayStore({
      directory,
      maxSegmentBytes: 4096,
      durability: "memory",
    });
    await first.load();
    for (let sequence = 0; sequence < 12; sequence++) {
      await first.append({
        frameSequence: BigInt(sequence),
        payload: new Uint8Array(600).fill(sequence + 1),
      });
    }
    await first.close();

    const reports: QwpNodeReplayDataLossReport[] = [];
    const recovered = new QwpNodeFileReplayStore({
      directory,
      maxSegmentBytes: 4096,
      durability: "memory",
      onRecoveryDataLoss: (report) => reports.push(report),
    });
    await expect(recovered.load()).resolves.toHaveLength(12);
    expect(reports).toEqual([]);
    await recovered.close();
  });

  it("reports the records a damaged length field strands behind it", async () => {
    // The length field is read before the CRC32C that would have covered it,
    // so corrupting it is the one damage shape that reaches repair without any
    // integrity check firing. Recovery still abandons the suffix by the same
    // policy as a CRC tear, but it used to do it in silence: no report, no
    // sentinel, nothing an operator could act on, while the intact records
    // behind the damaged one were zeroed off the disk.
    const directory = await trackedDirectory();
    const first = new QwpNodeFileReplayStore({ directory });
    await first.load();
    for (let sequence = 0; sequence < 5; sequence++) {
      await first.append({
        frameSequence: BigInt(sequence),
        payload: Uint8Array.of(sequence, sequence, sequence),
      });
    }
    await first.close();

    const [segment] = await assignedReplaySegments(directory);
    const recordSize = 8 + 3;
    const secondRecord = 24 + recordSize * 2;
    const path = join(directory, segment);
    const thirdRecordPayload = Uint8Array.of(3, 3, 3);
    expect(await payloadOffsetIn(path, thirdRecordPayload)).toBeGreaterThan(0);

    // Overshoot EOF by the declared payload length alone, leaving every other
    // header byte -- including the record's own CRC32C -- untouched.
    const damagedLength = Buffer.alloc(4);
    damagedLength.writeUInt32LE(0xf0000000, 0);
    const file = await open(path, "r+");
    try {
      await file.write(damagedLength, 0, 4, secondRecord + 4);
      await file.sync();
    } finally {
      await file.close();
    }

    const reports: QwpNodeReplayDataLossReport[] = [];
    const recovered = new QwpNodeFileReplayStore({
      directory,
      onRecoveryDataLoss: (report) => reports.push(report),
    });
    await expect(recovered.load()).resolves.toEqual([
      { frameSequence: 0n, payload: Uint8Array.of(0, 0, 0) },
      { frameSequence: 1n, payload: Uint8Array.of(1, 1, 1) },
    ]);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      directory,
      segmentFile: segment,
      reason: expect.stringContaining("runs past the end of the segment"),
    });
    // The records behind the tear are gone, so the report has to account for
    // them rather than for the preallocated padding.
    expect(reports[0].discardedBytes).toBeGreaterThan(0);
    expect(reports[0].discardedBytes).toBeLessThan(1024);
    expect(await payloadOffsetIn(path, thirdRecordPayload)).toBe(-1);
    await recovered.close();
  });

  it("still fails closed when a sealed segment has a torn record", async () => {
    // Java zeroes a sealed suffix only on proof that its frame accounting is
    // complete; a tear that cost frames fails recovery before any mutation so
    // every byte stays on disk for extraction.
    const directory = await trackedDirectory();
    const first = new QwpNodeFileReplayStore({
      directory,
      maxSegmentBytes: 32,
    });
    await first.load();
    for (let sequence = 0; sequence < 6; sequence++) {
      await first.append({
        frameSequence: BigInt(sequence),
        payload: Uint8Array.of(sequence, sequence, sequence),
      });
    }
    await first.close();

    const segments = await assignedReplaySegments(directory);
    expect(segments.length).toBeGreaterThan(1);
    const sealed = await open(join(directory, segments[0]), "r+");
    try {
      await sealed.write(Uint8Array.of(0xff), 0, 1, 24 + 8);
      await sealed.sync();
    } finally {
      await sealed.close();
    }

    const reports: QwpNodeReplayDataLossReport[] = [];
    const recovered = new QwpNodeFileReplayStore({
      directory,
      onRecoveryDataLoss: (report) => reports.push(report),
    });
    await expect(recovered.load()).rejects.toBeInstanceOf(
      QwpReplayStoreCorruptionError,
    );
    expect(reports).toEqual([]);
    await recovered.close().catch(() => undefined);
  });

  it.each([
    QWP_SF_DURABILITY.APPEND,
    QWP_SF_DURABILITY.PERIODIC,
    QWP_SF_DURABILITY.MEMORY,
  ])(
    "retires a fully drained %s dictionary generation on close",
    async (durability) => {
      const directory = await trackedDirectory();
      const first = new QwpNodeFileReplayStore({ directory, durability });
      await first.load();
      await first.appendSymbolDictionary(0, ["ETH-USD"]);
      await first.append({ frameSequence: 0n, payload: Uint8Array.of(1) });
      await first.acknowledgeThrough(0n);

      // Keep the generation intact while the store is open. An ACK may race
      // between this suffix and the frame that will reference it.
      await first.appendSymbolDictionary(1, ["BTC-USD"]);
      await expect(first.loadSymbolDictionary()).resolves.toEqual([
        "ETH-USD",
        "BTC-USD",
      ]);
      expect(await readdir(directory)).toContain(".symbol-dict");
      await first.close();
      await expectOnlyJavaSlotLockMetadata(directory);

      const second = new QwpNodeFileReplayStore({ directory, durability });
      await expect(second.load()).resolves.toEqual([]);
      await expect(second.loadSymbolDictionary()).resolves.toEqual([]);
      await expect(
        second.appendSymbolDictionary(0, ["BTC-USD"]),
      ).resolves.toBeUndefined();
      await second.close();
      await expectOnlyJavaSlotLockMetadata(directory);
    },
  );

  it("retains the dictionary when a close leaves replay frames behind", async () => {
    const directory = await trackedDirectory();
    const first = new QwpNodeFileReplayStore({ directory });
    await first.load();
    await first.appendSymbolDictionary(0, ["ETH-USD"]);
    await first.append({ frameSequence: 0n, payload: Uint8Array.of(1) });
    await first.append({ frameSequence: 1n, payload: Uint8Array.of(2) });
    await first.acknowledgeThrough(0n);
    await first.close();

    const second = new QwpNodeFileReplayStore({ directory });
    await expect(second.load()).resolves.toEqual([
      { frameSequence: 1n, payload: Uint8Array.of(2) },
    ]);
    await expect(second.loadSymbolDictionary()).resolves.toEqual(["ETH-USD"]);
    await second.acknowledgeThrough(1n);
    await second.close();
    await expectOnlyJavaSlotLockMetadata(directory);
  });

  it("holds an exclusive directory lock for the store lifetime", async () => {
    const directory = await trackedDirectory();
    const first = new QwpNodeFileReplayStore({ directory });
    await first.load();

    const second = new QwpNodeFileReplayStore({ directory });
    await expect(second.load()).rejects.toMatchObject({
      name: "QwpReplayStoreLockedError",
      directory,
      holderPid: process.pid,
    } satisfies Partial<QwpReplayStoreLockedError>);

    await first.append({ frameSequence: 0n, payload: Uint8Array.of(7) });
    await first.close();
    await expect(second.load()).resolves.toEqual([
      { frameSequence: 0n, payload: Uint8Array.of(7) },
    ]);
    await second.close();
  });

  it("arbitrates acquisition over stale Java lock metadata", async () => {
    const directory = await trackedDirectory();
    await writeFile(join(directory, ".lock"), "");
    await writeFile(join(directory, ".lock.pid"), "2147483647\n");

    const stores = [
      new QwpNodeFileReplayStore({ directory }),
      new QwpNodeFileReplayStore({ directory }),
    ];
    const outcomes = await Promise.allSettled(
      stores.map((store) => store.load()),
    );
    const winner = outcomes.findIndex(
      (outcome) => outcome.status === "fulfilled",
    );
    const loser = winner === 0 ? 1 : 0;
    expect(winner).not.toBe(-1);
    expect(outcomes[loser]).toMatchObject({
      status: "rejected",
      reason: { name: "QwpReplayStoreLockedError" },
    });
    await stores[winner].close();
    await expect(stores[loser].load()).resolves.toEqual([]);
    await stores[loser].close();
    await expectOnlyJavaSlotLockMetadata(directory);
  });

  it("revalidates a lapsed lease before appending", async () => {
    // A long synchronous section or suspended VM can delay the heartbeat past
    // its liveness window. The recorded process is still alive, so a contender
    // cannot adopt the slot and the holder can prove its token before writing.
    // Only Date is faked: the first operation after the clock jump must perform
    // that revalidation itself, without waiting for the heartbeat timer.
    const directory = await trackedDirectory();
    const store = new QwpNodeFileReplayStore({
      directory,
      backpressurePolicy: QWP_SF_BACKPRESSURE_POLICY.WAIT,
      appendDeadlineMs: 100,
    });
    await store.load();
    await store.append({ frameSequence: 0n, payload: Uint8Array.of(1) });

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 20_000);
      await expect(
        store.append({ frameSequence: 1n, payload: Uint8Array.of(2) }),
      ).resolves.toBeUndefined();
      await store.close();
    } finally {
      vi.useRealTimers();
    }

    const reopened = new QwpNodeFileReplayStore({ directory });
    await expect(reopened.load()).resolves.toEqual([
      { frameSequence: 0n, payload: Uint8Array.of(1) },
      { frameSequence: 1n, payload: Uint8Array.of(2) },
    ]);
    await reopened.close();
  });

  it("fences an append that loses its slot during segment activation", async () => {
    const directory = await trackedDirectory();
    const predecessor = new QwpNodeFileReplayStore({
      directory,
      maxSegmentBytes: 1,
    });
    await predecessor.load();
    await predecessor.append({
      frameSequence: 0n,
      payload: Uint8Array.of(0),
    });

    type SyncHandle = { sync(): Promise<void> };
    const internals = predecessor as unknown as {
      hotSpare?: { handle: SyncHandle };
      slotLock?: { provenAtMs: number };
    };
    await vi.waitFor(() => expect(internals.hotSpare).toBeDefined());
    const handle = internals.hotSpare!.handle;
    const realSync = handle.sync.bind(handle);
    let syncCalls = 0;
    let resumeActivation!: () => void;
    const activationPaused = new Promise<void>((resolve) => {
      resumeActivation = resolve;
    });
    handle.sync = async () => {
      await realSync();
      syncCalls++;
      if (syncCalls === 2) await activationPaused;
    };

    const staleAppend = predecessor.append({
      frameSequence: 1n,
      payload: Uint8Array.of(11),
    });
    await vi.waitFor(() => expect(syncCalls).toBe(2));

    // Model an operator forcing a handoff after concluding the holder died.
    // The process is deliberately still alive here so the old in-flight
    // operation must notice the replacement token before committing state.
    await rm(join(directory, ".lock.owner"), {
      recursive: true,
      force: true,
    });
    internals.slotLock!.provenAtMs = Date.now() - 60_000;
    const successor = new QwpNodeFileReplayStore({
      directory,
      maxSegmentBytes: 1,
      onRecoveryDataLoss: () => undefined,
    });
    await successor.load();
    await successor.append({
      frameSequence: 1n,
      payload: Uint8Array.of(22),
    });
    expect(await successor.readPayload(1n)).toEqual(Uint8Array.of(22));

    resumeActivation();
    await expect(staleAppend).rejects.toBeInstanceOf(
      QwpReplayStoreLockLostError,
    );
    expect(await successor.readPayload(1n)).toEqual(Uint8Array.of(22));

    await predecessor.close().catch(() => undefined);
    await successor.close();
    const reopened = new QwpNodeFileReplayStore({ directory });
    await expect(reopened.load()).resolves.toEqual([
      { frameSequence: 0n, payload: Uint8Array.of(0) },
      { frameSequence: 1n, payload: Uint8Array.of(22) },
    ]);
    await reopened.close();
  });

  it("treats an owner directory with no record yet as held", async () => {
    // The state every acquisition passes through between its mkdir and its
    // owner-record write. Staleness used to fall back to the `.lock.pid`
    // sidecar, which outlives its holder for Java parity and so always names a
    // process that has exited -- and it stamped that dead PID with the local
    // hostname, so the same-host guard could not reject it. A contender
    // arriving in that window declared a just-created directory stale and
    // renamed it away from its live owner.
    const directory = await trackedDirectory();
    await mkdir(join(directory, ".lock.owner"));
    await writeFile(join(directory, ".lock"), "");
    await writeFile(join(directory, ".lock.pid"), "2147483647\n");
    const ownerInode = (await stat(join(directory, ".lock.owner"))).ino;

    const store = new QwpNodeFileReplayStore({ directory });
    await expect(store.load()).rejects.toMatchObject({
      name: "QwpReplayStoreLockedError",
    });
    expect((await stat(join(directory, ".lock.owner"))).ino).toBe(ownerInode);
  });

  it.each([
    ["never landed", undefined],
    ["was torn mid-write", '{"pid":1,"host":'],
  ])(
    "reclaims an owner directory whose record %s",
    async (_label, contents) => {
      // The counterpart of the test above, past the liveness window. The
      // record-less state is also what a process killed inside a release used
      // to leave, and nothing recovered it: reclaimIfDefunct() returned before
      // consulting isPidAlive, so the slot stayed locked against every later
      // process -- including the orphan drainer, which reported it locked
      // forever without ever writing a `.failed` sentinel or reporting data
      // loss. The frames below were unreachable until an operator removed the
      // directory by hand.
      const directory = await trackedDirectory();
      const seeded = new QwpNodeFileReplayStore({ directory });
      await seeded.load();
      await seeded.append({ frameSequence: 0n, payload: Uint8Array.of(7) });
      await seeded.append({ frameSequence: 1n, payload: Uint8Array.of(8) });
      await seeded.close();

      const ownerPath = join(directory, ".lock.owner");
      await mkdir(ownerPath);
      if (contents !== undefined) {
        await writeFile(join(ownerPath, "owner"), contents);
      }
      await writeFile(join(directory, ".lock.pid"), `${process.pid}\n`);
      const aged = new Date(Date.now() - 60_000);
      await utimes(ownerPath, aged, aged);

      const store = new QwpNodeFileReplayStore({ directory });
      await expect(store.load()).resolves.toEqual([
        { frameSequence: 0n, payload: Uint8Array.of(7) },
        { frameSequence: 1n, payload: Uint8Array.of(8) },
      ]);
      await store.close();
    },
  );

  it("sweeps owner directories left aside by an interrupted release", async () => {
    // release() renames the owner directory aside before removing it, so a
    // process killed between the two leaves the mutex free rather than a
    // record-less directory nobody can reclaim. The aside directory holds no
    // lock, so the acquisition that follows clears it.
    const directory = await trackedDirectory();
    const stray = join(directory, ".lock.owner.abandoned-999999-0");
    await mkdir(stray, { recursive: true });
    await writeFile(join(stray, "owner"), "{}");

    const lock = await QwpNodeAdvisoryLock.acquire(directory);
    expect(await readdir(directory)).not.toContain(
      ".lock.owner.abandoned-999999-0",
    );
    await lock.release();
    expect(await readdir(directory)).not.toContain(".lock.owner");
  });

  it("does not remove an owner directory a later acquisition owns", async () => {
    // A release can be retried long after the fact, and the pathname it holds
    // is reused the moment the lock changes hands. Removing by path alone
    // stripped whichever acquisition occupied the path at that point.
    const directory = await trackedDirectory();
    const lock = await QwpNodeAdvisoryLock.acquire(directory);
    const ownerFile = join(directory, ".lock.owner", "owner");

    // Stand in for the pathname having been handed to another acquisition.
    await writeFile(
      ownerFile,
      JSON.stringify({
        pid: process.pid,
        host: hostname(),
        token: "someone-else",
      }),
    );

    await lock.release();
    await expect(stat(join(directory, ".lock.owner"))).resolves.toBeDefined();
    expect(JSON.parse(await readFile(ownerFile, "utf8")).token).toBe(
      "someone-else",
    );
    await rm(join(directory, ".lock.owner"), { recursive: true, force: true });
  });

  it("makes the ACK watermark durable before the manifest that trimming advanced", async () => {
    // writeManifest() fsyncs the manifest and the directory whatever the
    // durability mode, while the watermark write skips its fsync outside
    // "append". A trim runs straight after the ACK that emptied the segment,
    // so a power loss could leave a durable head above a watermark still in
    // the page cache -- and recovery rejects that pair for the whole journal
    // rather than losing the checkpoint window "periodic" promises.
    //
    // The ordering is not observable from outside without a real power cut, so
    // assert the flag that drives it: after a trim nothing may be left
    // unsynced. Dropping the syncAcknowledgement() call from writeManifest()
    // leaves it true.
    const directory = await trackedDirectory();
    const store = new QwpNodeFileReplayStore({
      directory,
      maxSegmentBytes: 8192,
      durability: "periodic",
      checkpointIntervalMs: 3_600_000,
    });
    const internals = store as unknown as { acknowledgementUnsynced: boolean };
    await store.load();
    for (let sequence = 0n; sequence < 10n; sequence++) {
      await store.append({
        frameSequence: sequence,
        payload: new Uint8Array(2048),
      });
    }

    // An ACK that empties no segment leaves the watermark for the checkpoint,
    // which is an hour away here -- so the flag is meaningful.
    await store.acknowledgeThrough(0n);
    expect(internals.acknowledgementUnsynced).toBe(true);

    // This one trims, so the manifest advances and the watermark must overtake
    // it on disk first.
    await store.acknowledgeThrough(5n);
    await vi.waitFor(async () =>
      expect(await assignedReplaySegments(directory)).not.toHaveLength(4),
    );
    expect(internals.acknowledgementUnsynced).toBe(false);
    await store.close();
  });

  it("leaves the directory alone once its owner token was replaced", async () => {
    // Public operations fence on the owner token, but background maintenance
    // and teardown also have to avoid deleting the replacement owner's
    // segments, manifest, symbol dictionary, or ACK watermark.
    const directory = await trackedDirectory();
    const evicted = new QwpNodeFileReplayStore({ directory });
    await evicted.load();
    await evicted.appendSymbolDictionary(0, ["evicted"]);
    await evicted.append({ frameSequence: 0n, payload: Uint8Array.of(1) });
    // Fully drained, so close() takes the teardown paths that delete: the
    // watermark, the dictionary, and the parent-anchored orphan pair.
    await evicted.acknowledgeThrough(0n);
    // acknowledgeThrough() schedules segment trimming in the background. Let
    // that work settle before forcing the token handoff so it cannot race the
    // successor's recovery for a reason unrelated to the cleanup fence.
    await vi.waitFor(
      async () => {
        expect(evicted.metrics.pendingSegments).toBe(0);
        expect(await readdir(directory)).not.toContain(".ack-watermark");
      },
      { timeout: 5_000 },
    );

    // Model an operator forcing a handoff after concluding the holder died.
    // The still-live holder must treat the replacement token as conclusive
    // loss and leave every successor-owned path alone during close.
    await rm(join(directory, ".lock.owner"), {
      recursive: true,
      force: true,
    });
    const successor = new QwpNodeFileReplayStore({ directory });
    await expect(successor.load()).resolves.toBeDefined();
    const inherited = await successor.loadSymbolDictionary();
    await successor.appendSymbolDictionary(inherited.length, ["successor"]);
    await successor.append({ frameSequence: 1n, payload: Uint8Array.of(9) });
    await successor.acknowledgeThrough(1n);
    await successor.append({ frameSequence: 2n, payload: Uint8Array.of(10) });
    // A hot spare is provisioned in the background under a .tmp- name, so it
    // can appear between the two listings. It is scratch space, not journal
    // state, and it is not what this test is about.
    const durableEntries = async () =>
      (await readdir(directory))
        .filter((name) => !name.includes(".tmp-"))
        .sort();
    const before = await durableEntries();
    const successorDictionary = await readFile(join(directory, ".symbol-dict"));

    // The evicted store notices on its next mutating call, then shuts down --
    // which is the moment it used to start deleting.
    const evictedLock = (
      evicted as unknown as { slotLock: QwpNodeAdvisoryLock }
    ).slotLock;
    await (evictedLock as unknown as { beat(): Promise<void> }).beat();
    await expect(
      evicted.append({ frameSequence: 1n, payload: Uint8Array.of(2) }),
    ).rejects.toMatchObject({ name: "QwpReplayStoreLockLostError" });
    await evicted.close().catch(() => undefined);

    expect(await durableEntries()).toEqual(before);
    expect(await readFile(join(directory, ".symbol-dict"))).toEqual(
      successorDictionary,
    );
    // The successor is still healthy, and still owns the lock it took.
    await successor.append({ frameSequence: 3n, payload: Uint8Array.of(11) });
    await successor.close();
  });

  it("retries queued trims after a transient ownership lapse", async () => {
    const directory = await trackedDirectory();
    const store = new QwpNodeFileReplayStore({ directory, maxSegmentBytes: 1 });
    await store.load();
    for (let sequence = 0n; sequence < 6n; sequence++) {
      await store.append({
        frameSequence: sequence,
        payload: Uint8Array.of(Number(sequence)),
      });
    }
    const internals = store as unknown as {
      slotLock: QwpNodeAdvisoryLock;
      pendingTrimSegments: unknown[];
      maintenanceRetryTimer?: ReturnType<typeof setTimeout>;
      runMaintenanceBatch(): Promise<void>;
    };
    const lock = internals.slotLock;
    const realUnlink = qwpSegmentMaintenanceWorker.unlink.bind(
      qwpSegmentMaintenanceWorker,
    );
    const unlinked: string[] = [];
    const unlink = vi
      .spyOn(qwpSegmentMaintenanceWorker, "unlink")
      .mockImplementation(async (path: string) => {
        unlinked.push(path);
        await realUnlink(path);
        if (unlinked.length === 1) {
          // Model a stale but still matching acquisition immediately after the
          // first trim. ownership() cannot refresh while this getter is pinned.
          Object.defineProperty(lock, "lost", {
            configurable: true,
            get: () => true,
          });
        }
      });

    try {
      // Five segments become fully acknowledged in one maintenance batch.
      await store.acknowledgeThrough(4n);
      // The lapse after the first trim ends this batch, and arming the retry
      // timer is the last thing it does. Wait for that rather than for the
      // queue to shrink: pendingTrimSegments reads 4 while the batch is still
      // re-proving ownership, and un-pinning `lost` then lets that check
      // succeed, so the batch would keep trimming alongside the direct call
      // below and both would unlink the same segment.
      await vi.waitFor(() =>
        expect(internals.maintenanceRetryTimer).toBeDefined(),
      );
      expect(unlinked).toHaveLength(1);
      expect(internals.pendingTrimSegments).toHaveLength(4);

      // Re-proving the same token resumes the preserved queue. Calling the
      // batch directly avoids making this regression test wait for its 1s timer.
      delete (lock as unknown as Record<string, unknown>).lost;
      // Production only ever reaches runMaintenanceBatch() through the store's
      // serializing queue, so disarm the timer: a timer-driven batch would run
      // alongside the direct call, both would read pendingTrimSegments[0], and
      // both would unlink it.
      clearTimeout(internals.maintenanceRetryTimer);
      internals.maintenanceRetryTimer = undefined;
      await internals.runMaintenanceBatch();
      expect(unlinked).toHaveLength(5);
      expect(internals.pendingTrimSegments).toHaveLength(0);
      expect(store.metrics.pendingSegments).toBe(1);
    } finally {
      delete (lock as unknown as Record<string, unknown>).lost;
      unlink.mockRestore();
      await store.close().catch(() => undefined);
    }

    const reopened = new QwpNodeFileReplayStore({ directory });
    const recovered = await reopened.load();
    expect(recovered.map((record) => record.frameSequence)).toEqual([5n]);
    await reopened.close();
  });

  it("does not unlink a segment while ownership is unprovable", async () => {
    const directory = await trackedDirectory();
    const store = new QwpNodeFileReplayStore({ directory, maxSegmentBytes: 1 });
    await store.load();
    for (let sequence = 0n; sequence < 4n; sequence++) {
      await store.append({
        frameSequence: sequence,
        payload: Uint8Array.of(Number(sequence)),
      });
    }
    const internals = store as unknown as {
      slotLock: QwpNodeAdvisoryLock;
      segmentOrder: { path: string }[];
      trimSegment(segment: { path: string }): Promise<void>;
    };
    const head = internals.segmentOrder[0];
    Object.defineProperty(internals.slotLock, "lost", {
      configurable: true,
      get: () => true,
    });

    try {
      await expect(internals.trimSegment(head)).rejects.toMatchObject({
        name: "QwpReplayStoreLockUnprovableError",
      });
      expect(await assignedReplaySegments(directory)).toContain(
        basename(head.path),
      );
    } finally {
      delete (internals.slotLock as unknown as Record<string, unknown>).lost;
      await store.close().catch(() => undefined);
    }

    const reopened = new QwpNodeFileReplayStore({ directory });
    const recovered = await reopened.load();
    expect(recovered.map((record) => record.frameSequence)).toEqual([
      0n,
      1n,
      2n,
      3n,
    ]);
    await reopened.close();
  });

  it("retries activation after manifest ownership becomes unprovable", async () => {
    const directory = await trackedDirectory();
    const store = new QwpNodeFileReplayStore({ directory, maxSegmentBytes: 1 });
    await store.load();
    await store.append({ frameSequence: 0n, payload: Uint8Array.of(0) });
    const internals = store as unknown as {
      slotLock: QwpNodeAdvisoryLock;
      activateHotSpare(firstSequence: bigint): Promise<unknown>;
    };
    const ownership = vi
      .spyOn(internals.slotLock, "ownership")
      .mockResolvedValueOnce("owned")
      .mockResolvedValueOnce("owned")
      .mockResolvedValueOnce("owned")
      // The spare has its final manifest-optional pathname at this point.
      .mockResolvedValueOnce("unprovable");

    try {
      await expect(internals.activateHotSpare(1n)).rejects.toMatchObject({
        name: "QwpReplayStoreLockUnprovableError",
      });
    } finally {
      ownership.mockRestore();
    }

    // The retry must reuse the renamed spare, publish its manifest boundary,
    // and append normally rather than depending on rename(path, path).
    await store.append({ frameSequence: 1n, payload: Uint8Array.of(1) });
    await store.close();

    const reopened = new QwpNodeFileReplayStore({ directory });
    const recovered = await reopened.load();
    expect(recovered.map((record) => record.frameSequence)).toEqual([0n, 1n]);
    await reopened.close();
  });

  it.each([
    { acknowledgedThrough: 0n, expectedSequences: [1n, 2n] },
    { acknowledgedThrough: 2n, expectedSequences: [] },
  ])(
    "leaves recovery files intact when manifest ownership lapses after ACK $acknowledgedThrough",
    async ({ acknowledgedThrough, expectedSequences }) => {
      const directory = await trackedDirectory();
      const seed = new QwpNodeFileReplayStore({
        directory,
        maxSegmentBytes: 1,
      });
      await seed.load();
      for (let sequence = 0n; sequence < 3n; sequence++) {
        await seed.append({
          frameSequence: sequence,
          payload: Uint8Array.of(Number(sequence)),
        });
      }
      await (
        seed as unknown as {
          persistAcknowledgedThrough(frameSequence: bigint): Promise<void>;
        }
      ).persistAcknowledgedThrough(acknowledgedThrough);
      await seed.close();
      const before = await assignedReplaySegments(directory);

      const recovering = new QwpNodeFileReplayStore({ directory });
      const ownership = vi
        .spyOn(QwpNodeAdvisoryLock.prototype, "ownership")
        .mockResolvedValueOnce("unprovable");
      try {
        await expect(recovering.load()).rejects.toMatchObject({
          name: "QwpReplayStoreLockUnprovableError",
        });
      } finally {
        ownership.mockRestore();
        await recovering.close().catch(() => undefined);
      }
      expect(await assignedReplaySegments(directory)).toEqual(before);

      const reopened = new QwpNodeFileReplayStore({ directory });
      const recovered = await reopened.load();
      expect(recovered.map((record) => record.frameSequence)).toEqual(
        expectedSequences,
      );
      await reopened.close();
    },
  );

  it("survives a transient failure to read its own owner record", async () => {
    // Reading the record needs a descriptor; stat() and utimes() do not. So
    // process-wide descriptor pressure -- from anywhere in the host app -- and
    // EIO or NFS ESTALE fail precisely this one call while the rest of the
    // heartbeat still succeeds. Treating that as a takeover latched the lock
    // permanently, because the same step also stops the heartbeat that would
    // clear it: every later append then failed with "taken over by another
    // process" for a slot nobody took, and release() threw. Staleness of
    // provenAtMs is what keeps an unprovable beat fail-closed, and unlike a
    // latch it recovers.
    const directory = await trackedDirectory();
    const lock = await QwpNodeAdvisoryLock.acquire(directory);
    const beat = () =>
      (lock as unknown as { beat(): Promise<void> }).beat.call(lock);
    const ownerPath = join(directory, ".lock.owner");
    const recordPath = join(ownerPath, "owner");
    const record = await readFile(recordPath, "utf8");
    const untouched = await stat(ownerPath);

    // A directory where the record belongs yields EISDIR for every user, root
    // included, so this stands in for a transient fault without a mock.
    await unlink(recordPath);
    await mkdir(recordPath);
    // Adding and removing an entry moves the parent's mtime. Put it back, so
    // the beat's staleness check sees exactly the value it last wrote and the
    // read is the only thing that fails.
    await utimes(ownerPath, untouched.atime, untouched.mtime);

    await beat();
    expect(lock.lost).toBe(false);

    // The fault clears, and the lock is still usable rather than latched.
    await rm(recordPath, { recursive: true });
    await writeFile(recordPath, record);
    await utimes(ownerPath, untouched.atime, untouched.mtime);

    await beat();
    expect(lock.lost).toBe(false);
    await expect(lock.release()).resolves.toBeUndefined();
    await expect(stat(ownerPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("never re-proves a foreign owner after a stalled heartbeat", async () => {
    // A lapsed holder may refresh in place only while its acquisition token
    // still matches. Model external cleanup replacing the owner directory:
    // the resumed heartbeat must fence permanently without touching it.
    const directory = await trackedDirectory();
    const lock = await QwpNodeAdvisoryLock.acquire(directory);
    const beat = () =>
      (lock as unknown as { beat(): Promise<void> }).beat.call(lock);
    const ownerPath = join(directory, ".lock.owner");

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 20_000);
      expect(lock.lost).toBe(true);

      // A successor adopted the slot while this holder was stalled, and is
      // heartbeating: its directory carries its own token and a current mtime.
      await rm(ownerPath, { recursive: true, force: true });
      await mkdir(ownerPath);
      await writeFile(
        join(ownerPath, "owner"),
        JSON.stringify({
          pid: process.pid,
          host: hostname(),
          token: "successor-token",
        }),
      );
      const live = new Date(Date.now());
      await utimes(ownerPath, live, live);
      const successorMtimeMs = (await stat(ownerPath)).mtimeMs;

      await beat();

      // Fenced for good, and the successor's directory is byte-for-byte as it
      // left it -- neither stamped nor reclaimed.
      expect(lock.lost).toBe(true);
      expect((await stat(ownerPath)).mtimeMs).toBe(successorMtimeMs);
      expect(
        JSON.parse(await readFile(join(ownerPath, "owner"), "utf8")).token,
      ).toBe("successor-token");
    } finally {
      vi.useRealTimers();
    }
    await lock.release().catch(() => undefined);
  });

  it("fences a heartbeat that touches a successor after token handoff", async () => {
    // Pause a heartbeat after its token read, force an external handoff, then
    // resume it at the pathname touch. The old heartbeat may refresh the
    // successor's mtime, but the second token check must fence the predecessor.
    const directory = await trackedDirectory();
    const predecessor = new QwpNodeFileReplayStore({ directory });
    await predecessor.load();
    await predecessor.append({
      frameSequence: 0n,
      payload: Uint8Array.of(1),
    });

    type LockInternals = {
      beat(): Promise<void>;
      ownershipState(): Promise<"owned" | "foreign" | "unknown">;
    };
    const predecessorLock = (
      predecessor as unknown as { slotLock: QwpNodeAdvisoryLock }
    ).slotLock;
    const lockInternals = predecessorLock as unknown as LockInternals;
    const ownerPath = join(directory, ".lock.owner");

    const realOwnershipState =
      lockInternals.ownershipState.bind(predecessorLock);
    let resumeHeartbeat!: () => void;
    const heartbeatPaused = new Promise<void>((resolve) => {
      resumeHeartbeat = resolve;
    });
    let ownerRead!: () => void;
    const ownerWasRead = new Promise<void>((resolve) => {
      ownerRead = resolve;
    });
    let ownershipReads = 0;
    lockInternals.ownershipState = async () => {
      const state = await realOwnershipState();
      if (++ownershipReads === 1) {
        ownerRead();
        await heartbeatPaused;
      }
      return state;
    };

    const staleHeartbeat = lockInternals.beat();
    await ownerWasRead;

    await rm(ownerPath, { recursive: true, force: true });
    const successor = new QwpNodeFileReplayStore({ directory });
    await successor.load();
    await successor.append({
      frameSequence: 1n,
      payload: Uint8Array.of(22),
    });
    // Ensure the resumed utimes changes the successor's recorded mtime, so its
    // next heartbeat also proves that a foreign touch does not evict an owner
    // whose token still matches.
    await new Promise((resolve) => setTimeout(resolve, 10));
    resumeHeartbeat();
    await staleHeartbeat;

    expect(predecessorLock.lost).toBe(true);
    await expect(
      predecessor.append({
        frameSequence: 1n,
        payload: Uint8Array.of(11),
      }),
    ).rejects.toBeInstanceOf(QwpReplayStoreLockLostError);
    expect(await successor.readPayload(1n)).toEqual(Uint8Array.of(22));

    const successorLock = (
      successor as unknown as { slotLock: QwpNodeAdvisoryLock }
    ).slotLock;
    await (successorLock as unknown as LockInternals).beat();
    expect(successorLock.lost).toBe(false);
    await successor.append({
      frameSequence: 2n,
      payload: Uint8Array.of(33),
    });

    await predecessor.close().catch(() => undefined);
    await successor.close();
  });

  it("recovers a slot lock after a stall nobody contended", async () => {
    // Fencing on staleness is right -- the holder genuinely cannot prove it
    // still owns the slot -- but latching there is not. `beat()` is the only
    // writer of provenAtMs and used to decline to run once `lost`, so a
    // suspended VM, a debugger pause or a long event-loop block ended a
    // producer for the life of the process even with no contender at all.
    const directory = await trackedDirectory();
    const lock = await QwpNodeAdvisoryLock.acquire(directory);
    const beat = () =>
      (lock as unknown as { beat(): Promise<void> }).beat.call(lock);

    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 20_000);
      expect(lock.lost).toBe(true);

      await beat();

      // The token still matched, so nobody adopted the slot and the journal
      // behind it was never replayed by anyone else.
      expect(lock.lost).toBe(false);
    } finally {
      vi.useRealTimers();
    }
    await lock.release();
    await expectOnlyJavaSlotLockMetadata(directory);
  });

  it("does not reclaim a live process whose heartbeat timestamp lapsed", async () => {
    const directory = await trackedDirectory();
    const ownerPath = join(directory, ".lock.owner");
    await mkdir(ownerPath);
    // A live PID with an old mtime may be suspended inside a write. Reclaiming
    // it would let that descriptor modify a successor's accepted journal.
    await writeFile(
      join(ownerPath, "owner"),
      JSON.stringify({ pid: process.pid, host: hostname() }),
    );
    const longAgo = new Date(Date.now() - 60_000);
    await utimes(ownerPath, longAgo, longAgo);

    const store = new QwpNodeFileReplayStore({ directory });
    await expect(store.load()).rejects.toMatchObject({
      name: "QwpReplayStoreLockedError",
      directory,
    } satisfies Partial<QwpReplayStoreLockedError>);
  });

  it("reclaims a slot whose owner process is gone from this host", async () => {
    const directory = await trackedDirectory();
    const ownerPath = join(directory, ".lock.owner");
    await mkdir(ownerPath);
    // Fresh mtime, so only the dead PID can justify reclaiming the slot. The
    // kernel used to do this for us by releasing the flock on process exit.
    await writeFile(
      join(ownerPath, "owner"),
      JSON.stringify({ pid: 2147483647, host: hostname() }),
    );

    const store = new QwpNodeFileReplayStore({ directory });
    await expect(store.load()).resolves.toEqual([]);
    await store.close();
    await expectOnlyJavaSlotLockMetadata(directory);
  });

  it("does not reclaim an ambiguous predecessor whose PID this process now has", async () => {
    const directory = await trackedDirectory();
    const ownerPath = join(directory, ".lock.owner");
    await mkdir(ownerPath);
    // A producer SIGKILLed and restarted into the same PID -- the container
    // shape where the app is always PID 1, or PID wraparound. isPidAlive()
    // answers "yes" because the successor *is* that PID now. Neither a stale
    // heartbeat nor the retired instance spelling proves the old holder dead.
    await writeFile(
      join(ownerPath, "owner"),
      JSON.stringify({
        pid: process.pid,
        host: hostname(),
        instance: "00000000-0000-4000-8000-000000000000",
      }),
    );
    const longAgo = new Date(Date.now() - 60_000);
    await utimes(ownerPath, longAgo, longAgo);

    const store = new QwpNodeFileReplayStore({ directory });
    await expect(store.load()).rejects.toMatchObject({
      name: "QwpReplayStoreLockedError",
      directory,
    } satisfies Partial<QwpReplayStoreLockedError>);
  });

  it("does not reclaim a stalled worker-thread owner with the shared PID", async () => {
    const directory = await trackedDirectory();
    const ownerPath = join(directory, ".lock.owner");
    const worker = new Worker(
      `
        const fs = require("node:fs");
        const { hostname } = require("node:os");
        const { parentPort, workerData } = require("node:worker_threads");
        fs.mkdirSync(workerData.ownerPath);
        fs.writeFileSync(
          workerData.ownerPath + "/owner",
          JSON.stringify({
            pid: process.pid,
            host: hostname(),
            token: "worker-owner",
            instance: "legacy-worker-registry"
          })
        );
        parentPort.postMessage("ready");
        setInterval(() => {}, 1_000);
      `,
      { eval: true, workerData: { ownerPath } },
    );
    try {
      await new Promise<void>((resolve, reject) => {
        worker.once("message", () => resolve());
        worker.once("error", reject);
      });
      const longAgo = new Date(Date.now() - 60_000);
      await utimes(ownerPath, longAgo, longAgo);

      const store = new QwpNodeFileReplayStore({ directory });
      await expect(store.load()).rejects.toMatchObject({
        name: "QwpReplayStoreLockedError",
        directory,
      } satisfies Partial<QwpReplayStoreLockedError>);
    } finally {
      await worker.terminate();
    }
  });

  it("leaves a heartbeating same-PID holder from another registry alone", async () => {
    // The worker-thread shape. PROCESS_INSTANCE is minted per module registry,
    // and every worker loads its own copy of this module, so a live sibling
    // presents our PID, alive, with an instance we did not mint -- exactly the
    // shape of a dead predecessor. Only the heartbeat separates them, and
    // reclaiming a live holder let two threads append to one journal.
    const directory = await trackedDirectory();
    const ownerPath = join(directory, ".lock.owner");
    await mkdir(ownerPath);
    await writeFile(
      join(ownerPath, "owner"),
      JSON.stringify({
        pid: process.pid,
        host: hostname(),
        instance: "00000000-0000-4000-8000-000000000000",
      }),
    );
    // Current mtime: the holder is still heartbeating.
    const now = new Date();
    await utimes(ownerPath, now, now);

    const store = new QwpNodeFileReplayStore({ directory });
    await expect(store.load()).rejects.toMatchObject({
      name: "QwpReplayStoreLockedError",
      directory,
    } satisfies Partial<QwpReplayStoreLockedError>);
  });

  it("leaves a slot held by this process's own live acquisition alone", async () => {
    // The mirror of the case above: a record this process really did write
    // must never be reclaimed as a reused PID, or a lock would steal itself.
    const directory = await trackedDirectory();
    const lock = await QwpNodeAdvisoryLock.acquire(directory);
    try {
      await expect(QwpNodeAdvisoryLock.acquire(directory)).rejects.toThrow(
        /advisory lock is already held/,
      );
    } finally {
      await lock.release();
    }
  });

  it("leaves a slot owned by another host alone", async () => {
    const directory = await trackedDirectory();
    const ownerPath = join(directory, ".lock.owner");
    await mkdir(ownerPath);
    // A PID on another host cannot be probed for liveness. No timestamp can
    // prove it dead, so the slot remains held until an operator intervenes.
    await writeFile(
      join(ownerPath, "owner"),
      JSON.stringify({ pid: 4242, host: `${hostname()}-elsewhere` }),
    );
    await writeFile(join(directory, ".lock.pid"), "4242\n");

    const store = new QwpNodeFileReplayStore({ directory });
    await expect(store.load()).rejects.toMatchObject({
      name: "QwpReplayStoreLockedError",
      directory,
      holderPid: 4242,
    } satisfies Partial<QwpReplayStoreLockedError>);
  });

  it("retires logical lock files after a slot is fully drained", async () => {
    const rootDirectory = await trackedDirectory();
    const directory = join(rootDirectory, "sender-0");
    const store = new QwpNodeFileReplayStore({ directory });
    await store.load();
    await store.close();

    expect(await readdir(join(rootDirectory, ".slot-locks"))).toEqual([]);
    await expectOnlyJavaSlotLockMetadata(directory);
  });

  it("recovers a persisted dictionary and truncates a torn append tail", async () => {
    const directory = await trackedDirectory();
    const first = new QwpNodeFileReplayStore({ directory });
    await first.load();
    await first.appendSymbolDictionary(0, ["ETH-USD", "BTC-USD"]);
    await first.append({ frameSequence: 0n, payload: Uint8Array.of(1) });
    await first.close();
    await writeFile(join(directory, ".symbol-dict"), Uint8Array.of(1, 2, 3), {
      flag: "a",
    });

    const recovered = new QwpNodeFileReplayStore({ directory });
    await recovered.load();
    await expect(recovered.loadSymbolDictionary()).resolves.toEqual([
      "ETH-USD",
      "BTC-USD",
    ]);
    await recovered.appendSymbolDictionary(2, ["SOL-USD"]);
    await recovered.close();

    const verify = new QwpNodeFileReplayStore({ directory });
    await verify.load();
    await expect(verify.loadSymbolDictionary()).resolves.toEqual([
      "ETH-USD",
      "BTC-USD",
      "SOL-USD",
    ]);
    await verify.acknowledgeThrough(0n);
    await verify.close();
  });

  it("enforces its configured disk budget before writing", async () => {
    const directory = await trackedDirectory();
    // The smallest budget that can reserve a segment at all: one 33-byte
    // segment. The old literal (54 against the 4 MiB segment default) could
    // never reserve its first segment, so it exercised an unsatisfiable gate
    // rather than a budget verdict, and is now rejected at construction.
    const store = new QwpNodeFileReplayStore({
      directory,
      maxBytes: 33,
      maxSegmentBytes: 1,
      // Fails the over-budget append at once rather than waiting out the
      // default deadline.
      backpressurePolicy: QWP_SF_BACKPRESSURE_POLICY.ERROR,
    });
    await store.load();
    await expect(
      store.append({ frameSequence: 0n, payload: Uint8Array.of(1) }),
    ).resolves.toBeUndefined();
    expect(store.metrics.totalBytes).toBe(33);
    await expect(
      store.append({ frameSequence: 1n, payload: Uint8Array.of(2) }),
    ).rejects.toBeInstanceOf(QwpReplayStoreFullError);
    // Asserted while the store still holds the slot, so the owner directory is
    // expected here; the segment that would exceed the budget was never made.
    expect((await readdir(directory)).sort()).toEqual([
      ".lock",
      ".lock.owner",
      ".lock.pid",
      "sf-0000000000000000.sfa",
      "sf-manifest.bin",
    ]);
    await store.close();
  });

  it("rejects a journal budget smaller than one fixed segment", async () => {
    const directory = await trackedDirectory();
    // The finding's configuration: 1 MiB total against the 4 MiB segment
    // default. Every append would stall its whole deadline and then fail
    // forever, having written nothing.
    expect(
      () => new QwpNodeFileReplayStore({ directory, maxBytes: 1024 * 1024 }),
    ).toThrow(
      "store-and-forward maxBytes (sf_max_total_bytes) must reserve at least one whole segment " +
        "[maxBytes=1048576, maxSegmentBytes=4194304, segmentBytes=4194336]",
    );
    // One byte short of a segment, and the 32 header bytes nobody budgets for.
    expect(
      () => new QwpNodeFileReplayStore({ directory, maxBytes: 4194335 }),
    ).toThrow(RangeError);
    expect(
      () =>
        new QwpNodeFileReplayStore({ directory, maxBytes: 4 * 1024 * 1024 }),
    ).toThrow(RangeError);
    expect(
      () =>
        new QwpNodeFileReplayStore({
          directory,
          maxBytes: 32,
          maxSegmentBytes: 1,
        }),
    ).toThrow(RangeError);
    // Exactly one segment is accepted.
    expect(
      () =>
        new QwpNodeFileReplayStore({
          directory,
          maxBytes: 33,
          maxSegmentBytes: 1,
        }),
    ).not.toThrow();
    // The rejection precedes mkdir and the advisory lock, so a directory the
    // harness never created still does not exist afterwards. Asserting against
    // the tracked directory could not fail: the harness creates it, and the
    // constructor never touches the filesystem even when it accepts.
    const uncreated = join(directory, "never-created");
    expect(
      () =>
        new QwpNodeFileReplayStore({
          directory: uncreated,
          maxBytes: 1024 * 1024,
        }),
    ).toThrow(RangeError);
    await expect(readdir(uncreated)).rejects.toThrow(/ENOENT/);
  });

  it("rejects a logical batch that can never fit without waiting", async () => {
    const segmentFileSize = 33;
    const store = new QwpNodeFileReplayStore({
      directory: await trackedDirectory(),
      maxBytes: 40,
      maxSegmentBytes: 1,
      backpressurePolicy: QWP_SF_BACKPRESSURE_POLICY.WAIT,
      appendDeadlineMs: 60_000,
    });
    await store.load();

    await expect(
      store.prepareAppendBatch([Uint8Array.of(1), Uint8Array.of(2)]),
    ).rejects.toMatchObject({
      name: "QwpReplayStoreBatchTooLargeError",
      retryable: false,
      maxBytes: 40,
      frameCount: 2,
      requiredBytes: 2 * segmentFileSize,
    } satisfies Partial<QwpReplayStoreBatchTooLargeError>);
    expect(store.metrics).toMatchObject({
      waitingAppends: 0,
      totalBackpressureStalls: 0,
      totalAppendTimeouts: 0,
      pendingRecords: 0,
      pendingSegments: 0,
    });
    await expect(
      store.prepareAppendBatch([Uint8Array.of(1)]),
    ).resolves.toBeUndefined();
    await store.close();

    const twoSegmentStore = new QwpNodeFileReplayStore({
      directory: await trackedDirectory(),
      maxBytes: 2 * segmentFileSize,
      maxSegmentBytes: 1,
      backpressurePolicy: QWP_SF_BACKPRESSURE_POLICY.WAIT,
      appendDeadlineMs: 60_000,
    });
    await twoSegmentStore.load();
    await expect(
      twoSegmentStore.prepareAppendBatch([Uint8Array.of(1), Uint8Array.of(2)]),
    ).resolves.toBeUndefined();
    await twoSegmentStore.close();
  });

  it.each([QWP_SF_BACKPRESSURE_POLICY.ERROR, QWP_SF_BACKPRESSURE_POLICY.WAIT])(
    "rejects batches beyond retained-dictionary capacity under %s",
    async (backpressurePolicy) => {
      const segmentFileSize = 329;
      const store = new QwpNodeFileReplayStore({
        directory: await trackedDirectory(),
        maxBytes: 460,
        maxSegmentBytes: 297,
        durability: QWP_SF_DURABILITY.MEMORY,
        backpressurePolicy,
        appendDeadlineMs: 60_000,
      });
      try {
        await store.load();
        await store.appendSymbolDictionary(0, ["alpha", "beta"]);
        const payload = new Uint8Array(160);

        // The retained dictionary preserves two rounded segments even though
        // their reservation exceeds maxBytes. A third segment is still
        // impossible in an otherwise empty generation and must never wait.
        await expect(
          store.prepareAppendBatch([payload, payload]),
        ).resolves.toBeUndefined();
        await expect(
          store.prepareAppendBatch([payload, payload, payload]),
        ).rejects.toMatchObject({
          name: "QwpReplayStoreBatchTooLargeError",
          retryable: false,
          maxBytes: 460,
          frameCount: 3,
          requiredBytes: 3 * segmentFileSize,
        } satisfies Partial<QwpReplayStoreBatchTooLargeError>);
        expect(store.metrics).toMatchObject({
          waitingAppends: 0,
          totalBackpressureStalls: 0,
          totalAppendTimeouts: 0,
          pendingRecords: 0,
          pendingSegments: 0,
        });
      } finally {
        await store.close();
      }
    },
  );

  it.each([QWP_SF_BACKPRESSURE_POLICY.ERROR, QWP_SF_BACKPRESSURE_POLICY.WAIT])(
    "keeps retained-dictionary preflight and provisioning aligned above the live-frame floor under %s",
    async (backpressurePolicy) => {
      const mebibyte = 1024 * 1024;
      const segmentFileSize = 4 * mebibyte;
      const maxSegmentBytes = segmentFileSize - qwpSegmentFileSize(0);
      const maxBytes = 9 * segmentFileSize;
      const allowedSegments = 9;
      const store = new QwpNodeFileReplayStore({
        directory: await trackedDirectory(),
        maxBytes,
        maxSegmentBytes,
        durability: QWP_SF_DURABILITY.MEMORY,
        backpressurePolicy,
        appendDeadlineMs: 250,
      });
      try {
        await store.load();
        await store.appendSymbolDictionary(0, ["d".repeat(5 * mebibyte)]);
        const payload = new Uint8Array(maxSegmentBytes);
        const allowedBatch = Array<Uint8Array>(allowedSegments).fill(payload);

        // Nine 4 MiB reservations exceed the 32 MiB live-frame floor. They
        // remain independently admissible beside the retained dictionary,
        // while a tenth segment is impossible and must never wait.
        await expect(
          store.prepareAppendBatch(allowedBatch),
        ).resolves.toBeUndefined();
        await expect(
          store.prepareAppendBatch([...allowedBatch, payload]),
        ).rejects.toMatchObject({
          name: "QwpReplayStoreBatchTooLargeError",
          retryable: false,
          maxBytes,
          frameCount: allowedSegments + 1,
          requiredBytes: (allowedSegments + 1) * segmentFileSize,
        } satisfies Partial<QwpReplayStoreBatchTooLargeError>);

        for (let index = 0; index < allowedSegments; index++) {
          await store.append({ frameSequence: BigInt(index), payload });
        }
        expect(store.metrics).toMatchObject({
          waitingAppends: 0,
          totalBackpressureStalls: 0,
          totalAppendTimeouts: 0,
          pendingRecords: allowedSegments,
          pendingSegments: allowedSegments,
        });
        expect(store.metrics.totalBytes).toBeGreaterThan(maxBytes);
      } finally {
        await store.close();
      }
    },
  );

  it("accepts the smallest journal without depending on a symbol dictionary", async () => {
    const directory = await trackedDirectory();
    const segmentFileSize = 33;
    const store = new QwpNodeFileReplayStore({
      directory,
      maxBytes: segmentFileSize,
      maxSegmentBytes: 1,
      backpressurePolicy: QWP_SF_BACKPRESSURE_POLICY.WAIT,
      // Only bounds a regression in which the ACK never releases the append.
      // Releasing it trims the segment, which fsyncs the ACK watermark, the
      // manifest and the directory twice under any durability; on a loaded CI
      // runner that outlasted a 250 ms deadline.
      appendDeadlineMs: 5_000,
    });
    await store.load();
    // No appendSymbolDictionary() anywhere: the first reservation must not
    // depend on the schema happening to contain a SYMBOL column.
    await expect(
      store.append({ frameSequence: 0n, payload: Uint8Array.of(1) }),
    ).resolves.toBeUndefined();
    expect(store.metrics).toMatchObject({
      pendingSegments: 1,
      totalBytes: segmentFileSize,
      totalBackpressureStalls: 0,
      totalAppendTimeouts: 0,
    });
    // The journal is now full; an ACK -- not luck -- is what releases it.
    const blocked = store.append({
      frameSequence: 1n,
      payload: Uint8Array.of(2),
    });
    await vi.waitFor(() => expect(store.metrics.waitingAppends).toBe(1));
    await store.acknowledgeThrough(0n);
    await expect(blocked).resolves.toBeUndefined();
    expect(store.metrics.totalAppendTimeouts).toBe(0);
    await store.close();
  }, 15_000);

  it("does not wait on a non-retryable append invariant", async () => {
    const directory = await trackedDirectory();
    const store = new QwpNodeFileReplayStore({
      directory,
      backpressurePolicy: QWP_SF_BACKPRESSURE_POLICY.WAIT,
      appendDeadlineMs: 1_000,
    });
    await store.load();
    await store.append({ frameSequence: 0n, payload: Uint8Array.of(1) });

    await expect(
      store.append({ frameSequence: 0n, payload: Uint8Array.of(1) }),
    ).rejects.toMatchObject({
      name: "QwpReplayStoreError",
      retryable: false,
      message:
        "QWP store-and-forward sequence already exists [frameSequence=0]",
    });
    expect(store.metrics).toMatchObject({
      waitingAppends: 0,
      totalBackpressureStalls: 0,
      totalAppendTimeouts: 0,
    });
    await store.close();
  });

  it("checkpoints periodic frame and dictionary writes", async () => {
    const directory = await trackedDirectory();
    const store = new QwpNodeFileReplayStore({
      directory,
      durability: QWP_SF_DURABILITY.PERIODIC,
      checkpointIntervalMs: 25,
    });
    await store.load();
    await store.append({ frameSequence: 0n, payload: Uint8Array.of(1) });
    await store.appendSymbolDictionary(0, ["BTC-USD"]);
    expect(store.metrics.checkpointPending).toBe(true);

    await vi.waitFor(() => {
      expect(store.metrics.dirtyRecords).toBe(0);
      expect(store.metrics.checkpointPending).toBe(false);
      expect(store.metrics.totalCheckpoints).toBeGreaterThan(0);
      expect(store.metrics.totalCheckpointFailures).toBe(0);
    });
    await store.close();

    const recovered = new QwpNodeFileReplayStore({ directory });
    await expect(recovered.load()).resolves.toEqual([
      { frameSequence: 0n, payload: Uint8Array.of(1) },
    ]);
    await expect(recovered.loadSymbolDictionary()).resolves.toEqual([
      "BTC-USD",
    ]);
    await recovered.close();
  });

  it("supports memory durability without running checkpoints", async () => {
    const directory = await trackedDirectory();
    const store = new QwpNodeFileReplayStore({
      directory,
      durability: QWP_SF_DURABILITY.MEMORY,
    });
    await store.load();
    await store.append({ frameSequence: 0n, payload: Uint8Array.of(7) });
    await store.appendSymbolDictionary(0, ["ETH-USD"]);
    expect(store.metrics).toMatchObject({
      durability: QWP_SF_DURABILITY.MEMORY,
      dirtyRecords: 0,
      checkpointPending: false,
      totalCheckpoints: 0,
    });
    await store.close();
  });

  it("bounds waiting appends when a periodic checkpoint cannot recover", async () => {
    const directory = await trackedDirectory();
    const store = new QwpNodeFileReplayStore({
      directory,
      maxBytes: 66,
      maxSegmentBytes: 1,
      durability: QWP_SF_DURABILITY.PERIODIC,
      checkpointIntervalMs: 100,
      backpressurePolicy: QWP_SF_BACKPRESSURE_POLICY.WAIT,
      appendDeadlineMs: 500,
    });
    await store.load();
    await store.append({ frameSequence: 0n, payload: Uint8Array.of(1) });
    await store.append({ frameSequence: 1n, payload: Uint8Array.of(2) });
    await store.appendSymbolDictionary(0, ["BTC-USD"]);
    await unlink(join(directory, ".symbol-dict"));

    const blocked = store.append({
      frameSequence: 2n,
      payload: Uint8Array.of(3),
    });
    const rejection = expect(blocked).rejects.toBeInstanceOf(
      QwpReplayStoreAppendTimeoutError,
    );
    await vi.waitFor(() => expect(store.metrics.waitingAppends).toBe(1));
    await vi.waitFor(() =>
      expect(store.metrics.totalCheckpointFailures).toBeGreaterThan(0),
    );
    await rejection;
    expect(store.metrics).toMatchObject({
      waitingAppends: 0,
      totalAppendTimeouts: 1,
    });
    await expect(store.close()).rejects.toBeInstanceOf(
      QwpReplayStoreCheckpointError,
    );
    // The slot lock is released even though close() rejected: no owner
    // directory remains, so another store can take the slot.
    await expect(readdir(directory)).resolves.not.toContain(".lock.owner");
    const reopened = new QwpNodeFileReplayStore({ directory });
    await reopened.load();
    await reopened.close();
  });

  it("waits out a transient hot-spare write fault", async () => {
    const directory = await trackedDirectory();
    const store = new QwpNodeFileReplayStore({
      directory,
      maxSegmentBytes: 1,
      backpressurePolicy: QWP_SF_BACKPRESSURE_POLICY.WAIT,
      appendDeadlineMs: 3_000,
    });
    await store.load();
    await store.append({ frameSequence: 0n, payload: Uint8Array.of(1) });

    // Let the first append replenish its hot spare before injecting faults. The
    // first failure then hits background replenishment after frame 1; the second
    // hits frame 2's required provisioning path and reaches appendWithBackpressure
    // as a plain, retryable QwpReplayStoreError. The next retry uses the real
    // worker and succeeds.
    const internals = store as unknown as { hotSpare?: unknown };
    await vi.waitFor(() => expect(internals.hotSpare).toBeDefined());
    const transient = Object.assign(new Error("EACCES: permission denied"), {
      code: "EACCES",
    });
    const provision = vi
      .spyOn(qwpSegmentMaintenanceWorker, "provision")
      .mockRejectedValueOnce(transient)
      .mockRejectedValueOnce(transient);

    await store.append({ frameSequence: 1n, payload: Uint8Array.of(2) });
    await vi.waitFor(() => expect(provision).toHaveBeenCalledTimes(1));
    const recovering = store.append({
      frameSequence: 2n,
      payload: Uint8Array.of(3),
    });
    await vi.waitFor(() =>
      expect(store.metrics.totalBackpressureStalls).toBe(1),
    );
    await expect(recovering).resolves.toBeUndefined();
    expect(provision.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(store.metrics).toMatchObject({
      pendingRecords: 3,
      waitingAppends: 0,
      totalBackpressureStalls: 1,
      totalAppendTimeouts: 0,
    });

    provision.mockRestore();
    await store.close();
  }, 10_000);

  it("waits out a transient fault under the error backpressure policy too", async () => {
    // `error` is the journal-exhaustion policy. Applied to the whole retryable
    // class it rejected the caller's append on a transient provisioning fault
    // the journal absorbs a moment later -- neither journal exhaustion nor an
    // append deadline, the only two errors an sf_dir producer should see.
    const directory = await trackedDirectory();
    const store = new QwpNodeFileReplayStore({
      directory,
      maxSegmentBytes: 1,
      backpressurePolicy: QWP_SF_BACKPRESSURE_POLICY.ERROR,
      appendDeadlineMs: 3_000,
    });
    await store.load();
    await store.append({ frameSequence: 0n, payload: Uint8Array.of(1) });

    const internals = store as unknown as { hotSpare?: unknown };
    await vi.waitFor(() => expect(internals.hotSpare).toBeDefined());
    const transient = Object.assign(new Error("EACCES: permission denied"), {
      code: "EACCES",
    });
    const provision = vi
      .spyOn(qwpSegmentMaintenanceWorker, "provision")
      .mockRejectedValueOnce(transient)
      .mockRejectedValueOnce(transient);

    await store.append({ frameSequence: 1n, payload: Uint8Array.of(2) });
    await vi.waitFor(() => expect(provision).toHaveBeenCalledTimes(1));
    await expect(
      store.append({ frameSequence: 2n, payload: Uint8Array.of(3) }),
    ).resolves.toBeUndefined();
    expect(store.metrics).toMatchObject({
      pendingRecords: 3,
      totalBackpressureStalls: 1,
      totalAppendTimeouts: 0,
    });

    provision.mockRestore();
    await store.close();
  }, 10_000);

  it("still fails an exhausted journal fast under the error policy", async () => {
    // The other half of the contract: `error` must keep failing immediately on
    // capacity, which is the behaviour it documents.
    const directory = await trackedDirectory();
    const store = new QwpNodeFileReplayStore({
      directory,
      maxBytes: 66,
      maxSegmentBytes: 1,
      backpressurePolicy: QWP_SF_BACKPRESSURE_POLICY.ERROR,
      appendDeadlineMs: 30_000,
    });
    await store.load();
    await store.append({ frameSequence: 0n, payload: Uint8Array.of(1) });
    await store.append({ frameSequence: 1n, payload: Uint8Array.of(2) });

    const started = Date.now();
    await expect(
      store.append({ frameSequence: 2n, payload: Uint8Array.of(3) }),
    ).rejects.toBeInstanceOf(QwpReplayStoreFullError);
    // Immediately, not after the 30s deadline a `wait` journal would burn.
    expect(Date.now() - started).toBeLessThan(5_000);

    await store.close();
  });

  it("does not let a wall-clock step expire a parked append", async () => {
    // monotonic-clock.ts names append deadlines as one of the three budgets it
    // exists for, and the in-memory store measures the identical deadline that
    // way. Measured on Date.now(), an NTP correction or a VM resume expired a
    // wait that had barely started: the transient-fault path re-enters on a
    // fixed cadence and re-reads the deadline on every pass, so the very next
    // poll after the step rejected with QwpReplayStoreAppendTimeoutError --
    // one of the only two errors allowed to reach a producer.
    const directory = await trackedDirectory();
    const store = new QwpNodeFileReplayStore({
      directory,
      maxSegmentBytes: 1,
      backpressurePolicy: QWP_SF_BACKPRESSURE_POLICY.WAIT,
      appendDeadlineMs: 5_000,
    });
    await store.load();
    await store.append({ frameSequence: 0n, payload: Uint8Array.of(1) });

    const internals = store as unknown as { hotSpare?: unknown };
    await vi.waitFor(() => expect(internals.hotSpare).toBeDefined());
    const transient = Object.assign(new Error("EACCES: permission denied"), {
      code: "EACCES",
    });
    const provision = vi
      .spyOn(qwpSegmentMaintenanceWorker, "provision")
      .mockRejectedValueOnce(transient)
      .mockRejectedValueOnce(transient);

    await store.append({ frameSequence: 1n, payload: Uint8Array.of(2) });
    await vi.waitFor(() => expect(provision).toHaveBeenCalledTimes(1));
    const recovering = store.append({
      frameSequence: 2n,
      payload: Uint8Array.of(3),
    });
    await vi.waitFor(() =>
      expect(store.metrics.totalBackpressureStalls).toBe(1),
    );

    // The wall clock jumps past appendDeadlineMs while barely any real time
    // has elapsed. The step stays under the advisory lock's STALE_AFTER_MS,
    // which compares against a filesystem mtime and is wall-clock by design, so
    // this isolates the append deadline. Measured in elapsed time, the wait
    // survives the step and is released when maintenance self-heals.
    const realNow = Date.now;
    const clock = vi
      .spyOn(Date, "now")
      .mockImplementation(() => realNow.call(Date) + 8_000);
    try {
      await expect(recovering).resolves.toBeUndefined();
    } finally {
      clock.mockRestore();
    }
    expect(store.metrics).toMatchObject({
      waitingAppends: 0,
      totalAppendTimeouts: 0,
    });

    provision.mockRestore();
    await store.close();
  }, 10_000);

  it("keeps a parked append waiting across a transient trim fault", async () => {
    // The permanent checkpoint failure above reaches the append deadline.
    // Maintenance retries and self-heals, so a parked append must instead be
    // released when that retry frees capacity -- never rejected with the
    // retryable trim error, which is not the deadline error a producer watches.
    const directory = await trackedDirectory();
    const store = new QwpNodeFileReplayStore({
      directory,
      maxBytes: 66,
      maxSegmentBytes: 1,
      backpressurePolicy: QWP_SF_BACKPRESSURE_POLICY.WAIT,
      appendDeadlineMs: 5_000,
    });
    await store.load();
    await store.append({ frameSequence: 0n, payload: Uint8Array.of(1) });
    await store.append({ frameSequence: 1n, payload: Uint8Array.of(2) });

    const blocked = store.append({
      frameSequence: 2n,
      payload: Uint8Array.of(3),
    });
    await vi.waitFor(() => expect(store.metrics.waitingAppends).toBe(1));

    // Fail the trim that frees capacity once; the retry a second later uses the
    // real implementation, so the fault is genuinely transient.
    const unlink = vi
      .spyOn(qwpSegmentMaintenanceWorker, "unlink")
      .mockRejectedValueOnce(
        Object.assign(new Error("EACCES: permission denied"), {
          code: "EACCES",
        }),
      );

    await store.acknowledgeThrough(0n);

    // The parked append survives the fault: the retry releases it rather than
    // the failure rejecting it, and it never reaches its append deadline.
    await expect(blocked).resolves.toBeUndefined();
    expect(unlink).toHaveBeenCalled();
    expect(store.metrics).toMatchObject({
      waitingAppends: 0,
      totalAppendTimeouts: 0,
    });

    unlink.mockRestore();
    await store.close();
  }, 15_000);

  it("waits out a self-healing trim fault met by a fresh append, not only a parked one", async () => {
    // 687913b keeps an already-parked append waiting through a transient trim
    // fault. An append that arrives while the fault is parked meets it at
    // assertReady() instead of in the capacity wait, and used to reject the
    // flush with the retryable trim error there -- it must wait it out too.
    const directory = await trackedDirectory();
    const store = new QwpNodeFileReplayStore({
      directory,
      maxBytes: 66,
      maxSegmentBytes: 1,
      backpressurePolicy: QWP_SF_BACKPRESSURE_POLICY.WAIT,
      appendDeadlineMs: 5_000,
    });
    await store.load();
    await store.append({ frameSequence: 0n, payload: Uint8Array.of(1) });
    await store.append({ frameSequence: 1n, payload: Uint8Array.of(2) });

    // Fail the next trim once, then acknowledge to drive it: the maintenance
    // failure is parked and a retry is scheduled ~1 s later with the real
    // unlink. No append is waiting yet, so nothing is parked in the capacity
    // queue.
    const unlink = vi
      .spyOn(qwpSegmentMaintenanceWorker, "unlink")
      .mockRejectedValueOnce(
        Object.assign(new Error("EACCES: permission denied"), {
          code: "EACCES",
        }),
      );
    await store.acknowledgeThrough(0n);
    await vi.waitFor(() => expect(unlink).toHaveBeenCalled());

    // Issued only now, the append meets the parked failure at assertReady().
    // It must still resolve when the retry frees space, never reaching its
    // deadline nor surfacing the retryable trim error.
    const fresh = store.append({
      frameSequence: 2n,
      payload: Uint8Array.of(3),
    });
    await expect(fresh).resolves.toBeUndefined();
    expect(store.metrics).toMatchObject({
      waitingAppends: 0,
      totalAppendTimeouts: 0,
    });

    unlink.mockRestore();
    await store.close();
  }, 15_000);

  it("waits out a transient trim fault in the batch preflight too", async () => {
    // The preflight the reconnecting connection runs before a multi-frame
    // publication parked only on capacity, so it rethrew the very trim fault
    // append() waits out. maxBatchSizeBytes defaults to the segment size for
    // every sf_dir producer, so a flush large enough to split then failed on a
    // filesystem hiccup that an identical smaller flush absorbed -- and with
    // an error that is neither journal exhaustion nor an append deadline.
    const directory = await trackedDirectory();
    const store = new QwpNodeFileReplayStore({
      directory,
      maxBytes: 66,
      maxSegmentBytes: 1,
      backpressurePolicy: QWP_SF_BACKPRESSURE_POLICY.WAIT,
      appendDeadlineMs: 5_000,
    });
    await store.load();
    await store.append({ frameSequence: 0n, payload: Uint8Array.of(1) });
    await store.append({ frameSequence: 1n, payload: Uint8Array.of(2) });

    const unlink = vi
      .spyOn(qwpSegmentMaintenanceWorker, "unlink")
      .mockRejectedValueOnce(
        Object.assign(new Error("EACCES: permission denied"), {
          code: "EACCES",
        }),
      );
    await store.acknowledgeThrough(0n);
    await vi.waitFor(() => expect(unlink).toHaveBeenCalled());

    await expect(
      store.prepareAppendBatch([Uint8Array.of(3)]),
    ).resolves.toBeUndefined();
    expect(store.metrics).toMatchObject({ totalAppendTimeouts: 0 });

    unlink.mockRestore();
    await store.close();
  }, 15_000);

  it("waits out a transient trim fault on the symbol dictionary too", async () => {
    // The dictionary writes went straight to assertReady(), so one parked trim
    // fault rejected exactly the flushes that introduced a new symbol value
    // while every other flush in the same window was parked and succeeded a
    // moment later. That reached at()/atNow(), not only an explicit flush(),
    // with an error that is neither journal exhaustion nor an append deadline
    // -- and the ingress connection answered it by disabling delta symbol
    // dictionaries for the rest of the connection's life.
    const directory = await trackedDirectory();
    const store = new QwpNodeFileReplayStore({
      directory,
      maxBytes: 66,
      maxSegmentBytes: 1,
      backpressurePolicy: QWP_SF_BACKPRESSURE_POLICY.WAIT,
      appendDeadlineMs: 5_000,
    });
    await store.load();
    await store.append({ frameSequence: 0n, payload: Uint8Array.of(1) });
    await store.append({ frameSequence: 1n, payload: Uint8Array.of(2) });

    const unlink = vi
      .spyOn(qwpSegmentMaintenanceWorker, "unlink")
      .mockRejectedValueOnce(
        Object.assign(new Error("EACCES: permission denied"), {
          code: "EACCES",
        }),
      );
    await store.acknowledgeThrough(0n);
    await vi.waitFor(() => expect(unlink).toHaveBeenCalled());

    // Both dictionary entry points meet the parked failure at assertReady(),
    // exactly where a fresh append meets it, and must wait it out the same way.
    await expect(
      store.appendSymbolDictionary(0, ["new-symbol"]),
    ).resolves.toBeUndefined();
    await expect(store.loadSymbolDictionary()).resolves.toEqual(["new-symbol"]);
    expect(store.metrics).toMatchObject({ totalAppendTimeouts: 0 });

    unlink.mockRestore();
    await store.close();
  }, 15_000);

  it("reports an unprovable lock as retryable rather than as a takeover", async () => {
    // Reading the owner record is the only heartbeat step that needs a
    // descriptor, so descriptor pressure anywhere in the host process fails
    // precisely it while stat() and utimes() keep succeeding. Past the
    // liveness window that used to surface as QwpReplayStoreLockLostError --
    // retryable: false, and claiming a takeover that never happened -- which
    // terminated the ingress session for a fault that heals on its own.
    // Classified retryable, the append parks on it and heals; classified as a
    // takeover it would reject the producer outright. Parking is what proves
    // the classification, since only exhaustion and the append deadline are
    // allowed to surface.
    const directory = await trackedDirectory();
    const store = new QwpNodeFileReplayStore({
      directory,
      appendDeadlineMs: 10_000,
    });
    await store.load();
    await store.append({ frameSequence: 0n, payload: Uint8Array.of(1) });

    const ownerPath = join(directory, ".lock.owner");
    const recordPath = join(ownerPath, "owner");
    const record = await readFile(recordPath, "utf8");
    const untouched = await stat(ownerPath);
    // A directory where the record belongs yields EISDIR for every reader,
    // standing in for a transient fault without a mock.
    await unlink(recordPath);
    await mkdir(recordPath);
    await utimes(ownerPath, untouched.atime, untouched.mtime);

    const internals = store as unknown as {
      slotLock?: { provenAtMs: number };
    };
    internals.slotLock!.provenAtMs = Date.now() - 60_000;

    const parked = store.append({
      frameSequence: 1n,
      payload: Uint8Array.of(2),
    });
    // A takeover would have rejected here instead of stalling.
    await vi.waitFor(() =>
      expect(store.metrics.totalBackpressureStalls).toBeGreaterThanOrEqual(1),
    );

    // The fault clears and the parked append completes, so nothing was lost.
    await rm(recordPath, { recursive: true });
    await writeFile(recordPath, record);
    await utimes(ownerPath, untouched.atime, untouched.mtime);
    await expect(parked).resolves.toBeUndefined();
    expect(store.metrics).toMatchObject({
      pendingRecords: 2,
      totalAppendTimeouts: 0,
    });
    await store.close();
  }, 15_000);

  it("waits for ACK trimming without blocking the acknowledgement queue", async () => {
    const directory = await trackedDirectory();
    const store = new QwpNodeFileReplayStore({
      directory,
      maxBytes: 66,
      maxSegmentBytes: 1,
      backpressurePolicy: QWP_SF_BACKPRESSURE_POLICY.WAIT,
      appendDeadlineMs: 1_000,
    });
    await store.load();
    await store.append({ frameSequence: 0n, payload: Uint8Array.of(1) });
    await store.append({ frameSequence: 1n, payload: Uint8Array.of(2) });

    const blocked = store.append({
      frameSequence: 2n,
      payload: Uint8Array.of(3),
    });
    await vi.waitFor(() => expect(store.metrics.waitingAppends).toBe(1));
    await store.acknowledgeThrough(0n);
    await expect(blocked).resolves.toBeUndefined();
    expect(store.metrics).toMatchObject({
      pendingRecords: 2,
      waitingAppends: 0,
      totalBackpressureStalls: 1,
      totalAppendTimeouts: 0,
    });
    await store.close();
  });

  it("bounds disk-backpressure waits with a typed append timeout", async () => {
    const directory = await trackedDirectory();
    const store = new QwpNodeFileReplayStore({
      directory,
      maxBytes: 66,
      maxSegmentBytes: 1,
      backpressurePolicy: QWP_SF_BACKPRESSURE_POLICY.WAIT,
      appendDeadlineMs: 100,
    });
    await store.load();
    await store.append({ frameSequence: 0n, payload: Uint8Array.of(1) });
    await store.append({ frameSequence: 1n, payload: Uint8Array.of(2) });

    const blocked = store.append({
      frameSequence: 2n,
      payload: Uint8Array.of(3),
    });
    const rejection = expect(blocked).rejects.toMatchObject({
      name: "QwpReplayStoreAppendTimeoutError",
      maxBytes: 66,
      requiredBytes: 99,
      timeoutMs: 100,
    } satisfies Partial<QwpReplayStoreAppendTimeoutError>);
    await vi.waitFor(() => expect(store.metrics.waitingAppends).toBe(1));
    await rejection;
    expect(store.metrics).toMatchObject({
      waitingAppends: 0,
      totalBackpressureStalls: 1,
      totalAppendTimeouts: 1,
    });
    await store.close();
  });

  it("preserves a live frame budget after dictionary growth exhausts the target", async () => {
    const directory = await trackedDirectory();
    // 33 is one whole segment: the smallest legal budget. The dictionary below
    // still exceeds it, which is the condition this test exercises.
    const first = new QwpNodeFileReplayStore({
      directory,
      maxBytes: 33,
      maxSegmentBytes: 1,
      backpressurePolicy: QWP_SF_BACKPRESSURE_POLICY.ERROR,
    });
    await first.load();
    // Header + block metadata + this entry exceed the configured target.
    // Unlike frame bytes, this prefix never shrinks.
    await first.appendSymbolDictionary(0, ["abcdefghijklmnopqrstuvwxyz1234"]);
    expect(first.metrics.totalBytes).toBeGreaterThan(33);
    await expect(
      first.append({ frameSequence: 0n, payload: Uint8Array.of(1) }),
    ).resolves.toBeUndefined();
    await expect(
      first.append({ frameSequence: 1n, payload: Uint8Array.of(2) }),
    ).rejects.toBeInstanceOf(QwpReplayStoreFullError);

    await first.acknowledgeThrough(0n);
    await expect(
      first.append({ frameSequence: 1n, payload: Uint8Array.of(2) }),
    ).resolves.toBeUndefined();
    await first.close();

    const recovered = new QwpNodeFileReplayStore({
      directory,
      maxBytes: 33,
      maxSegmentBytes: 1,
    });
    await expect(recovered.load()).resolves.toEqual([
      { frameSequence: 1n, payload: Uint8Array.of(2) },
    ]);
    await expect(recovered.loadSymbolDictionary()).resolves.toEqual([
      "abcdefghijklmnopqrstuvwxyz1234",
    ]);
    await recovered.acknowledgeThrough(1n);
    await expect(
      recovered.append({ frameSequence: 2n, payload: Uint8Array.of(3) }),
    ).resolves.toBeUndefined();
    await recovered.close();
  });

  it("fails closed when a persisted record is corrupt", async () => {
    const directory = await trackedDirectory();
    const first = new QwpNodeFileReplayStore({ directory });
    await first.load();
    await first.append({ frameSequence: 0n, payload: Uint8Array.of(1) });
    await first.close();
    const [record] = await assignedReplaySegments(directory);
    await writeFile(join(directory, record), Uint8Array.of(0));

    const recovered = new QwpNodeFileReplayStore({ directory });
    await expect(recovered.load()).rejects.toBeInstanceOf(
      QwpReplayStoreCorruptionError,
    );
    await recovered.close();
  });

  it("accepts tuned in-memory reconnect for Node ingress", async () => {
    await expect(
      connectQwpNodeIngress({
        url: "ws://127.0.0.1:1/write/v4",
        reconnect: { reconnectMaxDurationMs: 100 },
      }),
    ).rejects.toBeInstanceOf(QwpReconnectExhaustedError);
  });
});

async function createTemporaryDirectory(): Promise<string> {
  return mkdtemp(join(tmpdir(), "qwp-replay-"));
}

async function assignedReplaySegments(directory: string): Promise<string[]> {
  return (await readdir(directory)).filter((name) => name.endsWith(".sfa"));
}

/**
 * Offset of `payload` inside a segment file, or -1 once repair has zeroed it
 * away. Distinguishes records still on disk from records the tail repair
 * removed, which the recovered frame list alone cannot show.
 */
async function payloadOffsetIn(
  segmentPath: string,
  payload: Uint8Array,
): Promise<number> {
  return (await readFile(segmentPath)).indexOf(Buffer.from(payload));
}
