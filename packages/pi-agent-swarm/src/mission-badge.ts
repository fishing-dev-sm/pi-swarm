import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { badge, colorize, contrastTextColor } from "./color.js";
import { type LeaderGenerationBadgeInfo, renderLeaderGenerationSegment } from "./footer.js";
import {
  DEFAULT_MISSION_COUNTDOWN_SETTINGS,
  FINAL_WRAP_UP_AUTO_CLOSE_FACTOR,
  isMissionLive,
  MIN_FINAL_WRAP_UP_MS,
  type SwarmMissionRecord,
} from "./mission.js";

export type MissionBadgeTier = "full" | "L1" | "L2" | "L3" | "L4";

export interface MissionBadgeOptions {
  /** Remaining columns available on the same footer status line after sibling statuses. */
  availableColumns?: number;
  /** Wrap-up grace window in ms for `converging` countdown (defaults to 5m). */
  wrapUpGraceMs?: number;
  /** Final autonomous auto-close window in ms (defaults to wrapUpGraceMs * 0.4). */
  finalWrapUpMs?: number;
  /** Leader generation badge attached seamlessly to the SWM header (G-4). */
  leaderGeneration?: LeaderGenerationBadgeInfo;
}

const SHORT_BUDGET_SEC_MODE_MS = 3 * 60_000;
const ACTIVE_SEC_SWITCH_SECONDS = 120;
const CLOSING_WINDOW_MS = 5 * 60_000;
const FINAL_FLASH_PERIOD_MS = 400;

/** Conservative shared-line thresholds; some states leave spare columns within a tier. */
export const MISSION_BADGE_TIER_MIN_WIDTH: Readonly<Record<MissionBadgeTier, number>> = Object.freeze({
  full: 51,
  L1: 40,
  L2: 27,
  L3: 18,
  L4: 13,
});

/** Linguist-derived theme matching FACC theme1 & pi-agent-swarm color.ts (precomputed +/-18% HSL lightness). */
const PALETTE = {
  green: { main: "#41b883", hi: "#82d3af", sub: "#297453" }, // Vue
  yellow: { main: "#ffc85a", hi: "#ffe7b6", sub: "#fda900" }, // ROLE_BADGE_BACKGROUND
  orange: { main: "#dea584", hi: "#f1dacc", sub: "#cb703c" }, // Rust
  red: { main: "#c22d40", hi: "#dd6e7c", sub: "#771c27" }, // Scala
  dangerBg: "#771c27",
} as const;

type ActiveStage = "healthy" | "mid" | "closing";

const ACTIVE_STATUS_FULL: Readonly<Record<ActiveStage, string>> = {
  healthy: " 推進 ACTIVE ",
  mid: " 巡航 CRUISE ",
  closing: " 収束 CLOSE ",
};

const ACTIVE_STATUS_ZH: Readonly<Record<ActiveStage, string>> = {
  healthy: " 推進 ",
  mid: " 巡航 ",
  closing: " 収束 ",
};

export function pickMissionBadgeTier(availableColumns: number, extraWidth = 0): MissionBadgeTier {
  if (availableColumns >= MISSION_BADGE_TIER_MIN_WIDTH.full + extraWidth) return "full";
  if (availableColumns >= MISSION_BADGE_TIER_MIN_WIDTH.L1 + extraWidth) return "L1";
  if (availableColumns >= MISSION_BADGE_TIER_MIN_WIDTH.L2 + extraWidth) return "L2";
  if (availableColumns >= MISSION_BADGE_TIER_MIN_WIDTH.L3 + extraWidth) return "L3";
  return "L4";
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function formatMmSs(remainMs: number): string {
  const sec = Math.max(0, Math.ceil(remainMs / 1_000));
  const mm = String(Math.floor(sec / 60)).padStart(2, "0");
  const ss = String(sec % 60).padStart(2, "0");
  return `${mm}:${ss}`;
}

function flashBadge(text: string, now: number): string {
  const on = Math.floor(now / FINAL_FLASH_PERIOD_MS) % 2 === 0;
  return on ? badge(text, PALETTE.dangerBg, "#ffffff") : badge(text, PALETTE.red.hi, PALETTE.dangerBg);
}

function pickL4Badge(withGen: string, fallback: string, genSegment: string, availableColumns: number): string {
  if (genSegment && (availableColumns <= 0 || visibleWidth(withGen) <= availableColumns)) return withGen;
  return fallback;
}

function renderProgressBar(
  cells: number,
  frac: number,
  fillChar: string,
  fillColor: string,
  emptyChar: string,
  emptyColor: string,
): string {
  const filled = Math.max(1, Math.round(frac * cells));
  let out = "";
  for (let i = 0; i < cells; i += 1) {
    out += colorize(i < filled ? fillChar : emptyChar, i < filled ? fillColor : emptyColor);
  }
  return out;
}

const TIER_CELLS: Readonly<Record<Exclude<MissionBadgeTier, "L4">, number>> = { full: 10, L1: 6, L2: 4, L3: 2 };

function renderActiveBadge(
  budgetMs: number,
  remainMs: number,
  tier: MissionBadgeTier,
  genSegment: string,
  availableColumns: number,
): string {
  const safeBudget = Math.max(1, budgetMs);
  const frac = clamp01(remainMs / safeBudget);
  const stage: ActiveStage =
    frac <= 0.25 || (safeBudget > CLOSING_WINDOW_MS && remainMs <= CLOSING_WINDOW_MS)
      ? "closing"
      : frac <= 0.5
        ? "mid"
        : "healthy";
  const phase = stage === "healthy" ? PALETTE.green : stage === "mid" ? PALETTE.yellow : PALETTE.orange;
  const fg = contrastTextColor(phase.main);

  const remainSec = Math.max(0, Math.ceil(remainMs / 1_000));
  const secMode = safeBudget <= SHORT_BUDGET_SEC_MODE_MS || remainSec < ACTIVE_SEC_SWITCH_SECONDS;
  const mainTime = secMode ? formatMmSs(remainMs) : `${Math.max(1, Math.ceil(remainMs / 60_000))}m`;

  if (tier === "L4") {
    return pickL4Badge(
      `${badge(" SWM ", phase.main, fg)}${genSegment}${badge(` ${mainTime} `, phase.main, fg)}`,
      badge(` SWM ${mainTime} `, phase.main, fg),
      genSegment,
      availableColumns,
    );
  }

  const bar = renderProgressBar(TIER_CELLS[tier], frac, "▰", phase.main, "▱", phase.sub);
  const sym = colorize("▸", phase.hi);
  const shortHead = `${badge(" SWM ", phase.main, fg)}${genSegment}`;
  const simpleTime = badge(` ${mainTime} `, phase.main, fg);

  if (tier === "L3") return `${shortHead} ${bar} ${sym} ${simpleTime}`;
  if (tier === "L2")
    return `${shortHead} ${bar} ${sym} ${simpleTime} ${badge(ACTIVE_STATUS_ZH[stage], phase.main, fg)}`;
  if (tier === "L1")
    return `${shortHead} ${bar} ${sym} ${simpleTime} ${badge(ACTIVE_STATUS_FULL[stage], phase.main, fg)}`;

  const head = `${badge(" SWM 蜂群 ", phase.main, fg)}${genSegment}`;
  const budgetMin = Math.max(1, Math.round(safeBudget / 60_000));
  const timeBadge = secMode
    ? simpleTime
    : badge(` ${mainTime}`, phase.main, fg) + badge(`/${budgetMin}m `, phase.main, phase.sub);
  return `${head} ${bar} ${sym} ${timeBadge} ${badge(ACTIVE_STATUS_FULL[stage], phase.main, fg)}`;
}

/** LOCK-4: Bilingual lock-gate badge aligned with active width (`SWM|鎖閘[|Gn/M] ╱┄ ⊘ MM:SS 収斂 WRAP`). */
function renderConvergingBadge(
  graceTotalMs: number,
  remainMs: number,
  tier: MissionBadgeTier,
  genSegment: string,
  availableColumns: number,
): string {
  const frac = clamp01(remainMs / Math.max(1, graceTotalMs));
  const mainTime = formatMmSs(remainMs);
  const lock = badge(" 鎖閘 ", PALETTE.dangerBg, "#ffffff");
  const time = badge(` ${mainTime} `, PALETTE.red.main, "#ffffff");

  if (tier === "L4") return pickL4Badge(`${lock}${genSegment}${time}`, `${lock}${time}`, genSegment, availableColumns);

  const bar = renderProgressBar(TIER_CELLS[tier], frac, "╱", PALETTE.red.hi, "┄", PALETTE.red.sub);
  if (tier === "L3") return `${lock}${genSegment} ${bar} ${time}`;

  const head = badge(" SWM ", PALETTE.orange.main, contrastTextColor(PALETTE.orange.main)) + lock + genSegment;
  if (tier === "L2") return `${head} ${bar} ${time}`;
  const label = tier === "L1" ? " 収斂 " : " 収斂 WRAP ";
  return `${head} ${bar} ${colorize("⊘", PALETTE.red.hi)} ${time} ${badge(label, PALETTE.dangerBg, "#ffffff")}`;
}

/** Plan B FINAL badge (`SWM|FINAL[|Gn/M] ╳╳╳╳╳╳ MM:SS AUTO`) with 400ms inverted flash. */
function renderFinalBadge(
  remainMs: number,
  now: number,
  tier: MissionBadgeTier,
  genSegment: string,
  availableColumns: number,
): string {
  const mainTime = formatMmSs(remainMs);
  const xColor = Math.floor(now / FINAL_FLASH_PERIOD_MS) % 2 === 0 ? PALETTE.red.hi : PALETTE.dangerBg;
  const xBar = (cells: number): string => colorize("╳".repeat(cells), xColor);
  const finalTag = flashBadge(" FINAL ", now);
  const time = badge(` ${mainTime} `, PALETTE.dangerBg, "#ffffff");

  if (tier === "L4") {
    return pickL4Badge(
      `${finalTag}${genSegment}${time}`,
      flashBadge(` FINAL ${mainTime} `, now),
      genSegment,
      availableColumns,
    );
  }
  if (tier === "L3") return `${finalTag}${genSegment} ${xBar(2)} ${time}`;

  const head = badge(" SWM ", PALETTE.red.main, "#ffffff") + finalTag + genSegment;
  if (tier === "L2") return `${head} ${xBar(4)} ${time}`;
  // Full and L1 both fit comfortably within 38+gen columns without degradation.
  return `${head} ${xBar(6)} ${time} ${flashBadge(" AUTO ", now)}`;
}

/**
 * Compute how soon the footer mission badge should re-render next:
 * - `final_wrap_up`: 400ms (inverted warning flash)
 * - `converging`: 1s (grace MM:SS countdown)
 * - `active` with <= 3m total budget or <= 125s left: 1s (MM:SS countdown)
 * - `active` with > 125s left: up to 15s, landing cleanly on the 120s second-switch boundary
 */
export function nextMissionTickDelayMs(record: SwarmMissionRecord | undefined, now: number): number | undefined {
  if (!isMissionLive(record)) return undefined;
  if (record.state === "final_wrap_up") return FINAL_FLASH_PERIOD_MS;
  if (record.state === "converging") return 1_000;
  const budgetMs = Math.max(1, record.deadlineAt - record.startedAt);
  const remainMs = Math.max(0, record.deadlineAt - now);
  if (budgetMs <= SHORT_BUDGET_SEC_MODE_MS || remainMs <= 125_000) return 1_000;
  return Math.min(15_000, Math.max(1_000, remainMs - 120_000));
}

export function formatMissionStatusBadge(
  record: SwarmMissionRecord | undefined,
  now: number,
  options: MissionBadgeOptions = {},
): string | undefined {
  if (!isMissionLive(record)) return undefined;

  const availableColumns = options.availableColumns ?? 80;
  const genSegment = options.leaderGeneration ? renderLeaderGenerationSegment(options.leaderGeneration) : "";
  const genWidth = genSegment ? visibleWidth(genSegment) : 0;
  const tier = pickMissionBadgeTier(availableColumns, genWidth);
  const wrapUpGraceMs = options.wrapUpGraceMs ?? DEFAULT_MISSION_COUNTDOWN_SETTINGS.wrapUpGraceMs;
  const finalWrapUpMs =
    options.finalWrapUpMs ??
    Math.max(MIN_FINAL_WRAP_UP_MS, Math.round(wrapUpGraceMs * FINAL_WRAP_UP_AUTO_CLOSE_FACTOR));

  let rendered: string;
  if (record.state === "final_wrap_up") {
    const finalTargetAt = (record.finalWrapUpAt ?? now) + finalWrapUpMs;
    rendered = renderFinalBadge(Math.max(0, finalTargetAt - now), now, tier, genSegment, availableColumns);
  } else if (record.state === "converging") {
    const graceTargetAt = (record.convergingAt ?? record.deadlineAt) + wrapUpGraceMs;
    rendered = renderConvergingBadge(
      wrapUpGraceMs,
      Math.max(0, graceTargetAt - now),
      tier,
      genSegment,
      availableColumns,
    );
  } else {
    const budgetMs = Math.max(1, record.deadlineAt - record.startedAt);
    const remainMs = Math.max(0, record.deadlineAt - now);
    if (remainMs <= 0) {
      rendered = renderConvergingBadge(wrapUpGraceMs, wrapUpGraceMs, tier, genSegment, availableColumns);
    } else {
      rendered = renderActiveBadge(budgetMs, remainMs, tier, genSegment, availableColumns);
    }
  }

  if (availableColumns > 0 && visibleWidth(rendered) > availableColumns) {
    return truncateToWidth(rendered, availableColumns, "…");
  }
  return rendered;
}
