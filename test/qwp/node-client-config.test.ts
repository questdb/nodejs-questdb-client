import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  connectQwpNodeClient,
  createQwpNodeClient,
  parseQwpNodeClientConfig,
  Sender,
  SenderOptions,
  type QwpNodeClientOptions,
  type QwpWebSocketLike,
} from "../../packages/nodejs-client/src";
import { qwpConfig } from "../../packages/nodejs-client/src/options";
import { resolveQwpNodeClientSides } from "../../packages/nodejs-client/src/qwp-node/client-config";
// Internal: the package root does not export the store-and-forward journal.
import { QwpNodeFileReplayStore } from "../../packages/nodejs-client/src/qwp-node/file-replay-store";

class RejectingWebSocket {
  binaryType = "";
  readyState = 0;
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor() {
    queueMicrotask(() => this.emit("error", new Error("offline")));
  }

  send(): void {}

  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close", { code: 1000, reason: "", wasClean: true });
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let listeners = this.listeners.get(type);
    if (!listeners) this.listeners.set(type, (listeners = new Set()));
    listeners.add(listener);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  private emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

class PendingWebSocket {
  binaryType = "";
  readyState = 0;
  closeCount = 0;
  private readonly listeners = new Map<string, Set<(event: unknown) => void>>();

  send(): void {}

  close(code = 1000, reason = ""): void {
    if (this.readyState === 3) return;
    this.closeCount++;
    this.readyState = 3;
    this.emit("close", { code, reason, wasClean: code === 1000 });
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let listeners = this.listeners.get(type);
    if (!listeners) this.listeners.set(type, (listeners = new Set()));
    listeners.add(listener);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  private emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

describe("QWP unified Node client configuration", () => {
  it("uses one ordered cluster and authentication configuration for both sides", () => {
    const options = parseQwpNodeClientConfig(
      "wss::addr=db-a.example:9443,db-b.example;addr=db-c.example:9555;" +
        "username=admin;password=s;;ecret;client_id=typescript-test;" +
        "target=replica;zone=eu-west-1a;compression=zstd;compression_level=3;" +
        "max_batch_rows=512;initial_credit=8192;buffer_pool_size=2;" +
        "sender_pool_min=0;sender_pool_max=2;query_pool_min=1;query_pool_max=8;" +
        "acquire_timeout_ms=2500;query_close_timeout_ms=7000;" +
        "query_timeout_ms=30000;",
    );

    expect(String(options.cluster.url)).toBe("wss://db-a.example:9443/");
    expect(options.cluster.failoverUrls?.map(String)).toEqual([
      "wss://db-b.example:9000/",
      "wss://db-c.example:9555/",
    ]);
    const authorization = `Basic ${Buffer.from(
      "admin:s;ecret",
      "utf8",
    ).toString("base64")}`;
    expect(options.cluster.authorization).toBe(authorization);
    expect(options.cluster.clientId).toBe("typescript-test");

    // Each side derives its own route on every endpoint, and inherits the
    // shared authentication and client identity.
    const { ingress, egress } = resolveQwpNodeClientSides(options);
    expect(String(ingress.url)).toBe("wss://db-a.example:9443/write/v4");
    expect(ingress.failoverUrls?.map(String)).toEqual([
      "wss://db-b.example:9000/write/v4",
      "wss://db-c.example:9555/write/v4",
    ]);
    expect(String(egress.url)).toBe("wss://db-a.example:9443/read/v1");
    expect(egress.failoverUrls?.map(String)).toEqual([
      "wss://db-b.example:9000/read/v1",
      "wss://db-c.example:9555/read/v1",
    ]);
    for (const side of [ingress, egress]) {
      expect(side.authorization).toBe(authorization);
      expect(side.clientId).toBe("typescript-test");
    }
    expect(options.egress).toMatchObject({
      target: "replica",
      zone: "eu-west-1a",
      compression: "zstd",
      compressionLevel: 3,
      maxBatchRows: 512,
    });
    expect(options.egress).toMatchObject({
      initialCredit: 8192,
      bufferPoolSize: 2,
      cancelDrainTimeoutMs: 7000,
      queryTimeoutMs: 30000,
    });
    expect(options.egress?.reconnect).toBeUndefined();
    expect(options.pool).toMatchObject({
      senderPoolMin: 0,
      senderPoolMax: 2,
      queryPoolMin: 1,
      queryPoolMax: 8,
      acquireTimeoutMs: 2500,
    });
  });

  it("coordinates lazy_connect across persistent ingress and the query pool", () => {
    const options = parseQwpNodeClientConfig(
      "ws::addr=localhost;sf_dir=/tmp/qwp-unified-test;lazy_connect=on;",
    );

    expect(options.lazyConnect).toBe(true);
    expect(options.ingress.storeAndForward).toMatchObject({
      directory: "/tmp/qwp-unified-test",
    });
    expect(options.ingress.initialConnectMode).toBe("async");
    expect(options.pool?.queryPoolMin).toBe(0);
  });

  it("uses Java-compatible startup and store-and-forward defaults", () => {
    const defaults = parseQwpNodeClientConfig(
      "ws::addr=localhost;sf_dir=/tmp/qwp-unified-test;",
    );

    expect(defaults.ingress.storeAndForward).toMatchObject({
      directory: "/tmp/qwp-unified-test",
      maxBytes: 10 * 1024 * 1024 * 1024,
      maxSegmentBytes: 4 * 1024 * 1024,
      durability: "memory",
      backpressurePolicy: "wait",
      appendDeadlineMs: 30_000,
    });
    // The journal has no startup policy of its own.
    expect(defaults.ingress.storeAndForward).not.toHaveProperty(
      "initialConnectMode",
    );
    expect(defaults.ingress.senderId).toBe("default");
    expect(defaults.ingress?.initialConnectMode).toBe("off");
    expect(defaults.ingress).toMatchObject({
      closeFlushTimeoutMs: 5_000,
      maxNameLength: 127,
    });
    expect(
      parseQwpNodeClientConfig(
        "ws::addr=localhost;close_flush_timeout_millis=-1;",
      ).ingress?.closeFlushTimeoutMs,
    ).toBe(-1);

    const tuned = parseQwpNodeClientConfig(
      "ws::addr=localhost;sf_dir=/tmp/qwp-unified-test;reconnect_max_duration_millis=1234;",
    );
    expect(tuned.ingress?.initialConnectMode).toBe("sync");

    const tunedMemory = parseQwpNodeClientConfig(
      "ws::addr=localhost;reconnect_initial_backoff_millis=25;",
    );
    expect(tunedMemory.ingress.storeAndForward).toBeUndefined();
    expect(tunedMemory.ingress?.initialConnectMode).toBe("sync");
  });

  it("gives a typed storeAndForward object the connect string's defaults", async () => {
    // Typed options and sf_* keys used to disagree on three journal defaults:
    // `append` against `memory` durability, a 1 GiB against a 10 GiB cap, and
    // failing against waiting on a full journal. Moving between
    // Sender.fromConfig() and typed options -- a change that looks like pure
    // configuration style -- changed all three. A typed storeAndForward object
    // reaches the journal as given, so the journal's own defaults are the
    // typed ones.
    const parsed = parseQwpNodeClientConfig(
      "ws::addr=localhost;sf_dir=/tmp/qwp-typed-defaults;",
    ).ingress.storeAndForward!;
    const directory = await mkdtemp(join(tmpdir(), "qwp-typed-defaults-"));
    const store = new QwpNodeFileReplayStore({ directory });
    const journal = store as unknown as {
      maxBytes: number;
      maxSegmentBytes: number;
      checkpointIntervalMs: number;
      appendDeadlineMs: number;
    };
    try {
      expect({
        durability: store.metrics.durability,
        backpressurePolicy: store.metrics.backpressurePolicy,
        maxBytes: journal.maxBytes,
        maxSegmentBytes: journal.maxSegmentBytes,
        appendDeadlineMs: journal.appendDeadlineMs,
      }).toEqual({
        durability: parsed.durability,
        backpressurePolicy: parsed.backpressurePolicy,
        maxBytes: parsed.maxBytes,
        maxSegmentBytes: parsed.maxSegmentBytes,
        appendDeadlineMs: parsed.appendDeadlineMs,
      });
      // sf_sync_interval_millis has no default of its own, so the journal's
      // checkpoint cadence applies to both.
      expect(parsed.checkpointIntervalMs).toBeUndefined();
      expect(journal.checkpointIntervalMs).toBe(5_000);
    } finally {
      await store.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("accepts reconnect_max_duration_millis=0 as a one-attempt startup budget", async () => {
    // Accepted, as by the Rust and Python clients, and with their meaning: the
    // synchronous startup the key selects makes one attempt and does not
    // retry. Java rejects zero.
    const zero = parseQwpNodeClientConfig(
      "ws::addr=localhost;reconnect_max_duration_millis=0;",
    );
    const reconnect = zero.ingress?.reconnect;
    expect(reconnect).toBeTruthy();
    expect(reconnect ? reconnect.reconnectMaxDurationMs : -1).toBe(0);
    expect(zero.ingress?.initialConnectMode).toBe("sync");
    await expect(
      SenderOptions.fromConfig(
        "ws::addr=localhost:9000;reconnect_max_duration_millis=0;",
      ),
    ).resolves.toBeDefined();

    let attempts = 0;
    const sender = await Sender.fromConfig(
      "ws::addr=offline.example;reconnect_max_duration_millis=0;",
      {
        qwp: {
          webSocket: {
            webSocketFactory: () => {
              attempts++;
              return new RejectingWebSocket() as unknown as QwpWebSocketLike;
            },
          },
        },
      },
    );
    try {
      await expect(sender.connect()).rejects.toMatchObject({
        name: "QwpReconnectExhaustedError",
        attempts: 1,
      });
      expect(attempts).toBe(1);
    } finally {
      await sender.close().catch(() => undefined);
    }
    // A negative budget is still a configuration error.
    expect(() =>
      parseQwpNodeClientConfig(
        "ws::addr=localhost;reconnect_max_duration_millis=-1;",
      ),
    ).toThrow(/reconnect_max_duration_millis must be an integer between 0 and/);
  });

  it("preserves failover=off as an explicit programmatic opt-out", () => {
    const options = parseQwpNodeClientConfig(
      "ws::addr=localhost;failover=off;",
    );

    expect(options.egress?.reconnect).toBe(false);
  });

  it("fails fast on the default persistent initial connection", async () => {
    const directory = await mkdtemp(join(tmpdir(), "qwp-unified-off-"));
    let attempts = 0;
    const client = createQwpNodeClient(
      `ws::addr=offline.example;sf_dir=${directory};sender_pool_max=1;query_pool_min=0;`,
      {
        cluster: {
          webSocketFactory: (_url, { onConnected }) => {
            attempts++;
            onConnected();
            return new RejectingWebSocket() as unknown as QwpWebSocketLike;
          },
        },
      },
    );
    try {
      await expect(client.connect()).rejects.toThrow();
      expect(attempts).toBe(1);
    } finally {
      await client.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("releases what it started when the helper's initial connect fails", async () => {
    // connectQwpNodeClient() never hands the client back on failure, so it
    // owns the teardown. It used to rethrow bare, leaving the orphan drainer
    // connect() had already started to adopt sibling replay slots and hold
    // their advisory locks for the life of the process -- unreachable to any
    // other process and to a retry in this one, with no handle to stop it.
    const directory = await mkdtemp(join(tmpdir(), "qwp-unified-leak-"));
    try {
      // A slot left behind by a crashed producer. The pooled facade always
      // recovers canonical `<sender_id>-<n>` siblings, whatever drain_orphans
      // says, so this is reachable on a plain restart-during-outage.
      const orphan = join(directory, "default-7");
      const seeded = new QwpNodeFileReplayStore({ directory: orphan });
      await seeded.load();
      await seeded.append({ frameSequence: 0n, payload: Uint8Array.of(1) });
      await seeded.close();

      await expect(
        connectQwpNodeClient(
          `ws::addr=offline.example;sf_dir=${directory};sender_pool_max=1;query_pool_min=0;`,
          {
            cluster: {
              webSocketFactory: (_url, { onConnected }) => {
                onConnected();
                return new RejectingWebSocket() as unknown as QwpWebSocketLike;
              },
            },
          },
        ),
      ).rejects.toThrow();

      // Past the point where a still-running drainer reaches the slot, so a
      // leak shows up as a lock nobody can take rather than as a race.
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(await readdir(orphan)).not.toContain(".lock.owner");
      const successor = new QwpNodeFileReplayStore({ directory: orphan });
      await expect(successor.load()).resolves.toEqual([
        { frameSequence: 0n, payload: Uint8Array.of(1) },
      ]);
      await successor.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("cancels an in-flight query prewarm connection during close", async () => {
    let resolveSocket!: (socket: PendingWebSocket) => void;
    const socketCreated = new Promise<PendingWebSocket>((resolve) => {
      resolveSocket = resolve;
    });
    const client = createQwpNodeClient({
      cluster: { url: "ws://localhost:9000" },
      egress: {
        authTimeoutMs: 30_000,
        webSocketFactory: (_url, { onConnected }) => {
          const socket = new PendingWebSocket();
          resolveSocket(socket);
          onConnected();
          return socket as unknown as QwpWebSocketLike;
        },
      },
      pool: {
        senderPoolMin: 0,
        senderPoolMax: 1,
        queryPoolMin: 1,
        queryPoolMax: 1,
        acquireTimeoutMs: 1_000,
      },
    });

    const connecting = client.connect();
    const socket = await socketCreated;
    expect(client.metrics.queries.creating).toBe(1);

    await client.close();

    expect(socket.closeCount).toBe(1);
    expect(socket.readyState).toBe(3);
    expect(client.metrics).toMatchObject({
      closing: true,
      closed: true,
      queries: { total: 0, creating: 0 },
    });
    await expect(connecting).rejects.toThrow();
  });

  it("starts lazy persistent ingress without prewarming egress", async () => {
    const directory = await mkdtemp(join(tmpdir(), "qwp-unified-client-"));
    const attemptedPaths: string[] = [];
    let client: Awaited<ReturnType<typeof connectQwpNodeClient>> | undefined;
    try {
      client = await connectQwpNodeClient(
        `ws::addr=offline.example;sf_dir=${directory};sender_id=producer_1;lazy_connect=on;sender_pool_max=1;`,
        {
          cluster: {
            webSocketFactory: (url, { onConnected }) => {
              attemptedPaths.push(new URL(url).pathname);
              onConnected();
              return new RejectingWebSocket() as unknown as QwpWebSocketLike;
            },
          },
        },
      );

      expect(attemptedPaths).toEqual(["/write/v4"]);
      expect(client.metrics.senders.total).toBe(1);
      expect(client.metrics.queries.total).toBe(0);
      expect(await readdir(directory)).toContain("producer_1-0");
    } finally {
      await client?.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("shuts a store-and-forward pool down during an outage with its frames journalled", async () => {
    // The pooled sender's close drain times out because no server is
    // reachable, but its frames stay in the journal for the next process:
    // shutdown succeeds and the warning says where the frames are.
    const directory = await mkdtemp(join(tmpdir(), "qwp-pool-sf-close-"));
    const warnings: string[] = [];
    try {
      const client = await connectQwpNodeClient(
        `ws::addr=offline.example;sf_dir=${directory};sender_id=producer;lazy_connect=on;sender_pool_max=1;`,
        {
          cluster: {
            webSocketFactory: (_url, { onConnected }) => {
              onConnected();
              return new RejectingWebSocket() as unknown as QwpWebSocketLike;
            },
          },
          ingress: {
            closeFlushTimeoutMs: 50,
            log: (level, message) => {
              if (level === "warn") warnings.push(String(message));
            },
          },
        },
      );
      const sender = await client.borrowSender();
      await sender.table("events").longColumn("value", 42n).atNow();
      await sender.flush();
      await sender.close();

      await expect(client.close()).resolves.toBeUndefined();
      expect(warnings).toEqual([
        expect.stringMatching(
          /^Closing a pooled QWP sender failed: QWP sender close timed out.*remain in the store-and-forward journal/,
        ),
      ]);
      const journal = new QwpNodeFileReplayStore({
        directory: join(directory, "producer-0"),
      });
      await expect(journal.load()).resolves.toHaveLength(1);
      await journal.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("warns about undelivered lazy memory ingress on client shutdown", async () => {
    const attemptedPaths: string[] = [];
    const warnings: string[] = [];
    const client = await connectQwpNodeClient(
      "ws::addr=offline.example;lazy_connect=on;sender_pool_max=1;",
      {
        cluster: {
          webSocketFactory: (url, { onConnected }) => {
            attemptedPaths.push(new URL(url).pathname);
            onConnected();
            return new RejectingWebSocket() as unknown as QwpWebSocketLike;
          },
        },
        ingress: {
          closeFlushTimeoutMs: 0,
          log: (level, message) => {
            if (level === "warn") warnings.push(String(message));
          },
        },
      },
    );
    try {
      expect(attemptedPaths).toEqual(["/write/v4"]);
      expect(client.metrics.senders.total).toBe(1);
      expect(client.metrics.queries.total).toBe(0);
      const sender = await client.borrowSender();
      await sender.table("events").longColumn("value", 42n).atNow();
      await sender.flush();
      expect(sender.metrics.totalRowsPublished).toBe(1);
      await sender.close();
    } finally {
      vi.useFakeTimers();
      try {
        // Shutdown itself succeeds, as in the Java, Rust and Python pools;
        // the frames it could not send are reported as a warning.
        const closing = expect(client.close()).resolves.toBeUndefined();
        await vi.advanceTimersByTimeAsync(5_001);
        await closing;
      } finally {
        vi.useRealTimers();
      }
    }
    expect(warnings).toEqual([
      expect.stringMatching(
        /^Closing a pooled QWP sender failed: QWP sender close timed out.*pending data may be lost$/,
      ),
    ]);
  });

  it("lets a typed startup mode win over the connect string", () => {
    // QWP.md documents `initialConnectMode` as the typed spelling of
    // `initial_connect_retry`, and a typed value wins -- with a journal too,
    // which has no startup policy of its own.
    for (const suffix of ["", "initial_connect_retry=off;"]) {
      const resolved = parseQwpNodeClientConfig(
        `ws::addr=localhost;sf_dir=/tmp/qwp;${suffix}`,
        { ingress: { initialConnectMode: "async" } },
      );
      expect(resolved.ingress?.initialConnectMode).toBe("async");
    }

    // Without a typed override the connect string still decides.
    const fromString = parseQwpNodeClientConfig(
      "ws::addr=localhost;sf_dir=/tmp/qwp;initial_connect_retry=sync;",
    );
    expect(fromString.ingress?.initialConnectMode).toBe("sync");
  });

  it("rejects lazy startup conflicts before constructing the client", async () => {
    expect(() =>
      parseQwpNodeClientConfig(
        "ws::addr=localhost;lazy_connect=on;initial_connect_retry=sync;sf_dir=/tmp/qwp;",
      ),
    ).toThrow(/lazyConnect requires.*initialConnectMode='async'/);
    expect(() =>
      parseQwpNodeClientConfig(
        "ws::addr=localhost;lazy_connect=on;query_pool_min=1;sf_dir=/tmp/qwp;",
      ),
    ).toThrow(/lazyConnect requires queryPoolMin=0/);
    expect(() =>
      createQwpNodeClient({
        cluster: { url: "ws://localhost:9000" },
        ingress: {
          initialConnectMode: "sync",
          storeAndForward: { directory: "/tmp/qwp" },
        },
        lazyConnect: true,
      }),
    ).toThrow(/lazyConnect requires.*initialConnectMode='async'/);
    const memoryOptions = parseQwpNodeClientConfig(
      "ws::addr=localhost;lazy_connect=on;",
    );
    expect(memoryOptions.ingress.storeAndForward).toBeUndefined();
    // The async mode alone selects a background start, so the returned
    // options carry no adapter-internal flag beside it.
    expect(memoryOptions.ingress?.initialConnectMode).toBe("async");
    expect(memoryOptions.ingress).not.toHaveProperty(
      "backgroundStoreAndForward",
    );
    const client = createQwpNodeClient({
      cluster: { url: "ws://localhost:9000" },
      lazyConnect: true,
      pool: { senderPoolMin: 0 },
    });
    expect(client.metrics.senders.minimum).toBe(0);
    await client.close();
  });

  it("reads lazy_connect and initial_connect_retry as the Java and Rust parsers do", () => {
    // The Java, Rust and Python docs all spell the flag lazy_connect=true,
    // which this parser used to reject; Rust also ignores case for both keys,
    // and Java for initial_connect_retry.
    for (const flag of ["on", "true", "ON", "True"]) {
      expect(
        parseQwpNodeClientConfig(`ws::addr=localhost;lazy_connect=${flag};`)
          .lazyConnect,
      ).toBe(true);
    }
    for (const flag of ["off", "false", "OFF", "False"]) {
      expect(
        parseQwpNodeClientConfig(`ws::addr=localhost;lazy_connect=${flag};`)
          .lazyConnect,
      ).toBe(false);
    }
    expect(() =>
      parseQwpNodeClientConfig("ws::addr=localhost;lazy_connect=yes;"),
    ).toThrow(
      "Invalid lazy_connect: 'yes', accepted values: 'on', 'off', 'true', 'false'",
    );

    for (const [value, mode] of [
      ["ASYNC", "async"],
      ["Sync", "sync"],
      ["On", "sync"],
      ["TRUE", "sync"],
      ["Off", "off"],
      ["false", "off"],
    ] as const) {
      expect(
        parseQwpNodeClientConfig(
          `ws::addr=localhost;initial_connect_retry=${value};`,
        ).ingress?.initialConnectMode,
      ).toBe(mode);
    }
    expect(() =>
      parseQwpNodeClientConfig(
        "ws::addr=localhost;initial_connect_retry=later;",
      ),
    ).toThrow(
      "Invalid initial_connect_retry: 'later', accepted values: 'on', 'off', 'true', 'false', 'sync', 'async'",
    );

    // The lazy_connect conflict check reads the parsed mode, so it is
    // case-insensitive as well.
    expect(() =>
      parseQwpNodeClientConfig(
        "ws::addr=localhost;lazy_connect=true;initial_connect_retry=SYNC;",
      ),
    ).toThrow(/lazyConnect requires.*initialConnectMode='async'/);
    expect(
      parseQwpNodeClientConfig(
        "ws::addr=localhost;lazy_connect=TRUE;initial_connect_retry=Async;",
      ).ingress?.initialConnectMode,
    ).toBe("async");
  });

  it("lets a typed lazyConnect override the connect string", () => {
    // The overrides take the client's own sections, lazyConnect included, and
    // a typed value wins over the key in either direction.
    const typed = parseQwpNodeClientConfig("ws::addr=localhost;", {
      lazyConnect: true,
    });
    expect(typed.lazyConnect).toBe(true);
    expect(typed.ingress?.initialConnectMode).toBe("async");
    expect(typed.pool?.queryPoolMin).toBe(0);

    const disabled = parseQwpNodeClientConfig(
      "ws::addr=localhost;lazy_connect=on;",
      { lazyConnect: false },
    );
    expect(disabled.lazyConnect).toBe(false);
    expect(disabled.ingress?.initialConnectMode).toBe("off");
  });

  it("leaves lazy_connect to the pooled client", async () => {
    // The Java QuestDB facade and the Rust and Python pools apply
    // lazy_connect; their standalone senders accept it and ignore it.
    const log = () => undefined;
    const memory = qwpConfig(
      await SenderOptions.fromConfig(
        "ws::addr=localhost:9000;lazy_connect=on;",
        {
          log,
        },
      ),
    );
    // A Sender resolves to its ingress options alone, and lazy_connect left
    // their startup policy at its fail-fast default.
    expect(memory?.initialConnectMode).toBe("off");

    const persistent = qwpConfig(
      await SenderOptions.fromConfig(
        "ws::addr=localhost:9000;lazy_connect=on;sf_dir=/tmp/qwp-lazy-sender;",
        { log },
      ),
    );
    expect(persistent?.storeAndForward).toBeDefined();
    expect(persistent?.initialConnectMode).toBe("off");

    // Ignored, so it neither suppresses the reconnect promotion nor conflicts
    // with the keys the pooled client's lazy contract rejects.
    expect(
      qwpConfig(
        await SenderOptions.fromConfig(
          "ws::addr=localhost:9000;lazy_connect=on;reconnect_max_duration_millis=1000;",
          { log },
        ),
      )?.initialConnectMode,
    ).toBe("sync");
    expect(
      qwpConfig(
        await SenderOptions.fromConfig(
          "ws::addr=localhost:9000;lazy_connect=on;query_pool_min=1;initial_connect_retry=sync;",
          { log },
        ),
      )?.initialConnectMode,
    ).toBe("sync");

    // Its value is still validated, like every key in the shared vocabulary.
    await expect(
      SenderOptions.fromConfig("ws::addr=localhost:9000;lazy_connect=maybe;", {
        log,
      }),
    ).rejects.toThrow(/Invalid lazy_connect: 'maybe'/);

    // The pooled client keeps applying it.
    expect(
      parseQwpNodeClientConfig("ws::addr=localhost;lazy_connect=on;").ingress
        ?.initialConnectMode,
    ).toBe("async");
  });

  it("resolves typed startup overrides against the connect string", () => {
    // A typed initialConnectMode wins over the string, with a journal too.
    const typedOverride = parseQwpNodeClientConfig(
      "ws::addr=localhost;sf_dir=/tmp/qwp;",
      { ingress: { initialConnectMode: "async" } },
    );
    expect(typedOverride.ingress?.initialConnectMode).toBe("async");
    expect(
      parseQwpNodeClientConfig(
        "ws::addr=localhost;initial_connect_retry=sync;",
        { ingress: { initialConnectMode: "off" } },
      ).ingress?.initialConnectMode,
    ).toBe("off");

    // Promotion reads the reconnect policy the session will run: the string's
    // keys with a typed `reconnect` merged over them field by field.
    expect(
      parseQwpNodeClientConfig("ws::addr=localhost;", {
        ingress: { reconnect: { reconnectMaxDurationMs: 30_000 } },
      }).ingress?.initialConnectMode,
    ).toBe("sync");
    expect(
      parseQwpNodeClientConfig("ws::addr=localhost;", {
        ingress: { reconnect: { onEvent: () => undefined } },
      }).ingress?.initialConnectMode,
    ).toBe("off");
    // An observer keeps the budget the string tuned, and the sync startup
    // that budget selects.
    const onEvent = (): void => undefined;
    const observed = parseQwpNodeClientConfig(
      "ws::addr=localhost;reconnect_max_duration_millis=30000;max_frame_rejections=8;",
      { ingress: { reconnect: { onEvent } } },
    );
    expect(observed.ingress?.initialConnectMode).toBe("sync");
    expect(observed.ingress?.reconnect).toEqual({
      reconnectMaxDurationMs: 30_000,
      maxFrameRejections: 8,
      onEvent,
    });
    // A typed field wins over the key that sets it.
    expect(
      parseQwpNodeClientConfig(
        "ws::addr=localhost;reconnect_max_duration_millis=30000;",
        {
          ingress: {
            reconnect: { reconnectMaxDurationMs: 1_000, onEvent: undefined },
          },
        },
      ).ingress?.reconnect,
    ).toEqual({ reconnectMaxDurationMs: 1_000 });
    // `false` still disables reconnecting.
    expect(
      parseQwpNodeClientConfig(
        "ws::addr=localhost;reconnect_max_duration_millis=30000;",
        { ingress: { reconnect: false } },
      ).ingress,
    ).toMatchObject({ reconnect: false, initialConnectMode: "off" });

    // Typed values are validated up front, and lazyConnect needs reconnect.
    expect(() =>
      parseQwpNodeClientConfig("ws::addr=localhost;", {
        ingress: { initialConnectMode: "later" as never },
      }),
    ).toThrow("ingress.initialConnectMode must be 'off', 'sync', or 'async'");
    expect(() =>
      parseQwpNodeClientConfig("ws::addr=localhost;lazy_connect=on;", {
        ingress: { reconnect: false },
      }),
    ).toThrow(
      "conflicting configuration: lazyConnect requires ingress reconnect",
    );
  });

  it("validates ingress, egress, pool, and shared conflicts up front", () => {
    expect(() =>
      parseQwpNodeClientConfig("ws::addr=localhost;auto_flush=perhaps;"),
    ).toThrow(/Invalid auto_flush/);
    expect(() =>
      parseQwpNodeClientConfig("ws::addr=localhost;compression_level=23;"),
    ).toThrow(/compression_level must be an integer between 1 and 22/);
    expect(() =>
      parseQwpNodeClientConfig(
        "ws::addr=localhost;sender_pool_min=3;sender_pool_max=2;",
      ),
    ).toThrow(/senderPoolMin cannot exceed senderPoolMax/);
    expect(() =>
      parseQwpNodeClientConfig(
        "ws::addr=localhost;username=admin;password=secret;token=oidc;",
      ),
    ).toThrow(/cannot be combined/);
    expect(() =>
      parseQwpNodeClientConfig(
        "ws::addr=localhost;username=alice:admin;password=secret;",
      ),
    ).toThrow("QWP Basic authentication username cannot contain ':'");
    expect(() =>
      parseQwpNodeClientConfig(
        "ws::addr=localhost;failover=off;failover_backoff_initial_ms=1000;failover_backoff_max_ms=10;",
      ),
    ).toThrow(/maximum backoff/);
    expect(() =>
      parseQwpNodeClientConfig("ws::addr=localhost;tls_verify=unsafe_off;"),
    ).toThrow(/only supported by the wss schema/);
  });

  it("validates egress bounds against the egress defaults, not the ingress ones", () => {
    // validateReconnectBounds() filled the unset side from the ingress pair
    // (100/5000) for both sessions, while the egress connection uses 50/1000.
    // It therefore accepted strings the egress session then refused with a
    // RangeError at the first borrowQuery(), and refused legal ones outright.
    expect(() =>
      parseQwpNodeClientConfig(
        "ws::addr=localhost;failover_backoff_initial_ms=2000;",
      ),
    ).toThrow(/QWP egress failover maximum backoff/);
    // 75ms clears the real egress initial default of 50ms, so it is legal.
    expect(() =>
      parseQwpNodeClientConfig(
        "ws::addr=localhost;failover_backoff_max_ms=75;",
      ),
    ).not.toThrow();
    // The ingress pair is unchanged.
    expect(() =>
      parseQwpNodeClientConfig(
        "ws::addr=localhost;reconnect_initial_backoff_millis=6000;",
      ),
    ).toThrow(/QWP ingress reconnect maximum backoff/);
    // QwpEgressSession requires a positive drain bound, so accepting zero here
    // only moved the RangeError to the first query and named a field the
    // connect string never mentions.
    expect(() =>
      parseQwpNodeClientConfig("ws::addr=localhost;query_close_timeout_ms=0;"),
    ).toThrow(/query_close_timeout_ms/);
    expect(() =>
      parseQwpNodeClientConfig("ws::addr=localhost;query_close_timeout_ms=1;"),
    ).not.toThrow();
  });

  it("accepts a zero backoff for egress failover only, as QWP.md documents", () => {
    // A connected ingress session retries without limit, so a zero reconnect
    // backoff would be a hot loop. failover_max_attempts bounds an egress
    // episode, and the Java and Rust clients accept a zero failover backoff.
    for (const key of [
      "reconnect_initial_backoff_millis",
      "reconnect_max_backoff_millis",
    ]) {
      expect(() =>
        parseQwpNodeClientConfig(`ws::addr=localhost;${key}=0;`),
      ).toThrow(`${key} must be an integer between 1 and`);
    }
    expect(
      parseQwpNodeClientConfig(
        "ws::addr=localhost;failover_backoff_initial_ms=0;failover_backoff_max_ms=0;",
      ).egress?.reconnect,
    ).toMatchObject({ failoverBackoffInitialMs: 0, failoverBackoffMaxMs: 0 });
  });

  it("parses the default query timeout, where zero means none", () => {
    // The key Java's QuestDB facade reads. Rejected as unknown, a connect
    // string written for it failed here before any query ran.
    expect(
      parseQwpNodeClientConfig("ws::addr=localhost;query_timeout_ms=0;").egress
        ?.queryTimeoutMs,
    ).toBe(0);
    expect(
      parseQwpNodeClientConfig("ws::addr=localhost;").egress?.queryTimeoutMs,
    ).toBeUndefined();
    expect(() =>
      parseQwpNodeClientConfig("ws::addr=localhost;query_timeout_ms=-1;"),
    ).toThrow(/query_timeout_ms must be an integer between 0 and/);
    expect(() =>
      parseQwpNodeClientConfig("ws::addr=localhost;query_timeout_ms=1.5;"),
    ).toThrow(/Invalid query_timeout_ms/);
    // The typed override wins over the key.
    expect(
      parseQwpNodeClientConfig("ws::addr=localhost;query_timeout_ms=100;", {
        egress: { queryTimeoutMs: 200 },
      }).egress?.queryTimeoutMs,
    ).toBe(200);
  });

  it("rejects a compression level that cannot reach the wire", () => {
    // compression defaults to raw, which sends no accept-encoding header, so a
    // level on its own parsed, validated its range, and then provably did
    // nothing.
    expect(() =>
      parseQwpNodeClientConfig("ws::addr=localhost;compression_level=9;"),
    ).toThrow(/compression_level requires compression/);
    expect(() =>
      parseQwpNodeClientConfig(
        "ws::addr=localhost;compression=raw;compression_level=9;",
      ),
    ).toThrow(
      /compression_level requires compression=zstd or compression=auto/,
    );
    const zstd = parseQwpNodeClientConfig(
      "ws::addr=localhost;compression=zstd;compression_level=9;",
    );
    expect(zstd.egress).toMatchObject({
      compression: "zstd",
      compressionLevel: 9,
    });
    const auto = parseQwpNodeClientConfig(
      "ws::addr=localhost;compression=auto;compression_level=9;",
    );
    expect(auto.egress).toMatchObject({
      compression: "auto",
      compressionLevel: 9,
    });
  });

  it("validates the string before applying explicit programmatic overrides", () => {
    const options = parseQwpNodeClientConfig(
      "ws::addr=localhost;target=primary;query_pool_max=2;",
      {
        egress: { target: "replica" },
        pool: { queryPoolMax: 6 },
      },
    );
    expect(options.egress.target).toBe("replica");
    expect(options.pool?.queryPoolMax).toBe(6);

    expect(() =>
      parseQwpNodeClientConfig("ws::addr=localhost;compression_level=99;", {
        egress: { compressionLevel: 1 },
      }),
    ).toThrow(/compression_level/);
  });

  it("ignores explicitly undefined values in a typed override", () => {
    // Typed overrides are spread over the parsed values, so an `undefined`
    // key erased whatever the connect string had set and silently reverted the
    // option to its built-in default. `exactOptionalPropertyTypes` is off, so
    // `{ autoFlushRows: config.rows }` with an unset `config.rows` is exactly
    // this shape and cannot mean anything else.
    const connectString =
      "ws::addr=localhost;auto_flush_rows=5000;auto_flush_interval=7000;" +
      "error_inbox_capacity=512;query_pool_max=6;";
    const baseline = parseQwpNodeClientConfig(connectString);
    expect(baseline.ingress).toMatchObject({
      autoFlushRows: 5000,
      autoFlushIntervalMs: 7000,
    });

    const overridden = parseQwpNodeClientConfig(connectString, {
      ingress: {
        autoFlushRows: undefined,
        autoFlushIntervalMs: undefined,
        errorInboxCapacity: undefined,
      },
      pool: { queryPoolMax: undefined },
    });
    expect(overridden.ingress).toMatchObject({
      autoFlushRows: 5000,
      autoFlushIntervalMs: 7000,
    });
    expect(overridden.ingress?.errorInboxCapacity).toBe(512);
    expect(overridden.pool?.queryPoolMax).toBe(6);

    // A value that is actually supplied still wins.
    expect(
      parseQwpNodeClientConfig(connectString, {
        ingress: { autoFlushRows: 10 },
      }).ingress?.autoFlushRows,
    ).toBe(10);
  });

  it("accepts the object form and a string in the same facade", async () => {
    const typed: QwpNodeClientOptions = {
      cluster: { url: "ws://localhost:9000" },
      pool: { senderPoolMin: 0, queryPoolMin: 0 },
    };
    const objectClient = createQwpNodeClient(typed);
    const stringClient = createQwpNodeClient(
      "ws::addr=localhost;sender_pool_min=0;query_pool_min=0;",
    );
    expect(objectClient.metrics.senders.minimum).toBe(0);
    expect(stringClient.metrics.queries.minimum).toBe(0);
    await Promise.all([objectClient.close(), stringClient.close()]);
  });

  it("derives both sides from a typed cluster", () => {
    // A cluster URL may be an origin, a reverse-proxy base path, or an
    // existing route; each side derives its own and keeps the query.
    const { ingress, egress } = resolveQwpNodeClientSides({
      cluster: {
        url: "wss://node-a.example/qdb?tenant=blue",
        failoverUrls: ["wss://node-b.example/qdb/read/v1?tenant=blue"],
        authorization: "Bearer shared",
        connectTimeoutMs: 1_000,
      },
      ingress: { autoFlushRows: 10, connectTimeoutMs: 2_000 },
      egress: { compression: "zstd" },
    });
    expect(String(ingress.url)).toBe(
      "wss://node-a.example/qdb/write/v4?tenant=blue",
    );
    expect(ingress.failoverUrls?.map(String)).toEqual([
      "wss://node-b.example/qdb/write/v4?tenant=blue",
    ]);
    expect(String(egress.url)).toBe(
      "wss://node-a.example/qdb/read/v1?tenant=blue",
    );
    // Shared settings reach both sides; a side's own value wins for it alone.
    expect(ingress).toMatchObject({
      authorization: "Bearer shared",
      autoFlushRows: 10,
      connectTimeoutMs: 2_000,
    });
    expect(egress).toMatchObject({
      authorization: "Bearer shared",
      compression: "zstd",
      connectTimeoutMs: 1_000,
    });
  });

  it("rejects misplaced and unknown client sections", () => {
    // Endpoints and authentication are configured once, under cluster.
    expect(() =>
      createQwpNodeClient({
        cluster: { url: "ws://localhost:9000" },
        ingress: { authorization: "Bearer other" },
      } as never),
    ).toThrow(
      "ingress.authorization must be configured once under cluster.authorization",
    );
    expect(() =>
      createQwpNodeClient({
        cluster: { url: "ws://localhost:9000" },
        egress: { url: "ws://elsewhere:9000/read/v1" },
      } as never),
    ).toThrow("egress.url must be configured once under cluster.url");
    expect(() => createQwpNodeClient({ ingress: {} } as never)).toThrow(
      "QWP client configuration requires cluster",
    );
    // A section from an earlier shape of these options would drop every
    // setting inside it without a word, so it is rejected by name.
    expect(() =>
      createQwpNodeClient({
        cluster: { url: "ws://localhost:9000" },
        ingressSession: { ackTimeoutMs: 1_000 },
      } as never),
    ).toThrow("unknown QWP client section 'ingressSession'");
    expect(() =>
      parseQwpNodeClientConfig("ws::addr=localhost;", {
        webSocket: { clientId: "probe" },
      } as never),
    ).toThrow("unknown QWP client override section 'webSocket'");
  });

  it("rejects duplicate and unknown active keys", () => {
    expect(() =>
      parseQwpNodeClientConfig(
        "ws::addr=db-a;addr=db-b;target=primary;target=replica;",
      ),
    ).toThrow(/Duplicate.*target/);
    expect(() =>
      parseQwpNodeClientConfig("ws::addr=localhost;made_up=1;"),
    ).toThrow(/unknown configuration key: made_up/);
  });

  it("accepts and validates the remaining Java QWP configuration keys", () => {
    const trustStore = "test/certs/ca/ca.crt";
    const options = parseQwpNodeClientConfig(
      `wss::addr=localhost;tls_roots=${trustStore};` +
        "connection_listener_inbox_capacity=7;error_inbox_capacity=32;" +
        "max_name_len=512;sender_id=producer_1;sf_max_segment_bytes=8m;" +
        "sf_max_total_bytes=64m;sf_append_deadline_millis=1234;",
    );
    expect(options.cluster.agent).toBeDefined();
    expect(options.ingress?.maxNameLength).toBe(512);
    expect(options.ingress.senderId).toBe("producer_1");
    expect(options.ingress).toMatchObject({
      maxBatchSizeBytes: 8 * 1024 * 1024,
      memoryReplayMaxBytes: 64 * 1024 * 1024,
      memoryReplayAppendDeadlineMs: 1234,
      connectionListenerInboxCapacity: 7,
      errorInboxCapacity: 32,
    });

    expect(() =>
      parseQwpNodeClientConfig(
        `wss::addr=localhost;tls_roots=${trustStore};tls_roots_password=secret;`,
      ),
    ).toThrow(/tls_roots_password.*PEM-encoded CA certificates/);
    expect(() =>
      parseQwpNodeClientConfig(
        `wss::addr=localhost;tls_roots=${trustStore};tls_verify=unsafe_off;`,
      ),
    ).toThrow(/cannot be combined/);
    expect(() =>
      parseQwpNodeClientConfig("ws::addr=localhost;max_name_len=15;"),
    ).toThrow(/max_name_len/);
    expect(() =>
      parseQwpNodeClientConfig("ws::addr=localhost;sender_id=bad.name;"),
    ).toThrow(/sender_id/);
    expect(() =>
      parseQwpNodeClientConfig("ws::addr=localhost;error_inbox_capacity=15;"),
    ).toThrow(/error_inbox_capacity/);
  });

  it("routes query sessions by target and zone and leaves writes to the primary", () => {
    // Writes can only land on the primary: a replica, or a primary still
    // catching up, answers the /write/v4 upgrade with 421 and the ingress
    // sweep moves on. Copying both keys onto ingress as well made
    // target=replica, the usual read-scaling setting, refuse the primary the
    // sweep had found, so a pooled client's senders had nowhere to connect.
    const options = parseQwpNodeClientConfig(
      "ws::addr=db-a.example:9000,db-b.example:9000;target=replica;zone=eu-west-1a;",
    );

    expect(options.egress).toMatchObject({
      target: "replica",
      zone: "eu-west-1a",
    });
    const { ingress, egress } = resolveQwpNodeClientSides(options);
    expect(egress).toMatchObject({ target: "replica", zone: "eu-west-1a" });
    for (const resolved of [options.ingress, ingress]) {
      expect(resolved).not.toHaveProperty("target");
      expect(resolved).not.toHaveProperty("zone");
    }
  });

  it("rejects routing where only ingress would read it", () => {
    // The option types have no such fields, and the cluster's settings reach
    // ingress too; a JavaScript caller learns why rather than having the
    // routing request dropped.
    for (const [overrides, message] of [
      [{ ingress: { target: "primary" } }, "ingress.target is not an ingress"],
      [{ ingress: { zone: "eu-west-1a" } }, "ingress.zone is not an ingress"],
      [{ cluster: { target: "replica" } }, "cluster.target is not an ingress"],
    ] as const) {
      expect(() =>
        parseQwpNodeClientConfig("ws::addr=localhost;", overrides as never),
      ).toThrow(message);
    }
    expect(() =>
      createQwpNodeClient({
        cluster: { url: "ws://localhost:9000" },
        ingress: { target: "replica" },
      } as never),
    ).toThrow(
      "ingress.target is not an ingress option: QuestDB accepts writes on the primary alone, so target routes query sessions only; set it under egress instead",
    );
  });

  it("keeps requestDurableAck on ingress", () => {
    // Durable ACK is negotiated on /write/v4 only. As a shared webSocket
    // override it also reached egress, whose upgrade then demanded an
    // x-qwp-durable-ack response header that /read/v1 never sends -- every
    // pooled query session failed to connect with
    // QwpDurableAckUnavailableError while ingress worked fine. The typed
    // override therefore has an ingress section of its own.
    const overridden = parseQwpNodeClientConfig("ws::addr=localhost:9000;", {
      ingress: { requestDurableAck: true },
    });
    expect(overridden.ingress.requestDurableAck).toBe(true);
    expect(overridden.egress).not.toHaveProperty("requestDurableAck");

    // A typed value wins over the connect-string key, as every typed one does.
    expect(
      parseQwpNodeClientConfig(
        "ws::addr=localhost:9000;request_durable_ack=on;",
        { ingress: { requestDurableAck: false } },
      ).ingress.requestDurableAck,
    ).toBe(false);

    // The connect-string key has always been ingress-only.
    const fromString = parseQwpNodeClientConfig(
      "ws::addr=localhost:9000;request_durable_ack=on;",
    );
    expect(fromString.ingress.requestDurableAck).toBe(true);
    expect(fromString.egress).not.toHaveProperty("requestDurableAck");

    // As in the Java and Rust clients, the keepalive requests nothing: it is
    // carried as set, and the sender ignores it unless durable ACK is on. Both
    // strings below are ones those clients accept.
    const keepaliveOnly = parseQwpNodeClientConfig(
      "ws::addr=localhost:9000;durable_ack_keepalive_interval_millis=10;",
    );
    expect(keepaliveOnly.ingress.requestDurableAck).toBeUndefined();
    expect(keepaliveOnly.ingress.durableAckKeepaliveMs).toBe(10);
    expect(keepaliveOnly.egress).not.toHaveProperty("requestDurableAck");

    const keepaliveOff = parseQwpNodeClientConfig(
      "ws::addr=localhost:9000;request_durable_ack=off;durable_ack_keepalive_interval_millis=10;",
    );
    expect(keepaliveOff.ingress.requestDurableAck).toBe(false);
    expect(keepaliveOff.ingress.durableAckKeepaliveMs).toBe(10);

    // Shared cluster overrides still reach both sides, and the request stays
    // on ingress once the sides are resolved.
    const shared = resolveQwpNodeClientSides(
      parseQwpNodeClientConfig("ws::addr=localhost:9000;", {
        cluster: { clientId: "probe" },
        ingress: { requestDurableAck: true },
      }),
    );
    expect(shared.ingress).toMatchObject({
      clientId: "probe",
      requestDurableAck: true,
    });
    expect(shared.egress.clientId).toBe("probe");
    expect(shared.egress).not.toHaveProperty("requestDurableAck");
  });

  it("keeps ownedBy on ingress", async () => {
    // An owner is named on /write/v4 only: a query session creates nothing,
    // and the Java client's query client accepts the key as an ingress one.
    const fromString = parseQwpNodeClientConfig(
      "ws::addr=localhost:9000;owned_by=café team;",
    );
    expect(fromString.ingress.ownedBy).toBe("café team");
    expect(fromString.egress).not.toHaveProperty("ownedBy");
    const sides = resolveQwpNodeClientSides(fromString);
    expect(sides.ingress.ownedBy).toBe("café team");
    expect(sides.egress).not.toHaveProperty("ownedBy");

    // A typed value wins over the key, as every typed one does.
    expect(
      parseQwpNodeClientConfig("ws::addr=localhost:9000;owned_by=team_a;", {
        ingress: { ownedBy: "team_b" },
      }).ingress.ownedBy,
    ).toBe("team_b");

    expect(
      parseQwpNodeClientConfig("ws::addr=localhost:9000;owned_by=team_a;", {
        ingress: { ownedBy: undefined },
      }).ingress.ownedBy,
    ).toBe("team_a");

    // The key, taken verbatim, must still name an owner, even with an override.
    expect(() =>
      parseQwpNodeClientConfig("ws::addr=localhost:9000;owned_by=  ;", {
        ingress: { ownedBy: "team_b" },
      }),
    ).toThrow("owned_by must not be empty or blank");
    expect(() =>
      parseQwpNodeClientConfig("ws::addr=localhost:9000;owned_by=;"),
    ).toThrow("value is not set for 'owned_by'");
    expect(() =>
      parseQwpNodeClientConfig("ws::addr=localhost:9000;", {
        ingress: { ownedBy: " " },
      }),
    ).toThrow("ingress.ownedBy must not be empty or blank");
    expect(() =>
      createQwpNodeClient({
        cluster: { url: "ws://localhost:9000" },
        ingress: { ownedBy: "" },
      }),
    ).toThrow("ingress.ownedBy must not be empty or blank");

    // Spelled again through the headers escape hatch, whichever section
    // carries the header, it is rejected when the client is created, naming
    // the owner as the caller spelled it.
    const conflict = (option: string) =>
      `an X-QWP-Owned-By header cannot be combined with the '${option}' option`;
    expect(() =>
      createQwpNodeClient({
        cluster: {
          url: "ws://localhost:9000",
          headers: { "x-qwp-owned-by": "team_b" },
        },
        ingress: { ownedBy: "team_a" },
      }),
    ).toThrow(conflict("ingress.ownedBy"));
    expect(() =>
      parseQwpNodeClientConfig("ws::addr=localhost:9000;owned_by=team_a;", {
        ingress: { headers: { "X-QWP-Owned-By": "team_b" } },
      }),
    ).toThrow(conflict("owned_by"));
    expect(() =>
      createQwpNodeClient("ws::addr=localhost:9000;owned_by=team_a;", {
        cluster: { headers: { "x-qwp-owned-by": "team_b" } },
      }),
    ).toThrow(conflict("owned_by"));
    expect(() =>
      parseQwpNodeClientConfig("ws::addr=localhost:9000;owned_by=team_a;", {
        ingress: {
          ownedBy: "team_c",
          headers: { "X-QWP-Owned-By": "team_b" },
        },
      }),
    ).toThrow(conflict("ingress.ownedBy"));
    // Ingress headers replace the cluster's, so ingress never sends a header
    // they leave out.
    const client = createQwpNodeClient({
      cluster: {
        url: "ws://localhost:9000",
        headers: { "X-QWP-Owned-By": "team_b" },
      },
      ingress: { ownedBy: "team_a", headers: { "X-Trace": "1" } },
    });
    await client.close();
  });

  it("routes a Sender's owned_by and typed ownedBy to ingress", async () => {
    expect(
      qwpConfig(
        await SenderOptions.fromConfig(
          "wss::addr=localhost:9000;owned_by=team_a;",
        ),
      )?.ownedBy,
    ).toBe("team_a");
    expect(
      qwpConfig(
        await SenderOptions.fromConfig("ws::addr=localhost:9000;", {
          qwp: { webSocket: { ownedBy: "team_b" } },
        }),
      )?.ownedBy,
    ).toBe("team_b");
    // A Sender is an ingress client, so the key raises no ignored-key warning.
    const log = vi.fn();
    await SenderOptions.fromConfig("ws::addr=localhost:9000;owned_by=t;", {
      log,
    });
    expect(log).not.toHaveBeenCalled();
  });

  it("routes a Sender's typed requestDurableAck to ingress", async () => {
    // qwp.webSocket is a Sender's ingress section, so it may carry the
    // request. Spread into the transport settings both sides share, it would
    // never reach the ingress upgrade.
    const resolved = qwpConfig(
      await SenderOptions.fromConfig("ws::addr=localhost:9000;", {
        qwp: { webSocket: { requestDurableAck: true, clientId: "probe" } },
      }),
    );
    expect(resolved?.requestDurableAck).toBe(true);
    expect(resolved?.clientId).toBe("probe");
  });

  it("merges a Sender's typed reconnect over the string's keys", async () => {
    const onEvent = (): void => undefined;
    const resolved = qwpConfig(
      await SenderOptions.fromConfig(
        "ws::addr=localhost:9000;reconnect_max_duration_millis=60000;",
        { qwp: { webSocket: { reconnect: { onEvent } } } },
      ),
    );
    expect(resolved?.reconnect).toEqual({
      reconnectMaxDurationMs: 60_000,
      onEvent,
    });
    expect(resolved?.initialConnectMode).toBe("sync");
  });

  it("validates cluster authorities and supports bracketed IPv6", () => {
    const options = parseQwpNodeClientConfig(
      "ws::addr=[::1],[2001:db8::2]:9443;sender_pool_min=0;query_pool_min=0;",
    );
    const { ingress, egress } = resolveQwpNodeClientSides(options);
    expect(String(ingress.url)).toBe("ws://[::1]:9000/write/v4");
    expect(egress.failoverUrls?.map(String)).toEqual([
      "ws://[2001:db8::2]:9443/read/v1",
    ]);
    for (const address of ["host:", "host:0", "host:65536", "::1"]) {
      expect(() => parseQwpNodeClientConfig(`ws::addr=${address};`)).toThrow(
        /Invalid QWP cluster address/,
      );
    }
  });

  it("keeps endpoint credentials out of the address rejection", async () => {
    // `addr` is host[:port], so userinfo in it is always rejected -- but the
    // rejection interpolated the whole entry, and a connect string is parsed
    // at startup, where that message is what configuration logging writes out.
    // The client already strips userinfo from endpoints reaching failover
    // errors, reconnect events and the browser bootstrap's own validation
    // errors; this is the connect-string half of the same rule.
    const secret = "sup3rs3cr3t";
    for (const [address, survives] of [
      [`admin:${secret}@localhost:9000`, "localhost:9000"],
      [`admin:${secret}@localhost`, "localhost"],
      // The rejected entry is the one named, not the healthy one beside it.
      [`localhost:9000,admin:${secret}@other:9000`, "other:9000"],
      [` admin:${secret}@localhost:9000`, "localhost:9000"],
    ] as const) {
      let thrown: unknown;
      try {
        parseQwpNodeClientConfig(`ws::addr=${address};`);
      } catch (error) {
        thrown = error;
      }
      expect(thrown, `${address} was accepted`).toBeInstanceOf(Error);
      const message = (thrown as Error).message;
      expect(message).toMatch(/Invalid QWP cluster address/);
      expect(message, `leaked through ${address}`).not.toContain(secret);
      // The part that makes the error actionable survives.
      expect(message).toContain(survives);
    }

    // A Sender reaches the same parser, so the same message reaches its caller.
    await expect(
      Sender.fromConfig(`ws::addr=admin:${secret}@localhost:9000;`),
    ).rejects.toThrow(
      expect.objectContaining({
        message: expect.not.stringContaining(secret),
      }),
    );
  });

  it("merges a typed egress reconnect over the string's failover keys", () => {
    const onEvent = (): void => undefined;
    expect(
      parseQwpNodeClientConfig(
        "ws::addr=localhost;failover_max_attempts=3;failover_backoff_max_ms=200;",
        { egress: { reconnect: { failoverBackoffMaxMs: 400, onEvent } } },
      ).egress?.reconnect,
    ).toEqual({
      failoverMaxAttempts: 3,
      failoverBackoffMaxMs: 400,
      onEvent,
    });
    // `false` on either side disables failover, and a typed object enables a
    // policy the string disabled.
    expect(
      parseQwpNodeClientConfig("ws::addr=localhost;failover_max_attempts=3;", {
        egress: { reconnect: false },
      }).egress?.reconnect,
    ).toBe(false);
    expect(
      parseQwpNodeClientConfig("ws::addr=localhost;failover=off;", {
        egress: { reconnect: { onEvent } },
      }).egress?.reconnect,
    ).toEqual({ onEvent });
  });

  it("bounds typed reconnect backoffs across config and client paths", async () => {
    const timerCeiling = 0x7fffffff;
    const overTimerCeiling = timerCeiling + 1;

    expect(() =>
      parseQwpNodeClientConfig("ws::addr=localhost;", {
        ingress: { reconnect: { reconnectInitialBackoffMs: overTimerCeiling } },
      }),
    ).toThrow(
      `reconnect reconnectInitialBackoffMs must be no greater than ${timerCeiling}`,
    );
    expect(() =>
      parseQwpNodeClientConfig("ws::addr=localhost;", {
        egress: { reconnect: { failoverBackoffMaxMs: overTimerCeiling } },
      }),
    ).toThrow(
      `reconnect failoverBackoffMaxMs must be no greater than ${timerCeiling}`,
    );

    const parsed = parseQwpNodeClientConfig("ws::addr=localhost;", {
      ingress: {
        reconnect: {
          reconnectInitialBackoffMs: timerCeiling,
          reconnectMaxBackoffMs: timerCeiling,
          reconnectMaxDurationMs: overTimerCeiling,
          poisonMinEscalationWindowMs: overTimerCeiling,
        },
      },
      egress: {
        reconnect: {
          failoverBackoffInitialMs: timerCeiling,
          failoverBackoffMaxMs: timerCeiling,
          failoverMaxDurationMs: overTimerCeiling,
        },
      },
    });
    expect(parsed.ingress?.reconnect).toMatchObject({
      reconnectInitialBackoffMs: timerCeiling,
      reconnectMaxBackoffMs: timerCeiling,
      reconnectMaxDurationMs: overTimerCeiling,
      poisonMinEscalationWindowMs: overTimerCeiling,
    });
    expect(parsed.egress?.reconnect).toMatchObject({
      failoverBackoffInitialMs: timerCeiling,
      failoverBackoffMaxMs: timerCeiling,
      failoverMaxDurationMs: overTimerCeiling,
    });

    const webSocketFactory = vi.fn(
      () => new PendingWebSocket() as unknown as QwpWebSocketLike,
    );
    const baseOptions: QwpNodeClientOptions = {
      cluster: { url: "ws://localhost:9000", webSocketFactory },
      lazyConnect: true,
    };
    expect(() =>
      createQwpNodeClient({
        ...baseOptions,
        ingress: {
          reconnect: { reconnectInitialBackoffMs: overTimerCeiling },
        },
      }),
    ).toThrow(
      `reconnect reconnectInitialBackoffMs must be no greater than ${timerCeiling}`,
    );
    expect(() =>
      createQwpNodeClient({
        ...baseOptions,
        egress: {
          reconnect: { failoverBackoffMaxMs: overTimerCeiling },
        },
      }),
    ).toThrow(
      `reconnect failoverBackoffMaxMs must be no greater than ${timerCeiling}`,
    );
    // A valid client at the inclusive ceiling still constructs, and lazyConnect
    // defers every socket to the first borrow. Asserting the factory is unused
    // only means something once construction has actually succeeded.
    const lazyClient = createQwpNodeClient({
      ...baseOptions,
      ingress: {
        reconnect: { reconnectInitialBackoffMs: timerCeiling },
      },
      egress: { reconnect: { failoverBackoffMaxMs: timerCeiling } },
    });
    expect(webSocketFactory).not.toHaveBeenCalled();
    await lazyClient.close();
  });

  it("rejects a millisecond option above the timer ceiling", () => {
    // setTimeout clamps anything above 2^31-1 to 1 ms and warns, so an
    // over-large value did not merely fail to apply -- it inverted into an
    // immediate timeout. Every one of these reaches a raw timer.
    const timerKeys = [
      "connect_timeout",
      "auth_timeout_ms",
      "auto_flush_interval",
      "close_flush_timeout_millis",
      "durable_ack_keepalive_interval_millis",
      "reconnect_initial_backoff_millis",
      "reconnect_max_backoff_millis",
      "failover_backoff_initial_ms",
      "failover_backoff_max_ms",
      "query_close_timeout_ms",
      "query_timeout_ms",
      "acquire_timeout_ms",
      "idle_timeout_ms",
      "max_lifetime_ms",
      "housekeeper_interval_ms",
    ];
    for (const key of timerKeys) {
      expect(
        () =>
          parseQwpNodeClientConfig(`wss::addr=host:9000;${key}=2147483648;`),
        `${key} was accepted above the timer ceiling`,
      ).toThrow(/must be an integer between .* and 2147483647/);
    }
    // The ceiling itself still parses.
    expect(
      parseQwpNodeClientConfig(
        "wss::addr=host:9000;auth_timeout_ms=2147483647;",
      ).cluster.authTimeoutMs,
    ).toBe(2147483647);
    expect(
      parseQwpNodeClientConfig(
        "wss::addr=host:9000;reconnect_initial_backoff_millis=2147483647;reconnect_max_backoff_millis=2147483647;",
      ).ingress?.reconnect,
    ).toMatchObject({
      reconnectInitialBackoffMs: 2147483647,
      reconnectMaxBackoffMs: 2147483647,
    });
    expect(
      parseQwpNodeClientConfig(
        "wss::addr=host:9000;failover_backoff_initial_ms=2147483647;failover_backoff_max_ms=2147483647;",
      ).egress?.reconnect,
    ).toMatchObject({
      failoverBackoffInitialMs: 2147483647,
      failoverBackoffMaxMs: 2147483647,
    });
    // Elapsed-duration budgets and escalation windows do not feed raw timers.
    const longWindow = parseQwpNodeClientConfig(
      "wss::addr=host:9000;sf_dir=/tmp/qwp;reconnect_max_duration_millis=2147483648;poison_min_escalation_window_millis=2147483648;failover_max_duration_ms=2147483648;catch_up_cap_gap_min_escalation_window_millis=2147483648;",
    );
    expect(longWindow.ingress?.reconnect).toMatchObject({
      reconnectMaxDurationMs: 2147483648,
      poisonMinEscalationWindowMs: 2147483648,
    });
    expect(longWindow.egress?.reconnect).toMatchObject({
      failoverMaxDurationMs: 2147483648,
    });
    expect(longWindow.ingress.storeAndForward).toMatchObject({
      catchUpCapGapMinEscalationWindowMs: 2147483648,
    });
    // A byte-count option is not a timer and keeps its own, larger range.
    expect(() =>
      parseQwpNodeClientConfig(
        "wss::addr=host:9000;sf_dir=/tmp/qwp;sender_id=p1;sf_max_total_bytes=4294967296;",
      ),
    ).not.toThrow();
  });

  it("bounds a typed override that wins over a bounded connect-string key", () => {
    const timerCeiling = 0x7fffffff;
    const overTimerCeiling = timerCeiling + 1;
    // The connect-string spelling was already bounded; the typed override is
    // spread on top of the parsed value, so it must be bounded on the same
    // terms rather than escaping the parser's ceiling. The four WebSocket
    // timeouts are deliberately validated per connect attempt instead, so
    // their over-ceiling rejection is pinned in session.test.ts.
    // Both keys are present in the string, and legal there, so the typed value
    // genuinely replaces a parsed one rather than arriving unopposed.
    const withPoolKeys =
      "wss::addr=host:9000;housekeeper_interval_ms=5000;acquire_timeout_ms=1000;";
    expect(() =>
      parseQwpNodeClientConfig(withPoolKeys, {
        pool: { housekeepingIntervalMs: overTimerCeiling },
      }),
    ).toThrow(
      `housekeepingIntervalMs must be at least 100 and no greater than ${timerCeiling}`,
    );
    expect(() =>
      parseQwpNodeClientConfig(withPoolKeys, {
        pool: { acquireTimeoutMs: overTimerCeiling },
      }),
    ).toThrow(
      `acquireTimeoutMs must be a non-negative number no greater than ${timerCeiling}`,
    );
    // The parsed values alone are legal, so the rejections above are the
    // override's doing.
    expect(() => parseQwpNodeClientConfig(withPoolKeys)).not.toThrow();
    // The inclusive ceiling is accepted, and the elapsed-clock pool budgets
    // keep their unbounded range.
    expect(() =>
      parseQwpNodeClientConfig("wss::addr=host:9000;", {
        pool: {
          housekeepingIntervalMs: timerCeiling,
          acquireTimeoutMs: timerCeiling,
          idleTimeoutMs: overTimerCeiling,
          maxLifetimeMs: overTimerCeiling,
        },
      }),
    ).not.toThrow();
  });

  it("rejects an sf_max_segment_bytes that cannot fit in uint32 first", () => {
    const message =
      "QWP sf_max_segment_bytes must be a safe integer between 1 and 4294967295";
    // Diagnose the impossible segment width before suggesting a larger total.
    expect(() =>
      parseQwpNodeClientConfig(
        "ws::addr=host:9000;sf_dir=/tmp/qwp;sf_max_segment_bytes=16g;",
      ),
    ).toThrow(message);
    // Raising the total cannot make the segment representation valid.
    expect(() =>
      parseQwpNodeClientConfig(
        "ws::addr=host:9000;sf_dir=/tmp/qwp;sf_max_segment_bytes=16g;sf_max_total_bytes=32g;",
      ),
    ).toThrow(message);
    // Typed overrides go through the same merged-options validation.
    expect(() =>
      parseQwpNodeClientConfig("ws::addr=host:9000;sf_dir=/tmp/qwp;", {
        ingress: {
          storeAndForward: {
            directory: "/tmp/qwp",
            maxSegmentBytes: 0x1_0000_0000,
          },
        },
      }),
    ).toThrow(message);
    // The largest representable segment remains legal with the default 10 GiB
    // total, which can reserve it plus the fixed headers.
    expect(() =>
      parseQwpNodeClientConfig(
        "ws::addr=host:9000;sf_dir=/tmp/qwp;sf_max_segment_bytes=4294967295;",
      ),
    ).not.toThrow();
  });

  it("rejects an sf_max_total_bytes below one sf_max_segment_bytes segment", () => {
    // A journal reserves whole fixed segments, so a target below one segment
    // can never reserve its first: every append stalls its whole deadline and
    // then fails permanently, having written nothing.
    expect(() =>
      parseQwpNodeClientConfig(
        "ws::addr=host:9000;sf_dir=/tmp/qwp;sf_max_total_bytes=1m;",
      ),
    ).toThrow(
      "QWP sf_max_total_bytes must reserve at least one whole sf_max_segment_bytes segment " +
        "[sf_max_total_bytes=1048576, sf_max_segment_bytes=4194304, segmentBytes=4194336]",
    );
    // Equal to the segment size is still 32 header bytes short of a segment.
    expect(() =>
      parseQwpNodeClientConfig(
        "ws::addr=host:9000;sf_dir=/tmp/qwp;sf_max_total_bytes=4m;",
      ),
    ).toThrow(/sf_max_total_bytes/);
    // Lowering the segment size makes the same total legal.
    expect(() =>
      parseQwpNodeClientConfig(
        "ws::addr=host:9000;sf_dir=/tmp/qwp;sf_max_total_bytes=1m;sf_max_segment_bytes=64k;",
      ),
    ).not.toThrow();
    // Without sf_dir the same key sizes the memory replay queue, which has no
    // segment to fit, so the relationship must not apply.
    expect(() =>
      parseQwpNodeClientConfig("ws::addr=host:9000;sf_max_total_bytes=1m;"),
    ).not.toThrow();
    expect(
      parseQwpNodeClientConfig("ws::addr=host:9000;sf_max_total_bytes=1m;")
        .ingress?.memoryReplayMaxBytes,
    ).toBe(1024 * 1024);
  });
});

/**
 * `directory` is a required string on the options type, so only a JavaScript
 * caller can omit it, and the connect string cannot reach this at all: without
 * `sf_dir` there is no store-and-forward section. Omitting it produced an
 * unnamed `TypeError: Cannot read properties of undefined (reading 'trim')`
 * from whichever internal dereference ran first, at connect time, while the
 * empty string a line below already had a diagnostic naming the option.
 */
describe("store-and-forward requires a directory", () => {
  it("names the option when the replay store is built without one", () => {
    expect(
      () =>
        new QwpNodeFileReplayStore({
          maxBytes: 1024 * 1024,
        } as unknown as ConstructorParameters<
          typeof QwpNodeFileReplayStore
        >[0]),
    ).toThrow(/requires a 'directory'/);
  });

  it("names the option when a Sender connects without one", async () => {
    const sender = new Sender({
      protocol: "ws",
      host: "127.0.0.1",
      port: 1,
      log: () => undefined,
      qwp: { webSocket: { storeAndForward: { maxBytes: 1024 * 1024 } } },
    } as never);
    await expect(sender.connect()).rejects.toThrow(/requires a 'directory'/);
    await sender.close().catch(() => undefined);
  });

  it("parses past a non-string directory instead of raising an unnamed TypeError", () => {
    // The one-segment minimum has to read the directory to know whether a
    // journal is file-backed at all. Calling .trim() on a non-string there
    // would replace this option's own diagnostic with an unnamed TypeError,
    // which is exactly what the comment above this block records as fixed.
    let captured: unknown;
    try {
      parseQwpNodeClientConfig("ws::addr=127.0.0.1:9000;sf_dir=/tmp/qwp;", {
        ingress: { storeAndForward: { directory: 5 as unknown as string } },
      });
    } catch (error: unknown) {
      captured = error;
    }
    expect(captured).toBeUndefined();
  });

  it("names the option when a Sender connects with a non-string directory", async () => {
    const sender = new Sender({
      protocol: "ws",
      host: "127.0.0.1",
      port: 1,
      log: () => undefined,
      qwp: { webSocket: { storeAndForward: { directory: 5 } } },
    } as never);
    await expect(sender.connect()).rejects.toThrow(
      /requires a 'directory' \(sf_dir\), received number/,
    );
    await sender.close().catch(() => undefined);
  });

  it("keeps the separate message for a blank directory", () => {
    expect(() => new QwpNodeFileReplayStore({ directory: "   " })).toThrow(
      /must not be empty/,
    );
  });
});
