import { Sender } from "../../packages/nodejs-client/src";
import type {
  ExtraOptions,
  QwpExtraOptions,
  SenderBuffer,
  SenderTransport,
  TimestampUnit,
} from "../../packages/nodejs-client/src";
import {
  binary,
  char,
  date,
  decimal64,
  decimal128,
  decimal256,
  defaultQwpSenderErrorHandler,
  designatedTimestamp,
  double,
  doubleArray,
  geohash,
  ipv4,
  long,
  long256,
  longArray,
  symbol as qwpSymbol,
  uuid,
} from "../../packages/nodejs-client/src";
import {
  bootstrapQwpBrowserSession,
  connectQwpBrowserClient,
  connectQwpBrowserEgress,
  connectQwpBrowserSender,
} from "../../packages/browser-client/src";
import type {
  QwpBrowserAuthContext,
  QwpBrowserAuthProvider,
  QwpBrowserClientOptions,
  QwpBrowserIngressOptions,
  QwpBrowserSessionBootstrapOptions,
  QwpBrowserSessionBootstrapResult,
  QwpBrowserEgressOptions,
  QwpBrowserWebSocketOptions,
} from "../../packages/browser-client/src";
import {
  connectQwpNodeEgress,
  connectQwpNodeClient,
  connectQwpNodeSender,
  connectQwpNodeUdpSender,
  parseQwpNodeClientConfig,
  QWP_ERROR_SOURCE,
  QWP_QUERY_FLAG_VARIABLES,
  QwpOwnedByMismatchError,
  QwpUpgradeError,
  retryQwpNodeOrphanSlot,
} from "../../packages/nodejs-client/src";
import type {
  QwpNodeClientOptions,
  QwpNodeClientConfigOptions,
  QwpNodeEgressOptions,
  QwpNodeIngressOptions,
  QwpNodeUdpOptions,
  QwpNodeOrphanDrainEvent,
  QwpNodeReplayRecoveryEvent,
  QwpNodeStoreAndForwardOptions,
  QwpNodeWebSocketOptions,
} from "../../packages/nodejs-client/src";
import type {
  QwpClient,
  QwpClientPoolOptions,
  QwpEgressQueryOptions,
  QwpEgressSession,
  QwpEgressQueryError,
  QwpEgressRowWindowUnsupportedError,
  QwpEgressServiceAccountUnsupportedError,
  QwpEgressVariablesUnsupportedError,
  QwpEgressViewQuery,
  QwpErrorSource,
  QwpQueryCompletion,
  QwpQueryStats,
  QwpSenderError,
  QwpQueryLease,
  QwpResultBatchView,
  QwpResultBatchViewHandler,
  QwpResultRowView,
  QwpResultRowViewCallback,
  QwpServerInfoMessage,
  QwpSender,
  QwpTableWriter,
  QwpWriterRow,
} from "../../packages/nodejs-client/src";

// This file is part of the repository typecheck. Assignments deliberately
// capture the documented call shapes, so removing or changing a public
// signature fails compilation even though TypeScript types do not exist at
// runtime.
const browserSenderSignature: (
  options: QwpBrowserIngressOptions,
) => Promise<QwpSender> = connectQwpBrowserSender;

const defaultSenderErrorHandlerSignature: (error: QwpSenderError) => void =
  defaultQwpSenderErrorHandler;

const browserEgressSignature: (
  options: QwpBrowserEgressOptions,
  signal?: AbortSignal,
) => Promise<QwpEgressSession> = connectQwpBrowserEgress;

const bootstrapSignature: (
  options: QwpBrowserSessionBootstrapOptions,
) => Promise<QwpBrowserSessionBootstrapResult> = bootstrapQwpBrowserSession;

const browserClientSignature: (
  options: QwpBrowserClientOptions,
) => Promise<QwpClient> = connectQwpBrowserClient;

const nodeSenderSignature: (
  options: QwpNodeIngressOptions,
) => Promise<QwpSender> = connectQwpNodeSender;

const nodeUdpSenderSignature: (
  options: QwpNodeUdpOptions,
) => Promise<QwpSender> = connectQwpNodeUdpSender;

const nodeEgressSignature: (
  options: QwpNodeEgressOptions,
  signal?: AbortSignal,
) => Promise<QwpEgressSession> = connectQwpNodeEgress;

const nodeWebSocketOptionsContract: QwpNodeWebSocketOptions = {
  url: "wss://node-1.example/write/v4",
  connectTimeoutMs: 5_000,
  authTimeoutMs: 15_000,
};

const nodeClientSignature: (
  options: QwpNodeClientOptions,
) => Promise<QwpClient> = connectQwpNodeClient;

const nodeClusterClientSignature: (
  configurationString: string,
  extraOptions?: QwpNodeClientConfigOptions,
) => Promise<QwpClient> = connectQwpNodeClient;

const nodeClusterParserSignature: (
  configurationString: string,
  extraOptions?: QwpNodeClientConfigOptions,
) => QwpNodeClientOptions = parseQwpNodeClientConfig;

const poolOptionsContract: QwpClientPoolOptions = {
  senderPoolMin: 1,
  senderPoolMax: 2,
  queryPoolMin: 1,
  queryPoolMax: 8,
  acquireTimeoutMs: 5_000,
  idleTimeoutMs: 60_000,
  maxLifetimeMs: 30 * 60_000,
  housekeepingIntervalMs: 5_000,
};

const nodeOrphanRetrySignature: (directory: string) => Promise<void> =
  retryQwpNodeOrphanSlot;

const nodeStoreAndForwardContract: QwpNodeStoreAndForwardOptions = {
  directory: "/tmp/qwp-public-api-contract",
  maxSegmentBytes: 4 * 1024 * 1024,
  durability: "periodic",
  checkpointIntervalMs: 5_000,
  backpressurePolicy: "wait",
  appendDeadlineMs: 30_000,
  drainOrphans: true,
  maxBackgroundDrainers: 2,
  orphanScanIntervalMs: 30_000,
  onOrphanDrainEvent: (event: QwpNodeOrphanDrainEvent) => void event.metrics,
  onRecoveryQuarantine: (event: QwpNodeReplayRecoveryEvent) =>
    void event.quarantineDirectory,
};

const queryOptionsContract: QwpEgressQueryOptions = {
  onFailoverReset: (event) => void event.requestId,
  initialCredit: 1024,
  autoCredit: true,
  timeoutMs: 30_000,
  resetDictionary: true,
  binds: (binds) => binds.setVarchar(0, "ETH-USD"),
  errorPosition: true,
  stats: true,
  countRows: true,
  designatedTimestamp: true,
  omitBinaryValues: true,
  skipRows: 100,
  maxRows: 50n,
  serviceAccount: "analytics",
};

// What the query-details options report: the error's position, and the
// statistics, whole-result row count and designated timestamp on the
// completion.
function queryDetailsContract(
  completion: QwpQueryCompletion,
  error: QwpEgressQueryError,
  unsupported: QwpEgressRowWindowUnsupportedError,
): void {
  const stats: QwpQueryStats | undefined = completion.stats;
  const rowCount: bigint | undefined =
    completion.kind === "result-end" ? completion.rowCount : undefined;
  const designatedTimestamp: number | undefined =
    completion.kind === "result-end"
      ? completion.designatedTimestamp
      : undefined;
  const timings: readonly bigint[] = stats
    ? [
        stats.compileNanos,
        stats.executeNanos,
        stats.countNanos,
        stats.clientWaitNanos,
      ]
    : [];
  const jitCompiled: boolean | undefined = stats?.jitCompiled;
  const position: number | undefined = error.position;
  const unsupportedRequestId: bigint = unsupported.requestId;
  void rowCount;
  void designatedTimestamp;
  void timings;
  void jitCompiled;
  void position;
  void unsupportedRequestId;
}

// The service account a session, a lease and a query run as, and what a
// server that cannot read it reports.
function serviceAccountContract(
  session: QwpEgressSession,
  lease: QwpQueryLease,
  error: QwpEgressQueryError,
  unsupported: QwpEgressServiceAccountUnsupportedError,
  completion: QwpQueryCompletion,
): void {
  const sessionAccount: string | null = session.serviceAccount;
  const leaseAccount: string | null = lease.serviceAccount;
  session.setServiceAccount("analytics");
  session.setServiceAccount(null);
  lease.setServiceAccount("analytics");
  lease.setServiceAccount(null);
  const asUser: QwpEgressQueryOptions = { serviceAccount: null };
  const reported: string | undefined = completion.serviceAccount;
  const errorReported: string | undefined = error.serviceAccount;
  const refusedAccount: string = unsupported.serviceAccount;
  const refusedRequestId: bigint = unsupported.requestId;
  void sessionAccount;
  void leaseAccount;
  void asUser;
  void reported;
  void errorReported;
  void refusedAccount;
  void refusedRequestId;
}

// The variables a query declares outside its SQL text, where an error the
// server reports lies, and what a server that cannot read them reports.
function variablesContract(
  error: QwpEgressQueryError,
  unsupported: QwpEgressVariablesUnsupportedError,
): void {
  const declared: QwpEgressQueryOptions = { variables: "@lo := 10" };
  const none: QwpEgressQueryOptions = { variables: null };
  const source: QwpErrorSource | undefined = error.errorSource;
  const inVariables: boolean = source === QWP_ERROR_SOURCE.VARIABLES;
  const refusedRequestId: bigint = unsupported.requestId;
  const flag: number = QWP_QUERY_FLAG_VARIABLES;
  void declared;
  void none;
  void inVariables;
  void refusedRequestId;
  void flag;
}

// The query session's own options travel in each runtime's egress options.
const egressSessionOptionsContract: QwpNodeEgressOptions = {
  url: "wss://node-1.example/read/v1",
  initialCredit: 256 * 1024,
  bufferPoolSize: 4,
  queryTimeoutMs: 30_000,
  cancelDrainTimeoutMs: 5_000,
  maxBatchRows: 4096,
};

const fixedConnectionIngressContract: QwpNodeIngressOptions = {
  url: "wss://node-1.example/write/v4",
  autoFlushRows: 1_000,
  transactional: true,
  gorilla: false,
  symbolDictionary: "full",
  reconnect: false,
  connectionListenerInboxCapacity: 64,
  errorInboxCapacity: 256,
  onSenderError: (error: QwpSenderError) =>
    void [
      error.category,
      error.appliedPolicy,
      error.fromFsn,
      error.toFsn,
      error.quarantinedPath,
    ],
};

const memoryReplayIngressContract: QwpBrowserIngressOptions = {
  url: "wss://node-1.example/write/v4",
  memoryReplayMaxBytes: 128 * 1024 * 1024,
  memoryReplayAppendDeadlineMs: 30_000,
  initialConnectMode: "async",
};

const fixedConnectionEgressContract: QwpBrowserEgressOptions = {
  url: "wss://node-1.example/read/v1",
  reconnect: false,
};

const browserEgressOptionsContract: QwpBrowserEgressOptions = {
  url: "wss://node-1.example/read/v1",
  failoverUrls: ["wss://node-2.example/read/v1"],
  target: "replica",
  zone: "eu-west-1a",
  maxBatchRows: 512,
  queryTimeoutMs: 30_000,
  reconnect: { failoverMaxAttempts: 3 },
};

const browserClusterOptionsContract: QwpBrowserWebSocketOptions = {
  url: "wss://node-1.example/qdb",
  failoverUrls: ["wss://node-2.example/qdb"],
  connectTimeoutMs: 5_000,
  sessionBootstrap: {
    authentication: { type: "bearer", token: "oidc-token" },
  },
};

// A provider may return the credential directly or through a promise, and may
// ignore its context; the signal is always an AbortSignal.
const browserAuthProviderContract: QwpBrowserAuthProvider = async (
  context: QwpBrowserAuthContext,
) => {
  const signal: AbortSignal = context.signal;
  void signal;
  return { type: "bearer", token: "oidc-access-token" };
};

const browserAuthOptionsContracts: readonly QwpBrowserWebSocketOptions[] = [
  {
    url: "wss://node-1.example/write/v4",
    auth: { type: "bearer", token: "rest-token" },
  },
  {
    url: "wss://node-1.example/write/v4",
    auth: { type: "basic", username: "admin", password: "quest" },
  },
  { url: "wss://node-1.example/write/v4", auth: browserAuthProviderContract },
  {
    url: "wss://node-1.example/write/v4",
    auth: () => ({ type: "bearer", token: "rest-token" }),
  },
];

const browserClusterAuthContract: QwpBrowserClientOptions = {
  cluster: {
    url: "wss://node-1.example/qdb",
    auth: browserAuthProviderContract,
  },
};

const browserClientOptionsContract: QwpBrowserClientOptions = {
  cluster: browserClusterOptionsContract,
  ingress: {
    requestDurableAck: true,
    ownedBy: "ingest_team",
    ingressNegotiationTimeoutMs: 1_000,
    autoFlushRows: 1_000,
    ackTimeoutMs: 30_000,
  },
  egress: {
    target: "replica",
    zone: "eu-west-1a",
    compression: "zstd",
    maxBatchRows: 512,
    queryTimeoutMs: 30_000,
  },
  pool: poolOptionsContract,
};

// The cluster owns the endpoints and authentication on both runtimes.
const browserClusterOwnedContract: QwpBrowserClientOptions = {
  cluster: browserClusterOptionsContract,
  // @ts-expect-error url belongs to cluster.
  ingress: { url: "wss://node-3.example/write/v4" },
  // @ts-expect-error auth belongs to cluster.
  egress: { auth: browserAuthProviderContract },
};

const nodeClientOptionsContract: QwpNodeClientOptions = {
  cluster: {
    url: "wss://node-1.example",
    failoverUrls: ["wss://node-2.example"],
    authorization: "Bearer token",
    connectTimeoutMs: 5_000,
  },
  ingress: {
    requestDurableAck: true,
    ownedBy: "ingest_team",
    autoFlushRows: 1_000,
    initialConnectMode: "async",
    storeAndForward: { directory: "/tmp/qwp-public-api-contract" },
  },
  egress: { target: "replica", compression: "zstd", queryTimeoutMs: 30_000 },
  pool: poolOptionsContract,
  lazyConnect: true,
};

const nodeClusterOwnedContract: QwpNodeClientOptions = {
  cluster: { url: "wss://node-1.example" },
  // @ts-expect-error authorization belongs to cluster.
  egress: { authorization: "Bearer other" },
};

// The journal has no startup policy of its own; initialConnectMode is the
// ingress options' alone.
const nodeStoreStartupContract: QwpNodeStoreAndForwardOptions = {
  directory: "/tmp/qwp-public-api-contract",
  // @ts-expect-error initialConnectMode is an ingress option.
  initialConnectMode: "async",
};

// Durable ACK is negotiated on /write/v4 only, so it is not a shared or an
// egress option on either runtime.
const browserEgressDurableAckContract: QwpBrowserEgressOptions = {
  url: "wss://node-1.example/read/v1",
  // @ts-expect-error requestDurableAck is ingress-only.
  requestDurableAck: true,
};

const nodeEgressDurableAckContract: QwpNodeEgressOptions = {
  url: "wss://node-1.example/read/v1",
  // @ts-expect-error requestDurableAck is ingress-only.
  requestDurableAck: true,
};

// A query session creates nothing, so only ingress names an owner, on either
// runtime, and neither runtime shares it between the sides.
const nodeEgressOwnedByContract: QwpNodeEgressOptions = {
  url: "wss://node-1.example/read/v1",
  // @ts-expect-error ownedBy is ingress-only.
  ownedBy: "ingest_team",
};

const browserEgressOwnedByContract: QwpBrowserEgressOptions = {
  url: "wss://node-1.example/read/v1",
  // @ts-expect-error ownedBy is ingress-only.
  ownedBy: "ingest_team",
};

const nodeClusterOwnedByContract: QwpNodeClientOptions = {
  // @ts-expect-error ownedBy is an ingress option.
  cluster: { url: "wss://node-1.example", ownedBy: "ingest_team" },
};

const nodeIngressOwnedByContract: QwpNodeIngressOptions = {
  url: "wss://node-1.example/write/v4",
  ownedBy: "ingest_team",
};

const browserIngressOwnedByContract: QwpBrowserIngressOptions = {
  url: "wss://node-1.example/write/v4",
  ownedBy: "ingest_team",
};

// Node.js confirms the owner on the upgrade, and reports a server that does
// not as a capability mismatch naming the owner; any rejected upgrade carries
// the reason the server gave.
function ownedByFailureContract(
  mismatch: QwpOwnedByMismatchError,
  rejected: QwpUpgradeError,
): void {
  const upgradeFailure: QwpUpgradeError = mismatch;
  const ownedBy: string = mismatch.ownedBy;
  const reason: string | undefined = rejected.reason;
  void upgradeFailure;
  void ownedBy;
  void reason;
}

// Only the primary accepts writes, and ingress reaches it through the 421 each
// replica answers the upgrade with, so target and zone route queries alone.
const nodeIngressRoutingContract: QwpNodeIngressOptions = {
  url: "wss://node-1.example/write/v4",
  // @ts-expect-error target routes query sessions only.
  target: "primary",
};

const browserIngressRoutingContract: QwpBrowserIngressOptions = {
  url: "wss://node-1.example/write/v4",
  // @ts-expect-error zone routes query sessions only.
  zone: "eu-west-1a",
};

const nodeClientIngressRoutingContract: QwpNodeClientOptions = {
  cluster: { url: "wss://node-1.example" },
  // @ts-expect-error target routes query sessions only.
  ingress: { target: "replica" },
};

const senderRoutingContract: QwpExtraOptions = {
  // @ts-expect-error A Sender has no query session for zone to route.
  webSocket: { zone: "eu-west-1a" },
};

const nodeClientConfigOptionsContract: QwpNodeClientConfigOptions = {
  cluster: {
    clientId: "typescript/contract",
    // @ts-expect-error requestDurableAck is an ingress option.
    requestDurableAck: true,
  },
  ingress: {
    requestDurableAck: true,
    autoFlushRows: 1_000,
    storeAndForward: { directory: "/tmp/qwp-public-api-contract" },
  },
  egress: { target: "replica", compression: "zstd", initialCredit: 1024 },
  pool: poolOptionsContract,
  lazyConnect: true,
};

const nodeEgressOptionsContract: QwpNodeEgressOptions = {
  url: "wss://node-1.example/read/v1",
  failoverUrls: ["wss://node-2.example/read/v1"],
  target: "primary",
  maxBatchRows: 512,
};

const qwpExtraOptionsContract: QwpExtraOptions = {
  webSocket: {
    requestDurableAck: true,
    ownedBy: "ingest_team",
    initialConnectMode: "sync",
    storeAndForward: {
      directory: "/tmp/qwp-public-api-contract",
      catchUpCapGapMinEscalationWindowMs: 300_000,
    },
    transactional: true,
    autoFlushBytes: 4 * 1024 * 1024,
    maxNameLength: 255,
    closeFlushTimeoutMs: 5_000,
    reconnect: { reconnectMaxDurationMs: 30_000 },
  },
  udp: {
    maxDatagramSize: 1_400,
    multicastTtl: 1,
    autoFlushRows: 100,
  },
};

function senderSequenceContract(sender: QwpSender): void {
  const published: Promise<bigint> = sender.flushAndGetSequence();
  const drained: Promise<boolean> = sender.flushAndWait(5_000);
  const drainedByDefault: Promise<boolean> = sender.flushAndWait();
  const senderWait: Promise<boolean> = sender.waitForAck(0n, 5_000);
  const senderCheck: Promise<boolean> = sender.waitForAck(0n, 0);
  const senderPublished: bigint = sender.publishedSequence;
  const senderAcked: bigint = sender.ackedSequence;
  void published;
  void drained;
  void drainedByDefault;
  void senderWait;
  void senderCheck;
  void senderPublished;
  void senderAcked;
}

/**
 * The pre-QWP ILP type-only exports.
 *
 * `public-api.test.ts` closes the runtime half of both barrels by comparing
 * `Object.keys` in both directions, but a type-only re-export has no runtime
 * key, so nothing named these. Deleting their lines from
 * `packages/nodejs-client/src/index.ts` removed them from the published
 * declarations while every gate stayed green -- the exact silent loss the
 * runtime contract exists to prevent. Naming them here puts them behind
 * `typecheck` and `typecheck:dist`.
 */
function ilpTypeExportContract(
  buffer: SenderBuffer,
  transport: SenderTransport,
  unit: TimestampUnit,
): void {
  const rowClosed: SenderBuffer = buffer.timestampColumn("ts", 0n, unit);
  const sent: Promise<boolean> = transport.send(buffer.toBufferNew());
  void rowClosed;
  void sent;
}

function rootSenderSequenceContract(sender: Sender): void {
  const cancelled: Sender = sender.cancelRow();
  const published: Promise<bigint> = sender.flushAndGetSequence();
  const drained: Promise<boolean> = sender.flushAndWait(5_000);
  const wait: Promise<boolean> = sender.waitForAck(0n, 5_000);
  const publishedWatermark: bigint = sender.publishedSequence;
  const ackedWatermark: bigint = sender.ackedSequence;
  void cancelled;
  void published;
  void drained;
  void wait;
  void publishedWatermark;
  void ackedWatermark;
}

function compiledWriterContract(sender: QwpSender, rootSender: Sender): void {
  const schema = {
    symbol: qwpSymbol(),
    price: double(),
    quantity: long(),
    timestamp: designatedTimestamp("ns"),
  } as const;
  const writer: QwpTableWriter<typeof schema> = sender.writer("trades", schema);
  const row: QwpWriterRow<typeof schema> = {
    symbol: "ETH-USD",
    price: 2_615.54,
    quantity: 42n,
    timestamp: 1_723_000_000_000_000_000n,
  };
  const single: Promise<void> = writer.row(row);
  const batch: Promise<void> = writer.rows([row]);
  const rootWriter: QwpTableWriter<typeof schema> = rootSender.writer(
    "trades",
    schema,
  );
  // @ts-expect-error The designated timestamp is required.
  void writer.row({ price: 1 });
  // @ts-expect-error LONG values are bigint, not number.
  void writer.row({ quantity: 42, timestamp: 1n });
  void single;
  void batch;
  void rootWriter;
}

function compiledWriterTypeContract(sender: QwpSender): void {
  const schema = {
    created_date: date(),
    letter: char(),
    payload: binary(),
    id: uuid(),
    hash: long256(),
    ip: ipv4(),
    location: geohash(20),
    price: decimal64(4),
    wide_price: decimal128(2),
    widest_price: decimal256(0),
    samples: doubleArray(),
    counters: longArray(),
    timestamp: designatedTimestamp("ns"),
  } as const;
  const writer: QwpTableWriter<typeof schema> = sender.writer("typed", schema);
  const row: QwpWriterRow<typeof schema> = {
    created_date: 1_700_000_000_000n,
    letter: "Q",
    payload: Uint8Array.of(1, 2, 3),
    id: "123e4567-e89b-12d3-a456-426614174000",
    hash: "0x0102",
    ip: "192.168.0.1",
    location: "u33d",
    price: "123.4500",
    wide_price: 1_234n,
    widest_price: { unscaled: 42n, scale: 0 },
    samples: [
      [1.5, 2.5],
      [3.5, 4.5],
    ],
    counters: [1n, 2n, 3n],
    timestamp: 1_723_000_000_000_000_000n,
  };
  // Egress-shaped values are accepted without casts.
  const egressShaped: QwpWriterRow<typeof schema> = {
    id: { low: 1n, high: 2n },
    hash: { words: [1n, 2n, 3n, 4n] },
    location: { bits: 7n, precisionBits: 20 },
    price: { unscaled: 1_234_500n, scale: 4 },
    samples: { dimensions: [2, 2], values: [1, 2, 3, 4] },
    timestamp: 1_723_000_001_000_000_000n,
  };
  // @ts-expect-error BINARY values are bytes, not number arrays.
  void writer.row({ payload: [1, 2, 3], timestamp: 1n });
  // @ts-expect-error CHAR values are strings.
  void writer.row({ letter: 7, timestamp: 1n });
  void writer.rows([row, egressShaped]);
}

function queryViewContract(
  session: QwpEgressSession,
  lease: QwpQueryLease,
): void {
  const sessionServerInfo: QwpServerInfoMessage | undefined =
    session.serverInfo;
  const leaseServerInfo: QwpServerInfoMessage | undefined = lease.serverInfo;
  const handler: QwpResultBatchViewHandler = (batch, query) => {
    const typedBatch: QwpResultBatchView = batch;
    const requestId: bigint = query.requestId;
    const completionWait: Promise<boolean> = query.awaitCompletion(1_000);
    const done: boolean = query.isDone();
    // Completion depends on this awaited callback settling, so it is exposed
    // only on the queryViews() return value.
    // @ts-expect-error completion is not callback-safe
    void query.completion;
    const rawValues: Uint8Array | undefined = batch.column(0).valuesBytes();
    const directRow: QwpResultRowView = batch.row(0);
    const rowCallback: QwpResultRowViewCallback = (row) => {
      const rowIndex: number = row.rowIndex;
      const value: bigint = row.getLong(0);
      void rowIndex;
      void value;
    };
    batch.forEachRow(rowCallback);
    void typedBatch;
    void requestId;
    void completionWait;
    void done;
    void rawValues;
    void directRow;
  };
  const direct: Promise<QwpEgressViewQuery> = session.queryViews(
    "select * from trades",
    handler,
  );
  const pooled: Promise<QwpEgressViewQuery> = lease.queryViews(
    "select * from trades",
    handler,
  );
  void direct;
  void pooled;
  void sessionServerInfo;
  void leaseServerInfo;
}

const rootExtraOptionsContract: ExtraOptions = {
  qwp: qwpExtraOptionsContract,
};

void browserSenderSignature;
void defaultSenderErrorHandlerSignature;
void memoryReplayIngressContract;
void browserEgressSignature;
void bootstrapSignature;
void browserClientSignature;
void nodeSenderSignature;
void nodeUdpSenderSignature;
void nodeEgressSignature;
void nodeWebSocketOptionsContract;
void nodeClientSignature;
void poolOptionsContract;
void nodeOrphanRetrySignature;
void nodeStoreAndForwardContract;
void queryOptionsContract;
void queryDetailsContract;
void serviceAccountContract;
void variablesContract;
void egressSessionOptionsContract;
void fixedConnectionIngressContract;
void fixedConnectionEgressContract;
void browserEgressOptionsContract;
void browserAuthOptionsContracts;
void browserClusterAuthContract;
void browserClientOptionsContract;
void browserClusterOwnedContract;
void nodeClientOptionsContract;
void nodeClusterOwnedContract;
void nodeStoreStartupContract;
void browserEgressDurableAckContract;
void nodeEgressDurableAckContract;
void nodeEgressOwnedByContract;
void browserEgressOwnedByContract;
void nodeClusterOwnedByContract;
void nodeIngressOwnedByContract;
void browserIngressOwnedByContract;
void ownedByFailureContract;
void nodeIngressRoutingContract;
void browserIngressRoutingContract;
void nodeClientIngressRoutingContract;
void senderRoutingContract;
void nodeClientConfigOptionsContract;
void nodeEgressOptionsContract;
void rootExtraOptionsContract;
void senderSequenceContract;
void rootSenderSequenceContract;
void compiledWriterContract;
void compiledWriterTypeContract;
void queryViewContract;
void Sender;
void ilpTypeExportContract;
