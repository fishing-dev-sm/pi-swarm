import { randomBytes, timingSafeEqual } from "node:crypto";
import { constants, lstatSync, readdirSync } from "node:fs";
import { chmod, lstat, open, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { abortError, combineSignals, errorMessage, isMissingError, throwIfAborted } from "./internal-utils.js";
import {
  createSignedEndpointManifest,
  createSignedFrame,
  DEFAULT_CLOCK_SKEW_MS,
  FixedWindowRateLimiter,
  JsonLineDecoder,
  ReplayWindow,
  type SignedEndpointManifest,
  type SignedSwarmFrame,
  SWARM_PROTOCOL_VERSION,
  type SwarmAckCode,
  type SwarmAckPayload,
  type SwarmGroup,
  type SwarmLocalPeerDescription,
  type SwarmMessage,
  type SwarmPeerDescription,
  validateMessage,
  validateMessageTiming,
  validatePeerDescription,
  verifySignedEndpointManifest,
  verifySignedFrame,
} from "./protocol.js";
import {
  assertOwnedPath,
  cleanupStaleRuntimeEntries,
  createEndpointPaths,
  type EndpointPaths,
  endpointIdFromManifestName,
  ensureGroupRuntimeDirectory,
  LEAD_RECORD_FILE,
  MAX_MANIFEST_BYTES,
  MAX_RUNTIME_SCAN_ENTRIES,
  publishManifest,
  randomEndpointId,
  removeOwnedEndpoint,
} from "./runtime-directory.js";
import {
  assertPositiveDuration,
  closeSocketServer,
  isDeadEndpointError,
  listenSocketServer,
  readBoundedHandleUtf8,
  readBoundedUtf8,
  requestFrame,
  SwarmEndpointError,
  writeFrame,
} from "./transport-io.js";

const DEFAULT_REQUEST_TIMEOUT_MS = 2_000;
const DEFAULT_DISCOVERY_DEADLINE_MS = 2_000;
const DEFAULT_DISCOVERY_PROBE_TIMEOUT_MS = 500;
const MAX_DISCOVERY_MANIFESTS = 64;
const MAX_DISCOVERY_CONCURRENCY = 16;
const MAX_DISCOVERY_ISSUES = 32;
const MAX_PENDING_CONNECTIONS = 32;
const MAX_INFLIGHT_DELIVERIES = 8;
const MESSAGE_DEDUP_CAPACITY = 1_024;
const MESSAGE_DEDUP_TTL_MS = 10 * 60_000;
const FRAME_REPLAY_CAPACITY = 2_048;
// INV-33: Strictly exceed 2 * DEFAULT_CLOCK_SKEW_MS to eliminate boundary off-by-one replay.
const FRAME_REPLAY_TTL_MS = 2 * DEFAULT_CLOCK_SKEW_MS + 1;
const MAX_REQUESTS_PER_MINUTE = 60;
const MAX_TOTAL_REQUESTS_PER_MINUTE = 240;
const RATE_WINDOW_MS = 60_000;
const SAFE_SESSION_ID = /^[A-Za-z0-9_-]{1,128}$/u;

export interface SwarmTransportOptions {
  group: SwarmGroup;
  peer: SwarmLocalPeerDescription;
  baseDirectory?: string;
  endpointId?: string;
  requestTimeoutMs?: number;
  discoveryDeadlineMs?: number;
  discoveryProbeTimeoutMs?: number;
  kickoffCapability?: string;
  onMessage(message: SwarmMessage, signal: AbortSignal): Promise<void> | void;
  /** Resolve whether a shutdown control message from the given sender is authorized. */
  authorizeShutdown?: (message: SwarmMessage) => boolean;
  /** Handoff publication is accepted only by the current coordinating leader. */
  authorizeHandoff?: (message: SwarmMessage) => boolean;
  /**
   * Report the stable reason a request is refused while a lifecycle freeze is active,
   * for example `context_handoff` while a worker waits for its successor.
   */
  rejectRequest?: (message: SwarmMessage) => SwarmAckPayload | undefined;
  seenMessageIds?: readonly string[];
  kickoffConsumed?: boolean;
  now?: () => number;
}

export interface SwarmSendAuthorization {
  kickoffCapability: string;
}

export interface SwarmDeliveryAck {
  accepted: boolean;
  duplicate: boolean;
  code?: SwarmAckCode;
  error?: string;
  retryAfterMs?: number;
}

export type SwarmDiscoveryIssueCode =
  | "deadline_exceeded"
  | "identity_conflict"
  | "invalid_manifest"
  | "peer_unreachable"
  | "protocol_error"
  | "scan_saturated";

export interface SwarmDiscoveryIssue {
  code: SwarmDiscoveryIssueCode;
  sessionId?: string;
  endpointId?: string;
}

export interface SwarmDiscoveryResult {
  peers: SwarmPeerDescription[];
  issues: SwarmDiscoveryIssue[];
  scannedEntries: number;
  saturated: boolean;
}

interface ManifestRecord {
  manifest: SignedEndpointManifest;
  manifestPath: string;
  socketPath: string;
  raw: string;
  socketIdentity?: { dev: bigint; ino: bigint };
}

interface CachedManifestEntry {
  dev: bigint;
  ino: bigint;
  mtimeMs: bigint;
  ctimeMs: bigint;
  size: bigint;
  mode: bigint;
  uid: bigint;
  record: ManifestRecord;
}

interface ManifestReadResult {
  records: ManifestRecord[];
  issues: SwarmDiscoveryIssue[];
  scannedEntries: number;
  saturated: boolean;
}

export class SwarmTransport {
  private server?: Server;
  private paths?: EndpointPaths;
  private startPromise?: Promise<void>;
  private stopPromise?: Promise<void>;
  private stopped = false;
  private ownsEndpointFiles = false;
  private readonly lifecycle = new AbortController();
  private readonly sockets = new Set<Socket>();
  private readonly pendingTasks = new Set<Promise<void>>();
  private readonly frameReplay = new ReplayWindow(FRAME_REPLAY_CAPACITY, FRAME_REPLAY_TTL_MS);
  private readonly responseReplay = new ReplayWindow(FRAME_REPLAY_CAPACITY, FRAME_REPLAY_TTL_MS);
  private readonly messageDedup = new ReplayWindow(MESSAGE_DEDUP_CAPACITY, MESSAGE_DEDUP_TTL_MS);
  private readonly restoredSeenIds = new Set<string>();
  private readonly manifestCache = new Map<string, CachedManifestEntry>();
  private readonly legacyNoTaskStatusEndpoints = new Set<string>();
  private readonly senderRateLimiter = new FixedWindowRateLimiter(
    MAX_REQUESTS_PER_MINUTE,
    RATE_WINDOW_MS,
    MAX_DISCOVERY_MANIFESTS,
  );
  private readonly totalRateLimiter = new FixedWindowRateLimiter(MAX_TOTAL_REQUESTS_PER_MINUTE, RATE_WINDOW_MS, 1);
  private readonly peer: SwarmPeerDescription;
  private kickoffConsumed = false;
  private kickoffPending = false;
  private inflightDeliveries = 0;
  private readonly pendingMessageKeys = new Set<string>();
  private readonly now: () => number;

  constructor(private readonly options: SwarmTransportOptions) {
    if (process.platform === "win32") throw new Error("Pi Agent Swarm local transport requires a POSIX platform");
    if (options.group.secret.length !== 32) throw new Error("Pi Agent Swarm group secret is invalid");
    for (const [val, label] of [
      [options.requestTimeoutMs, "Pi Agent Swarm request timeout"],
      [options.discoveryDeadlineMs, "Pi Agent Swarm discovery deadline"],
      [options.discoveryProbeTimeoutMs, "Pi Agent Swarm discovery probe timeout"],
    ] as const) {
      if (val !== undefined) assertPositiveDuration(val, label);
    }
    if (!SAFE_SESSION_ID.test(options.peer.sessionId)) throw new Error("Pi Agent Swarm local session id is invalid");
    if (options.peer.protocolVersion !== SWARM_PROTOCOL_VERSION) {
      throw new Error("Pi Agent Swarm local protocol version is invalid");
    }
    this.peer = validatePeerDescription({ ...options.peer, endpointId: options.endpointId ?? randomEndpointId() });
    if (
      (options.kickoffCapability !== undefined && !SAFE_SESSION_ID.test(options.kickoffCapability)) ||
      Boolean(this.peer.launchId) !== Boolean(options.kickoffCapability)
    ) {
      throw new Error("Pi Agent Swarm local kickoff capability is invalid");
    }
    this.now = options.now ?? Date.now;
    this.kickoffConsumed = options.kickoffConsumed === true;
    const initNow = this.now();
    for (const id of options.seenMessageIds ?? []) {
      const sep = id.indexOf(":");
      if (sep > 0) {
        if (SAFE_SESSION_ID.test(id.slice(0, sep)) && SAFE_SESSION_ID.test(id.slice(sep + 1))) {
          this.messageDedup.accept(id, initNow);
        }
      } else if (SAFE_SESSION_ID.test(id)) {
        this.restoredSeenIds.add(id);
      }
    }
  }

  setAcceptsRequests(value: boolean): void {
    this.peer.acceptsRequests = value;
  }

  setColor(color: string): void {
    // INV-34: Validate before mutating this.peer so invalid color cannot break describe responses.
    this.peer.color = validatePeerDescription({ ...this.peer, color }).color;
  }

  setName(name: string): void {
    // INV-34: Validate before mutating this.peer so invalid name cannot break describe responses.
    this.peer.name = validatePeerDescription({ ...this.peer, name }).name;
  }

  get peerDescription(): SwarmPeerDescription {
    return { ...this.peer };
  }

  get endpointManifest(): (EndpointPaths & { peer: SwarmPeerDescription }) | undefined {
    return this.paths ? { ...this.paths, peer: { ...this.peer } } : undefined;
  }

  async start(signal?: AbortSignal): Promise<void> {
    if (this.stopped) throw new Error("Pi Agent Swarm transport has already stopped");
    if (this.startPromise) return this.startPromise;
    throwIfAborted(signal, "Pi Agent Swarm transport start aborted");
    const operationSignal = combineSignals(signal, this.lifecycle.signal);
    this.startPromise = this.startOwned(operationSignal).catch(async (error) => {
      await this.cleanup();
      this.startPromise = undefined;
      throw error;
    });
    return this.startPromise;
  }

  async discover(
    signal?: AbortSignal,
    deadlineMs = this.options.discoveryDeadlineMs ?? DEFAULT_DISCOVERY_DEADLINE_MS,
  ): Promise<SwarmDiscoveryResult> {
    this.assertStarted();
    throwIfAborted(signal, "Pi Agent Swarm peer discovery aborted");
    assertPositiveDuration(deadlineMs, "Pi Agent Swarm discovery deadline");
    const deadline = deadlineSignal(deadlineMs, "Pi Agent Swarm peer discovery deadline exceeded");
    const operationSignal = combineSignals(signal, this.lifecycle.signal, deadline.signal);
    try {
      const manifestResult = await this.readManifests(operationSignal);
      const issues = [...manifestResult.issues];
      const discovered: Array<{ peer: SwarmPeerDescription; record: ManifestRecord }> = [];
      let cursor = 0;
      const worker = async () => {
        while (cursor < manifestResult.records.length && !operationSignal.aborted) {
          const record = manifestResult.records[cursor++];
          if (!record || record.manifest.endpointId === this.peer.endpointId) continue;
          try {
            const response = await this.request(
              record,
              { kind: "describe" },
              operationSignal,
              this.options.discoveryProbeTimeoutMs ?? DEFAULT_DISCOVERY_PROBE_TIMEOUT_MS,
            );
            if (response.payload.kind !== "description") {
              throw new Error("Pi Agent Swarm peer returned an invalid description response");
            }
            assertDescriptionMatchesManifest(response.payload.peer, record);
            if (response.payload.peer.sessionId === this.peer.sessionId) {
              addIssue(issues, {
                code: "identity_conflict",
                sessionId: this.peer.sessionId,
                endpointId: response.payload.peer.endpointId,
              });
              continue;
            }
            discovered.push({ peer: response.payload.peer, record });
          } catch (error) {
            if (signal?.aborted || this.lifecycle.signal.aborted) throw error;
            if (deadline.signal.aborted) break;
            if (isDeadEndpointError(error)) {
              addIssue(issues, {
                code: "peer_unreachable",
                sessionId: record.manifest.sessionId,
                endpointId: record.manifest.endpointId,
              });
              await this.removeStaleRecord(record);
            } else if (error instanceof SwarmEndpointError && error.code === "ETIMEDOUT") {
              addIssue(issues, {
                code: "peer_unreachable",
                sessionId: record.manifest.sessionId,
                endpointId: record.manifest.endpointId,
              });
            } else if (!isAbortError(error)) {
              addIssue(issues, {
                code: "protocol_error",
                sessionId: record.manifest.sessionId,
                endpointId: record.manifest.endpointId,
              });
            }
          }
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(MAX_DISCOVERY_CONCURRENCY, manifestResult.records.length) }, () => worker()),
      );
      if (signal?.aborted || this.lifecycle.signal.aborted) throw abortError("Pi Agent Swarm peer discovery aborted");
      if (deadline.signal.aborted) addIssue(issues, { code: "deadline_exceeded" });
      const peers: SwarmPeerDescription[] = [];
      const bySession = new Map<string, Array<{ peer: SwarmPeerDescription; record: ManifestRecord }>>();
      for (const item of discovered) {
        const matches = bySession.get(item.peer.sessionId) ?? [];
        matches.push(item);
        bySession.set(item.peer.sessionId, matches);
      }
      for (const [sessionId, matches] of bySession) {
        if (matches.length === 1 && matches[0]) peers.push(matches[0].peer);
        else addIssue(issues, { code: "identity_conflict", sessionId });
      }
      return {
        peers: peers.sort((left, right) => left.sessionId.localeCompare(right.sessionId)),
        issues,
        scannedEntries: manifestResult.scannedEntries,
        saturated: manifestResult.saturated,
      };
    } finally {
      deadline.dispose();
    }
  }

  async listPeers(signal?: AbortSignal, deadlineMs?: number): Promise<SwarmPeerDescription[]> {
    return (await this.discover(signal, deadlineMs)).peers;
  }

  async send(
    targetSessionId: string,
    value: SwarmMessage,
    signal?: AbortSignal,
    authorization?: SwarmSendAuthorization,
  ): Promise<SwarmDeliveryAck> {
    this.assertStarted();
    throwIfAborted(signal, "Pi Agent Swarm message send aborted");
    if (!SAFE_SESSION_ID.test(targetSessionId)) throw new Error("Pi Agent Swarm target session id is invalid");
    const message = validateMessage(value);
    validateMessageTiming(message, this.now());
    if (message.fromSessionId !== this.peer.sessionId) {
      throw new Error("Pi Agent Swarm message sender does not match the local session");
    }
    if (message.toSessionId !== targetSessionId) {
      throw new Error("Pi Agent Swarm message target does not match the selected session");
    }
    if (authorization && message.mode !== "kickoff") {
      throw new Error("Pi Agent Swarm kickoff authorization is invalid for this message mode");
    }
    if (authorization && !SAFE_SESSION_ID.test(authorization.kickoffCapability)) {
      throw new Error("Pi Agent Swarm kickoff authorization is invalid");
    }
    const manifestResult = await this.readManifests(signal);
    throwIfAborted(signal, "Pi Agent Swarm message send aborted");
    const candidates = manifestResult.records.filter(({ manifest }) => manifest.sessionId === targetSessionId);
    if (candidates.length === 0) throw new Error(`Pi Agent Swarm session ${targetSessionId} is unavailable`);
    const record =
      candidates.length === 1 ? candidates[0] : await this.resolveUniqueTarget(targetSessionId, candidates, signal);
    if (!record) throw new Error(`Pi Agent Swarm session ${targetSessionId} is unavailable`);
    let response: SignedSwarmFrame;
    const useLegacyNoTaskStatus =
      message.taskStatus !== undefined && this.legacyNoTaskStatusEndpoints.has(record.manifest.endpointId);
    const initialMessage = useLegacyNoTaskStatus ? stripTaskStatus(message) : message;
    try {
      response = await this.request(
        record,
        {
          kind: "message",
          message: initialMessage,
          ...(authorization ? { kickoffCapability: authorization.kickoffCapability } : {}),
        },
        signal,
      );
    } catch (error) {
      if (
        !useLegacyNoTaskStatus &&
        message.taskStatus !== undefined &&
        error instanceof SwarmEndpointError &&
        error.code === "ECONNRESET" &&
        !signal?.aborted &&
        !this.lifecycle.signal.aborted
      ) {
        // Backward compatibility with pre-taskStatus v3 peers: older peers validate exact message keys
        // and close the socket on the unknown `taskStatus` field. Retry once without `taskStatus`.
        try {
          response = await this.request(
            record,
            {
              kind: "message",
              message: stripTaskStatus(message),
              ...(authorization ? { kickoffCapability: authorization.kickoffCapability } : {}),
            },
            signal,
          );
          this.rememberLegacyNoTaskStatusEndpoint(record.manifest.endpointId);
        } catch (retryError) {
          if (isDeadEndpointError(retryError)) await this.removeStaleRecord(record);
          throw retryError;
        }
      } else {
        if (isDeadEndpointError(error)) await this.removeStaleRecord(record);
        throw error;
      }
    }
    if (response.payload.kind !== "ack") {
      throw new Error("Pi Agent Swarm peer returned an invalid delivery acknowledgement");
    }
    return deliveryAck(response.payload);
  }

  async stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopped = true;
    this.lifecycle.abort();
    const start = this.startPromise;
    this.stopPromise = (async () => {
      await start?.catch(() => undefined);
      await this.cleanup();
    })();
    return this.stopPromise;
  }

  private async startOwned(signal?: AbortSignal): Promise<void> {
    const directory = await ensureGroupRuntimeDirectory(this.options.group.id, {
      ...(this.options.baseDirectory ? { baseDirectory: this.options.baseDirectory } : {}),
    });
    await cleanupStaleRuntimeEntries(directory, this.now());
    throwIfAborted(signal, "Pi Agent Swarm transport start aborted");
    const paths = createEndpointPaths(directory, this.peer.endpointId);
    await assertEndpointPathsAvailable(paths);
    const server = createServer((socket) => this.acceptSocket(socket));
    this.server = server;
    this.paths = paths;
    await listenSocketServer(server, paths.socketPath, signal);
    this.ownsEndpointFiles = true;
    await chmod(paths.socketPath, 0o600);
    throwIfAborted(signal, "Pi Agent Swarm transport start aborted");
    await publishManifest(
      paths.manifestPath,
      createSignedEndpointManifest(
        {
          groupId: this.options.group.id,
          endpointId: this.peer.endpointId,
          sessionId: this.peer.sessionId,
          socketName: basename(paths.socketPath),
          pid: this.peer.pid,
          publishedAt: this.now(),
        },
        this.options.group.secret,
      ),
    );
    throwIfAborted(signal, "Pi Agent Swarm transport start aborted");
  }

  private acceptSocket(socket: Socket): void {
    if (
      this.stopped ||
      this.sockets.size >= MAX_PENDING_CONNECTIONS ||
      this.pendingTasks.size >= MAX_PENDING_CONNECTIONS
    ) {
      socket.destroy();
      return;
    }
    this.sockets.add(socket);
    const connection = new AbortController();
    const timer = setTimeout(() => {
      connection.abort();
      socket.destroy();
    }, this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    timer.unref();
    let handled = false;
    const decoder = new JsonLineDecoder({
      onValue: (value) => {
        if (handled) {
          socket.destroy();
          return;
        }
        handled = true;
        const task = this.handleIncoming(socket, value, connection.signal);
        this.pendingTasks.add(task);
        void task.then(
          () => this.pendingTasks.delete(task),
          () => this.pendingTasks.delete(task),
        );
      },
      onError: () => socket.destroy(),
    });
    socket.on("data", (chunk) => decoder.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk));
    socket.on("end", () => decoder.finish());
    socket.on("error", () => undefined);
    socket.on("close", () => {
      clearTimeout(timer);
      connection.abort();
      this.sockets.delete(socket);
    });
  }

  private async handleIncoming(socket: Socket, value: unknown, signal: AbortSignal): Promise<void> {
    try {
      const now = this.now();
      const frame = verifySignedFrame(value, this.options.group.secret, {
        expectedGroupId: this.options.group.id,
        expectedTargetSessionId: this.peer.sessionId,
        expectedTargetEndpointId: this.peer.endpointId,
        now,
        replay: this.frameReplay,
      });
      const totalAccepted = this.totalRateLimiter.accept("all", now);
      const senderAccepted = this.senderRateLimiter.accept(frame.senderSessionId, now);
      if (!totalAccepted || !senderAccepted) {
        const retryAfterMs = Math.max(
          totalAccepted ? 0 : this.totalRateLimiter.retryAfterMs("all", now),
          senderAccepted ? 0 : this.senderRateLimiter.retryAfterMs(frame.senderSessionId, now),
        );
        await this.respond(socket, frame, {
          kind: "ack",
          status: "busy",
          code: "rate_limited",
          error: "Target session rate limit exceeded",
          retryAfterMs,
        });
        return;
      }
      if (frame.payload.kind === "describe") {
        await this.respond(socket, frame, { kind: "description", peer: this.peer });
        return;
      }
      if (frame.payload.kind !== "message") {
        await this.respond(
          socket,
          frame,
          ackError("rejected", "delivery_failed", "Unsupported Pi Agent Swarm request payload"),
        );
        return;
      }
      const message = frame.payload.message;
      try {
        validateMessageTiming(message, now);
      } catch (error) {
        await this.respond(socket, frame, ackError("rejected", "delivery_failed", boundedAckError(error)));
        return;
      }
      if (message.fromSessionId !== frame.senderSessionId || message.toSessionId !== this.peer.sessionId) {
        await this.respond(
          socket,
          frame,
          ackError(
            "rejected",
            "delivery_failed",
            "Pi Agent Swarm message identity does not match its authenticated frame",
          ),
        );
        return;
      }
      // INV-34: Scope message deduplication to (senderSessionId, message.id) to prevent cross-peer collisions.
      const dedupKey = `${frame.senderSessionId}:${message.id}`;
      if (this.messageDedup.has(dedupKey, now) || this.restoredSeenIds.has(message.id)) {
        await this.respond(socket, frame, { kind: "ack", status: "duplicate" });
        return;
      }
      const policyError = this.messagePolicyError(message, frame.payload.kickoffCapability);
      if (policyError) {
        await this.respond(socket, frame, policyError);
        return;
      }
      if (this.pendingMessageKeys.has(dedupKey) || this.inflightDeliveries >= MAX_INFLIGHT_DELIVERIES) {
        await this.respond(
          socket,
          frame,
          ackError(
            "busy",
            "target_busy",
            this.pendingMessageKeys.has(dedupKey)
              ? "Target session is still delivering this message"
              : "Target session has too many in-flight deliveries",
          ),
        );
        return;
      }
      this.pendingMessageKeys.add(dedupKey);
      this.inflightDeliveries += 1;
      if (message.mode === "kickoff") this.kickoffPending = true;
      try {
        const deliverySignal = combineSignals(signal, this.lifecycle.signal);
        await raceWithSignal(
          Promise.resolve(this.options.onMessage(message, deliverySignal)),
          deliverySignal,
          "Pi Agent Swarm message delivery aborted",
        );
        this.messageDedup.record(dedupKey, this.now());
        if (message.mode === "kickoff") this.kickoffConsumed = true;
      } catch {
        if (signal.aborted || this.lifecycle.signal.aborted) throw abortError("Delivery aborted");
        await this.respond(
          socket,
          frame,
          ackError("rejected", "delivery_failed", "Target session rejected the message"),
        );
        return;
      } finally {
        this.pendingMessageKeys.delete(dedupKey);
        this.inflightDeliveries -= 1;
        if (message.mode === "kickoff") this.kickoffPending = false;
      }
      await this.respond(socket, frame, { kind: "ack", status: "accepted" });
    } catch {
      socket.destroy();
    }
  }

  private messagePolicyError(message: SwarmMessage, kickoffCapability?: string): SwarmAckPayload | undefined {
    if (message.kind === "handoff" && !(this.options.authorizeHandoff?.(message) ?? false)) {
      return ackError("rejected", "context_handoff", "Target session is not the authorized handoff leader");
    }
    if (message.kind === "shutdown" && !(this.options.authorizeShutdown?.(message) ?? false)) {
      return ackError("rejected", "shutdown_unauthorized", "Sender is not authorized to shut down this session");
    }
    if (message.mode === "request" && !this.peer.acceptsRequests) {
      return (
        this.options.rejectRequest?.(message) ??
        ackError("rejected", "requests_disabled", "Target session does not allow agent requests")
      );
    }
    if (message.mode === "kickoff") {
      if (
        !this.peer.launchId ||
        message.launchId !== this.peer.launchId ||
        !secretEqual(kickoffCapability, this.options.kickoffCapability)
      ) {
        return ackError("rejected", "launch_mismatch", "Launch kickoff does not match the target session");
      }
      if (this.kickoffConsumed || this.kickoffPending) {
        return ackError("rejected", "kickoff_consumed", "Launch kickoff has already been consumed");
      }
    }
    return undefined;
  }

  private async respond(
    socket: Socket,
    request: SignedSwarmFrame,
    payload: SignedSwarmFrame["payload"],
  ): Promise<void> {
    const response = createSignedFrame(
      {
        groupId: this.options.group.id,
        requestId: request.requestId,
        targetSessionId: request.senderSessionId,
        targetEndpointId: request.senderEndpointId,
        senderSessionId: this.peer.sessionId,
        senderEndpointId: this.peer.endpointId,
        issuedAt: this.now(),
        nonce: randomId("nonce"),
        payload,
      },
      this.options.group.secret,
    );
    await writeFrame(socket, response);
    socket.end();
  }

  private async readManifests(signal?: AbortSignal): Promise<ManifestReadResult> {
    const paths = this.paths;
    if (!paths) throw new Error("Pi Agent Swarm transport is not started");
    throwIfAborted(signal, "Pi Agent Swarm peer discovery aborted");
    const records: ManifestRecord[] = [];
    const issues: SwarmDiscoveryIssue[] = [];
    const seenPaths = new Set<string>();
    const currentUid = typeof process.getuid === "function" ? BigInt(process.getuid()) : undefined;
    let scannedEntries = 0;
    let saturated = false;

    for (const entry of readdirSync(paths.directory, { withFileTypes: true })) {
      throwIfAborted(signal, "Pi Agent Swarm peer discovery aborted");
      if (scannedEntries >= MAX_RUNTIME_SCAN_ENTRIES) {
        saturated = true;
        addIssue(issues, { code: "scan_saturated" });
        break;
      }
      scannedEntries += 1;
      if (!entry.isFile()) continue;
      if (entry.name === LEAD_RECORD_FILE) continue;
      const endpointId = endpointIdFromManifestName(entry.name);
      if (!endpointId) {
        if (entry.name.endsWith(".json")) addIssue(issues, { code: "invalid_manifest" });
        continue;
      }
      if (records.length >= MAX_DISCOVERY_MANIFESTS) {
        saturated = true;
        addIssue(issues, { code: "scan_saturated" });
        continue;
      }
      const manifestPath = join(paths.directory, entry.name);
      seenPaths.add(manifestPath);
      try {
        const cached = this.tryReadCachedManifest(manifestPath, currentUid);
        if (cached) {
          records.push(cached);
          continue;
        }
        const loaded = await readManifest(paths.directory, manifestPath, endpointId, this.options.group, currentUid);
        this.manifestCache.set(manifestPath, loaded);
        records.push(loaded.record);
      } catch {
        this.manifestCache.delete(manifestPath);
        addIssue(issues, { code: "invalid_manifest", endpointId });
      }
    }

    for (const cachedPath of this.manifestCache.keys()) {
      if (!seenPaths.has(cachedPath)) this.manifestCache.delete(cachedPath);
    }

    throwIfAborted(signal, "Pi Agent Swarm peer discovery aborted");
    records.sort((left, right) => left.manifest.endpointId.localeCompare(right.manifest.endpointId));
    return { records, issues, scannedEntries, saturated };
  }

  private tryReadCachedManifest(manifestPath: string, currentUid: bigint | undefined): ManifestRecord | undefined {
    const cached = this.manifestCache.get(manifestPath);
    if (!cached) return undefined;
    const info = lstatSync(manifestPath, { bigint: true });
    assertPrivateManifestStats(info, currentUid);
    if (
      cached.dev !== info.dev ||
      cached.ino !== info.ino ||
      cached.mtimeMs !== info.mtimeMs ||
      cached.ctimeMs !== info.ctimeMs ||
      cached.size !== info.size ||
      cached.mode !== info.mode ||
      cached.uid !== info.uid
    ) {
      return undefined;
    }
    const socketIdentity = verifyPrivateSocketSync(cached.record.socketPath, currentUid);
    if (socketIdentity) cached.record.socketIdentity = socketIdentity;
    else delete cached.record.socketIdentity;
    return cached.record;
  }

  private async request(
    record: ManifestRecord,
    payload: SignedSwarmFrame["payload"],
    signal?: AbortSignal,
    timeoutMs = this.options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
  ): Promise<SignedSwarmFrame> {
    throwIfAborted(signal, "Pi Agent Swarm request aborted");
    const requestId = randomId("req");
    const frame = createSignedFrame(
      {
        groupId: this.options.group.id,
        requestId,
        targetSessionId: record.manifest.sessionId,
        targetEndpointId: record.manifest.endpointId,
        senderSessionId: this.peer.sessionId,
        senderEndpointId: this.peer.endpointId,
        issuedAt: this.now(),
        nonce: randomId("nonce"),
        payload,
      },
      this.options.group.secret,
    );
    const value = await requestFrame(record.socketPath, frame, signal, timeoutMs);
    throwIfAborted(signal, "Pi Agent Swarm request aborted");
    const response = verifySignedFrame(value, this.options.group.secret, {
      expectedGroupId: this.options.group.id,
      expectedTargetSessionId: this.peer.sessionId,
      expectedTargetEndpointId: this.peer.endpointId,
      now: this.now(),
      replay: this.responseReplay,
    });
    if (
      response.requestId !== requestId ||
      response.senderSessionId !== record.manifest.sessionId ||
      response.senderEndpointId !== record.manifest.endpointId
    ) {
      throw new Error("Pi Agent Swarm response identity does not match its request");
    }
    return response;
  }

  private async resolveUniqueTarget(
    targetSessionId: string,
    candidates: ManifestRecord[],
    signal?: AbortSignal,
  ): Promise<ManifestRecord | undefined> {
    const live: ManifestRecord[] = [];
    await Promise.all(
      candidates.map(async (record) => {
        try {
          const response = await this.request(
            record,
            { kind: "describe" },
            signal,
            this.options.discoveryProbeTimeoutMs ?? DEFAULT_DISCOVERY_PROBE_TIMEOUT_MS,
          );
          if (response.payload.kind !== "description") return;
          assertDescriptionMatchesManifest(response.payload.peer, record);
          live.push(record);
        } catch (error) {
          if (isAbortError(error)) throw error;
          if (isDeadEndpointError(error)) await this.removeStaleRecord(record);
        }
      }),
    );
    if (live.length > 1) throw new Error(`Pi Agent Swarm session ${targetSessionId} has conflicting live endpoints`);
    return live[0];
  }

  private async removeStaleRecord(record: ManifestRecord): Promise<void> {
    this.manifestCache.delete(record.manifestPath);
    try {
      const current = await readBoundedUtf8(record.manifestPath, MAX_MANIFEST_BYTES);
      if (current !== record.raw) return;
      await rm(record.manifestPath, { force: true });
      if (record.socketIdentity) {
        const info = await lstat(record.socketPath, { bigint: true }).catch(() => undefined);
        if (info?.isSocket() && info.dev === record.socketIdentity.dev && info.ino === record.socketIdentity.ino) {
          await rm(record.socketPath, { force: true });
        }
      }
    } catch {
      // A concurrent owner change wins over stale cleanup.
    }
  }

  private rememberLegacyNoTaskStatusEndpoint(endpointId: string): void {
    if (this.legacyNoTaskStatusEndpoints.has(endpointId)) return;
    if (this.legacyNoTaskStatusEndpoints.size >= MAX_DISCOVERY_MANIFESTS) {
      const oldest = this.legacyNoTaskStatusEndpoints.values().next().value as string | undefined;
      if (oldest !== undefined) this.legacyNoTaskStatusEndpoints.delete(oldest);
    }
    this.legacyNoTaskStatusEndpoints.add(endpointId);
  }

  private assertStarted(): void {
    if (!this.startPromise || !this.paths || this.stopped) {
      throw new Error("Pi Agent Swarm transport is not started");
    }
  }

  private async cleanup(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    if (server) await closeSocketServer(server);
    await Promise.allSettled([...this.pendingTasks]);
    this.pendingTasks.clear();
    this.pendingMessageKeys.clear();
    this.manifestCache.clear();
    this.legacyNoTaskStatusEndpoints.clear();
    this.kickoffPending = false;
    this.inflightDeliveries = 0;
    const paths = this.paths;
    if (paths && this.ownsEndpointFiles) await removeOwnedEndpoint(paths);
    this.ownsEndpointFiles = false;
    this.paths = undefined;
  }
}

function ackError(status: "rejected" | "busy", code: SwarmAckCode, error: string): SwarmAckPayload {
  return { kind: "ack", status, code, error };
}

function stripTaskStatus(message: SwarmMessage): SwarmMessage {
  if (message.taskStatus === undefined) return message;
  const { taskStatus: _omitted, ...legacy } = message;
  return legacy;
}

function boundedAckError(error: unknown): string {
  const text = errorMessage(error).trim() || "Target session rejected the message";
  return text.length > 500 ? `${text.slice(0, 497)}...` : text;
}

async function assertEndpointPathsAvailable(paths: EndpointPaths): Promise<void> {
  for (const path of [paths.manifestPath, paths.socketPath]) {
    try {
      await lstat(path);
      throw new Error("Pi Agent Swarm endpoint identity is already in use");
    } catch (error) {
      if (isMissingError(error)) continue;
      throw error;
    }
  }
}

function assertPrivateOwnerAndMode(
  info: { uid: bigint; mode: bigint },
  currentUid: bigint | undefined,
  label: string,
): void {
  if (currentUid !== undefined && info.uid !== currentUid) {
    throw new Error(`Pi Agent Swarm endpoint ${label} has another owner`);
  }
  if ((Number(info.mode) & 0o777) !== 0o600) {
    throw new Error(`Pi Agent Swarm endpoint ${label} permissions are not private`);
  }
}

function assertPrivateManifestStats(
  info: { isSymbolicLink(): boolean; isFile(): boolean; size: bigint; uid: bigint; mode: bigint },
  currentUid: bigint | undefined,
): void {
  if (info.isSymbolicLink() || !info.isFile() || info.size > BigInt(MAX_MANIFEST_BYTES)) {
    throw new Error("Pi Agent Swarm endpoint manifest is invalid");
  }
  assertPrivateOwnerAndMode(info, currentUid, "manifest");
}

function verifyPrivateSocketSync(
  socketPath: string,
  currentUid: bigint | undefined,
): { dev: bigint; ino: bigint } | undefined {
  let socketInfo: ReturnType<typeof lstatSync> & { dev: bigint; ino: bigint; uid: bigint; mode: bigint };
  try {
    socketInfo = lstatSync(socketPath, { bigint: true }) as typeof socketInfo;
  } catch (error) {
    if (isMissingError(error)) return undefined;
    throw error;
  }
  if (!socketInfo.isSocket()) throw new Error("Pi Agent Swarm endpoint path is not a Unix socket");
  assertPrivateOwnerAndMode(socketInfo, currentUid, "socket");
  return { dev: socketInfo.dev, ino: socketInfo.ino };
}

async function readManifest(
  directory: string,
  manifestPath: string,
  endpointId: string,
  group: SwarmGroup,
  currentUid: bigint | undefined,
): Promise<CachedManifestEntry> {
  assertOwnedPath(directory, manifestPath, ".json");
  const handle = await open(manifestPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat({ bigint: true });
    assertPrivateManifestStats(info, currentUid);
    const raw = await readBoundedHandleUtf8(handle, MAX_MANIFEST_BYTES);
    const manifest = verifySignedEndpointManifest(JSON.parse(raw) as unknown, group.secret, {
      expectedGroupId: group.id,
      expectedEndpointId: endpointId,
    });
    const socketPath = join(directory, manifest.socketName);
    if (dirname(resolve(socketPath)) !== resolve(directory)) {
      throw new Error("Pi Agent Swarm endpoint socket path is invalid");
    }
    const socketIdentity = verifyPrivateSocketSync(socketPath, currentUid);
    return {
      dev: info.dev,
      ino: info.ino,
      mtimeMs: info.mtimeMs,
      ctimeMs: info.ctimeMs,
      size: info.size,
      mode: info.mode,
      uid: info.uid,
      record: { manifest, manifestPath, socketPath, raw, ...(socketIdentity ? { socketIdentity } : {}) },
    };
  } finally {
    await handle.close();
  }
}

function assertDescriptionMatchesManifest(peer: SwarmPeerDescription, record: ManifestRecord): void {
  if (
    peer.sessionId !== record.manifest.sessionId ||
    peer.endpointId !== record.manifest.endpointId ||
    peer.pid !== record.manifest.pid
  ) {
    throw new Error("Pi Agent Swarm peer identity does not match its endpoint manifest");
  }
}

function deliveryAck(payload: SwarmAckPayload): SwarmDeliveryAck {
  return {
    accepted: payload.status === "accepted" || payload.status === "duplicate",
    duplicate: payload.status === "duplicate",
    ...(payload.code ? { code: payload.code } : {}),
    ...(payload.error ? { error: payload.error } : {}),
    ...(payload.retryAfterMs !== undefined ? { retryAfterMs: payload.retryAfterMs } : {}),
  };
}

function addIssue(issues: SwarmDiscoveryIssue[], issue: SwarmDiscoveryIssue): void {
  if (issues.length >= MAX_DISCOVERY_ISSUES) return;
  if (
    issues.some(
      (existing) =>
        existing.code === issue.code &&
        existing.sessionId === issue.sessionId &&
        existing.endpointId === issue.endpointId,
    )
  ) {
    return;
  }
  issues.push(issue);
}

function randomId(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString("hex")}`;
}

function deadlineSignal(milliseconds: number, message: string): { signal: AbortSignal; dispose(): void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(abortError(message)), milliseconds);
  timer.unref();
  return { signal: controller.signal, dispose: () => clearTimeout(timer) };
}

function secretEqual(actual: string | undefined, expected: string | undefined): boolean {
  if (!actual || !expected) return false;
  const actualBytes = Buffer.from(actual);
  const expectedBytes = Buffer.from(expected);
  return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes);
}

function raceWithSignal<T>(task: Promise<T>, signal: AbortSignal, message: string): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError(message));
  return new Promise<T>((resolvePromise, rejectPromise) => {
    let settled = false;
    const settle = (operation: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      operation();
    };
    const onAbort = () => settle(() => rejectPromise(abortError(message)));
    signal.addEventListener("abort", onAbort, { once: true });
    void task.then(
      (value) => settle(() => resolvePromise(value)),
      (error) => settle(() => rejectPromise(error instanceof Error ? error : new Error(String(error)))),
    );
  });
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}
