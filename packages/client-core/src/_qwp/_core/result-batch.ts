import { QwpByteReader } from "./bytes";
import {
  QWP_COLUMN_TYPE,
  QWP_ENCODING_GORILLA,
  QWP_ENCODING_UNCOMPRESSED,
  QWP_FLAG_DELTA_SYMBOL_DICTIONARY,
  QWP_FLAG_GORILLA,
  QWP_FLAG_ZSTD,
  QWP_INTERVAL_UNIT,
  QWP_MAX_ARRAY_DIMENSION_LENGTH,
  QWP_MAX_ARRAY_DIMENSIONS,
  QWP_MAX_CELLS_PER_BATCH,
  QWP_MAX_COLUMNS_PER_TABLE,
  QWP_MAX_IDENTIFIER_BYTES,
  QWP_RESET_MASK_DICTIONARY,
  QwpColumnType,
  QwpIntervalUnit,
} from "./constants";
import { QwpResultBatchMessage } from "./egress";
import { QwpProtocolError } from "./errors";
import { readQwpVarintSmall } from "./varint-number";
import { decompressQwpZstdFrame } from "./zstd";

// One axis bound for both directions: a decoder that accepted an axis the
// encoder refuses -- or the reverse -- is exactly how the ingress cap drifted
// to int32 while this file already used QuestDB's 28-bit limit.
const MAX_ARRAY_DIMENSION_LENGTH = QWP_MAX_ARRAY_DIMENSION_LENGTH;
const MAX_ARRAY_ELEMENTS = 268_435_327;
// Matches QuestDB's connection-scoped symbol dictionary limit.
const MAX_CONNECTION_SYMBOLS = 2_000_000;
const MAX_ROWS_PER_BATCH = 1_048_576;
// The first QWP version whose column descriptors carry type details: the
// precision of a DECIMAL column, the dimensions of an array column.
const TYPE_DETAILS_VERSION = 3;
// QuestDB stores a VARCHAR as the bytes it was sent, without checking that they
// are UTF-8: what an ILP sender or a CSV import wrote in Latin-1 keeps its
// Latin-1 bytes, which the server returns unchanged. Such a value is data, not a
// malformed frame, so column values decode as a browser decodes the same bytes
// in `/exec`'s answer: each malformed sequence becomes U+FFFD. The strings the
// server encodes itself -- names, symbols, messages -- stay strict.
const UTF8_VALUE_DECODER = new TextDecoder("utf-8", { ignoreBOM: true });

/** A VARCHAR or STRING value, with U+FFFD for each malformed UTF-8 sequence. */
function decodeUtf8Value(value: Uint8Array): string {
  return UTF8_VALUE_DECODER.decode(value);
}

export interface QwpDecimalValue {
  unscaled: bigint;
  scale: number;
}

export interface QwpUuidValue {
  low: bigint;
  high: bigint;
}

/**
 * A LONG128 value, from a QWP version 3 connection: its two halves as signed
 * 64-bit integers, as `to_long128(low, high)` takes them.
 */
export interface QwpLong128Value {
  low: bigint;
  high: bigint;
}

export interface QwpLong256Value {
  /** Little-endian 64-bit words; word 0 is least significant. */
  words: readonly [bigint, bigint, bigint, bigint];
}

export interface QwpGeohashValue {
  bits: bigint;
  precisionBits: number;
}

export interface QwpResultArrayValue {
  dimensions: readonly number[];
  values: readonly number[] | readonly bigint[];
}

/** An INTERVAL value, from a QWP version 3 connection. */
export interface QwpIntervalValue {
  /** Lower bound, inclusive; -2^63 is a NULL bound. */
  lo: bigint;
  /**
   * Upper bound: inclusive for TIMESTAMP and TIMESTAMP_NS bounds, exclusive for
   * a RAW `lo:hi` range; -2^63 is a NULL bound.
   */
  hi: bigint;
  /** The unit of both bounds, the same for every value of the column. */
  unit: QwpIntervalUnit;
}

export type QwpResultValue =
  | boolean
  | number
  | bigint
  | string
  | Uint8Array
  | QwpDecimalValue
  | QwpUuidValue
  | QwpLong128Value
  | QwpLong256Value
  | QwpGeohashValue
  | QwpResultArrayValue
  | QwpIntervalValue
  | null;

export interface QwpResultColumnSchema {
  name: string;
  type: QwpColumnType;
  /**
   * DECIMAL64/128/256 columns on a QWP version 3 connection: the precision the
   * column's type declares, the `p` of `DECIMAL(p, s)`. Undefined on a version
   * 1 connection, whose schema does not carry it.
   */
  precision?: number;
  /**
   * DOUBLE_ARRAY and LONG_ARRAY columns on a QWP version 3 connection: the
   * number of dimensions the column's type declares, the same for every row,
   * NULL rows and empty arrays included, or 0 when the type leaves them open.
   * Undefined on a version 1 connection, whose schema does not carry it.
   */
  dimensionality?: number;
}

export interface QwpResultColumn extends QwpResultColumnSchema {
  values: readonly QwpResultValue[];
  scale?: number;
  precisionBits?: number;
  /** The unit of an INTERVAL column's bounds. */
  intervalUnit?: QwpIntervalUnit;
}

export class QwpResultBatch {
  constructor(
    readonly requestId: bigint,
    readonly batchSequence: bigint,
    readonly tableName: string,
    readonly rowCount: number,
    readonly columns: readonly QwpResultColumn[],
  ) {}

  get(rowIndex: number, columnIndex: number): QwpResultValue {
    if (
      !Number.isInteger(rowIndex) ||
      rowIndex < 0 ||
      rowIndex >= this.rowCount
    ) {
      throw new RangeError(`row index out of range: ${rowIndex}`);
    }
    const column = this.columns[columnIndex];
    if (!column)
      throw new RangeError(`column index out of range: ${columnIndex}`);
    return column.values[rowIndex];
  }

  *rows(): IterableIterator<readonly QwpResultValue[]> {
    // Look each column's values up once per batch, not once per cell.
    const columns = this.columns;
    const width = columns.length;
    const values = new Array<readonly QwpResultValue[]>(width);
    for (let column = 0; column < width; column++) {
      values[column] = columns[column].values;
    }
    for (let row = 0; row < this.rowCount; row++) {
      const out = new Array<QwpResultValue>(width);
      for (let column = 0; column < width; column++) {
        out[column] = values[column][row];
      }
      yield out;
    }
  }
}

class QwpResultColumnViewLayout {
  schema!: QwpResultColumnSchema;
  rowCount = 0;
  nonNullCount = 0;
  nullBitmap?: Uint8Array;
  nonNullIndexes?: Int32Array;
  values?: Uint8Array;
  valuesView?: DataView;
  stringBytes?: Uint8Array;
  symbolDictionary?: readonly string[];
  symbolRowIds?: Int32Array;
  arrayOffsets?: Int32Array;
  arrayLengths?: Int32Array;
  scale?: number;
  precisionBits?: number;
  intervalUnit?: QwpIntervalUnit;
  /** Decoded Gorilla timestamps, as low/high int32 word pairs. */
  timestampWords?: Int32Array;
  /**
   * A bitmap with every bit set, which the null bitmap of a NULL column, whose
   * every row is NULL and which carries no bitmap on the wire, views.
   */
  allNullBitmap?: Uint8Array;
  readonly localSymbols: string[] = [];

  reset(schema: QwpResultColumnSchema, rowCount: number): void {
    this.schema = schema;
    this.rowCount = rowCount;
    this.nonNullCount = 0;
    this.nullBitmap = undefined;
    this.values = undefined;
    this.valuesView = undefined;
    this.stringBytes = undefined;
    this.symbolDictionary = undefined;
    this.scale = undefined;
    this.precisionBits = undefined;
    this.intervalUnit = undefined;
    this.localSymbols.length = 0;
  }

  release(): void {
    // Drop frame-backed references immediately. Capacity-bearing scratch
    // arrays remain attached to the layout for the next batch.
    this.nullBitmap = undefined;
    this.values = undefined;
    this.valuesView = undefined;
    this.stringBytes = undefined;
    this.symbolDictionary = undefined;
    this.localSymbols.length = 0;
  }

  setValues(bytes: Uint8Array): void {
    this.values = bytes;
    this.valuesView = new DataView(
      bytes.buffer,
      bytes.byteOffset,
      bytes.byteLength,
    );
  }

  ensureNonNullIndexes(size: number): Int32Array {
    this.nonNullIndexes = ensureInt32Capacity(this.nonNullIndexes, size);
    return this.nonNullIndexes;
  }

  ensureSymbolRowIds(size: number): Int32Array {
    this.symbolRowIds = ensureInt32Capacity(this.symbolRowIds, size);
    return this.symbolRowIds;
  }

  ensureArrayOffsets(size: number): Int32Array {
    this.arrayOffsets = ensureInt32Capacity(this.arrayOffsets, size);
    return this.arrayOffsets;
  }

  ensureArrayLengths(size: number): Int32Array {
    this.arrayLengths = ensureInt32Capacity(this.arrayLengths, size);
    return this.arrayLengths;
  }

  /** Marks every row NULL, for a NULL column. */
  setAllNull(): void {
    const bytes = Math.ceil(this.rowCount / 8);
    if (!this.allNullBitmap || this.allNullBitmap.length < bytes) {
      let capacity = Math.max(16, this.allNullBitmap?.length ?? 0);
      while (capacity < bytes) capacity *= 2;
      this.allNullBitmap = new Uint8Array(capacity).fill(0xff);
    }
    this.nullBitmap = this.allNullBitmap.subarray(0, bytes);
    this.ensureNonNullIndexes(this.rowCount).fill(-1, 0, this.rowCount);
    this.nonNullCount = 0;
  }

  isNull(row: number): boolean {
    const bitmap = this.nullBitmap;
    return bitmap !== undefined && (bitmap[row >>> 3] & (1 << (row & 7))) !== 0;
  }

  denseIndex(row: number): number {
    return this.nullBitmap ? this.nonNullIndexes![row] : row;
  }
}

function ensureInt32Capacity(
  current: Int32Array | undefined,
  size: number,
): Int32Array {
  if (current && current.length >= size) return current;
  let capacity = Math.max(16, current?.length ?? 0);
  while (capacity < size) capacity *= 2;
  return new Int32Array(capacity);
}

/**
 * Reusable, zero-copy view over one QWP result column.
 *
 * The view and every byte slice returned from it are valid only while the
 * surrounding queryViews() callback is running. Copy data that must outlive
 * the callback.
 */
export class QwpResultColumnView {
  /** @internal */
  constructor(
    private readonly batch: QwpResultBatchView,
    readonly columnIndex: number,
  ) {}

  get name(): string {
    return this.layout().schema.name;
  }

  get type(): QwpColumnType {
    return this.layout().schema.type;
  }

  get rowCount(): number {
    return this.layout().rowCount;
  }

  get nonNullCount(): number {
    return this.layout().nonNullCount;
  }

  get scale(): number | undefined {
    return this.layout().scale;
  }

  /** The declared precision of a DECIMAL column, see {@link QwpResultColumnSchema.precision}. */
  get precision(): number | undefined {
    return this.layout().schema.precision;
  }

  /**
   * The declared dimensions of an array column, see
   * {@link QwpResultColumnSchema.dimensionality}.
   */
  get dimensionality(): number | undefined {
    return this.layout().schema.dimensionality;
  }

  get precisionBits(): number | undefined {
    return this.layout().precisionBits;
  }

  /** The unit of an INTERVAL column's bounds; undefined for other types. */
  get intervalUnit(): QwpIntervalUnit | undefined {
    return this.layout().intervalUnit;
  }

  /**
   * Fixed-width stride, zero for bit-packed BOOLEAN, or -1 when variable, and
   * for a NULL column, which carries no values.
   */
  get bytesPerValue(): number {
    const layout = this.layout();
    switch (layout.schema.type) {
      case QWP_COLUMN_TYPE.BOOLEAN:
        return 0;
      case QWP_COLUMN_TYPE.BYTE:
        return 1;
      case QWP_COLUMN_TYPE.SHORT:
      case QWP_COLUMN_TYPE.CHAR:
        return 2;
      case QWP_COLUMN_TYPE.INT:
      case QWP_COLUMN_TYPE.FLOAT:
      case QWP_COLUMN_TYPE.IPV4:
        return 4;
      case QWP_COLUMN_TYPE.LONG:
      case QWP_COLUMN_TYPE.DOUBLE:
      case QWP_COLUMN_TYPE.DATE:
      case QWP_COLUMN_TYPE.TIMESTAMP:
      case QWP_COLUMN_TYPE.TIMESTAMP_NANOS:
      case QWP_COLUMN_TYPE.DECIMAL64:
        return 8;
      case QWP_COLUMN_TYPE.UUID:
      case QWP_COLUMN_TYPE.LONG128:
      case QWP_COLUMN_TYPE.DECIMAL128:
      case QWP_COLUMN_TYPE.INTERVAL:
        return 16;
      case QWP_COLUMN_TYPE.LONG256:
      case QWP_COLUMN_TYPE.DECIMAL256:
        return 32;
      case QWP_COLUMN_TYPE.GEOHASH:
        return Math.ceil(layout.precisionBits! / 8);
      default:
        return -1;
    }
  }

  isNull(rowIndex: number): boolean {
    const layout = this.checkedLayout(rowIndex);
    return layout.isNull(rowIndex);
  }

  nonNullIndex(rowIndex: number): number {
    const layout = this.checkedLayout(rowIndex);
    return layout.isNull(rowIndex) ? -1 : layout.denseIndex(rowIndex);
  }

  /**
   * Raw per-row NULL bitmap, without copying. Undefined means no NULLs. A NULL
   * column sends none: its bitmap is the client's own, with every bit set.
   */
  nullBitmapBytes(): Uint8Array | undefined {
    return this.layout().nullBitmap;
  }

  /**
   * Raw packed non-null values. Fixed-width values use QWP little-endian
   * layout; booleans are bit-packed and variable-width columns contain their
   * uint32 offset table. Undefined for a SYMBOL column, whose IDs are varints,
   * and for a NULL column, which carries no values.
   */
  valuesBytes(): Uint8Array | undefined {
    return this.layout().values;
  }

  /** Concatenated STRING/VARCHAR/BINARY payload bytes, without copying. */
  stringBytes(): Uint8Array | undefined {
    return this.layout().stringBytes;
  }

  /** Reusable dense-index table; only the first rowCount entries are valid. */
  nonNullIndexView(): Int32Array | undefined {
    const layout = this.layout();
    return layout.nullBitmap
      ? layout.nonNullIndexes!.subarray(0, layout.rowCount)
      : undefined;
  }

  /** Reusable per-row SYMBOL IDs; NULL-row entries are unspecified. */
  symbolIdView(): Int32Array | undefined {
    const layout = this.layout();
    this.requireType(layout, QWP_COLUMN_TYPE.SYMBOL);
    return layout.symbolRowIds?.subarray(0, layout.rowCount);
  }

  getBoolean(rowIndex: number): boolean {
    const { layout, dense } = this.valuePosition(
      rowIndex,
      QWP_COLUMN_TYPE.BOOLEAN,
    );
    if (dense < 0) return false;
    return (layout.values![dense >>> 3] & (1 << (dense & 7))) !== 0;
  }

  getByte(rowIndex: number): number {
    const { layout, dense } = this.valuePosition(
      rowIndex,
      QWP_COLUMN_TYPE.BYTE,
    );
    return dense < 0 ? 0 : layout.valuesView!.getInt8(dense);
  }

  getShort(rowIndex: number): number {
    const { layout, dense } = this.valuePosition(
      rowIndex,
      QWP_COLUMN_TYPE.SHORT,
    );
    return dense < 0 ? 0 : layout.valuesView!.getInt16(dense * 2, true);
  }

  getChar(rowIndex: number): string {
    const { layout, dense } = this.valuePosition(
      rowIndex,
      QWP_COLUMN_TYPE.CHAR,
    );
    return dense < 0
      ? "\0"
      : String.fromCharCode(layout.valuesView!.getUint16(dense * 2, true));
  }

  getInt(rowIndex: number): number {
    const { layout, dense } = this.valuePosition(
      rowIndex,
      QWP_COLUMN_TYPE.INT,
      QWP_COLUMN_TYPE.IPV4,
    );
    return dense < 0 ? 0 : layout.valuesView!.getInt32(dense * 4, true);
  }

  getFloat(rowIndex: number): number {
    const { layout, dense } = this.valuePosition(
      rowIndex,
      QWP_COLUMN_TYPE.FLOAT,
    );
    return dense < 0
      ? Number.NaN
      : layout.valuesView!.getFloat32(dense * 4, true);
  }

  getDouble(rowIndex: number): number {
    const { layout, dense } = this.valuePosition(
      rowIndex,
      QWP_COLUMN_TYPE.DOUBLE,
    );
    return dense < 0
      ? Number.NaN
      : layout.valuesView!.getFloat64(dense * 8, true);
  }

  getLong(rowIndex: number): bigint {
    const { layout, dense } = this.valuePosition(
      rowIndex,
      QWP_COLUMN_TYPE.LONG,
      QWP_COLUMN_TYPE.DATE,
      QWP_COLUMN_TYPE.TIMESTAMP,
      QWP_COLUMN_TYPE.TIMESTAMP_NANOS,
    );
    return dense < 0 ? 0n : layout.valuesView!.getBigInt64(dense * 8, true);
  }

  /**
   * Zero-copy UTF-8 bytes of a STRING or VARCHAR value. Those of a VARCHAR are
   * the bytes QuestDB stores: whatever it was written with, which need not be
   * valid UTF-8. A STRING, which QuestDB stores as UTF-16, is encoded by the
   * server.
   */
  getUtf8View(rowIndex: number): Uint8Array | null {
    const { layout, dense } = this.valuePosition(
      rowIndex,
      QWP_COLUMN_TYPE.VARCHAR,
      QWP_COLUMN_TYPE.STRING,
    );
    return dense < 0 ? null : variableWidthValue(layout, dense);
  }

  /**
   * A SYMBOL, STRING or VARCHAR value. Each malformed UTF-8 sequence of a
   * STRING or VARCHAR value becomes U+FFFD, as it does where a browser decodes
   * the value from `/exec`; `getUtf8View()` returns the bytes the server sent.
   */
  getString(rowIndex: number): string | null {
    const layout = this.checkedLayout(rowIndex);
    if (layout.schema.type === QWP_COLUMN_TYPE.SYMBOL) {
      return this.getSymbol(rowIndex);
    }
    this.requireType(layout, QWP_COLUMN_TYPE.VARCHAR, QWP_COLUMN_TYPE.STRING);
    if (layout.isNull(rowIndex)) return null;
    return decodeUtf8Value(
      variableWidthValue(layout, layout.denseIndex(rowIndex)),
    );
  }

  /** Zero-copy BINARY bytes. */
  getBinaryView(rowIndex: number): Uint8Array | null {
    const { layout, dense } = this.valuePosition(
      rowIndex,
      QWP_COLUMN_TYPE.BINARY,
    );
    return dense < 0 ? null : variableWidthValue(layout, dense);
  }

  getSymbolId(rowIndex: number): number {
    const layout = this.checkedLayout(rowIndex);
    this.requireType(layout, QWP_COLUMN_TYPE.SYMBOL);
    return layout.isNull(rowIndex) ? -1 : layout.symbolRowIds![rowIndex];
  }

  getSymbol(rowIndex: number): string | null {
    const layout = this.checkedLayout(rowIndex);
    this.requireType(layout, QWP_COLUMN_TYPE.SYMBOL);
    return layout.isNull(rowIndex)
      ? null
      : layout.symbolDictionary![layout.symbolRowIds![rowIndex]];
  }

  getSymbolForId(symbolId: number): string {
    const layout = this.layout();
    this.requireType(layout, QWP_COLUMN_TYPE.SYMBOL);
    const dictionary = layout.symbolDictionary!;
    if (
      !Number.isInteger(symbolId) ||
      symbolId < 0 ||
      symbolId >= dictionary.length
    ) {
      throw new RangeError(`symbol ID out of range: ${symbolId}`);
    }
    return dictionary[symbolId];
  }

  get symbolDictionarySize(): number {
    const layout = this.layout();
    this.requireType(layout, QWP_COLUMN_TYPE.SYMBOL);
    return layout.symbolDictionary!.length;
  }

  getUuidLow(rowIndex: number): bigint {
    const { layout, dense } = this.valuePosition(
      rowIndex,
      QWP_COLUMN_TYPE.UUID,
    );
    return dense < 0 ? 0n : layout.valuesView!.getBigUint64(dense * 16, true);
  }

  getUuidHigh(rowIndex: number): bigint {
    const { layout, dense } = this.valuePosition(
      rowIndex,
      QWP_COLUMN_TYPE.UUID,
    );
    return dense < 0
      ? 0n
      : layout.valuesView!.getBigUint64(dense * 16 + 8, true);
  }

  /**
   * Low half of a LONG128 value, signed. Returns `0n` for a NULL cell: use
   * {@link isNull} to tell it from a zero.
   */
  getLong128Low(rowIndex: number): bigint {
    const { layout, dense } = this.valuePosition(
      rowIndex,
      QWP_COLUMN_TYPE.LONG128,
    );
    return dense < 0 ? 0n : layout.valuesView!.getBigInt64(dense * 16, true);
  }

  /**
   * High half of a LONG128 value, signed. Returns `0n` for a NULL cell: use
   * {@link isNull} to tell it from a zero.
   */
  getLong128High(rowIndex: number): bigint {
    const { layout, dense } = this.valuePosition(
      rowIndex,
      QWP_COLUMN_TYPE.LONG128,
    );
    return dense < 0
      ? 0n
      : layout.valuesView!.getBigInt64(dense * 16 + 8, true);
  }

  getLong256Word(rowIndex: number, wordIndex: number): bigint {
    if (!Number.isInteger(wordIndex) || wordIndex < 0 || wordIndex > 3) {
      throw new RangeError(`LONG256 word index out of range: ${wordIndex}`);
    }
    const { layout, dense } = this.valuePosition(
      rowIndex,
      QWP_COLUMN_TYPE.LONG256,
    );
    return dense < 0
      ? 0n
      : layout.valuesView!.getBigInt64(dense * 32 + wordIndex * 8, true);
  }

  getDecimalUnscaled(rowIndex: number): bigint {
    const { layout, dense } = this.valuePosition(
      rowIndex,
      QWP_COLUMN_TYPE.DECIMAL64,
      QWP_COLUMN_TYPE.DECIMAL128,
      QWP_COLUMN_TYPE.DECIMAL256,
    );
    if (dense < 0) return 0n;
    const width = fixedTypeWidth(layout.schema.type);
    return signedLittleEndianValue(layout.valuesView!, dense * width, width);
  }

  getGeohashBits(rowIndex: number): bigint {
    const { layout, dense } = this.valuePosition(
      rowIndex,
      QWP_COLUMN_TYPE.GEOHASH,
    );
    if (dense < 0) return 0n;
    return geohashLittleEndianValue(
      layout.values!,
      dense,
      layout.precisionBits!,
    );
  }

  /**
   * Lower bound of an INTERVAL value, in the column's {@link intervalUnit};
   * -2^63 is a NULL bound. Returns `0n` for a NULL cell: use {@link isNull} to
   * tell it from a bound of zero.
   */
  getIntervalLo(rowIndex: number): bigint {
    const { layout, dense } = this.valuePosition(
      rowIndex,
      QWP_COLUMN_TYPE.INTERVAL,
    );
    return dense < 0 ? 0n : layout.valuesView!.getBigInt64(dense * 16, true);
  }

  /**
   * Upper bound of an INTERVAL value, in the column's {@link intervalUnit}:
   * inclusive for TIMESTAMP and TIMESTAMP_NS bounds, exclusive for a RAW range;
   * -2^63 is a NULL bound. Returns `0n` for a NULL cell: use {@link isNull} to
   * tell it from a bound of zero.
   */
  getIntervalHi(rowIndex: number): bigint {
    const { layout, dense } = this.valuePosition(
      rowIndex,
      QWP_COLUMN_TYPE.INTERVAL,
    );
    return dense < 0
      ? 0n
      : layout.valuesView!.getBigInt64(dense * 16 + 8, true);
  }

  /** Zero-copy encoded ARRAY row, including dimension header. */
  getArrayView(rowIndex: number): Uint8Array | null {
    const layout = this.checkedLayout(rowIndex);
    this.requireType(
      layout,
      QWP_COLUMN_TYPE.DOUBLE_ARRAY,
      QWP_COLUMN_TYPE.LONG_ARRAY,
    );
    if (layout.isNull(rowIndex)) return null;
    const offset = layout.arrayOffsets![rowIndex];
    return layout.values!.subarray(
      offset,
      offset + layout.arrayLengths![rowIndex],
    );
  }

  getArrayDimensionCount(rowIndex: number): number {
    const layout = this.checkedLayout(rowIndex);
    this.requireType(
      layout,
      QWP_COLUMN_TYPE.DOUBLE_ARRAY,
      QWP_COLUMN_TYPE.LONG_ARRAY,
    );
    return layout.isNull(rowIndex)
      ? 0
      : layout.values![layout.arrayOffsets![rowIndex]];
  }

  /** Lazily materializes one cell; prefer typed/raw accessors on hot paths. */
  get(rowIndex: number): QwpResultValue {
    const layout = this.checkedLayout(rowIndex);
    if (layout.isNull(rowIndex)) return null;
    const dense = layout.denseIndex(rowIndex);
    const view = layout.valuesView;
    switch (layout.schema.type) {
      case QWP_COLUMN_TYPE.BOOLEAN:
        return (layout.values![dense >>> 3] & (1 << (dense & 7))) !== 0;
      case QWP_COLUMN_TYPE.BYTE:
        return view!.getInt8(dense);
      case QWP_COLUMN_TYPE.SHORT:
        return view!.getInt16(dense * 2, true);
      case QWP_COLUMN_TYPE.CHAR:
        return String.fromCharCode(view!.getUint16(dense * 2, true));
      case QWP_COLUMN_TYPE.INT:
      case QWP_COLUMN_TYPE.IPV4:
        return view!.getInt32(dense * 4, true);
      case QWP_COLUMN_TYPE.FLOAT:
        return view!.getFloat32(dense * 4, true);
      case QWP_COLUMN_TYPE.DOUBLE:
        return view!.getFloat64(dense * 8, true);
      case QWP_COLUMN_TYPE.LONG:
      case QWP_COLUMN_TYPE.DATE:
      case QWP_COLUMN_TYPE.TIMESTAMP:
      case QWP_COLUMN_TYPE.TIMESTAMP_NANOS:
        return view!.getBigInt64(dense * 8, true);
      case QWP_COLUMN_TYPE.VARCHAR:
      case QWP_COLUMN_TYPE.STRING:
        return decodeUtf8Value(variableWidthValue(layout, dense));
      case QWP_COLUMN_TYPE.BINARY:
        return variableWidthValue(layout, dense);
      case QWP_COLUMN_TYPE.SYMBOL:
        return layout.symbolDictionary![layout.symbolRowIds![rowIndex]];
      case QWP_COLUMN_TYPE.UUID:
        return {
          low: view!.getBigUint64(dense * 16, true),
          high: view!.getBigUint64(dense * 16 + 8, true),
        };
      case QWP_COLUMN_TYPE.LONG128:
        return {
          low: view!.getBigInt64(dense * 16, true),
          high: view!.getBigInt64(dense * 16 + 8, true),
        };
      case QWP_COLUMN_TYPE.LONG256:
        return {
          words: [
            view!.getBigInt64(dense * 32, true),
            view!.getBigInt64(dense * 32 + 8, true),
            view!.getBigInt64(dense * 32 + 16, true),
            view!.getBigInt64(dense * 32 + 24, true),
          ],
        };
      case QWP_COLUMN_TYPE.DECIMAL64:
      case QWP_COLUMN_TYPE.DECIMAL128:
      case QWP_COLUMN_TYPE.DECIMAL256: {
        const width = fixedTypeWidth(layout.schema.type);
        return {
          unscaled: signedLittleEndianValue(
            layout.valuesView!,
            dense * width,
            width,
          ),
          scale: layout.scale!,
        };
      }
      case QWP_COLUMN_TYPE.GEOHASH:
        return {
          bits: geohashLittleEndianValue(
            layout.values!,
            dense,
            layout.precisionBits!,
          ),
          precisionBits: layout.precisionBits!,
        };
      case QWP_COLUMN_TYPE.DOUBLE_ARRAY:
      case QWP_COLUMN_TYPE.LONG_ARRAY:
        return readArrayValue(
          new QwpByteReader(this.getArrayView(rowIndex)!),
          layout.schema.type,
        );
      case QWP_COLUMN_TYPE.INTERVAL:
        return {
          lo: view!.getBigInt64(dense * 16, true),
          hi: view!.getBigInt64(dense * 16 + 8, true),
          unit: layout.intervalUnit!,
        };
      default:
        throw new QwpProtocolError(
          `unsupported QWP result column type: ${String(layout.schema.type)}`,
        );
    }
  }

  private layout(): QwpResultColumnViewLayout {
    return this.batch.layout(this.columnIndex);
  }

  private checkedLayout(rowIndex: number): QwpResultColumnViewLayout {
    const layout = this.layout();
    if (
      !Number.isInteger(rowIndex) ||
      rowIndex < 0 ||
      rowIndex >= layout.rowCount
    ) {
      throw new RangeError(`row index out of range: ${rowIndex}`);
    }
    return layout;
  }

  private requireType(
    layout: QwpResultColumnViewLayout,
    type1: QwpColumnType,
    type2?: QwpColumnType,
    type3?: QwpColumnType,
    type4?: QwpColumnType,
  ): void {
    const actual = layout.schema.type;
    if (
      actual !== type1 &&
      actual !== type2 &&
      actual !== type3 &&
      actual !== type4
    ) {
      throw new TypeError(
        `column '${layout.schema.name}' has QWP type 0x${actual.toString(16)}`,
      );
    }
  }

  private valuePosition(
    rowIndex: number,
    type1: QwpColumnType,
    type2?: QwpColumnType,
    type3?: QwpColumnType,
    type4?: QwpColumnType,
  ): { layout: QwpResultColumnViewLayout; dense: number } {
    const layout = this.checkedLayout(rowIndex);
    this.requireType(layout, type1, type2, type3, type4);
    return {
      layout,
      dense: layout.isNull(rowIndex) ? -1 : layout.denseIndex(rowIndex),
    };
  }
}

/** Callback invoked by QwpResultBatchView.forEachRow(). */
export type QwpResultRowViewCallback = (row: QwpResultRowView) => void;

/**
 * Reusable row-pinned facade over a QwpResultBatchView.
 *
 * The batch owns one instance and re-points it in place. It is valid only
 * while the surrounding queryViews() callback is running, and must not be
 * retained across forEachRow() iterations. Byte and array views returned by
 * its accessors remain zero-copy and have the same lifetime.
 */
export class QwpResultRowView {
  private _rowIndex = -1;

  /** @internal */
  constructor(private readonly parent: QwpResultBatchView) {}

  /** Parent batch, primarily for column metadata. */
  get batch(): QwpResultBatchView {
    // Validate the shared batch before exposing it through a retained row.
    void this.parent.rowCount;
    return this.parent;
  }

  /** Zero-based row currently pinned by this reusable view. */
  get rowIndex(): number {
    void this.parent.rowCount;
    return this._rowIndex;
  }

  /** Re-points this flyweight at a row and returns the same instance. */
  of(rowIndex: number): this {
    const rowCount = this.parent.rowCount;
    if (!Number.isInteger(rowIndex) || rowIndex < 0 || rowIndex >= rowCount) {
      throw new RangeError(`row index out of range: ${rowIndex}`);
    }
    this._rowIndex = rowIndex;
    return this;
  }

  isNull(columnIndex: number): boolean {
    return this.column(columnIndex).isNull(this._rowIndex);
  }

  get(columnIndex: number): QwpResultValue {
    return this.column(columnIndex).get(this._rowIndex);
  }

  getBoolean(columnIndex: number): boolean {
    return this.column(columnIndex).getBoolean(this._rowIndex);
  }

  getByte(columnIndex: number): number {
    return this.column(columnIndex).getByte(this._rowIndex);
  }

  getShort(columnIndex: number): number {
    return this.column(columnIndex).getShort(this._rowIndex);
  }

  getChar(columnIndex: number): string {
    return this.column(columnIndex).getChar(this._rowIndex);
  }

  getInt(columnIndex: number): number {
    return this.column(columnIndex).getInt(this._rowIndex);
  }

  getFloat(columnIndex: number): number {
    return this.column(columnIndex).getFloat(this._rowIndex);
  }

  getDouble(columnIndex: number): number {
    return this.column(columnIndex).getDouble(this._rowIndex);
  }

  getLong(columnIndex: number): bigint {
    return this.column(columnIndex).getLong(this._rowIndex);
  }

  /** Zero-copy UTF-8 bytes for a STRING or VARCHAR value. */
  getUtf8View(columnIndex: number): Uint8Array | null {
    return this.column(columnIndex).getUtf8View(this._rowIndex);
  }

  getString(columnIndex: number): string | null {
    return this.column(columnIndex).getString(this._rowIndex);
  }

  /** Zero-copy BINARY bytes. */
  getBinaryView(columnIndex: number): Uint8Array | null {
    return this.column(columnIndex).getBinaryView(this._rowIndex);
  }

  getSymbolId(columnIndex: number): number {
    return this.column(columnIndex).getSymbolId(this._rowIndex);
  }

  getSymbol(columnIndex: number): string | null {
    return this.column(columnIndex).getSymbol(this._rowIndex);
  }

  getUuidLow(columnIndex: number): bigint {
    return this.column(columnIndex).getUuidLow(this._rowIndex);
  }

  getUuidHigh(columnIndex: number): bigint {
    return this.column(columnIndex).getUuidHigh(this._rowIndex);
  }

  getLong128Low(columnIndex: number): bigint {
    return this.column(columnIndex).getLong128Low(this._rowIndex);
  }

  getLong128High(columnIndex: number): bigint {
    return this.column(columnIndex).getLong128High(this._rowIndex);
  }

  getLong256Word(columnIndex: number, wordIndex: number): bigint {
    return this.column(columnIndex).getLong256Word(this._rowIndex, wordIndex);
  }

  getDecimalUnscaled(columnIndex: number): bigint {
    return this.column(columnIndex).getDecimalUnscaled(this._rowIndex);
  }

  getGeohashBits(columnIndex: number): bigint {
    return this.column(columnIndex).getGeohashBits(this._rowIndex);
  }

  getIntervalLo(columnIndex: number): bigint {
    return this.column(columnIndex).getIntervalLo(this._rowIndex);
  }

  getIntervalHi(columnIndex: number): bigint {
    return this.column(columnIndex).getIntervalHi(this._rowIndex);
  }

  /** Zero-copy encoded ARRAY row, including its dimension header. */
  getArrayView(columnIndex: number): Uint8Array | null {
    return this.column(columnIndex).getArrayView(this._rowIndex);
  }

  getArrayDimensionCount(columnIndex: number): number {
    return this.column(columnIndex).getArrayDimensionCount(this._rowIndex);
  }

  private column(columnIndex: number): QwpResultColumnView {
    return this.parent.column(columnIndex);
  }
}

/**
 * Batch-owned reusable view delivered by QwpEgressSession.queryViews().
 * Access is invalid after the callback returns. materialize() creates an
 * independently owned QwpResultBatch when retention is required.
 */
export class QwpResultBatchView {
  private active = false;
  private _requestId = -1n;
  private _batchSequence = -1n;
  private _tableName = "";
  private _rowCount = 0;
  private layouts: QwpResultColumnViewLayout[] = [];
  private readonly columnViews: QwpResultColumnView[] = [];
  private readonly columnViewPool: QwpResultColumnView[] = [];
  private rowView?: QwpResultRowView;

  get valid(): boolean {
    return this.active;
  }

  get requestId(): bigint {
    this.assertValid();
    return this._requestId;
  }

  get batchSequence(): bigint {
    this.assertValid();
    return this._batchSequence;
  }

  get tableName(): string {
    this.assertValid();
    return this._tableName;
  }

  get rowCount(): number {
    this.assertValid();
    return this._rowCount;
  }

  get columnCount(): number {
    this.assertValid();
    return this.layouts.length;
  }

  get columns(): readonly QwpResultColumnView[] {
    this.assertValid();
    return this.columnViews;
  }

  column(columnIndex: number): QwpResultColumnView {
    this.assertValid();
    const column = this.columnViews[columnIndex];
    if (!column) {
      throw new RangeError(`column index out of range: ${columnIndex}`);
    }
    return column;
  }

  get(rowIndex: number, columnIndex: number): QwpResultValue {
    return this.column(columnIndex).get(rowIndex);
  }

  /**
   * Returns the batch-owned reusable row view pinned to rowIndex. Every call
   * returns the same object re-pointed at the requested row.
   */
  row(rowIndex: number): QwpResultRowView {
    this.assertValid();
    return this.reusableRowView().of(rowIndex);
  }

  /**
   * Visits rows in index order with one re-pointed row view. The callback is
   * synchronous; copy values that must survive the current invocation.
   */
  forEachRow(callback: QwpResultRowViewCallback): void {
    this.assertValid();
    if (this._rowCount === 0) return;
    const rowView = this.reusableRowView();
    for (let rowIndex = 0; rowIndex < this._rowCount; rowIndex++) {
      callback(rowView.of(rowIndex));
    }
  }

  materialize(): QwpResultBatch {
    this.assertValid();
    return new QwpResultBatch(
      this._requestId,
      this._batchSequence,
      this._tableName,
      this._rowCount,
      this.columnViews.map((column) => ({
        name: column.name,
        type: column.type,
        ...(column.precision === undefined
          ? {}
          : { precision: column.precision }),
        ...(column.dimensionality === undefined
          ? {}
          : { dimensionality: column.dimensionality }),
        values:
          column.nonNullCount === this._rowCount &&
          INTEGER_COLUMN_TYPES.has(column.type)
            ? fillIntegers(this._rowCount, (row) => column.get(row) as number)
            : column.nonNullCount === this._rowCount &&
                FLOAT_COLUMN_TYPES.has(column.type)
              ? fillFloats(this._rowCount, (row) => column.get(row) as number)
              : fillArray(this._rowCount, (row) => {
                  const value = column.get(row);
                  // Binary values are zero-copy slices in the view API.
                  // materialize() promises independently owned data, so
                  // detach those slices here.
                  return value instanceof Uint8Array ? value.slice() : value;
                }),
        ...(column.scale === undefined ? {} : { scale: column.scale }),
        ...(column.precisionBits === undefined
          ? {}
          : { precisionBits: column.precisionBits }),
        ...(column.intervalUnit === undefined
          ? {}
          : { intervalUnit: column.intervalUnit }),
      })),
    );
  }

  /** Invalidates the view. Normally called automatically after queryViews(). */
  release(): void {
    if (!this.active) return;
    this.active = false;
    for (const layout of this.layouts) layout.release();
  }

  /** @internal */
  reset(
    requestId: bigint,
    batchSequence: bigint,
    tableName: string,
    rowCount: number,
    layouts: QwpResultColumnViewLayout[],
  ): this {
    this._requestId = requestId;
    this._batchSequence = batchSequence;
    this._tableName = tableName;
    this._rowCount = rowCount;
    this.layouts = layouts;
    while (this.columnViewPool.length < layouts.length) {
      this.columnViewPool.push(
        new QwpResultColumnView(this, this.columnViewPool.length),
      );
    }
    this.columnViews.length = layouts.length;
    for (let index = 0; index < layouts.length; index++) {
      this.columnViews[index] = this.columnViewPool[index];
    }
    this.active = true;
    return this;
  }

  /** @internal */
  layout(columnIndex: number): QwpResultColumnViewLayout {
    this.assertValid();
    const layout = this.layouts[columnIndex];
    if (!layout) {
      throw new RangeError(`column index out of range: ${columnIndex}`);
    }
    return layout;
  }

  private assertValid(): void {
    if (!this.active) {
      throw new Error(
        "QWP result batch view is no longer valid; copy or materialize values inside the queryViews callback",
      );
    }
  }

  private reusableRowView(): QwpResultRowView {
    return (this.rowView ??= new QwpResultRowView(this));
  }
}

function variableWidthValue(
  layout: QwpResultColumnViewLayout,
  denseIndex: number,
): Uint8Array {
  const offsets = layout.valuesView!;
  const start = offsets.getUint32(denseIndex * 4, true);
  const end = offsets.getUint32((denseIndex + 1) * 4, true);
  return layout.stringBytes!.subarray(start, end);
}

function fixedTypeWidth(type: QwpColumnType): number {
  switch (type) {
    case QWP_COLUMN_TYPE.DECIMAL64:
      return 8;
    case QWP_COLUMN_TYPE.DECIMAL128:
      return 16;
    case QWP_COLUMN_TYPE.DECIMAL256:
      return 32;
    default:
      throw new TypeError(`QWP type 0x${type.toString(16)} is not decimal`);
  }
}

// The scale the server sends is a single byte, so it must be bounded like the
// encoder bounds it (QwpTableBuffer.setDecimalScale) and QWP_DECIMAL_MAX_SCALE
// exports it. An unchecked 255 decodes to a value off by up to 10^237.
function decimalMaxScale(type: QwpColumnType): number {
  switch (type) {
    case QWP_COLUMN_TYPE.DECIMAL64:
      return 18;
    case QWP_COLUMN_TYPE.DECIMAL128:
      return 38;
    case QWP_COLUMN_TYPE.DECIMAL256:
      return 76;
    default:
      throw new TypeError(`QWP type 0x${type.toString(16)} is not decimal`);
  }
}

/**
 * Completes a column schema from the type detail a version 3 column descriptor
 * carries after its type code: the precision of a DECIMAL column, or the
 * dimensions of an array column, 0 when its type leaves them open. The
 * descriptors of other types end at the type code.
 */
function readColumnSchema(
  reader: QwpByteReader,
  name: string,
  type: QwpColumnType,
): QwpResultColumnSchema {
  switch (type) {
    case QWP_COLUMN_TYPE.DECIMAL64:
    case QWP_COLUMN_TYPE.DECIMAL128:
    case QWP_COLUMN_TYPE.DECIMAL256: {
      const precision = reader.readUint8("decimal precision");
      // A width holds as many digits as it may have fractional ones.
      const maximum = decimalMaxScale(type);
      if (precision < 1 || precision > maximum) {
        throw new QwpProtocolError(
          `decimal precision out of range: ${precision} (1 to ${maximum})`,
        );
      }
      return { name, type, precision };
    }
    case QWP_COLUMN_TYPE.DOUBLE_ARRAY:
    case QWP_COLUMN_TYPE.LONG_ARRAY: {
      const dimensionality = reader.readUint8("array dimensionality");
      if (dimensionality > QWP_MAX_ARRAY_DIMENSIONS) {
        throw new QwpProtocolError(
          `array dimensionality out of range: ${dimensionality} (0 to ${QWP_MAX_ARRAY_DIMENSIONS})`,
        );
      }
      return { name, type, dimensionality };
    }
    default:
      return { name, type };
  }
}

function readIntervalUnit(reader: QwpByteReader): QwpIntervalUnit {
  const unit = reader.readUint8("interval unit");
  if (unit > QWP_INTERVAL_UNIT.NANOS) {
    throw new QwpProtocolError(`interval unit out of range: ${unit}`);
  }
  return unit as QwpIntervalUnit;
}

function readDecimalScale(reader: QwpByteReader, type: QwpColumnType): number {
  const scale = reader.readUint8("decimal scale");
  const maximum = decimalMaxScale(type);
  if (scale > maximum) {
    throw new QwpProtocolError(
      `decimal scale out of range: ${scale} (max ${maximum})`,
    );
  }
  return scale;
}

/**
 * The low `precisionBits` of the dense-indexed GEOHASH value, stored as the
 * `ceil(precisionBits / 8)` little-endian bytes whose padding above the
 * precision QuestDB's storage may leave set. Number arithmetic is exact below
 * 2^53, so a value takes a single BigInt conversion up to 48 bits, and four
 * BigInt operations above, instead of three per byte.
 */
function geohashLittleEndianValue(
  bytes: Uint8Array,
  denseIndex: number,
  precisionBits: number,
): bigint {
  const width = Math.ceil(precisionBits / 8);
  const offset = denseIndex * width;
  const top = offset + width - 1;
  // Only the top byte holds padding, so masking it is enough. Dividing the
  // padding out of the whole value, `% 2 ** precisionBits`, took most of the
  // time in the V8 of Node 20 and 22, and made values of up to 20 bits slower
  // to read than with a BigInt per byte.
  const topBits = bytes[top] & (0xff >> (width * 8 - precisionBits));
  if (width <= 6) {
    let value = topBits;
    for (let index = top - 1; index >= offset; index--) {
      value = value * 256 + bytes[index];
    }
    return BigInt(value);
  }
  // 49 to 60 bits: the low four bytes, and the three or four above them.
  let high = topBits;
  for (let index = top - 1; index >= offset + 4; index--) {
    high = high * 256 + bytes[index];
  }
  const low =
    bytes[offset] +
    bytes[offset + 1] * 0x100 +
    bytes[offset + 2] * 0x10000 +
    bytes[offset + 3] * 0x1000000;
  return (BigInt(high) << 32n) | BigInt(low);
}

/**
 * The signed little-endian integer of a DECIMAL64, DECIMAL128 or DECIMAL256
 * value, `width` 8, 16 or 32 bytes at `offset`: one 64-bit read per word
 * instead of three BigInt operations per byte. The most significant word
 * carries the sign.
 */
function signedLittleEndianValue(
  view: DataView,
  offset: number,
  width: number,
): bigint {
  let value = view.getBigInt64(offset + width - 8, true);
  for (let word = offset + width - 16; word >= offset; word -= 8) {
    value = (value << 64n) | view.getBigUint64(word, true);
  }
  return value;
}

interface NullLayout {
  /** Per-row null flags, or null when the column carries no nulls. */
  nulls: boolean[] | null;
  nonNullCount: number;
}

function readCount(
  reader: QwpByteReader,
  maximum: number,
  label: string,
): number {
  const value = readQwpVarintSmall(reader);
  if (typeof value === "number") {
    if (value > maximum) {
      throw new QwpProtocolError(`${label} out of range: ${value}`);
    }
    return value;
  }
  if (value > BigInt(maximum)) {
    throw new QwpProtocolError(`${label} out of range: ${value}`);
  }
  return Number(value);
}

function readNullLayout(reader: QwpByteReader, rowCount: number): NullLayout {
  const flag = reader.readUint8("column null flag");
  if (flag !== 0 && flag !== 1) {
    throw new QwpProtocolError(`invalid column null flag: ${flag}`);
  }
  if (flag === 0) return { nulls: null, nonNullCount: rowCount };
  const nulls = new Array<boolean>(rowCount).fill(false);

  const bitmap = reader.readBytes(
    Math.ceil(rowCount / 8),
    "column null bitmap",
  );
  let nonNullCount = rowCount;
  for (let row = 0; row < rowCount; row++) {
    if ((bitmap[row >>> 3] & (1 << (row & 7))) !== 0) {
      nulls[row] = true;
      nonNullCount--;
    }
  }
  return { nulls, nonNullCount };
}

function expandNulls(
  dense: QwpResultValue[],
  layout: NullLayout,
): QwpResultValue[] {
  const nulls = layout.nulls;
  // Every dense producer returns a fresh array of exactly nonNullCount
  // elements, so a null-free column can hand it over without a copy.
  if (nulls === null) return dense;
  const values = new Array<QwpResultValue>(nulls.length);
  let denseIndex = 0;
  for (let row = 0; row < nulls.length; row++) {
    values[row] = nulls[row] ? null : dense[denseIndex++];
  }
  return values;
}

function readStringValues(
  reader: QwpByteReader,
  count: number,
  binary: boolean,
): (string | Uint8Array)[] {
  const offsets = new Array<number>(count + 1);
  for (let index = 0; index <= count; index++) {
    offsets[index] = reader.readUint32("variable-width column offset");
  }
  if (offsets[0] !== 0) {
    throw new QwpProtocolError(
      "variable-width column must start at offset zero",
    );
  }
  for (let index = 1; index < offsets.length; index++) {
    if (offsets[index] < offsets[index - 1]) {
      throw new QwpProtocolError(
        `variable-width column offsets are not monotonic at index ${index}`,
      );
    }
  }
  const bytes = reader.readBytes(offsets[count], "variable-width column data");
  const values = new Array<string | Uint8Array>(count);
  for (let index = 0; index < count; index++) {
    const value = bytes.subarray(offsets[index], offsets[index + 1]);
    values[index] = binary ? value.slice() : decodeUtf8Value(value);
  }
  return values;
}

/**
 * Whether typed arrays store words least-significant byte first. The Gorilla
 * decoder writes each int64 as two int32 words through an Int32Array, which
 * gives the little-endian bytes column views read only on such a host.
 */
const NATIVE_LITTLE_ENDIAN = new Uint8Array(Uint16Array.of(1).buffer)[0] === 1;

/**
 * Reads the encoding byte that leads every timestamp column of a
 * Gorilla-flagged batch: true for Gorilla, false when raw int64 values follow.
 */
function readGorillaEncoding(reader: QwpByteReader): boolean {
  const encoding = reader.readUint8("timestamp encoding");
  if (encoding === QWP_ENCODING_UNCOMPRESSED) return false;
  if (encoding !== QWP_ENCODING_GORILLA) {
    throw new QwpProtocolError(`unknown timestamp encoding: ${encoding}`);
  }
  return true;
}

/**
 * Decodes a Gorilla-encoded timestamp column of `count` values into `storage`,
 * grown when too small, and returns it. Value `i` occupies words `2i` (low)
 * and `2i + 1` (high), whose bytes form a little-endian int64 on every host.
 *
 * Two raw int64 timestamps lead the stream. Every later value is one prefix
 * code, packed least-significant bit first: `0` repeats the previous delta,
 * while `10`, `110`, `1110`, and `1111` add a signed 7-, 9-, 12-, or 32-bit
 * delta-of-delta to it.
 *
 * The loop does no BigInt work. Bits come from a 32-bit accumulator rather
 * than one read per bit, and the int64 delta and timestamp are carried as
 * int32 halves with explicit carries, wrapping modulo 2^64 exactly as
 * BigInt.asIntN(64, ...) does. Against the per-bit BigInt decoder it
 * replaced, 10,000-row column views decode 3-32x faster in V8 -- least for a
 * constant interval, most for irregular timestamps -- and over 60x faster in
 * JavaScriptCore.
 */
function decodeGorillaTimestamps(
  reader: QwpByteReader,
  count: number,
  storage: Int32Array | undefined,
): Int32Array {
  if (count < 3) {
    throw new QwpProtocolError(
      `Gorilla-encoded column has fewer than three values: ${count}`,
    );
  }
  const firstLo = reader.readInt32("first Gorilla timestamp");
  const firstHi = reader.readInt32("first Gorilla timestamp");
  let lo = reader.readInt32("second Gorilla timestamp");
  let hi = reader.readInt32("second Gorilla timestamp");
  const bytes = reader.bytes;
  const start = reader.position;
  const end = start + reader.remaining;
  // Every value after the first two takes at least one bit. Checked before
  // the storage grows, so a row count the payload cannot back allocates
  // nothing.
  if ((end - start) * 8 < count - 2) {
    throw new QwpProtocolError("truncated QWP Gorilla bitstream");
  }
  const words = ensureInt32Capacity(storage, count * 2);
  words[0] = firstLo;
  words[1] = firstHi;
  words[2] = lo;
  words[3] = hi;
  // delta = second - first, modulo 2^64.
  let deltaLo = (lo - firstLo) | 0;
  let deltaHi = (hi - firstHi - (lo >>> 0 < firstLo >>> 0 ? 1 : 0)) | 0;

  // Unread bits, the next one in bit 0; bits from bitCount upward are zero.
  // Every `>>>` is followed by `| 0` so the accumulator stays int32, matching
  // the `|=` refill: mixing in the uint32 a bare `>>>` yields made this loop
  // up to 1.9x slower in V8.
  let bits = 0;
  let bitCount = 0;
  let next = start;
  let index = 2;
  while (index < count) {
    // Refill to at least 25 bits, enough for every code but `1111`. Bytes past
    // the end read as zero: whether the stream held every consumed bit is
    // checked once, after the loop.
    while (bitCount <= 24) {
      bits |= (next < end ? bytes[next] : 0) << bitCount;
      next++;
      bitCount += 8;
    }
    if ((bits & 1) === 0) {
      // A run of `0` codes repeats the delta: emit every one buffered in the
      // accumulator at once, the common case for a constant interval.
      let run = bits === 0 ? bitCount : 31 - Math.clz32(bits & -bits);
      if (run > count - index) run = count - index;
      bits = run < 32 ? (bits >>> run) | 0 : 0;
      bitCount -= run;
      for (const stop = index + run; index < stop; index++) {
        const sum = (lo + deltaLo) | 0;
        hi = (hi + deltaHi + (sum >>> 0 < lo >>> 0 ? 1 : 0)) | 0;
        lo = sum;
        words[index * 2] = lo;
        words[index * 2 + 1] = hi;
      }
      continue;
    }
    let deltaOfDelta: number;
    if ((bits & 2) === 0) {
      deltaOfDelta = (bits << 23) >> 25; // `10`, signed 7 bits
      bits = (bits >>> 9) | 0;
      bitCount -= 9;
    } else if ((bits & 4) === 0) {
      deltaOfDelta = (bits << 20) >> 23; // `110`, signed 9 bits
      bits = (bits >>> 12) | 0;
      bitCount -= 12;
    } else if ((bits & 8) === 0) {
      deltaOfDelta = (bits << 16) >> 20; // `1110`, signed 12 bits
      bits = (bits >>> 16) | 0;
      bitCount -= 16;
    } else {
      // `1111`, then 32 bits: more than one refill guarantees, so the value
      // is read as two 16-bit halves.
      const low = (bits >>> 4) & 0xffff;
      bits = (bits >>> 20) | 0;
      bitCount -= 20;
      while (bitCount <= 24) {
        bits |= (next < end ? bytes[next] : 0) << bitCount;
        next++;
        bitCount += 8;
      }
      deltaOfDelta = ((bits & 0xffff) << 16) | low;
      bits = (bits >>> 16) | 0;
      bitCount -= 16;
    }
    // delta += deltaOfDelta, sign-extended to 64 bits; then timestamp += delta.
    let sum = (deltaLo + deltaOfDelta) | 0;
    deltaHi =
      (deltaHi + (deltaOfDelta >> 31) + (sum >>> 0 < deltaLo >>> 0 ? 1 : 0)) |
      0;
    deltaLo = sum;
    sum = (lo + deltaLo) | 0;
    hi = (hi + deltaHi + (sum >>> 0 < lo >>> 0 ? 1 : 0)) | 0;
    lo = sum;
    words[index * 2] = lo;
    words[index * 2 + 1] = hi;
    index++;
  }
  const consumedBits = (next - start) * 8 - bitCount;
  if (consumedBits > (end - start) * 8) {
    throw new QwpProtocolError("truncated QWP Gorilla bitstream");
  }
  reader.readBytes(Math.ceil(consumedBits / 8), "Gorilla bitstream");
  if (!NATIVE_LITTLE_ENDIAN) swapWordBytes(words, count * 2);
  return words;
}

/** Reverses the byte order of each of the first `length` words, in place. */
function swapWordBytes(words: Int32Array, length: number): void {
  for (let index = 0; index < length; index++) {
    const word = words[index];
    words[index] =
      (word << 24) |
      ((word & 0xff00) << 8) |
      ((word >>> 8) & 0xff00) |
      (word >>> 24);
  }
}

// Array.from({ length }, mapper) takes the generic array-like path; a
// preallocated array with an indexed loop avoids that overhead while still
// reading values in order.
function fillArray<T>(count: number, mapper: (index: number) => T): T[] {
  const values = new Array<T>(count);
  for (let index = 0; index < count; index++) values[index] = mapper(index);
  return values;
}

// The helpers below duplicate fillArray on purpose. V8 tracks an elements kind
// per allocation site: fillArray's `new Array` is shared with schema, bigint,
// and object callers, so V8 pretransitions it to generic elements, and every
// double stored there becomes a boxed HeapNumber (~24 instead of 8 bytes per
// element, and slower consumer loops). Arrays handed to users that hold only
// numbers -- DOUBLE_ARRAY elements, null-free numeric columns from
// materialize(), and the numeric cases of readFixedWidthValues() -- get their
// own sites so they keep unboxed SMI/double elements. Do not fold these back
// into fillArray, and never store null or a non-number through them.
function readFloat64Values(reader: QwpByteReader, count: number): number[] {
  const values = new Array<number>(count);
  for (let index = 0; index < count; index++) {
    values[index] = reader.readFloat64("double array element");
  }
  return values;
}

const INTEGER_COLUMN_TYPES: ReadonlySet<number> = new Set([
  QWP_COLUMN_TYPE.BYTE,
  QWP_COLUMN_TYPE.SHORT,
  QWP_COLUMN_TYPE.INT,
  QWP_COLUMN_TYPE.IPV4,
]);
const FLOAT_COLUMN_TYPES: ReadonlySet<number> = new Set([
  QWP_COLUMN_TYPE.FLOAT,
  QWP_COLUMN_TYPE.DOUBLE,
]);

function fillIntegers(
  count: number,
  mapper: (index: number) => number,
): number[] {
  const values = new Array<number>(count);
  for (let index = 0; index < count; index++) values[index] = mapper(index);
  return values;
}

function fillFloats(
  count: number,
  mapper: (index: number) => number,
): number[] {
  const values = new Array<number>(count);
  for (let index = 0; index < count; index++) values[index] = mapper(index);
  return values;
}

// Fixed-width columns: one bounds check for the whole column, then direct
// little-endian DataView reads, instead of a closure call and a bounds-checked
// reader method per value. Truncation throws the same "truncated QWP payload
// while reading <label>" error, detected before the first value rather than
// at the first missing one. Each case allocates its own array, so V8 keeps a
// separate elements kind per value type (see the note above readFloat64Values):
// SMI for the integer kinds, unboxed doubles for FLOAT/DOUBLE.
function fixedWidthView(
  reader: QwpByteReader,
  byteLength: number,
  label: string,
): DataView {
  const bytes = reader.readBytes(byteLength, label);
  return new DataView(bytes.buffer, bytes.byteOffset, byteLength);
}

function readInt64Values(
  reader: QwpByteReader,
  count: number,
  label: string,
): bigint[] {
  const view = fixedWidthView(reader, count * 8, label);
  const values = new Array<bigint>(count);
  for (let index = 0; index < count; index++) {
    values[index] = view.getBigInt64(index * 8, true);
  }
  return values;
}

function readFixedWidthValues(
  reader: QwpByteReader,
  type: QwpColumnType,
  count: number,
): QwpResultValue[] {
  switch (type) {
    case QWP_COLUMN_TYPE.BYTE: {
      const view = fixedWidthView(reader, count, "byte value");
      const values = new Array<number>(count);
      for (let index = 0; index < count; index++) {
        values[index] = view.getInt8(index);
      }
      return values;
    }
    case QWP_COLUMN_TYPE.SHORT: {
      const view = fixedWidthView(reader, count * 2, "short value");
      const values = new Array<number>(count);
      for (let index = 0; index < count; index++) {
        values[index] = view.getInt16(index * 2, true);
      }
      return values;
    }
    case QWP_COLUMN_TYPE.CHAR: {
      const view = fixedWidthView(reader, count * 2, "char value");
      const values = new Array<string>(count);
      for (let index = 0; index < count; index++) {
        values[index] = String.fromCharCode(view.getUint16(index * 2, true));
      }
      return values;
    }
    case QWP_COLUMN_TYPE.INT:
    case QWP_COLUMN_TYPE.IPV4: {
      const view = fixedWidthView(reader, count * 4, "int value");
      const values = new Array<number>(count);
      for (let index = 0; index < count; index++) {
        values[index] = view.getInt32(index * 4, true);
      }
      return values;
    }
    case QWP_COLUMN_TYPE.FLOAT: {
      const view = fixedWidthView(reader, count * 4, "float value");
      const values = new Array<number>(count);
      for (let index = 0; index < count; index++) {
        values[index] = view.getFloat32(index * 4, true);
      }
      return values;
    }
    case QWP_COLUMN_TYPE.DOUBLE: {
      const view = fixedWidthView(reader, count * 8, "double value");
      const values = new Array<number>(count);
      for (let index = 0; index < count; index++) {
        values[index] = view.getFloat64(index * 8, true);
      }
      return values;
    }
    case QWP_COLUMN_TYPE.LONG:
      return readInt64Values(reader, count, "long value");
    default:
      throw new QwpProtocolError(
        `not a fixed-width QWP result column type: ${String(type)}`,
      );
  }
}

function readArrayValue(
  reader: QwpByteReader,
  type: QwpColumnType,
): QwpResultArrayValue {
  const dimensions = reader.readUint8("array dimension count");
  if (dimensions < 1 || dimensions > 32) {
    throw new QwpProtocolError(
      `array dimension count out of range: ${dimensions}`,
    );
  }
  const shape = new Array<number>(dimensions);
  let elementCount = 1;
  for (let index = 0; index < dimensions; index++) {
    const length = reader.readInt32("array dimension length");
    if (length < 0 || length > MAX_ARRAY_DIMENSION_LENGTH) {
      throw new QwpProtocolError(
        `array dimension length out of range: ${length}`,
      );
    }
    shape[index] = length;
    elementCount *= length;
    if (elementCount > MAX_ARRAY_ELEMENTS) {
      throw new QwpProtocolError(
        `array element count exceeds ${MAX_ARRAY_ELEMENTS}`,
      );
    }
  }
  if (elementCount > Math.floor(reader.remaining / 8)) {
    throw new QwpProtocolError("truncated array payload");
  }
  if (type === QWP_COLUMN_TYPE.DOUBLE_ARRAY) {
    return {
      dimensions: shape,
      values: readFloat64Values(reader, elementCount),
    };
  }
  return {
    dimensions: shape,
    values: fillArray(elementCount, () =>
      reader.readBigInt64("long array element"),
    ),
  };
}

interface PreparedResultBatch {
  readonly reader: QwpByteReader;
  readonly tableName: string;
  readonly rowCount: number;
  readonly deltaMode: boolean;
}

/** Stateful decoder for connection-scoped QWP result batches. */
export class QwpResultBatchDecoder {
  /**
   * Upper bound on a batch's declared row count, taken from the client's own
   * `maxBatchRows` request.
   *
   * That request only ever reached the wire -- an upgrade header on Node, a
   * query parameter in the browser -- and nothing checked the answer against
   * it. Scratch arrays are sized from the declared row count and deliberately
   * retained per pool slot for reuse, so a peer that ignores the request, or a
   * hostile one, sets this session's memory floor for its lifetime: bounded
   * only by QWP_MAX_CELLS_PER_BATCH times the pool size, which the cap's own
   * comment puts at roughly half a gigabyte per slot.
   *
   * Left undefined the batch is bounded by the cell cap alone, as before.
   */
  maxBatchRows?: number;
  private readonly symbolDictionary: string[] = [];
  private readonly viewBatches: QwpResultBatchView[] = [];
  private readonly viewLayouts: QwpResultColumnViewLayout[][] = [];
  private readonly viewLayoutPools: QwpResultColumnViewLayout[][] = [];
  /**
   * Gorilla scratch for decode(). Retained across batches like the view
   * layouts' storage, and grown only for a stream long enough to back it.
   */
  private timestampWords?: Int32Array;
  private schema?: QwpResultColumnSchema[];
  private expectedBatchSequence = 0n;

  resetQuerySchema(): void {
    for (const batch of this.viewBatches) batch?.release();
    this.schema = undefined;
    this.expectedBatchSequence = 0n;
  }

  applyCacheReset(resetMask: number): void {
    if ((resetMask & QWP_RESET_MASK_DICTIONARY) !== 0) {
      this.symbolDictionary.length = 0;
    }
  }

  /**
   * Applies the delta symbol dictionary carried by a batch whose rows are
   * being discarded, without touching any per-query state.
   *
   * The dictionary is connection-scoped and cumulative: the server numbers
   * entries from where the previous batch left off, on the connection rather
   * than on the query. A batch dropped because its query was retired -- by a
   * `break` out of the async iterator, a query deadline, or a throwing
   * `queryViews` callback -- still carries the entries the server has since
   * assigned, so skipping it entirely left this dictionary behind the
   * server's. `resetQuerySchema()` deliberately does not clear the dictionary,
   * so the gap survived into the next query and surfaced there as
   * "delta symbol dictionary is out of sync", naming data the caller never
   * asked for.
   *
   * The dictionary sits at the front of the body, so this reads only as far as
   * it needs to and never decodes the rows it is throwing away.
   */
  absorbDictionary(message: QwpResultBatchMessage): void {
    if ((message.flags & QWP_FLAG_DELTA_SYMBOL_DICTIONARY) === 0) return;
    const body =
      (message.flags & QWP_FLAG_ZSTD) !== 0
        ? decompressQwpZstdFrame(message.body)
        : message.body;
    this.readDeltaDictionary(new QwpByteReader(body), body.length);
  }

  /** @internal Drops frame-backed references after a failed slot decode. */
  releaseView(slot: number): void {
    this.viewBatches[slot]?.release();
    for (const layout of this.viewLayoutPools[slot] ?? []) layout.release();
  }

  decode(message: QwpResultBatchMessage): QwpResultBatch {
    const { reader, tableName, rowCount, deltaMode } = this.prepare(message);

    const columns = this.schema!.map((column) =>
      this.readColumn(reader, column, rowCount, deltaMode, message.flags),
    );
    reader.expectEnd("RESULT_BATCH");
    this.expectedBatchSequence++;
    return new QwpResultBatch(
      message.requestId,
      message.batchSequence,
      tableName,
      rowCount,
      columns,
    );
  }

  /**
   * Decodes into one slot from a reusable batch/column-view pool without
   * materializing a JavaScript value array. Reusing the same slot invalidates
   * its prior view; callers must not reuse a slot until its consumer releases
   * the preceding batch.
   */
  decodeView(message: QwpResultBatchMessage, slot = 0): QwpResultBatchView {
    if (!Number.isSafeInteger(slot) || slot < 0) {
      throw new RangeError(
        "QWP result view slot must be a non-negative integer",
      );
    }
    const viewBatch = (this.viewBatches[slot] ??= new QwpResultBatchView());
    const viewLayouts = (this.viewLayouts[slot] ??= []);
    const viewLayoutPool = (this.viewLayoutPools[slot] ??= []);
    viewBatch.release();
    const { reader, tableName, rowCount, deltaMode } = this.prepare(message);
    const schema = this.schema!;
    while (viewLayoutPool.length < schema.length) {
      viewLayoutPool.push(new QwpResultColumnViewLayout());
    }
    viewLayouts.length = schema.length;
    for (let index = 0; index < schema.length; index++) {
      const layout = viewLayoutPool[index];
      viewLayouts[index] = layout;
      layout.reset(schema[index], rowCount);
      this.readColumnView(reader, layout, deltaMode, message.flags);
    }
    reader.expectEnd("RESULT_BATCH");
    this.expectedBatchSequence++;
    return viewBatch.reset(
      message.requestId,
      message.batchSequence,
      tableName,
      rowCount,
      viewLayouts,
    );
  }

  private prepare(message: QwpResultBatchMessage): PreparedResultBatch {
    if (message.tableCount !== 1) {
      throw new QwpProtocolError(
        `RESULT_BATCH must contain exactly one table, got ${message.tableCount}`,
      );
    }
    if (message.batchSequence !== this.expectedBatchSequence) {
      throw new QwpProtocolError(
        `unexpected RESULT_BATCH sequence [expected=${this.expectedBatchSequence}, actual=${message.batchSequence}]`,
      );
    }

    const body =
      (message.flags & QWP_FLAG_ZSTD) !== 0
        ? decompressQwpZstdFrame(message.body)
        : message.body;
    const reader = new QwpByteReader(body);
    const deltaMode = (message.flags & QWP_FLAG_DELTA_SYMBOL_DICTIONARY) !== 0;
    if (deltaMode) this.readDeltaDictionary(reader, body.length);

    const tableNameLength = readCount(
      reader,
      QWP_MAX_IDENTIFIER_BYTES,
      "table name length",
    );
    const tableName = reader.readUtf8(tableNameLength, "table name");
    const rowCount = readCount(reader, MAX_ROWS_PER_BATCH, "result row count");

    if (message.batchSequence === 0n) {
      const hasTypeDetails = message.version >= TYPE_DETAILS_VERSION;
      const columnCount = readCount(
        reader,
        QWP_MAX_COLUMNS_PER_TABLE,
        "result column count",
      );
      this.schema = fillArray(columnCount, () => {
        const nameLength = readCount(
          reader,
          QWP_MAX_IDENTIFIER_BYTES,
          "column name length",
        );
        const name = reader.readUtf8(nameLength, "column name");
        const type = reader.readUint8("column type") as QwpColumnType;
        if (!Object.values(QWP_COLUMN_TYPE).includes(type)) {
          throw new QwpProtocolError(
            `unsupported QWP result column type: 0x${type.toString(16)}`,
          );
        }
        return hasTypeDetails
          ? readColumnSchema(reader, name, type)
          : { name, type };
      });
    } else if (!this.schema) {
      throw new QwpProtocolError(
        "continuation RESULT_BATCH arrived before its schema-bearing batch",
      );
    }
    // Checked before the grid, because it is the bound this client actually
    // asked for and the more actionable error of the two.
    if (this.maxBatchRows !== undefined && rowCount > this.maxBatchRows) {
      throw new QwpProtocolError(
        `RESULT_BATCH declares ${rowCount} rows, above the ${this.maxBatchRows} this client requested`,
      );
    }
    // Each dimension passed its own cap; the grid they describe still has to
    // be one this client will allocate. Checked before any column is read,
    // because reading one is what allocates.
    const cells = rowCount * this.schema.length;
    if (cells > QWP_MAX_CELLS_PER_BATCH) {
      throw new QwpProtocolError(
        `RESULT_BATCH declares ${cells} cells, above the client cap ${QWP_MAX_CELLS_PER_BATCH} [rows=${rowCount}, columns=${this.schema.length}]`,
      );
    }
    return { reader, tableName, rowCount, deltaMode };
  }

  private readColumnView(
    reader: QwpByteReader,
    layout: QwpResultColumnViewLayout,
    deltaMode: boolean,
    flags: number,
  ): void {
    if (layout.schema.type === QWP_COLUMN_TYPE.NULL) {
      // Every row is NULL, and the column has no data on the wire, not even
      // the null flag.
      layout.setAllNull();
      return;
    }
    this.readNullView(reader, layout);
    const count = layout.nonNullCount;
    const type = layout.schema.type;
    switch (type) {
      case QWP_COLUMN_TYPE.BOOLEAN:
        layout.setValues(
          reader.readBytes(Math.ceil(count / 8), "boolean values"),
        );
        return;
      case QWP_COLUMN_TYPE.BYTE:
        this.readFixedView(reader, layout, count, 1, "byte values");
        return;
      case QWP_COLUMN_TYPE.SHORT:
      case QWP_COLUMN_TYPE.CHAR:
        this.readFixedView(reader, layout, count, 2, "short values");
        return;
      case QWP_COLUMN_TYPE.INT:
      case QWP_COLUMN_TYPE.FLOAT:
      case QWP_COLUMN_TYPE.IPV4:
        this.readFixedView(reader, layout, count, 4, "int values");
        return;
      case QWP_COLUMN_TYPE.LONG:
      case QWP_COLUMN_TYPE.DOUBLE:
        this.readFixedView(reader, layout, count, 8, "long values");
        return;
      case QWP_COLUMN_TYPE.DATE:
      case QWP_COLUMN_TYPE.TIMESTAMP:
      case QWP_COLUMN_TYPE.TIMESTAMP_NANOS:
        this.readTimestampView(reader, layout, flags);
        return;
      case QWP_COLUMN_TYPE.VARCHAR:
      case QWP_COLUMN_TYPE.STRING:
      case QWP_COLUMN_TYPE.BINARY:
        this.readVariableWidthView(reader, layout);
        return;
      case QWP_COLUMN_TYPE.SYMBOL:
        this.readSymbolView(reader, layout, deltaMode);
        return;
      case QWP_COLUMN_TYPE.UUID:
        this.readFixedView(reader, layout, count, 16, "UUID values");
        return;
      case QWP_COLUMN_TYPE.LONG128:
        this.readFixedView(reader, layout, count, 16, "LONG128 values");
        return;
      case QWP_COLUMN_TYPE.LONG256:
        this.readFixedView(reader, layout, count, 32, "LONG256 values");
        return;
      case QWP_COLUMN_TYPE.DECIMAL64:
      case QWP_COLUMN_TYPE.DECIMAL128:
      case QWP_COLUMN_TYPE.DECIMAL256: {
        layout.scale = readDecimalScale(reader, type);
        this.readFixedView(
          reader,
          layout,
          count,
          fixedTypeWidth(type),
          "decimal values",
        );
        return;
      }
      case QWP_COLUMN_TYPE.GEOHASH: {
        layout.precisionBits = readCount(reader, 60, "geohash precision");
        if (layout.precisionBits < 1) {
          throw new QwpProtocolError(
            `geohash precision out of range: ${layout.precisionBits}`,
          );
        }
        this.readFixedView(
          reader,
          layout,
          count,
          Math.ceil(layout.precisionBits / 8),
          "geohash values",
        );
        return;
      }
      case QWP_COLUMN_TYPE.DOUBLE_ARRAY:
      case QWP_COLUMN_TYPE.LONG_ARRAY:
        this.readArrayView(reader, layout);
        return;
      case QWP_COLUMN_TYPE.INTERVAL:
        layout.intervalUnit = readIntervalUnit(reader);
        this.readFixedView(reader, layout, count, 16, "interval values");
        return;
      default:
        throw new QwpProtocolError(
          `unsupported QWP result column type: ${String(type)}`,
        );
    }
  }

  private readNullView(
    reader: QwpByteReader,
    layout: QwpResultColumnViewLayout,
  ): void {
    const flag = reader.readUint8("column null flag");
    if (flag !== 0 && flag !== 1) {
      throw new QwpProtocolError(`invalid column null flag: ${flag}`);
    }
    if (flag === 0) {
      layout.nonNullCount = layout.rowCount;
      return;
    }
    const bitmap = reader.readBytes(
      Math.ceil(layout.rowCount / 8),
      "column null bitmap",
    );
    layout.nullBitmap = bitmap;
    const indexes = layout.ensureNonNullIndexes(layout.rowCount);
    let dense = 0;
    for (let row = 0; row < layout.rowCount; row++) {
      if ((bitmap[row >>> 3] & (1 << (row & 7))) !== 0) {
        indexes[row] = -1;
      } else {
        indexes[row] = dense++;
      }
    }
    layout.nonNullCount = dense;
  }

  private readFixedView(
    reader: QwpByteReader,
    layout: QwpResultColumnViewLayout,
    count: number,
    width: number,
    label: string,
  ): void {
    layout.setValues(reader.readBytes(count * width, label));
  }

  private readVariableWidthView(
    reader: QwpByteReader,
    layout: QwpResultColumnViewLayout,
  ): void {
    const count = layout.nonNullCount;
    const offsets = reader.readBytes(
      (count + 1) * 4,
      "variable-width column offsets",
    );
    const view = new DataView(
      offsets.buffer,
      offsets.byteOffset,
      offsets.byteLength,
    );
    if (view.getUint32(0, true) !== 0) {
      throw new QwpProtocolError(
        "variable-width column must start at offset zero",
      );
    }
    let previous = 0;
    for (let index = 1; index <= count; index++) {
      const offset = view.getUint32(index * 4, true);
      if (offset < previous) {
        throw new QwpProtocolError(
          `variable-width column offsets are not monotonic at index ${index}`,
        );
      }
      previous = offset;
    }
    layout.setValues(offsets);
    layout.stringBytes = reader.readBytes(
      previous,
      "variable-width column data",
    );
  }

  private readSymbolView(
    reader: QwpByteReader,
    layout: QwpResultColumnViewLayout,
    deltaMode: boolean,
  ): void {
    let dictionary: readonly string[];
    if (deltaMode) {
      dictionary = this.symbolDictionary;
    } else {
      const size = readCount(reader, layout.rowCount, "symbol dictionary size");
      const local = layout.localSymbols;
      for (let index = 0; index < size; index++) {
        const length = readCount(reader, reader.remaining, "symbol length");
        local.push(reader.readUtf8(length, "symbol"));
      }
      dictionary = local;
    }
    layout.symbolDictionary = dictionary;
    const ids = layout.ensureSymbolRowIds(layout.rowCount);
    for (let row = 0; row < layout.rowCount; row++) {
      if (layout.isNull(row)) continue;
      const id = readCount(reader, dictionary.length, "symbol ID");
      if (id >= dictionary.length) {
        throw new QwpProtocolError(`symbol ID out of range: ${id}`);
      }
      ids[row] = id;
    }
  }

  private readArrayView(
    reader: QwpByteReader,
    layout: QwpResultColumnViewLayout,
  ): void {
    const start = reader.position;
    const offsets = layout.ensureArrayOffsets(layout.rowCount);
    const lengths = layout.ensureArrayLengths(layout.rowCount);
    for (let row = 0; row < layout.rowCount; row++) {
      if (layout.isNull(row)) {
        offsets[row] = 0;
        lengths[row] = 0;
        continue;
      }
      const rowStart = reader.position;
      const dimensions = reader.readUint8("array dimension count");
      if (dimensions < 1 || dimensions > 32) {
        throw new QwpProtocolError(
          `array dimension count out of range: ${dimensions}`,
        );
      }
      let elementCount = 1;
      for (let index = 0; index < dimensions; index++) {
        const length = reader.readInt32("array dimension length");
        if (length < 0 || length > MAX_ARRAY_DIMENSION_LENGTH) {
          throw new QwpProtocolError(
            `array dimension length out of range: ${length}`,
          );
        }
        elementCount *= length;
        if (elementCount > MAX_ARRAY_ELEMENTS) {
          throw new QwpProtocolError(
            `array element count exceeds ${MAX_ARRAY_ELEMENTS}`,
          );
        }
      }
      reader.readBytes(elementCount * 8, "array payload");
      offsets[row] = rowStart - start;
      lengths[row] = reader.position - rowStart;
    }
    layout.setValues(reader.bytes.subarray(start, reader.position));
  }

  private readTimestampView(
    reader: QwpByteReader,
    layout: QwpResultColumnViewLayout,
    flags: number,
  ): void {
    const count = layout.nonNullCount;
    if ((flags & QWP_FLAG_GORILLA) === 0 || !readGorillaEncoding(reader)) {
      this.readFixedView(reader, layout, count, 8, "timestamp values");
      return;
    }
    const words = (layout.timestampWords = decodeGorillaTimestamps(
      reader,
      count,
      layout.timestampWords,
    ));
    layout.setValues(new Uint8Array(words.buffer, words.byteOffset, count * 8));
  }

  private readTimestampValues(
    reader: QwpByteReader,
    count: number,
    flags: number,
  ): bigint[] {
    if ((flags & QWP_FLAG_GORILLA) === 0 || !readGorillaEncoding(reader)) {
      return readInt64Values(reader, count, "timestamp value");
    }
    const words = (this.timestampWords = decodeGorillaTimestamps(
      reader,
      count,
      this.timestampWords,
    ));
    const values = new Array<bigint>(count);
    if (NATIVE_LITTLE_ENDIAN) {
      // DataView.getBigInt64 roughly halved decode() throughput in the V8 of
      // Node 20 and 22. A BigInt64Array reads native byte order, so only a
      // little-endian host can read the little-endian words through one.
      const int64s = new BigInt64Array(words.buffer, words.byteOffset, count);
      for (let index = 0; index < count; index++) values[index] = int64s[index];
      return values;
    }
    // Deliberately not shared with readInt64Values: with one loop serving
    // both, V8 ran this path up to 2x slower, depending on which caller it
    // optimized the loop for first.
    const view = new DataView(words.buffer, words.byteOffset, count * 8);
    for (let index = 0; index < count; index++) {
      values[index] = view.getBigInt64(index * 8, true);
    }
    return values;
  }

  private readColumn(
    reader: QwpByteReader,
    schema: QwpResultColumnSchema,
    rowCount: number,
    deltaMode: boolean,
    flags: number,
  ): QwpResultColumn {
    if (schema.type === QWP_COLUMN_TYPE.NULL) {
      // Every row is NULL, and the column has no data on the wire, not even
      // the null flag.
      return {
        ...schema,
        values: new Array<QwpResultValue>(rowCount).fill(null),
      };
    }
    const layout = readNullLayout(reader, rowCount);
    const count = layout.nonNullCount;
    let dense: QwpResultValue[];
    let scale: number | undefined;
    let precisionBits: number | undefined;
    let intervalUnit: QwpIntervalUnit | undefined;

    switch (schema.type) {
      case QWP_COLUMN_TYPE.BOOLEAN: {
        const bytes = reader.readBytes(Math.ceil(count / 8), "boolean values");
        dense = fillArray(
          count,
          (index) => (bytes[index >>> 3] & (1 << (index & 7))) !== 0,
        );
        break;
      }
      case QWP_COLUMN_TYPE.BYTE:
      case QWP_COLUMN_TYPE.SHORT:
      case QWP_COLUMN_TYPE.CHAR:
      case QWP_COLUMN_TYPE.INT:
      case QWP_COLUMN_TYPE.IPV4:
      case QWP_COLUMN_TYPE.FLOAT:
      case QWP_COLUMN_TYPE.DOUBLE:
      case QWP_COLUMN_TYPE.LONG:
        dense = readFixedWidthValues(reader, schema.type, count);
        break;
      case QWP_COLUMN_TYPE.DATE:
      case QWP_COLUMN_TYPE.TIMESTAMP:
      case QWP_COLUMN_TYPE.TIMESTAMP_NANOS:
        dense = this.readTimestampValues(reader, count, flags);
        break;
      case QWP_COLUMN_TYPE.VARCHAR:
      case QWP_COLUMN_TYPE.STRING:
        dense = readStringValues(reader, count, false);
        break;
      case QWP_COLUMN_TYPE.BINARY:
        dense = readStringValues(reader, count, true);
        break;
      case QWP_COLUMN_TYPE.SYMBOL:
        dense = this.readSymbols(reader, count, rowCount, deltaMode);
        break;
      case QWP_COLUMN_TYPE.UUID:
        dense = fillArray(count, () => ({
          low: reader.readBigUint64("UUID low bits"),
          high: reader.readBigUint64("UUID high bits"),
        }));
        break;
      case QWP_COLUMN_TYPE.LONG128:
        dense = fillArray(count, () => ({
          low: reader.readBigInt64("LONG128 low half"),
          high: reader.readBigInt64("LONG128 high half"),
        }));
        break;
      case QWP_COLUMN_TYPE.LONG256:
        dense = fillArray(count, () => ({
          words: [
            reader.readBigInt64("LONG256 word 0"),
            reader.readBigInt64("LONG256 word 1"),
            reader.readBigInt64("LONG256 word 2"),
            reader.readBigInt64("LONG256 word 3"),
          ] as const,
        }));
        break;
      case QWP_COLUMN_TYPE.DECIMAL64:
      case QWP_COLUMN_TYPE.DECIMAL128:
      case QWP_COLUMN_TYPE.DECIMAL256: {
        scale = readDecimalScale(reader, schema.type);
        const width = fixedTypeWidth(schema.type);
        const view = fixedWidthView(reader, count * width, "decimal values");
        dense = fillArray(count, (index) => ({
          unscaled: signedLittleEndianValue(view, index * width, width),
          scale: scale!,
        }));
        break;
      }
      case QWP_COLUMN_TYPE.GEOHASH: {
        precisionBits = readCount(reader, 60, "geohash precision");
        if (precisionBits < 1) {
          throw new QwpProtocolError(
            `geohash precision out of range: ${precisionBits}`,
          );
        }
        const bytes = reader.readBytes(
          count * Math.ceil(precisionBits / 8),
          "geohash values",
        );
        dense = fillArray(count, (index) => ({
          bits: geohashLittleEndianValue(bytes, index, precisionBits!),
          precisionBits: precisionBits!,
        }));
        break;
      }
      case QWP_COLUMN_TYPE.DOUBLE_ARRAY:
      case QWP_COLUMN_TYPE.LONG_ARRAY:
        dense = fillArray(count, () => readArrayValue(reader, schema.type));
        break;
      case QWP_COLUMN_TYPE.INTERVAL: {
        const unit = (intervalUnit = readIntervalUnit(reader));
        const view = fixedWidthView(reader, count * 16, "interval values");
        dense = fillArray(count, (index) => ({
          lo: view.getBigInt64(index * 16, true),
          hi: view.getBigInt64(index * 16 + 8, true),
          unit,
        }));
        break;
      }
      default:
        throw new QwpProtocolError(
          `unsupported QWP result column type: ${String(schema.type)}`,
        );
    }

    return {
      ...schema,
      values: expandNulls(dense, layout),
      ...(scale === undefined ? {} : { scale }),
      ...(precisionBits === undefined ? {} : { precisionBits }),
      ...(intervalUnit === undefined ? {} : { intervalUnit }),
    };
  }

  private readDeltaDictionary(
    reader: QwpByteReader,
    decompressedPayloadBytes: number,
  ): void {
    const start = readCount(
      reader,
      MAX_CONNECTION_SYMBOLS,
      "delta dictionary start",
    );
    const count = readCount(
      reader,
      MAX_CONNECTION_SYMBOLS,
      "delta dictionary count",
    );
    if (start !== this.symbolDictionary.length) {
      throw new QwpProtocolError(
        `delta symbol dictionary is out of sync [expected=${this.symbolDictionary.length}, actual=${start}]`,
      );
    }
    if (start + count > MAX_CONNECTION_SYMBOLS) {
      throw new QwpProtocolError(
        `symbol dictionary exceeds ${MAX_CONNECTION_SYMBOLS} entries`,
      );
    }
    // Each declared entry occupies at least one length byte in the decompressed
    // body. Check that structural lower bound before the loop, because reading
    // an entry is what allocates. The compressed length is not a valid bound:
    // a legitimate dictionary with repetitive symbols may compress below its
    // entry count.
    if (count > decompressedPayloadBytes) {
      throw new QwpProtocolError(
        `delta symbol dictionary declares ${count} entries, above the ${decompressedPayloadBytes}-byte decompressed payload`,
      );
    }
    for (let index = 0; index < count; index++) {
      const length = readCount(reader, reader.remaining, "symbol length");
      this.symbolDictionary.push(reader.readUtf8(length, "symbol"));
    }
  }

  private readSymbols(
    reader: QwpByteReader,
    count: number,
    rowCount: number,
    deltaMode: boolean,
  ): string[] {
    let dictionary: readonly string[];
    if (deltaMode) {
      dictionary = this.symbolDictionary;
    } else {
      const size = readCount(reader, rowCount, "symbol dictionary size");
      const local = new Array<string>(size);
      for (let index = 0; index < size; index++) {
        const length = readCount(reader, reader.remaining, "symbol length");
        local[index] = reader.readUtf8(length, "symbol");
      }
      dictionary = local;
    }
    return fillArray(count, () => {
      const id = readCount(reader, dictionary.length, "symbol ID");
      if (id >= dictionary.length) {
        throw new QwpProtocolError(`symbol ID out of range: ${id}`);
      }
      return dictionary[id];
    });
  }
}
