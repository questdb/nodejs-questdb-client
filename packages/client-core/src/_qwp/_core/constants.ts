/** ASCII `QWP1`, represented as its little-endian uint32 value. */
export const QWP_MAGIC = 0x31505751;
/**
 * The first QWP protocol version, and the only one ingress speaks. The query
 * endpoint negotiates up to {@link QWP_EGRESS_MAX_VERSION}.
 */
export const QWP_VERSION = 1;
/**
 * The highest QWP version this client asks the query endpoint for. Version 3
 * adds the INTERVAL, NULL and LONG128 result column types; a server that
 * speaks only version 1 negotiates that, and fails a query whose result has a
 * column of any of them. Version 3 also keeps STRING result columns apart
 * from VARCHAR, and its schemas carry the precision of DECIMAL columns and the
 * dimensions of array columns.
 *
 * The client does not speak version 2: QuestDB 9.4.0 to 9.4.2 and QuestDB
 * Enterprise 3.3.0 to 3.3.1 negotiate it for an earlier query wire format,
 * which the client would misread, so it fails to connect to them.
 */
export const QWP_EGRESS_MAX_VERSION = 3;
export const QWP_HEADER_SIZE = 12;

export const QWP_FLAG_DEFER_COMMIT = 0x01;
/** Table-less ingress control frame that polls negotiated durable-ACK progress. */
export const QWP_FLAG_DURABLE_ACK_POLL = 0x02;
export const QWP_FLAG_GORILLA = 0x04;
export const QWP_FLAG_DELTA_SYMBOL_DICTIONARY = 0x08;
export const QWP_FLAG_ZSTD = 0x10;

export const QWP_COLUMN_TYPE = {
  BOOLEAN: 0x01,
  BYTE: 0x02,
  SHORT: 0x03,
  INT: 0x04,
  LONG: 0x05,
  FLOAT: 0x06,
  DOUBLE: 0x07,
  SYMBOL: 0x09,
  TIMESTAMP: 0x0a,
  DATE: 0x0b,
  UUID: 0x0c,
  LONG256: 0x0d,
  GEOHASH: 0x0e,
  VARCHAR: 0x0f,
  TIMESTAMP_NANOS: 0x10,
  DOUBLE_ARRAY: 0x11,
  LONG_ARRAY: 0x12,
  DECIMAL64: 0x13,
  DECIMAL128: 0x14,
  DECIMAL256: 0x15,
  CHAR: 0x16,
  BINARY: 0x17,
  IPV4: 0x18,
  /**
   * Query results only, on a QWP version 3 connection: two int64 bounds in the
   * unit of the column ({@link QWP_INTERVAL_UNIT}). TIMESTAMP and TIMESTAMP_NS
   * bounds are both inclusive; a RAW `lo:hi` range excludes its upper bound.
   */
  INTERVAL: 0x19,
  /**
   * Query results only, on a QWP version 3 connection: the type of an untyped
   * NULL, such as the `NULL` and `NaN` literals, whose every value is NULL.
   * The column has no data on the wire.
   */
  NULL: 0x1a,
  /**
   * Query results only, on a QWP version 3 connection: QuestDB's UTF-16
   * STRING type, as UTF-8 on the wire, in the layout of VARCHAR. A version 1
   * connection sends STRING columns as VARCHAR.
   */
  STRING: 0x1b,
  /**
   * Query results only, on a QWP version 3 connection: a 128-bit value as two
   * int64 halves, the low half first, in the layout of UUID. A value whose two
   * halves are both -2^63 is NULL.
   */
  LONG128: 0x1c,
} as const;

export type QwpColumnType =
  (typeof QWP_COLUMN_TYPE)[keyof typeof QWP_COLUMN_TYPE];

/** The unit of the bounds of an INTERVAL result column, as the wire names it. */
export const QWP_INTERVAL_UNIT = {
  /**
   * Plain integers, the operands of the `lo:hi` range that slices arrays. The
   * range includes `lo` and excludes `hi`, so `arr[1:3]` takes the first two
   * elements of `arr`.
   */
  RAW: 0,
  /** TIMESTAMP bounds: microseconds since the epoch, both inclusive. */
  MICROS: 1,
  /** TIMESTAMP_NS bounds: nanoseconds since the epoch, both inclusive. */
  NANOS: 2,
} as const;

export type QwpIntervalUnit =
  (typeof QWP_INTERVAL_UNIT)[keyof typeof QWP_INTERVAL_UNIT];

export const QWP_ENCODING_UNCOMPRESSED = 0x00;
export const QWP_ENCODING_GORILLA = 0x01;

export const QWP_STATUS = {
  OK: 0x00,
  SERVER_INFO: 0x01,
  DURABLE_ACK: 0x02,
  SCHEMA_MISMATCH: 0x03,
  PARSE_ERROR: 0x05,
  INTERNAL_ERROR: 0x06,
  SECURITY_ERROR: 0x08,
  WRITE_ERROR: 0x09,
  CANCELLED: 0x0a,
  LIMIT_EXCEEDED: 0x0b,
  NOT_WRITABLE: 0x0c,
  DICTIONARY_GAP: 0x0d,
} as const;

/**
 * Capability bits on the browser-requested ingress `SERVER_INFO` frame.
 *
 * The durable-ACK verdict travels here rather than on the handshake because
 * neither handshake carrier can deliver it to a browser: `X-QWP-Durable-Ack`
 * is unreadable from page JavaScript, and the `questdb.qwp.durable-ack.v1`
 * subprotocol cannot carry it either, since a browser fails the whole
 * connection when it offered a subprotocol and the 101 names none. The server
 * therefore echoes the subprotocol whenever it was offered -- confirming only
 * that it speaks the browser negotiation -- and reports the capability here.
 */
export const QWP_INGRESS_SERVER_INFO_CAPABILITY = {
  DURABLE_ACK: 0x01,
} as const;

export const QWP_EGRESS_MESSAGE = {
  QUERY_REQUEST: 0x10,
  RESULT_BATCH: 0x11,
  RESULT_END: 0x12,
  QUERY_ERROR: 0x13,
  CANCEL: 0x14,
  CREDIT: 0x15,
  EXEC_DONE: 0x16,
  CACHE_RESET: 0x17,
  SERVER_INFO: 0x18,
} as const;

// Capability 0x00000008 belongs to per-query timeouts, which this client does
// not send: released clients (c-questdb-client 7.2.0 and later, and the Python
// client built on it) read it as "the server honours a per-query timeout".
export const QWP_EGRESS_CAPABILITY = {
  ZONE: 0x00000001,
  QUERY_FLAGS: 0x00000002,
  COMPRESSION: 0x00000004,
  /**
   * The server honours the query-details bits of `query_flags`: error
   * positions, execution statistics, row counts and row windows, and, if it
   * speaks QWP version 3, designated timestamps and BINARY values without
   * their bytes. Those two came with version 3, after the capability: a
   * server that advertises it but speaks only version 1 ignores their bits,
   * and its version 1 SERVER_INFO looks like that of a newer server asked for
   * version 1, so set them only when SERVER_INFO carries version 3. A server
   * without the capability ignores every query-details bit and answers with
   * the baseline frames.
   */
  QUERY_DETAILS: 0x00000010,
} as const;

export const QWP_COMPRESSION_CODEC = {
  RAW: 0,
  ZSTD: 1,
} as const;

export const QWP_QUERY_FLAG_RESET_DICTIONARY = 0x01;
// Bit 0x02 belongs to per-query timeouts, which this client does not send:
// released clients (c-questdb-client 7.2.0 and later, and the Python client
// built on it) set it, followed by `timeout_ms:varint`, for a server that
// advertises capability 0x00000008. A flag that carries a field appends it
// after `query_flags` in ascending order of the flag bits, so `timeout_ms`
// goes ahead of `skip_rows` and `max_rows`.
// The query-details bits below, ERROR_POSITION to OMIT_BINARY_VALUES, take
// effect only where SERVER_INFO advertises QWP_EGRESS_CAPABILITY.QUERY_DETAILS,
// and DESIGNATED_TIMESTAMP and OMIT_BINARY_VALUES only on a server that speaks
// QWP version 3: set those two only where SERVER_INFO also carries it.
// SERVICE_ACCOUNT and VARIABLES, the last two, are not query-details bits: they
// need QUERY_FLAGS and version 3.
/**
 * `query_flags` bit: QUERY_ERROR carries the bare message, without the `[n]`
 * prefix of the baseline frame, and ends with `position:i32`, the UTF-16
 * offset the error points at, or -1: into the SQL text, or into the variables
 * when the `error_source` that QWP_QUERY_FLAG_VARIABLES appends says that the
 * error lies there. A request the server rejects before reading its flags is
 * still answered with the baseline frame.
 */
export const QWP_QUERY_FLAG_ERROR_POSITION = 0x04;
/**
 * `query_flags` bit: RESULT_END and EXEC_DONE end with the statistics block
 * `compile_ns, execute_ns, count_ns, client_wait_ns` (varints) and
 * `stats_flags:u8`, after `row_count` when QWP_QUERY_FLAG_COUNT_ROWS is set too.
 */
export const QWP_QUERY_FLAG_STATS = 0x08;
/**
 * `query_flags` bit: RESULT_END carries `row_count:varint` after `total_rows`,
 * the number of rows in the whole result set, whatever the row window leaves
 * out of the stream.
 */
export const QWP_QUERY_FLAG_COUNT_ROWS = 0x10;
/**
 * `query_flags` bit: QUERY_REQUEST carries `skip_rows:varint` after
 * `query_flags`, the rows to leave out at the start of the result set.
 */
export const QWP_QUERY_FLAG_SKIP_ROWS = 0x20;
/**
 * `query_flags` bit: QUERY_REQUEST carries `max_rows:varint`, the most rows to
 * stream, after `query_flags` and after `skip_rows` when
 * QWP_QUERY_FLAG_SKIP_ROWS is set too. Zero streams only the schema.
 */
export const QWP_QUERY_FLAG_MAX_ROWS = 0x40;
/**
 * `query_flags` bit: RESULT_END ends with `designated_timestamp:i32`, after the
 * statistics block when QWP_QUERY_FLAG_STATS is set too: the zero-based index
 * of the result column that is the designated timestamp, or -1 when the
 * result has none. Set it only on a QWP version 3 connection: a server that
 * advertises QUERY_DETAILS but speaks only version 1 ignores it, and its
 * RESULT_END then carries no such trailer.
 */
export const QWP_QUERY_FLAG_DESIGNATED_TIMESTAMP = 0x80;
/**
 * `query_flags` bit: every RESULT_BATCH of the query carries each non-null
 * BINARY value empty, zero bytes long, and a null as null, in the usual layout
 * of the column. The server leaves the bytes out, as `/exec` does, which sends
 * every BINARY value as `[]`. The flag adds no request field and no trailer.
 * Set it only on a QWP version 3 connection: a server that advertises
 * QUERY_DETAILS but speaks only version 1 ignores it, and sends the bytes.
 */
export const QWP_QUERY_FLAG_OMIT_BINARY_VALUES = 0x100;
/**
 * `query_flags` bit: QUERY_REQUEST carries `service_account` (UTF-8 after its
 * length as a varint) after `max_rows`, the service account the query runs as.
 * The server checks that the user may assume the account, and fails the query
 * when not, after which the connection runs as the user. An empty name runs
 * the query as the account the connection opened as: the user it
 * authenticated as, or the service account that the `qdbServiceAccount` cookie
 * of a browser's upgrade names, checked the same way. A WebSocket cannot clear
 * that cookie, so on such a connection `EXIT SERVICE ACCOUNT` lasts until the
 * next query that names no account. RESULT_END, EXEC_DONE and QUERY_ERROR then
 * carry `service_account` too, after the trailers of the lower flag bits: the
 * account the connection runs as after the query, empty for the user, which
 * `ASSUME SERVICE ACCOUNT` and `EXIT SERVICE ACCOUNT` change, and the server
 * when the user can no longer assume the account. A QUERY_ERROR the server
 * sends without having read the request's flags ends with its message instead.
 * Set it only on a QWP version 3 connection to a server that advertises
 * QUERY_FLAGS: older servers do not know it.
 */
export const QWP_QUERY_FLAG_SERVICE_ACCOUNT = 0x200;
/**
 * `query_flags` bit: QUERY_REQUEST carries `variables` (UTF-8 after its length
 * as a varint) after `service_account`: variables the query declares outside
 * its SQL text, the assignments of a DECLARE block without the DECLARE
 * keyword, such as `@lo := 10, @sym := 'BTC-USD'`, as the `variables`
 * parameter of QuestDB's `/exec` carries them. The server reads them as a
 * DECLARE block that opens a query, an INSERT of a query's rows, or an EXPLAIN
 * of either; other statements do not read them. QUERY_ERROR then ends with
 * `error_source:u8`, after the trailers of the other flags:
 * `QWP_ERROR_SOURCE.VARIABLES` when the error lies in the variables, and its
 * `position` is then the UTF-16 offset into their text, `QWP_ERROR_SOURCE.SQL`
 * otherwise. A QUERY_ERROR the server sends without having read the request's
 * flags ends with its message instead. Set it only on a QWP version 3
 * connection to a server that advertises QUERY_FLAGS: older servers would run
 * the query without the variables.
 */
export const QWP_QUERY_FLAG_VARIABLES = 0x400;
/**
 * Where the error of a QUERY_ERROR lies, as its `error_source` trailer of
 * `QWP_QUERY_FLAG_VARIABLES` names it.
 */
export const QWP_ERROR_SOURCE = {
  /** Outside the variables. Its position, if any, points into the SQL text. */
  SQL: 0,
  /**
   * In the variables the query declared outside its SQL text. Its position, if
   * any, is the UTF-16 offset into their text, as `/exec` reports such an
   * error with `"errorSource":"variables"`.
   */
  VARIABLES: 1,
} as const;

export type QwpErrorSource =
  (typeof QWP_ERROR_SOURCE)[keyof typeof QWP_ERROR_SOURCE];
export const QWP_RESET_MASK_DICTIONARY = 0x01;

export const QWP_SERVER_ROLE = {
  STANDALONE: 0,
  PRIMARY: 1,
  REPLICA: 2,
  PRIMARY_CATCHUP: 3,
} as const;

export const QWP_MAX_COLUMNS_PER_TABLE = 2048;
/** Maximum table count representable by the ingress frame's uint16 header. */
export const QWP_MAX_TABLES_PER_FRAME = 0xffff;
/** Maximum array rank accepted by QuestDB's QWP ingress decoder. */
export const QWP_MAX_ARRAY_DIMENSIONS = 32;
/**
 * Maximum array-axis length QuestDB can materialise, on ingress and egress
 * alike: ArrayView.DIM_MAX_LEN, the 28-bit bound MutableArray.setDimLen()
 * enforces while a QWP batch is appended to the WAL.
 *
 * The wire field is a uint32, so a longer axis still encodes into a
 * self-consistent frame -- and a shape like [0, 2 ** 28] costs only 29 bytes,
 * so neither the batch byte cap nor the row cap contains it. The frame is
 * published, the server rejects the whole batch, and the rows are lost; the
 * axis is therefore bounded before it is staged.
 */
export const QWP_MAX_ARRAY_DIMENSION_LENGTH = (1 << 28) - 1;
/** Default QWP ingress identifier limits, in UTF-8 wire bytes. */
export const QWP_MAX_COLUMN_NAME_LENGTH = 127;
export const QWP_MAX_TABLE_NAME_LENGTH = 127;
/**
 * Defensive byte bound for identifiers decoded from query results.
 *
 * Existing tables may have names created through APIs that apply Java's
 * 127-UTF-16-code-unit metadata limit. One code unit takes at most three UTF-8
 * bytes, so query decoding accepts that larger representation even though QWP
 * ingress enforces its 127-byte protocol limit.
 */
export const QWP_MAX_IDENTIFIER_BYTES = QWP_MAX_TABLE_NAME_LENGTH * 3;
export const QWP_MAX_ROWS_PER_TABLE = 1_000_000;
export const QWP_MAX_SYMBOL_DICTIONARY_SIZE = 2_000_000;
// No QWP_MAX_ERROR_MESSAGE_LENGTH. Server-supplied error text is bounded by
// its u16 length field and by the frame that carries it, and by nothing else:
// the server truncates ingress error text at
// (http.send.buffer.size - 100) / 1.5 characters and caps egress QUERY_ERROR
// at whatever its caller passes, so no fixed client-side ceiling matches the
// protocol. The Java client agrees -- its own MAX_ERROR_MESSAGE_LENGTH is a
// write-side truncation bound and is never applied when decoding.
/** Largest client-requested egress RESULT_BATCH row cap. */
export const QWP_MAX_BATCH_ROWS_UPPER_BOUND = 1_048_576;
/**
 * Largest `rowCount * columnCount` a single RESULT_BATCH may declare.
 *
 * The row and column caps above bound each dimension on its own, and their
 * product does not have to be reachable: 1,048,576 rows of 2,048 columns is
 * 2.1 billion cells. Decoding materializes two `rowCount`-length arrays per
 * column, measured at 16 bytes per cell, so the product is what decides how
 * much memory a response can cost. It is also the dimension a compressed body
 * detaches from the wire: an all-NULL column is one bit per cell before zstd,
 * so without this bound a few kilobytes of RLE-compressed bitmap declares a
 * grid no heap can hold.
 *
 * 32Mi cells is roughly 512 MB decoded. That is far above any plausible
 * result -- the widest supported table at 16k rows, or a full 1,048,576-row
 * batch at 32 columns -- and far below what the caps alone would permit.
 */
export const QWP_MAX_CELLS_PER_BATCH = 33_554_432;

export const QWP_INGRESS_PATH = "/write/v4";
export const QWP_EGRESS_PATH = "/read/v1";
