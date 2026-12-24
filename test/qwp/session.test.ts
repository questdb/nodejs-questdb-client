import { Agent as HttpAgent } from "node:http";
import { Agent as HttpsAgent } from "node:https";
import { describe, expect, it, vi } from "vitest";
import {
  bootstrapQwpBrowserSession,
  connectQwpBrowserClient,
  connectQwpBrowserEgress,
  createQwpBrowserClient,
  createQwpBrowserSender,
  QwpBrowserSessionBootstrapError,
  QwpWebSocketLike,
} from "../../packages/browser-client/src";
import {
  connectQwpNodeEgress,
  createQwpNodeClient,
  createQwpNodeSender,
  QwpDurableAckUnavailableError,
  QwpFailoverError,
  QwpRoleMismatchError,
  QwpVersionMismatchError,
} from "../../packages/nodejs-client/src";
import {
  QWP_COLUMN_TYPE,
  QWP_COMPRESSION_CODEC,
  QWP_EGRESS_CAPABILITY,
  QWP_EGRESS_MESSAGE,
  QWP_FLAG_DEFER_COMMIT,
  QWP_FLAG_DELTA_SYMBOL_DICTIONARY,
  QWP_INGRESS_PROGRESS_KIND,
  QWP_MAX_ROWS_PER_TABLE,
  QWP_MAX_TABLES_PER_FRAME,
  QWP_RECONNECT_EVENT_KIND,
  QWP_STATUS,
  QWP_SENDER_ERROR_CATEGORY,
  QWP_SENDER_ERROR_POLICY,
  QWP_UPGRADE_ERROR_KIND,
  QWP_UPGRADE_TIMEOUT_PHASE,
  QwpBatchTooLargeError,
  QwpByteReader,
  QwpByteWriter,
  type QwpConnectionCloseInfo,
  QwpEgressServiceAccountUnsupportedError,
  type QwpReconnectEvent,
  decodeQwpFrame,
  decodeQwpIngressSymbolDictionaryDelta,
  encodeQwpDurableAckPollFrame,
  encodeQwpFrame,
  encodeQwpIngressFrame,
  encodeQwpQueryRequest,
  QWP_DURABLE_ACK_WEBSOCKET_PROTOCOL,
  QwpIngressNackError,
  QwpProtocolError,
  QwpIngressResponse,
  type QwpSenderError,
  QwpTableBuffer,
  QwpSendClosedError,
  QwpSendTimeoutError,
  QwpUpgradeError,
  QwpSymbolDictionary,
  readQwpVarintNumber,
  writeQwpVarint,
} from "../../packages/client-core/src/qwp";
// Internal: neither package root exports these.
import type { QwpBinaryConnection } from "../../packages/client-core/src/_qwp/_internal/binary-connection";
// All internal: neither package root exports the ingress session or a raw
// connection helper.
import {
  connectQwpBrowserIngress,
  connectQwpBrowserWebSocket,
  createQwpBrowserConnectionFactory,
} from "../../packages/browser-client/src/qwp";
import { connectQwpNodeWebSocket } from "../../packages/nodejs-client/src/qwp";
import { QwpIngressSession } from "../../packages/client-core/src/_qwp/ingress-session";
import { QwpAsyncQueue } from "../../packages/client-core/src/_qwp/_internal/async-queue";
import { openQwpWebSocket } from "../../packages/client-core/src/_qwp/_internal/websocket-connection";
import { publishAndWait, waitForPublished } from "./publish-and-wait";

type Listener = (event: unknown) => void;

class FakeWebSocket {
  binaryType = "blob";
  readyState = 0;
  protocol = "";
  bufferedAmount = 0;
  readonly sent: Uint8Array[] = [];
  readonly closeCalls: { code?: number; reason?: string }[] = [];
  onSend?: (payload: Uint8Array) => void;
  protected readonly listeners = new Map<string, Listener[]>();

  addEventListener(type: string, listener: Listener): void {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: string, listener: Listener): void {
    const listeners = this.listeners.get(type);
    if (!listeners) return;
    const index = listeners.indexOf(listener);
    if (index >= 0) listeners.splice(index, 1);
    if (listeners.length === 0) this.listeners.delete(type);
  }

  listenerCount(): number {
    let count = 0;
    for (const listeners of this.listeners.values()) count += listeners.length;
    return count;
  }

  send(payload: Uint8Array): void {
    this.sent.push(payload.slice());
    this.onSend?.(payload);
  }

  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason });
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close", {
      code: code ?? 1000,
      reason: reason ?? "",
      wasClean: true,
    });
  }

  open(): void {
    this.readyState = 1;
    this.emit("open", {});
  }

  message(data: unknown): void {
    this.emit("message", { data });
  }

  error(): void {
    this.emit("error", {});
  }

  protected emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  protected listenerCountFor(type: string): number {
    return (this.listeners.get(type) ?? []).length;
  }
}

/**
 * Records whether an `error` listener existed each time close() was called.
 *
 * Closing a socket that is still CONNECTING makes `ws` emit `error`, and it
 * does so on a later tick, so a synchronous throw here would only be swallowed
 * by closeSocket()'s own try/catch and prove nothing. `ws` is an EventEmitter
 * rather than an EventTarget, so that deferred `error` is rethrown into the
 * process when nothing is subscribed. The observable invariant this client has
 * to hold is therefore the ordering itself: never close a connecting socket
 * before its error listener is attached.
 */
class FakeNodeWebSocket extends FakeWebSocket {
  readonly errorListenerAtClose: boolean[] = [];

  close(code?: number, reason?: string): void {
    if (this.readyState !== 3) {
      this.errorListenerAtClose.push(this.listenerCountFor("error") > 0);
    }
    super.close(code, reason);
  }
}

class FakeStuckCloseWebSocket extends FakeWebSocket {
  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason });
  }
}

class FakeStuckCloseNodeWebSocket extends FakeStuckCloseWebSocket {
  terminateCalls = 0;

  terminate(): void {
    this.terminateCalls++;
    this.readyState = 3;
  }
}

/**
 * Validates close() as a browser does, before it changes any state: a code
 * other than 1000 or 3000-4999 throws InvalidAccessError, and a reason over
 * 123 UTF-8 bytes throws SyntaxError. It has no terminate().
 */
class FakeBrowserCloseWebSocket extends FakeWebSocket {
  readonly refusedCloseCalls: { code?: number; reason?: string }[] = [];

  close(code?: number, reason?: string): void {
    if (code !== undefined && code !== 1000 && (code < 3000 || code > 4999)) {
      this.refusedCloseCalls.push({ code, reason });
      throw new DOMException(`invalid code ${code}`, "InvalidAccessError");
    }
    if (
      reason !== undefined &&
      new TextEncoder().encode(reason).byteLength > 123
    ) {
      this.refusedCloseCalls.push({ code, reason });
      throw new DOMException("reason is too long", "SyntaxError");
    }
    this.acceptClose(code, reason);
  }

  /** Answers an accepted close at once, as a server that reads does. */
  protected acceptClose(code?: number, reason?: string): void {
    super.close(code, reason);
  }
}

/**
 * A browser socket whose server has not read the client's close yet: an
 * accepted close leaves the socket CLOSING until answerClose().
 */
class FakeBrowserStuckCloseWebSocket extends FakeBrowserCloseWebSocket {
  protected acceptClose(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason });
    if (this.readyState === 1) this.readyState = 2;
  }

  /** Delivers the server's reply, echoing the close the client sent. */
  answerClose(): void {
    const sent = this.closeCalls[this.closeCalls.length - 1];
    this.readyState = 3;
    this.emit("close", {
      code: sent?.code ?? 1005,
      reason: sent?.reason ?? "",
      wasClean: true,
    });
  }
}

/**
 * Refuses close() the way `ws` refuses a code or reason it rejects: it enters
 * CLOSING first, throws after, and then ignores every later close().
 */
class FakeRefusingCloseNodeWebSocket extends FakeStuckCloseNodeWebSocket {
  close(code?: number, reason?: string): void {
    this.closeCalls.push({ code, reason });
    if (this.readyState !== 1) return;
    this.readyState = 2;
    throw new RangeError("The message must not be greater than 123 bytes");
  }
}

class FakeBackpressuredWebSocket extends FakeWebSocket {
  send(payload: Uint8Array): void {
    this.bufferedAmount += payload.byteLength;
    super.send(payload);
  }

  drain(bytes = this.bufferedAmount): void {
    this.bufferedAmount = Math.max(0, this.bufferedAmount - bytes);
  }
}

class FakeCallbackWebSocket extends FakeWebSocket {
  readonly sendCallbacks: ((error?: Error) => void)[] = [];

  sendWithCallback(
    payload: Uint8Array,
    callback: (error?: Error) => void,
  ): void {
    super.send(payload);
    this.sendCallbacks.push(callback);
  }

  completeSend(error?: Error): void {
    const callback = this.sendCallbacks.shift();
    if (!callback) throw new Error("no pending WebSocket send");
    callback(error);
  }
}

class FakePingWebSocket extends FakeWebSocket {
  pingCalls = 0;
  onPing?: () => void;

  ping(): void {
    this.pingCalls++;
    this.onPing?.();
  }
}

function asQwpSocket(socket: FakeWebSocket): QwpWebSocketLike {
  return socket as unknown as QwpWebSocketLike;
}

function ingressResponse(
  status: number,
  sequence: bigint,
  message?: string,
  tables: readonly [string, bigint][] = [],
): Uint8Array {
  const writer = new QwpByteWriter();
  writer.writeUint8(status).writeBigUint64(sequence);
  if (status === QWP_STATUS.OK) {
    writeIngressTables(writer, tables);
  } else {
    const encoded = new TextEncoder().encode(message ?? "rejected");
    writer.writeUint16(encoded.length).writeBytes(encoded);
  }
  return writer.toUint8Array();
}

function durableResponse(tables: readonly [string, bigint][]): Uint8Array {
  const writer = new QwpByteWriter().writeUint8(QWP_STATUS.DURABLE_ACK);
  writeIngressTables(writer, tables);
  return writer.toUint8Array();
}

function writeIngressTables(
  writer: QwpByteWriter,
  tables: readonly [string, bigint][],
): void {
  writer.writeUint16(tables.length);
  for (const [name, sequenceTransaction] of tables) {
    const encoded = new TextEncoder().encode(name);
    writer
      .writeUint16(encoded.length)
      .writeBytes(encoded)
      .writeBigInt64(sequenceTransaction);
  }
}

function firstIngressTableRowCount(payload: Uint8Array): number {
  const frame = decodeQwpFrame(payload);
  const reader = new QwpByteReader(frame.payload);
  if ((frame.flags & QWP_FLAG_DELTA_SYMBOL_DICTIONARY) !== 0) {
    readQwpVarintNumber(reader, "dictionary start ID");
    const entries = readQwpVarintNumber(reader, "dictionary entry count");
    for (let index = 0; index < entries; index++) {
      const length = readQwpVarintNumber(reader, "dictionary entry length");
      reader.readBytes(length, "dictionary entry");
    }
  }
  const nameLength = readQwpVarintNumber(reader, "table name length");
  reader.readBytes(nameLength, "table name");
  return readQwpVarintNumber(reader, "row count");
}

function longTable(name: string, values: readonly bigint[]): QwpTableBuffer {
  const table = new QwpTableBuffer(name);
  for (const value of values) {
    table.getOrCreateColumn("value", QWP_COLUMN_TYPE.LONG)!.values.push(value);
    table.nextRow();
  }
  return table;
}

function symbolTable(name: string, values: readonly string[]): QwpTableBuffer {
  const table = new QwpTableBuffer(name);
  for (const value of values) {
    table
      .getOrCreateColumn("symbol", QWP_COLUMN_TYPE.SYMBOL)!
      .values.push(value);
    table.nextRow();
  }
  return table;
}

function serverInfoFrame(
  compression?: {
    codec: number;
    level: number;
  },
  version = 1,
  capabilities = 0,
): Uint8Array {
  const writer = new QwpByteWriter();
  writer
    .writeUint8(QWP_EGRESS_MESSAGE.SERVER_INFO)
    .writeUint8(0)
    .writeBigUint64(1n)
    .writeUint32(
      (compression ? QWP_EGRESS_CAPABILITY.COMPRESSION : 0) | capabilities,
    )
    .writeBigInt64(123n)
    .writeUint16(0)
    .writeUint16(0);
  if (compression) {
    writer.writeUint8(compression.codec).writeUint8(compression.level);
  }
  const frame = encodeQwpFrame(writer.toUint8Array());
  frame[4] = version; // the version the connection negotiated
  return frame;
}

function ingressServerInfo(
  maxBatchSizeBytes: number,
  durableAckEnabled = false,
): Uint8Array {
  return new QwpByteWriter()
    .writeUint8(QWP_STATUS.SERVER_INFO)
    .writeUint32(maxBatchSizeBytes)
    .writeUint8(durableAckEnabled ? 0x01 : 0x00)
    .toUint8Array();
}

/**
 * Opens a fake socket the way a real server answers a durable-ACK browser
 * upgrade: the subprotocol echo (set by the caller before connecting) confirms
 * only that the server speaks the browser negotiation, and the SERVER_INFO
 * capability byte carries the verdict. Sending the echo without the frame is
 * what a server with durable ACK disabled does, so it must not read as enabled.
 */
function openDurableAckBrowserSocket(socket: FakeWebSocket): void {
  socket.open();
  socket.message(ingressServerInfo(1_048_576, true));
}

/**
 * `toMatchObject` matches nested objects partially, but `Partial<T>` only
 * relaxes the top level, so the nested response needs relaxing too.
 */
type QwpIngressNackMatch = Partial<Omit<QwpIngressNackError, "response">> & {
  response: Partial<QwpIngressResponse>;
};

describe("QWP endpoint credential redaction", () => {
  // A URL carrying userinfo carries a live credential, and QwpUpgradeError.url
  // is the field a connect failure is most often logged through. Nothing
  // asserted the redaction, so a subclass could -- and did -- defeat it.
  const CREDENTIALED = "wss://alice:s3cr3t@questdb.example:9000/write/v4";
  const REDACTED = "wss://questdb.example:9000/write/v4";

  it("strips userinfo from every QwpUpgradeError subclass", () => {
    const errors = [
      new QwpUpgradeError("boom", {
        kind: QWP_UPGRADE_ERROR_KIND.TRANSPORT,
        url: CREDENTIALED,
      }),
      new QwpRoleMismatchError("primary", "REPLICA", CREDENTIALED),
      new QwpDurableAckUnavailableError(CREDENTIALED),
      new QwpVersionMismatchError(2, 1, CREDENTIALED),
    ];
    for (const error of errors) {
      expect(error.url, `${error.name}.url`).toBe(REDACTED);
      expect(error.message, `${error.name}.message`).not.toContain("s3cr3t");
    }
  });

  it("strips userinfo from failover attempts and their message", () => {
    const failover = new QwpFailoverError([
      { endpoint: CREDENTIALED, error: new Error("refused") },
    ]);
    expect(failover.attempts[0].endpoint).toBe(REDACTED);
    expect(failover.message).not.toContain("s3cr3t");

    const malformed = new QwpFailoverError([
      { endpoint: "wss://alice:s3cr3t@", error: new Error("invalid URL") },
    ]);
    expect(malformed.attempts[0].endpoint).toBe(
      "wss://<redacted>@<invalid-url>",
    );
    expect(malformed.message).not.toContain("s3cr3t");
  });

  it("strips userinfo from an endpoint written without its scheme", () => {
    // Without `ws://` the URL parser reads `alice:` as the scheme and finds no
    // userinfo, so the password reached the message verbatim. QuestDB's own
    // default credentials fit this shape exactly.
    for (const [endpoint, redacted] of [
      [
        "alice:s3cr3t@questdb.example:9000/write/v4",
        "<redacted>@questdb.example:9000/write/v4",
      ],
      [
        "//alice:s3cr3t@questdb.example:9000",
        "//<redacted>@questdb.example:9000",
      ],
      ["alice_1:s3cr3t@questdb.example", "<redacted>@questdb.example"],
      ["alice:p@ss/w0rd@questdb.example", "<redacted>@questdb.example"],
    ] as const) {
      const failover = new QwpFailoverError([
        { endpoint, error: new Error("refused") },
      ]);
      expect(failover.attempts[0].endpoint).toBe(redacted);
      expect(failover.message).not.toMatch(/s3cr3t|p@ss|w0rd/);
    }
    const parsed = new QwpFailoverError([
      {
        endpoint: new URL("alice:s3cr3t@questdb.example:9000"),
        error: new Error("refused"),
      },
    ]);
    expect(parsed.attempts[0].endpoint).toBe("<redacted>@questdb.example:9000");
    // Relative browser endpoints carry no userinfo and stay readable.
    const relative = new QwpFailoverError([
      { endpoint: "/proxy/@team/write/v4", error: new Error("refused") },
    ]);
    expect(relative.attempts[0].endpoint).toBe("/proxy/@team/write/v4");
  });

  it("keeps the password out of scheme-less cluster URL errors", () => {
    for (const url of [
      "admin:s3cr3t@questdb.example:9000",
      "//admin:s3cr3t@questdb.example:9000",
    ]) {
      const node = () => createQwpNodeClient({ cluster: { url } });
      expect(node).toThrow(/QWP cluster URL/);
      expect(node).not.toThrow(/s3cr3t/);
      const browser = () => createQwpBrowserClient({ cluster: { url } });
      expect(browser).toThrow(/QWP browser cluster URL/);
      expect(browser).not.toThrow(/s3cr3t/);
    }
    // A failover entry written the same way, under a cluster and on a
    // sender's own endpoint list, which is compared with the primary's scheme.
    const clusterFailover = () =>
      createQwpNodeClient({
        cluster: {
          url: "ws://questdb.example:9000",
          failoverUrls: ["admin:s3cr3t@backup.example:9000"],
        },
      });
    expect(clusterFailover).toThrow(/QWP cluster URL must use WS or WSS/);
    expect(clusterFailover).not.toThrow(/s3cr3t/);
    const senderFailover = () =>
      createQwpNodeSender({
        url: "ws://questdb.example:9000/write/v4",
        failoverUrls: ["admin:s3cr3t@backup.example:9000/write/v4"],
      });
    expect(senderFailover).toThrow(
      /uses 'admin' but the preferred endpoint uses 'ws'/,
    );
    expect(senderFailover).not.toThrow(/s3cr3t/);
  });

  it("resolves a relative browser primary before checking failover schemes", () => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
    Object.defineProperty(globalThis, "location", {
      configurable: true,
      value: { href: "https://questdb.example/app" },
    });
    try {
      expect(() =>
        createQwpBrowserConnectionFactory({
          url: "/write/v4",
          failoverUrls: ["ws://backup.example/write/v4"],
        }),
      ).toThrow(/uses 'ws' but the preferred endpoint uses 'wss'/);
    } finally {
      if (previous) Object.defineProperty(globalThis, "location", previous);
      else delete (globalThis as { location?: unknown }).location;
    }
  });

  it("strips userinfo from browser URL validation errors", async () => {
    // Thrown on a caller-supplied endpoint before any connection is made.
    const rejection = bootstrapQwpBrowserSession({
      url: "wss://alice:s3cr3t@questdb.example:9000/exec",
      authentication: { type: "bearer", token: "t" },
    });
    await expect(rejection).rejects.toThrow(/must use HTTP or HTTPS/);
    await expect(rejection).rejects.not.toThrow(/s3cr3t/);
  });
});

describe("QWP WebSocket adapters", () => {
  it.each(["browser", "node"] as const)(
    "validates %s timeouts before creating a WebSocket",
    async (runtime) => {
      let factoryCalls = 0;
      const factory = (): QwpWebSocketLike => {
        factoryCalls++;
        return asQwpSocket(new FakeWebSocket());
      };
      const connecting =
        runtime === "browser"
          ? connectQwpBrowserWebSocket({
              url: "ws://localhost:9000/write/v4",
              closeTimeoutMs: 0,
              webSocketFactory: factory,
            })
          : connectQwpNodeWebSocket({
              url: "ws://localhost:9000/write/v4",
              closeTimeoutMs: 0,
              webSocketFactory: factory,
            });

      await expect(connecting).rejects.toThrow(
        "closeTimeoutMs must be a positive finite number",
      );
      expect(factoryCalls).toBe(0);
    },
  );

  // Each of these is passed straight to setTimeout. Above the host ceiling the
  // delay is clamped to ~1ms, so a long opening budget becomes an instant one.
  it.each([
    "connectTimeoutMs",
    "authTimeoutMs",
    "sendTimeoutMs",
    "closeTimeoutMs",
  ] as const)(
    "rejects %s above the host timer ceiling without creating a WebSocket",
    async (name) => {
      const timerCeiling = 0x7fffffff;
      let factoryCalls = 0;
      await expect(
        connectQwpBrowserWebSocket({
          url: "ws://localhost:9000/write/v4",
          [name]: timerCeiling + 1,
          webSocketFactory: () => {
            factoryCalls++;
            return asQwpSocket(new FakeWebSocket());
          },
        }),
      ).rejects.toThrow(
        `${name} must be a positive finite number no greater than ${timerCeiling}`,
      );
      expect(factoryCalls).toBe(0);
      // Retrying cannot fix an option, so the reconnect loop must not burn its
      // budget on this rejection.
      await expect(
        connectQwpBrowserWebSocket({
          url: "ws://localhost:9000/write/v4",
          [name]: timerCeiling + 1,
          webSocketFactory: () => asQwpSocket(new FakeWebSocket()),
        }),
      ).rejects.toMatchObject({ retryable: false });
    },
  );

  // The negotiation budget arms its own setTimeout, so it needs the same
  // ceiling -- and the same before-the-socket, non-retryable treatment as the
  // four transport timeouts above. The raw path used to read it inside the
  // opened-connection callback, which rejected only after a socket existed.
  it("rejects ingressNegotiationTimeoutMs above the host timer ceiling before opening a socket", async () => {
    const timerCeiling = 0x7fffffff;
    const message = `ingressNegotiationTimeoutMs must be a non-negative finite number no greater than ${timerCeiling}`;
    let factoryCalls = 0;
    const webSocketFactory = () => {
      factoryCalls++;
      return asQwpSocket(new FakeWebSocket());
    };

    await expect(
      connectQwpBrowserWebSocket({
        url: "ws://localhost:9000/write/v4",
        ingressNegotiationTimeoutMs: timerCeiling + 1,
        webSocketFactory,
      }),
    ).rejects.toThrow(message);
    await expect(
      connectQwpBrowserIngress({
        url: "ws://localhost:9000/write/v4",
        ingressNegotiationTimeoutMs: timerCeiling + 1,
        webSocketFactory,
      }),
    ).rejects.toThrow(message);
    expect(factoryCalls).toBe(0);

    // Retrying cannot fix an option, so a reconnecting session must not spend
    // its whole budget re-throwing this.
    await expect(
      connectQwpBrowserWebSocket({
        url: "ws://localhost:9000/write/v4",
        ingressNegotiationTimeoutMs: timerCeiling + 1,
        webSocketFactory: () => asQwpSocket(new FakeWebSocket()),
      }),
    ).rejects.toMatchObject({ retryable: false });

    // The inclusive ceiling and zero stay legal, and reach the socket: the
    // connection then fails for its own reason, never for the option.
    for (const timeoutMs of [timerCeiling, 0]) {
      let accepted = 0;
      const error = await connectQwpBrowserWebSocket({
        url: "ws://localhost:9000/write/v4",
        ingressNegotiationTimeoutMs: timeoutMs,
        webSocketFactory: () => {
          accepted++;
          const socket = new FakeWebSocket();
          queueMicrotask(() => socket.close(1006, "refused"));
          return asQwpSocket(socket);
        },
      }).then(
        () => undefined,
        (reason: unknown) => reason as Error,
      );
      expect(accepted).toBe(1);
      expect(error?.message ?? "").not.toContain("ingressNegotiationTimeoutMs");
    }
  });

  it("bootstraps a browser qdb_session with Basic authentication", async () => {
    let requestedUrl: URL | undefined;
    let requestedInit: RequestInit | undefined;
    const result = await bootstrapQwpBrowserSession({
      url: "https://questdb.example/exec?tenant=blue",
      authentication: {
        type: "basic",
        username: "admin",
        password: "quest",
      },
      fetch: async (input, init) => {
        requestedUrl = new URL(input);
        requestedInit = init;
        return new Response('{"dataset":[[1]]}', {
          status: 200,
          statusText: "OK",
        });
      },
    });

    expect(result).toMatchObject({ status: 200 });
    expect(requestedUrl?.pathname).toBe("/exec");
    expect(requestedUrl?.searchParams.get("tenant")).toBe("blue");
    expect(requestedUrl?.searchParams.get("query")).toBe("select 1");
    expect(requestedUrl?.searchParams.get("session")).toBe("true");
    expect(requestedInit).toMatchObject({
      method: "GET",
      credentials: "include",
      headers: {
        Accept: "application/json",
        Authorization: "Basic YWRtaW46cXVlc3Q=",
        "Cache-Control": "no-store",
      },
    });
  });

  it("bootstraps REST/OIDC bearer auth and safely quotes a service account", async () => {
    let requestedUrl: URL | undefined;
    let requestedInit: RequestInit | undefined;
    const result = await bootstrapQwpBrowserSession({
      url: "https://questdb.example/exec",
      authentication: { type: "bearer", token: "access-token" },
      serviceAccount: "market'maker",
      fetch: async (input, init) => {
        requestedUrl = new URL(input);
        requestedInit = init;
        return new Response("{}", { status: 200 });
      },
    });

    expect(result).toMatchObject({
      status: 200,
      serviceAccount: "market'maker",
    });
    expect(requestedUrl?.searchParams.get("query")).toBe(
      "assume service account 'market''maker'",
    );
    expect(requestedInit).toMatchObject({
      credentials: "include",
      headers: { Authorization: "Bearer access-token" },
    });
  });

  it("classifies rejected browser session credentials without failing over", async () => {
    const requestedHosts: string[] = [];
    await expect(
      connectQwpBrowserWebSocket({
        url: "wss://primary.example/write/v4",
        failoverUrls: ["wss://secondary.example/write/v4"],
        sessionBootstrap: {
          authentication: { type: "bearer", token: "invalid" },
          fetch: async (input) => {
            requestedHosts.push(new URL(input).host);
            return new Response("invalid token", {
              status: 401,
              statusText: "Unauthorized",
            });
          },
        },
        webSocketFactory: () => {
          throw new Error("WebSocket must not open after failed login");
        },
      }),
    ).rejects.toMatchObject({
      name: "QwpBrowserSessionBootstrapError",
      kind: QWP_UPGRADE_ERROR_KIND.AUTHENTICATION,
      retryable: false,
      tryNextEndpoint: false,
      statusCode: 401,
      responseBody: "invalid token",
    } satisfies Partial<QwpBrowserSessionBootstrapError>);
    expect(requestedHosts).toEqual(["primary.example"]);
  });

  it("bounds and cancels rejected browser bootstrap response bodies", async () => {
    let producedBytes = 0;
    let cancelled = false;
    const chunk = new Uint8Array(768).fill("x".charCodeAt(0));
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        producedBytes += chunk.byteLength;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });

    await expect(
      bootstrapQwpBrowserSession({
        url: "https://questdb.example/exec",
        authentication: { type: "bearer", token: "invalid" },
        fetch: async () =>
          new Response(body, { status: 500, statusText: "Server Error" }),
      }),
    ).rejects.toMatchObject({
      name: "QwpBrowserSessionBootstrapError",
      responseBody: "x".repeat(1_024),
    } satisfies Partial<QwpBrowserSessionBootstrapError>);
    expect(cancelled).toBe(true);
    expect(producedBytes).toBeLessThanOrEqual(chunk.byteLength * 3);
  });

  it("completes the browser session bootstrap before opening WebSocket", async () => {
    const socket = new FakeWebSocket();
    const events: string[] = [];
    const connecting = connectQwpBrowserWebSocket({
      url: "wss://questdb.example/proxy/write/v4?tenant=blue&query=stale&session=false&qwp_browser_handshake=v1&qwp_accept_encoding=zstd&qwp_max_batch_rows=10&qwp_max_version=3&qwp_owned_by=team",
      sessionBootstrap: {
        authentication: { type: "bearer", token: "rest-token" },
        fetch: async (input) => {
          events.push(`fetch:${new URL(input).toString()}`);
          return new Response("{}", { status: 200 });
        },
      },
      webSocketFactory: () => {
        events.push("websocket");
        queueMicrotask(() => socket.open());
        return asQwpSocket(socket);
      },
    });

    const connection = await connecting;
    expect(events).toHaveLength(2);
    const bootstrapUrl = new URL(events[0].slice("fetch:".length));
    expect(bootstrapUrl.pathname).toBe("/proxy/exec");
    expect(bootstrapUrl.searchParams.get("tenant")).toBe("blue");
    expect(bootstrapUrl.searchParams.get("query")).toBe("select 1");
    expect(bootstrapUrl.searchParams.get("session")).toBe("true");
    expect(bootstrapUrl.searchParams.has("qwp_browser_handshake")).toBe(false);
    expect(bootstrapUrl.searchParams.has("qwp_accept_encoding")).toBe(false);
    expect(bootstrapUrl.searchParams.has("qwp_max_batch_rows")).toBe(false);
    expect(bootstrapUrl.searchParams.has("qwp_max_version")).toBe(false);
    expect(bootstrapUrl.searchParams.has("qwp_owned_by")).toBe(false);
    expect(events[1]).toBe("websocket");
    await connection.close();
  });

  it("infers bootstrap REST URLs from relative browser endpoints", async () => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, "location");
    Object.defineProperty(globalThis, "location", {
      configurable: true,
      value: { href: "https://questdb.example/console/" },
    });
    try {
      const socket = new FakeWebSocket();
      const bootstrapUrls: URL[] = [];
      const connection = await connectQwpBrowserWebSocket({
        url: "/write/v4",
        sessionBootstrap: {
          authentication: { type: "bearer", token: "rest-token" },
          fetch: async (input) => {
            bootstrapUrls.push(new URL(input));
            return new Response("{}", { status: 200 });
          },
        },
        webSocketFactory: () => {
          queueMicrotask(() => socket.open());
          return asQwpSocket(socket);
        },
      });

      expect(bootstrapUrls).toHaveLength(1);
      expect(bootstrapUrls[0].origin).toBe("https://questdb.example");
      expect(bootstrapUrls[0].pathname).toBe("/exec");
      await connection.close();
    } finally {
      if (previous) Object.defineProperty(globalThis, "location", previous);
      else delete (globalThis as { location?: unknown }).location;
    }
  });

  it.each([
    ["a page with a <base> element", "https://questdb.example/app/reports/"],
    ["a srcdoc frame", "about:srcdoc"],
  ])(
    "resolves relative URLs in %s as the browser does",
    async (_kind, pageUrl) => {
      // new WebSocket() and fetch() resolve a URL against the document's base
      // URL. The page's own URL is another one here, or resolves nothing.
      vi.stubGlobal("location", { href: pageUrl });
      vi.stubGlobal("document", { baseURI: "https://questdb.example/app/" });
      try {
        const withoutQuery = (url: string | URL) => {
          const { origin, pathname } = new URL(url);
          return origin + pathname;
        };
        for (const [connect, url] of [
          [connectQwpBrowserEgress, "read/v1"],
          [connectQwpBrowserIngress, "write/v4"],
        ] as const) {
          const requested: string[] = [];
          await expect(
            connect({
              url,
              reconnect: false,
              sessionBootstrap: {
                authentication: { type: "bearer", token: "rest-token" },
                fetch: async (input) => {
                  requested.push(withoutQuery(input));
                  return new Response("{}", { status: 200 });
                },
              },
              webSocketFactory: (endpoint) => {
                requested.push(withoutQuery(endpoint));
                throw new Error("the test needs no connection");
              },
            }),
          ).rejects.toThrow("the test needs no connection");
          expect(requested).toEqual([
            "https://questdb.example/app/exec",
            `https://questdb.example/app/${url}`,
          ]);
        }

        let bootstrapUrl: string | undefined;
        await bootstrapQwpBrowserSession({
          url: "proxy/exec",
          authentication: { type: "bearer", token: "rest-token" },
          fetch: async (input) => {
            bootstrapUrl = withoutQuery(input);
            return new Response("{}", { status: 200 });
          },
        });
        expect(bootstrapUrl).toBe("https://questdb.example/app/proxy/exec");

        // The base decides the scheme too, which failover must not change.
        expect(() =>
          createQwpBrowserConnectionFactory({
            url: "write/v4",
            failoverUrls: ["ws://backup.example/write/v4"],
          }),
        ).toThrow(/uses 'ws' but the preferred endpoint uses 'wss'/);
        // A cluster URL must be absolute, and the error names what it became.
        await expect(
          connectQwpBrowserClient({ cluster: { url: "write/v4" } }),
        ).rejects.toThrow(
          "QWP browser cluster URL must use WS or WSS: https://questdb.example/app/write/v4",
        );
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it("includes a stalled browser bootstrap in the connection deadline", async () => {
    vi.useFakeTimers();
    try {
      let bootstrapSignal: AbortSignal | null | undefined;
      let webSocketFactoryCalls = 0;
      const connecting = connectQwpBrowserWebSocket({
        url: "wss://questdb.example/write/v4",
        connectTimeoutMs: 25,
        sessionBootstrap: {
          authentication: { type: "bearer", token: "rest-token" },
          fetch: async (_input, init) => {
            bootstrapSignal = init?.signal;
            return new Promise<Response>((_resolve, reject) => {
              bootstrapSignal?.addEventListener(
                "abort",
                () => reject(new Error("bootstrap aborted")),
                { once: true },
              );
            });
          },
        },
        webSocketFactory: () => {
          webSocketFactoryCalls++;
          return asQwpSocket(new FakeWebSocket());
        },
      });
      const rejected = expect(connecting).rejects.toMatchObject({
        name: "QwpUpgradeError",
        kind: QWP_UPGRADE_ERROR_KIND.TIMEOUT,
        retryable: true,
        tryNextEndpoint: true,
        message: "QWP WebSocket connection timed out after 25ms",
      } satisfies Partial<QwpUpgradeError>);

      await vi.advanceTimersByTimeAsync(25);
      await rejected;
      expect(bootstrapSignal?.aborted).toBe(true);
      expect(webSocketFactoryCalls).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("includes browser ingress negotiation in the connection deadline", async () => {
    vi.useFakeTimers();
    try {
      const socket = new FakeWebSocket();
      const connecting = connectQwpBrowserIngress({
        url: "wss://questdb.example/write/v4",
        connectTimeoutMs: 25,
        ingressNegotiationTimeoutMs: 1_000,
        webSocketFactory: () => {
          queueMicrotask(() => socket.open());
          return asQwpSocket(socket);
        },
        reconnect: false,
      });
      const rejected = expect(connecting).rejects.toMatchObject({
        name: "QwpUpgradeError",
        kind: QWP_UPGRADE_ERROR_KIND.TIMEOUT,
        message: "QWP WebSocket connection timed out after 25ms",
      } satisfies Partial<QwpUpgradeError>);

      await vi.advanceTimersByTimeAsync(25);
      await rejected;
      expect(socket.closeCalls).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears browser ingress negotiation timeout after an early transport error", async () => {
    vi.useFakeTimers();
    try {
      const socket = new FakeWebSocket();
      const connecting = createQwpBrowserConnectionFactory({
        url: "wss://questdb.example/write/v4",
        connectTimeoutMs: 1_000,
        ingressNegotiationTimeoutMs: 60_000,
        webSocketFactory: () => {
          queueMicrotask(() => {
            socket.open();
            queueMicrotask(() => socket.error());
          });
          return asQwpSocket(socket);
        },
      })();

      await vi.runAllTicks();
      await expect(connecting).rejects.toThrow("QWP WebSocket transport error");
      expect(socket.closeCalls).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses one browser cluster for authenticated ingress, egress, and failover", async () => {
    const webSocketUrls: URL[] = [];
    const bootstrapUrls: URL[] = [];
    const client = await connectQwpBrowserClient({
      cluster: {
        url: "wss://node-a.example/qdb?tenant=blue",
        failoverUrls: ["wss://node-b.example/qdb?tenant=blue"],
        sessionBootstrap: {
          authentication: { type: "bearer", token: "access-token" },
          fetch: async (input) => {
            bootstrapUrls.push(new URL(input));
            return new Response("{}", { status: 200 });
          },
        },
        webSocketFactory: (url) => {
          const requestUrl = new URL(url);
          webSocketUrls.push(requestUrl);
          if (requestUrl.hostname === "node-a.example") {
            throw new QwpUpgradeError("offline", {
              kind: QWP_UPGRADE_ERROR_KIND.TRANSPORT,
              retryable: true,
              tryNextEndpoint: true,
              url,
            });
          }
          const socket = new FakeWebSocket();
          queueMicrotask(() => {
            socket.open();
            socket.message(
              requestUrl.pathname.endsWith("/read/v1")
                ? serverInfoFrame()
                : ingressServerInfo(1_048_576),
            );
          });
          return asQwpSocket(socket);
        },
      },
      ingress: { ingressNegotiationTimeoutMs: 1_000 },
      egress: { target: "any", maxBatchRows: 512 },
    });
    try {
      expect(
        webSocketUrls.map((url) => `${url.hostname}${url.pathname}`).sort(),
      ).toEqual([
        "node-a.example/qdb/read/v1",
        "node-a.example/qdb/write/v4",
        "node-b.example/qdb/read/v1",
        "node-b.example/qdb/write/v4",
      ]);
      expect(
        webSocketUrls.every((url) => url.searchParams.get("tenant") === "blue"),
      ).toBe(true);
      expect(
        webSocketUrls
          .find((url) => url.pathname.endsWith("/read/v1"))
          ?.searchParams.get("qwp_max_batch_rows"),
      ).toBe("512");
      expect(
        bootstrapUrls.map((url) => `${url.hostname}${url.pathname}`).sort(),
      ).toEqual([
        "node-a.example/qdb/exec",
        "node-a.example/qdb/exec",
        "node-b.example/qdb/exec",
        "node-b.example/qdb/exec",
      ]);
      expect(
        bootstrapUrls.every(
          (url) =>
            url.searchParams.get("tenant") === "blue" &&
            url.searchParams.get("query") === "select 1" &&
            url.searchParams.get("session") === "true",
        ),
      ).toBe(true);
    } finally {
      await client.close();
    }
  });

  it("rejects connection fields duplicated under unified browser overrides", () => {
    expect(() =>
      createQwpBrowserClient({
        cluster: { url: "wss://questdb.example" },
        ingress: { url: "wss://other.example/write/v4" },
      } as never),
    ).toThrow("ingress.url must be configured once under cluster.url");
    expect(() =>
      createQwpBrowserClient({
        cluster: { url: "wss://questdb.example" },
        egress: {
          sessionBootstrap: {
            authentication: { type: "bearer", token: "other-token" },
          },
        },
      } as never),
    ).toThrow(
      "egress.sessionBootstrap must be configured once under cluster.sessionBootstrap",
    );
  });

  it("rejects target and zone where only browser ingress would read them", async () => {
    // A cluster target used to route egress without a word, and an ingress
    // zone was dropped; Node rejects both, and QWP.md says both clients do.
    for (const options of [
      { cluster: { url: "wss://questdb.example", target: "replica" } },
      { cluster: { url: "wss://questdb.example", zone: "eu" } },
      { cluster: { url: "wss://questdb.example" }, ingress: { zone: "eu" } },
    ]) {
      expect(() => createQwpBrowserClient(options as never)).toThrow(
        /is not an ingress option.*set it under egress instead/,
      );
    }
    expect(() =>
      createQwpBrowserSender({
        url: "wss://questdb.example/write/v4",
        target: "replica",
      } as never),
    ).toThrow(/target is not an ingress option/);
    // Query sessions keep both.
    const client = createQwpBrowserClient({
      cluster: { url: "wss://questdb.example" },
      egress: { target: "replica", zone: "eu" },
    });
    await client.close();
  });

  it("validates unified browser cluster URLs before opening a socket", () => {
    expect(() =>
      createQwpBrowserClient({
        cluster: { url: "https://questdb.example" },
      }),
    ).toThrow("QWP browser cluster URL must use WS or WSS");
    expect(() =>
      createQwpBrowserClient({
        cluster: { url: "wss://questdb.example/#fragment" },
      }),
    ).toThrow("QWP browser cluster URL cannot contain a fragment");
  });

  it("names the missing cluster for a JavaScript caller", () => {
    // Complete ingress and egress trees cannot stand in for the cluster that
    // owns the endpoints and authentication both sides share.
    expect(() =>
      createQwpBrowserClient({
        ingress: { url: "wss://questdb.example/write/v4" },
        egress: { url: "wss://questdb.example/read/v1" },
      } as never),
    ).toThrow("browser client configuration requires cluster");
    // A section from an earlier shape of these options is rejected by name
    // rather than skipped with every setting inside it.
    expect(() =>
      createQwpBrowserClient({
        cluster: { url: "wss://questdb.example" },
        sender: { autoFlush: false },
      } as never),
    ).toThrow("unknown QWP browser client section 'sender'");
  });

  it("buffers browser messages until a consumer is attached", async () => {
    const socket = new FakeWebSocket();
    const connecting = connectQwpBrowserWebSocket({
      url: "ws://localhost:9000/write/v4",
      webSocketFactory: () => asQwpSocket(socket),
    });
    socket.open();
    const connection = await connecting;
    expect(socket.binaryType).toBe("arraybuffer");

    socket.message(Uint8Array.from([1, 2, 3]).buffer);
    const iterator = connection.messages[Symbol.asyncIterator]();
    await expect(iterator.next()).resolves.toEqual({
      value: Uint8Array.from([1, 2, 3]),
      done: false,
    });
    await connection.close();
  });

  it("negotiates durable ACKs through a browser WebSocket subprotocol", async () => {
    const socket = new FakeWebSocket();
    socket.protocol = QWP_DURABLE_ACK_WEBSOCKET_PROTOCOL;
    let capturedUrl: string | URL | undefined;
    let capturedProtocols: string | string[] | undefined;
    const connecting = connectQwpBrowserWebSocket({
      url: "ws://localhost:9000/write/v4?tenant=blue",
      protocols: ["application.v1"],
      requestDurableAck: true,
      webSocketFactory: (url, protocols) => {
        capturedUrl = url;
        capturedProtocols = protocols;
        return asQwpSocket(socket);
      },
    });
    openDurableAckBrowserSocket(socket);

    const connection = await connecting;
    const requestUrl = new URL(capturedUrl!);
    expect(requestUrl.searchParams.get("tenant")).toBe("blue");
    expect(requestUrl.searchParams.get("qwp_browser_handshake")).toBe("v1");
    expect(capturedProtocols).toEqual([
      "application.v1",
      QWP_DURABLE_ACK_WEBSOCKET_PROTOCOL,
    ]);
    expect(connection.handshake).toEqual({
      qwpVersion: 1,
      durableAckEnabled: true,
      maxBatchSizeBytes: 1_048_576,
    });
    await connection.close();
  });

  it("rejects browser durable ACK opt-in without subprotocol confirmation", async () => {
    const socket = new FakeWebSocket();
    const connecting = connectQwpBrowserWebSocket({
      url: "ws://localhost:9000/write/v4",
      requestDurableAck: true,
      webSocketFactory: () => asQwpSocket(socket),
    });
    socket.open();

    await expect(connecting).rejects.toMatchObject({
      name: "QwpDurableAckUnavailableError",
      kind: QWP_UPGRADE_ERROR_KIND.CAPABILITY_MISMATCH,
      retryable: false,
      tryNextEndpoint: true,
      url: "ws://localhost:9000/write/v4",
    } satisfies Partial<QwpDurableAckUnavailableError>);
    expect(socket.closeCalls).toHaveLength(1);
  });

  it("rejects browser durable ACK when SERVER_INFO reports the capability off", async () => {
    // The server echoes the subprotocol whenever it was offered, because a
    // browser drops a handshake whose 101 names no offered subprotocol. So the
    // echo alone cannot mean "enabled" -- a server with the durable-ack
    // registry disabled produces exactly this shape, and only the SERVER_INFO
    // capability byte tells the two apart.
    const socket = new FakeWebSocket();
    socket.protocol = QWP_DURABLE_ACK_WEBSOCKET_PROTOCOL;
    const connecting = connectQwpBrowserWebSocket({
      url: "ws://localhost:9000/write/v4",
      requestDurableAck: true,
      webSocketFactory: () => asQwpSocket(socket),
    });
    socket.open();
    socket.message(ingressServerInfo(1_048_576, false));

    await expect(connecting).rejects.toMatchObject({
      name: "QwpDurableAckUnavailableError",
      kind: QWP_UPGRADE_ERROR_KIND.CAPABILITY_MISMATCH,
      retryable: false,
      tryNextEndpoint: true,
      url: "ws://localhost:9000/write/v4",
    } satisfies Partial<QwpDurableAckUnavailableError>);
  });

  it.each([
    {
      path: "a raw connection",
      connect: (factory: () => QwpWebSocketLike) =>
        connectQwpBrowserWebSocket({
          url: "ws://localhost:9000/write/v4",
          requestDurableAck: true,
          connectTimeoutMs: 1_000,
          webSocketFactory: factory,
        }),
    },
    {
      path: "the sender connection factory",
      connect: (factory: () => QwpWebSocketLike) =>
        createQwpBrowserConnectionFactory({
          url: "ws://localhost:9000/write/v4",
          requestDurableAck: true,
          connectTimeoutMs: 1_000,
          webSocketFactory: factory,
        })(),
    },
  ])(
    "reports browser durable ACK unavailable without waiting for the close reply, through $path",
    async ({ connect }) => {
      // A browser refuses the 1002 this failure closes with, so the close is
      // retried with 1000 and then waits for the server's reply. Waiting for
      // it before the rethrow let the connect deadline win against a server
      // slow to answer, and the capability verdict, which is terminal,
      // surfaced as a retryable upgrade timeout.
      const socket = new FakeBrowserStuckCloseWebSocket();
      socket.protocol = QWP_DURABLE_ACK_WEBSOCKET_PROTOCOL;
      const connecting = connect(() => asQwpSocket(socket));
      socket.open();
      socket.message(ingressServerInfo(1_048_576, false));

      await expect(connecting).rejects.toMatchObject({
        name: "QwpDurableAckUnavailableError",
        kind: QWP_UPGRADE_ERROR_KIND.CAPABILITY_MISMATCH,
        retryable: false,
      } satisfies Partial<QwpDurableAckUnavailableError>);
      // The close still went out, with a code the browser accepts.
      expect(socket.refusedCloseCalls).toEqual([
        { code: 1002, reason: "invalid QWP ingress SERVER_INFO" },
      ]);
      expect(socket.closeCalls).toEqual([
        { code: 1000, reason: "invalid QWP ingress SERVER_INFO" },
      ]);
      // It completes in the background once the server answers.
      socket.answerClose();
      expect(socket.listenerCount()).toBe(0);
    },
  );

  it("waits for durable upload in a browser sender's flushAndWait()", async () => {
    const socket = new FakeWebSocket();
    socket.protocol = QWP_DURABLE_ACK_WEBSOCKET_PROTOCOL;
    let capturedProtocols: string | string[] | undefined;
    const sender = createQwpBrowserSender({
      url: "ws://localhost:9000/write/v4",
      requestDurableAck: true,
      webSocketFactory: (_url, protocols) => {
        capturedProtocols = protocols;
        return asQwpSocket(socket);
      },
      autoFlush: false,
    });
    const connecting = sender.connect();
    openDurableAckBrowserSocket(socket);
    await expect(connecting).resolves.toBe(true);
    expect(capturedProtocols).toBe(QWP_DURABLE_ACK_WEBSOCKET_PROTOCOL);

    await sender.table("events").longColumn("value", 1n).atNow();
    let settled = false;
    const waiting = sender.flushAndWait().finally(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(socket.sent).toHaveLength(1));
    socket.message(
      ingressResponse(QWP_STATUS.OK, 0n, undefined, [["events", 1n]]),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    // The ordinary OK does not satisfy a durable sender; durable upload does.
    expect(settled).toBe(false);
    expect(sender.ackedSequence).toBe(-1n);
    socket.message(durableResponse([["events", 1n]]));
    await expect(waiting).resolves.toBe(true);
    expect(sender.ackedSequence).toBe(0n);
    await sender.close();
  });

  it("rejects flushAndWait() when the server rejects a frame", async () => {
    const socket = new FakeWebSocket();
    const sender = createQwpBrowserSender({
      url: "ws://localhost:9000/write/v4",
      webSocketFactory: () => asQwpSocket(socket),
      autoFlush: false,
      reconnect: false,
      onError: () => undefined,
      onSenderError: () => undefined,
    });
    const connecting = sender.connect();
    socket.open();
    socket.message(ingressServerInfo(1_024));
    await connecting;
    socket.onSend = () => {
      socket.message(
        ingressResponse(QWP_STATUS.WRITE_ERROR, 0n, "write failed"),
      );
    };

    await sender.table("events").longColumn("value", 1n).atNow();
    // A rejection is not a timeout: it throws instead of resolving false.
    await expect(sender.flushAndWait()).rejects.toMatchObject({
      name: "QwpIngressNackError",
      response: { sequence: 0n, errorMessage: "write failed" },
    } satisfies QwpIngressNackMatch);
    await sender.close().catch(() => undefined);
  });

  it("walks browser failover endpoints when the upgrade error is opaque", async () => {
    // A browser never learns the HTTP response, so every refused, reset, or
    // non-101 upgrade arrives as a bare `error` event and is classified
    // `opaque` with tryNextEndpoint left undefined. The existing failover
    // coverage injects a factory throw carrying tryNextEndpoint: true, a shape
    // a real browser WebSocket cannot produce, so it cannot observe this.
    const attempted: string[] = [];
    const session = await connectQwpBrowserIngress({
      url: "ws://node-a.example/write/v4",
      failoverUrls: ["ws://node-b.example/write/v4"],
      webSocketFactory: (url) => {
        const requestUrl = new URL(url);
        attempted.push(requestUrl.hostname);
        const socket = new FakeWebSocket();
        queueMicrotask(() => {
          if (requestUrl.hostname === "node-a.example") {
            socket.error();
            socket.close(1006, "");
            return;
          }
          socket.open();
          socket.message(ingressServerInfo(128));
        });
        return asQwpSocket(socket);
      },
    });

    expect(attempted).toEqual(["node-a.example", "node-b.example"]);
    await session.close();
  });

  it("stops the browser failover sweep on an authentication rejection", async () => {
    // Only an explicit tryNextEndpoint: false short-circuits, so a 401 must
    // still fail fast instead of walking the rest of the cluster.
    const attempted: string[] = [];
    await expect(
      connectQwpBrowserIngress({
        url: "ws://node-a.example/write/v4",
        failoverUrls: ["ws://node-b.example/write/v4"],
        sessionBootstrap: {
          authentication: { type: "bearer", token: "token" },
          fetch: async () => new Response("nope", { status: 401 }),
        },
        webSocketFactory: (url) => {
          attempted.push(new URL(url).hostname);
          return asQwpSocket(new FakeWebSocket());
        },
      }),
    ).rejects.toBeInstanceOf(QwpBrowserSessionBootstrapError);
    expect(attempted).toEqual([]);
  });

  it("tears down a reconnect still negotiating when close() is called", async () => {
    // connectingCandidate is assigned only after the factory resolves, so a
    // close() issued while the peer has accepted the socket but not answered
    // the upgrade used to find nothing to cancel: the socket and its deadline
    // stayed alive for up to connectTimeoutMs after close() had resolved.
    const sockets: FakeWebSocket[] = [];
    const session = await connectQwpBrowserIngress({
      url: "ws://stalls.example/write/v4",
      connectTimeoutMs: 30_000,
      webSocketFactory: () => {
        const socket = new FakeWebSocket();
        sockets.push(socket);
        if (sockets.length === 1) {
          queueMicrotask(() => {
            socket.open();
            socket.message(ingressServerInfo(128));
          });
        }
        // Every replacement is left hanging mid-upgrade.
        return asQwpSocket(socket);
      },
      ...// Reconnection is a session policy, not a socket option; passing it in
      // the first argument silently dropped it and left the default backoff.
      { reconnect: { reconnectInitialBackoffMs: 0, reconnectMaxBackoffMs: 0 } },
    });

    sockets[0].close(1006, "dropped");
    await vi.waitFor(() => expect(sockets.length).toBeGreaterThan(1));
    const pending = sockets[sockets.length - 1];
    expect(pending.closeCalls).toEqual([]);

    await session.close();
    // Closed by close(), not left to the 30s connect deadline.
    expect(pending.closeCalls.length).toBeGreaterThan(0);
  });

  it("aborts a browser bootstrap still pending when its session closes", async () => {
    const socket = new FakeWebSocket();
    let bootstrapCalls = 0;
    let reconnectBootstrapSignal: AbortSignal | null | undefined;
    let rejectReconnectBootstrap: ((error: Error) => void) | undefined;
    const session = await connectQwpBrowserIngress({
      url: "ws://stalls.example/write/v4",
      connectTimeoutMs: 30_000,
      sessionBootstrap: {
        authentication: { type: "bearer", token: "rest-token" },
        fetch: async (_input, init) => {
          bootstrapCalls++;
          if (bootstrapCalls === 1) {
            return new Response("{}", { status: 200 });
          }
          reconnectBootstrapSignal = init?.signal;
          return new Promise<Response>((_resolve, reject) => {
            rejectReconnectBootstrap = reject;
            reconnectBootstrapSignal?.addEventListener(
              "abort",
              () => reject(new Error("bootstrap aborted")),
              { once: true },
            );
          });
        },
      },
      webSocketFactory: () => {
        queueMicrotask(() => {
          socket.open();
          socket.message(ingressServerInfo(128));
        });
        return asQwpSocket(socket);
      },
      reconnect: { reconnectInitialBackoffMs: 0, reconnectMaxBackoffMs: 0 },
    });

    socket.close(1006, "dropped");
    await vi.waitFor(() => expect(bootstrapCalls).toBe(2));
    await session.close();

    expect(reconnectBootstrapSignal?.aborted).toBe(true);
    expect(rejectReconnectBootstrap).toBeDefined();
  });

  it("attaches the socket error listener before an aborted signal closes it", async () => {
    // A failover sweep hands one AbortSignal to every endpoint in turn, so
    // after close() aborts it the next endpoint enters openQwpWebSocket with
    // the signal already aborted. Acting on it before the listeners were
    // attached closed a CONNECTING socket nothing was subscribed to, and `ws`
    // rethrew the resulting 'error' out of the process instead of rejecting.
    const socket = new FakeNodeWebSocket();
    const controller = new AbortController();
    controller.abort();

    await expect(
      openQwpWebSocket(asQwpSocket(socket), {
        url: "ws://aborted.example/write/v4",
        signal: controller.signal,
        // Never reached: the abort settles the opening before any upgrade.
        completeHandshake: () => ({ qwpVersion: 1, maxBatchSizeBytes: 128 }),
        connectTimeoutMs: 50,
        authTimeoutMs: 50,
        sendTimeoutMs: 50,
        closeTimeoutMs: 50,
      }),
    ).rejects.toBeInstanceOf(QwpSendClosedError);

    // The socket is still closed; only the ordering changed.
    expect(socket.closeCalls.length).toBeGreaterThan(0);
    expect(socket.errorListenerAtClose).not.toContain(false);
  });

  it("uses the browser-selected ingress batch cap automatically", async () => {
    const socket = new FakeWebSocket();
    let capturedUrl: string | URL | undefined;
    const connecting = connectQwpBrowserIngress({
      url: "ws://localhost:9000/write/v4",
      webSocketFactory: (url) => {
        capturedUrl = url;
        return asQwpSocket(socket);
      },
    });
    socket.open();
    socket.message(ingressServerInfo(128));

    const session = await connecting;
    expect(
      new URL(capturedUrl!).searchParams.get("qwp_browser_handshake"),
    ).toBe("v1");
    expect(session.handshake.maxBatchSizeBytes).toBe(128);
    expect(session.maxBatchSizeBytes).toBe(128);
    await session.close();
  });

  it("reconnects browser ingress by default and replays from memory", async () => {
    const sockets: FakeWebSocket[] = [];
    const session = await connectQwpBrowserIngress({
      url: "ws://localhost:9000/write/v4",
      webSocketFactory: () => {
        const socket = new FakeWebSocket();
        sockets.push(socket);
        queueMicrotask(() => {
          socket.open();
          socket.message(ingressServerInfo(128));
        });
        return asQwpSocket(socket);
      },
    });

    const pending = publishAndWait(session, Uint8Array.of(1));
    await vi.waitFor(() => expect(sockets[0].sent).toHaveLength(1));
    sockets[0].close(1006, "connection lost");

    await vi.waitFor(() => expect(sockets).toHaveLength(2));
    await vi.waitFor(() => expect(sockets[1].sent).toEqual(sockets[0].sent));
    sockets[1].message(ingressResponse(QWP_STATUS.OK, 0n));
    await expect(pending).resolves.toBe(0n);
    expect(session.metrics.totalFramesReplayed).toBe(1);
    await session.close();
  });

  it("retries a rate-limited browser bootstrap during reconnect", async () => {
    const sockets: FakeWebSocket[] = [];
    const bootstrapStatuses: number[] = [];
    const session = await connectQwpBrowserIngress({
      url: "ws://localhost:9000/write/v4",
      sessionBootstrap: {
        authentication: { type: "bearer", token: "access-token" },
        fetch: async () => {
          const status = bootstrapStatuses.length === 1 ? 429 : 200;
          bootstrapStatuses.push(status);
          return new Response(status === 429 ? "rate limited" : "{}", {
            status,
            statusText: status === 429 ? "Too Many Requests" : "OK",
          });
        },
      },
      webSocketFactory: () => {
        const socket = new FakeWebSocket();
        sockets.push(socket);
        queueMicrotask(() => {
          socket.open();
          socket.message(ingressServerInfo(128));
        });
        return asQwpSocket(socket);
      },
      reconnect: { reconnectInitialBackoffMs: 0, reconnectMaxBackoffMs: 0 },
    });

    const pending = publishAndWait(session, Uint8Array.of(1));
    await vi.waitFor(() => expect(sockets[0].sent).toHaveLength(1));
    sockets[0].close(1006, "connection lost");

    await vi.waitFor(() => expect(bootstrapStatuses).toEqual([200, 429, 200]));
    await vi.waitFor(() => expect(sockets).toHaveLength(2));
    await vi.waitFor(() => expect(sockets[1].sent).toEqual(sockets[0].sent));
    sockets[1].message(ingressResponse(QWP_STATUS.OK, 0n));
    await expect(pending).resolves.toBe(0n);
    expect(session.metrics.totalFramesReplayed).toBe(1);
    await session.close();
  });

  it("uses the local-publication flush boundary in browsers by default", async () => {
    const socket = new FakeWebSocket();
    const sender = createQwpBrowserSender({
      url: "ws://localhost:9000/write/v4",
      webSocketFactory: () => asQwpSocket(socket),
      autoFlush: false,
      closeFlushTimeoutMs: 0,
    });
    const connecting = sender.connect();
    socket.open();
    socket.message(ingressServerInfo(1_024));
    await connecting;

    await sender.table("events").longColumn("value", 42n).atNow();
    await expect(sender.flush()).resolves.toBe(true);
    expect(socket.sent).toHaveLength(1);
    expect(sender.publishedSequence).toBe(0n);
    expect(sender.ackedSequence).toBe(-1n);
    await sender.close();
  });

  it("splits fluent browser rows under the negotiated server cap", async () => {
    const socket = new FakeWebSocket();
    const sender = createQwpBrowserSender({
      url: "ws://localhost:9000/write/v4",
      webSocketFactory: () => asQwpSocket(socket),
      autoFlush: false,
      gorilla: false,
    });
    const connecting = sender.connect();
    socket.open();
    socket.message(ingressServerInfo(128));
    await connecting;
    for (let value = 0; value < 50; value++) {
      await sender.table("events").longColumn("value", value).atNow();
    }
    socket.onSend = () => {
      const sequence = BigInt(socket.sent.length - 1);
      socket.message(ingressResponse(QWP_STATUS.OK, sequence));
    };

    await expect(sender.flush()).resolves.toBe(true);
    expect(socket.sent.length).toBeGreaterThan(1);
    expect(socket.sent.every((frame) => frame.byteLength <= 128)).toBe(true);
    await sender.close();
  });

  it("negotiates browser Zstd and exposes the effective selected level", async () => {
    const socket = new FakeWebSocket();
    let capturedUrl: string | URL | undefined;
    let capturedProtocols: string | string[] | undefined;
    const connecting = connectQwpBrowserEgress({
      url: "ws://localhost:9000/read/v1",
      compression: "zstd",
      compressionLevel: 7,
      maxBatchRows: 512,
      webSocketFactory: (url, protocols) => {
        capturedUrl = url;
        capturedProtocols = protocols;
        return asQwpSocket(socket);
      },
    });
    socket.open();
    socket.message(
      serverInfoFrame({ codec: QWP_COMPRESSION_CODEC.ZSTD, level: 3 }),
    );

    const session = await connecting;
    expect(capturedProtocols).toBeUndefined();
    expect(new URL(capturedUrl!).searchParams.get("qwp_accept_encoding")).toBe(
      "zstd;level=7,raw",
    );
    expect(new URL(capturedUrl!).searchParams.get("qwp_max_batch_rows")).toBe(
      "512",
    );
    expect(session.negotiatedCompression).toEqual({
      codec: "zstd",
      level: 3,
    });
    expect(session.negotiatedZstdLevel).toBe(3);
    await session.close();
  });

  it("automatically splits fluent browser sender rows under its configured cap", async () => {
    const socket = new FakeWebSocket();
    const sizingDictionary = new QwpSymbolDictionary();
    const cap = encodeQwpIngressFrame([longTable("events", [1n])], {
      gorilla: false,
      dictionary: sizingDictionary,
      confirmedMaxSymbolId: -1,
    }).byteLength;
    const sender = createQwpBrowserSender({
      url: "ws://localhost:9000/write/v4",
      webSocketFactory: () => asQwpSocket(socket),
      autoFlush: false,
      gorilla: false,
      maxBatchSizeBytes: cap,
    });
    const connecting = sender.connect();
    socket.open();
    await connecting;
    for (const value of [1n, 2n, 3n]) {
      await sender.table("events").longColumn("value", value).atNow();
    }
    socket.onSend = () => {
      const sequence = BigInt(socket.sent.length - 1);
      socket.message(ingressResponse(QWP_STATUS.OK, sequence));
    };

    await expect(sender.flush()).resolves.toBe(true);
    expect(socket.sent).toHaveLength(3);
    expect(socket.sent.every((frame) => frame.byteLength <= cap)).toBe(true);
    expect(socket.sent.map(firstIngressTableRowCount)).toEqual([1, 1, 1]);
    await sender.close();
  });

  it("retains an over-cap batch at flush and discards it on close", async () => {
    const socket = new FakeWebSocket();
    const cap = 200;
    const sender = createQwpBrowserSender({
      url: "ws://localhost:9000/write/v4",
      webSocketFactory: () => asQwpSocket(socket),
      autoFlush: false,
      gorilla: false,
      maxBatchSizeBytes: cap,
    });
    const connecting = sender.connect();
    socket.open();
    await connecting;
    socket.onSend = () => {
      const sequence = BigInt(socket.sent.length - 1);
      socket.message(ingressResponse(QWP_STATUS.OK, sequence));
    };

    // The splitter bisects a batch down to single rows; one row above the cap
    // is unsplittable and always re-encodes to the same oversized frame.
    await sender.table("events").stringColumn("v", "x".repeat(500)).atNow();

    // A cap rejection retains the batch and invites a retry, matching the Java
    // client, whose split throw "RETAINS the batch by design".
    await expect(sender.flush()).rejects.toBeInstanceOf(QwpBatchTooLargeError);
    expect(sender.metrics.pendingRows).toBe(1);
    await expect(sender.flush()).rejects.toBeInstanceOf(QwpBatchTooLargeError);
    expect(sender.metrics.pendingRows).toBe(1);

    // close() is the way out: it discards the batch the cap will never accept,
    // surfaces the error, and still completes shutdown. Java does the same via
    // resetTableBuffersAfterFlush().
    await expect(sender.close()).rejects.toBeInstanceOf(QwpBatchTooLargeError);
    expect(sender.metrics.pendingRows).toBe(0);
    expect(socket.sent).toHaveLength(0);
  });

  it("pipelines transactional browser auto-flush until an explicit commit ACK", async () => {
    const socket = new FakeWebSocket();
    const sender = createQwpBrowserSender({
      url: "ws://localhost:9000/write/v4",
      webSocketFactory: () => asQwpSocket(socket),
      autoFlushRows: 1,
      autoFlushIntervalMs: 0,
      transactional: true,
      ackTimeoutMs: 10,
    });
    socket.onSend = () => {
      if (socket.sent.length === 2) {
        socket.message(
          ingressResponse(QWP_STATUS.OK, 1n, undefined, [["events", 1n]]),
        );
      }
    };
    const connecting = sender.connect();
    socket.open();
    await connecting;

    const autoFlush = sender.table("events").longColumn("value", 42n).atNow();
    await expect(autoFlush).resolves.toBeUndefined();
    expect(socket.sent).toHaveLength(1);
    expect(decodeQwpFrame(socket.sent[0]).flags & QWP_FLAG_DEFER_COMMIT).toBe(
      QWP_FLAG_DEFER_COMMIT,
    );
    await new Promise((resolve) => setTimeout(resolve, 25));

    await expect(sender.flush()).resolves.toBe(true);
    expect(socket.sent).toHaveLength(2);
    expect(decodeQwpFrame(socket.sent[1]).flags & QWP_FLAG_DEFER_COMMIT).toBe(
      0,
    );
    expect(sender.metrics).toMatchObject({
      totalRowsStaged: 1,
      totalRowsPublished: 1,
      totalFlushes: 2,
      totalTransactionsCommitted: 1,
      ingress: {
        publishedSequence: 1n,
        ackedSequence: 1n,
        totalFramesPublished: 2,
        totalFramesSent: 2,
        totalAcks: 1,
      },
    });
    await sender.close();
  });

  it("rejects an https.Agent on a cleartext ws endpoint before opening", async () => {
    const agent = new HttpsAgent();
    let factoryCalls = 0;
    try {
      await expect(
        connectQwpNodeWebSocket({
          url: "ws://localhost:9000/write/v4",
          agent,
          webSocketFactory: () => {
            factoryCalls++;
            return asQwpSocket(new FakeWebSocket());
          },
        }),
      ).rejects.toMatchObject({
        name: "TypeError",
        retryable: false,
      });
      expect(factoryCalls).toBe(0);
    } finally {
      agent.destroy();
    }
  });

  it("hands a wss agent to the transport rather than testing its class", async () => {
    // A tunnelling agent extends http.Agent and still opens a TLS connection to
    // the origin, so an `instanceof https.Agent` test refused every proxy
    // deployment that `ws` itself accepts. Node compares the agent's protocol
    // with the URL's inside https.request and reports a genuine mismatch as
    // ERR_INVALID_PROTOCOL, which wss-tls-security.test.ts covers against the
    // real transport.
    const agent = new HttpAgent();
    const socket = new FakeWebSocket();
    let receivedAgent: unknown;
    try {
      const connecting = connectQwpNodeWebSocket({
        url: "wss://localhost:9000/write/v4",
        agent,
        webSocketFactory: (_url, options) => {
          receivedAgent = options.agent;
          options.onUpgrade({ "x-qwp-version": "1" });
          return asQwpSocket(socket);
        },
      });
      socket.open();
      const connection = await connecting;
      expect(receivedAgent).toBe(agent);
      await connection.close();
    } finally {
      agent.destroy();
    }
  });

  it("adds Node-only QWP upgrade headers", async () => {
    const socket = new FakeWebSocket();
    let capturedHeaders: Record<string, string> | undefined;
    const connecting = connectQwpNodeWebSocket({
      url: "ws://localhost:9000/write/v4",
      authorization: "Basic token",
      clientId: "typescript/test",
      requestDurableAck: true,
      webSocketFactory: (_url, options) => {
        capturedHeaders = options.headers;
        options.onUpgrade({
          "x-qwp-version": "1",
          "x-qwp-max-batch-size": "4096",
          "x-qwp-content-encoding": "raw",
          "x-qwp-durable-ack": "enabled",
          "x-questdb-role": "primary",
        });
        return asQwpSocket(socket);
      },
    });
    socket.open();
    const connection = await connecting;
    expect(capturedHeaders).toMatchObject({
      "X-QWP-Max-Version": "1",
      "X-QWP-Client-Id": "typescript/test",
      "X-QWP-Request-Durable-Ack": "true",
      Authorization: "Basic token",
    });
    expect(connection.handshake).toEqual({
      qwpVersion: 1,
      maxBatchSizeBytes: 4096,
      contentEncoding: "raw",
      negotiatedCompression: { codec: "raw", level: 0 },
      durableAckEnabled: true,
      serverRole: "primary",
    });
    const session = new QwpIngressSession(connection, {
      maxBatchSizeBytes: 8192,
    });
    expect(session.maxBatchSizeBytes).toBe(4096);
    await expect(
      session.publishFrame(new Uint8Array(4097)),
    ).rejects.toBeInstanceOf(QwpBatchTooLargeError);
    socket.onSend = () => {
      const sequence = BigInt(socket.sent.length - 1);
      socket.message(ingressResponse(QWP_STATUS.OK, sequence));
    };
    const table = new QwpTableBuffer("events");
    for (const suffix of ["a", "b"]) {
      table
        .getOrCreateColumn("payload", QWP_COLUMN_TYPE.VARCHAR)!
        .values.push(suffix.repeat(3_000));
      table.nextRow();
    }
    await session.publishTables([table]);
    await session.waitForAck(session.publishedFrameSequence);
    expect(socket.sent).toHaveLength(2);
    expect(socket.sent.every((frame) => frame.byteLength <= 4096)).toBe(true);
    await session.close();
  });

  it.each(["zstd", "auto"] as const)(
    "negotiates %s compression for Node egress",
    async (compression) => {
      const socket = new FakeWebSocket();
      let capturedHeaders: Record<string, string> | undefined;
      const connecting = connectQwpNodeEgress({
        url: "ws://localhost:9000/read/v1",
        compression,
        compressionLevel: 5,
        maxBatchRows: 512,
        webSocketFactory: (_url, options) => {
          capturedHeaders = options.headers;
          options.onUpgrade({
            "x-qwp-content-encoding": "zstd;level=5",
          });
          return asQwpSocket(socket);
        },
      });
      socket.open();
      socket.message(serverInfoFrame());

      const session = await connecting;
      expect(capturedHeaders).toMatchObject({
        "X-QWP-Accept-Encoding": "zstd;level=5,raw",
        "X-QWP-Max-Batch-Rows": "512",
      });
      expect(session.handshake.contentEncoding).toBe("zstd;level=5");
      expect(session.negotiatedCompression).toEqual({
        codec: "zstd",
        level: 5,
      });
      expect(session.negotiatedZstdLevel).toBe(5);
      await session.close();
    },
  );

  it("keeps raw egress compatible with custom low-level headers", async () => {
    const socket = new FakeWebSocket();
    let capturedHeaders: Record<string, string> | undefined;
    const connecting = connectQwpNodeEgress({
      url: "ws://localhost:9000/read/v1",
      headers: { "x-qwp-accept-encoding": "custom" },
      webSocketFactory: (_url, options) => {
        capturedHeaders = options.headers;
        options.onUpgrade({});
        return asQwpSocket(socket);
      },
    });
    socket.open();
    socket.message(serverInfoFrame());

    const session = await connecting;
    expect(capturedHeaders?.["x-qwp-accept-encoding"]).toBe("custom");
    expect(session.negotiatedCompression).toEqual({
      codec: "raw",
      level: 0,
    });
    expect(session.negotiatedZstdLevel).toBe(0);
    await session.close();
  });

  it.each([
    { maxVersion: undefined, header: "3", serverVersion: 3 },
    { maxVersion: 3, header: "3", serverVersion: 1 },
    { maxVersion: 1, header: "1", serverVersion: 1 },
  ])(
    "asks a Node query connection for QWP version $header and runs at $serverVersion",
    async ({ maxVersion, header, serverVersion }) => {
      const socket = new FakeWebSocket();
      let capturedHeaders: Record<string, string> | undefined;
      const connecting = connectQwpNodeEgress({
        url: "ws://localhost:9000/read/v1",
        ...(maxVersion === undefined ? {} : { maxVersion }),
        webSocketFactory: (_url, options) => {
          capturedHeaders = options.headers;
          options.onUpgrade({ "x-qwp-version": String(serverVersion) });
          return asQwpSocket(socket);
        },
      });
      socket.open();
      socket.message(serverInfoFrame(undefined, serverVersion));

      const session = await connecting;
      expect(capturedHeaders?.["X-QWP-Max-Version"]).toBe(header);
      expect(session.handshake.qwpVersion).toBe(serverVersion);
      await session.close();
    },
  );

  it.each([
    { maxVersion: undefined, clientMaxVersion: 3, serverVersion: 4 },
    // a version the client speaks, but not one this connection asked for
    { maxVersion: 1, clientMaxVersion: 1, serverVersion: 3 },
  ])(
    "rejects a Node query server that answers version $serverVersion to a request for $clientMaxVersion",
    async ({ maxVersion, clientMaxVersion, serverVersion }) => {
      const socket = new FakeWebSocket();
      const connecting = connectQwpNodeEgress({
        url: "ws://localhost:9000/read/v1",
        reconnect: false,
        ...(maxVersion === undefined ? {} : { maxVersion }),
        webSocketFactory: (_url, options) => {
          options.onUpgrade({ "x-qwp-version": String(serverVersion) });
          return asQwpSocket(socket);
        },
      });
      socket.open();

      await expect(connecting).rejects.toMatchObject({
        name: "QwpVersionMismatchError",
        serverVersion,
        clientMaxVersion,
        message: `QWP server advertised unsupported version ${serverVersion} [client max=${clientMaxVersion}]`,
      } satisfies Partial<QwpVersionMismatchError>);
    },
  );

  it("refuses a Node query server that negotiates version 2 at the upgrade", async () => {
    // QuestDB 9.4.0 to 9.4.2 answer a request for version 3 with version 2,
    // and send their earlier wire format from SERVER_INFO on. None is sent
    // here: the upgrade alone fails the connection, at once.
    const socket = new FakeWebSocket();
    const connecting = connectQwpNodeEgress({
      url: "ws://localhost:9000/read/v1",
      reconnect: false,
      webSocketFactory: (_url, options) => {
        options.onUpgrade({ "x-qwp-version": "2" });
        return asQwpSocket(socket);
      },
    });
    socket.open();

    await expect(connecting).rejects.toMatchObject({
      name: "QwpVersionMismatchError",
      serverVersion: 2,
      clientMaxVersion: 3,
      kind: QWP_UPGRADE_ERROR_KIND.VERSION_MISMATCH,
      // another node of a cluster in a rolling upgrade may be past it
      retryable: true,
      tryNextEndpoint: true,
      message:
        "QWP server advertised unsupported version 2 [client max=3]; QuestDB 9.4.0 to 9.4.2 and QuestDB Enterprise 3.3.0 to 3.3.1 speak this earlier version of the query protocol, upgrade the server",
    } satisfies Partial<QwpVersionMismatchError>);
    expect(socket.closeCalls).toHaveLength(1);
  });

  it("rejects a Node maxVersion its side of the protocol does not speak", async () => {
    let factoryCalls = 0;
    const webSocketFactory = () => {
      factoryCalls++;
      return asQwpSocket(new FakeWebSocket());
    };
    // Queries speak versions 1 and 3. A request for version 2 would get the
    // earlier wire format of QuestDB 9.4.0 to 9.4.2.
    for (const maxVersion of [0, 2, 4, 1.5]) {
      await expect(
        connectQwpNodeEgress({
          url: "ws://localhost:9000/read/v1",
          maxVersion,
          reconnect: false,
          webSocketFactory,
        }),
      ).rejects.toThrow(/^maxVersion must be 1 or 3$/);
    }
    // ingress speaks version 1 alone
    for (const maxVersion of [2, 3]) {
      await expect(
        connectQwpNodeWebSocket({
          url: "ws://localhost:9000/write/v4",
          maxVersion,
          webSocketFactory,
        }),
      ).rejects.toThrow(/^maxVersion must be 1$/);
    }
    expect(factoryCalls).toBe(0);
  });

  it.each([3, 1])(
    "asks a browser query connection for QWP version 3 and runs at the %s SERVER_INFO carries",
    async (serverVersion) => {
      const socket = new FakeWebSocket();
      let capturedUrl: string | URL | undefined;
      const connecting = connectQwpBrowserEgress({
        url: "ws://localhost:9000/read/v1",
        webSocketFactory: (url) => {
          capturedUrl = url;
          return asQwpSocket(socket);
        },
      });
      socket.open();
      socket.message(serverInfoFrame(undefined, serverVersion));

      const session = await connecting;
      expect(new URL(capturedUrl!).searchParams.get("qwp_max_version")).toBe(
        "3",
      );
      expect(session.handshake.qwpVersion).toBe(serverVersion);
      await session.close();
    },
  );

  it("refuses a browser query connection whose SERVER_INFO carries version 2", async () => {
    // A browser cannot read X-QWP-Version, so it learns the version from the
    // SERVER_INFO frame, and refuses version 2 there.
    const socket = new FakeWebSocket();
    const connecting = connectQwpBrowserEgress({
      url: "ws://localhost:9000/read/v1",
      reconnect: false,
      webSocketFactory: () => asQwpSocket(socket),
    });
    socket.open();
    socket.message(serverInfoFrame(undefined, 2));

    await expect(connecting).rejects.toThrow("unsupported QWP version 2");
    expect(socket.closeCalls).toHaveLength(1);
  });

  it("runs a browser query as its sessionBootstrap account on a server that cannot name it", async () => {
    // The bootstrap's qdbServiceAccount cookie opens every connection as the
    // account, so a version 1 server runs a query as it without the name.
    const socket = new FakeWebSocket();
    const session = await connectQwpBrowserEgress({
      url: "ws://localhost:9000/read/v1",
      reconnect: false,
      sessionBootstrap: {
        authentication: { type: "bearer", token: "access-token" },
        serviceAccount: "svc",
        fetch: async () => new Response("{}", { status: 200 }),
      },
      webSocketFactory: () => {
        queueMicrotask(() => {
          socket.open();
          socket.message(
            serverInfoFrame(undefined, 1, QWP_EGRESS_CAPABILITY.QUERY_FLAGS),
          );
        });
        return asQwpSocket(socket);
      },
    });
    session.setServiceAccount("svc");

    const query = await session.query("select 1");
    expect(socket.sent).toEqual([
      encodeQwpQueryRequest({ requestId: query.requestId, sql: "select 1" }),
    ]);
    const done = new QwpByteWriter()
      .writeUint8(QWP_EGRESS_MESSAGE.EXEC_DONE)
      .writeBigUint64(query.requestId)
      .writeUint8(0);
    writeQwpVarint(done, 0);
    socket.message(encodeQwpFrame(done.toUint8Array()));
    await query.completion;

    // Any other account still needs a server that can name it.
    await expect(
      session.query("select 2", { serviceAccount: "analytics" }),
    ).rejects.toBeInstanceOf(QwpEgressServiceAccountUnsupportedError);
    expect(socket.sent).toHaveLength(1);
    await session.close();
  });

  it("never requests durable ACK on a Node egress upgrade", async () => {
    // requestDurableAck is an ingress option, but a JavaScript caller can
    // still set it on egress, or spread one shared object into both sides.
    // /read/v1 never confirms durable ACK, so honouring it there would fail
    // every query session with QwpDurableAckUnavailableError.
    const socket = new FakeWebSocket();
    let capturedHeaders: Record<string, string> | undefined;
    const connecting = connectQwpNodeEgress({
      url: "ws://localhost:9000/read/v1",
      requestDurableAck: true,
      webSocketFactory: (_url, options) => {
        capturedHeaders = options.headers;
        options.onUpgrade({});
        return asQwpSocket(socket);
      },
    } as Parameters<typeof connectQwpNodeEgress>[0]);
    socket.open();
    socket.message(serverInfoFrame());

    const session = await connecting;
    expect(capturedHeaders).toBeDefined();
    expect(capturedHeaders).not.toHaveProperty("X-QWP-Request-Durable-Ack");
    await session.close();
  });

  it.each([
    { compression: "zstd" as const, compressionLevel: 0 },
    { compression: "zstd" as const, compressionLevel: 23 },
    { compression: "invalid" as "zstd", compressionLevel: 1 },
  ])("rejects invalid egress compression options", async (options) => {
    let factoryCalls = 0;
    await expect(
      connectQwpNodeEgress({
        url: "ws://localhost:9000/read/v1",
        ...options,
        webSocketFactory: () => {
          factoryCalls++;
          return asQwpSocket(new FakeWebSocket());
        },
      }),
    ).rejects.toBeInstanceOf(RangeError);
    expect(factoryCalls).toBe(0);
  });

  it.each([0, 1_048_577, 1.5])(
    "rejects invalid egress maxBatchRows %s before opening a socket",
    async (maxBatchRows) => {
      let factoryCalls = 0;
      await expect(
        connectQwpNodeEgress({
          url: "ws://localhost:9000/read/v1",
          maxBatchRows,
          webSocketFactory: () => {
            factoryCalls++;
            return asQwpSocket(new FakeWebSocket());
          },
        }),
      ).rejects.toThrow(
        "maxBatchRows must be an integer between 1 and 1048576",
      );
      expect(factoryCalls).toBe(0);

      await expect(
        connectQwpBrowserEgress({
          url: "ws://localhost:9000/read/v1",
          maxBatchRows,
          webSocketFactory: () => {
            factoryCalls++;
            return asQwpSocket(new FakeWebSocket());
          },
        }),
      ).rejects.toThrow(
        "maxBatchRows must be an integer between 1 and 1048576",
      );
      expect(factoryCalls).toBe(0);
    },
  );

  it("uses the legacy handshake defaults when optional headers are absent", async () => {
    const socket = new FakeWebSocket();
    const connecting = connectQwpNodeWebSocket({
      url: "ws://localhost:9000/write/v4",
      webSocketFactory: (_url, options) => {
        options.onUpgrade({
          "x-qwp-version": "not-a-number",
          "x-qwp-max-batch-size": "not-a-number",
        });
        return asQwpSocket(socket);
      },
    });
    socket.open();

    const connection = await connecting;
    expect(connection.handshake).toEqual({
      qwpVersion: 1,
      maxBatchSizeBytes: undefined,
      contentEncoding: undefined,
      negotiatedCompression: { codec: "raw", level: 0 },
      durableAckEnabled: false,
      serverRole: undefined,
    });
    await connection.close();
  });

  it("rejects an unsupported server QWP version", async () => {
    const socket = new FakeWebSocket();
    const connecting = connectQwpNodeWebSocket({
      url: "ws://localhost:9000/write/v4",
      webSocketFactory: (_url, options) => {
        options.onUpgrade({ "x-qwp-version": "2" });
        return asQwpSocket(socket);
      },
    });
    socket.open();

    await expect(connecting).rejects.toMatchObject({
      name: "QwpVersionMismatchError",
      serverVersion: 2,
      clientMaxVersion: 1,
      // a server above the version asked for, no release that speaks it
      message: "QWP server advertised unsupported version 2 [client max=1]",
      kind: QWP_UPGRADE_ERROR_KIND.VERSION_MISMATCH,
      retryable: true,
      tryNextEndpoint: true,
      url: "ws://localhost:9000/write/v4",
    } satisfies Partial<QwpVersionMismatchError>);
    expect(socket.closeCalls).toHaveLength(1);
  });

  it("rejects durable ACK opt-in when the server omits confirmation", async () => {
    const socket = new FakeWebSocket();
    const connecting = connectQwpNodeWebSocket({
      url: "ws://localhost:9000/write/v4",
      requestDurableAck: true,
      webSocketFactory: (_url, options) => {
        options.onUpgrade({});
        return asQwpSocket(socket);
      },
    });
    socket.open();

    await expect(connecting).rejects.toMatchObject({
      name: "QwpDurableAckUnavailableError",
      kind: QWP_UPGRADE_ERROR_KIND.CAPABILITY_MISMATCH,
      retryable: false,
      tryNextEndpoint: true,
    } satisfies Partial<QwpDurableAckUnavailableError>);
    expect(socket.closeCalls).toHaveLength(1);
  });

  it.each([
    {
      statusCode: 401,
      statusMessage: "Unauthorized",
      headers: {},
      kind: QWP_UPGRADE_ERROR_KIND.AUTHENTICATION,
      retryable: false,
      tryNextEndpoint: false,
    },
    {
      statusCode: 421,
      statusMessage: "Misdirected Request",
      headers: {
        "x-questdb-role": "REPLICA",
        "x-questdb-zone": "eu-west-1",
      },
      kind: QWP_UPGRADE_ERROR_KIND.ROLE_REJECTED,
      retryable: true,
      tryNextEndpoint: true,
    },
    {
      // A rolling restart behind a proxy answers 503 for a few seconds. The
      // reconnect loop must keep sweeping instead of latching terminal.
      statusCode: 503,
      statusMessage: "Service Unavailable",
      headers: {},
      kind: QWP_UPGRADE_ERROR_KIND.HTTP_REJECTED,
      retryable: true,
      tryNextEndpoint: true,
    },
    {
      statusCode: 502,
      statusMessage: "Bad Gateway",
      headers: {},
      kind: QWP_UPGRADE_ERROR_KIND.HTTP_REJECTED,
      retryable: true,
      tryNextEndpoint: true,
    },
    {
      statusCode: 429,
      statusMessage: "Too Many Requests",
      headers: {},
      kind: QWP_UPGRADE_ERROR_KIND.HTTP_REJECTED,
      retryable: true,
      tryNextEndpoint: true,
    },
    {
      // A 4xx that is not 401/403/421/429 is a client-side mistake, so
      // byte-identical replay cannot fix it and the sweep must not retry it.
      statusCode: 404,
      statusMessage: "Not Found",
      headers: {},
      kind: QWP_UPGRADE_ERROR_KIND.HTTP_REJECTED,
      retryable: false,
      tryNextEndpoint: true,
    },
  ])(
    "classifies an HTTP $statusCode upgrade rejection",
    async ({
      statusCode,
      statusMessage,
      headers,
      kind,
      retryable,
      tryNextEndpoint,
    }) => {
      const socket = new FakeWebSocket();
      const connecting = connectQwpNodeWebSocket({
        url: "ws://localhost:9000/write/v4",
        webSocketFactory: (_url, options) => {
          options.onUpgradeRejected({ statusCode, statusMessage, headers });
          return asQwpSocket(socket);
        },
      });

      const error = await connecting.catch((caught: unknown) => caught);
      expect(error).toMatchObject({
        name: "QwpUpgradeError",
        kind,
        retryable,
        tryNextEndpoint,
        statusCode,
        statusMessage,
        url: "ws://localhost:9000/write/v4",
      } satisfies Partial<QwpUpgradeError>);
      if (statusCode === 421) {
        expect(error).toMatchObject({
          serverRole: "REPLICA",
          serverZone: "eu-west-1",
          isTopologicalRoleReject: true,
          isTransientRoleReject: false,
        } satisfies Partial<QwpUpgradeError>);
      }
    },
  );

  it("reports browser upgrade failures as opaque", async () => {
    const socket = new FakeWebSocket();
    const connecting = connectQwpBrowserWebSocket({
      url: "ws://localhost:9000/write/v4",
      webSocketFactory: () => asQwpSocket(socket),
    });
    socket.error();

    await expect(connecting).rejects.toMatchObject({
      name: "QwpUpgradeError",
      kind: QWP_UPGRADE_ERROR_KIND.OPAQUE,
      retryable: undefined,
      tryNextEndpoint: undefined,
      statusCode: undefined,
      serverRole: undefined,
    } satisfies Partial<QwpUpgradeError>);
    await vi.waitFor(() => expect(socket.listenerCount()).toBe(0));
    expect(socket.closeCalls).toHaveLength(1);
  });

  it("classifies Node opening errors as retriable transport failures", async () => {
    const socket = new FakeWebSocket();
    const connecting = connectQwpNodeWebSocket({
      url: "ws://localhost:9000/write/v4",
      webSocketFactory: () => asQwpSocket(socket),
    });
    socket.error();

    await expect(connecting).rejects.toMatchObject({
      name: "QwpUpgradeError",
      kind: QWP_UPGRADE_ERROR_KIND.TRANSPORT,
      retryable: true,
      tryNextEndpoint: true,
      statusCode: undefined,
    } satisfies Partial<QwpUpgradeError>);
  });

  it("rejects a connection that does not open before its deadline", async () => {
    vi.useFakeTimers();
    try {
      const socket = new FakeWebSocket();
      const connecting = connectQwpBrowserWebSocket({
        url: "ws://localhost:9000/write/v4",
        connectTimeoutMs: 25,
        webSocketFactory: () => asQwpSocket(socket),
      });
      const rejected = expect(connecting).rejects.toMatchObject({
        name: "QwpUpgradeError",
        kind: QWP_UPGRADE_ERROR_KIND.TIMEOUT,
        retryable: true,
        tryNextEndpoint: true,
      } satisfies Partial<QwpUpgradeError>);
      await vi.advanceTimersByTimeAsync(25);
      await rejected;
      expect(socket.closeCalls).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("separately bounds Node transport connection and authenticated upgrade", async () => {
    vi.useFakeTimers();
    try {
      const connectSocket = new FakeWebSocket();
      const connecting = connectQwpNodeWebSocket({
        url: "ws://localhost:9000/write/v4",
        connectTimeoutMs: 25,
        authTimeoutMs: 100,
        webSocketFactory: () => asQwpSocket(connectSocket),
      });
      const connectRejected = expect(connecting).rejects.toMatchObject({
        name: "QwpUpgradeError",
        kind: QWP_UPGRADE_ERROR_KIND.TIMEOUT,
        timeoutPhase: QWP_UPGRADE_TIMEOUT_PHASE.CONNECT,
        message: "QWP TCP/TLS connection timed out after 25ms",
      } satisfies Partial<QwpUpgradeError>);
      await vi.advanceTimersByTimeAsync(25);
      await connectRejected;

      const upgradeSocket = new FakeWebSocket();
      let markUpgradeTransportConnected!: () => void;
      const upgrading = connectQwpNodeWebSocket({
        url: "ws://localhost:9000/write/v4",
        connectTimeoutMs: 100,
        authTimeoutMs: 25,
        webSocketFactory: (_url, options) => {
          markUpgradeTransportConnected = options.onConnected;
          return asQwpSocket(upgradeSocket);
        },
      });
      const upgradeRejected = expect(upgrading).rejects.toMatchObject({
        name: "QwpUpgradeError",
        kind: QWP_UPGRADE_ERROR_KIND.TIMEOUT,
        timeoutPhase: QWP_UPGRADE_TIMEOUT_PHASE.AUTHENTICATION,
        message: "QWP authentication/WebSocket upgrade timed out after 25ms",
      } satisfies Partial<QwpUpgradeError>);
      markUpgradeTransportConnected();
      await vi.advanceTimersByTimeAsync(25);
      await upgradeRejected;

      const phasedSocket = new FakeWebSocket();
      let markPhasedTransportConnected!: () => void;
      const phased = connectQwpNodeWebSocket({
        url: "ws://localhost:9000/write/v4",
        connectTimeoutMs: 25,
        authTimeoutMs: 25,
        webSocketFactory: (_url, options) => {
          markPhasedTransportConnected = options.onConnected;
          options.onUpgrade({});
          return asQwpSocket(phasedSocket);
        },
      });
      await vi.advanceTimersByTimeAsync(20);
      markPhasedTransportConnected();
      await vi.advanceTimersByTimeAsync(20);
      phasedSocket.open();
      const phasedConnection = await phased;
      expect(phasedConnection).toMatchObject({
        handshake: { qwpVersion: 1 },
      });
      await phasedConnection.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("validates the Node authentication/upgrade timeout before opening", async () => {
    let factoryCalls = 0;
    await expect(
      connectQwpNodeWebSocket({
        url: "ws://localhost:9000/write/v4",
        authTimeoutMs: 0,
        webSocketFactory: () => {
          factoryCalls++;
          return asQwpSocket(new FakeWebSocket());
        },
      }),
    ).rejects.toThrow("authTimeoutMs must be a positive finite number");
    expect(factoryCalls).toBe(0);
  });

  it("bounds browser close when the peer never emits a close event", async () => {
    vi.useFakeTimers();
    try {
      const socket = new FakeStuckCloseWebSocket();
      const connecting = connectQwpBrowserWebSocket({
        url: "ws://localhost:9000/write/v4",
        closeTimeoutMs: 25,
        webSocketFactory: () => asQwpSocket(socket),
      });
      socket.open();
      const connection = await connecting;

      const closing = connection.close(1000, "client shutdown");
      await vi.advanceTimersByTimeAsync(25);
      await expect(closing).resolves.toBeUndefined();
      await expect(connection.closed).resolves.toEqual({
        code: 1006,
        reason: "QWP WebSocket close timed out after 25ms",
        wasClean: false,
      });
      expect(socket.listenerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds cleanup when a browser Blob conversion never settles", async () => {
    vi.useFakeTimers();
    try {
      class NeverSettlingBlob extends Blob {
        arrayBuffer(): Promise<ArrayBuffer> {
          return new Promise(() => undefined);
        }
      }
      const socket = new FakeWebSocket();
      const connecting = connectQwpBrowserWebSocket({
        url: "ws://localhost:9000/write/v4",
        closeTimeoutMs: 25,
        webSocketFactory: () => asQwpSocket(socket),
      });
      socket.open();
      const connection = await connecting;
      const next = connection.messages[Symbol.asyncIterator]().next();
      socket.message(new NeverSettlingBlob([]));
      await vi.advanceTimersByTimeAsync(0);

      const closing = connection.close();
      await vi.advanceTimersByTimeAsync(25);
      await expect(closing).resolves.toBeUndefined();
      await expect(next).resolves.toEqual({ value: undefined, done: true });
      expect(socket.listenerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("terminates a stuck Node WebSocket after the close deadline", async () => {
    vi.useFakeTimers();
    try {
      const socket = new FakeStuckCloseNodeWebSocket();
      const connecting = connectQwpNodeWebSocket({
        url: "ws://localhost:9000/write/v4",
        closeTimeoutMs: 25,
        webSocketFactory: (_url, options) => {
          options.onUpgrade({});
          return asQwpSocket(socket);
        },
      });
      socket.open();
      const connection = await connecting;

      const closing = connection.close();
      await vi.advanceTimersByTimeAsync(25);
      await closing;
      expect(socket.terminateCalls).toBe(1);
      expect(socket.listenerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes a browser WebSocket with 1000 when it refuses the requested code", async () => {
    // The client closes with 1001 on shutdown, 1002 on a protocol failure and
    // 1011 on a failed send or an undrained cancel, and a browser throws for
    // all three. The connection used to settle as closed with its socket open.
    for (const code of [1001, 1002, 1011]) {
      const socket = new FakeBrowserCloseWebSocket();
      const connecting = connectQwpBrowserWebSocket({
        url: "ws://localhost:9000/read/v1",
        webSocketFactory: () => asQwpSocket(socket),
      });
      socket.open();
      const connection = await connecting;

      await connection.close(code, "QWP test close");
      expect(socket.refusedCloseCalls).toEqual([
        { code, reason: "QWP test close" },
      ]);
      expect(socket.closeCalls).toEqual([
        { code: 1000, reason: "QWP test close" },
      ]);
      expect(socket.readyState).toBe(3);
      // The peer's close, not a synthetic one: the socket really closed.
      await expect(connection.closed).resolves.toEqual({
        code: 1000,
        reason: "QWP test close",
        wasClean: true,
      });
      expect(socket.listenerCount()).toBe(0);
    }
  });

  it("closes a browser WebSocket without a code when it refuses the reason", async () => {
    const socket = new FakeBrowserCloseWebSocket();
    const connecting = connectQwpBrowserWebSocket({
      url: "ws://localhost:9000/read/v1",
      webSocketFactory: () => asQwpSocket(socket),
    });
    socket.open();
    const connection = await connecting;
    const reason = "x".repeat(124);

    await connection.close(1011, reason);
    expect(socket.refusedCloseCalls).toEqual([
      { code: 1011, reason },
      { code: 1000, reason },
    ]);
    expect(socket.closeCalls).toEqual([{ code: undefined, reason: undefined }]);
    expect(socket.readyState).toBe(3);
  });

  it("settles a browser connection whose socket refuses every close", async () => {
    class FakeUnclosableWebSocket extends FakeWebSocket {
      close(code?: number, reason?: string): void {
        this.closeCalls.push({ code, reason });
        throw new Error("close is broken");
      }
    }
    const socket = new FakeUnclosableWebSocket();
    const connecting = connectQwpBrowserWebSocket({
      url: "ws://localhost:9000/read/v1",
      webSocketFactory: () => asQwpSocket(socket),
    });
    socket.open();
    const connection = await connecting;

    await connection.close(1011, "QWP test close");
    expect(socket.closeCalls).toEqual([
      { code: 1011, reason: "QWP test close" },
      { code: 1000, reason: "QWP test close" },
      { code: undefined, reason: undefined },
    ]);
    await expect(connection.closed).resolves.toEqual({
      code: 1006,
      reason: "QWP WebSocket close failed",
      wasClean: false,
    });
    expect(socket.listenerCount()).toBe(0);
  });

  it("terminates a Node WebSocket that refuses its close instead of retrying it", async () => {
    // `ws` ignores a second close() once it is CLOSING, so a retry would only
    // have postponed terminate() by the whole close deadline. 1011 is the case
    // that matters: a code other than 1000 is the one a browser socket retries
    // with 1000 first, and 1000 itself never reaches that retry.
    const reason = "x".repeat(124);
    for (const code of [1000, 1011]) {
      const socket = new FakeRefusingCloseNodeWebSocket();
      const connecting = connectQwpNodeWebSocket({
        url: "ws://localhost:9000/write/v4",
        closeTimeoutMs: 50,
        webSocketFactory: (_url, options) => {
          options.onUpgrade({});
          return asQwpSocket(socket);
        },
      });
      socket.open();
      const connection = await connecting;

      await connection.close(code, reason);
      expect(socket.closeCalls).toEqual([{ code, reason }]);
      expect(socket.terminateCalls).toBe(1);
      await expect(connection.closed).resolves.toEqual({
        code: 1006,
        reason: "QWP WebSocket close failed",
        wasClean: false,
      });
      expect(socket.listenerCount()).toBe(0);
    }
  });

  it("closes a browser client's pooled query socket on close()", async () => {
    const sockets: FakeBrowserCloseWebSocket[] = [];
    const client = createQwpBrowserClient({
      cluster: {
        url: "ws://localhost:9000",
        webSocketFactory: () => {
          const socket = new FakeBrowserCloseWebSocket();
          sockets.push(socket);
          queueMicrotask(() => {
            socket.open();
            socket.message(serverInfoFrame());
          });
          return asQwpSocket(socket);
        },
      },
    });
    const lease = await client.borrowQuery();
    await lease.close();

    await client.close();
    expect(sockets).toHaveLength(1);
    expect(sockets[0].refusedCloseCalls).toEqual([
      { code: 1001, reason: "QWP client shutting down" },
    ]);
    expect(sockets[0].closeCalls).toEqual([
      { code: 1000, reason: "QWP client shutting down" },
    ]);
    expect(sockets[0].readyState).toBe(3);
  });

  it("closes a browser session's socket when a cancelled query does not drain", async () => {
    const socket = new FakeBrowserCloseWebSocket();
    const connecting = connectQwpBrowserEgress({
      url: "ws://localhost:9000/read/v1",
      reconnect: false,
      cancelDrainTimeoutMs: 25,
      webSocketFactory: () => asQwpSocket(socket),
    });
    socket.open();
    socket.message(serverInfoFrame());
    const session = await connecting;
    const query = await session.query("select * from long_sequence(1000000)");

    // The server never answers the CANCEL, so the session fails once the
    // drain bound expires, and closes the only connection it has.
    await query.cancel();
    await expect(query.completion).rejects.toMatchObject({
      name: "QwpEgressQueryCancelTimeoutError",
    });
    await session.close().catch(() => undefined);
    expect(socket.refusedCloseCalls).toEqual([
      { code: 1011, reason: "QWP cancellation drain timed out" },
    ]);
    expect(socket.closeCalls).toEqual([
      { code: 1000, reason: "QWP cancellation drain timed out" },
    ]);
    expect(socket.readyState).toBe(3);
  });

  it("serializes browser sends until buffered bytes drain", async () => {
    vi.useFakeTimers();
    try {
      const socket = new FakeBackpressuredWebSocket();
      const connecting = connectQwpBrowserWebSocket({
        url: "ws://localhost:9000/write/v4",
        sendTimeoutMs: 100,
        webSocketFactory: () => asQwpSocket(socket),
      });
      socket.open();
      const connection = await connecting;

      const first = connection.send(Uint8Array.of(1));
      const second = connection.send(Uint8Array.of(2));
      await vi.advanceTimersByTimeAsync(0);
      expect(socket.sent).toEqual([Uint8Array.of(1)]);

      socket.drain();
      await vi.advanceTimersByTimeAsync(4);
      await expect(first).resolves.toBeUndefined();
      expect(socket.sent).toEqual([Uint8Array.of(1), Uint8Array.of(2)]);

      socket.drain();
      await vi.advanceTimersByTimeAsync(4);
      await expect(second).resolves.toBeUndefined();
      await connection.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("times out a browser send that remains buffered", async () => {
    vi.useFakeTimers();
    try {
      const socket = new FakeBackpressuredWebSocket();
      const connecting = connectQwpBrowserWebSocket({
        url: "ws://localhost:9000/write/v4",
        sendTimeoutMs: 25,
        webSocketFactory: () => asQwpSocket(socket),
      });
      socket.open();
      const connection = await connecting;

      const sending = connection.send(Uint8Array.of(1, 2, 3));
      const caught = sending.catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(25);
      const error = await caught;
      expect(error).toMatchObject({
        name: "QwpSendTimeoutError",
        timeoutMs: 25,
        bufferedAmountBytes: 3,
      } satisfies Partial<QwpSendTimeoutError>);
      expect(socket.closeCalls).toContainEqual({
        code: 1011,
        reason: "QWP send failed",
      });
      await expect(connection.send(Uint8Array.of(4))).rejects.toBe(error);
      expect(socket.sent).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects a buffered send when the WebSocket closes", async () => {
    vi.useFakeTimers();
    try {
      const socket = new FakeBackpressuredWebSocket();
      const connecting = connectQwpBrowserWebSocket({
        url: "ws://localhost:9000/write/v4",
        sendTimeoutMs: 100,
        webSocketFactory: () => asQwpSocket(socket),
      });
      socket.open();
      const connection = await connecting;

      const caught = connection
        .send(Uint8Array.of(1))
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(0);
      socket.close(1001, "server shutdown");
      await expect(caught).resolves.toMatchObject({
        name: "QwpSendClosedError",
        closeInfo: {
          code: 1001,
          reason: "server shutdown",
          wasClean: true,
        },
      } satisfies Partial<QwpSendClosedError>);
    } finally {
      vi.useRealTimers();
    }
  });

  it("close interrupts a backpressured send and clears its timers", async () => {
    vi.useFakeTimers();
    try {
      const socket = new FakeBackpressuredWebSocket();
      const connecting = connectQwpBrowserWebSocket({
        url: "ws://localhost:9000/write/v4",
        sendTimeoutMs: 60_000,
        webSocketFactory: () => asQwpSocket(socket),
      });
      socket.open();
      const connection = await connecting;
      const sending = connection
        .send(Uint8Array.of(1))
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(0);

      await expect(connection.close()).resolves.toBeUndefined();
      await expect(sending).resolves.toBeInstanceOf(QwpSendClosedError);
      expect(vi.getTimerCount()).toBe(0);
      expect(socket.listenerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("settles and cleans up after a post-upgrade transport error", async () => {
    const socket = new FakeWebSocket();
    const connecting = connectQwpBrowserWebSocket({
      url: "ws://localhost:9000/write/v4",
      webSocketFactory: () => asQwpSocket(socket),
    });
    socket.open();
    const connection = await connecting;
    const next = connection.messages[Symbol.asyncIterator]().next();

    socket.error();
    await expect(next).rejects.toThrow("QWP WebSocket transport error");
    await expect(connection.closed).resolves.toMatchObject({ code: 1011 });
    await connection.close();
    expect(socket.listenerCount()).toBe(0);
  });

  it("awaits Node send callbacks and preserves send order", async () => {
    const socket = new FakeCallbackWebSocket();
    const connecting = connectQwpNodeWebSocket({
      url: "ws://localhost:9000/write/v4",
      webSocketFactory: (_url, options) => {
        options.onUpgrade({});
        return asQwpSocket(socket);
      },
    });
    socket.open();
    const connection = await connecting;

    const first = connection.send(Uint8Array.of(1));
    const second = connection.send(Uint8Array.of(2));
    await vi.waitFor(() => expect(socket.sent).toEqual([Uint8Array.of(1)]));
    socket.completeSend();
    await expect(first).resolves.toBeUndefined();
    await vi.waitFor(() =>
      expect(socket.sent).toEqual([Uint8Array.of(1), Uint8Array.of(2)]),
    );
    socket.completeSend();
    await expect(second).resolves.toBeUndefined();
    await connection.close();
  });

  it("rejects text frames and closes with a protocol error", async () => {
    const socket = new FakeWebSocket();
    const connecting = connectQwpBrowserWebSocket({
      url: "ws://localhost:9000/write/v4",
      webSocketFactory: () => asQwpSocket(socket),
    });
    socket.open();
    const connection = await connecting;
    const next = connection.messages[Symbol.asyncIterator]().next();
    const rejected = expect(next).rejects.toThrow(/non-binary/i);
    socket.message("not binary");
    await rejected;
    expect(socket.closeCalls).toContainEqual({
      code: 1002,
      reason: "invalid QWP payload",
    });
  });
});

// Literal wire strings rather than the client's constants: these pin the
// contract QuestDB implements, which a renamed constant must not move.
const QWP_V1_PROTOCOL = "questdb.qwp.v1";
const CREDENTIAL_PREFIX = "questdb.qwp.authorization.";

function offeredProtocols(
  protocols: string | string[] | undefined,
): readonly string[] {
  if (protocols === undefined) return [];
  return typeof protocols === "string" ? [protocols] : protocols;
}

/**
 * Decodes a credential offer by QuestDB's rules and returns the Authorization
 * value: exactly one credential, unpadded canonical base64url, decoding to
 * printable ASCII that neither starts nor ends with a space.
 */
function decodeBrowserCredential(
  protocols: string | string[] | undefined,
): string {
  const credentials = offeredProtocols(protocols).filter((protocol) =>
    protocol.startsWith(CREDENTIAL_PREFIX),
  );
  expect(credentials).toHaveLength(1);
  const encoded = credentials[0].slice(CREDENTIAL_PREFIX.length);
  expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
  expect(encoded.length % 4).not.toBe(1);
  const decoded = Buffer.from(encoded, "base64url");
  expect(decoded.toString("base64url")).toBe(encoded);
  const value = decoded.toString("latin1");
  expect(value).toMatch(/^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/);
  return value;
}

/**
 * A socket that answers a browser upgrade the way QuestDB does: it selects
 * durable ACK when offered, otherwise questdb.qwp.v1, never the credential,
 * and then sends the SERVER_INFO its endpoint begins with.
 */
function questDbBrowserSocket(
  url: string | URL,
  protocols: string | string[] | undefined,
): FakeWebSocket {
  const offer = offeredProtocols(protocols);
  const socket = new FakeWebSocket();
  socket.protocol = offer.includes(QWP_DURABLE_ACK_WEBSOCKET_PROTOCOL)
    ? QWP_DURABLE_ACK_WEBSOCKET_PROTOCOL
    : offer.includes(QWP_V1_PROTOCOL)
      ? QWP_V1_PROTOCOL
      : "";
  const egress = new URL(url).pathname.endsWith("/read/v1");
  queueMicrotask(() => {
    socket.open();
    socket.message(
      egress
        ? serverInfoFrame()
        : ingressServerInfo(
            1_048_576,
            socket.protocol === QWP_DURABLE_ACK_WEBSOCKET_PROTOCOL,
          ),
    );
  });
  return socket;
}

describe("QWP browser credential authentication", () => {
  it("offers questdb.qwp.v1 and an unpadded base64url credential on ingress", async () => {
    const token = "q~t1?Zx";
    // Standard base64 of this value needs all three characters a subprotocol
    // cannot carry, so the offer below proves the URL-safe unpadded form.
    expect(Buffer.from(`Bearer ${token}`).toString("base64")).toBe(
      "QmVhcmVyIHF+dDE/Wng=",
    );
    let requestUrl: URL | undefined;
    let offered: string | string[] | undefined;
    const session = await connectQwpBrowserIngress({
      url: "wss://questdb.example/write/v4",
      auth: { type: "bearer", token },
      webSocketFactory: (url, protocols) => {
        requestUrl = new URL(url);
        offered = protocols;
        return asQwpSocket(questDbBrowserSocket(url, protocols));
      },
    });
    try {
      expect(offered).toEqual([
        QWP_V1_PROTOCOL,
        `${CREDENTIAL_PREFIX}QmVhcmVyIHF-dDE_Wng`,
      ]);
      expect(decodeBrowserCredential(offered)).toBe(`Bearer ${token}`);
      // The credential travels in the subprotocol offer alone.
      expect([...requestUrl!.searchParams.keys()]).toEqual([
        "qwp_browser_handshake",
      ]);
      expect(session.handshake.maxBatchSizeBytes).toBe(1_048_576);
    } finally {
      await session.close();
    }
  });

  it("sends Basic credentials as the Authorization value on the query path", async () => {
    const offers: (string | string[] | undefined)[] = [];
    const connect = (
      username: string,
      password: string,
    ): Promise<{ close(): Promise<void> }> =>
      connectQwpBrowserEgress({
        url: "wss://questdb.example/read/v1",
        auth: { type: "basic", username, password },
        webSocketFactory: (url, protocols) => {
          offers.push(protocols);
          return asQwpSocket(questDbBrowserSocket(url, protocols));
        },
      });

    await (await connect("admin", "quest")).close();
    // The pairing QuestDB's own test fixture decodes.
    expect(offers[0]).toEqual([
      QWP_V1_PROTOCOL,
      `${CREDENTIAL_PREFIX}QmFzaWMgWVdSdGFXNDZjWFZsYzNRPQ`,
    ]);
    expect(decodeBrowserCredential(offers[0])).toBe("Basic YWRtaW46cXVlc3Q=");

    // Non-ASCII credentials travel inside the Basic value's own base64.
    await (await connect("zoë", "pässwörd ok")).close();
    expect(decodeBrowserCredential(offers[1])).toBe(
      `Basic ${Buffer.from("zoë:pässwörd ok", "utf8").toString("base64")}`,
    );
  });

  it("offers durable ACK instead of questdb.qwp.v1 when requested", async () => {
    let offered: string | string[] | undefined;
    const session = await connectQwpBrowserIngress({
      url: "wss://questdb.example/write/v4",
      requestDurableAck: true,
      auth: { type: "bearer", token: "rest-token" },
      webSocketFactory: (url, protocols) => {
        offered = protocols;
        return asQwpSocket(questDbBrowserSocket(url, protocols));
      },
    });
    try {
      expect(offered).toEqual([
        QWP_DURABLE_ACK_WEBSOCKET_PROTOCOL,
        expect.stringMatching(/^questdb\.qwp\.authorization\./),
      ]);
      expect(decodeBrowserCredential(offered)).toBe("Bearer rest-token");
      expect(session.handshake.durableAckEnabled).toBe(true);
    } finally {
      await session.close();
    }
  });

  it("keeps caller protocols and never offers durable ACK on the query path", async () => {
    const offers: (string | string[] | undefined)[] = [];
    const webSocketFactory = (
      url: string | URL,
      protocols?: string | string[],
    ): QwpWebSocketLike => {
      offers.push(protocols);
      return asQwpSocket(questDbBrowserSocket(url, protocols));
    };
    const url = "wss://questdb.example/read/v1";

    // A JavaScript caller can still hand egress an ingress-only key.
    await (
      await connectQwpBrowserEgress({
        url,
        protocols: ["application.v1", QWP_V1_PROTOCOL],
        // @ts-expect-error requestDurableAck is ingress-only.
        requestDurableAck: true,
        auth: { type: "bearer", token: "rest-token" },
        webSocketFactory,
      })
    ).close();
    expect(offers[0]).toEqual([
      "application.v1",
      QWP_V1_PROTOCOL,
      expect.stringMatching(/^questdb\.qwp\.authorization\./),
    ]);

    // Without auth the offer stays exactly what the caller configured: a
    // server that predates questdb.qwp.v1 would select nothing from it.
    await (
      await connectQwpBrowserEgress({
        url,
        protocols: ["application.v1"],
        webSocketFactory,
      })
    ).close();
    await (await connectQwpBrowserEgress({ url, webSocketFactory })).close();
    expect(offers.slice(1)).toEqual([["application.v1"], undefined]);
  });

  it("calls the auth provider before every connect, failover, and reconnect attempt", async () => {
    let providerCalls = 0;
    const providerSignals: AbortSignal[] = [];
    const attempts: { host: string; authorization: string }[] = [];
    const sockets: FakeWebSocket[] = [];
    const session = await connectQwpBrowserIngress({
      url: "wss://node-a.example/write/v4",
      failoverUrls: ["wss://node-b.example/write/v4"],
      auth: async ({ signal }) => {
        providerSignals.push(signal);
        return { type: "bearer", token: `token-${++providerCalls}` };
      },
      webSocketFactory: (url, protocols) => {
        const host = new URL(url).hostname;
        attempts.push({
          host,
          authorization: decodeBrowserCredential(protocols),
        });
        if (host === "node-a.example") {
          // Refused, as a browser reports it: an opaque error and close.
          const refused = new FakeWebSocket();
          queueMicrotask(() => {
            refused.error();
            refused.close(1006, "");
          });
          return asQwpSocket(refused);
        }
        const socket = questDbBrowserSocket(url, protocols);
        sockets.push(socket);
        return asQwpSocket(socket);
      },
      reconnect: { reconnectInitialBackoffMs: 0, reconnectMaxBackoffMs: 0 },
    });
    try {
      expect(attempts).toEqual([
        { host: "node-a.example", authorization: "Bearer token-1" },
        { host: "node-b.example", authorization: "Bearer token-2" },
      ]);

      sockets[0].close(1006, "dropped");
      await vi.waitFor(() => expect(sockets).toHaveLength(2));
      // Which endpoint the reconnect sweep tries first depends on health
      // bookkeeping; that every attempt asked for a fresh credential does not.
      expect(attempts.map((attempt) => attempt.authorization)).toEqual(
        Array.from(
          { length: providerCalls },
          (_, index) => `Bearer token-${index + 1}`,
        ),
      );
      expect(providerCalls).toBeGreaterThanOrEqual(3);
      expect(
        providerSignals.every(
          (signal) => signal instanceof AbortSignal && !signal.aborted,
        ),
      ).toBe(true);
    } finally {
      await session.close();
    }
  });

  it("includes a stalled auth provider in the connection deadline", async () => {
    vi.useFakeTimers();
    try {
      let providerSignal: AbortSignal | undefined;
      let webSocketFactoryCalls = 0;
      const connecting = connectQwpBrowserWebSocket({
        url: "wss://questdb.example/write/v4",
        connectTimeoutMs: 25,
        auth: ({ signal }) => {
          providerSignal = signal;
          return new Promise(() => undefined);
        },
        webSocketFactory: () => {
          webSocketFactoryCalls++;
          return asQwpSocket(new FakeWebSocket());
        },
      });
      const rejected = expect(connecting).rejects.toMatchObject({
        name: "QwpUpgradeError",
        kind: QWP_UPGRADE_ERROR_KIND.TIMEOUT,
        message: "QWP WebSocket connection timed out after 25ms",
      } satisfies Partial<QwpUpgradeError>);

      expect(providerSignal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(25);
      await rejected;
      expect(providerSignal?.aborted).toBe(true);
      expect(webSocketFactoryCalls).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts an auth provider still pending when its session closes", async () => {
    let providerCalls = 0;
    let reconnectSignal: AbortSignal | undefined;
    const sockets: FakeWebSocket[] = [];
    const session = await connectQwpBrowserIngress({
      url: "wss://questdb.example/write/v4",
      connectTimeoutMs: 30_000,
      auth: ({ signal }) => {
        if (++providerCalls === 1) {
          return { type: "bearer", token: "first" };
        }
        reconnectSignal = signal;
        return new Promise(() => undefined);
      },
      webSocketFactory: (url, protocols) => {
        const socket = questDbBrowserSocket(url, protocols);
        sockets.push(socket);
        return asQwpSocket(socket);
      },
      reconnect: { reconnectInitialBackoffMs: 0, reconnectMaxBackoffMs: 0 },
    });

    sockets[0].close(1006, "dropped");
    await vi.waitFor(() => expect(providerCalls).toBe(2));
    expect(reconnectSignal?.aborted).toBe(false);
    await session.close();
    expect(reconnectSignal?.aborted).toBe(true);
    expect(sockets).toHaveLength(1);
  });

  it("fails an attempt whose auth provider throws without walking the endpoints", async () => {
    const failure = new Error("identity provider unavailable");
    let providerCalls = 0;
    const attempted: string[] = [];
    const webSocketFactory = (url: string | URL): QwpWebSocketLike => {
      attempted.push(new URL(url).hostname);
      return asQwpSocket(new FakeWebSocket());
    };
    await expect(
      connectQwpBrowserIngress({
        url: "wss://node-a.example/write/v4",
        failoverUrls: ["wss://node-b.example/write/v4"],
        auth: () => {
          providerCalls++;
          throw failure;
        },
        webSocketFactory,
      }),
    ).rejects.toMatchObject({
      name: "QwpUpgradeError",
      kind: QWP_UPGRADE_ERROR_KIND.AUTHENTICATION,
      retryable: true,
      tryNextEndpoint: false,
      cause: failure,
    } satisfies Partial<QwpUpgradeError>);
    expect(providerCalls).toBe(1);
    expect(attempted).toEqual([]);

    // A provider that knows retrying cannot help says so like the rest of the
    // client does.
    await expect(
      connectQwpBrowserWebSocket({
        url: "wss://node-a.example/write/v4",
        auth: async () => {
          throw Object.assign(new Error("signed out"), { retryable: false });
        },
        webSocketFactory,
      }),
    ).rejects.toMatchObject({
      kind: QWP_UPGRADE_ERROR_KIND.AUTHENTICATION,
      retryable: false,
    });
    expect(attempted).toEqual([]);
  });

  it("retries a failed auth provider during reconnect", async () => {
    let providerCalls = 0;
    const sockets: FakeWebSocket[] = [];
    const authorizations: string[] = [];
    const events: QwpReconnectEvent[] = [];
    const session = await connectQwpBrowserIngress({
      url: "wss://questdb.example/write/v4",
      auth: async () => {
        if (++providerCalls === 2) throw new Error("token refresh failed");
        return { type: "bearer", token: `token-${providerCalls}` };
      },
      webSocketFactory: (url, protocols) => {
        authorizations.push(decodeBrowserCredential(protocols));
        const socket = questDbBrowserSocket(url, protocols);
        sockets.push(socket);
        return asQwpSocket(socket);
      },
      reconnect: {
        reconnectInitialBackoffMs: 0,
        reconnectMaxBackoffMs: 0,
        onEvent: (event) => events.push(event),
      },
    });

    const pending = publishAndWait(session, Uint8Array.of(1));
    await vi.waitFor(() => expect(sockets[0].sent).toHaveLength(1));
    sockets[0].close(1006, "connection lost");

    await vi.waitFor(() => expect(sockets).toHaveLength(2));
    expect(providerCalls).toBe(3);
    expect(authorizations).toEqual(["Bearer token-1", "Bearer token-3"]);
    await vi.waitFor(() => expect(sockets[1].sent).toEqual(sockets[0].sent));
    sockets[1].message(ingressResponse(QWP_STATUS.OK, 0n));
    await expect(pending).resolves.toBe(0n);
    // No server refused the credential, so the failed attempt is not
    // reported as auth-failed.
    await vi.waitFor(() =>
      expect(events.map((event) => event.kind)).toEqual([
        QWP_RECONNECT_EVENT_KIND.CONNECTED,
        QWP_RECONNECT_EVENT_KIND.DISCONNECTED,
        QWP_RECONNECT_EVENT_KIND.ENDPOINT_ATTEMPT_FAILED,
        QWP_RECONNECT_EVENT_KIND.RECONNECTED,
      ]),
    );
    expect(events[2].cause).toMatchObject({
      message: "QWP browser auth provider failed",
      kind: QWP_UPGRADE_ERROR_KIND.AUTHENTICATION,
    });
    await session.close();
  });

  it("rejects an invalid credential from the auth provider without retrying", async () => {
    let webSocketFactoryCalls = 0;
    const webSocketFactory = (): QwpWebSocketLike => {
      webSocketFactoryCalls++;
      return asQwpSocket(new FakeWebSocket());
    };
    for (const [credential, reason] of [
      [{ type: "bearer", token: "not a token" }, "visible ASCII"],
      [{ type: "bearer", token: "" }, "bearer token cannot be empty"],
      [undefined, "must be a"],
    ] as const) {
      const error = await connectQwpBrowserWebSocket({
        url: "wss://node-a.example/write/v4",
        failoverUrls: ["wss://node-b.example/write/v4"],
        auth: () => credential as never,
        webSocketFactory,
      }).then(
        () => undefined,
        (reason: unknown) => reason as QwpUpgradeError,
      );
      expect(error).toMatchObject({
        name: "QwpUpgradeError",
        kind: QWP_UPGRADE_ERROR_KIND.AUTHENTICATION,
        retryable: false,
        tryNextEndpoint: false,
      } satisfies Partial<QwpUpgradeError>);
      expect(error?.message).toContain(
        "QWP browser auth provider returned an invalid credential",
      );
      expect(error?.message).toContain(reason);
      expect(error?.message).not.toContain("not a token");
    }
    expect(webSocketFactoryCalls).toBe(0);
  });

  it("validates a fixed auth credential before opening a socket", async () => {
    let webSocketFactoryCalls = 0;
    const webSocketFactory = (): QwpWebSocketLike => {
      webSocketFactoryCalls++;
      return asQwpSocket(new FakeWebSocket());
    };
    const url = "wss://questdb.example/write/v4";
    for (const [auth, message] of [
      [
        { type: "bearer", token: "" },
        "browser auth bearer token cannot be empty",
      ],
      [{ type: "bearer", token: "two words" }, "visible ASCII characters"],
      [{ type: "bearer", token: "t\u00f6ken" }, "visible ASCII characters"],
      [{ type: "bearer", token: "token\n" }, "cannot contain CR or LF"],
      [
        { type: "basic", username: "", password: "quest" },
        "browser auth username cannot be empty",
      ],
      [
        { type: "basic", username: "ad:min", password: "quest" },
        "browser auth username cannot contain ':'",
      ],
      [null, "browser auth credential must be a"],
      [{ type: "digest" }, "unsupported browser auth credential type 'digest'"],
    ] as const) {
      expect(() =>
        createQwpBrowserConnectionFactory({
          url,
          auth: auth as never,
          webSocketFactory,
        }),
      ).toThrow(message);
      // The sender connects lazily but still refuses the option up front.
      expect(() =>
        createQwpBrowserSender({ url, auth: auth as never, webSocketFactory }),
      ).toThrow(message);
      await expect(
        connectQwpBrowserEgress({
          url: "wss://questdb.example/read/v1",
          auth: auth as never,
          webSocketFactory,
        }),
      ).rejects.toThrow(message);
    }
    expect(webSocketFactoryCalls).toBe(0);
    // No error quotes the credential it rejects.
    let rejection: unknown;
    try {
      createQwpBrowserConnectionFactory({
        url,
        auth: { type: "bearer", token: "secret value" },
      });
    } catch (error) {
      rejection = error;
    }
    expect(rejection).toBeInstanceOf(TypeError);
    expect(String(rejection)).not.toContain("secret");
  });

  it("rejects auth combined with sessionBootstrap at every entry point", async () => {
    const conflict =
      "auth cannot be combined with sessionBootstrap; configure exactly one of them";
    const options = {
      auth: { type: "bearer", token: "rest-token" },
      sessionBootstrap: {
        authentication: { type: "bearer", token: "rest-token" },
      },
      webSocketFactory: () => {
        throw new Error("no WebSocket may open");
      },
    } as const;
    const ingress = { ...options, url: "wss://questdb.example/write/v4" };
    const egress = { ...options, url: "wss://questdb.example/read/v1" };

    expect(() => connectQwpBrowserWebSocket(ingress)).toThrow(conflict);
    expect(() => createQwpBrowserConnectionFactory(ingress)).toThrow(conflict);
    expect(() => createQwpBrowserSender(ingress)).toThrow(conflict);
    await expect(connectQwpBrowserIngress(ingress)).rejects.toThrow(conflict);
    await expect(connectQwpBrowserEgress(egress)).rejects.toThrow(conflict);
    expect(() =>
      createQwpBrowserClient({
        cluster: { ...options, url: "wss://questdb.example" },
      }),
    ).toThrow(conflict);
  });

  it("rejects a credential among the caller's protocols when auth is set", () => {
    const url = "wss://questdb.example/write/v4";
    const credential = `${CREDENTIAL_PREFIX}QmVhcmVyIHQ`;
    const message = `protocols cannot contain a ${CREDENTIAL_PREFIX}* credential when auth is set`;
    for (const protocols of [credential, ["application.v1", credential]]) {
      expect(() =>
        createQwpBrowserConnectionFactory({
          url,
          protocols,
          auth: { type: "bearer", token: "rest-token" },
        }),
      ).toThrow(message);
    }
    // A unified client's per-side override meets the shared auth only after
    // the merge.
    expect(() =>
      createQwpBrowserClient({
        cluster: {
          url: "wss://questdb.example",
          auth: { type: "bearer", token: "rest-token" },
        },
        egress: { protocols: [credential] },
      }),
    ).toThrow(message);
  });

  it("shares cluster auth across ingress and egress", async () => {
    const attempts: { path: string; authorization: string }[] = [];
    const providerSignals: AbortSignal[] = [];
    const client = await connectQwpBrowserClient({
      cluster: {
        url: "wss://questdb.example/qdb",
        auth: ({ signal }) => {
          providerSignals.push(signal);
          return { type: "bearer", token: "oidc-access-token" };
        },
        webSocketFactory: (url, protocols) => {
          attempts.push({
            path: new URL(url).pathname,
            authorization: decodeBrowserCredential(protocols),
          });
          return asQwpSocket(questDbBrowserSocket(url, protocols));
        },
      },
    });
    try {
      expect(attempts.sort((a, b) => a.path.localeCompare(b.path))).toEqual([
        { path: "/qdb/read/v1", authorization: "Bearer oidc-access-token" },
        { path: "/qdb/write/v4", authorization: "Bearer oidc-access-token" },
      ]);
      expect(providerSignals).toHaveLength(2);
    } finally {
      await client.close();
    }

    for (const side of ["ingress", "egress"] as const) {
      expect(() =>
        createQwpBrowserClient({
          cluster: { url: "wss://questdb.example" },
          [side]: { auth: { type: "bearer", token: "other-token" } },
        } as never),
      ).toThrow(`${side}.auth must be configured once under cluster.auth`);
    }
  });

  it("treats a server that echoes the credential as a server defect", async () => {
    for (const path of ["write/v4", "read/v1"]) {
      const attempted: string[] = [];
      const sockets: FakeWebSocket[] = [];
      const connecting =
        path === "write/v4"
          ? connectQwpBrowserIngress
          : (options: Parameters<typeof connectQwpBrowserEgress>[0]) =>
              connectQwpBrowserEgress(options);
      const error = await connecting({
        url: `wss://node-a.example/${path}`,
        failoverUrls: [`wss://node-b.example/${path}`],
        auth: { type: "bearer", token: "echoed-secret" },
        webSocketFactory: (url, protocols) => {
          attempted.push(new URL(url).hostname);
          const socket = new FakeWebSocket();
          sockets.push(socket);
          // Selects the credential, which is in the offer, so a browser
          // accepts the handshake.
          socket.protocol = offeredProtocols(protocols).find((protocol) =>
            protocol.startsWith(CREDENTIAL_PREFIX),
          )!;
          queueMicrotask(() => socket.open());
          return asQwpSocket(socket);
        },
      }).then(
        () => undefined,
        (reason: unknown) => reason as QwpUpgradeError,
      );

      expect(error).toMatchObject({
        name: "QwpUpgradeError",
        kind: QWP_UPGRADE_ERROR_KIND.CAPABILITY_MISMATCH,
        retryable: false,
        tryNextEndpoint: false,
      } satisfies Partial<QwpUpgradeError>);
      expect(error?.message).toMatch(/server defect/);
      expect(JSON.stringify(error)).not.toContain(CREDENTIAL_PREFIX);
      expect(error?.message).not.toContain(
        Buffer.from("Bearer echoed-secret").toString("base64url"),
      );
      // The exposure is not repeated on the rest of the cluster.
      expect(attempted).toEqual(["node-a.example"]);
      expect(sockets[0].closeCalls).toHaveLength(1);
    }
  });

  it("reports a credential echo as its endpoint's failure, not an unreachable cluster", async () => {
    // The echo ends the sweep at the endpoint that sent it, so the next
    // endpoint is never tried and is not reported unreachable either.
    for (const path of ["write/v4", "read/v1"]) {
      const attempted: string[] = [];
      const events: string[] = [];
      const onEvent = (event: QwpReconnectEvent) =>
        events.push(`${event.kind} ${new URL(String(event.endpoint)).host}`);
      const options = {
        url: `wss://node-a.example/${path}`,
        failoverUrls: [`wss://node-b.example/${path}`],
        auth: { type: "bearer", token: "echoed-secret" } as const,
        webSocketFactory: (
          url: string | URL,
          protocols?: string | string[],
        ): QwpWebSocketLike => {
          attempted.push(new URL(url).hostname);
          const socket = new FakeWebSocket();
          socket.protocol = offeredProtocols(protocols).find((protocol) =>
            protocol.startsWith(CREDENTIAL_PREFIX),
          )!;
          queueMicrotask(() => socket.open());
          return asQwpSocket(socket);
        },
      };
      const connecting =
        path === "write/v4"
          ? connectQwpBrowserIngress({
              ...options,
              reconnect: { reconnectMaxDurationMs: 1_000, onEvent },
            })
          : connectQwpBrowserEgress({ ...options, reconnect: { onEvent } });

      await expect(connecting).rejects.toMatchObject({
        name: "QwpUpgradeError",
        kind: QWP_UPGRADE_ERROR_KIND.CAPABILITY_MISMATCH,
      });
      await vi.waitFor(() => expect(events).toHaveLength(1));
      // Leaves a sweep-level event time to arrive, had one been raised.
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(attempted).toEqual(["node-a.example"]);
      expect(events).toEqual([
        `${QWP_RECONNECT_EVENT_KIND.ENDPOINT_ATTEMPT_FAILED} node-a.example`,
      ]);
    }
  });

  it("ends an async sender on its own auth verdict after it has connected", async () => {
    // "async" retries every server rejection once connected, so a credential
    // can rotate on the server. These verdicts are the client's, and nothing
    // a retry does can change them.
    for (const verdict of [
      "provider-not-retryable",
      "invalid-credential",
      "credential-echo",
    ] as const) {
      let broken = false;
      let providerCalls = 0;
      const sockets: FakeWebSocket[] = [];
      const connected: string[] = [];
      const errors: { terminal: boolean; error: unknown }[] = [];
      const sender = createQwpBrowserSender({
        url: "wss://questdb.example/write/v4",
        initialConnectMode: "async",
        autoFlush: false,
        auth: async () => {
          providerCalls++;
          if (broken && verdict === "provider-not-retryable") {
            throw Object.assign(new Error("signed out"), { retryable: false });
          }
          if (broken && verdict === "invalid-credential") {
            return { type: "bearer", token: "not a token" };
          }
          return { type: "bearer", token: "token" };
        },
        webSocketFactory: (url, protocols) => {
          const socket = questDbBrowserSocket(url, protocols);
          if (broken && verdict === "credential-echo") {
            socket.protocol = offeredProtocols(protocols).find((protocol) =>
              protocol.startsWith(CREDENTIAL_PREFIX),
            )!;
          }
          sockets.push(socket);
          return asQwpSocket(socket);
        },
        reconnect: {
          reconnectInitialBackoffMs: 1,
          reconnectMaxBackoffMs: 1,
          onEvent: (event) => connected.push(event.kind),
        },
        onError: (event) => errors.push(event),
      });
      try {
        await sender.connect();
        await vi.waitFor(() =>
          expect(connected).toContain(QWP_RECONNECT_EVENT_KIND.CONNECTED),
        );
        broken = true;
        sockets[0].close(1006, "dropped");

        await vi.waitFor(() => expect(errors).toHaveLength(1));
        expect(errors[0].terminal).toBe(true);
        expect(errors[0].error).toMatchObject({
          name: "QwpUpgradeError",
          retryable: false,
          tryNextEndpoint: false,
        } satisfies Partial<QwpUpgradeError>);
        // One attempt, never repeated: the provider is not asked again, and
        // an echoing server is not sent the credential again.
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(providerCalls).toBe(2);
        expect(sockets).toHaveLength(verdict === "credential-echo" ? 2 : 1);
        expect(errors).toHaveLength(1);
      } finally {
        await sender.close().catch(() => undefined);
      }
    }
  });
});

describe("QWP browser owned_by", () => {
  // A name the URL must encode: UTF-8, a space, '+' and '%'.
  const owner = "café team+%1";

  it("names the owner in the qwp_owned_by parameter of every ingress upgrade", async () => {
    // A browser cannot set X-QWP-Owned-By, so the owner travels in the URL,
    // which QuestDB reads when the header is absent and decodes as UTF-8,
    // '+' as a space.
    const urls: string[] = [];
    const factory = (url: string | URL, protocols?: string | string[]) => {
      urls.push(String(url));
      return asQwpSocket(questDbBrowserSocket(url, protocols));
    };
    const connection = await createQwpBrowserConnectionFactory({
      url: "ws://localhost:9000/write/v4?tenant=blue",
      ownedBy: owner,
      webSocketFactory: factory,
    })();
    await connection.close();
    // The raw path asks for no SERVER_INFO without durable ACK, but still
    // names the owner.
    const raw = await connectQwpBrowserWebSocket({
      url: "ws://localhost:9000/write/v4",
      ownedBy: owner,
      webSocketFactory: factory,
    });
    await raw.close();

    expect(urls).toHaveLength(2);
    const [ingress, rawIngress] = urls.map((url) => new URL(url));
    expect(ingress.searchParams.get("tenant")).toBe("blue");
    expect(ingress.searchParams.get("qwp_browser_handshake")).toBe("v1");
    expect(ingress.searchParams.get("qwp_owned_by")).toBe(owner);
    expect(ingress.search).toContain("qwp_owned_by=caf%C3%A9+team%2B%251");
    expect(rawIngress.searchParams.get("qwp_owned_by")).toBe(owner);
    expect(rawIngress.searchParams.has("qwp_browser_handshake")).toBe(false);
  });

  it("keeps a browser sender's owner through lazy connect and reconnect", async () => {
    const owners: (string | null)[] = [];
    const sockets: FakeWebSocket[] = [];
    const options = {
      url: "wss://questdb.example/write/v4",
      ownedBy: owner,
      reconnect: { reconnectInitialBackoffMs: 1, reconnectMaxBackoffMs: 1 },
      webSocketFactory: (url: string | URL, protocols?: string | string[]) => {
        owners.push(new URL(url).searchParams.get("qwp_owned_by"));
        const socket = questDbBrowserSocket(url, protocols);
        sockets.push(socket);
        return asQwpSocket(socket);
      },
    };
    const sender = createQwpBrowserSender(options);
    try {
      options.ownedBy = "changed_before_connect";
      await sender.connect();
      options.ownedBy = "changed_before_reconnect";
      sockets[0].close(1006, "dropped");
      await vi.waitFor(() => expect(owners).toEqual([owner, owner]));
    } finally {
      await sender.close();
    }
  });

  it("sends a getter-backed owner on ingress but not on queries or REST bootstrap", async () => {
    class Ingress {
      get ownedBy(): string {
        return "team_a";
      }
    }
    const urls: string[] = [];
    const client = await connectQwpBrowserClient({
      cluster: {
        url: "ws://localhost:9000",
        sessionBootstrap: {
          authentication: { type: "bearer", token: "rest-token" },
          fetch: async (input) => {
            urls.push(String(input));
            return new Response("{}", { status: 200 });
          },
        },
        webSocketFactory: (url, protocols) => {
          urls.push(String(url));
          return asQwpSocket(questDbBrowserSocket(url, protocols));
        },
      },
      ingress: new Ingress(),
      pool: { senderPoolMin: 1, queryPoolMin: 1 },
    });
    await client.close();
    const named = (path: string) =>
      urls
        .map((url) => new URL(url))
        .filter((url) => url.pathname === path)
        .map((url) => url.searchParams.get("qwp_owned_by"));
    expect(named("/write/v4")).toEqual(["team_a"]);
    expect(named("/read/v1")).toEqual([null]);
    expect(named("/exec")).toEqual([null, null]);
  });

  it("rejects an owner that names nobody before connecting", () => {
    expect(() =>
      createQwpBrowserSender({
        url: "ws://localhost:9000/write/v4",
        ownedBy: " ",
      }),
    ).toThrow("ownedBy must not be empty or blank");
    expect(() =>
      createQwpBrowserClient({
        cluster: { url: "ws://localhost:9000" },
        ingress: { ownedBy: "" },
      }),
    ).toThrow("ingress.ownedBy must not be empty or blank");
    expect(() =>
      createQwpBrowserConnectionFactory({
        url: "ws://localhost:9000/write/v4",
        ownedBy: "team\uDC00",
      }),
    ).toThrow("ownedBy must not contain a lone surrogate");
  });
});

describe("QwpIngressSession", () => {
  it("returns the highest split-frame sequence from the browser sender", async () => {
    const socket = new FakeWebSocket();
    const cap = encodeQwpIngressFrame([longTable("events", [1n])], {
      gorilla: false,
    }).byteLength;
    const sender = createQwpBrowserSender({
      url: "ws://localhost:9000/write/v4",
      webSocketFactory: () => asQwpSocket(socket),
      autoFlush: false,
      symbolDictionary: "full",
      gorilla: false,
      maxBatchSizeBytes: cap,
    });
    const connecting = sender.connect();
    socket.open();
    await connecting;
    for (const value of [1n, 2n, 3n, 4n]) {
      await sender.table("events").longColumn("value", value).atNow();
    }

    await expect(sender.flushAndGetSequence()).resolves.toBe(3n);
    expect(sender.publishedSequence).toBe(3n);
    await vi.waitFor(() => expect(socket.sent).toHaveLength(4));
    expect(socket.sent.map(firstIngressTableRowCount)).toEqual([1, 1, 1, 1]);
    const acknowledged = sender.waitForAck(3n, 1_000);
    socket.message(
      ingressResponse(QWP_STATUS.OK, 3n, undefined, [["events", 4n]]),
    );
    await expect(acknowledged).resolves.toBe(true);
    expect(sender.ackedSequence).toBe(3n);
    await sender.close();
  });

  it("publishes frame sequences and resolves cumulative ACK waits independently", async () => {
    const socket = new FakeWebSocket();
    const connecting = connectQwpBrowserWebSocket({
      url: "ws://localhost:9000/write/v4",
      webSocketFactory: () => asQwpSocket(socket),
    });
    socket.open();
    const session = new QwpIngressSession(await connecting);

    await session.publishFrame(Uint8Array.of(1));
    expect(session.publishedFrameSequence).toBe(0n);
    await session.publishFrame(Uint8Array.of(2));
    expect(session.publishedFrameSequence).toBe(1n);
    expect(session.acknowledgedFrameSequence).toBe(-1n);

    const first = session.waitForAck(0n, 1_000);
    const second = session.waitForAck(1n, 1_000);
    socket.message(ingressResponse(QWP_STATUS.OK, 1n));
    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    expect(session.acknowledgedFrameSequence).toBe(1n);
    await expect(session.waitForAck(-1n)).resolves.toBe(true);
    await session.close();
  });

  it("rejects an ACK beyond the last frame in a fixed session", async () => {
    const socket = new FakeWebSocket();
    const connecting = connectQwpBrowserWebSocket({
      url: "ws://localhost:9000/write/v4",
      webSocketFactory: () => asQwpSocket(socket),
    });
    socket.open();
    const session = new QwpIngressSession(await connecting, {
      onError: () => undefined,
    });

    await session.publishFrame(Uint8Array.of(1));
    const acknowledged = session.waitForAck(0n, 1_000);
    socket.message(ingressResponse(QWP_STATUS.OK, 100n));

    await expect(acknowledged).rejects.toBeInstanceOf(QwpProtocolError);
    expect(session.acknowledgedFrameSequence).toBe(-1n);
    expect(socket.closeCalls).toContainEqual({
      code: 1002,
      reason: "invalid QWP response",
    });
    await session.close();
  });

  it("resolves false when an ACK watermark wait times out, without closing the session", async () => {
    vi.useFakeTimers();
    try {
      const socket = new FakeWebSocket();
      const connecting = connectQwpBrowserWebSocket({
        url: "ws://localhost:9000/write/v4",
        webSocketFactory: () => asQwpSocket(socket),
      });
      socket.open();
      const session = new QwpIngressSession(await connecting);
      await session.publishFrame(Uint8Array.of(1));
      const sequence = session.publishedFrameSequence;
      const waiting = session.waitForAck(sequence, 25);

      await vi.advanceTimersByTimeAsync(25);
      await expect(waiting).resolves.toBe(false);
      expect(session.acknowledgedFrameSequence).toBe(-1n);
      // An expired wait is the caller's verdict, not a session failure: it is
      // neither latched as lastError nor reported to onError or the logger.
      expect(session.metrics.lastError).toBeUndefined();
      expect(session.metrics.totalErrors).toBe(0);
      await expect(
        session.publishFrame(Uint8Array.of(2)),
      ).resolves.toBeUndefined();
      await session.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("restarts an ACK watermark wait's timeout whenever the watermark advances", async () => {
    vi.useFakeTimers();
    try {
      const socket = new FakeWebSocket();
      const connecting = connectQwpBrowserWebSocket({
        url: "ws://localhost:9000/write/v4",
        webSocketFactory: () => asQwpSocket(socket),
      });
      socket.open();
      const session = new QwpIngressSession(await connecting);
      for (let index = 1; index <= 4; index++) {
        await session.publishFrame(Uint8Array.of(index));
      }
      let outcome = "pending";
      const draining = session
        .waitForAck(2n, 100)
        .then(
          (acknowledged) =>
            (outcome = acknowledged ? "acknowledged" : "timed out"),
        );

      // The wait takes 240ms in all, but every ACK lands inside its 100ms
      // budget, so a backlog that keeps draining is never cut off.
      await vi.advanceTimersByTimeAsync(80);
      socket.message(ingressResponse(QWP_STATUS.OK, 0n));
      await vi.advanceTimersByTimeAsync(80);
      socket.message(ingressResponse(QWP_STATUS.OK, 1n));
      await vi.advanceTimersByTimeAsync(80);
      expect(outcome).toBe("pending");
      socket.message(ingressResponse(QWP_STATUS.OK, 2n));
      await draining;
      expect(outcome).toBe("acknowledged");

      // Without progress the same budget runs out.
      const stalled = session.waitForAck(3n, 100);
      await vi.advanceTimersByTimeAsync(100);
      await expect(stalled).resolves.toBe(false);
      expect(session.acknowledgedFrameSequence).toBe(2n);
      await session.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("defaults an ACK watermark wait's timeout to ackTimeoutMs", async () => {
    vi.useFakeTimers();
    try {
      const socket = new FakeWebSocket();
      const connecting = connectQwpBrowserWebSocket({
        url: "ws://localhost:9000/write/v4",
        webSocketFactory: () => asQwpSocket(socket),
      });
      socket.open();
      const session = new QwpIngressSession(await connecting, {
        ackTimeoutMs: 40,
      });
      await session.publishFrame(Uint8Array.of(1));
      let outcome: unknown = "pending";
      const waiting = session.waitForAck(0n).then((acknowledged) => {
        outcome = acknowledged;
      });

      await vi.advanceTimersByTimeAsync(39);
      expect(outcome).toBe("pending");
      await vi.advanceTimersByTimeAsync(1);
      await waiting;
      expect(outcome).toBe(false);
      await session.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("checks the ACK watermark without waiting for a zero or negative timeout", async () => {
    // As in the Java client's awaitAckedFsn(): the current state, at once.
    const socket = new FakeWebSocket();
    const connecting = connectQwpBrowserWebSocket({
      url: "ws://localhost:9000/write/v4",
      webSocketFactory: () => asQwpSocket(socket),
    });
    socket.open();
    const session = new QwpIngressSession(await connecting);
    await session.publishFrame(Uint8Array.of(1));

    await expect(session.waitForAck(0n, 0)).resolves.toBe(false);
    await expect(session.waitForAck(0n, -1)).resolves.toBe(false);
    socket.message(ingressResponse(QWP_STATUS.OK, 0n));
    await vi.waitFor(() => expect(session.acknowledgedFrameSequence).toBe(0n));
    await expect(session.waitForAck(0n, 0)).resolves.toBe(true);
    for (const timeoutMs of [Number.NaN, Infinity, -Infinity, 0x7fffffff + 1]) {
      await expect(session.waitForAck(0n, timeoutMs)).rejects.toThrow(
        RangeError,
      );
    }
    await session.close();
  });

  it("reports a rejection, not false, from a check that does not wait", async () => {
    const socket = new FakeWebSocket();
    const connecting = connectQwpBrowserWebSocket({
      url: "ws://localhost:9000/write/v4",
      webSocketFactory: () => asQwpSocket(socket),
    });
    socket.open();
    const session = new QwpIngressSession(await connecting, {
      onError: () => undefined,
    });
    await session.publishFrame(Uint8Array.of(1));
    socket.message(ingressResponse(QWP_STATUS.WRITE_ERROR, 0n, "write failed"));
    await vi.waitFor(() => expect(session.metrics.totalNacks).toBe(1));

    // Thrown synchronously once the session has failed, like any other call.
    expect(() => session.waitForAck(0n, 0)).toThrow("write failed");
    await session.close();
  });

  it("uses the durable watermark when durable ACKs are negotiated", async () => {
    const socket = new FakeWebSocket();
    socket.protocol = QWP_DURABLE_ACK_WEBSOCKET_PROTOCOL;
    const connecting = connectQwpBrowserIngress({
      url: "ws://localhost:9000/write/v4",
      requestDurableAck: true,
      webSocketFactory: () => asQwpSocket(socket),
      durableAckKeepaliveMs: 0,
    });
    openDurableAckBrowserSocket(socket);
    const session = await connecting;
    socket.onSend = () => {
      socket.message(
        ingressResponse(QWP_STATUS.OK, 0n, undefined, [["trades", 42n]]),
      );
    };

    await session.publishFrame(Uint8Array.of(1));
    const sequence = session.publishedFrameSequence;
    await vi.waitFor(() => expect(session.metrics.ackedSequence).toBe(0n));
    expect(session.acknowledgedFrameSequence).toBe(-1n);
    let settled = false;
    const waiting = session.waitForAck(sequence, 1_000).then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    socket.message(durableResponse([["trades", 42n]]));
    await waiting;
    expect(session.acknowledgedFrameSequence).toBe(0n);
    await session.close();
  });

  it("keeps the ordinary watermark when durable ACKs are negotiated but untracked", async () => {
    // The watermark used to switch on the handshake flag alone, while durable
    // targets are only tracked when the caller asked for them with
    // durableAckKeepaliveMs. A session negotiated durable -- here by a server
    // that selects the subprotocol without being asked -- then reported a
    // watermark nothing advances: waitForAck() timed out on frames
    // the server had already acknowledged, and close() failed with
    // "pending data may be lost" on a fully acknowledged sender.
    const socket = new FakeWebSocket();
    socket.protocol = QWP_DURABLE_ACK_WEBSOCKET_PROTOCOL;
    const connecting = connectQwpBrowserIngress({
      url: "ws://localhost:9000/write/v4",
      webSocketFactory: () => asQwpSocket(socket),
    });
    openDurableAckBrowserSocket(socket);
    const session = await connecting;
    expect(session.handshake.durableAckEnabled).toBe(true);
    socket.onSend = () => {
      socket.message(
        ingressResponse(QWP_STATUS.OK, 0n, undefined, [["trades", 42n]]),
      );
    };

    await session.publishFrame(Uint8Array.of(1));
    const sequence = session.publishedFrameSequence;
    await vi.waitFor(() => expect(session.metrics.ackedSequence).toBe(0n));
    // Nothing tracks durability here, so the cumulative OK is the watermark.
    expect(session.acknowledgedFrameSequence).toBe(0n);
    expect(
      (
        session as unknown as {
          durableFrameTargets: ReadonlyMap<bigint, unknown>;
        }
      ).durableFrameTargets.size,
    ).toBe(0);
    await expect(session.waitForAck(sequence, 1_000)).resolves.toBe(true);
    await session.close();
  });

  it("keeps the ordinary watermark on a session built on a raw durable-capable connection", async () => {
    // acknowledgedFrameSequence short-circuits on getIngressMetrics(), which
    // only the reconnecting connection implements, so the case above exercises
    // the connection's gate. A session constructed directly -- or connected
    // with reconnect:false -- reads the session's own gate instead, and the
    // two have to agree: negotiation alone must not select a watermark that
    // nothing advances.
    const socket = new FakeWebSocket();
    const connecting = connectQwpNodeWebSocket({
      url: "ws://localhost:9000/write/v4",
      webSocketFactory: (_url, options) => {
        // Reported by the server without being asked for.
        options.onUpgrade({
          "x-qwp-version": "1",
          "x-qwp-durable-ack": "enabled",
        });
        return asQwpSocket(socket);
      },
    });
    socket.open();
    const connection = await connecting;
    expect(connection.handshake.durableAckEnabled).toBe(true);
    expect(connection.getIngressMetrics).toBeUndefined();

    // No durableAckKeepaliveMs: the caller never asked for durable progress.
    const session = new QwpIngressSession(connection, {});
    socket.onSend = () => {
      socket.message(
        ingressResponse(QWP_STATUS.OK, 0n, undefined, [["trades", 42n]]),
      );
    };

    await session.publishFrame(Uint8Array.of(1));
    await vi.waitFor(() => expect(session.metrics.ackedSequence).toBe(0n));
    expect(session.acknowledgedFrameSequence).toBe(0n);
    expect(
      (
        session as unknown as {
          durableFrameTargets: ReadonlyMap<bigint, unknown>;
        }
      ).durableFrameTargets.size,
    ).toBe(0);
    await expect(session.waitForAck(0n, 1_000)).resolves.toBe(true);
    await session.close();
  });

  it("fails a fixed session and its ACK waiters after a publication-only NACK", async () => {
    const socket = new FakeWebSocket();
    const connecting = connectQwpBrowserWebSocket({
      url: "ws://localhost:9000/write/v4",
      webSocketFactory: () => asQwpSocket(socket),
    });
    socket.open();
    const session = new QwpIngressSession(await connecting);
    await session.publishFrame(Uint8Array.of(1));
    await session.publishFrame(Uint8Array.of(2));
    const acknowledged = session.waitForAck(1n, 1_000);
    socket.message(ingressResponse(QWP_STATUS.WRITE_ERROR, 0n, "write failed"));

    await expect(acknowledged).rejects.toMatchObject({
      name: "QwpIngressNackError",
      response: { sequence: 0n, errorMessage: "write failed" },
    } satisfies QwpIngressNackMatch);
    expect(() => session.publishFrame(Uint8Array.of(3))).toThrow(
      "write failed",
    );
    expect(socket.closeCalls).toContainEqual({
      code: 1002,
      reason: "QWP ingress pipeline rejected",
    });
    await session.close();
  });

  it("validates session timeouts before invoking its connection factory", async () => {
    let factoryCalls = 0;
    await expect(
      QwpIngressSession.connect(
        async () => {
          factoryCalls++;
          throw new Error("must not connect");
        },
        { ackTimeoutMs: Number.NaN },
      ),
    ).rejects.toThrow("ackTimeoutMs must be a positive finite number");
    expect(factoryCalls).toBe(0);
  });

  it("ignores browser durable keepalives without requesting negotiation", async () => {
    // As in the Java and Rust clients, the keepalive alone neither requests
    // durable ACKs nor conflicts with an explicit `false`. The server offers
    // the capability unasked, so a keepalive that still reached the session
    // would hold the watermark for durable progress and poll for it.
    vi.useFakeTimers();
    try {
      for (const requestDurableAck of [undefined, false]) {
        const socket = new FakeWebSocket();
        const offered: (string | string[] | undefined)[] = [];
        const connecting = connectQwpBrowserIngress({
          url: "ws://localhost:9000/write/v4",
          requestDurableAck,
          webSocketFactory: (_url, protocols) => {
            offered.push(protocols);
            return asQwpSocket(socket);
          },
          durableAckKeepaliveMs: 5,
        });
        openDurableAckBrowserSocket(socket);
        const session = await connecting;
        expect(offered.flat()).not.toContain(
          QWP_DURABLE_ACK_WEBSOCKET_PROTOCOL,
        );
        expect(session.handshake.durableAckEnabled).toBe(true);
        socket.onSend = () => {
          socket.message(
            ingressResponse(QWP_STATUS.OK, 0n, undefined, [["trades", 42n]]),
          );
        };

        await session.publishFrame(Uint8Array.of(1));
        await vi.waitFor(() => expect(session.metrics.ackedSequence).toBe(0n));
        // The ordinary OK is the watermark, and no poll frame follows it.
        expect(session.acknowledgedFrameSequence).toBe(0n);
        await vi.advanceTimersByTimeAsync(20);
        expect(socket.sent).toHaveLength(1);
        expect(session.metrics.pendingDurableTables).toBe(0);
        await session.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("still validates a browser durable keepalive it ignores", async () => {
    let factoryCalls = 0;
    await expect(
      connectQwpBrowserIngress({
        url: "ws://localhost:9000/write/v4",
        webSocketFactory: () => {
          factoryCalls++;
          return asQwpSocket(new FakeWebSocket());
        },
        durableAckKeepaliveMs: Number.NaN,
      }),
    ).rejects.toThrow(
      "durableAckKeepaliveMs must be a non-negative finite number",
    );
    expect(factoryCalls).toBe(0);
  });

  it("close aborts a send blocked by browser backpressure", async () => {
    vi.useFakeTimers();
    try {
      const socket = new FakeBackpressuredWebSocket();
      const connecting = connectQwpBrowserWebSocket({
        url: "ws://localhost:9000/write/v4",
        sendTimeoutMs: 60_000,
        webSocketFactory: () => asQwpSocket(socket),
      });
      socket.open();
      const session = new QwpIngressSession(await connecting);
      const sending = session
        .publishFrame(Uint8Array.of(1))
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(0);

      await expect(session.close()).resolves.toBeUndefined();
      await expect(sending).resolves.toBeInstanceOf(QwpSendClosedError);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects an oversized batch locally without consuming its sequence", async () => {
    const socket = new FakeWebSocket();
    const connecting = connectQwpBrowserWebSocket({
      url: "ws://localhost:9000/write/v4",
      webSocketFactory: () => asQwpSocket(socket),
    });
    socket.open();
    const session = new QwpIngressSession(await connecting, {
      maxBatchSizeBytes: 3,
    });
    expect(session.maxBatchSizeBytes).toBe(3);

    await expect(
      session.publishFrame(Uint8Array.of(1, 2, 3, 4)),
    ).rejects.toEqual(
      expect.objectContaining({
        name: "QwpBatchTooLargeError",
        batchSizeBytes: 4,
        maxBatchSizeBytes: 3,
      } satisfies Partial<QwpBatchTooLargeError>),
    );
    expect(socket.sent).toHaveLength(0);

    socket.onSend = () => {
      socket.message(ingressResponse(QWP_STATUS.OK, 0n));
    };
    await expect(publishAndWait(session, Uint8Array.of(1, 2, 3))).resolves.toBe(
      0n,
    );
    await session.close();
  });

  it("splits a table over the row cap instead of failing the whole batch", async () => {
    // QWP_MAX_ROWS_PER_TABLE is enforced inside encodeQwpIngressFrame(), which
    // planIngressFrames() calls before its size test and its bisection -- so
    // the throw escaped the planner entirely. The batch could then be neither
    // split nor, because close() only discards staging for
    // QwpBatchTooLargeError, abandoned: flush() and close() raised the same
    // plain Error for the rest of the sender's life.
    const socket = new FakeWebSocket();
    const connecting = connectQwpBrowserWebSocket({
      url: "ws://localhost:9000/write/v4",
      webSocketFactory: () => asQwpSocket(socket),
    });
    socket.open();
    const rows = longTable(
      "events",
      Array.from({ length: QWP_MAX_ROWS_PER_TABLE + 1 }, (_, index) =>
        BigInt(index),
      ),
    );
    const session = new QwpIngressSession(await connecting, {
      // Far above either half, so only the row cap can force the split.
      maxBatchSizeBytes: 64 * 1024 * 1024,
    });
    socket.onSend = () => {
      const sequence = BigInt(socket.sent.length - 1);
      socket.message(
        ingressResponse(QWP_STATUS.OK, sequence, undefined, [
          ["events", sequence + 1n],
        ]),
      );
    };

    await session.publishTables([rows], { gorilla: false });
    expect(session.publishedFrameSequence).toBe(1n);
    await session.waitForAck(1n);

    const rowCounts = socket.sent.map(firstIngressTableRowCount);
    expect(socket.sent).toHaveLength(2);
    expect(rowCounts.every((count) => count <= QWP_MAX_ROWS_PER_TABLE)).toBe(
      true,
    );
    expect(rowCounts.reduce((total, count) => total + count, 0)).toBe(
      QWP_MAX_ROWS_PER_TABLE + 1,
    );
    await session.close();
  }, 60_000);

  it("splits a table over the row cap with no negotiated byte cap", async () => {
    // An unknown byte cap is a supported state -- an offline store-and-forward
    // start, or a server that does not answer the browser handshake -- and
    // every send path used to skip the planner entirely for it, taking the row
    // cap with it. The batch could then be neither split nor abandoned, so
    // flush() and close() raised the same plain Error for the rest of the
    // sender's life.
    const socket = new FakeWebSocket();
    const connecting = connectQwpBrowserWebSocket({
      url: "ws://localhost:9000/write/v4",
      webSocketFactory: () => asQwpSocket(socket),
    });
    socket.open();
    const rows = longTable(
      "events",
      Array.from({ length: QWP_MAX_ROWS_PER_TABLE + 1 }, (_, index) =>
        BigInt(index),
      ),
    );
    // No maxBatchSizeBytes at all, and the handshake advertises none.
    const session = new QwpIngressSession(await connecting, {});
    expect(session.maxBatchSizeBytes).toBeUndefined();
    socket.onSend = () => {
      const sequence = BigInt(socket.sent.length - 1);
      socket.message(
        ingressResponse(QWP_STATUS.OK, sequence, undefined, [
          ["events", sequence + 1n],
        ]),
      );
    };

    await session.publishTables([rows], { gorilla: false });
    expect(session.publishedFrameSequence).toBe(1n);
    await session.waitForAck(1n);

    const rowCounts = socket.sent.map(firstIngressTableRowCount);
    expect(socket.sent).toHaveLength(2);
    expect(rowCounts.every((count) => count <= QWP_MAX_ROWS_PER_TABLE)).toBe(
      true,
    );
    expect(rowCounts.reduce((total, count) => total + count, 0)).toBe(
      QWP_MAX_ROWS_PER_TABLE + 1,
    );
    await session.close();
  }, 60_000);

  it("splits a logical batch over the physical table-count cap", async () => {
    const socket = new FakeWebSocket();
    const connecting = connectQwpBrowserWebSocket({
      url: "ws://localhost:9000/write/v4",
      webSocketFactory: () => asQwpSocket(socket),
    });
    socket.open();
    const tables = Array.from(
      { length: QWP_MAX_TABLES_PER_FRAME + 1 },
      (_, index) => {
        const table = new QwpTableBuffer(`t${index}`);
        table
          .getOrCreateColumn("value", QWP_COLUMN_TYPE.LONG)!
          .values.push(BigInt(index));
        table.nextRow();
        return table;
      },
    );
    const session = new QwpIngressSession(await connecting, {
      // Keep byte size out of this test so only the table-count cap splits it.
      maxBatchSizeBytes: 64 * 1024 * 1024,
    });
    socket.onSend = () => {
      const sequence = BigInt(socket.sent.length - 1);
      socket.message(ingressResponse(QWP_STATUS.OK, sequence));
    };

    await session.publishTables(tables, { gorilla: false });
    expect(session.publishedFrameSequence).toBe(1n);
    await session.waitForAck(1n);
    expect(
      socket.sent.map((frame) => decodeQwpFrame(frame).tableCount),
    ).toEqual([32_768, 32_768]);
    await session.close();
  }, 60_000);

  it("splits an oversized ingress flush at row boundaries under the negotiated cap", async () => {
    const socket = new FakeWebSocket();
    const connecting = connectQwpBrowserWebSocket({
      url: "ws://localhost:9000/write/v4",
      webSocketFactory: () => asQwpSocket(socket),
    });
    socket.open();
    const rows = longTable("events", [10n, 20n, 30n, 40n]);
    const cap = encodeQwpIngressFrame([rows.sliceRows(0, 1)], {
      gorilla: false,
    }).byteLength;
    const session = new QwpIngressSession(await connecting, {
      maxBatchSizeBytes: cap,
    });
    socket.onSend = () => {
      const sequence = BigInt(socket.sent.length - 1);
      socket.message(
        ingressResponse(QWP_STATUS.OK, sequence, undefined, [
          ["events", sequence + 1n],
        ]),
      );
    };

    await session.publishTables([rows], { gorilla: false });
    expect(session.publishedFrameSequence).toBe(3n);
    await session.waitForAck(3n);
    expect(socket.sent).toHaveLength(4);
    expect(socket.sent.every((frame) => frame.byteLength <= cap)).toBe(true);
    expect(socket.sent.map(firstIngressTableRowCount)).toEqual([1, 1, 1, 1]);
    expect(
      socket.sent.map(
        (frame) => decodeQwpFrame(frame).flags & QWP_FLAG_DEFER_COMMIT,
      ),
    ).toEqual([
      QWP_FLAG_DEFER_COMMIT,
      QWP_FLAG_DEFER_COMMIT,
      QWP_FLAG_DEFER_COMMIT,
      0,
    ]);

    await session.publishTables([longTable("events", [50n, 60n])], {
      gorilla: false,
      deferCommit: true,
    });
    expect(
      socket.sent
        .slice(4)
        .map((frame) => decodeQwpFrame(frame).flags & QWP_FLAG_DEFER_COMMIT),
    ).toEqual([QWP_FLAG_DEFER_COMMIT, QWP_FLAG_DEFER_COMMIT]);
    await session.close();
  });

  it("sizes oversized split candidates without allocating their full wire image", async () => {
    const socket = new FakeWebSocket();
    const connecting = connectQwpBrowserWebSocket({
      url: "ws://localhost:9000/write/v4",
      webSocketFactory: () => asQwpSocket(socket),
    });
    socket.open();
    const rows = new QwpTableBuffer("events");
    const payload = new Uint8Array(512);
    for (let index = 0; index < 16; index++) {
      rows
        .getOrCreateColumn("payload", QWP_COLUMN_TYPE.BINARY)!
        .values.push(payload);
      rows.nextRow();
    }
    const cap = encodeQwpIngressFrame([rows.sliceRows(0, 1)], {
      gorilla: false,
    }).byteLength;
    const session = new QwpIngressSession(await connecting, {
      maxBatchSizeBytes: cap,
    });
    socket.onSend = () => {
      socket.message(
        ingressResponse(QWP_STATUS.OK, BigInt(socket.sent.length - 1)),
      );
    };

    const writerLengths: number[] = [];
    const original = QwpByteWriter.prototype.toUint8Array;
    const spy = vi
      .spyOn(QwpByteWriter.prototype, "toUint8Array")
      .mockImplementation(function (this: QwpByteWriter) {
        writerLengths.push(this.length);
        return original.call(this);
      });
    try {
      await session.publishTables([rows], { gorilla: false });
    } finally {
      spy.mockRestore();
    }

    expect(socket.sent).toHaveLength(16);
    expect(Math.max(...writerLengths)).toBeLessThanOrEqual(cap);
    expect(socket.sent.every((frame) => frame.byteLength <= cap)).toBe(true);
    await session.close();
  });

  it("advances automatic symbol deltas across split ingress frames", async () => {
    const socket = new FakeWebSocket();
    const connecting = connectQwpBrowserWebSocket({
      url: "ws://localhost:9000/write/v4",
      webSocketFactory: () => asQwpSocket(socket),
    });
    socket.open();
    const symbols = ["symbol-0000", "symbol-1111", "symbol-2222"];
    const rows = symbolTable("trades", symbols);
    const sizingDictionary = new QwpSymbolDictionary();
    const cap = encodeQwpIngressFrame([rows.sliceRows(0, 1)], {
      dictionary: sizingDictionary,
      confirmedMaxSymbolId: -1,
    }).byteLength;
    const session = new QwpIngressSession(await connecting, {
      maxBatchSizeBytes: cap,
    });
    socket.onSend = () => {
      const sequence = BigInt(socket.sent.length - 1);
      socket.message(
        ingressResponse(QWP_STATUS.OK, sequence, undefined, [
          ["trades", sequence + 1n],
        ]),
      );
    };

    await session.publishTablesDelta([rows]);
    expect(socket.sent).toHaveLength(3);
    expect(socket.sent.every((frame) => frame.byteLength <= cap)).toBe(true);
    expect(
      socket.sent.map(
        (frame) =>
          decodeQwpFrame(frame).flags & QWP_FLAG_DELTA_SYMBOL_DICTIONARY,
      ),
    ).toEqual([
      QWP_FLAG_DELTA_SYMBOL_DICTIONARY,
      QWP_FLAG_DELTA_SYMBOL_DICTIONARY,
      QWP_FLAG_DELTA_SYMBOL_DICTIONARY,
    ]);
    expect(
      socket.sent.map((frame) => decodeQwpIngressSymbolDictionaryDelta(frame)),
    ).toEqual([
      { startId: 0, entries: [symbols[0]] },
      { startId: 1, entries: [symbols[1]] },
      { startId: 2, entries: [symbols[2]] },
    ]);

    await expect(
      session.publishTablesDelta([symbolTable("trades", ["x".repeat(cap)])]),
    ).rejects.toBeInstanceOf(QwpBatchTooLargeError);
    expect(socket.sent).toHaveLength(3);

    await session.publishTablesDelta([symbolTable("trades", [symbols[0]])]);
    expect(decodeQwpIngressSymbolDictionaryDelta(socket.sent[3])).toEqual({
      startId: 3,
      entries: [],
    });
    await session.publishTablesDelta([symbolTable("trades", ["symbol-3333"])]);
    expect(decodeQwpIngressSymbolDictionaryDelta(socket.sent[4])).toEqual({
      startId: 3,
      entries: ["symbol-3333"],
    });
    await session.close();
  });

  it("retains symbol IDs published before a later split frame fails", async () => {
    const incoming = new QwpAsyncQueue<Uint8Array>();
    let resolveClosed!: (info: QwpConnectionCloseInfo) => void;
    const closed = new Promise<QwpConnectionCloseInfo>((resolve) => {
      resolveClosed = resolve;
    });
    const sent: Uint8Array[] = [];
    let failSecondSend = true;
    const connection: QwpBinaryConnection = {
      messages: incoming,
      handshake: { qwpVersion: 1 },
      closed,
      send: (payload) => {
        sent.push(payload.slice());
        if (failSecondSend && sent.length === 2) {
          return Promise.reject(new Error("second split send failed"));
        }
        return Promise.resolve();
      },
      close: async (code = 1000, reason = "") => {
        incoming.end();
        resolveClosed({ code, reason, wasClean: code === 1000 });
      },
    };
    const symbols = ["symbol-0000", "symbol-1111", "symbol-2222"];
    const rows = symbolTable("trades", symbols);
    const sizingDictionary = new QwpSymbolDictionary();
    const cap = encodeQwpIngressFrame([rows.sliceRows(0, 1)], {
      dictionary: sizingDictionary,
      confirmedMaxSymbolId: -1,
    }).byteLength;
    const session = new QwpIngressSession(connection, {
      maxBatchSizeBytes: cap,
    });

    await expect(session.publishTablesDelta([rows])).rejects.toThrow(
      "second split send failed",
    );
    expect(sent).toHaveLength(2);
    expect(decodeQwpIngressSymbolDictionaryDelta(sent[0])).toEqual({
      startId: 0,
      entries: [symbols[0]],
    });

    failSecondSend = false;
    await expect(session.publishTablesDelta([rows])).resolves.toBeUndefined();
    expect(sent.length).toBeGreaterThan(2);
    await session.close();
  });

  it("serializes concurrent automatic symbol-delta planning", async () => {
    const socket = new FakeWebSocket();
    const connecting = connectQwpBrowserWebSocket({
      url: "ws://localhost:9000/write/v4",
      webSocketFactory: () => asQwpSocket(socket),
    });
    socket.open();
    const session = new QwpIngressSession(await connecting);
    socket.onSend = () => {
      socket.message(
        ingressResponse(QWP_STATUS.OK, BigInt(socket.sent.length - 1)),
      );
    };

    const first = session.publishTablesDelta([symbolTable("trades", ["A"])]);
    const second = session.publishTablesDelta([symbolTable("trades", ["B"])]);
    await expect(Promise.all([first, second])).resolves.toHaveLength(2);
    expect(
      socket.sent.map((frame) => decodeQwpIngressSymbolDictionaryDelta(frame)),
    ).toEqual([
      { startId: 0, entries: ["A"] },
      { startId: 1, entries: ["B"] },
    ]);
    await session.waitForAck(session.publishedFrameSequence);
    await session.close();
  });

  it("rejects an unsplittable ingress row before consuming a sequence", async () => {
    const socket = new FakeWebSocket();
    const connecting = connectQwpBrowserWebSocket({
      url: "ws://localhost:9000/write/v4",
      webSocketFactory: () => asQwpSocket(socket),
    });
    socket.open();
    const small = longTable("events", [1n]);
    const cap = encodeQwpIngressFrame([small]).byteLength;
    const session = new QwpIngressSession(await connecting, {
      maxBatchSizeBytes: cap,
    });
    const oversized = new QwpTableBuffer("events");
    oversized
      .getOrCreateColumn("payload", QWP_COLUMN_TYPE.VARCHAR)!
      .values.push("x".repeat(cap));
    oversized.nextRow();

    await expect(session.publishTables([oversized])).rejects.toMatchObject({
      name: "QwpBatchTooLargeError",
      maxBatchSizeBytes: cap,
    } satisfies Partial<QwpBatchTooLargeError>);
    expect(socket.sent).toHaveLength(0);

    socket.onSend = () => {
      socket.message(ingressResponse(QWP_STATUS.OK, 0n));
    };
    await session.publishTables([small]);
    expect(session.publishedFrameSequence).toBe(0n);
    await expect(session.waitForAck(0n)).resolves.toBe(true);
    await session.close();
  });

  it("preserves publication order and covers frames acknowledged during their send", async () => {
    const socket = new FakeWebSocket();
    const connecting = connectQwpBrowserWebSocket({
      url: "ws://localhost:9000/write/v4",
      webSocketFactory: () => asQwpSocket(socket),
    });
    socket.open();
    const connection = await connecting;
    const session = new QwpIngressSession(connection);
    let sequence = 0n;
    socket.onSend = () => {
      socket.message(ingressResponse(QWP_STATUS.OK, sequence++));
    };

    // The server answers inside send(), before any wait can be registered.
    await Promise.all([
      session.publishFrame(Uint8Array.of(1)),
      session.publishFrame(Uint8Array.of(2)),
    ]);
    expect(session.publishedFrameSequence).toBe(1n);
    await expect(session.waitForAck(0n)).resolves.toBe(true);
    await expect(session.waitForAck(1n)).resolves.toBe(true);
    expect(socket.sent).toEqual([Uint8Array.of(1), Uint8Array.of(2)]);
    await session.close();
  });

  it("serializes an async progress observer instead of re-entering it", async () => {
    // QwpNotificationDispatcher waits for an `async` handler's promise before
    // it dispatches the next notification, so a slow observer applies
    // backpressure to its inbox. Both of this session's inboxes queued thunks
    // that discarded that promise, so the dispatcher saw every notification
    // finish synchronously and re-entered the observer once per drain turn.
    // Concurrent copies then accumulated without bound while
    // `droppedProgressNotifications` stayed at zero -- the counter QWP.md
    // tells operators to read as "an observer is not keeping up".
    const socket = new FakeWebSocket();
    const connecting = connectQwpBrowserWebSocket({
      url: "ws://localhost:9000/write/v4",
      webSocketFactory: () => asQwpSocket(socket),
    });
    socket.open();
    let live = 0;
    let peak = 0;
    let entered = 0;
    let release: (() => void) | undefined;
    const session = new QwpIngressSession(await connecting, {
      durableAckKeepaliveMs: 0,
      onProgress: async () => {
        entered++;
        live++;
        peak = Math.max(peak, live);
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        live--;
      },
    });

    for (let frame = 0; frame < 8; frame++) {
      await session.publishFrame(Uint8Array.of(frame));
    }
    // Give the inbox far more drain turns than it has notifications; an
    // unserialized observer re-enters on each one.
    for (let turn = 0; turn < 16; turn++) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }

    expect(entered).toBe(1);
    expect(peak).toBe(1);
    release?.();
    await session.close();
  });

  it("reports immutable ingress metrics, progress, and protected error callbacks", async () => {
    const socket = new FakeWebSocket();
    const connecting = connectQwpBrowserWebSocket({
      url: "ws://localhost:9000/write/v4",
      webSocketFactory: () => asQwpSocket(socket),
    });
    socket.open();
    const progress: string[] = [];
    const errors: { terminal: boolean; message: string }[] = [];
    const senderErrors: QwpSenderError[] = [];
    const session = new QwpIngressSession(await connecting, {
      durableAckKeepaliveMs: 0,
      onProgress: (event) => progress.push(event.kind),
      onError: (event) => {
        errors.push({
          terminal: event.terminal,
          message: event.error.message,
        });
        throw new Error("observer failure must be contained");
      },
      onSenderError: (error) => senderErrors.push(error),
    });
    socket.onSend = () => {
      const sequence = BigInt(socket.sent.length - 1);
      socket.message(
        sequence === 0n
          ? ingressResponse(QWP_STATUS.OK, sequence, undefined, [
              ["events", 7n],
            ])
          : ingressResponse(QWP_STATUS.WRITE_ERROR, sequence, "write failed"),
      );
    };

    await expect(publishAndWait(session, Uint8Array.of(1))).resolves.toBe(0n);
    socket.message(durableResponse([["events", 7n]]));
    await vi.waitFor(() =>
      expect(progress).toContain(
        QWP_INGRESS_PROGRESS_KIND.DURABLE_ACKNOWLEDGED,
      ),
    );
    await expect(
      publishAndWait(session, Uint8Array.of(2)),
    ).rejects.toMatchObject({
      name: "QwpIngressNackError",
    });

    await vi.waitFor(() => expect(progress).toHaveLength(4));
    await vi.waitFor(() => expect(errors).toHaveLength(1));
    await vi.waitFor(() => expect(senderErrors).toHaveLength(1));
    expect(progress).toEqual([
      QWP_INGRESS_PROGRESS_KIND.PUBLISHED,
      QWP_INGRESS_PROGRESS_KIND.ACKNOWLEDGED,
      QWP_INGRESS_PROGRESS_KIND.DURABLE_ACKNOWLEDGED,
      QWP_INGRESS_PROGRESS_KIND.PUBLISHED,
    ]);
    expect(errors).toEqual([{ terminal: true, message: "write failed" }]);
    expect(senderErrors[0]).toMatchObject({
      category: QWP_SENDER_ERROR_CATEGORY.WRITE_ERROR,
      appliedPolicy: QWP_SENDER_ERROR_POLICY.TERMINAL,
      serverStatusByte: QWP_STATUS.WRITE_ERROR,
      serverMessage: "write failed",
      messageSequence: 1n,
      fromFsn: 1n,
      toFsn: 1n,
    });
    expect(session.metrics).toMatchObject({
      publishedSequence: 1n,
      ackedSequence: 0n,
      pendingDurableTables: 0,
      totalFramesPublished: 2,
      totalBytesPublished: 2,
      totalFramesSent: 2,
      totalBytesSent: 2,
      totalFramesReplayed: 0,
      totalAcks: 1,
      totalNacks: 1,
      totalDurableAcks: 1,
      totalErrors: 1,
      lastError: expect.objectContaining({ name: "QwpIngressNackError" }),
    });
    expect(Object.isFrozen(session.metrics)).toBe(true);
    expect(() => session.publishFrame(Uint8Array.of(3))).toThrow(
      "write failed",
    );
    expect(socket.closeCalls).toContainEqual({
      code: 1002,
      reason: "QWP ingress pipeline rejected",
    });
    await session.close();
  });

  it("resolves every covered waiter from a cumulative ACK", async () => {
    const socket = new FakeWebSocket();
    const connecting = connectQwpBrowserWebSocket({
      url: "ws://localhost:9000/write/v4",
      webSocketFactory: () => asQwpSocket(socket),
    });
    socket.open();
    const session = new QwpIngressSession(await connecting);

    await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        session.publishFrame(Uint8Array.of(index)),
      ),
    );
    const waits = Array.from({ length: 8 }, (_, index) =>
      session.waitForAck(BigInt(index)),
    );
    socket.message(ingressResponse(QWP_STATUS.OK, 7n));
    await expect(Promise.all(waits)).resolves.toHaveLength(8);
    expect(session.acknowledgedFrameSequence).toBe(7n);
    await session.close();
  });

  it("pings an idle durable session until its table targets are covered", async () => {
    vi.useFakeTimers();
    try {
      const socket = new FakePingWebSocket();
      socket.protocol = QWP_DURABLE_ACK_WEBSOCKET_PROTOCOL;
      const connecting = connectQwpBrowserWebSocket({
        url: "ws://localhost:9000/write/v4",
        requestDurableAck: true,
        webSocketFactory: () => asQwpSocket(socket),
      });
      openDurableAckBrowserSocket(socket);
      const session = new QwpIngressSession(await connecting, {
        ackTimeoutMs: 100,
        durableAckKeepaliveMs: 25,
      });
      socket.onSend = () => {
        socket.message(
          ingressResponse(QWP_STATUS.OK, 0n, undefined, [["trades", 42n]]),
        );
      };
      socket.onPing = () => {
        socket.message(
          durableResponse([["trades", socket.pingCalls === 1 ? 41n : 42n]]),
        );
      };

      await session.publishFrame(Uint8Array.of(1));
      // With durable tracking the watermark advances only after durability.
      const durable = session.waitForAck(session.publishedFrameSequence);
      await vi.advanceTimersByTimeAsync(25);
      expect(socket.pingCalls).toBe(1);
      await vi.advanceTimersByTimeAsync(25);
      await expect(durable).resolves.toBe(true);
      expect(socket.pingCalls).toBe(2);

      await vi.advanceTimersByTimeAsync(100);
      expect(socket.pingCalls).toBe(2);
      await session.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not poll when durable ACK was not negotiated", async () => {
    vi.useFakeTimers();
    try {
      const socket = new FakeWebSocket();
      const connecting = connectQwpBrowserWebSocket({
        url: "ws://localhost:9000/write/v4",
        webSocketFactory: () => asQwpSocket(socket),
      });
      socket.open();
      const session = new QwpIngressSession(await connecting, {
        durableAckKeepaliveMs: 5,
      });
      socket.onSend = () => {
        socket.message(
          ingressResponse(QWP_STATUS.OK, 0n, undefined, [["trades", 42n]]),
        );
      };

      await expect(publishAndWait(session, Uint8Array.of(1))).resolves.toBe(0n);
      await vi.advanceTimersByTimeAsync(20);
      expect(socket.sent).toHaveLength(1);
      expect(session.metrics.pendingDurableTables).toBe(0);
      // Nothing tracks durability, so the ordinary OK is the watermark.
      expect(session.acknowledgedFrameSequence).toBe(0n);
      await expect(session.pollDurableAck()).rejects.toThrow(
        "durable ACK was not negotiated",
      );
      expect(socket.sent).toHaveLength(1);
      await session.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("observes the first-message promise while nothing is iterating it", async () => {
    // With ingressNegotiationTimeoutMs: 0 the Promise.race that would have
    // subscribed to iterator.next() is never built, and nothing else does
    // until the returned connection's messages are first iterated -- role and
    // zone checks, replay, then installing the pump all sit in between. A
    // transport error in that window rejected an unobserved promise, which is
    // an unhandled rejection in the browser and a process exit under Node's
    // default.
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const socket = new FakeWebSocket();
      const factory = createQwpBrowserConnectionFactory({
        url: "ws://localhost:9000/write/v4",
        ingressNegotiationTimeoutMs: 0,
        webSocketFactory: () => asQwpSocket(socket),
      });
      const connecting = factory();
      socket.open();
      const connection = await connecting;
      expect(connection.handshake.qwpVersion).toBe(1);
      // Nobody is iterating connection.messages yet.
      socket.error();
      for (let turn = 0; turn < 20; turn++) await new Promise(setImmediate);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("polls durable progress with table-less QWP frames in browsers", async () => {
    vi.useFakeTimers();
    try {
      const socket = new FakeWebSocket();
      socket.protocol = QWP_DURABLE_ACK_WEBSOCKET_PROTOCOL;
      const connecting = connectQwpBrowserIngress({
        url: "ws://localhost:9000/write/v4",
        requestDurableAck: true,
        ingressNegotiationTimeoutMs: 1_000,
        webSocketFactory: () => asQwpSocket(socket),
        ackTimeoutMs: 100,
        durableAckKeepaliveMs: 25,
      });
      openDurableAckBrowserSocket(socket);
      const session = await connecting;
      socket.onSend = () => {
        if (socket.sent.length === 1) {
          socket.message(
            ingressResponse(QWP_STATUS.OK, 0n, undefined, [["trades", 42n]]),
          );
          return;
        }
        socket.message(durableResponse([["trades", 42n]]));
        socket.message(ingressResponse(QWP_STATUS.OK, 1n));
      };

      await session.publishFrame(Uint8Array.of(1));
      const durable = session.waitForAck(session.publishedFrameSequence);
      await vi.advanceTimersByTimeAsync(25);
      await expect(durable).resolves.toBe(true);
      expect(socket.sent).toHaveLength(2);
      expect(socket.sent[1]).toEqual(encodeQwpDurableAckPollFrame());

      await vi.advanceTimersByTimeAsync(100);
      expect(socket.sent).toHaveLength(2);
      await session.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("polls browser durability behind a deferred frame without failing the session", async () => {
    vi.useFakeTimers();
    try {
      const socket = new FakeWebSocket();
      socket.protocol = QWP_DURABLE_ACK_WEBSOCKET_PROTOCOL;
      const connecting = connectQwpBrowserIngress({
        url: "ws://localhost:9000/write/v4",
        requestDurableAck: true,
        ingressNegotiationTimeoutMs: 1_000,
        webSocketFactory: () => asQwpSocket(socket),
        ackTimeoutMs: 20,
        durableAckKeepaliveMs: 5,
      });
      openDurableAckBrowserSocket(socket);
      const session = await connecting;
      socket.onSend = () => {
        if (socket.sent.length === 1) {
          socket.message(
            ingressResponse(QWP_STATUS.OK, 0n, undefined, [["trades", 42n]]),
          );
        } else if (socket.sent.length === 3) {
          // The tandem server reports durable progress for the poll but does
          // not cumulatively OK it while sequence 1 remains deferred.
          socket.message(durableResponse([["trades", 42n]]));
        } else if (socket.sent.length === 4) {
          socket.message(
            ingressResponse(QWP_STATUS.OK, 3n, undefined, [["trades", 43n]]),
          );
        }
      };

      await session.publishFrame(
        encodeQwpIngressFrame([longTable("trades", [1n])]),
      );
      const durable = session.waitForAck(0n);
      await session.publishFrame(
        encodeQwpIngressFrame([longTable("trades", [2n])], {
          deferCommit: true,
        }),
      );

      await vi.advanceTimersByTimeAsync(5);
      await expect(durable).resolves.toBe(true);
      expect(socket.sent[2]).toEqual(encodeQwpDurableAckPollFrame());

      // The poll stays unacknowledged behind the open transaction, which is
      // not a failure.
      await vi.advanceTimersByTimeAsync(40);
      expect(session.metrics.lastError).toBeUndefined();
      expect(session.metrics.ackedSequence).toBe(0n);

      await session.publishFrame(encodeQwpIngressFrame([]));
      await vi.waitFor(() => expect(session.metrics.ackedSequence).toBe(3n));
      const committed = session.waitForAck(3n);
      socket.message(durableResponse([["trades", 43n]]));
      await expect(committed).resolves.toBe(true);
      expect(session.metrics.lastError).toBeUndefined();
      await session.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("still terminates a browser session when a durable poll is NACKed", async () => {
    const socket = new FakeWebSocket();
    socket.protocol = QWP_DURABLE_ACK_WEBSOCKET_PROTOCOL;
    const connecting = connectQwpBrowserIngress({
      url: "ws://localhost:9000/write/v4",
      requestDurableAck: true,
      ingressNegotiationTimeoutMs: 1_000,
      webSocketFactory: () => asQwpSocket(socket),
      onError: () => undefined,
      onSenderError: () => undefined,
    });
    openDurableAckBrowserSocket(socket);
    const session = await connecting;
    socket.onSend = () => {
      socket.message(
        ingressResponse(QWP_STATUS.PARSE_ERROR, 0n, "invalid durable poll"),
      );
    };

    await expect(session.pollDurableAck()).resolves.toBeUndefined();
    await vi.waitFor(() => {
      expect(() => session.publishFrame(Uint8Array.of(1))).toThrow(
        "invalid durable poll",
      );
    });
    await session.close();
  });

  it("fails every pending ACK wait and closes a fixed session after a NACK", async () => {
    const socket = new FakeWebSocket();
    const connecting = connectQwpBrowserWebSocket({
      url: "ws://localhost:9000/write/v4",
      webSocketFactory: () => asQwpSocket(socket),
    });
    socket.open();
    const session = new QwpIngressSession(await connecting);
    let sent = 0;
    socket.onSend = () => {
      sent++;
      if (sent === 2) {
        socket.message(
          ingressResponse(QWP_STATUS.WRITE_ERROR, 0n, "write failed"),
        );
      }
    };

    const first = publishAndWait(session, Uint8Array.of(1));
    const second = publishAndWait(session, Uint8Array.of(2));
    await expect(first).rejects.toMatchObject({
      name: "QwpIngressNackError",
      response: { sequence: 0n, errorMessage: "write failed" },
    } satisfies QwpIngressNackMatch);
    await expect(second).rejects.toMatchObject({
      name: "QwpIngressNackError",
      response: { sequence: 0n, errorMessage: "write failed" },
    } satisfies QwpIngressNackMatch);
    expect(socket.sent).toEqual([Uint8Array.of(1), Uint8Array.of(2)]);
    expect(() => session.publishFrame(Uint8Array.of(3))).toThrow(
      "write failed",
    );
    expect(socket.closeCalls).toContainEqual({
      code: 1002,
      reason: "QWP ingress pipeline rejected",
    });
    await session.close();
  });

  it("fails a direct delta session after a dictionary gap", async () => {
    const socket = new FakeWebSocket();
    const connecting = connectQwpBrowserWebSocket({
      url: "ws://localhost:9000/write/v4",
      webSocketFactory: () => asQwpSocket(socket),
    });
    socket.open();
    const session = new QwpIngressSession(await connecting);
    socket.onSend = () => {
      socket.message(
        ingressResponse(QWP_STATUS.DICTIONARY_GAP, 0n, "missing prefix"),
      );
    };
    const table = new QwpTableBuffer("trades");
    table
      .getOrCreateColumn("symbol", QWP_COLUMN_TYPE.SYMBOL)!
      .values.push("ETH-USD");
    table.nextRow();

    await session.publishTablesDelta([table]);
    await expect(waitForPublished(session)).rejects.toMatchObject({
      name: "QwpIngressNackError",
      response: { status: QWP_STATUS.DICTIONARY_GAP },
    });
    expect(() => session.publishFrame(Uint8Array.of(2))).toThrow(
      /missing prefix/,
    );
    expect(socket.closeCalls).toContainEqual({
      code: 1002,
      reason: "QWP symbol dictionary gap",
    });
    await session.close();
  });
});
