import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import {
  decodeQwpEgressMessage,
  decodeQwpEgressMessageWithQueryFlags,
  decodeQwpContentEncoding,
  decodeQwpFrame,
  decodeQwpIngressResponse,
  decodeQwpIngressServerInfo,
  decodeQwpIngressSymbolDictionaryDelta,
  decodeQwpVarint,
  addQwpDurableAckWebSocketProtocol,
  encodeQwpCancel,
  encodeQwpAcceptEncoding,
  encodeQwpCredit,
  encodeQwpDurableAckPollFrame,
  encodeQwpFrame,
  encodeQwpGorilla,
  encodeQwpIngressFrame,
  encodeQwpQueryRequest,
  encodeQwpVarint,
  QWP_COLUMN_TYPE,
  QWP_MAX_COLUMNS_PER_TABLE,
  QWP_MAX_ROWS_PER_TABLE,
  QWP_MAX_SYMBOL_DICTIONARY_SIZE,
  QWP_MAX_TABLES_PER_FRAME,
  QWP_COMPRESSION_CODEC,
  QWP_DURABLE_ACK_WEBSOCKET_PROTOCOL,
  QWP_EGRESS_CAPABILITY,
  QWP_EGRESS_MESSAGE,
  QWP_FLAG_GORILLA,
  QWP_FLAG_DURABLE_ACK_POLL,
  QWP_HEADER_SIZE,
  QWP_INGRESS_SERVER_INFO_CAPABILITY,
  QWP_MAGIC,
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
  QWP_STATUS,
  QwpByteReader,
  QwpByteWriter,
  QwpProtocolError,
  QwpSymbolDictionary,
  QwpTableBuffer,
  type QwpColumnBuffer,
  type QwpColumnType,
  type QwpQueryRequest,
  qwpGorillaSize,
  qwpVarintSize,
  readQwpVarint,
  readQwpVarintNumber,
  writeQwpFrameHeader,
  writeQwpVarint,
} from "../../packages/client-core/src/qwp";
import {
  isQwpAuthorizationWebSocketProtocol,
  QWP_AUTHORIZATION_WEBSOCKET_PROTOCOL_PREFIX,
  QWP_V1_WEBSOCKET_PROTOCOL,
  qwpBrowserWebSocketProtocols,
} from "../../packages/client-core/src/_qwp/_core/durable-ack";
import {
  decodeUtf8,
  encodeUtf8,
  utf8Length,
} from "../../packages/client-core/src/_qwp/_core/bytes";
import { measureQwpIngressFrame } from "../../packages/client-core/src/_qwp/_core/ingress";
// Internal: the reconnecting transport's view of a frame, not exported.
import { decodeQwpEgressEnvelope } from "../../packages/client-core/src/_qwp/_core/egress";
import { readQwpVarintSmall } from "../../packages/client-core/src/_qwp/_core/varint-number";

function dataView(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** Writes `value` as UTF-8 after its length as a varint. */
function writeString(writer: QwpByteWriter, value: string): void {
  const bytes = new TextEncoder().encode(value);
  writeQwpVarint(writer, bytes.length);
  writer.writeBytes(bytes);
}

function writeU16String(writer: QwpByteWriter, value: string): void {
  const bytes = new TextEncoder().encode(value);
  writer.writeUint16(bytes.length).writeBytes(bytes);
}

describe("QWP browser-safe byte core", () => {
  it("round-trips little-endian scalars without Buffer", () => {
    const writer = new QwpByteWriter(1);
    writer
      .writeUint16(0x1234)
      .writeInt32(-7)
      .writeBigUint64(0xffffffffffffffffn)
      .writeFloat64(1.5);

    const reader = new QwpByteReader(writer.toUint8Array());
    expect(reader.readUint16()).toBe(0x1234);
    expect(reader.readInt32()).toBe(-7);
    expect(reader.readBigUint64()).toBe(0xffffffffffffffffn);
    expect(reader.readFloat64()).toBe(1.5);
    reader.expectEnd();
  });

  it("round-trips uint64 LEB128 values and rejects overflow", () => {
    for (const value of [0n, 127n, 128n, 300n, 1_000_000n, 2n ** 63n]) {
      const encoded = encodeQwpVarint(value);
      expect(encoded.length).toBe(qwpVarintSize(value));
      expect(decodeQwpVarint(encoded)).toEqual({
        value,
        offset: encoded.length,
      });
    }
    expect(() =>
      decodeQwpVarint(Uint8Array.from([0x80, 0x80, 0x80, 0x80, 0x80])),
    ).toThrow(/truncated/i);
    expect(() =>
      decodeQwpVarint(
        Uint8Array.from([
          0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x02,
        ]),
      ),
    ).toThrow(/uint64/i);
  });

  it("reads number-valued varints exactly like readQwpVarint", () => {
    // The decoder's counts and symbol IDs use readQwpVarintSmall, which skips
    // BigInt for encodings up to 7 bytes. It must accept, reject, and advance
    // exactly as readQwpVarint does; only the result type may differ.
    const outcome = (
      bytes: Uint8Array,
      read: (reader: QwpByteReader) => number | bigint,
    ) => {
      const reader = new QwpByteReader(bytes);
      try {
        return { value: BigInt(read(reader)), position: reader.position };
      } catch (error) {
        return { error: String(error), position: reader.position };
      }
    };
    const check = (bytes: Uint8Array) => {
      expect(outcome(bytes, readQwpVarintSmall)).toEqual(
        outcome(bytes, readQwpVarint),
      );
    };

    for (const value of [
      0n,
      127n,
      128n,
      2n ** 49n - 1n, // largest 7-byte value, still a number
      2n ** 49n, // first 8-byte value, bigint fallback
      2n ** 53n,
      2n ** 64n - 1n,
    ]) {
      const encoded = encodeQwpVarint(value);
      check(encoded);
      const expectedType = encoded.length <= 7 ? "number" : "bigint";
      expect(typeof readQwpVarintSmall(new QwpByteReader(encoded))).toBe(
        expectedType,
      );
    }
    // Zero-padded (non-canonical) encodings of 1, crossing the 7-byte limit.
    for (let length = 2; length <= 11; length++) {
      const bytes = new Uint8Array(length).fill(0x80);
      bytes[0] = 0x81;
      bytes[length - 1] = 0;
      check(bytes);
    }
    check(Uint8Array.from([0x80, 0x80])); // truncated
    check(new Uint8Array(11).fill(0xff)); // over 10 bytes
    // A 10th byte may only carry bit 63: 0x00 and 0x01 are accepted, while
    // 0x02..0x7f overflow uint64 and must fail with the uint64 error rather
    // than a caller's later range check.
    for (const last of [0x00, 0x01, 0x02, 0x03, 0x40, 0x7f]) {
      const bytes = new Uint8Array(10).fill(0x80);
      bytes[9] = last;
      check(bytes);
    }

    let seed = 0x5eed;
    const random = () => {
      seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
      return seed >>> 24;
    };
    for (let run = 0; run < 5000; run++) {
      const bytes = new Uint8Array(1 + (random() % 12));
      for (let index = 0; index < bytes.length; index++) {
        bytes[index] = random();
      }
      check(bytes);
    }
  });

  it("reads 8-10 byte varints as numbers up to the safe integer limit", () => {
    // readQwpVarintNumber returns 7-byte encodings straight from
    // readQwpVarintSmall; longer ones arrive as a bigint and must still come
    // back as a number, or fail the safe-integer check.
    const read = (bytes: Uint8Array) => {
      const reader = new QwpByteReader(bytes);
      const value = readQwpVarintNumber(reader, "test count");
      return { value, position: reader.position };
    };
    for (let length = 8; length <= 10; length++) {
      const bytes = new Uint8Array(length).fill(0x80);
      bytes[0] = 0x81;
      bytes[length - 1] = 0;
      expect(read(bytes)).toEqual({ value: 1, position: length });
    }
    const maxSafe = encodeQwpVarint(Number.MAX_SAFE_INTEGER);
    expect(maxSafe.length).toBe(8);
    expect(read(maxSafe)).toEqual({
      value: Number.MAX_SAFE_INTEGER,
      position: 8,
    });
    for (const value of [2n ** 53n, 2n ** 64n - 1n]) {
      expect(() => read(encodeQwpVarint(value))).toThrow(
        new QwpProtocolError(
          "test count exceeds JavaScript's safe integer range",
        ),
      );
    }
  });

  it("measures UTF-8 byte length identically to encoding it", () => {
    // utf8Length feeds frame sizing, so it must count exactly what encodeUtf8()
    // writes -- including the 3-byte replacement for an unpaired surrogate --
    // rather than diverge and mis-size a VARCHAR column.
    for (const value of [
      "",
      "order_12345",
      "héllo",
      "€uro",
      "smile 😀 mix",
      "\uD800", // lone high surrogate
      "\uDC00", // lone low surrogate
      "a\uD800b", // high surrogate not followed by a low one
      "😀", // a valid surrogate pair
    ]) {
      expect(utf8Length(value)).toBe(encodeUtf8(value).length);
    }
  });

  it("preserves a leading U+FEFF in each length-delimited string", () => {
    const withLeadingCharacter = "\uFEFFalpha";
    expect(decodeUtf8(encodeUtf8(withLeadingCharacter))).toBe(
      withLeadingCharacter,
    );
    expect(decodeUtf8(encodeUtf8("alpha"))).toBe("alpha");
  });
});

describe("QWP browser durable-ACK negotiation", () => {
  it("adds the capability token without mutating or duplicating protocols", () => {
    expect(addQwpDurableAckWebSocketProtocol(undefined)).toBe(
      QWP_DURABLE_ACK_WEBSOCKET_PROTOCOL,
    );
    expect(addQwpDurableAckWebSocketProtocol("application.v1")).toEqual([
      "application.v1",
      QWP_DURABLE_ACK_WEBSOCKET_PROTOCOL,
    ]);
    const protocols = ["application.v1"];
    expect(addQwpDurableAckWebSocketProtocol(protocols)).toEqual([
      "application.v1",
      QWP_DURABLE_ACK_WEBSOCKET_PROTOCOL,
    ]);
    expect(protocols).toEqual(["application.v1"]);
    expect(
      addQwpDurableAckWebSocketProtocol([
        "application.v1",
        QWP_DURABLE_ACK_WEBSOCKET_PROTOCOL,
      ]),
    ).toEqual(["application.v1", QWP_DURABLE_ACK_WEBSOCKET_PROTOCOL]);
  });

  it("keeps the offer unchanged when no credential is offered", () => {
    // A browser fails a handshake whose response selects none of its offers,
    // so adding questdb.qwp.v1 here would break every server that predates it.
    expect(qwpBrowserWebSocketProtocols(undefined, false)).toBeUndefined();
    expect(qwpBrowserWebSocketProtocols("application.v1", false)).toBe(
      "application.v1",
    );
    const protocols = ["application.v1"];
    const offer = qwpBrowserWebSocketProtocols(protocols, false);
    expect(offer).toEqual(["application.v1"]);
    expect(offer).not.toBe(protocols);
    expect(qwpBrowserWebSocketProtocols(undefined, true)).toBe(
      QWP_DURABLE_ACK_WEBSOCKET_PROTOCOL,
    );
  });

  it("pairs a credential with exactly one dialect the server selects", () => {
    const credential = `${QWP_AUTHORIZATION_WEBSOCKET_PROTOCOL_PREFIX}QmVhcmVyIHQ`;
    expect(qwpBrowserWebSocketProtocols(undefined, false, credential)).toEqual([
      QWP_V1_WEBSOCKET_PROTOCOL,
      credential,
    ]);
    // Ingress selects durable ACK in preference, and the credential gate
    // accepts it as the dialect, so it replaces questdb.qwp.v1.
    expect(qwpBrowserWebSocketProtocols(undefined, true, credential)).toEqual([
      QWP_DURABLE_ACK_WEBSOCKET_PROTOCOL,
      credential,
    ]);
    const protocols = ["application.v1", QWP_V1_WEBSOCKET_PROTOCOL];
    expect(qwpBrowserWebSocketProtocols(protocols, false, credential)).toEqual([
      "application.v1",
      QWP_V1_WEBSOCKET_PROTOCOL,
      credential,
    ]);
    expect(protocols).toEqual(["application.v1", QWP_V1_WEBSOCKET_PROTOCOL]);
    expect(
      qwpBrowserWebSocketProtocols("application.v1", false, credential),
    ).toEqual(["application.v1", QWP_V1_WEBSOCKET_PROTOCOL, credential]);
  });

  it("recognizes credential subprotocols by their prefix alone", () => {
    expect(
      isQwpAuthorizationWebSocketProtocol(
        `${QWP_AUTHORIZATION_WEBSOCKET_PROTOCOL_PREFIX}QmVhcmVyIHQ`,
      ),
    ).toBe(true);
    expect(
      isQwpAuthorizationWebSocketProtocol(
        QWP_AUTHORIZATION_WEBSOCKET_PROTOCOL_PREFIX,
      ),
    ).toBe(true);
    for (const protocol of [
      undefined,
      "",
      QWP_V1_WEBSOCKET_PROTOCOL,
      QWP_DURABLE_ACK_WEBSOCKET_PROTOCOL,
      "questdb.qwp.authorization",
      "x-questdb.qwp.authorization.QmVhcmVyIHQ",
    ]) {
      expect(isQwpAuthorizationWebSocketProtocol(protocol), protocol).toBe(
        false,
      );
    }
  });

  it("encodes a side-effect-free table-less durable progress poll", () => {
    expect(decodeQwpFrame(encodeQwpDurableAckPollFrame())).toMatchObject({
      flags: QWP_FLAG_DURABLE_ACK_POLL,
      tableCount: 0,
      payloadLength: 0,
      payload: new Uint8Array(),
    });
  });

  it("decodes the browser ingress SERVER_INFO batch cap and capabilities", () => {
    const serverInfo = (capabilities: number): Uint8Array =>
      new QwpByteWriter()
        .writeUint8(QWP_STATUS.SERVER_INFO)
        .writeUint32(1_048_576)
        .writeUint8(capabilities)
        .toUint8Array();

    expect(
      decodeQwpIngressServerInfo(
        serverInfo(QWP_INGRESS_SERVER_INFO_CAPABILITY.DURABLE_ACK),
      ),
    ).toEqual({ maxBatchSizeBytes: 1_048_576, durableAckEnabled: true });
    // The bit is the browser's only durable-ACK verdict, so an unset one has
    // to read as a definite "off" rather than as absent.
    expect(decodeQwpIngressServerInfo(serverInfo(0))).toEqual({
      maxBatchSizeBytes: 1_048_576,
      durableAckEnabled: false,
    });
    // Unknown capability bits must not disturb the one we understand.
    expect(
      decodeQwpIngressServerInfo(
        serverInfo(QWP_INGRESS_SERVER_INFO_CAPABILITY.DURABLE_ACK | 0x80),
      )?.durableAckEnabled,
    ).toBe(true);

    expect(
      decodeQwpIngressServerInfo(Uint8Array.from([QWP_STATUS.OK])),
    ).toBeUndefined();
  });

  it("rejects a SERVER_INFO frame from before the capability byte", () => {
    // Reading a five-byte frame as "durable ACK off" would turn a version skew
    // into a wrong answer on the one field nothing else can re-derive.
    const legacy = new QwpByteWriter()
      .writeUint8(QWP_STATUS.SERVER_INFO)
      .writeUint32(1_048_576)
      .toUint8Array();
    expect(() => decodeQwpIngressServerInfo(legacy)).toThrow(
      /invalid QWP ingress SERVER_INFO length/,
    );
  });
});

describe("QWP egress compression negotiation", () => {
  it("builds raw and Zstd upgrade preferences", () => {
    expect(encodeQwpAcceptEncoding("raw", 1)).toBeUndefined();
    expect(encodeQwpAcceptEncoding("zstd", 1)).toBe("zstd;level=1,raw");
    expect(encodeQwpAcceptEncoding("auto", 22)).toBe("zstd;level=22,raw");
  });

  it.each([0, 23, 1.5, Number.NaN])(
    "rejects invalid Zstd tuning level %s",
    (level) => {
      expect(() => encodeQwpAcceptEncoding("zstd", level)).toThrow(
        /between 1 and 22/,
      );
    },
  );

  it("parses the effective server codec and level", () => {
    expect(decodeQwpContentEncoding(undefined)).toEqual({
      codec: "raw",
      level: 0,
    });
    expect(decodeQwpContentEncoding(" identity ")).toEqual({
      codec: "raw",
      level: 0,
    });
    expect(decodeQwpContentEncoding("ZSTD; level = 7")).toEqual({
      codec: "zstd",
      level: 7,
    });
    expect(decodeQwpContentEncoding("zstd;level=bogus")).toEqual({
      codec: "unknown",
      level: 0,
      contentEncoding: "zstd;level=bogus",
    });
    expect(decodeQwpContentEncoding("br")).toEqual({
      codec: "unknown",
      level: 0,
      contentEncoding: "br",
    });
  });
});

describe("QWP frame envelope", () => {
  it("writes and validates the common 12-byte header", () => {
    const encoded = encodeQwpFrame(Uint8Array.from([1, 2, 3]), 4, 2);
    const view = dataView(encoded);
    expect(view.getUint32(0, true)).toBe(QWP_MAGIC);
    expect(encoded.length).toBe(QWP_HEADER_SIZE + 3);
    expect(decodeQwpFrame(encoded)).toMatchObject({
      version: 1,
      flags: 4,
      tableCount: 2,
      payloadLength: 3,
    });
  });

  it("rejects bad magic and payload length mismatches", () => {
    const badMagic = encodeQwpFrame(new Uint8Array());
    badMagic[0] = 0;
    expect(() => decodeQwpFrame(badMagic)).toThrow(/magic/i);

    const badLength = encodeQwpFrame(Uint8Array.of(1));
    dataView(badLength).setUint32(8, 2, true);
    expect(() => decodeQwpFrame(badLength)).toThrow(/length mismatch/i);
  });

  it("keeps decodeQwpFrame safe to pass straight to map", () => {
    // map() and Array.from() hand their callback the index as a second
    // argument. Read as the highest version to accept, index 0 would reject the
    // first frame, valid as it is.
    const frames = [1, 2, 3].map((length) =>
      encodeQwpFrame(new Uint8Array(length)),
    );
    const decoded = frames.map((_, index) =>
      expect.objectContaining({ version: 1, payloadLength: index + 1 }),
    );
    expect(frames.map(decodeQwpFrame)).toEqual(decoded);
    expect(Array.from(frames, decodeQwpFrame)).toEqual(decoded);
  });

  it("rejects header scalars that cannot be represented on the wire", () => {
    for (const flags of [-255, 1.5, Number.NaN, 256]) {
      expect(() => encodeQwpFrame(new Uint8Array(), flags)).toThrow(
        /QWP flags must be an integer from 0 through 255/,
      );
    }
    for (const tableCount of [-1, 1.5, Number.NaN, 65_536]) {
      expect(() => encodeQwpFrame(new Uint8Array(), 0, tableCount)).toThrow(
        /QWP table count must be an integer from 0 through 65535/,
      );
    }
    expect(() =>
      writeQwpFrameHeader(new QwpByteWriter(), {
        version: Number.NaN,
        flags: 0,
        tableCount: 0,
        payloadLength: 0,
      }),
    ).toThrow(/QWP version must be an integer/);
    expect(() =>
      writeQwpFrameHeader(new QwpByteWriter(), {
        flags: 0,
        tableCount: 0,
        payloadLength: 2 ** 32,
      }),
    ).toThrow(/QWP payload length must be an integer/);
  });
});

describe("QWP ingress codec", () => {
  it("applies Java-compatible table and column identifier rules", () => {
    for (const name of [
      "",
      " leading",
      "trailing ",
      ".hidden",
      "trailing.",
      "double..dot",
      "bad/name",
      "bad\nname",
      "bad\ufeffname",
    ]) {
      expect(() => new QwpTableBuffer(name)).toThrow(
        /table name (cannot be empty|contains illegal characters)/,
      );
    }
    for (const name of [
      "bad.column",
      "bad-column",
      "bad/name",
      "bad\tname",
      "bad\u007fname",
    ]) {
      const table = new QwpTableBuffer("valid table.csv");
      expect(() => table.getOrCreateColumn(name, QWP_COLUMN_TYPE.LONG)).toThrow(
        /column name contains illegal characters/,
      );
    }

    const atByteLimit = `${"é".repeat(63)}a`;
    const overByteLimit = "é".repeat(64);
    expect(() => new QwpTableBuffer(atByteLimit)).not.toThrow();
    expect(() => new QwpTableBuffer(overByteLimit)).toThrow(
      /table name too long.*maxLength=127/,
    );
    const unicode = new QwpTableBuffer("t");
    expect(() =>
      unicode.getOrCreateColumn(atByteLimit, QWP_COLUMN_TYPE.LONG),
    ).not.toThrow();
    expect(() =>
      unicode.getOrCreateColumn(overByteLimit, QWP_COLUMN_TYPE.LONG),
    ).toThrow(/column name too long.*maxLength=127/);

    expect(() => new QwpTableBuffer("😀", 4)).not.toThrow();
    expect(() => new QwpTableBuffer("😀", 3)).toThrow(
      /table name too long.*maxLength=3/,
    );
  });

  it("tracks columns case-insensitively and preserves first spelling", () => {
    const table = new QwpTableBuffer("events");
    const first = table.getOrCreateColumn("Value", QWP_COLUMN_TYPE.LONG)!;
    first.values.push(1n);
    expect(table.getOrCreateColumn("VALUE", QWP_COLUMN_TYPE.LONG)).toBeNull();
    table.nextRow();

    const second = table.getOrCreateColumn("value", QWP_COLUMN_TYPE.LONG)!;
    expect(second).toBe(first);
    second.values.push(2n);
    table.nextRow();

    expect(table.columns).toHaveLength(1);
    expect(table.columns[0]).toMatchObject({
      name: "Value",
      values: [1n, 2n],
      nulls: [false, false],
    });
    expect(() =>
      table.getOrCreateColumn("vAlUe", QWP_COLUMN_TYPE.DOUBLE),
    ).toThrow(/column type mismatch/);
  });

  it("removes columns introduced by an aborted row", () => {
    const table = new QwpTableBuffer("events");
    table.getOrCreateColumn("kept", QWP_COLUMN_TYPE.LONG)!.values.push(1n);
    table.nextRow();

    table.getOrCreateColumn("kept", QWP_COLUMN_TYPE.LONG)!.values.push(2n);
    table
      .getOrCreateColumn("discarded", QWP_COLUMN_TYPE.VARCHAR)!
      .values.push("not committed");
    table.rollbackRow();

    expect(table.rowCount).toBe(1);
    expect(table.columns.map((column) => column.name)).toEqual(["kept"]);
    expect(table.columns[0]).toMatchObject({
      size: 1,
      nulls: [false],
      values: [1n],
    });
    expect(() => encodeQwpIngressFrame([table])).not.toThrow();
  });

  it("keeps completed values when a row is aborted before it appends one", () => {
    // getOrCreateColumn() reserves the current cell as non-null before the
    // caller appends anything. A metadata setter that throws in between leaves
    // a reserved marker with no value behind it, and rollback used to pop one
    // value per reserved marker -- deleting the *previous* completed row's
    // value, which the encoder then rejected as a count mismatch.
    for (const abort of [
      (table: QwpTableBuffer, column: QwpColumnBuffer) =>
        table.setGeohashPrecision(column, 6),
      (table: QwpTableBuffer, column: QwpColumnBuffer) =>
        table.setGeohashPrecision(column, 0),
    ]) {
      const table = new QwpTableBuffer("events");
      const first = table.getOrCreateColumn("where", QWP_COLUMN_TYPE.GEOHASH)!;
      table.setGeohashPrecision(first, 5);
      first.values.push(31n);
      table.nextRow();

      const second = table.getOrCreateColumn("where", QWP_COLUMN_TYPE.GEOHASH)!;
      expect(() => abort(table, second)).toThrow(/geohash precision/);
      table.rollbackRow();

      expect(table.rowCount).toBe(1);
      expect(table.columns[0]).toMatchObject({
        size: 1,
        nulls: [false],
        values: [31n],
        geohashPrecision: 5,
      });
      expect(() => encodeQwpIngressFrame([table])).not.toThrow();
    }
  });

  it("drops only the aborted row's value when it was already appended", () => {
    const table = new QwpTableBuffer("events");
    table.getOrCreateColumn("value", QWP_COLUMN_TYPE.LONG)!.values.push(1n);
    table.getOrCreateColumn("sparse", QWP_COLUMN_TYPE.LONG)!.values.push(7n);
    table.nextRow();
    // Row 2 leaves `sparse` null, so its value list stays shorter than its
    // null bitmap -- the case a watermark has to survive.
    table.getOrCreateColumn("value", QWP_COLUMN_TYPE.LONG)!.values.push(2n);
    table.nextRow();

    table.getOrCreateColumn("value", QWP_COLUMN_TYPE.LONG)!.values.push(3n);
    table.getOrCreateColumn("sparse", QWP_COLUMN_TYPE.LONG)!.values.push(8n);
    table.rollbackRow();

    expect(table.rowCount).toBe(2);
    expect(table.columns.map((column) => column.values)).toEqual([
      [1n, 2n],
      [7n],
    ]);
    expect(table.columns.map((column) => column.nulls)).toEqual([
      [false, false],
      [false, true],
    ]);
    expect(() => encodeQwpIngressFrame([table])).not.toThrow();
  });

  it("rejects an array cell whose values do not fill its dimensions", () => {
    // The cell is sized and written from values.length while the peer reads the
    // product of the dimension header, so a mismatch encodes a frame whose
    // payload length is self-consistent and whose array column still runs the
    // reader off the end of the cell. The compiled writers and flattenQwpArray()
    // guarantee the pair agrees; a QwpArrayValue pushed straight onto a column
    // buffer -- the documented low-level path -- did not.
    const table = new QwpTableBuffer("events");
    table
      .getOrCreateColumn("samples", QWP_COLUMN_TYPE.DOUBLE_ARRAY)!
      .values.push({ dimensions: [2, 2], values: [1, 2, 3] });
    table.nextRow();
    expect(() => encodeQwpIngressFrame([table])).toThrow(
      /array shape 2x2 needs 4 value\(s\), received 3/,
    );

    const consistent = new QwpTableBuffer("events");
    consistent
      .getOrCreateColumn("samples", QWP_COLUMN_TYPE.DOUBLE_ARRAY)!
      .values.push({ dimensions: [2, 2], values: [1, 2, 3, 4] });
    consistent.nextRow();
    expect(() => encodeQwpIngressFrame([consistent])).not.toThrow();
  });

  it("rejects a fixed-width cell its column cannot represent", () => {
    // Every primitive the encoder writes through wraps silently, so an
    // out-of-range value used to reach QuestDB as a different, valid-looking
    // number in a frame whose payload length was perfectly self-consistent --
    // no error on either side. BYTE 300 arrived as 44 and DECIMAL64 2^63 as
    // its own negation. The high-level setters all reject these; a value
    // pushed straight onto a column buffer -- the documented low-level path --
    // did not.
    const cell = (
      type: QwpColumnType,
      value: unknown,
      prepare?: (table: QwpTableBuffer, column: QwpColumnBuffer) => void,
    ) => {
      const table = new QwpTableBuffer("events");
      const column = table.getOrCreateColumn("c", type)!;
      prepare?.(table, column);
      column.values.push(value);
      table.nextRow();
      return () => encodeQwpIngressFrame([table]);
    };

    expect(cell(QWP_COLUMN_TYPE.BOOLEAN, "false")).toThrow(
      /QWP BOOLEAN column 'c' accepts only booleans/,
    );
    expect(cell(QWP_COLUMN_TYPE.BOOLEAN, false)).not.toThrow();
    expect(cell(QWP_COLUMN_TYPE.BOOLEAN, true)).not.toThrow();
    expect(cell(QWP_COLUMN_TYPE.FLOAT, "1.25")).toThrow(
      /QWP FLOAT column 'c' accepts only numbers/,
    );
    expect(cell(QWP_COLUMN_TYPE.DOUBLE, "12.5")).toThrow(
      /QWP DOUBLE column 'c' accepts only numbers/,
    );
    expect(cell(QWP_COLUMN_TYPE.BYTE, 300)).toThrow(
      /QWP BYTE column 'c' value 300 must be an integer between -128 and 127/,
    );
    expect(cell(QWP_COLUMN_TYPE.BYTE, "7")).toThrow(
      /QWP BYTE column 'c' accepts only numbers/,
    );
    expect(cell(QWP_COLUMN_TYPE.SHORT, "7")).toThrow(
      /QWP SHORT column 'c' accepts only numbers/,
    );
    expect(cell(QWP_COLUMN_TYPE.INT, "7")).toThrow(
      /QWP INT column 'c' accepts only numbers/,
    );
    expect(cell(QWP_COLUMN_TYPE.IPV4, "7")).toThrow(
      /QWP IPV4 column 'c' accepts only numbers/,
    );
    expect(cell(QWP_COLUMN_TYPE.SHORT, 70000)).toThrow(/QWP SHORT column 'c'/);
    expect(cell(QWP_COLUMN_TYPE.INT, 2 ** 31)).toThrow(/QWP INT column 'c'/);
    expect(cell(QWP_COLUMN_TYPE.IPV4, 0x100000001)).toThrow(
      /QWP IPV4 column 'c'/,
    );
    expect(cell(QWP_COLUMN_TYPE.LONG, 2n ** 64n + 7n)).toThrow(
      /QWP LONG column 'c' value 18446744073709551623 does not fit a signed 64-bit integer/,
    );
    expect(cell(QWP_COLUMN_TYPE.LONG, true)).toThrow(
      /QWP LONG column 'c' accepts only safe integer numbers or bigints/,
    );
    expect(cell(QWP_COLUMN_TYPE.LONG, "7")).toThrow(
      /QWP LONG column 'c' accepts only safe integer numbers or bigints/,
    );
    expect(cell(QWP_COLUMN_TYPE.LONG, Number.MAX_SAFE_INTEGER + 1)).toThrow(
      /QWP LONG column 'c' accepts only safe integer numbers or bigints/,
    );
    expect(cell(QWP_COLUMN_TYPE.LONG, 7)).not.toThrow();
    expect(cell(QWP_COLUMN_TYPE.LONG, 7n)).not.toThrow();
    expect(cell(QWP_COLUMN_TYPE.TIMESTAMP, 2n ** 63n)).toThrow(
      /QWP TIMESTAMP column 'c'/,
    );

    expect(
      cell(QWP_COLUMN_TYPE.DOUBLE_ARRAY, {
        dimensions: [1],
        values: ["1.25"],
      }),
    ).toThrow(/QWP DOUBLE_ARRAY column 'c' accepts only numbers/);
    expect(
      cell(QWP_COLUMN_TYPE.DOUBLE_ARRAY, {
        dimensions: [1],
        values: [9_007_199_254_740_993n],
      }),
    ).toThrow(/QWP DOUBLE_ARRAY column 'c' accepts only numbers/);
    expect(
      cell(QWP_COLUMN_TYPE.LONG_ARRAY, {
        dimensions: [1],
        values: [true],
      }),
    ).toThrow(
      /QWP LONG_ARRAY column 'c' accepts only safe integer numbers or bigints/,
    );
    expect(
      cell(QWP_COLUMN_TYPE.LONG_ARRAY, {
        dimensions: [1],
        values: [Number.MAX_SAFE_INTEGER + 1],
      }),
    ).toThrow(
      /QWP LONG_ARRAY column 'c' accepts only safe integer numbers or bigints/,
    );
    expect(
      cell(QWP_COLUMN_TYPE.LONG_ARRAY, {
        dimensions: [1],
        values: [2n ** 63n],
      }),
    ).toThrow(
      /QWP LONG_ARRAY column 'c' value 9223372036854775808 does not fit a signed 64-bit integer/,
    );
    expect(
      cell(QWP_COLUMN_TYPE.LONG_ARRAY, {
        dimensions: [2],
        values: [7, 7n],
      }),
    ).not.toThrow();
    expect(
      cell(QWP_COLUMN_TYPE.DECIMAL64, 2n ** 63n, (table, column) =>
        table.setDecimalScale(column, 0),
      ),
    ).toThrow(
      /QWP DECIMAL column 'c' unscaled value 9223372036854775808 does not fit a signed 64-bit integer/,
    );
    expect(
      cell(QWP_COLUMN_TYPE.DECIMAL128, 2n ** 127n, (table, column) =>
        table.setDecimalScale(column, 0),
      ),
    ).toThrow(/does not fit a signed 128-bit integer/);

    // A negative or over-precision geohash used to spill into the stray high
    // bits of the last byte, encoding differently than the bind encoder does
    // for the same input.
    const geohash = (value: bigint) =>
      cell(QWP_COLUMN_TYPE.GEOHASH, value, (table, column) =>
        table.setGeohashPrecision(column, 5),
      );
    expect(geohash(-1n)).toThrow(
      /QWP GEOHASH column 'c' value -1 must be between 0 and 31 for 5 bits/,
    );
    expect(geohash(0x20n)).toThrow(/must be between 0 and 31 for 5 bits/);
    expect(geohash(0x1fn)).not.toThrow();
    expect(
      cell(QWP_COLUMN_TYPE.GEOHASH, 0n, (_table, column) => {
        column.geohashPrecision = 61;
      }),
    ).toThrow(/invalid geohash precision 61; expected 1 through 60/);
    expect(
      cell(QWP_COLUMN_TYPE.DECIMAL64, 0n, (_table, column) => {
        column.decimalScale = 19;
      }),
    ).toThrow(/invalid decimal scale 19; expected 0 through 18/);

    // In-range values still encode, and to the same bytes as before.
    expect(cell(QWP_COLUMN_TYPE.BYTE, 127)).not.toThrow();
    expect(cell(QWP_COLUMN_TYPE.IPV4, -0x80000000)).not.toThrow();
    expect(cell(QWP_COLUMN_TYPE.LONG, 2n ** 63n - 1n)).not.toThrow();
    expect(cell(QWP_COLUMN_TYPE.FLOAT, 1.25)).not.toThrow();
    expect(cell(QWP_COLUMN_TYPE.DOUBLE, 12.5)).not.toThrow();
  });

  it("encodes genuine cross-realm binary and fixed-width values", () => {
    const encode = (values: readonly unknown[]) => {
      const table = new QwpTableBuffer("events");
      for (const [name, type, value] of [
        ["payload", QWP_COLUMN_TYPE.BINARY, values[0]],
        ["id", QWP_COLUMN_TYPE.UUID, values[1]],
        ["hash", QWP_COLUMN_TYPE.LONG256, values[2]],
      ] as const) {
        table.getOrCreateColumn(name, type)!.values.push(value);
      }
      table.nextRow();
      return encodeQwpIngressFrame([table]);
    };

    const local = [
      Uint8Array.of(1, 2, 3),
      Uint8Array.from({ length: 16 }, (_, index) => index),
      Uint8Array.from({ length: 32 }, (_, index) => index + 16),
    ];
    const foreign = runInNewContext(
      "[Uint8Array.of(1, 2, 3), Uint8Array.from({length: 16}, (_, i) => i), Uint8Array.from({length: 32}, (_, i) => i + 16)]",
    ) as Uint8Array[];
    for (const value of foreign) {
      expect(value).not.toBeInstanceOf(Uint8Array);
    }
    expect(encode(foreign)).toEqual(encode(local));

    const spoofed = new Uint8ClampedArray([1, 2, 3]);
    Object.defineProperty(spoofed, Symbol.toStringTag, { value: "Uint8Array" });
    expect(() => encode([spoofed, local[1], local[2]])).toThrow(
      /must be Uint8Array values/,
    );
  });

  it("slices compacted table rows without losing null positions", () => {
    const table = new QwpTableBuffer("events");
    table.getOrCreateColumn("value", QWP_COLUMN_TYPE.LONG)!.values.push(10n);
    table.nextRow();
    table.nextRow();
    table.getOrCreateColumn("value", QWP_COLUMN_TYPE.LONG)!.values.push(30n);
    table.nextRow();

    const sliced = table.sliceRows(1, 3);
    expect(sliced.rowCount).toBe(2);
    expect(sliced.columns[0]).toMatchObject({
      name: "value",
      values: [30n],
      nulls: [true, false],
      size: 2,
    });
    expect(() => encodeQwpIngressFrame([sliced])).not.toThrow();
    expect(() => table.sliceRows(-1, 2)).toThrow(/invalid.*row range/i);
  });

  it("slices a null-free column without walking the rows before it", () => {
    // `values` holds non-null entries only, so a row index becomes a value
    // index by counting the nulls before it. Doing that by scanning from row
    // zero costs O(start) per column on every slice, which makes any caller
    // that walks a table in ascending slices -- the UDP datagram splitter, the
    // ingress batch-cap bisector -- quadratic in the row count. A column with
    // no nulls needs no scan at all, and that is the common case.
    const table = new QwpTableBuffer("events");
    const rows = 5_000;
    for (let row = 0; row < rows; row++) {
      table.getOrCreateColumn("value", QWP_COLUMN_TYPE.LONG)!.values.push(1n);
      table.nextRow();
    }
    const column = table.columns[0];
    let indexReads = 0;
    column.nulls = new Proxy(column.nulls, {
      get(target, key, receiver) {
        if (typeof key === "string" && /^\d+$/.test(key)) indexReads++;
        return Reflect.get(target, key, receiver);
      },
    });

    const sliced = table.sliceRows(rows - 10, rows);

    expect(sliced.rowCount).toBe(10);
    expect(sliced.columns[0].values).toHaveLength(10);
    // Scanning would touch every row before the slice; the shortcut touches
    // none of them.
    expect(indexReads).toBeLessThan(rows / 10);
  });

  it("slices a sparse column incrementally across an ascending walk", () => {
    // A column with nulls cannot use the dense shortcut, so its value offset
    // was recounted from row zero on every slice -- O(start) per call, and
    // O(rows^2) across a bisector that walks the table in ascending slices. The
    // offset is now memoized and advanced only over newly covered rows, so each
    // null flag is read a bounded number of times over the whole walk.
    const table = new QwpTableBuffer("events");
    const rows = 4_000;
    for (let row = 0; row < rows; row++) {
      const column = table.getOrCreateColumn("value", QWP_COLUMN_TYPE.LONG)!;
      if (row % 3 === 0) column.nulls[row] = true;
      else column.values.push(BigInt(row));
      table.nextRow();
    }
    const column = table.columns[0];
    let indexReads = 0;
    column.nulls = new Proxy(column.nulls, {
      get(target, key, receiver) {
        if (typeof key === "string" && /^\d+$/.test(key)) indexReads++;
        return Reflect.get(target, key, receiver);
      },
    });

    const step = 50;
    for (let start = 0; start < rows; start += step) {
      table.sliceRows(start, Math.min(rows, start + step));
    }

    // Amortized O(1) reads per row (advance the offset, count the slice, copy
    // the bitmap), so the walk is linear. The from-zero rescan was ~rows^2/step
    // -- about 160k reads here -- so this bound only holds with the memo.
    expect(indexReads).toBeLessThan(rows * 4);
  });

  it("slices identically whether or not the offset memo is warm", () => {
    // The memo must never change what a slice returns: an ascending walk warms
    // it, a later out-of-order slice falls back to a from-zero recount, and
    // both must match a fresh table's slice byte for byte.
    const build = () => {
      const table = new QwpTableBuffer("events");
      for (let row = 0; row < 40; row++) {
        const column = table.getOrCreateColumn("v", QWP_COLUMN_TYPE.LONG)!;
        if (row % 4 === 0) column.nulls[row] = true;
        else column.values.push(BigInt(row));
        table.nextRow();
      }
      return table;
    };
    const warmed = build();
    for (let start = 0; start < 40; start += 10)
      warmed.sliceRows(start, start + 10);

    for (const [start, end] of [
      [12, 27],
      [0, 40],
      [5, 6],
      [30, 40],
    ] as const) {
      const fromWarm = warmed.sliceRows(start, end).columns[0];
      const fromFresh = build().sliceRows(start, end).columns[0];
      expect(fromWarm.values).toEqual(fromFresh.values);
      expect(fromWarm.nulls).toEqual(fromFresh.nulls);
    }
  });

  it("encodes a compacted LONG column with an LSB-first null bitmap", () => {
    const table = new QwpTableBuffer("t");
    table.getOrCreateColumn("a", QWP_COLUMN_TYPE.LONG)!.values.push(1n);
    table.nextRow();
    table.nextRow();

    const frame = decodeQwpFrame(
      encodeQwpIngressFrame([table], { gorilla: false }),
    );
    const reader = new QwpByteReader(frame.payload);
    expect(readQwpVarint(reader)).toBe(1n);
    expect(reader.readUtf8(1)).toBe("t");
    expect(readQwpVarint(reader)).toBe(2n);
    expect(readQwpVarint(reader)).toBe(1n);
    expect(readQwpVarint(reader)).toBe(1n);
    expect(reader.readUtf8(1)).toBe("a");
    expect(reader.readUint8()).toBe(QWP_COLUMN_TYPE.LONG);
    expect(reader.readUint8()).toBe(1);
    expect(reader.readUint8()).toBe(0b00000010);
    expect(reader.readBigInt64()).toBe(1n);
    reader.expectEnd();
  });

  it("sets the Gorilla flag and emits the donor-compatible timestamp prefix", () => {
    const table = new QwpTableBuffer("events");
    const timestamps = [1000n, 2000n, 3000n, 4000n];
    for (const timestamp of timestamps) {
      table
        .getOrCreateColumn("ts", QWP_COLUMN_TYPE.TIMESTAMP)!
        .values.push(timestamp);
      table.nextRow();
    }
    const encoded = encodeQwpIngressFrame([table]);
    expect(encoded[5] & QWP_FLAG_GORILLA).toBe(QWP_FLAG_GORILLA);
    expect(qwpGorillaSize(timestamps)).toBe(17);
    const gorilla = encodeQwpGorilla(timestamps);
    expect(dataView(gorilla).getBigInt64(0, true)).toBe(1000n);
    expect(dataView(gorilla).getBigInt64(8, true)).toBe(2000n);
    expect(gorilla[16]).toBe(0);
  });

  it("rejects Gorilla timestamps outside the signed int64 wire range", () => {
    const minimum = -(1n << 63n);
    const maximum = (1n << 63n) - 1n;
    const boundary = encodeQwpGorilla([minimum, maximum]);
    expect(qwpGorillaSize([minimum, maximum])).toBe(16);
    expect(dataView(boundary).getBigInt64(0, true)).toBe(minimum);
    expect(dataView(boundary).getBigInt64(8, true)).toBe(maximum);

    const invalidCases: Array<{
      timestamps: bigint[];
      invalidIndex: number;
    }> = [
      { timestamps: [minimum - 1n], invalidIndex: 0 },
      { timestamps: [maximum + 1n], invalidIndex: 0 },
      { timestamps: [2n ** 64n + 7n], invalidIndex: 0 },
      { timestamps: [0n, maximum + 1n], invalidIndex: 1 },
      { timestamps: [0n, 0n, minimum - 1n], invalidIndex: 2 },
      // The third timestamp makes Gorilla unavailable. Validation must still
      // reach the later out-of-int64 value instead of returning -1 early.
      {
        timestamps: [0n, 0n, 2147483648n, maximum + 1n],
        invalidIndex: 3,
      },
    ];
    for (const { timestamps, invalidIndex } of invalidCases) {
      const expected = new RegExp(
        `timestamp at index ${invalidIndex}.*signed int64`,
        "i",
      );
      expect(() => qwpGorillaSize(timestamps)).toThrow(expected);
      expect(() => encodeQwpGorilla(timestamps)).toThrow(expected);
    }
  });

  it("assigns string symbols stable global IDs and emits only new deltas", () => {
    const dictionary = new QwpSymbolDictionary();
    const first = new QwpTableBuffer("trades");
    for (const symbol of ["ETH-USD", "BTC-USD"]) {
      first
        .getOrCreateColumn("symbol", QWP_COLUMN_TYPE.SYMBOL)!
        .values.push(symbol);
      first.nextRow();
    }
    const firstFrame = encodeQwpIngressFrame([first], {
      dictionary,
      confirmedMaxSymbolId: -1,
    });
    expect(decodeQwpIngressSymbolDictionaryDelta(firstFrame)).toEqual({
      startId: 0,
      entries: ["ETH-USD", "BTC-USD"],
    });

    const second = new QwpTableBuffer("trades");
    for (const symbol of ["BTC-USD", "SOL-USD"]) {
      second
        .getOrCreateColumn("symbol", QWP_COLUMN_TYPE.SYMBOL)!
        .values.push(symbol);
      second.nextRow();
    }
    const secondFrame = encodeQwpIngressFrame([second], {
      dictionary,
      confirmedMaxSymbolId: 1,
    });
    expect(decodeQwpIngressSymbolDictionaryDelta(secondFrame)).toEqual({
      startId: 2,
      entries: ["SOL-USD"],
    });
    expect(dictionary.entriesFrom(0)).toEqual([
      "ETH-USD",
      "BTC-USD",
      "SOL-USD",
    ]);
  });

  it("encodes a measured frame from its plan exactly as a fresh encode", () => {
    const table = (): QwpTableBuffer => {
      const result = new QwpTableBuffer("trades");
      for (const [symbol, price] of [
        ["ETH-USD", 1.5],
        ["BTC-USD", 2.5],
        ["ETH-USD", 3.5],
      ] as const) {
        result
          .getOrCreateColumn("symbol", QWP_COLUMN_TYPE.SYMBOL)!
          .values.push(symbol);
        result
          .getOrCreateColumn("price", QWP_COLUMN_TYPE.DOUBLE)!
          .values.push(price);
        result.nextRow();
      }
      return result;
    };
    for (const delta of [false, true]) {
      const measuredDictionary = delta ? new QwpSymbolDictionary() : undefined;
      const freshDictionary = delta ? new QwpSymbolDictionary() : undefined;
      const measured = measureQwpIngressFrame([table()], {
        dictionary: measuredDictionary,
        confirmedMaxSymbolId: delta ? -1 : undefined,
      });
      const encoded = measured.encode();
      const fresh = encodeQwpIngressFrame([table()], {
        dictionary: freshDictionary,
        confirmedMaxSymbolId: delta ? -1 : undefined,
      });
      expect(encoded.byteLength).toBe(measured.byteLength);
      expect(encoded).toEqual(fresh);
      expect(measuredDictionary?.entriesFrom(0)).toEqual(
        freshDictionary?.entriesFrom(0),
      );
    }
  });

  it("restores newly added symbols when a measured frame fails to plan", () => {
    const dictionary = new QwpSymbolDictionary();
    dictionary.getOrAdd("ETH-USD");
    const table = new QwpTableBuffer("trades");
    table.getOrCreateColumn("symbol", QWP_COLUMN_TYPE.SYMBOL)!.values.push("X");
    table
      .getOrCreateColumn("payload", QWP_COLUMN_TYPE.BINARY)!
      .values.push("not binary");
    table.nextRow();

    // The valid published ID lets planning add "X" before sizing BINARY fails.
    expect(() =>
      measureQwpIngressFrame([table], { dictionary, confirmedMaxSymbolId: 0 }),
    ).toThrow(/Uint8Array/);
    expect(dictionary.entriesFrom(0)).toEqual(["ETH-USD"]);
  });

  it("rejects published symbol IDs outside the dictionary", () => {
    const dictionary = new QwpSymbolDictionary();
    dictionary.getOrAdd("ETH-USD");
    const table = new QwpTableBuffer("trades");
    table.getOrCreateColumn("symbol", QWP_COLUMN_TYPE.SYMBOL)!.values.push("X");
    table.nextRow();

    expect(() =>
      measureQwpIngressFrame([table], { dictionary, confirmedMaxSymbolId: 5 }),
    ).toThrow(/published symbol dictionary ID is out of range/);
    expect(dictionary.entriesFrom(0)).toEqual(["ETH-USD"]);
  });

  it("restores newly added symbols when a measured frame fails to encode", () => {
    const dictionary = new QwpSymbolDictionary();
    dictionary.getOrAdd("ETH-USD");
    const table = new QwpTableBuffer("trades");
    table.getOrCreateColumn("symbol", QWP_COLUMN_TYPE.SYMBOL)!.values.push("X");
    table.getOrCreateColumn("price", QWP_COLUMN_TYPE.BYTE)!.values.push(300);
    table.nextRow();

    // Fixed-width sizing succeeds; only the write rejects the invalid BYTE.
    const measured = measureQwpIngressFrame([table], {
      dictionary,
      confirmedMaxSymbolId: 0,
    });
    expect(dictionary.entriesFrom(0)).toEqual(["ETH-USD", "X"]);
    expect(() => measured.encode()).toThrow(/between -128 and 127/);
    expect(dictionary.entriesFrom(0)).toEqual(["ETH-USD"]);
  });

  it("encodes a full inline symbol dictionary with dense first-seen IDs", () => {
    // Without a connection dictionary the encoder emits a per-column dictionary
    // and one ID per row. Resolving each row used to be O(rows x distinct) via
    // Array.indexOf; a Map keyed by text makes it linear without changing the
    // bytes -- the dictionary stays in first-seen order and IDs index into it.
    const table = new QwpTableBuffer("t");
    for (const symbol of ["a", "b", "a", "c", "b"]) {
      table.getOrCreateColumn("s", QWP_COLUMN_TYPE.SYMBOL)!.values.push(symbol);
      table.nextRow();
    }
    const frame = decodeQwpFrame(encodeQwpIngressFrame([table]));
    const reader = new QwpByteReader(frame.payload);
    expect(reader.readUtf8(Number(readQwpVarint(reader)))).toBe("t");
    expect(readQwpVarint(reader)).toBe(5n); // rows
    expect(readQwpVarint(reader)).toBe(1n); // columns
    expect(reader.readUtf8(Number(readQwpVarint(reader)))).toBe("s");
    expect(reader.readUint8()).toBe(QWP_COLUMN_TYPE.SYMBOL);
    expect(reader.readUint8()).toBe(0); // no nulls

    const entries: string[] = [];
    const dictSize = Number(readQwpVarint(reader));
    for (let index = 0; index < dictSize; index++) {
      entries.push(reader.readUtf8(Number(readQwpVarint(reader))));
    }
    expect(entries).toEqual(["a", "b", "c"]);

    const ids: number[] = [];
    for (let row = 0; row < 5; row++) ids.push(Number(readQwpVarint(reader)));
    expect(ids).toEqual([0, 1, 0, 2, 1]);
    reader.expectEnd();
  });

  it("rolls back tentative symbols when frame encoding fails", () => {
    const dictionary = new QwpSymbolDictionary();
    const table = new QwpTableBuffer("broken");
    table
      .getOrCreateColumn("symbol", QWP_COLUMN_TYPE.SYMBOL)!
      .values.push("ETH-USD");
    table
      .getOrCreateColumn("payload", QWP_COLUMN_TYPE.BINARY)!
      .values.push("not binary");
    table.nextRow();

    expect(() => encodeQwpIngressFrame([table], { dictionary })).toThrow(
      /Uint8Array/,
    );
    expect(dictionary.size).toBe(0);
  });

  it("refuses to encode incomplete column state", () => {
    const table = new QwpTableBuffer("broken");
    table.getOrCreateColumn("value", QWP_COLUMN_TYPE.LONG);
    table.nextRow();
    expect(() => encodeQwpIngressFrame([table])).toThrow(/non-null row/i);

    const unfinished = new QwpTableBuffer("unfinished");
    unfinished
      .getOrCreateColumn("value", QWP_COLUMN_TYPE.LONG)!
      .values.push(1n);
    expect(() => encodeQwpIngressFrame([unfinished])).toThrow(
      /unfinished row/i,
    );
  });

  it("decodes ACK, durable ACK, and NACK payloads", () => {
    const ack = new QwpByteWriter();
    ack.writeUint8(QWP_STATUS.OK).writeBigUint64(7n).writeUint16(1);
    writeU16String(ack, "trades");
    ack.writeBigInt64(42n);
    expect(decodeQwpIngressResponse(ack.toUint8Array())).toEqual({
      status: QWP_STATUS.OK,
      sequence: 7n,
      tables: [{ name: "trades", sequenceTransaction: 42n }],
    });

    const durable = new QwpByteWriter();
    durable.writeUint8(QWP_STATUS.DURABLE_ACK).writeUint16(0);
    expect(decodeQwpIngressResponse(durable.toUint8Array())).toEqual({
      status: QWP_STATUS.DURABLE_ACK,
      sequence: null,
      tables: [],
    });

    const nack = new QwpByteWriter();
    nack.writeUint8(QWP_STATUS.WRITE_ERROR).writeBigUint64(8n);
    writeU16String(nack, "boom");
    expect(decodeQwpIngressResponse(nack.toUint8Array())).toMatchObject({
      status: QWP_STATUS.WRITE_ERROR,
      sequence: 8n,
      errorMessage: "boom",
    });
  });
});

describe("QWP egress codec", () => {
  it("encodes QUERY_REQUEST, CANCEL, and CREDIT payloads", () => {
    const query = encodeQwpQueryRequest({
      requestId: 9n,
      sql: "select 42",
      initialCredit: 1024,
      queryFlags: 1,
    });
    const reader = new QwpByteReader(query);
    expect(reader.readUint8()).toBe(QWP_EGRESS_MESSAGE.QUERY_REQUEST);
    expect(reader.readBigUint64()).toBe(9n);
    const sqlLength = Number(readQwpVarint(reader));
    expect(reader.readUtf8(sqlLength)).toBe("select 42");
    expect(readQwpVarint(reader)).toBe(1024n);
    expect(readQwpVarint(reader)).toBe(0n);
    expect(readQwpVarint(reader)).toBe(1n);
    reader.expectEnd();

    // queryFlags is typed `number | bigint`, so both spellings of every value
    // -- zero included -- have to produce one frame. `0n !== 0`, so testing
    // against the number zero alone appended a trailing varint for 0n that it
    // omitted for 0.
    const omitted = encodeQwpQueryRequest({ requestId: 9n, sql: "select 42" });
    for (const queryFlags of [0, 0n] as const) {
      expect(
        encodeQwpQueryRequest({ requestId: 9n, sql: "select 42", queryFlags }),
      ).toEqual(omitted);
    }
    expect(
      encodeQwpQueryRequest({
        requestId: 9n,
        sql: "select 42",
        queryFlags: 1n,
      }),
    ).toEqual(
      encodeQwpQueryRequest({ requestId: 9n, sql: "select 42", queryFlags: 1 }),
    );

    expect(encodeQwpCancel(9n)).toEqual(
      Uint8Array.from([QWP_EGRESS_MESSAGE.CANCEL, 9, 0, 0, 0, 0, 0, 0, 0]),
    );
    const credit = new QwpByteReader(encodeQwpCredit(9n, 300));
    expect(credit.readUint8()).toBe(QWP_EGRESS_MESSAGE.CREDIT);
    expect(credit.readBigUint64()).toBe(9n);
    expect(readQwpVarint(credit)).toBe(300n);
  });

  it("decodes SERVER_INFO including the optional zone", () => {
    const payload = new QwpByteWriter();
    payload
      .writeUint8(QWP_EGRESS_MESSAGE.SERVER_INFO)
      .writeUint8(1)
      .writeBigUint64(3n)
      .writeUint32(
        QWP_EGRESS_CAPABILITY.ZONE | QWP_EGRESS_CAPABILITY.COMPRESSION,
      )
      .writeBigInt64(123n);
    writeU16String(payload, "cluster-a");
    writeU16String(payload, "node-1");
    writeU16String(payload, "eu-west-1a");
    payload.writeUint8(QWP_COMPRESSION_CODEC.ZSTD).writeUint8(3);

    const message = decodeQwpEgressMessage(
      encodeQwpFrame(payload.toUint8Array()),
    );
    expect(message).toMatchObject({
      kind: "server-info",
      role: 1,
      epoch: 3n,
      clusterId: "cluster-a",
      nodeId: "node-1",
      zoneId: "eu-west-1a",
      compressionCodec: QWP_COMPRESSION_CODEC.ZSTD,
      compressionLevel: 3,
    });
    expect(Object.isFrozen(message)).toBe(true);
  });

  it("decodes RESULT_END and rejects truncated control frames", () => {
    const payload = new QwpByteWriter();
    payload.writeUint8(QWP_EGRESS_MESSAGE.RESULT_END).writeBigUint64(11n);
    writeQwpVarint(payload, 4);
    writeQwpVarint(payload, 123);
    expect(
      decodeQwpEgressMessage(encodeQwpFrame(payload.toUint8Array())),
    ).toMatchObject({
      kind: "result-end",
      requestId: 11n,
      finalSequence: 4n,
      totalRows: 123n,
    });

    expect(() =>
      decodeQwpEgressMessage(
        encodeQwpFrame(Uint8Array.of(QWP_EGRESS_MESSAGE.QUERY_ERROR)),
      ),
    ).toThrow(/truncated/i);
  });

  describe("query details", () => {
    const baseline = encodeQwpQueryRequest({ requestId: 9n, sql: "select 42" });
    const windowed = (
      queryFlags: number | bigint,
      window: Pick<
        QwpQueryRequest,
        "skipRows" | "maxRows" | "serviceAccount" | "variables"
      >,
    ): Uint8Array =>
      encodeQwpQueryRequest({
        requestId: 9n,
        sql: "select 42",
        queryFlags,
        ...window,
      });
    /** The bytes a request carries after its bind section. */
    const afterBinds = (request: Uint8Array): number[] => {
      expect(request.subarray(0, baseline.length)).toEqual(baseline);
      return Array.from(request.subarray(baseline.length));
    };

    function terminal(
      kind: number,
      body: (writer: QwpByteWriter) => void,
    ): Uint8Array {
      const payload = new QwpByteWriter();
      payload.writeUint8(kind).writeBigUint64(11n);
      body(payload);
      return encodeQwpFrame(payload.toUint8Array());
    }

    function resultEnd(trailer?: (writer: QwpByteWriter) => void) {
      return terminal(QWP_EGRESS_MESSAGE.RESULT_END, (writer) => {
        writeQwpVarint(writer, 4); // final sequence
        writeQwpVarint(writer, 123); // total rows
        trailer?.(writer);
      });
    }

    function execDone(trailer?: (writer: QwpByteWriter) => void) {
      return terminal(QWP_EGRESS_MESSAGE.EXEC_DONE, (writer) => {
        writer.writeUint8(2); // operation type
        writeQwpVarint(writer, 7); // rows affected
        trailer?.(writer);
      });
    }

    function queryError(trailer?: (writer: QwpByteWriter) => void) {
      return terminal(QWP_EGRESS_MESSAGE.QUERY_ERROR, (writer) => {
        writer.writeUint8(QWP_STATUS.PARSE_ERROR);
        writeU16String(writer, "table does not exist [table=t]");
        trailer?.(writer);
      });
    }

    function statsBlock(
      nanos: readonly (number | bigint)[],
      statsFlags: number,
    ): (writer: QwpByteWriter) => void {
      return (writer) => {
        for (const value of nanos) writeQwpVarint(writer, value);
        writer.writeUint8(statsFlags);
      };
    }

    it("encodes the row window after the flags in ascending bit order", () => {
      // 300 is a two-byte varint, so a reader that took only its first byte
      // would read the next field from the middle of this one.
      expect(
        afterBinds(
          windowed(
            QWP_QUERY_FLAG_SKIP_ROWS |
              QWP_QUERY_FLAG_MAX_ROWS |
              QWP_QUERY_FLAG_COUNT_ROWS,
            { skipRows: 300, maxRows: 0 },
          ),
        ),
      ).toEqual([0x70, 0xac, 0x02, 0x00]);
      expect(
        afterBinds(windowed(QWP_QUERY_FLAG_SKIP_ROWS, { skipRows: 7 })),
      ).toEqual([QWP_QUERY_FLAG_SKIP_ROWS, 7]);
      expect(
        afterBinds(windowed(QWP_QUERY_FLAG_MAX_ROWS, { maxRows: 5 })),
      ).toEqual([QWP_QUERY_FLAG_MAX_ROWS, 5]);
      // The largest window QuestDB accepts, spelled as a bigint and with the
      // flags as one too.
      expect(
        afterBinds(
          windowed(BigInt(QWP_QUERY_FLAG_MAX_ROWS), {
            maxRows: (1n << 63n) - 1n,
          }),
        ),
      ).toEqual([QWP_QUERY_FLAG_MAX_ROWS, ...new Array(8).fill(0xff), 0x7f]);
      // Both spellings of a value encode one frame.
      expect(
        windowed(QWP_QUERY_FLAG_SKIP_ROWS | QWP_QUERY_FLAG_MAX_ROWS, {
          skipRows: 12n,
          maxRows: 34n,
        }),
      ).toEqual(
        windowed(QWP_QUERY_FLAG_SKIP_ROWS | QWP_QUERY_FLAG_MAX_ROWS, {
          skipRows: 12,
          maxRows: 34,
        }),
      );
      // The report flags carry no field of their own.
      expect(
        afterBinds(
          windowed(
            QWP_QUERY_FLAG_ERROR_POSITION |
              QWP_QUERY_FLAG_STATS |
              QWP_QUERY_FLAG_COUNT_ROWS,
            {},
          ),
        ),
      ).toEqual([0x1c]);
      // Neither does the designated timestamp, whose bit makes the flags a
      // two-byte varint ahead of the window values.
      expect(
        afterBinds(
          windowed(
            QWP_QUERY_FLAG_DESIGNATED_TIMESTAMP |
              QWP_QUERY_FLAG_SKIP_ROWS |
              QWP_QUERY_FLAG_MAX_ROWS,
            { skipRows: 2, maxRows: 3 },
          ),
        ),
      ).toEqual([0xe0, 0x01, 2, 3]);
      // Nor does the omission of BINARY values, whose 0x100 does the same.
      expect(
        afterBinds(
          windowed(
            QWP_QUERY_FLAG_OMIT_BINARY_VALUES |
              QWP_QUERY_FLAG_SKIP_ROWS |
              QWP_QUERY_FLAG_MAX_ROWS,
            { skipRows: 2, maxRows: 3 },
          ),
        ),
      ).toEqual([0xe0, 0x02, 2, 3]);
    });

    it("requires a row-window value exactly when its flag is set", () => {
      // A flag without its value made the server read the end of the frame as
      // the value; a value without its flag would silently not be sent.
      expect(() => windowed(QWP_QUERY_FLAG_SKIP_ROWS, {})).toThrow(
        "QWP_QUERY_FLAG_SKIP_ROWS in queryFlags requires skipRows",
      );
      expect(() =>
        windowed(QWP_QUERY_FLAG_SKIP_ROWS | QWP_QUERY_FLAG_MAX_ROWS, {
          skipRows: 1,
        }),
      ).toThrow("QWP_QUERY_FLAG_MAX_ROWS in queryFlags requires maxRows");
      expect(() =>
        windowed(QWP_QUERY_FLAG_MAX_ROWS, { skipRows: 1, maxRows: 1 }),
      ).toThrow("skipRows requires QWP_QUERY_FLAG_SKIP_ROWS in queryFlags");
      expect(() => windowed(0, { maxRows: 0 })).toThrow(
        "maxRows requires QWP_QUERY_FLAG_MAX_ROWS in queryFlags",
      );
      // Null is unset, as it is for the other optional fields.
      const unset = { skipRows: null, maxRows: null } as unknown as Pick<
        QwpQueryRequest,
        "skipRows" | "maxRows"
      >;
      expect(windowed(0, unset)).toEqual(baseline);
    });

    it("encodes the service account after the row window", () => {
      // UTF-8 after its length as a varint, behind max_rows; 0x200 makes the
      // flags a two-byte varint.
      expect(
        afterBinds(
          windowed(
            QWP_QUERY_FLAG_SKIP_ROWS |
              QWP_QUERY_FLAG_MAX_ROWS |
              QWP_QUERY_FLAG_SERVICE_ACCOUNT,
            { skipRows: 2, maxRows: 3, serviceAccount: "s\u00e9" },
          ),
        ),
      ).toEqual([0xe0, 0x04, 2, 3, 3, 0x73, 0xc3, 0xa9]);
      // "" names the account the connection opened as.
      expect(
        afterBinds(
          windowed(QWP_QUERY_FLAG_SERVICE_ACCOUNT, { serviceAccount: "" }),
        ),
      ).toEqual([0x80, 0x04, 0x00]);
    });

    it("requires a service account exactly when its flag is set", () => {
      // A flag without its account made the server read the end of the frame
      // as the account; an account without its flag would silently not be
      // sent, and the query would run as another account.
      expect(() => windowed(QWP_QUERY_FLAG_SERVICE_ACCOUNT, {})).toThrow(
        "QWP_QUERY_FLAG_SERVICE_ACCOUNT in queryFlags requires serviceAccount",
      );
      for (const queryFlags of [0, QWP_QUERY_FLAG_STATS]) {
        expect(() => windowed(queryFlags, { serviceAccount: "" })).toThrow(
          "serviceAccount requires QWP_QUERY_FLAG_SERVICE_ACCOUNT in queryFlags",
        );
      }
      // Null is unset, as it is for the other optional fields.
      const unset = { serviceAccount: null } as unknown as Pick<
        QwpQueryRequest,
        "serviceAccount"
      >;
      expect(windowed(0, unset)).toEqual(baseline);
      expect(() => windowed(QWP_QUERY_FLAG_SERVICE_ACCOUNT, unset)).toThrow(
        "QWP_QUERY_FLAG_SERVICE_ACCOUNT in queryFlags requires serviceAccount",
      );
      // A lone surrogate has no UTF-8 encoding: sent as U+FFFD, the name would
      // be another account's.
      for (const serviceAccount of ["a\uD800", "\uDC00b"]) {
        expect(() =>
          windowed(QWP_QUERY_FLAG_SERVICE_ACCOUNT, { serviceAccount }),
        ).toThrow(
          new TypeError(
            "serviceAccount must not contain lone UTF-16 surrogates",
          ),
        );
      }
      expect(() =>
        windowed(QWP_QUERY_FLAG_SERVICE_ACCOUNT, {
          serviceAccount: 42 as unknown as string,
        }),
      ).toThrow(new TypeError("serviceAccount must be a string or null"));
    });

    it("encodes the variables after the service account", () => {
      // UTF-8 after its length as a varint, behind service_account; 0x400 makes
      // the flags a two-byte varint.
      const variables = "@a := '\u00e9'";
      const utf8 = Array.from(new TextEncoder().encode(variables));
      expect(
        afterBinds(
          windowed(QWP_QUERY_FLAG_SERVICE_ACCOUNT | QWP_QUERY_FLAG_VARIABLES, {
            serviceAccount: "",
            variables,
          }),
        ),
      ).toEqual([0x80, 0x0c, 0x00, utf8.length, ...utf8]);
      expect(
        afterBinds(
          windowed(
            QWP_QUERY_FLAG_SKIP_ROWS |
              QWP_QUERY_FLAG_MAX_ROWS |
              QWP_QUERY_FLAG_VARIABLES,
            { skipRows: 2, maxRows: 3, variables },
          ),
        ),
      ).toEqual([0xe0, 0x08, 2, 3, utf8.length, ...utf8]);
      // "" declares none, and the server reads it as such.
      expect(
        afterBinds(windowed(QWP_QUERY_FLAG_VARIABLES, { variables: "" })),
      ).toEqual([0x80, 0x08, 0x00]);
    });

    it("writes and reads the length of a long account and of long variables as a varint", () => {
      // Below 128 a varint is the length itself, which a single byte would pass
      // for. A notebook's variables often take more.
      for (const [length, varint] of [
        [127, [0x7f]],
        [128, [0x80, 0x01]],
        [300, [0xac, 0x02]],
        [16_384, [0x80, 0x80, 0x01]],
      ] as const) {
        const text = "v".repeat(length);
        const bytes = [...varint, ...new Uint8Array(length).fill(0x76)];
        expect(
          afterBinds(
            windowed(QWP_QUERY_FLAG_SERVICE_ACCOUNT, { serviceAccount: text }),
          ),
        ).toEqual([0x80, 0x04, ...bytes]);
        expect(
          afterBinds(windowed(QWP_QUERY_FLAG_VARIABLES, { variables: text })),
        ).toEqual([0x80, 0x08, ...bytes]);
        const reported = (writer: QwpByteWriter) =>
          void writer.writeBytes(Uint8Array.from(bytes));
        for (const frame of [
          resultEnd(reported),
          execDone(reported),
          queryError(reported),
        ]) {
          expect(
            decodeQwpEgressMessageWithQueryFlags(
              frame,
              QWP_QUERY_FLAG_SERVICE_ACCOUNT,
            ),
          ).toMatchObject({ serviceAccount: text });
        }
      }
    });

    it("requires variables exactly when their flag is set", () => {
      // A flag without its text made the server read the end of the frame as
      // the variables; text without its flag would silently not be sent, and
      // the query would run without it.
      expect(() => windowed(QWP_QUERY_FLAG_VARIABLES, {})).toThrow(
        "QWP_QUERY_FLAG_VARIABLES in queryFlags requires variables",
      );
      expect(() => windowed(0, { variables: "@a := 1" })).toThrow(
        "variables requires QWP_QUERY_FLAG_VARIABLES in queryFlags",
      );
      expect(() =>
        windowed(QWP_QUERY_FLAG_SERVICE_ACCOUNT, {
          serviceAccount: "",
          variables: "@a := 1",
        }),
      ).toThrow("variables requires QWP_QUERY_FLAG_VARIABLES in queryFlags");
      // Null is unset, as it is for the other optional fields.
      const unset = { variables: null } as unknown as Pick<
        QwpQueryRequest,
        "variables"
      >;
      expect(windowed(0, unset)).toEqual(baseline);
      expect(() => windowed(QWP_QUERY_FLAG_VARIABLES, unset)).toThrow(
        "QWP_QUERY_FLAG_VARIABLES in queryFlags requires variables",
      );
      // A lone surrogate has no UTF-8 encoding: sent as U+FFFD, the text would
      // declare another value.
      for (const variables of ["@a := 'x\uD800'", "\uDC00"]) {
        expect(() => windowed(QWP_QUERY_FLAG_VARIABLES, { variables })).toThrow(
          new TypeError("variables must not contain lone UTF-16 surrogates"),
        );
      }
      expect(() =>
        windowed(QWP_QUERY_FLAG_VARIABLES, {
          variables: 42 as unknown as string,
        }),
      ).toThrow(new TypeError("variables must be a string"));
    });

    it("range-checks row-window values and query flags", () => {
      for (const value of [-1, 1.5, Number.NaN, 2 ** 53]) {
        expect(() =>
          windowed(QWP_QUERY_FLAG_SKIP_ROWS, { skipRows: value }),
        ).toThrow(
          new RangeError("skipRows must be a non-negative safe integer"),
        );
      }
      // QuestDB reads both into a signed long and rejects 2^63 and above.
      for (const value of [-1n, 1n << 63n, (1n << 64n) - 1n]) {
        expect(() =>
          windowed(QWP_QUERY_FLAG_MAX_ROWS, { maxRows: value }),
        ).toThrow(
          new RangeError(
            "maxRows must be a bigint between 0 and 9223372036854775807",
          ),
        );
      }
      for (const queryFlags of [-1, 0.5, 2 ** 53]) {
        expect(() => windowed(queryFlags, {})).toThrow(
          new RangeError("queryFlags must be a non-negative safe integer"),
        );
      }
      for (const queryFlags of [-1n, 1n << 64n]) {
        expect(() => windowed(queryFlags, {})).toThrow(
          new RangeError("queryFlags must fit in uint64"),
        );
      }
      // Values of neither numeric type are rejected, not coerced.
      expect(() =>
        windowed(QWP_QUERY_FLAG_SKIP_ROWS, { skipRows: "5" as never }),
      ).toThrow(RangeError);
      expect(() => windowed("16" as never, {})).toThrow(RangeError);
      // The request ID keeps its own uint64 bound.
      for (const requestId of [-1n, 1n << 64n]) {
        expect(() => encodeQwpCancel(requestId)).toThrow(
          new RangeError("requestId must fit in uint64"),
        );
      }
    });

    it("decodes the RESULT_END row count and statistics in their order", () => {
      expect(
        decodeQwpEgressMessageWithQueryFlags(
          resultEnd((writer) => writeQwpVarint(writer, 1_000_000)),
          QWP_QUERY_FLAG_COUNT_ROWS,
        ),
      ).toEqual(
        expect.objectContaining({
          kind: "result-end",
          totalRows: 123n,
          rowCount: 1_000_000n,
        }),
      );

      const both = decodeQwpEgressMessageWithQueryFlags(
        resultEnd((writer) => {
          writeQwpVarint(writer, 9); // the row count comes first
          statsBlock([1_500, 2_000_000_000, 250, 300_000_000], 0x01)(writer);
        }),
        // Flag order on the wire does not depend on the bits that are set
        // besides them, nor on their spelling.
        BigInt(
          QWP_QUERY_FLAG_STATS |
            QWP_QUERY_FLAG_COUNT_ROWS |
            QWP_QUERY_FLAG_RESET_DICTIONARY |
            QWP_QUERY_FLAG_MAX_ROWS,
        ),
      );
      expect(both).toMatchObject({
        kind: "result-end",
        finalSequence: 4n,
        totalRows: 123n,
        rowCount: 9n,
        stats: {
          compileNanos: 1_500n,
          executeNanos: 2_000_000_000n,
          countNanos: 250n,
          clientWaitNanos: 300_000_000n,
          jitCompiled: true,
        },
      });

      // The durations are unsigned varints, read in full.
      const extreme = decodeQwpEgressMessageWithQueryFlags(
        resultEnd(
          statsBlock([0, (1n << 63n) - 1n, 1n << 63n, 2n ** 64n - 1n], 0),
        ),
        QWP_QUERY_FLAG_STATS,
      );
      expect(extreme).toMatchObject({
        stats: {
          compileNanos: 0n,
          executeNanos: (1n << 63n) - 1n,
          countNanos: 1n << 63n,
          clientWaitNanos: 2n ** 64n - 1n,
          jitCompiled: false,
        },
      });
      expect(extreme).not.toHaveProperty("rowCount");
    });

    it("reads no trailer for the omission of BINARY values", () => {
      // Only RESULT_BATCH changes: its BINARY values come empty.
      for (const flags of [
        QWP_QUERY_FLAG_OMIT_BINARY_VALUES,
        QWP_QUERY_FLAG_OMIT_BINARY_VALUES |
          QWP_QUERY_FLAG_SKIP_ROWS |
          QWP_QUERY_FLAG_MAX_ROWS,
      ]) {
        for (const frame of [resultEnd(), execDone(), queryError()]) {
          expect(decodeQwpEgressMessageWithQueryFlags(frame, flags)).toEqual(
            decodeQwpEgressMessage(frame),
          );
        }
      }
      // The trailers of the other flags keep their order around it.
      expect(
        decodeQwpEgressMessageWithQueryFlags(
          resultEnd((writer) => {
            writeQwpVarint(writer, 9);
            writer.writeInt32(2);
          }),
          QWP_QUERY_FLAG_COUNT_ROWS |
            QWP_QUERY_FLAG_DESIGNATED_TIMESTAMP |
            QWP_QUERY_FLAG_OMIT_BINARY_VALUES,
        ),
      ).toMatchObject({
        kind: "result-end",
        rowCount: 9n,
        designatedTimestamp: 2,
      });
    });

    it("decodes the RESULT_END designated timestamp after the other trailers", () => {
      // A column index, or -1 for a result without a designated timestamp.
      for (const index of [0, 1, QWP_MAX_COLUMNS_PER_TABLE - 1, -1]) {
        expect(
          decodeQwpEgressMessageWithQueryFlags(
            resultEnd((writer) => writer.writeInt32(index)),
            QWP_QUERY_FLAG_DESIGNATED_TIMESTAMP,
          ),
        ).toEqual(
          expect.objectContaining({
            kind: "result-end",
            totalRows: 123n,
            designatedTimestamp: index,
          }),
        );
      }

      const all = decodeQwpEgressMessageWithQueryFlags(
        resultEnd((writer) => {
          writeQwpVarint(writer, 9); // the row count comes first
          statsBlock([1, 2, 3, 4], 0x01)(writer); // then the statistics
          writer.writeInt32(2); // and the designated timestamp last
        }),
        QWP_QUERY_FLAG_DESIGNATED_TIMESTAMP |
          QWP_QUERY_FLAG_STATS |
          QWP_QUERY_FLAG_COUNT_ROWS |
          QWP_QUERY_FLAG_ERROR_POSITION,
      );
      expect(all).toMatchObject({
        kind: "result-end",
        totalRows: 123n,
        rowCount: 9n,
        stats: {
          compileNanos: 1n,
          executeNanos: 2n,
          countNanos: 3n,
          clientWaitNanos: 4n,
          jitCompiled: true,
        },
        designatedTimestamp: 2,
      });

      // Statements and errors carry none, whatever the request asked for.
      expect(
        decodeQwpEgressMessageWithQueryFlags(
          execDone(),
          QWP_QUERY_FLAG_DESIGNATED_TIMESTAMP,
        ),
      ).not.toHaveProperty("designatedTimestamp");
      expect(
        decodeQwpEgressMessageWithQueryFlags(
          queryError(),
          QWP_QUERY_FLAG_DESIGNATED_TIMESTAMP,
        ),
      ).not.toHaveProperty("designatedTimestamp");
      // Nor does a result that did not ask for it.
      expect(
        decodeQwpEgressMessageWithQueryFlags(resultEnd(), 0),
      ).not.toHaveProperty("designatedTimestamp");
    });

    it("rejects a designated timestamp that names no result column", () => {
      for (const index of [
        -2,
        QWP_MAX_COLUMNS_PER_TABLE,
        -2_147_483_648,
        2_147_483_647,
      ]) {
        expect(() =>
          decodeQwpEgressMessageWithQueryFlags(
            resultEnd((writer) => writer.writeInt32(index)),
            QWP_QUERY_FLAG_DESIGNATED_TIMESTAMP,
          ),
        ).toThrow(
          new QwpProtocolError(
            `designated timestamp ${index} is not a result column index or -1`,
          ),
        );
      }
    });

    it("reads only the JIT bit of the statistics flags", () => {
      for (const [statsFlags, jitCompiled] of [
        [0x00, false],
        [0x01, true],
        [0xfe, false],
        [0xff, true],
      ] as const) {
        const done = decodeQwpEgressMessageWithQueryFlags(
          execDone(statsBlock([1, 2, 3, 4], statsFlags)),
          QWP_QUERY_FLAG_STATS,
        );
        expect(done).toMatchObject({
          kind: "exec-done",
          operationType: 2,
          rowsAffected: 7n,
          stats: {
            compileNanos: 1n,
            executeNanos: 2n,
            countNanos: 3n,
            clientWaitNanos: 4n,
            jitCompiled,
          },
        });
      }
      // EXEC_DONE carries no row count: statements produce no rows.
      expect(
        decodeQwpEgressMessageWithQueryFlags(
          execDone(),
          QWP_QUERY_FLAG_COUNT_ROWS | QWP_QUERY_FLAG_ERROR_POSITION,
        ),
      ).not.toHaveProperty("rowCount");
    });

    it("decodes the QUERY_ERROR position, which a baseline frame omits", () => {
      const flags = QWP_QUERY_FLAG_ERROR_POSITION;
      expect(
        decodeQwpEgressMessageWithQueryFlags(
          queryError((writer) => writer.writeInt32(14)),
          flags,
        ),
      ).toMatchObject({
        kind: "query-error",
        status: QWP_STATUS.PARSE_ERROR,
        message: "table does not exist [table=t]",
        position: 14,
      });
      // Zero is the start of the SQL text, not the absence of a position:
      // QuestDB reports it for an error that names no position of its own.
      expect(
        decodeQwpEgressMessageWithQueryFlags(
          queryError((writer) => writer.writeInt32(0)),
          flags,
        ),
      ).toHaveProperty("position", 0);
      // -1 marks an error that does not point into the SQL text, and no
      // other negative value points anywhere either.
      for (const position of [-1, -2_147_483_648]) {
        const nowhere = decodeQwpEgressMessageWithQueryFlags(
          queryError((writer) => writer.writeInt32(position)),
          flags,
        );
        expect(nowhere).toMatchObject({ kind: "query-error" });
        expect(nowhere).not.toHaveProperty("position");
      }
      // A request the server rejects before reading its flags gets the
      // baseline frame even though it asked for the position.
      const baselineFrame = decodeQwpEgressMessageWithQueryFlags(
        queryError(),
        flags,
      );
      expect(baselineFrame).toMatchObject({
        message: "table does not exist [table=t]",
      });
      expect(baselineFrame).not.toHaveProperty("position");
    });

    it("decodes where a QUERY_ERROR lies, which a baseline frame omits", () => {
      // The last trailer, after the position and the service account.
      for (const source of [QWP_ERROR_SOURCE.SQL, QWP_ERROR_SOURCE.VARIABLES]) {
        expect(
          decodeQwpEgressMessageWithQueryFlags(
            queryError((writer) => writer.writeUint8(source)),
            QWP_QUERY_FLAG_VARIABLES,
          ),
        ).toMatchObject({ kind: "query-error", errorSource: source });
        const all = decodeQwpEgressMessageWithQueryFlags(
          queryError((writer) => {
            writer.writeInt32(4);
            writeString(writer, "sa");
            writer.writeUint8(source);
          }),
          QWP_QUERY_FLAG_ERROR_POSITION |
            QWP_QUERY_FLAG_SERVICE_ACCOUNT |
            QWP_QUERY_FLAG_VARIABLES,
        );
        expect(all).toMatchObject({
          position: 4,
          serviceAccount: "sa",
          errorSource: source,
        });
      }
      // A request the server rejects before reading its flags gets the
      // baseline frame, which says nothing about where the error lies.
      const baselineFrame = decodeQwpEgressMessageWithQueryFlags(
        queryError(),
        QWP_QUERY_FLAG_VARIABLES | QWP_QUERY_FLAG_SERVICE_ACCOUNT,
      );
      expect(baselineFrame).not.toHaveProperty("errorSource");
      // The request names no other source.
      for (const source of [2, 0x7f, 0xff]) {
        expect(() =>
          decodeQwpEgressMessageWithQueryFlags(
            queryError((writer) => writer.writeUint8(source)),
            QWP_QUERY_FLAG_VARIABLES,
          ),
        ).toThrow(
          new QwpProtocolError(`query error source ${source} is not 0 or 1`),
        );
      }
      // Missing after the service account, or sent unasked.
      expect(() =>
        decodeQwpEgressMessageWithQueryFlags(
          queryError((writer) => writeString(writer, "sa")),
          QWP_QUERY_FLAG_SERVICE_ACCOUNT | QWP_QUERY_FLAG_VARIABLES,
        ),
      ).toThrow(/truncated QWP payload while reading query error source/);
      expect(() =>
        decodeQwpEgressMessageWithQueryFlags(
          queryError((writer) => {
            writeString(writer, "sa");
            writer.writeUint8(QWP_ERROR_SOURCE.VARIABLES);
          }),
          QWP_QUERY_FLAG_SERVICE_ACCOUNT,
        ),
      ).toThrow(/QUERY_ERROR has 1 unexpected trailing byte/);
    });

    it("rejects trailers the request did not ask for, or cut short", () => {
      const cases: [Uint8Array, number, RegExp][] = [
        // trailers nobody asked for
        [
          resultEnd((writer) => writeQwpVarint(writer, 9)),
          0,
          /RESULT_END has 1 unexpected trailing byte/,
        ],
        [
          resultEnd((writer) => writeQwpVarint(writer, 9)),
          QWP_QUERY_FLAG_RESET_DICTIONARY |
            QWP_QUERY_FLAG_SKIP_ROWS |
            QWP_QUERY_FLAG_MAX_ROWS |
            QWP_QUERY_FLAG_ERROR_POSITION,
          /RESULT_END has 1 unexpected trailing byte/,
        ],
        [
          execDone(statsBlock([1, 2, 3, 4], 0)),
          QWP_QUERY_FLAG_COUNT_ROWS,
          /EXEC_DONE has 5 unexpected trailing byte/,
        ],
        [
          queryError((writer) => writer.writeInt32(14)),
          QWP_QUERY_FLAG_STATS,
          /QUERY_ERROR has 4 unexpected trailing byte/,
        ],
        // trailers that end too soon, or run on
        [resultEnd(), QWP_QUERY_FLAG_COUNT_ROWS, /truncated/],
        [
          resultEnd(statsBlock([1, 2, 3, 4], 0)),
          QWP_QUERY_FLAG_COUNT_ROWS | QWP_QUERY_FLAG_STATS,
          /truncated QWP payload while reading query statistics flags/,
        ],
        [execDone(), QWP_QUERY_FLAG_STATS, /truncated/],
        [
          queryError((writer) => writer.writeUint16(14)),
          QWP_QUERY_FLAG_ERROR_POSITION,
          /truncated QWP payload while reading query error position/,
        ],
        [
          queryError((writer) => writer.writeInt32(14).writeUint8(0)),
          QWP_QUERY_FLAG_ERROR_POSITION,
          /QUERY_ERROR has 1 unexpected trailing byte/,
        ],
        // the designated timestamp: unasked, cut short, or run on
        [
          resultEnd((writer) => writer.writeInt32(1)),
          0,
          /RESULT_END has 4 unexpected trailing byte/,
        ],
        [
          execDone((writer) => writer.writeInt32(1)),
          QWP_QUERY_FLAG_DESIGNATED_TIMESTAMP,
          /EXEC_DONE has 4 unexpected trailing byte/,
        ],
        [
          resultEnd((writer) => writer.writeUint16(1)),
          QWP_QUERY_FLAG_DESIGNATED_TIMESTAMP,
          /truncated QWP payload while reading designated timestamp/,
        ],
        [
          resultEnd(statsBlock([1, 2, 3, 4], 0)),
          QWP_QUERY_FLAG_STATS | QWP_QUERY_FLAG_DESIGNATED_TIMESTAMP,
          /truncated QWP payload while reading designated timestamp/,
        ],
        [
          resultEnd((writer) => writer.writeInt32(1).writeUint8(0)),
          QWP_QUERY_FLAG_DESIGNATED_TIMESTAMP,
          /RESULT_END has 1 unexpected trailing byte/,
        ],
        // the omission of BINARY values asks for no trailer
        [
          resultEnd((writer) => writer.writeInt32(1)),
          QWP_QUERY_FLAG_OMIT_BINARY_VALUES,
          /RESULT_END has 4 unexpected trailing byte/,
        ],
        [
          execDone((writer) => writer.writeUint8(0)),
          QWP_QUERY_FLAG_OMIT_BINARY_VALUES,
          /EXEC_DONE has 1 unexpected trailing byte/,
        ],
      ];
      for (const [frame, queryFlags, error] of cases) {
        expect(() =>
          decodeQwpEgressMessageWithQueryFlags(frame, queryFlags),
        ).toThrow(QwpProtocolError);
        expect(() =>
          decodeQwpEgressMessageWithQueryFlags(frame, queryFlags),
        ).toThrow(error);
      }
      expect(() =>
        decodeQwpEgressMessageWithQueryFlags(resultEnd(), -1),
      ).toThrow(RangeError);
    });

    it("keeps decodeQwpEgressMessage safe to pass straight to map", () => {
      // map() and Array.from() hand their callback the index as a second
      // argument. Read as query flags, indexes 8 to 15 set STATS (0x08), and
      // each of those valid frames failed to decode as truncated.
      const frames = Array.from({ length: 16 }, (_, index) =>
        index % 2 === 0 ? resultEnd() : execDone(),
      );
      const decoded = frames.map((_, index) =>
        expect.objectContaining({
          kind: index % 2 === 0 ? "result-end" : "exec-done",
          requestId: 11n,
        }),
      );
      expect(frames.map(decodeQwpEgressMessage)).toEqual(decoded);
      expect(Array.from(frames, decodeQwpEgressMessage)).toEqual(decoded);
      // It still reads no trailers, so a frame that carries one is rejected.
      expect(() =>
        decodeQwpEgressMessage(
          resultEnd((writer) => writeQwpVarint(writer, 9)),
        ),
      ).toThrow(/RESULT_END has 1 unexpected trailing byte/);
    });

    it("leaves the trailers to the session in the transport's envelope view", () => {
      // The reconnecting transport only needs each message's kind and request
      // ID; it cannot know the flags the trailers depend on.
      for (const frame of [
        resultEnd((writer) => {
          writeQwpVarint(writer, 9);
          statsBlock([1, 2, 3, 4], 1)(writer);
        }),
        execDone(statsBlock([1, 2, 3, 4], 1)),
        queryError((writer) => writer.writeInt32(14)),
      ]) {
        const envelope = decodeQwpEgressEnvelope(frame);
        expect(envelope).toMatchObject({ requestId: 11n });
        expect(envelope).not.toHaveProperty("rowCount");
        expect(envelope).not.toHaveProperty("stats");
        expect(envelope).not.toHaveProperty("position");
      }
      // Everything before the trailers is validated as before.
      expect(() =>
        decodeQwpEgressEnvelope(
          terminal(QWP_EGRESS_MESSAGE.RESULT_END, (writer) =>
            writeQwpVarint(writer, 4),
          ),
        ),
      ).toThrow(/truncated/);
      expect(() =>
        decodeQwpEgressEnvelope(
          encodeQwpFrame(
            Uint8Array.of(QWP_EGRESS_MESSAGE.CACHE_RESET, 1, /* extra */ 0),
          ),
        ),
      ).toThrow(/CACHE_RESET has 1 unexpected trailing byte/);
    });
  });
});

describe("protocol caps", () => {
  // Every one of these guards could be deleted, or its boundary flipped, with
  // the whole suite green. They are the client's own defence against building
  // a frame the server will reject, so each needs its boundary pinned.

  it("accepts the last column and rejects the next", () => {
    const table = new QwpTableBuffer("t");
    for (let index = 0; index < QWP_MAX_COLUMNS_PER_TABLE; index++) {
      expect(
        table.getOrCreateColumn(`c${index}`, QWP_COLUMN_TYPE.LONG),
      ).not.toBeNull();
    }
    expect(() =>
      table.getOrCreateColumn("one_too_many", QWP_COLUMN_TYPE.LONG),
    ).toThrow(`column count exceeds maximum ${QWP_MAX_COLUMNS_PER_TABLE}`);
  });

  it("accepts the last dictionary entry and rejects the next", () => {
    for (const add of ["getOrAdd", "addRecovered"] as const) {
      const dictionary = new QwpSymbolDictionary();
      // Fill the backing array without materialising a million strings; the
      // guard reads its length.
      (dictionary as unknown as { values: string[] }).values.length =
        QWP_MAX_SYMBOL_DICTIONARY_SIZE - 1;
      expect(() => dictionary[add]("last")).not.toThrow();
      expect(() => dictionary[add]("one too many")).toThrow(
        `symbol dictionary exceeds maximum size ${QWP_MAX_SYMBOL_DICTIONARY_SIZE}`,
      );
    }
  });

  it("rejects a frame over the physical table-count cap", () => {
    const table = new QwpTableBuffer("t");
    table.getOrCreateColumn("c", QWP_COLUMN_TYPE.LONG);
    // The guard runs before any encoding, so the same buffer can stand in for
    // every entry.
    expect(() =>
      encodeQwpIngressFrame(
        new Array(QWP_MAX_TABLES_PER_FRAME + 1).fill(table),
      ),
    ).toThrow(`more than ${QWP_MAX_TABLES_PER_FRAME} tables`);
    expect(() =>
      encodeQwpIngressFrame(new Array(QWP_MAX_TABLES_PER_FRAME).fill(table)),
    ).not.toThrow(`more than ${QWP_MAX_TABLES_PER_FRAME} tables`);
  });

  it("rejects a table above the row cap", () => {
    // A million real rows would dominate the suite; the guard reads rowCount,
    // and a column-less table clears the consistency check that precedes it.
    const oversized = {
      name: "t",
      rowCount: QWP_MAX_ROWS_PER_TABLE + 1,
      columns: [],
    } as unknown as QwpTableBuffer;
    expect(() => encodeQwpIngressFrame([oversized])).toThrow(
      `maximum is ${QWP_MAX_ROWS_PER_TABLE}`,
    );
  });

  it("bounds a NACK message by its frame, not by a fixed ceiling", () => {
    // A 1024-byte ceiling used to sit on this path and it rejected frames the
    // server is allowed to send. QwpIngressProcessorState truncates ingress
    // error text at (http.send.buffer.size - 100) / 1.5 characters -- about
    // 1.4M at the 2 MB default -- so any length the u16 field can express is
    // legal. The rejection surfaced as a QwpProtocolError, which the
    // reconnecting transport rethrows as terminal, so a verbose explanation on
    // an otherwise retriable WRITE_ERROR killed a running producer. The Java
    // client checks the declared length against the frame and nothing else.
    const nack = (declared: number, present = declared) =>
      new QwpByteWriter()
        .writeUint8(QWP_STATUS.WRITE_ERROR)
        .writeBigUint64(0n)
        .writeUint16(declared)
        .writeBytes(new Uint8Array(present).fill(0x78))
        .toUint8Array();

    for (const length of [0, 1, 1024, 1025, 8192, 65535]) {
      const response = decodeQwpIngressResponse(nack(length));
      expect(response.status).toBe(QWP_STATUS.WRITE_ERROR);
      expect(response.errorMessage).toHaveLength(length);
    }

    // The frame remains the bound: a length the payload cannot satisfy is
    // still rejected before anything is copied.
    expect(() => decodeQwpIngressResponse(nack(65535, 16))).toThrow(
      QwpProtocolError,
    );
  });
});

describe("QWP ingress symbol encoding", () => {
  it("rejects a bare symbol ID when no dictionary gives it meaning", () => {
    // The delta encoder resolves a numeric SYMBOL value against the dictionary
    // it is handed. The non-delta encoder builds its inline dictionary out of
    // the values' text, and reading `.text` off a number gives undefined --
    // which TextEncoder encodes as zero bytes. Two distinct symbols used to
    // collapse into a single empty-string entry and be acknowledged OK.
    const dictionary = new QwpSymbolDictionary();
    const eth = dictionary.getOrAdd("ETH-USD");
    const btc = dictionary.getOrAdd("BTC-USD");

    const table = new QwpTableBuffer("trades");
    for (const id of [eth, btc, eth]) {
      table
        .getOrCreateColumn("symbol", QWP_COLUMN_TYPE.SYMBOL)!
        .values.push(id);
      table.nextRow();
    }

    expect(() =>
      encodeQwpIngressFrame([table], { dictionary, confirmedMaxSymbolId: -1 }),
    ).not.toThrow();
    expect(() => encodeQwpIngressFrame([table])).toThrow(
      /needs a symbol dictionary/,
    );
  });
});
