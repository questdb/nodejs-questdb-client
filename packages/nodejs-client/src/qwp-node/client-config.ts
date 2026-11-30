import { readFileSync } from "node:fs";
import { Agent as HttpsAgent } from "node:https";
import type {
  QwpNodeClientConfigOptions,
  QwpNodeClientOptions,
  QwpNodeEgressOptions,
  QwpNodeIngressOptions,
  QwpNodeStoreAndForwardOptions,
  QwpNodeWebSocketOptions,
} from "../qwp";
import type { Logger } from "../logging";
import type { QwpClientPoolOptions } from "../../../client-core/src/_qwp/client";
import type { QwpEgressSessionOptions } from "../../../client-core/src/_qwp/egress-session";
import {
  QWP_DEFAULT_INGRESS_RECONNECT_OPTIONS,
  selectsQwpSyncInitialConnect,
  validateQwpInitialConnectMode,
} from "../../../client-core/src/_qwp/_internal/reconnecting-ingress-connection";
import { QWP_DEFAULT_EGRESS_RECONNECT_OPTIONS } from "../../../client-core/src/_qwp/_internal/reconnecting-egress-connection";
import {
  validateQwpEgressReconnectBackoffs,
  validateQwpIngressReconnectBackoffs,
} from "../../../client-core/src/_qwp/_internal/reconnect-backoff";
import { assertUniformQwpEndpointScheme } from "../../../client-core/src/_qwp/_internal/failover";
import {
  assertKnownQwpOptionSections,
  assertNoQwpIngressRouting,
} from "../../../client-core/src/_qwp/_internal/option-sections";
import {
  qwpClusterEndpoint,
  type QwpClusterRoute,
} from "../../../client-core/src/_qwp/_internal/cluster-endpoint";
import {
  exceedsQwpTimerCeiling,
  QWP_MAX_TIMER_DELAY_MS,
} from "../../../client-core/src/_qwp/_internal/timer-bounds";
import {
  qwpSegmentFileSize,
  QWP_MAX_SEGMENT_BYTES,
  QWP_SF_DEFAULTS,
} from "./file-replay-store";
import {
  assertNoQwpOwnedByHeaderConflict,
  validateQwpOwnedBy,
} from "../../../client-core/src/_qwp/owned-by";
import type { QwpIngressSessionOptions } from "../../../client-core/src/_qwp/ingress-session";
import type { QwpSenderOptions } from "../../../client-core/src/_qwp/sender";
import {
  QWP_INITIAL_CONNECT_MODE,
  type QwpEgressReconnectOptions,
  type QwpIngressReconnectOptions,
  type QwpInitialConnectMode,
  type QwpTarget,
} from "../../../client-core/src/_qwp/transport";
import { validateQwpWebSocketAgent } from "./websocket-agent";

const DEFAULT_QWP_PORT = 9000;
const MAX_BATCH_ROWS = 1_048_576;
const DEFAULT_CLOSE_FLUSH_TIMEOUT_MS = 5_000;

/**
 * @internal The journal slot a sender names when neither `sender_id` nor the
 * typed `senderId` does: `<sf_dir>/default`, or `default-<slot>` for a pooled
 * sender.
 */
export const QWP_DEFAULT_SENDER_ID = "default";

/**
 * Legacy ILP keys that are not part of the QWP vocabulary. They are rejected
 * like any other unknown key, with the same relocation hint the Java client
 * gives, so a connect string behaves identically across QuestDB clients.
 */
const RELOCATED_HINTS = new Map([
  ["retry_timeout", "(use reconnect_max_duration_millis on ws/wss)"],
  [
    "protocol_version",
    "(QWP negotiates the protocol version during the WebSocket upgrade)",
  ],
  ["init_buf_size", "(applies to legacy http/tcp transports only)"],
  ["max_buf_size", "(applies to legacy http/tcp transports only)"],
  ["request_timeout", "(applies to legacy http/tcp transports only)"],
  ["request_min_throughput", "(applies to legacy http/tcp transports only)"],
  ["tls_ca", "(use tls_roots on ws/wss)"],
  ["max_datagram_size", "(applies to the legacy udp transport only)"],
  ["multicast_ttl", "(applies to the legacy udp transport only)"],
]);

/**
 * @internal Every key a ws/wss connect string may carry, shared with the other
 * QuestDB clients. Exported so the QWP.md reference can be tested against it.
 */
export const QWP_SUPPORTED_CONFIG_KEYS: ReadonlySet<string> = new Set([
  "addr",
  "username",
  "password",
  "user",
  "pass",
  "token",
  "tls_verify",
  "tls_roots",
  "tls_roots_password",
  "auth_timeout_ms",
  "connect_timeout",
  "auto_flush",
  "auto_flush_bytes",
  "auto_flush_interval",
  "auto_flush_rows",
  "close_flush_timeout_millis",
  "drain_orphans",
  "durable_ack_keepalive_interval_millis",
  "initial_connect_retry",
  "max_background_drainers",
  "max_frame_rejections",
  "poison_min_escalation_window_millis",
  "catch_up_cap_gap_min_escalation_window_millis",
  "reconnect_initial_backoff_millis",
  "reconnect_max_backoff_millis",
  "reconnect_max_duration_millis",
  "request_durable_ack",
  "owned_by",
  "sf_append_deadline_millis",
  "sf_dir",
  "sf_durability",
  "sf_max_total_bytes",
  "sf_sync_interval_millis",
  "transaction",
  "target",
  "failover",
  "failover_max_attempts",
  "failover_backoff_initial_ms",
  "failover_backoff_max_ms",
  "failover_max_duration_ms",
  "max_batch_rows",
  "initial_credit",
  "query_timeout_ms",
  "buffer_pool_size",
  "compression",
  "compression_level",
  "client_id",
  "zone",
  "sender_pool_min",
  "sender_pool_max",
  "query_pool_min",
  "query_pool_max",
  "acquire_timeout_ms",
  "query_close_timeout_ms",
  "idle_timeout_ms",
  "max_lifetime_ms",
  "housekeeper_interval_ms",
  "lazy_connect",
  "connection_listener_inbox_capacity",
  "error_inbox_capacity",
  "max_name_len",
  "sender_id",
  "sf_max_segment_bytes",
  // Reserved by the shared QWP configuration vocabulary. They are accepted
  // as intentional no-ops until the JavaScript client exposes these policies.
  "on_internal_error",
  "on_parse_error",
  "on_schema_error",
  "on_security_error",
  "on_server_error",
  "on_write_error",
]);

/**
 * Keys only the combined client can act on. They configure the egress session
 * and the connection pools, and a `Sender` builds neither.
 *
 * `Sender.fromConfig("ws::...")` parses and validates the whole shared QWP
 * vocabulary and then keeps only the resolved ingress options, so every one of
 * these used to be accepted and silently dropped. The parser rejects an
 * unknown key, so accepting a known one that does nothing is the outlier --
 * the same reasoning validateUdpUnsupportedOptions() already applies on the
 * ILP side.
 *
 * `drain_orphans` and the store-and-forward keys are deliberately absent:
 * ingress honours them.
 *
 * `target` and `zone` are listed: they route query sessions only, as in the
 * Java client, whose sender accepts and ignores both. QuestDB accepts writes
 * on the primary alone -- a replica, or a primary still catching up, answers
 * the `/write/v4` upgrade with 421 and the ingress sweep moves on -- so there
 * is nothing for a sender to route. Applying them to ingress was worse than
 * inert: `target=replica`, the usual read-scaling setting, made the sweep
 * refuse the primary it had found and left the sender nowhere to connect.
 *
 * `lazy_connect` is listed although it shapes ingress startup, because every
 * QuestDB client scopes it to the pooled facade: the Java `QuestDB` facade and
 * the Rust and Python pools apply it, and their standalone senders accept and
 * ignore it. A Sender honouring it started in the background where the same
 * string started fail-fast everywhere else, and it rejected pool combinations
 * -- `query_pool_min=1` -- that no standalone sender reads. A Sender that has
 * to start without a server sets `initial_connect_retry=async` instead.
 *
 * The `failover*` keys are not among those. QWP.md scopes them to egress, and
 * parseEgressReconnect() is their only reader, so they reach the `egress`
 * section and nothing else -- the same discarded section `initial_credit` lands in.
 * Listing them here alongside it was the omission: ingress endpoint sweeping
 * is unconditional and reads none of them, so a Sender given a cluster string
 * that tuned or disabled failover applied none of it and said nothing, while
 * the pool key beside it warned.
 */
const QWP_CLIENT_ONLY_CONFIG_KEYS: ReadonlySet<string> = new Set([
  "acquire_timeout_ms",
  "buffer_pool_size",
  "compression",
  "compression_level",
  "failover",
  "failover_backoff_initial_ms",
  "failover_backoff_max_ms",
  "failover_max_attempts",
  "failover_max_duration_ms",
  "housekeeper_interval_ms",
  "idle_timeout_ms",
  "initial_credit",
  "lazy_connect",
  "max_batch_rows",
  "max_lifetime_ms",
  "query_close_timeout_ms",
  "query_pool_max",
  "query_pool_min",
  "query_timeout_ms",
  "sender_pool_max",
  "sender_pool_min",
  "target",
  "zone",
]);

/**
 * Warns about connect-string keys a standalone `Sender` cannot honour.
 *
 * Warned rather than rejected on purpose. One connect string is meant to be
 * usable with both entry points -- that is what the shared vocabulary is for,
 * and `Sender.fromConfig` is tested against a full-vocabulary cluster string --
 * so a client-only key here is not a mistake the way an unknown key is. It was
 * still applied to nothing without a word, which is the part worth fixing.
 */
export function warnUnsupportedQwpSenderKeys(
  configurationString: string,
  logger: Logger,
): void {
  const unsupported = [
    ...parseConfigurationString(configurationString).values.keys(),
  ]
    .filter((key) => QWP_CLIENT_ONLY_CONFIG_KEYS.has(key))
    .sort();
  if (unsupported.length === 0) return;
  logger(
    "warn",
    `Sender ignores QWP configuration key${unsupported.length > 1 ? "s" : ""}: ${unsupported.join(", ")}; ` +
      "they configure QWP egress and the connection pools, which only connectQwpNodeClient() builds" +
      (unsupported.includes("lazy_connect")
        ? "; set initial_connect_retry=async for a Sender that must start without a server"
        : ""),
  );
}

interface ParsedConfig {
  readonly schema: "ws" | "wss";
  readonly values: ReadonlyMap<string, readonly string[]>;
}

/**
 * The entry point a connect string configures: the pooled facade, or a
 * standalone `Sender`, which validates the pool-level `lazy_connect` flag but
 * does not act on it.
 */
export type QwpNodeConfigScope = "client" | "sender";

/** Parses one ws/wss cluster string into the combined Node facade options. */
export function resolveQwpNodeClientConfig(
  configurationString: string,
  extraOptions: QwpNodeClientConfigOptions = {},
  scope: QwpNodeConfigScope = "client",
): QwpNodeClientOptions {
  assertKnownQwpOptionSections(
    "QWP client override",
    extraOptions,
    QWP_NODE_CLIENT_SECTIONS,
  );
  const parsed = parseConfigurationString(configurationString);
  const value = (key: string): string | undefined =>
    parsed.values.get(key)?.[0];
  const endpoints = parseEndpoints(parsed);
  // Validated for both entry points; only the pooled client acts on it.
  const configuredLazyConnect =
    optionalCaseInsensitiveBoolean(value("lazy_connect"), "lazy_connect") ??
    false;
  const lazyConnect =
    scope === "client" && (extraOptions.lazyConnect ?? configuredLazyConnect);
  // Parsed this early so an invalid mode is the error a caller sees first.
  const explicitInitialConnectMode = optionalInitialConnectMode(
    value("initial_connect_retry"),
  );

  validateAuthentication(parsed.values);
  validateTls(parsed);

  const authorization = createAuthorization(parsed.values);
  if (
    authorization !== undefined &&
    extraOptions.cluster?.authorization !== undefined
  ) {
    throw new Error(
      "a custom QWP authorization cannot be combined with 'username'/'password' or 'token'; supply only one",
    );
  }
  const configuredAgent = createTlsAgent(parsed);
  const callerAgent = extraOptions.cluster?.agent;
  if (callerAgent && configuredAgent) {
    // configuredAgent is built only when tls_verify/tls_roots were set, and a
    // caller agent is the WebSocket upgrade's sole TLS channel. Preferring the
    // caller agent here silently dropped the verification those keys asked for.
    // Reject the ambiguous combination rather than quietly discarding either.
    throw new Error(
      "a custom QWP WebSocket agent cannot be combined with tls_verify, tls_roots, or tls_roots_password; configure TLS on the agent itself",
    );
  }
  if (configuredAgent) {
    // The same combination on one side: its agent replaces the cluster's on
    // that side alone, so the string's verification would silently apply to
    // the other side only.
    for (const side of ["ingress", "egress"] as const) {
      if (!extraOptions[side]?.agent) continue;
      throw new Error(
        `a custom QWP WebSocket agent cannot be combined with tls_verify, tls_roots, or tls_roots_password; ${side}.agent would replace them for ${side} alone, so configure TLS on the agent itself`,
      );
    }
  }
  const agent =
    validateQwpWebSocketAgent(callerAgent, parsed.schema === "wss") ??
    configuredAgent;

  const cluster: QwpNodeWebSocketOptions = {
    ...definedOnly(extraOptions.cluster),
    url: endpoints[0],
    failoverUrls: endpoints.slice(1),
    connectTimeoutMs:
      extraOptions.cluster?.connectTimeoutMs ??
      optionalPositiveInteger(value("connect_timeout"), "connect_timeout"),
    authTimeoutMs:
      extraOptions.cluster?.authTimeoutMs ??
      optionalPositiveInteger(value("auth_timeout_ms"), "auth_timeout_ms"),
    clientId: extraOptions.cluster?.clientId ?? value("client_id"),
    authorization: extraOptions.cluster?.authorization ?? authorization,
    agent,
  };

  // The store and the reconnect policies are merged with the string's keys
  // rather than replacing them, so they are kept out of the typed values
  // spread below.
  const {
    storeAndForward: typedStoreAndForward,
    reconnect: typedIngressReconnect,
    ownedBy: typedOwner,
    ...ingressOverrides
  } = extraOptions.ingress ?? {};
  const { reconnect: typedEgressReconnect, ...egressOverrides } =
    extraOptions.egress ?? {};
  const ingressReconnect = mergeReconnect(
    parseIngressReconnect(parsed.values),
    typedIngressReconnect,
  );
  const egressReconnect = mergeReconnect(
    parseEgressReconnect(parsed.values),
    typedEgressReconnect,
  );
  const initialConnectMode = resolveInitialConnectMode(
    explicitInitialConnectMode,
    lazyConnect,
    extraOptions,
    ingressReconnect,
  );
  const configuredStoreAndForward = parseStoreAndForward(
    parsed.values,
    typedStoreAndForward?.directory,
  );
  const storeAndForward = typedStoreAndForward
    ? {
        ...configuredStoreAndForward,
        ...definedOnly(typedStoreAndForward),
      }
    : configuredStoreAndForward;
  validateStoreAndForwardDependencies(parsed.values, storeAndForward);

  const buffering: QwpSenderOptions = {
    autoFlush: optionalBoolean(value("auto_flush"), "auto_flush"),
    autoFlushRows: optionalInteger(
      value("auto_flush_rows"),
      "auto_flush_rows",
      0,
    ),
    autoFlushBytes: optionalSize(
      value("auto_flush_bytes"),
      "auto_flush_bytes",
      0,
      true,
    ),
    autoFlushIntervalMs: optionalInteger(
      value("auto_flush_interval"),
      "auto_flush_interval",
      0,
    ),
    closeFlushTimeoutMs:
      optionalInteger(
        value("close_flush_timeout_millis"),
        "close_flush_timeout_millis",
        Number.MIN_SAFE_INTEGER,
      ) ?? DEFAULT_CLOSE_FLUSH_TIMEOUT_MS,
    maxNameLength:
      optionalInteger(value("max_name_len"), "max_name_len", 16) ?? 127,
    transactional: optionalBoolean(value("transaction"), "transaction"),
  };

  const delivery: QwpIngressSessionOptions = {
    reconnect: ingressReconnect,
    initialConnectMode,
    memoryReplayMaxBytes: storeAndForward
      ? undefined
      : optionalSize(value("sf_max_total_bytes"), "sf_max_total_bytes", 1),
    memoryReplayAppendDeadlineMs: storeAndForward
      ? undefined
      : optionalPositiveInteger(
          value("sf_append_deadline_millis"),
          "sf_append_deadline_millis",
        ),
    maxBatchSizeBytes: optionalSize(
      value("sf_max_segment_bytes"),
      "sf_max_segment_bytes",
      1,
    ),
    connectionListenerInboxCapacity: optionalInteger(
      value("connection_listener_inbox_capacity"),
      "connection_listener_inbox_capacity",
      1,
    ),
    errorInboxCapacity: optionalInteger(
      value("error_inbox_capacity"),
      "error_inbox_capacity",
      16,
    ),
    durableAckKeepaliveMs: optionalInteger(
      value("durable_ack_keepalive_interval_millis"),
      "durable_ack_keepalive_interval_millis",
      0,
    ),
  };
  const egressSession: QwpEgressSessionOptions = {
    reconnect: egressReconnect,
    initialCredit: optionalInteger(
      value("initial_credit"),
      "initial_credit",
      0,
    ),
    bufferPoolSize: optionalInteger(
      value("buffer_pool_size"),
      "buffer_pool_size",
      1,
    ),
    cancelDrainTimeoutMs: optionalPositiveInteger(
      value("query_close_timeout_ms"),
      "query_close_timeout_ms",
    ),
    // Zero disables the timeout, as in the Java client.
    queryTimeoutMs: optionalInteger(
      value("query_timeout_ms"),
      "query_timeout_ms",
      0,
    ),
  };

  const pool: QwpClientPoolOptions = {
    senderPoolMin: optionalInteger(
      value("sender_pool_min"),
      "sender_pool_min",
      0,
    ),
    senderPoolMax: optionalInteger(
      value("sender_pool_max"),
      "sender_pool_max",
      1,
    ),
    queryPoolMin: optionalInteger(value("query_pool_min"), "query_pool_min", 0),
    queryPoolMax: optionalInteger(value("query_pool_max"), "query_pool_max", 1),
    acquireTimeoutMs: optionalInteger(
      value("acquire_timeout_ms"),
      "acquire_timeout_ms",
      0,
    ),
    idleTimeoutMs: optionalInteger(
      value("idle_timeout_ms"),
      "idle_timeout_ms",
      0,
    ),
    maxLifetimeMs: optionalInteger(
      value("max_lifetime_ms"),
      "max_lifetime_ms",
      0,
    ),
    housekeepingIntervalMs: optionalInteger(
      value("housekeeper_interval_ms"),
      "housekeeper_interval_ms",
      100,
    ),
    ...definedOnly(extraOptions.pool),
  };
  validatePool(pool);

  const target = optionalEnum(value("target"), "target", [
    "any",
    "primary",
    "replica",
  ] as const) as QwpTarget | undefined;
  const zone = value("zone");
  // Validate the key even when a typed owner overrides it.
  const configuredOwner = validateQwpOwnedBy(value("owned_by"), "owned_by");
  const ingress: NonNullable<QwpNodeClientOptions["ingress"]> = {
    // The keepalive does not request durable ACKs: it is carried as set and
    // ignored without them, as in the Java and Rust clients.
    requestDurableAck: optionalBoolean(
      value("request_durable_ack"),
      "request_durable_ack",
    ),
    // Ingress only, as in the Java client: a query session creates nothing,
    // and /read/v1 is never asked to name an owner.
    ownedBy: typedOwner === undefined ? configuredOwner : typedOwner,
    storeAndForward,
    senderId: validateSenderId(value("sender_id") ?? QWP_DEFAULT_SENDER_ID),
    ...buffering,
    ...delivery,
    ...definedOnly(ingressOverrides),
  };
  const egress: NonNullable<QwpNodeClientOptions["egress"]> = {
    // Routing is egress-only. Writes can only land on the primary, which the
    // ingress sweep reaches through each replica's 421 whatever these say;
    // copied onto ingress as a role filter, target=replica refused the primary
    // and left a pooled client's senders nowhere to connect.
    target,
    zone,
    compression: optionalEnum(value("compression"), "compression", [
      "raw",
      "zstd",
      "auto",
    ] as const),
    compressionLevel: parseCompressionLevel(value),
    maxBatchRows: optionalInteger(
      value("max_batch_rows"),
      "max_batch_rows",
      1,
      MAX_BATCH_ROWS,
    ),
    ...egressSession,
    ...definedOnly(egressOverrides),
  };
  // Checked here, where the owner is still known to come from the key, so the
  // message names it; normalizeQwpNodeClientOptions() checks a typed owner.
  if (typedOwner === undefined) {
    assertNoQwpOwnedByHeaderConflict(
      configuredOwner,
      qwpIngressHeaders({ cluster, ingress }),
      "owned_by",
    );
  }

  return { cluster, ingress, egress, pool, lazyConnect };
}

function parseConfigurationString(configurationString: string): ParsedConfig {
  if (!configurationString) {
    throw new Error("QWP cluster configuration string is missing or empty");
  }
  const separator = configurationString.indexOf("::");
  if (separator < 0) {
    throw new Error(
      "Missing schema, QWP cluster configuration format: 'ws::addr=host:port;key=value'",
    );
  }
  const schema = configurationString.slice(0, separator);
  if (schema !== "ws" && schema !== "wss") {
    throw new Error(
      `QWP cluster configuration must use the ws or wss schema; got: '${schema}'`,
    );
  }

  const values = new Map<string, string[]>();
  for (const setting of splitSettings(configurationString, separator + 2)) {
    const equals = setting.indexOf("=");
    if (equals < 0) throw new Error(`Missing '=' sign in '${setting}'`);
    const rawKey = setting.slice(0, equals);
    const rawValue = setting.slice(equals + 1);
    validateConfigText(rawKey, rawValue);
    if (!QWP_SUPPORTED_CONFIG_KEYS.has(rawKey)) {
      const hint = RELOCATED_HINTS.get(rawKey);
      throw new Error(
        `unknown configuration key: ${rawKey}${hint ? ` ${hint}` : ""}`,
      );
    }
    const key =
      rawKey === "user" ? "username" : rawKey === "pass" ? "password" : rawKey;
    const existing = values.get(key);
    if (existing && key !== "addr") {
      throw new Error(`Duplicate QWP cluster configuration key: '${key}'`);
    }
    if (existing) existing.push(rawValue);
    else values.set(key, [rawValue]);
  }
  if (!values.has("addr")) {
    throw new Error("Invalid QWP cluster configuration: 'addr' is required");
  }
  return { schema, values };
}

function splitSettings(config: string, start: number): string[] {
  const settings: string[] = [];
  let setting = "";
  for (let i = start; i < config.length; i++) {
    const character = config[i];
    if (character !== ";") {
      setting += character;
      continue;
    }
    if (config[i + 1] === ";") {
      setting += ";";
      i++;
      continue;
    }
    if (setting) settings.push(setting);
    setting = "";
  }
  if (setting) settings.push(setting);
  return settings;
}

function validateConfigText(key: string, value: string): void {
  if (!key) throw new Error("QWP cluster configuration key must not be empty");
  if (!/^[a-z][a-z0-9_]*$/.test(key)) {
    throw new Error(`Invalid QWP cluster configuration key: '${key}'`);
  }
  if (!value) {
    throw new Error(
      `Invalid QWP cluster configuration, value is not set for '${key}'`,
    );
  }
  for (let i = 0; i < value.length; i++) {
    const codePoint = value.codePointAt(i)!;
    if (codePoint < 0x20 || (codePoint > 0x7e && codePoint < 0xa0)) {
      throw new Error(
        `Invalid QWP cluster configuration, control characters are not allowed in '${key}'`,
      );
    }
  }
}

/**
 * The address entry as written, with any userinfo removed.
 *
 * `addr` is `host[:port]`, so userinfo in it is always a rejected value -- but
 * rejecting it interpolated the credential it carried into the thrown message,
 * and a connect string is parsed at startup, where that message is exactly
 * what a caller's configuration logging writes out. `@` cannot appear in a
 * valid entry, so everything before the last one goes; the host and port that
 * follow are what make the error actionable and carry nothing secret.
 *
 * This is the connect-string half of the rule the rest of the client already
 * follows: redactQwpEndpoint() for endpoints reaching failover errors and
 * events, redactedUrlText() for the browser bootstrap's validation errors, and
 * endpointUserinfo(), which names the kind of credential it found rather than
 * its value.
 */
function redactAddressUserinfo(address: string): string {
  const userinfo = address.lastIndexOf("@");
  return userinfo < 0 ? address : `<redacted>@${address.slice(userinfo + 1)}`;
}

function parseEndpoints(parsed: ParsedConfig): URL[] {
  const endpoints: URL[] = [];
  for (const addressList of parsed.values.get("addr") ?? []) {
    for (const address of addressList.split(",")) {
      if (!address || address.trim() !== address) {
        throw new Error(
          `Invalid QWP cluster address entry: '${redactAddressUserinfo(address)}'`,
        );
      }
      const authority = addressHasPort(address)
        ? address
        : `${address}:${DEFAULT_QWP_PORT}`;
      let endpoint: URL;
      try {
        endpoint = new URL(`${parsed.schema}://${authority}`);
      } catch {
        throw new Error(
          `Invalid QWP cluster address: '${redactAddressUserinfo(address)}'`,
        );
      }
      if (
        !endpoint.hostname ||
        endpoint.username ||
        endpoint.password ||
        endpoint.pathname !== "/" ||
        endpoint.search ||
        endpoint.hash
      ) {
        throw new Error(
          `Invalid QWP cluster address: '${redactAddressUserinfo(address)}'`,
        );
      }
      endpoints.push(endpoint);
    }
  }
  return endpoints;
}

function addressHasPort(address: string): boolean {
  if (address.startsWith("[")) {
    const closingBracket = address.indexOf("]");
    if (closingBracket < 0) {
      throw new Error(
        `Invalid QWP cluster address: '${redactAddressUserinfo(address)}'`,
      );
    }
    if (closingBracket === address.length - 1) return false;
    if (address[closingBracket + 1] !== ":") {
      throw new Error(
        `Invalid QWP cluster address: '${redactAddressUserinfo(address)}'`,
      );
    }
    validateAddressPort(address, address.slice(closingBracket + 2));
    return true;
  }
  const colons = address.match(/:/g)?.length ?? 0;
  if (colons > 1) {
    throw new Error(
      `Invalid QWP cluster address: '${redactAddressUserinfo(address)}'; IPv6 addresses must be enclosed in brackets`,
    );
  }
  if (colons === 0) return false;
  validateAddressPort(address, address.slice(address.indexOf(":") + 1));
  return true;
}

function validateAddressPort(address: string, port: string): void {
  if (!/^\d+$/.test(port)) {
    throw new Error(
      `Invalid QWP cluster address: '${redactAddressUserinfo(address)}'`,
    );
  }
  const parsed = Number(port);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 65_535) {
    throw new RangeError(
      `Invalid QWP cluster address port: '${port}'; expected 1 through 65535`,
    );
  }
}

function validateAuthentication(
  values: ReadonlyMap<string, readonly string[]>,
): void {
  const username = values.get("username")?.[0];
  const password = values.get("password")?.[0];
  const token = values.get("token")?.[0];
  if ((username === undefined) !== (password === undefined)) {
    throw new Error(
      "QWP Basic authentication requires both 'username' and 'password'",
    );
  }
  if (token !== undefined && username !== undefined) {
    throw new Error(
      "QWP 'token' authentication cannot be combined with 'username'/'password'",
    );
  }
  if (username?.includes(":")) {
    throw new TypeError("QWP Basic authentication username cannot contain ':'");
  }
}

function createAuthorization(
  values: ReadonlyMap<string, readonly string[]>,
): string | undefined {
  const token = values.get("token")?.[0];
  if (token !== undefined) return `Bearer ${token}`;
  const username = values.get("username")?.[0];
  const password = values.get("password")?.[0];
  return username === undefined
    ? undefined
    : `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`;
}

function validateTls(parsed: ParsedConfig): void {
  const tlsVerify = parsed.values.get("tls_verify")?.[0];
  const tlsRoots = parsed.values.get("tls_roots")?.[0];
  const tlsRootsPassword = parsed.values.get("tls_roots_password")?.[0];
  if (tlsVerify !== undefined) {
    optionalEnum(tlsVerify, "tls_verify", ["on", "unsafe_off"] as const);
  }
  if (
    parsed.schema === "ws" &&
    (tlsVerify !== undefined ||
      tlsRoots !== undefined ||
      tlsRootsPassword !== undefined)
  ) {
    throw new Error(
      "tls_verify, tls_roots, and tls_roots_password are only supported by the wss schema",
    );
  }
  if (tlsRootsPassword !== undefined) {
    throw new Error(
      "tls_roots_password is not supported by the Node.js QWP client; tls_roots must contain PEM-encoded CA certificates, not a password-protected PKCS#12 trust store",
    );
  }
  if (tlsRoots !== undefined && tlsVerify === "unsafe_off") {
    throw new Error(
      "tls_roots cannot be combined with tls_verify=unsafe_off; remove tls_verify to use custom roots, or remove tls_roots to disable certificate validation",
    );
  }
}

function createTlsAgent(parsed: ParsedConfig): HttpsAgent | undefined {
  const tlsVerify = parsed.values.get("tls_verify")?.[0];
  const tlsRoots = parsed.values.get("tls_roots")?.[0];
  if (tlsVerify === undefined && tlsRoots === undefined) return undefined;
  const roots = tlsRoots ? readPemTlsRoots(tlsRoots) : undefined;
  return new HttpsAgent({
    ca: roots,
    rejectUnauthorized: tlsVerify !== "unsafe_off",
  });
}

export function readPemTlsRoots(
  path: Parameters<typeof readFileSync>[0],
  // Named so the diagnostic quotes the key the caller actually wrote:
  // `tls_roots` on a connect string, `tls_ca` on a programmatic Sender.
  key = "tls_roots",
): Buffer {
  const roots = readFileSync(path);
  const containsCertificate =
    (roots.includes("-----BEGIN CERTIFICATE-----") &&
      roots.includes("-----END CERTIFICATE-----")) ||
    (roots.includes("-----BEGIN TRUSTED CERTIFICATE-----") &&
      roots.includes("-----END TRUSTED CERTIFICATE-----"));
  if (!containsCertificate) {
    throw new Error(
      `${key} must contain PEM-encoded CA certificates (CERTIFICATE or TRUSTED CERTIFICATE); PKCS#12 trust stores are not supported by the Node.js QWP client`,
    );
  }
  return roots;
}

function parseIngressReconnect(
  values: ReadonlyMap<string, readonly string[]>,
): QwpIngressReconnectOptions | undefined {
  const reconnect: QwpIngressReconnectOptions = {
    reconnectInitialBackoffMs: optionalPositiveInteger(
      values.get("reconnect_initial_backoff_millis")?.[0],
      "reconnect_initial_backoff_millis",
    ),
    reconnectMaxBackoffMs: optionalPositiveInteger(
      values.get("reconnect_max_backoff_millis")?.[0],
      "reconnect_max_backoff_millis",
    ),
    // Zero is accepted, as the Rust and Python clients accept it, and means
    // the same: a synchronous startup makes one attempt and does not retry
    // (QwpIngressReconnectOptions.reconnectMaxDurationMs). Java rejects it.
    // The backoff keys above stay positive-only on purpose, as in all three:
    // a zero backoff is a hot retry loop, not a documented mode.
    reconnectMaxDurationMs: optionalInteger(
      values.get("reconnect_max_duration_millis")?.[0],
      "reconnect_max_duration_millis",
      0,
      Number.MAX_SAFE_INTEGER,
    ),
    maxFrameRejections: optionalInteger(
      values.get("max_frame_rejections")?.[0],
      "max_frame_rejections",
      1,
    ),
    poisonMinEscalationWindowMs: optionalInteger(
      values.get("poison_min_escalation_window_millis")?.[0],
      "poison_min_escalation_window_millis",
      0,
      Number.MAX_SAFE_INTEGER,
    ),
  };
  return hasDefinedValue(reconnect) ? reconnect : undefined;
}

function parseEgressReconnect(
  values: ReadonlyMap<string, readonly string[]>,
): QwpEgressReconnectOptions | false | undefined {
  const failover = optionalBoolean(values.get("failover")?.[0], "failover");
  const reconnect: QwpEgressReconnectOptions = {
    failoverMaxAttempts: optionalInteger(
      values.get("failover_max_attempts")?.[0],
      "failover_max_attempts",
      1,
    ),
    failoverBackoffInitialMs: optionalInteger(
      values.get("failover_backoff_initial_ms")?.[0],
      "failover_backoff_initial_ms",
      0,
    ),
    failoverBackoffMaxMs: optionalInteger(
      values.get("failover_backoff_max_ms")?.[0],
      "failover_backoff_max_ms",
      0,
    ),
    failoverMaxDurationMs: optionalInteger(
      values.get("failover_max_duration_ms")?.[0],
      "failover_max_duration_ms",
      0,
      Number.MAX_SAFE_INTEGER,
    ),
  };
  validateEgressReconnectBounds(reconnect);
  if (failover === false) return false;
  // The Java facade defaults egress failover to on for cluster strings.
  return failover === true || hasDefinedValue(reconnect)
    ? reconnect
    : undefined;
}

function parseStoreAndForward(
  values: ReadonlyMap<string, readonly string[]>,
  fallbackDirectory?: string,
): QwpNodeStoreAndForwardOptions | undefined {
  const directory = values.get("sf_dir")?.[0] ?? fallbackDirectory;
  if (!directory) return undefined;
  const durability = optionalEnum(
    values.get("sf_durability")?.[0],
    "sf_durability",
    ["memory", "periodic", "append"] as const,
  );
  return {
    directory,
    maxBytes:
      optionalSize(
        values.get("sf_max_total_bytes")?.[0],
        "sf_max_total_bytes",
        1,
      ) ?? QWP_SF_DEFAULTS.maxBytes,
    maxSegmentBytes:
      optionalSize(
        values.get("sf_max_segment_bytes")?.[0],
        "sf_max_segment_bytes",
        1,
      ) ?? QWP_SF_DEFAULTS.maxSegmentBytes,
    durability: durability ?? QWP_SF_DEFAULTS.durability,
    checkpointIntervalMs: optionalInteger(
      values.get("sf_sync_interval_millis")?.[0],
      "sf_sync_interval_millis",
      0,
    ),
    backpressurePolicy: QWP_SF_DEFAULTS.backpressurePolicy,
    appendDeadlineMs:
      optionalPositiveInteger(
        values.get("sf_append_deadline_millis")?.[0],
        "sf_append_deadline_millis",
      ) ?? QWP_SF_DEFAULTS.appendDeadlineMs,
    catchUpCapGapMinEscalationWindowMs: optionalInteger(
      values.get("catch_up_cap_gap_min_escalation_window_millis")?.[0],
      "catch_up_cap_gap_min_escalation_window_millis",
      0,
      Number.MAX_SAFE_INTEGER,
    ),
    drainOrphans: optionalBoolean(
      values.get("drain_orphans")?.[0],
      "drain_orphans",
      true,
    ),
    maxBackgroundDrainers: optionalInteger(
      values.get("max_background_drainers")?.[0],
      "max_background_drainers",
      1,
    ),
  };
}

function validateStoreAndForwardDependencies(
  values: ReadonlyMap<string, readonly string[]>,
  storeAndForward: QwpNodeStoreAndForwardOptions | undefined,
): void {
  const sfOnlyKeys = [
    "catch_up_cap_gap_min_escalation_window_millis",
    "drain_orphans",
    "max_background_drainers",
    "sf_durability",
    "sf_sync_interval_millis",
  ];
  const configured = sfOnlyKeys.find((key) => values.has(key));
  if (configured && !storeAndForward) {
    throw new Error(`QWP '${configured}' requires an sf_dir`);
  }
  if (
    storeAndForward?.checkpointIntervalMs !== undefined &&
    storeAndForward.durability !== "periodic"
  ) {
    throw new Error(
      "QWP sf_sync_interval_millis requires sf_durability=periodic",
    );
  }
  // Only a file-backed journal reserves fixed segments. Without sf_dir the same
  // key sizes the in-memory replay queue, which has no segment to fit.
  // A non-string directory keeps its own diagnostic in storeAndForwardRoot;
  // calling .trim() on it here would replace that with an unnamed TypeError.
  if (
    typeof storeAndForward?.directory === "string" &&
    storeAndForward.directory.trim()
  ) {
    const maxBytes = storeAndForward.maxBytes ?? QWP_SF_DEFAULTS.maxBytes;
    const maxSegmentBytes =
      storeAndForward.maxSegmentBytes ?? QWP_SF_DEFAULTS.maxSegmentBytes;
    if (
      !Number.isSafeInteger(maxSegmentBytes) ||
      maxSegmentBytes < 1 ||
      maxSegmentBytes > QWP_MAX_SEGMENT_BYTES
    ) {
      throw new RangeError(
        `QWP sf_max_segment_bytes must be a safe integer between 1 and ${QWP_MAX_SEGMENT_BYTES}`,
      );
    }
    const segmentBytes = qwpSegmentFileSize(maxSegmentBytes);
    if (
      Number.isSafeInteger(maxBytes) &&
      Number.isSafeInteger(segmentBytes) &&
      maxBytes < segmentBytes
    ) {
      throw new Error(
        "QWP sf_max_total_bytes must reserve at least one whole sf_max_segment_bytes segment " +
          `[sf_max_total_bytes=${maxBytes}, sf_max_segment_bytes=${maxSegmentBytes}, segmentBytes=${segmentBytes}]`,
      );
    }
  }
  validateIngressReconnectBounds(parseIngressReconnect(values));
  validateEgressReconnectBounds(parseEgressReconnect(values));
}

/**
 * Drops keys whose value is `undefined` before a typed override object is
 * spread over parsed connect-string values.
 *
 * These options are plain objects, and `exactOptionalPropertyTypes` is off, so
 * `{ autoFlushRows: config.rows }` with an unset `config.rows` is
 * indistinguishable from omitting the key -- there is no way for a caller to
 * mean "explicitly unset". Spreading it raw let that `undefined` win over a
 * value the connect string had set, silently reverting the option to its
 * built-in default. Every scalar read in this file already resolves overrides
 * with `??` for the same reason; this applies the same rule to the spreads.
 */
function definedOnly<T extends object>(overrides: T | undefined): Partial<T> {
  if (!overrides) return {};
  const defined: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) defined[key] = value;
  }
  return defined as Partial<T>;
}

/**
 * Merges a typed `reconnect` override with the policy the connect string's
 * keys describe.
 *
 * A typed object is merged field by field, as `storeAndForward` is, because
 * each field is its own option: a typed value wins over the key that sets
 * the same field, and leaves the other keys standing. It used to replace the
 * string's whole object, so adding only an `onEvent` observer discarded every
 * `reconnect_*` budget the string tuned -- and with them the `sync` startup
 * those keys select. `false` on either side disables reconnecting, and a
 * typed object re-enables a policy the string disabled.
 */
function mergeReconnect<T extends object>(
  configured: T | false | undefined,
  typed: T | false | undefined,
): T | false | undefined {
  if (typed === undefined) return configured;
  if (typed === false || !configured) return typed;
  return { ...configured, ...definedOnly(typed) };
}

/**
 * The startup policy a connect string and its typed overrides resolve to.
 *
 * A typed mode wins, as every typed value does. Then an explicit
 * `initial_connect_retry`, then the pooled client's `lazy_connect`, and only
 * then the reconnect policy: the merged one the session will really run, so a
 * budget tuned through either spelling also governs startup.
 */
function resolveInitialConnectMode(
  explicit: QwpInitialConnectMode | undefined,
  lazyConnect: boolean,
  extraOptions: QwpNodeClientConfigOptions,
  reconnect: QwpIngressReconnectOptions | false | undefined,
): QwpInitialConnectMode {
  const typed = extraOptions.ingress?.initialConnectMode;
  if (typed !== undefined) return typed;
  if (explicit !== undefined) return explicit;
  if (lazyConnect) return QWP_INITIAL_CONNECT_MODE.ASYNC;
  return selectsQwpSyncInitialConnect(reconnect)
    ? QWP_INITIAL_CONNECT_MODE.SYNC
    : QWP_INITIAL_CONNECT_MODE.OFF;
}

/**
 * @internal Resolves a ws/wss connect string into a standalone `Sender`'s
 * complete ingress options.
 *
 * The whole shared vocabulary is validated, as for the pooled client, but
 * `lazy_connect` is not applied: like the Java, Rust and Python standalone
 * senders, a Sender accepts the pool-level flag and ignores it, and
 * warnUnsupportedQwpSenderKeys() says so.
 */
export function resolveQwpNodeSenderConfig(
  configurationString: string,
  extraOptions: QwpNodeClientConfigOptions = {},
): QwpNodeIngressOptions {
  return resolveQwpNodeClientSides(
    normalizeQwpNodeClientOptions(
      resolveQwpNodeClientConfig(configurationString, extraOptions, "sender"),
    ),
  ).ingress;
}

/**
 * @internal Validates resolved or typed client options and applies the
 * `lazyConnect` contract. The pooled client runs every option set through it;
 * a standalone Sender's never has `lazyConnect` set.
 */
export function normalizeQwpNodeClientOptions(
  options: QwpNodeClientOptions,
): QwpNodeClientOptions {
  assertKnownQwpOptionSections("QWP client", options, QWP_NODE_CLIENT_SECTIONS);
  // The cluster's settings reach ingress as well, so routing has no place
  // there either.
  for (const section of ["cluster", "ingress"] as const) {
    assertNoQwpIngressRouting(
      options[section],
      `${section}.`,
      "set it under egress instead",
    );
  }
  validateQwpIngressReconnectBackoffs(options.ingress?.reconnect);
  validateQwpEgressReconnectBackoffs(options.egress?.reconnect);
  const initialConnectMode = options.ingress?.initialConnectMode;
  validateQwpInitialConnectMode(
    initialConnectMode,
    "ingress.initialConnectMode",
  );
  // Checked here, as the mode above is, so a pooled client reports it when it
  // is created rather than at its first sender's connect.
  const ownedBy = validateQwpOwnedBy(
    options.ingress?.ownedBy,
    "ingress.ownedBy",
  );
  assertNoQwpOwnedByHeaderConflict(
    ownedBy,
    qwpIngressHeaders(options),
    "ingress.ownedBy",
  );
  if (!options.lazyConnect) return options;
  if (
    initialConnectMode !== undefined &&
    initialConnectMode !== QWP_INITIAL_CONNECT_MODE.ASYNC
  ) {
    throw new RangeError(
      `conflicting configuration: lazyConnect requires initialConnectMode='async', got '${initialConnectMode}'`,
    );
  }
  if ((options.pool?.queryPoolMin ?? 0) > 0) {
    throw new RangeError(
      `conflicting configuration: lazyConnect requires queryPoolMin=0, got ${options.pool?.queryPoolMin}`,
    );
  }
  // A background startup needs reconnection: it is the reconnect loop that
  // connects, and its replay queue that holds rows until it does.
  if (options.ingress?.reconnect === false) {
    throw new RangeError(
      "conflicting configuration: lazyConnect requires ingress reconnect",
    );
  }
  return {
    ...options,
    // ASYNC alone starts the session in the background, with or without a
    // store-and-forward journal; see QwpIngressSession.connect().
    ingress: {
      ...options.ingress,
      ownedBy,
      initialConnectMode: QWP_INITIAL_CONNECT_MODE.ASYNC,
    },
    pool: { ...options.pool, queryPoolMin: 0 },
  };
}

/**
 * The headers a pooled client's ingress ends up with: resolveQwpNodeClientSides()
 * lets the ingress section's headers replace the cluster's, not merge.
 */
function qwpIngressHeaders(
  options: Pick<QwpNodeClientOptions, "cluster" | "ingress">,
): Readonly<Record<string, string>> | undefined {
  return options.ingress?.headers !== undefined
    ? options.ingress.headers
    : options.cluster?.headers;
}

/** The sections of the pooled client's options and of its overrides. */
const QWP_NODE_CLIENT_SECTIONS = [
  "cluster",
  "ingress",
  "egress",
  "pool",
  "lazyConnect",
] as const;

/** Connection settings a pooled client's cluster owns. */
const QWP_NODE_CLUSTER_OWNED_OPTIONS = [
  "url",
  "failoverUrls",
  "authorization",
] as const;

/**
 * @internal Derives each side's complete options from a pooled client's
 * cluster form: the shared connection settings, the side's own options over
 * them, and the side's route on every cluster endpoint.
 */
export function resolveQwpNodeClientSides(options: QwpNodeClientOptions): {
  ingress: QwpNodeIngressOptions;
  egress: QwpNodeEgressOptions;
} {
  // The type requires it; this names it for a JavaScript caller.
  if (!options.cluster) {
    throw new TypeError(
      "QWP client configuration requires cluster; ingress and egress hold side-specific options only",
    );
  }
  for (const [side, sideOptions] of [
    ["ingress", options.ingress],
    ["egress", options.egress],
  ] as const) {
    for (const name of QWP_NODE_CLUSTER_OWNED_OPTIONS) {
      if ((sideOptions as Record<string, unknown>)?.[name] !== undefined) {
        throw new TypeError(
          `conflicting client configuration: ${side}.${name} must be configured once under cluster.${name}`,
        );
      }
    }
  }
  const { url, failoverUrls, ...shared } = options.cluster;
  const routed = (endpoint: string | URL, route: QwpClusterRoute): URL =>
    qwpClusterEndpoint(endpoint, route, "QWP cluster URL");
  const ingress: QwpNodeIngressOptions = {
    ...shared,
    ...definedOnly(options.ingress),
    // Typed options may expose the owner through a prototype getter.
    ownedBy: options.ingress?.ownedBy,
    url: routed(url, "write/v4"),
    failoverUrls: failoverUrls?.map((endpoint) => routed(endpoint, "write/v4")),
  };
  const egress: QwpNodeEgressOptions = {
    ...shared,
    ...definedOnly(options.egress),
    url: routed(url, "read/v1"),
    failoverUrls: failoverUrls?.map((endpoint) => routed(endpoint, "read/v1")),
  };
  // Both sweeps carry one connection configuration across every endpoint, so a
  // mixed scheme sends this client's credentials and rows over whichever
  // socket a sweep reaches. Checked here as well as in the failover factory so
  // a typed configuration is reported before the client exists.
  assertUniformQwpEndpointScheme(ingress.url, ingress.failoverUrls);
  assertUniformQwpEndpointScheme(egress.url, egress.failoverUrls);
  return { ingress, egress };
}

function validateSenderId(value: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error(
      "sender_id must contain only letters, digits, underscores, and hyphens",
    );
  }
  return value;
}

/**
 * Rejects a backoff pair the session it configures would reject at connect
 * time. The unset side has to be filled from that session's own defaults:
 * checking egress against the ingress pair both passed configurations the
 * egress connection then refused with a RangeError at the first query, and
 * refused legal ones outright.
 */
/**
 * `compression` defaults to `raw`, which sends no accept-encoding header at
 * all, so a level on its own never reaches the wire: the key parsed, validated
 * its 1..22 range, and then provably did nothing. Rejecting it is better than
 * quietly enabling Zstd against a server that may predate QWP compression,
 * which is the compatibility the `raw` default exists to preserve.
 */
function parseCompressionLevel(
  value: (key: string) => string | undefined,
): number | undefined {
  const level = optionalInteger(
    value("compression_level"),
    "compression_level",
    1,
    22,
  );
  const compression = value("compression");
  if (level !== undefined && compression !== "zstd" && compression !== "auto") {
    throw new RangeError(
      "conflicting configuration: compression_level requires compression=zstd or compression=auto",
    );
  }
  return level;
}

function validateIngressReconnectBounds(
  reconnect: QwpIngressReconnectOptions | undefined,
): void {
  if (!reconnect) return;
  const defaults = QWP_DEFAULT_INGRESS_RECONNECT_OPTIONS;
  validateBackoffOrder(
    "QWP ingress reconnect",
    reconnect.reconnectInitialBackoffMs ?? defaults.reconnectInitialBackoffMs,
    reconnect.reconnectMaxBackoffMs ?? defaults.reconnectMaxBackoffMs,
  );
}

function validateEgressReconnectBounds(
  reconnect: QwpEgressReconnectOptions | false | undefined,
): void {
  if (!reconnect) return;
  const defaults = QWP_DEFAULT_EGRESS_RECONNECT_OPTIONS;
  validateBackoffOrder(
    "QWP egress failover",
    reconnect.failoverBackoffInitialMs ?? defaults.failoverBackoffInitialMs,
    reconnect.failoverBackoffMaxMs ?? defaults.failoverBackoffMaxMs,
  );
}

function validateBackoffOrder(
  name: string,
  initialBackoffMs: number,
  maxBackoffMs: number,
): void {
  if (maxBackoffMs < initialBackoffMs) {
    throw new RangeError(
      `${name} maximum backoff must be greater than or equal to its initial backoff`,
    );
  }
}

function validatePool(pool: QwpClientPoolOptions): void {
  const senderPoolMin = pool.senderPoolMin ?? 1;
  const senderPoolMax = pool.senderPoolMax ?? 4;
  const queryPoolMin = pool.queryPoolMin ?? 1;
  const queryPoolMax = pool.queryPoolMax ?? 4;
  validatePoolBounds(senderPoolMin, senderPoolMax, "sender");
  validatePoolBounds(queryPoolMin, queryPoolMax, "query");
  // idleTimeoutMs and maxLifetimeMs are compared against an elapsed clock, so
  // they keep accepting any safe integer; acquireTimeoutMs arms a real timer.
  for (const [name, value] of [
    ["idleTimeoutMs", pool.idleTimeoutMs],
    ["maxLifetimeMs", pool.maxLifetimeMs],
  ] as const) {
    if (value !== undefined && (!Number.isFinite(value) || value < 0)) {
      throw new RangeError(`${name} must be a non-negative number`);
    }
  }
  if (
    pool.acquireTimeoutMs !== undefined &&
    (!Number.isFinite(pool.acquireTimeoutMs) ||
      pool.acquireTimeoutMs < 0 ||
      exceedsQwpTimerCeiling(pool.acquireTimeoutMs))
  ) {
    throw new RangeError(
      `acquireTimeoutMs must be a non-negative number no greater than ${QWP_MAX_TIMER_DELAY_MS}`,
    );
  }
  if (
    pool.housekeepingIntervalMs !== undefined &&
    (!Number.isFinite(pool.housekeepingIntervalMs) ||
      pool.housekeepingIntervalMs < 100 ||
      exceedsQwpTimerCeiling(pool.housekeepingIntervalMs))
  ) {
    throw new RangeError(
      `housekeepingIntervalMs must be at least 100 and no greater than ${QWP_MAX_TIMER_DELAY_MS}`,
    );
  }
}

function validatePoolBounds(
  minimum: number,
  maximum: number,
  resource: string,
): void {
  if (!Number.isSafeInteger(minimum) || minimum < 0) {
    throw new RangeError(`${resource}PoolMin must be a non-negative integer`);
  }
  if (!Number.isSafeInteger(maximum) || maximum < 1) {
    throw new RangeError(`${resource}PoolMax must be a positive integer`);
  }
  if (minimum > maximum) {
    throw new RangeError(`${resource}PoolMin cannot exceed ${resource}PoolMax`);
  }
}

/**
 * Case-insensitive, with the boolean aliases, as the Java and Rust parsers
 * read this key, so a connect string written for either of them is accepted.
 */
function optionalInitialConnectMode(
  value: string | undefined,
): QwpInitialConnectMode | undefined {
  if (value === undefined) return undefined;
  switch (value.toLowerCase()) {
    case "off":
    case "false":
      return QWP_INITIAL_CONNECT_MODE.OFF;
    case "on":
    case "true":
    case "sync":
      return QWP_INITIAL_CONNECT_MODE.SYNC;
    case "async":
      return QWP_INITIAL_CONNECT_MODE.ASYNC;
    default:
      throw new Error(
        `Invalid initial_connect_retry: '${value}', accepted values: 'on', 'off', 'true', 'false', 'sync', 'async'`,
      );
  }
}

/**
 * An on/off flag that also takes true/false, in any case. `lazy_connect` reads
 * this way in the Rust and Python clients, and its documented spelling in the
 * Java, Rust and Python clients alike is `lazy_connect=true`.
 */
function optionalCaseInsensitiveBoolean(
  value: string | undefined,
  key: string,
): boolean | undefined {
  if (value === undefined) return undefined;
  switch (value.toLowerCase()) {
    case "on":
    case "true":
      return true;
    case "off":
    case "false":
      return false;
    default:
      throw new Error(
        `Invalid ${key}: '${value}', accepted values: 'on', 'off', 'true', 'false'`,
      );
  }
}

function optionalBoolean(
  value: string | undefined,
  key: string,
  acceptTrueFalse = false,
): boolean | undefined {
  if (value === undefined) return undefined;
  if (value === "on" || (acceptTrueFalse && value === "true")) return true;
  if (value === "off" || (acceptTrueFalse && value === "false")) return false;
  throw new Error(
    `Invalid ${key}: '${value}', accepted values: 'on', 'off'${
      acceptTrueFalse ? ", 'true', 'false'" : ""
    }`,
  );
}

/**
 * `setTimeout` and `setInterval` silently clamp a delay above this to 1 ms and
 * warn, so an over-large millisecond option does not merely fail to take
 * effect -- it inverts into an immediate one: the longest budget a caller can
 * ask for becomes the shortest one they can get.
 *
 * The ceiling itself lives in `_qwp/_internal/timer-bounds.ts` and is applied
 * by every validator that owns an option feeding a raw timer -- the ingress and
 * egress sessions, the sender, the client pool, the WebSocket transport, the
 * browser ingress negotiation, the replay store and the orphan drainer -- as
 * well as by this parser, so a typed override that wins over a parsed value is
 * bounded on the same terms as the connect-string spelling it replaced.
 *
 * Deliberately exempt here are exactly four keys, each passing an explicit
 * `Number.MAX_SAFE_INTEGER` maximum below: the two durations re-clamped inside
 * a rescheduling loop (`reconnect_max_duration_millis` and
 * `failover_max_duration_ms`, backed by `_internal/reconnect-deadline.ts`) and
 * the two escalation windows compared against an elapsed clock
 * (`poison_min_escalation_window_millis` and
 * `catch_up_cap_gap_min_escalation_window_millis`). Every other key that
 * reaches `isTimerKey` keeps this ceiling, including `idle_timeout_ms`,
 * `max_lifetime_ms` and `auto_flush_interval`: their *typed* spellings
 * (`idleTimeoutMs`, `maxLifetimeMs`, `autoFlushIntervalMs`) are exempt because
 * they only feed elapsed-time comparisons, but the parser still requires an
 * integer inside its own range for the connect-string form.
 */
const MAX_TIMER_DELAY_MS = QWP_MAX_TIMER_DELAY_MS;

/**
 * Millisecond keys whose names do not end in `_ms` or `_millis`. Listed rather
 * than inferred so a new one has to be considered rather than silently missed.
 */
const UNSUFFIXED_TIMER_KEYS: ReadonlySet<string> = new Set([
  "connect_timeout",
  "auto_flush_interval",
]);

function isTimerKey(key: string): boolean {
  return (
    key.endsWith("_ms") ||
    key.endsWith("_millis") ||
    UNSUFFIXED_TIMER_KEYS.has(key)
  );
}

function optionalInteger(
  value: string | undefined,
  key: string,
  minimum: number,
  maximum = isTimerKey(key) ? MAX_TIMER_DELAY_MS : Number.MAX_SAFE_INTEGER,
): number | undefined {
  if (value === undefined) return undefined;
  if (!/^-?\d+$/.test(value)) throw new Error(`Invalid ${key}: '${value}'`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new RangeError(
      `${key} must be an integer between ${minimum} and ${maximum}`,
    );
  }
  return parsed;
}

function optionalPositiveInteger(
  value: string | undefined,
  key: string,
): number | undefined {
  return optionalInteger(value, key, 1);
}

function optionalSize(
  value: string | undefined,
  key: string,
  minimum: number,
  acceptOff = false,
): number | undefined {
  if (value === undefined) return undefined;
  if (acceptOff && value === "off") return 0;
  const match = /^(\d+)([kmgt])?$/i.exec(value);
  if (!match) throw new Error(`Invalid ${key}: '${value}'`);
  const exponent = match[2]
    ? ["k", "m", "g", "t"].indexOf(match[2].toLowerCase()) + 1
    : 0;
  const parsed = Number(match[1]) * 1024 ** exponent;
  if (!Number.isSafeInteger(parsed) || parsed < minimum) {
    throw new RangeError(
      `${key} must be a safe integer of at least ${minimum}`,
    );
  }
  return parsed;
}

function optionalEnum<const T extends readonly string[]>(
  value: string | undefined,
  key: string,
  accepted: T,
): T[number] | undefined {
  if (value === undefined) return undefined;
  if ((accepted as readonly string[]).includes(value)) {
    return value as T[number];
  }
  throw new Error(
    `Invalid ${key}: '${value}', accepted values: ${accepted.map((item) => `'${item}'`).join(", ")}`,
  );
}

function hasDefinedValue(value: object): boolean {
  return Object.values(value).some((item) => item !== undefined);
}
