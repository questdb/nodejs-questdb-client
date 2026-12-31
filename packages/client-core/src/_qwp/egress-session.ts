import {
  decodeQwpEgressMessageWithQueryFlags,
  encodeQwpBinds,
  encodeQwpCancel,
  encodeQwpCredit,
  encodeQwpQueryRequest,
  QWP_COMPRESSION_CODEC,
  QWP_EGRESS_CAPABILITY,
  QWP_QUERY_FLAG_COUNT_ROWS,
  QWP_QUERY_FLAG_DESIGNATED_TIMESTAMP,
  QWP_QUERY_FLAG_ERROR_POSITION,
  QWP_QUERY_FLAG_MAX_ROWS,
  QWP_QUERY_FLAG_OMIT_BINARY_VALUES,
  QWP_QUERY_FLAG_RESET_DICTIONARY,
  QWP_QUERY_FLAG_SERVICE_ACCOUNT,
  QWP_QUERY_FLAG_SKIP_ROWS,
  QWP_QUERY_FLAG_STATS,
  QWP_QUERY_FLAG_VARIABLES,
  QWP_RESET_MASK_DICTIONARY,
  QWP_STATUS,
  QwpBindSetter,
  type QwpEgressMessage,
  type QwpErrorSource,
  QwpExecDoneMessage,
  type QwpNegotiatedEgressCompression,
  QwpProtocolError,
  type QwpQueryErrorMessage,
  QwpResultBatch,
  QwpResultBatchDecoder,
  type QwpResultBatchMessage,
  QwpResultBatchView,
  QwpResultEndMessage,
  QwpServerInfoMessage,
} from "./_core";
import {
  validateQwpRowWindowBound,
  validateQwpServiceAccount,
  validateQwpVariables,
} from "./_core/egress";
import { QwpAsyncQueue } from "./_internal/async-queue";
import { sanitizeQwpDisplayText } from "./_internal/display-text";
import { validateQwpMaxBatchRows } from "./_internal/egress-limits";
import { monotonicNowMs } from "./_internal/monotonic-clock";
import {
  QWP_DEFAULT_EGRESS_RECONNECT_OPTIONS,
  QwpReconnectingEgressConnection,
} from "./_internal/reconnecting-egress-connection";
import { validateQwpEgressReconnectBackoffs } from "./_internal/reconnect-backoff";
import {
  exceedsQwpTimerCeiling,
  QWP_MAX_TIMER_DELAY_MS,
} from "./_internal/timer-bounds";
import {
  QwpConnectionCloseInfo,
  QwpEgressFailoverResetEvent,
  QwpEgressReconnectOptions,
  QwpHandshakeMetadata,
  QwpSendClosedError,
} from "./transport";
import type {
  QwpBinaryConnection,
  QwpConnectionFactory,
} from "./_internal/binary-connection";

/** Immutable notification-inbox counters for an egress session. */
export interface QwpEgressMetrics {
  readonly deliveredConnectionNotifications: number;
  readonly droppedConnectionNotifications: number;
}

/**
 * Flow control, deadlines and failover of a query session. Each runtime's
 * egress options include them; neither package root exports this interface on
 * its own.
 */
export interface QwpEgressSessionOptions {
  /**
   * SERVER_INFO handshake deadline. Defaults to 5 seconds. Capped at
   * 2,147,483,647ms (the host timer ceiling); a larger value throws a
   * `RangeError`.
   */
  serverInfoTimeoutMs?: number;
  /** Default per-query send-ahead credit. Defaults to zero (unbounded). */
  initialCredit?: number | bigint;
  /** Maximum decoded batches waiting for a consumer. Defaults to 4. */
  bufferPoolSize?: number;
  /**
   * Default per-query timeout, measured from the `query()` call. Zero or
   * undefined disables query timeouts. Once it expires no further batch is
   * delivered and the query is cancelled; see
   * {@link QwpEgressQueryOptions.timeoutMs} for how the outcome is reported.
   * The connect-string key is `query_timeout_ms`. Capped at 2,147,483,647ms
   * (the host timer ceiling); a larger value throws a `RangeError`.
   */
  queryTimeoutMs?: number;
  /**
   * Maximum wait for a terminal response after CANCEL, and the grace period of
   * a query timeout: how long an expired query may take to end before its
   * caller is released, and how long its connection may then take to drain
   * it. A connection that has not drained the query by then is closed: a
   * reconnecting session continues on a new one, while a session opened with
   * `reconnect: false` fails with {@link QwpEgressQueryCancelTimeoutError}. A
   * query ended with `cancel()` fails with that error as well; one already
   * released by its timeout or by leaving iteration keeps the error it was
   * released with. This client-initiated replacement emits `disconnected`
   * with {@link QwpEgressQueryCancelTimeoutError} as its cause, then
   * `reconnected` or `failed-over` on success. It does not deprioritize the
   * endpoint or replay the retired query. A `queryViews()` callback of that
   * query still running holds the replacement for up to one more period,
   * since the connection's decoding state cannot be reset under it; if it
   * has not returned by then, the session fails with
   * {@link QwpEgressQueryCancelTimeoutError} as well.
   *
   * Defaults to 5 seconds. Capped at 2,147,483,647ms (the host timer ceiling);
   * a larger value throws a `RangeError`.
   */
  cancelDrainTimeoutMs?: number;
  /**
   * Rejects a RESULT_BATCH declaring more rows than this. The connect helpers
   * default it to the `maxBatchRows` they put on the wire, so the request the
   * client makes is also the bound it enforces; decoder scratch is sized from
   * the declared row count and retained per pool slot, so an answer above the
   * request would set this session's memory floor for its lifetime.
   */
  maxBatchRows?: number;
  /**
   * Bounded failover policy. Failover and at-least-once active-query replay
   * are enabled by default; set false to keep one fixed connection.
   */
  reconnect?: QwpEgressReconnectOptions | false;
  /**
   * Bounded inbox depth for `reconnect.onEvent`. Defaults to 64, matching
   * ingress. Overflow drops the oldest pending notification.
   */
  connectionListenerInboxCapacity?: number;
  /**
   * Default notification immediately before an active query is re-executed.
   * Not-yet-consumed batches are discarded automatically; callers that retain
   * an already-consumed prefix should discard it here. A query's own
   * onFailoverReset overrides this callback, which is important for pooled
   * sessions whose request IDs may overlap.
   */
  onFailoverReset?: (
    event: QwpEgressFailoverResetEvent,
  ) => void | Promise<void>;
}

export interface QwpEgressQueryOptions {
  /**
   * Notification before this query is replayed after failover. Use it to clear
   * results already consumed from the old connection. Overrides the session's
   * onFailoverReset for this query; the callback is awaited before replay. The
   * query's timeout keeps running meanwhile, and a query whose timeout expires
   * first is not replayed.
   */
  onFailoverReset?: (
    event: QwpEgressFailoverResetEvent,
  ) => void | Promise<void>;
  /** Overrides session send-ahead credit. Zero explicitly disables flow control. */
  initialCredit?: number | bigint;
  /**
   * Replenishes positive initial credit by each RESULT_BATCH wire size after
   * the async iterator advances past that batch. Defaults to true.
   */
  autoCredit?: boolean;
  /**
   * Per-query timeout overriding the session default; zero disables it.
   *
   * It bounds the whole query, measured from the `query()` call: waiting for a
   * previous query to drain, any reconnect, server execution, and the time
   * spent consuming results, which is not interrupted. Once it expires no
   * further batch is delivered and the query is cancelled. The outcome is the
   * server's answer: a statement that completed, or a result that ended with
   * nothing withheld, still succeeds; otherwise iteration and `completion`
   * reject with {@link QwpEgressQueryTimeoutError}. A cancellation the
   * application requested before the timeout is reported as such. If the
   * server has not ended the query within `cancelDrainTimeoutMs`, or the
   * connection is lost, the timeout is reported at once and the query is not
   * replayed. Capped at 2,147,483,647ms (the host timer ceiling); a larger
   * value throws a `RangeError`.
   */
  timeoutMs?: number;
  /** Sets typed positional parameters; index 0 maps to SQL placeholder `$1`. */
  binds?: QwpBindSetter;
  /** Advanced escape hatch for an already encoded bind section. */
  bindCount?: number;
  /** Advanced escape hatch for an already encoded bind section. */
  bindPayload?: Uint8Array;
  /**
   * Ask a capable server to reset its connection-scoped symbol dictionary.
   * Silently omitted when the server lacks QUERY_FLAGS for rolling upgrades.
   */
  resetDictionary?: boolean;
  /**
   * Ask the server where in the query's text an error points. A
   * {@link QwpEgressQueryError} then carries `position`, a UTF-16 offset -- a
   * JavaScript string index -- into `sql`, or into `variables` when
   * `errorSource` is `QWP_ERROR_SOURCE.VARIABLES`, and the bare message,
   * without the `[n]` prefix, a position or an error number, that QuestDB
   * otherwise adds. An error the SQL engine raises without a position of its
   * own reports 0, the start of the text, as `/exec` does: a query timeout on
   * the server, or a query cancelled there with `CANCEL QUERY`. Errors that do
   * not come from the SQL engine, such as the cancellation `cancel()` sends,
   * carry no position.
   *
   * Silently omitted, like `stats`, `countRows` and `designatedTimestamp`,
   * when the server does not advertise QUERY_DETAILS, so it is safe during a
   * rolling upgrade.
   */
  errorPosition?: boolean;
  /**
   * Ask the server for execution statistics -- compile, execution, counting
   * and client-wait times, and JIT use -- which the completion then carries
   * as `stats`, for a result and for a statement alike. Silently omitted when
   * the server does not advertise QUERY_DETAILS.
   */
  stats?: boolean;
  /**
   * Ask the server for the number of rows in the whole result set, which the
   * result's completion then carries as `rowCount`, whatever `skipRows` and
   * `maxRows` leave out of the stream. When `maxRows` ends the stream first,
   * the server counts the remaining rows without sending them. Ignored by
   * statements, and silently omitted when the server does not advertise
   * QUERY_DETAILS.
   */
  countRows?: boolean;
  /**
   * Ask the server which column of the result is its designated timestamp,
   * which the result's completion then carries as `designatedTimestamp`: the
   * column's index in the schema of the first batch, or -1 when the result has
   * none, as QuestDB's `/exec` reports it in `timestamp`. Ignored by
   * statements, and silently omitted when the server does not advertise
   * QUERY_DETAILS or the connection negotiated a QWP version below 3: a
   * server that advertises QUERY_DETAILS but speaks only version 1 predates
   * the option, and its connections look like those of a newer server asked
   * for version 1.
   */
  designatedTimestamp?: boolean;
  /**
   * Ask the server to leave the bytes of BINARY values out of the result, as
   * QuestDB's `/exec` does, which sends every BINARY value as `[]`. Each
   * non-null BINARY value then arrives empty, zero bytes long, and a null as
   * null; the other columns are unchanged. The server neither copies nor
   * sends the bytes. Ignored by statements, and silently omitted when the
   * server does not advertise QUERY_DETAILS or the connection negotiated a
   * QWP version below 3, as for `designatedTimestamp`: the server then sends
   * the values in full.
   */
  omitBinaryValues?: boolean;
  /**
   * Rows to leave out at the start of the result set, like the offset of SQL
   * `LIMIT`. Zero, the default, leaves out none. A non-negative safe integer,
   * or a bigint no greater than 2^63 - 1. A server with QUERY_DETAILS ignores
   * it for statements.
   *
   * A row window cannot be dropped the way the reports above are: a server
   * without QUERY_DETAILS would stream the whole result. The query fails with
   * {@link QwpEgressRowWindowUnsupportedError} instead. `query()` rejects at
   * once if the currently bound endpoint lacks the capability. A query that
   * failover would replay on such an endpoint fails through its `completion`
   * and iteration, and so does one issued during a reconnect that reaches
   * such an endpoint, although its `query()` call resolves. A statement fails
   * the same way, since the client cannot tell it from a query before
   * sending it.
   */
  skipRows?: number | bigint;
  /**
   * The most rows to stream, after `skipRows`. Zero streams only the schema,
   * in one empty batch. Unbounded by default. A non-negative safe integer, or
   * a bigint no greater than 2^63 - 1. A server with QUERY_DETAILS ignores it
   * for statements. Like `skipRows`, it requires that capability, statements
   * included.
   */
  maxRows?: number | bigint;
  /**
   * The service account this query runs as instead of the session's, see
   * {@link QwpEgressSession.serviceAccount}: a name, or null for the account
   * the connection opened as. The server checks that the user may assume the
   * account, and the query fails when not. A query that fails, for that or any
   * other reason, leaves the session the account it had. After one that
   * succeeds, or is cancelled while it runs, also by its timeout, by leaving its
   * iteration or by a `queryViews()` callback that throws, the session runs as
   * the account the server reports, as after any query, or as the one named here
   * if the connection of a cancelled query ends before the server reports any.
   * For a pool of sessions that share one account: name it with each query.
   *
   * The name goes to the server verbatim, and must not hold a lone UTF-16
   * surrogate. A name needs a server that speaks QWP version 3 and advertises
   * QUERY_FLAGS; any other would not run the query as that account, so it
   * fails with {@link QwpEgressServiceAccountUnsupportedError} instead, as a
   * row window does without QUERY_DETAILS. The exception is the account a
   * browser's `sessionBootstrap.serviceAccount` opens every connection as:
   * the query goes there without the name. Such a query, like one that names
   * null, runs there as the account the connection runs as: the one it opened
   * as, unless an `ASSUME` or `EXIT SERVICE ACCOUNT` statement has changed it,
   * which the session does not see on such a server.
   */
  serviceAccount?: string | null;
  /**
   * Variables the query declares outside its SQL text, as the `variables`
   * parameter of QuestDB's `/exec` does: the assignments of a DECLARE block
   * without the DECLARE keyword, such as `@lo := 10, @sym := 'BTC-USD'`. The
   * server reads them as a DECLARE block that opens a query, an INSERT of a
   * query's rows, or an EXPLAIN of either; other statements do not read them. A
   * {@link QwpEgressQueryError} for an error in them carries `errorSource`
   * `QWP_ERROR_SOURCE.VARIABLES`, and its `position`, with `errorPosition`,
   * is the UTF-16 offset into this text rather than into `sql`. Null,
   * undefined and "" declare none.
   *
   * The text must not hold a lone UTF-16 surrogate. Variables need a server
   * that speaks QWP version 3 and advertises QUERY_FLAGS; any other would run
   * the query without them, so it fails with
   * {@link QwpEgressVariablesUnsupportedError} instead, as a row window does
   * without QUERY_DETAILS.
   */
  variables?: string | null;
}

interface QwpValidatedEgressSessionOptions {
  readonly serverInfoTimeoutMs: number;
  readonly initialCredit: number | bigint;
  readonly bufferPoolSize: number;
  readonly queryTimeoutMs: number;
  readonly cancelDrainTimeoutMs: number;
  readonly maxBatchRows?: number;
  readonly connectionListenerInboxCapacity: number;
}

interface QwpReplayableQueryRequest {
  readonly requestId: bigint;
  readonly sql: string;
  initialCredit: number | bigint;
  readonly bindCount?: number;
  readonly bindPayload?: Uint8Array;
  readonly resetDictionary: boolean;
  readonly errorPosition: boolean;
  readonly stats: boolean;
  readonly countRows: boolean;
  readonly designatedTimestamp: boolean;
  readonly omitBinaryValues: boolean;
  /** Absent rather than zero when no rows are skipped. */
  readonly skipRows?: number | bigint;
  readonly maxRows?: number | bigint;
  /**
   * Null for the account the connection opened as. A setServiceAccount() call
   * replaces an account taken from the session until the request is sent.
   */
  serviceAccount: string | null;
  /** Whether the query's options name `serviceAccount`. */
  readonly namesServiceAccount: boolean;
  /**
   * Whether the session only read `serviceAccount` from its connection, see
   * QwpEgressSession.accountFromConnection. Never for an account the query's
   * options name.
   */
  accountFromConnection: boolean;
  /**
   * The session's count of setServiceAccount() calls when the query took its
   * account: when query() was called for one its options name, and up to when
   * the request was sent otherwise. A later call is newer than the account the
   * query reports.
   */
  serviceAccountEpoch: number;
  /**
   * Set when the request is first encoded to be sent. A replay sends it again
   * as the account it had then.
   */
  sent: boolean;
  /** Absent rather than empty when the query declares no variables. */
  readonly variables?: string;
  readonly onFailoverReset?: QwpEgressQueryOptions["onFailoverReset"];
}

/** Default send-ahead credit used by Java and TypeScript: zero is unbounded. */
export const QWP_DEFAULT_EGRESS_INITIAL_CREDIT = 0;
/** Default wait for the initial or reconnected SERVER_INFO frame. */
export const QWP_DEFAULT_EGRESS_SERVER_INFO_TIMEOUT_MS = 5_000;
/** Default decoded result-buffer pool depth, matching the Java client. */
export const QWP_DEFAULT_EGRESS_BUFFER_POOL_SIZE = 4;

const MAX_UINT64 = 0xffffffffffffffffn;
/** No RESULT_BATCH has been decoded yet; batch sequences start at zero. */
const NO_DECODED_BATCH = -1n;
/**
 * The first QWP version whose servers honour the designated timestamp and the
 * omission of BINARY values. Servers that advertise QUERY_DETAILS shipped
 * before them, negotiate version 1, and would ignore both flags, ending a
 * result without the `designated_timestamp` trailer the client would read.
 */
const VERSION_3_QUERY_FLAGS_VERSION = 3;
/**
 * The first QWP version whose servers read the service account a query names.
 * Servers that speak only version 1 ignore QWP_QUERY_FLAG_SERVICE_ACCOUNT, and
 * would not run the query as the account.
 */
const SERVICE_ACCOUNT_VERSION = 3;
/**
 * Matches SQL that may be an ASSUME SERVICE ACCOUNT statement, the only one
 * after which a connection runs as a service account that no request named and
 * the connection did not open as. It ends with EXEC_DONE or QUERY_ERROR, so
 * the SQL of a result is skipped. A statement or a failed query that merely
 * holds the word matches too, and so does an ASSUME the server refused: the
 * session then takes the account for a chosen one, which only a server that
 * reads its name runs a query as.
 */
const MAY_ASSUME_SERVICE_ACCOUNT = /\bassume\b/i;
/**
 * The first QWP version whose servers read the variables a query declares.
 * Servers that speak only version 1 ignore QWP_QUERY_FLAG_VARIABLES, and would
 * run the query without them.
 */
const VARIABLES_VERSION = 3;
function validateOptionalTimeout(
  value: number | undefined,
  name: string,
): number {
  const timeout = value ?? 0;
  if (
    !Number.isFinite(timeout) ||
    timeout < 0 ||
    exceedsQwpTimerCeiling(timeout)
  ) {
    throw new RangeError(
      `${name} must be a non-negative finite number no greater than ${QWP_MAX_TIMER_DELAY_MS}`,
    );
  }
  return timeout;
}

function validateEgressSessionOptions(
  options: QwpEgressSessionOptions,
): QwpValidatedEgressSessionOptions {
  validateQwpEgressReconnectBackoffs(options.reconnect);
  const serverInfoTimeoutMs =
    options.serverInfoTimeoutMs ?? QWP_DEFAULT_EGRESS_SERVER_INFO_TIMEOUT_MS;
  if (
    !Number.isFinite(serverInfoTimeoutMs) ||
    serverInfoTimeoutMs <= 0 ||
    exceedsQwpTimerCeiling(serverInfoTimeoutMs)
  ) {
    throw new RangeError(
      `serverInfoTimeoutMs must be a positive finite number no greater than ${QWP_MAX_TIMER_DELAY_MS}`,
    );
  }
  return {
    serverInfoTimeoutMs,
    initialCredit: validateCredit(
      options.initialCredit ?? QWP_DEFAULT_EGRESS_INITIAL_CREDIT,
      "initialCredit",
    ),
    bufferPoolSize: validateBufferPoolSize(
      options.bufferPoolSize ?? QWP_DEFAULT_EGRESS_BUFFER_POOL_SIZE,
    ),
    queryTimeoutMs: validateOptionalTimeout(
      options.queryTimeoutMs,
      "queryTimeoutMs",
    ),
    cancelDrainTimeoutMs: validatePositiveTimeout(
      options.cancelDrainTimeoutMs ?? 5_000,
      "cancelDrainTimeoutMs",
    ),
    maxBatchRows: validateQwpMaxBatchRows(options.maxBatchRows),
    connectionListenerInboxCapacity: validateInboxCapacity(
      options.connectionListenerInboxCapacity ?? 64,
    ),
  };
}

function validateInboxCapacity(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(
      "connectionListenerInboxCapacity must be a positive safe integer",
    );
  }
  return value;
}

function validateBufferPoolSize(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError("bufferPoolSize must be a positive safe integer");
  }
  return value;
}

function validateCredit(value: number | bigint, name: string): number | bigint {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError(`${name} must be a non-negative safe integer`);
    }
    return value;
  }
  if (typeof value !== "bigint" || value < 0n || value > MAX_UINT64) {
    throw new RangeError(`${name} must fit in uint64`);
  }
  return value;
}

/**
 * A `skipRows` or `maxRows` option. Unset when undefined or null, as the other
 * options are through `??`.
 */
function validateRowWindowOption(
  value: number | bigint | undefined,
  name: string,
): number | bigint | undefined {
  return value === undefined || value === null
    ? undefined
    : validateQwpRowWindowBound(value, name);
}

function supportsQueryDetails(serverInfo: QwpServerInfoMessage): boolean {
  return (serverInfo.capabilities & QWP_EGRESS_CAPABILITY.QUERY_DETAILS) !== 0;
}

function supportsServiceAccounts(serverInfo: QwpServerInfoMessage): boolean {
  return (
    (serverInfo.capabilities & QWP_EGRESS_CAPABILITY.QUERY_FLAGS) !== 0 &&
    serverInfo.version >= SERVICE_ACCOUNT_VERSION
  );
}

function supportsVariables(serverInfo: QwpServerInfoMessage): boolean {
  return (
    (serverInfo.capabilities & QWP_EGRESS_CAPABILITY.QUERY_FLAGS) !== 0 &&
    serverInfo.version >= VARIABLES_VERSION
  );
}

function hasRowWindow(request: QwpReplayableQueryRequest): boolean {
  return request.skipRows !== undefined || request.maxRows !== undefined;
}

function validatePositiveTimeout(value: number, name: string): number {
  if (!Number.isFinite(value) || value <= 0 || exceedsQwpTimerCeiling(value)) {
    throw new RangeError(
      `${name} must be a positive finite number no greater than ${QWP_MAX_TIMER_DELAY_MS}`,
    );
  }
  return value;
}

export type QwpQueryCompletion = QwpResultEndMessage | QwpExecDoneMessage;

export class QwpEgressQueryError extends Error {
  constructor(
    readonly requestId: bigint,
    readonly status: number,
    message: string,
    /**
     * UTF-16 offset the error points at: an index into the SQL string the
     * query was issued with, or, when `errorSource` is
     * `QWP_ERROR_SOURCE.VARIABLES`, into its `variables` string. Present when
     * the query asked for it with `errorPosition` and the SQL engine raised
     * the error, and 0 when the engine named no position, as for a query
     * timeout on the server or `CANCEL QUERY`.
     */
    readonly position?: number,
    /**
     * The service account the connection runs as after the failed query, ""
     * for the user the session authenticated as. The session takes it, unless
     * a newer setServiceAccount() call has replaced it, or the query's options
     * named an account and it failed rather than being cancelled, see
     * {@link QwpEgressSession.serviceAccount}. Present when the server
     * reported it, as it does for a query of a version 3 connection; absent
     * when it rejected the request before reading it, which changes no
     * account. A query that names a service account the user may no longer
     * assume fails, and reports "".
     */
    readonly serviceAccount?: string,
    /**
     * Where the error lies: `QWP_ERROR_SOURCE.VARIABLES` when it lies in the
     * variables the query declared with `variables`, and `position` then
     * indexes into their text rather than into the SQL, `QWP_ERROR_SOURCE.SQL`
     * otherwise. Present when the query declared variables and the server
     * reported the error, unless it rejected the request before reading it.
     */
    readonly errorSource?: QwpErrorSource,
  ) {
    super(message);
    this.name = "QwpEgressQueryError";
  }
}

/**
 * The query asked for a row window -- `skipRows` or `maxRows` -- and the
 * endpoint does not advertise the QUERY_DETAILS capability it needs. Such a
 * server would stream the whole result, so the query is not sent to it.
 * `query()` rejects at once if the currently bound endpoint lacks the
 * capability. A query that failover would replay on such an endpoint fails
 * instead of being replayed, and so does one issued during a reconnect that
 * reaches such an endpoint: both reject their `completion` and iteration,
 * while the `query()` call resolves. Statements are refused the same way, as
 * the client cannot tell them from queries before sending them. Use SQL
 * `LIMIT` with servers that predate the capability.
 */
export class QwpEgressRowWindowUnsupportedError extends Error {
  constructor(readonly requestId: bigint) {
    super(
      `QWP endpoint does not advertise QUERY_DETAILS, which skipRows and maxRows require [requestId=${requestId}]`,
    );
    this.name = "QwpEgressRowWindowUnsupportedError";
  }
}

/**
 * The query runs as a service account, and the endpoint cannot read the
 * account a query names: it speaks a QWP version below 3, or does not
 * advertise QUERY_FLAGS. Such a server would not run the query as that
 * account, so the query is not sent to it. An account the connections open as
 * is the exception, and the query goes there without the name: the one of a
 * browser's `sessionBootstrap.serviceAccount`, and one the session only read
 * from its connection, see {@link QwpEgressSession.serviceAccount}. Like
 * {@link QwpEgressRowWindowUnsupportedError}, `query()` rejects at once if the
 * currently bound endpoint cannot read the account, and a query that failover
 * would replay on such an endpoint fails through its `completion` and
 * iteration instead. The session keeps its account; set it to null with
 * {@link QwpEgressSession.setServiceAccount} to send its queries there without
 * a name, to run as the account the connection opened as.
 */
export class QwpEgressServiceAccountUnsupportedError extends Error {
  constructor(
    readonly requestId: bigint,
    readonly serviceAccount: string,
  ) {
    super(
      `QWP endpoint cannot run a query as a service account: it needs QWP version 3 and QUERY_FLAGS [requestId=${requestId}, serviceAccount=${sanitizeQwpDisplayText(serviceAccount)}]`,
    );
    this.name = "QwpEgressServiceAccountUnsupportedError";
  }
}

/**
 * The query declares variables, and the endpoint cannot read them: it speaks a
 * QWP version below 3, or does not advertise QUERY_FLAGS. Such a server would
 * run the query without them, so the query is not sent to it. Like
 * {@link QwpEgressRowWindowUnsupportedError}, `query()` rejects at once if the
 * currently bound endpoint cannot read them, and a query that failover would
 * replay on such an endpoint fails through its `completion` and iteration
 * instead. Declare them in the SQL text, with a DECLARE block that opens it,
 * for such servers.
 */
export class QwpEgressVariablesUnsupportedError extends Error {
  constructor(readonly requestId: bigint) {
    super(
      `QWP endpoint cannot read the variables a query declares: it needs QWP version 3 and QUERY_FLAGS [requestId=${requestId}]`,
    );
    this.name = "QwpEgressVariablesUnsupportedError";
  }
}

/**
 * The query ran past its timeout (`queryTimeoutMs` or the per-query
 * `timeoutMs`) and was cancelled. Reported once the server has ended the
 * query, or after the grace period if it has not.
 */
export class QwpEgressQueryTimeoutError extends Error {
  constructor(
    readonly requestId: bigint,
    readonly timeoutMs: number,
  ) {
    super(`QWP query timed out after ${timeoutMs}ms [requestId=${requestId}]`);
    this.name = "QwpEgressQueryTimeoutError";
  }
}

/** Result iteration ended before the server completed the query. */
export class QwpEgressQueryAbandonedError extends Error {
  constructor(readonly requestId: bigint) {
    super(`QWP query result was abandoned [requestId=${requestId}]`);
    this.name = "QwpEgressQueryAbandonedError";
  }
}

/**
 * A cancelled query did not end within `cancelDrainTimeoutMs`. A query ended
 * with `cancel()` fails with this error; one released by its timeout or by
 * leaving iteration keeps the error it was released with. A reconnecting
 * session then replaces its connection, reporting this error as the `cause`
 * of its `disconnected` event, and runs the next query on the new one. The
 * session itself fails with this error if it was opened with
 * `reconnect: false`, or if a `queryViews()` callback of the query is still
 * running one more `cancelDrainTimeoutMs` later.
 */
export class QwpEgressQueryCancelTimeoutError extends Error {
  constructor(
    readonly requestId: bigint,
    readonly timeoutMs: number,
  ) {
    super(
      `QWP cancelled query did not terminate after ${timeoutMs}ms [requestId=${requestId}]`,
    );
    this.name = "QwpEgressQueryCancelTimeoutError";
  }
}

export class QwpEgressSessionClosedError extends Error {
  constructor(readonly closeInfo?: QwpConnectionCloseInfo) {
    super(
      closeInfo
        ? `QWP egress connection closed [code=${closeInfo.code}, reason=${closeInfo.reason}]`
        : "QWP egress session is closed",
    );
    this.name = "QwpEgressSessionClosedError";
  }
}

/**
 * What a query asks of its session. The operations returning a promise never
 * throw: every failure, including a session that has failed or closed, rejects
 * that promise. On a session still open, one naming a request that has left it
 * resolves without doing anything, since nothing is left to act on.
 */
interface QwpEgressQueryControl {
  cancel(requestId: bigint): Promise<void>;
  abandon(requestId: bigint): Promise<void>;
  grantCredit(
    requestId: bigint,
    additionalBytes: number | bigint,
    replayOnReconnect?: boolean,
    acceptWhenReconnectStarts?: boolean,
  ): Promise<void>;
  /** The query's timeout expired. */
  expire(requestId: bigint): void;
  /** An expired query has not ended within the grace period. */
  expireGrace(requestId: bigint): void;
  rejectView(requestId: bigint, error: Error): Promise<void>;
}

interface QwpQueuedResultBatch {
  readonly batch: QwpResultBatch;
  readonly creditBytes: number;
}

type QwpBatchReservation = "reserved" | "retired" | "reset";

type QwpViewBatchReservation =
  | { readonly status: "reserved"; readonly slot: number }
  | { readonly status: "retired" | "reset" };

interface QwpCompletionWaiter {
  readonly resolve: () => void;
  readonly reject: (error: unknown) => void;
}

/** Control handle returned by queryViews(). */
export interface QwpEgressViewQuery {
  readonly requestId: bigint;
  readonly completion: Promise<QwpQueryCompletion>;
  /** Waits without cancelling; false means only this wait timed out. */
  awaitCompletion(timeoutMs: number): Promise<boolean>;
  /**
   * Cancels the query: no further batch reaches the callback, and the outcome
   * follows the server's terminal response, as for
   * {@link QwpEgressQuery.cancel}. Once the query has ended, it resolves
   * without sending anything.
   */
  cancel(): Promise<void>;
  /**
   * Grants the server more send-ahead credit for this query, as
   * {@link QwpEgressQuery.grantCredit} does. A query that has ended is owed
   * none: the grant resolves without sending anything.
   */
  grantCredit(additionalBytes: number | bigint): Promise<void>;
  isDone(): boolean;
}

/** Query operations that are safe while a reusable batch callback is active. */
export type QwpEgressViewCallbackControl = Omit<
  QwpEgressViewQuery,
  "completion"
>;

/**
 * Runs while one reusable batch view is valid. Do not retain the batch,
 * columns, or raw byte slices after the callback settles.
 */
export type QwpResultBatchViewHandler = (
  batch: QwpResultBatchView,
  query: QwpEgressViewCallbackControl,
) => void | Promise<void>;

/** One QWP query/statement and its stream of materialized result batches. */
export class QwpEgressQuery implements AsyncIterable<QwpResultBatch> {
  private readonly batches = new QwpAsyncQueue<QwpQueuedResultBatch>();
  private readonly resolveCompletion: (value: QwpQueryCompletion) => void;
  private readonly rejectCompletion: (error: unknown) => void;
  private readonly completionWaiters = new Set<QwpCompletionWaiter>();
  private deliveredCreditBytes = 0;
  private bufferedBatchCount = 0;
  private bufferGeneration = 0;
  private readonly bufferWaiters = new Set<() => void>();
  private readonly availableViewSlots: number[];
  private readonly viewControl?: QwpEgressViewCallbackControl;
  private viewTail: Promise<void> = Promise.resolve();
  private decodedBatchCount = 0n;
  // Sequences are zero-based, so a one-batch response ends at 0 and the count
  // is 1. Comparing RESULT_END.finalSequence with the count rejected every
  // ordinary response: QuestDB sends the sequence of the last RESULT_BATCH it
  // emitted, not how many it emitted.
  private lastDecodedBatchSequence = NO_DECODED_BATCH;
  private decodedRowCount = 0n;
  private wireComplete = false;
  private terminal = false;
  // Set when the timeout expires or the application cancels. From then on no
  // result batch reaches the consumer, and batches still arriving are dropped
  // and credited however the consumer behaves, so the terminal response the
  // outcome waits for is never stuck behind a full slot pool. A statement that
  // completed has taken effect all the same and is reported as done.
  private withholding = false;
  // Set when the timeout expires: the outcome is then reported as a timeout
  // unless the application cancelled first.
  private deadlineReached = false;
  // A batch was kept from the consumer once results were withheld, so a
  // RESULT_END that follows no longer closes a complete result.
  private withheldBatch = false;
  private cancelledByApplication = false;
  private cancelClaimed = false;
  // Set while the result-view callback runs; callbacks run one at a time.
  private viewCallbackActive = false;
  // The deadline, then the grace period after it. One at a time.
  private timeoutTimer?: ReturnType<typeof setTimeout>;
  // Set once the consumer has heard how the query failed, or is bound to:
  // iteration or awaitCompletion() has thrown the error, or the consumer has
  // taken `completion`.
  private failureHeard = false;
  private onFailureHeard?: () => void;
  /**
   * @internal The promise behind {@link completion}, for the session to wait
   * for: taking this one does not count as the consumer hearing of a failure.
   */
  readonly outcome: Promise<QwpQueryCompletion>;
  /** Settles, without rejecting, once the query reaches its outcome. */
  private readonly ended: Promise<void>;

  constructor(
    readonly requestId: bigint,
    private readonly control: QwpEgressQueryControl,
    private readonly creditEnabled: boolean,
    private readonly autoCredit: boolean,
    private readonly bufferPoolSize: number,
    private readonly timeoutMs: number,
    private readonly viewHandler?: QwpResultBatchViewHandler,
  ) {
    let resolve!: (value: QwpQueryCompletion) => void;
    let reject!: (error: unknown) => void;
    this.outcome = new Promise<QwpQueryCompletion>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    // Consumers commonly use only `for await`; keep the parallel completion
    // rejection from becoming an unhandled promise while preserving
    // awaitability. The same handlers settle `ended`.
    this.ended = this.outcome.then(
      () => undefined,
      () => undefined,
    );
    this.resolveCompletion = resolve;
    this.rejectCompletion = reject;
    this.availableViewSlots = viewHandler
      ? Array.from({ length: bufferPoolSize }, (_, slot) => slot)
      : [];
    this.viewControl = viewHandler
      ? Object.freeze({
          requestId: this.requestId,
          awaitCompletion: (timeoutMs: number) =>
            this.awaitCompletion(timeoutMs),
          cancel: () => this.cancel(),
          grantCredit: (additionalBytes: number | bigint) =>
            this.grantCredit(additionalBytes),
          isDone: () => this.isDone(),
        })
      : undefined;
  }

  /**
   * The query's outcome: resolves with the server's last message, or rejects
   * with the error that ended the query, the one iteration throws. A rejection
   * that nobody handles is not reported as unhandled.
   */
  get completion(): Promise<QwpQueryCompletion> {
    this.hearFailure();
    return this.outcome;
  }

  /**
   * @internal Calls `callback` once the consumer hears how the query failed: at
   * once if it has taken `completion` already, which is about to reject. Never,
   * if it leaves without the error.
   */
  whenFailureHeard(callback: () => void): void {
    if (this.failureHeard) callback();
    else this.onFailureHeard = callback;
  }

  private hearFailure(): void {
    this.failureHeard = true;
    const heard = this.onFailureHeard;
    this.onFailureHeard = undefined;
    heard?.();
  }

  [Symbol.asyncIterator](): AsyncIterator<QwpResultBatch> {
    if (this.viewHandler) {
      throw new Error(
        "queryViews() delivers batches through its callback and is not async-iterable",
      );
    }
    const iterator = this.batches[Symbol.asyncIterator]();
    let nextTail: Promise<void> = Promise.resolve();
    return {
      next: () => {
        const next = nextTail.then(async () => {
          await this.releaseDeliveredCredit();
          let result: IteratorResult<QwpQueuedResultBatch>;
          try {
            result = await iterator.next();
          } catch (error) {
            this.hearFailure();
            throw error;
          }
          if (result.done) return { value: undefined, done: true } as const;
          this.releaseBufferedBatches(1);
          this.deliveredCreditBytes = result.value.creditBytes;
          return { value: result.value.batch, done: false } as const;
        });
        nextTail = next.then(
          () => undefined,
          () => undefined,
        );
        return next;
      },
      return: async () => {
        if (this.terminal) this.discardBufferedResults();
        else await this.control.abandon(this.requestId);
        return { value: undefined, done: true };
      },
    };
  }

  /**
   * Cancels the query. No further batch is delivered: batches already queued
   * are dropped, and the server is sent `CANCEL` together with the
   * flow-control credit those batches held. The outcome follows the server's
   * terminal response: a cancellation rejects iteration and `completion`
   * with a {@link QwpEgressQueryError} whose status is `QWP_STATUS.CANCELLED`,
   * a statement that completed anyway succeeds, and so does a result that
   * ended with nothing withheld.
   *
   * If the server does not end the query within `cancelDrainTimeoutMs`,
   * iteration and `completion` reject with
   * {@link QwpEgressQueryCancelTimeoutError}. A reconnecting session replaces
   * the connection; a session opened with `reconnect: false` fails instead.
   *
   * The returned promise settles once `CANCEL` has been sent, or once a
   * reconnect has taken it over: it then follows the replayed request, and a
   * later failure reaches the query and the session. A query sends at most
   * one `CANCEL`.
   *
   * A query that has already ended, as `isDone()` reports, has nothing left
   * to cancel: the returned promise resolves and nothing is sent, even if the
   * session has since closed or failed. A timer or an `AbortSignal` listener
   * that fires after the query completes may therefore still call it. This
   * method never throws: every failure rejects the returned promise.
   */
  cancel(): Promise<void> {
    // An ended query has nothing left to cancel, so its session is not asked:
    // one that has failed or closed since rejects every call. Asked once it
    // had handled the terminal response, the session used to throw
    // QwpProtocolError synchronously, past any .catch() on this promise.
    if (this.terminal) return Promise.resolve();
    return this.control.cancel(this.requestId);
  }

  /**
   * Grants the server `additionalBytes` more send-ahead credit for this
   * query. Use it to replenish credit by hand on a query run with
   * `autoCredit: false`.
   *
   * A query that has already ended is owed no credit: the returned promise
   * resolves and nothing is sent, even if the session has since closed or
   * failed. `additionalBytes` must be a non-negative safe integer or a
   * `bigint` that fits in uint64, whatever the query's state; any other value
   * rejects with a `RangeError`. This method never throws: every failure
   * rejects the returned promise.
   */
  grantCredit(additionalBytes: number | bigint): Promise<void> {
    try {
      validateCredit(additionalBytes, "additionalBytes");
    } catch (error) {
      return Promise.reject(error);
    }
    // An ended query takes no further batches, so it is owed no credit, and
    // its session is not asked, for the same reasons as in cancel().
    if (this.terminal) return Promise.resolve();
    // Replayable, and accepted as soon as a reconnect owns it. Both arguments
    // matter: the grant is recorded in the replayable request before its frame
    // is sent, so without the replay-supersession handling the replacement
    // received the same window twice -- once in the replayed request and again
    // in this CREDIT frame -- and without early acceptance a caller inside a
    // result-view callback waits for a reconnect that first drains it.
    return this.control.grantCredit(
      this.requestId,
      additionalBytes,
      true,
      true,
    );
  }

  /**
   * Waits for completion without changing the query lifecycle. A finite wait
   * returns false on expiry; the query remains active until it completes, is
   * cancelled explicitly, or its configured query deadline expires.
   */
  async awaitCompletion(timeoutMs: number): Promise<boolean> {
    const timeout = validateOptionalTimeout(timeoutMs, "completion timeoutMs");
    if (this.terminal) {
      await this.completion;
      return true;
    }
    if (timeout === 0) return false;
    return new Promise<boolean>((resolve, reject) => {
      const waiter: QwpCompletionWaiter = {
        resolve: () => {
          clearTimeout(timer);
          resolve(true);
        },
        reject: (error) => {
          clearTimeout(timer);
          this.hearFailure();
          reject(error);
        },
      };
      const timer = setTimeout(() => {
        this.completionWaiters.delete(waiter);
        resolve(false);
      }, timeout);
      this.completionWaiters.add(waiter);
    });
  }

  /** Whether the query has reached any terminal outcome. */
  isDone(): boolean {
    return this.terminal;
  }

  /** @internal Starts the timeout with what remains of its budget. */
  armDeadline(remainingMs: number): void {
    this.armTimer(remainingMs, () => this.control.expire(this.requestId));
  }

  /** @internal Bounds how long an expired query may take to end. */
  armGrace(graceMs: number): void {
    this.armTimer(graceMs, () => this.control.expireGrace(this.requestId));
  }

  /** @internal Whether the timeout has expired; results are withheld. */
  get pastDeadline(): boolean {
    return this.deadlineReached;
  }

  /** @internal Whether the application cancelled before the timeout. */
  get cancelledByUser(): boolean {
    return this.cancelledByApplication;
  }

  /**
   * @internal Whether results are withheld from the consumer: the timeout
   * expired or the application cancelled.
   */
  get withholdingResults(): boolean {
    return this.withholding;
  }

  /** @internal Whether the server streams this query under credit. */
  get flowControlled(): boolean {
    return this.creditEnabled;
  }

  /**
   * @internal Claims this request's single CANCEL. False once one has been
   * sent: the server ignores a second, so it would only cost a frame.
   */
  claimCancel(): boolean {
    if (this.cancelClaimed) return false;
    this.cancelClaimed = true;
    return true;
  }

  /** @internal The error reporting that this query ran out of time. */
  timeoutError(): QwpEgressQueryTimeoutError {
    return new QwpEgressQueryTimeoutError(this.requestId, this.timeoutMs);
  }

  /**
   * @internal The error reporting an application cancel for a result whose
   * stream ended after rows had been withheld: the server finished before it
   * acted on the CANCEL, but the consumer did not receive the whole result.
   * Carries the service account the stream's last frame reported, if any.
   */
  cancelledError(serviceAccount?: string): QwpEgressQueryError {
    return new QwpEgressQueryError(
      this.requestId,
      QWP_STATUS.CANCELLED,
      `QWP query was cancelled before its result completed [requestId=${this.requestId}]`,
      undefined,
      serviceAccount,
    );
  }

  /**
   * @internal Called when the timeout expires. No further batch reaches the
   * consumer: queued ones are dropped. Returns the flow-control credit they
   * held, which the server needs back to stream on toward its terminal.
   */
  expireDeadline(): number {
    if (this.terminal) return 0;
    this.deadlineReached = true;
    return this.withholdResults();
  }

  /**
   * @internal Called when the application cancels, which outranks a timeout
   * expiring later. Results are withheld exactly as they are at the timeout,
   * and the credit returned is what the dropped batches held.
   */
  cancelByUser(): number {
    if (this.terminal) return 0;
    this.cancelledByApplication = true;
    return this.withholdResults();
  }

  private withholdResults(): number {
    if (this.withholding) return 0;
    this.withholding = true;
    // Also wakes a receive loop parked on a full slot pool, which then drops
    // the batch it holds instead of queueing it.
    return this.discardBufferedResults();
  }

  /** @internal Waits for one decoded materialized-batch slot. */
  async reserveMaterializedBatch(): Promise<QwpBatchReservation> {
    const generation = this.bufferGeneration;
    while (
      !this.terminal &&
      !this.withholding &&
      generation === this.bufferGeneration &&
      this.bufferedBatchCount >= this.bufferPoolSize
    ) {
      await new Promise<void>((resolve) => this.bufferWaiters.add(resolve));
    }
    if (this.terminal || this.withholding) return "retired";
    if (generation !== this.bufferGeneration) return "reset";
    this.bufferedBatchCount++;
    return "reserved";
  }

  /** @internal Publishes a batch after reserveMaterializedBatch(). */
  pushReserved(batch: QwpResultBatch, creditBytes: number): void {
    if (this.terminal || this.withholding) {
      if (!this.terminal) this.withheldBatch = true;
      this.releaseBufferedBatches(1);
      return;
    }
    this.countDecodedBatch(batch.batchSequence, batch.rowCount);
    this.batches.push({ batch, creditBytes });
  }

  /** @internal Releases a reservation when decoding fails. */
  releaseMaterializedBatch(): void {
    this.releaseBufferedBatches(1);
  }

  /** @internal Waits for one reusable zero-copy view slot. */
  async reserveViewBatch(): Promise<QwpViewBatchReservation> {
    const generation = this.bufferGeneration;
    while (
      !this.terminal &&
      !this.withholding &&
      generation === this.bufferGeneration &&
      this.availableViewSlots.length === 0
    ) {
      await new Promise<void>((resolve) => this.bufferWaiters.add(resolve));
    }
    if (this.terminal || this.withholding) return { status: "retired" };
    if (generation !== this.bufferGeneration) return { status: "reset" };
    return { status: "reserved", slot: this.availableViewSlots.shift()! };
  }

  /** @internal Queues a decoded view after reserveViewBatch(). */
  pushReservedView(
    batch: QwpResultBatchView,
    creditBytes: number,
    slot: number,
  ): void {
    if (this.terminal || this.withholding) {
      if (!this.terminal) this.withheldBatch = true;
      batch.release();
      this.releaseViewSlot(slot);
      return;
    }
    this.countDecodedBatch(batch.batchSequence, batch.rowCount);
    const generation = this.bufferGeneration;
    this.viewTail = this.viewTail.then(async () => {
      if (this.terminal || generation !== this.bufferGeneration) {
        batch.release();
        this.releaseViewSlot(slot);
        return;
      }
      if (this.withholding) {
        // Decoded ahead before the timeout expired or the application
        // cancelled, so it is dropped unread. Its credit still goes back: the
        // server streams on toward the terminal response the outcome waits
        // for.
        this.withheldBatch = true;
        batch.release();
        this.releaseViewSlot(slot);
        if (this.creditEnabled && !this.wireComplete && creditBytes > 0) {
          this.returnCredit(creditBytes);
        }
        return;
      }
      let handlerError: Error | undefined;
      this.viewCallbackActive = true;
      try {
        await this.viewHandler!(batch, this.viewControl!);
      } catch (error) {
        handlerError =
          error instanceof Error ? error : new Error(String(error));
      } finally {
        this.viewCallbackActive = false;
        batch.release();
        this.releaseViewSlot(slot);
      }
      if (generation !== this.bufferGeneration) return;
      if (handlerError) {
        void this.control
          .rejectView(this.requestId, handlerError)
          .catch(() => undefined);
        return;
      }
      if (
        !this.autoCredit ||
        this.terminal ||
        this.wireComplete ||
        creditBytes === 0
      ) {
        return;
      }
      // Credit and cancellation sends must not hold a view slot or its drain
      // barrier: reconnect resets wait on that barrier before transport sends
      // resume. The session send tail preserves wire order and owns failures.
      this.returnCredit(creditBytes);
    });
  }

  /** @internal Releases a reservation when zero-copy decoding fails. */
  releaseViewBatch(slot: number): void {
    this.releaseViewSlot(slot);
  }

  /** @internal */
  get usesViews(): boolean {
    return this.viewHandler !== undefined;
  }

  /** @internal Whether a result-view callback is running now. */
  get viewCallbackRunning(): boolean {
    return this.viewCallbackActive;
  }

  /** @internal Whether the server's terminal response has been received. */
  get terminalReceived(): boolean {
    return this.wireComplete;
  }

  /** @internal */
  async finish(completion: QwpQueryCompletion): Promise<void> {
    this.wireComplete = true;
    if (this.viewHandler) await this.viewTail;
    if (this.terminal) return;
    if (completion.kind === "result-end") {
      if (this.withheldBatch) {
        // Rows were kept from the consumer once the timeout expired or the
        // application cancelled, so what it received is not the whole result.
        // A statement's EXEC_DONE has no rows to withhold and is reported as
        // done: it has taken effect.
        this.fail(
          this.cancelledByApplication
            ? this.cancelledError(completion.serviceAccount)
            : this.timeoutError(),
        );
        return;
      }
      if (
        completion.finalSequence !== this.expectedFinalSequence ||
        completion.totalRows !== this.decodedRowCount
      ) {
        throw new QwpProtocolError(
          `QWP RESULT_END totals do not match decoded results [requestId=${this.requestId}, finalSequence=${completion.finalSequence}, expectedFinalSequence=${this.expectedFinalSequence}, decodedBatches=${this.decodedBatchCount}, totalRows=${completion.totalRows}, decodedRows=${this.decodedRowCount}]`,
        );
      }
    }
    this.terminal = true;
    this.wakeBufferWaiters();
    this.clearTimeout();
    this.deliveredCreditBytes = 0;
    this.batches.end();
    this.resolveCompletion(completion);
    for (const waiter of this.completionWaiters) waiter.resolve();
    this.completionWaiters.clear();
  }

  /** @internal Preserves batch/callback order before a wire query error. */
  async finishError(error: QwpEgressQueryError): Promise<void> {
    this.wireComplete = true;
    if (this.viewHandler) await this.viewTail;
    if (this.terminal) return;
    // The server honoured the CANCEL the timeout sent. A cancel the application
    // asked for first is still reported as its own.
    this.fail(
      this.deadlineReached &&
        !this.cancelledByApplication &&
        error.status === QWP_STATUS.CANCELLED
        ? this.timeoutError()
        : error,
    );
  }

  /** @internal */
  fail(error: unknown): void {
    if (this.terminal) return;
    this.terminal = true;
    this.wakeBufferWaiters();
    this.clearTimeout();
    this.deliveredCreditBytes = 0;
    this.batches.fail(error);
    this.rejectCompletion(error);
    for (const waiter of this.completionWaiters) waiter.reject(error);
    this.completionWaiters.clear();
  }

  /** @internal Discards queued results and retires the consumer immediately. */
  retire(error: Error): number {
    if (this.terminal) return 0;
    const discardedCredit = this.discardBufferedResults();
    this.fail(error);
    return discardedCredit;
  }

  /** @internal Whether the consumer has retired while the wire still drains. */
  get retired(): boolean {
    return this.terminal;
  }

  /**
   * @internal Records a batch dropped unread because the consumer has retired
   * or results are withheld, and returns the credit to restore for it.
   */
  dropLateBatch(creditBytes: number): number {
    if (this.withholding && !this.terminal) this.withheldBatch = true;
    return this.creditEnabled ? creditBytes : 0;
  }

  /** @internal */
  async resetForReplay(): Promise<void> {
    this.deliveredCreditBytes = 0;
    this.bufferGeneration++;
    this.decodedBatchCount = 0n;
    this.lastDecodedBatchSequence = NO_DECODED_BATCH;
    this.decodedRowCount = 0n;
    this.wireComplete = false;
    this.releaseBufferedBatches(this.batches.clear().length);
    this.wakeBufferWaiters();
    await this.viewTail;
  }

  /** @internal Waits until all callback-scoped views have been released. */
  waitForViewDrain(): Promise<void> {
    return this.viewTail;
  }

  /**
   * The sequence RESULT_END must carry for the batches decoded so far.
   *
   * Every query response carries at least one RESULT_BATCH -- batch 0 holds the
   * schema, so the server's empty-cursor shortcut is guarded on a sequence
   * above zero -- but a peer that ends a stream without one has no negative
   * sequence to send. Zero is the only value it can spell, so accept it there
   * and let the row totals below carry the integrity check.
   */
  private get expectedFinalSequence(): bigint {
    return this.lastDecodedBatchSequence === NO_DECODED_BATCH
      ? 0n
      : this.lastDecodedBatchSequence;
  }

  private countDecodedBatch(batchSequence: bigint, rowCount: number): void {
    this.decodedBatchCount++;
    this.lastDecodedBatchSequence = batchSequence;
    this.decodedRowCount += BigInt(rowCount);
  }

  private clearTimeout(): void {
    if (!this.timeoutTimer) return;
    clearTimeout(this.timeoutTimer);
    this.timeoutTimer = undefined;
  }

  private armTimer(delayMs: number, onExpiry: () => void): void {
    this.clearTimeout();
    if (this.terminal) return;
    this.timeoutTimer = setTimeout(() => {
      this.timeoutTimer = undefined;
      onExpiry();
    }, delayMs);
  }

  private returnCredit(creditBytes: number): void {
    // The session send tail owns failures, and a query no longer active on
    // the session is owed nothing: the grant then resolves without a frame.
    void this.control
      .grantCredit(this.requestId, creditBytes, false)
      .catch(() => undefined);
  }

  private discardBufferedResults(): number {
    let creditBytes = this.deliveredCreditBytes;
    this.deliveredCreditBytes = 0;
    const dropped = this.batches.clear();
    if (dropped.length > 0 && this.withholding) this.withheldBatch = true;
    this.releaseBufferedBatches(dropped.length);
    for (const queued of dropped) {
      creditBytes += queued.creditBytes;
    }
    return this.creditEnabled ? creditBytes : 0;
  }

  private releaseBufferedBatches(count: number): void {
    if (count > 0) {
      this.bufferedBatchCount = Math.max(0, this.bufferedBatchCount - count);
    }
    this.wakeBufferWaiters();
  }

  private wakeBufferWaiters(): void {
    for (const resolve of this.bufferWaiters) resolve();
    this.bufferWaiters.clear();
  }

  private releaseViewSlot(slot: number): void {
    this.availableViewSlots.push(slot);
    this.wakeBufferWaiters();
  }

  private async releaseDeliveredCredit(): Promise<void> {
    const creditBytes = this.deliveredCreditBytes;
    this.deliveredCreditBytes = 0;
    if (!this.autoCredit || this.terminal || creditBytes === 0) return;
    try {
      // Raced against the query's end. Without a connection the CREDIT waits
      // for the replacement, and a query that ends meanwhile -- its timeout
      // expired during the outage, say -- no longer needs it. Awaited alone,
      // the grant kept this iterator waiting until the reconnect settled, up
      // to failoverMaxDurationMs after completion had reported the outcome.
      await Promise.race([
        this.control.grantCredit(this.requestId, creditBytes, false),
        this.ended,
      ]);
    } catch (error) {
      // Transport failures fail the query through the session send tail. If a
      // terminal response won the race, no replenishment is needed anymore.
      if (!this.terminal) throw error;
    }
  }
}

const QWP_EGRESS_SESSION_CONSTRUCTOR = Symbol("QWP egress session constructor");

const QUERY_TIMED_OUT = Symbol("QWP query timed out");

/** Settles once the query's own timeout has released its consumer. */
function endedByTimeout(
  query: QwpEgressQuery,
): Promise<typeof QUERY_TIMED_OUT> {
  return new Promise((resolve) => {
    query.outcome.catch((error: unknown) => {
      if (error instanceof QwpEgressQueryTimeoutError) resolve(QUERY_TIMED_OUT);
    });
  });
}

/**
 * A query() that has not become the active query yet. Returning a pooled lease
 * abandons it: started afterwards, it would run under the next borrower.
 */
interface QwpPendingQueryStart {
  /** Rejects with the abandonment, for waitToStart() to race. */
  readonly abandoned: Promise<never>;
  error?: Error;
  abandon(error: Error): void;
}

/**
 * The steps a reconnecting connection runs on its session to replay the active
 * query onto a new connection. They are the session's private methods, so its
 * constructor fills these in for the function that opened the connection.
 */
interface QwpEgressReplayHooks {
  prepareConnectionReset?: (serverInfo: QwpServerInfoMessage) => Promise<void>;
  encodeActiveQueryRequest?: (
    serverInfo: QwpServerInfoMessage,
    requestId: bigint,
  ) => Uint8Array;
  notifyFailoverReset?: (event: QwpEgressFailoverResetEvent) => Promise<void>;
  onConnectionLost?: () => void;
  onConnectionRestored?: () => void;
}

/**
 * Browser-safe QWP egress session.
 *
 * The server currently executes one query at a time per connection, so this
 * session deliberately rejects a query issued while another is still running.
 * A query whose caller has already been released -- abandoned, or past its
 * timeout -- may still be draining on the connection; a new query waits for
 * that rather than failing. A completed query's materialized batches may
 * still be consumed while the next query runs.
 */
export class QwpEgressSession implements QwpEgressQueryControl {
  private readonly decoder = new QwpResultBatchDecoder();
  private readonly receiveLoop: Promise<void>;
  private readonly resolveServerInfo: (value: QwpServerInfoMessage) => void;
  private readonly rejectServerInfo: (error: unknown) => void;
  private readonly serverInfoTimer: ReturnType<typeof setTimeout>;
  private readonly defaultQueryTimeoutMs: number;
  private readonly defaultInitialCredit: number | bigint;
  private readonly bufferPoolSize: number;
  private readonly cancelDrainTimeoutMs: number;
  private readonly idleWaiters = new Set<() => void>();
  /** Callers of cancel() released once a reconnect owns their CANCEL. */
  private readonly connectionLossWaiters = new Set<() => void>();
  private readonly pendingStarts = new Set<QwpPendingQueryStart>();
  private active?: QwpEgressQuery;
  private activeRequest?: QwpReplayableQueryRequest;
  private nextRequestId = 0n;
  private sendTail: Promise<void> = Promise.resolve();
  private currentServerInfo?: QwpServerInfoMessage;
  private failure?: Error;
  private closing = false;
  private closePromise?: Promise<void>;
  private cancelDrainRequestId?: bigint;
  private cancelDrainTimer?: ReturnType<typeof setTimeout>;
  /**
   * Bounds a result-view callback that holds up a drain replacement. Kept out
   * of the drain slot, which a lost connection clears: the reconnect that
   * follows drains the same callback before it resets the session.
   */
  private viewHoldTimer?: ReturnType<typeof setTimeout>;
  /**
   * Set while a reconnecting transport is without a connection. A query that
   * no longer needs a server -- its timeout expired, its consumer is gone --
   * then ends at once instead of waiting out a drain bound, and is not replayed.
   */
  private connectionLost = false;
  /**
   * The active query ended with the lost connection and will not be replayed.
   * It stays active, absorbing whatever the old connection had queued, until
   * the replacement connection is up.
   */
  private activeDetached = false;
  /**
   * Counts manual credit grants recorded in the replayable request, and the
   * last count a replay encoded. A grant reaches the next connection through
   * the replayed QUERY_REQUEST or through its own CREDIT frame, and comparing
   * the two is what keeps it from arriving twice or not at all.
   */
  private manualCreditEpoch = 0;
  private replayedCredit: { requestId?: bigint; epoch: number } = { epoch: 0 };
  /**
   * The query_flags of the QUERY_REQUEST encoded last, which is the one on
   * the wire: an encode precedes every send, and a replay that re-encodes the
   * request waits until the old connection's terminal response, if any, has
   * been decoded. They decide the trailers of the terminal response.
   *
   * Kept after the query leaves the session rather than cleared with it, so a
   * terminal response still queued when the session closes decodes, and is
   * reported as the closed session it is rather than as a protocol fault.
   */
  private responseQueryFlags = 0;
  /**
   * The service account the session's queries run as, null for the account
   * their connection opened as. See {@link serviceAccount}.
   */
  private currentServiceAccount: string | null = null;
  /**
   * Whether nobody chose {@link currentServiceAccount}: a query that named no
   * account reported it, so it is the one the connection opened as, as the
   * cookie of a browser's bootstrapQwpBrowserSession() call makes it. Later
   * queries name it, so that it holds across reconnects, but an endpoint that
   * cannot read the name is sent them without it rather than refused: it opens
   * its connection through the same cookie, and ran them so before the session
   * knew the account.
   */
  private accountFromConnection = false;
  /**
   * Counts setServiceAccount() calls. A query that took its account before the
   * latest one ran under an older choice, so the account it reports does not
   * replace the account the application set since.
   */
  private serviceAccountEpoch = 0;
  /**
   * Set while the server has refused {@link currentServiceAccount} and no
   * consumer has heard of it: until one does, queries go on naming the account,
   * see {@link adoptServiceAccount}. The queries refused meanwhile share the
   * object, so that a consumer that hears after the account has been settled
   * does not settle a later refusal.
   */
  private unheardRefusal?: object;
  /**
   * The service account every connection of the session opens as, null for
   * the user it authenticates as: a browser's `sessionBootstrap.serviceAccount`,
   * which its `qdbServiceAccount` cookie carries to each upgrade. A server that
   * cannot read the account a query names runs a query as this one all the
   * same, while no ASSUME or EXIT SERVICE ACCOUNT statement has changed the
   * account of the connection.
   */
  private readonly openingServiceAccount: string | null;
  /** Initial SERVER_INFO; use serverInfo for the current post-failover snapshot. */
  readonly ready: Promise<QwpServerInfoMessage>;

  /**
   * Query sessions come from connectQwpNodeEgress(), connectQwpBrowserEgress()
   * and the pooled clients; this constructor takes a token only the internal
   * factories hold.
   *
   * @internal
   * @hidden
   */
  constructor(
    token: typeof QWP_EGRESS_SESSION_CONSTRUCTOR,
    private readonly connection: QwpBinaryConnection,
    options: QwpEgressSessionOptions = {},
    replayHooks?: QwpEgressReplayHooks,
    openingServiceAccount?: string,
  ) {
    if (token !== QWP_EGRESS_SESSION_CONSTRUCTOR) {
      throw new TypeError(
        "QWP egress sessions must be created by connectQwpNodeEgress(), connectQwpBrowserEgress() or a QWP client",
      );
    }
    let validated: QwpValidatedEgressSessionOptions;
    try {
      if (
        options.reconnect &&
        !(connection instanceof QwpReconnectingEgressConnection)
      ) {
        throw new Error(
          "egress reconnect options require a reconnecting connection; open the session with connectQwpEgressSession()",
        );
      }
      validated = validateEgressSessionOptions(options);
    } catch (error) {
      try {
        void connection
          .close(1002, "invalid QWP egress session options")
          .catch(() => undefined);
      } catch {
        // Preserve the configuration error when transport cleanup also fails.
      }
      throw error;
    }
    this.defaultQueryTimeoutMs = validated.queryTimeoutMs;
    this.defaultInitialCredit = validated.initialCredit;
    this.bufferPoolSize = validated.bufferPoolSize;
    this.cancelDrainTimeoutMs = validated.cancelDrainTimeoutMs;
    this.decoder.maxBatchRows = validated.maxBatchRows;
    this.openingServiceAccount = openingServiceAccount || null;
    let resolve!: (value: QwpServerInfoMessage) => void;
    let reject!: (error: unknown) => void;
    this.ready = new Promise<QwpServerInfoMessage>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    void this.ready.catch(() => undefined);
    this.resolveServerInfo = resolve;
    this.rejectServerInfo = reject;
    this.serverInfoTimer = setTimeout(() => {
      const error = new Error("timed out waiting for QWP SERVER_INFO");
      this.fail(error);
      void this.connection
        .close(1002, "missing QWP SERVER_INFO")
        .catch(() => undefined);
    }, validated.serverInfoTimeoutMs);
    this.receiveLoop = this.consumeMessages();
    if (replayHooks) {
      replayHooks.prepareConnectionReset = (serverInfo) =>
        this.prepareConnectionReset(serverInfo);
      replayHooks.encodeActiveQueryRequest = (serverInfo, requestId) =>
        this.encodeActiveQueryRequest(serverInfo, requestId);
      replayHooks.notifyFailoverReset = (event) =>
        this.notifyFailoverReset(event, options.onFailoverReset);
      replayHooks.onConnectionLost = () => this.handleConnectionLost();
      replayHooks.onConnectionRestored = () => this.completeConnectionReset();
    }
  }

  get closed(): Promise<QwpConnectionCloseInfo> {
    return this.connection.closed;
  }

  get handshake(): QwpHandshakeMetadata {
    return this.connection.handshake;
  }

  /**
   * Immutable notification-inbox counters for this session's reconnect
   * observer, the egress counterpart of `QwpSender.metrics.ingress`.
   *
   * A `reconnect.onEvent` observer runs on a bounded inbox that drops its
   * oldest pending entry under overflow, exactly as ingress does. Nothing
   * reported those drops, and no gap in the delivered stream reveals them
   * either, because `attempt` resets to one on every success: six outages that
   * discarded eleven events were indistinguishable from a healthy two. A
   * non-zero drop count means the observer is not keeping up.
   */
  get metrics(): QwpEgressMetrics {
    const inbox = this.connection.getEgressMetrics?.();
    return Object.freeze({
      deliveredConnectionNotifications:
        inbox?.deliveredConnectionNotifications ?? 0,
      droppedConnectionNotifications:
        inbox?.droppedConnectionNotifications ?? 0,
    });
  }

  /**
   * Cached immutable SERVER_INFO for the currently bound endpoint. Reading it
   * never initiates a connection or failover walk. It is undefined before the
   * initial bind and refreshes after every successful reconnect.
   */
  get serverInfo(): QwpServerInfoMessage | undefined {
    return this.currentServerInfo;
  }

  /**
   * The service account the session's queries run as, or null when they run
   * as the account their connection opened as: the user the session
   * authenticated as, or, in a browser, the service account that the
   * `sessionBootstrap` assumed, which the `qdbServiceAccount` cookie carries
   * to every connection. `ASSUME SERVICE ACCOUNT` and `EXIT SERVICE ACCOUNT`
   * change it, as does {@link setServiceAccount}. So does the server when the
   * user can no longer assume the account: the query that finds out fails,
   * and once its consumer has the error, the session runs as the account its
   * connection opened as again, the user unless a browser's cookie opened it
   * as a service account. The consumer has the error once iteration or
   * `awaitCompletion()` has thrown it, or once it has taken `completion`. One
   * that leaves without it, or that the query's timeout has released, would
   * not learn that later statements run as another account. The session then
   * keeps its account, and the next query that names the refused one fails too.
   * The session also keeps its account when a query fails whose options named
   * one, for whatever reason, while one cancelled as it runs, also by its
   * timeout, by leaving its iteration or by a {@link queryViews} callback that
   * throws, counts like one that succeeds, even if its connection ends before
   * the server has reported its account. The server reports the account with
   * the last frame of each query, before the query's `completion` settles, and
   * the session names it with each query, so it holds across failover
   * reconnects. A report does not undo a {@link setServiceAccount} call made
   * after its query was sent, or after `query()` was called with an account in
   * its options: the account set then is the newer choice. A session whose
   * connection opened as a service account reads that account once a query has
   * reported it. On such a connection, `EXIT SERVICE ACCOUNT` lasts until the
   * next query, which runs as the account the connection opened as again: only
   * an `/exec` request can clear the cookie.
   *
   * This needs a server that speaks QWP version 3 and advertises QUERY_FLAGS.
   * Any other reads and reports no account: it runs a query as the account the
   * connection runs as, the one it opened as until an `ASSUME` or `EXIT
   * SERVICE ACCOUNT` statement changes it for the rest of the connection,
   * which this property does not see. There, a query that runs as a service
   * account, the session's or the one its options name, fails with
   * {@link QwpEgressServiceAccountUnsupportedError} before it is sent. A query
   * that asks for the account the connection opened as is sent without a name,
   * and so runs as that account only while no such statement has changed it:
   * one whose options name null, one that runs as the account a browser's
   * `sessionBootstrap.serviceAccount` opens every connection as, and one that
   * runs as an account nobody set, which the session only read from its
   * connection, because the cookie of a `bootstrapQwpBrowserSession()` call
   * opened it as that account. A session that read such an account from a newer
   * server thus keeps running its queries after failing over to an older one.
   * The exception is an account first reported by a statement or a failed query
   * whose text holds the word ASSUME, such as an `ASSUME SERVICE ACCOUNT` the
   * server refused: the session cannot tell whether that query assumed it, and
   * treats it as set until {@link setServiceAccount} is called with null.
   */
  get serviceAccount(): string | null {
    return this.currentServiceAccount;
  }

  /**
   * Runs the session's next queries as the given service account, as
   * `ASSUME SERVICE ACCOUNT` does, or, with null or "", as the account their
   * connection opened as, usually the user the session authenticated as. The
   * server checks the account with the next query: when the user may not
   * assume it, that query fails, and once its consumer has the error, the
   * session runs as the account its connection opened as again. A query already
   * sent is not affected, and the account it reports when it ends does not
   * replace the one set here. A query not sent yet, because it waits for an
   * earlier one to drain or for a reconnect, runs as the account set here,
   * unless its options name one of their own, whose report does not replace the
   * one set here either. See {@link QwpEgressSession.serviceAccount}.
   *
   * @param serviceAccount name of the service account, sent verbatim; it must
   * not hold a lone UTF-16 surrogate
   */
  setServiceAccount(serviceAccount: string | null): void {
    this.currentServiceAccount = validateQwpServiceAccount(serviceAccount);
    this.accountFromConnection = false;
    this.unheardRefusal = undefined;
    this.serviceAccountEpoch++;
    // A request not sent yet, one that a reconnect holds, took the session's
    // account when its query started. Nothing has run as that account, so the
    // request takes the newer one.
    const request = this.activeRequest;
    if (request && !request.sent && !request.namesServiceAccount) {
      request.serviceAccount = this.currentServiceAccount;
      request.accountFromConnection = false;
      request.serviceAccountEpoch = this.serviceAccountEpoch;
    }
  }

  /** Effective codec and level echoed by the server on the active endpoint. */
  get negotiatedCompression(): QwpNegotiatedEgressCompression | undefined {
    const serverInfo = this.currentServerInfo;
    if (
      serverInfo?.compressionCodec === QWP_COMPRESSION_CODEC.ZSTD &&
      serverInfo.compressionLevel !== null
    ) {
      return { codec: "zstd", level: serverInfo.compressionLevel };
    }
    if (serverInfo?.compressionCodec === QWP_COMPRESSION_CODEC.RAW) {
      return { codec: "raw", level: 0 };
    }
    if (serverInfo?.compressionCodec !== null && serverInfo !== undefined) {
      return {
        codec: "unknown",
        level: 0,
        contentEncoding: `codec=${serverInfo.compressionCodec};level=${serverInfo.compressionLevel ?? 0}`,
      };
    }
    return this.connection.handshake.negotiatedCompression;
  }

  /** Effective Zstd level, or zero for raw or unknown negotiation. */
  get negotiatedZstdLevel(): number {
    const compression = this.negotiatedCompression;
    return compression?.codec === "zstd" ? compression.level : 0;
  }

  async query(
    sql: string,
    options: QwpEgressQueryOptions = {},
  ): Promise<QwpEgressQuery> {
    return this.startQuery(sql, options);
  }

  /**
   * Executes a query through a bounded, reusable, zero-copy batch callback.
   * Callbacks run serially and are awaited before their batch is invalidated
   * and flow-control credit is replenished. The receive loop decodes ahead
   * into the remaining reusable slots, up to bufferPoolSize.
   */
  async queryViews(
    sql: string,
    onBatch: QwpResultBatchViewHandler,
    options: QwpEgressQueryOptions = {},
  ): Promise<QwpEgressViewQuery> {
    if (typeof onBatch !== "function") {
      throw new TypeError("queryViews onBatch must be a function");
    }
    return this.startQuery(sql, options, onBatch);
  }

  private async startQuery(
    sql: string,
    options: QwpEgressQueryOptions,
    viewHandler?: QwpResultBatchViewHandler,
  ): Promise<QwpEgressQuery> {
    const timeoutMs = validateOptionalTimeout(
      options.timeoutMs ?? this.defaultQueryTimeoutMs,
      "timeoutMs",
    );
    // The timeout runs from this call: waiting for SERVER_INFO, for a previous
    // query to drain and for the request to leave all count against it.
    const deadline = timeoutMs > 0 ? monotonicNowMs() + timeoutMs : undefined;
    const initialCredit = validateCredit(
      options.initialCredit ?? this.defaultInitialCredit,
      "initialCredit",
    );
    if (
      options.autoCredit !== undefined &&
      typeof options.autoCredit !== "boolean"
    ) {
      throw new TypeError("autoCredit must be a boolean");
    }
    if (
      options.onFailoverReset !== undefined &&
      typeof options.onFailoverReset !== "function"
    ) {
      throw new TypeError("onFailoverReset must be a function");
    }
    const skipRows = validateRowWindowOption(options.skipRows, "skipRows");
    const maxRows = validateRowWindowOption(options.maxRows, "maxRows");
    // Validated now, taken when the query starts: a query that waits for an
    // earlier one to end runs as the account that one leaves.
    const serviceAccountOption =
      options.serviceAccount === undefined
        ? undefined
        : validateQwpServiceAccount(options.serviceAccount);
    // An account the options name is chosen here, though the query may still
    // wait: a setServiceAccount() call made meanwhile is the newer choice, and
    // the query's report must not undo it.
    const serviceAccountEpochAtCall = this.serviceAccountEpoch;
    const variables = validateQwpVariables(options.variables);
    const start = this.beginQueryStart();
    try {
      await this.waitToStart(timeoutMs, deadline, start.abandoned);
      // A return that ran after the wait settled, but before this resumed.
      if (start.error) throw start.error;
    } finally {
      // Synchronous from here until the query is active, so no lease return
      // can slip in between.
      this.pendingStarts.delete(start);
    }
    this.throwIfUnavailable();
    if (this.active) {
      throw new Error("a QWP query is already active on this connection");
    }
    const remainingMs =
      deadline === undefined ? 0 : deadline - monotonicNowMs();
    if (deadline !== undefined && remainingMs <= 0) {
      // Spent before the request was sent, so nothing reached the wire.
      throw new QwpEgressQueryTimeoutError(this.nextRequestId++, timeoutMs);
    }
    const requestId = this.nextRequestId++;
    const creditEnabled =
      typeof initialCredit === "bigint"
        ? initialCredit > 0n
        : initialCredit > 0;
    const query = new QwpEgressQuery(
      requestId,
      this,
      creditEnabled,
      creditEnabled && (options.autoCredit ?? true),
      this.bufferPoolSize,
      timeoutMs,
      viewHandler,
    );
    if (
      options.binds !== undefined &&
      (options.bindCount !== undefined || options.bindPayload !== undefined)
    ) {
      throw new Error(
        "typed binds cannot be mixed with raw bindCount/bindPayload",
      );
    }
    const encodedBinds = options.binds
      ? encodeQwpBinds(options.binds)
      : undefined;
    const request: QwpReplayableQueryRequest = {
      requestId,
      sql,
      initialCredit,
      bindCount: encodedBinds?.count ?? options.bindCount,
      bindPayload: (encodedBinds?.payload ?? options.bindPayload)?.slice(),
      resetDictionary: options.resetDictionary === true,
      errorPosition: options.errorPosition === true,
      stats: options.stats === true,
      countRows: options.countRows === true,
      designatedTimestamp: options.designatedTimestamp === true,
      omitBinaryValues: options.omitBinaryValues === true,
      // Skipping no rows is no row window, so it needs no capability.
      skipRows: skipRows === 0 || skipRows === 0n ? undefined : skipRows,
      maxRows,
      serviceAccount:
        serviceAccountOption === undefined
          ? this.currentServiceAccount
          : serviceAccountOption,
      namesServiceAccount: serviceAccountOption !== undefined,
      accountFromConnection:
        serviceAccountOption === undefined && this.accountFromConnection,
      serviceAccountEpoch:
        serviceAccountOption === undefined
          ? this.serviceAccountEpoch
          : serviceAccountEpochAtCall,
      sent: false,
      variables,
      onFailoverReset: options.onFailoverReset,
    };
    this.decoder.resetQuerySchema();
    this.active = query;
    this.activeRequest = request;
    if (deadline !== undefined) query.armDeadline(remainingMs);
    let sending: Promise<void>;
    try {
      // Throws QwpEgressRowWindowUnsupportedError, before anything is sent,
      // for a row window the endpoint does not support,
      // QwpEgressServiceAccountUnsupportedError for a service account it
      // cannot read, and QwpEgressVariablesUnsupportedError for variables it
      // cannot read.
      sending = this.sendQueryRequest(
        query,
        this.encodeQueryRequest(request, this.currentServerInfo!),
      );
    } catch (error) {
      this.clearActive(query);
      query.fail(error);
      throw error;
    }
    // The timeout can end the query while its request still waits -- behind a
    // reconnect, say -- and the caller is released then, not when it is sent.
    const outcome = await Promise.race([
      sending.then(
        () => undefined,
        (error: unknown) => ({ error }),
      ),
      endedByTimeout(query),
    ]);
    if (outcome === QUERY_TIMED_OUT) {
      await query.outcome;
    } else if (outcome) {
      this.clearActive(query);
      query.fail(outcome.error);
      throw outcome.error;
    }
    return query;
  }

  /**
   * Waits for SERVER_INFO, and for a query whose caller has been released --
   * abandoned, or past its timeout -- to drain from the connection, within the
   * new query's own timeout. A query still running is not waited for: its
   * consumer may be the very code starting this one.
   */
  private async waitToStart(
    timeoutMs: number,
    deadline: number | undefined,
    abandoned: Promise<never>,
  ): Promise<void> {
    if (this.currentServerInfo !== undefined && !this.active?.isDone()) {
      return;
    }
    const startable = (async () => {
      await this.ready;
      while (this.active?.isDone() && !this.failure && !this.closing) {
        await this.waitUntilIdle();
      }
    })();
    void startable.catch(() => undefined);
    if (deadline === undefined) {
      await Promise.race([startable, abandoned]);
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new QwpEgressQueryTimeoutError(this.nextRequestId++, timeoutMs),
          ),
        Math.max(0, deadline - monotonicNowMs()),
      );
    });
    try {
      await Promise.race([startable, expired, abandoned]);
    } finally {
      clearTimeout(timer);
    }
  }

  private beginQueryStart(): QwpPendingQueryStart {
    let reject!: (error: Error) => void;
    const abandoned = new Promise<never>((_resolve, rejectStart) => {
      reject = rejectStart;
    });
    void abandoned.catch(() => undefined);
    const start: QwpPendingQueryStart = {
      abandoned,
      abandon: (error) => {
        start.error ??= error;
        reject(error);
      },
    };
    this.pendingStarts.add(start);
    return start;
  }

  cancel(requestId: bigint): Promise<void> {
    try {
      const query = this.controlledQuery(requestId);
      // A query that has left the session has ended. Past its timeout, with
      // its consumer gone, or cancelled already, the query is already being
      // cancelled, and the server would ignore a second CANCEL.
      if (
        !query ||
        query.isDone() ||
        query.pastDeadline ||
        query.cancelledByUser
      ) {
        return Promise.resolve();
      }
      // No further batch reaches the consumer, exactly as at a timeout. The
      // cancel used to leave delivery running, so the terminal response queued
      // behind every batch still in flight: a consumer that stopped iterating
      // parked the receive loop on a full slot pool short of it, until the
      // CANCEL drain gave up on the connection.
      const discardedCredit = query.cancelByUser();
      // Without a connection the CANCEL follows the replayed request, and its
      // drain bound starts with the replacement connection.
      if (!this.connectionLost) this.armCancelDrain(requestId);
      return this.releasedByReconnect(this.sendCancel(query, discardedCredit));
    } catch (error) {
      return Promise.reject(error);
    }
  }

  abandon(requestId: bigint): Promise<void> {
    try {
      const query = this.controlledQuery(requestId);
      if (!query) return Promise.resolve();
      const discardedCredit = query.retire(
        new QwpEgressQueryAbandonedError(requestId),
      );
      return this.drainRetired(query, discardedCredit);
    } catch (error) {
      return Promise.reject(error);
    }
  }

  grantCredit(
    requestId: bigint,
    additionalBytes: number | bigint,
    replayOnReconnect = true,
    acceptWhenReconnectStarts = false,
  ): Promise<void> {
    try {
      const payload = encodeQwpCredit(requestId, additionalBytes);
      // A query that has left the session is owed no credit.
      if (!this.controlledQuery(requestId)) return Promise.resolve();
      if (!replayOnReconnect) {
        return this.sendWhileActive(requestId, payload);
      }
      const additional = BigInt(additionalBytes);
      return this.sendWhileActive(
        requestId,
        payload,
        () => {
          const request = this.activeRequest;
          if (!request || request.requestId !== requestId) return;
          this.manualCreditEpoch++;
          const total = BigInt(request.initialCredit) + additional;
          // QUERY_REQUEST carries one uint64 initial-credit field. Saturating
          // is lossless for any representable result stream and avoids
          // dropping all successfully granted manual credit merely because
          // several grants were used before a failover. Apply before the
          // physical CREDIT send: that send itself may be what starts the
          // replay.
          request.initialCredit = total > MAX_UINT64 ? MAX_UINT64 : total;
        },
        acceptWhenReconnectStarts,
      );
    } catch (error) {
      return Promise.reject(error);
    }
  }

  /**
   * The query ran out of time. No further batch reaches its consumer and it is
   * cancelled, but the outcome waits for the server's terminal response, up to
   * one grace period: a statement that completed has taken effect, and
   * reporting it as timed out would invite a retry that applies it twice.
   *
   * @internal The query's own timer calls it; applications cancel or abandon
   * a query instead.
   * @hidden
   */
  expire(requestId: bigint): void {
    const query = this.active;
    if (!query || query.requestId !== requestId || query.isDone()) return;
    const discardedCredit = query.expireDeadline();
    try {
      if (this.connectionLost) {
        // Nothing can answer on a connection that is gone.
        this.settleLostQuery();
      } else if (query.cancelledByUser) {
        // Its own CANCEL is draining under the cancel bound, and the outcome
        // is reported as that cancellation.
        void this.sendCredit(query, discardedCredit).catch(() => undefined);
        return;
      } else {
        void this.sendCancel(query, discardedCredit).catch(() => undefined);
      }
      if (!query.isDone()) query.armGrace(this.cancelDrainTimeoutMs);
    } catch (error) {
      this.fail(error);
    }
  }

  /**
   * An expired query has not ended within the grace period. Its caller is
   * released with the timeout, while the connection drains the query for up
   * to one more period before the session gives up on it.
   *
   * @internal The query's own timer calls it once the grace period ends.
   * Called on a query that has not timed out, it would end that query with a
   * timeout all the same.
   * @hidden
   */
  expireGrace(requestId: bigint): void {
    const query = this.active;
    if (!query || query.requestId !== requestId || query.isDone()) return;
    query.retire(query.timeoutError());
    try {
      void this.drainRetired(query, 0).catch(() => undefined);
    } catch (error) {
      this.fail(error);
    }
  }

  async rejectView(requestId: bigint, error: Error): Promise<void> {
    const query = this.controlledQuery(requestId);
    if (!query) return;
    const discardedCredit = query.retire(error);
    await this.drainRetired(query, discardedCredit);
  }

  close(code = 1000, reason = ""): Promise<void> {
    if (!this.closePromise) this.closePromise = this.closeNow(code, reason);
    return this.closePromise;
  }

  /**
   * Best-effort cancellation followed by physical connection teardown for
   * facade shutdown. Unlike pooled lease return, this does not wait for the
   * server to finish draining the cancelled query.
   *
   * @internal
   */
  shutdownForClientClose(): Promise<void> {
    const active = this.active;
    if (
      active &&
      !active.retired &&
      !this.closing &&
      !this.failure &&
      active.claimCancel()
    ) {
      try {
        void this.connection
          .send(encodeQwpCancel(active.requestId))
          .catch(() => undefined);
      } catch {
        // Cancellation is advisory; physical teardown is authoritative.
      }
    }
    return this.close(1001, "QWP client shutting down");
  }

  /**
   * Cancels and drains an active operation before a pooled lease is returned.
   * False means the physical session is no longer safe to reuse.
   *
   * A query() of the lease that has not started yet -- still waiting for
   * SERVER_INFO, or for an abandoned query to drain -- rejects with
   * `abandonStart()` instead. Left waiting, it started as soon as the drain
   * below finished, on a session the pool was handing to its next borrower,
   * whose own query() then failed because one was already active.
   *
   * @internal
   */
  async prepareForPoolRelease(abandonStart: () => Error): Promise<boolean> {
    for (const start of this.pendingStarts) start.abandon(abandonStart());
    this.pendingStarts.clear();
    if (this.failure || this.closing) return false;
    const active = this.active;
    if (!active) return this.resetServiceAccountForPool();
    const idle = this.waitUntilIdle();
    // Bounded by the same ceiling close() uses. The CANCEL this sends waits
    // for a live connection, so a reconnect can hold it -- and that reconnect
    // first drains the result-view callback, which is exactly what a lease
    // return may be waiting behind. Unbounded, one stalled callback kept a
    // pool slot leased for the whole outage and every other borrower timed
    // out; the session is simply discarded instead.
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    const drainDeadline = new Promise<void>((resolve) => {
      drainTimer = setTimeout(resolve, this.cancelDrainTimeoutMs);
      (drainTimer as { unref?: () => void }).unref?.();
    });
    try {
      if (!active.retired) {
        const abandoning = this.abandon(active.requestId).catch(
          (error: unknown) => this.fail(error),
        );
        await Promise.race([abandoning, drainDeadline]);
      }
      await Promise.race([idle, drainDeadline]);
    } finally {
      clearTimeout(drainTimer);
    }
    // A query still active here means the drain deadline won, so this physical
    // session is no longer safe to hand to the next borrower.
    return (
      !this.failure &&
      !this.closing &&
      this.active === undefined &&
      this.resetServiceAccountForPool()
    );
  }

  /**
   * A service account the borrower assumed lasts for its borrow only: the
   * next borrower starts as the account the connection opened as. Runs once
   * the borrower's last query has ended, whose report could otherwise restore
   * it. The borrower may read that query's error later still, and the account
   * set here is the newer choice, so a refusal does not reach the next
   * borrower. A server that reads no account keeps the one an ASSUME SERVICE
   * ACCOUNT statement left on the connection, which the session never saw.
   */
  private resetServiceAccountForPool(): true {
    this.setServiceAccount(null);
    return true;
  }

  private async closeNow(code: number, reason: string): Promise<void> {
    this.closing = true;
    clearTimeout(this.serverInfoTimer);
    this.clearCancelDrain();
    const error = new QwpEgressSessionClosedError();
    this.rejectServerInfo(error);
    const active = this.active;
    active?.fail(error);
    this.clearActive();
    let transportClose: Promise<void>;
    try {
      transportClose = this.connection.close(code, reason);
    } catch (closeError) {
      transportClose = Promise.reject(closeError);
    }
    // Everything above already cleared this session's deadlines -- the
    // SERVER_INFO timer, the cancel drain, and the active query's own timeout
    // -- so nothing below is bounded by anything except this race.
    //
    // Three of these four entries can be held open by a queryViews() batch
    // callback: waitForViewDrain() is the promise chain that awaits the
    // handler, and the receive loop parks on the same chain in finish(),
    // finishError() and the cache-reset branch. A handler that resolves slowly
    // delayed close() by its full duration and one that never resolved made
    // close() never resolve at all, so a SIGTERM shutdown hung with the socket
    // already closed. Bound them by cancelDrainTimeoutMs, which is already the
    // documented ceiling on draining a closing query session.
    //
    // Releasing early is safe here in a way it is not on the live-session
    // paths: the decoder is per-session and dies with it, this method never
    // resets the query schema, and pooled reuse drains through
    // prepareForPoolRelease() instead, which is a separate and already bounded
    // path. A handler still running past this point merely reads buffers
    // nobody will touch again; control.isDone() is its cooperative signal.
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    const drainDeadline = new Promise<void>((resolve) => {
      drainTimer = setTimeout(resolve, this.cancelDrainTimeoutMs);
      // Never hold the runtime open just to abandon a callback.
      (drainTimer as { unref?: () => void }).unref?.();
    });
    const bounded = (pending: Promise<unknown>): Promise<unknown> =>
      Promise.race([pending, drainDeadline]);
    try {
      const [, closeResult] = await Promise.allSettled([
        bounded(this.sendTail),
        // Bounded for the same reason as the rest: a reconnecting transport
        // joins its in-flight reconnect while closing, and that reconnect can
        // be parked on the very view callback this deadline exists to abandon.
        // The socket is already closed by then, so the remaining wait only
        // delays the caller's shutdown.
        bounded(transportClose),
        bounded(this.receiveLoop),
        bounded(active?.waitForViewDrain() ?? Promise.resolve()),
      ]);
      if (closeResult.status === "rejected") throw closeResult.reason;
    } finally {
      clearTimeout(drainTimer);
    }
  }

  /**
   * Rejects a frame whose version is not the one the connection negotiated.
   * Every frame the server sends carries that version, SERVER_INFO first, so
   * a frame of another version is corrupt, as one of a version this client
   * does not speak is.
   */
  private checkFrameVersion(message: QwpEgressMessage): void {
    const serverInfo = this.currentServerInfo;
    if (
      serverInfo !== undefined &&
      message.kind !== "server-info" &&
      message.version !== serverInfo.version
    ) {
      throw new QwpProtocolError(
        `QWP frame version ${message.version} does not match the negotiated version ${serverInfo.version}`,
      );
    }
  }

  private async consumeMessages(): Promise<void> {
    try {
      for await (const payload of this.connection.messages) {
        try {
          const message = decodeQwpEgressMessageWithQueryFlags(
            payload,
            this.responseQueryFlags,
          );
          this.checkFrameVersion(message);
          switch (message.kind) {
            case "server-info":
              if (this.currentServerInfo) {
                throw new QwpProtocolError(
                  "received duplicate QWP SERVER_INFO",
                );
              }
              this.currentServerInfo = message;
              clearTimeout(this.serverInfoTimer);
              this.resolveServerInfo(message);
              break;
            case "cache-reset":
              // Delta-mode views alias the decoder's symbol dictionary and
              // resolve their cells lazily inside the view callback, so
              // clearing it in place mid-callback turns live SYMBOL cells into
              // undefined. Drain in-flight views first -- delivering them
              // against the dictionary they were decoded with -- exactly as the
              // client-initiated reset does through resetForReplay().
              if (this.active?.usesViews) {
                await this.active.waitForViewDrain();
              }
              this.decoder.applyCacheReset(message.resetMask);
              break;
            case "result-batch": {
              const query = this.requireActive(message.requestId);
              if (query.retired || query.withholdingResults) {
                this.discardBatch(query, message, payload);
              } else if (query.usesViews) {
                const reservation = await query.reserveViewBatch();
                if (reservation.status === "retired") {
                  this.discardBatch(query, message, payload);
                } else if (reservation.status === "reserved") {
                  try {
                    query.pushReservedView(
                      this.decoder.decodeView(message, reservation.slot),
                      payload.byteLength,
                      reservation.slot,
                    );
                  } catch (error) {
                    this.decoder.releaseView(reservation.slot);
                    query.releaseViewBatch(reservation.slot);
                    throw error;
                  }
                }
              } else {
                const reservation = await query.reserveMaterializedBatch();
                if (reservation === "retired") {
                  this.discardBatch(query, message, payload);
                } else if (reservation === "reserved") {
                  try {
                    query.pushReserved(
                      this.decoder.decode(message),
                      payload.byteLength,
                    );
                  } catch (error) {
                    query.releaseMaterializedBatch();
                    throw error;
                  }
                }
              }
              break;
            }
            case "result-end": {
              const query = this.requireActive(message.requestId);
              this.adoptServiceAccount(query, message);
              await query.finish(message);
              this.clearCancelDrain(message.requestId);
              this.acceptReconnectingTerminal(message.requestId);
              this.clearActive(query);
              break;
            }
            case "exec-done": {
              const query = this.requireActive(message.requestId);
              this.adoptServiceAccount(query, message);
              await query.finish(message);
              this.clearCancelDrain(message.requestId);
              this.acceptReconnectingTerminal(message.requestId);
              this.clearActive(query);
              break;
            }
            case "query-error": {
              const query = this.requireActive(message.requestId);
              this.adoptServiceAccount(query, message);
              await query.finishError(
                new QwpEgressQueryError(
                  message.requestId,
                  message.status,
                  message.message,
                  message.position,
                  message.serviceAccount,
                  message.errorSource,
                ),
              );
              this.clearCancelDrain(message.requestId);
              this.acceptReconnectingTerminal(message.requestId);
              this.clearActive(query);
              break;
            }
          }
        } catch (error) {
          if (
            error instanceof QwpProtocolError &&
            this.connection instanceof QwpReconnectingEgressConnection
          ) {
            await this.connection.recoverProtocolFailure(error);
            // A terminal response rejected after the connection was lost no
            // longer decides the query, which settleLostQuery() left to it
            // while it waited. Settle again, so a query that no longer needs
            // a server -- its consumer retired, its timeout expired -- leaves
            // the replay rather than running again only to be cancelled, as
            // it does when the rejection itself starts the reconnect. Once
            // reconnected, this does nothing.
            this.settleLostQuery();
            continue;
          }
          throw error;
        }
      }
      if (!this.closing) {
        this.fail(
          new QwpEgressSessionClosedError(await this.connection.closed),
        );
      }
    } catch (error) {
      this.fail(error);
      if (error instanceof QwpProtocolError) {
        // Matches the ingress session: a connection close() that rejects must
        // not become an unhandled rejection on an error-handling path.
        void this.connection
          .close(1002, "invalid QWP egress message")
          .catch(() => undefined);
      }
    }
  }

  /**
   * Takes the service account a terminal frame of the active query reports,
   * the account the connection runs as after the query, before the query
   * settles: "" for the user. Undefined, when the frame carries none, changes
   * nothing, and so does a report that a setServiceAccount() call made after
   * the query took its account has overtaken: that call is the newer choice,
   * and the next query names it. A query that fails as an account its options
   * named changes nothing either, and one refused the session's own account
   * changes it only once its consumer has heard of that.
   */
  private adoptServiceAccount(
    query: QwpEgressQuery,
    message: QwpQueryCompletion | QwpQueryErrorMessage,
  ): void {
    const reported = message.serviceAccount;
    const request = this.activeRequest;
    if (reported === undefined || !request) return;
    if (request.serviceAccountEpoch !== this.serviceAccountEpoch) return;
    if (message.kind === "query-error") {
      if (request.namesServiceAccount) {
        // A query that fails leaves the session the account it had, whether or
        // not the server refused the one its options named. The report cannot
        // always tell: an option of null may be refused the account that a
        // browser's cookie opened the connection as, and then reports the user,
        // as any failure on a connection of the user does. A cancelled query did
        // run, and counts like one that succeeded. An abandoned one ends either
        // way, depending on when the server hears the CANCEL, which must not
        // decide the account of the next query.
        if (message.status !== QWP_STATUS.CANCELLED) return;
      } else if (
        request.serviceAccount !== null &&
        reported !== request.serviceAccount
      ) {
        // Reporting another account than it named, the query was refused the
        // session's. The session still keeps it until a consumer has the error:
        // one that was released, or that left without reading it, would not learn
        // that its next statement runs as the user. The queries up to then name
        // the refused account too, and are refused in turn.
        if (query.retired) return;
        const refusal = (this.unheardRefusal ??= {});
        query.whenFailureHeard(() => {
          // Settled since: by a setServiceAccount() call, by a query that ran,
          // or by another consumer that heard of the same refusal.
          if (this.unheardRefusal !== refusal) return;
          this.unheardRefusal = undefined;
          this.currentServiceAccount = reported === "" ? null : reported;
          this.accountFromConnection = false;
        });
        return;
      }
    }
    this.unheardRefusal = undefined;
    this.currentServiceAccount = reported === "" ? null : reported;
    // A request that names no account runs as the one its connection opened
    // as, and reports that one unless it assumes another itself, which a query
    // that ends with a result does not. Reports of the user, the usual ones,
    // need no look at the SQL either, which may be long.
    this.accountFromConnection =
      reported !== "" &&
      (request.serviceAccount === null
        ? message.kind === "result-end" ||
          !MAY_ASSUME_SERVICE_ACCOUNT.test(request.sql)
        : request.accountFromConnection && reported === request.serviceAccount);
  }

  /**
   * Takes the account of a query that was cancelled, left or ran out of time
   * while the server ran it, and whose connection ended before the server could
   * report the account. It counts like one that succeeded, as it does when the
   * server ends it in time: how long the server takes must not decide the
   * account of the next query. As in adoptServiceAccount(), only a query whose
   * options name an account changes the session's this way, and a newer
   * setServiceAccount() call wins. A request that never left ran as nobody, and
   * an endpoint that cannot read the account reports none, however it ends.
   */
  private takeUnreportedServiceAccount(): void {
    const request = this.activeRequest;
    if (
      !request?.sent ||
      !request.namesServiceAccount ||
      request.serviceAccountEpoch !== this.serviceAccountEpoch ||
      (this.responseQueryFlags & QWP_QUERY_FLAG_SERVICE_ACCOUNT) === 0
    ) {
      return;
    }
    this.unheardRefusal = undefined;
    this.currentServiceAccount = request.serviceAccount;
    this.accountFromConnection = false;
  }

  /**
   * Whether the request runs as an account its connection does not open as,
   * which only a server that reads the account a query names runs it as. Null
   * is the account the connection opened as, and so are the account a
   * browser's `sessionBootstrap` cookie opens every connection as and one the
   * session only read from its connection.
   */
  private needsNamedAccount(
    request: QwpReplayableQueryRequest,
  ): request is QwpReplayableQueryRequest & {
    readonly serviceAccount: string;
  } {
    return (
      request.serviceAccount !== null &&
      !request.accountFromConnection &&
      request.serviceAccount !== this.openingServiceAccount
    );
  }

  private acceptReconnectingTerminal(requestId: bigint): void {
    if (this.connection instanceof QwpReconnectingEgressConnection) {
      this.connection.acceptTerminal(requestId);
    }
  }

  /** The active query a server message names; any other is a protocol fault. */
  private requireActive(requestId: bigint): QwpEgressQuery {
    this.throwIfUnavailable();
    if (!this.active || this.active.requestId !== requestId) {
      throw new QwpProtocolError(
        `QWP response references inactive request ID ${requestId}`,
      );
    }
    return this.active;
  }

  /**
   * The active query an application's control call names, or undefined once
   * that query has left the session. Throws if the session has failed or is
   * closing; the control calls turn that into a rejection.
   *
   * Unlike a server message, an application names an ended request simply by
   * acting late -- a timer or an `AbortSignal` listener that fires after the
   * terminal response -- and nothing is left to act on then. requireActive()
   * reported that as a protocol fault, thrown before any promise existed.
   */
  private controlledQuery(requestId: bigint): QwpEgressQuery | undefined {
    this.throwIfUnavailable();
    const query = this.active;
    return query?.requestId === requestId ? query : undefined;
  }

  /**
   * Drops a RESULT_BATCH whose query is no longer taking rows, returning its
   * credit so the server keeps draining.
   *
   * The rows go, but the delta symbol dictionary the batch carries does not:
   * it is connection-scoped and cumulative, so a skipped chunk desynchronises
   * every later query on the same session.
   */
  private discardBatch(
    query: QwpEgressQuery,
    message: QwpResultBatchMessage,
    payload: Uint8Array,
  ): void {
    this.decoder.absorbDictionary(message);
    const creditBytes = query.dropLateBatch(payload.byteLength);
    if (creditBytes > 0) {
      void this.sendWhileActive(
        message.requestId,
        encodeQwpCredit(message.requestId, creditBytes),
      ).catch(() => undefined);
    }
  }

  /**
   * Resets connection-scoped state for the replacement connection. The
   * connection still counts as lost: the active query's replay has not been
   * sent, and while this waits for a result-view callback -- and the
   * transport then for onFailoverReset -- a query that ends is withdrawn
   * from the replay rather than replayed and cancelled.
   */
  private async prepareConnectionReset(
    serverInfo: QwpServerInfoMessage,
  ): Promise<void> {
    this.currentServerInfo = serverInfo;
    const query = this.active;
    if (query && this.activeDetached) {
      // It ended with the old connection and is not replayed. Its last view
      // callback still reads the dictionary reset below, so let it finish.
      await query.waitForViewDrain();
      this.clearActive(query);
    } else if (query) {
      await query.resetForReplay();
      // Its timeout may have expired while the callback ran.
      if (this.activeDetached) this.clearActive(query);
      else this.withdrawUnreplayable(query, serverInfo);
    }
    this.decoder.applyCacheReset(QWP_RESET_MASK_DICTIONARY);
    this.decoder.resetQuerySchema();
  }

  /**
   * Fails the active query rather than replaying it on an endpoint that cannot
   * run it as asked. A row window needs QUERY_DETAILS, and a server without it
   * would stream the whole result. A service account needs version 3 and
   * QUERY_FLAGS, and a server without them would not run the query as that
   * account, unless every connection opens as it. Variables need version 3 and
   * QUERY_FLAGS too, and a server without them would run the query without
   * them. A request still waiting for its first send is withdrawn the same
   * way, before it leaves.
   */
  private withdrawUnreplayable(
    query: QwpEgressQuery,
    serverInfo: QwpServerInfoMessage,
  ): void {
    const request = this.activeRequest;
    if (this.active !== query || !request) return;
    let error: Error;
    if (hasRowWindow(request) && !supportsQueryDetails(serverInfo)) {
      error = new QwpEgressRowWindowUnsupportedError(query.requestId);
    } else if (
      this.needsNamedAccount(request) &&
      !supportsServiceAccounts(serverInfo)
    ) {
      error = new QwpEgressServiceAccountUnsupportedError(
        query.requestId,
        request.serviceAccount,
      );
    } else if (
      request.variables !== undefined &&
      !supportsVariables(serverInfo)
    ) {
      error = new QwpEgressVariablesUnsupportedError(query.requestId);
    } else {
      return;
    }
    // A no-op for a consumer that has already retired. A cancellation the
    // application asked for first is still reported as its own, and the lost
    // connection can no longer report the account that query ran as.
    if (query.cancelledByUser) this.takeUnreportedServiceAccount();
    query.retire(query.cancelledByUser ? query.cancelledError() : error);
    this.clearCancelDrain(query.requestId);
    if (this.connection instanceof QwpReconnectingEgressConnection) {
      this.connection.dropReplay(query.requestId);
    }
    this.clearActive(query);
  }

  /**
   * The replacement connection takes over: the active query's replay, if it
   * has one, is sent next. A query ending from now on drains on the
   * replacement rather than being dropped.
   */
  private completeConnectionReset(): void {
    this.connectionLost = false;
    const query = this.active;
    if (!query) return;
    // Withdrawn from the replay after the reset above had run. Its views
    // drained then, and nothing has been received since.
    if (this.activeDetached) this.clearActive(query);
    else this.boundReplayedQuery(query);
  }

  /**
   * The reconnecting transport lost its connection and is replacing it.
   * Nothing drains without a connection, so the cancel bound stops here and
   * restarts on the replacement for a query that is replayed.
   */
  private handleConnectionLost(): void {
    this.connectionLost = true;
    for (const release of this.connectionLossWaiters) release();
    this.connectionLossWaiters.clear();
    this.clearCancelDrain();
    this.settleLostQuery();
  }

  /**
   * Ends the active query on a lost connection once it no longer needs a
   * server: its timeout has expired or its consumer has retired. Replaying it
   * would run it again only to cancel it, so it leaves the replay and is
   * cleared when the replacement connection is up. A query still running is
   * replayed as before.
   */
  private settleLostQuery(): void {
    const query = this.active;
    const connection = this.connection;
    if (
      !query ||
      !this.connectionLost ||
      this.activeDetached ||
      !(connection instanceof QwpReconnectingEgressConnection)
    ) {
      return;
    }
    if (!query.isDone() && !query.pastDeadline) return;
    // Its terminal response arrived before the connection went, and decides.
    // If the session rejects it, consumeMessages() settles the query again.
    if (connection.hasPendingTerminal(query.requestId)) return;
    this.takeUnreportedServiceAccount();
    // A no-op for a consumer that has already retired.
    query.retire(query.timeoutError());
    this.clearCancelDrain(query.requestId);
    this.activeDetached = true;
    connection.dropReplay(query.requestId);
  }

  /**
   * Restarts the bound on a replayed query that is being cancelled. A CANCEL
   * already sent travels with the replay; one that was not is sent now.
   */
  private boundReplayedQuery(query: QwpEgressQuery): void {
    if (this.active !== query) return;
    if (query.isDone() || query.cancelledByUser) {
      this.armCancelDrain(query.requestId);
    } else if (query.pastDeadline) {
      query.armGrace(this.cancelDrainTimeoutMs);
    } else {
      return;
    }
    try {
      void this.sendCancel(query, 0).catch(() => undefined);
    } catch {
      // The session failed meanwhile; that failure is what the caller sees.
    }
  }

  private async notifyFailoverReset(
    event: QwpEgressFailoverResetEvent,
    defaultCallback?: QwpEgressSessionOptions["onFailoverReset"],
  ): Promise<void> {
    const request = this.activeRequest;
    if (!request || request.requestId !== event.requestId) {
      throw new QwpProtocolError(
        `QWP egress replay references inactive request ID ${event.requestId}`,
      );
    }
    await (request.onFailoverReset ?? defaultCallback)?.(event);
  }

  private encodeActiveQueryRequest(
    serverInfo: QwpServerInfoMessage,
    requestId: bigint,
  ): Uint8Array {
    const request = this.activeRequest;
    if (!request || request.requestId !== requestId) {
      throw new QwpProtocolError(
        `QWP egress replay references inactive request ID ${requestId}`,
      );
    }
    request.sent = true;
    const payload = this.encodeQueryRequest(request, serverInfo);
    // Recorded synchronously with the encode above: every manual grant folded
    // into this request before now travels with the replay, so its own CREDIT
    // frame must not also reach the replacement connection.
    this.replayedCredit = { requestId, epoch: this.manualCreditEpoch };
    return payload;
  }

  /**
   * Encodes the request for one endpoint, with the flags its capabilities
   * allow. Each encode records them, as the request then sent carries them.
   */
  private encodeQueryRequest(
    request: QwpReplayableQueryRequest,
    serverInfo: QwpServerInfoMessage,
  ): Uint8Array {
    const supportsQueryFlags =
      (serverInfo.capabilities & QWP_EGRESS_CAPABILITY.QUERY_FLAGS) !== 0;
    let queryFlags =
      request.resetDictionary && supportsQueryFlags
        ? QWP_QUERY_FLAG_RESET_DICTIONARY
        : 0;
    if (supportsQueryDetails(serverInfo)) {
      if (request.errorPosition) queryFlags |= QWP_QUERY_FLAG_ERROR_POSITION;
      if (request.stats) queryFlags |= QWP_QUERY_FLAG_STATS;
      if (request.countRows) queryFlags |= QWP_QUERY_FLAG_COUNT_ROWS;
      // These two came with version 3: below it they are dropped, as the
      // reports above are without QUERY_DETAILS.
      if (serverInfo.version >= VERSION_3_QUERY_FLAGS_VERSION) {
        if (request.designatedTimestamp) {
          queryFlags |= QWP_QUERY_FLAG_DESIGNATED_TIMESTAMP;
        }
        if (request.omitBinaryValues) {
          queryFlags |= QWP_QUERY_FLAG_OMIT_BINARY_VALUES;
        }
      }
      if (request.skipRows !== undefined) {
        queryFlags |= QWP_QUERY_FLAG_SKIP_ROWS;
      }
      if (request.maxRows !== undefined) queryFlags |= QWP_QUERY_FLAG_MAX_ROWS;
    } else if (hasRowWindow(request)) {
      // The reports above, and the omission of BINARY values, are dropped on
      // such an endpoint, as the dictionary reset is without QUERY_FLAGS, so
      // they stay safe in a rolling upgrade.
      // A row window cannot be: the server would stream every row. A replay
      // never gets here, see withdrawUnreplayable().
      throw new QwpEgressRowWindowUnsupportedError(request.requestId);
    }
    // Every query names the account it runs as, the user's too, and so asks
    // for the account the connection runs as afterwards: an ASSUME the query
    // runs reaches the session that way.
    if (supportsServiceAccounts(serverInfo)) {
      queryFlags |= QWP_QUERY_FLAG_SERVICE_ACCOUNT;
    } else if (this.needsNamedAccount(request)) {
      // The server would not run the query as that account. A replay never
      // gets here, see withdrawUnreplayable(). A query that asks for the account
      // the connection opened as goes without a name: the server runs it as the
      // account the connection runs as.
      throw new QwpEgressServiceAccountUnsupportedError(
        request.requestId,
        request.serviceAccount,
      );
    }
    if (request.variables !== undefined) {
      // A server that cannot read them would run the query without them. A
      // replay never gets here, see withdrawUnreplayable().
      if (!supportsVariables(serverInfo)) {
        throw new QwpEgressVariablesUnsupportedError(request.requestId);
      }
      queryFlags |= QWP_QUERY_FLAG_VARIABLES;
    }
    const payload = encodeQwpQueryRequest({
      requestId: request.requestId,
      sql: request.sql,
      initialCredit: request.initialCredit,
      bindCount: request.bindCount,
      bindPayload: request.bindPayload,
      queryFlags,
      // Each is set exactly when its flag is, as the encoder requires.
      skipRows: request.skipRows,
      maxRows: request.maxRows,
      serviceAccount:
        (queryFlags & QWP_QUERY_FLAG_SERVICE_ACCOUNT) !== 0
          ? (request.serviceAccount ?? "")
          : undefined,
      variables: request.variables,
    });
    this.responseQueryFlags = queryFlags;
    return payload;
  }

  /**
   * Cancels a query whose consumer has retired and bounds the wait for its
   * terminal response, so the connection can serve the next query. On a lost
   * connection there is nothing to wait for, and the query is not replayed.
   */
  private drainRetired(
    query: QwpEgressQuery,
    discardedCredit: number,
  ): Promise<void> {
    if (this.connectionLost) {
      this.settleLostQuery();
      return Promise.resolve();
    }
    this.armCancelDrain(query.requestId);
    return this.sendCancel(query, discardedCredit);
  }

  /**
   * Sends the request's one CANCEL, then credit for the batches it dropped --
   * on a flow-controlled query never less than one byte.
   *
   * QuestDB reads a CANCEL only once a flow-controlled stream has run out of
   * credit and parked, and it acts on it when the next CREDIT resumes that
   * stream. A CANCEL sent alone therefore waited for the consumer to hand
   * credit back, which a consumer that had stopped iterating never did, and
   * the drain bound then gave up on the connection. A resumed stream checks
   * for the cancellation before it sends anything, so one byte is enough.
   */
  private sendCancel(
    query: QwpEgressQuery,
    discardedCredit: number,
  ): Promise<void> {
    const requestId = query.requestId;
    const claimed = query.claimCancel();
    const cancelling = claimed
      ? this.sendWhileActive(requestId, encodeQwpCancel(requestId))
      : Promise.resolve();
    const creditBytes =
      claimed && query.flowControlled
        ? Math.max(discardedCredit, 1)
        : discardedCredit;
    if (creditBytes === 0) return cancelling;
    return cancelling.then(() => {
      // A close or failure while CANCEL was being sent already settled the
      // query. Do not let CREDIT's synchronous availability check reject a
      // successful CANCEL send.
      if (this.failure || this.closing) return;
      // Keep CANCEL before CREDIT, but release a callback awaiting cancel():
      // credit recovery may reconnect and wait for that same callback to drain.
      // The session send tail still owns failures from this queued credit.
      void this.sendCredit(query, creditBytes).catch(() => undefined);
    });
  }

  /**
   * Settles with `sending`, or as soon as the reconnecting transport has lost
   * its connection: the reconnect then owns the frame, which travels with the
   * replayed request or follows it, and is dropped with a query that is not
   * replayed.
   *
   * A result-view callback may be the caller, and the reset before a replay
   * drains that very callback first. Waiting for the frame itself left the two
   * waiting on each other until the reconnect budget ran out and failed the
   * session, although the replacement was ready. The session send tail still
   * owns a failure that arrives after the caller has been released.
   */
  private releasedByReconnect(sending: Promise<void>): Promise<void> {
    if (!(this.connection instanceof QwpReconnectingEgressConnection)) {
      return sending;
    }
    void sending.catch(() => undefined);
    if (this.connectionLost) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      this.connectionLossWaiters.add(resolve);
      void sending
        .then(resolve, reject)
        .finally(() => this.connectionLossWaiters.delete(resolve));
    });
  }

  private sendCredit(
    query: QwpEgressQuery,
    creditBytes: number,
  ): Promise<void> {
    if (creditBytes === 0) return Promise.resolve();
    return this.sendWhileActive(
      query.requestId,
      encodeQwpCredit(query.requestId, creditBytes),
    );
  }

  private armCancelDrain(requestId: bigint): void {
    if (this.cancelDrainRequestId === requestId && this.cancelDrainTimer)
      return;
    this.clearCancelDrain();
    this.cancelDrainRequestId = requestId;
    this.cancelDrainTimer = setTimeout(() => {
      this.cancelDrainTimer = undefined;
      this.cancelDrainRequestId = undefined;
      const query = this.active;
      if (!query || query.requestId !== requestId) return;
      const error = new QwpEgressQueryCancelTimeoutError(
        requestId,
        this.cancelDrainTimeoutMs,
      );
      if (this.replaceUndrainedConnection(query, error)) return;
      this.failUndrained(error);
    }, this.cancelDrainTimeoutMs);
  }

  /** Fails the session over a query its connection could not drain. */
  private failUndrained(error: QwpEgressQueryCancelTimeoutError): void {
    this.fail(error);
    try {
      void this.connection
        .close(1011, "QWP cancellation drain timed out")
        .catch(() => undefined);
    } catch {
      // The typed cancellation failure remains the session's terminal error.
    }
  }

  /**
   * Gives up on a connection that has not drained a cancelled query within
   * the bound, but not on the session: a reconnecting transport opens a
   * replacement and the next query runs there.
   *
   * This is the ordinary outcome, not a fault, for a query streamed without
   * flow control. QuestDB does not read the connection while it streams such
   * a result, so a CANCEL reaches it only after the last batch has been sent,
   * and a long result cannot drain within the bound. Failing the session
   * then refused every later query, although closing the connection is what
   * ends the query on the server, and the replacement is as healthy as any.
   * A session without a reconnecting transport still fails: it has no other
   * connection.
   */
  private replaceUndrainedConnection(
    query: QwpEgressQuery,
    error: QwpEgressQueryCancelTimeoutError,
  ): boolean {
    const connection = this.connection;
    if (
      !(connection instanceof QwpReconnectingEgressConnection) ||
      this.closing ||
      this.failure ||
      this.connectionLost
    ) {
      return false;
    }
    // Settled first, with the error its caller sees: the connection loss the
    // replacement reports then drops the query from the replay rather than
    // running it again. A no-op for a consumer that has already retired.
    query.retire(error);
    if (query.viewCallbackRunning) {
      this.replaceAfterViewCallback(connection, query, error);
    } else {
      this.startReplacement(connection, query, error);
    }
    return true;
  }

  /**
   * Replaces the connection once the query's running result-view callback
   * returns, allowing it one more drain period.
   *
   * The reset before a replacement drains that callback first, because the
   * views it reads alias the connection's symbol dictionary. Replacing at once
   * left the reset -- and every later query -- waiting on the callback for up
   * to failoverMaxDurationMs, with no bound at all when that is zero, where a
   * session without reconnect fails at the drain bound. A callback still
   * running after one more period fails the session the same way, even if the
   * connection was lost meanwhile: the reconnect that follows drains the same
   * callback before it resets the session, so it would wait just as long. If
   * the server ends the query while the callback runs, the connection has
   * drained and stays in use.
   */
  private replaceAfterViewCallback(
    connection: QwpReconnectingEgressConnection,
    query: QwpEgressQuery,
    error: QwpEgressQueryCancelTimeoutError,
  ): void {
    // Not held in the drain slot, which a lost connection clears. Clearing
    // this bound with it left the reconnect's reset, and every later query,
    // waiting on the callback for up to failoverMaxDurationMs, or with no
    // bound at all when that is zero. The query leaving the session -- its
    // terminal response, a close or a failure -- clears it instead.
    this.clearViewHold();
    const timer = setTimeout(() => {
      if (this.viewHoldTimer !== timer) return;
      this.viewHoldTimer = undefined;
      if (this.active === query) this.failUndrained(error);
    }, this.cancelDrainTimeoutMs);
    this.viewHoldTimer = timer;
    void query.waitForViewDrain().then(
      () => {
        // Expired or cleared meanwhile: whatever did so settles the query.
        if (this.viewHoldTimer !== timer) return;
        this.clearViewHold();
        // Nothing to replace once the query has left the session, the server
        // has ended it, or the session is closing or has failed. A reconnect
        // under way resets the session itself now that the callback returned.
        if (
          this.active !== query ||
          query.terminalReceived ||
          this.closing ||
          this.failure ||
          this.connectionLost
        ) {
          return;
        }
        this.startReplacement(connection, query, error);
      },
      () => undefined,
    );
  }

  private clearViewHold(): void {
    if (this.viewHoldTimer) clearTimeout(this.viewHoldTimer);
    this.viewHoldTimer = undefined;
  }

  private startReplacement(
    connection: QwpReconnectingEgressConnection,
    query: QwpEgressQuery,
    error: QwpEgressQueryCancelTimeoutError,
  ): void {
    void connection
      .replaceConnection(
        error,
        "QWP cancellation drain timed out",
        query.requestId,
      )
      .catch((replaceError: unknown) => this.fail(replaceError));
  }

  private clearCancelDrain(requestId?: bigint): void {
    if (
      requestId !== undefined &&
      this.cancelDrainRequestId !== undefined &&
      requestId !== this.cancelDrainRequestId
    ) {
      return;
    }
    if (this.cancelDrainTimer) clearTimeout(this.cancelDrainTimer);
    this.cancelDrainTimer = undefined;
    this.cancelDrainRequestId = undefined;
  }

  /**
   * Sends the query's QUERY_REQUEST, or drops it if the query has ended before
   * it leaves -- its timeout expired while a reconnect held the request.
   *
   * The request is encoded again as it leaves, by the reconnecting transport
   * or here, since its endpoint and its account may have changed while it
   * waited.
   */
  private sendQueryRequest(
    query: QwpEgressQuery,
    payload: Uint8Array,
  ): Promise<void> {
    this.throwIfUnavailable();
    const sending = this.sendTail.then(async () => {
      this.throwIfUnavailable();
      if (this.active !== query) return;
      if (this.connection instanceof QwpReconnectingEgressConnection) {
        await this.connection.sendWithdrawable(payload, () =>
          this.withdrawnBeforeSending(query),
        );
      } else if (!this.withdrawnBeforeSending(query)) {
        await this.connection.send(
          this.encodeActiveQueryRequest(
            this.currentServerInfo!,
            query.requestId,
          ),
        );
      }
    });
    this.sendTail = sending.catch((error: unknown) => this.fail(error));
    return sending;
  }

  /**
   * Whether the query's request is not to be sent after all: the query has
   * ended, or the endpoint cannot run it as the account that a
   * setServiceAccount() call gave it since the endpoint was checked. Asked in
   * the same turn the request is encoded to be sent, so nothing changes in
   * between, and the encoding does not fail the session over it.
   */
  private withdrawnBeforeSending(query: QwpEgressQuery): boolean {
    this.withdrawUnreplayable(query, this.currentServerInfo!);
    return this.active !== query;
  }

  private sendWhileActive(
    requestId: bigint,
    payload: Uint8Array,
    onSending?: () => void,
    replayableCredit = false,
  ): Promise<void> {
    this.throwIfUnavailable();
    const sending = this.sendTail.then(async () => {
      this.throwIfUnavailable();
      // A detached query left with its connection; the replacement does not
      // know its request, so its CANCEL and CREDIT frames have nowhere to go.
      if (
        !this.active ||
        this.active.requestId !== requestId ||
        this.activeDetached
      ) {
        return;
      }
      onSending?.();
      if (
        replayableCredit &&
        this.connection instanceof QwpReconnectingEgressConnection
      ) {
        // Read after onSending(), so it names this grant. The transport drops
        // the frame only once a replay has encoded that same grant into the
        // replacement request; sending both would grant the window twice, and
        // dropping it without a replay would lose it.
        const grantEpoch = this.manualCreditEpoch;
        await this.connection.sendReplayableCredit(
          payload,
          () =>
            this.replayedCredit.requestId === requestId &&
            this.replayedCredit.epoch >= grantEpoch,
        );
      } else {
        await this.connection.send(payload);
      }
    });
    this.sendTail = sending.catch((error: unknown) => this.fail(error));
    return sending;
  }

  private throwIfUnavailable(): void {
    if (this.failure) throw this.failure;
    if (this.closing) throw new QwpEgressSessionClosedError();
  }

  private clearActive(expected?: QwpEgressQuery): void {
    if (expected && this.active !== expected) return;
    if (!this.active) return;
    // Only the active query is ever held, so its bound leaves with it.
    this.clearViewHold();
    this.active = undefined;
    this.activeRequest = undefined;
    this.activeDetached = false;
    for (const resolve of this.idleWaiters) resolve();
    this.idleWaiters.clear();
  }

  private waitUntilIdle(): Promise<void> {
    if (!this.active) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.add(resolve));
  }

  private fail(error: unknown): void {
    if (this.failure) return;
    clearTimeout(this.serverInfoTimer);
    this.clearCancelDrain();
    this.failure =
      error instanceof Error ? error : new Error(`QWP egress failed: ${error}`);
    this.rejectServerInfo(this.failure);
    this.active?.fail(this.failure);
    this.clearActive();
  }
}

/**
 * Opens a query session over a connection factory. Unless `reconnect` is false
 * it reconnects across endpoints and replays the active query on the new
 * connection.
 *
 * @internal The runtime adapters' egress connectors call it. Neither package
 * root exports it: applications open query sessions with
 * connectQwpNodeEgress(), connectQwpBrowserEgress() or a pooled client.
 */
export async function connectQwpEgressSession(
  factory: QwpConnectionFactory,
  options: QwpEgressSessionOptions = {},
  /** Cancels a connection or SERVER_INFO handshake still in progress. */
  signal?: AbortSignal,
  /**
   * The service account every connection opens as, where the runtime knows
   * it: a browser's `sessionBootstrap.serviceAccount`. Undefined for the user
   * the connection authenticates as.
   */
  openingServiceAccount?: string,
): Promise<QwpEgressSession> {
  const validated = validateEgressSessionOptions(options);
  // Filled in by the session's constructor. Until it has run there is no
  // query to replay, so a reset is a no-op and a replay is a protocol fault.
  const replayHooks: QwpEgressReplayHooks = {};
  const reconnectOptions =
    options.reconnect === false
      ? undefined
      : // Spread, not `??`: tuning one field must not discard the rest.
        { ...QWP_DEFAULT_EGRESS_RECONNECT_OPTIONS, ...options.reconnect };
  const connection = reconnectOptions
    ? await QwpReconnectingEgressConnection.connect(
        factory,
        reconnectOptions,
        validated.serverInfoTimeoutMs,
        (serverInfo) => replayHooks.prepareConnectionReset?.(serverInfo),
        (serverInfo, requestId) => {
          if (!replayHooks.encodeActiveQueryRequest) {
            throw new QwpProtocolError(
              "QWP egress session is unavailable while encoding a query",
            );
          }
          return replayHooks.encodeActiveQueryRequest(serverInfo, requestId);
        },
        async (event) => {
          if (!replayHooks.notifyFailoverReset) {
            throw new QwpProtocolError(
              "QWP egress session is unavailable during query replay",
            );
          }
          await replayHooks.notifyFailoverReset(event);
        },
        () => replayHooks.onConnectionLost?.(),
        () => replayHooks.onConnectionRestored?.(),
        options.reconnect !== undefined,
        signal,
        validated.connectionListenerInboxCapacity,
      )
    : await factory(signal);
  let session: QwpEgressSession | undefined;
  const abortOpening = (): void => {
    if (session) {
      void session
        .close(1000, "QWP client closed while connecting")
        .catch(() => undefined);
    } else {
      void connection
        .close(1000, "QWP client closed while connecting")
        .catch(() => undefined);
    }
  };
  try {
    if (signal?.aborted) throw new QwpSendClosedError();
    session = new QwpEgressSession(
      QWP_EGRESS_SESSION_CONSTRUCTOR,
      connection,
      options,
      replayHooks,
      openingServiceAccount,
    );
    signal?.addEventListener("abort", abortOpening, { once: true });
    await session.ready;
    if (signal?.aborted) throw new QwpSendClosedError();
    return session;
  } catch (error) {
    if (session) {
      await session
        .close(1002, "missing QWP SERVER_INFO")
        .catch(() => undefined);
    } else {
      await connection
        .close(1002, "invalid QWP egress session")
        .catch(() => undefined);
    }
    throw error;
  } finally {
    signal?.removeEventListener("abort", abortOpening);
  }
}

/**
 * Wraps one fixed connection in a query session that does not reconnect.
 *
 * @internal Tests drive sessions over fake connections with it; the adapters
 * open theirs with connectQwpEgressSession().
 */
export function createQwpEgressSession(
  connection: QwpBinaryConnection,
  options: QwpEgressSessionOptions = {},
  openingServiceAccount?: string,
): QwpEgressSession {
  return new QwpEgressSession(
    QWP_EGRESS_SESSION_CONSTRUCTOR,
    connection,
    options,
    undefined,
    openingServiceAccount,
  );
}
