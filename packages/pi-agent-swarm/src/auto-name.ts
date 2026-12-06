import { type Api, type AssistantMessage, contentText, type Model } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { safeTerminalLine } from "./text.js";

/** Prefix applied to auto-generated session names, replacing the MANAGER-<id> default. */
export const AUTO_NAME_PREFIX = "MAN-";
/** Auto-naming runs once, after this many completed turns. */
export const AUTO_NAME_TURN_THRESHOLD = 3;
/** Maximum length of the generated title (the part after `MAN-`), in Unicode code points. */
export const AUTO_NAME_MAX_TITLE_CHARS = 24;
/** Per-message and total caps on the conversation excerpt sent to the title model. */
export const AUTO_NAME_MAX_MESSAGE_CHARS = 500;
export const AUTO_NAME_MAX_CONTEXT_CHARS = 2_000;
/** Wall-clock budget for the one-shot title completion. */
export const AUTO_NAME_TIMEOUT_MS = 120_000;
/** Output token cap for non-reasoning models to keep title completions compact and skip proxy tool injection. */
export const AUTO_NAME_NON_REASONING_MAX_TOKENS = 128;

/** Maximum title-completion attempts per session before auto-naming gives up. */
export const AUTO_NAME_MAX_ATTEMPTS = 3;

/**
 * Documented, versioned, extension-neutral event channel on `pi.events` for
 * extensions that drive an external agent turn without emitting Pi `turn_end`.
 */
export const AUTO_NAME_EXTERNAL_TURN_EVENT = "pi-agent-swarm:external-turn:v1";

/**
 * Minimum accumulated user characters needed for a completed external agent
 * run (`completedRun: true`) to trigger auto-naming before the 3-turn gate.
 */
export const AUTO_NAME_EXTERNAL_MIN_CHARS = 20;

export interface ExternalTurnEventV1 {
  userText: string;
  completedRun: boolean;
}

/** System instruction that suppresses tool calls and enforces structured title tags. */
export const AUTO_NAME_SYSTEM_PROMPT = [
  "You generate short session titles from user messages.",
  "Do not call any tools, do not inspect context or status, and do not explain your answer.",
  "Respond with only <title>SHORT TITLE</title>.",
].join("\n");

// Matches what sessionStart generates: `MANAGER-` or `SOLO-` plus the first 8
// characters of the session id. Session ids are not guaranteed to be hex (UUIDs
// can put a hyphen inside the first 8 characters), so accept any non-space run.
const DEFAULT_MANAGER_NAME_PATTERN = /^MANAGER-\S{8}$/u;
const DEFAULT_SOLO_NAME_PATTERN = /^SOLO-\S{8}$/u;
const AUTO_NAME_MODEL_PATTERN = /^[^\s/]+\/[^\s/]+$/u;
const TITLE_TAG_PATTERN = /<title\b[^>]*>([\s\S]*?)<\/title>/giu;
const PAIRED_XML_BLOCK_PATTERN = /<([a-z][a-z0-9_-]*)(?:\s[^>]*)?>[\s\S]*?<\/\1>/giu;
const BARE_XML_TAG_LINE_PATTERN = /^<\/?[a-z][a-z0-9_-]*(?:\s[^>]*)?\/?>$/iu;
const PROXY_STATUS_LINE_PATTERN = /^(?:(?:[\p{So}\p{Sk}\p{Cf}]|\ufe0f|\u200d)+\s*)\[[^\]]+\]/u;
const ACP_MARKER_PATTERN = /\[ACP\]/iu;

/** The default name assigned to activated leader sessions before auto-naming kicks in. */
export function isDefaultManagerName(name: string | undefined): boolean {
  return name !== undefined && DEFAULT_MANAGER_NAME_PATTERN.test(name);
}

/** The default name assigned to standalone SOLO sessions before auto-naming kicks in. */
export function isDefaultSoloName(name: string | undefined): boolean {
  return name !== undefined && DEFAULT_SOLO_NAME_PATTERN.test(name);
}

/** True for either extension-generated bootstrap session name (SOLO-<id8> or MANAGER-<id8>). */
export function isDefaultSessionName(name: string | undefined): boolean {
  return isDefaultManagerName(name) || isDefaultSoloName(name);
}

/** Validate the `provider/id` shape accepted by the `autoNameModel` setting. */
export function isAutoNameModel(value: string): boolean {
  return AUTO_NAME_MODEL_PATTERN.test(value);
}

/** Parse and sanitize an untrusted `pi-agent-swarm:external-turn:v1` event payload. */
export function parseExternalTurnEvent(payload: unknown): ExternalTurnEventV1 | undefined {
  if (!isRecord(payload) || typeof payload.userText !== "string") return undefined;
  const text = safeTerminalLine(payload.userText);
  if (!text) return undefined;
  const clipped = [...text].slice(0, AUTO_NAME_MAX_MESSAGE_CHARS).join("");
  return {
    userText: clipped,
    completedRun: payload.completedRun === true,
  };
}

/**
 * Turn raw model output into a `MAN-<title>` session name. Prefers the last
 * `<title>...</title>` element so proxy-injected status preambles cannot
 * corrupt the name; falls back to stripping paired XML blocks and proxy status
 * noise and keeping the first usable line. Truncates to
 * AUTO_NAME_MAX_TITLE_CHARS code points and returns undefined when nothing
 * usable remains. 24 CJK characters stay well under the 200-byte name budget.
 */
export function toAutoName(raw: string | undefined, prefix: string = AUTO_NAME_PREFIX): string | undefined {
  if (!raw) return undefined;
  const candidate = extractTaggedTitle(raw) ?? extractFallbackTitle(raw);
  if (!candidate) return undefined;
  const title = [...candidate].slice(0, AUTO_NAME_MAX_TITLE_CHARS).join("");
  return `${prefix}${title}`;
}

/**
 * Collect the first AUTO_NAME_TURN_THRESHOLD user messages from the current
 * branch plus any buffered extension-neutral external-turn messages, each
 * clipped to AUTO_NAME_MAX_MESSAGE_CHARS and capped in total.
 */
export function collectAutoNameMessages(ctx: ExtensionContext, externalMessages: readonly string[] = []): string[] {
  const messages: string[] = [];
  const seen = new Set<string>();
  let total = 0;

  const pushMessage = (rawText: string): boolean => {
    if (messages.length >= AUTO_NAME_TURN_THRESHOLD || total >= AUTO_NAME_MAX_CONTEXT_CHARS) return false;
    const text = safeTerminalLine(rawText);
    if (!text) return true;
    const clipped = [...text].slice(0, AUTO_NAME_MAX_MESSAGE_CHARS).join("");
    if (seen.has(clipped)) return true;
    seen.add(clipped);
    messages.push(clipped);
    total += clipped.length;
    return true;
  };

  for (const entry of ctx.sessionManager.getBranch()) {
    if (messages.length >= AUTO_NAME_TURN_THRESHOLD || total >= AUTO_NAME_MAX_CONTEXT_CHARS) break;
    if (entry.type !== "message") continue;
    const message = (entry as { message?: unknown }).message;
    if (!isRecord(message) || message.role !== "user") continue;
    const content = (message as { content?: unknown }).content;
    if (typeof content !== "string" && !Array.isArray(content)) continue;
    if (!pushMessage(contentText(content as Parameters<typeof contentText>[0]))) break;
  }

  for (const external of externalMessages) {
    if (!pushMessage(external)) break;
  }

  return messages;
}

/** Prompt asking the model for a short session title wrapped in `<title>...</title>`. */
export function buildAutoNamePrompt(messages: readonly string[]): string {
  return [
    "Summarize the user's goal in this conversation as a short session title.",
    "",
    "Rules:",
    "- Do not call any tools.",
    "- Reply with only <title>TITLE</title>: no quotes, no prefix, no trailing punctuation, no explanation.",
    "- Use the same language as the user messages.",
    `- Keep TITLE under ${AUTO_NAME_MAX_TITLE_CHARS} characters.`,
    "- Name the task or topic, for example <title>修复登录页样式</title> or <title>Add payments API retry</title>.",
    "",
    "User messages:",
    ...messages.map((message, index) => `${index + 1}. ${message}`),
  ].join("\n");
}

/**
 * Resolve the model used for the title completion: the configured
 * `provider/id` override when set, otherwise the session's current model.
 * Returns undefined when the override cannot be resolved.
 */
export function resolveAutoNameModel(ctx: ExtensionContext, configured: string | undefined): Model<Api> | undefined {
  if (!configured) return ctx.model;
  const slash = configured.indexOf("/");
  return ctx.modelRegistry.find(configured.slice(0, slash), configured.slice(slash + 1));
}

/** Default one-shot title completion through the session's model registry. */
export async function completeSessionTitle(
  ctx: ExtensionContext,
  model: Model<Api>,
  prompt: string,
  signal?: AbortSignal,
): Promise<string> {
  // Non-reasoning models can safely cap output tokens (keeping the call cheap and
  // allowing HTTP proxies to treat it as a title completion). Reasoning models
  // keep the model default budget so thinking tokens never starve the title text.
  const options = model.reasoning ? { signal } : { signal, maxTokens: AUTO_NAME_NON_REASONING_MAX_TOKENS };
  const message: AssistantMessage = await ctx.modelRegistry.complete(
    model,
    {
      systemPrompt: AUTO_NAME_SYSTEM_PROMPT,
      messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
    },
    options,
  );
  return contentText(message.content);
}

/**
 * Per-session state machine for auto-name attempts. The controller feeds
 * completed turns and external name changes in; the namer fires on the
 * AUTO_NAME_TURN_THRESHOLD-th turn (or earlier when an external run already
 * carries enough semantic text) while the session still carries its default
 * manager name and the user has not taken over naming. A failed attempt is
 * retried on later turns, up to AUTO_NAME_MAX_ATTEMPTS attempts, because local
 * single-threaded models can queue or drop one request.
 */
export class AutoNamer {
  private turnsSeen = 0;
  private attempts = 0;
  private userNamed = false;

  reset(): void {
    this.turnsSeen = 0;
    this.attempts = 0;
    this.userNamed = false;
  }

  /**
   * Record a name change produced outside the auto-namer. A default manager
   * name is the extension's own bootstrap and ignored; anything else means the
   * user (or a handoff) owns the name and auto-naming stays out of the way.
   */
  noteExternalName(name: string | undefined): void {
    if (isDefaultSessionName(name)) return;
    this.userNamed = true;
  }

  /**
   * Count one completed turn and report whether an auto-name attempt should
   * start now. Each returned true consumes one attempt; after a successful
   * naming the session no longer carries the default name, so later turns
   * permanently settle via the userNamed path.
   */
  noteTurn(currentName: string | undefined, enabled: boolean, readyNow = false): boolean {
    if (this.userNamed) return false;
    this.turnsSeen += 1;
    if (!readyNow && this.turnsSeen < AUTO_NAME_TURN_THRESHOLD) return false;
    if (currentName !== undefined && !isDefaultSessionName(currentName)) {
      this.userNamed = true;
      return false;
    }
    if (!enabled || this.attempts >= AUTO_NAME_MAX_ATTEMPTS) return false;
    this.attempts += 1;
    return true;
  }
}

function extractTaggedTitle(raw: string): string | undefined {
  let lastValid: string | undefined;
  for (const match of raw.matchAll(TITLE_TAG_PATTERN)) {
    const cleaned = cleanTitleCandidate(match[1] ?? "");
    if (cleaned) lastValid = cleaned;
  }
  return lastValid;
}

function extractFallbackTitle(raw: string): string | undefined {
  let stripped = raw;
  for (let pass = 0; pass < 4; pass += 1) {
    const next = stripped.replace(PAIRED_XML_BLOCK_PATTERN, "\n");
    if (next === stripped) break;
    stripped = next;
  }
  for (const rawLine of stripped.split(/\r?\n/u)) {
    const sanitized = safeTerminalLine(rawLine);
    if (!sanitized) continue;
    if (BARE_XML_TAG_LINE_PATTERN.test(sanitized)) continue;
    if (isProxyOrToolNoise(sanitized)) continue;
    const cleaned = cleanTitleCandidate(sanitized);
    if (cleaned) return cleaned;
  }
  return undefined;
}

function cleanTitleCandidate(raw: string): string | undefined {
  const line = safeTerminalLine(raw)
    .replace(/^[\s"'`“”‘’#>*_~-]+/u, "")
    .replace(/[\s"'`“”‘’.,;:!?。，；：！？…·#>*_~-]+$/u, "")
    .replace(/^MAN-/iu, "")
    .trim();
  if (!line) return undefined;
  if (isProxyOrToolNoise(line)) return undefined;
  return line;
}

function isProxyOrToolNoise(line: string): boolean {
  return PROXY_STATUS_LINE_PATTERN.test(line) || ACP_MARKER_PATTERN.test(line);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
