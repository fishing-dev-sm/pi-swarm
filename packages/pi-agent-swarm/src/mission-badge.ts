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

interface PhaseColors {
  main: string;
  hi: string;
  sub: string;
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

function hexToRgb(hex: string): [number, number, number] {
  return [
    Number.parseInt(hex.slice(1, 3), 16),
    Number.parseInt(hex.slice(3, 5), 16),
    Number.parseInt(hex.slice(5, 7), 16),
  ];
}

function rgbToHex(r: number, g: number, b: number): string {
  return `#${[r, g, b]
    .map((v) =>
      Math.round(Math.max(0, Math.min(255, v)))
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

function hexToHsl(hex: string): [number, number, number] {
  const [r, g, b] = hexToRgb(hex).map((v) => v / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l * 100];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return [h * 60, s * 100, l * 100];
}

function hslToHex(h: number, s: number, l: number): string {
  const hue = ((h % 360) + 360) % 360;
  const sat = s / 100;
  const lig = l / 100;
  const c = (1 - Math.abs(2 * lig - 1)) * sat;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = lig - c / 2;
  let r = 0;
  let g = 0;
  let b = 0;
  if (hue < 60) {
    r = c;
    g = x;
  } else if (hue < 120) {
    r = x;
    g = c;
  } else if (hue < 180) {
    g = c;
    b = x;
  } else if (hue < 240) {
    g = x;
    b = c;
  } else if (hue < 300) {
    r = x;
    b = c;
  } else {
    r = c;
    b = x;
  }
  return rgbToHex((r + m) * 255, (g + m) * 255, (b + m) * 255);
}

function shiftLightness(hex: string, deltaL: number): string {
  const [h, s, l] = hexToHsl(hex);
  return hslToHex(h, s, Math.max(0, Math.min(100, l + deltaL)));
}

function derivePhase(main: string): PhaseColors {
  return {
    main,
    hi: shiftLightness(main, 18),
    sub: shiftLightness(main, -18),
  };
}

/** Linguist-derived theme matching FACC theme1 & pi-agent-swarm color.ts. */
const PALETTE = {
  green: derivePhase("#41b883"), // Vue
  yellow: derivePhase("#ffc85a"), // ROLE_BADGE_BACKGROUND
  orange: derivePhase("#dea584"), // Rust
  red: derivePhase("#c22d40"), // Scala
  dangerBg: shiftLightness("#c22d40", -18),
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
    const withGen = genSegment
      ? `${badge(" SWM ", phase.main, fg)}${genSegment}${badge(` ${mainTime} `, phase.main, fg)}`
      : "";
    if (withGen && (availableColumns <= 0 || visibleWidth(withGen) <= availableColumns)) {
      return withGen;
    }
    return badge(` SWM ${mainTime} `, phase.main, fg);
  }

  const cells = tier === "full" ? 10 : tier === "L1" ? 6 : tier === "L2" ? 4 : 2;
  const filled = Math.max(1, Math.round(frac * cells));
  let bar = "";
  for (let i = 0; i < cells; i += 1) {
    bar += colorize(i < filled ? "▰" : "▱", i < filled ? phase.main : phase.sub);
  }
  const sym = colorize("▸", phase.hi);

  if (tier === "L3") {
    return `${badge(" SWM ", phase.main, fg)}${genSegment} ${bar} ${sym} ${badge(` ${mainTime} `, phase.main, fg)}`;
  }

  if (tier === "L2") {
    return `${badge(" SWM ", phase.main, fg)}${genSegment} ${bar} ${sym} ${badge(` ${mainTime} `, phase.main, fg)} ${badge(ACTIVE_STATUS_ZH[stage], phase.main, fg)}`;
  }

  if (tier === "L1") {
    return `${badge(" SWM ", phase.main, fg)}${genSegment} ${bar} ${sym} ${badge(` ${mainTime} `, phase.main, fg)} ${badge(ACTIVE_STATUS_FULL[stage], phase.main, fg)}`;
  }

  const head = `${badge(" SWM 蜂群 ", phase.main, fg)}${genSegment}`;
  const budgetMin = Math.max(1, Math.round(safeBudget / 60_000));
  const timeBadge = secMode
    ? badge(` ${mainTime} `, phase.main, fg)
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
  const safeTotal = Math.max(1, graceTotalMs);
  const frac = clamp01(remainMs / safeTotal);
  const mainTime = formatMmSs(remainMs);
  const orangeFg = contrastTextColor(PALETTE.orange.main);

  const renderBar = (cells: number): string => {
    const left = Math.max(1, Math.round(frac * cells));
    let out = "";
    for (let i = 0; i < cells; i += 1) {
      out += colorize(i < left ? "╱" : "┄", i < left ? PALETTE.red.hi : PALETTE.red.sub);
    }
    return out;
  };

  if (tier === "L4") {
    const withGen = genSegment
      ? badge(" 鎖閘 ", PALETTE.dangerBg, "#ffffff") + genSegment + badge(` ${mainTime} `, PALETTE.red.main, "#ffffff")
      : "";
    if (withGen && (availableColumns <= 0 || visibleWidth(withGen) <= availableColumns)) {
      return withGen;
    }
    return badge(" 鎖閘 ", PALETTE.dangerBg, "#ffffff") + badge(` ${mainTime} `, PALETTE.red.main, "#ffffff");
  }

  if (tier === "L3") {
    return `${badge(" 鎖閘 ", PALETTE.dangerBg, "#ffffff")}${genSegment} ${renderBar(2)} ${badge(` ${mainTime} `, PALETTE.red.main, "#ffffff")}`;
  }

  if (tier === "L2") {
    const head =
      badge(" SWM ", PALETTE.orange.main, orangeFg) + badge(" 鎖閘 ", PALETTE.dangerBg, "#ffffff") + genSegment;
    return `${head} ${renderBar(4)} ${badge(` ${mainTime} `, PALETTE.red.main, "#ffffff")}`;
  }

  if (tier === "L1") {
    const head =
      badge(" SWM ", PALETTE.orange.main, orangeFg) + badge(" 鎖閘 ", PALETTE.dangerBg, "#ffffff") + genSegment;
    return `${head} ${renderBar(6)} ${colorize("⊘", PALETTE.red.hi)} ${badge(` ${mainTime} `, PALETTE.red.main, "#ffffff")} ${badge(" 収斂 ", PALETTE.dangerBg, "#ffffff")}`;
  }

  const head =
    badge(" SWM ", PALETTE.orange.main, orangeFg) + badge(" 鎖閘 ", PALETTE.dangerBg, "#ffffff") + genSegment;
  return `${head} ${renderBar(10)} ${colorize("⊘", PALETTE.red.hi)} ${badge(` ${mainTime} `, PALETTE.red.main, "#ffffff")} ${badge(" 収斂 WRAP ", PALETTE.dangerBg, "#ffffff")}`;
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
  const blink = Math.floor(now / FINAL_FLASH_PERIOD_MS) % 2 === 0;
  const xColor = blink ? PALETTE.red.hi : PALETTE.dangerBg;
  const xBar = (cells: number): string => colorize("╳".repeat(cells), xColor);

  if (tier === "L4") {
    const withGen = genSegment
      ? flashBadge(" FINAL ", now) + genSegment + badge(` ${mainTime} `, PALETTE.dangerBg, "#ffffff")
      : "";
    if (withGen && (availableColumns <= 0 || visibleWidth(withGen) <= availableColumns)) {
      return withGen;
    }
    return flashBadge(` FINAL ${mainTime} `, now);
  }

  if (tier === "L3") {
    return `${flashBadge(" FINAL ", now)}${genSegment} ${xBar(2)} ${badge(` ${mainTime} `, PALETTE.dangerBg, "#ffffff")}`;
  }

  if (tier === "L2") {
    const head = badge(" SWM ", PALETTE.red.main, "#ffffff") + flashBadge(" FINAL ", now) + genSegment;
    return `${head} ${xBar(4)} ${badge(` ${mainTime} `, PALETTE.dangerBg, "#ffffff")}`;
  }

  // Full and L1 both fit comfortably within 38+gen columns without degradation.
  const head = badge(" SWM ", PALETTE.red.main, "#ffffff") + flashBadge(" FINAL ", now) + genSegment;
  return `${head} ${xBar(6)} ${badge(` ${mainTime} `, PALETTE.dangerBg, "#ffffff")} ${flashBadge(" AUTO ", now)}`;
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
