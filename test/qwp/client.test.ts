import { describe, expect, it, vi } from "vitest";
import { connectQwpBrowserClient } from "../../packages/browser-client/src";
import {
  encodeQwpFrame,
  encodeQwpQueryRequest,
  QWP_EGRESS_CAPABILITY,
  QWP_EGRESS_MAX_VERSION,
  QWP_EGRESS_MESSAGE,
  QWP_QUERY_FLAG_SERVICE_ACCOUNT,
  QWP_SERVER_ROLE,
  QWP_STATUS,
  QwpByteWriter,
  QwpClient,
  QwpClientClosedError,
  QwpConnectionCloseInfo,
  QwpEgressSession,
  QwpEgressSessionClosedError,
  QwpHandshakeMetadata,
  type QwpIngressMetrics,
  QwpPoolAcquireTimeoutError,
  type QwpPoolSlotReservation,
  QwpSender,
  QwpSenderCloseTimeoutError,
  designatedTimestamp,
  long,
  symbol as qwpSymbol,
  writeQwpVarint,
} from "../../packages/client-core/src/qwp";
// Internal: neither package root exports the sender factory.
import { createQwpSender } from "../../packages/client-core/src/_qwp/sender";
// Internal: neither package root exports these.
import {
  connectQwpEgressSession,
  createQwpEgressSession,
  type QwpEgressSessionOptions,
} from "../../packages/client-core/src/_qwp/egress-session";
import type { QwpBinaryConnection } from "../../packages/client-core/src/_qwp/_internal/binary-connection";
import { QwpIngressSession } from "../../packages/client-core/src/_qwp/ingress-session";
import { QwpAsyncQueue } from "../../packages/client-core/src/_qwp/_internal/async-queue";
import type { QwpSenderSession } from "../../packages/client-core/src/_qwp/_internal/sender-session";

function writeString(writer: QwpByteWriter, value: string): void {
  const encoded = new TextEncoder().encode(value);
  writer.writeUint16(encoded.length).writeBytes(encoded);
}

function serverInfo(
  nodeId: string,
  options: {
    readonly role?: number;
    readonly clusterId?: string;
    readonly zoneId?: string;
    readonly capabilities?: number;
  } = {},
): Uint8Array {
  const capabilities =
    (options.capabilities ?? 0) |
    (options.zoneId === undefined ? 0 : QWP_EGRESS_CAPABILITY.ZONE);
  const payload = new QwpByteWriter()
    .writeUint8(QWP_EGRESS_MESSAGE.SERVER_INFO)
    .writeUint8(options.role ?? QWP_SERVER_ROLE.STANDALONE)
    .writeBigUint64(1n)
    .writeUint32(capabilities)
    .writeBigInt64(123n);
  writeString(payload, options.clusterId ?? "cluster");
  writeString(payload, nodeId);
  if (options.zoneId !== undefined) writeString(payload, options.zoneId);
  return encodeQwpFrame(payload.toUint8Array());
}

function queryError(requestId: bigint): Uint8Array {
  const payload = new QwpByteWriter()
    .writeUint8(QWP_EGRESS_MESSAGE.QUERY_ERROR)
    .writeBigUint64(requestId)
    .writeUint8(QWP_STATUS.CANCELLED);
  writeString(payload, "cancelled");
  return encodeQwpFrame(payload.toUint8Array());
}

function resultEnd(requestId: bigint): Uint8Array {
  return encodeQwpFrame(
    new QwpByteWriter()
      .writeUint8(QWP_EGRESS_MESSAGE.RESULT_END)
      .writeBigUint64(requestId)
      .writeUint8(0)
      .writeUint8(0)
      .toUint8Array(),
  );
}

function emptyResultBatch(requestId: bigint): Uint8Array {
  return encodeQwpFrame(
    new QwpByteWriter()
      .writeUint8(QWP_EGRESS_MESSAGE.RESULT_BATCH)
      .writeBigUint64(requestId)
      .writeUint8(0) // batch sequence
      .writeUint8(0) // table name
      .writeUint8(0) // row count
      .writeUint8(0) // initial column count
      .toUint8Array(),
    0,
    1,
  );
}

class FakeConnection implements QwpBinaryConnection {
  readonly handshake: QwpHandshakeMetadata = { qwpVersion: 1 };
  readonly messages: AsyncIterable<Uint8Array>;
  readonly sent: Uint8Array[] = [];
  closeCount = 0;
  readonly closed: Promise<QwpConnectionCloseInfo>;
  private readonly incoming = new QwpAsyncQueue<Uint8Array>();
  private readonly resolveClosed: (info: QwpConnectionCloseInfo) => void;
  private closedSettled = false;

  constructor(readonly endpoint: string) {
    this.messages = this.incoming;
    let resolveClosed!: (info: QwpConnectionCloseInfo) => void;
    this.closed = new Promise((resolve) => {
      resolveClosed = resolve;
    });
    this.resolveClosed = resolveClosed;
  }

  send(payload: Uint8Array): Promise<void> {
    this.sent.push(payload.slice());
    return Promise.resolve();
  }

  close(code = 1000, reason = ""): Promise<void> {
    this.closeCount++;
    this.finish({ code, reason, wasClean: code === 1000 });
    return Promise.resolve();
  }

  receive(payload: Uint8Array): void {
    this.incoming.push(payload);
  }

  drop(): void {
    this.finish({ code: 1006, reason: "connection lost", wasClean: false });
  }

  private finish(info: QwpConnectionCloseInfo): void {
    if (this.closedSettled) return;
    this.closedSettled = true;
    this.incoming.end();
    this.resolveClosed(info);
  }
}

/**
 * A connection that negotiated QWP version 3, as each frame it receives says,
 * SERVER_INFO included.
 */
class Version3FakeConnection extends FakeConnection {
  override readonly handshake: QwpHandshakeMetadata = {
    qwpVersion: QWP_EGRESS_MAX_VERSION,
  };

  override receive(payload: Uint8Array): void {
    const frame = payload.slice();
    frame[4] = QWP_EGRESS_MAX_VERSION; // the version byte, after the magic
    super.receive(frame);
  }
}

/**
 * A terminal frame's payload, `head`, ending with the account the connection
 * runs as after the query, as on a version 3 connection with QUERY_FLAGS.
 */
function reportingServiceAccount(
  head: QwpByteWriter,
  serviceAccount: string,
): Uint8Array {
  const name = new TextEncoder().encode(serviceAccount);
  writeQwpVarint(head, name.length);
  return encodeQwpFrame(head.writeBytes(name).toUint8Array());
}

class FakeSenderSession implements QwpSenderSession {
  flushes = 0;
  closes = 0;
  publishedFrameSequence = -1n;
  acknowledgedFrameSequence = -1n;

  publishTables(): Promise<void> {
    this.flushes++;
    this.acknowledgedFrameSequence = ++this.publishedFrameSequence;
    return Promise.resolve();
  }

  waitForAck(): Promise<boolean> {
    return Promise.resolve(true);
  }

  close(): Promise<void> {
    this.closes++;
    return Promise.resolve();
  }
}

/** A sender session reporting where its unacknowledged frames are kept. */
class ReplayingFakeSenderSession extends FakeSenderSession {
  constructor(private readonly memoryReplayMaxBytes?: number) {
    super();
  }

  get metrics(): QwpIngressMetrics {
    return {
      replayPublishedFrameSequence: this.publishedFrameSequence,
      memoryReplayMaxBytes: this.memoryReplayMaxBytes,
    } as unknown as QwpIngressMetrics;
  }
}

async function createQuerySession(
  slot: number,
  connections: FakeConnection[],
  options: QwpEgressSessionOptions = {},
): Promise<QwpEgressSession> {
  const connection = new FakeConnection(`query-${slot}`);
  connections.push(connection);
  const session = createQwpEgressSession(connection, options);
  connection.receive(serverInfo(`node-${slot}`));
  await session.ready;
  return session;
}

describe("QWP browser client startup teardown", () => {
  it("closes the client it created when the initial connect fails", async () => {
    // connectQwpBrowserClient() never hands the client back on failure, so it
    // owns the teardown -- the same contract connectQwpNodeClient() breaks
    // when it rethrows bare, leaving the pool housekeeper and any established
    // sessions running with nobody able to stop them.
    const closes: unknown[] = [];
    const close = vi
      .spyOn(QwpClient.prototype, "close")
      .mockImplementation(function (this: QwpClient) {
        closes.push(this);
        return Promise.resolve();
      });
    try {
      await expect(
        connectQwpBrowserClient({
          cluster: {
            url: "ws://127.0.0.1:1",
            webSocketFactory: () => {
              throw new Error("offline");
            },
          },
        }),
      ).rejects.toThrow();
      expect(closes).toHaveLength(1);
    } finally {
      close.mockRestore();
    }
  });
});

describe("QWP pooled client", () => {
  it("shares one shutdown deadline across creation and lease waits", async () => {
    vi.useFakeTimers();
    try {
      let factoryCalls = 0;
      let releaseCreation!: () => void;
      const createSender = async (): Promise<QwpSender> => {
        const session = new FakeSenderSession();
        const sender = createQwpSender(async () => session, {
          autoFlush: false,
        });
        await sender.connect();
        return sender;
      };
      const client = new QwpClient(
        {
          createSender: async () => {
            factoryCalls++;
            if (factoryCalls === 1) return createSender();
            return new Promise<QwpSender>((resolve) => {
              releaseCreation = () => void createSender().then(resolve);
            });
          },
          createQuerySession: async () => {
            throw new Error("query factory should not run");
          },
        },
        {
          senderPoolMin: 0,
          senderPoolMax: 2,
          queryPoolMin: 0,
          queryPoolMax: 1,
          acquireTimeoutMs: 200,
        },
      );
      const leased = await client.borrowSender();
      const pendingBorrow = client.borrowSender().catch((error) => error);
      await vi.waitFor(() => expect(factoryCalls).toBe(2));

      let closeResolved = false;
      const closing = client.close().then(() => {
        closeResolved = true;
      });
      await vi.advanceTimersByTimeAsync(199);
      expect(closeResolved).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await closing;

      releaseCreation();
      await expect(pendingBorrow).resolves.toBeInstanceOf(QwpClientClosedError);
      await leased.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("coordinates a pooled sender slot with background recovery", async () => {
    const listeners = new Set<() => void>();
    let recovering = true;
    let reserved = false;
    let creations = 0;
    let releases = 0;
    const reservation: QwpPoolSlotReservation = {
      tryReserve: () => {
        if (recovering || reserved) return false;
        reserved = true;
        return true;
      },
      release: () => {
        reserved = false;
        releases++;
      },
      onAvailable: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    const client = new QwpClient(
      {
        senderSlotReservation: reservation,
        createSender: async () => {
          creations++;
          const session = new FakeSenderSession();
          const sender = createQwpSender(async () => session, {
            autoFlush: false,
          });
          await sender.connect();
          return sender;
        },
        createQuerySession: async () => {
          throw new Error("query factory should not run");
        },
      },
      {
        senderPoolMin: 0,
        senderPoolMax: 1,
        queryPoolMin: 0,
        queryPoolMax: 1,
        acquireTimeoutMs: 500,
      },
    );

    const borrowing = client.borrowSender();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(creations).toBe(0);

    recovering = false;
    for (const listener of listeners) listener();
    const sender = await borrowing;
    expect(creations).toBe(1);
    await sender.close();
    expect(releases).toBe(0);
    await client.close();
    expect(releases).toBe(1);
  });

  it("stays usable after a failed connect and retries on the next one", async () => {
    // connectNow() closed the whole client when prewarm rejected, and
    // connect() memoized the rejected promise. Between them, a single
    // transient outage during prewarm -- a rolling restart, an LB warm-up, a
    // 502 from a proxy -- destroyed the client: the retry replayed the old
    // rejection without reaching the server, and every borrow afterwards
    // threw QwpClientClosedError.
    let reachable = false;
    let senderCreations = 0;
    const client = new QwpClient(
      {
        createSender: async () => {
          senderCreations++;
          if (!reachable) throw new Error("connection refused");
          const session = new FakeSenderSession();
          const sender = createQwpSender(async () => session, {
            autoFlush: false,
          });
          await sender.connect();
          return sender;
        },
        createQuerySession: async () => {
          throw new Error("query factory should not run");
        },
      },
      {
        senderPoolMin: 1,
        senderPoolMax: 1,
        queryPoolMin: 0,
        queryPoolMax: 1,
        acquireTimeoutMs: 500,
      },
    );

    await expect(client.connect()).rejects.toThrow(/connection refused/);
    expect(client.metrics).toMatchObject({ closing: false, closed: false });
    const attemptsAfterFailure = senderCreations;

    // The endpoint comes back; the retry actually reaches it.
    reachable = true;
    await expect(client.connect()).resolves.toBe(client);
    expect(senderCreations).toBeGreaterThan(attemptsAfterFailure);

    const sender = await client.borrowSender();
    await sender.close();
    await client.close();
  });

  it("validates idle, lifetime, and housekeeping options", () => {
    const factories = {
      createSender: async () => {
        throw new Error("sender factory should not run");
      },
      createQuerySession: async () => {
        throw new Error("query factory should not run");
      },
    };
    expect(() => new QwpClient(factories, { idleTimeoutMs: -1 })).toThrow(
      "idleTimeoutMs must be a non-negative number",
    );
    expect(
      () => new QwpClient(factories, { maxLifetimeMs: Number.NaN }),
    ).toThrow("maxLifetimeMs must be a non-negative number");
    expect(
      () => new QwpClient(factories, { housekeepingIntervalMs: 99 }),
    ).toThrow("housekeepingIntervalMs must be at least 100");
  });

  it("bounds pool options that arm a host timer, and only those", () => {
    const timerCeiling = 0x7fffffff;
    const overTimerCeiling = timerCeiling + 1;
    const factories = {
      createSender: () => {
        throw new Error("sender factory should not run");
      },
      createQuerySession: () => {
        throw new Error("query factory should not run");
      },
    };
    // Both reach a raw setTimeout/setInterval, where a larger delay is clamped
    // to ~1ms: the pool would sweep ~1000x/s and refuse every borrow at once.
    expect(
      () => new QwpClient(factories, { acquireTimeoutMs: overTimerCeiling }),
    ).toThrow(
      `acquireTimeoutMs must be a non-negative number no greater than ${timerCeiling}`,
    );
    expect(
      () =>
        new QwpClient(factories, { housekeepingIntervalMs: overTimerCeiling }),
    ).toThrow(
      `housekeepingIntervalMs must be at least 100 and no greater than ${timerCeiling}`,
    );
    expect(
      () =>
        new QwpClient(factories, {
          acquireTimeoutMs: timerCeiling,
          housekeepingIntervalMs: timerCeiling,
        }),
    ).not.toThrow();
    // idleTimeoutMs and maxLifetimeMs are compared against an elapsed clock,
    // so they must keep accepting any safe integer.
    expect(
      () =>
        new QwpClient(factories, {
          idleTimeoutMs: overTimerCeiling,
          maxLifetimeMs: overTimerCeiling,
        }),
    ).not.toThrow();
  });

  it("starts and stops runtime background services exactly once", async () => {
    let starts = 0;
    let closes = 0;
    const client = new QwpClient(
      {
        createSender: async () => {
          throw new Error("sender factory should not run");
        },
        createQuerySession: async () => {
          throw new Error("query factory should not run");
        },
        start: async () => {
          starts++;
        },
        close: async () => {
          closes++;
        },
      },
      {
        senderPoolMin: 0,
        senderPoolMax: 1,
        queryPoolMin: 0,
        queryPoolMax: 1,
      },
    );

    await Promise.all([client.connect(), client.connect()]);
    expect(starts).toBe(1);
    await Promise.all([client.close(), client.close()]);
    expect(closes).toBe(1);
  });

  it("rejects connect after a successfully connected client closes", async () => {
    let starts = 0;
    let closes = 0;
    const client = new QwpClient(
      {
        createSender: async () => {
          throw new Error("sender factory should not run");
        },
        createQuerySession: async () => {
          throw new Error("query factory should not run");
        },
        start: async () => {
          starts++;
        },
        close: async () => {
          closes++;
        },
      },
      {
        senderPoolMin: 0,
        senderPoolMax: 1,
        queryPoolMin: 0,
        queryPoolMax: 1,
      },
    );

    await expect(client.connect()).resolves.toBe(client);
    await client.close();
    await expect(client.connect()).rejects.toBeInstanceOf(QwpClientClosedError);
    expect(starts).toBe(1);
    expect(closes).toBe(1);
  });

  it("flushes and reuses an exclusively borrowed sender", async () => {
    const senderSessions: FakeSenderSession[] = [];
    let senderCreations = 0;
    const client = new QwpClient(
      {
        createSender: async () => {
          senderCreations++;
          const session = new FakeSenderSession();
          senderSessions.push(session);
          const sender = createQwpSender(async () => session, {
            autoFlush: false,
          });
          await sender.connect();
          return sender;
        },
        createQuerySession: async () => {
          throw new Error("query factory should not run");
        },
      },
      {
        senderPoolMin: 1,
        senderPoolMax: 1,
        queryPoolMin: 0,
        queryPoolMax: 1,
      },
    );
    await client.connect();

    const first = await client.borrowSender();
    await first.table("trades").symbol("symbol", "ETH-USD").atNow();
    const objects = first.writer("objects", { symbol: qwpSymbol() });
    // The lease guard memoizes its wrappers, so method identity is stable.
    expect(objects.row).toBe(objects.row);
    await objects.row({ symbol: "BTC-USD" });
    await first.close();
    expect(senderSessions[0].flushes).toBe(1);
    expect(senderSessions[0].closes).toBe(0);
    expect(() => first.table("late")).toThrow(QwpClientClosedError);
    expect(() => objects.row({ symbol: "late" })).toThrow(QwpClientClosedError);

    const second = await client.borrowSender();
    expect(senderCreations).toBe(1);
    await second.close();
    expect(client.metrics.senders).toMatchObject({
      total: 1,
      available: 1,
      leased: 0,
    });

    await client.close();
    expect(senderSessions[0].closes).toBe(1);
  });

  it("stops an in-flight writer stream when its lease is released", async () => {
    const senderSessions: FakeSenderSession[] = [];
    let senderCreations = 0;
    const client = new QwpClient(
      {
        createSender: async () => {
          senderCreations++;
          const session = new FakeSenderSession();
          senderSessions.push(session);
          const sender = createQwpSender(async () => session, {
            autoFlush: false,
          });
          await sender.connect();
          return sender;
        },
        createQuerySession: async () => {
          throw new Error("query factory should not run");
        },
      },
      {
        senderPoolMin: 1,
        senderPoolMax: 1,
        queryPoolMin: 0,
        queryPoolMax: 1,
      },
    );
    await client.connect();

    const first = await client.borrowSender();
    const events = first.writer("events", {
      value: long(),
      timestamp: designatedTimestamp("ns"),
    });

    let resumeSource!: () => void;
    const suspended = new Promise<void>((resolve) => {
      resumeSource = resolve;
    });
    async function* source() {
      yield { value: 1n, timestamp: 10n };
      await suspended;
      yield { value: 2n, timestamp: 20n };
      yield { value: 3n, timestamp: 30n };
    }

    const inFlight = events.rows(source());
    await new Promise((resolve) => setImmediate(resolve));
    await first.close();
    expect(senderSessions[0].flushes).toBe(1);

    // The pool hands the very same sender to the next borrower.
    const second = await client.borrowSender();
    expect(senderCreations).toBe(1);

    resumeSource();
    await expect(inFlight).rejects.toBeInstanceOf(QwpClientClosedError);

    // Rows yielded after the release must not reach the new lease.
    await second.flush();
    expect(senderSessions[0].flushes).toBe(1);

    await second.close();
    await client.close();
  });

  it("waits for a borrowed sender without closing it underneath its owner", async () => {
    const senderSessions: FakeSenderSession[] = [];
    const client = new QwpClient(
      {
        createSender: async () => {
          const session = new FakeSenderSession();
          senderSessions.push(session);
          const sender = createQwpSender(async () => session, {
            autoFlush: false,
          });
          await sender.connect();
          return sender;
        },
        createQuerySession: async () => {
          throw new Error("query factory should not run");
        },
      },
      {
        senderPoolMin: 0,
        senderPoolMax: 1,
        queryPoolMin: 0,
        queryPoolMax: 1,
        acquireTimeoutMs: 500,
      },
    );
    const sender = await client.borrowSender();
    let closeSettled = false;
    const closing = client.close().then(() => {
      closeSettled = true;
    });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    expect(closeSettled).toBe(false);
    expect(senderSessions[0].closes).toBe(0);
    await sender.table("trades").symbol("symbol", "ETH-USD").atNow();
    await sender.close();
    await closing;
    expect(senderSessions[0].flushes).toBe(1);
    expect(senderSessions[0].closes).toBe(1);
  });

  it("logs a pooled sender's failed close instead of failing shutdown", async () => {
    // As in the Java, Rust and Python pools, a sender that cannot close
    // cleanly -- here a close drain that timed out -- is reported as a
    // warning, and neither client.close() nor the lease that triggered the
    // close rejects. A store-and-forward sender's warning says its frames
    // survive in the journal; an in-memory sender's does not.
    const timeout = new QwpSenderCloseTimeoutError(5_000, 0n, -1n);
    const clientWith = (warnings: string[], memoryReplayMaxBytes?: number) => {
      const session = new ReplayingFakeSenderSession(memoryReplayMaxBytes);
      session.close = () => Promise.reject(timeout);
      return new QwpClient(
        {
          createSender: async () => {
            const sender = createQwpSender(async () => session, {
              log: (level, message) => {
                if (level === "warn") warnings.push(String(message));
              },
            });
            await sender.connect();
            return sender;
          },
          createQuerySession: async () => {
            throw new Error("query factory should not run");
          },
        },
        {
          senderPoolMin: 0,
          senderPoolMax: 1,
          queryPoolMin: 0,
          queryPoolMax: 1,
          acquireTimeoutMs: 0,
        },
      );
    };
    const journalNote = "remain in the store-and-forward journal";

    for (const memoryReplayMaxBytes of [undefined, 128 * 1024 * 1024]) {
      // An idle sender closed by shutdown.
      const idleWarnings: string[] = [];
      const idle = clientWith(idleWarnings, memoryReplayMaxBytes);
      await (await idle.borrowSender()).close();
      await expect(idle.close()).resolves.toBeUndefined();

      // A lease returned after shutdown, which closes its sender itself.
      const returnedWarnings: string[] = [];
      const returned = clientWith(returnedWarnings, memoryReplayMaxBytes);
      const borrowed = await returned.borrowSender();
      await returned.close();
      await expect(borrowed.close()).resolves.toBeUndefined();

      for (const warnings of [idleWarnings, returnedWarnings]) {
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain("Closing a pooled QWP sender failed");
        expect(warnings[0]).toContain(timeout.message);
        expect(warnings[0].includes(journalNote)).toBe(
          memoryReplayMaxBytes === undefined,
        );
      }
    }
  });

  it("runs independently borrowed query connections concurrently", async () => {
    const connections: FakeConnection[] = [];
    let queryCreations = 0;
    const client = new QwpClient(
      {
        createSender: async () => {
          throw new Error("sender factory should not run");
        },
        createQuerySession: async (slot) => {
          queryCreations++;
          return createQuerySession(slot, connections);
        },
      },
      {
        senderPoolMin: 0,
        senderPoolMax: 1,
        queryPoolMin: 0,
        queryPoolMax: 2,
        acquireTimeoutMs: 500,
      },
    );

    const [first, second] = await Promise.all([
      client.borrowQuery(),
      client.borrowQuery(),
    ]);
    const [firstInfo, secondInfo] = await Promise.all([
      first.ready,
      second.ready,
    ]);
    expect(new Set([firstInfo.nodeId, secondInfo.nodeId])).toEqual(
      new Set(["node-0", "node-1"]),
    );
    expect(queryCreations).toBe(2);

    let thirdResolved = false;
    const thirdBorrow = client.borrowQuery().then((lease) => {
      thirdResolved = true;
      return lease;
    });
    await Promise.resolve();
    expect(thirdResolved).toBe(false);
    await first.close();
    const third = await thirdBorrow;
    expect(queryCreations).toBe(2);
    expect(client.metrics.queries.leased).toBe(2);

    await Promise.all([second.close(), third.close()]);
    await client.close();
    expect(connections).toHaveLength(2);
  });

  it("exposes immutable server information and refreshes it after failover", async () => {
    const first = new FakeConnection("primary");
    const second = new FakeConnection("replica");
    const connections = [first, second];
    const client = new QwpClient(
      {
        createSender: async () => {
          throw new Error("sender factory should not run");
        },
        createQuerySession: async () =>
          connectQwpEgressSession(
            async () => {
              const connection = connections.shift();
              if (!connection) throw new Error("no connection available");
              queueMicrotask(() =>
                connection.receive(
                  serverInfo(`node-${connection.endpoint}`, {
                    role:
                      connection === first
                        ? QWP_SERVER_ROLE.PRIMARY
                        : QWP_SERVER_ROLE.REPLICA,
                    zoneId: connection === first ? "zone-a" : "zone-b",
                    capabilities:
                      connection === first
                        ? QWP_EGRESS_CAPABILITY.QUERY_FLAGS
                        : 0,
                  }),
                ),
              );
              return connection;
            },
            {
              reconnect: {
                failoverMaxAttempts: 1,
                failoverBackoffInitialMs: 0,
                failoverBackoffMaxMs: 0,
              },
            },
          ),
      },
      {
        senderPoolMin: 0,
        senderPoolMax: 1,
        queryPoolMin: 0,
        queryPoolMax: 1,
      },
    );

    const lease = await client.borrowQuery();
    const initial = lease.serverInfo;
    expect(initial).toMatchObject({
      role: QWP_SERVER_ROLE.PRIMARY,
      clusterId: "cluster",
      nodeId: "node-primary",
      zoneId: "zone-a",
      capabilities:
        QWP_EGRESS_CAPABILITY.QUERY_FLAGS | QWP_EGRESS_CAPABILITY.ZONE,
    });
    expect(await lease.ready).toBe(initial);
    expect(Object.isFrozen(initial)).toBe(true);

    const query = await lease.query("select 1");
    first.drop();
    await vi.waitFor(() => expect(second.sent).toHaveLength(1));
    expect(lease.serverInfo).toMatchObject({
      role: QWP_SERVER_ROLE.REPLICA,
      clusterId: "cluster",
      nodeId: "node-replica",
      zoneId: "zone-b",
      capabilities: QWP_EGRESS_CAPABILITY.ZONE,
    });
    expect(lease.serverInfo).not.toBe(initial);
    expect(Object.isFrozen(lease.serverInfo)).toBe(true);

    second.receive(resultEnd(query.requestId));
    await query.completion;
    await lease.close();
    expect(() => lease.serverInfo).toThrow(QwpClientClosedError);
    await client.close();
  });

  it("routes failover resets to the active query when pooled request IDs overlap", async () => {
    const primary = [
      new FakeConnection("query-0-primary"),
      new FakeConnection("query-1-primary"),
    ];
    const replacement = [
      new FakeConnection("query-0-replacement"),
      new FakeConnection("query-1-replacement"),
    ];
    const wires = primary.map((connection, slot) => [
      connection,
      replacement[slot],
    ]);
    const sessionReset = vi.fn();
    const client = new QwpClient(
      {
        createSender: async () => {
          throw new Error("sender factory should not run");
        },
        createQuerySession: (slot) =>
          connectQwpEgressSession(
            async () => {
              const connection = wires[slot].shift();
              if (!connection) throw new Error("no connection available");
              queueMicrotask(() =>
                connection.receive(serverInfo(connection.endpoint)),
              );
              return connection;
            },
            {
              reconnect: {
                failoverMaxAttempts: 1,
                failoverBackoffInitialMs: 0,
                failoverBackoffMaxMs: 0,
              },
              onFailoverReset: sessionReset,
            },
          ),
      },
      {
        senderPoolMin: 0,
        senderPoolMax: 1,
        queryPoolMin: 0,
        queryPoolMax: 2,
      },
    );

    const first = await client.borrowQuery();
    const second = await client.borrowQuery();
    let firstRows = 0;
    let secondRows = 0;
    const firstReset = vi.fn(() => {
      firstRows = 0;
    });
    const secondReset = vi.fn(() => {
      secondRows = 0;
    });
    const firstQuery = await first.query("select * from first", {
      onFailoverReset: firstReset,
    });
    const secondQuery = await second.query("select * from second", {
      onFailoverReset: secondReset,
    });
    expect(firstQuery.requestId).toBe(0n);
    expect(secondQuery.requestId).toBe(0n);

    const firstBatches = firstQuery[Symbol.asyncIterator]();
    const secondBatches = secondQuery[Symbol.asyncIterator]();
    primary[0].receive(emptyResultBatch(0n));
    primary[1].receive(emptyResultBatch(0n));
    await firstBatches.next();
    firstRows++;
    await secondBatches.next();
    secondRows++;

    primary[0].drop();
    await vi.waitFor(() => expect(firstReset).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(replacement[0].sent).toHaveLength(1));
    expect(firstReset).toHaveBeenCalledWith(
      expect.objectContaining({ requestId: 0n }),
    );
    expect(secondReset).not.toHaveBeenCalled();
    expect(sessionReset).not.toHaveBeenCalled();
    expect(firstRows).toBe(0);
    expect(secondRows).toBe(1);

    replacement[0].receive(emptyResultBatch(0n));
    replacement[0].receive(resultEnd(0n));
    await firstBatches.next();
    firstRows++;

    primary[1].drop();
    await vi.waitFor(() => expect(secondReset).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(replacement[1].sent).toHaveLength(1));
    expect(firstReset).toHaveBeenCalledOnce();
    expect(sessionReset).not.toHaveBeenCalled();
    expect([firstRows, secondRows]).toEqual([1, 0]);
    replacement[1].receive(emptyResultBatch(0n));
    replacement[1].receive(resultEnd(0n));
    await secondBatches.next();
    secondRows++;
    await Promise.all([firstQuery.completion, secondQuery.completion]);
    expect([firstRows, secondRows]).toEqual([1, 1]);
    await Promise.all([first.close(), second.close()]);
    await client.close();
  });

  it("reaps idle excess connections without shrinking below pool minimums", async () => {
    vi.useFakeTimers();
    try {
      const senderSessions: FakeSenderSession[] = [];
      const connections: FakeConnection[] = [];
      let queryCreations = 0;
      const client = new QwpClient(
        {
          createSender: async () => {
            const session = new FakeSenderSession();
            senderSessions.push(session);
            const sender = createQwpSender(async () => session, {
              autoFlush: false,
            });
            await sender.connect();
            return sender;
          },
          createQuerySession: async (slot) => {
            queryCreations++;
            return createQuerySession(slot, connections);
          },
        },
        {
          senderPoolMin: 0,
          senderPoolMax: 1,
          queryPoolMin: 1,
          queryPoolMax: 2,
          idleTimeoutMs: 200,
          maxLifetimeMs: 0,
          housekeepingIntervalMs: 100,
        },
      );
      await client.connect();

      const sender = await client.borrowSender();
      const [first, second] = await Promise.all([
        client.borrowQuery(),
        client.borrowQuery(),
      ]);
      await Promise.all([sender.close(), first.close(), second.close()]);
      expect(client.metrics).toMatchObject({
        senders: { total: 1, available: 1 },
        queries: { total: 2, available: 2 },
      });

      await vi.advanceTimersByTimeAsync(200);
      expect(client.metrics).toMatchObject({
        senders: { total: 0, available: 0 },
        queries: { total: 1, available: 1 },
      });
      expect(senderSessions[0].closes).toBe(1);
      expect(connections.reduce((sum, item) => sum + item.closeCount, 0)).toBe(
        1,
      );

      const retained = await client.borrowQuery();
      expect(queryCreations).toBe(2);
      await retained.close();
      await client.close();
      expect(connections.reduce((sum, item) => sum + item.closeCount, 0)).toBe(
        2,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps an idle RAM sender until its offline publications are acknowledged", async () => {
    vi.useFakeTimers();
    const primary = new FakeConnection("primary");
    const replacement = new FakeConnection("replacement");
    let releaseReconnect!: (connection: QwpBinaryConnection) => void;
    const reconnecting = new Promise<QwpBinaryConnection>((resolve) => {
      releaseReconnect = resolve;
    });
    let factoryCalls = 0;
    let session!: QwpIngressSession;
    const client = new QwpClient(
      {
        createSender: async () => {
          session = await QwpIngressSession.connect(
            async () => (factoryCalls++ === 0 ? primary : reconnecting),
            {
              reconnect: {
                reconnectInitialBackoffMs: 0,
                reconnectMaxBackoffMs: 0,
              },
            },
          );
          const sender = createQwpSender(async () => session, {
            autoFlush: false,
            closeFlushTimeoutMs: 0,
          });
          await sender.connect();
          return sender;
        },
        createQuerySession: async () => {
          throw new Error("query factory should not run");
        },
      },
      {
        senderPoolMin: 0,
        senderPoolMax: 1,
        queryPoolMin: 0,
        queryPoolMax: 1,
        idleTimeoutMs: 100,
        maxLifetimeMs: 0,
        housekeepingIntervalMs: 100,
      },
    );
    try {
      const lease = await client.borrowSender();
      primary.drop();
      await vi.waitFor(() => expect(factoryCalls).toBe(2));
      await lease.table("events").longColumn("value", 123n).atNow();
      await expect(lease.flush()).resolves.toBe(true);
      expect(primary.sent).toHaveLength(0);
      expect(session.metrics).toMatchObject({
        pendingReplayFrames: 1,
        memoryReplayMaxBytes: expect.any(Number),
      });
      await lease.close();

      await vi.advanceTimersByTimeAsync(300);
      expect(client.metrics.senders).toMatchObject({ total: 1, available: 1 });
      expect(replacement.sent).toHaveLength(0);

      releaseReconnect(replacement);
      await vi.waitFor(() => expect(replacement.sent).toHaveLength(1));
      replacement.receive(
        new QwpByteWriter()
          .writeUint8(QWP_STATUS.OK)
          .writeBigUint64(0n)
          .writeUint16(0)
          .toUint8Array(),
      );
      await vi.waitFor(() =>
        expect(session.metrics.pendingReplayFrames).toBe(0),
      );
      await vi.advanceTimersByTimeAsync(100);
      expect(client.metrics.senders.total).toBe(0);
    } finally {
      releaseReconnect(replacement);
      const closing = client.close();
      await vi.advanceTimersByTimeAsync(5_001);
      await closing.catch(() => undefined);
      vi.useRealTimers();
    }
  });

  it("recycles over-age connections after their active lease returns", async () => {
    vi.useFakeTimers();
    try {
      const connections: FakeConnection[] = [];
      let queryCreations = 0;
      const client = new QwpClient(
        {
          createSender: async () => {
            throw new Error("sender factory should not run");
          },
          createQuerySession: async (slot) => {
            queryCreations++;
            return createQuerySession(slot, connections);
          },
        },
        {
          senderPoolMin: 0,
          senderPoolMax: 1,
          queryPoolMin: 0,
          queryPoolMax: 1,
          idleTimeoutMs: 0,
          maxLifetimeMs: 250,
          housekeepingIntervalMs: 100,
        },
      );

      const first = await client.borrowQuery();
      await first.close();
      await vi.advanceTimersByTimeAsync(200);
      const active = await client.borrowQuery();
      expect(queryCreations).toBe(1);

      await vi.advanceTimersByTimeAsync(100);
      expect(connections[0].closeCount).toBe(0);
      await active.close();
      await vi.advanceTimersByTimeAsync(100);
      expect(connections[0].closeCount).toBe(1);
      expect(client.metrics.queries.total).toBe(0);

      const replacement = await client.borrowQuery();
      expect(queryCreations).toBe(2);
      await replacement.close();
      await client.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not reuse a reaped slot until its teardown completes", async () => {
    vi.useFakeTimers();
    try {
      const connections: FakeConnection[] = [];
      let queryCreations = 0;
      let releaseClose!: () => void;
      const closeReleased = new Promise<void>((resolve) => {
        releaseClose = resolve;
      });
      const client = new QwpClient(
        {
          createSender: async () => {
            throw new Error("sender factory should not run");
          },
          createQuerySession: async (slot) => {
            queryCreations++;
            const session = await createQuerySession(slot, connections);
            if (queryCreations === 1) {
              const close = session.close.bind(session);
              vi.spyOn(session, "close").mockImplementation(async () => {
                await closeReleased;
                await close();
              });
            }
            return session;
          },
        },
        {
          senderPoolMin: 0,
          senderPoolMax: 1,
          queryPoolMin: 0,
          queryPoolMax: 1,
          acquireTimeoutMs: 1_000,
          idleTimeoutMs: 100,
          maxLifetimeMs: 0,
          housekeepingIntervalMs: 100,
        },
      );

      const first = await client.borrowQuery();
      await first.close();
      await vi.advanceTimersByTimeAsync(100);
      expect(client.metrics.queries.total).toBe(0);

      let replacementResolved = false;
      const borrowing = client.borrowQuery().then((lease) => {
        replacementResolved = true;
        return lease;
      });
      await Promise.resolve();
      expect(replacementResolved).toBe(false);
      expect(queryCreations).toBe(1);

      releaseClose();
      const replacement = await borrowing;
      expect(queryCreations).toBe(2);
      await replacement.close();
      await client.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels and closes every borrowed query session during client shutdown", async () => {
    const connections: FakeConnection[] = [];
    const client = new QwpClient(
      {
        createSender: async () => {
          throw new Error("sender factory should not run");
        },
        createQuerySession: (slot) => createQuerySession(slot, connections),
      },
      {
        senderPoolMin: 0,
        senderPoolMax: 1,
        queryPoolMin: 0,
        queryPoolMax: 2,
        acquireTimeoutMs: 10,
      },
    );
    const lease = await client.borrowQuery();
    const idleLease = await client.borrowQuery();
    const query = await lease.query("select 1");
    const completion = expect(query.completion).rejects.toBeInstanceOf(
      QwpEgressSessionClosedError,
    );

    await client.close();
    await completion;
    expect(connections[0].sent).toHaveLength(2);
    expect(connections[0].sent[1][0]).toBe(QWP_EGRESS_MESSAGE.CANCEL);
    expect(connections[0].closeCount).toBe(1);
    expect(connections[1].sent).toHaveLength(0);
    expect(connections[1].closeCount).toBe(1);
    await expect(lease.query("select 2")).rejects.toBeInstanceOf(
      QwpEgressSessionClosedError,
    );
    await expect(idleLease.query("select 3")).rejects.toBeInstanceOf(
      QwpEgressSessionClosedError,
    );
    expect(client.metrics).toMatchObject({
      closing: true,
      closed: true,
      queries: { total: 0, leased: 0 },
    });

    await lease.close();
    await idleLease.close();
    expect(connections[0].closeCount).toBe(1);
    expect(connections[1].closeCount).toBe(1);
  });

  it("runs reusable view queries through a pooled query lease", async () => {
    const connections: FakeConnection[] = [];
    const client = new QwpClient(
      {
        createSender: async () => {
          throw new Error("sender factory should not run");
        },
        createQuerySession: (slot) => createQuerySession(slot, connections),
      },
      {
        senderPoolMin: 0,
        senderPoolMax: 1,
        queryPoolMin: 0,
        queryPoolMax: 1,
      },
    );

    const lease = await client.borrowQuery();
    const query = await lease.queryViews("select 1", () => {
      throw new Error("a RESULT_BATCH was not expected");
    });
    connections[0].receive(resultEnd(query.requestId));
    await expect(query.completion).resolves.toMatchObject({ totalRows: 0n });
    await lease.close();
    expect(client.metrics.queries).toMatchObject({ available: 1, leased: 0 });
    await client.close();
  });

  it("times out when every query connection is leased", async () => {
    const connections: FakeConnection[] = [];
    const client = new QwpClient(
      {
        createSender: async () => {
          throw new Error("sender factory should not run");
        },
        createQuerySession: (slot) => createQuerySession(slot, connections),
      },
      {
        senderPoolMin: 0,
        senderPoolMax: 1,
        queryPoolMin: 0,
        queryPoolMax: 1,
        acquireTimeoutMs: 10,
      },
    );
    const lease = await client.borrowQuery();
    await expect(client.borrowQuery()).rejects.toMatchObject({
      name: "QwpPoolAcquireTimeoutError",
      resource: "query",
      timeoutMs: 10,
    } satisfies Partial<QwpPoolAcquireTimeoutError>);
    await lease.close();
    await client.close();
  });

  it("cancels and drains an active query before returning its connection", async () => {
    const connections: FakeConnection[] = [];
    let queryCreations = 0;
    const client = new QwpClient(
      {
        createSender: async () => {
          throw new Error("sender factory should not run");
        },
        createQuerySession: async (slot) => {
          queryCreations++;
          return createQuerySession(slot, connections);
        },
      },
      {
        senderPoolMin: 0,
        senderPoolMax: 1,
        queryPoolMin: 0,
        queryPoolMax: 1,
        acquireTimeoutMs: 500,
      },
    );
    const lease = await client.borrowQuery();
    const query = await lease.query("select * from long_running()");
    const releasing = lease.close();
    await Promise.resolve();
    expect(client.metrics.queries.leased).toBe(1);
    expect(connections[0].sent).toHaveLength(2);

    connections[0].receive(queryError(query.requestId));
    await releasing;
    const reused = await client.borrowQuery();
    expect(queryCreations).toBe(1);
    await reused.close();
    await client.close();
  });

  /** A client whose one query session names its service account, at version 3. */
  function singleVersion3Session() {
    const connection = new Version3FakeConnection("query-0");
    const client = new QwpClient(
      {
        createSender: async () => {
          throw new Error("sender factory should not run");
        },
        createQuerySession: async () => {
          const session = createQwpEgressSession(connection);
          connection.receive(
            serverInfo("node-0", {
              capabilities: QWP_EGRESS_CAPABILITY.QUERY_FLAGS,
            }),
          );
          await session.ready;
          return session;
        },
      },
      {
        senderPoolMin: 0,
        senderPoolMax: 1,
        queryPoolMin: 0,
        queryPoolMax: 1,
        acquireTimeoutMs: 500,
      },
    );
    return { connection, client };
  }

  const naming = (requestId: bigint, sql: string, serviceAccount: string) =>
    encodeQwpQueryRequest({
      requestId,
      sql,
      queryFlags: QWP_QUERY_FLAG_SERVICE_ACCOUNT,
      serviceAccount,
    });

  it("starts every lease as the user", async () => {
    // A borrower's service account lasts for its lease, whether a query or
    // setServiceAccount() set it, and so does one that the query a returned
    // lease cancels reports.
    const { connection, client } = singleVersion3Session();
    const assuming = await client.borrowQuery();
    expect(assuming.serviceAccount).toBeNull();
    const assume = await assuming.query("assume service account analytics");
    connection.receive(
      reportingServiceAccount(
        new QwpByteWriter()
          .writeUint8(QWP_EGRESS_MESSAGE.EXEC_DONE)
          .writeBigUint64(assume.requestId)
          .writeUint8(0) // op type
          .writeUint8(0), // rows affected
        "analytics",
      ),
    );
    await assume.completion;
    expect(assuming.serviceAccount).toBe("analytics");
    // Still active when the lease returns: the CANCEL drains it, and its
    // report must not outlive the lease.
    const active = await assuming.query("select * from long_running()");
    expect(connection.sent[1]).toEqual(
      naming(active.requestId, "select * from long_running()", "analytics"),
    );
    const releasing = assuming.close();
    await vi.waitFor(() => expect(connection.sent).toHaveLength(3));
    expect(connection.sent[2][0]).toBe(QWP_EGRESS_MESSAGE.CANCEL);
    const cancelled = new TextEncoder().encode("cancelled");
    connection.receive(
      reportingServiceAccount(
        new QwpByteWriter()
          .writeUint8(QWP_EGRESS_MESSAGE.QUERY_ERROR)
          .writeBigUint64(active.requestId)
          .writeUint8(QWP_STATUS.CANCELLED)
          .writeUint16(cancelled.length)
          .writeBytes(cancelled),
        "analytics",
      ),
    );
    await releasing;
    expect(() => assuming.serviceAccount).toThrow(QwpClientClosedError);
    expect(() => assuming.setServiceAccount(null)).toThrow(
      QwpClientClosedError,
    );

    const setting = await client.borrowQuery();
    expect(setting.serviceAccount).toBeNull();
    setting.setServiceAccount("reporting");
    expect(setting.serviceAccount).toBe("reporting");
    await setting.close();

    const reused = await client.borrowQuery();
    expect(reused.serviceAccount).toBeNull();
    const query = await reused.query("select 1");
    expect(connection.sent[3]).toEqual(naming(query.requestId, "select 1", ""));
    connection.receive(
      reportingServiceAccount(
        new QwpByteWriter()
          .writeUint8(QWP_EGRESS_MESSAGE.RESULT_END)
          .writeBigUint64(query.requestId)
          .writeUint8(0) // final sequence
          .writeUint8(0), // total rows
        "",
      ),
    );
    await query.completion;
    expect(client.metrics.queries.total).toBe(1);
    await reused.close();
    await client.close();
  });

  it("keeps an account a lease sets while its query runs", async () => {
    // The running query reports the account it ran as, the user's; the
    // account the lease set meanwhile is the newer choice.
    const { connection, client } = singleVersion3Session();
    const resultEnd = (requestId: bigint, serviceAccount: string) =>
      reportingServiceAccount(
        new QwpByteWriter()
          .writeUint8(QWP_EGRESS_MESSAGE.RESULT_END)
          .writeBigUint64(requestId)
          .writeUint8(0) // final sequence
          .writeUint8(0), // total rows
        serviceAccount,
      );

    const lease = await client.borrowQuery();
    const running = await lease.query("select * from long_running()");
    lease.setServiceAccount("reporting");
    connection.receive(resultEnd(running.requestId, ""));
    await expect(running.completion).resolves.toMatchObject({
      serviceAccount: "",
    });
    expect(lease.serviceAccount).toBe("reporting");

    const next = await lease.query("select 1");
    expect(connection.sent[1]).toEqual(
      naming(next.requestId, "select 1", "reporting"),
    );
    connection.receive(resultEnd(next.requestId, "reporting"));
    await next.completion;
    await lease.close();
    await client.close();
  });

  it("does not pass a refusal read after its lease returned to the next lease", async () => {
    // The first borrower still holds its query when the session is someone
    // else's. The account the refusal reports, here the one that a browser's
    // cookie opened the connection as, must not become the next lease's.
    const { connection, client } = singleVersion3Session();
    const returned = await client.borrowQuery();
    returned.setServiceAccount("reporting");
    const refused = await returned.query("select 1");
    const message = new TextEncoder().encode("refused");
    connection.receive(
      reportingServiceAccount(
        new QwpByteWriter()
          .writeUint8(QWP_EGRESS_MESSAGE.QUERY_ERROR)
          .writeBigUint64(refused.requestId)
          .writeUint8(QWP_STATUS.SECURITY_ERROR)
          .writeUint16(message.length)
          .writeBytes(message),
        "cookie",
      ),
    );
    await vi.waitFor(() => expect(refused.isDone()).toBe(true));
    await returned.close();

    const lease = await client.borrowQuery();
    await expect(refused.completion).rejects.toMatchObject({
      name: "QwpEgressQueryError",
      serviceAccount: "cookie",
    });
    expect(lease.serviceAccount).toBeNull();
    const query = await lease.query("select 2");
    expect(connection.sent[1]).toEqual(naming(query.requestId, "select 2", ""));
    await client.close();
  });

  it("rejects a query that has not started when its lease is returned", async () => {
    const connections: FakeConnection[] = [];
    let queryCreations = 0;
    const client = new QwpClient(
      {
        createSender: async () => {
          throw new Error("sender factory should not run");
        },
        createQuerySession: async (slot) => {
          queryCreations++;
          return createQuerySession(slot, connections);
        },
      },
      {
        senderPoolMin: 0,
        senderPoolMax: 1,
        queryPoolMin: 0,
        queryPoolMax: 1,
        acquireTimeoutMs: 500,
      },
    );
    const sentKinds = (): number[] =>
      connections[0].sent.map((payload) => payload[0]);
    const lease = await client.borrowQuery();
    const abandoned = await lease.query("select * from long_running()");
    connections[0].receive(emptyResultBatch(abandoned.requestId));
    for await (const _batch of abandoned) break;
    // The next query waits for the abandoned one to drain. Started after the
    // lease returned, it would run under the next borrower.
    const waiting = lease.query("select 2").then(
      () => "started",
      (error: unknown) => error,
    );
    const releasing = lease.close();
    connections[0].receive(queryError(abandoned.requestId));
    await releasing;
    await expect(waiting).resolves.toMatchObject({
      name: "QwpClientClosedError",
      message: "QWP query lease is closed",
    } satisfies Partial<QwpClientClosedError>);
    expect(sentKinds()).toEqual([
      QWP_EGRESS_MESSAGE.QUERY_REQUEST,
      QWP_EGRESS_MESSAGE.CANCEL,
    ]);

    // A query() returned in the same turn as close() has not started either.
    const next = await client.borrowQuery();
    const sameTurn = next.query("select 3");
    const nextReleasing = next.close();
    await expect(sameTurn).rejects.toBeInstanceOf(QwpClientClosedError);
    await nextReleasing;

    const reused = await client.borrowQuery();
    const query = await reused.query("select 4");
    connections[0].receive(resultEnd(query.requestId));
    await expect(query.completion).resolves.toMatchObject({ totalRows: 0n });
    expect(queryCreations).toBe(1);
    expect(sentKinds()).toEqual([
      QWP_EGRESS_MESSAGE.QUERY_REQUEST,
      QWP_EGRESS_MESSAGE.CANCEL,
      QWP_EGRESS_MESSAGE.QUERY_REQUEST,
    ]);
    await reused.close();
    await client.close();
  });

  it("keeps lease-return teardown bounded while a terminal waits on a view", async () => {
    const connections: FakeConnection[] = [];
    let queryCreations = 0;
    const client = new QwpClient(
      {
        createSender: async () => {
          throw new Error("sender factory should not run");
        },
        createQuerySession: async (slot) => {
          queryCreations++;
          return createQuerySession(slot, connections, {
            cancelDrainTimeoutMs: 20,
          });
        },
      },
      {
        senderPoolMin: 0,
        senderPoolMax: 1,
        queryPoolMin: 0,
        queryPoolMax: 1,
        acquireTimeoutMs: 500,
      },
    );
    const lease = await client.borrowQuery();
    let enterHandler!: () => void;
    const handlerEntered = new Promise<void>((resolve) => {
      enterHandler = resolve;
    });
    let releaseHandler!: () => void;
    const handlerReleased = new Promise<void>((resolve) => {
      releaseHandler = resolve;
    });
    const query = await lease.queryViews("select * from x", async () => {
      enterHandler();
      await handlerReleased;
    });
    connections[0].receive(emptyResultBatch(query.requestId));
    await handlerEntered;

    const releasing = lease.close();
    // Tight polling on purpose: the cancellation drain is 20ms, so a coarse
    // interval lets it expire first and the terminal then lands on a session
    // that is already being discarded -- passing without ever reaching the
    // terminal-waiting-on-a-view state this test exists for.
    await vi.waitFor(() => expect(connections[0].sent).toHaveLength(2), {
      interval: 1,
    });
    expect(connections[0].closeCount).toBe(0);
    connections[0].receive(resultEnd(query.requestId));
    await expect(releasing).resolves.toBeUndefined();
    expect(client.metrics.queries.total).toBe(0);

    releaseHandler();
    const replacement = await client.borrowQuery();
    expect(queryCreations).toBe(2);
    await replacement.close();
    await client.close();
  });

  it("bounds lease return when a reconnect waits for a view callback", async () => {
    // Returning a lease cancels the active query, and that CANCEL waits for a
    // live connection. A reconnect can hold it, and the reconnect first drains
    // the result-view callback -- which is what the lease return is waiting
    // behind. Unbounded, one stalled callback kept the pool slot leased for
    // the whole outage and every other borrower timed out.
    const connections: FakeConnection[] = [];
    let queryCreations = 0;
    const client = new QwpClient(
      {
        createSender: async () => {
          throw new Error("sender factory should not run");
        },
        createQuerySession: async () => {
          queryCreations++;
          return connectQwpEgressSession(
            async () => {
              const connection = new FakeConnection(
                `query-${connections.length}`,
              );
              connections.push(connection);
              queueMicrotask(() =>
                connection.receive(serverInfo(`node-${connections.length}`)),
              );
              return connection;
            },
            {
              cancelDrainTimeoutMs: 20,
              reconnect: {
                failoverBackoffInitialMs: 0,
                failoverBackoffMaxMs: 0,
                // Documented as disabling the reconnect deadline entirely.
                failoverMaxDurationMs: 0,
              },
            },
          );
        },
      },
      {
        senderPoolMin: 0,
        senderPoolMax: 1,
        queryPoolMin: 0,
        queryPoolMax: 1,
        acquireTimeoutMs: 500,
      },
    );
    const lease = await client.borrowQuery();
    let enterHandler!: () => void;
    const handlerEntered = new Promise<void>((resolve) => {
      enterHandler = resolve;
    });
    let releaseHandler!: () => void;
    const handlerReleased = new Promise<void>((resolve) => {
      releaseHandler = resolve;
    });
    const query = await lease.queryViews("select * from x", async () => {
      enterHandler();
      await handlerReleased;
    });
    void query.completion.catch(() => undefined);

    connections[0].receive(emptyResultBatch(query.requestId));
    await handlerEntered;
    connections[0].drop();
    await vi.waitFor(() => expect(connections).toHaveLength(2));

    const startedAt = Date.now();
    await expect(lease.close()).resolves.toBeUndefined();
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(client.metrics.queries).toMatchObject({ leased: 0, total: 0 });

    const replacement = await client.borrowQuery();
    expect(queryCreations).toBe(2);
    await replacement.close();

    releaseHandler();
    await client.close();
  });

  it("discards a query connection that cannot drain before lease return", async () => {
    const connections: FakeConnection[] = [];
    let queryCreations = 0;
    const client = new QwpClient(
      {
        createSender: async () => {
          throw new Error("sender factory should not run");
        },
        createQuerySession: async (slot) => {
          queryCreations++;
          return createQuerySession(slot, connections, {
            cancelDrainTimeoutMs: 10,
          });
        },
      },
      {
        senderPoolMin: 0,
        senderPoolMax: 1,
        queryPoolMin: 0,
        queryPoolMax: 1,
        acquireTimeoutMs: 500,
      },
    );
    const lease = await client.borrowQuery();
    await lease.query("select * from never_finishes()");
    await lease.close();
    expect(client.metrics.queries.total).toBe(0);

    const replacement = await client.borrowQuery();
    expect(queryCreations).toBe(2);
    await replacement.close();
    await client.close();
  });
});
