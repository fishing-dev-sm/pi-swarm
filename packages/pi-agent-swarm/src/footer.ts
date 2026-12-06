import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { badge, contrastTextColor } from "./color.js";
import { safeTerminalLine } from "./text.js";

/** Uniform warning-cream background for swarm-active footer role badges (LEADER and WORKER). */
export const ROLE_BADGE_BACKGROUND = "#ffc85a";
/** Muted slate background for standalone SOLO sessions before swarm leadership is activated. */
export const SOLO_BADGE_BACKGROUND = "#94a3b8";
/** Inverted warm-amber / copper / crimson heat palette for Leader generation badges (`Gn/M` or `Gn/∞`). */
export const LEADER_GEN_PALETTE = Object.freeze({
  normal: Object.freeze({ bg: "#3d3118", fg: "#ffc85a" }),
  warm: Object.freeze({ bg: "#6e3819", fg: "#ffd7b5" }),
  max: Object.freeze({ bg: "#8a1c2b", fg: "#ffffff" }),
});
/**
 * Fraction of the terminal columns the roster badge may occupy. The built-in footer
 * segments (cwd, git, model, context usage) take the rest; their width is not knowable
 * from the extension API, so the budget scales with the window instead of a fixed reserve.
 */
export const FOOTER_WIDTH_FRACTION = 0.55;
/** A short session id is the UUID prefix used by SOLO-<id>/MANAGER-<id> naming and /lead matching. */
export const SHORT_ID_LENGTH = 8;
/** Column count assumed when the terminal does not report one (headless, piped output). */
export const DEFAULT_TERMINAL_COLUMNS = 80;
/** Below this a truncated name fragment carries no recognizable identity; drop to MINIMAL. */
const MIN_NAME_BUDGET = 8;
/** The ` ● ` prefix and trailing space around a non-empty name badge. */
const NAME_BADGE_OVERHEAD = 4;

export interface LeaderGenerationBadgeInfo {
  /** 1-based current leader generation (G1, G2, ...). */
  generation: number;
  /** Total generation cap (`maxReplacements + 1`); omit when unlimited (`Gn/∞`). */
  maxGenerations?: number;
}

export function formatLeaderGenerationTag(info: LeaderGenerationBadgeInfo): string {
  const gen = Number.isInteger(info.generation) && info.generation >= 1 ? info.generation : 1;
  const max =
    info.maxGenerations !== undefined && Number.isInteger(info.maxGenerations) && info.maxGenerations >= 1
      ? info.maxGenerations
      : undefined;
  return max !== undefined ? `G${gen}/${max}` : `G${gen}/∞`;
}

export function renderLeaderGenerationSegment(info: LeaderGenerationBadgeInfo): string {
  const gen = Number.isInteger(info.generation) && info.generation >= 1 ? info.generation : 1;
  const max =
    info.maxGenerations !== undefined && Number.isInteger(info.maxGenerations) && info.maxGenerations >= 1
      ? info.maxGenerations
      : undefined;
  const palette =
    max !== undefined && gen >= max
      ? LEADER_GEN_PALETTE.max
      : max !== undefined && max >= 3 && gen === max - 1
        ? LEADER_GEN_PALETTE.warm
        : LEADER_GEN_PALETTE.normal;
  return badge(` ${formatLeaderGenerationTag({ generation: gen, maxGenerations: max })} `, palette.bg, palette.fg);
}

export interface FooterBadgeInput {
  name?: string;
  sessionId: string;
  color: string;
  role: "SOLO" | "LEADER" | "WORKER";
  columns: number;
  /**
   * Optional Leader generation badge attached seamlessly after `LEADER` when no live mission
   * badge is carrying it (G-4 fallback). Ignored for SOLO/WORKER roles.
   */
  leaderGeneration?: LeaderGenerationBadgeInfo;
}

/**
 * Build the roster footer badge, degrading through three width tiers:
 * FULL (name + full id + role), COMPACT (name truncated with an ellipsis + 8-column
 * short id + role), and MINIMAL (color dot + role). The role badge always survives:
 * telling SOLO, LEADER, and WORKER apart at a glance is the badge's primary purpose. The short id
 * is a first-class identifier (SOLO-<prefix>/MANAGER-<prefix> naming and /lead prefix matching), so
 * unlike a truncated name it carries no ellipsis.
 */
export function buildRosterBadge(input: FooterBadgeInput): string {
  const name = input.name ? safeTerminalLine(input.name) : "";
  const sessionId = safeTerminalLine(input.sessionId);
  const roleBackground = input.role === "SOLO" ? SOLO_BADGE_BACKGROUND : ROLE_BADGE_BACKGROUND;
  const genSegment =
    input.role === "LEADER" && input.leaderGeneration ? renderLeaderGenerationSegment(input.leaderGeneration) : "";
  const roleBadge = `${badge(` ${input.role} `, roleBackground, "#000000")}${genSegment}`;
  const nameBadge = (value: string) =>
    badge(value ? ` ● ${value} ` : " ● ", input.color, contrastTextColor(input.color));
  const available = Math.max(0, Math.floor(input.columns * FOOTER_WIDTH_FRACTION));

  // FULL: the complete identifier set, unchanged from the original single-mode badge.
  const full = `${nameBadge(name)}${badge(` ${sessionId} `, "#ffffff", "#000000")}${roleBadge}`;
  if (visibleWidth(full) <= available) return full;

  // COMPACT: shorten the id first (it is recoverable through /lead prefix matching),
  // then give the name whatever budget remains.
  const shortId = [...sessionId].slice(0, SHORT_ID_LENGTH).join("");
  const shortIdBadge = badge(` ${shortId} `, "#ffffff", "#000000");
  const nameBudget = available - visibleWidth(roleBadge) - visibleWidth(shortIdBadge) - NAME_BADGE_OVERHEAD;
  if (nameBudget >= MIN_NAME_BUDGET) {
    const truncated = visibleWidth(name) > nameBudget ? truncateToWidth(name, nameBudget, "…") : name;
    return `${nameBadge(truncated)}${shortIdBadge}${roleBadge}`;
  }

  // MINIMAL: the swarm-colored dot is the identity; the full name and id stay
  // available through the /swarm menu and message envelopes.
  return `${nameBadge("")}${roleBadge}`;
}
