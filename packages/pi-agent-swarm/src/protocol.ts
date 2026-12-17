import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { TextDecoder } from "node:util";
import { isRecord } from "./internal-utils.js";

export const SWARM_PROTOCOL_VERSION = 3;
export const INVITE_PREFIX = "piagentswarm:v1:";
export const MAX_FRAME_BYTES = 32 * 1024;
export const MAX_MESSAGE_BYTES = 16 * 1024;
export const DEFAULT_CLOCK_SKEW_MS = 60_000;
export const DEFAULT_MESSAGE_TTL_MS = 2 * 60_000;
export const MAX_MESSAGE_LIFETIME_MS = 5 * 60_000;

const GROUP_DOMAIN = "pi-agent-swarm/group/v1\0";
const FRAME_MAC_DOMAIN = "pi-agent-swarm/frame/v2\0";
const MANIFEST_MAC_DOMAIN = "pi-agent-swarm/manifest/v2\0";
const BASE64URL_32_BYTES = /^[A-Za-z0-9_-]{43}$/u;
const BASE64URL_MAC = /^[A-Za-z0-9_-]{43}$/u;
const HEX_COLOR = /^#[0-9a-f]{6}$/u;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

const keySet = (list: string): ReadonlySet<string> => new Set(list.split(" "));

const ACK_CODES = new Set<SwarmAckCode>(
  "context_handoff delivery_failed kickoff_consumed launch_mismatch rate_limited requests_disabled shutdown_unauthorized target_busy".split(
    " ",
  ) as SwarmAckCode[],
);

const MESSAGE_KEYS = keySet(
  "expiresAt fromCwd fromName fromSessionId id issuedAt kind launchId mode replyTo taskStatus text toSessionId",
);
const PEER_DESCRIPTION_KEYS = keySet(
  "acceptsRequests color cwd endpointId launchId name pid protocolVersion sessionId",
);
const UNSIGNED_FRAME_KEYS = keySet(
  "groupId issuedAt nonce payload requestId senderEndpointId senderSessionId targetEndpointId targetSessionId",
);
const SIGNED_FRAME_KEYS: ReadonlySet<string> = new Set([...UNSIGNED_FRAME_KEYS, "mac", "version"]);
const DESCRIBE_PAYLOAD_KEYS = keySet("kind");
const DESCRIPTION_PAYLOAD_KEYS = keySet("kind peer");
const MESSAGE_PAYLOAD_KEYS = keySet("kickoffCapability kind message");
const ACK_PAYLOAD_KEYS = keySet("code error kind retryAfterMs status");
const UNSIGNED_MANIFEST_KEYS = keySet("endpointId groupId pid publishedAt sessionId socketName");
const SIGNED_MANIFEST_KEYS: ReadonlySet<string> = new Set([...UNSIGNED_MANIFEST_KEYS, "mac", "version"]);

export interface SwarmGroup {
  id: string;
  secret: Buffer;
}

export type SwarmMessageMode = "notify" | "request" | "reply" | "kickoff";

/**
 * Routes a message: `undefined` or `"steer"` enter the model context, while
 * `"lead"`, `"shutdown"`, and `"handoff"` stay on the control plane and never reach the model.
 */
export type SwarmMessageKind = "lead" | "steer" | "shutdown" | "handoff";

export interface SwarmMessage {
  id: string;
  fromSessionId: string;
  fromName?: string;
  fromCwd?: string;
  toSessionId: string;
  mode: SwarmMessageMode;
  text: string;
  issuedAt: number;
  expiresAt: number;
  replyTo?: string;
  launchId?: string;
  kind?: SwarmMessageKind;
  taskStatus?: "working" | "completed";
}

export interface SwarmPeerDescription {
  protocolVersion: number;
  sessionId: string;
  endpointId: string;
  name?: string;
  color?: string;
  cwd: string;
  pid: number;
  launchId?: string;
  acceptsRequests: boolean;
}

export type SwarmLocalPeerDescription = Omit<SwarmPeerDescription, "endpointId">;

export type SwarmAckStatus = "accepted" | "duplicate" | "rejected" | "busy";

export type SwarmAckCode =
  | "context_handoff"
  | "delivery_failed"
  | "kickoff_consumed"
  | "launch_mismatch"
  | "rate_limited"
  | "requests_disabled"
  | "shutdown_unauthorized"
  | "target_busy";

export interface SwarmAckPayload {
  kind: "ack";
  status: SwarmAckStatus;
  code?: SwarmAckCode;
  error?: string;
  retryAfterMs?: number;
}

export type SwarmPayload =
  | { kind: "describe" }
  | { kind: "description"; peer: SwarmPeerDescription }
  | { kind: "message"; message: SwarmMessage; kickoffCapability?: string }
  | SwarmAckPayload;

export interface UnsignedSwarmFrame {
  groupId: string;
  requestId: string;
  targetSessionId: string;
  targetEndpointId: string;
  senderSessionId: string;
  senderEndpointId: string;
  issuedAt: number;
  nonce: string;
  payload: SwarmPayload;
}

export interface SignedSwarmFrame extends UnsignedSwarmFrame {
  version: typeof SWARM_PROTOCOL_VERSION;
  mac: string;
}

export interface UnsignedEndpointManifest {
  groupId: string;
  endpointId: string;
  sessionId: string;
  socketName: string;
  pid: number;
  publishedAt: number;
}

export interface SignedEndpointManifest extends UnsignedEndpointManifest {
  version: typeof SWARM_PROTOCOL_VERSION;
  mac: string;
}

export interface VerifyFrameOptions {
  expectedGroupId: string;
  expectedTargetSessionId: string;
  expectedTargetEndpointId: string;
  now?: number;
  maxClockSkewMs?: number;
  replay?: ReplayWindow;
}

export function createGroup(secret: Uint8Array = randomBytes(32)): SwarmGroup {
  const copied = Buffer.from(secret);
  if (copied.length !== 32) throw new Error("Pi Agent Swarm group secret must be exactly 32 bytes");
  const id = createHash("sha256").update(GROUP_DOMAIN).update(copied).digest("hex").slice(0, 32);
  return { id, secret: copied };
}

export function formatInvite(secret: Uint8Array): string {
  return `${INVITE_PREFIX}${createGroup(secret).secret.toString("base64url")}`;
}

export function parseInvite(value: string): SwarmGroup {
  if (value !== value.trim() || !value.startsWith(INVITE_PREFIX)) {
    throw new Error("Pi Agent Swarm invite is invalid");
  }
  const encoded = value.slice(INVITE_PREFIX.length);
  if (!BASE64URL_32_BYTES.test(encoded)) throw new Error("Pi Agent Swarm invite is invalid");
  let secret: Buffer;
  try {
    secret = Buffer.from(encoded, "base64url");
  } catch {
    throw new Error("Pi Agent Swarm invite is invalid");
  }
  if (secret.length !== 32 || secret.toString("base64url") !== encoded) {
    throw new Error("Pi Agent Swarm invite is invalid");
  }
  return createGroup(secret);
}

export function createSignedFrame(input: UnsignedSwarmFrame, secret: Uint8Array): SignedSwarmFrame {
  const frameWithoutMac = {
    version: SWARM_PROTOCOL_VERSION as typeof SWARM_PROTOCOL_VERSION,
    ...normalizeUnsignedFrame(input),
  };
  return {
    ...frameWithoutMac,
    mac: keyedMac(FRAME_MAC_DOMAIN, frameWithoutMac, secret),
  };
}

export function verifySignedFrame(value: unknown, secret: Uint8Array, options: VerifyFrameOptions): SignedSwarmFrame {
  const frame = normalizeSignedFrame(value);
  if (frame.groupId !== options.expectedGroupId) {
    throw new Error("Pi Agent Swarm frame belongs to the wrong group");
  }
  if (frame.targetSessionId !== options.expectedTargetSessionId) {
    throw new Error("Pi Agent Swarm frame targets another session");
  }
  if (frame.targetEndpointId !== options.expectedTargetEndpointId) {
    throw new Error("Pi Agent Swarm frame targets another endpoint instance");
  }
  const now = options.now ?? Date.now();
  const maxClockSkewMs = options.maxClockSkewMs ?? DEFAULT_CLOCK_SKEW_MS;
  if (Math.abs(now - frame.issuedAt) > maxClockSkewMs) {
    throw new Error("Pi Agent Swarm frame expired outside the accepted clock window");
  }
  const { mac, ...unsigned } = frame;
  const expected = keyedMac(FRAME_MAC_DOMAIN, unsigned, secret);
  if (!safeMacEqual(mac, expected)) throw new Error("Pi Agent Swarm frame authentication failed");
  const replayKey = `${frame.senderSessionId}:${frame.senderEndpointId}:${frame.requestId}:${frame.nonce}`;
  if (options.replay && !options.replay.accept(replayKey, now)) {
    throw new Error("Pi Agent Swarm frame was replayed");
  }
  return frame;
}

export function createSignedEndpointManifest(
  input: UnsignedEndpointManifest,
  secret: Uint8Array,
): SignedEndpointManifest {
  const manifestWithoutMac = {
    version: SWARM_PROTOCOL_VERSION as typeof SWARM_PROTOCOL_VERSION,
    ...normalizeUnsignedEndpointManifest(input),
  };
  return {
    ...manifestWithoutMac,
    mac: keyedMac(MANIFEST_MAC_DOMAIN, manifestWithoutMac, secret),
  };
}

export function verifySignedEndpointManifest(
  value: unknown,
  secret: Uint8Array,
  options: { expectedGroupId: string; expectedEndpointId: string },
): SignedEndpointManifest {
  const manifest = normalizeSignedEndpointManifest(value);
  if (manifest.groupId !== options.expectedGroupId) {
    throw new Error("Pi Agent Swarm endpoint manifest belongs to the wrong group");
  }
  if (manifest.endpointId !== options.expectedEndpointId) {
    throw new Error("Pi Agent Swarm endpoint manifest identity does not match its filename");
  }
  if (manifest.socketName !== `${manifest.endpointId}.sock`) {
    throw new Error("Pi Agent Swarm endpoint manifest socket does not match its identity");
  }
  const { mac, ...unsigned } = manifest;
  const expected = keyedMac(MANIFEST_MAC_DOMAIN, unsigned, secret);
  if (!safeMacEqual(mac, expected)) {
    throw new Error("Pi Agent Swarm endpoint manifest authentication failed");
  }
  return manifest;
}

export function validateMessage(value: unknown): SwarmMessage {
  if (!isRecord(value)) throw new Error("Pi Agent Swarm message must be an object");
  assertExactKeys(value, MESSAGE_KEYS, "message");
  const id = requiredId(value.id, "message id");
  const fromSessionId = requiredId(value.fromSessionId, "sender session id");
  const fromName = optionalBoundedString(value.fromName, "sender name", 200);
  const fromCwd = optionalBoundedString(value.fromCwd, "sender cwd", 4_096);
  const toSessionId = requiredId(value.toSessionId, "target session id");
  const mode = value.mode;
  if (mode !== "notify" && mode !== "request" && mode !== "reply" && mode !== "kickoff") {
    throw new Error("Pi Agent Swarm message mode is invalid");
  }
  if (typeof value.text !== "string") throw new Error("Pi Agent Swarm message text must be a string");
  if (value.text.length * 4 > MAX_MESSAGE_BYTES && Buffer.byteLength(value.text, "utf8") > MAX_MESSAGE_BYTES) {
    throw new Error("Pi Agent Swarm message is too large");
  }
  const issuedAt = finiteInteger(value.issuedAt, "message issued time");
  const expiresAt = finiteInteger(value.expiresAt, "message expiry time");
  if (expiresAt <= issuedAt || expiresAt - issuedAt > MAX_MESSAGE_LIFETIME_MS) {
    throw new Error("Pi Agent Swarm message lifetime is invalid");
  }
  const replyTo = optionalId(value.replyTo, "reply message id");
  const launchId = optionalId(value.launchId, "launch id");
  if (
    value.kind !== undefined &&
    value.kind !== "lead" &&
    value.kind !== "steer" &&
    value.kind !== "shutdown" &&
    value.kind !== "handoff"
  ) {
    throw new Error("Pi Agent Swarm message kind is invalid");
  }
  if (value.kind === "handoff" && mode !== "notify") {
    throw new Error("Pi Agent Swarm handoff must be a notify control message");
  }
  if (value.taskStatus !== undefined && value.taskStatus !== "working" && value.taskStatus !== "completed") {
    throw new Error("Pi Agent Swarm message taskStatus is invalid");
  }
  if (mode === "reply" && !replyTo) throw new Error("Pi Agent Swarm reply requires a reply message id");
  if (mode === "kickoff" && !launchId) throw new Error("Pi Agent Swarm kickoff requires a launch id");
  return {
    id,
    fromSessionId,
    ...(fromName ? { fromName } : {}),
    ...(fromCwd ? { fromCwd } : {}),
    toSessionId,
    mode,
    text: value.text,
    issuedAt,
    expiresAt,
    ...(replyTo ? { replyTo } : {}),
    ...(launchId ? { launchId } : {}),
    ...(value.kind !== undefined ? { kind: value.kind as SwarmMessageKind } : {}),
    ...(value.taskStatus !== undefined ? { taskStatus: value.taskStatus } : {}),
  };
}

export function validateMessageTiming(message: SwarmMessage, now: number): void {
  if (message.issuedAt > now + DEFAULT_CLOCK_SKEW_MS) {
    throw new Error("Pi Agent Swarm message was issued too far in the future");
  }
  if (message.expiresAt < now) throw new Error("Pi Agent Swarm message has expired");
}

export class ReplayWindow {
  private readonly entries = new Map<string, number>();
  private queueKeys: string[] = [];
  private queueExpiries: number[] = [];
  private queueHead = 0;
  private maxNow = Number.NEGATIVE_INFINITY;
  private monotonic = true;

  constructor(
    private readonly capacity: number,
    private readonly ttlMs: number,
  ) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new Error("Replay capacity is invalid");
    if (!Number.isFinite(ttlMs) || ttlMs < 1) throw new Error("Replay TTL is invalid");
  }

  accept(key: string, now: number): boolean {
    const existing = this.entries.get(key);
    // INV-33: Inclusive expiry (`expiresAt >= now`) closes the exact 2*skew boundary off-by-one replay.
    if (existing !== undefined && existing >= now) return false;
    this.insert(key, now, existing !== undefined);
    return true;
  }

  has(key: string, now: number): boolean {
    const expiresAt = this.entries.get(key);
    if (expiresAt === undefined) return false;
    if (expiresAt < now) {
      this.entries.delete(key);
      return false;
    }
    return true;
  }

  record(key: string, now: number): void {
    this.insert(key, now, this.entries.has(key));
  }

  get size(): number {
    return this.entries.size;
  }

  private insert(key: string, now: number, existed: boolean): void {
    if (now < this.maxNow) {
      this.monotonic = false;
    } else {
      this.maxNow = now;
    }
    if (this.monotonic) {
      this.pruneQueueHead(now);
    }
    const expiresAt = now + this.ttlMs;
    if (existed) this.entries.delete(key);
    this.entries.set(key, expiresAt);
    this.queueKeys.push(key);
    this.queueExpiries.push(expiresAt);

    if (this.entries.size > this.capacity) {
      if (!this.monotonic) this.pruneAll(now);
      while (this.entries.size > this.capacity && this.queueHead < this.queueKeys.length) {
        const oldestKey = this.queueKeys[this.queueHead];
        const oldestExp = this.queueExpiries[this.queueHead];
        this.queueHead += 1;
        if (oldestKey !== undefined && this.entries.get(oldestKey) === oldestExp) {
          this.entries.delete(oldestKey);
        }
      }
    }

    if (this.queueHead > 256 && this.queueHead * 2 >= this.queueKeys.length) {
      this.queueKeys = this.queueKeys.slice(this.queueHead);
      this.queueExpiries = this.queueExpiries.slice(this.queueHead);
      this.queueHead = 0;
    }
    if (this.entries.size === 0) {
      this.queueKeys.length = 0;
      this.queueExpiries.length = 0;
      this.queueHead = 0;
      this.monotonic = true;
      this.maxNow = Number.NEGATIVE_INFINITY;
    }
  }

  private pruneQueueHead(now: number): void {
    while (this.queueHead < this.queueKeys.length) {
      const exp = this.queueExpiries[this.queueHead];
      if (exp === undefined || exp >= now) break;
      const key = this.queueKeys[this.queueHead];
      this.queueHead += 1;
      if (key !== undefined && this.entries.get(key) === exp) {
        this.entries.delete(key);
      }
    }
  }

  private pruneAll(now: number): void {
    for (const [key, expiresAt] of this.entries) {
      if (expiresAt < now) this.entries.delete(key);
    }
  }
}

export class FixedWindowRateLimiter {
  private readonly entries = new Map<string, { start: number; count: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly maxKeys = 128,
  ) {
    if (!Number.isInteger(limit) || limit < 1) throw new Error("Rate limit is invalid");
    if (!Number.isFinite(windowMs) || windowMs < 1) throw new Error("Rate window is invalid");
    if (!Number.isInteger(maxKeys) || maxKeys < 1) throw new Error("Rate key limit is invalid");
  }

  accept(key: string, now: number): boolean {
    const current = this.entries.get(key);
    if (!current) {
      this.entries.set(key, { start: now, count: 1 });
      this.trim();
      return true;
    }
    // INV-40: Small clock rollbacks (< windowMs) must not reset quota; only full-window jumps (>= windowMs) start a new window.
    if (Math.abs(now - current.start) >= this.windowMs) {
      current.start = now;
      current.count = 1;
      return true;
    }
    if (current.count >= this.limit) return false;
    current.count += 1;
    return true;
  }

  retryAfterMs(key: string, now: number): number {
    const current = this.entries.get(key);
    if (!current || Math.abs(now - current.start) >= this.windowMs) return 0;
    if (now < current.start) return Math.max(1, this.windowMs);
    return Math.max(1, current.start + this.windowMs - now);
  }

  private trim(): void {
    while (this.entries.size > this.maxKeys) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }
}

export interface JsonLineDecoderOptions {
  onValue(value: unknown): void;
  onError(error: Error): void;
  maxBytes?: number;
}

export class JsonLineDecoder {
  private accBuf: Buffer | null = null;
  private bufferedBytes = 0;
  private discarding = false;
  private readonly maxBytes: number;

  constructor(private readonly options: JsonLineDecoderOptions) {
    const maxBytes = options.maxBytes ?? MAX_FRAME_BYTES;
    // INV-33: Reject NaN, Infinity, non-integers, or non-positive maxBytes.
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
      throw new Error("Pi Agent Swarm JSONL maxBytes is invalid");
    }
    this.maxBytes = maxBytes;
  }

  push(chunk: Buffer | Uint8Array): void {
    const raw = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    let offset = 0;
    if (this.discarding) {
      const newline = raw.indexOf(0x0a);
      if (newline < 0) return;
      offset = newline + 1;
      this.discarding = false;
    }
    if (offset >= raw.length) return;

    while (offset < raw.length) {
      const newline = raw.indexOf(0x0a, offset);
      if (newline < 0) {
        const remainingLen = raw.length - offset;
        const nextTotal = this.bufferedBytes + remainingLen;
        if (nextTotal > this.maxBytes) {
          this.bufferedBytes = 0;
          this.discarding = true;
          this.options.onError(new Error("Pi Agent Swarm JSONL record is too large"));
        } else {
          this.appendToAccumulator(raw, offset, raw.length, nextTotal);
        }
        return;
      }

      const sliceLen = newline - offset;
      const totalLen = this.bufferedBytes + sliceLen;
      if (totalLen > this.maxBytes) {
        this.bufferedBytes = 0;
        this.options.onError(new Error("Pi Agent Swarm JSONL record is too large"));
      } else if (this.bufferedBytes === 0) {
        this.decodeLine(raw.subarray(offset, newline));
      } else {
        const acc = this.appendToAccumulator(raw, offset, newline, totalLen);
        const line = acc.subarray(0, totalLen);
        this.bufferedBytes = 0;
        this.decodeLine(line);
      }
      offset = newline + 1;
    }
  }

  finish(): void {
    if (this.discarding) {
      this.discarding = false;
      return;
    }
    if (this.bufferedBytes === 0 || !this.accBuf) return;
    const line = this.accBuf.subarray(0, this.bufferedBytes);
    this.bufferedBytes = 0;
    this.decodeLine(line);
  }

  private appendToAccumulator(src: Buffer, start: number, end: number, needed: number): Buffer {
    if (!this.accBuf || this.accBuf.length < needed) {
      let nextCap = this.accBuf ? this.accBuf.length : 512;
      while (nextCap < needed) nextCap = Math.min(this.maxBytes, nextCap * 2);
      const nextBuf = Buffer.allocUnsafe(nextCap);
      if (this.accBuf && this.bufferedBytes > 0) {
        this.accBuf.copy(nextBuf, 0, 0, this.bufferedBytes);
      }
      this.accBuf = nextBuf;
    }
    if (end > start) {
      src.copy(this.accBuf, this.bufferedBytes, start, end);
      this.bufferedBytes = needed;
    }
    return this.accBuf;
  }

  private decodeLine(value: Buffer): void {
    const line = value.length > 0 && value[value.length - 1] === 0x0d ? value.subarray(0, -1) : value;
    if (line.length === 0) return;
    let text: string;
    try {
      text = UTF8_DECODER.decode(line);
    } catch {
      this.options.onError(new Error("Pi Agent Swarm JSONL record contains invalid UTF-8"));
      return;
    }
    try {
      this.options.onValue(JSON.parse(text));
    } catch {
      this.options.onError(new Error("Pi Agent Swarm JSONL record is malformed JSON"));
    }
  }
}

export function validatePeerDescription(value: unknown): SwarmPeerDescription {
  if (!isRecord(value)) throw new Error("Pi Agent Swarm peer description is invalid");
  assertExactKeys(value, PEER_DESCRIPTION_KEYS, "peer description");
  if (value.protocolVersion !== SWARM_PROTOCOL_VERSION) {
    throw new Error("Pi Agent Swarm peer protocol version is unsupported");
  }
  const sessionId = requiredId(value.sessionId, "peer session id");
  const endpointId = requiredEndpointId(value.endpointId, "peer endpoint id");
  const name = optionalBoundedString(value.name, "peer name", 200);
  const cwd = optionalBoundedString(value.cwd, "peer cwd", 4_096);
  if (cwd === undefined) throw new Error("Pi Agent Swarm peer cwd is invalid");
  const pid = finiteInteger(value.pid, "peer process id");
  if (pid < 1) throw new Error("Pi Agent Swarm peer process id is invalid");
  const launchId = optionalId(value.launchId, "peer launch id");
  if (typeof value.acceptsRequests !== "boolean") {
    throw new Error("Pi Agent Swarm peer request policy is invalid");
  }
  let color: string | undefined;
  if (value.color !== undefined) {
    if (typeof value.color !== "string" || !HEX_COLOR.test(value.color.toLowerCase())) {
      throw new Error("Pi Agent Swarm peer color is invalid");
    }
    color = value.color.toLowerCase();
  }
  return {
    protocolVersion: SWARM_PROTOCOL_VERSION,
    sessionId,
    endpointId,
    ...(name ? { name } : {}),
    ...(color ? { color } : {}),
    cwd,
    pid,
    ...(launchId ? { launchId } : {}),
    acceptsRequests: value.acceptsRequests,
  };
}

function normalizeUnsignedFrame(value: UnsignedSwarmFrame): UnsignedSwarmFrame {
  if (!isRecord(value)) throw new Error("Pi Agent Swarm frame must be an object");
  assertExactKeys(value, UNSIGNED_FRAME_KEYS, "frame");
  return normalizeUnsignedFrameFields(value);
}

function normalizeUnsignedFrameFields(value: Record<string, unknown>): UnsignedSwarmFrame {
  const groupId = value.groupId;
  if (typeof groupId !== "string" || !isLowerHex(groupId, 32)) {
    throw new Error("Pi Agent Swarm frame group id is invalid");
  }
  return {
    groupId,
    requestId: requiredId(value.requestId, "request id"),
    targetSessionId: requiredId(value.targetSessionId, "target session id"),
    targetEndpointId: requiredEndpointId(value.targetEndpointId, "target endpoint id"),
    senderSessionId: requiredId(value.senderSessionId, "sender session id"),
    senderEndpointId: requiredEndpointId(value.senderEndpointId, "sender endpoint id"),
    issuedAt: finiteInteger(value.issuedAt, "frame issued time"),
    nonce: requiredId(value.nonce, "frame nonce"),
    payload: validatePayload(value.payload),
  };
}

function normalizeSignedFrame(value: unknown): SignedSwarmFrame {
  if (!isRecord(value)) throw new Error("Pi Agent Swarm frame must be an object");
  assertExactKeys(value, SIGNED_FRAME_KEYS, "signed frame");
  if (value.version !== SWARM_PROTOCOL_VERSION) {
    throw new Error("Pi Agent Swarm frame protocol version is unsupported");
  }
  const normalized = normalizeUnsignedFrameFields(value);
  if (typeof value.mac !== "string" || !BASE64URL_MAC.test(value.mac)) {
    throw new Error("Pi Agent Swarm frame authentication tag is invalid");
  }
  return { version: SWARM_PROTOCOL_VERSION, ...normalized, mac: value.mac };
}

function validatePayload(value: unknown): SwarmPayload {
  if (!isRecord(value) || typeof value.kind !== "string") {
    throw new Error("Pi Agent Swarm frame payload is invalid");
  }
  if (value.kind === "describe") {
    assertExactKeys(value, DESCRIBE_PAYLOAD_KEYS, "describe payload");
    return { kind: "describe" };
  }
  if (value.kind === "description") {
    assertExactKeys(value, DESCRIPTION_PAYLOAD_KEYS, "description payload");
    return { kind: "description", peer: validatePeerDescription(value.peer) };
  }
  if (value.kind === "message") {
    assertExactKeys(value, MESSAGE_PAYLOAD_KEYS, "message payload");
    const kickoffCapability = optionalId(value.kickoffCapability, "kickoff capability");
    const message = validateMessage(value.message);
    if (kickoffCapability && message.mode !== "kickoff") {
      throw new Error("Pi Agent Swarm kickoff capability is invalid for this message mode");
    }
    return {
      kind: "message",
      message,
      ...(kickoffCapability ? { kickoffCapability } : {}),
    };
  }
  if (value.kind === "ack") {
    assertExactKeys(value, ACK_PAYLOAD_KEYS, "ack payload");
    const status = value.status;
    if (status !== "accepted" && status !== "duplicate" && status !== "rejected" && status !== "busy") {
      throw new Error("Pi Agent Swarm ack status is invalid");
    }
    const code = optionalAckCode(value.code);
    const error = optionalBoundedString(value.error, "ack error", 1_000);
    const retryAfterMs = optionalPositiveInteger(value.retryAfterMs, "ack retry delay", 86_400_000);
    if (status === "accepted" || status === "duplicate") {
      if (code || error || retryAfterMs !== undefined) {
        throw new Error("Pi Agent Swarm successful ack contains rejection details");
      }
    } else if (!code) {
      throw new Error("Pi Agent Swarm rejected ack requires an error code");
    }
    return {
      kind: "ack",
      status,
      ...(code ? { code } : {}),
      ...(error ? { error } : {}),
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  }
  throw new Error("Pi Agent Swarm frame payload kind is invalid");
}

function normalizeUnsignedEndpointManifest(value: UnsignedEndpointManifest): UnsignedEndpointManifest {
  if (!isRecord(value)) throw new Error("Pi Agent Swarm endpoint manifest must be an object");
  assertExactKeys(value, UNSIGNED_MANIFEST_KEYS, "endpoint manifest");
  return normalizeUnsignedEndpointManifestFields(value);
}

function normalizeUnsignedEndpointManifestFields(value: Record<string, unknown>): UnsignedEndpointManifest {
  const groupId = value.groupId;
  if (typeof groupId !== "string" || !isLowerHex(groupId, 32)) {
    throw new Error("Pi Agent Swarm endpoint manifest group id is invalid");
  }
  const endpointId = requiredEndpointId(value.endpointId, "endpoint manifest id");
  const socketName = value.socketName;
  if (typeof socketName !== "string" || socketName !== `${endpointId}.sock`) {
    throw new Error("Pi Agent Swarm endpoint manifest socket name is invalid");
  }
  const pid = finiteInteger(value.pid, "endpoint manifest process id");
  if (pid < 1) throw new Error("Pi Agent Swarm endpoint manifest process id is invalid");
  return {
    groupId,
    endpointId,
    sessionId: requiredId(value.sessionId, "endpoint manifest session id"),
    socketName,
    pid,
    publishedAt: finiteInteger(value.publishedAt, "endpoint manifest publication time"),
  };
}

function normalizeSignedEndpointManifest(value: unknown): SignedEndpointManifest {
  if (!isRecord(value)) throw new Error("Pi Agent Swarm endpoint manifest must be an object");
  assertExactKeys(value, SIGNED_MANIFEST_KEYS, "signed endpoint manifest");
  if (value.version !== SWARM_PROTOCOL_VERSION) {
    throw new Error("Pi Agent Swarm endpoint manifest protocol version is unsupported");
  }
  const normalized = normalizeUnsignedEndpointManifestFields(value);
  if (typeof value.mac !== "string" || !BASE64URL_MAC.test(value.mac)) {
    throw new Error("Pi Agent Swarm endpoint manifest authentication tag is invalid");
  }
  return { version: SWARM_PROTOCOL_VERSION, ...normalized, mac: value.mac };
}

function keyedMac(domain: string, value: object, secret: Uint8Array): string {
  const key = Buffer.isBuffer(secret) ? secret : Buffer.from(secret);
  if (key.length !== 32) throw new Error("Pi Agent Swarm group secret must be exactly 32 bytes");
  return createHmac("sha256", key).update(domain).update(canonicalJson(value)).digest("base64url");
}

function safeMacEqual(actual: string, expected: string): boolean {
  const actualBytes = Buffer.from(actual);
  const expectedBytes = Buffer.from(expected);
  return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes);
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Pi Agent Swarm frame contains a non-finite number");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  throw new Error("Pi Agent Swarm frame contains unsupported data");
}

function isSafeId(value: string): boolean {
  const len = value.length;
  if (len === 0 || len > 128) return false;
  for (let i = 0; i < len; i += 1) {
    const c = value.charCodeAt(i);
    if (
      !(
        (c >= 48 && c <= 57) || // 0-9
        (c >= 65 && c <= 90) || // A-Z
        (c >= 97 && c <= 122) || // a-z
        c === 95 || // _
        c === 45 // -
      )
    ) {
      return false;
    }
  }
  return true;
}

function isLowerHex(value: string, expectedLen: number): boolean {
  if (value.length !== expectedLen) return false;
  for (let i = 0; i < expectedLen; i += 1) {
    const c = value.charCodeAt(i);
    if (!((c >= 48 && c <= 57) || (c >= 97 && c <= 102))) return false;
  }
  return true;
}

function requiredId(value: unknown, label: string): string {
  if (typeof value !== "string" || !isSafeId(value)) {
    throw new Error(`Pi Agent Swarm ${label} is invalid`);
  }
  return value;
}

function requiredEndpointId(value: unknown, label: string): string {
  if (typeof value !== "string" || !isLowerHex(value, 24)) {
    throw new Error(`Pi Agent Swarm ${label} is invalid`);
  }
  return value;
}

function optionalId(value: unknown, label: string): string | undefined {
  return value === undefined ? undefined : requiredId(value, label);
}

function optionalAckCode(value: unknown): SwarmAckCode | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !ACK_CODES.has(value as SwarmAckCode)) {
    throw new Error("Pi Agent Swarm ack error code is invalid");
  }
  return value as SwarmAckCode;
}

function optionalBoundedString(value: unknown, label: string, maxBytes: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || (value.length * 4 > maxBytes && Buffer.byteLength(value, "utf8") > maxBytes)) {
    throw new Error(`Pi Agent Swarm ${label} is invalid`);
  }
  return value;
}

function optionalPositiveInteger(value: unknown, label: string, maximum: number): number | undefined {
  if (value === undefined) return undefined;
  const normalized = finiteInteger(value, label);
  if (normalized < 1 || normalized > maximum) throw new Error(`Pi Agent Swarm ${label} is invalid`);
  return normalized;
}

function finiteInteger(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new Error(`Pi Agent Swarm ${label} is invalid`);
  }
  return value;
}

function assertExactKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>, label: string): void {
  for (const key in value) {
    if (Object.hasOwn(value, key) && !allowed.has(key)) {
      throw new Error(`Pi Agent Swarm ${label} contains an unknown field`);
    }
  }
}
