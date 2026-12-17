import { chmod, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EXTERNAL_RUNTIME_EVENT } from "../src/external-runtime.js";
import { launchEnvelopeEnvironment } from "../src/launch-envelope.js";
import { ledgerFilePathForDate } from "../src/ledger.js";
import {
  createGroup,
  createSignedEndpointManifest,
  createSignedFrame,
  formatInvite,
  JsonLineDecoder,
  type SignedSwarmFrame,
  SWARM_PROTOCOL_VERSION,
  type SwarmMessage,
  verifySignedFrame,
} from "../src/protocol.js";
import {
  cleanupStaleRuntimeEntries,
  createEndpointPaths,
  ensureGroupRuntimeDirectory,
  ORPHAN_GRACE_MS,
  publishManifest,
} from "../src/runtime-directory.js";
import { createInMemorySwarmSettingsRuntime } from "../src/settings.js";
import { SwarmController, type SwarmControllerDependencies, type SwarmTransportPort } from "../src/swarm-controller.js";
import { SwarmTransport } from "../src/transport.js";
import {
  closeSocketServer,
  listenSocketServer,
  requestFrame,
  SwarmEndpointError,
  writeFrame,
} from "../src/transport-io.js";

const isPosix = process.platform !== "win32";
const describePosix = isPosix ? describe : describe.skip;

const tempDirs: string[] = [];
const openServers: Server[] = [];
const openTransports: SwarmTransport[] = [];

afterEach(async () => {
  while (openTransports.length > 0) {
    const transport = openTransports.pop();
    if (transport) await transport.stop().catch(() => undefined);
  }
  while (openServers.length > 0) {
    const server = openServers.pop();
    if (server) await closeSocketServer(server).catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createTransport(
  group: ReturnType<typeof createGroup>,
  baseDirectory: string,
  sessionId: string,
  options: {
    endpointId?: string;
    requestTimeoutMs?: number;
    discoveryProbeTimeoutMs?: number;
    onMessage?: (message: SwarmMessage) => void | Promise<void>;
  } = {},
): SwarmTransport {
  const transport = new SwarmTransport({
    group,
    baseDirectory,
    ...(options.endpointId ? { endpointId: options.endpointId } : {}),
    ...(options.requestTimeoutMs ? { requestTimeoutMs: options.requestTimeoutMs } : {}),
    ...(options.discoveryProbeTimeoutMs ? { discoveryProbeTimeoutMs: options.discoveryProbeTimeoutMs } : {}),
    peer: {
      protocolVersion: SWARM_PROTOCOL_VERSION,
      sessionId,
      name: sessionId,
      cwd: baseDirectory,
      pid: process.pid,
      acceptsRequests: true,
    },
    onMessage: options.onMessage ?? (() => undefined),
  });
  openTransports.push(transport);
  return transport;
}

function createReplyMessage(
  fromSessionId: string,
  toSessionId: string,
  id: string,
  extra: Partial<SwarmMessage> = {},
): SwarmMessage {
  const now = Date.now();
  return {
    id,
    fromSessionId,
    fromName: fromSessionId,
    fromCwd: "/tmp",
    toSessionId,
    mode: "reply",
    replyTo: "msg_kickoff_1",
    taskStatus: "completed",
    text: '{"verdict":"pass","score":1.0}',
    issuedAt: now,
    expiresAt: now + 60_000,
    ...extra,
  };
}

async function startCustomPeerServer(options: {
  group: ReturnType<typeof createGroup>;
  directory: string;
  endpointId: string;
  sessionId: string;
  onSocket: (socket: Socket) => void;
}) {
  const paths = createEndpointPaths(options.directory, options.endpointId);
  const server = createServer(options.onSocket);
  openServers.push(server);
  await listenSocketServer(server, paths.socketPath);
  await chmod(paths.socketPath, 0o600);
  await publishManifest(
    paths.manifestPath,
    createSignedEndpointManifest(
      {
        groupId: options.group.id,
        endpointId: paths.endpointId,
        sessionId: options.sessionId,
        socketName: basename(paths.socketPath),
        pid: process.pid,
        publishedAt: Date.now(),
      },
      options.group.secret,
    ),
  );
  return { server, paths };
}

async function exists(path: string): Promise<boolean> {
  return lstat(path)
    .then(() => true)
    .catch(() => false);
}

describePosix(
  "transport manifest filtering, live-endpoint protection, legacy v3 compatibility, and observability E2E",
  () => {
    it("exempts lead.json from invalid_manifest while keeping stray .json detection and cleaning stale lead.json temp files", async () => {
      const baseDir = await makeTempDir("pi-swarm-lead-exempt-");
      const group = createGroup(Buffer.alloc(32, 31));
      const leader = createTransport(group, baseDir, "leader-1");
      const worker = createTransport(group, baseDir, "worker-1");
      await Promise.all([leader.start(), worker.start()]);

      const groupDir = leader.endpointManifest?.directory;
      expect(groupDir).toBeTruthy();
      if (!groupDir) return;

      const leadPath = join(groupDir, "lead.json");
      await writeFile(leadPath, `${JSON.stringify({ sessionId: "leader-1", name: "leader-1", at: Date.now() })}\n`, {
        mode: 0o600,
      });

      const cleanDiscovery = await leader.discover();
      expect(cleanDiscovery.peers.map((peer) => peer.sessionId)).toEqual(["worker-1"]);
      expect(cleanDiscovery.issues).toEqual([]);

      const workerDiscovery = await worker.discover();
      expect(workerDiscovery.peers.map((peer) => peer.sessionId)).toEqual(["leader-1"]);
      expect(workerDiscovery.issues).toEqual([]);

      // Genuine stray .json files must still be reported as invalid_manifest.
      const strayPath = join(groupDir, "stray.json");
      await writeFile(strayPath, "{}\n", { mode: 0o600 });
      const strayDiscovery = await leader.discover();
      expect(strayDiscovery.issues.some((issue) => issue.code === "invalid_manifest")).toBe(true);
      await rm(strayPath, { force: true });

      // Stale lead.json atomic-write temp files should be cleaned while lead.json itself is preserved.
      const staleLeadTemp = join(groupDir, "lead.json.tmp-999999-0123456789abcdef");
      await writeFile(staleLeadTemp, "partial", { mode: 0o600 });
      const cleanupResult = await cleanupStaleRuntimeEntries(groupDir, Date.now() + ORPHAN_GRACE_MS + 10_000);
      expect(cleanupResult.removedTemporaryFiles).toBeGreaterThanOrEqual(1);
      expect(await exists(staleLeadTemp)).toBe(false);
      expect(await exists(leadPath)).toBe(true);
    });

    it("never deletes a live endpoint's manifest or socket on ECONNRESET or ETIMEDOUT", async () => {
      const baseDir = await makeTempDir("pi-swarm-live-protect-");
      const group = createGroup(Buffer.alloc(32, 32));
      const sender = createTransport(group, baseDir, "worker-sender", {
        requestTimeoutMs: 120,
        discoveryProbeTimeoutMs: 120,
      });
      await sender.start();
      const groupDir = sender.endpointManifest?.directory;
      expect(groupDir).toBeTruthy();
      if (!groupDir) return;

      // 1. Live peer that accepts and immediately resets the socket (ECONNRESET).
      const resetPeer = await startCustomPeerServer({
        group,
        directory: groupDir,
        endpointId: "1".repeat(24),
        sessionId: "leader-reset",
        onSocket: (socket) => {
          socket.once("data", () => socket.destroy());
        },
      });

      await expect(
        sender.send(
          "leader-reset",
          createReplyMessage("worker-sender", "leader-reset", "msg_reset_1", { taskStatus: undefined }),
        ),
      ).rejects.toMatchObject({ name: "SwarmEndpointError", code: "ECONNRESET" });
      expect(await exists(resetPeer.paths.manifestPath)).toBe(true);
      expect(await exists(resetPeer.paths.socketPath)).toBe(true);

      // 2. Live peer that accepts and stalls past timeout (ETIMEDOUT).
      const slowSockets: Socket[] = [];
      const slowPeer = await startCustomPeerServer({
        group,
        directory: groupDir,
        endpointId: "2".repeat(24),
        sessionId: "leader-slow",
        onSocket: (socket) => {
          slowSockets.push(socket);
        },
      });

      await expect(
        sender.send(
          "leader-slow",
          createReplyMessage("worker-sender", "leader-slow", "msg_slow_1", { taskStatus: undefined }),
        ),
      ).rejects.toMatchObject({ name: "SwarmEndpointError", code: "ETIMEDOUT" });
      expect(await exists(slowPeer.paths.manifestPath)).toBe(true);
      expect(await exists(slowPeer.paths.socketPath)).toBe(true);

      // Discovery probe hitting ECONNRESET/ETIMEDOUT must also preserve both live endpoints.
      const discovery = await sender.discover();
      expect(await exists(resetPeer.paths.manifestPath)).toBe(true);
      expect(await exists(resetPeer.paths.socketPath)).toBe(true);
      expect(await exists(slowPeer.paths.manifestPath)).toBe(true);
      expect(await exists(slowPeer.paths.socketPath)).toBe(true);
      expect(discovery.issues.length).toBeGreaterThanOrEqual(2);

      for (const sock of slowSockets) sock.destroy();
    });

    it("delivers replies with taskStatus to a legacy v3 leader without deleting its endpoint and caches compatibility", async () => {
      const baseDir = await makeTempDir("pi-swarm-legacy-v3-");
      const group = createGroup(Buffer.alloc(32, 33));
      const groupDir = await ensureGroupRuntimeDirectory(group.id, { baseDirectory: baseDir });

      const legacyEndpointId = "a".repeat(24);
      const legacySessionId = "legacy-leader";
      let rejectedDueToTaskStatus = 0;
      const receivedMessages: SwarmMessage[] = [];

      // Simulate a pre-taskStatus v3 leader: strictly rejects any message frame carrying `taskStatus`
      // via socket.destroy(), while accepting and acking standard v3 frames.
      const legacyServer = await startCustomPeerServer({
        group,
        directory: groupDir,
        endpointId: legacyEndpointId,
        sessionId: legacySessionId,
        onSocket: (socket) => {
          const decoder = new JsonLineDecoder({
            onValue: (rawValue) => {
              const candidate = rawValue as { payload?: { kind?: string; message?: Record<string, unknown> } };
              if (
                candidate?.payload?.kind === "message" &&
                candidate.payload.message &&
                "taskStatus" in candidate.payload.message
              ) {
                rejectedDueToTaskStatus += 1;
                socket.destroy();
                return;
              }
              const frame = verifySignedFrame(rawValue, group.secret, {
                expectedGroupId: group.id,
                expectedTargetSessionId: legacySessionId,
                expectedTargetEndpointId: legacyEndpointId,
              });
              if (frame.payload.kind === "message") {
                receivedMessages.push(frame.payload.message);
                const ack: SignedSwarmFrame = createSignedFrame(
                  {
                    groupId: group.id,
                    requestId: frame.requestId,
                    targetSessionId: frame.senderSessionId,
                    targetEndpointId: frame.senderEndpointId,
                    senderSessionId: legacySessionId,
                    senderEndpointId: legacyEndpointId,
                    issuedAt: Date.now(),
                    nonce: `nonce_legacy_${receivedMessages.length}`,
                    payload: { kind: "ack", status: "accepted" },
                  },
                  group.secret,
                );
                void writeFrame(socket, ack).then(() => socket.end());
              } else {
                socket.destroy();
              }
            },
            onError: () => socket.destroy(),
          });
          socket.on("data", (chunk) => decoder.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk));
          socket.on("end", () => decoder.finish());
        },
      });

      const worker = createTransport(group, baseDir, "new-worker");
      await worker.start();

      // First reply carries taskStatus="completed": hits legacy ECONNRESET once, retries without taskStatus, succeeds.
      const firstAck = await worker.send(
        legacySessionId,
        createReplyMessage("new-worker", legacySessionId, "msg_reply_1", { taskStatus: "completed" }),
      );
      expect(firstAck.accepted).toBe(true);
      expect(rejectedDueToTaskStatus).toBe(1);
      expect(receivedMessages).toHaveLength(1);
      expect(receivedMessages[0]?.id).toBe("msg_reply_1");
      expect("taskStatus" in (receivedMessages[0] ?? {})).toBe(false);
      expect(await exists(legacyServer.paths.manifestPath)).toBe(true);
      expect(await exists(legacyServer.paths.socketPath)).toBe(true);

      // Second reply to the same legacy endpointId should hit the compatibility cache (0 additional resets).
      const secondAck = await worker.send(
        legacySessionId,
        createReplyMessage("new-worker", legacySessionId, "msg_reply_2", { taskStatus: "working" }),
      );
      expect(secondAck.accepted).toBe(true);
      expect(rejectedDueToTaskStatus).toBe(1);
      expect(receivedMessages).toHaveLength(2);
      expect(receivedMessages[1]?.id).toBe("msg_reply_2");
      expect("taskStatus" in (receivedMessages[1] ?? {})).toBe(false);

      // Modern-to-modern peer communication preserves taskStatus intact.
      const modernReceived: SwarmMessage[] = [];
      const modernLeader = createTransport(group, baseDir, "modern-leader", {
        onMessage: (message) => {
          modernReceived.push(message);
        },
      });
      await modernLeader.start();
      const modernAck = await worker.send(
        "modern-leader",
        createReplyMessage("new-worker", "modern-leader", "msg_reply_modern", { taskStatus: "completed" }),
      );
      expect(modernAck.accepted).toBe(true);
      expect(modernReceived).toHaveLength(1);
      expect(modernReceived[0]?.taskStatus).toBe("completed");
    });

    it("returns an explicit v3-compatible rejected ack for post-auth validation failures instead of silent ECONNRESET", async () => {
      const baseDir = await makeTempDir("pi-swarm-post-auth-ack-");
      const group = createGroup(Buffer.alloc(32, 34));
      const target = createTransport(group, baseDir, "target-session");
      await target.start();
      const endpoint = target.endpointManifest;
      expect(endpoint).toBeTruthy();
      if (!endpoint) return;

      const now = Date.now();
      const expiredMessage: SwarmMessage = {
        id: "msg_expired_1",
        fromSessionId: "sender-session",
        toSessionId: "target-session",
        mode: "notify",
        text: "expired payload",
        issuedAt: now - 120_000,
        expiresAt: now - 60_000,
      };
      const signedFrame = createSignedFrame(
        {
          groupId: group.id,
          requestId: "req_expired_1",
          targetSessionId: "target-session",
          targetEndpointId: endpoint.endpointId,
          senderSessionId: "sender-session",
          senderEndpointId: "b".repeat(24),
          issuedAt: now,
          nonce: "nonce_expired_1",
          payload: { kind: "message", message: expiredMessage },
        },
        group.secret,
      );

      const rawResponse = await requestFrame(endpoint.socketPath, signedFrame, undefined, 2_000);
      const verified = verifySignedFrame(rawResponse, group.secret, {
        expectedGroupId: group.id,
        expectedTargetSessionId: "sender-session",
        expectedTargetEndpointId: "b".repeat(24),
      });
      expect(verified.payload.kind).toBe("ack");
      if (verified.payload.kind === "ack") {
        expect(verified.payload.status).toBe("rejected");
        expect(verified.payload.code).toBe("delivery_failed");
        expect(verified.payload.error).toMatch(/expired/iu);
      }
      expect(await exists(endpoint.manifestPath)).toBe(true);
      expect(await exists(endpoint.socketPath)).toBe(true);
    });

    it("surfaces external worker reply delivery failures to local UI and structured ledger instead of swallowing them", async () => {
      const projectDir = await makeTempDir("pi-swarm-ext-obs-");
      const group = createGroup(Buffer.alloc(32, 35));
      const invite = formatInvite(group.secret);
      const busListeners = new Map<string, Set<(payload: unknown) => void>>();
      const notifications: Array<{ message: string; level?: string }> = [];

      const bus = {
        on(channel: string, handler: (payload: unknown) => void) {
          const set = busListeners.get(channel) ?? new Set();
          set.add(handler);
          busListeners.set(channel, set);
          return () => set.delete(handler);
        },
        emit(channel: string, payload: unknown) {
          for (const handler of [...(busListeners.get(channel) ?? [])]) handler(payload);
        },
      };

      const pi = {
        events: bus,
        sendMessage: vi.fn(),
        sendUserMessage: vi.fn(),
        getSessionName: () => "reviewer-obs",
        setSessionName: vi.fn(),
        getActiveTools: () => ["session_bus"],
        setActiveTools: vi.fn(),
        getThinkingLevel: () => "medium",
        setThinkingLevel: vi.fn(),
        setModel: vi.fn(async () => true),
      } as unknown as ExtensionAPI;

      const sessionManager = {
        getSessionId: () => "worker-obs-1",
        getSessionFile: () => join(projectDir, "worker-obs-1.jsonl"),
        getSessionName: () => "reviewer-obs",
        getBranch: () => [],
        appendCustomMessageEntry: vi.fn(),
      };

      const ctx = {
        cwd: projectDir,
        mode: "tui",
        hasUI: true,
        isIdle: () => true,
        sessionManager,
        modelRegistry: { getAvailable: () => [], find: () => undefined },
        model: undefined,
        getContextUsage: () => undefined,
        shutdown: vi.fn(),
        ui: {
          notify: vi.fn((message: string, level?: string) => {
            notifications.push({ message, level });
          }),
          setStatus: vi.fn(),
          setWidget: vi.fn(),
          setFooter: vi.fn(),
        },
      } as unknown as ExtensionContext;

      const runtimeGroupDir = join(projectDir, "runtime-group");
      await mkdir(runtimeGroupDir, { recursive: true });

      let incomingHandler: ((message: SwarmMessage, signal: AbortSignal) => void | Promise<void>) | undefined;
      let sendCount = 0;

      let idSeq = 0;
      const deps: SwarmControllerDependencies = {
        environment: {
          ...launchEnvelopeEnvironment({
            invite,
            parentSessionId: "lead-obs-1",
            launchId: "launch_obs_1",
            kickoffCapability: "cap_obs_1",
            childName: "reviewer-obs",
            acceptsRequests: false,
            role: "reviewer",
            runtime: "agy",
            runtimeModel: "claude-sonnet-5-5-medium",
          }),
        },
        createTransport: (options): SwarmTransportPort => {
          incomingHandler = options.onMessage;
          const peer = { ...options.peer, endpointId: "c".repeat(24) };
          return {
            get peerDescription() {
              return { ...peer };
            },
            get endpointManifest() {
              return {
                directory: runtimeGroupDir,
                endpointId: peer.endpointId,
                socketPath: join(runtimeGroupDir, `${peer.endpointId}.sock`),
                manifestPath: join(runtimeGroupDir, `${peer.endpointId}.json`),
                peer: { ...peer },
              };
            },
            setAcceptsRequests: () => undefined,
            setColor: () => undefined,
            setName: () => undefined,
            start: async () => undefined,
            discover: async () => ({ peers: [], issues: [], scannedEntries: 1, saturated: false }),
            listPeers: async () => [],
            send: async () => {
              sendCount += 1;
              throw new SwarmEndpointError("ECONNRESET", "Pi Agent Swarm endpoint closed without a response");
            },
            stop: async () => undefined,
          };
        },
        createExternal: vi.fn() as unknown as SwarmControllerDependencies["createExternal"],
        resolveInvocation: vi.fn() as unknown as SwarmControllerDependencies["resolveInvocation"],
        createLauncher: vi.fn() as unknown as SwarmControllerDependencies["createLauncher"],
        realpath: async (value) => value,
        isDirectory: async () => true,
        isFile: async () => true,
        now: () => Date.now(),
        randomId: (prefix) => `${prefix}_${++idSeq}`,
        sleep: async () => undefined,
        launchTimeoutMs: 5_000,
        runtimeBaseDirectory: join(projectDir, ".runtime-base"),
      };

      const settings = createInMemorySwarmSettingsRuntime({
        ledger: { enabled: true, retentionDays: 30 },
      });
      const controller = new SwarmController(pi, deps, settings);
      // Respond to external runtime discovery, configure, and run_turn protocol events.
      bus.on(EXTERNAL_RUNTIME_EVENT, (raw) => {
        const payload = raw as Record<string, unknown>;
        if (payload.type === "discover") {
          bus.emit(EXTERNAL_RUNTIME_EVENT, {
            type: "register",
            runtimeId: "agy",
            available: true,
            models: [{ modelId: "claude-sonnet-5-5-medium", contextWindow: 200_000 }],
          });
        } else if (payload.type === "configure" && payload.runtimeId === "agy") {
          bus.emit(EXTERNAL_RUNTIME_EVENT, {
            type: "ready",
            requestId: payload.requestId,
            runtimeId: "agy",
            sessionId: payload.sessionId,
            ok: true,
            actualModel: "claude-sonnet-5-5-medium",
          });
        } else if (payload.type === "run_turn" && payload.runtimeId === "agy") {
          queueMicrotask(() => {
            bus.emit(EXTERNAL_RUNTIME_EVENT, {
              type: "turn_completed",
              requestId: payload.requestId,
              runtimeId: "agy",
              sessionId: payload.sessionId,
              ok: true,
              text: '{"verdict":"pass","score":1.0}',
              stopReason: "end_turn",
              sawQuota: false,
            });
          });
        }
      });

      await controller.sessionStart({ reason: "startup" }, ctx);
      expect(incomingHandler).toBeDefined();

      const now = Date.now();
      await incomingHandler?.(
        {
          id: "msg_kickoff_obs_1",
          fromSessionId: "lead-obs-1",
          fromName: "lead",
          toSessionId: "worker-obs-1",
          mode: "kickoff",
          launchId: "launch_obs_1",
          text: "Review the 4 docs",
          issuedAt: now,
          expiresAt: now + 60_000,
        },
        new AbortController().signal,
      );

      // Wait for async external worker turn + fallback reply attempt + ledger flush.
      await vi.waitFor(() => {
        expect(sendCount).toBeGreaterThanOrEqual(2);
        expect(notifications.some((n) => n.level === "warning" && /reply/iu.test(n.message))).toBe(true);
      });

      await controller.sessionShutdown({ reason: "quit" }, ctx);

      const ledgerPath = ledgerFilePathForDate(projectDir, new Date());
      const ledgerLines = (await readFile(ledgerPath, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      const failedEvents = ledgerLines.filter((entry) => entry.event === "run_failed");
      expect(
        failedEvents.some((entry) => entry.error_class === "SwarmEndpointError" && entry.error_code === "ECONNRESET"),
      ).toBe(true);
      expect(
        failedEvents.some(
          (entry) => entry.error_class === "SwarmFallbackReplyFailed" && entry.error_code === "ECONNRESET",
        ),
      ).toBe(true);
    });
  },
);
