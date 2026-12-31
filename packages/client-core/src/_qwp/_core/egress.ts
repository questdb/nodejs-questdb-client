import { encodeUtf8, QwpByteReader, QwpByteWriter } from "./bytes";
import { encodeQwpBinds, QwpBindSetter } from "./binds";
import {
  QWP_EGRESS_CAPABILITY,
  QWP_EGRESS_MAX_VERSION,
  QWP_EGRESS_MESSAGE,
  QWP_ERROR_SOURCE,
  QWP_MAX_COLUMNS_PER_TABLE,
  QWP_QUERY_FLAG_COUNT_ROWS,
  QWP_QUERY_FLAG_DESIGNATED_TIMESTAMP,
  QWP_QUERY_FLAG_ERROR_POSITION,
  QWP_QUERY_FLAG_MAX_ROWS,
  QWP_QUERY_FLAG_SERVICE_ACCOUNT,
  QWP_QUERY_FLAG_SKIP_ROWS,
  QWP_QUERY_FLAG_STATS,
  QWP_QUERY_FLAG_VARIABLES,
  QwpErrorSource,
} from "./constants";
import { decodeQwpFrameUpTo, QwpFrameHeader } from "./frame";
import { QwpProtocolError } from "./errors";
import { decodeLossyUtf8 } from "./lossy-utf8";
import { readQwpVarint, readQwpVarintNumber, writeQwpVarint } from "./varint";

export interface QwpQueryRequest {
  requestId: number | bigint;
  sql: string;
  /** Zero means unbounded. */
  initialCredit?: number | bigint;
  /** Browser-safe typed positional binds. */
  binds?: QwpBindSetter;
  /** Advanced escape hatch for an already encoded bind section. */
  bindCount?: number;
  /** Advanced escape hatch for an already encoded bind section. */
  bindPayload?: Uint8Array;
  /**
   * Append only after SERVER_INFO advertises QUERY_FLAGS, and set the
   * query-details bits only after it advertises QUERY_DETAILS: a server
   * without that capability ignores them, and streams every row whatever
   * `skipRows` and `maxRows` say.
   */
  queryFlags?: number | bigint;
  /**
   * `skip_rows`, the rows to leave out at the start of the result set.
   * Required by, and only allowed with, `QWP_QUERY_FLAG_SKIP_ROWS` in
   * `queryFlags`. At most 2^63 - 1.
   */
  skipRows?: number | bigint;
  /**
   * `max_rows`, the most rows to stream. Required by, and only allowed with,
   * `QWP_QUERY_FLAG_MAX_ROWS` in `queryFlags`. At most 2^63 - 1.
   */
  maxRows?: number | bigint;
  /**
   * `service_account`, the service account the query runs as, "" for the
   * account the connection opened as (see `QWP_QUERY_FLAG_SERVICE_ACCOUNT`).
   * Required by, and only allowed with, `QWP_QUERY_FLAG_SERVICE_ACCOUNT` in
   * `queryFlags`. Sent as it is: the server looks it up verbatim.
   */
  serviceAccount?: string;
  /**
   * `variables`, variables the query declares outside its SQL text: the
   * assignments of a DECLARE block without the DECLARE keyword, such as
   * `@lo := 10` (see `QWP_QUERY_FLAG_VARIABLES`). Required by, and only
   * allowed with, `QWP_QUERY_FLAG_VARIABLES` in `queryFlags`. It must not
   * hold a lone UTF-16 surrogate.
   */
  variables?: string;
}

/**
 * Execution statistics of one query, measured on the server. A completion
 * carries them when its query asked for them (`QWP_QUERY_FLAG_STATS`).
 */
export interface QwpQueryStats {
  /**
   * Nanoseconds spent compiling the SQL, every attempt included; zero when
   * the server reused a cached plan.
   */
  readonly compileNanos: bigint;
  /**
   * Nanoseconds from the server receiving the request to its terminal
   * response. Includes the other three durations.
   */
  readonly executeNanos: bigint;
  /**
   * Nanoseconds spent counting the rows past the end of the row window, for
   * `QWP_QUERY_FLAG_COUNT_ROWS`. Zero when the stream read every row, as it
   * does unless `maxRows` ends it first: the rows `skipRows` leaves out are
   * counted as they are skipped, within `executeNanos`.
   */
  readonly countNanos: bigint;
  /**
   * Nanoseconds the query waited for the client: to read results, or to grant
   * flow-control credit.
   */
  readonly clientWaitNanos: bigint;
  /** Whether the query's filter ran as JIT-compiled native code. */
  readonly jitCompiled: boolean;
}

/** Immutable endpoint metadata from the most recent successful egress bind. */
export interface QwpServerInfoMessage extends QwpFrameHeader {
  kind: "server-info";
  role: number;
  epoch: bigint;
  capabilities: number;
  serverWallNanoseconds: bigint;
  clusterId: string;
  nodeId: string;
  zoneId: string | null;
  compressionCodec: number | null;
  compressionLevel: number | null;
}

export interface QwpResultBatchMessage extends QwpFrameHeader {
  kind: "result-batch";
  requestId: bigint;
  batchSequence: bigint;
  /**
   * Raw or Zstd-compressed delta dictionary and columnar table block; decoded
   * by the batch decoder according to the frame flags.
   */
  body: Uint8Array;
}

export interface QwpResultEndMessage extends QwpFrameHeader {
  kind: "result-end";
  requestId: bigint;
  finalSequence: bigint;
  /** Rows the stream carried: those the row window let through. */
  totalRows: bigint;
  /**
   * Rows in the whole result set, whatever the row window left out of the
   * stream. Present when the query asked for it (`QWP_QUERY_FLAG_COUNT_ROWS`).
   */
  rowCount?: bigint;
  /** Present when the query asked for it (`QWP_QUERY_FLAG_STATS`). */
  stats?: QwpQueryStats;
  /**
   * Index of the result column that is the designated timestamp, in the
   * schema of the first RESULT_BATCH, or -1 when the result has none. Present
   * when the query asked for it (`QWP_QUERY_FLAG_DESIGNATED_TIMESTAMP`).
   */
  designatedTimestamp?: number;
  /**
   * The service account the connection runs as after the query, "" for the
   * user it authenticated as. Present when the query asked for it
   * (`QWP_QUERY_FLAG_SERVICE_ACCOUNT`).
   */
  serviceAccount?: string;
}

export interface QwpQueryErrorMessage extends QwpFrameHeader {
  kind: "query-error";
  requestId: bigint;
  status: number;
  message: string;
  /**
   * UTF-16 offset the error points at: an index into the SQL string the query
   * was issued with, or, when `errorSource` is `QWP_ERROR_SOURCE.VARIABLES`,
   * into its `variables` string. Present when the query asked for it
   * (`QWP_QUERY_FLAG_ERROR_POSITION`) and the SQL engine raised the error,
   * which it does not for a protocol error, a CANCEL the client sent or an
   * oversized row. It is 0 when the engine named no position, as for a query
   * timeout on the server or `CANCEL QUERY`.
   */
  position?: number;
  /**
   * The service account the connection runs as after the failed query, "" for
   * the user it authenticated as. Present when the query asked for it
   * (`QWP_QUERY_FLAG_SERVICE_ACCOUNT`), unless the server rejected the request
   * before it read the flags, which changes no account.
   */
  serviceAccount?: string;
  /**
   * Where the error lies: `QWP_ERROR_SOURCE.VARIABLES` when it lies in the
   * variables the query declared outside its SQL text, and `position` is then
   * the UTF-16 offset into their text, `QWP_ERROR_SOURCE.SQL` otherwise.
   * Present when the query declared variables (`QWP_QUERY_FLAG_VARIABLES`),
   * unless the server rejected the request before it read the flags.
   */
  errorSource?: QwpErrorSource;
}

export interface QwpExecDoneMessage extends QwpFrameHeader {
  kind: "exec-done";
  requestId: bigint;
  operationType: number;
  rowsAffected: bigint;
  /** Present when the query asked for it (`QWP_QUERY_FLAG_STATS`). */
  stats?: QwpQueryStats;
  /**
   * The service account the connection runs as after the statement, "" for
   * the user it authenticated as. Present when the query asked for it
   * (`QWP_QUERY_FLAG_SERVICE_ACCOUNT`).
   */
  serviceAccount?: string;
}

export interface QwpCacheResetMessage extends QwpFrameHeader {
  kind: "cache-reset";
  resetMask: number;
}

export type QwpEgressMessage =
  | QwpServerInfoMessage
  | QwpResultBatchMessage
  | QwpResultEndMessage
  | QwpQueryErrorMessage
  | QwpExecDoneMessage
  | QwpCacheResetMessage;

const MAX_UINT64 = 0xffffffffffffffffn;
/**
 * Largest `skip_rows` and `max_rows`. QuestDB reads both into a signed long
 * and rejects a varint of 2^63 or more.
 */
const MAX_ROW_WINDOW_BOUND = 0x7fffffffffffffffn;
/** `stats_flags` bit of the statistics block: the filter ran JIT-compiled. */
const QUERY_STATS_FLAG_JIT_COMPILED = 0x01;

function requestId(value: number | bigint): bigint {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError("requestId must be a non-negative safe integer");
    }
    return BigInt(value);
  }
  if (value < 0n || value > MAX_UINT64) {
    throw new RangeError("requestId must fit in uint64");
  }
  return value;
}

function queryFlagBits(value: number | bigint): bigint {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError("queryFlags must be a non-negative safe integer");
    }
    return BigInt(value);
  }
  if (typeof value !== "bigint" || value < 0n || value > MAX_UINT64) {
    throw new RangeError("queryFlags must fit in uint64");
  }
  return value;
}

function hasQueryFlag(queryFlags: bigint, flag: number): boolean {
  return (queryFlags & BigInt(flag)) !== 0n;
}

/**
 * Validates a `skip_rows` or `max_rows` value: a non-negative safe integer,
 * or a bigint no greater than 2^63 - 1.
 *
 * @internal Shared with the query session, which validates its options before
 * a request exists. Not re-exported from the `_core` barrel.
 */
export function validateQwpRowWindowBound(
  value: number | bigint,
  name: string,
): number | bigint {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError(`${name} must be a non-negative safe integer`);
    }
    return value;
  }
  if (typeof value !== "bigint" || value < 0n || value > MAX_ROW_WINDOW_BOUND) {
    throw new RangeError(
      `${name} must be a bigint between 0 and ${MAX_ROW_WINDOW_BOUND}`,
    );
  }
  return value;
}

/**
 * The row-window value a flag carries, which the request must supply exactly
 * when the flag is set: a flag without its value would make the server read
 * whatever follows as the value, and a value without its flag would never be
 * sent.
 */
function rowWindowField(
  queryFlags: bigint,
  flag: number,
  flagName: string,
  value: number | bigint | undefined,
  name: string,
): number | bigint | undefined {
  const flagged = hasQueryFlag(queryFlags, flag);
  if (flagged && value === undefined) {
    throw new Error(`${flagName} in queryFlags requires ${name}`);
  }
  if (!flagged && value !== undefined) {
    throw new Error(`${name} requires ${flagName} in queryFlags`);
  }
  return value === undefined
    ? undefined
    : validateQwpRowWindowBound(value, name);
}

/**
 * The service account a request names, which it must supply exactly when
 * `QWP_QUERY_FLAG_SERVICE_ACCOUNT` is set, as UTF-8.
 */
function serviceAccountField(
  queryFlags: bigint,
  serviceAccount: string | undefined,
): Uint8Array | undefined {
  const flagged = hasQueryFlag(queryFlags, QWP_QUERY_FLAG_SERVICE_ACCOUNT);
  if (flagged && serviceAccount === undefined) {
    throw new Error(
      "QWP_QUERY_FLAG_SERVICE_ACCOUNT in queryFlags requires serviceAccount",
    );
  }
  if (!flagged && serviceAccount !== undefined) {
    throw new Error(
      "serviceAccount requires QWP_QUERY_FLAG_SERVICE_ACCOUNT in queryFlags",
    );
  }
  return serviceAccount === undefined
    ? undefined
    : encodeUtf8(validateQwpServiceAccount(serviceAccount) ?? "");
}

/**
 * The variables a request declares, which it must supply exactly when
 * `QWP_QUERY_FLAG_VARIABLES` is set, as UTF-8.
 */
function variablesField(
  queryFlags: bigint,
  variables: string | undefined,
): Uint8Array | undefined {
  const flagged = hasQueryFlag(queryFlags, QWP_QUERY_FLAG_VARIABLES);
  if (flagged && variables === undefined) {
    throw new Error(
      "QWP_QUERY_FLAG_VARIABLES in queryFlags requires variables",
    );
  }
  if (!flagged && variables !== undefined) {
    throw new Error(
      "variables requires QWP_QUERY_FLAG_VARIABLES in queryFlags",
    );
  }
  if (variables === undefined) return undefined;
  if (typeof variables !== "string") {
    throw new TypeError("variables must be a string");
  }
  if (LONE_SURROGATE.test(variables)) {
    throw new TypeError("variables must not contain lone UTF-16 surrogates");
  }
  return encodeUtf8(variables);
}

/** Lone surrogates, which have no UTF-8 encoding to send. */
const LONE_SURROGATE = /\p{Cs}/u;

/**
 * Validates the name of a service account to run as: a string without lone
 * surrogates, which have no UTF-8 encoding, so the account sent would not be
 * the one named. Returns it, or null for null, undefined and "", which name
 * the account the connection opened as.
 *
 * @internal Shared with the query session. Not re-exported from the `_core`
 * barrel.
 */
export function validateQwpServiceAccount(
  serviceAccount: unknown,
): string | null {
  if (serviceAccount === undefined || serviceAccount === null) return null;
  if (typeof serviceAccount !== "string") {
    throw new TypeError("serviceAccount must be a string or null");
  }
  if (LONE_SURROGATE.test(serviceAccount)) {
    throw new TypeError(
      "serviceAccount must not contain lone UTF-16 surrogates",
    );
  }
  return serviceAccount === "" ? null : serviceAccount;
}

/**
 * Validates the variables a query declares outside its SQL text: a string
 * without lone surrogates, which have no UTF-8 encoding, so the text sent
 * would not be the one given. Returns it, or undefined for null, undefined
 * and "", which declare none.
 *
 * @internal Shared with the query session. Not re-exported from the `_core`
 * barrel.
 */
export function validateQwpVariables(variables: unknown): string | undefined {
  if (variables === undefined || variables === null) return undefined;
  if (typeof variables !== "string") {
    throw new TypeError("variables must be a string or null");
  }
  if (LONE_SURROGATE.test(variables)) {
    throw new TypeError("variables must not contain lone UTF-16 surrogates");
  }
  return variables === "" ? undefined : variables;
}

/** Encodes the unframed client-to-server QUERY_REQUEST payload. */
export function encodeQwpQueryRequest(request: QwpQueryRequest): Uint8Array {
  if (
    request.binds !== undefined &&
    (request.bindCount !== undefined || request.bindPayload !== undefined)
  ) {
    throw new Error(
      "typed binds cannot be mixed with raw bindCount/bindPayload",
    );
  }
  const encodedBinds = request.binds
    ? encodeQwpBinds(request.binds)
    : undefined;
  const bindCount = encodedBinds?.count ?? request.bindCount ?? 0;
  if (
    !Number.isSafeInteger(bindCount) ||
    bindCount < 0 ||
    bindCount > QWP_MAX_COLUMNS_PER_TABLE
  ) {
    throw new RangeError(
      `bindCount must be an integer between 0 and ${QWP_MAX_COLUMNS_PER_TABLE}`,
    );
  }
  const bindPayload =
    encodedBinds?.payload ?? request.bindPayload ?? new Uint8Array();
  if (bindCount === 0 && bindPayload.length !== 0) {
    throw new Error("bindPayload requires a non-zero bindCount");
  }
  // The mirror of the check above. Only one direction was guarded, so a count
  // supplied without its payload encoded a QUERY_REQUEST declaring N binds and
  // carrying none: the server then read whatever follows the bind section --
  // the queryFlags varint -- as the first bind's type byte, and answered with
  // a parse error where the symmetric mistake was caught here. The two fields
  // are documented as one escape hatch, so neither is usable on its own.
  if (bindCount !== 0 && bindPayload.length === 0) {
    throw new Error("bindCount requires a non-empty bindPayload");
  }

  // The field is typed `number | bigint`, and `0n !== 0`: testing against the
  // number zero alone once made a bigint zero look like a flag and append a
  // trailing varint that 0 omitted. Read as a bigint, both spellings of "no
  // flags" omit it.
  const queryFlags = queryFlagBits(request.queryFlags ?? 0);
  // The row-window values follow the flags in ascending order of their bits.
  // Null is unset, as it is for the other optional fields.
  const skipRows = rowWindowField(
    queryFlags,
    QWP_QUERY_FLAG_SKIP_ROWS,
    "QWP_QUERY_FLAG_SKIP_ROWS",
    request.skipRows ?? undefined,
    "skipRows",
  );
  const maxRows = rowWindowField(
    queryFlags,
    QWP_QUERY_FLAG_MAX_ROWS,
    "QWP_QUERY_FLAG_MAX_ROWS",
    request.maxRows ?? undefined,
    "maxRows",
  );
  const serviceAccount = serviceAccountField(
    queryFlags,
    request.serviceAccount ?? undefined,
  );
  const variables = variablesField(queryFlags, request.variables ?? undefined);

  const sql = encodeUtf8(request.sql);
  const writer = new QwpByteWriter(
    32 +
      sql.length +
      bindPayload.length +
      (serviceAccount?.length ?? 0) +
      (variables?.length ?? 0),
  );
  writer.writeUint8(QWP_EGRESS_MESSAGE.QUERY_REQUEST);
  writer.writeBigUint64(requestId(request.requestId));
  writeQwpVarint(writer, sql.length);
  writer.writeBytes(sql);
  writeQwpVarint(writer, request.initialCredit ?? 0);
  writeQwpVarint(writer, bindCount);
  writer.writeBytes(bindPayload);
  if (queryFlags !== 0n) {
    writeQwpVarint(writer, queryFlags);
    if (skipRows !== undefined) writeQwpVarint(writer, skipRows);
    if (maxRows !== undefined) writeQwpVarint(writer, maxRows);
    if (serviceAccount !== undefined) {
      writeQwpVarint(writer, serviceAccount.length);
      writer.writeBytes(serviceAccount);
    }
    if (variables !== undefined) {
      writeQwpVarint(writer, variables.length);
      writer.writeBytes(variables);
    }
  }
  return writer.toUint8Array();
}

/** Encodes the unframed client-to-server CANCEL payload. */
export function encodeQwpCancel(request: number | bigint): Uint8Array {
  const writer = new QwpByteWriter(9);
  writer.writeUint8(QWP_EGRESS_MESSAGE.CANCEL);
  writer.writeBigUint64(requestId(request));
  return writer.toUint8Array();
}

/** Encodes the unframed client-to-server CREDIT payload. */
export function encodeQwpCredit(
  request: number | bigint,
  additionalBytes: number | bigint,
): Uint8Array {
  const writer = new QwpByteWriter(19);
  writer.writeUint8(QWP_EGRESS_MESSAGE.CREDIT);
  writer.writeBigUint64(requestId(request));
  writeQwpVarint(writer, additionalBytes);
  return writer.toUint8Array();
}

function readUint16Utf8(reader: QwpByteReader, label: string): string {
  const length = reader.readUint16(`${label} length`);
  return reader.readUtf8(length, label);
}

function readQueryStats(reader: QwpByteReader): QwpQueryStats {
  const compileNanos = readQwpVarint(reader);
  const executeNanos = readQwpVarint(reader);
  const countNanos = readQwpVarint(reader);
  const clientWaitNanos = readQwpVarint(reader);
  // Bits this client does not know are ignored: they report, they do not
  // change how anything is read.
  const statsFlags = reader.readUint8("query statistics flags");
  return {
    compileNanos,
    executeNanos,
    countNanos,
    clientWaitNanos,
    jitCompiled: (statsFlags & QUERY_STATS_FLAG_JIT_COMPILED) !== 0,
  };
}

/**
 * Reads the `service_account` trailer: UTF-8 after its length as a varint, ""
 * for the user the connection authenticated as.
 */
function readServiceAccount(reader: QwpByteReader): string {
  const length = readQwpVarintNumber(reader, "service account length");
  return reader.readUtf8(length, "service account");
}

/**
 * Reads the `error_source:u8` trailer of `QWP_QUERY_FLAG_VARIABLES`. The
 * request names no other source, so any other value answers nothing it asked.
 */
function readErrorSource(reader: QwpByteReader): QwpErrorSource {
  const source = reader.readUint8("query error source");
  if (
    source !== QWP_ERROR_SOURCE.SQL &&
    source !== QWP_ERROR_SOURCE.VARIABLES
  ) {
    throw new QwpProtocolError(`query error source ${source} is not 0 or 1`);
  }
  return source;
}

/**
 * Reads the `designated_timestamp:i32` trailer: a column index, or -1 when the
 * result has no designated timestamp. Anything else names no column.
 */
function readDesignatedTimestamp(reader: QwpByteReader): number {
  const index = reader.readInt32("designated timestamp");
  if (index < -1 || index >= QWP_MAX_COLUMNS_PER_TABLE) {
    throw new QwpProtocolError(
      `designated timestamp ${index} is not a result column index or -1`,
    );
  }
  return index;
}

/**
 * Decodes one QWP-framed server-to-client egress message of a version this
 * client speaks: 1, or 3, {@link QWP_EGRESS_MAX_VERSION}. The message's
 * `version` names it. A frame of version 2, which QuestDB 9.4.0 to 9.4.2
 * negotiate for an earlier wire format, is rejected as unsupported.
 * RESULT_END, EXEC_DONE and QUERY_ERROR are read without the trailers that
 * query-details flags add, and rejected if they carry any: decode the
 * responses to a request sent with those flags with
 * {@link decodeQwpEgressMessageWithQueryFlags}.
 */
export function decodeQwpEgressMessage(bytes: Uint8Array): QwpEgressMessage {
  // One parameter, as published: `map()` and `Array.from()` pass the index as
  // a second argument, which a second parameter would read as query flags,
  // rejecting valid frames.
  return decodeEgressMessage(bytes, 0n, true);
}

/**
 * Decodes one QWP-framed server-to-client egress message answering a
 * QUERY_REQUEST sent with `queryFlags`.
 *
 * The flags decide the trailers RESULT_END, EXEC_DONE and QUERY_ERROR end with
 * -- the row count, the statistics, the designated timestamp, the error
 * position, the service account and the error source -- which are read into the
 * message and must be the last bytes of the frame. Other messages do not depend
 * on them, and with no flags set this decodes as
 * {@link decodeQwpEgressMessage} does.
 */
export function decodeQwpEgressMessageWithQueryFlags(
  bytes: Uint8Array,
  queryFlags: number | bigint,
): QwpEgressMessage {
  return decodeEgressMessage(bytes, queryFlagBits(queryFlags), true);
}

/**
 * Decodes one egress message without the trailers of RESULT_END, EXEC_DONE and
 * QUERY_ERROR, whose layout only the session that sent the request knows. The
 * rest of the frame is validated as decodeQwpEgressMessage() does.
 *
 * @internal The reconnecting egress transport reads the kind and request ID of
 * each message with it before the session decodes the whole frame. Not
 * re-exported from the `_core` barrel.
 */
export function decodeQwpEgressEnvelope(bytes: Uint8Array): QwpEgressMessage {
  return decodeEgressMessage(bytes, 0n, false);
}

function decodeEgressMessage(
  bytes: Uint8Array,
  queryFlags: bigint,
  readTrailers: boolean,
): QwpEgressMessage {
  const frame = decodeQwpFrameUpTo(bytes, QWP_EGRESS_MAX_VERSION);
  const reader = new QwpByteReader(frame.payload);
  const messageKind = reader.readUint8("egress message kind");
  const header: QwpFrameHeader = {
    version: frame.version,
    flags: frame.flags,
    tableCount: frame.tableCount,
    payloadLength: frame.payloadLength,
  };

  switch (messageKind) {
    case QWP_EGRESS_MESSAGE.SERVER_INFO: {
      const role = reader.readUint8("server role");
      const epoch = reader.readBigUint64("server epoch");
      const capabilities = reader.readUint32("server capabilities");
      const serverWallNanoseconds = reader.readBigInt64("server wall clock");
      const clusterId = readUint16Utf8(reader, "cluster ID");
      const nodeId = readUint16Utf8(reader, "node ID");
      const zoneId =
        (capabilities & QWP_EGRESS_CAPABILITY.ZONE) !== 0
          ? readUint16Utf8(reader, "zone ID")
          : null;
      const compressionCodec =
        (capabilities & QWP_EGRESS_CAPABILITY.COMPRESSION) !== 0
          ? reader.readUint8("egress compression codec")
          : null;
      const compressionLevel =
        compressionCodec !== null
          ? reader.readUint8("egress compression level")
          : null;
      reader.expectEnd("SERVER_INFO");
      return Object.freeze({
        ...header,
        kind: "server-info",
        role,
        epoch,
        capabilities,
        serverWallNanoseconds,
        clusterId,
        nodeId,
        zoneId,
        compressionCodec,
        compressionLevel,
      });
    }
    case QWP_EGRESS_MESSAGE.RESULT_BATCH: {
      const requestId = reader.readBigUint64("result request ID");
      const batchSequence = readQwpVarint(reader);
      const body = reader.readBytes(reader.remaining, "result batch body");
      return {
        ...header,
        kind: "result-batch",
        requestId,
        batchSequence,
        body,
      };
    }
    case QWP_EGRESS_MESSAGE.RESULT_END: {
      const requestId = reader.readBigUint64("result request ID");
      const finalSequence = readQwpVarint(reader);
      const totalRows = readQwpVarint(reader);
      const end: QwpResultEndMessage = {
        ...header,
        kind: "result-end",
        requestId,
        finalSequence,
        totalRows,
      };
      if (readTrailers) {
        // Each trailer the request asked for is always sent: RESULT_END only
        // answers a request the server has decoded, flags included.
        if (hasQueryFlag(queryFlags, QWP_QUERY_FLAG_COUNT_ROWS)) {
          end.rowCount = readQwpVarint(reader);
        }
        if (hasQueryFlag(queryFlags, QWP_QUERY_FLAG_STATS)) {
          end.stats = readQueryStats(reader);
        }
        if (hasQueryFlag(queryFlags, QWP_QUERY_FLAG_DESIGNATED_TIMESTAMP)) {
          end.designatedTimestamp = readDesignatedTimestamp(reader);
        }
        if (hasQueryFlag(queryFlags, QWP_QUERY_FLAG_SERVICE_ACCOUNT)) {
          end.serviceAccount = readServiceAccount(reader);
        }
        reader.expectEnd("RESULT_END");
      }
      return end;
    }
    case QWP_EGRESS_MESSAGE.QUERY_ERROR: {
      const requestId = reader.readBigUint64("query error request ID");
      const status = reader.readUint8("query error status");
      const length = reader.readUint16("query error message length");
      // It may quote a value that SQL cut inside a surrogate pair.
      const message = decodeLossyUtf8(
        reader.readBytes(length, "query error message"),
      );
      const error: QwpQueryErrorMessage = {
        ...header,
        kind: "query-error",
        requestId,
        status,
        message,
      };
      if (readTrailers) {
        // Optional even when asked for: a request the server rejects before
        // it has read the flags -- one that does not decode -- gets the
        // baseline frame, which ends with the message.
        if (reader.remaining > 0) {
          if (hasQueryFlag(queryFlags, QWP_QUERY_FLAG_ERROR_POSITION)) {
            const position = reader.readInt32("query error position");
            // -1 marks an error that does not point into the SQL text.
            if (position >= 0) error.position = position;
          }
          if (hasQueryFlag(queryFlags, QWP_QUERY_FLAG_SERVICE_ACCOUNT)) {
            error.serviceAccount = readServiceAccount(reader);
          }
          if (hasQueryFlag(queryFlags, QWP_QUERY_FLAG_VARIABLES)) {
            error.errorSource = readErrorSource(reader);
          }
        }
        reader.expectEnd("QUERY_ERROR");
      }
      return error;
    }
    case QWP_EGRESS_MESSAGE.EXEC_DONE: {
      const requestId = reader.readBigUint64("exec request ID");
      const operationType = reader.readUint8("operation type");
      const rowsAffected = readQwpVarint(reader);
      const done: QwpExecDoneMessage = {
        ...header,
        kind: "exec-done",
        requestId,
        operationType,
        rowsAffected,
      };
      if (readTrailers) {
        if (hasQueryFlag(queryFlags, QWP_QUERY_FLAG_STATS)) {
          done.stats = readQueryStats(reader);
        }
        if (hasQueryFlag(queryFlags, QWP_QUERY_FLAG_SERVICE_ACCOUNT)) {
          done.serviceAccount = readServiceAccount(reader);
        }
        reader.expectEnd("EXEC_DONE");
      }
      return done;
    }
    case QWP_EGRESS_MESSAGE.CACHE_RESET: {
      const resetMask = reader.readUint8("cache reset mask");
      reader.expectEnd("CACHE_RESET");
      return { ...header, kind: "cache-reset", resetMask };
    }
    default:
      throw new QwpProtocolError(
        `unsupported QWP egress message kind 0x${messageKind.toString(16)}`,
      );
  }
}
