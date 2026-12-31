import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import {
  decodeQwpEgressMessage,
  decodeQwpFrame,
  encodeQwpFrame,
  encodeQwpGorilla,
  encodeQwpQueryRequest,
  QWP_COLUMN_TYPE,
  QWP_EGRESS_CAPABILITY,
  QWP_EGRESS_MAX_VERSION,
  QWP_EGRESS_MESSAGE,
  QWP_FLAG_DELTA_SYMBOL_DICTIONARY,
  QWP_FLAG_GORILLA,
  QWP_FLAG_ZSTD,
  QWP_DEFAULT_EGRESS_INITIAL_CREDIT,
  QWP_DEFAULT_EGRESS_SERVER_INFO_TIMEOUT_MS,
  QWP_ENCODING_GORILLA,
  QWP_HEADER_SIZE,
  QWP_INTERVAL_UNIT,
  QWP_MAX_CELLS_PER_BATCH,
  QWP_MAX_COLUMNS_PER_TABLE,
  QWP_MAX_ZSTD_DECOMPRESSED_SIZE,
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
  QWP_ERROR_SOURCE,
  QWP_RESET_MASK_DICTIONARY,
  QWP_STATUS,
  QWP_VERSION,
  QwpByteReader,
  QwpByteWriter,
  QwpColumnType,
  QwpConnectionCloseInfo,
  QwpEgressQueryAbandonedError,
  QwpEgressQueryCancelTimeoutError,
  QwpEgressQueryError,
  QwpEgressQueryTimeoutError,
  QwpEgressRowWindowUnsupportedError,
  QwpEgressServiceAccountUnsupportedError,
  QwpEgressSession,
  QwpEgressSessionClosedError,
  QwpEgressVariablesUnsupportedError,
  QwpProtocolError,
  QwpResultBatchDecoder,
  QwpTableBuffer,
  QwpResultBatchView,
  QwpResultRowView,
  readQwpVarint,
  writeQwpFrameHeader,
  writeQwpVarint,
} from "../../packages/client-core/src/qwp";
import type {
  QwpEgressQuery,
  QwpEgressQueryOptions,
  QwpEgressViewCallbackControl,
  QwpIntervalUnit,
  QwpLong128Value,
  QwpResultValue,
} from "../../packages/client-core/src/qwp";
// Internal: neither package root exports these.
import {
  connectQwpEgressSession,
  createQwpEgressSession,
} from "../../packages/client-core/src/_qwp/egress-session";
import type { QwpBinaryConnection } from "../../packages/client-core/src/_qwp/_internal/binary-connection";
import { decompressQwpZstdFrame } from "../../packages/client-core/src/_qwp/_core/zstd";
import { QwpAsyncQueue } from "../../packages/client-core/src/_qwp/_internal/async-queue";

const RESULT_FLAGS = QWP_FLAG_DELTA_SYMBOL_DICTIONARY | QWP_FLAG_GORILLA;

// One standard Zstd frame with a declared 409-byte content size and an actual
// compressed block. Its body is a 100-row QWP table of INT values equal to 42.
const COMPRESSED_INT_RESULT_BODY = Uint8Array.from([
  40, 181, 47, 253, 96, 153, 0, 157, 0, 0, 96, 0, 0, 0, 100, 1, 1, 120, 4, 0,
  42, 0, 0, 1, 0, 138, 171, 46, 9,
]);

// A 37,006-byte RESULT_BATCH body containing 1,000 distinct, repetitive
// symbols, compressed by Zstd to 659 bytes. Its dictionary count legitimately
// exceeds the compressed payload length.
const COMPRESSED_LARGE_DELTA_RESULT_BODY = Buffer.from(
  "KLUv/WSOjzUUAMY/dBewpZAODMMwDENOQ5WTlDKllE4PJAcqEmsAYABzANu2bdu2bdu2bdu2bdu2bZIkSZIkSZIkSZIkSZIkSZIkSZIkSZIkSZIkSZIkSZIkSZIkSZL0kXA5hX8kXE5hPhIupyAfCZdTiI+Eyyn4I+FyCv1IuJwCPxIup7CPhMsp6CPhcgoDAAQCAgQBbdu2bdu2bdu2bdu2bdu2bdu2bdu2bdu2bdu2bdu2bdu2bduWJEmSJEmSJEmSJEmSJEmSJEmSJEmSJEmSJEmSJEmSJEmSJEmSJLdt27Zt27Zt27Zt27Zt27Zt27Zt27YtIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIhERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERtm3btm3btm3btm3btm3btm3btm3btm3btm3btm3btm3btm3btt22DUEQ/P////////////////////////////////////////////////8/MzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMyMiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiISg+moIvBbA/LX2A0SQBD4/xUERvAH////8/////7//+v//3/9///f//9/+///t/////f//3f////u/////f//3v//3/v//7///9/3//99////7////f7/v9/////7/7+////39///f///9+//f//+///f/3///f/vv/////f/73////7v/////v/93//f//3/Ee/8/3f39aLfF31f1Pui74u+XeT7ou+LfvctogsAoJ2KWwFDNyrb",
  "base64",
);

function writeString(writer: QwpByteWriter, value: string): void {
  const bytes = new TextEncoder().encode(value);
  writeQwpVarint(writer, bytes.length);
  writer.writeBytes(bytes);
}

function writeU16String(writer: QwpByteWriter, value: string): void {
  const bytes = new TextEncoder().encode(value);
  writer.writeUint16(bytes.length).writeBytes(bytes);
}

function serverInfo(
  capabilities: number = QWP_EGRESS_CAPABILITY.QUERY_FLAGS,
): Uint8Array {
  const payload = new QwpByteWriter();
  payload
    .writeUint8(QWP_EGRESS_MESSAGE.SERVER_INFO)
    .writeUint8(0)
    .writeBigUint64(1n)
    .writeUint32(capabilities)
    .writeBigInt64(123n);
  writeU16String(payload, "cluster");
  writeU16String(payload, "node");
  return encodeQwpFrame(payload.toUint8Array());
}

function firstResultBatch(requestId = 0n): Uint8Array {
  const payload = new QwpByteWriter();
  payload.writeUint8(QWP_EGRESS_MESSAGE.RESULT_BATCH).writeBigUint64(requestId);
  writeQwpVarint(payload, 0);

  // Connection-scoped SYMBOL delta: [alpha, beta].
  writeQwpVarint(payload, 0);
  writeQwpVarint(payload, 2);
  writeString(payload, "alpha");
  writeString(payload, "beta");

  writeQwpVarint(payload, 0); // table name
  writeQwpVarint(payload, 3); // rows
  writeQwpVarint(payload, 4); // columns
  for (const [name, type] of [
    ["id", QWP_COLUMN_TYPE.INT],
    ["name", QWP_COLUMN_TYPE.VARCHAR],
    ["sym", QWP_COLUMN_TYPE.SYMBOL],
    ["ts", QWP_COLUMN_TYPE.TIMESTAMP],
  ] as const) {
    writeString(payload, name);
    payload.writeUint8(type);
  }

  payload.writeUint8(1).writeUint8(0b00000010); // id row 1 is NULL
  payload.writeInt32(7).writeInt32(9);

  payload.writeUint8(0); // name has no nulls
  payload.writeUint32(0).writeUint32(1).writeUint32(3).writeUint32(3);
  payload.writeUtf8("abb");

  payload.writeUint8(0); // symbols reference the connection dictionary
  writeQwpVarint(payload, 0);
  writeQwpVarint(payload, 1);
  writeQwpVarint(payload, 0);

  payload.writeUint8(0).writeUint8(1); // Gorilla timestamp column
  payload.writeBytes(encodeQwpGorilla([100n, 200n, 300n]));

  return encodeQwpFrame(payload.toUint8Array(), RESULT_FLAGS, 1);
}

/**
 * A RESULT_BATCH of one SYMBOL row whose delta dictionary appends `entries`
 * starting at `dictionaryStart`, and whose single cell references `symbolId`
 * in the connection-scoped dictionary.
 */
function symbolDeltaBatch(
  requestId: bigint,
  batchSequence: number,
  dictionaryStart: number,
  entries: readonly string[],
  symbolId: number,
): Uint8Array {
  const payload = new QwpByteWriter();
  payload.writeUint8(QWP_EGRESS_MESSAGE.RESULT_BATCH).writeBigUint64(requestId);
  writeQwpVarint(payload, batchSequence);
  writeQwpVarint(payload, dictionaryStart);
  writeQwpVarint(payload, entries.length);
  for (const entry of entries) writeString(payload, entry);
  writeQwpVarint(payload, 0); // table name
  writeQwpVarint(payload, 1); // rows
  if (batchSequence === 0) {
    writeQwpVarint(payload, 1); // columns, schema rides the first batch only
    writeString(payload, "sym");
    payload.writeUint8(QWP_COLUMN_TYPE.SYMBOL);
  }
  payload.writeUint8(0); // no nulls
  writeQwpVarint(payload, symbolId);
  return encodeQwpFrame(
    payload.toUint8Array(),
    QWP_FLAG_DELTA_SYMBOL_DICTIONARY,
    1,
  );
}

/**
 * A first RESULT_BATCH of one BINARY column `b`, where a null value is NULL.
 * Under QWP_QUERY_FLAG_OMIT_BINARY_VALUES the server sends every other value
 * empty.
 */
function binaryResultBatch(
  requestId: bigint,
  values: readonly (Uint8Array | null)[],
): Uint8Array {
  return variableWidthResultBatch(
    requestId,
    "b",
    QWP_COLUMN_TYPE.BINARY,
    values,
  );
}

/**
 * A first RESULT_BATCH of one VARCHAR, STRING or BINARY column `name`, holding
 * the bytes of each value as given, where a null value is NULL.
 */
function variableWidthResultBatch(
  requestId: bigint,
  name: string,
  type: QwpColumnType,
  values: readonly (Uint8Array | null)[],
): Uint8Array {
  const payload = new QwpByteWriter();
  payload.writeUint8(QWP_EGRESS_MESSAGE.RESULT_BATCH).writeBigUint64(requestId);
  writeQwpVarint(payload, 0); // batch sequence
  writeQwpVarint(payload, 0); // empty dictionary delta start
  writeQwpVarint(payload, 0); // empty dictionary delta count
  writeQwpVarint(payload, 0); // table name
  writeQwpVarint(payload, values.length); // rows
  writeQwpVarint(payload, 1); // columns
  writeString(payload, name);
  payload.writeUint8(type);
  const nulls = new Uint8Array((values.length + 7) >> 3);
  values.forEach((value, row) => {
    if (value === null) nulls[row >> 3] |= 1 << (row & 7);
  });
  if (values.includes(null)) payload.writeUint8(1).writeBytes(nulls);
  else payload.writeUint8(0);
  // An offset per non-null value after the leading zero, then their bytes.
  payload.writeUint32(0);
  let offset = 0;
  for (const value of values) {
    if (value !== null) payload.writeUint32((offset += value.length));
  }
  for (const value of values) if (value !== null) payload.writeBytes(value);
  return encodeQwpFrame(
    payload.toUint8Array(),
    QWP_FLAG_DELTA_SYMBOL_DICTIONARY,
    1,
  );
}

function emptyResultBatch(
  requestId: bigint,
  batchSequence: number,
): Uint8Array {
  const payload = new QwpByteWriter();
  payload.writeUint8(QWP_EGRESS_MESSAGE.RESULT_BATCH).writeBigUint64(requestId);
  writeQwpVarint(payload, batchSequence);
  writeQwpVarint(payload, 0); // empty dictionary delta start
  writeQwpVarint(payload, 0); // empty dictionary delta count
  writeQwpVarint(payload, 0); // table name
  writeQwpVarint(payload, 0); // rows
  if (batchSequence === 0) writeQwpVarint(payload, 0); // initial schema
  return encodeQwpFrame(
    payload.toUint8Array(),
    QWP_FLAG_DELTA_SYMBOL_DICTIONARY,
    1,
  );
}

/** Writes the trailers a query-details flag adds to a terminal response. */
type TerminalTrailer = (writer: QwpByteWriter) => void;

function resultEnd(
  requestId = 0n,
  totalRows = 3n,
  // The sequence of the last RESULT_BATCH, not how many batches were sent, so
  // a one-batch response ends at zero. QuestDB numbers batches from zero and
  // sends that same number in RESULT_END.
  finalSequence = 0n,
  trailer?: TerminalTrailer,
): Uint8Array {
  const payload = new QwpByteWriter();
  payload.writeUint8(QWP_EGRESS_MESSAGE.RESULT_END).writeBigUint64(requestId);
  writeQwpVarint(payload, finalSequence);
  writeQwpVarint(payload, totalRows);
  trailer?.(payload);
  return encodeQwpFrame(payload.toUint8Array());
}

function execDone(
  requestId: bigint,
  rowsAffected = 1n,
  trailer?: TerminalTrailer,
): Uint8Array {
  const payload = new QwpByteWriter();
  payload.writeUint8(QWP_EGRESS_MESSAGE.EXEC_DONE).writeBigUint64(requestId);
  payload.writeUint8(2); // operation type
  writeQwpVarint(payload, rowsAffected);
  trailer?.(payload);
  return encodeQwpFrame(payload.toUint8Array());
}

/** The `designated_timestamp:i32` QWP_QUERY_FLAG_DESIGNATED_TIMESTAMP appends. */
function designatedTimestamp(index: number): TerminalTrailer {
  return (writer) => void writer.writeInt32(index);
}

/**
 * The `service_account` QWP_QUERY_FLAG_SERVICE_ACCOUNT appends: UTF-8 after
 * its length as a varint, "" for the user.
 */
function serviceAccountTrailer(name: string): TerminalTrailer {
  return (writer) => writeString(writer, name);
}

/** Appends `trailer` to a whole frame, and grows the payload length to match. */
function withTrailer(frame: Uint8Array, trailer: TerminalTrailer): Uint8Array {
  const writer = new QwpByteWriter();
  trailer(writer);
  const bytes = writer.toUint8Array();
  const grown = new Uint8Array(frame.length + bytes.length);
  grown.set(frame);
  grown.set(bytes, frame.length);
  new DataView(grown.buffer).setUint32(
    FRAME_PAYLOAD_LENGTH_OFFSET,
    grown.length - QWP_HEADER_SIZE,
    true,
  );
  return grown;
}

/** The statistics block QWP_QUERY_FLAG_STATS appends. */
function queryStats(
  [compile, execute, count, clientWait]: readonly [
    number,
    number,
    number,
    number,
  ],
  jitCompiled: boolean,
): TerminalTrailer {
  return (writer) => {
    for (const nanos of [compile, execute, count, clientWait]) {
      writeQwpVarint(writer, nanos);
    }
    writer.writeUint8(jitCompiled ? 0x01 : 0x00);
  };
}

function cacheReset(mask: number): Uint8Array {
  const payload = new QwpByteWriter();
  payload.writeUint8(QWP_EGRESS_MESSAGE.CACHE_RESET).writeUint8(mask);
  return encodeQwpFrame(payload.toUint8Array());
}

/** A one-row RESULT_BATCH of a single DECIMAL column carrying `scale`. */
function decimalBatch(type: number, scale: number, words: number): Uint8Array {
  const payload = new QwpByteWriter();
  payload.writeUint8(QWP_EGRESS_MESSAGE.RESULT_BATCH).writeBigUint64(0n);
  writeQwpVarint(payload, 0); // batch sequence
  writeQwpVarint(payload, 0); // empty delta dictionary start
  writeQwpVarint(payload, 0); // empty delta dictionary count
  writeQwpVarint(payload, 0); // table name
  writeQwpVarint(payload, 1); // rows
  writeQwpVarint(payload, 1); // columns
  writeString(payload, "d");
  payload.writeUint8(type);
  payload.writeUint8(0); // no nulls
  payload.writeUint8(scale); // scale byte, unvalidated on the wire
  for (let word = 0; word < words; word++) payload.writeBigInt64(0n);
  return encodeQwpFrame(
    payload.toUint8Array(),
    QWP_FLAG_DELTA_SYMBOL_DICTIONARY,
    1,
  );
}

function compressedIntResultBatch(requestId = 0n): Uint8Array {
  const payload = new QwpByteWriter();
  payload.writeUint8(QWP_EGRESS_MESSAGE.RESULT_BATCH).writeBigUint64(requestId);
  writeQwpVarint(payload, 0);
  payload.writeBytes(COMPRESSED_INT_RESULT_BODY);
  return encodeQwpFrame(
    payload.toUint8Array(),
    QWP_FLAG_DELTA_SYMBOL_DICTIONARY | QWP_FLAG_ZSTD,
    1,
  );
}

function compressedLargeDeltaResultBatch(requestId = 0n): Uint8Array {
  const payload = new QwpByteWriter();
  payload.writeUint8(QWP_EGRESS_MESSAGE.RESULT_BATCH).writeBigUint64(requestId);
  writeQwpVarint(payload, 0);
  payload.writeBytes(COMPRESSED_LARGE_DELTA_RESULT_BODY);
  return encodeQwpFrame(
    payload.toUint8Array(),
    QWP_FLAG_DELTA_SYMBOL_DICTIONARY | QWP_FLAG_ZSTD,
    1,
  );
}

/**
 * A Zstd frame of RAW and RLE blocks. RLE is what detaches a declared grid
 * from the bytes on the wire: one byte encodes a whole run, so an all-NULL
 * bitmap of any size compresses to almost nothing.
 */
function rleZstdFrame(
  blocks: readonly (
    | { raw: number[] }
    | { rle: [byte: number, size: number] }
  )[],
  contentSize: number,
): Uint8Array {
  // Magic, then a single-segment descriptor with an 8-byte content size.
  const out = [0x28, 0xb5, 0x2f, 0xfd, 0xe0];
  let size = BigInt(contentSize);
  for (let index = 0; index < 8; index++) {
    out.push(Number(size & 0xffn));
    size >>= 8n;
  }
  blocks.forEach((block, index) => {
    const last = index === blocks.length - 1 ? 1 : 0;
    const [kind, length] =
      "raw" in block ? [0, block.raw.length] : [1, block.rle[1]];
    const header = last | (kind << 1) | (length << 3);
    out.push(header & 0xff, (header >>> 8) & 0xff, (header >>> 16) & 0xff);
    out.push(...("raw" in block ? block.raw : [block.rle[0]]));
  });
  return Uint8Array.from(out);
}

/** A compressed RESULT_BATCH declaring an all-NULL grid of the given shape. */
function compressedAllNullBatch(
  rows: number,
  columns: number,
  requestId = 1n,
): Uint8Array {
  const schema = new QwpByteWriter();
  writeQwpVarint(schema, 0); // table name
  writeQwpVarint(schema, rows);
  writeQwpVarint(schema, columns);
  for (let index = 0; index < columns; index++) {
    writeString(schema, `c${index}`);
    schema.writeUint8(QWP_COLUMN_TYPE.BOOLEAN);
  }
  const schemaBytes = Array.from(schema.toUint8Array());
  const bitmapBytes = Math.ceil(rows / 8);
  const blocks: ({ raw: number[] } | { rle: [number, number] })[] = [
    { raw: schemaBytes },
  ];
  for (let index = 0; index < columns; index++) {
    blocks.push({ raw: [1] }); // null flag
    blocks.push({ rle: [0xff, bitmapBytes] }); // every row NULL
  }
  const body = rleZstdFrame(
    blocks,
    schemaBytes.length + columns * (1 + bitmapBytes),
  );
  const payload = new QwpByteWriter();
  payload.writeUint8(QWP_EGRESS_MESSAGE.RESULT_BATCH).writeBigUint64(requestId);
  writeQwpVarint(payload, 0);
  payload.writeBytes(body);
  return encodeQwpFrame(payload.toUint8Array(), QWP_FLAG_ZSTD, 1);
}

/**
 * A compressed RESULT_BATCH declaring `count` zero-length delta dictionary
 * entries. Each costs one decompressed byte, so Zstd RLE packs millions of
 * them into a few hundred wire bytes -- the delta-dictionary analogue of the
 * all-NULL grid flood above.
 */
function deltaDictionaryFloodBatch(count: number): Uint8Array {
  const header = new QwpByteWriter();
  writeQwpVarint(header, 0); // delta dictionary start
  writeQwpVarint(header, count); // delta dictionary count
  const headerBytes = Array.from(header.toUint8Array());

  const grid = new QwpByteWriter();
  writeQwpVarint(grid, 0); // table name
  writeQwpVarint(grid, 0); // rows
  writeQwpVarint(grid, 0); // columns -- an empty, in-cap grid
  const gridBytes = Array.from(grid.toUint8Array());

  const ZSTD_BLOCK_MAX = 131072;
  const blocks: ({ raw: number[] } | { rle: [number, number] })[] = [
    { raw: headerBytes },
  ];
  for (let remaining = count; remaining > 0; ) {
    const run = Math.min(remaining, ZSTD_BLOCK_MAX);
    blocks.push({ rle: [0x00, run] }); // `run` zero-length symbol entries
    remaining -= run;
  }
  blocks.push({ raw: gridBytes });

  const body = rleZstdFrame(
    blocks,
    headerBytes.length + count + gridBytes.length,
  );
  const payload = new QwpByteWriter();
  payload.writeUint8(QWP_EGRESS_MESSAGE.RESULT_BATCH).writeBigUint64(1n);
  writeQwpVarint(payload, 0); // batch sequence
  payload.writeBytes(body);
  return encodeQwpFrame(
    payload.toUint8Array(),
    QWP_FLAG_DELTA_SYMBOL_DICTIONARY | QWP_FLAG_ZSTD,
    1,
  );
}

// RFC 8878 3.1.1.3.2.1.1: the extra bits each literals length code and match
// length code reads. Each code's baseline is the previous code's plus the span
// of the previous code's extra bits.
const ZSTD_LITERALS_LENGTH_BITS: readonly number[] = [
  ...new Array<number>(16).fill(0),
  ...[1, 1, 1, 1, 2, 2, 3, 3, 4, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16],
];
const ZSTD_MATCH_LENGTH_BITS: readonly number[] = [
  ...new Array<number>(32).fill(0),
  ...[1, 1, 1, 1, 2, 2, 3, 3, 4, 4, 5, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16],
];

function zstdBaselines(bits: readonly number[], first: number): number[] {
  let baseline = first;
  return bits.map((count) => {
    const current = baseline;
    baseline += 1 << count;
    return current;
  });
}

/** One Zstd sequence: literals, then a match. */
interface ZstdSequence {
  readonly literals:
    | { raw: number[] }
    | { rle: [byte: number, length: number] };
  /** 1-3 select a repeat offset; anything larger is the distance plus 3. */
  readonly offsetValue: number;
  readonly matchLength: number;
}

/**
 * A Zstd frame whose sequences use every literals length code (0-35) and every
 * match length code (0-52), each with alternating extra bits set, and whose
 * first three copy from the initial repeat offsets 1, 4 and 8. Each sequence
 * is a compressed block of its own with all three code tables in RLE mode, so
 * its bit stream holds nothing but those extra bits. The content comes from
 * executing the sequences here, independently of any decoder.
 */
function zstdLengthCodeSweep(): { frame: Uint8Array; content: Uint8Array } {
  const literalsBaselines = zstdBaselines(ZSTD_LITERALS_LENGTH_BITS, 0);
  const matchBaselines = zstdBaselines(ZSTD_MATCH_LENGTH_BITS, 3);
  const extraBits = (count: number) => 0x5555 & ((1 << count) - 1);
  const sequences: ZstdSequence[] = [
    // Nine distinct literals each, so a copy from 1, 4 or 8 bytes back -- or
    // from any other distance -- reads different bytes.
    ...[0xa0, 0xb0, 0xc0].map(
      (first, index): ZstdSequence => ({
        literals: { raw: Array.from({ length: 9 }, (_, byte) => first + byte) },
        offsetValue: index + 1,
        matchLength: 3,
      }),
    ),
    ...ZSTD_MATCH_LENGTH_BITS.map((matchBits, matchCode): ZstdSequence => {
      const literalsCode = matchCode % ZSTD_LITERALS_LENGTH_BITS.length;
      const literalsBits = ZSTD_LITERALS_LENGTH_BITS[literalsCode];
      return {
        literals: {
          rle: [
            matchCode + 1,
            literalsBaselines[literalsCode] + extraBits(literalsBits),
          ],
        },
        offsetValue: 4 + (matchCode % 30),
        matchLength: matchBaselines[matchCode] + extraBits(matchBits),
      };
    }),
  ];

  const content: number[] = [];
  const repeatOffsets = [1, 4, 8];
  const blocks: number[] = [];
  sequences.forEach(({ literals, offsetValue, matchLength }, index) => {
    const literalBytes =
      "raw" in literals
        ? literals.raw
        : new Array<number>(literals.rle[1]).fill(literals.rle[0]);
    for (const byte of literalBytes) content.push(byte);
    // After literals, offset values 1-3 take that repeat offset and move it to
    // the front (RFC 8878 3.1.1.5). Every sequence here that uses one has
    // literals; without them the values would mean something else.
    const distance =
      offsetValue > 3
        ? offsetValue - 3
        : repeatOffsets.splice(offsetValue - 1, 1)[0];
    repeatOffsets.unshift(distance);
    repeatOffsets.length = 3;
    for (let byte = 0; byte < matchLength; byte++) {
      content.push(content[content.length - distance]);
    }

    const literalsLength = literalBytes.length;
    const literalsCode = literalsBaselines.findLastIndex(
      (baseline) => baseline <= literalsLength,
    );
    const matchCode = matchBaselines.findLastIndex(
      (baseline) => baseline <= matchLength,
    );
    const offsetCode = 31 - Math.clz32(offsetValue);
    const block = [
      // Literals section: Raw (0) or RLE (1), Size_Format 3 (a 20-bit size).
      ("raw" in literals ? 0 : 1) | (3 << 2) | ((literalsLength & 0xf) << 4),
      (literalsLength >>> 4) & 0xff,
      literalsLength >>> 12,
      ...("raw" in literals ? literals.raw : [literals.rle[0]]),
      // Sequences section: one sequence, RLE mode for the literals length,
      // offset and match length codes, then each one's only symbol.
      1,
      0b01010100,
      literalsCode,
      offsetCode,
      matchCode,
    ];
    // Its bit stream is read backwards from the closing 1 bit: the offset's
    // extra bits, the match length's, then the literals length's.
    const bits: number[] = [];
    const put = (value: number, count: number) => {
      for (let bit = 0; bit < count; bit++) bits.push((value >>> bit) & 1);
    };
    put(
      literalsLength - literalsBaselines[literalsCode],
      ZSTD_LITERALS_LENGTH_BITS[literalsCode],
    );
    put(
      matchLength - matchBaselines[matchCode],
      ZSTD_MATCH_LENGTH_BITS[matchCode],
    );
    put(offsetValue - (1 << offsetCode), offsetCode);
    bits.push(1);
    for (let bit = 0; bit < bits.length; bit += 8) {
      block.push(
        bits
          .slice(bit, bit + 8)
          .reduce((byte, value, shift) => byte | (value << shift), 0),
      );
    }
    // Block header: Last_Block, Block_Type 2 (compressed), Block_Size.
    const header =
      (index === sequences.length - 1 ? 1 : 0) | (2 << 1) | (block.length << 3);
    blocks.push(header & 0xff, (header >>> 8) & 0xff, header >>> 16, ...block);
  });

  const size = content.length;
  return {
    frame: Uint8Array.from([
      ...[0x28, 0xb5, 0x2f, 0xfd], // magic
      0xa0, // single segment, 4-byte content size
      ...[size & 0xff, (size >>> 8) & 0xff, (size >>> 16) & 0xff, size >>> 24],
      ...blocks,
    ]),
    content: Uint8Array.from(content),
  };
}

interface IntegerArray {
  [index: number]: number;
  readonly length: number;
  readonly buffer: ArrayBufferLike;
  readonly byteOffset: number;
  readonly byteLength: number;
}

interface IntegerArrayConstructor {
  readonly BYTES_PER_ELEMENT: number;
  new (length: number): IntegerArray;
  new (
    buffer: ArrayBufferLike,
    byteOffset?: number,
    length?: number,
  ): IntegerArray;
}

/**
 * Stands in for a multi-byte integer typed array, storing every element with
 * its bytes reversed: the layout a host of the opposite byte order uses.
 * Indexing reads and writes the same values as before, so only code that views
 * the same memory at another width can tell -- the code that breaks on such a
 * host.
 */
function withReversedBytes(Native: IntegerArrayConstructor) {
  const width = Native.BYTES_PER_ELEMENT;
  const scratch = new Native(1);
  const scratchBytes = new Uint8Array(scratch.buffer);
  const elementIndex = (key: string | symbol) =>
    typeof key === "string" && /^(?:0|[1-9]\d*)$/.test(key) ? Number(key) : -1;
  return function (
    source: number | ArrayLike<number> | ArrayBufferLike,
    byteOffset?: number,
    length?: number,
  ) {
    const values =
      typeof source === "object" && !(source instanceof ArrayBuffer)
        ? (source as ArrayLike<number>)
        : undefined;
    const array =
      typeof source === "number"
        ? new Native(source)
        : values
          ? new Native(values.length)
          : new Native(source as ArrayBufferLike, byteOffset, length);
    const bytes = new Uint8Array(
      array.buffer,
      array.byteOffset,
      array.byteLength,
    );
    const read = (index: number) => {
      for (let byte = 0; byte < width; byte++) {
        scratchBytes[byte] = bytes[(index + 1) * width - 1 - byte];
      }
      return scratch[0];
    };
    const write = (index: number, value: number) => {
      scratch[0] = value;
      for (let byte = 0; byte < width; byte++) {
        bytes[(index + 1) * width - 1 - byte] = scratchBytes[byte];
      }
    };
    if (values) {
      for (let index = 0; index < values.length; index++) {
        write(index, values[index]);
      }
    }
    return new Proxy(array, {
      get: (target, key) => {
        const index = elementIndex(key);
        if (index < 0) return Reflect.get(target, key);
        return index < target.length ? read(index) : undefined;
      },
      set: (target, key, value: number) => {
        const index = elementIndex(key);
        if (index < 0) return Reflect.set(target, key, value);
        if (index < target.length) write(index, value);
        return true;
      },
    });
  };
}

/**
 * The installed fzstd, with patches/fzstd@0.1.1.patch applied: the copy both
 * client packages inline through client-core.
 */
const FZSTD_PACKAGE = dirname(
  dirname(
    createRequire(
      new URL("../../packages/client-core/package.json", import.meta.url),
    ).resolve("fzstd"),
  ),
);

/**
 * Evaluates one of fzstd's builds with its multi-byte typed arrays in the
 * byte order this host does not use.
 */
function fzstdWithReversedByteOrder(
  build: string,
): (frame: Uint8Array, output: Uint8Array) => Uint8Array {
  const source = readFileSync(join(FZSTD_PACKAGE, build), "utf8")
    // The ESM build's exports, as plain declarations.
    .replace(/^export \{[^}]*\};$/m, "")
    .replace(/^export /gm, "");
  return runInNewContext(
    `(function (exports) {\n${source}\nreturn decompress;\n})({})`,
    {
      ArrayBuffer,
      Uint8Array,
      Int16Array: withReversedBytes(Int16Array),
      Uint16Array: withReversedBytes(Uint16Array),
      Int32Array: withReversedBytes(Int32Array),
      Uint32Array: withReversedBytes(Uint32Array),
    },
  );
}

function scalarResultBatch(): Uint8Array {
  const payload = new QwpByteWriter();
  payload.writeUint8(QWP_EGRESS_MESSAGE.RESULT_BATCH).writeBigUint64(0n);
  writeQwpVarint(payload, 0); // batch sequence
  writeQwpVarint(payload, 0); // empty delta start
  writeQwpVarint(payload, 0); // empty delta count
  writeQwpVarint(payload, 0); // table name
  writeQwpVarint(payload, 1); // rows
  const schema = [
    ["bool", QWP_COLUMN_TYPE.BOOLEAN],
    ["byte", QWP_COLUMN_TYPE.BYTE],
    ["short", QWP_COLUMN_TYPE.SHORT],
    ["char", QWP_COLUMN_TYPE.CHAR],
    ["long", QWP_COLUMN_TYPE.LONG],
    ["float", QWP_COLUMN_TYPE.FLOAT],
    ["double", QWP_COLUMN_TYPE.DOUBLE],
    ["date", QWP_COLUMN_TYPE.DATE],
    ["uuid", QWP_COLUMN_TYPE.UUID],
    ["long256", QWP_COLUMN_TYPE.LONG256],
    ["geohash", QWP_COLUMN_TYPE.GEOHASH],
    ["nanos", QWP_COLUMN_TYPE.TIMESTAMP_NANOS],
    ["doubles", QWP_COLUMN_TYPE.DOUBLE_ARRAY],
    ["longs", QWP_COLUMN_TYPE.LONG_ARRAY],
    ["dec64", QWP_COLUMN_TYPE.DECIMAL64],
    ["dec128", QWP_COLUMN_TYPE.DECIMAL128],
    ["dec256", QWP_COLUMN_TYPE.DECIMAL256],
    ["binary", QWP_COLUMN_TYPE.BINARY],
    ["ipv4", QWP_COLUMN_TYPE.IPV4],
  ] as const;
  writeQwpVarint(payload, schema.length);
  for (const [name, type] of schema) {
    writeString(payload, name);
    payload.writeUint8(type);
  }

  payload.writeUint8(0).writeUint8(1); // BOOLEAN
  payload.writeUint8(0).writeInt8(-2);
  payload.writeUint8(0).writeInt16(-3);
  payload.writeUint8(0).writeUint16("Q".charCodeAt(0));
  payload.writeUint8(0).writeBigInt64(-4n);
  payload.writeUint8(0).writeFloat32(1.5);
  payload.writeUint8(0).writeFloat64(-2.5);
  payload.writeUint8(0).writeUint8(0).writeBigInt64(123n); // DATE raw
  payload.writeUint8(0).writeBigUint64(1n).writeBigUint64(2n);
  payload
    .writeUint8(0)
    .writeBigInt64(1n)
    .writeBigInt64(2n)
    .writeBigInt64(3n)
    .writeBigInt64(4n);
  payload.writeUint8(0);
  writeQwpVarint(payload, 5);
  // Supported server casts may leave storage padding set; only five bits are
  // semantic and every decoded GEOHASH path must return the canonical value.
  payload.writeUint8(0b11110101);
  payload.writeUint8(0).writeUint8(0).writeBigInt64(456n); // NANOS raw
  payload
    .writeUint8(0)
    .writeUint8(2)
    .writeInt32(1)
    .writeInt32(2)
    .writeFloat64(1.25)
    .writeFloat64(2.5);
  payload
    .writeUint8(0)
    .writeUint8(1)
    .writeInt32(2)
    .writeBigInt64(10n)
    .writeBigInt64(20n);
  payload.writeUint8(0).writeUint8(2).writeBigInt64(1234n);
  payload.writeUint8(0).writeUint8(3).writeBigInt64(123456n).writeBigInt64(0n);
  payload
    .writeUint8(0)
    .writeUint8(4)
    .writeBigInt64(987654n)
    .writeBigInt64(0n)
    .writeBigInt64(0n)
    .writeBigInt64(0n);
  payload.writeUint8(0).writeUint32(0).writeUint32(3);
  payload.writeBytes(Uint8Array.of(1, 2, 3));
  payload.writeUint8(0).writeInt32(-1);

  return encodeQwpFrame(payload.toUint8Array(), RESULT_FLAGS, 1);
}

function queryError(
  requestId: bigint,
  /** Its text, or the bytes of one that is not valid UTF-8. */
  message: string | Uint8Array,
  status: number = QWP_STATUS.PARSE_ERROR,
  /** The position trailer of QWP_QUERY_FLAG_ERROR_POSITION, when sent. */
  position?: number,
  /** The trailer of QWP_QUERY_FLAG_SERVICE_ACCOUNT, when sent. */
  serviceAccount?: string,
): Uint8Array {
  const bytes =
    typeof message === "string" ? new TextEncoder().encode(message) : message;
  const payload = new QwpByteWriter();
  payload
    .writeUint8(QWP_EGRESS_MESSAGE.QUERY_ERROR)
    .writeBigUint64(requestId)
    .writeUint8(status)
    .writeUint16(bytes.length)
    .writeBytes(bytes);
  if (position !== undefined) payload.writeInt32(position);
  if (serviceAccount !== undefined) writeString(payload, serviceAccount);
  return encodeQwpFrame(payload.toUint8Array());
}

class FakeConnection implements QwpBinaryConnection {
  readonly handshake = { qwpVersion: 1 };
  private readonly incoming = new QwpAsyncQueue<Uint8Array>();
  private readonly resolveClosed: (info: QwpConnectionCloseInfo) => void;
  readonly messages = this.incoming;
  readonly sent: Uint8Array[] = [];
  readonly closeCalls: { code: number; reason: string }[] = [];
  readonly closed: Promise<QwpConnectionCloseInfo>;
  onSend?: (payload: Uint8Array) => Promise<void>;
  onClose?: () => void;

  constructor() {
    let resolve!: (info: QwpConnectionCloseInfo) => void;
    this.closed = new Promise((res) => {
      resolve = res;
    });
    this.resolveClosed = resolve;
  }

  send(payload: Uint8Array): Promise<void> {
    this.sent.push(payload.slice());
    return this.onSend?.(payload) ?? Promise.resolve();
  }

  close(code = 1000, reason = ""): Promise<void> {
    this.closeCalls.push({ code, reason });
    this.onClose?.();
    this.incoming.end();
    this.resolveClosed({ code, reason, wasClean: true });
    return Promise.resolve();
  }

  receive(payload: Uint8Array): void {
    this.incoming.push(payload);
  }
}

/** The version byte of the QWP header, after the four-byte magic. */
const FRAME_VERSION_OFFSET = 4;
/** The payload length of the QWP header, a uint32 after the table count. */
const FRAME_PAYLOAD_LENGTH_OFFSET = 8;

/**
 * A connection to a server that negotiated QWP `version`: every frame it
 * receives carries that version, SERVER_INFO included, as every frame of
 * such a server does.
 */
class VersionedFakeConnection extends FakeConnection {
  /**
   * The account a server reports for a session that names its account with
   * every query, as it does on a version 3 connection with QUERY_FLAGS: each
   * RESULT_END, EXEC_DONE and QUERY_ERROR received then ends with it, as the
   * account the connection runs as after the query. Undefined, the default,
   * receives the frames as built.
   */
  serviceAccountReport?: string;

  constructor(private readonly version: number) {
    super();
  }

  override receive(payload: Uint8Array): void {
    const kind = payload[QWP_HEADER_SIZE];
    const isTerminal =
      kind === QWP_EGRESS_MESSAGE.RESULT_END ||
      kind === QWP_EGRESS_MESSAGE.EXEC_DONE ||
      kind === QWP_EGRESS_MESSAGE.QUERY_ERROR;
    this.receiveAsIs(
      isTerminal && this.serviceAccountReport !== undefined
        ? withTrailer(payload, serviceAccountTrailer(this.serviceAccountReport))
        : payload,
    );
  }

  /**
   * Receives the frame without the service account the server would report:
   * the baseline QUERY_ERROR of a request the server did not read, or a frame
   * a test breaks on purpose.
   */
  receiveAsIs(payload: Uint8Array): void {
    const frame = payload.slice();
    frame[FRAME_VERSION_OFFSET] = this.version;
    super.receive(frame);
  }
}

const sentKinds = (connection: FakeConnection): number[] =>
  connection.sent.map((payload) => payload[0]);

/** The byte count each CREDIT frame the connection sent grants, in order. */
function creditsSent(connection: FakeConnection): bigint[] {
  return connection.sent
    .filter((payload) => payload[0] === QWP_EGRESS_MESSAGE.CREDIT)
    .map((payload) => {
      const reader = new QwpByteReader(payload);
      reader.readUint8();
      reader.readBigUint64();
      return readQwpVarint(reader);
    });
}

/**
 * Models the terminal reply of a flow-controlled stream already parked on
 * exhausted credit: after CANCEL, the next CREDIT resumes it and triggers the
 * reply. Callers arrange the exhausted window; this helper does not track it.
 */
function answerCancelOnCredit(connection: FakeConnection): void {
  const cancelled = new Set<bigint>();
  connection.onSend = async (payload) => {
    const reader = new QwpByteReader(payload);
    const kind = reader.readUint8();
    const requestId = reader.readBigUint64();
    if (kind === QWP_EGRESS_MESSAGE.CANCEL) {
      cancelled.add(requestId);
    } else if (
      kind === QWP_EGRESS_MESSAGE.CREDIT &&
      cancelled.delete(requestId)
    ) {
      connection.receive(
        queryError(requestId, "cancelled by client", QWP_STATUS.CANCELLED),
      );
    }
  };
}

/** Deterministic xorshift32 values in [0, 1). */
function xorshift32(seed: number): () => number {
  let state = seed;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x100000000;
  };
}

/**
 * Gorilla decoding as specified, written for clarity rather than speed: one
 * bit at a time, with the delta and timestamp as BigInts wrapped to int64.
 * `stream` starts with the two raw timestamps. Returns the values and the
 * number of bytes the encoded column occupies.
 */
function referenceGorillaDecode(
  stream: Uint8Array,
  count: number,
): { values: bigint[]; byteLength: number } {
  const view = new DataView(stream.buffer, stream.byteOffset, stream.length);
  const values = [view.getBigInt64(0, true), view.getBigInt64(8, true)];
  let position = 128;
  const readBit = (): number => {
    if (position >= stream.length * 8) {
      throw new QwpProtocolError("truncated QWP Gorilla bitstream");
    }
    const bit = (stream[position >>> 3] >>> (position & 7)) & 1;
    position++;
    return bit;
  };
  let delta = BigInt.asIntN(64, values[1] - values[0]);
  for (let index = 2; index < count; index++) {
    let ones = 0;
    while (ones < 4 && readBit() === 1) ones++;
    if (ones > 0) {
      const width = [7, 9, 12, 32][ones - 1];
      let deltaOfDelta = 0n;
      for (let bit = 0; bit < width; bit++) {
        if (readBit() === 1) deltaOfDelta |= 1n << BigInt(bit);
      }
      delta = BigInt.asIntN(64, delta + BigInt.asIntN(width, deltaOfDelta));
    }
    values.push(BigInt.asIntN(64, values[index - 1] + delta));
  }
  return { values, byteLength: Math.ceil(position / 8) };
}

describe("QWP result batch decoder", () => {
  it("decodes nullable, variable-width, symbol, and Gorilla columns", () => {
    const message = decodeQwpEgressMessage(firstResultBatch());
    expect(message.kind).toBe("result-batch");
    if (message.kind !== "result-batch") throw new Error("unexpected message");

    const batch = new QwpResultBatchDecoder().decode(message);
    expect(batch.rowCount).toBe(3);
    expect(batch.columns.map((column) => column.name)).toEqual([
      "id",
      "name",
      "sym",
      "ts",
    ]);
    expect(batch.columns[0].values).toEqual([7, null, 9]);
    expect(batch.columns[1].values).toEqual(["a", "bb", ""]);
    expect(batch.columns[2].values).toEqual(["alpha", "beta", "alpha"]);
    expect(batch.columns[3].values).toEqual([100n, 200n, 300n]);
    expect([...batch.rows()]).toEqual([
      [7, "a", "alpha", 100n],
      [null, "bb", "beta", 200n],
      [9, "", "alpha", 300n],
    ]);
  });

  // RESULT_BATCH message type, request ID, and batch sequence.
  function resultBatchPrefix(): QwpByteWriter {
    const payload = new QwpByteWriter();
    payload.writeUint8(QWP_EGRESS_MESSAGE.RESULT_BATCH).writeBigUint64(0n);
    writeQwpVarint(payload, 0); // batch sequence
    return payload;
  }

  function resultBatchHeader(
    rows: number,
    schema: readonly (readonly [string, QwpColumnType])[],
  ): QwpByteWriter {
    const payload = resultBatchPrefix();
    writeQwpVarint(payload, 0); // table name
    writeQwpVarint(payload, rows);
    writeQwpVarint(payload, schema.length);
    for (const [name, type] of schema) {
      writeString(payload, name);
      payload.writeUint8(type);
    }
    return payload;
  }

  it("decodes values in wire order across nulls and arrays", () => {
    const payload = resultBatchHeader(4, [
      ["bool", QWP_COLUMN_TYPE.BOOLEAN],
      ["ts", QWP_COLUMN_TYPE.TIMESTAMP],
      ["array", QWP_COLUMN_TYPE.LONG_ARRAY],
      ["sym", QWP_COLUMN_TYPE.SYMBOL],
    ]);

    payload.writeUint8(0).writeUint8(0b1010); // bit-packed booleans
    payload.writeUint8(1).writeUint8(0b0010); // timestamp row 1 is null
    payload.writeBigInt64(100n).writeBigInt64(200n).writeBigInt64(300n);
    payload.writeUint8(0); // no array nulls
    for (const values of [[1n, 2n], [], [3n], [4n, 5n, 6n]]) {
      payload.writeUint8(1).writeInt32(values.length);
      for (const value of values) payload.writeBigInt64(value);
    }
    payload.writeUint8(0); // no SYMBOL nulls; local dictionary follows
    writeQwpVarint(payload, 2);
    writeString(payload, "alpha");
    writeString(payload, "beta");
    for (const id of [1, 0, 1, 0]) writeQwpVarint(payload, id);

    const message = decodeQwpEgressMessage(
      encodeQwpFrame(payload.toUint8Array(), 0, 1),
    );
    if (message.kind !== "result-batch") throw new Error("unexpected message");
    const batch = new QwpResultBatchDecoder().decode(message);
    expect(batch.columns.map((column) => column.values)).toEqual([
      [false, true, false, true],
      [100n, null, 200n, 300n],
      [
        { dimensions: [2], values: [1n, 2n] },
        { dimensions: [0], values: [] },
        { dimensions: [1], values: [3n] },
        { dimensions: [3], values: [4n, 5n, 6n] },
      ],
      ["beta", "alpha", "beta", "alpha"],
    ]);
  });

  // Fixed-width columns decode straight from a DataView in decode(), with a
  // separate array per value type; null-free numeric columns also take
  // dedicated fill paths in materialize(). Distinct per-row values catch any
  // reordering, and the nullable DOUBLE covers the null-expansion path.
  const fixedWidthColumns = [
    ["byte", QWP_COLUMN_TYPE.BYTE, "byte value", [-1, 2, 3]],
    ["short", QWP_COLUMN_TYPE.SHORT, "short value", [-300, 400, 500]],
    ["char", QWP_COLUMN_TYPE.CHAR, "char value", ["x", "é", "Z"]],
    ["int", QWP_COLUMN_TYPE.INT, "int value", [7, -8, 9]],
    [
      "ipv4",
      QWP_COLUMN_TYPE.IPV4,
      "int value",
      [0x0a000001, 0x0a000002, 0x0a000003],
    ],
    ["float", QWP_COLUMN_TYPE.FLOAT, "float value", [1.5, -2.25, 3.75]],
    ["double", QWP_COLUMN_TYPE.DOUBLE, "double value", [0.1, -0.2, 0.3]],
    ["long", QWP_COLUMN_TYPE.LONG, "long value", [-(2n ** 63n), 0n, 2n ** 62n]],
    ["ts", QWP_COLUMN_TYPE.TIMESTAMP, "timestamp value", [100n, 300n, 200n]],
  ] as const;

  function writeFixedWidthValue(
    payload: QwpByteWriter,
    type: QwpColumnType,
    value: number | bigint | string,
  ): void {
    switch (type) {
      case QWP_COLUMN_TYPE.BYTE:
        payload.writeInt8(value as number);
        break;
      case QWP_COLUMN_TYPE.SHORT:
        payload.writeInt16(value as number);
        break;
      case QWP_COLUMN_TYPE.CHAR:
        payload.writeUint16((value as string).charCodeAt(0));
        break;
      case QWP_COLUMN_TYPE.FLOAT:
        payload.writeFloat32(value as number);
        break;
      case QWP_COLUMN_TYPE.DOUBLE:
        payload.writeFloat64(value as number);
        break;
      case QWP_COLUMN_TYPE.LONG:
      case QWP_COLUMN_TYPE.TIMESTAMP:
        payload.writeBigInt64(value as bigint);
        break;
      default:
        payload.writeInt32(value as number);
    }
  }

  it("keeps fixed-width columns in row order through decode, rows, and materialize", () => {
    const payload = resultBatchHeader(3, [
      ...fixedWidthColumns.map(([name, type]) => [name, type] as const),
      ["nullable", QWP_COLUMN_TYPE.DOUBLE] as const,
    ]);
    for (const [, type, , values] of fixedWidthColumns) {
      payload.writeUint8(0); // no nulls
      for (const value of values) writeFixedWidthValue(payload, type, value);
    }
    payload.writeUint8(1).writeUint8(0b010); // nullable DOUBLE, row 1 null
    payload.writeFloat64(4.5).writeFloat64(-5.5);

    const expected = [
      ...fixedWidthColumns.map(([, , , values]) => [...values]),
      [4.5, null, -5.5],
    ];
    const expectedRows = [0, 1, 2].map((row) =>
      expected.map((values) => values[row]),
    );
    const frame = encodeQwpFrame(payload.toUint8Array(), 0, 1);
    const decoded = decodeQwpEgressMessage(frame);
    if (decoded.kind !== "result-batch") throw new Error("unexpected message");
    const batch = new QwpResultBatchDecoder().decode(decoded);
    expect(batch.columns.map((column) => column.values)).toEqual(expected);
    expect([...batch.rows()]).toEqual(expectedRows);

    const viewed = decodeQwpEgressMessage(frame);
    if (viewed.kind !== "result-batch") throw new Error("unexpected message");
    const view = new QwpResultBatchDecoder().decodeView(viewed);
    const retained = view.materialize();
    view.release();
    expect(retained.columns.map((column) => column.values)).toEqual(expected);
    expect([...retained.rows()]).toEqual(expectedRows);
  });

  it("names the column type when a fixed-width column is truncated", () => {
    for (const [name, type, label, values] of fixedWidthColumns) {
      const payload = resultBatchHeader(3, [[name, type]]);
      payload.writeUint8(0); // no nulls, but only two of three values follow
      for (const value of values.slice(0, 2)) {
        writeFixedWidthValue(payload, type, value);
      }
      const message = decodeQwpEgressMessage(
        encodeQwpFrame(payload.toUint8Array(), 0, 1),
      );
      if (message.kind !== "result-batch") {
        throw new Error("unexpected message");
      }
      const decode = () => new QwpResultBatchDecoder().decode(message);
      expect(decode).toThrow(QwpProtocolError);
      expect(decode).toThrow(`truncated QWP payload while reading ${label}`);
    }
  });

  it("keeps raw-fallback timestamps in row order in Gorilla-flagged batches", () => {
    // With the Gorilla flag set, a timestamp column still falls back to raw
    // int64 values (encoding 0) when a delta-of-delta leaves int32 range, as
    // these irregular nanosecond gaps do. The trailing INT column fails if the
    // raw values consume the wrong number of bytes.
    const timestamps = [
      1_700_000_000_000_000_000n,
      1_700_000_000_000_000_001n,
      1_700_000_005_000_000_000n,
      1_700_000_005_000_000_002n,
    ];
    const schema = [
      ["date", QWP_COLUMN_TYPE.DATE],
      ["ts", QWP_COLUMN_TYPE.TIMESTAMP],
      ["nanos", QWP_COLUMN_TYPE.TIMESTAMP_NANOS],
      ["nullable", QWP_COLUMN_TYPE.TIMESTAMP_NANOS],
      ["int", QWP_COLUMN_TYPE.INT],
    ] as const;
    const payload = resultBatchHeader(timestamps.length, schema);
    for (let column = 0; column < 3; column++) {
      payload.writeUint8(0).writeUint8(0); // no nulls, raw encoding
      for (const value of timestamps) payload.writeBigInt64(value);
    }
    // Rows 1 and 3 are null, so only two raw values follow.
    payload.writeUint8(1).writeUint8(0b1010).writeUint8(0);
    payload.writeBigInt64(timestamps[3]).writeBigInt64(timestamps[0]);
    payload.writeUint8(0);
    for (const value of [11, 22, 33, 44]) payload.writeInt32(value);

    const expected = [
      timestamps,
      timestamps,
      timestamps,
      [timestamps[3], null, timestamps[0], null],
      [11, 22, 33, 44],
    ];
    const expectedRows = timestamps.map((_, row) =>
      expected.map((values) => values[row]),
    );
    const frame = encodeQwpFrame(payload.toUint8Array(), QWP_FLAG_GORILLA, 1);
    const decoded = decodeQwpEgressMessage(frame);
    if (decoded.kind !== "result-batch") throw new Error("unexpected message");
    const batch = new QwpResultBatchDecoder().decode(decoded);
    expect(batch.columns.map((column) => column.values)).toEqual(expected);
    expect([...batch.rows()]).toEqual(expectedRows);

    const viewed = decodeQwpEgressMessage(frame);
    if (viewed.kind !== "result-batch") throw new Error("unexpected message");
    const view = new QwpResultBatchDecoder().decodeView(viewed);
    const retained = view.materialize();
    view.release();
    expect(retained.columns.map((column) => column.values)).toEqual(expected);

    // Three rows declared, two raw values present.
    const truncated = resultBatchHeader(3, [["ts", QWP_COLUMN_TYPE.TIMESTAMP]]);
    truncated.writeUint8(0).writeUint8(0);
    truncated.writeBigInt64(timestamps[0]).writeBigInt64(timestamps[1]);
    const message = decodeQwpEgressMessage(
      encodeQwpFrame(truncated.toUint8Array(), QWP_FLAG_GORILLA, 1),
    );
    if (message.kind !== "result-batch") throw new Error("unexpected message");
    const decode = () => new QwpResultBatchDecoder().decode(message);
    expect(decode).toThrow(QwpProtocolError);
    expect(decode).toThrow(
      "truncated QWP payload while reading timestamp value",
    );
  });

  // A Gorilla-flagged RESULT_BATCH whose column bodies `write` supplies.
  function gorillaFrame(
    rows: number,
    schema: readonly (readonly [string, QwpColumnType])[],
    write: (payload: QwpByteWriter) => void,
  ): Uint8Array {
    const payload = resultBatchHeader(rows, schema);
    write(payload);
    return encodeQwpFrame(payload.toUint8Array(), QWP_FLAG_GORILLA, 1);
  }

  // Column values from decode() and from decodeView().materialize(). Reusing
  // one decoder also reuses its retained Gorilla storage.
  function decodeBothWays(
    frame: Uint8Array,
    decoder = new QwpResultBatchDecoder(),
  ): { decoded: (readonly unknown[])[]; viewed: (readonly unknown[])[] } {
    const decodedMessage = decodeQwpEgressMessage(frame);
    const viewedMessage = decodeQwpEgressMessage(frame);
    if (
      decodedMessage.kind !== "result-batch" ||
      viewedMessage.kind !== "result-batch"
    ) {
      throw new Error("unexpected message");
    }
    decoder.resetQuerySchema();
    const decoded = decoder
      .decode(decodedMessage)
      .columns.map((column) => column.values);
    decoder.resetQuerySchema();
    const view = decoder.decodeView(viewedMessage);
    const viewed = view.materialize().columns.map((column) => column.values);
    view.release();
    return { decoded, viewed };
  }

  function expectDecodeErrors(frame: Uint8Array, error: string): void {
    const message = decodeQwpEgressMessage(frame);
    if (message.kind !== "result-batch") throw new Error("unexpected message");
    for (const decode of [
      () => new QwpResultBatchDecoder().decode(message),
      () => new QwpResultBatchDecoder().decodeView(message),
    ]) {
      expect(decode).toThrow(QwpProtocolError);
      expect(decode).toThrow(error);
    }
  }

  it("decodes every Gorilla code width, NULLs, and int64 edges in both decoders", () => {
    // Both edges of the 7-, 9-, 12-, and 32-bit delta-of-delta codes, then a
    // run of `0` codes longer than the decoder's 32-bit bit buffer.
    const deltaOfDeltas = [
      1,
      -1,
      63,
      -64,
      64,
      -65,
      255,
      -256,
      256,
      -257,
      2047,
      -2048,
      2048,
      -2049,
      2 ** 31 - 1,
      -(2 ** 31),
      ...new Array<number>(70).fill(0),
      5,
      -5,
      0,
    ];
    const series = (first: bigint, delta: bigint): bigint[] => {
      const values = [first, first + delta];
      for (const deltaOfDelta of deltaOfDeltas) {
        delta += BigInt(deltaOfDelta);
        values.push(values[values.length - 1] + delta);
      }
      return values;
    };
    // The same series, shifted to end at `last`.
    const seriesTo = (last: bigint, delta: bigint): bigint[] => {
      const values = series(0n, delta);
      const shift = last - values[values.length - 1];
      return values.map((value) => value + shift);
    };
    const columns = [
      [
        "micros",
        QWP_COLUMN_TYPE.TIMESTAMP,
        series(1_700_000_000_000_000n, 1_000n),
      ],
      // Beyond 2^53, where float64 arithmetic would lose precision.
      [
        "nanos",
        QWP_COLUMN_TYPE.TIMESTAMP_NANOS,
        series(1_700_000_000_000_000_000n, 1_000_000n),
      ],
      ["date", QWP_COLUMN_TYPE.DATE, series(1_700_000_000_000n, 1n)],
      // Carries across the low 32-bit word, across zero, and at both ends of
      // the int64 range: `min` starts at INT64_MIN and `max` ends at INT64_MAX.
      ["carry", QWP_COLUMN_TYPE.TIMESTAMP, series(2n ** 32n - 5_000n, 1_000n)],
      ["preEpoch", QWP_COLUMN_TYPE.TIMESTAMP, series(-5_000n, 1_000n)],
      ["min", QWP_COLUMN_TYPE.TIMESTAMP, series(-(2n ** 63n), 2n ** 32n)],
      ["max", QWP_COLUMN_TYPE.TIMESTAMP, seriesTo(2n ** 63n - 1n, 2n ** 32n)],
    ] as const;
    const rows = columns[0][2].length;
    // Gorilla encodes only the non-NULL values of a nullable column.
    const nulls = Array.from({ length: rows }, (_, row) => row % 3 === 1);
    const nonNull = series(1_700_000_000_000_000n, 1_000n).slice(
      0,
      nulls.filter((isNull) => !isNull).length,
    );
    const bitmap = new Uint8Array(Math.ceil(rows / 8));
    nulls.forEach((isNull, row) => {
      if (isNull) bitmap[row >>> 3] |= 1 << (row & 7);
    });
    const ints = Array.from({ length: rows }, (_, row) => row);
    const frame = gorillaFrame(
      rows,
      [
        ...columns.map(([name, type]) => [name, type] as const),
        ["nullable", QWP_COLUMN_TYPE.TIMESTAMP],
        // Lines up only if every Gorilla column consumed exactly its bytes.
        ["int", QWP_COLUMN_TYPE.INT],
      ],
      (payload) => {
        for (const [, , values] of columns) {
          payload.writeUint8(0).writeUint8(QWP_ENCODING_GORILLA);
          payload.writeBytes(encodeQwpGorilla(values));
        }
        payload.writeUint8(1).writeBytes(bitmap);
        payload.writeUint8(QWP_ENCODING_GORILLA);
        payload.writeBytes(encodeQwpGorilla(nonNull));
        payload.writeUint8(0);
        for (const value of ints) payload.writeInt32(value);
      },
    );
    let dense = 0;
    const expected = [
      ...columns.map(([, , values]) => values),
      nulls.map((isNull) => (isNull ? null : nonNull[dense++])),
      ints,
    ];
    // One Gorilla TIMESTAMP column of `values`.
    const timestampFrame = (values: readonly bigint[]): Uint8Array =>
      gorillaFrame(
        values.length,
        [["ts", QWP_COLUMN_TYPE.TIMESTAMP]],
        (payload) => {
          payload.writeUint8(0).writeUint8(QWP_ENCODING_GORILLA);
          payload.writeBytes(encodeQwpGorilla(values));
        },
      );

    // Three values first leave the smallest retained storage, so `frame` has
    // to grow it in both decoders.
    const decoder = new QwpResultBatchDecoder();
    const small = [1n, 2n, 4n];
    expect(decodeBothWays(timestampFrame(small), decoder)).toEqual({
      decoded: [small],
      viewed: [small],
    });
    expect(decodeBothWays(frame, decoder)).toEqual({
      decoded: expected,
      viewed: expected,
    });

    // Shorter columns through the same decoder, whose retained storage still
    // holds the previous batch. Ten constant-interval values take one bit
    // each after the first two: exactly one byte, with none to spare.
    for (const short of [
      [-3n, 7n, 7n, 2_000_000_000n],
      Array.from({ length: 10 }, (_, index) => 1_000n * BigInt(index)),
    ]) {
      expect(decodeBothWays(timestampFrame(short), decoder)).toEqual({
        decoded: [short],
        viewed: [short],
      });
    }
  });

  it("decodes arbitrary Gorilla streams exactly like a bit-at-a-time reference", () => {
    const next = xorshift32(0x9e3779b9);
    const edges = [0n, -1n, 2n ** 32n - 1n, 2n ** 63n - 1n, -(2n ** 63n)];
    const randomInt64 = (): bigint =>
      next() < 0.3
        ? edges[Math.floor(next() * edges.length)]
        : BigInt.asIntN(
            64,
            (BigInt(Math.floor(next() * 2 ** 32)) << 32n) |
              BigInt(Math.floor(next() * 2 ** 32)),
          );
    let decodedCount = 0;
    let truncatedCount = 0;
    for (let iteration = 0; iteration < 600; iteration++) {
      const count = 3 + Math.floor(next() * 200);
      const writer = new QwpByteWriter();
      writer.writeBigInt64(randomInt64()).writeBigInt64(randomInt64());
      // Mostly-zero bytes make long runs of `0` codes; dense ones make many
      // 32-bit codes, whose sums wrap modulo 2^64.
      const zeroBias = next();
      const bodyLength = 1 + Math.floor(next() * count * 2);
      for (let index = 0; index < bodyLength; index++) {
        writer.writeUint8(next() < zeroBias ? 0 : Math.floor(next() * 256));
      }
      const stream = writer.toUint8Array();
      let reference: ReturnType<typeof referenceGorillaDecode> | undefined;
      try {
        reference = referenceGorillaDecode(stream, count);
      } catch (error) {
        expect(error).toBeInstanceOf(QwpProtocolError);
      }

      if (reference === undefined) {
        // The stream ends the payload, so no later column can supply the
        // missing bits.
        truncatedCount++;
        expectDecodeErrors(
          gorillaFrame(
            count,
            [["ts", QWP_COLUMN_TYPE.TIMESTAMP]],
            (payload) => {
              payload.writeUint8(0).writeUint8(QWP_ENCODING_GORILLA);
              payload.writeBytes(stream);
            },
          ),
          "truncated QWP Gorilla bitstream",
        );
        continue;
      }
      decodedCount++;
      const { values, byteLength } = reference;
      const ints = Array.from({ length: count }, (_, row) => row);
      const frame = gorillaFrame(
        count,
        [
          ["ts", QWP_COLUMN_TYPE.TIMESTAMP],
          ["int", QWP_COLUMN_TYPE.INT],
        ],
        (payload) => {
          payload.writeUint8(0).writeUint8(QWP_ENCODING_GORILLA);
          payload.writeBytes(stream.subarray(0, byteLength));
          payload.writeUint8(0);
          for (const value of ints) payload.writeInt32(value);
        },
      );
      expect(decodeBothWays(frame)).toEqual({
        decoded: [values, ints],
        viewed: [values, ints],
      });
    }
    // Both outcomes must be exercised, or the comparison proves little.
    expect(decodedCount).toBeGreaterThan(400);
    expect(truncatedCount).toBeGreaterThan(80);
  });

  it("rejects malformed Gorilla timestamp columns in both decoders", () => {
    // Three 32-bit delta-of-delta codes: 108 bits in 14 bytes.
    const wide = encodeQwpGorilla([0n, 0n, 1_000_000n, 1_000_000n, 3_000_000n]);
    const header = wide.subarray(0, 16);
    const cases: [number, Uint8Array, string][] = [
      [5, Uint8Array.of(2, ...wide), "unknown timestamp encoding: 2"],
      [
        2,
        Uint8Array.of(1, ...encodeQwpGorilla([1n, 2n])),
        "Gorilla-encoded column has fewer than three values: 2",
      ],
      [
        5,
        Uint8Array.of(1, ...wide.subarray(0, 7)),
        "truncated QWP payload while reading first Gorilla timestamp",
      ],
      [
        5,
        Uint8Array.of(1, ...wide.subarray(0, 15)),
        "truncated QWP payload while reading second Gorilla timestamp",
      ],
      // Too few bits for one per value: rejected before decoding starts.
      [5, Uint8Array.of(1, ...header), "truncated QWP Gorilla bitstream"],
      [
        1_000,
        Uint8Array.of(1, ...header, 0, 0),
        "truncated QWP Gorilla bitstream",
      ],
      // Enough bits for that, but the last 32-bit code runs past the end.
      [
        5,
        Uint8Array.of(1, ...wide.subarray(0, wide.length - 1)),
        "truncated QWP Gorilla bitstream",
      ],
    ];
    for (const [rows, column, error] of cases) {
      expectDecodeErrors(
        gorillaFrame(rows, [["ts", QWP_COLUMN_TYPE.TIMESTAMP]], (payload) => {
          payload.writeUint8(0).writeBytes(column);
        }),
        error,
      );
    }
  });

  it("byte-swaps every decoded Gorilla word on a big-endian host in both decoders", async () => {
    // NATIVE_LITTLE_ENDIAN is fixed when result-batch.ts loads, and no CI host
    // is big-endian. Make its Uint16Array.of(1) probe see big-endian storage
    // and load a fresh copy: on a little-endian host, the swap that turns a
    // big-endian host's words into little-endian int64 bytes then shows up as
    // byte-reversed int32 halves in every decoded value. On a big-endian host
    // the probe sees the truth, so the values must decode unchanged.
    const NativeUint16Array = Uint16Array;
    class BigEndianUint16Array extends NativeUint16Array {
      static of(...items: number[]) {
        const array = new NativeUint16Array(items.length);
        const view = new DataView(array.buffer);
        items.forEach((item, index) => view.setUint16(index * 2, item, false));
        return array;
      }
    }
    const previous = Object.getOwnPropertyDescriptor(
      globalThis,
      "Uint16Array",
    )!;
    Object.defineProperty(globalThis, "Uint16Array", {
      ...previous,
      value: BigEndianUint16Array,
    });
    let bigEndian:
      | typeof import("../../packages/client-core/src/_qwp/_core/result-batch")
      | undefined;
    try {
      vi.resetModules();
      bigEndian = await import(
        "../../packages/client-core/src/_qwp/_core/result-batch"
      );
    } finally {
      Object.defineProperty(globalThis, "Uint16Array", previous);
    }

    // Every byte within each half is non-zero and distinct, so a dropped or
    // misplaced byte changes the value.
    const values = [0n, 0x10101n, 0x20202n, 0x30304n].map(
      (offset) => 0x0123_4567_89ab_cdefn + offset,
    );
    const swapped = values.map((value) => {
      const bytes = new DataView(new ArrayBuffer(8));
      bytes.setInt32(0, Number(BigInt.asIntN(32, value)), false);
      bytes.setInt32(4, Number(BigInt.asIntN(32, value >> 32n)), false);
      return bytes.getBigInt64(0, true);
    });
    const littleEndianHost =
      new Uint8Array(NativeUint16Array.of(1).buffer)[0] === 1;
    const expected = littleEndianHost ? swapped : values;
    const frame = gorillaFrame(
      values.length,
      [["ts", QWP_COLUMN_TYPE.TIMESTAMP]],
      (payload) => {
        payload.writeUint8(0).writeUint8(QWP_ENCODING_GORILLA);
        payload.writeBytes(encodeQwpGorilla(values));
      },
    );
    // decode() reads through a BigInt64Array on a little-endian host only;
    // while this copy decodes, make such reads big-endian as well.
    class BigEndianBigInt64Array extends BigInt64Array {
      constructor(buffer: ArrayBufferLike, byteOffset: number, length: number) {
        super(length);
        const view = new DataView(buffer, byteOffset, length * 8);
        for (let index = 0; index < length; index++) {
          this[index] = view.getBigInt64(index * 8, false);
        }
      }
    }
    const previousBigInt64Array = Object.getOwnPropertyDescriptor(
      globalThis,
      "BigInt64Array",
    )!;
    Object.defineProperty(globalThis, "BigInt64Array", {
      ...previousBigInt64Array,
      value: BigEndianBigInt64Array,
    });
    let decoded: ReturnType<typeof decodeBothWays>;
    try {
      decoded = decodeBothWays(frame, new bigEndian!.QwpResultBatchDecoder());
    } finally {
      Object.defineProperty(globalThis, "BigInt64Array", previousBigInt64Array);
    }
    expect(decoded).toEqual({ decoded: [expected], viewed: [expected] });
  });

  it("decodes identifiers at the defensive egress byte bound", () => {
    // Query results may expose existing Java metadata created through another
    // protocol. Keep accepting up to 127 UTF-16 code units on egress, while
    // QWP ingress separately applies its 127-byte wire limit.
    for (const name of ["a".repeat(127), "é".repeat(127), "あ".repeat(127)]) {
      const payload = new QwpByteWriter();
      payload.writeUint8(QWP_EGRESS_MESSAGE.RESULT_BATCH).writeBigUint64(0n);
      writeQwpVarint(payload, 0); // batch sequence
      writeQwpVarint(payload, 0); // empty dictionary delta start
      writeQwpVarint(payload, 0); // empty dictionary delta count
      writeString(payload, name); // table name
      writeQwpVarint(payload, 0); // rows
      writeQwpVarint(payload, 1); // columns
      writeString(payload, name); // column name
      payload.writeUint8(QWP_COLUMN_TYPE.INT);
      payload.writeUint8(0); // null flag, still present for a zero-row column

      const message = decodeQwpEgressMessage(
        encodeQwpFrame(
          payload.toUint8Array(),
          QWP_FLAG_DELTA_SYMBOL_DICTIONARY,
          1,
        ),
      );
      if (message.kind !== "result-batch")
        throw new Error("unexpected message");
      const batch = new QwpResultBatchDecoder().decode(message);
      expect(batch.tableName).toBe(name);
      expect(batch.columns.map((column) => column.name)).toEqual([name]);
    }
  });

  // QuestDB stores a VARCHAR as the bytes it was sent, without checking that
  // they are UTF-8: what an ILP sender or a CSV import wrote in Latin-1 keeps
  // its Latin-1 bytes, and both `/exec` and QWP return them unchanged. A
  // browser shows each malformed sequence of `/exec`'s answer as U+FFFD, and
  // so does every accessor here, instead of failing the result.
  it("decodes VARCHAR and STRING values that are not valid UTF-8 with U+FFFD", () => {
    const latin1 = Uint8Array.of(0x63, 0x61, 0x66, 0xe9); // "café" in Latin-1
    const stray = Uint8Array.of(0x6f, 0x6b, 0xff, 0xfe, 0x62, 0x61, 0x64);
    const expected = ["caf\uFFFD", null, "ok\uFFFD\uFFFDbad"];
    for (const type of [QWP_COLUMN_TYPE.VARCHAR, QWP_COLUMN_TYPE.STRING]) {
      const message = decodeQwpEgressMessage(
        variableWidthResultBatch(0n, "v", type, [latin1, null, stray]),
      );
      if (message.kind !== "result-batch")
        throw new Error("unexpected message");

      const batch = new QwpResultBatchDecoder().decode(message);
      expect(batch.columns[0].values).toEqual(expected);

      const view = new QwpResultBatchDecoder().decodeView(message);
      const column = view.column(0);
      const rows = [0, 1, 2];
      expect(rows.map((row) => column.getString(row))).toEqual(expected);
      expect(rows.map((row) => column.get(row))).toEqual(expected);
      expect(rows.map((row) => view.row(row).getString(0))).toEqual(expected);
      // The bytes as stored stay available.
      expect(column.getUtf8View(0)).toEqual(latin1);
      expect(view.materialize().columns[0].values).toEqual(expected);
      view.release();
    }
  });

  it("keeps the leading U+FEFF of VARCHAR and STRING values", () => {
    // Values are length-delimited, not streams with a signature: a decoder
    // that consumed a leading byte order mark would make "\uFEFFa" read as
    // "a", unlike the bytes getUtf8View() returns.
    const values = [
      Uint8Array.of(0xef, 0xbb, 0xbf, 0x61),
      Uint8Array.of(0xef, 0xbb, 0xbf),
      Uint8Array.of(0x61),
    ];
    const expected = ["\uFEFFa", "\uFEFF", "a"];
    for (const type of [QWP_COLUMN_TYPE.VARCHAR, QWP_COLUMN_TYPE.STRING]) {
      const message = decodeQwpEgressMessage(
        variableWidthResultBatch(0n, "v", type, values),
      );
      if (message.kind !== "result-batch")
        throw new Error("unexpected message");

      const batch = new QwpResultBatchDecoder().decode(message);
      expect(batch.columns[0].values).toEqual(expected);

      const view = new QwpResultBatchDecoder().decodeView(message);
      const column = view.column(0);
      const rows = [0, 1, 2];
      expect(rows.map((row) => column.getString(row))).toEqual(expected);
      expect(rows.map((row) => column.get(row))).toEqual(expected);
      expect(rows.map((row) => view.row(row).getString(0))).toEqual(expected);
      expect(view.materialize().columns[0].values).toEqual(expected);
      view.release();
    }
  });

  it("decodes SYMBOL values cut inside a surrogate pair with U+FFFD", () => {
    // A SYMBOL is UTF-16 on the server, where `left()` can cut one inside an
    // emoji. QuestDB sends the half that is left as three bytes that are not
    // UTF-8, and one stored value like it failed every query that returned it.
    const entries = [
      Uint8Array.of(0x6f, 0x6b, 0x20, 0xed, 0xa0, 0xbd), // "ok \uD83D"
      Uint8Array.of(0xef, 0xbb, 0xbf, 0x61), // "\uFEFFa", which stays whole
    ];
    const expected = ["ok \uFFFD\uFFFD\uFFFD", "\uFEFFa"];
    // The connection's dictionary, and the column's own of a frame without it.
    for (const isDelta of [true, false]) {
      const payload = new QwpByteWriter();
      const writeDictionary = () => {
        writeQwpVarint(payload, entries.length);
        for (const entry of entries) {
          writeQwpVarint(payload, entry.length);
          payload.writeBytes(entry);
        }
      };
      payload.writeUint8(QWP_EGRESS_MESSAGE.RESULT_BATCH).writeBigUint64(0n);
      writeQwpVarint(payload, 0); // batch sequence
      if (isDelta) {
        writeQwpVarint(payload, 0); // dictionary delta start
        writeDictionary();
      }
      writeQwpVarint(payload, 0); // table name
      writeQwpVarint(payload, entries.length); // rows
      writeQwpVarint(payload, 1); // columns
      writeString(payload, "s");
      payload.writeUint8(QWP_COLUMN_TYPE.SYMBOL);
      payload.writeUint8(0); // no NULLs
      if (!isDelta) writeDictionary();
      entries.forEach((_, id) => writeQwpVarint(payload, id));
      const message = decodeQwpEgressMessage(
        encodeQwpFrame(
          payload.toUint8Array(),
          isDelta ? QWP_FLAG_DELTA_SYMBOL_DICTIONARY : 0,
          1,
        ),
      );
      if (message.kind !== "result-batch")
        throw new Error("unexpected message");

      const batch = new QwpResultBatchDecoder().decode(message);
      expect(batch.columns[0].values).toEqual(expected);

      const view = new QwpResultBatchDecoder().decodeView(message);
      const column = view.column(0);
      const rows = [0, 1];
      expect(rows.map((row) => column.getSymbol(row))).toEqual(expected);
      expect(rows.map((row) => column.getString(row))).toEqual(expected);
      expect(rows.map((row) => column.get(row))).toEqual(expected);
      expect(view.materialize().columns[0].values).toEqual(expected);
      view.release();
    }
  });

  it("rejects a column name that is not valid UTF-8", () => {
    // The server sends names as valid UTF-8, so a malformed one is a corrupt
    // frame, unlike a value or an error message.
    const payload = new QwpByteWriter();
    payload.writeUint8(QWP_EGRESS_MESSAGE.RESULT_BATCH).writeBigUint64(0n);
    writeQwpVarint(payload, 0); // batch sequence
    writeQwpVarint(payload, 0); // empty dictionary delta start
    writeQwpVarint(payload, 0); // empty dictionary delta count
    writeQwpVarint(payload, 0); // table name
    writeQwpVarint(payload, 0); // rows
    writeQwpVarint(payload, 1); // columns
    writeQwpVarint(payload, 1);
    payload.writeUint8(0xe9); // column name: a lone Latin-1 "é"
    payload.writeUint8(QWP_COLUMN_TYPE.INT);
    payload.writeUint8(0); // null flag, still present for a zero-row column

    const message = decodeQwpEgressMessage(
      encodeQwpFrame(
        payload.toUint8Array(),
        QWP_FLAG_DELTA_SYMBOL_DICTIONARY,
        1,
      ),
    );
    if (message.kind !== "result-batch") throw new Error("unexpected message");
    const decode = () => new QwpResultBatchDecoder().decode(message);
    expect(decode).toThrow(QwpProtocolError);
    expect(decode).toThrow("invalid UTF-8 payload");
  });

  it("exposes bounded zero-copy column views without value arrays", () => {
    const message = decodeQwpEgressMessage(firstResultBatch());
    if (message.kind !== "result-batch") throw new Error("unexpected message");

    const batch = new QwpResultBatchDecoder().decodeView(message);
    expect(batch).toBeInstanceOf(QwpResultBatchView);
    expect(batch.valid).toBe(true);
    expect(batch.rowCount).toBe(3);
    expect(batch.columns.map((column) => column.name)).toEqual([
      "id",
      "name",
      "sym",
      "ts",
    ]);

    const id = batch.column(0);
    expect(id.valuesBytes()!.buffer).toBe(message.body.buffer);
    expect(id.nullBitmapBytes()!.buffer).toBe(message.body.buffer);
    expect(id.nonNullIndexView()).toEqual(Int32Array.of(0, -1, 1));
    expect(id.getInt(0)).toBe(7);
    expect(id.isNull(1)).toBe(true);
    expect(id.getInt(1)).toBe(0);
    expect(id.getInt(2)).toBe(9);

    const name = batch.column(1);
    expect(new TextDecoder().decode(name.getUtf8View(1)!)).toBe("bb");
    expect(new TextDecoder().decode(name.stringBytes()!)).toBe("abb");
    const symbol = batch.column(2);
    expect(symbol.symbolIdView()).toEqual(Int32Array.of(0, 1, 0));
    expect(symbol.symbolDictionarySize).toBe(2);
    expect(symbol.getSymbolId(1)).toBe(1);
    expect(symbol.getSymbolForId(1)).toBe("beta");
    expect(symbol.getSymbol(2)).toBe("alpha");
    const timestamp = batch.column(3);
    expect(timestamp.valuesBytes()).toHaveLength(24);
    expect([0, 1, 2].map((row) => timestamp.getLong(row))).toEqual([
      100n,
      200n,
      300n,
    ]);

    const retained = batch.materialize();
    batch.release();
    expect(batch.valid).toBe(false);
    expect(() => batch.rowCount).toThrow(/no longer valid/i);
    expect(() => id.getInt(0)).toThrow(/no longer valid/i);
    expect([...retained.rows()]).toEqual([
      [7, "a", "alpha", 100n],
      [null, "bb", "beta", 200n],
      [9, "", "alpha", 300n],
    ]);
  });

  it("reuses one row-major view for row() and forEachRow()", () => {
    const message = decodeQwpEgressMessage(firstResultBatch());
    if (message.kind !== "result-batch") throw new Error("unexpected message");

    const batch = new QwpResultBatchDecoder().decodeView(message);
    const first = batch.row(0);
    expect(first).toBeInstanceOf(QwpResultRowView);
    expect(first.batch).toBe(batch);
    expect(first.rowIndex).toBe(0);
    expect(first.getInt(0)).toBe(7);
    expect(new TextDecoder().decode(first.getUtf8View(1)!)).toBe("a");
    expect(first.getSymbolId(2)).toBe(0);
    expect(first.getSymbol(2)).toBe("alpha");
    expect(first.getLong(3)).toBe(100n);

    const second = batch.row(1);
    expect(second).toBe(first);
    expect(first.rowIndex).toBe(1);
    expect(first.isNull(0)).toBe(true);
    expect(first.getInt(0)).toBe(0);
    expect(first.getString(1)).toBe("bb");

    const identities = new Set<QwpResultRowView>();
    const rows: unknown[][] = [];
    batch.forEachRow((row) => {
      identities.add(row);
      rows.push([
        row.rowIndex,
        row.get(0),
        row.getString(1),
        row.getSymbol(2),
        row.getLong(3),
      ]);
    });
    expect(identities.size).toBe(1);
    expect(rows).toEqual([
      [0, 7, "a", "alpha", 100n],
      [1, null, "bb", "beta", 200n],
      [2, 9, "", "alpha", 300n],
    ]);

    let visited = 0;
    expect(() =>
      batch.forEachRow((row) => {
        visited++;
        if (row.rowIndex === 1) throw new Error("stop rows");
      }),
    ).toThrow("stop rows");
    expect(visited).toBe(2);

    batch.release();
    expect(() => first.rowIndex).toThrow(/no longer valid/i);
    expect(() => first.getInt(0)).toThrow(/no longer valid/i);
  });

  it("does not invoke forEachRow for an empty batch", () => {
    const message = decodeQwpEgressMessage(emptyResultBatch(0n, 0));
    if (message.kind !== "result-batch") throw new Error("unexpected message");
    const batch = new QwpResultBatchDecoder().decodeView(message);
    const callback = vi.fn();
    batch.forEachRow(callback);
    expect(callback).not.toHaveBeenCalled();
    expect(() => batch.row(0)).toThrow("row index out of range: 0");
  });

  it("lazily reads every result type and detaches materialized binary", () => {
    const frame = scalarResultBatch();
    const message = decodeQwpEgressMessage(frame);
    if (message.kind !== "result-batch") throw new Error("unexpected message");
    const batch = new QwpResultBatchDecoder().decodeView(message);
    const row = batch.columns.map((column) => column.get(0));

    expect(row.slice(0, 8)).toEqual([true, -2, -3, "Q", -4n, 1.5, -2.5, 123n]);
    expect(row[8]).toEqual({ low: 1n, high: 2n });
    expect(row[9]).toEqual({ words: [1n, 2n, 3n, 4n] });
    expect(row[10]).toEqual({ bits: 21n, precisionBits: 5 });
    expect(row[11]).toBe(456n);
    expect(row[12]).toEqual({ dimensions: [1, 2], values: [1.25, 2.5] });
    expect(row[13]).toEqual({ dimensions: [2], values: [10n, 20n] });
    expect(row.slice(14, 17)).toEqual([
      { unscaled: 1234n, scale: 2 },
      { unscaled: 123456n, scale: 3 },
      { unscaled: 987654n, scale: 4 },
    ]);
    expect(batch.column(8).getUuidLow(0)).toBe(1n);
    expect(batch.column(8).getUuidHigh(0)).toBe(2n);
    expect(batch.column(9).getLong256Word(0, 3)).toBe(4n);
    expect(batch.column(10).getGeohashBits(0)).toBe(21n);
    expect(batch.column(12).getArrayDimensionCount(0)).toBe(2);
    expect(batch.column(14).getDecimalUnscaled(0)).toBe(1234n);
    expect(batch.column(14).bytesPerValue).toBe(8);
    expect(batch.column(17).getBinaryView(0)).toEqual(Uint8Array.of(1, 2, 3));
    expect(batch.column(18).getInt(0)).toBe(-1);

    const rowView = batch.row(0);
    expect(rowView.getBoolean(0)).toBe(true);
    expect(rowView.getByte(1)).toBe(-2);
    expect(rowView.getShort(2)).toBe(-3);
    expect(rowView.getChar(3)).toBe("Q");
    expect(rowView.getLong(4)).toBe(-4n);
    expect(rowView.getFloat(5)).toBe(1.5);
    expect(rowView.getDouble(6)).toBe(-2.5);
    expect(rowView.getUuidLow(8)).toBe(1n);
    expect(rowView.getUuidHigh(8)).toBe(2n);
    expect(rowView.getLong256Word(9, 3)).toBe(4n);
    expect(rowView.get(10)).toEqual({ bits: 21n, precisionBits: 5 });
    expect(rowView.getGeohashBits(10)).toBe(21n);
    expect(rowView.getArrayDimensionCount(12)).toBe(2);
    expect(rowView.getArrayView(12)).toBeInstanceOf(Uint8Array);
    expect(rowView.getDecimalUnscaled(14)).toBe(1234n);
    expect(rowView.getBinaryView(17)).toEqual(Uint8Array.of(1, 2, 3));
    expect(rowView.getInt(18)).toBe(-1);

    const retained = batch.materialize();
    batch.column(17).getBinaryView(0)![0] = 99;
    expect(retained.get(0, 17)).toEqual(Uint8Array.of(1, 2, 3));
  });

  it("reuses batch and column view objects across decodes", () => {
    const decoder = new QwpResultBatchDecoder();
    const firstMessage = decodeQwpEgressMessage(scalarResultBatch());
    if (firstMessage.kind !== "result-batch") {
      throw new Error("unexpected message");
    }
    const first = decoder.decodeView(firstMessage);
    const firstColumn = first.column(0);
    const firstRow = first.row(0);
    first.release();
    decoder.resetQuerySchema();

    const secondMessage = decodeQwpEgressMessage(scalarResultBatch());
    if (secondMessage.kind !== "result-batch") {
      throw new Error("unexpected message");
    }
    const second = decoder.decodeView(secondMessage);
    expect(second).toBe(first);
    expect(second.column(0)).toBe(firstColumn);
    expect(second.row(0)).toBe(firstRow);
    expect(second.column(0).getBoolean(0)).toBe(true);
    expect(second.row(0).getBoolean(0)).toBe(true);
  });

  it("resets query state when the only decoded view occupies slot 1", () => {
    const decoder = new QwpResultBatchDecoder();
    const message = decodeQwpEgressMessage(scalarResultBatch());
    if (message.kind !== "result-batch") throw new Error("unexpected message");

    const batch = decoder.decodeView(message, 1);
    expect(batch.valid).toBe(true);
    expect(batch.columnCount).toBeGreaterThan(0);
    decoder.resetQuerySchema();
    expect(batch.valid).toBe(false);

    const nextMessage = decodeQwpEgressMessage(emptyResultBatch(1n, 0));
    if (nextMessage.kind !== "result-batch") {
      throw new Error("unexpected message");
    }
    const next = decoder.decodeView(nextMessage, 1);
    expect(next).toBe(batch);
    expect(next.batchSequence).toBe(0n);
    expect(next.columnCount).toBe(0);
  });

  it("rejects a continuation batch before a schema-bearing batch", () => {
    const bytes = firstResultBatch();
    // RESULT_BATCH sequence is the byte immediately after kind + request ID.
    bytes[12 + 1 + 8] = 1;
    const message = decodeQwpEgressMessage(bytes);
    if (message.kind !== "result-batch") throw new Error("unexpected message");
    expect(() => new QwpResultBatchDecoder().decode(message)).toThrow(
      /sequence|schema/i,
    );
  });

  it("decodes the remaining scalar, decimal, binary, and array types", () => {
    const message = decodeQwpEgressMessage(scalarResultBatch());
    if (message.kind !== "result-batch") throw new Error("unexpected message");
    const batch = new QwpResultBatchDecoder().decode(message);
    const row = [...batch.rows()][0];

    expect(row.slice(0, 8)).toEqual([true, -2, -3, "Q", -4n, 1.5, -2.5, 123n]);
    expect(row[8]).toEqual({ low: 1n, high: 2n });
    expect(row[9]).toEqual({ words: [1n, 2n, 3n, 4n] });
    expect(row[10]).toEqual({ bits: 21n, precisionBits: 5 });
    expect(row[11]).toBe(456n);
    expect(row[12]).toEqual({ dimensions: [1, 2], values: [1.25, 2.5] });
    expect(row[13]).toEqual({ dimensions: [2], values: [10n, 20n] });
    expect(row.slice(14, 17)).toEqual([
      { unscaled: 1234n, scale: 2 },
      { unscaled: 123456n, scale: 3 },
      { unscaled: 987654n, scale: 4 },
    ]);
    expect(row[17]).toEqual(Uint8Array.of(1, 2, 3));
    expect(row[18]).toBe(-1);
  });

  // A column of `values`, each stored as `width` little-endian bytes after
  // the column's no-NULL flag and `details`: a DECIMAL's scale, a GEOHASH's
  // precision.
  function storedValues(
    type: QwpColumnType,
    details: (payload: QwpByteWriter) => void,
    width: number,
    values: readonly bigint[],
  ) {
    const payload = resultBatchHeader(values.length, [["c", type]]);
    payload.writeUint8(0);
    details(payload);
    for (const value of values) {
      const stored = BigInt.asUintN(width * 8, value);
      for (let byte = 0; byte < width; byte++) {
        payload.writeUint8(Number((stored >> BigInt(byte * 8)) & 0xffn));
      }
    }
    const message = decodeQwpEgressMessage(
      encodeQwpFrame(payload.toUint8Array(), 0, 1),
    );
    if (message.kind !== "result-batch") throw new Error("unexpected message");
    return message;
  }

  it.each([
    ["DECIMAL64", 8, QWP_COLUMN_TYPE.DECIMAL64],
    ["DECIMAL128", 16, QWP_COLUMN_TYPE.DECIMAL128],
    ["DECIMAL256", 32, QWP_COLUMN_TYPE.DECIMAL256],
  ] as const)(
    "decodes %s values as signed %i-byte integers",
    (_, width, type) => {
      // Given: both ends of the range, small values of either sign, values
      // whose lower words have their top bit set, and one whose words all
      // differ, so that one read from another's place shows
      const bits = BigInt(width * 8);
      const values = [
        0n,
        1n,
        -1n,
        123456789n,
        -123456789n,
        (1n << 63n) + 5n,
        -(1n << 63n) - 5n,
        0x0123456789abcdef_fedcba9876543210_0f1e2d3c4b5a6978_8796a5b4c3d2e1f0n,
        (1n << (bits - 1n)) - 1n,
        -(1n << (bits - 1n)),
      ].map((value) => BigInt.asIntN(width * 8, value));
      const message = storedValues(
        type,
        (payload) => payload.writeUint8(2),
        width,
        values,
      );

      // When
      const decoded = new QwpResultBatchDecoder().decode(message).columns[0];
      const view = new QwpResultBatchDecoder().decodeView(message);
      const column = view.column(0);
      const rows = values.map((_, row) => row);

      // Then
      const expected = values.map((unscaled) => ({ unscaled, scale: 2 }));
      expect(decoded.values).toEqual(expected);
      expect(rows.map((row) => column.get(row))).toEqual(expected);
      expect(rows.map((row) => column.getDecimalUnscaled(row))).toEqual(values);
      view.release();
    },
  );

  it.each([1, 5, 8, 13, 20, 32, 37, 40, 47, 48, 49, 55, 56, 57, 60])(
    "decodes GEOHASH values of %i bits without their padding",
    (precisionBits) => {
      // Given: values with every padding bit above the precision set, as
      // QuestDB's storage may leave them
      const width = Math.ceil(precisionBits / 8);
      const mask = (1n << BigInt(precisionBits)) - 1n;
      const padding = BigInt.asUintN(width * 8, ~mask);
      // The last value's bytes all differ, so that one read from another's
      // place shows.
      const expected = [0n, 1n, mask, 0x0123456789abcdefn & mask];
      const message = storedValues(
        QWP_COLUMN_TYPE.GEOHASH,
        (payload) => writeQwpVarint(payload, precisionBits),
        width,
        expected.map((value) => value | padding),
      );

      // When
      const decoded = new QwpResultBatchDecoder().decode(message).columns[0];
      const view = new QwpResultBatchDecoder().decodeView(message);
      const column = view.column(0);
      const rows = expected.map((_, row) => row);

      // Then
      const values = expected.map((bits) => ({ bits, precisionBits }));
      expect(decoded.values).toEqual(values);
      expect(rows.map((row) => column.get(row))).toEqual(values);
      expect(rows.map((row) => column.getGeohashBits(row))).toEqual(expected);
      view.release();
    },
  );

  it("decompresses a Zstd RESULT_BATCH body", () => {
    const message = decodeQwpEgressMessage(compressedIntResultBatch(7n));
    if (message.kind !== "result-batch") throw new Error("unexpected message");

    expect(message.body).toEqual(COMPRESSED_INT_RESULT_BODY);
    const batch = new QwpResultBatchDecoder().decode(message);
    expect(batch.requestId).toBe(7n);
    expect(batch.rowCount).toBe(100);
    expect(batch.columns[0]).toEqual({
      name: "x",
      type: QWP_COLUMN_TYPE.INT,
      values: new Array(100).fill(42),
    });
    expect(batch.get(99, 0)).toBe(42);
  });

  it("decodes a Zstd frame that carries a content checksum", () => {
    // Nothing verifies the four trailing bytes -- neither the frame walk nor
    // fzstd looks at them -- but they sit past the last block, so a decoder
    // that mistakes them for one more block, or appends after them, gets a
    // frame that no longer decodes.
    const size = COMPRESSED_INT_RESULT_BODY.byteLength;
    const checksummed = new Uint8Array(size + 4);
    checksummed.set(COMPRESSED_INT_RESULT_BODY);
    checksummed[4] |= 0x04; // content checksum flag
    checksummed.set(Uint8Array.of(9, 9, 9, 9), size);

    const message = decodeQwpEgressMessage(compressedIntResultBatch());
    if (message.kind !== "result-batch") throw new Error("unexpected message");
    const batch = new QwpResultBatchDecoder().decode({
      ...message,
      body: checksummed,
    });
    expect(batch.rowCount).toBe(100);
    expect(batch.get(99, 0)).toBe(42);
  });

  it("exposes a reusable view over a Zstd RESULT_BATCH", () => {
    const message = decodeQwpEgressMessage(compressedIntResultBatch(7n));
    if (message.kind !== "result-batch") throw new Error("unexpected message");

    const batch = new QwpResultBatchDecoder().decodeView(message);
    expect(batch.requestId).toBe(7n);
    expect(batch.rowCount).toBe(100);
    expect(batch.column(0).valuesBytes()).toHaveLength(400);
    expect(batch.column(0).getInt(99)).toBe(42);
  });

  it("bounds the grid a RESULT_BATCH declares, not only each dimension", () => {
    // The row and column caps are independent, so their product -- 1,048,576
    // rows of 2,048 columns -- is 2.1 billion cells. Decoding materializes
    // two rowCount-length arrays per column, and an all-NULL column is one
    // bit per cell before Zstd, so a few kilobytes of RLE-compressed bitmap
    // used to declare a grid no heap could hold: 1,727 wire bytes exhausted a
    // 1 GB heap and 6,655 aborted the process outright.
    const copyWithin = vi.spyOn(Uint8Array.prototype, "copyWithin");
    try {
      for (const columns of [128, 480, 511]) {
        const wire = compressedAllNullBatch(1_048_576, columns);
        expect(wire.byteLength).toBeLessThan(8_000);
        const message = decodeQwpEgressMessage(wire);
        if (message.kind !== "result-batch")
          throw new Error("unexpected message");

        const before = process.memoryUsage().heapUsed;
        expect(() => new QwpResultBatchDecoder().decode(message)).toThrow(
          /above the client cap/,
        );
        // Rejected in prepare(), before a column is read -- reading one is what
        // allocates. The budget has to clear the decompressed body itself,
        // which for this frame is an all-NULL bitmap just under
        // QWP_MAX_ZSTD_DECOMPRESSED_SIZE and is produced before the grid cap
        // can be read at all; the decompressor now materializes it into one
        // buffer sized from the declared content size rather than accumulating
        // it in chunks, which moved the same bytes into heapUsed. What this
        // guards against is column materialization: two rowCount-length arrays
        // per column would be ~8 MB for one of these columns and gigabytes for
        // all of them, so the bound below still fails immediately if any
        // column is read. `copyWithin` below is the structural form of the
        // same assertion.
        expect(process.memoryUsage().heapUsed - before).toBeLessThan(150e6);
      }
      expect(copyWithin).not.toHaveBeenCalled();
    } finally {
      copyWithin.mockRestore();
    }
  });

  it("still decodes a legitimate batch at the grid cap", () => {
    // The widest supported table, at the row count that exactly reaches the
    // cap: this must keep working.
    const rows = QWP_MAX_CELLS_PER_BATCH / QWP_MAX_COLUMNS_PER_TABLE;
    const message = decodeQwpEgressMessage(
      compressedAllNullBatch(rows, QWP_MAX_COLUMNS_PER_TABLE),
    );
    if (message.kind !== "result-batch") throw new Error("unexpected message");

    const batch = new QwpResultBatchDecoder().decode(message);
    expect(batch.rowCount).toBe(rows);
    expect(batch.columns).toHaveLength(QWP_MAX_COLUMNS_PER_TABLE);
    expect(batch.get(0, 0)).toBeNull();
  });

  it("bounds a RESULT_BATCH by the row count this client asked for", () => {
    // maxBatchRows only ever reached the wire -- an upgrade header on Node, a
    // query parameter in the browser -- and nothing checked the answer against
    // it. Scratch arrays are sized from the declared row count and are
    // deliberately retained per pool slot for reuse, so a peer that ignores
    // the request, or a hostile one, sets this session's memory floor for its
    // lifetime: bounded only by the cell cap times the pool size.
    const message = decodeQwpEgressMessage(compressedAllNullBatch(4096, 4));
    if (message.kind !== "result-batch") throw new Error("unexpected message");

    const decoder = new QwpResultBatchDecoder();
    decoder.maxBatchRows = 1024;
    const before = process.memoryUsage().heapUsed;
    expect(() => decoder.decode(message)).toThrow(
      /declares 4096 rows, above the 1024 this client requested/,
    );
    // Rejected in prepare(), before a column is read.
    expect(process.memoryUsage().heapUsed - before).toBeLessThan(50e6);

    // Left unset the cell cap stays the only bound, as before.
    expect(new QwpResultBatchDecoder().decode(message).rowCount).toBe(4096);
  });

  it("bounds the delta symbol dictionary a RESULT_BATCH declares", () => {
    // A zero-length entry costs one decompressed byte, so a few hundred
    // Zstd-compressed bytes can declare millions of them. Reject beyond the
    // server's connection dictionary cap before entering the allocation loop.
    const wire = deltaDictionaryFloodBatch(2_000_001);
    expect(wire.byteLength).toBeLessThan(2_000);
    const message = decodeQwpEgressMessage(wire);
    if (message.kind !== "result-batch") throw new Error("unexpected message");

    const before = process.memoryUsage().heapUsed;
    expect(() => new QwpResultBatchDecoder().decode(message)).toThrow(
      /delta dictionary count out of range: 2000001/,
    );
    // Rejected before the entry loop -- reading one is what allocates.
    expect(process.memoryUsage().heapUsed - before).toBeLessThan(50e6);
  });

  it("range-checks counts sent as zero-padded 8-10 byte varints", () => {
    // readCount() reads encodings of up to 7 bytes as a number and longer ones
    // as a bigint. A non-minimal encoding sends a small count down the bigint
    // branch, which must enforce the same limits as the number branch.
    const writePaddedVarint = (
      writer: QwpByteWriter,
      value: number,
      length: number,
    ) => {
      let remaining = value;
      for (let index = 0; index < length; index++) {
        const low = remaining % 0x80;
        remaining = Math.floor(remaining / 0x80);
        writer.writeUint8(index < length - 1 ? low | 0x80 : low);
      }
    };
    const cases: [string, (payload: QwpByteWriter, length: number) => void][] =
      [
        [
          "table name length out of range: 1000000",
          (payload, length) => writePaddedVarint(payload, 1_000_000, length),
        ],
        [
          // One above the decoder's 1,048,576-row batch limit.
          "result row count out of range: 1048577",
          (payload, length) => {
            writeQwpVarint(payload, 0); // table name
            writePaddedVarint(payload, 1_048_577, length);
          },
        ],
        [
          `result column count out of range: ${QWP_MAX_COLUMNS_PER_TABLE + 1}`,
          (payload, length) => {
            writeQwpVarint(payload, 0); // table name
            writeQwpVarint(payload, 1); // rows
            writePaddedVarint(payload, QWP_MAX_COLUMNS_PER_TABLE + 1, length);
          },
        ],
      ];

    for (const length of [8, 9, 10]) {
      for (const [error, writeCount] of cases) {
        const payload = resultBatchPrefix();
        writeCount(payload, length);
        const message = decodeQwpEgressMessage(
          encodeQwpFrame(payload.toUint8Array(), 0, 1),
        );
        if (message.kind !== "result-batch") {
          throw new Error("unexpected message");
        }
        for (const decode of [
          () => new QwpResultBatchDecoder().decode(message),
          () => new QwpResultBatchDecoder().decodeView(message),
        ]) {
          expect(decode).toThrow(QwpProtocolError);
          expect(decode).toThrow(error);
        }
      }
    }
  });

  it("still decodes a delta dictionary that fits its frame", () => {
    // A real delta carries actual symbols, so its entry count never exceeds the
    // bytes that transmitted it: the bound only rejects counts Zstd manufactured.
    const message = decodeQwpEgressMessage(firstResultBatch());
    if (message.kind !== "result-batch") throw new Error("unexpected message");
    const batch = new QwpResultBatchDecoder().decode(message);
    expect(batch.get(0, 2)).toBe("alpha");
    expect(batch.get(1, 2)).toBe("beta");
  });

  it("decodes a compressed delta larger than its wire payload", () => {
    const message = decodeQwpEgressMessage(compressedLargeDeltaResultBatch());
    if (message.kind !== "result-batch") throw new Error("unexpected message");
    expect(message.body.byteLength).toBeLessThan(1_000);
    expect(() => new QwpResultBatchDecoder().decode(message)).not.toThrow();
  });

  it("rejects a decimal scale byte the encoder would never send", () => {
    // The scale is a single wire byte; unchecked, a 255 decodes to a value off
    // by up to 10^237. Bound it like the adjacent GEOHASH precision and the
    // encoder (QWP_DECIMAL_MAX_SCALE: 18/38/76), on both decode paths.
    for (const [type, words, max] of [
      [QWP_COLUMN_TYPE.DECIMAL64, 1, 18],
      [QWP_COLUMN_TYPE.DECIMAL128, 2, 38],
      [QWP_COLUMN_TYPE.DECIMAL256, 4, 76],
    ] as const) {
      const decodeAt = (scale: number) => {
        const message = decodeQwpEgressMessage(
          decimalBatch(type, scale, words),
        );
        if (message.kind !== "result-batch") throw new Error("unexpected");
        return message;
      };
      expect(() =>
        new QwpResultBatchDecoder().decode(decodeAt(max + 1)),
      ).toThrow(/decimal scale out of range/);
      // The zero-copy view path reads the same byte.
      expect(() =>
        new QwpResultBatchDecoder().decodeView(decodeAt(255)),
      ).toThrow(/decimal scale out of range/);
      // The maximum the encoder allows still decodes.
      expect(() =>
        new QwpResultBatchDecoder().decode(decodeAt(max)),
      ).not.toThrow();
    }
  });

  it("requires a bounded, single Zstd frame", () => {
    const decodeBody = (body: Uint8Array) => {
      const bytes = compressedIntResultBatch();
      const message = decodeQwpEgressMessage(bytes);
      if (message.kind !== "result-batch") {
        throw new Error("unexpected message");
      }
      return new QwpResultBatchDecoder().decode({ ...message, body });
    };

    expect(() => decodeBody(Uint8Array.of(1, 2, 3, 4, 5))).toThrow(
      /zstd frame magic/i,
    );
    expect(() => decodeBody(Uint8Array.of(40, 181, 47, 253, 0, 0))).toThrow(
      /declared content size/i,
    );

    const overCap = BigInt(QWP_MAX_ZSTD_DECOMPRESSED_SIZE + 1);
    expect(() =>
      decodeBody(
        Uint8Array.of(
          40,
          181,
          47,
          253,
          0xa0,
          Number(overCap & 0xffn),
          Number((overCap >> 8n) & 0xffn),
          Number((overCap >> 16n) & 0xffn),
          Number((overCap >> 24n) & 0xffn),
        ),
      ),
    ).toThrow(/exceeds client cap/i);

    const withTrailingData = new Uint8Array(
      COMPRESSED_INT_RESULT_BODY.byteLength + 1,
    );
    withTrailingData.set(COMPRESSED_INT_RESULT_BODY);
    expect(() => decodeBody(withTrailingData)).toThrow(/exactly one frame/i);

    const wrongDeclaredSize = COMPRESSED_INT_RESULT_BODY.slice();
    wrongDeclaredSize[5]++;
    expect(() => decodeBody(wrongDeclaredSize)).toThrow(
      /does not match frame content size/i,
    );

    const tooSmallDeclaredSize = COMPRESSED_INT_RESULT_BODY.slice();
    tooSmallDeclaredSize[5]--;
    expect(() => decodeBody(tooSmallDeclaredSize)).toThrow(
      /output exceeds declared content size/i,
    );

    const reservedBlock = COMPRESSED_INT_RESULT_BODY.slice();
    reservedBlock[7] = (reservedBlock[7] & ~0x06) | 0x06;
    expect(() => decodeBody(reservedBlock)).toThrow(/reserved block type/i);
  });

  it("rejects an over-long Zstd frame whatever its output ends with", () => {
    // The over-run guard used to look for a run of one byte at the declared
    // size. A frame that ran long pushed that marker further out and left its
    // own bytes in front of it, so the run still matched whenever those bytes
    // happened to be the marker byte -- only min(overshoot, 8) of them had to,
    // making a one-byte overshoot a 1-in-256 bypass, and 0xa5 is a legal UTF-8
    // continuation byte, so a VARCHAR ending in one collided by accident. The
    // test above only passed because its fixture happens to decode to a 0x00.
    //
    // The bypass is not neutral: truncating the output to the declared size
    // also hides the "unexpected trailing byte(s)" the same bytes would raise
    // if they were declared honestly, so the client reports a complete,
    // successful result for a frame it is supposed to reject.
    const singleSegmentFrame = (
      declared: number,
      rleByte: number,
      emit: number,
    ) =>
      Uint8Array.from([
        0x28,
        0xb5,
        0x2f,
        0xfd, // magic
        0xe0, // single segment, 8-byte content size, no checksum
        declared,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        // One RLE block, flagged last, emitting `emit` copies of `rleByte`.
        1 | (1 << 1) | (emit << 3),
        ((1 | (1 << 1) | (emit << 3)) >>> 8) & 0xff,
        ((1 | (1 << 1) | (emit << 3)) >>> 16) & 0xff,
        rleByte,
      ]);

    // Exactly the shape that used to be accepted: declares 8, emits 16, and
    // the eight bytes past the declared size are the old marker byte.
    expect(() =>
      decompressQwpZstdFrame(singleSegmentFrame(8, 0xa5, 16)),
    ).toThrow(/exceeds declared content size/i);
    // Overshooting by one needed a single lucky byte.
    expect(() =>
      decompressQwpZstdFrame(singleSegmentFrame(8, 0xa5, 9)),
    ).toThrow(/exceeds declared content size/i);
    // Any other filler was always caught, and still is.
    expect(() =>
      decompressQwpZstdFrame(singleSegmentFrame(8, 0x5a, 16)),
    ).toThrow(/exceeds declared content size/i);
    // Explicit zero is a declared size, not the unknown-size spelling used by
    // multi-segment frames.
    expect(decompressQwpZstdFrame(singleSegmentFrame(0, 0, 0))).toEqual(
      new Uint8Array(0),
    );
    expect(() =>
      decompressQwpZstdFrame(singleSegmentFrame(0, 0x74, 1)),
    ).toThrow(/exceeds declared content size/i);
    // A frame that means what it says still round-trips.
    expect(decompressQwpZstdFrame(singleSegmentFrame(8, 0x42, 8))).toEqual(
      new Uint8Array(8).fill(0x42),
    );
  });

  it("bounds a Zstd frame that declares no usable content size", () => {
    // Every frame above sets the single-segment bit, which is the one case
    // where the decompressor sizes its own buffer from the declared content
    // size and therefore enforces it. Clear that bit and it sizes from the
    // *window* instead and accumulates output in chunks, so the declared size
    // stops bounding anything: a declared zero passed the cap check, because
    // `0 > cap` is false, and the chunk path never compared what it produced
    // against it. 16 KB of RLE blocks regenerated 500 MB.
    const multiSegmentRle = (blocks: number, blockSize = 131072) => {
      const bytes = [
        0x28,
        0xb5,
        0x2f,
        0xfd, // magic
        0x80, // 4-byte content size, single segment CLEAR, no checksum
        0x80, // window descriptor: 2^26, the largest the cap admits
        0,
        0,
        0,
        0, // declared content size: zero
      ];
      for (let index = 0; index < blocks; index++) {
        const header =
          (blockSize << 3) | (1 << 1) | (index === blocks - 1 ? 1 : 0);
        bytes.push(
          header & 0xff,
          (header >>> 8) & 0xff,
          (header >>> 16) & 0xff,
        );
        bytes.push(0x41); // RLE payload byte
      }
      return Uint8Array.from(bytes);
    };

    // 2 KB in, 78 MB out before the fix; 16 KB in, 500 MB out.
    expect(multiSegmentRle(600).byteLength).toBeLessThan(3_000);
    expect(() => decompressQwpZstdFrame(multiSegmentRle(600))).toThrow(
      /exceeds declared content size/i,
    );
    expect(() => decompressQwpZstdFrame(multiSegmentRle(4_000))).toThrow(
      /exceeds declared content size/i,
    );
    // A single block is enough; the bound does not depend on the block count.
    expect(() => decompressQwpZstdFrame(multiSegmentRle(1))).toThrow(
      /exceeds declared content size/i,
    );
  });
});

describe("Zstd decoding on hosts of either byte order", () => {
  // fzstd laid out the extra-bit counts of its literals length and match
  // length codes as bytes of an Int32Array, and seeded the repeat offsets
  // 1, 4 and 8 as bytes read back through one, so all three took on the
  // host's byte order. On a big-endian host such as s390x, frames that used
  // them misdecoded: the declared-size check caught some, and the rest decoded
  // to the wrong bytes without an error. patches/fzstd@0.1.1.patch spells the
  // tables out as bytes and sets the offsets through the Int32Array instead.
  // Running fzstd with its multi-byte typed arrays reversed is how the other
  // byte order looks, from either kind of host. The sweep decodes to 380 KB,
  // which toEqual would walk element by element, hence Buffer.compare.
  const sweep = zstdLengthCodeSweep();

  it("decodes every length code and initial repeat offset", () => {
    // In this host's own byte order, through the production entry point: the
    // reversed runs below compare against a frame known to decode correctly.
    expect(
      Buffer.compare(decompressQwpZstdFrame(sweep.frame), sweep.content),
    ).toBe(0);
  });

  it.each(["esm/index.mjs", "lib/index.js"])(
    "decodes identically in the opposite byte order (fzstd %s)",
    (build) => {
      const decompress = fzstdWithReversedByteOrder(build);
      const output = new Uint8Array(sweep.content.length);
      expect(
        Buffer.compare(decompress(sweep.frame, output), sweep.content),
      ).toBe(0);
      // Frames from libzstd, which also use the Huffman and FSE tables that the
      // sweep's RLE-only blocks leave out.
      for (const frame of [
        COMPRESSED_INT_RESULT_BODY,
        COMPRESSED_LARGE_DELTA_RESULT_BODY,
      ]) {
        const expected = decompressQwpZstdFrame(frame);
        const decoded = decompress(frame, new Uint8Array(expected.length));
        expect(Buffer.compare(decoded, expected)).toBe(0);
      }
    },
  );
});

describe("QwpEgressSession", () => {
  it("validates SERVER_INFO timeouts before invoking its factory", async () => {
    let factoryCalls = 0;
    await expect(
      connectQwpEgressSession(
        async () => {
          factoryCalls++;
          return new FakeConnection();
        },
        { serverInfoTimeoutMs: 0 },
      ),
    ).rejects.toThrow("serverInfoTimeoutMs must be a positive finite number");
    expect(factoryCalls).toBe(0);

    await expect(
      connectQwpEgressSession(
        async () => {
          factoryCalls++;
          return new FakeConnection();
        },
        { initialCredit: -1 },
      ),
    ).rejects.toThrow("initialCredit must be a non-negative safe integer");
    expect(factoryCalls).toBe(0);

    await expect(
      connectQwpEgressSession(
        async () => {
          factoryCalls++;
          return new FakeConnection();
        },
        { bufferPoolSize: 0 },
      ),
    ).rejects.toThrow("bufferPoolSize must be a positive safe integer");
    expect(factoryCalls).toBe(0);

    await expect(
      connectQwpEgressSession(
        async () => {
          factoryCalls++;
          return new FakeConnection();
        },
        { queryTimeoutMs: -1 },
      ),
    ).rejects.toThrow("queryTimeoutMs must be a non-negative finite number");
    expect(factoryCalls).toBe(0);

    await expect(
      connectQwpEgressSession(
        async () => {
          factoryCalls++;
          return new FakeConnection();
        },
        { cancelDrainTimeoutMs: 0 },
      ),
    ).rejects.toThrow("cancelDrainTimeoutMs must be a positive finite number");
    expect(factoryCalls).toBe(0);

    await expect(
      connectQwpEgressSession(
        async () => {
          factoryCalls++;
          return new FakeConnection();
        },
        { maxBatchRows: 0 },
      ),
    ).rejects.toThrow("maxBatchRows must be an integer between 1 and");
    expect(factoryCalls).toBe(0);
  });

  it("rejects over-ceiling per-query and completion timeout arguments", async () => {
    // Both are passed straight to setTimeout, so above the host ceiling the
    // delay is clamped to ~1ms and the longest budget becomes the shortest.
    const timerCeiling = 0x7fffffff;
    const overTimerCeiling = timerCeiling + 1;
    const connection = new FakeConnection();
    const session = createQwpEgressSession(connection, {});
    connection.receive(serverInfo());
    await session.ready;

    await expect(
      session.query("select 1", { timeoutMs: overTimerCeiling }),
    ).rejects.toThrow(
      `timeoutMs must be a non-negative finite number no greater than ${timerCeiling}`,
    );
    // The rejected query must not have claimed the single active slot.
    const query = await session.query("select 1", { timeoutMs: timerCeiling });
    await expect(query.awaitCompletion(overTimerCeiling)).rejects.toThrow(
      `completion timeoutMs must be a non-negative finite number no greater than ${timerCeiling}`,
    );
    // The inclusive ceiling and zero stay legal on the same call.
    await expect(query.awaitCompletion(0)).resolves.toBe(false);

    connection.receive(resultEnd(query.requestId, 0n, 0n));
    await query.completion;
    await session.close();
  });

  it("enforces its maxBatchRows on the batches a query receives", async () => {
    // The session has to hand its own request down to the decoder; otherwise
    // the bound exists only as a header on the wire.
    const connection = new FakeConnection();
    const session = createQwpEgressSession(connection, { maxBatchRows: 1024 });
    connection.receive(serverInfo());
    await session.ready;

    const query = await session.query("select * from x");
    connection.receive(compressedAllNullBatch(4096, 4, 0n));

    const consume = async () => {
      for await (const batch of query) void batch;
    };
    await expect(consume()).rejects.toThrow(
      /declares 4096 rows, above the 1024 this client requested/,
    );
    await session.close().catch(() => undefined);
  });

  it("closes the transport when SERVER_INFO does not arrive", async () => {
    vi.useFakeTimers();
    try {
      const connection = new FakeConnection();
      const session = createQwpEgressSession(connection, {
        serverInfoTimeoutMs: 25,
      });
      const ready = session.ready.catch((error: unknown) => error);

      await vi.advanceTimersByTimeAsync(25);
      await expect(ready).resolves.toEqual(
        expect.objectContaining({
          message: "timed out waiting for QWP SERVER_INFO",
        }),
      );
      expect(connection.closeCalls).toEqual([
        { code: 1002, reason: "missing QWP SERVER_INFO" },
      ]);
      await expect(session.closed).resolves.toMatchObject({ code: 1002 });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses the Java-compatible SERVER_INFO timeout by default", async () => {
    vi.useFakeTimers();
    try {
      const connection = new FakeConnection();
      const session = createQwpEgressSession(connection);
      const ready = session.ready.catch((error: unknown) => error);

      expect(QWP_DEFAULT_EGRESS_SERVER_INFO_TIMEOUT_MS).toBe(5_000);
      await vi.advanceTimersByTimeAsync(4_999);
      expect(connection.closeCalls).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await expect(ready).resolves.toMatchObject({
        message: "timed out waiting for QWP SERVER_INFO",
      });
      expect(connection.closeCalls).toEqual([
        { code: 1002, reason: "missing QWP SERVER_INFO" },
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("close interrupts an egress request whose send has not settled", async () => {
    const connection = new FakeConnection();
    const session = createQwpEgressSession(connection);
    connection.receive(serverInfo());
    await session.ready;
    let rejectSend!: (error: Error) => void;
    connection.onSend = () =>
      new Promise<void>((_resolve, reject) => {
        rejectSend = reject;
      });
    connection.onClose = () => rejectSend(new Error("transport closed"));
    const querying = session.query("select 1").catch((error: unknown) => error);
    await vi.waitFor(() => expect(connection.sent).toHaveLength(1));

    await expect(session.close()).resolves.toBeUndefined();
    await expect(querying).resolves.toEqual(
      expect.objectContaining({ message: "transport closed" }),
    );
  });

  it("waits for SERVER_INFO and streams a typed query result", async () => {
    const connection = new FakeConnection();
    const session = createQwpEgressSession(connection);
    connection.receive(serverInfo());
    await expect(session.ready).resolves.toMatchObject({
      kind: "server-info",
      clusterId: "cluster",
    });

    const query = await session.query("select * from x");
    const request = new QwpByteReader(connection.sent[0]);
    expect(request.readUint8()).toBe(QWP_EGRESS_MESSAGE.QUERY_REQUEST);
    expect(request.readBigUint64()).toBe(0n);
    const sqlLength = Number(readQwpVarint(request));
    expect(request.readUtf8(sqlLength)).toBe("select * from x");

    connection.receive(firstResultBatch());
    connection.receive(resultEnd());
    const batches = [];
    for await (const batch of query) batches.push(batch);
    expect(batches).toHaveLength(1);
    await expect(query.completion).resolves.toMatchObject({
      kind: "result-end",
      totalRows: 3n,
    });
    await session.close();
  });

  it("streams a VARCHAR value that is not valid UTF-8 and keeps the connection", async () => {
    // QuestDB returns the bytes a Latin-1 source stored, as `/exec` does. They
    // decode with U+FFFD, rather than failing the query as a protocol error
    // and closing the connection under every other query of the session.
    const connection = new FakeConnection();
    const session = createQwpEgressSession(connection);
    connection.receive(serverInfo());
    await session.ready;

    const query = await session.query("select v from t");
    connection.receive(
      variableWidthResultBatch(query.requestId, "v", QWP_COLUMN_TYPE.VARCHAR, [
        Uint8Array.of(0x63, 0x61, 0x66, 0xe9), // "café" in Latin-1
      ]),
    );
    connection.receive(resultEnd(query.requestId, 1n));
    const values: QwpResultValue[] = [];
    for await (const batch of query) values.push(...batch.columns[0].values);
    expect(values).toEqual(["caf\uFFFD"]);
    await expect(query.completion).resolves.toMatchObject({
      kind: "result-end",
    });

    const next = await session.query("select 1");
    connection.receive(resultEnd(next.requestId, 0n, 0n));
    await expect(next.completion).resolves.toMatchObject({
      kind: "result-end",
    });
    expect(connection.closeCalls).toEqual([]);
    await session.close();
  });

  it("reports an error that quotes a string cut inside a surrogate pair", async () => {
    // As `insert into prices select left(label, 4) from items` fails when the
    // text is no number: the message quotes "ok " and half of an emoji, which
    // QuestDB sends as three bytes that are not UTF-8.
    const connection = new FakeConnection();
    const session = createQwpEgressSession(connection);
    connection.receive(serverInfo());
    await session.ready;

    const query = await session.query(
      "insert into prices select left(label, 4) from items",
    );
    connection.receive(
      queryError(
        query.requestId,
        Uint8Array.of(0x60, 0x6f, 0x6b, 0x20, 0xed, 0xa0, 0xbd, 0x60),
      ),
    );
    await expect(query.completion).rejects.toMatchObject({
      name: "QwpEgressQueryError",
      status: QWP_STATUS.PARSE_ERROR,
      message: "`ok \uFFFD\uFFFD\uFFFD`",
    });

    // It ended the query, not the connection.
    const next = await session.query("select 1");
    connection.receive(resultEnd(next.requestId, 0n, 0n));
    await expect(next.completion).resolves.toMatchObject({
      kind: "result-end",
    });
    expect(connection.closeCalls).toEqual([]);
    await session.close();
  });

  it("silently omits resetDictionary when QUERY_FLAGS is unavailable", async () => {
    const captureRequest = async (
      capabilities: number,
      resetDictionary: boolean,
    ): Promise<Uint8Array> => {
      const connection = new FakeConnection();
      const session = createQwpEgressSession(connection);
      connection.receive(serverInfo(capabilities));
      const query = await session.query("select 1", { resetDictionary });
      connection.receive(resultEnd(query.requestId, 0n, 0n));
      await query.completion;
      await session.close();
      return connection.sent[0];
    };

    const legacyBaseline = await captureRequest(0, false);
    const legacyReset = await captureRequest(0, true);
    expect(legacyReset).toEqual(legacyBaseline);

    const capableBaseline = await captureRequest(
      QWP_EGRESS_CAPABILITY.QUERY_FLAGS,
      false,
    );
    const capableReset = await captureRequest(
      QWP_EGRESS_CAPABILITY.QUERY_FLAGS,
      true,
    );
    expect(capableReset).toHaveLength(capableBaseline.byteLength + 1);
    expect(capableReset.subarray(0, capableBaseline.byteLength)).toEqual(
      capableBaseline,
    );
    expect(capableReset.at(-1)).toBe(QWP_QUERY_FLAG_RESET_DICTIONARY);
  });

  it("automatically replenishes credit after the consumer advances", async () => {
    const connection = new FakeConnection();
    const session = createQwpEgressSession(connection);
    connection.receive(serverInfo());
    const query = await session.query("select * from x", {
      initialCredit: 64,
    });
    const resultFrame = firstResultBatch(query.requestId);
    connection.receive(resultFrame);

    const iterator = query[Symbol.asyncIterator]();
    const first = await iterator.next();
    expect(first.done).toBe(false);
    expect(first.value?.rowCount).toBe(3);
    expect(connection.sent).toHaveLength(1);

    const next = iterator.next();
    await vi.waitFor(() => expect(connection.sent).toHaveLength(2));
    const credit = new QwpByteReader(connection.sent[1]);
    expect(credit.readUint8()).toBe(QWP_EGRESS_MESSAGE.CREDIT);
    expect(credit.readBigUint64()).toBe(query.requestId);
    expect(readQwpVarint(credit)).toBe(BigInt(resultFrame.byteLength));
    expect(credit.remaining).toBe(0);

    connection.receive(resultEnd(query.requestId));
    await expect(next).resolves.toEqual({ value: undefined, done: true });
    await query.completion;
    await session.close();
  });

  it("serializes concurrent iterator advances before replenishing credit", async () => {
    const connection = new FakeConnection();
    const session = createQwpEgressSession(connection);
    connection.receive(serverInfo());
    const query = await session.query("select * from x", {
      initialCredit: 64,
    });
    const message = decodeQwpEgressMessage(firstResultBatch(query.requestId));
    if (message.kind !== "result-batch") throw new Error("unexpected message");
    const batch = new QwpResultBatchDecoder().decode(message);
    for (const creditBytes of [101, 202, 303]) {
      await expect(query.reserveMaterializedBatch()).resolves.toBe("reserved");
      query.pushReserved(batch, creditBytes);
    }

    const iterator = query[Symbol.asyncIterator]();
    const [first, second] = await Promise.all([
      iterator.next(),
      iterator.next(),
    ]);
    expect(first.done).toBe(false);
    expect(second.done).toBe(false);
    expect(connection.sent).toHaveLength(2);
    const firstCredit = new QwpByteReader(connection.sent[1]);
    expect(firstCredit.readUint8()).toBe(QWP_EGRESS_MESSAGE.CREDIT);
    expect(firstCredit.readBigUint64()).toBe(query.requestId);
    expect(readQwpVarint(firstCredit)).toBe(101n);
    expect(firstCredit.remaining).toBe(0);

    await expect(iterator.next()).resolves.toMatchObject({ done: false });
    expect(connection.sent).toHaveLength(3);
    const secondCredit = new QwpByteReader(connection.sent[2]);
    expect(secondCredit.readUint8()).toBe(QWP_EGRESS_MESSAGE.CREDIT);
    expect(secondCredit.readBigUint64()).toBe(query.requestId);
    expect(readQwpVarint(secondCredit)).toBe(202n);
    expect(secondCredit.remaining).toBe(0);

    // The same decoded batch is pushed three times through the internal
    // reservation API, so the last sequence the query saw is still batch 0.
    connection.receive(resultEnd(query.requestId, 9n, 0n));
    await query.completion;
    await session.close();
  });

  it("bounds reusable views to an awaited callback and then replenishes credit", async () => {
    const connection = new FakeConnection();
    const session = createQwpEgressSession(connection);
    connection.receive(serverInfo());

    let enterHandler!: () => void;
    const handlerEntered = new Promise<void>((resolve) => {
      enterHandler = resolve;
    });
    let releaseHandler!: () => void;
    const handlerReleased = new Promise<void>((resolve) => {
      releaseHandler = resolve;
    });
    let delivered: QwpResultBatchView | undefined;
    let retainedRows: readonly (readonly unknown[])[] = [];
    const query = await session.queryViews(
      "select * from x",
      async (batch, control) => {
        delivered = batch;
        expect(control.requestId).toBe(batch.requestId);
        expect("completion" in control).toBe(false);
        expect(batch.valid).toBe(true);
        expect(batch.column(0).getInt(2)).toBe(9);
        retainedRows = [...batch.materialize().rows()];
        enterHandler();
        await handlerReleased;
        expect(batch.valid).toBe(true);
      },
      { initialCredit: 64 },
    );
    const resultFrame = firstResultBatch(query.requestId);
    connection.receive(resultFrame);

    await handlerEntered;
    expect(connection.sent).toHaveLength(1);
    releaseHandler();
    await vi.waitFor(() => expect(connection.sent).toHaveLength(2));
    expect(delivered!.valid).toBe(false);
    expect(() => delivered!.column(0)).toThrow(/no longer valid/i);
    expect(retainedRows[2]).toEqual([9, "", "alpha", 300n]);

    const credit = new QwpByteReader(connection.sent[1]);
    expect(credit.readUint8()).toBe(QWP_EGRESS_MESSAGE.CREDIT);
    expect(credit.readBigUint64()).toBe(query.requestId);
    expect(readQwpVarint(credit)).toBe(BigInt(resultFrame.byteLength));
    connection.receive(resultEnd(query.requestId));
    await expect(query.completion).resolves.toMatchObject({ totalRows: 3n });
    await session.close();
  });

  it("decodes reusable views ahead through a bounded slot pool", async () => {
    const decodeView = vi.spyOn(QwpResultBatchDecoder.prototype, "decodeView");
    const connection = new FakeConnection();
    const session = createQwpEgressSession(connection, {
      initialCredit: 0,
      bufferPoolSize: 2,
    });
    connection.receive(serverInfo());

    const entered: number[] = [];
    const releases: Array<() => void> = [];
    const delivered: QwpResultBatchView[] = [];
    try {
      const query = await session.queryViews(
        "select * from x",
        async (batch) => {
          const sequence = Number(batch.batchSequence);
          delivered.push(batch);
          entered.push(sequence);
          await new Promise<void>((resolve) => {
            releases[sequence] = resolve;
          });
        },
      );

      connection.receive(emptyResultBatch(query.requestId, 0));
      connection.receive(emptyResultBatch(query.requestId, 1));
      connection.receive(emptyResultBatch(query.requestId, 2));
      connection.receive(resultEnd(query.requestId, 0n, 2n));

      await vi.waitFor(() => expect(decodeView).toHaveBeenCalledTimes(2));
      expect(entered).toEqual([0]);
      await Promise.resolve();
      expect(decodeView).toHaveBeenCalledTimes(2);

      releases[0]();
      await vi.waitFor(() => {
        expect(decodeView).toHaveBeenCalledTimes(3);
        expect(entered).toEqual([0, 1]);
      });

      releases[1]();
      await vi.waitFor(() => expect(entered).toEqual([0, 1, 2]));
      expect(new Set(delivered).size).toBe(2);

      releases[2]();
      await expect(query.completion).resolves.toMatchObject({ totalRows: 0n });
    } finally {
      decodeView.mockRestore();
      await session.close();
    }
  });

  it("cancels and drains when a result-view callback fails", async () => {
    const connection = new FakeConnection();
    const session = createQwpEgressSession(connection);
    connection.receive(serverInfo());
    const handlerError = new Error("consumer failed");
    let delivered: QwpResultBatchView | undefined;
    const query = await session.queryViews("select * from x", (batch) => {
      delivered = batch;
      throw handlerError;
    });

    connection.receive(firstResultBatch(query.requestId));
    await expect(query.completion).rejects.toBe(handlerError);
    await vi.waitFor(() => expect(connection.sent).toHaveLength(2));
    expect(delivered!.valid).toBe(false);
    const cancel = new QwpByteReader(connection.sent[1]);
    expect(cancel.readUint8()).toBe(QWP_EGRESS_MESSAGE.CANCEL);
    expect(cancel.readBigUint64()).toBe(query.requestId);

    connection.receive(
      queryError(query.requestId, "cancelled by client", QWP_STATUS.CANCELLED),
    );
    await Promise.resolve();
    await Promise.resolve();
    const next = await session.query("select 2");
    connection.receive(resultEnd(next.requestId, 0n, 0n));
    await next.completion;
    await session.close();
  });

  it("keeps a query error ordered after an active result-view callback", async () => {
    const connection = new FakeConnection();
    const session = createQwpEgressSession(connection);
    connection.receive(serverInfo());

    let releaseHandler!: () => void;
    const handlerReleased = new Promise<void>((resolve) => {
      releaseHandler = resolve;
    });
    let delivered: QwpResultBatchView | undefined;
    let enterHandler!: () => void;
    const handlerEntered = new Promise<void>((resolve) => {
      enterHandler = resolve;
    });
    const query = await session.queryViews("select * from x", async (batch) => {
      delivered = batch;
      enterHandler();
      await handlerReleased;
      expect(batch.valid).toBe(true);
    });

    connection.receive(firstResultBatch(query.requestId));
    connection.receive(queryError(query.requestId, "query failed"));
    await handlerEntered;

    await expect(session.query("select 2")).rejects.toThrow(
      "a QWP query is already active",
    );
    expect(delivered!.valid).toBe(true);

    releaseHandler();
    await expect(query.completion).rejects.toMatchObject({
      name: "QwpEgressQueryError",
      message: "query failed",
    });
    expect(delivered!.valid).toBe(false);

    const next = await session.query("select 2");
    connection.receive(resultEnd(next.requestId, 0n, 0n));
    await next.completion;
    await session.close();
  });

  it("bounds close() on a view callback that is still in flight", async () => {
    // closeNow() clears the SERVER_INFO timer, the cancel drain and the active
    // query's own timeout, then awaited the view drain and the receive loop --
    // both of which park on the user's batch callback. A handler that never
    // settled therefore made close() never settle either, so a SIGTERM
    // shutdown hung with the socket already closed. cancelDrainTimeoutMs is
    // the documented ceiling on draining a closing query session, so it bounds
    // these too; the handler is abandoned rather than awaited.
    const connection = new FakeConnection();
    const session = createQwpEgressSession(connection, {
      cancelDrainTimeoutMs: 100,
    });
    connection.receive(serverInfo());

    let enterHandler!: () => void;
    const handlerEntered = new Promise<void>((resolve) => {
      enterHandler = resolve;
    });
    let releaseHandler!: () => void;
    const handlerReleased = new Promise<void>((resolve) => {
      releaseHandler = resolve;
    });
    const query = await session.queryViews("select * from x", async () => {
      enterHandler();
      await handlerReleased;
    });
    connection.receive(firstResultBatch(query.requestId));
    await handlerEntered;

    const startedAt = Date.now();
    await session.close();
    expect(Date.now() - startedAt).toBeLessThan(3_000);
    expect(connection.closeCalls.length).toBe(1);

    // The abandoned handler settling afterwards must not throw into the void.
    releaseHandler();
    await expect(query.completion).rejects.toBeDefined();
  });

  it("does not clear the delta symbol dictionary under a live view callback", async () => {
    // A server-initiated CACHE_RESET cleared the connection symbol dictionary
    // in place immediately. Delta-mode views alias that array and resolve their
    // cells lazily, so a reset arriving mid-callback turned live SYMBOL cells to
    // undefined. The reset must drain in-flight views first, as its
    // client-initiated sibling does.
    const connection = new FakeConnection();
    const session = createQwpEgressSession(connection);
    connection.receive(serverInfo());

    let enterHandler!: () => void;
    const handlerEntered = new Promise<void>((resolve) => {
      enterHandler = resolve;
    });
    let releaseHandler!: () => void;
    const handlerReleased = new Promise<void>((resolve) => {
      releaseHandler = resolve;
    });
    const before: unknown[] = [];
    const after: unknown[] = [];
    const query = await session.queryViews("select * from x", async (batch) => {
      // Column 2 is the delta SYMBOL column [alpha, beta] with ids [0, 1, 0].
      for (let row = 0; row < 3; row++)
        before.push(batch.row(row).getSymbol(2));
      enterHandler();
      await handlerReleased;
      for (let row = 0; row < 3; row++) after.push(batch.row(row).getSymbol(2));
    });

    connection.receive(firstResultBatch(query.requestId));
    await handlerEntered;

    // Inject the reset while the callback is parked reading the aliased dict.
    connection.receive(cacheReset(QWP_RESET_MASK_DICTIONARY));
    connection.receive(resultEnd(query.requestId, 3n));
    await Promise.resolve();
    await Promise.resolve();

    releaseHandler();
    await query.completion;

    expect(before).toEqual(["alpha", "beta", "alpha"]);
    expect(after).toEqual(["alpha", "beta", "alpha"]);
    await session.close();
  });

  it("defaults to Java-compatible unbounded credit and allows a bounded override", async () => {
    const connection = new FakeConnection();
    const session = createQwpEgressSession(connection);
    connection.receive(serverInfo());
    const query = await session.query("select * from x");
    const request = new QwpByteReader(connection.sent[0]);
    expect(request.readUint8()).toBe(QWP_EGRESS_MESSAGE.QUERY_REQUEST);
    expect(request.readBigUint64()).toBe(query.requestId);
    const sqlLength = Number(readQwpVarint(request));
    request.readBytes(sqlLength);
    expect(readQwpVarint(request)).toBe(
      BigInt(QWP_DEFAULT_EGRESS_INITIAL_CREDIT),
    );
    expect(QWP_DEFAULT_EGRESS_INITIAL_CREDIT).toBe(0);

    const resultFrame = firstResultBatch(query.requestId);
    connection.receive(resultFrame);
    const iterator = query[Symbol.asyncIterator]();
    await iterator.next();
    const next = iterator.next();
    await Promise.resolve();
    expect(connection.sent).toHaveLength(1);
    connection.receive(resultEnd(query.requestId));
    await next;
    await query.completion;
    await session.close();

    const boundedConnection = new FakeConnection();
    const bounded = createQwpEgressSession(boundedConnection, {
      initialCredit: 64,
    });
    boundedConnection.receive(serverInfo());
    const boundedQuery = await bounded.query("select 1");
    const boundedRequest = new QwpByteReader(boundedConnection.sent[0]);
    boundedRequest.readUint8();
    boundedRequest.readBigUint64();
    const boundedSqlLength = Number(readQwpVarint(boundedRequest));
    boundedRequest.readBytes(boundedSqlLength);
    expect(readQwpVarint(boundedRequest)).toBe(64n);
    boundedConnection.receive(resultEnd(boundedQuery.requestId, 0n, 0n));
    await boundedQuery.completion;
    await bounded.close();
  });

  it("bounds decoded materialized batches when wire credit is unbounded", async () => {
    const connection = new FakeConnection();
    const session = createQwpEgressSession(connection, {
      initialCredit: 0,
      bufferPoolSize: 2,
    });
    connection.receive(serverInfo());
    const query = await session.query("select * from x");
    connection.receive(emptyResultBatch(query.requestId, 0));
    connection.receive(emptyResultBatch(query.requestId, 1));
    connection.receive(emptyResultBatch(query.requestId, 2));
    connection.receive(resultEnd(query.requestId, 0n, 2n));

    let completed = false;
    void query.completion.then(() => {
      completed = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(completed).toBe(false);

    const iterator = query[Symbol.asyncIterator]();
    await expect(iterator.next()).resolves.toMatchObject({ done: false });
    await expect(query.completion).resolves.toMatchObject({ totalRows: 0n });
    await expect(iterator.next()).resolves.toMatchObject({ done: false });
    await expect(iterator.next()).resolves.toMatchObject({ done: false });
    await expect(iterator.next()).resolves.toEqual({
      value: undefined,
      done: true,
    });
    expect(connection.sent).toHaveLength(1);
    await session.close();
  });

  it("interrupts a materialized-buffer wait during close", async () => {
    const connection = new FakeConnection();
    const session = createQwpEgressSession(connection, {
      initialCredit: 0,
      bufferPoolSize: 1,
    });
    connection.receive(serverInfo());
    const query = await session.query("select * from x");
    connection.receive(emptyResultBatch(query.requestId, 0));
    connection.receive(emptyResultBatch(query.requestId, 1));

    await expect(session.close()).resolves.toBeUndefined();
    await expect(query.completion).rejects.toMatchObject({
      name: "QwpEgressSessionClosedError",
    });
  });

  it("uses compressed RESULT_BATCH wire bytes for automatic credit", async () => {
    const connection = new FakeConnection();
    const session = createQwpEgressSession(connection);
    connection.receive(serverInfo());
    const query = await session.query("select 42", { initialCredit: 1 });
    const resultFrame = compressedIntResultBatch(query.requestId);
    connection.receive(resultFrame);

    const iterator = query[Symbol.asyncIterator]();
    await iterator.next();
    const next = iterator.next();
    await vi.waitFor(() => expect(connection.sent).toHaveLength(2));
    const credit = new QwpByteReader(connection.sent[1]);
    expect(credit.readUint8()).toBe(QWP_EGRESS_MESSAGE.CREDIT);
    expect(credit.readBigUint64()).toBe(query.requestId);
    expect(readQwpVarint(credit)).toBe(BigInt(resultFrame.byteLength));

    connection.receive(resultEnd(query.requestId, 100n));
    await next;
    await query.completion;
    await session.close();
  });

  it("allows automatic credit replenishment to be disabled", async () => {
    const connection = new FakeConnection();
    const session = createQwpEgressSession(connection);
    connection.receive(serverInfo());
    const query = await session.query("select * from x", {
      initialCredit: 64,
      autoCredit: false,
    });
    connection.receive(firstResultBatch(query.requestId));

    const iterator = query[Symbol.asyncIterator]();
    await iterator.next();
    const next = iterator.next();
    await Promise.resolve();
    expect(connection.sent).toHaveLength(1);

    await query.grantCredit(64);
    expect(connection.sent).toHaveLength(2);
    connection.receive(resultEnd(query.requestId));
    await next;
    await query.completion;
    await session.close();
  });

  it("cancels and retires a query when result iteration is abandoned", async () => {
    const connection = new FakeConnection();
    const session = createQwpEgressSession(connection);
    connection.receive(serverInfo());
    const query = await session.query("select * from x", {
      initialCredit: 64,
    });
    const resultFrame = firstResultBatch(query.requestId);
    connection.receive(resultFrame);

    let batches = 0;
    for await (const _batch of query) {
      batches++;
      break;
    }

    expect(batches).toBe(1);
    await expect(query.completion).rejects.toMatchObject({
      name: "QwpEgressQueryAbandonedError",
      requestId: query.requestId,
    } satisfies Partial<QwpEgressQueryAbandonedError>);
    expect(connection.sent).toHaveLength(3);
    const cancel = new QwpByteReader(connection.sent[1]);
    expect(cancel.readUint8()).toBe(QWP_EGRESS_MESSAGE.CANCEL);
    expect(cancel.readBigUint64()).toBe(query.requestId);
    const credit = new QwpByteReader(connection.sent[2]);
    expect(credit.readUint8()).toBe(QWP_EGRESS_MESSAGE.CREDIT);
    expect(credit.readBigUint64()).toBe(query.requestId);
    expect(readQwpVarint(credit)).toBe(BigInt(resultFrame.byteLength));

    // The abandoned query still drains on the connection. The next query waits
    // for that instead of failing, as the loop above has already returned.
    const querying = session.query("select 2");
    await Promise.resolve();
    await Promise.resolve();
    expect(connection.sent).toHaveLength(3);
    connection.receive(
      queryError(query.requestId, "cancelled by client", QWP_STATUS.CANCELLED),
    );
    const nextQuery = await querying;
    expect(connection.sent).toHaveLength(4);
    connection.receive(resultEnd(nextQuery.requestId, 0n, 0n));
    await nextQuery.completion;
    await session.close();
  });

  it("keeps the connection dictionary in sync across a retired query", async () => {
    // The symbol dictionary is connection-scoped and cumulative: the server
    // numbers entries from where the previous batch left off, on the
    // connection rather than on the query. Batches for a retired query were
    // dropped without being read at all, so the entries they carried never
    // reached the decoder -- and resetQuerySchema() deliberately keeps the
    // dictionary across queries, so the gap surfaced on the *next* query as
    // "delta symbol dictionary is out of sync", naming data the caller never
    // asked for. Breaking out of the documented `for await` loop is enough to
    // reach it.
    const connection = new FakeConnection();
    const session = createQwpEgressSession(connection);
    connection.receive(serverInfo());

    const query = await session.query("select * from x", {
      initialCredit: 64,
    });
    connection.receive(firstResultBatch(query.requestId)); // dictionary [alpha, beta]
    for await (const _batch of query) break;

    // A batch still in flight when the break retired the query. Its rows are
    // discarded, but it carries dictionary entry 2.
    connection.receive(symbolDeltaBatch(query.requestId, 1, 2, ["gamma"], 2));
    connection.receive(
      queryError(query.requestId, "cancelled by client", QWP_STATUS.CANCELLED),
    );
    await expect(query.completion).rejects.toMatchObject({
      name: "QwpEgressQueryAbandonedError",
    });
    await Promise.resolve();
    await Promise.resolve();

    // The next query continues the same dictionary at entry 3.
    const next = await session.query("select * from y");
    connection.receive(symbolDeltaBatch(next.requestId, 0, 3, ["delta"], 3));
    connection.receive(resultEnd(next.requestId, 1n));

    const decoded = [];
    for await (const batch of next) decoded.push(batch);
    await next.completion;
    // Resolving id 3 proves gamma was absorbed: without it the id would be
    // off by one, and the batch would not have decoded at all.
    expect(decoded.map((batch) => batch.columns[0].values)).toEqual([
      ["delta"],
    ]);
    await session.close();
  });

  it("bounds completion waiting without cancelling the query", async () => {
    vi.useFakeTimers();
    try {
      const connection = new FakeConnection();
      const session = createQwpEgressSession(connection);
      connection.receive(serverInfo());
      const query = await session.query("select * from slow_table");

      expect(query.isDone()).toBe(false);
      await expect(query.awaitCompletion(0)).resolves.toBe(false);
      const waiting = query.awaitCompletion(25);
      await vi.advanceTimersByTimeAsync(25);
      await expect(waiting).resolves.toBe(false);
      expect(query.isDone()).toBe(false);
      expect(connection.sent).toHaveLength(1);
      await expect(session.query("select 2")).rejects.toThrow(
        "a QWP query is already active",
      );

      connection.receive(resultEnd(query.requestId, 0n, 0n));
      await query.completion;
      expect(query.isDone()).toBe(true);
      await expect(query.awaitCompletion(0)).resolves.toBe(true);
      expect(connection.sent).toHaveLength(1);
      await expect(query.awaitCompletion(-1)).rejects.toThrow(
        "completion timeoutMs must be a non-negative finite number",
      );

      const failed = await session.query("broken sql");
      const failureWait = failed.awaitCompletion(25);
      connection.receive(queryError(failed.requestId, "bad syntax"));
      await expect(failureWait).rejects.toMatchObject({
        name: "QwpEgressQueryError",
        message: "bad syntax",
      });
      expect(failed.isDone()).toBe(true);
      await session.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels a query at its timeout and reports it once the server ends it", async () => {
    vi.useFakeTimers();
    try {
      const connection = new FakeConnection();
      const session = createQwpEgressSession(connection, {
        queryTimeoutMs: 25,
      });
      connection.receive(serverInfo());
      const query = await session.query(
        "select * from long_sequence(1000000)",
        {
          initialCredit: 64,
        },
      );
      let settled = false;
      const next = query[Symbol.asyncIterator]()
        .next()
        .catch((error: unknown) => error)
        .finally(() => {
          settled = true;
        });

      await vi.advanceTimersByTimeAsync(25);

      // CANCEL goes out at the deadline, but the outcome waits for the server.
      expect(connection.sent).toHaveLength(3);
      const cancel = new QwpByteReader(connection.sent[1]);
      expect(cancel.readUint8()).toBe(QWP_EGRESS_MESSAGE.CANCEL);
      expect(cancel.readBigUint64()).toBe(query.requestId);
      expect(cancel.remaining).toBe(0);
      // Nothing was buffered, so the credit following the CANCEL is a single
      // byte: enough to resume a stream parked on exhausted credit, which is
      // when QuestDB acts on a CANCEL.
      const wake = new QwpByteReader(connection.sent[2]);
      expect(wake.readUint8()).toBe(QWP_EGRESS_MESSAGE.CREDIT);
      expect(wake.readBigUint64()).toBe(query.requestId);
      expect(readQwpVarint(wake)).toBe(1n);
      expect(settled).toBe(false);
      expect(query.isDone()).toBe(false);
      // Still running on the connection, so another query is refused.
      await expect(session.query("select 2")).rejects.toThrow(
        "a QWP query is already active",
      );

      // A batch past the deadline is withheld, and its credit goes back.
      const lateBatch = firstResultBatch(query.requestId);
      connection.receive(lateBatch);
      await vi.waitFor(() => expect(connection.sent).toHaveLength(4));
      const drainCredit = new QwpByteReader(connection.sent[3]);
      expect(drainCredit.readUint8()).toBe(QWP_EGRESS_MESSAGE.CREDIT);
      expect(drainCredit.readBigUint64()).toBe(query.requestId);
      expect(readQwpVarint(drainCredit)).toBe(BigInt(lateBatch.byteLength));
      expect(settled).toBe(false);

      // The server honours the CANCEL, which the caller sees as the timeout.
      connection.receive(
        queryError(
          query.requestId,
          "cancelled by client",
          QWP_STATUS.CANCELLED,
        ),
      );
      await expect(next).resolves.toMatchObject({
        name: "QwpEgressQueryTimeoutError",
        requestId: query.requestId,
        timeoutMs: 25,
      } satisfies Partial<QwpEgressQueryTimeoutError>);
      await expect(query.completion).rejects.toBeInstanceOf(
        QwpEgressQueryTimeoutError,
      );

      const nextQuery = await session.query("select 2", { timeoutMs: 0 });
      connection.receive(resultEnd(nextQuery.requestId, 0n, 0n));
      await nextQuery.completion;
      expect(vi.getTimerCount()).toBe(0);
      await session.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("releases a timed-out caller after the grace period and gives up after another", async () => {
    vi.useFakeTimers();
    try {
      const connection = new FakeConnection();
      const session = createQwpEgressSession(connection, {
        queryTimeoutMs: 25,
        cancelDrainTimeoutMs: 50,
      });
      connection.receive(serverInfo());
      const query = await session.query("select * from long_sequence(1000000)");
      const completion = query.completion.catch((error: unknown) => error);

      await vi.advanceTimersByTimeAsync(25);
      expect(connection.sent.map((payload) => payload[0])).toEqual([
        QWP_EGRESS_MESSAGE.QUERY_REQUEST,
        QWP_EGRESS_MESSAGE.CANCEL,
      ]);
      await vi.advanceTimersByTimeAsync(49);
      expect(query.isDone()).toBe(false);

      // No answer within the grace period: the caller gets the timeout.
      await vi.advanceTimersByTimeAsync(1);
      await expect(completion).resolves.toMatchObject({
        name: "QwpEgressQueryTimeoutError",
        requestId: query.requestId,
        timeoutMs: 25,
      } satisfies Partial<QwpEgressQueryTimeoutError>);

      // The connection drains for one more period, and a new query waits for
      // it rather than failing.
      const next = session
        .query("select 2", { timeoutMs: 0 })
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(49);
      expect(connection.closeCalls).toEqual([]);
      expect(connection.sent).toHaveLength(2);

      await vi.advanceTimersByTimeAsync(1);
      expect(connection.closeCalls).toEqual([
        { code: 1011, reason: "QWP cancellation drain timed out" },
      ]);
      await expect(next).resolves.toMatchObject({
        name: "QwpEgressQueryCancelTimeoutError",
        requestId: query.requestId,
        timeoutMs: 50,
      } satisfies Partial<QwpEgressQueryCancelTimeoutError>);
      expect(connection.sent).toHaveLength(2);
      expect(vi.getTimerCount()).toBe(0);
      await session.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears a query deadline when the query completes", async () => {
    vi.useFakeTimers();
    try {
      const connection = new FakeConnection();
      const session = createQwpEgressSession(connection);
      connection.receive(serverInfo());
      const query = await session.query("select 1", { timeoutMs: 25 });
      connection.receive(resultEnd(query.requestId, 0n, 0n));
      await query.completion;
      expect(vi.getTimerCount()).toBe(0);

      await vi.advanceTimersByTimeAsync(25);
      expect(connection.sent).toHaveLength(1);
      await session.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a statement that completes past its timeout as done", async () => {
    // EXEC_DONE means the statement has taken effect. Reporting it as timed
    // out would invite a retry that applies it twice.
    vi.useFakeTimers();
    try {
      const connection = new FakeConnection();
      const session = createQwpEgressSession(connection);
      connection.receive(serverInfo());
      const query = await session.query("insert into t select * from src", {
        timeoutMs: 25,
      });

      await vi.advanceTimersByTimeAsync(25);
      expect(connection.sent[1][0]).toBe(QWP_EGRESS_MESSAGE.CANCEL);
      connection.receive(execDone(query.requestId, 42n));

      await expect(query.completion).resolves.toMatchObject({
        kind: "exec-done",
        rowsAffected: 42n,
      });
      expect(vi.getTimerCount()).toBe(0);
      await session.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("completes a result that ends past its timeout with nothing withheld", async () => {
    vi.useFakeTimers();
    try {
      const connection = new FakeConnection();
      const session = createQwpEgressSession(connection);
      connection.receive(serverInfo());
      const query = await session.query("select * from x", { timeoutMs: 25 });
      const iterator = query[Symbol.asyncIterator]();
      connection.receive(firstResultBatch(query.requestId));
      await expect(iterator.next()).resolves.toMatchObject({ done: false });

      await vi.advanceTimersByTimeAsync(25);
      // Every batch reached the consumer before the deadline, so the end of
      // the stream completes the result.
      connection.receive(resultEnd(query.requestId));
      await expect(iterator.next()).resolves.toEqual({
        value: undefined,
        done: true,
      });
      await expect(query.completion).resolves.toMatchObject({
        kind: "result-end",
        totalRows: 3n,
      });
      await session.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports the timeout for a result that lost a batch to it", async () => {
    vi.useFakeTimers();
    try {
      const connection = new FakeConnection();
      const session = createQwpEgressSession(connection);
      connection.receive(serverInfo());
      const query = await session.query("select * from x", {
        timeoutMs: 25,
        initialCredit: 4096,
      });
      // Decoded and queued, but not consumed before the deadline.
      const queued = firstResultBatch(query.requestId);
      connection.receive(queued);
      await vi.advanceTimersByTimeAsync(10);
      expect(connection.sent).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(15);
      // The deadline drops the queued batch and returns its credit.
      expect(connection.sent.map((payload) => payload[0])).toEqual([
        QWP_EGRESS_MESSAGE.QUERY_REQUEST,
        QWP_EGRESS_MESSAGE.CANCEL,
        QWP_EGRESS_MESSAGE.CREDIT,
      ]);
      const credit = new QwpByteReader(connection.sent[2]);
      credit.readUint8();
      expect(credit.readBigUint64()).toBe(query.requestId);
      expect(readQwpVarint(credit)).toBe(BigInt(queued.byteLength));

      // The server finished just past the deadline, but the consumer is
      // missing rows, so the outcome is the timeout.
      connection.receive(resultEnd(query.requestId));
      const consumed: unknown[] = [];
      await expect(
        (async () => {
          for await (const batch of query) consumed.push(batch);
        })(),
      ).rejects.toBeInstanceOf(QwpEgressQueryTimeoutError);
      expect(consumed).toEqual([]);
      await expect(query.completion).rejects.toBeInstanceOf(
        QwpEgressQueryTimeoutError,
      );
      await session.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports the timeout for a result whose batch arrives after it", async () => {
    vi.useFakeTimers();
    try {
      const connection = new FakeConnection();
      const session = createQwpEgressSession(connection);
      connection.receive(serverInfo());
      const query = await session.query("select * from x", { timeoutMs: 25 });

      await vi.advanceTimersByTimeAsync(25);
      expect(connection.sent.map((payload) => payload[0])).toEqual([
        QWP_EGRESS_MESSAGE.QUERY_REQUEST,
        QWP_EGRESS_MESSAGE.CANCEL,
      ]);
      // The server streamed the whole result before it read the CANCEL. The
      // batch is dropped unread, so the end of the stream reports the timeout,
      // not a row count that disagrees with the rows the consumer received.
      connection.receive(firstResultBatch(query.requestId));
      connection.receive(resultEnd(query.requestId));

      await expect(query.completion).rejects.toBeInstanceOf(
        QwpEgressQueryTimeoutError,
      );
      expect(connection.closeCalls).toEqual([]);
      await session.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("withholds result views decoded ahead of the timeout", async () => {
    vi.useFakeTimers();
    try {
      const connection = new FakeConnection();
      const session = createQwpEgressSession(connection);
      connection.receive(serverInfo());
      let releaseHandler!: () => void;
      const handlerReleased = new Promise<void>((resolve) => {
        releaseHandler = resolve;
      });
      const seen: bigint[] = [];
      const query = await session.queryViews(
        "select * from x",
        async (batch) => {
          seen.push(batch.batchSequence);
          await handlerReleased;
        },
        { timeoutMs: 25, initialCredit: 4096 },
      );
      const first = emptyResultBatch(query.requestId, 0);
      const second = emptyResultBatch(query.requestId, 1);
      connection.receive(first);
      connection.receive(second);
      await vi.advanceTimersByTimeAsync(10);
      // The first view is in the callback; the second is decoded ahead.
      expect(seen).toEqual([0n]);

      await vi.advanceTimersByTimeAsync(15);
      releaseHandler();
      await vi.advanceTimersByTimeAsync(0);
      // The callback that was running completes; the view queued behind it
      // never reaches the callback, and its credit is returned all the same.
      // The single byte ahead of both followed the CANCEL at the deadline,
      // while both views were still held.
      expect(seen).toEqual([0n]);
      const credits = connection.sent
        .filter((payload) => payload[0] === QWP_EGRESS_MESSAGE.CREDIT)
        .map((payload) => {
          const reader = new QwpByteReader(payload);
          reader.readUint8();
          reader.readBigUint64();
          return readQwpVarint(reader);
        });
      expect(credits).toEqual([
        1n,
        BigInt(first.byteLength),
        BigInt(second.byteLength),
      ]);

      connection.receive(resultEnd(query.requestId, 0n, 1n));
      await expect(query.completion).rejects.toBeInstanceOf(
        QwpEgressQueryTimeoutError,
      );
      await session.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports an application cancel that precedes the timeout as a cancellation", async () => {
    vi.useFakeTimers();
    try {
      const connection = new FakeConnection();
      const session = createQwpEgressSession(connection);
      connection.receive(serverInfo());
      const query = await session.query("select * from x", { timeoutMs: 25 });
      await query.cancel();

      await vi.advanceTimersByTimeAsync(25);
      // The deadline sends no second CANCEL.
      expect(connection.sent.map((payload) => payload[0])).toEqual([
        QWP_EGRESS_MESSAGE.QUERY_REQUEST,
        QWP_EGRESS_MESSAGE.CANCEL,
      ]);
      connection.receive(
        queryError(
          query.requestId,
          "cancelled by client",
          QWP_STATUS.CANCELLED,
        ),
      );
      await expect(query.completion).rejects.toMatchObject({
        name: "QwpEgressQueryError",
        status: QWP_STATUS.CANCELLED,
      } satisfies Partial<QwpEgressQueryError>);
      expect(vi.getTimerCount()).toBe(0);
      await session.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a cancelled result that ends after its timeout as a cancellation", async () => {
    // Without flow control QuestDB reads the CANCEL only once it has sent the
    // whole result, so a cancelled stream normally ends with RESULT_END. The
    // timeout expiring before that does not turn the application's
    // cancellation into a timeout.
    vi.useFakeTimers();
    try {
      const connection = new FakeConnection();
      const session = createQwpEgressSession(connection);
      connection.receive(serverInfo());
      const query = await session.query("select * from x", { timeoutMs: 25 });
      const completion = query.completion.catch((error: unknown) => error);
      await query.cancel();
      // Sent before the server read the CANCEL, so it is withheld.
      connection.receive(emptyResultBatch(query.requestId, 0));

      await vi.advanceTimersByTimeAsync(25);
      expect(query.isDone()).toBe(false);
      connection.receive(resultEnd(query.requestId, 0n, 0n));
      await expect(completion).resolves.toMatchObject({
        name: "QwpEgressQueryError",
        status: QWP_STATUS.CANCELLED,
        requestId: query.requestId,
      } satisfies Partial<QwpEgressQueryError>);
      expect(vi.getTimerCount()).toBe(0);
      await session.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends one CANCEL however a timed-out query is ended", async () => {
    vi.useFakeTimers();
    try {
      const connection = new FakeConnection();
      const session = createQwpEgressSession(connection);
      connection.receive(serverInfo());
      const query = await session.query("select * from x", { timeoutMs: 25 });
      const iterator = query[Symbol.asyncIterator]();

      await vi.advanceTimersByTimeAsync(25);
      // A late cancel, and breaking out of iteration, both find it cancelled.
      await query.cancel();
      await iterator.return!();
      await expect(query.completion).rejects.toBeInstanceOf(
        QwpEgressQueryAbandonedError,
      );
      expect(connection.sent.map((payload) => payload[0])).toEqual([
        QWP_EGRESS_MESSAGE.QUERY_REQUEST,
        QWP_EGRESS_MESSAGE.CANCEL,
      ]);
      connection.receive(
        queryError(
          query.requestId,
          "cancelled by client",
          QWP_STATUS.CANCELLED,
        ),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(vi.getTimerCount()).toBe(0);
      await session.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("withholds later batches once the application cancels and credits them behind the CANCEL", async () => {
    const connection = new FakeConnection();
    const session = createQwpEgressSession(connection);
    connection.receive(serverInfo());
    const query = await session.query("select * from x", {
      initialCredit: 4096,
    });
    const iterator = query[Symbol.asyncIterator]();
    const held = emptyResultBatch(query.requestId, 0);
    const queued = emptyResultBatch(query.requestId, 1);
    connection.receive(held);
    connection.receive(queued);
    await expect(iterator.next()).resolves.toMatchObject({ done: false });
    // Let the receive loop decode the second batch into the queue.
    await new Promise((resolve) => setTimeout(resolve, 0));

    await query.cancel();
    // The queued batch is dropped, and the credit of both -- the one the
    // consumer holds and the one it will never see -- follows the CANCEL.
    expect(sentKinds(connection)).toEqual([
      QWP_EGRESS_MESSAGE.QUERY_REQUEST,
      QWP_EGRESS_MESSAGE.CANCEL,
      QWP_EGRESS_MESSAGE.CREDIT,
    ]);
    expect(creditsSent(connection)).toEqual([
      BigInt(held.byteLength + queued.byteLength),
    ]);

    // A batch the server sent before it read the CANCEL is dropped and
    // credited as well, and a second cancel sends nothing.
    const late = emptyResultBatch(query.requestId, 2);
    connection.receive(late);
    await vi.waitFor(() => expect(connection.sent).toHaveLength(4));
    expect(creditsSent(connection)[1]).toBe(BigInt(late.byteLength));
    await query.cancel();
    expect(connection.sent).toHaveLength(4);

    const next = iterator.next();
    connection.receive(
      queryError(query.requestId, "cancelled by client", QWP_STATUS.CANCELLED),
    );
    await expect(next).rejects.toMatchObject({
      name: "QwpEgressQueryError",
      status: QWP_STATUS.CANCELLED,
      requestId: query.requestId,
    } satisfies Partial<QwpEgressQueryError>);
    await expect(query.completion).rejects.toBeInstanceOf(QwpEgressQueryError);

    const following = await session.query("select 2");
    connection.receive(resultEnd(following.requestId, 0n, 0n));
    await following.completion;
    expect(connection.closeCalls).toEqual([]);
    await session.close();
  });

  it.each([false, undefined] as const)(
    "resolves cancel when close races its follow-up CREDIT (reconnect: %s)",
    async (reconnect) => {
      const connection = new FakeConnection();
      connection.receive(serverInfo());
      const session = await connectQwpEgressSession(async () => connection, {
        reconnect,
      });
      let finishCancel!: () => void;
      try {
        const query = await session.query("select * from x", {
          initialCredit: 4096,
        });
        connection.onSend = (payload) => {
          if (payload[0] !== QWP_EGRESS_MESSAGE.CANCEL)
            return Promise.resolve();
          return new Promise<void>((resolve) => {
            finishCancel = resolve;
          });
        };
        const cancelling = query.cancel();
        await vi.waitFor(() => expect(connection.sent).toHaveLength(2));

        // The Node ws write callback and an application's nextTick close can
        // run in the same turn, before the CANCEL continuation queues CREDIT.
        finishCancel();
        const closing = session.close();
        await expect(cancelling).resolves.toBeUndefined();
        await closing;
        await expect(query.completion).rejects.toBeInstanceOf(
          QwpEgressSessionClosedError,
        );
        expect(sentKinds(connection)).toEqual([
          QWP_EGRESS_MESSAGE.QUERY_REQUEST,
          QWP_EGRESS_MESSAGE.CANCEL,
        ]);
      } finally {
        finishCancel?.();
        await session.close();
      }
    },
  );

  it("resolves cancel when the session fails before its follow-up CREDIT", async () => {
    const connection = new FakeConnection();
    const session = createQwpEgressSession(connection);
    connection.receive(serverInfo());
    let finishCancel!: () => void;
    try {
      const query = await session.query("select * from x", {
        initialCredit: 4096,
      });
      connection.onSend = (payload) => {
        if (payload[0] !== QWP_EGRESS_MESSAGE.CANCEL) return Promise.resolve();
        return new Promise<void>((resolve) => {
          finishCancel = resolve;
        });
      };
      const cancelling = query.cancel();
      await vi.waitFor(() => expect(connection.sent).toHaveLength(2));

      // A protocol failure settles the query while the CANCEL write is still
      // pending. Its successful send must not inherit the later CREDIT error.
      connection.receive(serverInfo());
      await expect(query.completion).rejects.toThrow(
        "received duplicate QWP SERVER_INFO",
      );
      finishCancel();
      await expect(cancelling).resolves.toBeUndefined();
      await expect(session.query("select 2")).rejects.toThrow(
        "received duplicate QWP SERVER_INFO",
      );
      expect(sentKinds(connection)).toEqual([
        QWP_EGRESS_MESSAGE.QUERY_REQUEST,
        QWP_EGRESS_MESSAGE.CANCEL,
      ]);
    } finally {
      finishCancel?.();
      await session.close();
    }
  });

  it("still rejects cancel when the CANCEL send itself fails", async () => {
    const connection = new FakeConnection();
    const session = createQwpEgressSession(connection);
    connection.receive(serverInfo());
    try {
      const query = await session.query("select * from x", {
        initialCredit: 4096,
      });
      const failure = new Error("CANCEL send failed");
      connection.onSend = async () => {
        throw failure;
      };
      await expect(query.cancel()).rejects.toBe(failure);
      await expect(query.completion).rejects.toBe(failure);
      expect(sentKinds(connection)).toEqual([
        QWP_EGRESS_MESSAGE.QUERY_REQUEST,
        QWP_EGRESS_MESSAGE.CANCEL,
      ]);
    } finally {
      await session.close();
    }
  });

  it.each([false, undefined] as const)(
    "settles cancel() and grantCredit() on a query that has ended (reconnect: %s)",
    async (reconnect) => {
      const connection = new FakeConnection();
      connection.receive(serverInfo());
      const session = await connectQwpEgressSession(async () => connection, {
        reconnect,
      });
      try {
        const query = await session.query("select * from x");
        connection.receive(firstResultBatch(query.requestId));
        connection.receive(resultEnd(query.requestId));
        for await (const _batch of query) {
          // Consume the whole result.
        }
        await query.completion;
        expect(query.isDone()).toBe(true);
        const sent = connection.sent.length;

        // The session has handled RESULT_END, so the query has left it. Both
        // calls used to throw QwpProtocolError synchronously here, before any
        // promise existed, so a .catch() on their result never ran.
        await expect(query.cancel()).resolves.toBeUndefined();
        await expect(query.grantCredit(1)).resolves.toBeUndefined();

        // An abort that arrives after completion is the usual way to get
        // here. A listener that throws surfaces as an uncaught exception,
        // which ends a Node process.
        const controller = new AbortController();
        const thrown: unknown[] = [];
        const settling: Promise<void>[] = [];
        controller.signal.addEventListener("abort", () => {
          try {
            settling.push(query.cancel(), query.grantCredit(1));
          } catch (error) {
            thrown.push(error);
          }
        });
        controller.abort();
        expect(thrown).toEqual([]);
        await expect(Promise.all(settling)).resolves.toEqual([
          undefined,
          undefined,
        ]);

        // The session's own control calls treat a request that has left it
        // the same way, whether the session is idle or has started the next
        // query: nothing is left to cancel, abandon, credit or reject, and the
        // query running now is not touched either.
        const lateCalls = [
          () => session.cancel(query.requestId),
          () => session.grantCredit(query.requestId, 1),
          () => session.abandon(query.requestId),
          () => session.rejectView(query.requestId, new Error("late")),
        ];
        for (const call of lateCalls) {
          await expect(call()).resolves.toBeUndefined();
        }
        const next = await session.query("select 2");
        for (const call of lateCalls) {
          await expect(call()).resolves.toBeUndefined();
        }
        expect(next.isDone()).toBe(false);

        // An invalid grant is still reported, as a rejection.
        await expect(query.grantCredit(-1)).rejects.toBeInstanceOf(RangeError);
        await expect(
          session.grantCredit(query.requestId, -1),
        ).rejects.toBeInstanceOf(RangeError);

        // Nothing was queued behind the session's send tail either: the next
        // query's request is the only frame that follows.
        connection.receive(resultEnd(next.requestId, 0n, 0n));
        await next.completion;
        expect(sentKinds(connection).slice(sent)).toEqual([
          QWP_EGRESS_MESSAGE.QUERY_REQUEST,
        ]);
      } finally {
        await session.close();
      }
    },
  );

  it("settles the queryViews() handles' cancel() and grantCredit() once the query has ended", async () => {
    const connection = new FakeConnection();
    const session = createQwpEgressSession(connection);
    connection.receive(serverInfo());
    let kept: QwpEgressViewCallbackControl | undefined;
    const query = await session.queryViews(
      "select * from x",
      (_batch, control) => {
        kept = control;
      },
    );
    connection.receive(firstResultBatch(query.requestId));
    connection.receive(resultEnd(query.requestId));
    await query.completion;
    expect(query.isDone()).toBe(true);
    expect(kept).toBeDefined();
    const sent = connection.sent.length;

    // The handle queryViews() returned, and the control a callback kept past
    // its own return, as a timer or an abort listener would.
    const controls = [query, kept];
    for (const control of controls) {
      await expect(control.cancel()).resolves.toBeUndefined();
      await expect(control.grantCredit(1)).resolves.toBeUndefined();
    }
    expect(connection.sent).toHaveLength(sent);

    // Neither asks the session, so they settle the same way once it has
    // closed.
    await session.close();
    for (const control of controls) {
      await expect(control.cancel()).resolves.toBeUndefined();
      await expect(control.grantCredit(1)).resolves.toBeUndefined();
    }
  });

  it("sends no credit for a query whose consumer has already retired", async () => {
    const connection = new FakeConnection();
    const session = createQwpEgressSession(connection);
    connection.receive(serverInfo());
    const query = await session.query("select * from x", {
      initialCredit: 64,
      autoCredit: false,
    });
    connection.receive(firstResultBatch(query.requestId));
    for await (const _batch of query) break;
    // Leaving the loop retired the query: CANCEL, then the credit it held.
    await vi.waitFor(() =>
      expect(sentKinds(connection)).toEqual([
        QWP_EGRESS_MESSAGE.QUERY_REQUEST,
        QWP_EGRESS_MESSAGE.CANCEL,
        QWP_EGRESS_MESSAGE.CREDIT,
      ]),
    );
    expect(query.isDone()).toBe(true);

    // It is still draining, and the session credits whatever arrives
    // meanwhile on its own. The application owes it nothing more.
    await expect(query.grantCredit(64)).resolves.toBeUndefined();
    await expect(query.cancel()).resolves.toBeUndefined();
    expect(connection.sent).toHaveLength(3);

    connection.receive(
      queryError(query.requestId, "cancelled by client", QWP_STATUS.CANCELLED),
    );
    await expect(query.completion).rejects.toBeInstanceOf(
      QwpEgressQueryAbandonedError,
    );
    const following = await session.query("select 2");
    connection.receive(resultEnd(following.requestId, 0n, 0n));
    await following.completion;
    expect(connection.sent).toHaveLength(4);
    await session.close();
  });

  it("settles a query's control calls once its session has closed or failed", async () => {
    const open = async () => {
      const connection = new FakeConnection();
      const session = createQwpEgressSession(connection);
      connection.receive(serverInfo());
      const query = await session.query("select * from x");
      return { connection, session, query };
    };
    const closed = await open();
    await closed.session.close();
    const failed = await open();
    // A second SERVER_INFO is a protocol fault, which fails the session.
    failed.connection.receive(serverInfo());

    for (const [{ session, query }, reason] of [
      [closed, QwpEgressSessionClosedError],
      [failed, QwpProtocolError],
    ] as const) {
      await expect(query.completion).rejects.toBeInstanceOf(reason);
      // The query ended with its session and reports that through its
      // completion. Nothing is left to cancel or credit.
      await expect(query.cancel()).resolves.toBeUndefined();
      await expect(query.grantCredit(1)).resolves.toBeUndefined();
      // The session's own control calls report its state, but through the
      // promise they return, never by throwing past a .catch() on it.
      for (const call of [
        () => session.cancel(query.requestId),
        () => session.grantCredit(query.requestId, 1),
        () => session.abandon(query.requestId),
        () => session.rejectView(query.requestId, new Error("late")),
      ]) {
        let settled: Promise<void> | undefined;
        expect(() => {
          settled = call();
        }).not.toThrow();
        await expect(settled).rejects.toBeInstanceOf(reason);
      }
    }
    await failed.session.close();
  });

  it("rejects an invalid grantCredit() on a running query without sending it", async () => {
    const connection = new FakeConnection();
    const session = createQwpEgressSession(connection);
    connection.receive(serverInfo());
    const query = await session.query("select * from x", {
      initialCredit: 64,
      autoCredit: false,
    });
    const sent = connection.sent.length;

    // The amount is checked first, whatever the query's state, so a running
    // query reports a bad one exactly as an ended query does: as a RangeError
    // rejection, never a synchronous throw. A numeric string is refused as
    // well, not coerced into a CREDIT frame.
    for (const amount of [
      -1,
      1.5,
      Number.NaN,
      2 ** 53,
      2n ** 64n,
      "64",
      undefined,
    ]) {
      let granted: Promise<void> | undefined;
      expect(() => {
        granted = query.grantCredit(amount as never);
      }).not.toThrow();
      await expect(granted).rejects.toBeInstanceOf(RangeError);
    }
    expect(connection.sent).toHaveLength(sent);

    // The query keeps running, and a valid grant still goes out.
    expect(query.isDone()).toBe(false);
    await query.grantCredit(64);
    expect(creditsSent(connection)).toEqual([64n]);
    await session.close();
  });

  it("reports cancellation when only queued rows are withheld before RESULT_END", async () => {
    vi.useFakeTimers();
    try {
      const connection = new FakeConnection();
      const session = createQwpEgressSession(connection);
      connection.receive(serverInfo());
      const query = await session.query("select * from x", {
        initialCredit: 4096,
      });
      const iterator = query[Symbol.asyncIterator]();
      const held = symbolDeltaBatch(query.requestId, 0, 0, ["alpha"], 0);
      const queued = symbolDeltaBatch(query.requestId, 1, 1, ["beta"], 1);
      connection.receive(held);
      connection.receive(queued);
      const first = await iterator.next();
      expect(first.done).toBe(false);
      expect(first.value.columns[0].values).toEqual(["alpha"]);
      // Decode the second row into the queue before cancelling. No batch
      // arrives after cancel(), so only dropping this queued row can mark
      // the result as incomplete.
      await vi.advanceTimersByTimeAsync(0);
      await query.cancel();
      expect(creditsSent(connection)).toEqual([
        BigInt(held.byteLength + queued.byteLength),
      ]);
      expect(query.isDone()).toBe(false);

      const next = iterator.next();
      connection.receive(resultEnd(query.requestId, 2n, 1n));
      await expect(next).rejects.toMatchObject({
        name: "QwpEgressQueryError",
        status: QWP_STATUS.CANCELLED,
        requestId: query.requestId,
      } satisfies Partial<QwpEgressQueryError>);
      await expect(query.completion).rejects.toMatchObject({
        name: "QwpEgressQueryError",
        status: QWP_STATUS.CANCELLED,
        requestId: query.requestId,
      } satisfies Partial<QwpEgressQueryError>);

      const following = await session.query("select 2");
      connection.receive(resultEnd(following.requestId, 0n, 0n));
      await following.completion;
      expect(connection.closeCalls).toEqual([]);
      await session.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("resumes a stream parked on exhausted credit when the application cancels", async () => {
    // QuestDB acts on CANCEL only when CREDIT resumes a parked stream. With
    // manual credit the consumer may hold nothing to give back, and a CANCEL
    // sent alone then left the server parked until the drain bound failed
    // the session -- which refused every later query.
    const connection = new FakeConnection();
    answerCancelOnCredit(connection);
    const session = createQwpEgressSession(connection, {
      cancelDrainTimeoutMs: 1_000,
    });
    connection.receive(serverInfo());
    const initialCredit = emptyResultBatch(0n, 0).byteLength;
    const query = await session.query("select * from x", {
      initialCredit,
      autoCredit: false,
    });
    const iterator = query[Symbol.asyncIterator]();
    const first = emptyResultBatch(query.requestId, 0);
    expect(first.byteLength).toBe(initialCredit);
    connection.receive(first);
    await expect(iterator.next()).resolves.toMatchObject({ done: false });
    // The batch exactly exhausts the window. The server waits for credit
    // the consumer never grants, after it moves past the batch it held.
    const next = iterator.next().catch((error: unknown) => error);
    await new Promise((resolve) => setTimeout(resolve, 0));

    await query.cancel();
    expect(sentKinds(connection)).toEqual([
      QWP_EGRESS_MESSAGE.QUERY_REQUEST,
      QWP_EGRESS_MESSAGE.CANCEL,
      QWP_EGRESS_MESSAGE.CREDIT,
    ]);
    expect(creditsSent(connection)).toEqual([1n]);
    await expect(next).resolves.toMatchObject({
      name: "QwpEgressQueryError",
      status: QWP_STATUS.CANCELLED,
    } satisfies Partial<QwpEgressQueryError>);

    // A consumer that stops iterating instead gets the same answer: the
    // credit it held goes back with the CANCEL.
    const stopped = await session.query("select * from y", {
      initialCredit,
    });
    const stoppedIterator = stopped[Symbol.asyncIterator]();
    const batch = emptyResultBatch(stopped.requestId, 0);
    expect(batch.byteLength).toBe(initialCredit);
    connection.receive(batch);
    await expect(stoppedIterator.next()).resolves.toMatchObject({
      done: false,
    });
    await stopped.cancel();
    await expect(stopped.completion).rejects.toMatchObject({
      status: QWP_STATUS.CANCELLED,
    } satisfies Partial<QwpEgressQueryError>);
    expect(creditsSent(connection)).toEqual([1n, BigInt(batch.byteLength)]);

    const following = await session.query("select 2");
    connection.receive(resultEnd(following.requestId, 0n, 0n));
    await following.completion;
    await session.close();
  });

  it("drains a cancelled result the server streams to its end while the consumer has stopped", async () => {
    // Without flow control QuestDB reads no CANCEL while it streams, so it
    // sends the rest of the result first. Delivery used to continue after
    // cancel(): the slot pool filled, the receive loop parked, and the end of
    // the stream behind it was never read.
    const connection = new FakeConnection();
    const session = createQwpEgressSession(connection, {
      cancelDrainTimeoutMs: 1_000,
    });
    connection.receive(serverInfo());
    const query = await session.query("select * from x");
    const iterator = query[Symbol.asyncIterator]();
    for (let sequence = 0; sequence < 6; sequence++) {
      connection.receive(emptyResultBatch(query.requestId, sequence));
    }
    // Four batches fill the pool, and the receive loop parks on the fifth.
    await new Promise((resolve) => setTimeout(resolve, 0));

    await query.cancel();
    for (let sequence = 6; sequence < 64; sequence++) {
      connection.receive(emptyResultBatch(query.requestId, sequence));
    }
    connection.receive(resultEnd(query.requestId, 0n, 63n));

    // Rows were withheld, so the stream's end reports the cancellation.
    await expect(query.completion).rejects.toMatchObject({
      name: "QwpEgressQueryError",
      status: QWP_STATUS.CANCELLED,
      requestId: query.requestId,
    } satisfies Partial<QwpEgressQueryError>);
    await expect(iterator.next()).rejects.toBeInstanceOf(QwpEgressQueryError);
    // Nothing flows under credit, so the CANCEL goes alone.
    expect(sentKinds(connection)).toEqual([
      QWP_EGRESS_MESSAGE.QUERY_REQUEST,
      QWP_EGRESS_MESSAGE.CANCEL,
    ]);

    const following = await session.query("select 2");
    connection.receive(resultEnd(following.requestId, 0n, 0n));
    await following.completion;
    await session.close();
  });

  it("completes a cancelled query whose outcome the server settled first", async () => {
    const connection = new FakeConnection();
    const session = createQwpEgressSession(connection);
    connection.receive(serverInfo());
    // The consumer already holds every row when it cancels, so the end of
    // the stream completes the result.
    const query = await session.query("select * from x");
    const iterator = query[Symbol.asyncIterator]();
    connection.receive(firstResultBatch(query.requestId));
    await expect(iterator.next()).resolves.toMatchObject({ done: false });
    await query.cancel();
    connection.receive(resultEnd(query.requestId));
    await expect(iterator.next()).resolves.toEqual({
      value: undefined,
      done: true,
    });
    await expect(query.completion).resolves.toMatchObject({
      kind: "result-end",
      totalRows: 3n,
    });

    // A statement that completed has taken effect.
    const statement = await session.query("insert into t select * from s");
    await statement.cancel();
    connection.receive(execDone(statement.requestId, 42n));
    await expect(statement.completion).resolves.toMatchObject({
      kind: "exec-done",
      rowsAffected: 42n,
    });
    await session.close();
  });

  it("delivers no view decoded ahead of an application cancel", async () => {
    vi.useFakeTimers();
    try {
      const connection = new FakeConnection();
      const session = createQwpEgressSession(connection);
      connection.receive(serverInfo());
      let releaseHandler!: () => void;
      const handlerReleased = new Promise<void>((resolve) => {
        releaseHandler = resolve;
      });
      const seen: bigint[] = [];
      const query = await session.queryViews(
        "select * from x",
        async (batch, control) => {
          seen.push(batch.batchSequence);
          await handlerReleased;
          await control.cancel();
        },
        { initialCredit: 4096 },
      );
      const first = emptyResultBatch(query.requestId, 0);
      const second = emptyResultBatch(query.requestId, 1);
      connection.receive(first);
      connection.receive(second);
      await vi.advanceTimersByTimeAsync(0);
      // The first view is in the callback; the second is decoded ahead and
      // queued behind it. A callback that cancelled at once instead left the
      // second batch to be dropped before it was decoded.
      expect(seen).toEqual([0n]);

      releaseHandler();
      await vi.advanceTimersByTimeAsync(0);
      // The view decoded ahead never reaches the callback. Every credit
      // follows the CANCEL: a single byte, as the cancel itself dropped
      // nothing, then the cancelling callback's own view, then the one
      // behind it.
      expect(seen).toEqual([0n]);
      expect(sentKinds(connection)).toEqual([
        QWP_EGRESS_MESSAGE.QUERY_REQUEST,
        QWP_EGRESS_MESSAGE.CANCEL,
        QWP_EGRESS_MESSAGE.CREDIT,
        QWP_EGRESS_MESSAGE.CREDIT,
        QWP_EGRESS_MESSAGE.CREDIT,
      ]);
      expect(creditsSent(connection)).toEqual([
        1n,
        BigInt(first.byteLength),
        BigInt(second.byteLength),
      ]);

      connection.receive(
        queryError(
          query.requestId,
          "cancelled by client",
          QWP_STATUS.CANCELLED,
        ),
      );
      await expect(query.completion).rejects.toMatchObject({
        name: "QwpEgressQueryError",
        status: QWP_STATUS.CANCELLED,
      } satisfies Partial<QwpEgressQueryError>);
      expect(seen).toEqual([0n]);
      await session.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails a session without reconnect when a cancelled query cannot drain", async () => {
    vi.useFakeTimers();
    try {
      const connection = new FakeConnection();
      const session = createQwpEgressSession(connection, {
        cancelDrainTimeoutMs: 50,
      });
      connection.receive(serverInfo());
      const query = await session.query("select * from x");
      const completion = query.completion.catch((error: unknown) => error);
      await query.cancel();

      await vi.advanceTimersByTimeAsync(50);
      // A fixed connection has no replacement, so the session gives up.
      await expect(completion).resolves.toMatchObject({
        name: "QwpEgressQueryCancelTimeoutError",
        requestId: query.requestId,
        timeoutMs: 50,
      } satisfies Partial<QwpEgressQueryCancelTimeoutError>);
      expect(connection.closeCalls).toEqual([
        { code: 1011, reason: "QWP cancellation drain timed out" },
      ]);
      await expect(session.query("select 2")).rejects.toBeInstanceOf(
        QwpEgressQueryCancelTimeoutError,
      );
      await session.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts a query's timeout when query() is called", async () => {
    vi.useFakeTimers();
    try {
      const connection = new FakeConnection();
      const session = createQwpEgressSession(connection);
      const querying = session.query("select 1", { timeoutMs: 30 });
      // SERVER_INFO is late, and the wait for it is part of the budget.
      await vi.advanceTimersByTimeAsync(20);
      connection.receive(serverInfo());
      const query = await querying;
      expect(connection.sent).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(9);
      expect(connection.sent).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(connection.sent.map((payload) => payload[0])).toEqual([
        QWP_EGRESS_MESSAGE.QUERY_REQUEST,
        QWP_EGRESS_MESSAGE.CANCEL,
      ]);
      connection.receive(
        queryError(
          query.requestId,
          "cancelled by client",
          QWP_STATUS.CANCELLED,
        ),
      );
      await expect(query.completion).rejects.toBeInstanceOf(
        QwpEgressQueryTimeoutError,
      );
      await session.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts waiting for a draining query against the next query's timeout", async () => {
    vi.useFakeTimers();
    try {
      const connection = new FakeConnection();
      const session = createQwpEgressSession(connection);
      connection.receive(serverInfo());
      const abandoned = await session.query("select * from x");
      connection.receive(firstResultBatch(abandoned.requestId));
      for await (const _batch of abandoned) break;
      expect(connection.sent.map((payload) => payload[0])).toEqual([
        QWP_EGRESS_MESSAGE.QUERY_REQUEST,
        QWP_EGRESS_MESSAGE.CANCEL,
      ]);

      const waiting = session
        .query("select 2", { timeoutMs: 30 })
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(29);
      expect(connection.sent).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      // The whole budget went on waiting, so nothing was sent for it.
      await expect(waiting).resolves.toMatchObject({
        name: "QwpEgressQueryTimeoutError",
        timeoutMs: 30,
      } satisfies Partial<QwpEgressQueryTimeoutError>);
      expect(connection.sent).toHaveLength(2);

      connection.receive(
        queryError(
          abandoned.requestId,
          "cancelled by client",
          QWP_STATUS.CANCELLED,
        ),
      );
      await vi.advanceTimersByTimeAsync(0);
      const next = await session.query("select 3", { timeoutMs: 30 });
      expect(connection.sent).toHaveLength(3);
      connection.receive(resultEnd(next.requestId, 0n, 0n));
      await next.completion;
      expect(vi.getTimerCount()).toBe(0);
      await session.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("streams a Zstd-compressed result through the high-level session", async () => {
    const connection = new FakeConnection();
    const session = createQwpEgressSession(connection);
    connection.receive(serverInfo());
    const query = await session.query("select 42");

    connection.receive(compressedIntResultBatch(query.requestId));
    connection.receive(resultEnd(query.requestId, 100n));
    const batches = [];
    for await (const batch of query) batches.push(batch);

    expect(batches).toHaveLength(1);
    expect(batches[0].rowCount).toBe(100);
    expect(batches[0].get(99, 0)).toBe(42);
    await expect(query.completion).resolves.toMatchObject({ totalRows: 100n });
    await session.close();
  });

  it("accepts a one-batch RESULT_END whose finalSequence is the last batch sequence", async () => {
    // QuestDB numbers RESULT_BATCH sequences from zero and puts the sequence of
    // the last batch it emitted in RESULT_END, so the ordinary one-batch
    // response ends at zero. Comparing that against the decoded batch COUNT
    // rejected every non-empty result as a protocol violation and closed the
    // connection with 1002.
    const connection = new FakeConnection();
    const session = createQwpEgressSession(connection);
    connection.receive(serverInfo());
    const query = await session.query("select * from x");
    connection.receive(firstResultBatch(query.requestId));
    connection.receive(resultEnd(query.requestId, 3n, 0n));

    const batches = [];
    for await (const batch of query) batches.push(batch);
    expect(batches).toHaveLength(1);
    await expect(query.completion).resolves.toMatchObject({
      kind: "result-end",
      finalSequence: 0n,
      totalRows: 3n,
    });
    expect(connection.closeCalls).not.toContainEqual({
      code: 1002,
      reason: "invalid QWP egress message",
    });
    await session.close();
  });

  it("accepts a multi-batch RESULT_END ending at the last batch sequence", async () => {
    const connection = new FakeConnection();
    const session = createQwpEgressSession(connection);
    connection.receive(serverInfo());
    const query = await session.query("select * from x");
    connection.receive(emptyResultBatch(query.requestId, 0));
    connection.receive(emptyResultBatch(query.requestId, 1));
    connection.receive(emptyResultBatch(query.requestId, 2));
    connection.receive(resultEnd(query.requestId, 0n, 2n));

    const batches = [];
    for await (const batch of query) batches.push(batch);
    expect(batches).toHaveLength(3);
    await expect(query.completion).resolves.toMatchObject({
      finalSequence: 2n,
    });
    await session.close();
  });

  it.each([
    [1n, 3n, "sequence too high"],
    [2n, 3n, "sequence far too high"],
    [0n, 2n, "row total too low"],
    [0n, 4n, "row total too high"],
  ] as const)(
    "rejects RESULT_END with $2",
    async (finalSequence, totalRows, _label) => {
      const connection = new FakeConnection();
      const session = createQwpEgressSession(connection);
      connection.receive(serverInfo());
      const query = await session.query("select * from x");
      connection.receive(firstResultBatch(query.requestId));
      connection.receive(resultEnd(query.requestId, totalRows, finalSequence));

      await expect(query.completion).rejects.toMatchObject({
        name: "QwpProtocolError",
        message: expect.stringContaining(`requestId=${query.requestId}`),
      });
      await vi.waitFor(() =>
        expect(connection.closeCalls).toContainEqual({
          code: 1002,
          reason: "invalid QWP egress message",
        }),
      );
      await session.close();
    },
  );

  it("surfaces QUERY_ERROR to iteration and completion", async () => {
    const connection = new FakeConnection();
    const session = createQwpEgressSession(connection);
    connection.receive(serverInfo());
    const query = await session.query("broken sql");
    connection.receive(queryError(query.requestId, "bad syntax"));

    const next = query[Symbol.asyncIterator]().next();
    await expect(next).rejects.toMatchObject({
      name: "QwpEgressQueryError",
      status: QWP_STATUS.PARSE_ERROR,
      message: "bad syntax",
    } satisfies Partial<QwpEgressQueryError>);
    await expect(query.completion).rejects.toBeInstanceOf(QwpEgressQueryError);
    await session.close();
  });
});

describe("QwpEgressSession query details", () => {
  const DETAILS =
    QWP_EGRESS_CAPABILITY.QUERY_FLAGS | QWP_EGRESS_CAPABILITY.QUERY_DETAILS;
  const SERVICE_ACCOUNT = QWP_QUERY_FLAG_SERVICE_ACCOUNT;
  // Per-query timeouts own capability 0x08 and flag 0x02 in released clients
  // (c-questdb-client 7.2.0 and the Python client built on it), which send the
  // flag, followed by timeout_ms, to a server that advertises the capability.
  const QUERY_TIMEOUT_CAPABILITY = 0x08;
  const QUERY_TIMEOUT_FLAG = 0x02;
  // Every query-details option but the row window.
  const ALL_DETAILS: QwpEgressQueryOptions = {
    errorPosition: true,
    stats: true,
    countRows: true,
    designatedTimestamp: true,
    omitBinaryValues: true,
  };

  /**
   * A session with a server that advertises `capabilities` and negotiated
   * `version`, by default 3, as QuestDB does with this client.
   */
  async function openSession(
    capabilities: number = DETAILS,
    version: number = QWP_EGRESS_MAX_VERSION,
  ): Promise<{
    connection: VersionedFakeConnection;
    session: QwpEgressSession;
  }> {
    const connection = new VersionedFakeConnection(version);
    const session = createQwpEgressSession(connection);
    connection.receive(serverInfo(capabilities));
    await session.ready;
    // Such a session names its account with every query: the server reports
    // the account, the user's, with each terminal frame.
    if (
      version >= 3 &&
      (capabilities & QWP_EGRESS_CAPABILITY.QUERY_FLAGS) !== 0
    ) {
      connection.serviceAccountReport = "";
    }
    return { connection, session };
  }

  /**
   * The bytes a request carries after its bind section on a version 3
   * connection with QUERY_FLAGS: `flags`, which always name the service
   * account, as a varint, the fields of the other flags, and the empty name
   * of the user's account.
   */
  function flagged(flags: number, ...fields: number[]): number[] {
    const bytes: number[] = [];
    for (let value = flags | SERVICE_ACCOUNT; ; value >>>= 7) {
      if (value < 0x80) {
        bytes.push(value);
        break;
      }
      bytes.push((value & 0x7f) | 0x80);
    }
    return [...bytes, ...fields, 0x00];
  }

  /** The bytes a QUERY_REQUEST carries after its bind section. */
  function requestTail(
    request: Uint8Array,
    requestId: bigint,
    sql: string,
  ): number[] {
    const baseline = encodeQwpQueryRequest({ requestId, sql });
    expect(request.subarray(0, baseline.length)).toEqual(baseline);
    return Array.from(request.subarray(baseline.length));
  }

  it("asks for the query details only where SERVER_INFO advertises them", async () => {
    const capture = async (
      capabilities: number,
      options: QwpEgressQueryOptions = {},
    ): Promise<number[]> => {
      const { connection, session } = await openSession(capabilities);
      const query = await session.query("select 1", options);
      await session.close();
      await query.completion.catch(() => undefined);
      return requestTail(connection.sent[0], query.requestId, "select 1");
    };

    // Every request names its service account, the user's empty name here,
    // which follows the fields of the other flags; the designated
    // timestamp's 0x80 and the omission of BINARY values' 0x100 would make
    // the flags a two-byte varint even without the service account's 0x200.
    expect(await capture(DETAILS, ALL_DETAILS)).toEqual([
      0x80 |
        QWP_QUERY_FLAG_ERROR_POSITION |
        QWP_QUERY_FLAG_STATS |
        QWP_QUERY_FLAG_COUNT_ROWS,
      (QWP_QUERY_FLAG_DESIGNATED_TIMESTAMP |
        QWP_QUERY_FLAG_OMIT_BINARY_VALUES |
        SERVICE_ACCOUNT) >>
        7,
      0x00,
    ]);
    expect(await capture(DETAILS, { designatedTimestamp: true })).toEqual(
      flagged(QWP_QUERY_FLAG_DESIGNATED_TIMESTAMP),
    );
    expect(await capture(DETAILS, { omitBinaryValues: true })).toEqual(
      flagged(QWP_QUERY_FLAG_OMIT_BINARY_VALUES),
    );
    // Every flag bit but 0x02, which per-query timeouts own. The window values
    // follow the flags, skip_rows first; 300 takes two varint bytes. Then come
    // the account, the user's empty name, and the variables.
    expect(
      await capture(DETAILS, {
        ...ALL_DETAILS,
        resetDictionary: true,
        skipRows: 300,
        maxRows: 0n,
        variables: "@a := 1",
      }),
    ).toEqual([
      ...[0xfd, 0x0f, 0xac, 0x02, 0x00, 0x00, 7],
      ...new TextEncoder().encode("@a := 1"),
    ]);
    // Skipping no rows is no row window.
    expect(await capture(DETAILS, { skipRows: 0, maxRows: 5 })).toEqual(
      flagged(QWP_QUERY_FLAG_MAX_ROWS, 5),
    );
    expect(await capture(DETAILS, { skipRows: 0n })).toEqual(flagged(0));
    expect(await capture(DETAILS)).toEqual(flagged(0));
    // A server without the capability is sent the request it understands,
    // as one without QUERY_FLAGS is for resetDictionary.
    expect(
      await capture(QWP_EGRESS_CAPABILITY.QUERY_FLAGS, ALL_DETAILS),
    ).toEqual(flagged(0));
    expect(
      await capture(QWP_EGRESS_CAPABILITY.QUERY_FLAGS, {
        ...ALL_DETAILS,
        resetDictionary: true,
      }),
    ).toEqual(flagged(QWP_QUERY_FLAG_RESET_DICTIONARY));
    // So is a server with per-query timeouts but without the query details.
    expect(
      await capture(
        QWP_EGRESS_CAPABILITY.QUERY_FLAGS | QUERY_TIMEOUT_CAPABILITY,
        { ...ALL_DETAILS, resetDictionary: true },
      ),
    ).toEqual(flagged(QWP_QUERY_FLAG_RESET_DICTIONARY));
    // Without QUERY_FLAGS no flag at all: not even the service account.
    expect(await capture(0, { ...ALL_DETAILS, skipRows: 0 })).toEqual([]);
  });

  it("asks for the designated timestamp and BINARY omission only on version 3", async () => {
    // A server that advertises QUERY_DETAILS at version 1 predates both
    // options: it would ignore them, and end a result without the trailer the
    // client then reads. Such a server gets the other details.
    const capture = async (
      options: QwpEgressQueryOptions,
    ): Promise<number[]> => {
      const { connection, session } = await openSession(DETAILS, QWP_VERSION);
      const query = await session.query("select 1", options);
      await session.close();
      await query.completion.catch(() => undefined);
      return requestTail(connection.sent[0], query.requestId, "select 1");
    };
    expect(await capture(ALL_DETAILS)).toEqual([
      QWP_QUERY_FLAG_ERROR_POSITION |
        QWP_QUERY_FLAG_STATS |
        QWP_QUERY_FLAG_COUNT_ROWS,
    ]);
    expect(await capture({ designatedTimestamp: true })).toEqual([]);
    expect(await capture({ omitBinaryValues: true })).toEqual([]);
    expect(await capture({ ...ALL_DETAILS, maxRows: 5 })).toEqual([
      QWP_QUERY_FLAG_ERROR_POSITION |
        QWP_QUERY_FLAG_STATS |
        QWP_QUERY_FLAG_COUNT_ROWS |
        QWP_QUERY_FLAG_MAX_ROWS,
      5,
    ]);

    // The query ends with the details it asked for, and the BINARY values
    // arrive in full.
    const { connection, session } = await openSession(DETAILS, QWP_VERSION);
    const designated = await session.query("select * from x", {
      designatedTimestamp: true,
      countRows: true,
    });
    connection.receive(firstResultBatch(designated.requestId));
    connection.receive(
      resultEnd(designated.requestId, 3n, 0n, (writer) =>
        writeQwpVarint(writer, 3),
      ),
    );
    for await (const batch of designated) expect(batch.rowCount).toBe(3);
    const completion = await designated.completion;
    expect(completion).toMatchObject({
      kind: "result-end",
      totalRows: 3n,
      rowCount: 3n,
      version: QWP_VERSION,
    });
    expect(completion).not.toHaveProperty("designatedTimestamp");
    await session.close();

    const binarySession = await openSession(DETAILS, QWP_VERSION);
    const binary = await binarySession.session.query("select b from x", {
      omitBinaryValues: true,
    });
    binarySession.connection.receive(
      binaryResultBatch(binary.requestId, [Uint8Array.of(1, 2, 3), null]),
    );
    binarySession.connection.receive(resultEnd(binary.requestId, 2n));
    const values: unknown[] = [];
    for await (const batch of binary) {
      for (let row = 0; row < batch.rowCount; row++) {
        values.push(batch.get(row, 0));
      }
    }
    expect(values).toEqual([Uint8Array.of(1, 2, 3), null]);
    await binarySession.session.close();
  });

  it("leaves the per-query timeout bits of released clients free", () => {
    const capabilities = [
      ...Object.values(QWP_EGRESS_CAPABILITY),
      QUERY_TIMEOUT_CAPABILITY,
    ];
    const flags = [
      QWP_QUERY_FLAG_RESET_DICTIONARY,
      QUERY_TIMEOUT_FLAG,
      QWP_QUERY_FLAG_ERROR_POSITION,
      QWP_QUERY_FLAG_STATS,
      QWP_QUERY_FLAG_COUNT_ROWS,
      QWP_QUERY_FLAG_SKIP_ROWS,
      QWP_QUERY_FLAG_MAX_ROWS,
      QWP_QUERY_FLAG_DESIGNATED_TIMESTAMP,
      QWP_QUERY_FLAG_OMIT_BINARY_VALUES,
      QWP_QUERY_FLAG_SERVICE_ACCOUNT,
      QWP_QUERY_FLAG_VARIABLES,
    ];
    for (const bits of [capabilities, flags]) {
      let union = 0;
      for (const bit of bits) {
        // a single bit, taken once
        expect(bit).toBeGreaterThan(0);
        expect(bit & (bit - 1)).toBe(0);
        expect(union & bit).toBe(0);
        union |= bit;
      }
    }
  });

  it("pins the query-details bits to the server's values", () => {
    // QwpEgressMsgKind in questdb/questdb#8356 uses these values. Every other
    // test names the constants on both sides of its assertion, or ORs a whole
    // pair into one literal byte. A swap within a pair passed them all, though
    // swapping SKIP_ROWS and MAX_ROWS makes the server skip the rows maxRows
    // asks for, and so did any other QUERY_DETAILS bit, with which the client
    // drops every detail and refuses every row window.
    expect(QWP_EGRESS_CAPABILITY.QUERY_DETAILS).toBe(0x10);
    expect(QWP_QUERY_FLAG_ERROR_POSITION).toBe(0x04);
    expect(QWP_QUERY_FLAG_STATS).toBe(0x08);
    expect(QWP_QUERY_FLAG_COUNT_ROWS).toBe(0x10);
    expect(QWP_QUERY_FLAG_SKIP_ROWS).toBe(0x20);
    expect(QWP_QUERY_FLAG_MAX_ROWS).toBe(0x40);
    expect(QWP_QUERY_FLAG_DESIGNATED_TIMESTAMP).toBe(0x80);
    expect(QWP_QUERY_FLAG_OMIT_BINARY_VALUES).toBe(0x100);
  });

  it("pins the version 3 values to the server's", () => {
    // QwpConstants and QwpEgressMsgKind in questdb/questdb#8693 use these
    // values. The other tests build the frames they decode from the same
    // constants, so a type code moved to an unused value and swapped error
    // sources passed them all: the client would then refuse INTERVAL, NULL and
    // STRING results, and point an error in the variables into the SQL.
    expect(QWP_COLUMN_TYPE.INTERVAL).toBe(0x19);
    expect(QWP_COLUMN_TYPE.NULL).toBe(0x1a);
    expect(QWP_COLUMN_TYPE.STRING).toBe(0x1b);
    expect(QWP_COLUMN_TYPE.LONG128).toBe(0x1c);
    expect(QWP_INTERVAL_UNIT).toEqual({ RAW: 0, MICROS: 1, NANOS: 2 });
    expect(QWP_ERROR_SOURCE).toEqual({ SQL: 0, VARIABLES: 1 });
    expect(QWP_QUERY_FLAG_SERVICE_ACCOUNT).toBe(0x200);
    expect(QWP_QUERY_FLAG_VARIABLES).toBe(0x400);
  });

  it("reports the row count and statistics on a result's completion", async () => {
    const { connection, session } = await openSession();
    const query = await session.query("select * from x", {
      countRows: true,
      stats: true,
      skipRows: 10,
      maxRows: 3,
    });
    expect(
      requestTail(connection.sent[0], query.requestId, "select * from x"),
    ).toEqual(
      flagged(
        QWP_QUERY_FLAG_STATS |
          QWP_QUERY_FLAG_COUNT_ROWS |
          QWP_QUERY_FLAG_SKIP_ROWS |
          QWP_QUERY_FLAG_MAX_ROWS,
        10,
        3,
      ),
    );
    connection.receive(firstResultBatch(query.requestId));
    connection.receive(
      resultEnd(query.requestId, 3n, 0n, (writer) => {
        writeQwpVarint(writer, 1_000); // rows in the whole result set
        queryStats([1_500, 9_000_000, 250, 42], true)(writer);
      }),
    );

    const rows: number[] = [];
    for await (const batch of query) rows.push(batch.rowCount);
    expect(rows).toEqual([3]);
    // totalRows still counts the streamed rows, checked against the batches.
    await expect(query.completion).resolves.toMatchObject({
      kind: "result-end",
      totalRows: 3n,
      rowCount: 1_000n,
      stats: {
        compileNanos: 1_500n,
        executeNanos: 9_000_000n,
        countNanos: 250n,
        clientWaitNanos: 42n,
        jitCompiled: true,
      },
    });

    // The next query asks for nothing, so it is sent with the service account
    // alone, and its RESULT_END is read with that trailer alone.
    const plain = await session.query("select * from x");
    expect(
      requestTail(connection.sent[1], plain.requestId, "select * from x"),
    ).toEqual(flagged(0));
    // The connection's dictionary already holds the first query's two symbols.
    connection.receive(symbolDeltaBatch(plain.requestId, 0, 2, [], 1));
    connection.receive(resultEnd(plain.requestId, 1n, 0n));
    const symbols: unknown[] = [];
    for await (const batch of plain) symbols.push(batch.get(0, 0));
    expect(symbols).toEqual(["beta"]);
    const plainDone = await plain.completion;
    expect(plainDone).toMatchObject({ kind: "result-end", totalRows: 1n });
    expect(plainDone).not.toHaveProperty("rowCount");
    expect(plainDone).not.toHaveProperty("stats");
    await session.close();
  });

  it("reports the designated timestamp on a result's completion", async () => {
    const { connection, session } = await openSession();
    const query = await session.query("select * from x", {
      designatedTimestamp: true,
      countRows: true,
      stats: true,
    });
    connection.receive(firstResultBatch(query.requestId));
    connection.receive(
      resultEnd(query.requestId, 3n, 0n, (writer) => {
        writeQwpVarint(writer, 3); // rows in the whole result set
        queryStats([1, 2, 0, 0], false)(writer);
        designatedTimestamp(1)(writer); // the last trailer
      }),
    );
    for await (const batch of query) expect(batch.rowCount).toBe(3);
    await expect(query.completion).resolves.toMatchObject({
      kind: "result-end",
      totalRows: 3n,
      rowCount: 3n,
      stats: { compileNanos: 1n, executeNanos: 2n },
      designatedTimestamp: 1,
    });

    // -1: a result without a designated timestamp. The views report it too.
    const views = await session.queryViews("select * from x", () => undefined, {
      designatedTimestamp: true,
    });
    // The connection's dictionary already holds the first query's two symbols.
    connection.receive(symbolDeltaBatch(views.requestId, 0, 2, [], 1));
    connection.receive(
      resultEnd(views.requestId, 1n, 0n, designatedTimestamp(-1)),
    );
    const viewsDone = await views.completion;
    expect(viewsDone).toMatchObject({
      kind: "result-end",
      totalRows: 1n,
      designatedTimestamp: -1,
    });
    expect(viewsDone).not.toHaveProperty("rowCount");
    expect(viewsDone).not.toHaveProperty("stats");

    // A query that does not ask is sent without the flag, and its RESULT_END
    // carries no designated timestamp.
    const plain = await session.query("select * from x");
    expect(
      requestTail(connection.sent[2], plain.requestId, "select * from x"),
    ).toEqual(flagged(0));
    connection.receive(symbolDeltaBatch(plain.requestId, 0, 2, [], 1));
    connection.receive(resultEnd(plain.requestId, 1n, 0n));
    for await (const batch of plain) expect(batch.rowCount).toBe(1);
    expect(await plain.completion).not.toHaveProperty("designatedTimestamp");
    await session.close();
  });

  it("asks the server to leave the bytes of BINARY values out", async () => {
    const { connection, session } = await openSession();
    const empty = new Uint8Array(0);
    const query = await session.query("select b from x", {
      omitBinaryValues: true,
      countRows: true,
    });
    // The flag carries no field of its own.
    expect(
      requestTail(connection.sent[0], query.requestId, "select b from x"),
    ).toEqual(
      flagged(QWP_QUERY_FLAG_COUNT_ROWS | QWP_QUERY_FLAG_OMIT_BINARY_VALUES),
    );
    // The server sends each non-null value empty and a null as null, and adds
    // no trailer for the flag.
    connection.receive(
      binaryResultBatch(query.requestId, [empty, null, empty]),
    );
    connection.receive(
      resultEnd(query.requestId, 3n, 0n, (writer) => writeQwpVarint(writer, 3)),
    );
    const values: unknown[] = [];
    for await (const batch of query) {
      for (let row = 0; row < batch.rowCount; row++) {
        values.push(batch.get(row, 0));
      }
    }
    expect(values).toEqual([empty, null, empty]);
    await expect(query.completion).resolves.toMatchObject({
      kind: "result-end",
      totalRows: 3n,
      rowCount: 3n,
    });

    // The views read them the same way.
    const viewed: unknown[] = [];
    const views = await session.queryViews(
      "select b from x",
      (batch) => {
        for (let row = 0; row < batch.rowCount; row++) {
          viewed.push(batch.get(row, 0));
        }
      },
      { omitBinaryValues: true },
    );
    expect(
      requestTail(connection.sent[1], views.requestId, "select b from x"),
    ).toEqual(flagged(QWP_QUERY_FLAG_OMIT_BINARY_VALUES));
    connection.receive(binaryResultBatch(views.requestId, [null, empty]));
    connection.receive(resultEnd(views.requestId, 2n));
    await expect(views.completion).resolves.toMatchObject({
      kind: "result-end",
      totalRows: 2n,
    });
    expect(viewed).toEqual([null, empty]);

    // A query that does not ask is sent without the flag, and gets the bytes.
    const plain = await session.query("select b from x");
    expect(
      requestTail(connection.sent[2], plain.requestId, "select b from x"),
    ).toEqual(flagged(0));
    connection.receive(
      binaryResultBatch(plain.requestId, [Uint8Array.of(1, 2, 3), null]),
    );
    connection.receive(resultEnd(plain.requestId, 2n));
    const bytes: unknown[] = [];
    for await (const batch of plain) {
      for (let row = 0; row < batch.rowCount; row++) {
        bytes.push(batch.get(row, 0));
      }
    }
    expect(bytes).toEqual([Uint8Array.of(1, 2, 3), null]);

    // A statement ignores the flag.
    const insert = await session.query("insert into x values (1)", {
      omitBinaryValues: true,
    });
    connection.receive(execDone(insert.requestId));
    await expect(insert.completion).resolves.toMatchObject({
      kind: "exec-done",
      rowsAffected: 1n,
    });
    await session.close();
  });

  it("reports statistics on result views and on a statement's completion", async () => {
    const { connection, session } = await openSession();
    const views = await session.queryViews("select * from x", () => undefined, {
      stats: true,
    });
    connection.receive(firstResultBatch(views.requestId));
    connection.receive(
      resultEnd(views.requestId, 3n, 0n, queryStats([1, 2, 0, 0], false)),
    );
    const viewsDone = await views.completion;
    expect(viewsDone).toMatchObject({
      stats: { compileNanos: 1n, executeNanos: 2n, jitCompiled: false },
    });
    expect(viewsDone).not.toHaveProperty("rowCount");

    // A statement ignores the row count and the window, and reports its
    // statistics on EXEC_DONE.
    const insert = await session.query("insert into x values (1)", {
      ...ALL_DETAILS,
      maxRows: 5,
    });
    connection.receive(
      execDone(insert.requestId, 1n, queryStats([3, 4, 0, 0], false)),
    );
    const insertDone = await insert.completion;
    expect(insertDone).toMatchObject({
      kind: "exec-done",
      rowsAffected: 1n,
      stats: {
        compileNanos: 3n,
        executeNanos: 4n,
        countNanos: 0n,
        clientWaitNanos: 0n,
        jitCompiled: false,
      },
    });
    expect(insertDone).not.toHaveProperty("rowCount");
    expect(insertDone).not.toHaveProperty("designatedTimestamp");
    await session.close();
  });

  it("reports where a query error points, as an index into the SQL string", async () => {
    const { connection, session } = await openSession();
    // QuestDB counts UTF-16 code units, as JavaScript indexes a string: the
    // emoji is two of them, and the accented letters and euro sign one each,
    // although they take 9 UTF-8 bytes between them.
    const sql = "SELECT 'é€😀' s FROM missing";
    const query = await session.query(sql, { errorPosition: true });
    connection.receive(
      queryError(
        query.requestId,
        "table does not exist [table=missing]",
        QWP_STATUS.PARSE_ERROR,
        21,
      ),
    );
    const error = (await query.completion.catch(
      (caught: unknown) => caught,
    )) as QwpEgressQueryError;
    expect(error).toBeInstanceOf(QwpEgressQueryError);
    expect(error).toMatchObject({
      requestId: query.requestId,
      status: QWP_STATUS.PARSE_ERROR,
      // The bare message: the position is no longer folded into it.
      message: "table does not exist [table=missing]",
      position: 21,
    });
    expect(sql.slice(error.position)).toBe("missing");

    const positionOf = async (
      sql: string,
      reply: (requestId: bigint) => Uint8Array,
    ): Promise<number | undefined> => {
      const query = await session.query(sql, { errorPosition: true });
      connection.receive(reply(query.requestId));
      const failure = await query.completion.catch((caught: unknown) => caught);
      expect(failure).toBeInstanceOf(QwpEgressQueryError);
      return (failure as QwpEgressQueryError).position;
    };
    // -1: the error does not point into the SQL text.
    await expect(
      positionOf("select 2", (requestId) =>
        queryError(requestId, "cancelled by client", QWP_STATUS.CANCELLED, -1),
      ),
    ).resolves.toBeUndefined();
    // A request the server cannot decode is answered with the baseline frame,
    // flags or not, which carries no service account either.
    const undecodable = await session.query("select 3", {
      errorPosition: true,
    });
    connection.receiveAsIs(
      queryError(undecodable.requestId, "incomplete varint: buffer underflow"),
    );
    const baseline = await undecodable.completion.catch(
      (caught: unknown) => caught,
    );
    expect(baseline).toBeInstanceOf(QwpEgressQueryError);
    expect(baseline).toMatchObject({
      message: "incomplete varint: buffer underflow",
      position: undefined,
      serviceAccount: undefined,
    });
    // Zero is the start of the statement, and reported as such.
    await expect(
      positionOf("COPY t FROM stdin", (requestId) =>
        queryError(
          requestId,
          "COPY ... FROM is not supported on egress",
          QWP_STATUS.PARSE_ERROR,
          0,
        ),
      ),
    ).resolves.toBe(0);
    await session.close();
  });

  it("reports a detailed response queued at close as the closed session", async () => {
    // The flags a terminal response is decoded with outlive its query. A
    // RESULT_END still queued when the session closes therefore decodes, and
    // is reported as the closed session it is -- not as a malformed frame,
    // which would also close the connection a second time, as a protocol
    // violation.
    const connection = new FakeConnection();
    const session = createQwpEgressSession(connection, { bufferPoolSize: 1 });
    connection.receive(serverInfo(DETAILS));
    const query = await session.query("select * from x", { stats: true });
    connection.receive(emptyResultBatch(query.requestId, 0));
    connection.receive(emptyResultBatch(query.requestId, 1));
    connection.receive(
      resultEnd(query.requestId, 0n, 1n, queryStats([1, 2, 0, 0], false)),
    );
    // The first batch fills the one-slot pool, so the receive loop waits on
    // the second, with the RESULT_END queued behind it, until close() ends
    // the query.
    await new Promise((resolve) => setTimeout(resolve, 0));

    await session.close();
    await expect(query.completion).rejects.toMatchObject({
      name: "QwpEgressSessionClosedError",
    });
    expect(connection.closeCalls).toEqual([{ code: 1000, reason: "" }]);
  });

  it("rejects a row window the server cannot honour before sending anything", async () => {
    // A server with per-query timeouts but without the query details would
    // stream every row too.
    const timeoutsOnly = await openSession(
      QWP_EGRESS_CAPABILITY.QUERY_FLAGS | QUERY_TIMEOUT_CAPABILITY,
    );
    await expect(
      timeoutsOnly.session.query("select 1", { maxRows: 10 }),
    ).rejects.toBeInstanceOf(QwpEgressRowWindowUnsupportedError);
    expect(timeoutsOnly.connection.sent).toEqual([]);
    await timeoutsOnly.session.close();

    const { connection, session } = await openSession(
      QWP_EGRESS_CAPABILITY.QUERY_FLAGS,
    );
    for (const options of [
      { maxRows: 10 },
      { skipRows: 5 },
      { ...ALL_DETAILS, skipRows: 1n, maxRows: 0 },
      // maxRows: 0 is a window on its own, unlike skipRows: 0 below: such a
      // server would stream every row of a query that asked for none.
      { maxRows: 0 },
      { maxRows: 0n },
    ] satisfies QwpEgressQueryOptions[]) {
      const error = await session
        .query("select 1", options)
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(QwpEgressRowWindowUnsupportedError);
      expect(error).toMatchObject({
        name: "QwpEgressRowWindowUnsupportedError",
        message: expect.stringContaining("does not advertise QUERY_DETAILS"),
      });
    }
    expect(connection.sent).toEqual([]);

    // The session stays usable, and skipping no rows needs no capability.
    const query = await session.query("select 1", { skipRows: 0 });
    expect(
      requestTail(connection.sent[0], query.requestId, "select 1"),
    ).toEqual(flagged(0));
    connection.receive(resultEnd(query.requestId, 0n, 0n));
    await expect(query.completion).resolves.toMatchObject({
      kind: "result-end",
    });
    await session.close();
  });

  it("validates the row window before waiting for SERVER_INFO", async () => {
    const connection = new FakeConnection();
    const session = createQwpEgressSession(connection);
    for (const [options, message] of [
      [{ skipRows: -1 }, "skipRows must be a non-negative safe integer"],
      [{ maxRows: 1.5 }, "maxRows must be a non-negative safe integer"],
      [{ skipRows: 2 ** 53 }, "skipRows must be a non-negative safe integer"],
      [
        { maxRows: 1n << 63n },
        "maxRows must be a bigint between 0 and 9223372036854775807",
      ],
      [
        { skipRows: -1n },
        "skipRows must be a bigint between 0 and 9223372036854775807",
      ],
    ] as const) {
      await expect(session.query("select 1", options)).rejects.toThrow(
        new RangeError(message),
      );
    }

    connection.receive(serverInfo(DETAILS));
    // Null leaves an option unset, as it does the others.
    const query = await session.query("select 1", {
      skipRows: null as unknown as number,
      maxRows: (1n << 63n) - 1n,
    });
    expect(connection.sent).toHaveLength(1);
    expect(
      requestTail(connection.sent[0], query.requestId, "select 1"),
    ).toEqual([QWP_QUERY_FLAG_MAX_ROWS, ...new Array(8).fill(0xff), 0x7f]);
    await session.close();
    await query.completion.catch(() => undefined);
  });

  it.each([
    ["omits a row count that was asked for", { countRows: true }, undefined],
    [
      "adds statistics nobody asked for",
      { countRows: false },
      queryStats([1, 2, 3, 4], false),
    ],
    [
      "omits a designated timestamp that was asked for",
      { designatedTimestamp: true },
      undefined,
    ],
    [
      "adds a designated timestamp nobody asked for",
      { designatedTimestamp: false },
      designatedTimestamp(0),
    ],
    [
      "names a designated timestamp no result can have",
      { designatedTimestamp: true },
      designatedTimestamp(-2),
    ],
  ] as const)(
    "fails a session whose RESULT_END %s",
    async (_label, options, trailer) => {
      const { connection, session } = await openSession();
      const query = await session.query("select * from x", options);
      connection.receive(firstResultBatch(query.requestId));
      connection.receive(resultEnd(query.requestId, 3n, 0n, trailer));

      await expect(query.completion).rejects.toBeInstanceOf(QwpProtocolError);
      await vi.waitFor(() =>
        expect(connection.closeCalls).toContainEqual({
          code: 1002,
          reason: "invalid QWP egress message",
        }),
      );
      await session.close();
    },
  );

  describe("service account", () => {
    // 2-, 3- and 4-byte UTF-8 characters
    const UNICODE_ACCOUNT = "s\u00e9rvice \u20ac\uD834\uDD1E";

    /**
     * The bytes a request carries after its bind section when it names
     * `account` and sets no other flag.
     */
    function namingAccount(account: string): number[] {
      const bytes = Array.from(new TextEncoder().encode(account));
      // 0x200 as a varint, then the name's length, below 0x80 here
      return [0x80, 0x04, bytes.length, ...bytes];
    }

    async function run(
      connection: VersionedFakeConnection,
      session: QwpEgressSession,
      sql: string,
      reply: (requestId: bigint) => Uint8Array = (requestId) =>
        execDone(requestId),
      options: QwpEgressQueryOptions = {},
    ): Promise<{ tail: number[]; outcome: unknown }> {
      const query = await session.query(sql, options);
      const tail = requestTail(connection.sent.at(-1)!, query.requestId, sql);
      connection.receive(reply(query.requestId));
      const outcome = await query.completion.catch((caught: unknown) => caught);
      return { tail, outcome };
    }

    /** The end of a query whose service account the user may not assume. */
    const refusal = (requestId: bigint): Uint8Array =>
      queryError(
        requestId,
        "User cannot assume service account",
        QWP_STATUS.SECURITY_ERROR,
      );

    /** The end of a query that ran as the account it asked for, and failed. */
    const invalidColumn = (requestId: bigint): Uint8Array =>
      queryError(requestId, "Invalid column", QWP_STATUS.PARSE_ERROR);

    it("names the account with every query and takes the one each reports", async () => {
      // As ASSUME SERVICE ACCOUNT, EXIT SERVICE ACCOUNT and a revoked grant
      // leave the connection: the session takes the account a query reports
      // before its completion settles, and names it with the next query.
      const { connection, session } = await openSession();
      expect(session.serviceAccount).toBeNull();

      const first = await run(connection, session, "select 1");
      expect(first.tail).toEqual(namingAccount(""));
      expect(first.outcome).toMatchObject({ serviceAccount: "" });

      connection.serviceAccountReport = UNICODE_ACCOUNT;
      const assumed = await run(connection, session, "assume");
      expect(assumed.tail).toEqual(namingAccount(""));
      expect(assumed.outcome).toMatchObject({
        kind: "exec-done",
        serviceAccount: UNICODE_ACCOUNT,
      });
      expect(session.serviceAccount).toBe(UNICODE_ACCOUNT);

      // a result reports it too
      const selected = await run(connection, session, "select 2", (requestId) =>
        resultEnd(requestId, 0n),
      );
      expect(selected.tail).toEqual(namingAccount(UNICODE_ACCOUNT));
      expect(selected.outcome).toMatchObject({
        kind: "result-end",
        serviceAccount: UNICODE_ACCOUNT,
      });

      // revoked: the query fails, and the connection runs as the user
      connection.serviceAccountReport = "";
      const revoked = await run(connection, session, "select 3", refusal);
      expect(revoked.tail).toEqual(namingAccount(UNICODE_ACCOUNT));
      expect(revoked.outcome).toBeInstanceOf(QwpEgressQueryError);
      expect(revoked.outcome).toMatchObject({
        status: QWP_STATUS.SECURITY_ERROR,
        serviceAccount: "",
      });
      expect(session.serviceAccount).toBeNull();

      const after = await run(connection, session, "select 4");
      expect(after.tail).toEqual(namingAccount(""));
      await session.close();
    });

    it("keeps an account set while a query runs", async () => {
      // A running query reports the account it ran as. An account set after
      // it started is the newer choice: the report must not undo it, or the
      // next query runs as an account the application switched away from.
      const { connection, session } = await openSession();
      const ends: [string, (requestId: bigint) => Uint8Array][] = [
        ["result-end", (requestId) => resultEnd(requestId, 0n)],
        ["exec-done", (requestId) => execDone(requestId)],
        ["query-error", (requestId) => queryError(requestId, "boom")],
      ];
      for (const [kind, end] of ends) {
        // to a service account while the query runs as the user
        session.setServiceAccount(null);
        connection.serviceAccountReport = "";
        const toAccount = await session.query("select 1");
        session.setServiceAccount("sa");
        connection.receive(end(toAccount.requestId));
        const reported = await toAccount.completion.catch(
          (caught: unknown) => caught,
        );
        expect(reported, kind).toMatchObject({ serviceAccount: "" });
        expect(session.serviceAccount, kind).toBe("sa");
        connection.serviceAccountReport = "sa";
        expect((await run(connection, session, "select 2")).tail).toEqual(
          namingAccount("sa"),
        );

        // and back to the user while the query runs as "writer"
        session.setServiceAccount("writer");
        connection.serviceAccountReport = "writer";
        const toUser = await session.query("insert into t values (1)");
        session.setServiceAccount(null);
        connection.receive(end(toUser.requestId));
        await toUser.completion.catch(() => undefined);
        expect(session.serviceAccount, kind).toBeNull();
        connection.serviceAccountReport = "";
        expect((await run(connection, session, "select 3")).tail).toEqual(
          namingAccount(""),
        );
      }
      await session.close();
    });

    it("takes the account a query reports before the query settles", async () => {
      // The first reaction to a completion already reads the account the
      // query reported: here a revoked grant, which leaves the user.
      const { connection, session } = await openSession();
      const ends: [string, (requestId: bigint) => Uint8Array][] = [
        ["result-end", (requestId) => resultEnd(requestId, 0n)],
        ["exec-done", (requestId) => execDone(requestId)],
        [
          "query-error",
          (requestId) =>
            queryError(requestId, "revoked", QWP_STATUS.SECURITY_ERROR),
        ],
      ];
      for (const [kind, end] of ends) {
        session.setServiceAccount("sa");
        const query = await session.query("select 1");
        let seen: string | null | undefined;
        const read = () => {
          seen = session.serviceAccount;
        };
        const settled = query.completion.then(read, read);
        connection.receive(end(query.requestId));
        await settled;
        expect(seen, kind).toBeNull();
      }
      await session.close();
    });

    it("names the account set while a query waits to start", async () => {
      // The account is taken when the query starts, not when query() is
      // called: here once SERVER_INFO has arrived.
      const connection = new VersionedFakeConnection(QWP_EGRESS_MAX_VERSION);
      const session = createQwpEgressSession(connection);
      const starting = session.query("select 1");
      session.setServiceAccount("sa");
      connection.receive(serverInfo(DETAILS));
      const query = await starting;
      expect(
        requestTail(connection.sent[0], query.requestId, "select 1"),
      ).toEqual(namingAccount("sa"));
      connection.serviceAccountReport = "sa";
      connection.receive(execDone(query.requestId));
      await query.completion;

      // Its report counts, too: the user may not assume the account set, and
      // the session runs as the user again.
      const refusing = session.query("select 2");
      session.setServiceAccount("sb");
      const refused = await refusing;
      expect(
        requestTail(connection.sent[1], refused.requestId, "select 2"),
      ).toEqual(namingAccount("sb"));
      connection.serviceAccountReport = "";
      connection.receive(
        queryError(refused.requestId, "refused", QWP_STATUS.SECURITY_ERROR),
      );
      await expect(refused.completion).rejects.toThrow("refused");
      expect(session.serviceAccount).toBeNull();
      await session.close();
    });

    it("keeps an account set while a query that names its own waits to start", async () => {
      // The query chose its account when query() was called, so the account
      // set since is the newer choice, as one set while a query runs is. The
      // query still runs as the account it names, but its report must not make
      // that the session's.
      const { connection, session } = await openSession();
      for (const [named, onWire] of [
        ["sb", "sb"],
        [null, ""],
      ] as const) {
        session.setServiceAccount("before");
        const starting = session.query("select 1", { serviceAccount: named });
        session.setServiceAccount("sa");
        const query = await starting;
        expect(
          requestTail(connection.sent.at(-1)!, query.requestId, "select 1"),
        ).toEqual(namingAccount(onWire));
        connection.serviceAccountReport = onWire;
        connection.receive(execDone(query.requestId));
        await expect(query.completion).resolves.toMatchObject({
          serviceAccount: onWire,
        });
        expect(session.serviceAccount, String(named)).toBe("sa");
        connection.serviceAccountReport = "sa";
        expect((await run(connection, session, "select 2")).tail).toEqual(
          namingAccount("sa"),
        );
      }
      await session.close();
    });

    it("keeps the account when the server reports none", async () => {
      // The baseline QUERY_ERROR of a request the server did not read changed
      // no account.
      const { connection, session } = await openSession();
      session.setServiceAccount("sa");
      const query = await session.query("select 1");
      connection.receiveAsIs(
        queryError(query.requestId, "incomplete varint: buffer underflow"),
      );
      const error = await query.completion.catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(QwpEgressQueryError);
      expect(error).toMatchObject({ serviceAccount: undefined });
      expect(session.serviceAccount).toBe("sa");

      connection.serviceAccountReport = "sa";
      expect((await run(connection, session, "select 2")).tail).toEqual(
        namingAccount("sa"),
      );
      await session.close();
    });

    it("reports the account on the error of a query cancelled as its result ends", async () => {
      // The server had ended the result before it read the CANCEL, so the
      // client makes the error. It carries the account RESULT_END reported, as
      // the QUERY_ERROR of a server that honoured the CANCEL does.
      const { connection, session } = await openSession();
      const query = await session.query("select * from x", {
        serviceAccount: "sa",
      });
      await query.cancel();
      connection.serviceAccountReport = "sa";
      connection.receive(firstResultBatch(query.requestId));
      connection.receive(resultEnd(query.requestId));
      const error = await query.completion.catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(QwpEgressQueryError);
      expect(error).toMatchObject({
        status: QWP_STATUS.CANCELLED,
        position: undefined,
        serviceAccount: "sa",
      });
      expect(session.serviceAccount).toBe("sa");
      await session.close();
    });

    it.each([
      ["cancel()", "sa", null],
      ["cancel()", null, "sb"],
      ["its timeout", "sa", null],
      ["its timeout", null, "sb"],
    ] as const)(
      "takes the account a query reports that %s ended while its consumer waits, option %s",
      async (ending, option, before) => {
        // The server honoured the CANCEL, and the consumer, unlike one that
        // left, still waits for the outcome. A cancelled query counts like one
        // that succeeded either way.
        vi.useFakeTimers();
        try {
          const { connection, session } = await openSession();
          session.setServiceAccount(before);
          const query = await session.query("select 1", {
            serviceAccount: option,
            ...(ending === "its timeout" ? { timeoutMs: 25 } : {}),
          });
          const outcome = query.completion.catch((caught: unknown) => caught);
          if (ending === "cancel()") await query.cancel();
          else await vi.advanceTimersByTimeAsync(25);
          expect(query.isDone()).toBe(false);

          connection.serviceAccountReport = option ?? "";
          connection.receive(
            queryError(query.requestId, "cancelled", QWP_STATUS.CANCELLED),
          );
          await expect(outcome).resolves.toBeInstanceOf(
            ending === "cancel()"
              ? QwpEgressQueryError
              : QwpEgressQueryTimeoutError,
          );
          expect(session.serviceAccount).toBe(option);
          expect((await run(connection, session, "select 2")).tail).toEqual(
            namingAccount(option ?? ""),
          );
          await session.close();
        } finally {
          vi.useRealTimers();
        }
      },
    );

    it.each([
      [
        "a result",
        "select 1",
        { serviceAccount: "sa" },
        null,
        (requestId: bigint) => resultEnd(requestId, 0n),
        "sa",
      ],
      [
        "a cancelled query",
        "select 1",
        { serviceAccount: "sa" },
        null,
        (requestId: bigint) =>
          queryError(requestId, "cancelled", QWP_STATUS.CANCELLED),
        "sa",
      ],
      [
        "a result that ran as the user",
        "select 1",
        { serviceAccount: null },
        "sa",
        (requestId: bigint) => resultEnd(requestId, 0n),
        null,
      ],
      [
        "a cancelled query that ran as the user",
        "select 1",
        { serviceAccount: null },
        "sa",
        (requestId: bigint) =>
          queryError(requestId, "cancelled", QWP_STATUS.CANCELLED),
        null,
      ],
      [
        // of a connection that a browser's cookie opened as the account
        "a cancelled query that names none",
        "select 1",
        {},
        null,
        (requestId: bigint) =>
          queryError(requestId, "cancelled", QWP_STATUS.CANCELLED),
        "sa",
      ],
      [
        "an ASSUME",
        "assume service account sa",
        {},
        null,
        (requestId: bigint) => execDone(requestId),
        "sa",
      ],
      [
        "an EXIT",
        "exit service account sa",
        {},
        "sa",
        (requestId: bigint) => execDone(requestId),
        null,
      ],
    ] as const)(
      "takes the account %s reports once its consumer has left",
      async (_kind, sql, options, before, end, after) => {
        // Leaving iteration abandons the query while the server still runs it.
        // The next query waits for it to drain, and runs as the account it
        // leaves, whether or not anybody still reads its outcome, and whether
        // the server heard the CANCEL or had finished the query already.
        const { connection, session } = await openSession();
        session.setServiceAccount(before);
        const left = await session.query(sql, options);
        const outcome = left.completion.catch((caught: unknown) => caught);
        await left[Symbol.asyncIterator]().return!();
        await expect(outcome).resolves.toBeInstanceOf(
          QwpEgressQueryAbandonedError,
        );
        expect(session.serviceAccount).toBe(before);

        const starting = session.query("select 2");
        connection.serviceAccountReport = after ?? "";
        connection.receive(end(left.requestId));
        const next = await starting;
        expect(session.serviceAccount).toBe(after);
        expect(
          requestTail(connection.sent.at(-1)!, next.requestId, "select 2"),
        ).toEqual(namingAccount(after ?? ""));
        connection.receive(execDone(next.requestId));
        await next.completion;
        await session.close();
      },
    );

    it.each([
      ["honoured the CANCEL", "sb"],
      ["honoured the CANCEL", null],
      ["had ended the result", "sb"],
      ["had ended the result", null],
    ] as const)(
      "takes the account of a views query whose callback threw when the server %s, option %s",
      async (how, option) => {
        // The completion rejects with the callback's error, but the server
        // failed nothing: the client cancelled the query, as it does one whose
        // consumer leaves iteration. Whether the server heard the CANCEL or had
        // finished the query already must not decide the account of the next.
        const { connection, session } = await openSession();
        session.setServiceAccount("sa");
        const thrown = new Error("consumer failed");
        const query = await session.queryViews(
          "select * from x",
          () => {
            throw thrown;
          },
          { serviceAccount: option },
        );
        connection.receive(firstResultBatch(query.requestId));
        await expect(query.completion).rejects.toBe(thrown);

        connection.serviceAccountReport = option ?? "";
        connection.receive(
          how === "honoured the CANCEL"
            ? queryError(query.requestId, "cancelled", QWP_STATUS.CANCELLED)
            : resultEnd(query.requestId),
        );
        expect((await run(connection, session, "select 2")).tail).toEqual(
          namingAccount(option ?? ""),
        );
        expect(session.serviceAccount).toBe(option);
        await session.close();
      },
    );

    it.each(["leaving iteration", "its timeout"] as const)(
      "reports a refused account with the next query when %s released the first",
      async (released) => {
        // The grant was revoked, and the query that finds out has no consumer
        // left to tell. Taking the user's account it reports would run the
        // next statement, an INSERT here, as the user without a word.
        vi.useFakeTimers();
        try {
          const { connection, session } = await openSession();
          const byTimeout = released === "its timeout";
          session.setServiceAccount("sa");
          const refused = await session.query(
            "select 1",
            byTimeout ? { timeoutMs: 25 } : {},
          );
          const outcome = refused.completion.catch((caught: unknown) => caught);
          // The timeout releases its caller after the grace period.
          if (byTimeout) await vi.advanceTimersByTimeAsync(25 + 5_000);
          else await refused[Symbol.asyncIterator]().return!();
          await expect(outcome).resolves.toBeInstanceOf(
            byTimeout
              ? QwpEgressQueryTimeoutError
              : QwpEgressQueryAbandonedError,
          );

          const sql = "insert into t values (1)";
          const starting = session.query(sql);
          connection.serviceAccountReport = "";
          connection.receive(refusal(refused.requestId));
          const next = await starting;
          expect(session.serviceAccount).toBe("sa");
          expect(
            requestTail(connection.sent.at(-1)!, next.requestId, sql),
          ).toEqual(namingAccount("sa"));
          connection.receive(refusal(next.requestId));
          await expect(next.completion).rejects.toMatchObject({
            name: "QwpEgressQueryError",
            status: QWP_STATUS.SECURITY_ERROR,
            message: "User cannot assume service account",
            serviceAccount: "",
          });

          // This refusal reached a caller, so the session runs as the user.
          expect(session.serviceAccount).toBeNull();
          expect((await run(connection, session, "select 2")).tail).toEqual(
            namingAccount(""),
          );
          await session.close();
        } finally {
          vi.useRealTimers();
        }
      },
    );

    /** Runs a query that is refused the session's account, and leaves it unread. */
    async function refuseUnread(
      connection: VersionedFakeConnection,
      session: QwpEgressSession,
    ): Promise<QwpEgressQuery> {
      const refused = await session.query("select 1");
      connection.serviceAccountReport = "";
      connection.receive(refusal(refused.requestId));
      await vi.waitFor(() => expect(refused.isDone()).toBe(true));
      return refused;
    }

    it.each<[string, (query: QwpEgressQuery) => unknown]>([
      ["nobody consumes the query", () => undefined],
      [
        "its iterator is closed unread",
        (query) => query[Symbol.asyncIterator]().return!(),
      ],
      [
        "a stream over it is destroyed unread",
        async (query) => {
          const stream = Readable.from(query);
          stream.destroy();
          await once(stream, "close");
        },
      ],
    ])("keeps a refused account when %s", async (_how, leave) => {
      // The refusal has arrived, but its consumer leaves without it, and hears
      // no more of it than one that left before. The session used to run the
      // next statement, an INSERT here, as the user all the same.
      const { connection, session } = await openSession();
      session.setServiceAccount("sa");
      await leave(await refuseUnread(connection, session));
      expect(session.serviceAccount).toBe("sa");

      const sql = "insert into t values (1)";
      const next = await run(connection, session, sql, refusal);
      expect(next.tail).toEqual(namingAccount("sa"));
      expect(next.outcome).toMatchObject({
        name: "QwpEgressQueryError",
        status: QWP_STATUS.SECURITY_ERROR,
        serviceAccount: "",
      });

      // This refusal reached a caller, so the session runs as the user.
      expect(session.serviceAccount).toBeNull();
      expect((await run(connection, session, "select 2")).tail).toEqual(
        namingAccount(""),
      );
      await session.close();
    });

    it("keeps a refused account after a wait that ended before the refusal", async () => {
      const { connection, session } = await openSession();
      session.setServiceAccount("sa");
      const refused = await session.query("select 1");
      await expect(refused.awaitCompletion(1)).resolves.toBe(false);
      connection.receive(refusal(refused.requestId));
      await vi.waitFor(() => expect(refused.isDone()).toBe(true));
      expect(session.serviceAccount).toBe("sa");
      await session.close();
    });

    it.each<[string, (query: QwpEgressQuery) => Promise<unknown>]>([
      ["iteration throws", (query) => query[Symbol.asyncIterator]().next()],
      ["completion rejects", (query) => query.completion],
      ["awaitCompletion() throws", (query) => query.awaitCompletion(60_000)],
    ])("gives up a refused account once %s", async (_how, read) => {
      // Whether the consumer already waits when the refusal arrives, or reads
      // it later, the session runs as the user by the time it has the error.
      for (const waiting of [true, false]) {
        const { connection, session } = await openSession();
        session.setServiceAccount("sa");
        let reading: Promise<unknown>;
        if (waiting) {
          const refused = await session.query("select 1");
          reading = read(refused);
          connection.receive(refusal(refused.requestId));
        } else {
          const refused = await refuseUnread(connection, session);
          expect(session.serviceAccount).toBe("sa");
          reading = read(refused);
        }
        const heard = await reading.catch((error: unknown) => ({
          error,
          account: session.serviceAccount,
        }));
        expect(heard).toEqual({
          error: expect.any(QwpEgressQueryError),
          account: null,
        });
        expect((await run(connection, session, "select 2")).tail).toEqual(
          namingAccount(""),
        );
        await session.close();
      }
    });

    it("keeps a refused account until somebody asks a views query how it ended", async () => {
      const { connection, session } = await openSession();
      session.setServiceAccount("sa");
      const refused = await session.queryViews("select 1", () => undefined);
      connection.receive(refusal(refused.requestId));
      await vi.waitFor(() => expect(refused.isDone()).toBe(true));
      expect(session.serviceAccount).toBe("sa");

      await expect(refused.completion).rejects.toBeInstanceOf(
        QwpEgressQueryError,
      );
      expect(session.serviceAccount).toBeNull();
      await session.close();
    });

    it("does not let a refusal read late undo what settled the account since", async () => {
      const { connection, session } = await openSession();
      const read = (refused: QwpEgressQuery) =>
        expect(refused.completion).rejects.toBeInstanceOf(QwpEgressQueryError);

      // The application chose the account again.
      session.setServiceAccount("sa");
      let refused = await refuseUnread(connection, session);
      session.setServiceAccount("sa");
      await read(refused);
      expect(session.serviceAccount).toBe("sa");

      // The server took the account after all.
      refused = await refuseUnread(connection, session);
      connection.serviceAccountReport = "sa";
      await run(connection, session, "select 2");
      await read(refused);
      expect(session.serviceAccount).toBe("sa");

      // The refusal was read from the next query, a statement assumed the
      // account again, and that was refused too, which nobody has read yet.
      refused = await refuseUnread(connection, session);
      await run(connection, session, "select 2", refusal);
      expect(session.serviceAccount).toBeNull();
      connection.serviceAccountReport = "sa";
      await run(connection, session, "assume service account sa");
      const later = await refuseUnread(connection, session);
      await read(refused);
      expect(session.serviceAccount).toBe("sa");
      await read(later);
      expect(session.serviceAccount).toBeNull();
      await session.close();
    });

    it("gives up a refused account whichever of its unread refusals is read", async () => {
      // Until a refusal is read, the queries after it name the account as well
      // and are refused in turn. Any of them tells its consumer all there is to
      // know, so the session need not wait for the latest one to be read.
      const { connection, session } = await openSession();
      for (const read of [0, 1]) {
        session.setServiceAccount("sa");
        const refused = [
          await refuseUnread(connection, session),
          await refuseUnread(connection, session),
        ];
        expect(session.serviceAccount).toBe("sa");
        await expect(refused[read].completion).rejects.toBeInstanceOf(
          QwpEgressQueryError,
        );
        expect(session.serviceAccount, `refusal ${read}`).toBeNull();
      }
      await session.close();
    });

    it("keeps its account when a query refused another one has no consumer left", async () => {
      // The refused account is the query's own, so the session goes on as the
      // one it had, not as the user the server reports.
      const { connection, session } = await openSession();
      session.setServiceAccount("sa");
      const refused = await session.query("select 1", { serviceAccount: "sb" });
      refused.completion.catch(() => undefined);
      await refused[Symbol.asyncIterator]().return!();
      const starting = session.query("select 2");
      connection.serviceAccountReport = "";
      connection.receive(
        queryError(refused.requestId, "refused", QWP_STATUS.SECURITY_ERROR),
      );
      const next = await starting;
      expect(session.serviceAccount).toBe("sa");
      expect(
        requestTail(connection.sent.at(-1)!, next.requestId, "select 2"),
      ).toEqual(namingAccount("sa"));
      await session.close();
    });

    it("keeps its account when a query is refused the one its options name", async () => {
      // The caller hears of the refusal, which is about the query's account
      // alone. Taking the user's, which the server reports, would run the next
      // statement, an INSERT here, with the user's rights, although nothing
      // refused the session's account.
      const { connection, session } = await openSession();
      session.setServiceAccount("sa");
      connection.serviceAccountReport = "";
      const refused = await run(connection, session, "select 1", refusal, {
        serviceAccount: "sb",
      });
      expect(refused.tail).toEqual(namingAccount("sb"));
      expect(refused.outcome).toBeInstanceOf(QwpEgressQueryError);
      expect(refused.outcome).toMatchObject({
        status: QWP_STATUS.SECURITY_ERROR,
        serviceAccount: "",
      });
      expect(session.serviceAccount).toBe("sa");
      connection.serviceAccountReport = "sa";
      expect(
        (await run(connection, session, "insert into t values (1)")).tail,
      ).toEqual(namingAccount("sa"));

      // So does a query that names the session's own account. The next one that
      // takes it from the session is refused in turn, and only then does the
      // session run as the user.
      connection.serviceAccountReport = "";
      await run(connection, session, "select 2", refusal, {
        serviceAccount: "sa",
      });
      expect(session.serviceAccount).toBe("sa");
      const own = await run(connection, session, "select 3", refusal);
      expect(own.tail).toEqual(namingAccount("sa"));
      expect(own.outcome).toMatchObject({ status: QWP_STATUS.SECURITY_ERROR });
      expect(session.serviceAccount).toBeNull();
      await session.close();
    });

    it.each<[string, string | null, string, (id: bigint) => Uint8Array]>([
      ["one it names", "sb", "sb", invalidColumn],
      ["the user", null, "", invalidColumn],
      // of a connection that a browser's cookie opened as an account
      ["the cookie's", null, "cookie", invalidColumn],
      // which the user may no longer assume: the server reports the user
      ["a refused cookie's", null, "", refusal],
    ])(
      "keeps its account when a query whose option asks for %s fails",
      async (_kind, option, reported, end) => {
        // Nothing refused the session's own account. It used to go on as the
        // option's: after the last of these, its queries were refused in turn,
        // and ran as the cookie's account once the user might assume it again.
        const { connection, session } = await openSession();
        session.setServiceAccount("sa");
        connection.serviceAccountReport = reported;
        const failed = await run(connection, session, "select nosuch", end, {
          serviceAccount: option,
        });
        expect(failed.tail).toEqual(namingAccount(option ?? ""));
        expect(failed.outcome).toMatchObject({
          name: "QwpEgressQueryError",
          serviceAccount: reported,
        });
        expect(session.serviceAccount).toBe("sa");
        expect(
          (await run(connection, session, "insert into t values (1)")).tail,
        ).toEqual(namingAccount("sa"));
        await session.close();
      },
    );

    it("takes the account a statement leaves whatever account its options name", async () => {
      // An ASSUME or EXIT reports another account than the one it ran as, as a
      // refused query does, but it succeeded, and the connection runs as the
      // reported account.
      const { connection, session } = await openSession();
      for (const [sql, after] of [
        ["assume service account sc", "sc"],
        ["exit service account sb", null],
      ] as const) {
        session.setServiceAccount("sa");
        connection.serviceAccountReport = after ?? "";
        const statement = await run(connection, session, sql, undefined, {
          serviceAccount: "sb",
        });
        expect(statement.tail).toEqual(namingAccount("sb"));
        expect(statement.outcome).toMatchObject({
          kind: "exec-done",
          serviceAccount: after ?? "",
        });
        expect(session.serviceAccount).toBe(after);
        expect((await run(connection, session, "select 1")).tail).toEqual(
          namingAccount(after ?? ""),
        );
      }
      await session.close();
    });

    /**
     * Starts "select 2" while the CANCEL of an earlier query is still being
     * written. Frames leave one after another, so its request has not been
     * sent when this returns, although nothing else holds it. `release()`
     * lets the CANCEL finish.
     */
    async function startBehindCancel(version?: number) {
      const { connection, session } = await openSession(DETAILS, version);
      const left = await session.query("select 1");
      left.completion.catch(() => undefined);
      let finishCancel!: () => void;
      connection.onSend = (payload) =>
        payload[0] === QWP_EGRESS_MESSAGE.CANCEL
          ? new Promise<void>((resolve) => {
              finishCancel = resolve;
            })
          : Promise.resolve();
      const leaving = left[Symbol.asyncIterator]().return!();
      await vi.waitFor(() => expect(connection.sent).toHaveLength(2));
      connection.receive(
        queryError(left.requestId, "cancelled", QWP_STATUS.CANCELLED),
      );
      const starting = session.query("select 2");
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(connection.sent).toHaveLength(2);
      const release = async () => {
        finishCancel();
        await leaving;
      };
      return { connection, session, starting, release };
    }

    it("names the account set while a request waits for an earlier frame", async () => {
      const { connection, session, starting, release } =
        await startBehindCancel();
      session.setServiceAccount("sa");
      await release();
      const query = await starting;
      expect(
        requestTail(connection.sent[2], query.requestId, "select 2"),
      ).toEqual(namingAccount("sa"));
      connection.serviceAccountReport = "sa";
      connection.receive(execDone(query.requestId));
      await query.completion;
      expect(session.serviceAccount).toBe("sa");
      await session.close();
    });

    it("withdraws a waiting request whose endpoint cannot name the account set", async () => {
      // The endpoint could run the query when it started, as the user, and
      // cannot run it as the account set since. Only the query fails: encoding
      // its request all the same would fail the session, which has no reconnect
      // to recover with.
      const { connection, session, starting, release } =
        await startBehindCancel(QWP_VERSION);
      session.setServiceAccount("sa");
      await release();
      const query = await starting;
      await expect(query.completion).rejects.toMatchObject({
        name: "QwpEgressServiceAccountUnsupportedError",
        serviceAccount: "sa",
      });
      expect(connection.sent).toHaveLength(2);

      session.setServiceAccount(null);
      const next = await run(connection, session, "select 3");
      expect(next.tail).toEqual([]);
      expect(next.outcome).toMatchObject({ kind: "exec-done" });
      expect(connection.closeCalls).toEqual([]);
      await session.close();
    });

    it("runs a query as the account its options name", async () => {
      const { connection, session } = await openSession();
      session.setServiceAccount("sa");
      // another account, which the session then runs as, as the server reports
      connection.serviceAccountReport = "sb";
      const other = await run(connection, session, "select 1", undefined, {
        serviceAccount: "sb",
      });
      expect(other.tail).toEqual(namingAccount("sb"));
      expect(session.serviceAccount).toBe("sb");
      // null and "" name the user
      connection.serviceAccountReport = "";
      for (const serviceAccount of [null, ""]) {
        session.setServiceAccount("sb");
        const user = await run(connection, session, "select 2", undefined, {
          serviceAccount,
        });
        expect(user.tail).toEqual(namingAccount(""));
        expect(session.serviceAccount).toBeNull();
      }
      // undefined names the session's
      session.setServiceAccount("sa");
      connection.serviceAccountReport = "sa";
      const own = await run(connection, session, "select 3", undefined, {
        serviceAccount: undefined,
      });
      expect(own.tail).toEqual(namingAccount("sa"));
      await session.close();
    });

    it("validates the account before anything is sent", async () => {
      const { connection, session } = await openSession();
      for (const bad of [42, {}, "a\uD800", "\uDC00b"]) {
        expect(() => session.setServiceAccount(bad as string)).toThrow(
          TypeError,
        );
        await expect(
          session.query("select 1", { serviceAccount: bad as string }),
        ).rejects.toThrow(TypeError);
      }
      expect(connection.sent).toEqual([]);
      session.setServiceAccount("sa");
      session.setServiceAccount("");
      expect(session.serviceAccount).toBeNull();
      session.setServiceAccount("sa");
      session.setServiceAccount(null);
      expect(session.serviceAccount).toBeNull();
      await session.close();
    });

    it("refuses an account a server cannot read before sending anything", async () => {
      // A version 1 connection, or one without QUERY_FLAGS, would run the
      // query as the user. Such a session names no account, the user's
      // included, and runs queries as the user once it no longer names one.
      for (const [capabilities, version] of [
        [DETAILS, QWP_VERSION],
        [QWP_EGRESS_CAPABILITY.QUERY_DETAILS, QWP_EGRESS_MAX_VERSION],
      ] as const) {
        const { connection, session } = await openSession(
          capabilities,
          version,
        );
        session.setServiceAccount("sa");
        const refused = await session
          .query("select 1")
          .catch((caught: unknown) => caught);
        expect(refused).toBeInstanceOf(QwpEgressServiceAccountUnsupportedError);
        expect(refused).toMatchObject({
          name: "QwpEgressServiceAccountUnsupportedError",
          serviceAccount: "sa",
          message: expect.stringContaining("QWP version 3 and QUERY_FLAGS"),
        });
        await expect(
          session.query("select 1", { serviceAccount: "sb" }),
        ).rejects.toBeInstanceOf(QwpEgressServiceAccountUnsupportedError);
        expect(connection.sent).toEqual([]);
        expect(session.serviceAccount).toBe("sa");

        // Null and "" name the account the connection opened as, which needs
        // no account on the wire, whatever account the session holds.
        for (const serviceAccount of [null, ""] as const) {
          const asOpened = await session.query("select 1", { serviceAccount });
          expect(
            requestTail(
              connection.sent.at(-1)!,
              asOpened.requestId,
              "select 1",
            ),
          ).toEqual([]);
          connection.receive(execDone(asOpened.requestId));
          await asOpened.completion;
          expect(session.serviceAccount).toBe("sa");
        }

        session.setServiceAccount(null);
        // A name in the query's options is refused as the session's is.
        await expect(
          session.query("select 1", { serviceAccount: "sb" }),
        ).rejects.toBeInstanceOf(QwpEgressServiceAccountUnsupportedError);
        const query = await session.query("select 1");
        expect(
          requestTail(connection.sent.at(-1)!, query.requestId, "select 1"),
        ).toEqual([]);
        connection.receive(execDone(query.requestId));
        await expect(query.completion).resolves.not.toHaveProperty(
          "serviceAccount",
        );
        await session.close();
      }
    });

    it("fails a session whose terminal frame lacks the account or garbles it", async () => {
      for (const trailer of [
        undefined,
        // a length that runs past the frame
        (writer: QwpByteWriter) => void writeQwpVarint(writer, 3),
        // not UTF-8
        (writer: QwpByteWriter) => {
          writeQwpVarint(writer, 1);
          writer.writeUint8(0xff);
        },
      ]) {
        const { connection, session } = await openSession();
        const query = await session.query("select 1");
        connection.receiveAsIs(execDone(query.requestId, 1n, trailer));
        await expect(query.completion).rejects.toBeInstanceOf(QwpProtocolError);
        await session.close();
      }
    });
  });

  describe("variables", () => {
    // 2-, 3- and 4-byte UTF-8 characters
    const VARIABLES = "@lo := 10, @sym := 's\u00e9\u20ac\uD834\uDD1E'";

    /**
     * The bytes a request carries after its bind section when it declares
     * `variables` and sets no other flag but the service account's.
     */
    function declaring(variables: string): number[] {
      const bytes = Array.from(new TextEncoder().encode(variables));
      expect(bytes.length).toBeLessThan(0x80);
      // 0x600 as a varint, the user's empty account, then the variables
      return [0x80, 0x0c, 0x00, bytes.length, ...bytes];
    }

    /**
     * A QUERY_ERROR that ends with the trailers a request that declares
     * variables gets: the position when asked for, the user's account, and
     * where the error lies.
     */
    function errorIn(
      requestId: bigint,
      source: number,
      position?: number,
    ): Uint8Array {
      return withTrailer(
        queryError(
          requestId,
          "unexpected token [,]",
          QWP_STATUS.PARSE_ERROR,
          position,
          "",
        ),
        (writer) => writer.writeUint8(source),
      );
    }

    it("declares the variables after the service account, and none for no text", async () => {
      const { connection, session } = await openSession();
      const declared = await session.query("select @lo", {
        variables: VARIABLES,
      });
      expect(
        requestTail(connection.sent.at(-1)!, declared.requestId, "select @lo"),
      ).toEqual(declaring(VARIABLES));
      connection.receive(execDone(declared.requestId));
      await declared.completion;

      for (const variables of [undefined, null, ""]) {
        const none = await session.query("select 1", { variables });
        expect(
          requestTail(connection.sent.at(-1)!, none.requestId, "select 1"),
          String(variables),
        ).toEqual([0x80, 0x04, 0x00]);
        connection.receive(execDone(none.requestId));
        await none.completion;
      }
      await session.close();
    });

    it("validates the variables before anything is sent", async () => {
      const { connection, session } = await openSession();
      for (const bad of [42, {}, "@a := 'x\uD800'", "\uDC00"]) {
        await expect(
          session.query("select 1", { variables: bad as string }),
        ).rejects.toThrow(TypeError);
      }
      expect(connection.sent).toEqual([]);
      await session.close();
    });

    it("refuses variables a server cannot read before sending anything", async () => {
      // A version 1 connection, or one without QUERY_FLAGS, would run the
      // query without them.
      for (const [capabilities, version] of [
        [DETAILS, QWP_VERSION],
        [QWP_EGRESS_CAPABILITY.QUERY_DETAILS, QWP_EGRESS_MAX_VERSION],
      ] as const) {
        const { connection, session } = await openSession(
          capabilities,
          version,
        );
        const refused = await session
          .query("select @lo", { variables: VARIABLES })
          .catch((caught: unknown) => caught);
        expect(refused).toBeInstanceOf(QwpEgressVariablesUnsupportedError);
        expect(refused).toMatchObject({
          name: "QwpEgressVariablesUnsupportedError",
          message: expect.stringContaining("QWP version 3 and QUERY_FLAGS"),
        });
        expect(connection.sent).toEqual([]);

        // a query that declares none runs there, without the flag
        const query = await session.query("select 1", { variables: "" });
        expect(
          requestTail(connection.sent.at(-1)!, query.requestId, "select 1"),
        ).toEqual([]);
        connection.receive(execDone(query.requestId));
        await query.completion;
        await session.close();
      }
    });

    it("reports where an error lies", async () => {
      const { connection, session } = await openSession();
      for (const source of [QWP_ERROR_SOURCE.VARIABLES, QWP_ERROR_SOURCE.SQL]) {
        for (const errorPosition of [true, false]) {
          const query = await session.query("select @lo", {
            variables: VARIABLES,
            errorPosition,
          });
          connection.receiveAsIs(
            errorIn(query.requestId, source, errorPosition ? 7 : undefined),
          );
          const error = await query.completion.catch(
            (caught: unknown) => caught,
          );
          expect(error).toBeInstanceOf(QwpEgressQueryError);
          expect(error).toMatchObject({
            status: QWP_STATUS.PARSE_ERROR,
            message: "unexpected token [,]",
            serviceAccount: "",
            errorSource: source,
          });
          if (errorPosition) expect(error).toHaveProperty("position", 7);
          else expect(error).not.toHaveProperty("position", 7);
        }
      }
      // An error of a query that declares none carries no source.
      const plain = await session.query("select 1", { errorPosition: true });
      connection.receive(
        queryError(plain.requestId, "boom", QWP_STATUS.PARSE_ERROR, 7),
      );
      const error = await plain.completion.catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(QwpEgressQueryError);
      expect((error as QwpEgressQueryError).errorSource).toBeUndefined();
      await session.close();
    });

    it("fails a session whose QUERY_ERROR lacks where the error lies, or names no source", async () => {
      for (const trailer of [
        undefined,
        (writer: QwpByteWriter) => void writer.writeUint8(2),
      ]) {
        const { connection, session } = await openSession();
        const query = await session.query("select @lo", {
          variables: VARIABLES,
        });
        const frame = queryError(
          query.requestId,
          "boom",
          QWP_STATUS.PARSE_ERROR,
          undefined,
          "",
        );
        connection.receiveAsIs(trailer ? withTrailer(frame, trailer) : frame);
        await expect(query.completion).rejects.toBeInstanceOf(QwpProtocolError);
        await session.close();
      }
    });
  });
});

/** A QWP frame of the given version, as a version 3 query connection gets. */
function versionedFrame(
  payload: Uint8Array,
  version: number,
  flags = 0,
  tableCount = 0,
): Uint8Array {
  const writer = new QwpByteWriter(QWP_HEADER_SIZE + payload.length);
  writeQwpFrameHeader(writer, {
    version,
    flags,
    tableCount,
    payloadLength: payload.length,
  });
  writer.writeBytes(payload);
  return writer.toUint8Array();
}

/** The row of `intervalAndNullBatch()` whose INTERVAL is NULL. */
const isNullIntervalRow = (row: number): boolean => row % 3 === 1;

/**
 * A first RESULT_BATCH of a version 3 connection, of three columns: LONG `x`
 * holding the row number, NULL `n`, and INTERVAL `i` in `unit`, NULL in every
 * row `isNullIntervalRow()` names and from 10 times the row to that plus 9 in
 * the others.
 */
function intervalAndNullBatch(
  rows: number,
  unit: number,
  requestId = 0n,
  version = 3,
): Uint8Array {
  const payload = new QwpByteWriter();
  payload.writeUint8(QWP_EGRESS_MESSAGE.RESULT_BATCH).writeBigUint64(requestId);
  writeQwpVarint(payload, 0); // batch sequence
  writeQwpVarint(payload, 0); // empty dictionary delta start
  writeQwpVarint(payload, 0); // empty dictionary delta count
  writeQwpVarint(payload, 0); // table name
  writeQwpVarint(payload, rows);
  writeQwpVarint(payload, 3); // columns
  writeString(payload, "x");
  payload.writeUint8(QWP_COLUMN_TYPE.LONG);
  writeString(payload, "n");
  payload.writeUint8(QWP_COLUMN_TYPE.NULL);
  writeString(payload, "i");
  payload.writeUint8(QWP_COLUMN_TYPE.INTERVAL);
  // x: no NULLs
  payload.writeUint8(0);
  for (let row = 0; row < rows; row++) payload.writeBigInt64(BigInt(row));
  // n: nothing at all
  // i: the null bitmap, the unit, then the bounds of each non-NULL value
  const nulls = new Uint8Array(Math.ceil(rows / 8));
  let hasNulls = false;
  for (let row = 0; row < rows; row++) {
    if (isNullIntervalRow(row)) {
      nulls[row >> 3] |= 1 << (row & 7);
      hasNulls = true;
    }
  }
  if (hasNulls) payload.writeUint8(1).writeBytes(nulls);
  else payload.writeUint8(0);
  payload.writeUint8(unit);
  for (let row = 0; row < rows; row++) {
    if (isNullIntervalRow(row)) continue;
    payload.writeBigInt64(BigInt(row * 10)).writeBigInt64(BigInt(row * 10 + 9));
  }
  return versionedFrame(
    payload.toUint8Array(),
    version,
    QWP_FLAG_DELTA_SYMBOL_DICTIONARY,
    1,
  );
}

/** The type details of `typeDetailsBatch()`, the bytes its descriptors end with. */
interface TypeDetails {
  /** The precision of DECIMAL64 `d`. */
  d?: number;
  /** The precision of DECIMAL256 `e`. */
  e?: number;
  /** The dimensions of DOUBLE_ARRAY `a`. */
  a?: number;
  /** The dimensions of LONG_ARRAY `w`. */
  w?: number;
}

const VERSION_3_TYPE_DETAILS: TypeDetails = { d: 10, e: 76, a: 2, w: 0 };

/**
 * A RESULT_BATCH of three rows, as QuestDB sends it on a connection that
 * negotiated `version`: STRING `s` and VARCHAR `v` holding "", NULL and
 * "héllo", where version 1 sends `s` as VARCHAR; DECIMAL64 `d` of scale 2
 * holding 123.45, NULL and -0.01; DECIMAL256 `e` of scale 0 holding 7, then
 * NULLs; DOUBLE_ARRAY `a`, NULL in every row; LONG_ARRAY `w`, NULL but for a
 * one-element array of 5 in row 2; and INT `i` holding 1, 2 and 3. The
 * descriptors of `d`, `e`, `a` and `w` end with `details`, those it has.
 * Only the first batch of a query, `batchSequence` 0, carries the schema.
 */
function typeDetailsBatch(
  version: number,
  details: TypeDetails,
  batchSequence = 0,
): Uint8Array {
  const payload = new QwpByteWriter();
  payload.writeUint8(QWP_EGRESS_MESSAGE.RESULT_BATCH).writeBigUint64(0n);
  writeQwpVarint(payload, batchSequence);
  writeQwpVarint(payload, 0); // empty dictionary delta start
  writeQwpVarint(payload, 0); // empty dictionary delta count
  writeQwpVarint(payload, 0); // table name
  writeQwpVarint(payload, 3); // rows
  if (batchSequence === 0) {
    const columns: [string, number, number | undefined][] = [
      [
        "s",
        version === 3 ? QWP_COLUMN_TYPE.STRING : QWP_COLUMN_TYPE.VARCHAR,
        undefined,
      ],
      ["v", QWP_COLUMN_TYPE.VARCHAR, undefined],
      ["d", QWP_COLUMN_TYPE.DECIMAL64, details.d],
      ["e", QWP_COLUMN_TYPE.DECIMAL256, details.e],
      ["a", QWP_COLUMN_TYPE.DOUBLE_ARRAY, details.a],
      ["w", QWP_COLUMN_TYPE.LONG_ARRAY, details.w],
      ["i", QWP_COLUMN_TYPE.INT, undefined],
    ];
    writeQwpVarint(payload, columns.length);
    for (const [name, type, detail] of columns) {
      writeString(payload, name);
      payload.writeUint8(type);
      if (detail !== undefined) payload.writeUint8(detail);
    }
  }
  // s and v: row 1 NULL, the offsets, then the bytes of "" and "héllo"
  for (let column = 0; column < 2; column++) {
    payload.writeUint8(1).writeUint8(0b010);
    payload.writeUint32(0).writeUint32(0).writeUint32(6);
    payload.writeUtf8("héllo");
  }
  // d: row 1 NULL, the scale, the values
  payload.writeUint8(1).writeUint8(0b010).writeUint8(2);
  payload.writeBigInt64(12345n).writeBigInt64(-1n);
  // e: rows 1 and 2 NULL, the scale, four words per value
  payload.writeUint8(1).writeUint8(0b110).writeUint8(0);
  payload.writeBigInt64(7n).writeBigInt64(0n).writeBigInt64(0n);
  payload.writeBigInt64(0n);
  // a: every row NULL, so no values
  payload.writeUint8(1).writeUint8(0b111);
  // w: rows 0 and 1 NULL, then one dimension of length 1
  payload.writeUint8(1).writeUint8(0b011);
  payload.writeUint8(1).writeInt32(1).writeBigInt64(5n);
  // i: no NULLs
  payload.writeUint8(0).writeInt32(1).writeInt32(2).writeInt32(3);
  return versionedFrame(
    payload.toUint8Array(),
    version,
    QWP_FLAG_DELTA_SYMBOL_DICTIONARY,
    1,
  );
}

/**
 * The columns `decode()` makes of `typeDetailsBatch()`, with the type details
 * a version 3 schema adds.
 */
function expectedTypeDetailsColumns(version: number) {
  const strings = ["", null, "héllo"];
  const isVersion3 = version === 3;
  return [
    {
      name: "s",
      type: isVersion3 ? QWP_COLUMN_TYPE.STRING : QWP_COLUMN_TYPE.VARCHAR,
      values: strings,
    },
    { name: "v", type: QWP_COLUMN_TYPE.VARCHAR, values: strings },
    {
      name: "d",
      type: QWP_COLUMN_TYPE.DECIMAL64,
      ...(isVersion3 ? { precision: 10 } : {}),
      scale: 2,
      values: [
        { unscaled: 12345n, scale: 2 },
        null,
        { unscaled: -1n, scale: 2 },
      ],
    },
    {
      name: "e",
      type: QWP_COLUMN_TYPE.DECIMAL256,
      ...(isVersion3 ? { precision: 76 } : {}),
      scale: 0,
      values: [{ unscaled: 7n, scale: 0 }, null, null],
    },
    {
      name: "a",
      type: QWP_COLUMN_TYPE.DOUBLE_ARRAY,
      ...(isVersion3 ? { dimensionality: 2 } : {}),
      values: [null, null, null],
    },
    {
      name: "w",
      type: QWP_COLUMN_TYPE.LONG_ARRAY,
      ...(isVersion3 ? { dimensionality: 0 } : {}),
      values: [null, null, { dimensions: [1], values: [5n] }],
    },
    { name: "i", type: QWP_COLUMN_TYPE.INT, values: [1, 2, 3] },
  ];
}

/** The INTERVAL value `intervalAndNullBatch()` sends in `row`. */
function expectedInterval(row: number, unit: QwpIntervalUnit): QwpResultValue {
  return isNullIntervalRow(row)
    ? null
    : { lo: BigInt(row * 10), hi: BigInt(row * 10 + 9), unit };
}

function resultBatchMessage(frame: Uint8Array) {
  const message = decodeQwpEgressMessage(frame);
  if (message.kind !== "result-batch") throw new Error("unexpected message");
  return message;
}

const LONG_MIN = -(2n ** 63n);
const LONG_MAX = 2n ** 63n - 1n;

/**
 * The values of the LONG128 column of `long128Batch()`, one per row: NULL in
 * rows 1 and 4, and -2^63 in one half alone in rows 2 and 5, which makes a
 * value.
 */
const LONG128_VALUES: readonly (QwpLong128Value | null)[] = [
  { low: 1n, high: 2n },
  null,
  { low: LONG_MIN, high: 7n },
  { low: -1n, high: LONG_MAX },
  null,
  { low: 0n, high: LONG_MIN },
  { low: 0x1122334455667788n, high: -2n },
];

/**
 * A first RESULT_BATCH of a version 3 connection, of two columns: LONG `x`
 * holding the row number, and LONG128 `l` holding `LONG128_VALUES`.
 */
function long128Batch(requestId = 0n): Uint8Array {
  const payload = new QwpByteWriter();
  payload.writeUint8(QWP_EGRESS_MESSAGE.RESULT_BATCH).writeBigUint64(requestId);
  writeQwpVarint(payload, 0); // batch sequence
  writeQwpVarint(payload, 0); // empty dictionary delta start
  writeQwpVarint(payload, 0); // empty dictionary delta count
  writeQwpVarint(payload, 0); // table name
  writeQwpVarint(payload, LONG128_VALUES.length);
  writeQwpVarint(payload, 2); // columns
  writeString(payload, "x");
  payload.writeUint8(QWP_COLUMN_TYPE.LONG);
  writeString(payload, "l");
  payload.writeUint8(QWP_COLUMN_TYPE.LONG128);
  // x: no NULLs
  payload.writeUint8(0);
  for (let row = 0; row < LONG128_VALUES.length; row++) {
    payload.writeBigInt64(BigInt(row));
  }
  // l: the null bitmap of rows 1 and 4, then the low and the high half of
  // each non-NULL value
  payload.writeUint8(1).writeUint8(0b10010);
  for (const value of LONG128_VALUES) {
    if (value !== null)
      payload.writeBigInt64(value.low).writeBigInt64(value.high);
  }
  return versionedFrame(
    payload.toUint8Array(),
    3,
    QWP_FLAG_DELTA_SYMBOL_DICTIONARY,
    1,
  );
}

describe("QWP version 3 result columns", () => {
  it("decodes INTERVAL and NULL columns into values", () => {
    const rows = 7;
    const message = resultBatchMessage(
      intervalAndNullBatch(rows, QWP_INTERVAL_UNIT.NANOS),
    );
    expect(message.version).toBe(3);
    const batch = new QwpResultBatchDecoder().decode(message);

    expect(batch.columns[0].values).toEqual([0n, 1n, 2n, 3n, 4n, 5n, 6n]);
    // A NULL column carries no unit, scale or precision.
    expect(batch.columns[1]).toEqual({
      name: "n",
      type: QWP_COLUMN_TYPE.NULL,
      values: new Array(rows).fill(null),
    });
    expect(batch.columns[2]).toEqual({
      name: "i",
      type: QWP_COLUMN_TYPE.INTERVAL,
      intervalUnit: QWP_INTERVAL_UNIT.NANOS,
      values: Array.from({ length: rows }, (_, row) =>
        expectedInterval(row, QWP_INTERVAL_UNIT.NANOS),
      ),
    });
    expect([...batch.rows()][2]).toEqual([
      2n,
      null,
      { lo: 20n, hi: 29n, unit: QWP_INTERVAL_UNIT.NANOS },
    ]);
  });

  it("reads INTERVAL and NULL columns through views", () => {
    const rows = 7;
    const decoder = new QwpResultBatchDecoder();
    const message = resultBatchMessage(
      intervalAndNullBatch(rows, QWP_INTERVAL_UNIT.MICROS),
    );
    const batch = decoder.decodeView(message);

    const nullColumn = batch.column(1);
    expect(nullColumn.type).toBe(QWP_COLUMN_TYPE.NULL);
    expect(nullColumn.nonNullCount).toBe(0);
    expect(nullColumn.bytesPerValue).toBe(-1);
    expect(nullColumn.valuesBytes()).toBeUndefined();
    expect(nullColumn.intervalUnit).toBeUndefined();
    const nullBitmap = nullColumn.nullBitmapBytes()!;
    expect(nullBitmap.length).toBe(1);
    for (let row = 0; row < rows; row++) {
      expect(nullBitmap[0] & (1 << row)).not.toBe(0);
    }
    expect([...nullColumn.nonNullIndexView()!]).toEqual(
      new Array(rows).fill(-1),
    );

    const interval = batch.column(2);
    expect(interval.type).toBe(QWP_COLUMN_TYPE.INTERVAL);
    expect(interval.intervalUnit).toBe(QWP_INTERVAL_UNIT.MICROS);
    expect(interval.bytesPerValue).toBe(16);
    expect(interval.nonNullCount).toBe(5);
    expect(interval.valuesBytes()!.length).toBe(5 * 16);

    for (let row = 0; row < rows; row++) {
      expect(nullColumn.isNull(row)).toBe(true);
      expect(nullColumn.get(row)).toBeNull();
      expect(nullColumn.nonNullIndex(row)).toBe(-1);
      expect(interval.get(row)).toEqual(
        expectedInterval(row, QWP_INTERVAL_UNIT.MICROS),
      );
      const isNull = isNullIntervalRow(row);
      expect(interval.isNull(row)).toBe(isNull);
      expect(interval.getIntervalLo(row)).toBe(isNull ? 0n : BigInt(row * 10));
      expect(interval.getIntervalHi(row)).toBe(
        isNull ? 0n : BigInt(row * 10 + 9),
      );
      const rowView = batch.row(row);
      expect(rowView.isNull(1)).toBe(true);
      expect(rowView.get(1)).toBeNull();
      expect(rowView.getLong(0)).toBe(BigInt(row));
      expect(rowView.getIntervalLo(2)).toBe(interval.getIntervalLo(row));
      expect(rowView.getIntervalHi(2)).toBe(interval.getIntervalHi(row));
    }

    // The typed accessors of other types refuse the new columns, and the
    // other way around.
    expect(() => interval.getLong(0)).toThrow(TypeError);
    expect(() => batch.column(0).getIntervalLo(0)).toThrow(TypeError);
    expect(() => nullColumn.getIntervalHi(0)).toThrow(TypeError);

    // A materialized copy equals what decode() makes of the same frame.
    expect(batch.materialize().columns).toEqual(
      new QwpResultBatchDecoder().decode(
        resultBatchMessage(
          intervalAndNullBatch(rows, QWP_INTERVAL_UNIT.MICROS),
        ),
      ).columns,
    );
  });

  it("clears the type details of the batch a reused view held before", () => {
    // Column 2 is the INTERVAL of one batch and the DECIMAL64 of the other, in
    // the same slot, so each view starts from what the other one left.
    const batches = [
      intervalAndNullBatch(3, QWP_INTERVAL_UNIT.NANOS),
      typeDetailsBatch(3, VERSION_3_TYPE_DETAILS),
    ].map(resultBatchMessage);
    const units = [QWP_INTERVAL_UNIT.NANOS, undefined];
    const scales = [undefined, 2];
    const decoder = new QwpResultBatchDecoder();
    let reused: unknown;
    for (const index of [0, 1, 0]) {
      decoder.resetQuerySchema();
      const batch = decoder.decodeView(batches[index]);
      const column = batch.column(2);
      reused ??= column;
      expect(column).toBe(reused);
      expect(column.intervalUnit).toBe(units[index]);
      expect(column.scale).toBe(scales[index]);
      expect(batch.materialize().columns).toEqual(
        new QwpResultBatchDecoder().decode(batches[index]).columns,
      );
      batch.release();
    }
  });

  it("marks every row of a NULL column NULL at any batch size", () => {
    const decoder = new QwpResultBatchDecoder();
    // Sizes on both sides of a bitmap byte, of the first scratch allocation
    // and of a regrown one, then a small batch reusing the large scratch.
    for (const rows of [0, 1, 7, 8, 9, 127, 128, 129, 5000, 3]) {
      decoder.resetQuerySchema();
      const batch = decoder.decodeView(
        resultBatchMessage(intervalAndNullBatch(rows, QWP_INTERVAL_UNIT.RAW)),
      );
      const nullColumn = batch.column(1);
      expect(nullColumn.rowCount).toBe(rows);
      expect(nullColumn.nullBitmapBytes()!.length).toBe(Math.ceil(rows / 8));
      for (let row = 0; row < rows; row++) {
        expect(nullColumn.isNull(row)).toBe(true);
        expect(nullColumn.nonNullIndex(row)).toBe(-1);
        // the column after the NULL one reads from the right bytes
        expect(batch.column(2).get(row)).toEqual(
          expectedInterval(row, QWP_INTERVAL_UNIT.RAW),
        );
      }
      batch.release();
    }
  });

  it("reads INTERVAL bounds as signed integers, a NULL bound included", () => {
    // Bounds before 1970 are negative, and -2^63 is a NULL bound.
    const bounds: [bigint, bigint][] = [
      [-86_400_000_000n, -1n],
      [LONG_MIN, 5n],
      [-5n, LONG_MIN],
    ];
    for (const [lo, hi] of bounds) {
      // One row, whose bounds are the last 16 bytes of the frame.
      const frame = intervalAndNullBatch(1, QWP_INTERVAL_UNIT.MICROS);
      const view = new DataView(frame.buffer, frame.byteOffset);
      view.setBigInt64(frame.length - 16, lo, true);
      view.setBigInt64(frame.length - 8, hi, true);
      const message = resultBatchMessage(frame);
      const value = { lo, hi, unit: QWP_INTERVAL_UNIT.MICROS };

      const batch = new QwpResultBatchDecoder().decode(message);
      expect(batch.columns[2].values).toEqual([value]);
      const interval = new QwpResultBatchDecoder()
        .decodeView(message)
        .column(2);
      expect(interval.get(0)).toEqual(value);
      expect(interval.getIntervalLo(0)).toBe(lo);
      expect(interval.getIntervalHi(0)).toBe(hi);
    }
  });

  it("decodes every INTERVAL unit and rejects one the protocol does not define", () => {
    for (const unit of Object.values(QWP_INTERVAL_UNIT)) {
      const message = resultBatchMessage(intervalAndNullBatch(3, unit));
      expect(
        new QwpResultBatchDecoder().decode(message).columns[2],
      ).toMatchObject({
        intervalUnit: unit,
      });
      expect(
        new QwpResultBatchDecoder().decodeView(message).column(2).intervalUnit,
      ).toBe(unit);
    }
    for (const unit of [3, 255]) {
      const message = resultBatchMessage(intervalAndNullBatch(3, unit));
      expect(() => new QwpResultBatchDecoder().decode(message)).toThrow(
        `interval unit out of range: ${unit}`,
      );
      expect(() => new QwpResultBatchDecoder().decodeView(message)).toThrow(
        `interval unit out of range: ${unit}`,
      );
    }
    // A frame that ends inside the last bound.
    const truncated = intervalAndNullBatch(3, QWP_INTERVAL_UNIT.MICROS);
    const message = resultBatchMessage(
      versionedFrame(
        truncated.subarray(QWP_HEADER_SIZE, truncated.length - 1),
        3,
        QWP_FLAG_DELTA_SYMBOL_DICTIONARY,
        1,
      ),
    );
    expect(() => new QwpResultBatchDecoder().decode(message)).toThrow(
      /truncated QWP payload while reading interval values/,
    );
    expect(() => new QwpResultBatchDecoder().decodeView(message)).toThrow(
      /truncated QWP payload while reading interval values/,
    );
  });

  it("reads egress frames of each version it speaks, and ingress frames of version 1 only", () => {
    const payload = new QwpByteWriter()
      .writeUint8(QWP_EGRESS_MESSAGE.CACHE_RESET)
      .writeUint8(QWP_RESET_MASK_DICTIONARY)
      .toUint8Array();
    expect(QWP_EGRESS_MAX_VERSION).toBe(3);
    for (const version of [1, 3]) {
      expect(
        decodeQwpEgressMessage(versionedFrame(payload, version)),
      ).toMatchObject({ kind: "cache-reset", version });
    }
    // Version 2 is the earlier wire format of QuestDB 9.4.0 to 9.4.2.
    for (const version of [0, 2, 4, 255]) {
      expect(() =>
        decodeQwpEgressMessage(versionedFrame(payload, version)),
      ).toThrow(`unsupported QWP version ${version}`);
    }
    expect(decodeQwpFrame(versionedFrame(payload, QWP_VERSION)).version).toBe(
      1,
    );
    for (const version of [2, 3]) {
      expect(() => decodeQwpFrame(versionedFrame(payload, version))).toThrow(
        `unsupported QWP version ${version}`,
      );
    }
  });

  it("streams INTERVAL and NULL columns on a version 3 session", async () => {
    const connection = new FakeConnection();
    const session = createQwpEgressSession(connection);
    connection.receive(
      versionedFrame(serverInfo().subarray(QWP_HEADER_SIZE), 3),
    );
    await expect(session.ready).resolves.toMatchObject({ version: 3 });

    const query = await session.query("select x, null n, i from t");
    connection.receive(
      intervalAndNullBatch(4, QWP_INTERVAL_UNIT.MICROS, query.requestId),
    );
    connection.receive(
      versionedFrame(
        // the session named its service account, the user's
        resultEnd(query.requestId, 4n, 0n, serviceAccountTrailer("")).subarray(
          QWP_HEADER_SIZE,
        ),
        3,
      ),
    );
    const values: (readonly QwpResultValue[])[] = [];
    for await (const batch of query) values.push(...batch.rows());
    expect(values).toEqual(
      Array.from({ length: 4 }, (_, row) => [
        BigInt(row),
        null,
        expectedInterval(row, QWP_INTERVAL_UNIT.MICROS),
      ]),
    );
    await expect(query.completion).resolves.toMatchObject({
      kind: "result-end",
      version: 3,
    });
    await session.close();
  });

  it("fails a session whose frame leaves the version it negotiated", async () => {
    for (const [serverInfoVersion, batchVersion] of [
      [3, 1],
      [1, 3],
    ]) {
      const connection = new FakeConnection();
      const session = createQwpEgressSession(connection);
      connection.receive(
        versionedFrame(
          serverInfo().subarray(QWP_HEADER_SIZE),
          serverInfoVersion,
        ),
      );
      await session.ready;
      const query = await session.query("select x, null n, i from t");
      connection.receive(
        intervalAndNullBatch(
          4,
          QWP_INTERVAL_UNIT.MICROS,
          query.requestId,
          batchVersion,
        ),
      );

      await expect(query.completion).rejects.toThrow(
        `QWP frame version ${batchVersion} does not match the negotiated version ${serverInfoVersion}`,
      );
      await vi.waitFor(() =>
        expect(connection.closeCalls).toContainEqual({
          code: 1002,
          reason: "invalid QWP egress message",
        }),
      );
      await session.close();
    }
  });

  it("fails a session whose frame carries version 2 as unsupported, not as a mismatch", async () => {
    // Version 2 is no version the client speaks, whatever the connection
    // negotiated: it is the earlier wire format of QuestDB 9.4.0 to 9.4.2.
    for (const serverInfoVersion of [1, 3]) {
      const connection = new FakeConnection();
      const session = createQwpEgressSession(connection);
      connection.receive(
        versionedFrame(
          serverInfo().subarray(QWP_HEADER_SIZE),
          serverInfoVersion,
        ),
      );
      await session.ready;
      const query = await session.query("select x, null n, i from t");
      connection.receive(
        intervalAndNullBatch(4, QWP_INTERVAL_UNIT.MICROS, query.requestId, 2),
      );

      await expect(query.completion).rejects.toThrow(
        "unsupported QWP version 2",
      );
      await vi.waitFor(() =>
        expect(connection.closeCalls).toContainEqual({
          code: 1002,
          reason: "invalid QWP egress message",
        }),
      );
      await session.close();
    }
  });

  it("fails a session whose SERVER_INFO carries version 2", async () => {
    const connection = new FakeConnection();
    const session = createQwpEgressSession(connection);
    connection.receive(
      versionedFrame(serverInfo().subarray(QWP_HEADER_SIZE), 2),
    );

    await expect(session.ready).rejects.toThrow("unsupported QWP version 2");
    await vi.waitFor(() =>
      expect(connection.closeCalls).toContainEqual({
        code: 1002,
        reason: "invalid QWP egress message",
      }),
    );
    await session.close();
  });

  it("decodes STRING columns and the type details of a version 3 schema", () => {
    // Each column's data follows its descriptor's last byte, so a column
    // decodes right only if every descriptor before it took exactly its bytes.
    const decoder = new QwpResultBatchDecoder();
    const batch = decoder.decode(
      resultBatchMessage(typeDetailsBatch(3, VERSION_3_TYPE_DETAILS)),
    );
    expect(batch.columns).toEqual(expectedTypeDetailsColumns(3));
    expect([...batch.rows()][2]).toEqual([
      "héllo",
      "héllo",
      { unscaled: -1n, scale: 2 },
      null,
      null,
      { dimensions: [1], values: [5n] },
      3,
    ]);

    // A continuation batch carries no schema and keeps the details.
    const next = decoder.decode(
      resultBatchMessage(typeDetailsBatch(3, VERSION_3_TYPE_DETAILS, 1)),
    );
    expect(next.columns).toEqual(expectedTypeDetailsColumns(3));
  });

  it("reads STRING columns and the type details of a version 3 schema through views", () => {
    const decoder = new QwpResultBatchDecoder();
    const batch = decoder.decodeView(
      resultBatchMessage(typeDetailsBatch(3, VERSION_3_TYPE_DETAILS)),
    );
    const string = batch.column(0);
    expect(string.type).toBe(QWP_COLUMN_TYPE.STRING);
    expect(string.bytesPerValue).toBe(-1);
    expect(string.precision).toBeUndefined();
    expect(string.dimensionality).toBeUndefined();
    const values = ["", null, "héllo"];
    for (let row = 0; row < values.length; row++) {
      expect(string.getString(row)).toBe(values[row]);
      expect(string.get(row)).toBe(values[row]);
      expect(batch.row(row).getString(0)).toBe(values[row]);
      const bytes = string.getUtf8View(row);
      expect(bytes === null ? null : new TextDecoder().decode(bytes)).toBe(
        values[row],
      );
      expect(batch.row(row).getUtf8View(0)).toEqual(bytes);
    }
    expect(new TextDecoder().decode(string.stringBytes())).toBe("héllo");
    // STRING takes the string accessors only
    expect(() => string.getBinaryView(0)).toThrow(TypeError);
    expect(() => string.getSymbol(0)).toThrow(TypeError);

    expect(batch.column(2).precision).toBe(10);
    expect(batch.column(2).scale).toBe(2);
    expect(batch.column(3).precision).toBe(76);
    expect(batch.column(4).dimensionality).toBe(2);
    expect(batch.column(5).dimensionality).toBe(0);
    expect(batch.column(5).getArrayDimensionCount(2)).toBe(1);
    expect(batch.column(6).getInt(2)).toBe(3);

    // A materialized copy equals what decode() makes of the same frame.
    expect(batch.materialize().columns).toEqual(expectedTypeDetailsColumns(3));
  });

  it("reads no type details from a version 1 schema", () => {
    const message = resultBatchMessage(typeDetailsBatch(1, {}));
    expect(message.version).toBe(1);
    expect(new QwpResultBatchDecoder().decode(message).columns).toEqual(
      expectedTypeDetailsColumns(1),
    );
    const view = new QwpResultBatchDecoder().decodeView(message);
    expect(view.column(2).precision).toBeUndefined();
    expect(view.column(4).dimensionality).toBeUndefined();
    expect(view.materialize().columns).toEqual(expectedTypeDetailsColumns(1));
  });

  it("rejects type details the server would never send", () => {
    const rejects = (details: TypeDetails, error: string | RegExp) => {
      const message = resultBatchMessage(typeDetailsBatch(3, details));
      expect(() => new QwpResultBatchDecoder().decode(message)).toThrow(error);
      expect(() => new QwpResultBatchDecoder().decodeView(message)).toThrow(
        error,
      );
    };
    // each DECIMAL width holds at most as many digits as its scale may have
    for (const precision of [0, 19, 255]) {
      rejects(
        { ...VERSION_3_TYPE_DETAILS, d: precision },
        `decimal precision out of range: ${precision} (1 to 18)`,
      );
    }
    for (const precision of [0, 77]) {
      rejects(
        { ...VERSION_3_TYPE_DETAILS, e: precision },
        `decimal precision out of range: ${precision} (1 to 76)`,
      );
    }
    for (const dimensionality of [33, 255]) {
      rejects(
        { ...VERSION_3_TYPE_DETAILS, a: dimensionality },
        `array dimensionality out of range: ${dimensionality} (0 to 32)`,
      );
    }
    // the bounds themselves decode
    const bounds = new QwpResultBatchDecoder().decode(
      resultBatchMessage(typeDetailsBatch(3, { d: 18, e: 1, a: 32, w: 1 })),
    );
    expect(
      bounds.columns.map(({ precision, dimensionality }) => ({
        precision,
        dimensionality,
      })),
    ).toEqual([
      { precision: undefined, dimensionality: undefined },
      { precision: undefined, dimensionality: undefined },
      { precision: 18, dimensionality: undefined },
      { precision: 1, dimensionality: undefined },
      { precision: undefined, dimensionality: 32 },
      { precision: undefined, dimensionality: 1 },
      { precision: undefined, dimensionality: undefined },
    ]);

    // A frame that ends where the precision of its only column should be.
    const payload = new QwpByteWriter();
    payload.writeUint8(QWP_EGRESS_MESSAGE.RESULT_BATCH).writeBigUint64(0n);
    writeQwpVarint(payload, 0); // batch sequence
    writeQwpVarint(payload, 0); // empty dictionary delta start
    writeQwpVarint(payload, 0); // empty dictionary delta count
    writeQwpVarint(payload, 0); // table name
    writeQwpVarint(payload, 0); // rows
    writeQwpVarint(payload, 1); // columns
    writeString(payload, "d");
    payload.writeUint8(QWP_COLUMN_TYPE.DECIMAL128);
    const truncated = resultBatchMessage(
      versionedFrame(
        payload.toUint8Array(),
        3,
        QWP_FLAG_DELTA_SYMBOL_DICTIONARY,
        1,
      ),
    );
    expect(() => new QwpResultBatchDecoder().decode(truncated)).toThrow(
      /truncated QWP payload while reading decimal precision/,
    );
  });

  it("decodes LONG128 columns into values", () => {
    const message = resultBatchMessage(long128Batch());
    expect(message.version).toBe(3);
    const batch = new QwpResultBatchDecoder().decode(message);

    expect(batch.columns[1]).toEqual({
      name: "l",
      type: QWP_COLUMN_TYPE.LONG128,
      values: LONG128_VALUES,
    });
    expect([...batch.rows()][2]).toEqual([2n, { low: LONG_MIN, high: 7n }]);
  });

  it("reads LONG128 columns through views", () => {
    const batch = new QwpResultBatchDecoder().decodeView(
      resultBatchMessage(long128Batch()),
    );
    const long128 = batch.column(1);
    expect(long128.type).toBe(QWP_COLUMN_TYPE.LONG128);
    expect(long128.bytesPerValue).toBe(16);
    expect(long128.nonNullCount).toBe(5);
    expect(long128.valuesBytes()!.length).toBe(5 * 16);

    for (let row = 0; row < LONG128_VALUES.length; row++) {
      const value = LONG128_VALUES[row];
      expect(long128.get(row)).toEqual(value);
      expect(long128.isNull(row)).toBe(value === null);
      expect(long128.getLong128Low(row)).toBe(value?.low ?? 0n);
      expect(long128.getLong128High(row)).toBe(value?.high ?? 0n);
      const rowView = batch.row(row);
      expect(rowView.getLong(0)).toBe(BigInt(row));
      expect(rowView.getLong128Low(1)).toBe(long128.getLong128Low(row));
      expect(rowView.getLong128High(1)).toBe(long128.getLong128High(row));
    }

    // The typed accessors of other types refuse a LONG128 column, and the
    // other way around.
    expect(() => long128.getUuidLow(0)).toThrow(TypeError);
    expect(() => batch.column(0).getLong128High(0)).toThrow(TypeError);

    // A materialized copy equals what decode() makes of the same frame.
    expect(batch.materialize().columns).toEqual(
      new QwpResultBatchDecoder().decode(resultBatchMessage(long128Batch()))
        .columns,
    );
  });

  it("rejects a LONG128 column that ends early, and the type code after it", () => {
    // A frame that ends inside the last value.
    const frame = long128Batch();
    const truncated = resultBatchMessage(
      versionedFrame(
        frame.subarray(QWP_HEADER_SIZE, frame.length - 1),
        3,
        QWP_FLAG_DELTA_SYMBOL_DICTIONARY,
        1,
      ),
    );
    expect(() => new QwpResultBatchDecoder().decode(truncated)).toThrow(
      /truncated QWP payload while reading LONG128 high half/,
    );
    expect(() => new QwpResultBatchDecoder().decodeView(truncated)).toThrow(
      /truncated QWP payload while reading LONG128 values/,
    );

    // 0x1d follows LONG128, and no type has it yet.
    const payload = new QwpByteWriter();
    payload.writeUint8(QWP_EGRESS_MESSAGE.RESULT_BATCH).writeBigUint64(0n);
    writeQwpVarint(payload, 0); // batch sequence
    writeQwpVarint(payload, 0); // empty dictionary delta start
    writeQwpVarint(payload, 0); // empty dictionary delta count
    writeQwpVarint(payload, 0); // table name
    writeQwpVarint(payload, 0); // rows
    writeQwpVarint(payload, 1); // columns
    writeString(payload, "u");
    payload.writeUint8(QWP_COLUMN_TYPE.LONG128 + 1);
    const unknown = resultBatchMessage(
      versionedFrame(
        payload.toUint8Array(),
        3,
        QWP_FLAG_DELTA_SYMBOL_DICTIONARY,
        1,
      ),
    );
    expect(() => new QwpResultBatchDecoder().decode(unknown)).toThrow(
      "unsupported QWP result column type: 0x1d",
    );
    expect(() => new QwpResultBatchDecoder().decodeView(unknown)).toThrow(
      "unsupported QWP result column type: 0x1d",
    );
  });
});
