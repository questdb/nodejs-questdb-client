import { describe, expect, it } from "vitest";

import * as browser from "../../packages/browser-client/src";
import * as node from "../../packages/nodejs-client/src";
import * as shared from "../../packages/client-core/src/qwp";

/**
 * Every runtime name both published packages re-export from the shared QWP
 * barrel. Exhaustive: the assertions below compare it with the module's own
 * export list in both directions, so an accidental addition fails here rather
 * than shipping as public API nobody meant to support.
 */
const sharedRuntimeContract = [
  "QWP_COLUMN_TYPE",
  "QWP_COMPRESSION_CODEC",
  "QWP_DECIMAL_MAX_SCALE",
  "QWP_DEFAULT_EGRESS_BUFFER_POOL_SIZE",
  "QWP_DEFAULT_EGRESS_INITIAL_CREDIT",
  "QWP_DEFAULT_EGRESS_SERVER_INFO_TIMEOUT_MS",
  "QWP_DURABLE_ACK_WEBSOCKET_PROTOCOL",
  "QWP_EGRESS_CAPABILITY",
  "QWP_EGRESS_MAX_VERSION",
  "QWP_EGRESS_MESSAGE",
  "QWP_EGRESS_PATH",
  "QWP_ENCODING_GORILLA",
  "QWP_ENCODING_UNCOMPRESSED",
  "QWP_ERROR_SOURCE",
  "QWP_FLAG_DEFER_COMMIT",
  "QWP_FLAG_DELTA_SYMBOL_DICTIONARY",
  "QWP_FLAG_DURABLE_ACK_POLL",
  "QWP_FLAG_GORILLA",
  "QWP_FLAG_ZSTD",
  "QWP_HEADER_SIZE",
  "QWP_INGRESS_PATH",
  "QWP_INGRESS_PROGRESS_KIND",
  "QWP_INGRESS_SERVER_INFO_CAPABILITY",
  "QWP_INITIAL_CONNECT_MODE",
  "QWP_INTERVAL_UNIT",
  "QWP_MAGIC",
  "QWP_MAX_ARRAY_DIMENSIONS",
  "QWP_MAX_ARRAY_DIMENSION_LENGTH",
  "QWP_MAX_BATCH_ROWS_UPPER_BOUND",
  "QWP_MAX_CELLS_PER_BATCH",
  "QWP_MAX_COLUMNS_PER_TABLE",
  "QWP_MAX_COLUMN_NAME_LENGTH",
  "QWP_MAX_IDENTIFIER_BYTES",
  "QWP_MAX_ROWS_PER_TABLE",
  "QWP_MAX_SYMBOL_DICTIONARY_SIZE",
  "QWP_MAX_TABLES_PER_FRAME",
  "QWP_MAX_TABLE_NAME_LENGTH",
  "QWP_MAX_ZSTD_DECOMPRESSED_SIZE",
  "QWP_QUERY_FLAG_COUNT_ROWS",
  "QWP_QUERY_FLAG_DESIGNATED_TIMESTAMP",
  "QWP_QUERY_FLAG_ERROR_POSITION",
  "QWP_QUERY_FLAG_MAX_ROWS",
  "QWP_QUERY_FLAG_OMIT_BINARY_VALUES",
  "QWP_QUERY_FLAG_RESET_DICTIONARY",
  "QWP_QUERY_FLAG_SERVICE_ACCOUNT",
  "QWP_QUERY_FLAG_SKIP_ROWS",
  "QWP_QUERY_FLAG_STATS",
  "QWP_QUERY_FLAG_VARIABLES",
  "QWP_RECONNECT_EVENT_KIND",
  "QWP_RESET_MASK_DICTIONARY",
  "QWP_SENDER_ERROR_CATEGORY",
  "QWP_SENDER_ERROR_POLICY",
  "QWP_SERVER_ROLE",
  "QWP_STATUS",
  "QWP_TARGET",
  "QWP_UPGRADE_ERROR_KIND",
  "QWP_UPGRADE_TIMEOUT_PHASE",
  "QWP_VERSION",
  "QWP_ZSTD_MAX_COMPRESSION_LEVEL",
  "QWP_ZSTD_MIN_COMPRESSION_LEVEL",
  "QwpBatchTooLargeError",
  "QwpBindValues",
  "QwpByteReader",
  "QwpByteWriter",
  "QwpClient",
  "QwpClientClosedError",
  "QwpDurableAckUnavailableError",
  "QwpEgressQuery",
  "QwpEgressQueryAbandonedError",
  "QwpEgressQueryCancelTimeoutError",
  "QwpEgressQueryError",
  "QwpEgressQueryTimeoutError",
  "QwpEgressRowWindowUnsupportedError",
  "QwpEgressServiceAccountUnsupportedError",
  "QwpEgressSession",
  "QwpEgressSessionClosedError",
  "QwpEgressVariablesUnsupportedError",
  "QwpFailoverError",
  "QwpIngressAckAbandonedError",
  "QwpIngressNackError",
  "QwpIngressSessionClosedError",
  "QwpMemoryReplayAppendTimeoutError",
  "QwpMemoryReplayBatchTooLargeError",
  "QwpMemoryReplayFrameTooLargeError",
  "QwpPoolAcquireTimeoutError",
  "QwpPoolResourceError",
  "QwpProtocolError",
  "QwpQueryLease",
  "QwpReconnectExhaustedError",
  "QwpReplayDictionaryError",
  "QwpReplayDictionaryPersistenceError",
  "QwpReplayRejectedError",
  "QwpResultBatch",
  "QwpResultBatchDecoder",
  "QwpResultBatchView",
  "QwpResultColumnView",
  "QwpResultRowView",
  "QwpRoleMismatchError",
  "QwpSendClosedError",
  "QwpSendError",
  "QwpSendTimeoutError",
  "QwpSender",
  "QwpSenderCloseTimeoutError",
  "QwpSymbolDictionary",
  "QwpTableBuffer",
  "QwpTableWriter",
  "QwpUnrecoverableReplayDictionaryError",
  "QwpUpgradeError",
  "QwpWriterRowError",
  "addQwpDurableAckWebSocketProtocol",
  "binary",
  "bool",
  "byte",
  "char",
  "concatBytes",
  "createQwpDataLossSenderError",
  "createQwpProtocolViolationSenderError",
  "createQwpSenderError",
  "date",
  "decimal128",
  "decimal256",
  "decimal64",
  "decodeQwpContentEncoding",
  "decodeQwpEgressMessage",
  "decodeQwpEgressMessageWithQueryFlags",
  "decodeQwpFrame",
  "decodeQwpIngressResponse",
  "decodeQwpIngressServerInfo",
  "decodeQwpIngressSymbolDictionaryDelta",
  "decodeQwpVarint",
  "decodeUtf8",
  "decompressQwpZstdFrame",
  "defaultQwpSenderErrorHandler",
  "designatedTimestamp",
  "double",
  "doubleArray",
  "encodeQwpAcceptEncoding",
  "encodeQwpBinds",
  "encodeQwpCancel",
  "encodeQwpCredit",
  "encodeQwpDurableAckPollFrame",
  "encodeQwpFrame",
  "encodeQwpGorilla",
  "encodeQwpIngressCommitFrame",
  "encodeQwpIngressFrame",
  "encodeQwpIngressSymbolDictionaryFrame",
  "encodeQwpQueryRequest",
  "encodeQwpVarint",
  "encodeUtf8",
  "flattenQwpArray",
  "float32",
  "float64",
  "geohash",
  "int32",
  "int64",
  "ipv4",
  "isQwpDurableAckWebSocketProtocol",
  "long",
  "long256",
  "longArray",
  "qwpDefaultSenderErrorPolicy",
  "qwpGorillaSize",
  "qwpSenderErrorCategory",
  "qwpVarintSize",
  "readQwpVarint",
  "readQwpVarintNumber",
  "short",
  "symbol",
  "timestamp",
  "utf8Length",
  "uuid",
  "varchar",
  "writeQwpFrameHeader",
  "writeQwpVarint",
] as const;

/** Runtime names `@questdb/browser-client` adds to the shared barrel. */
const browserRuntimeContract = [
  "QwpBrowserSessionBootstrapError",
  "bootstrapQwpBrowserSession",
  "connectQwpBrowserClient",
  "connectQwpBrowserEgress",
  "connectQwpBrowserSender",
  "createQwpBrowserClient",
  "createQwpBrowserSender",
] as const;

/** QWP runtime names `@questdb/nodejs-client` adds to the shared barrel. */
const nodeRuntimeContract = [
  "QWP_ORPHAN_DRAIN_EVENT_KIND",
  "QWP_ORPHAN_FAILED_SENTINEL",
  "QWP_SF_BACKPRESSURE_POLICY",
  "QWP_SF_DURABILITY",
  // Only Node.js can read the upgrade response that confirms an owner.
  "QwpOwnedByMismatchError",
  "QwpReplayStoreAppendTimeoutError",
  "QwpReplayStoreBatchTooLargeError",
  "QwpReplayStoreCheckpointError",
  "QwpReplayStoreCorruptionError",
  "QwpReplayStoreError",
  "QwpReplayStoreFullError",
  "QwpReplayStoreLockLostError",
  "QwpReplayStoreLockUnprovableError",
  "QwpReplayStoreLockedError",
  "QwpReplayStoreQuarantinedError",
  "QwpReplayStoreSegmentTooLargeError",
  "QwpUdpDatagramTooLargeError",
  "QwpVersionMismatchError",
  "connectQwpNodeClient",
  "connectQwpNodeEgress",
  "connectQwpNodeSender",
  "connectQwpNodeUdpSender",
  "createQwpNodeClient",
  "createQwpNodeSender",
  "createQwpNodeUdpSender",
  "parseQwpNodeClientConfig",
  "retryQwpNodeOrphanSlot",
] as const;

/**
 * The pre-QWP ILP surface, which the Node root exports alongside QWP. Pinned
 * here because nothing else asserts it: `pnpm typecheck` follows source paths
 * rather than the barrel, so a dropped re-export line reaches npm silently.
 */
const ilpRuntimeContract = [
  "HttpTransport",
  "Sender",
  "SenderBufferV1",
  "SenderBufferV2",
  "SenderBufferV3",
  "SenderOptions",
  "TcpTransport",
  "UndiciTransport",
  "bigintToTwosComplementBytes",
  "createBuffer",
  "createTransport",
] as const;

/**
 * Compares an entry point's runtime exports with its contract in BOTH
 * directions.
 *
 * A presence-only loop pinned nothing against accidental additions: both roots
 * re-export the whole shared barrel with `export *`, so any new `export` under
 * `_qwp/**` landed on two published packages -- and under semver -- without a
 * single test noticing. Nothing else closes that: package-boundaries.e2e.ts
 * pins the `exports` subpaths in package.json, not the module's own names, and
 * public-api-contract.ts pins types rather than the export list.
 *
 * Widening the surface is therefore a deliberate edit here, and the diff on
 * these arrays is the review record of what became public.
 */
function assertRuntimeContract(
  module: Record<string, unknown>,
  ...contracts: readonly (readonly string[])[]
): void {
  const expected = contracts.flat().sort();
  for (const name of expected) {
    expect(module, `missing public runtime export ${name}`).toHaveProperty(
      name,
    );
  }
  expect(
    Object.keys(module).sort(),
    "undeclared public runtime export; add it to the contract deliberately",
  ).toEqual(expected);
}

describe("QWP public API contract", () => {
  it("keeps the documented shared runtime exports", () => {
    assertRuntimeContract(shared, sharedRuntimeContract);
  });

  it("keeps the documented browser runtime exports", () => {
    assertRuntimeContract(
      browser,
      sharedRuntimeContract,
      browserRuntimeContract,
    );
  });

  it("keeps the documented Node.js runtime exports", () => {
    assertRuntimeContract(
      node,
      sharedRuntimeContract,
      nodeRuntimeContract,
      ilpRuntimeContract,
    );
  });

  it("keeps the ingress session layer internal", () => {
    // As in the Java, Rust and Python clients, applications publish through a
    // sender. The session below it and the factories that return one are
    // internal, so re-exposing them has to remove this test rather than merely
    // extend the contract above.
    for (const api of [shared, browser, node]) {
      for (const name of [
        "QwpIngressSession",
        "connectQwpBrowserIngress",
        "connectQwpNodeIngress",
      ]) {
        expect(api, `${name} must stay internal`).not.toHaveProperty(name);
      }
    }
  });

  it("keeps the orphan drainer and the UDP session internal", () => {
    // As in the other QuestDB clients, orphan recovery is configured through
    // the store-and-forward options and observed through onOrphanDrainEvent,
    // and UDP rows are published through a sender. The drainer, its slot
    // scanner, and the UDP session with the factory that returned one are
    // internal, so re-exposing them has to remove this test rather than merely
    // extend the contract above.
    for (const name of [
      "QwpNodeOrphanDrainer",
      "QwpNodeUdpSession",
      "connectQwpNodeUdp",
      "scanQwpNodeOrphanSlots",
    ]) {
      expect(node, `${name} must stay internal`).not.toHaveProperty(name);
    }
  });

  it("keeps the store-and-forward journal internal", () => {
    // Store-and-forward is configured rather than constructed: storeAndForward
    // builds the journal, and no option takes another replay store. Its
    // policies, errors and data-loss reports stay public; re-exposing the
    // journal has to remove this test rather than merely extend the contract
    // above.
    expect(
      node,
      "QwpNodeFileReplayStore must stay internal",
    ).not.toHaveProperty("QwpNodeFileReplayStore");
  });

  it("keeps sender construction internal", () => {
    // Senders come from the runtime factories, the Node Sender and the pooled
    // clients. The factory below them is internal, and the constructor takes a
    // token only it holds, so a sender cannot be built over a session factory
    // from outside.
    for (const api of [shared, browser, node]) {
      expect(api, "createQwpSender must stay internal").not.toHaveProperty(
        "createQwpSender",
      );
      const construct = api.QwpSender as unknown as new (
        ...args: unknown[]
      ) => unknown;
      expect(() => new construct(async () => undefined)).toThrow(
        /must be created by a runtime factory/,
      );
    }
  });

  it("keeps query-session construction internal", () => {
    // A query session is the query API, so the class stays public, but it is
    // opened by connectQwp*Egress() and the pooled clients. The factories below
    // them are internal, the class has no static connect(), and its
    // constructor takes a token only the runtime adapters hold.
    for (const api of [shared, browser, node]) {
      for (const name of [
        "connectQwpEgressSession",
        "createQwpEgressSession",
      ]) {
        expect(api, `${name} must stay internal`).not.toHaveProperty(name);
      }
      expect(api.QwpEgressSession).not.toHaveProperty("connect");
      const construct = api.QwpEgressSession as unknown as new (
        ...args: unknown[]
      ) => unknown;
      expect(() => new construct({})).toThrow(
        /must be created by connectQwpNodeEgress\(\)/,
      );
    }
  });

  it("keeps the egress codec's transport and session helpers internal", () => {
    // The reconnecting transport reads each message's envelope without the
    // trailers only the session can interpret, and the session validates its
    // row-window options with the encoder's own check. Both live in the egress
    // codec, whose public names the barrel lists one by one.
    for (const api of [shared, browser, node]) {
      for (const name of [
        "decodeQwpEgressEnvelope",
        "validateQwpRowWindowBound",
      ]) {
        expect(api, `${name} must stay internal`).not.toHaveProperty(name);
      }
    }
  });

  it("keeps the raw connection helpers internal", () => {
    // Applications connect through a sender, a query session or the pooled
    // client, each of which opens its own connections. The raw WebSocket
    // connectors and endpoint walkers below them are internal, so re-exposing
    // them has to remove this test rather than merely extend the contract
    // above.
    for (const api of [shared, browser, node]) {
      for (const name of [
        "connectQwpBrowserWebSocket",
        "connectQwpNodeWebSocket",
        "createQwpBrowserConnectionFactory",
        "createQwpNodeConnectionFactory",
      ]) {
        expect(api, `${name} must stay internal`).not.toHaveProperty(name);
      }
    }
  });

  it("rejects out-of-int64 Gorilla timestamps through every public root", () => {
    for (const api of [shared, browser, node]) {
      expect(() => api.encodeQwpGorilla([1n << 63n])).toThrow(/signed int64/i);
    }
  });
});
