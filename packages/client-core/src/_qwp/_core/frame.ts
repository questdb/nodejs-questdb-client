import { QwpByteReader, QwpByteWriter } from "./bytes";
import { QWP_HEADER_SIZE, QWP_MAGIC, QWP_VERSION } from "./constants";
import { QwpProtocolError } from "./errors";

export interface QwpFrameHeader {
  version: number;
  flags: number;
  tableCount: number;
  payloadLength: number;
}

export interface QwpFrame extends QwpFrameHeader {
  payload: Uint8Array;
}

/**
 * QWP version 2, which this client does not speak. QuestDB 9.4.0 to 9.4.2 and
 * QuestDB Enterprise 3.3.0 to 3.3.1 negotiate it on the query endpoint for an
 * earlier wire format: version 1 with SERVER_INFO, and table blocks that carry
 * a schema mode and a schema id. A server that negotiates it is refused rather
 * than misread. The version after {@link QWP_VERSION} is version 3.
 *
 * @internal Not re-exported from the `_core` barrel.
 */
export const QWP_VERSION_2_RETIRED = 2;

/**
 * Tells whether this client speaks QWP `version` on a connection that asked
 * for `maxVersion` at most: a version from {@link QWP_VERSION} to
 * `maxVersion`, other than {@link QWP_VERSION_2_RETIRED}.
 *
 * @internal The frame decoder and the Node upgrade share it. Not re-exported
 * from the `_core` barrel.
 */
export function isQwpVersionSupported(
  version: number,
  maxVersion: number,
): boolean {
  return (
    version >= QWP_VERSION &&
    version <= maxVersion &&
    version !== QWP_VERSION_2_RETIRED
  );
}

export function writeQwpFrameHeader(
  writer: QwpByteWriter,
  header: Omit<QwpFrameHeader, "version"> & { version?: number },
): void {
  const version = checkedUnsignedInteger(
    header.version ?? QWP_VERSION,
    0xff,
    "QWP version",
  );
  const flags = checkedUnsignedInteger(header.flags, 0xff, "QWP flags");
  const tableCount = checkedUnsignedInteger(
    header.tableCount,
    0xffff,
    "QWP table count",
  );
  const payloadLength = checkedUnsignedInteger(
    header.payloadLength,
    0xffffffff,
    "QWP payload length",
  );
  writer.writeUint32(QWP_MAGIC);
  writer.writeUint8(version);
  writer.writeUint8(flags);
  writer.writeUint16(tableCount);
  writer.writeUint32(payloadLength);
}

function checkedUnsignedInteger(
  value: number,
  maximum: number,
  name: string,
): number {
  if (!Number.isInteger(value) || value < 0 || value > maximum) {
    throw new RangeError(
      `${name} must be an integer from 0 through ${maximum}`,
    );
  }
  return value;
}

export function encodeQwpFrame(
  payload: Uint8Array,
  flags = 0,
  tableCount = 0,
): Uint8Array {
  const writer = new QwpByteWriter(QWP_HEADER_SIZE + payload.length);
  writeQwpFrameHeader(writer, {
    flags,
    tableCount,
    payloadLength: payload.length,
  });
  writer.writeBytes(payload);
  return writer.toUint8Array();
}

/** Decodes one QWP frame of version 1, the version ingress speaks. */
export function decodeQwpFrame(bytes: Uint8Array): QwpFrame {
  // One parameter, as published: `map()` and `Array.from()` pass the index as
  // a second argument, which a version bound would read, rejecting the frame.
  return decodeQwpFrameUpTo(bytes, QWP_VERSION);
}

/**
 * Decodes one QWP frame of a version this client speaks up to `maxVersion`,
 * as {@link isQwpVersionSupported} tells them, so never one of version 2. A
 * connection runs at one version, so its caller checks that each frame carries
 * the version the connection negotiated.
 *
 * @internal The egress decoder reads frames of every version the query
 * endpoint may negotiate with it. Not re-exported from the `_core` barrel.
 */
export function decodeQwpFrameUpTo(
  bytes: Uint8Array,
  maxVersion: number,
): QwpFrame {
  if (bytes.length < QWP_HEADER_SIZE) {
    throw new QwpProtocolError("QWP frame is shorter than its 12-byte header");
  }
  const reader = new QwpByteReader(bytes);
  const magic = reader.readUint32("QWP magic");
  if (magic !== QWP_MAGIC) {
    throw new QwpProtocolError(
      `invalid QWP magic 0x${magic.toString(16).padStart(8, "0")}`,
    );
  }
  const version = reader.readUint8("QWP version");
  if (!isQwpVersionSupported(version, maxVersion)) {
    throw new QwpProtocolError(`unsupported QWP version ${version}`);
  }
  const flags = reader.readUint8("QWP flags");
  const tableCount = reader.readUint16("QWP table count");
  const payloadLength = reader.readUint32("QWP payload length");
  if (payloadLength !== reader.remaining) {
    throw new QwpProtocolError(
      `QWP payload length mismatch [declared=${payloadLength}, actual=${reader.remaining}]`,
    );
  }
  return {
    version,
    flags,
    tableCount,
    payloadLength,
    payload: reader.readBytes(payloadLength, "QWP payload"),
  };
}
