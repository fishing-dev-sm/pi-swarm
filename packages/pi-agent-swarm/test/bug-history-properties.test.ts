import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it } from "vitest";
import { createMockContext, createMockPi } from "../../../test/support.js";
import {
  AUTO_NAME_MAX_ATTEMPTS,
  AUTO_NAME_MAX_TITLE_CHARS,
  AUTO_NAME_TURN_THRESHOLD,
  AutoNamer,
  isDefaultManagerName,
  isDefaultSessionName,
  isDefaultSoloName,
  toAutoName,
} from "../src/auto-name.js";
import { DEFAULT_SWARM_BUDGET_SETTINGS, SwarmBudgetTracker } from "../src/budget.js";
import {
  contrastTextColor,
  normalizeSwarmColor,
  pickSwarmColor,
  SWARM_COLOR_PALETTES,
  swarmColorName,
} from "../src/color.js";
import {
  contextHandoffDecision,
  hasRequiredHandoffSections,
  isWithin,
  normalizeContextRecyclingPolicy,
  parseStructuredHandoffHeader,
  renderHandoffDocument,
  SECRET_PATTERNS,
  type StructuredHandoffHeader,
  validateHandoff,
  validateStructuredHandoffHeader,
  type WorkerHandoffContent,
  workerLineagePaths,
} from "../src/context-recycling.js";
import { type FanoutBranchSpec, FanoutConcurrencyError, precheckFanoutBatch } from "../src/fanout.js";
import { buildRosterBadge, FOOTER_WIDTH_FRACTION, formatLeaderGenerationTag, SHORT_ID_LENGTH } from "../src/footer.js";
import {
  consumeLaunchEnvelope,
  launchEnvelopeEnvironment,
  SWARM_LAUNCH_ENV_KEYS,
  type SwarmLaunchEnvelope,
} from "../src/launch-envelope.js";
import { evaluateLeaderToolCallGuard, isLeaderSafeReadOnlyBashCommand } from "../src/leader-guard.js";
import {
  type LeaderHandoffBridgeInput,
  leaderHandoffBridge,
  registerLeaderHandoffSuccessor,
  takeLeaderHandoffSuccessor,
} from "../src/leader-handoff-bridge.js";
import {
  canTransitionLeaderLineageState,
  evaluateLeaderRecyclingGate,
  isReplacementBudgetExhausted,
  type LeaderLineageState,
  leaderLineagePaths,
  MAX_LEADER_REPLACEMENTS,
  mergeLeaderMaxReplacements,
  resolveLeaderBudgetOverride,
  validateLeaderHandoffContent,
} from "../src/leader-recycling.js";
import {
  getLeaderSessionActions,
  registerLeaderSessionActions,
  unregisterLeaderSessionActions,
} from "../src/leader-session-runtime.js";
import {
  FORBIDDEN_LEDGER_KEYS,
  formatLedgerDate,
  ledgerFilePathForDate,
  SwarmLedger,
  sanitizeLedgerRecord,
} from "../src/ledger.js";
import { createSwarmMenu, type SwarmMenuState } from "../src/menu.js";
import {
  checkMissionSpawnGate,
  DEFAULT_MISSION_COUNTDOWN_SETTINGS,
  type SwarmMissionRecord,
  validateMissionCompleteInput,
  validateMissionStartInput,
} from "../src/mission.js";
import {
  formatMissionStatusBadge,
  MISSION_BADGE_TIER_MIN_WIDTH,
  nextMissionTickDelayMs,
  pickMissionBadgeTier,
} from "../src/mission-badge.js";
import { type ExternalRuntimeSnapshot, parseModelRef, validateAndResolveModelRef } from "../src/model-catalog.js";
import { type SemanticIntent, validateSemanticEnvelopeRouting } from "../src/org.js";
import {
  isDedicatedQcProfile,
  listDesignQcPairs,
  loadProfileCatalog,
  READONLY_EXCLUDED_TOOLS,
  READONLY_VERIFIER_EXCLUDED_TOOLS,
  type ResolvedWorkerProfile,
  resolveWorkerProfile,
  type SwarmRole,
  validateProfileDocument,
  type WorkerRole,
} from "../src/profiles.js";
import {
  createGroup,
  createSignedFrame,
  FixedWindowRateLimiter,
  formatInvite,
  JsonLineDecoder,
  parseInvite,
  ReplayWindow,
  SWARM_PROTOCOL_VERSION,
  verifySignedFrame,
} from "../src/protocol.js";
import { putReloadHandoff, takeReloadHandoff } from "../src/reload-handoff.js";
import { renderSwarmMessage, SWARM_MESSAGE_TYPE } from "../src/renderer.js";
import {
  inferModelFamily,
  parseReviewerVerdict,
  type ReviewerVerdict,
  ReviewerVerdictStore,
  suggestCrossFamilyReviewerModels,
  validateReviewerVerdict,
} from "../src/reviewer.js";
import { createEndpointPaths, MAX_UNIX_SOCKET_PATH_BYTES } from "../src/runtime-directory.js";
import { createSwarmSettingsRuntime, DEFAULT_SWARM_SETTINGS, normalizeSwarmSettingsDocument } from "../src/settings.js";
import { SwarmController, type SwarmControllerDependencies, type SwarmTransportPort } from "../src/swarm-controller.js";
import { safeTerminalLine, safeTerminalText } from "../src/text.js";
import { isDeadEndpointError, SwarmEndpointError } from "../src/transport-io.js";

// ---------------------------------------------------------------------------
// Deterministic Seeded PRNG (mulberry32) & Property Test Runner
// ---------------------------------------------------------------------------

interface SeededRng {
  readonly seed: number;
  next(): number;
  int(min: number, max: number): number;
  bool(probability?: number): boolean;
  pick<T>(items: readonly T[]): T;
  shuffle<T>(items: readonly T[]): T[];
  string(alphabet: string, minLen: number, maxLen: number): string;
  hex(len: number): string;
  safeId(minLen?: number, maxLen?: number): string;
}

function createRng(seed: number): SeededRng {
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  const int = (min: number, max: number): number => min + Math.floor(next() * (max - min + 1));
  const bool = (probability = 0.5): boolean => next() < probability;
  const pick = <T>(items: readonly T[]): T => items[int(0, items.length - 1)] as T;
  const shuffle = <T>(items: readonly T[]): T[] => {
    const out = [...items];
    for (let i = out.length - 1; i > 0; i -= 1) {
      const j = int(0, i);
      const tmp = out[i];
      out[i] = out[j] as T;
      out[j] = tmp as T;
    }
    return out;
  };
  const string = (alphabet: string, minLen: number, maxLen: number): string => {
    const chars = [...alphabet];
    const len = int(minLen, maxLen);
    let out = "";
    for (let i = 0; i < len; i += 1) out += chars[int(0, chars.length - 1)];
    return out;
  };
  const hex = (len: number): string => string("0123456789abcdef", len, len);
  const safeId = (minLen = 4, maxLen = 20): string =>
    string("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-", minLen, maxLen);
  return { seed: seed >>> 0, next, int, bool, pick, shuffle, string, hex, safeId };
}

async function forAll(
  options: { name: string; seed: number; runs: number },
  body: (rng: SeededRng, run: number, record: (sample: unknown) => void) => void | Promise<void>,
): Promise<void> {
  for (let run = 0; run < options.runs; run += 1) {
    const runSeed = (options.seed + Math.imul(run + 1, 0x9e3779b9)) >>> 0;
    const rng = createRng(runSeed);
    let lastSample: unknown;
    const record = (sample: unknown) => {
      lastSample = sample;
    };
    try {
      await body(rng, run, record);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      let serialized = "<unserializable>";
      try {
        serialized = JSON.stringify(lastSample);
      } catch {
        serialized = String(lastSample);
      }
      throw new Error(
        `Property "${options.name}" failed on run ${run}/${options.runs} (baseSeed=${options.seed}, runSeed=${runSeed})\nSample: ${serialized}\nCause: ${detail}`,
        { cause: error },
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Shared helpers & temp-dir lifecycle
// ---------------------------------------------------------------------------

const tempDirs: string[] = [];

afterEach(async () => {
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

function stripAnsi(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip ANSI SGR escapes in test assertions
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

function isDisallowedTerminalControl(codePoint: number): boolean {
  return (
    (codePoint >= 0x00 && codePoint <= 0x08) ||
    codePoint === 0x0b ||
    codePoint === 0x0c ||
    codePoint === 0x0d ||
    (codePoint >= 0x0e && codePoint <= 0x1f) ||
    (codePoint >= 0x7f && codePoint <= 0x9f) ||
    (codePoint >= 0x202a && codePoint <= 0x202e) ||
    (codePoint >= 0x2066 && codePoint <= 0x2069)
  );
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function randomSecretToken(rng: SeededRng): string {
  const templates = [
    () => `piagentswarm:v1:${rng.safeId(16, 48)}`,
    () => `PIAGENTSWARM:V1:${rng.safeId(16, 48)}`,
    () => `PI_SWARM_INVITE=${rng.safeId(10, 24)}`,
    () => `pi_swarm_kickoff_capability:${rng.safeId(10, 24)}`,
    () => `PI_SWARM_GROUP_SECRET=${rng.hex(32)}`,
  ];
  return rng.pick(templates)();
}

function makeValidHandoff(rng: SeededRng): WorkerHandoffContent {
  return {
    originalObjective: `Objective ${rng.safeId(6, 20)}`,
    currentState: `State ${rng.safeId(6, 20)}`,
    completedWork: `Done ${rng.safeId(6, 20)}`,
    remainingWork: `Remaining ${rng.safeId(6, 20)}`,
    modifiedFiles: `src/${rng.safeId(4, 12)}.ts`,
    verification: `Checks passed ${rng.int(1, 50)}`,
    decisions: `Decision ${rng.safeId(6, 20)}`,
    blocker: "None",
    nextAction: `Run ${rng.safeId(6, 20)}`,
    artifacts: [],
  };
}

const ADVERSARIAL_CONTROLS = [
  "\x00",
  "\x07",
  "\x08",
  "\x0b",
  "\x0c",
  "\r",
  "\x1b[31m",
  "\x1b]0;spoof\x07",
  "\x7f",
  "\u0085",
  "\u009b31m",
  "\u202e",
  "\u202a",
  "\u2066",
  "\u2069",
];

const CJK_AND_ASCII = "abcXYZ0123-_ 中文测试蜂群架构修复検証🚀";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

// ---------------------------------------------------------------------------
// Property-Based Regression Suite (BUG-01 .. BUG-26)
// ---------------------------------------------------------------------------

describe("Historical bug ledger property-based regression tests (BUG-01..BUG-26)", () => {
  it("PROP-01: terminal sanitization strips ANSI, C0/C1, CR, and bidi controls while bounding narrow CJK rendering", async () => {
    const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as never;

    await forAll({ name: "PROP-01", seed: 101, runs: 150 }, (rng, _run, record) => {
      const parts: string[] = [];
      const count = rng.int(1, 8);
      for (let i = 0; i < count; i += 1) {
        if (rng.bool(0.45)) parts.push(rng.pick(ADVERSARIAL_CONTROLS));
        if (rng.bool(0.3)) parts.push(rng.pick(["\n", "\r\n", "\t"]));
        parts.push(rng.string(CJK_AND_ASCII, 1, 12));
      }
      const raw = parts.join("");
      const width = rng.int(8, 42);
      record({ raw, width });

      const textOut = safeTerminalText(raw);
      for (const ch of textOut) {
        const cp = ch.codePointAt(0) ?? 0;
        expect(isDisallowedTerminalControl(cp)).toBe(false);
        expect(ch).not.toBe("\t");
      }
      const expectedNewlines = [...raw].filter((c) => c === "\n").length;
      const actualNewlines = [...textOut].filter((c) => c === "\n").length;
      expect(actualNewlines).toBe(expectedNewlines);

      const lineOut = safeTerminalLine(raw);
      for (const ch of lineOut) {
        const cp = ch.codePointAt(0) ?? 0;
        expect(isDisallowedTerminalControl(cp)).toBe(false);
        expect(ch === "\n" || ch === "\r" || ch === "\t").toBe(false);
      }
      expect(lineOut).toBe(lineOut.trim());

      const component = renderSwarmMessage(
        {
          role: "custom",
          customType: SWARM_MESSAGE_TYPE,
          content: raw,
          display: true,
          details: {
            message: {
              id: `msg_${rng.safeId(6, 12)}`,
              fromSessionId: `sess_${rng.safeId(4, 10)}`,
              fromName: raw,
              fromCwd: `/tmp/${raw}`,
              toSessionId: "receiver",
              mode: rng.pick(["notify", "request", "reply", "kickoff"] as const),
              text: raw,
              issuedAt: 1_700_000_000_000,
              expiresAt: 1_700_000_060_000,
            },
          },
          timestamp: 1_700_000_000_000,
        },
        { expanded: rng.bool(0.5), outputPad: 0 },
        theme,
      );
      expect(component).toBeDefined();
      const rendered = component?.render(width) ?? [];
      for (const line of rendered) {
        expect(line.includes("\x1b") || line.includes("\r")).toBe(false);
        expect(visibleWidth(line)).toBeLessThanOrEqual(width);
        expect(hasLoneSurrogate(line)).toBe(false);
      }
    });
  });

  it("PROP-02: footer roster badge degrades cleanly across widths, keeps role invariant, and never splits UTF-16/CJK", async () => {
    const roles = ["SOLO", "LEADER", "WORKER"] as const;
    const colors = SWARM_COLOR_PALETTES.muted.map((c) => c.hex);

    await forAll({ name: "PROP-02", seed: 202, runs: 150 }, (rng, _run, record) => {
      const role = rng.pick(roles);
      const columns = rng.int(16, 220);
      const rawName = rng.bool(0.15)
        ? undefined
        : `${rng.string(CJK_AND_ASCII, 1, 36)}${rng.bool(0.4) ? rng.pick(ADVERSARIAL_CONTROLS) : ""}`;
      const sessionId = `${rng.hex(8)}-${rng.hex(4)}-${rng.hex(4)}-${rng.hex(4)}-${rng.hex(12)}`;
      const color = rng.pick(colors);
      const leaderGeneration = rng.bool(0.6)
        ? { generation: rng.int(1, 12), maxGenerations: rng.bool(0.5) ? rng.int(2, 12) : undefined }
        : undefined;
      record({ role, columns, rawName, sessionId, color, leaderGeneration });

      const badge = buildRosterBadge({ name: rawName, sessionId, color, role, columns, leaderGeneration });
      const plain = stripAnsi(badge);

      // Role always survives regardless of terminal width.
      expect(plain).toContain(` ${role} `);
      expect(hasLoneSurrogate(plain)).toBe(false);
      for (const ch of plain) {
        const cp = ch.codePointAt(0) ?? 0;
        expect(isDisallowedTerminalControl(cp)).toBe(false);
        expect(ch === "\n" || ch === "\r").toBe(false);
      }

      // Generation tag only renders for LEADER.
      if (role === "LEADER" && leaderGeneration) {
        expect(plain).toContain(formatLeaderGenerationTag(leaderGeneration));
      } else {
        expect(plain).not.toMatch(/\bG\d+\/(?:\d+|∞)/u);
      }

      // Compute exact minimal floor width to verify tier budget never overflows above floor.
      const minimalWidth = visibleWidth(
        buildRosterBadge({ name: "", sessionId, color, role, columns: 1, leaderGeneration }),
      );
      const available = Math.floor(columns * FOOTER_WIDTH_FRACTION);
      expect(visibleWidth(badge)).toBeLessThanOrEqual(Math.max(available, minimalWidth));

      // Short ID in COMPACT tier must never carry an ellipsis.
      const shortId = sessionId.slice(0, SHORT_ID_LENGTH);
      if (!plain.includes(sessionId) && plain.includes(shortId)) {
        expect(plain).not.toContain(`${shortId}…`);
      }
    });
  });

  it("PROP-03: mission countdown badge respects shared footer width, tier monotonicity, and generation tag bounds", async () => {
    const tierOrder = { L4: 0, L3: 1, L2: 2, L1: 3, full: 4 } as const;
    const states = ["active", "converging", "final_wrap_up"] as const;

    await forAll({ name: "PROP-03", seed: 303, runs: 120 }, (rng, _run, record) => {
      const colsA = rng.int(1, 120);
      const colsB = rng.int(colsA, 160);
      const extraWidth = rng.int(0, 18);
      const state = rng.pick(states);
      const startedAt = 1_760_000_000_000;
      const estimatedMinutes = rng.int(2, 60);
      const deadlineAt = startedAt + estimatedMinutes * 60_000;
      const now = startedAt + rng.int(0, (estimatedMinutes + 10) * 60_000);
      const gen = rng.int(-3, 20);
      const maxGen = rng.bool(0.5) ? rng.int(-2, 20) : undefined;
      record({ colsA, colsB, extraWidth, state, estimatedMinutes, now, gen, maxGen });

      // Monotonic tier selection.
      expect(tierOrder[pickMissionBadgeTier(colsB, extraWidth)]).toBeGreaterThanOrEqual(
        tierOrder[pickMissionBadgeTier(colsA, extraWidth)],
      );
      expect(pickMissionBadgeTier(MISSION_BADGE_TIER_MIN_WIDTH.full + extraWidth, extraWidth)).toBe("full");

      // Generation tag always normalizes invalid/non-positive inputs.
      const tag = formatLeaderGenerationTag({ generation: gen, maxGenerations: maxGen });
      expect(tag).toMatch(/^G[1-9]\d*\/(?:[1-9]\d*|∞)$/u);

      const mission: SwarmMissionRecord = {
        schemaVersion: 1,
        missionId: `m_${rng.safeId(4, 10)}`,
        leaderSessionId: "lead-1",
        firstPrinciples: "Goal",
        acceptanceCriteria: "Pass",
        estimatedMinutes,
        requestedMinutes: estimatedMinutes,
        clamped: false,
        startedAt,
        deadlineAt,
        state,
        ...(state !== "active" ? { convergingAt: deadlineAt } : {}),
        ...(state === "final_wrap_up" ? { finalWrapUpAt: deadlineAt + 300_000 } : {}),
      };

      const rendered = formatMissionStatusBadge(mission, now, {
        availableColumns: colsA,
        leaderGeneration: { generation: gen, maxGenerations: maxGen },
      });
      expect(rendered).toBeDefined();
      expect(visibleWidth(rendered ?? "")).toBeLessThanOrEqual(colsA);
      expect(hasLoneSurrogate(rendered ?? "")).toBe(false);

      const delay = nextMissionTickDelayMs(mission, now);
      expect(delay).toBeDefined();
      expect(Number.isFinite(delay)).toBe(true);
      expect(delay ?? 0).toBeGreaterThan(0);

      expect(nextMissionTickDelayMs({ ...mission, state: "completed" }, now)).toBeUndefined();
      expect(formatMissionStatusBadge({ ...mission, state: "auto_completed" }, now)).toBeUndefined();
    });
  });

  it("PROP-04: auto-name accepts non-hex default IDs, strips markdown/ACP proxy noise, bounds length, and enforces retry/user-takeover limits", async () => {
    const nonSpace = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.:@#";
    const wrappers = [
      ['"', '"'],
      ["'**", "**'"],
      ["`**", "**`."],
      ["### ", "!!!"],
      ["MAN-", "…"],
    ] as const;

    await forAll({ name: "PROP-04", seed: 404, runs: 150 }, (rng, _run, record) => {
      // 1. Default session name accepts arbitrary 8 non-space chars (including non-hex & hyphens).
      const id8 = rng.string(nonSpace, 8, 8);
      expect(isDefaultManagerName(`MANAGER-${id8}`)).toBe(true);
      expect(isDefaultSoloName(`SOLO-${id8}`)).toBe(true);
      expect(isDefaultSessionName(`MANAGER-${id8}`)).toBe(true);
      expect(isDefaultManagerName(`MANAGER-${id8.slice(0, 7)}`)).toBe(false);
      expect(isDefaultManagerName(`MANAGER-${id8}x`)).toBe(false);
      expect(isDefaultManagerName(`MANAGER-${id8.slice(0, 4)} ${id8.slice(5)}`)).toBe(false);

      // 2. Title sanitization: <title> wins over ACP proxy noise, markdown/control stripped, bounded length & bytes.
      const coreTitle = rng.string("修复登录样式调试渲染性能abcXYZ123 ", 2, 40).trim() || "排查故障";
      const [lWrap, rWrap] = rng.pick(wrappers);
      const ctrl = rng.bool(0.5) ? rng.pick(ADVERSARIAL_CONTROLS) : "";
      const acpPreamble = "\n📊 [ACP] acp_status result:\n<acp_status_report>\nContext: 42%\n</acp_status_report>\n";
      const taggedInput = `${acpPreamble}<title>ignored-first</title>\n<title>${lWrap}${coreTitle}${ctrl}${rWrap}</title>`;
      record({ id8, coreTitle, taggedInput });

      const auto = toAutoName(taggedInput);
      expect(auto).toBeDefined();
      expect(auto?.startsWith("MAN-")).toBe(true);
      expect(auto?.startsWith("MAN-MAN-")).toBe(false);
      const titlePart = (auto ?? "").slice(4);
      expect([...titlePart].length).toBeLessThanOrEqual(AUTO_NAME_MAX_TITLE_CHARS);
      expect(Buffer.byteLength(auto ?? "", "utf8")).toBeLessThanOrEqual(200);
      expect(titlePart.endsWith("*")).toBe(false);
      for (const ch of auto ?? "") {
        expect(isDisallowedTerminalControl(ch.codePointAt(0) ?? 0)).toBe(false);
      }

      // Pure ACP proxy noise must be rejected as undefined.
      const noiseOnly = rng.pick([
        `${acpPreamble}`,
        "📊 [ACP] acp_status result:",
        "❌ [ACP] compress FAILED: invalid range",
        "📦 [ACP] Compressed 10 messages",
      ]);
      expect(toAutoName(noiseOnly)).toBeUndefined();

      // 3. AutoNamer state machine: respects threshold, max attempts, and permanent user takeover.
      const namer = new AutoNamer();
      const defaultName = `MANAGER-${id8}`;
      let fired = 0;
      const takeoverTurn = rng.bool(0.5) ? rng.int(1, 8) : 99;
      for (let turn = 1; turn <= 10; turn += 1) {
        if (turn === takeoverTurn) {
          namer.noteExternalName(`custom-${rng.safeId(4, 8)}`);
        }
        const shouldFire = namer.noteTurn(defaultName, true);
        if (turn < AUTO_NAME_TURN_THRESHOLD) expect(shouldFire).toBe(false);
        if (turn >= takeoverTurn) expect(shouldFire).toBe(false);
        if (shouldFire) fired += 1;
      }
      expect(fired).toBeLessThanOrEqual(AUTO_NAME_MAX_ATTEMPTS);
    });
  });

  it("PROP-05: color palettes preserve hue slots across muted/bright, normalize hex idempotently, and pick WCAG contrast", async () => {
    const legacyHexes = ["#ef4444", "#f97316", "#eab308", "#22c55e", "#06b6d4", "#3b82f6", "#d946ef", "#8b5cf6"];

    await forAll({ name: "PROP-05", seed: 505, runs: 120 }, (rng, _run, record) => {
      const seedStr = rng.string(CJK_AND_ASCII, 1, 32);
      const mutedHex = pickSwarmColor(seedStr, SWARM_COLOR_PALETTES.muted);
      const brightHex = pickSwarmColor(seedStr, SWARM_COLOR_PALETTES.bright);
      record({ seedStr, mutedHex, brightHex });

      // Same seed maps to identical hue slot name across both palettes.
      expect(swarmColorName(mutedHex)).toBeDefined();
      expect(swarmColorName(mutedHex)).toBe(swarmColorName(brightHex));

      // Random valid hex normalizes to lowercase and is idempotent.
      const rawHex = `#${rng.string("0123456789abcdefABCDEF", 6, 6)}`;
      const padded = `  ${rawHex}  `;
      const norm = normalizeSwarmColor(padded);
      expect(norm).toBe(rawHex.toLowerCase());
      expect(normalizeSwarmColor(norm)).toBe(norm);

      // WCAG contrast picker always returns #000000 or #ffffff with higher luminance contrast.
      const fg = contrastTextColor(rawHex);
      expect(fg === "#000000" || fg === "#ffffff").toBe(true);

      // Invalid color inputs return undefined.
      const badColor = rng.pick(["#12345", "#gggggg", "chartreuse", "", 123, null]);
      expect(normalizeSwarmColor(badColor)).toBeUndefined();

      // Legacy Tailwind hexes remain resolvable to palette slot names.
      const legacy = rng.pick(legacyHexes);
      expect(swarmColorName(legacy.toUpperCase())).toBeDefined();
    });
  });

  it("PROP-06: launch envelope round-trips valid fields (preserving thinkingLevel) and wipes all SWARM_LAUNCH_ENV_KEYS even on error", async () => {
    const thinkingLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
    const roles: WorkerRole[] = ["implementer", "researcher", "reviewer"];

    await forAll({ name: "PROP-06", seed: 606, runs: 100 }, (rng, _run, record) => {
      const useAgy = rng.bool(0.35);
      const includeModel = rng.bool(0.8);
      const includeThinking = includeModel && rng.bool(0.75);
      const generation = rng.int(1, 3);
      const includeRecycling = rng.bool(0.6);
      const envelope: SwarmLaunchEnvelope = {
        invite: formatInvite(createGroup().secret),
        parentSessionId: `parent_${rng.safeId(6, 12)}`,
        launchId: `launch_${rng.safeId(6, 12)}`,
        kickoffCapability: `cap_${rng.safeId(8, 16)}`,
        acceptsRequests: rng.bool(0.5),
        ...(rng.bool(0.7) ? { childName: `worker-${rng.safeId(4, 12)}` } : {}),
        ...(rng.bool(0.7) ? { childColor: `#${rng.hex(6)}` } : {}),
        ...(includeModel
          ? {
              model: {
                provider: `prov-${rng.safeId(3, 8)}`,
                id: `mod-${rng.safeId(4, 12)}`,
                ...(includeThinking ? { thinkingLevel: rng.pick(thinkingLevels) } : {}),
              },
            }
          : {}),
        role: rng.pick(roles),
        profile: rng.pick(["default", "pcb", "pcb_qc"]),
        runtime: useAgy ? "agy" : "pi",
        ...(useAgy ? { runtimeModel: `agy-model-${rng.safeId(3, 10)}` } : {}),
        ...(includeRecycling
          ? {
              contextRecycling: {
                lineageId: `lin_${rng.safeId(4, 10)}`,
                generation,
                replacementCount: generation - 1,
                policy: {
                  taskProfile: rng.pick(["short", "long", "auto"] as const),
                  maxContextPercent: rng.int(10, 90),
                  maxReplacements: Math.max(generation - 1, rng.int(1, 8)),
                },
                ...(generation > 1 ? { handoffPath: `/tmp/proj/.pi/agent-swarm/handoff-${generation}.md` } : {}),
              },
            }
          : {}),
        ...(rng.bool(0.5) ? { readableDirs: [`/tmp/dir-${rng.safeId(3, 8)}`] } : {}),
      };
      record({ envelope });

      // 1. Valid round-trip preserves all fields including thinkingLevel, and deletes every key.
      const env: NodeJS.ProcessEnv = { UNRELATED_KEEP: "1", ...launchEnvelopeEnvironment(envelope) };
      const parsed = consumeLaunchEnvelope(env);
      expect(parsed).toEqual(envelope);
      expect(env.UNRELATED_KEEP).toBe("1");
      for (const key of SWARM_LAUNCH_ENV_KEYS) {
        expect(env[key]).toBeUndefined();
      }

      // 2. Adversarial mutation must throw AND still wipe every SWARM_LAUNCH_ENV_KEYS entry.
      const brokenEnv: NodeJS.ProcessEnv = { ...launchEnvelopeEnvironment(envelope), UNRELATED_KEEP: "2" };
      const sabotage = rng.int(0, 6);
      if (sabotage === 0) {
        delete brokenEnv.PI_SWARM_INVITE;
      } else if (sabotage === 1) {
        delete brokenEnv.PI_SWARM_MODEL_PROVIDER;
        brokenEnv.PI_SWARM_MODEL_ID = "orphan-model";
      } else if (sabotage === 2) {
        delete brokenEnv.PI_SWARM_MODEL_PROVIDER;
        delete brokenEnv.PI_SWARM_MODEL_ID;
        brokenEnv.PI_SWARM_THINKING = "high";
      } else if (sabotage === 3) {
        brokenEnv.PI_SWARM_ROLE = "root-admin";
      } else if (sabotage === 4) {
        brokenEnv.PI_SWARM_RUNTIME = "agy";
        delete brokenEnv.PI_SWARM_RUNTIME_MODEL;
      } else if (sabotage === 5) {
        brokenEnv.PI_SWARM_COLOR = "not-a-hex";
      } else {
        brokenEnv.PI_SWARM_CONTEXT_RECYCLING = "{invalid-json";
      }
      expect(() => consumeLaunchEnvelope(brokenEnv)).toThrow();
      expect(brokenEnv.UNRELATED_KEEP).toBe("2");
      for (const key of SWARM_LAUNCH_ENV_KEYS) {
        expect(brokenEnv[key]).toBeUndefined();
      }
    });
  });

  it("PROP-07: secret patterns and forbidden ledger keys are blocked across handoffs, ledgers, missions, and budget overrides", async () => {
    const handoffFields = [
      "originalObjective",
      "currentState",
      "completedWork",
      "remainingWork",
      "modifiedFiles",
      "verification",
      "decisions",
      "blocker",
      "nextAction",
    ] as const;
    const forbiddenKeys = [...FORBIDDEN_LEDGER_KEYS];

    await forAll({ name: "PROP-07", seed: 707, runs: 100 }, (rng, _run, record) => {
      const secret = randomSecretToken(rng);
      const targetField = rng.pick(handoffFields);
      const forbiddenKey = rng.pick(forbiddenKeys);
      record({ secret, targetField, forbiddenKey });

      // Ensure generator truly triggers SECRET_PATTERNS.
      expect(SECRET_PATTERNS.some((p) => p.test(secret))).toBe(true);

      // 1. Handoff validation rejects secret in any field or artifact.
      const poisonedHandoff = makeValidHandoff(rng);
      if (rng.bool(0.85)) {
        poisonedHandoff[targetField] = `prefix ${secret} suffix`;
      } else {
        poisonedHandoff.artifacts = [`docs/${secret}.md`];
      }
      expect(() => validateHandoff(poisonedHandoff, rng.pick(["worker", "leader"] as const))).toThrow(/secret/i);

      // 2. Ledger rejects forbidden keys (top-level or nested) and secret patterns.
      const nestedForbidden = rng.bool(0.5)
        ? { event: "task_sent", [forbiddenKey]: "benign" }
        : { event: "task_sent", meta: [{ nested: { [forbiddenKey]: "benign" } }] };
      expect(() => sanitizeLedgerRecord(nestedForbidden)).toThrow(/forbids sensitive key/i);
      expect(() => sanitizeLedgerRecord({ event: "task_sent", detail: `leak: ${secret}` })).toThrow(/secret/i);
      expect(sanitizeLedgerRecord({ event: "task_sent", task_id: `t_${rng.safeId(4, 8)}`, chars: 120 })).toMatchObject({
        event: "task_sent",
        chars: 120,
      });

      // 3. Mission start rejects secrets in firstPrinciples / acceptanceCriteria / constraints.
      const missionInput = {
        firstPrinciples: "Clean objective",
        acceptanceCriteria: "All tests green",
        constraints: "Keep bounded",
        estimatedMinutes: 15,
      };
      const mField = rng.pick(["firstPrinciples", "acceptanceCriteria", "constraints"] as const);
      missionInput[mField] = `${missionInput[mField]} ${secret}`;
      expect(() => validateMissionStartInput(missionInput, DEFAULT_MISSION_COUNTDOWN_SETTINGS)).toThrow(/secret/i);

      // 4. Budget override rejects secrets in reason or userAuthorization.
      expect(() =>
        resolveLeaderBudgetOverride({
          input: {
            addGenerations: 2,
            reason: `Authorized expansion containing ${secret} payload.`,
          },
          source: "model",
          currentGeneration: 4,
          currentReplacementCount: 3,
          currentMaxReplacements: 3,
        }),
      ).toThrow(/secret/i);
    });
  });

  it("PROP-08: path boundary checks block traversal/sibling-prefix escape, enforce safe IDs, and bound Unix socket paths to 103 bytes", async () => {
    await forAll({ name: "PROP-08", seed: 808, runs: 120 }, (rng, _run, record) => {
      const root = `/tmp/proj-${rng.safeId(4, 10)}`;
      const sibling = `${root}-evil/${rng.safeId(4, 8)}`;
      const traversal = `../${rng.safeId(4, 8)}/escape.md`;
      const safeRel = `docs/${rng.safeId(4, 8)}.md`;
      const goodId = rng.safeId(4, 24);
      const gen = rng.int(1, 20);
      record({ root, sibling, traversal, goodId, gen });

      // 1. Sibling prefix and parent traversal must fail isWithin.
      expect(isWithin(root, sibling)).toBe(false);
      expect(isWithin(root, resolve(root, traversal))).toBe(false);
      expect(isWithin(root, resolve(root, safeRel))).toBe(true);

      // 2. Leader and worker lineage paths stay inside projectRoot and never collide for same ID.
      const wPaths = workerLineagePaths(root, goodId, gen);
      const lPaths = leaderLineagePaths(root, goodId, gen);
      expect(isWithin(root, wPaths.lineagePath)).toBe(true);
      expect(isWithin(root, lPaths.lineagePath)).toBe(true);
      expect(wPaths.lineageDirectory).not.toBe(lPaths.lineageDirectory);
      expect(wPaths.handoffPath).not.toBe(lPaths.handoffPath);

      // Unsafe lineage IDs or invalid generations must be rejected.
      const badId = rng.pick(["../escape", "a/b", "id with space", "bad\0id", "", "x".repeat(129)]);
      expect(() => workerLineagePaths(root, badId, 1)).toThrow();
      expect(() => leaderLineagePaths(root, badId, 1)).toThrow();
      expect(() => leaderLineagePaths(root, goodId, 0)).toThrow();

      // 3. Leader handoff rejects escaping artifact paths.
      const handoff = makeValidHandoff(rng);
      handoff.artifacts = [rng.bool(0.5) ? traversal : sibling];
      expect(() => validateLeaderHandoffContent(handoff, root)).toThrow(/outside/i);

      // 4. Unix socket path byte budget <= 103 bytes.
      const endpointId = rng.hex(24);
      const dirLen = rng.int(5, 95);
      const dir = `/${"a".repeat(dirLen)}`;
      const expectedBytes = Buffer.byteLength(join(dir, `${endpointId}.sock`));
      if (expectedBytes <= MAX_UNIX_SOCKET_PATH_BYTES) {
        const paths = createEndpointPaths(dir, endpointId);
        expect(Buffer.byteLength(paths.socketPath)).toBeLessThanOrEqual(MAX_UNIX_SOCKET_PATH_BYTES);
      } else {
        expect(() => createEndpointPaths(dir, endpointId)).toThrow(/Unix path limit/i);
      }
      expect(() => createEndpointPaths("/tmp/g", "NOT-VALID-ENDPOINT-ID")).toThrow();
    });
  });

  it("PROP-09: JsonLineDecoder reassembles arbitrary byte chunks and recovers cleanly after oversized, malformed, or invalid-UTF-8 frames", async () => {
    await forAll({ name: "PROP-09", seed: 909, runs: 100 }, (rng, _run, record) => {
      const maxBytes = 256;
      const expectedValues: Record<string, unknown>[] = [];
      const streamParts: Buffer[] = [];
      let expectedErrors = 0;

      const segmentCount = rng.int(3, 9);
      for (let i = 0; i < segmentCount; i += 1) {
        const kind = rng.int(0, 4);
        const eol = rng.bool(0.35) ? "\r\n" : "\n";
        if (kind <= 2) {
          const obj = { seq: i, text: rng.string(CJK_AND_ASCII, 1, 24), ok: rng.bool() };
          expectedValues.push(obj);
          streamParts.push(Buffer.from(`${JSON.stringify(obj)}${eol}`, "utf8"));
        } else if (kind === 3) {
          // Oversized frame (> maxBytes)
          expectedErrors += 1;
          streamParts.push(Buffer.from(`{"big":"${"x".repeat(maxBytes + rng.int(10, 120))}"}${eol}`, "utf8"));
        } else if (rng.bool(0.5)) {
          // Malformed JSON
          expectedErrors += 1;
          streamParts.push(Buffer.from(`{"broken":${rng.int(1, 99)}${eol}`, "utf8"));
        } else {
          // Invalid UTF-8 byte sequence
          expectedErrors += 1;
          streamParts.push(Buffer.concat([Buffer.from([0x7b, 0xff, 0xfe, 0x7d]), Buffer.from(eol, "utf8")]));
        }
      }

      // Always append a trailing valid frame to guarantee post-error recovery.
      const tailObj = { seq: "tail", msg: "recovered-蜂群" };
      expectedValues.push(tailObj);
      streamParts.push(Buffer.from(`${JSON.stringify(tailObj)}\n`, "utf8"));

      const payload = Buffer.concat(streamParts);
      const values: unknown[] = [];
      const errors: string[] = [];
      const decoder = new JsonLineDecoder({
        maxBytes,
        onValue: (v) => values.push(v),
        onError: (e) => errors.push(e.message),
      });

      const chunkSizes: number[] = [];
      let offset = 0;
      while (offset < payload.length) {
        const size = rng.int(1, 19);
        chunkSizes.push(size);
        decoder.push(payload.subarray(offset, Math.min(payload.length, offset + size)));
        offset += size;
      }
      decoder.finish();
      record({ expectedErrors, chunkCount: chunkSizes.length, valuesCount: values.length, errorsCount: errors.length });

      expect(values).toEqual(expectedValues);
      expect(errors).toHaveLength(expectedErrors);
    });
  });

  it("PROP-10: invite codec, signed frame authentication, ReplayWindow, and FixedWindowRateLimiter enforce integrity, dedup, and bounded keys", async () => {
    await forAll({ name: "PROP-10", seed: 1010, runs: 100 }, (rng, _run, record) => {
      // 1. Invite codec round-trips and rejects tampering.
      const group = createGroup();
      const invite = formatInvite(group.secret);
      const parsed = parseInvite(invite);
      expect(parsed.id).toBe(group.id);
      expect(Buffer.from(parsed.secret).equals(Buffer.from(group.secret))).toBe(true);
      expect(() => parseInvite(`wrong:${invite}`)).toThrow();
      expect(() => parseInvite(invite.slice(0, -4))).toThrow();

      // 2. Signed frame verifies under matching secret/group/time and rejects tampering/unknown fields.
      const now = 1_760_000_000_000 + rng.int(0, 100_000);
      const senderSessionId = `s_${rng.safeId(4, 10)}`;
      const senderEndpointId = rng.hex(24);
      const targetSessionId = `t_${rng.safeId(4, 10)}`;
      const targetEndpointId = rng.hex(24);
      const frame = createSignedFrame(
        {
          groupId: group.id,
          requestId: `req_${rng.hex(12)}`,
          targetSessionId,
          targetEndpointId,
          senderSessionId,
          senderEndpointId,
          issuedAt: now,
          nonce: `n_${rng.hex(16)}`,
          payload: { kind: "describe" },
        },
        group.secret,
      );
      const verified = verifySignedFrame(frame, group.secret, {
        expectedGroupId: group.id,
        expectedTargetSessionId: targetSessionId,
        expectedTargetEndpointId: targetEndpointId,
        now,
      });
      expect(verified.nonce).toBe(frame.nonce);
      expect(() =>
        verifySignedFrame({ ...frame, extra: true }, group.secret, {
          expectedGroupId: group.id,
          expectedTargetSessionId: targetSessionId,
          expectedTargetEndpointId: targetEndpointId,
          now,
        }),
      ).toThrow();
      expect(() =>
        verifySignedFrame(frame, createGroup().secret, {
          expectedGroupId: group.id,
          expectedTargetSessionId: targetSessionId,
          expectedTargetEndpointId: targetEndpointId,
          now,
        }),
      ).toThrow();
      expect(() =>
        verifySignedFrame(frame, group.secret, {
          expectedGroupId: group.id,
          expectedTargetSessionId: targetSessionId,
          expectedTargetEndpointId: targetEndpointId,
          now: now + 120_000,
        }),
      ).toThrow();

      // 3. ReplayWindow: dedup within TTL, re-accept after TTL, bounded capacity.
      const capacity = rng.int(3, 12);
      const ttlMs = rng.int(50, 500);
      const replay = new ReplayWindow(capacity, ttlMs);
      const t0 = 10_000;
      const firstKey = `k_${rng.safeId(4, 8)}`;
      expect(replay.accept(firstKey, t0)).toBe(true);
      expect(replay.accept(firstKey, t0 + Math.floor(ttlMs / 2))).toBe(false);
      for (let i = 0; i < capacity * 2; i += 1) {
        replay.accept(`fill_${i}`, t0 + i);
        expect(replay.size).toBeLessThanOrEqual(capacity);
      }
      expect(replay.accept(firstKey, t0 + ttlMs + 1)).toBe(true);

      // 4. FixedWindowRateLimiter: enforces limit, retryAfterMs, clock-backward safety, and maxKeys eviction.
      const limit = rng.int(1, 5);
      const windowMs = rng.int(100, 1000);
      const maxKeys = rng.int(2, 6);
      const limiter = new FixedWindowRateLimiter(limit, windowMs, maxKeys);
      const hotKey = "peer-hot";
      let accepted = 0;
      for (let i = 0; i < limit + 3; i += 1) {
        if (limiter.accept(hotKey, t0 + Math.min(i, windowMs - 1))) accepted += 1;
      }
      expect(accepted).toBe(limit);
      const retryAfter = limiter.retryAfterMs(hotKey, t0 + Math.min(limit, windowMs - 1));
      expect(retryAfter).toBeGreaterThanOrEqual(1);
      expect(limiter.accept(hotKey, t0 + Math.min(limit, windowMs - 1) + retryAfter)).toBe(true);
      // Clock stepping backward resets window cleanly rather than deadlocking.
      expect(limiter.accept(hotKey, t0 - 500)).toBe(true);
      // Flooding distinct keys never throws or breaks bounded eviction.
      for (let i = 0; i < maxKeys * 3; i += 1) {
        expect(limiter.accept(`flood_${i}`, t0 + 10)).toBe(true);
      }
      record({ capacity, ttlMs, limit, windowMs, maxKeys });
    });
  });

  it("PROP-11: transport endpoint error classification separates dead-endpoint codes from non-dead I/O and generic errors", async () => {
    const deadCodes = ["ENOENT", "ECONNREFUSED"] as const;
    const nonDeadCodes = [
      "ECONNRESET",
      "ETIMEDOUT",
      "EACCES",
      "EPERM",
      "EIO",
      "EAGAIN",
      "EMFILE",
      "EINVAL",
      "EBUSY",
      "ENOBUFS",
    ] as const;

    await forAll({ name: "PROP-11", seed: 1111, runs: 80 }, (rng, _run, record) => {
      const deadCode = rng.pick(deadCodes);
      const nonDeadCode = rng.pick(nonDeadCodes);
      const msg = `msg-${rng.safeId(4, 12)}`;
      record({ deadCode, nonDeadCode });

      expect(isDeadEndpointError(new SwarmEndpointError(deadCode, msg))).toBe(true);
      expect(isDeadEndpointError(new SwarmEndpointError(nonDeadCode, msg))).toBe(false);

      // Plain Error or plain object with a dead code is NOT a SwarmEndpointError.
      const plainErr = Object.assign(new Error(msg), { code: deadCode });
      expect(isDeadEndpointError(plainErr)).toBe(false);
      expect(isDeadEndpointError({ code: deadCode, message: msg })).toBe(false);
      expect(isDeadEndpointError(null)).toBe(false);
    });
  });

  it("PROP-12: settings runtime never overwrites malformed/invalid UTF-8 files, preserves unknown fields, degrades invalid sub-fields, and rejects reserved workerPiArgs", async () => {
    const reservedFlags = [
      "--",
      "--name",
      "-n",
      "--mode",
      "--print",
      "-p",
      "--no-session",
      "--session",
      "--session-id",
      "--continue",
      "-c",
      "--resume",
      "-r",
      "--fork",
      "--help",
      "-h",
      "--version",
      "-v",
    ];

    // Part A: Pure normalization properties (120 runs)
    await forAll({ name: "PROP-12-normalize", seed: 1212, runs: 120 }, (rng, _run, record) => {
      const badLr = {
        enabled: true,
        mode: rng.pick(["bogus", 123, null]),
        softContextPercent: rng.pick([0, -5, 101, "50"]),
        softContextTokens: rng.pick([0, -100, "100k"]),
        highWaterPercent: rng.pick([0, 150]),
        maxReplacements: rng.pick([-1, 11, 2.5, "3"]),
        futureNested: { tag: rng.safeId(4, 10) },
      };
      const norm = normalizeSwarmSettingsDocument({ leaderRecycling: badLr, topUnknown: 99 });
      expect(norm).toBeDefined();
      expect(norm?.settings.leaderRecycling.enabled).toBe(true);
      expect(norm?.settings.leaderRecycling.mode).toBe(DEFAULT_SWARM_SETTINGS.leaderRecycling.mode);
      expect(norm?.settings.leaderRecycling.maxReplacements).toBe(
        DEFAULT_SWARM_SETTINGS.leaderRecycling.maxReplacements,
      );
      expect((norm?.warnings?.length ?? 0) >= 5).toBe(true);

      // Reserved or control-bearing workerPiArgs must be rejected.
      const flag = rng.pick(reservedFlags);
      const badArg = rng.bool(0.5) ? flag : `${flag}=foo`;
      expect(normalizeSwarmSettingsDocument({ workerPiArgs: [badArg] })).toBeUndefined();
      expect(normalizeSwarmSettingsDocument({ workerPiArgs: [`--safe\n${rng.safeId(2, 5)}`] })).toBeUndefined();
      expect(normalizeSwarmSettingsDocument({ workerPiArgs: [`--safe\0${rng.safeId(2, 5)}`] })).toBeUndefined();
      record({ badLr, badArg });
    });

    // Part B: Filesystem protection & unknown-field preservation (50 runs)
    const baseDir = await makeTempDir("pi-swarm-prop-settings-");
    await forAll({ name: "PROP-12-fs", seed: 1213, runs: 50 }, async (rng, run, record) => {
      const subDir = join(baseDir, `case-${run}`);
      await mkdir(subDir, { recursive: true });
      const settingsPath = join(subDir, "pi-agent-swarm.json");

      if (run < 25) {
        // Malformed / invalid / invalid UTF-8 files must remain byte-for-byte intact and reject updates.
        const corrupt = rng.pick([
          Buffer.from(`{"broken": ${rng.int(1, 999)}`),
          Buffer.from(JSON.stringify({ pinToLeadWorkspace: `bad-${rng.safeId(3, 6)}` })),
          Buffer.from([0x7b, 0x22, 0x6b, 0x22, 0x3a, 0x22, 0xff, 0xfe, 0x22, 0x7d]),
          Buffer.from("[]\n"),
        ]);
        await writeFile(settingsPath, corrupt);
        const runtime = createSwarmSettingsRuntime({ path: settingsPath });
        const state = await runtime.reload();
        expect(state.issue).toBeDefined();
        await expect(runtime.update({ confirmSessionLaunch: false })).rejects.toThrow();
        const after = await readFile(settingsPath);
        expect(after.equals(corrupt)).toBe(true);
        record({ kind: "corrupt", bytes: corrupt.length });
      } else {
        // Valid files preserve unknown top-level & nested fields across updates with 0o600 permissions.
        const unknownKey = `custom_${rng.safeId(4, 10)}`;
        const unknownVal = { n: rng.int(1, 999), s: rng.safeId(4, 10) };
        const initial = {
          confirmSessionLaunch: true,
          [unknownKey]: unknownVal,
          leaderRecycling: { enabled: false, futureField: rng.int(1, 100) },
        };
        await writeFile(settingsPath, `${JSON.stringify(initial, null, 2)}\n`, "utf8");
        const runtime = createSwarmSettingsRuntime({ path: settingsPath });
        await runtime.reload();
        const nextPin = rng.bool();
        await runtime.update({ pinToLeadWorkspace: nextPin });
        const persisted = JSON.parse(await readFile(settingsPath, "utf8")) as Record<string, unknown>;
        expect(persisted[unknownKey]).toEqual(unknownVal);
        expect(persisted.pinToLeadWorkspace).toBe(nextPin);
        expect((persisted.leaderRecycling as Record<string, unknown>).futureField).toBe(
          initial.leaderRecycling.futureField,
        );
        if (process.platform !== "win32") {
          expect((await stat(settingsPath)).mode & 0o777).toBe(0o600);
        }
        record({ kind: "preserve", unknownKey, nextPin });
      }
    });
  });

  it("PROP-13: leader budget merge and runtime override enforce monotonic expansion, block unauthorized unlimited jumps, and unlock recycling", async () => {
    await forAll({ name: "PROP-13", seed: 1313, runs: 150 }, (rng, _run, record) => {
      // 1. mergeLeaderMaxReplacements monotonic expansion law.
      const configured = rng.bool(0.15) ? null : rng.int(0, 50);
      const lineageCap = rng.bool(0.15) ? undefined : rng.bool(0.15) ? null : rng.int(0, 50);
      const merged = mergeLeaderMaxReplacements(configured, lineageCap);
      if (configured === null || lineageCap === null) {
        expect(merged).toBeNull();
      } else if (lineageCap === undefined) {
        expect(merged).toBe(configured);
      } else {
        expect(merged).toBe(Math.max(configured, lineageCap));
      }

      // 2. Finite override expansion strictly increases cap and unlocks exhaustion.
      const currentMax = rng.int(1, 40);
      const currentRep = rng.int(0, currentMax);
      const currentGen = currentRep + 1;
      const delta = rng.int(1, Math.min(20, MAX_LEADER_REPLACEMENTS - currentMax));
      const reason = `User authorized expansion for ${delta} more rounds of verification.`;
      record({ configured, lineageCap, currentMax, currentRep, currentGen, delta });

      const resolved = resolveLeaderBudgetOverride({
        input: { addGenerations: delta, reason },
        source: "model",
        currentGeneration: currentGen,
        currentReplacementCount: currentRep,
        currentMaxReplacements: currentMax,
      });
      expect(resolved.unlimited).toBe(false);
      expect(resolved.newMaxReplacements).toBe(currentMax + delta);
      expect(resolved.newMaxReplacements ?? 0).toBeLessThanOrEqual(MAX_LEADER_REPLACEMENTS);
      expect(isReplacementBudgetExhausted(currentRep, resolved.newMaxReplacements)).toBe(false);

      // 3. Model unlimited jump without BOTH userAuthorizedUnlimited and quote MUST fail.
      expect(() =>
        resolveLeaderBudgetOverride({
          input: { unlimited: true, reason, userAuthorizedUnlimited: false },
          source: "model",
          currentGeneration: currentGen,
          currentReplacementCount: currentRep,
          currentMaxReplacements: currentMax,
        }),
      ).toThrow(/unlimited/i);
      expect(() =>
        resolveLeaderBudgetOverride({
          input: { unlimited: true, reason, userAuthorizedUnlimited: true, userAuthorization: "ok" },
          source: "model",
          currentGeneration: currentGen,
          currentReplacementCount: currentRep,
          currentMaxReplacements: currentMax,
        }),
      ).toThrow(/userAuthorization/i);

      // 4. Shrinking, non-increasing, conflicting selectors, or > 100 replacements MUST fail.
      expect(() =>
        resolveLeaderBudgetOverride({
          input: { maxReplacements: currentMax, reason },
          source: "model",
          currentGeneration: currentGen,
          currentReplacementCount: currentRep,
          currentMaxReplacements: currentMax,
        }),
      ).toThrow(/greater than/i);
      expect(() =>
        resolveLeaderBudgetOverride({
          input: { maxReplacements: MAX_LEADER_REPLACEMENTS + rng.int(1, 50), reason },
          source: "model",
          currentGeneration: currentGen,
          currentReplacementCount: currentRep,
          currentMaxReplacements: currentMax,
        }),
      ).toThrow(/100/);
      expect(() =>
        resolveLeaderBudgetOverride({
          input: { addGenerations: 2, maxGenerations: currentMax + 4, reason },
          source: "model",
          currentGeneration: currentGen,
          currentReplacementCount: currentRep,
          currentMaxReplacements: currentMax,
        }),
      ).toThrow(/exactly one/i);

      // 5. Shrinking from unlimited (null) back to finite MUST fail.
      expect(() =>
        resolveLeaderBudgetOverride({
          input: { maxGenerations: 50, reason },
          source: "model",
          currentGeneration: currentGen,
          currentReplacementCount: currentRep,
          currentMaxReplacements: null,
        }),
      ).toThrow(/unlimited/i);
    });
  });

  it("PROP-14: ledger file path and SwarmLedger align with injected mock clocks across midnight and timezone boundaries", async () => {
    const baseDir = await makeTempDir("pi-swarm-prop-ledger-");
    const boundaryTimestamps = [
      Date.parse("2024-02-29T23:59:59.999Z"),
      Date.parse("2025-12-31T23:59:59.000Z"),
      Date.parse("2026-01-01T00:00:00.000Z"),
      Date.parse("2026-12-06T06:30:00.000Z"),
      Date.parse("2026-12-06T16:00:00.000Z"),
      Date.parse("2026-12-07T15:59:59.999Z"),
    ];

    await forAll({ name: "PROP-14", seed: 1414, runs: 50 }, async (rng, run, record) => {
      const ts =
        run < boundaryTimestamps.length
          ? (boundaryTimestamps[run] as number)
          : Date.UTC(
              rng.int(2024, 2028),
              rng.int(0, 11),
              rng.int(1, 28),
              rng.int(0, 23),
              rng.int(0, 59),
              rng.int(0, 59),
            );
      const root = join(baseDir, `proj-${run}`);
      await mkdir(root, { recursive: true });
      record({ ts, iso: new Date(ts).toISOString() });

      const dateKey = formatLedgerDate(new Date(ts));
      expect(dateKey).toMatch(/^\d{8}$/u);

      const ledger = new SwarmLedger(() => ts);
      ledger.record(
        root,
        { enabled: true, retentionDays: 30 },
        {
          event: "leader_budget_expanded",
          task_id: `task_${rng.safeId(4, 8)}`,
          role: "lead",
          model: "deepseek/deepseek-v4-pro",
          generation: rng.int(1, 10),
          source: "model",
          previous_max_replacements: 5,
          new_max_replacements: 9,
          unlimited: false,
          reason_chars: 42,
        },
      );
      await ledger.flush();

      const expectedPath = ledgerFilePathForDate(root, new Date(ts));
      const raw = await readFile(expectedPath, "utf8");
      const parsed = JSON.parse(raw.trim()) as Record<string, unknown>;
      expect(parsed.ts).toBe(new Date(ts).toISOString());
      expect(parsed.event).toBe("leader_budget_expanded");
      for (const forbidden of FORBIDDEN_LEDGER_KEYS) {
        expect(parsed).not.toHaveProperty(forbidden);
      }
    });
  });

  it("PROP-15: leader recycling gate isolates unknown usage, enforces budget exhaustion and cooldown bypass, and validates lineage state transitions", async () => {
    const allStates: LeaderLineageState[] = [
      "active",
      "handoff_pending",
      "handoff_ready",
      "replacing",
      "paused",
      "completed",
      "failed",
    ];

    await forAll({ name: "PROP-15", seed: 1515, runs: 150 }, (rng, _run, record) => {
      const contextWindow = rng.pick([128_000, 200_000, 1_000_000]);
      const percent = rng.int(0, 100);
      const contextTokens = Math.round((contextWindow * percent) / 100);
      const maxReplacements = rng.bool(0.25) ? null : rng.int(0, 10);
      const replacementCount = rng.int(0, 12);
      const compactionCount = rng.bool(0.2) ? rng.int(1, 3) : 0;
      const turnsSinceReplacement = rng.int(0, 12);
      const tokensSinceReplacement = rng.int(0, 50_000);
      const isUnknown = rng.bool(0.2);
      record({ contextWindow, percent, maxReplacements, replacementCount, compactionCount, isUnknown });

      const gate = evaluateLeaderRecyclingGate(
        {
          status: isUnknown ? "unknown" : "known",
          completedTurns: rng.int(0, 40),
          contextTokens: isUnknown ? null : contextTokens,
          contextWindow: isUnknown ? null : contextWindow,
          percent: isUnknown ? null : percent,
          oldToolOutputTokens: rng.int(0, contextTokens),
          toolResultCountOver2KB: rng.int(0, 20),
          compactionCount,
          replacementCount,
        },
        { maxReplacements },
        { turnsSinceReplacement, tokensSinceReplacement },
      );

      if (isUnknown) {
        expect(gate.armed).toBe(false);
        expect(gate.reason).toContain("context_tokens_unknown");
      }
      if (maxReplacements === null) {
        expect(gate.reason).not.toContain("replacement_budget_exhausted");
      } else if (replacementCount >= maxReplacements) {
        expect(gate.armed).toBe(false);
        expect(gate.reason).toContain("replacement_budget_exhausted");
      } else if (!isUnknown && percent >= 75) {
        // High water bypasses cooldown when budget remains.
        expect(gate.priority).toBe("high");
        expect(gate.armed).toBe(true);
      }
    });

    // Exhaustive state-transition graph invariant (all 7 x 7 pairs).
    for (const from of allStates) {
      expect(canTransitionLeaderLineageState(from, from)).toBe(false);
      for (const to of allStates) {
        const allowed = canTransitionLeaderLineageState(from, to);
        if (from === "completed") expect(allowed).toBe(false);
        if (from === "active" && (to === "replacing" || to === "handoff_ready")) expect(allowed).toBe(false);
        if (from === "handoff_ready" && to === "active") expect(allowed).toBe(false);
      }
    }
  });

  it("PROP-16: leader handoff bridge, reload handoff, and session-runtime registry isolate headless sessions by sessionManager and consume tokens once", async () => {
    await forAll({ name: "PROP-16", seed: 1616, runs: 80 }, (rng, _run, record) => {
      const now = 1_760_000_000_000 + rng.int(0, 100_000);
      const prevFileA = `/tmp/sA-${rng.safeId(4, 10)}.jsonl`;
      const prevFileB = `/tmp/sB-${rng.safeId(4, 10)}.jsonl`;
      const input: LeaderHandoffBridgeInput = {
        lineageId: `lin_${rng.safeId(4, 10)}`,
        generation: rng.int(1, 5),
        replacementCount: rng.int(0, 4),
        policy: {
          softContextPercent: 50,
          softContextTokens: 100_000,
          highWaterPercent: 75,
          maxReplacements: 5,
        },
        handoffPath: `/tmp/h-${rng.safeId(4, 8)}.md`,
        previousSessionFile: prevFileA,
        previousSessionId: `sess_${rng.safeId(4, 8)}`,
        acceptsRequests: false,
        nextAction: "Continue",
      };
      record({ prevFileA, prevFileB, now });

      // 1. Bridge token binding, arm TTL renewal, and single-use consumption.
      const entry = leaderHandoffBridge.put(input, now);
      expect(leaderHandoffBridge.peek(entry.token, prevFileB, now)).toBeUndefined();
      expect(leaderHandoffBridge.take("wrong-token", prevFileA, now)).toBeUndefined();
      // Still intact after failed foreign peeks/takes.
      expect(leaderHandoffBridge.arm(entry.token, prevFileA, now + 1_000, 15_000)?.token).toBe(entry.token);
      expect(leaderHandoffBridge.peek(entry.token, prevFileA, now + 15_999)?.lineageId).toBe(input.lineageId);
      const taken = leaderHandoffBridge.take(entry.token, prevFileA, now + 15_999);
      expect(taken?.lineageId).toBe(input.lineageId);
      expect(leaderHandoffBridge.take(entry.token, prevFileA, now + 15_999)).toBeUndefined();

      // Expired bridge entry returns undefined.
      const expEntry = leaderHandoffBridge.put(input, now);
      leaderHandoffBridge.arm(expEntry.token, prevFileA, now, 1_000);
      expect(leaderHandoffBridge.take(expEntry.token, prevFileA, now + 1_000)).toBeUndefined();

      // 2. Headless sessionManager object isolation for reload handoff & successor registration.
      const smA = { id: `A-${rng.safeId(4, 6)}` };
      const smB = { id: `B-${rng.safeId(4, 6)}` };
      const handoffA = {
        invite: formatInvite(createGroup().secret),
        acceptsRequests: rng.bool(),
        kickoffConsumed: true,
        name: `name-${rng.safeId(3, 8)}`,
        color: `#${rng.hex(6)}`,
        expiresAt: now + 5_000,
      };
      putReloadHandoff(smA, handoffA);
      expect(takeReloadHandoff(smB, now)).toBeUndefined();
      expect(takeReloadHandoff(smA, now)).toEqual(handoffA);
      expect(takeReloadHandoff(smA, now)).toBeUndefined();

      registerLeaderHandoffSuccessor(smA, entry.token, prevFileA, input.lineageId, input.generation);
      expect(takeLeaderHandoffSuccessor(smB, prevFileA)).toBeUndefined();
      expect(takeLeaderHandoffSuccessor(smA, prevFileB)).toBeUndefined();
      expect(takeLeaderHandoffSuccessor(smA, prevFileA)?.lineageId).toBe(input.lineageId);

      // 3. Stale predecessor unregister cannot remove newer successor actions registered on same sessionManager.
      const actionsOld = {
        setModel: async () => true,
        setThinkingLevel: () => undefined,
        setSessionName: () => undefined,
      };
      const actionsNew = {
        setModel: async () => true,
        setThinkingLevel: () => undefined,
        setSessionName: () => undefined,
      };
      registerLeaderSessionActions(smA, actionsOld);
      registerLeaderSessionActions(smA, actionsNew);
      unregisterLeaderSessionActions(smA, actionsOld);
      expect(getLeaderSessionActions(smA)).toBe(actionsNew);
      unregisterLeaderSessionActions(smA, actionsNew);
    });
  });

  it("PROP-17: LEADER orchestration guard fail-closes write tools and mutating/long shell commands while allowing safe read-only pipelines", async () => {
    const writeTools = ["edit", "write", "edit_file", "write_file", "patch", "delete", "notebook_edit"];
    const bashTools = ["bash", "shell", "run_command"];
    const safeCmdTemplates = [
      (f: string) => `ls -la ${f}`,
      (f: string) => `cat ${f} | head -n 20`,
      (f: string) => `rg -n 'TODO' ${f} 2>/dev/null`,
      (f: string) => `find ${f} -maxdepth 2 -name '*.ts'`,
      (_f: string) => "git --no-pager status --short && git diff --stat",
      (_f: string) => "LANG=C git log -n 5 --oneline",
      (f: string) => `wc -l ${f} | sort -n`,
      (f: string) => `unzip -l ${f}.zip`,
      (f: string) => `tar -tf ${f}.tar`,
    ];
    const dangerousCmdTemplates = [
      (f: string) => `ls ${f} > /tmp/out.txt`,
      (f: string) => `cat ${f} >> /tmp/out.txt`,
      (f: string) => `ls $(touch /tmp/${f})`,
      (f: string) => `echo \`id\` ${f}`,
      (f: string) => `python3 ${f}.py`,
      (_f: string) => "node -e 'process.exit(0)'",
      (f: string) => `bash -c 'ls ${f}'`,
      (f: string) => `ssh host 'ls ${f}'`,
      (f: string) => `rsync -av ${f}/ /tmp/dst/`,
      (_f: string) => "npm test",
      (f: string) => `git commit -m '${f}'`,
      (f: string) => `git diff --output=/tmp/${f}.patch`,
      (f: string) => `find ${f} -delete`,
      (f: string) => `find ${f} -exec rm {} +`,
      (f: string) => `tar -xf ${f}.tar`,
      (f: string) => `unzip -d /tmp ${f}.zip`,
      (f: string) => `sort -o ${f} ${f}`,
      (f: string) => `tail -f ${f}.log`,
      (f: string) => `ls ${f} &`,
      (f: string) => `LD_PRELOAD=/tmp/${f}.so ls`,
      (f: string) => `ls ${f}\nrm -rf /tmp/x`,
      (f: string) => `(ls ${f})`,
    ];

    await forAll({ name: "PROP-17", seed: 1717, runs: 150 }, (rng, _run, record) => {
      const token = rng.safeId(3, 10);
      const writeTool = rng.pick(writeTools);
      const casedWriteTool = rng.bool(0.5) ? ` ${writeTool.toUpperCase()} ` : writeTool;
      const bashTool = rng.pick(bashTools);
      const safeCmd = rng.pick(safeCmdTemplates)(token);
      const dangerousCmd = rng.pick(dangerousCmdTemplates)(token);
      record({ casedWriteTool, bashTool, safeCmd, dangerousCmd });

      expect(evaluateLeaderToolCallGuard(casedWriteTool, { path: `${token}.ts` })?.block).toBe(true);
      expect(isLeaderSafeReadOnlyBashCommand(dangerousCmd)).toBe(false);
      expect(evaluateLeaderToolCallGuard(bashTool, { command: dangerousCmd })?.block).toBe(true);
      expect(evaluateLeaderToolCallGuard(bashTool, {})?.block).toBe(true);

      // Combining safe + dangerous segment must still fail closed.
      expect(isLeaderSafeReadOnlyBashCommand(`${safeCmd} && ${dangerousCmd}`)).toBe(false);

      // Safe read-only commands and orchestration tools remain allowed.
      expect(isLeaderSafeReadOnlyBashCommand(safeCmd)).toBe(true);
      expect(evaluateLeaderToolCallGuard(bashTool, { command: safeCmd })).toBeUndefined();
      expect(
        evaluateLeaderToolCallGuard(rng.pick(["read", "session_spawn", "session_bus", "leader_handoff"]), {}),
      ).toBeUndefined();
    });
  });

  it("PROP-18: mission start clamps estimates, complete forces with_residuals when residuals exist, and spawn gate blocks expansion during convergence", async () => {
    const roles: (WorkerRole | "fanout")[] = ["implementer", "researcher", "reviewer", "fanout"];
    const states: SwarmMissionRecord["state"][] = [
      "active",
      "converging",
      "final_wrap_up",
      "completed",
      "auto_completed",
    ];

    await forAll({ name: "PROP-18", seed: 1818, runs: 120 }, (rng, _run, record) => {
      const minMinutes = rng.int(1, 20);
      const maxMinutes = rng.int(minMinutes, 240);
      const requestedMinutes = rng.pick([
        0.01,
        0.5,
        minMinutes - 1 || 0.25,
        rng.int(minMinutes, maxMinutes),
        maxMinutes + rng.int(1, 500),
      ]);
      const settings = {
        ...DEFAULT_MISSION_COUNTDOWN_SETTINGS,
        minMinutes,
        maxMinutes,
        enabled: true,
        requireBeforeSpawn: rng.bool(0.6),
      };
      record({ minMinutes, maxMinutes, requestedMinutes, requireBeforeSpawn: settings.requireBeforeSpawn });

      const validated = validateMissionStartInput(
        {
          firstPrinciples: `Goal ${rng.safeId(4, 12)}`,
          acceptanceCriteria: `Criteria ${rng.safeId(4, 12)}`,
          estimatedMinutes: requestedMinutes,
        },
        settings,
      );
      expect(validated.estimatedMinutes).toBeGreaterThanOrEqual(minMinutes);
      expect(validated.estimatedMinutes).toBeLessThanOrEqual(maxMinutes);
      expect(validated.clamped).toBe(validated.estimatedMinutes !== requestedMinutes);

      // Invalid estimates reject.
      expect(() =>
        validateMissionStartInput(
          {
            firstPrinciples: "a",
            acceptanceCriteria: "b",
            estimatedMinutes: rng.pick([0, -5, Number.NaN, Number.POSITIVE_INFINITY]),
          },
          settings,
        ),
      ).toThrow();

      // Non-empty residuals always force outcome="with_residuals" and cap to 32 entries.
      const residualCount = rng.int(1, 45);
      const residuals = Array.from({ length: residualCount }, (_, i) => `res-${i}`);
      const complete = validateMissionCompleteInput({ summary: "done", outcome: "achieved", residuals });
      expect(complete.outcome).toBe("with_residuals");
      expect(complete.residuals.length).toBeLessThanOrEqual(32);

      // Spawn gate matrix.
      const state = rng.pick(states);
      const role = rng.pick(roles);
      const mission: SwarmMissionRecord | undefined = rng.bool(0.2)
        ? undefined
        : {
            schemaVersion: 1,
            missionId: "m1",
            leaderSessionId: "l1",
            firstPrinciples: "fp",
            acceptanceCriteria: "ac",
            estimatedMinutes: 10,
            requestedMinutes: 10,
            clamped: false,
            startedAt: 1000,
            deadlineAt: 601_000,
            state,
          };
      const gate = checkMissionSpawnGate({ mission, role, settings, busToolName: "session_bus" });
      const live =
        mission !== undefined &&
        (mission.state === "active" || mission.state === "converging" || mission.state === "final_wrap_up");
      if (!live) {
        expect(gate.allowed).toBe(!settings.requireBeforeSpawn);
      } else if (mission.state === "converging" || mission.state === "final_wrap_up") {
        expect(gate.allowed).toBe(role === "reviewer");
      } else {
        expect(gate.allowed).toBe(true);
      }
    });
  });

  it("PROP-19: design/QC profile pairing enforces read-only tool boundaries, blocks self-references and denyAsReviewer, and strips write MCPs/resources", async () => {
    // Part A: Pure profile document validation (100 runs)
    await forAll({ name: "PROP-19-validate", seed: 1919, runs: 100 }, (rng, _run, record) => {
      const id = `p${rng.string("abcdefghijklmnopqrstuvwxyz0123456789", 2, 10)}`;
      record({ id });

      // Self-reference reviewerProfile === id must be rejected.
      expect(() =>
        validateProfileDocument({ schemaVersion: 1, id, summary: "Design profile", reviewerProfile: id }),
      ).toThrow(/itself/i);
      // Invalid profile IDs (uppercase, traversal, NUL) must be rejected.
      const badId = rng.pick(["../evil", "UpperCase", "has space", "bad\0id", ""]);
      expect(() => validateProfileDocument({ schemaVersion: 1, id: badId, summary: "Bad" })).toThrow();
      // Wrong schemaVersion must be rejected.
      expect(() => validateProfileDocument({ schemaVersion: 2, id, summary: "Wrong version" })).toThrow();
    });

    // Part B: Dynamic pairing & read-only overlay resolution on real temp profile directories (50 runs)
    const baseDir = await makeTempDir("pi-swarm-prop-profiles-");
    await forAll({ name: "PROP-19-catalog", seed: 1920, runs: 50 }, async (rng, run, record) => {
      const profilesDir = join(baseDir, `run-${run}`);
      await mkdir(profilesDir, { recursive: true });
      const designId = `des${run}_${rng.string("abcdefghijklmnopqrstuvwxyz", 3, 6)}`;
      const useExplicitQcName = rng.bool(0.5);
      const qcId = useExplicitQcName ? `audit${run}` : `${designId}_qc`;
      const forceDenyBash = rng.bool(0.3);
      const qcHasWriteMcp = rng.bool(0.25);

      await writeFile(
        join(profilesDir, `${designId}.json`),
        JSON.stringify({
          schemaVersion: 1,
          id: designId,
          summary: `Design profile ${designId}`,
          ...(useExplicitQcName ? { reviewerProfile: qcId } : {}),
          mcpProfiles: ["writer_mcp"],
          resources: [{ id: `gui:${designId}`, concurrency: 1 }],
        }),
      );
      await writeFile(
        join(profilesDir, `${qcId}.json`),
        JSON.stringify({
          schemaVersion: 1,
          id: qcId,
          summary: `QC verifier ${qcId}`,
          mcpProfiles: qcHasWriteMcp ? ["writer_mcp"] : [],
          resources: [],
          ...(forceDenyBash ? { readonlyOverlay: { allowBash: false } } : {}),
        }),
      );
      await writeFile(
        join(profilesDir, "macro.json"),
        JSON.stringify({
          schemaVersion: 1,
          id: "macro",
          summary: "Macro opaque profile",
          orchestration: "macro-opaque",
          readonlyOverlay: { denyAsReviewer: true },
        }),
      );
      record({ designId, qcId, useExplicitQcName, forceDenyBash, qcHasWriteMcp });

      const catalog = loadProfileCatalog({ profilesDir });
      const pairs = listDesignQcPairs(catalog);
      expect(pairs).toContainEqual({ designProfileId: designId, qcProfileId: qcId });

      const qcDoc = catalog.profiles.get(qcId);
      if (!qcDoc) throw new Error(`Expected QC profile ${qcId} to load`);
      expect(isDedicatedQcProfile(qcDoc, catalog)).toBe(!qcHasWriteMcp);

      // Ordinary design profile under reviewer strips write MCPs, exclusive resources, and edit/write/bash.
      const designAsReviewer = resolveWorkerProfile(designId, "reviewer", { profilesDir });
      expect(designAsReviewer.excludedTools).toEqual(READONLY_EXCLUDED_TOOLS);
      expect(designAsReviewer.mcpProfiles).toEqual([]);
      expect(designAsReviewer.resources).toEqual([]);

      // Dedicated QC profile allows bash only when no write MCP/resource and allowBash !== false.
      const qcAsReviewer = resolveWorkerProfile(qcId, "reviewer", { profilesDir });
      const expectVerifierTools = !qcHasWriteMcp && !forceDenyBash;
      expect(qcAsReviewer.excludedTools).toEqual(
        expectVerifierTools ? READONLY_VERIFIER_EXCLUDED_TOOLS : READONLY_EXCLUDED_TOOLS,
      );
      expect(qcAsReviewer.resources).toEqual([]);

      // denyAsReviewer profile is always rejected for role="reviewer".
      expect(() => resolveWorkerProfile("macro", "reviewer", { profilesDir })).toThrow(
        /cannot be used with role "reviewer"/i,
      );
    });
  });

  it("PROP-20: reviewer verdicts parse robustly, reject forged/overwritten records, track consecutive fails, and pick cross-family non-quota models", async () => {
    const verdictValues = ["pass", "fail", "uncertain"] as const;
    const nextSteps = ["accept", "revise", "human_review"] as const;
    const nonReviewerRoles = ["lead", "implementer", "researcher", "solo"] as const;
    const pool = [
      "agy:claude-opus-5-5-high",
      "agy:gemini-4-neon-high",
      "pi:deepseek/deepseek-v4-pro",
      "pi:moonshot/kimi-k3",
      "pi:qwen-local/qwen3.8-flash",
      "pi:openai/gpt-5",
      "pi:zhipu/glm-5",
    ];

    await forAll({ name: "PROP-20", seed: 2020, runs: 120 }, (rng, _run, record) => {
      // 1. Valid verdict round-trips through raw JSON or fenced markdown with surrounding prose.
      const pickedVerdict = rng.pick(verdictValues);
      const verdict: ReviewerVerdict = {
        verdict: pickedVerdict,
        score: Number((rng.int(0, 100) / 100).toFixed(2)),
        blocking_issues: pickedVerdict === "pass" ? [] : rng.bool(0.5) ? [`issue-${rng.safeId(3, 8)}`] : [],
        non_blocking_issues: rng.bool(0.5) ? [`note-${rng.safeId(3, 8)}`] : [],
        evidence_checked: [`file-${rng.safeId(3, 8)}.ts`],
        recommended_next_step: pickedVerdict === "pass" ? "accept" : rng.pick(nextSteps),
      };
      const wrapped = rng.bool(0.6)
        ? `Intro prose\n\`\`\`json\n${JSON.stringify(verdict)}\n\`\`\`\nFooter`
        : JSON.stringify(verdict);
      expect(parseReviewerVerdict(wrapped)).toEqual(verdict);

      // Invalid/truncated/contradictory verdicts fail validation and parse as undefined.
      const badVerdict = rng.pick([
        { ...verdict, score: -0.1 },
        { ...verdict, score: 1.05 },
        { ...verdict, verdict: "approved" },
        { ...verdict, recommended_next_step: "ship_it" },
        { ...verdict, blocking_issues: [123] },
        { ...verdict, verdict: "pass", blocking_issues: ["blocker"], recommended_next_step: "accept" },
        { ...verdict, verdict: "pass", blocking_issues: [], recommended_next_step: "revise" },
        { ...verdict, verdict: "pass", blocking_issues: [], recommended_next_step: "human_review" },
      ]);
      expect(() => validateReviewerVerdict(badVerdict)).toThrow();
      expect(parseReviewerVerdict("我会以只读方式开展独立终审，先读取必读文件。")).toBeUndefined();

      // 2. Verdict store immutability, role enforcement & consecutive fail counting.
      const store = new ReviewerVerdictStore();
      const taskId = `task_${rng.safeId(4, 8)}`;
      const badRole = rng.pick(nonReviewerRoles);
      expect(() =>
        store.recordFromReviewer({
          messageId: "m-forged",
          taskId,
          senderSessionId: "s1",
          senderRole: badRole,
          verdict,
          recordedAt: "2026-12-08T00:00:00.000Z",
        }),
      ).toThrow(/only a reviewer/i);

      const seqLen = rng.int(1, 6);
      const seq: ("pass" | "fail" | "uncertain")[] = [];
      for (let i = 0; i < seqLen; i += 1) {
        const v = rng.pick(verdictValues);
        seq.push(v);
        const stepVerdict: ReviewerVerdict =
          v === "pass"
            ? { ...verdict, verdict: "pass", blocking_issues: [], recommended_next_step: "accept" }
            : { ...verdict, verdict: v };
        const rec = store.recordFromReviewer({
          messageId: `m-${i}`,
          taskId,
          senderSessionId: `rev-${i}`,
          senderRole: "reviewer",
          verdict: stepVerdict,
          recordedAt: "2026-12-08T00:00:00.000Z",
        });
        expect(Object.isFrozen(rec)).toBe(true);
        expect(Object.isFrozen(rec.verdict.blocking_issues)).toBe(true);
        expect(Object.isFrozen(rec.verdict.non_blocking_issues)).toBe(true);
        expect(Object.isFrozen(rec.verdict.evidence_checked)).toBe(true);
      }
      // Overwriting an existing messageId must throw.
      expect(() =>
        store.recordFromReviewer({
          messageId: "m-0",
          taskId,
          senderSessionId: "rev-0",
          senderRole: "reviewer",
          verdict,
          recordedAt: "2026-12-08T00:00:00.000Z",
        }),
      ).toThrow(/immutable/i);

      let expectedTailFails = 0;
      for (let i = seq.length - 1; i >= 0; i -= 1) {
        if (seq[i] === "fail") expectedTailFails += 1;
        else break;
      }
      expect(store.consecutiveFailsForTask(taskId)).toBe(expectedTailFails);
      expect(store.hasPassingVerdict(taskId)).toBe(seq.at(-1) === "pass");

      // 3. Cross-family reviewer suggestion never picks implementer family, quota models, or duplicate families.
      const implModel = rng.pick(pool);
      const implFamily = inferModelFamily(implModel);
      const candidates = rng.shuffle(pool).map((ref) => ({ ref, sawQuota: rng.bool(0.3) }));
      const suggested = suggestCrossFamilyReviewerModels(implModel, candidates);
      expect(suggested.length).toBeLessThanOrEqual(2);
      const pickedFamilies = new Set<string>();
      for (const ref of suggested) {
        const cand = candidates.find((c) => c.ref === ref);
        expect(cand?.sawQuota).toBe(false);
        const fam = inferModelFamily(ref);
        expect(fam).not.toBe(implFamily);
        expect(pickedFamilies.has(fam)).toBe(false);
        pickedFamilies.add(fam);
      }
      record({ verdict, seq, implModel, suggested });
    });
  });

  it("PROP-21: model reference whitelist rejects aliases/whitespace/unregistered models and fanout precheck enforces concurrency and isolation laws", async () => {
    const makeProfile = (opts: {
      id: string;
      writable: boolean;
      orchestration?: "standard" | "macro-opaque";
      resources?: { id: string; concurrency: number }[];
    }): ResolvedWorkerProfile => ({
      id: opts.id,
      summary: `Profile ${opts.id}`,
      role: opts.writable ? "implementer" : "reviewer",
      writable: opts.writable,
      allowVerificationCli: false,
      reviewerProfile: null,
      budgetTier: "standard",
      orchestration: opts.orchestration ?? "standard",
      excludedTools: opts.writable ? [] : READONLY_EXCLUDED_TOOLS,
      mcpProfiles: [],
      mcpExtensionPaths: [],
      extraExtensions: [],
      skillPaths: [],
      noDefaultSkills: false,
      appendSystemPrompt: null,
      resources: opts.resources ?? [],
      piArgs: [],
    });

    await forAll({ name: "PROP-21", seed: 2121, runs: 100 }, (rng, _run, record) => {
      // 1. Model reference parsing & whitelist checks.
      const prov = `prov${rng.safeId(2, 6)}`;
      const modId = `m${rng.safeId(2, 8)}`;
      const p1 = parseModelRef(`${prov}/${modId}`);
      const p2 = parseModelRef(`pi:${prov}/${modId}`);
      expect(p1).toEqual(p2);
      expect(p1.canonical).toBe(`pi:${prov}/${modId}`);

      const agyId = `agy-m-${rng.safeId(2, 8)}`;
      expect(parseModelRef(`agy:${agyId}`).canonical).toBe(`agy:${agyId}`);

      const badRef = rng.pick([
        "fast",
        "sonnet",
        `${prov}/`,
        `/${modId}`,
        `${prov} /${modId}`,
        `agy:bad space`,
        `pi:a/b\0c`,
        "",
      ]);
      expect(() => parseModelRef(badRef)).toThrow();

      const registryCtx = {
        model: { provider: prov, id: modId },
        modelRegistry: {
          getAll: () => [{ provider: prov, id: modId }],
          find: (p: string, id: string) => (p === prov && id === modId ? { provider: p, id } : undefined),
        },
      } as unknown as Pick<ExtensionContext, "model" | "modelRegistry">;
      const agySnap = new Map<string, ExternalRuntimeSnapshot>([
        ["agy", { runtimeId: "agy", available: true, models: [{ modelId: agyId }], updatedAt: 1 }],
      ]);
      expect(validateAndResolveModelRef(`${prov}/${modId}`, registryCtx, agySnap)?.canonical).toBe(
        `pi:${prov}/${modId}`,
      );
      expect(validateAndResolveModelRef(`agy:${agyId}`, registryCtx, agySnap)?.canonical).toBe(`agy:${agyId}`);
      expect(() => validateAndResolveModelRef("unknown/model", registryCtx, agySnap)).toThrow(/unavailable/i);
      expect(() => validateAndResolveModelRef("agy:ghost-model", registryCtx, agySnap)).toThrow(/unavailable/i);

      // 2. Fanout concurrency & isolation laws.
      const cwd = `/tmp/work-${rng.safeId(3, 8)}`;
      const makeBranch = (id: string, profile: ResolvedWorkerProfile, branchCwd = cwd): FanoutBranchSpec => ({
        id,
        role: profile.role,
        profile,
        cwd: branchCwd,
        task: "do work",
      });

      // Empty batch -> empty_branches
      expect(() => precheckFanoutBatch([], { maxChildren: 4, isolation: "none" })).toThrow(FanoutConcurrencyError);
      // macro-opaque -> macro_opaque_forbidden
      try {
        precheckFanoutBatch(
          [makeBranch("b1", makeProfile({ id: "game", writable: true, orchestration: "macro-opaque" }))],
          {
            maxChildren: 4,
            isolation: "worktree",
          },
        );
        expect.unreachable();
      } catch (err) {
        expect((err as FanoutConcurrencyError).code).toBe("macro_opaque_forbidden");
      }
      // Singleton GUI resource contention -> resource_lock_conflict
      const guiRes = [{ id: "gui:lceda", concurrency: 1 }];
      try {
        precheckFanoutBatch(
          [
            makeBranch("b1", makeProfile({ id: "pcb", writable: true, resources: guiRes }), `${cwd}-1`),
            makeBranch("b2", makeProfile({ id: "pcb", writable: true, resources: guiRes }), `${cwd}-2`),
          ],
          { maxChildren: 4, isolation: "worktree" },
        );
        expect.unreachable();
      } catch (err) {
        expect((err as FanoutConcurrencyError).code).toBe("resource_lock_conflict");
      }
      // Shared cwd concurrent writes without worktree -> shared_workspace_write_conflict; with worktree -> allowed
      const wBranches = [
        makeBranch("w1", makeProfile({ id: "default", writable: true }), cwd),
        makeBranch("w2", makeProfile({ id: "default", writable: true }), cwd),
      ];
      try {
        precheckFanoutBatch(wBranches, { maxChildren: 4, isolation: "none" });
        expect.unreachable();
      } catch (err) {
        expect((err as FanoutConcurrencyError).code).toBe("shared_workspace_write_conflict");
      }
      expect(() => precheckFanoutBatch(wBranches, { maxChildren: 4, isolation: "worktree" })).not.toThrow();

      // Multiple read-only branches sharing cwd without worktree -> always allowed.
      const roBranches = Array.from({ length: rng.int(2, 4) }, (_, i) =>
        makeBranch(`r${i}`, makeProfile({ id: "default", writable: false }), cwd),
      );
      expect(() => precheckFanoutBatch(roBranches, { maxChildren: 6, isolation: "none" })).not.toThrow();
      record({ prov, modId, agyId, cwd });
    });
  });

  it("PROP-22: worker context recycling never replaces completed tasks, enforces policy bounds, and validates structured handoff headers", async () => {
    await forAll({ name: "PROP-22", seed: 2222, runs: 120 }, (rng, _run, record) => {
      const maxContextPercent = rng.int(10, 95);
      const percent = rng.int(0, 100);
      const policy = normalizeContextRecyclingPolicy({
        taskProfile: rng.pick(["short", "long", "auto"] as const),
        maxContextPercent,
        maxReplacements: rng.int(0, 10),
      });
      record({ maxContextPercent, percent, policy });

      // Completed task NEVER asks for handoff regardless of context percentage.
      expect(contextHandoffDecision(percent, "completed", policy.maxContextPercent)).toBe(
        percent >= maxContextPercent ? "complete" : "continue",
      );
      // Working task triggers handoff iff percent >= threshold.
      expect(contextHandoffDecision(percent, "working", policy.maxContextPercent)).toBe(
        percent >= maxContextPercent ? "handoff" : "continue",
      );
      // Unknown percentage always continues.
      expect(contextHandoffDecision(null, "working", policy.maxContextPercent)).toBe("continue");

      // Invalid policy bounds must throw.
      expect(() =>
        normalizeContextRecyclingPolicy({
          taskProfile: "short",
          maxContextPercent: rng.pick([0, -1, 101, Number.NaN]),
        }),
      ).toThrow();
      expect(() =>
        normalizeContextRecyclingPolicy({
          taskProfile: "short",
          maxReplacements: rng.pick([-1, 11, 1.5]),
        }),
      ).toThrow();

      // Structured handoff header round-trips with SHA-256 and rejects malformed digests.
      const header: StructuredHandoffHeader = {
        task_id: `task_${rng.safeId(4, 10)}`,
        status: rng.pick(["working", "completed", "blocked", "handoff"] as const),
        nextAction: `Verify ${rng.safeId(4, 10)}`,
        generation: rng.int(1, 5),
        facts: { count: rng.int(1, 50) },
        evidence: [
          {
            type: rng.pick(["file", "artifact", "log", "diff", "command"] as const),
            ref: `src/${rng.safeId(3, 8)}.ts`,
            hash: `sha256:${rng.hex(64)}`,
          },
        ],
        uncertainties: [],
        requested_next_action: "verify",
      };
      const md = renderHandoffDocument(
        "Worker handoff",
        { ...makeValidHandoff(rng), structuredHeader: header },
        "worker",
      );
      expect(hasRequiredHandoffSections(md)).toBe(true);
      expect(parseStructuredHandoffHeader(md)).toEqual(header);

      expect(() =>
        validateStructuredHandoffHeader({
          ...header,
          evidence: [{ type: "file", ref: "src/a.ts", hash: `sha256:${rng.hex(32)}` }],
        }),
      ).toThrow(/hash is invalid/i);
    });
  });

  it("PROP-23: /swarm interactive menu modal actions never declare busyLabel across arbitrary snapshot states", async () => {
    await forAll({ name: "PROP-23", seed: 2323, runs: 60 }, (rng, _run, record) => {
      const state: SwarmMenuState = {
        connected: rng.bool(),
        acceptsRequests: rng.bool(),
        self: rng.bool()
          ? {
              protocolVersion: SWARM_PROTOCOL_VERSION,
              endpointId: rng.hex(24),
              sessionId: `s_${rng.safeId(4, 10)}`,
              pid: rng.int(1, 65_000),
              cwd: "/tmp/proj",
              name: `name-${rng.safeId(3, 10)}`,
              color: `#${rng.hex(6)}`,
              acceptsRequests: rng.bool(),
            }
          : undefined,
        peers: [],
      };
      record({ connected: state.connected, acceptsRequests: state.acceptsRequests });

      const { menu } = createSwarmMenu({
        snapshot: async () => state,
        spawn: async () => undefined,
        rename: async () => undefined,
        setColor: async () => undefined,
        setPalette: async () => undefined,
        setRequests: async () => undefined,
      });
      const screen = menu.screens.main({ state });
      expect(screen.kind).toBe("actions");
      if (screen.kind !== "actions") return;

      const modalActionIds = new Set(["spawn", "rename", "color", "theme"]);
      for (const item of screen.items) {
        if (modalActionIds.has(item.id)) {
          expect("busyLabel" in item).toBe(false);
        }
      }
    });
  });

  it("PROP-24: org semantic routing enforces all three directional laws and SwarmBudgetTracker enforces monotonic accumulation and repeated-failure escalation", async () => {
    const roles: SwarmRole[] = ["lead", "implementer", "researcher", "reviewer", "solo"];
    const intents: SemanticIntent[] = ["assign", "evidence", "verdict", "handoff", "escalate"];

    await forAll({ name: "PROP-24", seed: 2424, runs: 100 }, (rng, _run, record) => {
      // 1. Org semantic routing laws.
      const fromRole = rng.pick(roles);
      const toRole = rng.pick(roles);
      const intent = rng.pick(intents);
      const taskId = `t_${rng.safeId(4, 8)}`;
      const legal =
        intent === "assign"
          ? fromRole === "lead" && toRole !== "lead"
          : intent === "evidence"
            ? fromRole !== "lead" && toRole === "lead"
            : intent === "verdict"
              ? fromRole === "reviewer" && toRole === "lead"
              : true;

      if (legal) {
        expect(() =>
          validateSemanticEnvelopeRouting({
            envelope: { task_id: taskId, intent },
            fromRole,
            toRole,
            strictTaskId: true,
          }),
        ).not.toThrow();
      } else {
        expect(() =>
          validateSemanticEnvelopeRouting({
            envelope: { task_id: taskId, intent },
            fromRole,
            toRole,
            strictTaskId: true,
          }),
        ).toThrow(/governance violation/i);
      }

      // Missing envelope when strictTaskId is true must throw.
      expect(() =>
        validateSemanticEnvelopeRouting({
          envelope: undefined,
          fromRole: "lead",
          toRole: "implementer",
          strictTaskId: true,
        }),
      ).toThrow(/task_id/i);

      // 2. SwarmBudgetTracker monotonic accumulation, repeated failure stop & cross-model quota avoidance.
      let clock = 1_000_000;
      const tracker = new SwarmBudgetTracker(() => clock);
      const id = `budget_${rng.safeId(4, 8)}`;
      tracker.startTask(id, "standard");
      let prevTokens = 0;
      let prevCost = 0;
      const quotaModel = "agy:claude-opus-5-5-high";
      const turns = rng.int(1, 5);
      for (let i = 0; i < turns; i += 1) {
        clock += rng.int(100, 1_000);
        const engine = rng.pick(["pi", "agy"] as const);
        const tok = rng.int(100, 5_000);
        const cost = rng.int(1, 20) / 1000;
        tracker.recordTurn({
          taskId: id,
          engine,
          model: i === 0 ? quotaModel : "pi:deepseek/deepseek-v4-pro",
          usage: { totalTokens: tok, costUsd: cost },
          sawQuota: i === 0,
        });
        const evalRes = tracker.evaluate(id, DEFAULT_SWARM_BUDGET_SETTINGS);
        expect(evalRes.snapshot.totalTokens).toBeGreaterThanOrEqual(prevTokens);
        expect(evalRes.snapshot.costUsd).toBeGreaterThanOrEqual(prevCost);
        prevTokens = evalRes.snapshot.totalTokens;
        prevCost = evalRes.snapshot.costUsd;
      }

      // Triggering maxRepeatedFailures consecutive identical failures must escalate with repeated_failure_stop.
      const maxFails = DEFAULT_SWARM_BUDGET_SETTINGS.standard.maxRepeatedFailures;
      for (let i = 0; i < maxFails; i += 1) {
        tracker.recordTurn({
          taskId: id,
          engine: "pi",
          model: "pi:deepseek/deepseek-v4-pro",
          failureClass: "tool_timeout",
        });
      }
      const escalated = tracker.evaluate(id, DEFAULT_SWARM_BUDGET_SETTINGS);
      expect(escalated.status).toBe("escalate");
      if (escalated.status === "escalate") {
        expect(escalated.reason).toBe("repeated_failure_stop");
      }

      // Cross-model handoff recommendation excludes failed & quota-exhausted models.
      const rec = tracker.recommendCrossModelHandoff({
        taskId: id,
        failedModel: "pi:deepseek/deepseek-v4-pro",
        reason: "quota_exhausted",
        availableConcreteModels: [quotaModel, "pi:deepseek/deepseek-v4-pro", "agy:gemini-4-neon-high"],
      });
      expect(rec.candidateModels).toEqual(["agy:gemini-4-neon-high"]);
      record({ fromRole, toRole, intent, legal, turns });
    });
  });

  it("PROP-25: leader reload preserves lead.json and restores name/color while quit removes lead.json without cross-session leakage", async () => {
    const baseDir = await makeTempDir("pi-swarm-prop-reload-");
    const paletteHexes = SWARM_COLOR_PALETTES.muted.map((c) => c.hex);

    await forAll({ name: "PROP-25", seed: 2525, runs: 50 }, async (rng, run, record) => {
      const groupDir = join(baseDir, `g-${run}`);
      await mkdir(groupDir, { recursive: true });
      const sessionId = `lead-${rng.hex(8)}`;
      const chosenName = `Lead-${rng.safeId(4, 10)}`;
      const chosenColor = rng.pick(paletteHexes);
      record({ sessionId, chosenName, chosenColor });

      const makeDeps = (): SwarmControllerDependencies => {
        const peer = {
          protocolVersion: SWARM_PROTOCOL_VERSION,
          endpointId: rng.hex(24),
          sessionId,
          pid: process.pid,
          cwd: groupDir,
          name: chosenName,
          color: chosenColor,
          acceptsRequests: false,
        };
        const transport: SwarmTransportPort = {
          start: async () => undefined,
          stop: async () => undefined,
          listPeers: async () => [peer],
          send: async () => ({ accepted: true, duplicate: false }),
          setAcceptsRequests: (v) => {
            peer.acceptsRequests = v;
          },
          setColor: (c) => {
            peer.color = c;
          },
          setName: (n) => {
            peer.name = n;
          },
          get peerDescription() {
            return { ...peer };
          },
          endpointManifest: {
            directory: groupDir,
            socketPath: join(groupDir, `${peer.endpointId}.sock`),
            manifestPath: join(groupDir, `${peer.endpointId}.json`),
          },
        };
        return {
          createTransport: () => transport,
          createExternal: () => ({
            assertAvailable: async () => "alacritty",
            spawnSplit: async () => ({ terminalId: "w1", version: "alacritty" }),
          }),
          resolveInvocation: () => ({ command: "/bin/pi", args: [] }),
          createLauncher: async () => ({
            path: join(groupDir, "l.sh"),
            command: "l.sh",
            cleanup: async () => undefined,
          }),
          realpath: async (v) => v,
          isDirectory: async () => true,
          isFile: async () => true,
          now: () => 1_760_000_000_000 + run * 1000,
          randomId: (p) => `${p}_${run}`,
          sleep: async () => undefined,
          launchTimeoutMs: 50,
          runtimeBaseDirectory: groupDir,
          environment: {},
          terminalColumns: () => 120,
        };
      };

      const sessionManager = {
        getSessionId: () => sessionId,
        getSessionFile: () => join(groupDir, `${sessionId}.jsonl`),
        getSessionName: () => chosenName,
        getBranch: () => [],
        getEntries: () => [],
      };
      const mock1 = createMockPi();
      mock1.rawPi.setSessionName(chosenName);
      const ctx1 = createMockContext({ mode: "tui", hasUI: true, cwd: groupDir, sessionManager });
      const ctrl1 = new SwarmController(mock1.pi, makeDeps());

      await ctrl1.sessionStart({ reason: "startup" }, ctx1.ctx);
      await ctrl1.startNewGroup(ctx1.ctx, false);
      await ctrl1.setOwnColor(ctx1.ctx, chosenColor);
      await ctrl1.setOwnName(ctx1.ctx, chosenName);

      // Lead record exists before reload.
      const leadPath = join(groupDir, "lead.json");
      const beforeReload = JSON.parse(await readFile(leadPath, "utf8")) as { sessionId: string };
      expect(beforeReload.sessionId).toBe(sessionId);

      // Reload MUST preserve lead.json.
      await ctrl1.sessionShutdown({ reason: "reload" }, ctx1.ctx);
      const afterReload = JSON.parse(await readFile(leadPath, "utf8")) as { sessionId: string };
      expect(afterReload.sessionId).toBe(sessionId);

      // Rejoined session on SAME sessionManager restores LEADER role, name, and color.
      const mock2 = createMockPi();
      const ctrl2 = new SwarmController(mock2.pi, makeDeps());
      await ctrl2.sessionStart({ reason: "reload" }, ctx1.ctx);
      const snap = await ctrl2.snapshot();
      expect(snap.connected).toBe(true);
      expect(snap.self?.name).toBe(chosenName);
      expect(snap.self?.color).toBe(chosenColor);
      expect(stripAnsi(ctx1.statuses.get("swarm-roster") ?? "")).toContain("LEADER");

      // Genuine quit MUST delete lead.json.
      await ctrl2.sessionShutdown({ reason: "quit" }, ctx1.ctx);
      await expect(readFile(leadPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  it("PROP-26: workspace root and package manifests keep all shared @earendil-works/pi-* dependency ranges aligned", async () => {
    const rootPkg = JSON.parse(await readFile(join(REPO_ROOT, "package.json"), "utf8")) as {
      devDependencies?: Record<string, string>;
      dependencies?: Record<string, string>;
    };
    const swarmPkg = JSON.parse(await readFile(join(REPO_ROOT, "packages/pi-agent-swarm/package.json"), "utf8")) as {
      devDependencies?: Record<string, string>;
      dependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
    };

    const rootPi = { ...rootPkg.dependencies, ...rootPkg.devDependencies };
    const swarmPi = { ...swarmPkg.dependencies, ...swarmPkg.devDependencies };
    const sharedPiKeys = Object.keys(swarmPi).filter(
      (name) => name.startsWith("@earendil-works/pi-") && name in rootPi,
    );

    const normalizeBaseVersion = (range: string) => range.trim().replace(/^[~^=]+/u, "");
    expect(sharedPiKeys.length).toBeGreaterThan(0);
    for (const pkgName of sharedPiKeys) {
      const rootVer = normalizeBaseVersion(rootPi[pkgName] ?? "");
      const swarmVer = normalizeBaseVersion(swarmPi[pkgName] ?? "");
      expect(
        swarmVer,
        `Manifest base version drift detected for ${pkgName}: root=${rootPi[pkgName]} vs swarm=${swarmPi[pkgName]}`,
      ).toBe(rootVer);
    }
  });
});
