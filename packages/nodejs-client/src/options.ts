import { readFileSync } from "node:fs";
import { PathOrFileDescriptor } from "fs";
import { Agent } from "undici";
import * as http from "http";
import * as https from "https";

import { log, Logger } from "./logging";
import { fetchJson, isBoolean, isInteger } from "./utils";
import { DEFAULT_REQUEST_TIMEOUT } from "./transport/http/base";
// Imported directly rather than through ./qwp: these are Sender-side helpers,
// and ./qwp is re-exported wholesale by the package root.
import {
  resolveQwpNodeSenderConfig,
  warnUnsupportedQwpSenderKeys,
} from "./qwp-node/client-config";
// Imported directly for the same reason: a Sender-side guard on routing the
// QWP schema never saw, kept out of the package root's re-export.
import { assertUniformQwpEndpointScheme } from "../../client-core/src/_qwp/_internal/failover";
import {
  assertKnownQwpOptionSections,
  assertNoQwpIngressRouting,
} from "../../client-core/src/_qwp/_internal/option-sections";
import { validateQwpInitialConnectMode } from "../../client-core/src/_qwp/_internal/reconnecting-ingress-connection";
import {
  assertNoQwpOwnedByHeaderConflict,
  validateQwpOwnedBy,
} from "../../client-core/src/_qwp/owned-by";
import type { QwpNodeIngressOptions, QwpNodeUdpOptions } from "./qwp";

/**
 * @ignore
 * Connect strings for ws/wss, kept aside for the QWP schema to parse. A
 * WeakMap rather than a field so SenderOptions keeps its legacy ILP shape.
 */
const qwpConnectStrings = new WeakMap<SenderOptions, string>();

/** @ignore Resolved ingress options, retaining the connect string's owned_by. */
const qwpConfigs = new WeakMap<SenderOptions, QwpNodeIngressOptions>();

/** @ignore Applies the current owner and headers when a Sender takes its options. */
function qwpConfig(options: SenderOptions): QwpNodeIngressOptions | undefined {
  const parsed = qwpConfigs.get(options);
  if (!parsed) return undefined;
  const { ownedBy, headers } = options.qwp?.webSocket ?? {};
  // validateQwpExtraOptions() checks a typed owner against these headers. The
  // connect string's owner is checked here, under the key the caller wrote.
  if (ownedBy === undefined) {
    assertNoQwpOwnedByHeaderConflict(parsed.ownedBy, headers, "owned_by");
  }
  return {
    ...parsed,
    ownedBy: ownedBy ?? parsed.ownedBy,
    headers: headers && { ...headers },
  };
}

/**
 * @ignore
 * Selects a caller-supplied ILP-style agent for a QWP WebSocket upgrade when
 * it can serve the endpoint's scheme, and drops anything that is not a Node
 * http/https agent at all -- an undici Agent, say -- because that would never
 * reach `ws`.
 *
 * `wss` deliberately admits any `http.Agent`, matching
 * `validateQwpWebSocketAgent`, which is the rule the same agent object meets
 * when it arrives through `qwp.webSocket.agent`. Testing
 * `instanceof https.Agent` here instead refused every tunnelling agent --
 * the shape `https-proxy-agent`, `socks-proxy-agent` and `proxy-agent` all
 * build on, which extends `http.Agent` and still produces a TLS connection to
 * the origin -- so a proxy-only deployment silently connected direct. Node
 * applies the real check: `https.request` compares the agent's own protocol
 * with the URL's and raises `ERR_INVALID_PROTOCOL` for a bare `http.Agent`,
 * which `connectQwpNodeEndpoint` marks non-retryable, so an incompatible
 * agent fails fast and by name rather than being ignored.
 *
 * The `ws` branch keeps its shape check: an `https.Agent` there would attempt
 * TLS on a cleartext socket, and naming it in the client's own vocabulary is
 * more useful than the failure it would otherwise produce.
 */
export function selectQwpSchemeAgent(
  agent: unknown,
  secure: boolean,
  logger?: Logger,
): http.Agent | undefined {
  if (secure) {
    if (agent instanceof http.Agent) return agent;
  } else if (agent instanceof http.Agent && !(agent instanceof https.Agent)) {
    return agent;
  }
  if (agent !== undefined) {
    const scheme = secure ? WSS : WS;
    const expected = secure
      ? "a Node.js http.Agent or https.Agent"
      : "a plain Node.js http.Agent";
    const received =
      agent instanceof Agent
        ? "undici.Agent"
        : agent instanceof https.Agent
          ? "Node.js https.Agent"
          : agent instanceof http.Agent
            ? "Node.js http.Agent"
            : ((agent as { constructor?: { name?: string } } | null)
                ?.constructor?.name ?? typeof agent);
    logger?.(
      "warn",
      `Ignoring ${received} supplied through 'agent' for QWP ${scheme}: the ws WebSocket transport requires ${expected}; configure a compatible agent through 'qwp.webSocket.agent'`,
    );
  }
  return undefined;
}

function parseQwpConfig(options: SenderOptions, configString: string): void {
  // qwp.webSocket is a Sender's whole typed ingress section. The agent and the
  // authorization are cluster settings the resolver checks against the
  // string's own TLS and credential keys, and failoverUrls replaces the
  // endpoints `addr` resolved to, so those three are routed apart.
  const webSocket = options.qwp?.webSocket;
  const {
    agent: configuredAgent,
    authorization,
    failoverUrls,
    ownedBy,
    headers: inputHeaders,
    ...ingressOverrides
  } = webSocket ?? {};
  const logger = options.log ?? webSocket?.log ?? log;
  const headers = inputHeaders && { ...inputHeaders };
  // SenderOptions remains editable until a Sender takes it. Give this parse
  // its own override and header map: the caller can reuse theirs immediately
  // with credentials for a different endpoint, even before the first connect.
  if (options.qwp) {
    options.qwp = {
      ...options.qwp,
      webSocket: webSocket && { ...webSocket, ownedBy, headers },
    };
  }
  // A Sender is ingress-only, so the egress and pool sections this string may
  // configure have nothing to act on. One connect string is meant to serve both
  // entry points, so this is not an error -- but it was applied to nothing
  // without a word, and every other unusable key in this vocabulary says so.
  warnUnsupportedQwpSenderKeys(configString, logger);
  const agent =
    configuredAgent ??
    selectQwpSchemeAgent(options.agent, options.protocol === WSS, logger);
  // The Sender scope validates the whole shared vocabulary but leaves the
  // pool-level lazy_connect flag unapplied, as the other QuestDB clients'
  // standalone senders do; the warning above names it.
  const resolved = resolveQwpNodeSenderConfig(configString, {
    cluster: { agent, authorization },
    ingress: {
      ...ingressOverrides,
      // The top-level logger wins, then the QWP-specific one, then the
      // default console logger -- never undefined. The resolver spreads this
      // section last, so an explicit `log: undefined` overwrote a configured
      // logger, and with no logger anywhere the QWP sender falls back to a
      // no-op sink: a ws::/wss:: connect string then silenced every warning
      // and error the other transports emit.
      log: logger,
    },
  });
  // The constructor's validateQwpExtraOptions() has checked a typed owner
  // against these headers; check the string's owner now as well, under its
  // key. Keep it in the cache so qwpConfig() can apply or remove a typed
  // override without reparsing.
  if (ownedBy === undefined) {
    assertNoQwpOwnedByHeaderConflict(resolved.ownedBy, headers, "owned_by");
  }
  const ingress =
    failoverUrls === undefined ? resolved : { ...resolved, failoverUrls };
  // These endpoints arrive after the QWP schema has finished, so they are the
  // one routing input the connect string never validated. A `ws` entry under a
  // `wss` string used to send this sender's credentials over a cleartext
  // socket; the failover factory enforces the same rule, but reporting it here
  // names the option while the sender is still being built.
  assertUniformQwpEndpointScheme(ingress.url, ingress.failoverUrls);
  qwpConfigs.set(options, ingress);
}

const HTTP_PORT = 9000;
const TCP_PORT = 9009;
const QWP_UDP_PORT = 9007;

const HTTP = "http";
const HTTPS = "https";
const TCP = "tcp";
const TCPS = "tcps";
const WS = "ws";
const WSS = "wss";
const UDP = "udp";

const ON = "on";
const OFF = "off";
const UNSAFE_OFF = "unsafe_off";

const PROTOCOL_VERSION_AUTO = "auto";
const PROTOCOL_VERSION_V1 = "1";
const PROTOCOL_VERSION_V2 = "2";
const PROTOCOL_VERSION_V3 = "3";

const LINE_PROTO_SUPPORT_VERSION = "line.proto.support.versions";

type QwpExtraOptions = {
  /**
   * WS/WSS sender options: connection, buffering and delivery. Values are
   * applied after the connect string has been fully parsed and validated, and
   * win when both forms set the same option -- `initialConnectMode` over
   * `initial_connect_retry`, for example. A `log` here is used when no
   * top-level logger is supplied.
   *
   * With a connect string, the `headers` object passed here is copied when
   * the options are created, and the Sender copies `headers` again when it is
   * built: later edits do not reach that Sender, reconnects included. The
   * Sender reads `headers` and `ownedBy` from `SenderOptions.qwp.webSocket` as
   * it stands when the Sender is built, and every other value as it stood when
   * the options were created.
   */
  webSocket?: Omit<QwpNodeIngressOptions, "url">;
  /**
   * UDP sender options: socket and buffering. Like the WS/WSS section, these
   * are applied after the connect string is parsed and win over the
   * equivalent connect string key -- `maxDatagramSize` over
   * `max_datagram_size`, `multicastTtl` over `multicast_ttl`. A `log` here is
   * used when no top-level logger is supplied.
   */
  udp?: Omit<QwpNodeUdpOptions, "host" | "port">;
};

type ExtraOptions = {
  log?: Logger;
  /**
   * Transport-specific connection agent. Undici agents apply to the default
   * HTTP(S) transport. QWP `wss` takes any Node `http.Agent`, which includes
   * an `https.Agent` and the tunnelling agents `https-proxy-agent`,
   * `socks-proxy-agent` and `proxy-agent` produce; QWP `ws` takes a plain
   * `http.Agent`. An agent that cannot serve the scheme is reported by Node as
   * `ERR_INVALID_PROTOCOL` when the upgrade is attempted.
   */
  agent?: Agent | http.Agent | https.Agent;
  /**
   * Complete EC P-256 private JWK for TCP/TCPS authentication, with the
   * `kid`, `d`, `x` and `y` properties, `kty` set to `"EC"` and `crv` set to
   * `"P-256"`. A key that is incomplete or not a P-256 key pair is rejected
   * when the Sender is created. Takes precedence over `username`/`token` in
   * the configuration string. Rejected for other transports.
   */
  jwk?: Record<string, string>;
  qwp?: QwpExtraOptions;
};

type DeprecatedOptions = {
  /** @deprecated */
  copy_buffer?: boolean;
  /** @deprecated */
  copyBuffer?: boolean;
  /** @deprecated */
  bufferSize?: number;
};

/**
 * {@link Sender} configuration options.
 * <br>
 * Properties of the object are initialized through a configuration string. <br>
 * The configuration string has the following format: <i>protocol</i>::<i>key</i>=<i>value</i>;<i>key</i>=<i>value</i>...</i> <br>
 * The keys are case-sensitive, the trailing semicolon is optional. <br>
 * The values are validated and an error is thrown if the format is invalid. <br>
 * <br>
 * Connection and protocol options
 * <ul>
 * <li> <b>protocol</b>: <i>enum, accepted values: http, https, tcp, tcps, ws, wss, udp</i> - The protocol used to communicate with the server. <br>
 * WS/WSS select acknowledged QWP ingress; their connect strings use the QWP configuration schema,
 * shared with the other QuestDB clients, and are documented in QWP.md rather than in this list.
 * UDP selects Node-only fire-and-forget QWP datagrams and uses the options below. When <i>https</i>, <i>tcps</i>, or <i>wss</i> is used, the connection is secured with TLS encryption.
 * </li>
 * <li> <b>protocol_version</b>: <i>enum, accepted values: auto, 1, 2</i> - The protocol version used for data serialization. <br>
 * Version 1 uses text-based serialization for all data types. Version 2 uses binary encoding for doubles and arrays. <br>
 * When set to 'auto' (default for HTTP/HTTPS), the client automatically negotiates the highest supported version with the server. <br>
 * TCP/TCPS connections default to version 1.
 * </li>
 * <li> addr: <i>string</i> - Hostname and port, separated by colon. This key is mandatory, but the port part is optional. <br>
 * If no port is specified, a default will be used. <br>
 * When the protocol is HTTP/HTTPS, the port defaults to 9000. When the protocol is TCP/TCPS, the port defaults to 9009.
 * When the protocol is UDP, the port defaults to 9007. <br>
 * WS/WSS resolve their address through the QWP configuration schema instead, documented in QWP.md. <br>
 * <br>
 * Examples: <i>http::addr=localhost:9000</i>, <i>https::addr=localhost:9000</i>, <i>http::addr=localhost</i>, <i>tcp::addr=localhost:9009</i>, <i>udp::addr=localhost:9007</i>
 * </li>
 * </ul>
 * <br>
 * Authentication options
 * <ul>
 * <li> username: <i>string</i> - Used for authentication. <br>
 * For HTTP, Basic Authentication requires the <i>password</i> option. <br>
 * For TCP with JWK token authentication, <i>token</i> option is required.
 * </li>
 * <li> password: <i>string</i> - Password for HTTP Basic authentication, should be accompanied by the <i>username</i> option.
 * </li>
 * <li> token: <i>string</i> - For HTTP with Bearer authentication, this is the bearer token. <br>
 * For TCP with JWK token authentication, this is the private key part of the JWK token,
 * and must be accompanied by the <i>username</i> option.
 * </li>
 * </ul>
 * <br>
 * TLS options
 * <ul>
 * <li> tls_verify: <i>enum, accepted values: on, unsafe_off</i> - When the HTTPS or TCPS protocols are selected, TLS encryption is used. <br>
 * By default, the Sender will verify the server's certificate, but this check can be disabled by setting this option to <i>unsafe_off</i>. <br>
 * This is useful in non-production environments where self-signed certificates might be used, but should be avoided in production if possible.
 * </li>
 * <li> tls_ca: <i>string</i> - Path to a file containing the root CA's certificate in PEM format. <br>
 * Can be useful when self-signed certificates are used, otherwise should not be set.
 * </li>
 * </ul>
 * <br>
 * Auto flush options
 * <ul>
 * <li> auto_flush: <i>enum, accepted values: on, off</i> - The Sender automatically flushes the buffer by default. This can be switched off
 * by setting this option to <i>off</i>. <br>
 * When disabled, the flush() method of the Sender has to be called explicitly to make sure data is sent to the server. <br>
 * Manual buffer flushing can be useful, especially when we want to control transaction boundaries. <br>
 * When the HTTP protocol is used, each flush results in a single HTTP request, which becomes a single transaction on the server side. <br>
 * The transaction either succeeds, and all rows sent in the request are inserted; or it fails, and none of the rows make it into the database.
 * </li>
 * <li> auto_flush_rows: <i>integer</i> - The number of rows that will trigger a flush. When set to 0, row-based flushing is disabled. <br>
 * The Sender will default this parameter to 75000 rows when HTTP protocol is used, and to 600 in case of TCP protocol.
 * </li>
 * <li> auto_flush_bytes: <i>integer or off</i> - Buffered-byte threshold. <br>
 * Reaching the threshold flushes after the completed row. This option is supported by udp only;
 * on ws/wss it belongs to the QWP configuration schema. <br>
 * Defaults to <i>max_datagram_size</i>, so datagrams are flushed before they outgrow the
 * configured limit. Set it to <i>off</i> to disable the byte trigger.
 * </li>
 * <li> auto_flush_interval: <i>integer</i> - The number of milliseconds that will trigger a flush, default value is 1000.
 * When set to 0, interval-based flushing is disabled. <br>
 * Note that the setting is checked only when a new row is added to the buffer. There is no timer registered to flush the buffer automatically.
 * </li>
 * </ul>
 * <br>
 * Buffer sizing options
 * <ul>
 * <li> init_buf_size: <i>integer</i> - Initial buffer size, defaults to 64 KiB in the Sender.
 * </li>
 * <li> max_buf_size: <i>integer</i> - Maximum buffer size, defaults to 100 MiB in the Sender. <br>
 * If the buffer would need to be extended beyond the maximum size, an error is thrown.
 * </li>
 * </ul>
 * <br>
 * HTTP request specific options
 * <ul>
 * <li> request_timeout: <i>integer</i> - The time in milliseconds to wait for a response from the server, set to 10 seconds by default. <br>
 * This is in addition to the calculation derived from the <i>request_min_throughput</i> parameter.
 * </li>
 * <li> request_min_throughput: <i>integer</i> - Minimum expected throughput in bytes per second for HTTP requests, set to 100 KiB/s seconds by default. <br>
 * If the throughput is lower than this value, the connection will time out. This is used to calculate an additional
 * timeout on top of <i>request_timeout</i>. This is useful for large requests. You can set this value to 0 to disable this logic.
 * </li>
 * <li> retry_timeout: <i>integer</i> - The time in milliseconds to continue retrying after a failed HTTP request, set to 10 seconds by default. <br>
 * The interval between retries is an exponential backoff starting at 10ms and doubling after each failed attempt up to a maximum of 1 second.
 * </li>
 * </ul>
 * <br>
 * Other options
 * <ul>
 * <li> stdlib_http: <i>enum, accepted values: on, off</i> - With HTTP protocol the Undici library is used by default. By setting this option
 * to <i>on</i> the client switches to node's core http and https modules.
 * </li>
 * <li> max_name_len: <i>integer</i> - The maximum length of a table or column name, the Sender defaults this parameter to 127. <br>
 * Recommended to use the same setting as the server, which also uses 127 by default.
 * </li>
 * </ul>
 * <br>
 * UDP specific options
 * <ul>
 * <li> max_datagram_size: <i>integer</i> - Maximum encoded datagram size in bytes, from 1 to 65507,
 * defaults to 1400. <br>
 * A row that cannot fit a single datagram is rejected before transmission. It is also the default for
 * <i>auto_flush_bytes</i>. Supported by the udp transport only. A connection string rejects it on
 * every other transport, and ws/wss reject it however the sender was built. <br>
 * 65507 is the IPv4 maximum, but many hosts refuse well below it, so keep this at or under the path
 * MTU unless the receiver is known to accept more. A datagram the operating system refuses is
 * discarded before transmission and does not advance the published or acknowledged sequence.
 * </li>
 * <li> multicast_ttl: <i>integer</i> - Multicast time-to-live for outgoing datagrams, from 0 to 255, defaults to 0. <br>
 * Supported by the udp transport only. A connection string rejects it on every other transport, and
 * ws/wss reject it however the sender was built.
 * </li>
 * </ul>
 */
class SenderOptions {
  protocol: string;
  protocol_version?: string;

  addr?: string;
  host?: string; // derived from addr
  port?: number; // derived from addr

  // replaces `auth` and `jwk` options
  username?: string;
  password?: string;
  token?: string;
  token_x?: string; // allowed, but ignored
  token_y?: string; // allowed, but ignored

  auto_flush?: boolean;
  auto_flush_rows?: number;
  auto_flush_bytes?: number;
  auto_flush_interval?: number;

  request_min_throughput?: number;
  request_timeout?: number;
  retry_timeout?: number;

  // replaces `bufferSize` option
  init_buf_size?: number | null;
  max_buf_size?: number | null;

  tls_verify?: boolean;
  tls_ca?: PathOrFileDescriptor;
  tls_roots?: never; // not supported
  tls_roots_password?: never; // not supported

  max_name_len?: number;
  max_datagram_size?: number;
  multicast_ttl?: number;

  log?: Logger;
  agent?: Agent | http.Agent | https.Agent;

  stdlib_http?: boolean;

  qwp?: QwpExtraOptions;

  auth?: {
    username?: string;
    keyId?: string;
    password?: string;
    token?: string;
  };
  jwk?: Record<string, string>;

  /**
   * Creates a Sender options object by parsing the provided configuration string.
   *
   * @param {string} configurationString - Configuration string. <br>
   * @param {object} extraOptions - Optional extra configuration. <br>
   * - 'log' is a logging function used by the {@link Sender}.
   * Prototype: <i>(level: 'error'|'warn'|'info'|'debug', message: string) => void</i>. <br>
   * - 'agent' is a custom http/https agent used by the {@link Sender} when http/https transport is used.
   * Depends on which transport implementation and protocol used, one of the followings expected: <i>undici.Agent</i>, <i>http.Agent</i> or <i>https.Agent</i>. <br>
   * - 'jwk' is a complete EC P-256 private JWK for TCP/TCPS authentication, with the 'kid', 'd', 'x' and 'y' properties, 'kty' set to 'EC' and 'crv' set to 'P-256'.
   * It takes precedence over 'username'/'token' in the configuration string and is rejected for other transports.
   */
  constructor(configurationString: string, extraOptions?: ExtraOptions) {
    parseConfigurationString(this, configurationString);

    if (extraOptions) {
      if (extraOptions.log && typeof extraOptions.log !== "function") {
        throw new Error("Invalid logging function");
      }
      this.log = extraOptions.log;

      if (
        extraOptions.agent &&
        !(extraOptions.agent instanceof Agent) &&
        !(extraOptions.agent instanceof http.Agent) &&
        // @ts-expect-error - Not clear what the problem is, the two lines above have no issues
        !(extraOptions.agent instanceof https.Agent)
      ) {
        throw new Error("Invalid HTTP agent");
      }
      this.agent = extraOptions.agent;
      if (
        extraOptions.jwk !== undefined &&
        this.protocol !== TCP &&
        this.protocol !== TCPS
      ) {
        throw new Error(
          "'jwk' option is supported only for the tcp/tcps transports",
        );
      }
      this.jwk = extraOptions.jwk;
      validateQwpExtraOptions(this.protocol, extraOptions.qwp);
      this.qwp = extraOptions.qwp;
    }

    const connectString = qwpConnectStrings.get(this);
    if (connectString !== undefined) {
      // Resolve now rather than at Sender construction so a bad key still
      // fails here, where every other connect-string error is raised.
      parseQwpConfig(this, connectString);
    }
  }

  /**
   * Resolves the protocol version, if it is set to 'auto'. <br>
   * If TCP transport is used, the protocol version will default to 1.
   * In case of HTTP transport the <i>/settings</i> endpoint of the database is used to find the protocol versions
   * supported by the server, and the highest will be selected.
   * When calling the <i>/settings</i> endpoint the timeout and TLS options are used from the <i>options</i> object.
   * @param {SenderOptions} options SenderOptions instance needs resolving protocol version
   */
  static async resolveAuto(options: SenderOptions) {
    parseProtocolVersion(options);
    if (options.protocol_version !== PROTOCOL_VERSION_AUTO) {
      return options;
    }

    const url = `${options.protocol}://${options.host}:${options.port}/settings`;
    const settings: {
      config: { [LINE_PROTO_SUPPORT_VERSION]: number[] };
    } = await fetchJson(
      url,
      isInteger(options.request_timeout, 1)
        ? options.request_timeout
        : DEFAULT_REQUEST_TIMEOUT,
      new Agent({
        connect: {
          ca: options.tls_ca ? readFileSync(options.tls_ca) : undefined,
          rejectUnauthorized: isBoolean(options.tls_verify)
            ? options.tls_verify
            : true,
        },
      }),
    );
    const supportedVersions: string[] = (
      settings.config[LINE_PROTO_SUPPORT_VERSION] ?? []
    ).map((version: unknown) => String(version));

    if (supportedVersions.length === 0) {
      options.protocol_version = PROTOCOL_VERSION_V1;
    } else if (supportedVersions.includes(PROTOCOL_VERSION_V3)) {
      options.protocol_version = PROTOCOL_VERSION_V3;
    } else if (supportedVersions.includes(PROTOCOL_VERSION_V2)) {
      options.protocol_version = PROTOCOL_VERSION_V2;
    } else if (supportedVersions.includes(PROTOCOL_VERSION_V1)) {
      options.protocol_version = PROTOCOL_VERSION_V1;
    } else {
      throw new Error(
        `Unsupported protocol versions received from server: ${supportedVersions}`,
      );
    }
    return options;
  }

  static resolveDeprecated(
    options: SenderOptions & DeprecatedOptions,
    log: Logger,
  ) {
    if (!options) {
      return;
    }

    // deal with deprecated options
    if (options.copy_buffer !== undefined) {
      log(
        "warn",
        `Option 'copy_buffer' is not supported anymore, please, remove it`,
      );
      options.copy_buffer = undefined;
    }
    if (options.copyBuffer !== undefined) {
      log(
        "warn",
        `Option 'copyBuffer' is not supported anymore, please, remove it`,
      );
      options.copyBuffer = undefined;
    }
    if (options.bufferSize !== undefined) {
      log(
        "warn",
        `Option 'bufferSize' is not supported anymore, please, replace it with 'init_buf_size'`,
      );
      options.init_buf_size = options.bufferSize;
      options.bufferSize = undefined;
    }
  }

  /**
   * Creates a Sender options object by parsing the provided configuration string.
   *
   * @param {string} configurationString - Configuration string. <br>
   * @param {object} extraOptions - Optional extra configuration. <br>
   * - 'log' is a logging function used by the {@link Sender}.
   * Prototype: <i>(level: 'error'|'warn'|'info'|'debug', message: string) => void</i>. <br>
   * - 'agent' is a custom http/https agent used by the {@link Sender} when http/https transport is used.
   * Depends on which transport implementation and protocol used, one of the followings expected: <i>undici.Agent</i>, <i>http.Agent</i> or <i>https.Agent</i>. <br>
   * - 'jwk' is a complete EC P-256 private JWK for TCP/TCPS authentication, with the 'kid', 'd', 'x' and 'y' properties, 'kty' set to 'EC' and 'crv' set to 'P-256'.
   * It takes precedence over 'username'/'token' in the configuration string and is rejected for other transports.
   *
   * @return {SenderOptions} A Sender configuration object initialized from the provided configuration string.
   */
  static async fromConfig(
    configurationString: string,
    extraOptions?: ExtraOptions,
  ): Promise<SenderOptions> {
    const options = new SenderOptions(configurationString, extraOptions);
    await SenderOptions.resolveAuto(options);
    return options;
  }

  /**
   * Creates a Sender options object by parsing the configuration string set in the <b>QDB_CLIENT_CONF</b> environment variable.
   *
   * @param {object} extraOptions - Optional extra configuration. <br>
   * - 'log' is a logging function used by the {@link Sender}.
   * Prototype: <i>(level: 'error'|'warn'|'info'|'debug', message: string) => void</i>. <br>
   * - 'agent' is a custom http/https agent used by the {@link Sender} when http/https transport is used.
   * Depends on which transport implementation and protocol used, one of the followings expected: <i>undici.Agent</i>, <i>http.Agent</i> or <i>https.Agent</i>. <br>
   * - 'jwk' is a complete EC P-256 private JWK for TCP/TCPS authentication, with the 'kid', 'd', 'x' and 'y' properties, 'kty' set to 'EC' and 'crv' set to 'P-256'.
   * It takes precedence over 'username'/'token' in the configuration string and is rejected for other transports.
   *
   * @return {SenderOptions} A Sender configuration object initialized from the <b>QDB_CLIENT_CONF</b> environment variable.
   */
  static async fromEnv(extraOptions?: ExtraOptions): Promise<SenderOptions> {
    return await SenderOptions.fromConfig(
      process.env.QDB_CLIENT_CONF,
      extraOptions,
    );
  }
}

export function validateQwpExtraOptions(
  protocol: string,
  options: QwpExtraOptions | undefined,
): void {
  if (!options) return;
  assertKnownQwpOptionSections("qwp", options, ["webSocket", "udp"]);
  const webSocket = protocol === WS || protocol === WSS;
  const udp = protocol === UDP;

  if (options.webSocket !== undefined && !webSocket) {
    throw new Error(
      "'qwp.webSocket' option is supported only for the ws/wss transports",
    );
  }
  if (options.udp !== undefined && !udp) {
    throw new Error("'qwp.udp' option is supported only for the udp transport");
  }
  // A Sender is ingress-only, and writes can only land on the primary.
  assertNoQwpIngressRouting(
    options.webSocket,
    "qwp.webSocket.",
    "a Sender has no query side for it to route",
  );
  // The shared resolver checks these too, but in the pooled client's terms:
  // it reported a url as an `ingress.url` that belongs under `cluster.url`,
  // and an owner as `ingress.ownedBy`, options a Sender does not have. Checked
  // here, the message names what the caller wrote. A programmatic Sender
  // replaced the url without a word.
  if ((options.webSocket as { url?: unknown } | undefined)?.url !== undefined) {
    throw new TypeError(
      "qwp.webSocket.url is not a Sender option: the connect string's addr, or host and port, set the endpoint; list further endpoints in qwp.webSocket.failoverUrls",
    );
  }
  validateQwpInitialConnectMode(
    options.webSocket?.initialConnectMode,
    "qwp.webSocket.initialConnectMode",
  );
  validateQwpOwnedBy(options.webSocket?.ownedBy, "qwp.webSocket.ownedBy");
  // createQwpNodeSender() checks this too, but would name the option `ownedBy`.
  assertNoQwpOwnedByHeaderConflict(
    options.webSocket?.ownedBy,
    options.webSocket?.headers,
    "qwp.webSocket.ownedBy",
  );
  // Same check the top-level logger gets, for the same reason. A QWP sender
  // contains every log call in a try/catch -- the sink is the thing that
  // failed, so there is nowhere to report its failure to -- which means a
  // non-function here is not merely ignored: it throws on every call and is
  // swallowed, so the sender falls silent instead of falling back. The row-loss
  // and open-transaction warnings at close() are exactly what goes missing.
  for (const section of [options.webSocket, options.udp]) {
    if (
      section?.log !== null &&
      section?.log !== undefined &&
      typeof section.log !== "function"
    ) {
      throw new Error("Invalid logging function");
    }
  }
}

function parseConfigurationString(
  options: SenderOptions,
  configString: string,
) {
  if (!configString) {
    throw new Error("Configuration string is missing or empty");
  }

  const position = parseProtocol(options, configString);
  if (options.protocol === WS || options.protocol === WSS) {
    // QWP connect strings have their own Java-aligned key vocabulary and are
    // parsed only by resolveQwpNodeClientConfig(). Parsing them here as well
    // would be a second, divergent parser for the same string; the Sender
    // resolves the stashed string through the QWP schema instead.
    qwpConnectStrings.set(options, configString);
    return;
  }
  parseSettings(options, configString, position);
  parseProtocolVersion(options);
  parseAddress(options);
  parseBufferSizes(options);
  parseAutoFlushOptions(options);
  parseTlsOptions(options);
  parseRequestTimeoutOptions(options);
  parseMaxNameLength(options);
  parseUdpOptions(options);
  parseStdlibTransport(options);
}

function parseSettings(
  options: SenderOptions,
  configString: string,
  position: number,
) {
  let index = configString.indexOf(";", position);
  while (index > -1) {
    if (
      index + 1 < configString.length &&
      configString.charAt(index + 1) === ";"
    ) {
      index = configString.indexOf(";", index + 2);
      continue;
    }

    parseSetting(options, configString, position, index);

    position = index + 1;
    index = configString.indexOf(";", position);
  }
  if (position < configString.length) {
    parseSetting(options, configString, position, configString.length);
  }
}

function parseSetting(
  options: SenderOptions,
  configString: string,
  position: number,
  index: number,
) {
  const setting = configString.slice(position, index).replaceAll(";;", ";");
  const equalsIndex = setting.indexOf("=");
  if (equalsIndex < 0) {
    throw new Error(`Missing '=' sign in '${setting}'`);
  }
  const key = setting.slice(0, equalsIndex);
  const value = setting.slice(equalsIndex + 1);
  validateConfigKey(key);
  validateConfigValue(key, value);
  options[key] = value;
}

const ValidConfigKeys = [
  "protocol_version",
  "addr",
  "username",
  "password",
  "token",
  "token_x",
  "token_y",
  "auto_flush",
  "auto_flush_rows",
  "auto_flush_bytes",
  "auto_flush_interval",
  "request_min_throughput",
  "request_timeout",
  "retry_timeout",
  "init_buf_size",
  "max_buf_size",
  "max_name_len",
  "stdlib_http",
  "tls_verify",
  "tls_ca",
  "tls_roots",
  "tls_roots_password",
  "max_datagram_size",
  "multicast_ttl",
];

function validateConfigKey(key: string) {
  if (!ValidConfigKeys.includes(key)) {
    throw new Error(`Unknown configuration key: '${key}'`);
  }
}

function validateConfigValue(key: string, value: string) {
  if (!value) {
    throw new Error(`Invalid configuration, value is not set for '${key}'`);
  }
  for (let i = 0; i < value.length; i++) {
    const unicode = value.codePointAt(i);
    if (unicode < 0x20 || (unicode > 0x7e && unicode < 0xa0)) {
      throw new Error(
        `Invalid configuration, control characters are not allowed: '${value}'`,
      );
    }
  }
}

function parseProtocol(options: SenderOptions, configString: string) {
  const index = configString.indexOf("::");
  if (index < 0) {
    throw new Error(
      "Missing protocol, configuration string format: 'protocol::key1=value1;key2=value2;key3=value3;'",
    );
  }

  options.protocol = configString.slice(0, index) as string;
  switch (options.protocol) {
    case HTTP:
    case HTTPS:
    case TCP:
    case TCPS:
    case WS:
    case WSS:
    case UDP:
      break;
    default:
      throw new Error(
        `Invalid protocol: '${options.protocol}', accepted protocols: 'http', 'https', 'tcp', 'tcps', 'ws', 'wss', 'udp'`,
      );
  }
  return index + 2;
}

function parseProtocolVersion(options: SenderOptions) {
  if (
    options.protocol === UDP ||
    options.protocol === WS ||
    options.protocol === WSS
  ) {
    // QWP negotiates its own frame version on the wire, so the ILP protocol
    // version is not part of its vocabulary. ws/wss used to fall through to
    // the default branch below and have '1' stamped on them silently, which
    // nothing then read.
    if (options.protocol_version !== undefined) {
      throw new Error(
        `'protocol_version' is not used by the ${options.protocol} transport`,
      );
    }
    return;
  }
  const protocol_version = options.protocol_version ?? PROTOCOL_VERSION_AUTO;
  switch (protocol_version) {
    case PROTOCOL_VERSION_AUTO:
      switch (options.protocol) {
        case HTTP:
        case HTTPS:
          options.protocol_version = PROTOCOL_VERSION_AUTO;
          break;
        default:
          options.protocol_version = PROTOCOL_VERSION_V1;
      }
      break;
    case PROTOCOL_VERSION_V1:
    case PROTOCOL_VERSION_V2:
    case PROTOCOL_VERSION_V3:
      break;
    default:
      throw new Error(
        `Invalid protocol version: '${protocol_version}', accepted values: 'auto', '1', '2', '3'`,
      );
  }
  return;
}

function parseAddress(options: SenderOptions) {
  if (!options.addr) {
    throw new Error("Invalid configuration, 'addr' is required");
  }

  const index = options.addr.indexOf(":");
  if (index < 0) {
    options.host = options.addr;
    switch (options.protocol) {
      case HTTP:
      case HTTPS:
        options.port = HTTP_PORT;
        return;
      case TCP:
      case TCPS:
        options.port = TCP_PORT;
        return;
      case UDP:
        options.port = QWP_UDP_PORT;
        return;
      default:
        throw new Error(
          `Invalid protocol: '${options.protocol}', accepted protocols: 'http', 'https', 'tcp', 'tcps', 'ws', 'wss', 'udp'`,
        );
    }
  }

  options.host = options.addr.slice(0, index);
  if (!options.host) {
    throw new Error(`Host name is required`);
  }

  const portStr = options.addr.slice(index + 1);
  if (!portStr) {
    throw new Error(`Port is required`);
  }
  options.port = Number(portStr);
  if (isNaN(options.port)) {
    throw new Error(`Invalid port: '${portStr}'`);
  }
  if (!Number.isInteger(options.port) || options.port < 1) {
    throw new Error(`Invalid port: ${options.port}`);
  }
}

function parseBufferSizes(options: SenderOptions) {
  parseInteger(options, "init_buf_size", "initial buffer size", 1);
  parseInteger(options, "max_buf_size", "max buffer size", 1);
}

function parseAutoFlushOptions(options: SenderOptions) {
  parseBoolean(options, "auto_flush", "auto flush");
  parseInteger(options, "auto_flush_rows", "auto flush rows", 0);
  if ((options.auto_flush_bytes as unknown) === OFF) {
    options.auto_flush_bytes = 0;
  } else {
    parseInteger(options, "auto_flush_bytes", "auto flush bytes", 0);
  }
  if (options.auto_flush_bytes !== undefined && options.protocol !== UDP) {
    // ws/wss support it too, but their connect strings are parsed by the QWP
    // schema, which returns before this runs.
    throw new Error(
      "auto_flush_bytes is only supported for the udp and ws/wss transports",
    );
  }
  parseInteger(options, "auto_flush_interval", "auto flush interval", 0);
}

function parseTlsOptions(options: SenderOptions) {
  parseBoolean(options, "tls_verify", "TLS verify", UNSAFE_OFF);

  validateUdpSecurityOptions(options);

  if (options.tls_roots || options.tls_roots_password) {
    throw new Error(
      `'tls_roots' and 'tls_roots_password' options are not supported, please, use the 'tls_ca' option or the NODE_EXTRA_CA_CERTS environment variable instead`,
    );
  }
}

function parseRequestTimeoutOptions(options: SenderOptions) {
  parseInteger(options, "request_min_throughput", "request min throughput", 1);
  parseInteger(options, "request_timeout", "request timeout", 1);
  parseInteger(options, "retry_timeout", "retry timeout", 0);
}

function parseMaxNameLength(options: SenderOptions) {
  parseInteger(options, "max_name_len", "max name length", 1);
}

function parseUdpOptions(options: SenderOptions) {
  parseInteger(options, "max_datagram_size", "maximum datagram size", 1);
  // 65535 minus the 20-byte IP and 8-byte UDP headers. A larger value can never
  // be transmitted on IPv4, so it is rejected here rather than silently losing
  // every datagram the kernel refuses. Bounded like multicast_ttl below.
  if (
    options.max_datagram_size !== undefined &&
    options.max_datagram_size > 65507
  ) {
    throw new Error(
      `Invalid maximum datagram size option: ${options.max_datagram_size}, must not exceed 65507`,
    );
  }
  parseInteger(options, "multicast_ttl", "multicast TTL", 0);
  if (options.multicast_ttl !== undefined && options.multicast_ttl > 255) {
    throw new Error(`Invalid multicast TTL option: ${options.multicast_ttl}`);
  }
  if (
    (options.max_datagram_size !== undefined ||
      options.multicast_ttl !== undefined) &&
    options.protocol !== UDP
  ) {
    throw new Error(
      "max_datagram_size and multicast_ttl are only supported for QWP UDP transport",
    );
  }
  validateQwpUnsupportedOptions(options);
}

/**
 * Rejects the ILP-only keys a QWP transport used to accept in silence.
 *
 * UDP and ws/wss share this parser with http/tcp, so every key they accept
 * parses here too -- but the QWP branches of the Sender return before
 * createBuffer(), and neither QwpNodeUdpOptions nor the WebSocket sender
 * options have a field for any of these, so nothing ever read them. A user
 * capping memory with max_buf_size got no cap and no diagnostic, while the QWP
 * parser's own hint for the same key pointed at udp as a transport that
 * supports it.
 *
 * The connect string already rejects them on both transports -- `udp::`
 * through this check, `ws::`/`wss::` because the QWP schema knows no such key
 * -- so the programmatic path was the one that stayed silent. Applied on both
 * paths now, the way validateUdpSecurityOptions already is.
 */
function validateQwpUnsupportedOptions(options: SenderOptions): void {
  const transport =
    options.protocol === UDP
      ? "UDP"
      : options.protocol === WS || options.protocol === WSS
        ? "WebSocket"
        : undefined;
  if (!transport) return;
  const unsupported = [
    "init_buf_size",
    "max_buf_size",
    "request_timeout",
    "request_min_throughput",
    "retry_timeout",
    "stdlib_http",
  ] as const;
  for (const key of unsupported) {
    if (options[key] !== undefined) {
      throw new Error(
        `'${key}' option is not supported for QWP ${transport} transport, it applies to the http/tcp transports only`,
      );
    }
  }
  // The keys above are ILP-only. These two classes are transport-scoped
  // instead: the connect string rejects them through parseProtocolVersion()
  // and parseUdpOptions() for udp, and through the QWP schema's relocation
  // hints for ws/wss, but neither runs when the sender is built from an
  // options object -- so a caller who pinned a protocol version or capped a
  // datagram on a WebSocket sender got no setting and no diagnostic.
  if (options.protocol_version !== undefined) {
    throw new Error(
      `'protocol_version' is not used by the ${options.protocol} transport`,
    );
  }
  if (transport === "WebSocket") {
    for (const key of ["max_datagram_size", "multicast_ttl"] as const) {
      if (options[key] !== undefined) {
        throw new Error(
          `'${key}' option is not supported for QWP WebSocket transport, it applies to the udp transport only`,
        );
      }
    }
  }
}

/** @ignore Rejects security options that the fire-and-forget UDP wire cannot honor. */
function validateUdpSecurityOptions(options: SenderOptions): void {
  if (options.protocol !== UDP) return;
  if (options.tls_verify !== undefined || options.tls_ca !== undefined) {
    throw new Error("TLS is not supported for QWP UDP transport");
  }
  if (
    options.username !== undefined ||
    options.password !== undefined ||
    options.token !== undefined ||
    // token_x/token_y are accepted and ignored on http and tcp, so they are
    // the two keys a TCP JWK connect string still carries after the ones
    // above have been removed. Left out, the diagnostic walked the user
    // through their credentials one error at a time and then fell silent on
    // the last pair, reading as if it had accepted them.
    options.token_x !== undefined ||
    options.token_y !== undefined ||
    options.auth !== undefined ||
    options.jwk !== undefined
  ) {
    throw new Error("authentication is not supported for QWP UDP transport");
  }
}

/**
 * @ignore
 * The ws/wss counterpart of {@link validateUdpSecurityOptions}, for the
 * programmatic path only: a `ws::`/`wss::` connect string is validated by
 * resolveQwpNodeClientConfig(), which rejects all of this already. Built from
 * an options object those keys used to be read by nobody and dropped in
 * silence, so a sender the caller believed was authenticated, or verifying a
 * custom CA, was neither.
 */
function validateWebSocketSecurityOptions(options: SenderOptions): void {
  if (options.protocol !== WS && options.protocol !== WSS) return;
  if (options.protocol === WS) {
    if (options.tls_verify !== undefined || options.tls_ca !== undefined) {
      throw new Error(
        "tls_verify and tls_ca are only supported by the wss protocol",
      );
    }
  }
  if (
    // QWP authenticates with HTTP Basic or Bearer on the upgrade; it has no
    // JWK path at all, so these cannot be honoured by any spelling. token_x
    // and token_y are what a TCP JWK config still carries once keyId/token
    // have been renamed, so they are named here for the same reason UDP names
    // them: a diagnostic that stops short of them reads as if it accepted them.
    options.auth !== undefined ||
    options.jwk !== undefined ||
    options.token_x !== undefined ||
    options.token_y !== undefined
  ) {
    throw new Error(
      "JWK authentication is not supported for QWP WebSocket transport; use 'username' and 'password', or 'token'",
    );
  }
  if (
    options.qwp?.webSocket?.authorization !== undefined &&
    (options.username !== undefined ||
      options.password !== undefined ||
      options.token !== undefined)
  ) {
    // The same rule the custom-agent branch of createConfiguredQwpSender()
    // applies to TLS: two ways of configuring one channel, so reject the
    // ambiguity rather than silently picking a winner. Letting the explicit
    // header win connected as a different principal than the credentials the
    // caller also supplied, with nothing to say which was used.
    throw new Error(
      "a custom QWP 'qwp.webSocket.authorization' header cannot be combined with 'username'/'password' or 'token'; supply only one",
    );
  }
}

function parseStdlibTransport(options: SenderOptions) {
  parseBoolean(options, "stdlib_http", "stdlib http");
}

function parseBoolean(
  options: SenderOptions,
  property: string,
  description: string,
  offValue = OFF,
) {
  if (options[property]) {
    const property_str = options[property];
    switch (property_str) {
      case ON:
        options[property] = true;
        break;
      case offValue:
        options[property] = false;
        break;
      default:
        throw new Error(`Invalid ${description} option: '${property_str}'`);
    }
  }
}

function parseInteger(
  options: SenderOptions,
  property: string,
  description: string,
  lowerBound: number,
) {
  if (options[property]) {
    const property_str = options[property];
    options[property] = Number(property_str);
    if (isNaN(options[property])) {
      throw new Error(
        `Invalid ${description} option, not a number: '${property_str}'`,
      );
    }
    if (
      !Number.isInteger(options[property]) ||
      options[property] < lowerBound
    ) {
      throw new Error(`Invalid ${description} option: ${options[property]}`);
    }
  }
}

export {
  SenderOptions,
  qwpConfig,
  ExtraOptions,
  QwpExtraOptions,
  HTTP,
  HTTPS,
  TCP,
  TCPS,
  WS,
  WSS,
  UDP,
  validateQwpUnsupportedOptions,
  validateUdpSecurityOptions,
  validateWebSocketSecurityOptions,
  PROTOCOL_VERSION_AUTO,
  PROTOCOL_VERSION_V1,
  PROTOCOL_VERSION_V2,
  PROTOCOL_VERSION_V3,
};
