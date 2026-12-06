import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { isAutoNameModel } from "./auto-name.js";
import {
  type BudgetTierLimits,
  DEFAULT_HEAVY_BUDGET,
  DEFAULT_STANDARD_BUDGET,
  DEFAULT_SWARM_BUDGET_SETTINGS,
  type SwarmBudgetSettings,
} from "./budget.js";
import type { SwarmColorPaletteName } from "./color.js";
import { DEFAULT_LEDGER_SETTINGS, type SwarmLedgerSettings } from "./ledger.js";
import { DEFAULT_MISSION_COUNTDOWN_SETTINGS, type MissionCountdownSettings } from "./mission.js";
import type { SwarmIsolationMode } from "./worktree.js";

export const SWARM_SETTINGS_FILE = "pi-agent-swarm.json";
export const MAX_SWARM_SETTINGS_BYTES = 64 * 1024;
export const DEFAULT_LEADER_RECYCLING_SETTINGS: Readonly<LeaderRecyclingSettings> = Object.freeze({
  enabled: false,
  mode: "ask",
  softContextPercent: 50,
  softContextTokens: 100_000,
  highWaterPercent: 75,
  maxReplacements: 3,
});

export type SwarmReviewPolicy = "off" | "suggest" | "required";
export type SwarmLeaderActivationMode = "auto" | "confirm" | "manual";

export interface CacheWarmingSettings {
  /** Whether to extend Pi's built-in CacheWarmer while the lead is waiting for active workers. */
  enabled: boolean;
  /** Hard cap on how long to keep the leader cache warm while waiting for workers (ms). */
  maxWaitDurationMs: number;
  /** Hard cap on total warm refreshes per idle wait window. */
  maxRefreshesPerWait: number;
}

export const DEFAULT_CACHE_WARMING_SETTINGS: Readonly<CacheWarmingSettings> = Object.freeze({
  enabled: true,
  maxWaitDurationMs: 30 * 60_000,
  maxRefreshesPerWait: 8,
});

export const DEFAULT_REVIEW_POLICY: SwarmReviewPolicy = "suggest";
export const DEFAULT_LEADER_ACTIVATION: SwarmLeaderActivationMode = "auto";

export const DEFAULT_SWARM_SETTINGS: Readonly<SwarmSettings> = Object.freeze({
  autoName: true,
  colorPalette: "muted",
  confirmSessionLaunch: true,
  externalCommand: "alacritty -e",
  pinToLeadWorkspace: false,
  exposeLeadMcp: true,
  leaderActivation: DEFAULT_LEADER_ACTIVATION,
  isolation: "none",
  resourceLeases: true,
  leaderRecycling: DEFAULT_LEADER_RECYCLING_SETTINGS,
  ledger: DEFAULT_LEDGER_SETTINGS,
  budget: DEFAULT_SWARM_BUDGET_SETTINGS,
  cacheWarming: DEFAULT_CACHE_WARMING_SETTINGS,
  missionCountdown: DEFAULT_MISSION_COUNTDOWN_SETTINGS,
  reviewPolicy: DEFAULT_REVIEW_POLICY,
});

export interface LeaderRecyclingSettings {
  enabled: boolean;
  mode: "ask" | "auto";
  softContextPercent: number;
  softContextTokens: number;
  highWaterPercent: number;
  highWaterTokens?: number;
  maxReplacements: number | null;
}

export interface SwarmSettings {
  autoName: boolean;
  autoNameModel?: string;
  colorPalette: SwarmColorPaletteName;
  confirmSessionLaunch: boolean;
  externalCommand: string;
  pinToLeadWorkspace: boolean;
  exposeLeadMcp: boolean;
  leaderActivation: SwarmLeaderActivationMode;
  isolation: SwarmIsolationMode;
  resourceLeases: boolean;
  leaderRecycling: LeaderRecyclingSettings;
  ledger: SwarmLedgerSettings;
  budget: SwarmBudgetSettings;
  cacheWarming: CacheWarmingSettings;
  missionCountdown: MissionCountdownSettings;
  reviewPolicy: SwarmReviewPolicy;
  profilesDir?: string;
  allowedProfiles?: readonly string[];
  workerPiArgs?: readonly string[];
}

export type SwarmSettingsField = keyof SwarmSettings;
export type SwarmSettingsSource = "built-in" | "user";
export type SwarmSettingsPatch = Partial<SwarmSettings>;

export interface NormalizedSwarmSettings {
  settings: SwarmSettings;
  sources: Partial<Record<SwarmSettingsField, SwarmSettingsSource>>;
  warnings?: readonly string[];
}

export interface SwarmSettingsIssue {
  kind: "invalid";
  message: string;
}

export interface SwarmSettingsState extends NormalizedSwarmSettings {
  issue?: SwarmSettingsIssue;
  canSave: boolean;
}

export type SwarmSettingsLoadResult =
  | (NormalizedSwarmSettings & {
      kind: "missing";
      path: string;
      document: Record<string, unknown>;
    })
  | (NormalizedSwarmSettings & {
      kind: "loaded";
      path: string;
      document: Record<string, unknown>;
    })
  | (NormalizedSwarmSettings & {
      kind: "invalid";
      path: string;
      issue: SwarmSettingsIssue;
    });

export interface SwarmSettingsOperations {
  writeFile: typeof writeFile;
  rename: typeof rename;
}

export interface SwarmSettingsRuntime {
  get(): Readonly<SwarmSettingsState>;
  getPath(): string;
  reload(signal?: AbortSignal): Promise<Readonly<SwarmSettingsState>>;
  update(patch: SwarmSettingsPatch): Promise<Readonly<SwarmSettingsState>>;
  flush(): Promise<void>;
}

export interface SwarmSettingsRuntimeOptions {
  path?: string | (() => string);
  operations?: Partial<SwarmSettingsOperations>;
}

const SETTING_FIELDS = [
  "autoName",
  "autoNameModel",
  "colorPalette",
  "confirmSessionLaunch",
  "externalCommand",
  "pinToLeadWorkspace",
  "exposeLeadMcp",
  "leaderActivation",
  "isolation",
  "resourceLeases",
  "leaderRecycling",
  "ledger",
  "budget",
  "cacheWarming",
  "missionCountdown",
  "reviewPolicy",
  "profilesDir",
  "allowedProfiles",
  "workerPiArgs",
] as const satisfies readonly SwarmSettingsField[];
const SETTING_FIELD_SET = new Set<string>(SETTING_FIELDS);
const RESERVED_WORKER_PI_FLAGS = new Set([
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
]);
const MAX_WORKER_PI_ARGS = 32;
const MAX_WORKER_PI_ARG_LENGTH = 256;

export function swarmSettingsFilePath(): string {
  return join(getAgentDir(), SWARM_SETTINGS_FILE);
}

function normalizeLeaderRecycling(value: unknown): { settings: LeaderRecyclingSettings; warnings: string[] } {
  if (value === undefined) return { settings: { ...DEFAULT_LEADER_RECYCLING_SETTINGS }, warnings: [] };
  if (!isRecord(value)) {
    return {
      settings: { ...DEFAULT_LEADER_RECYCLING_SETTINGS },
      warnings: ["leaderRecycling must be an object; using all leader recycling defaults."],
    };
  }
  const warnings: string[] = [];
  const read = <T>(
    field: keyof LeaderRecyclingSettings,
    valid: (candidate: unknown) => candidate is T,
    expectation: string,
  ): T => {
    const candidate = value[field];
    if (candidate === undefined) return DEFAULT_LEADER_RECYCLING_SETTINGS[field] as T;
    if (valid(candidate)) return candidate;
    warnings.push(
      `leaderRecycling.${field} ${expectation}; using ${String(DEFAULT_LEADER_RECYCLING_SETTINGS[field])}.`,
    );
    return DEFAULT_LEADER_RECYCLING_SETTINGS[field] as T;
  };
  const integer =
    (minimum: number, maximum: number) =>
    (candidate: unknown): candidate is number =>
      typeof candidate === "number" && Number.isInteger(candidate) && candidate >= minimum && candidate <= maximum;
  let highWaterTokens: number | undefined;
  if (value.highWaterTokens !== undefined) {
    if (integer(1, 10_000_000)(value.highWaterTokens)) {
      highWaterTokens = value.highWaterTokens;
    } else {
      warnings.push("leaderRecycling.highWaterTokens must be an integer from 1 to 10000000; ignoring invalid value.");
    }
  }
  return {
    settings: {
      enabled: read(
        "enabled",
        (candidate): candidate is boolean => typeof candidate === "boolean",
        "must be a boolean",
      ),
      mode: read(
        "mode",
        (candidate): candidate is "ask" | "auto" => candidate === "ask" || candidate === "auto",
        'must be "ask" or "auto"',
      ),
      softContextPercent: read("softContextPercent", integer(1, 100), "must be an integer from 1 to 100"),
      softContextTokens: read("softContextTokens", integer(1, 10_000_000), "must be an integer from 1 to 10000000"),
      highWaterPercent: read("highWaterPercent", integer(1, 100), "must be an integer from 1 to 100"),
      ...(highWaterTokens !== undefined ? { highWaterTokens } : {}),
      maxReplacements: read(
        "maxReplacements",
        (candidate): candidate is number | null => candidate === null || integer(0, 10)(candidate),
        "must be an integer from 0 to 10 or null",
      ),
    },
    warnings,
  };
}

function normalizeCacheWarmingSettings(value: unknown): { settings: CacheWarmingSettings; warnings: string[] } {
  if (value === undefined) return { settings: { ...DEFAULT_CACHE_WARMING_SETTINGS }, warnings: [] };
  if (!isRecord(value)) {
    return {
      settings: { ...DEFAULT_CACHE_WARMING_SETTINGS },
      warnings: ["cacheWarming must be an object; using all cacheWarming defaults."],
    };
  }
  const warnings: string[] = [];
  let enabled = DEFAULT_CACHE_WARMING_SETTINGS.enabled;
  if (value.enabled !== undefined) {
    if (typeof value.enabled === "boolean") enabled = value.enabled;
    else warnings.push(`cacheWarming.enabled must be a boolean; using ${String(enabled)}.`);
  }
  let maxWaitDurationMs = DEFAULT_CACHE_WARMING_SETTINGS.maxWaitDurationMs;
  if (value.maxWaitDurationMs !== undefined) {
    if (
      typeof value.maxWaitDurationMs === "number" &&
      Number.isInteger(value.maxWaitDurationMs) &&
      value.maxWaitDurationMs >= 60_000 &&
      value.maxWaitDurationMs <= 3_600_000
    ) {
      maxWaitDurationMs = value.maxWaitDurationMs;
    } else {
      warnings.push(
        `cacheWarming.maxWaitDurationMs must be an integer from 60000 to 3600000; using ${String(maxWaitDurationMs)}.`,
      );
    }
  }
  let maxRefreshesPerWait = DEFAULT_CACHE_WARMING_SETTINGS.maxRefreshesPerWait;
  if (value.maxRefreshesPerWait !== undefined) {
    if (
      typeof value.maxRefreshesPerWait === "number" &&
      Number.isInteger(value.maxRefreshesPerWait) &&
      value.maxRefreshesPerWait >= 1 &&
      value.maxRefreshesPerWait <= 30
    ) {
      maxRefreshesPerWait = value.maxRefreshesPerWait;
    } else {
      warnings.push(
        `cacheWarming.maxRefreshesPerWait must be an integer from 1 to 30; using ${String(maxRefreshesPerWait)}.`,
      );
    }
  }
  return { settings: { enabled, maxWaitDurationMs, maxRefreshesPerWait }, warnings };
}

function normalizeMissionCountdownSettings(value: unknown): {
  settings: MissionCountdownSettings;
  warnings: string[];
} {
  if (value === undefined) return { settings: { ...DEFAULT_MISSION_COUNTDOWN_SETTINGS }, warnings: [] };
  if (!isRecord(value)) {
    return {
      settings: { ...DEFAULT_MISSION_COUNTDOWN_SETTINGS },
      warnings: ["missionCountdown must be an object; using all missionCountdown defaults."],
    };
  }
  const warnings: string[] = [];
  let enabled = DEFAULT_MISSION_COUNTDOWN_SETTINGS.enabled;
  if (value.enabled !== undefined) {
    if (typeof value.enabled === "boolean") enabled = value.enabled;
    else warnings.push(`missionCountdown.enabled must be a boolean; using ${String(enabled)}.`);
  }
  let requireBeforeSpawn = DEFAULT_MISSION_COUNTDOWN_SETTINGS.requireBeforeSpawn;
  if (value.requireBeforeSpawn !== undefined) {
    if (typeof value.requireBeforeSpawn === "boolean") requireBeforeSpawn = value.requireBeforeSpawn;
    else {
      warnings.push(`missionCountdown.requireBeforeSpawn must be a boolean; using ${String(requireBeforeSpawn)}.`);
    }
  }
  let minMinutes = DEFAULT_MISSION_COUNTDOWN_SETTINGS.minMinutes;
  if (value.minMinutes !== undefined) {
    if (
      typeof value.minMinutes === "number" &&
      Number.isFinite(value.minMinutes) &&
      value.minMinutes > 0 &&
      value.minMinutes <= 60
    ) {
      minMinutes = value.minMinutes;
    } else {
      warnings.push(`missionCountdown.minMinutes must be a positive number <= 60; using ${String(minMinutes)}.`);
    }
  }
  let maxMinutes = DEFAULT_MISSION_COUNTDOWN_SETTINGS.maxMinutes;
  if (value.maxMinutes !== undefined) {
    if (
      typeof value.maxMinutes === "number" &&
      Number.isFinite(value.maxMinutes) &&
      value.maxMinutes >= minMinutes &&
      value.maxMinutes <= 480
    ) {
      maxMinutes = value.maxMinutes;
    } else {
      warnings.push(
        `missionCountdown.maxMinutes must be a number from ${String(minMinutes)} to 480; using ${String(maxMinutes)}.`,
      );
    }
  }
  if (maxMinutes < minMinutes) maxMinutes = minMinutes;
  let wrapUpGraceMs = DEFAULT_MISSION_COUNTDOWN_SETTINGS.wrapUpGraceMs;
  if (value.wrapUpGraceMs !== undefined) {
    if (
      typeof value.wrapUpGraceMs === "number" &&
      Number.isInteger(value.wrapUpGraceMs) &&
      value.wrapUpGraceMs >= 100 &&
      value.wrapUpGraceMs <= 3_600_000
    ) {
      wrapUpGraceMs = value.wrapUpGraceMs;
    } else {
      warnings.push(
        `missionCountdown.wrapUpGraceMs must be an integer from 100 to 3600000; using ${String(wrapUpGraceMs)}.`,
      );
    }
  }
  return {
    settings: { enabled, requireBeforeSpawn, minMinutes, maxMinutes, wrapUpGraceMs },
    warnings,
  };
}

function normalizeLedgerSettings(value: unknown): { settings: SwarmLedgerSettings; warnings: string[] } {
  if (value === undefined) return { settings: { ...DEFAULT_LEDGER_SETTINGS }, warnings: [] };
  if (!isRecord(value)) {
    return {
      settings: { ...DEFAULT_LEDGER_SETTINGS },
      warnings: ["ledger must be an object; using all ledger defaults."],
    };
  }
  const warnings: string[] = [];
  let enabled = DEFAULT_LEDGER_SETTINGS.enabled;
  if (value.enabled !== undefined) {
    if (typeof value.enabled === "boolean") {
      enabled = value.enabled;
    } else {
      warnings.push(`ledger.enabled must be a boolean; using ${String(DEFAULT_LEDGER_SETTINGS.enabled)}.`);
    }
  }
  let retentionDays = DEFAULT_LEDGER_SETTINGS.retentionDays;
  if (value.retentionDays !== undefined) {
    if (
      typeof value.retentionDays === "number" &&
      Number.isInteger(value.retentionDays) &&
      value.retentionDays >= 1 &&
      value.retentionDays <= 3650
    ) {
      retentionDays = value.retentionDays;
    } else {
      warnings.push(
        `ledger.retentionDays must be an integer from 1 to 3650; using ${String(DEFAULT_LEDGER_SETTINGS.retentionDays)}.`,
      );
    }
  }
  return { settings: { enabled, retentionDays }, warnings };
}

function normalizeBudgetTier(
  value: unknown,
  fallback: Readonly<BudgetTierLimits>,
  prefix: string,
): { limits: BudgetTierLimits; warnings: string[] } {
  if (value === undefined) return { limits: { ...fallback }, warnings: [] };
  if (!isRecord(value)) {
    return { limits: { ...fallback }, warnings: [`${prefix} must be an object; using defaults.`] };
  }
  const warnings: string[] = [];
  const positiveInt = (field: "maxIterations" | "maxDurationMs" | "maxTokens" | "maxRepeatedFailures") => {
    const candidate = value[field];
    if (candidate === undefined) return fallback[field];
    if (typeof candidate === "number" && Number.isInteger(candidate) && candidate >= 1) return candidate;
    warnings.push(`${prefix}.${field} must be a positive integer; using ${String(fallback[field])}.`);
    return fallback[field];
  };
  const maxCostCandidate = value.maxCostUsd;
  let maxCostUsd = fallback.maxCostUsd;
  if (maxCostCandidate !== undefined) {
    if (typeof maxCostCandidate === "number" && Number.isFinite(maxCostCandidate) && maxCostCandidate > 0) {
      maxCostUsd = maxCostCandidate;
    } else {
      warnings.push(`${prefix}.maxCostUsd must be a positive number; using ${String(fallback.maxCostUsd)}.`);
    }
  }
  return {
    limits: {
      maxIterations: positiveInt("maxIterations"),
      maxDurationMs: positiveInt("maxDurationMs"),
      maxTokens: positiveInt("maxTokens"),
      maxCostUsd,
      maxRepeatedFailures: positiveInt("maxRepeatedFailures"),
    },
    warnings,
  };
}

function normalizeBudgetSettings(value: unknown): { settings: SwarmBudgetSettings; warnings: string[] } {
  if (value === undefined) {
    return {
      settings: {
        maxChildren: DEFAULT_SWARM_BUDGET_SETTINGS.maxChildren,
        standard: { ...DEFAULT_STANDARD_BUDGET },
        heavy: { ...DEFAULT_HEAVY_BUDGET },
      },
      warnings: [],
    };
  }
  if (!isRecord(value)) {
    return {
      settings: {
        maxChildren: DEFAULT_SWARM_BUDGET_SETTINGS.maxChildren,
        standard: { ...DEFAULT_STANDARD_BUDGET },
        heavy: { ...DEFAULT_HEAVY_BUDGET },
      },
      warnings: ["budget must be an object; using all budget defaults."],
    };
  }
  const warnings: string[] = [];
  let maxChildren = DEFAULT_SWARM_BUDGET_SETTINGS.maxChildren;
  if (value.maxChildren !== undefined) {
    if (
      typeof value.maxChildren === "number" &&
      Number.isInteger(value.maxChildren) &&
      value.maxChildren >= 1 &&
      value.maxChildren <= 16
    ) {
      maxChildren = value.maxChildren;
    } else {
      warnings.push(
        `budget.maxChildren must be an integer from 1 to 16; using ${String(DEFAULT_SWARM_BUDGET_SETTINGS.maxChildren)}.`,
      );
    }
  }
  const standard = normalizeBudgetTier(value.standard, DEFAULT_STANDARD_BUDGET, "budget.standard");
  const heavy = normalizeBudgetTier(value.heavy, DEFAULT_HEAVY_BUDGET, "budget.heavy");
  return {
    settings: { maxChildren, standard: standard.limits, heavy: heavy.limits },
    warnings: [...warnings, ...standard.warnings, ...heavy.warnings],
  };
}

export function normalizeSwarmSettingsDocument(value: unknown): NormalizedSwarmSettings | undefined {
  if (!isRecord(value)) return undefined;
  const settings: SwarmSettings = { ...DEFAULT_SWARM_SETTINGS };
  const sources = builtInSources();

  if (Object.hasOwn(value, "autoName")) {
    if (typeof value.autoName !== "boolean") return undefined;
    settings.autoName = value.autoName;
    sources.autoName = "user";
  }
  if (Object.hasOwn(value, "autoNameModel")) {
    if (typeof value.autoNameModel !== "string" || !isAutoNameModel(value.autoNameModel.trim())) {
      return undefined;
    }
    settings.autoNameModel = value.autoNameModel.trim();
    sources.autoNameModel = "user";
  }
  if (Object.hasOwn(value, "colorPalette")) {
    if (value.colorPalette !== "muted" && value.colorPalette !== "bright") return undefined;
    settings.colorPalette = value.colorPalette;
    sources.colorPalette = "user";
  }
  if (Object.hasOwn(value, "confirmSessionLaunch")) {
    if (typeof value.confirmSessionLaunch !== "boolean") return undefined;
    settings.confirmSessionLaunch = value.confirmSessionLaunch;
    sources.confirmSessionLaunch = "user";
  }
  if (Object.hasOwn(value, "externalCommand")) {
    if (typeof value.externalCommand !== "string" || value.externalCommand.trim().length === 0) {
      return undefined;
    }
    settings.externalCommand = value.externalCommand.trim();
    sources.externalCommand = "user";
  }
  if (Object.hasOwn(value, "pinToLeadWorkspace")) {
    if (typeof value.pinToLeadWorkspace !== "boolean") return undefined;
    settings.pinToLeadWorkspace = value.pinToLeadWorkspace;
    sources.pinToLeadWorkspace = "user";
  }
  if (Object.hasOwn(value, "exposeLeadMcp")) {
    if (typeof value.exposeLeadMcp !== "boolean") return undefined;
    settings.exposeLeadMcp = value.exposeLeadMcp;
    sources.exposeLeadMcp = "user";
  }
  if (Object.hasOwn(value, "leaderActivation")) {
    if (
      value.leaderActivation !== "auto" &&
      value.leaderActivation !== "confirm" &&
      value.leaderActivation !== "manual"
    ) {
      return undefined;
    }
    settings.leaderActivation = value.leaderActivation;
    sources.leaderActivation = "user";
  }
  if (Object.hasOwn(value, "isolation")) {
    if (value.isolation !== "none" && value.isolation !== "worktree") return undefined;
    settings.isolation = value.isolation;
    sources.isolation = "user";
  }
  if (Object.hasOwn(value, "resourceLeases")) {
    if (typeof value.resourceLeases !== "boolean") return undefined;
    settings.resourceLeases = value.resourceLeases;
    sources.resourceLeases = "user";
  }
  const leaderRecycling = normalizeLeaderRecycling(value.leaderRecycling);
  settings.leaderRecycling = leaderRecycling.settings;
  if (Object.hasOwn(value, "leaderRecycling")) sources.leaderRecycling = "user";
  const ledger = normalizeLedgerSettings(value.ledger);
  settings.ledger = ledger.settings;
  if (Object.hasOwn(value, "ledger")) sources.ledger = "user";
  const budget = normalizeBudgetSettings(value.budget);
  settings.budget = budget.settings;
  if (Object.hasOwn(value, "budget")) sources.budget = "user";
  const cacheWarming = normalizeCacheWarmingSettings(value.cacheWarming);
  settings.cacheWarming = cacheWarming.settings;
  if (Object.hasOwn(value, "cacheWarming")) sources.cacheWarming = "user";
  const missionCountdown = normalizeMissionCountdownSettings(value.missionCountdown);
  settings.missionCountdown = missionCountdown.settings;
  if (Object.hasOwn(value, "missionCountdown")) sources.missionCountdown = "user";
  if (Object.hasOwn(value, "reviewPolicy")) {
    if (value.reviewPolicy !== "off" && value.reviewPolicy !== "suggest" && value.reviewPolicy !== "required") {
      return undefined;
    }
    settings.reviewPolicy = value.reviewPolicy;
    sources.reviewPolicy = "user";
  }
  if (Object.hasOwn(value, "profilesDir")) {
    if (
      typeof value.profilesDir !== "string" ||
      value.profilesDir.trim().length === 0 ||
      value.profilesDir.includes("\0")
    ) {
      return undefined;
    }
    settings.profilesDir = value.profilesDir.trim();
    sources.profilesDir = "user";
  }
  if (Object.hasOwn(value, "allowedProfiles")) {
    if (
      !Array.isArray(value.allowedProfiles) ||
      value.allowedProfiles.some((item) => typeof item !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/u.test(item))
    ) {
      return undefined;
    }
    settings.allowedProfiles = [...new Set(value.allowedProfiles)];
    sources.allowedProfiles = "user";
  }
  if (Object.hasOwn(value, "workerPiArgs")) {
    if (!Array.isArray(value.workerPiArgs) || value.workerPiArgs.length > MAX_WORKER_PI_ARGS) {
      return undefined;
    }
    const normalizedArgs: string[] = [];
    for (const item of value.workerPiArgs) {
      if (typeof item !== "string") return undefined;
      const trimmed = item.trim();
      if (
        trimmed.length === 0 ||
        trimmed.length > MAX_WORKER_PI_ARG_LENGTH ||
        trimmed.includes("\0") ||
        trimmed.includes("\n") ||
        trimmed.includes("\r")
      ) {
        return undefined;
      }
      const flagHead = trimmed.includes("=") ? trimmed.slice(0, trimmed.indexOf("=")) : trimmed;
      if (RESERVED_WORKER_PI_FLAGS.has(flagHead)) return undefined;
      normalizedArgs.push(trimmed);
    }
    settings.workerPiArgs = normalizedArgs;
    sources.workerPiArgs = "user";
  }
  const warnings = [
    ...leaderRecycling.warnings,
    ...ledger.warnings,
    ...budget.warnings,
    ...cacheWarming.warnings,
    ...missionCountdown.warnings,
  ];
  return { settings, sources, ...(warnings.length > 0 ? { warnings } : {}) };
}

export async function loadSwarmSettings(
  path = swarmSettingsFilePath(),
  signal?: AbortSignal,
): Promise<SwarmSettingsLoadResult> {
  let text: string;
  try {
    text = await readSettingsDocument(path, signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    if (isNodeError(error) && error.code === "ENOENT") {
      return {
        kind: "missing",
        path,
        document: {},
        settings: defaultSettings(),
        sources: builtInSources(),
      };
    }
    return invalidLoad(path, formatError(error));
  }

  try {
    const document = JSON.parse(text) as unknown;
    const normalized = normalizeSwarmSettingsDocument(document);
    if (!normalized || !isRecord(document)) {
      return invalidLoad(path, "the document is malformed or contains an invalid setting");
    }
    return { kind: "loaded", path, document, ...normalized };
  } catch (error) {
    return invalidLoad(path, formatError(error));
  }
}

export function createInMemorySwarmSettingsRuntime(initial: SwarmSettingsPatch = {}): SwarmSettingsRuntime {
  const canonicalInitial = normalizePatch(initial);
  let state: SwarmSettingsState = {
    settings: { ...defaultSettings(), ...canonicalInitial },
    sources: {
      ...builtInSources(),
      ...Object.fromEntries(Object.keys(canonicalInitial).map((key) => [key, "user"])),
    } as Record<SwarmSettingsField, SwarmSettingsSource>,
    canSave: true,
  };
  return {
    get: () => freezeState(state),
    getPath: () => "",
    reload: async () => freezeState(state),
    update: async (patch) => {
      const canonical = normalizePatch(patch);
      state = {
        settings: { ...state.settings, ...canonical },
        sources: {
          ...state.sources,
          ...(canonical.autoName !== undefined ? { autoName: "user" as const } : {}),
          ...(canonical.autoNameModel !== undefined ? { autoNameModel: "user" as const } : {}),
          ...(canonical.colorPalette !== undefined ? { colorPalette: "user" as const } : {}),
          ...(canonical.confirmSessionLaunch !== undefined ? { confirmSessionLaunch: "user" as const } : {}),
          ...(canonical.externalCommand ? { externalCommand: "user" as const } : {}),
          ...(canonical.pinToLeadWorkspace !== undefined ? { pinToLeadWorkspace: "user" as const } : {}),
          ...(canonical.workerPiArgs !== undefined ? { workerPiArgs: "user" as const } : {}),
          ...(canonical.exposeLeadMcp !== undefined ? { exposeLeadMcp: "user" as const } : {}),
          ...(canonical.leaderActivation !== undefined ? { leaderActivation: "user" as const } : {}),
          ...(canonical.isolation !== undefined ? { isolation: "user" as const } : {}),
          ...(canonical.resourceLeases !== undefined ? { resourceLeases: "user" as const } : {}),
          ...(canonical.leaderRecycling !== undefined ? { leaderRecycling: "user" as const } : {}),
          ...(canonical.ledger !== undefined ? { ledger: "user" as const } : {}),
          ...(canonical.budget !== undefined ? { budget: "user" as const } : {}),
          ...(canonical.cacheWarming !== undefined ? { cacheWarming: "user" as const } : {}),
          ...(canonical.missionCountdown !== undefined ? { missionCountdown: "user" as const } : {}),
          ...(canonical.reviewPolicy !== undefined ? { reviewPolicy: "user" as const } : {}),
          ...(canonical.profilesDir !== undefined ? { profilesDir: "user" as const } : {}),
          ...(canonical.allowedProfiles !== undefined ? { allowedProfiles: "user" as const } : {}),
        },
        canSave: true,
      };
      return freezeState(state);
    },
    flush: async () => undefined,
  };
}

export function createSwarmSettingsRuntime(options: SwarmSettingsRuntimeOptions = {}): SwarmSettingsRuntime {
  let resolvedPath: string | undefined;
  const getPath = () => {
    resolvedPath ??= typeof options.path === "function" ? options.path() : (options.path ?? swarmSettingsFilePath());
    return resolvedPath;
  };
  const operations: SwarmSettingsOperations = {
    writeFile,
    rename,
    ...options.operations,
  };
  let state: SwarmSettingsState = {
    settings: defaultSettings(),
    sources: builtInSources(),
    canSave: true,
  };
  let queue = Promise.resolve();

  const enqueue = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = queue.then(operation, operation);
    queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };

  return {
    get: () => freezeState(state),
    getPath,
    reload(signal) {
      return enqueue(async () => {
        const loaded = await loadSwarmSettings(getPath(), signal);
        if (loaded.kind === "invalid") {
          state = { ...state, issue: loaded.issue, canSave: false };
          return freezeState(state);
        }
        state = { settings: loaded.settings, sources: loaded.sources, warnings: loaded.warnings, canSave: true };
        return freezeState(state);
      });
    },
    update(patch) {
      return enqueue(async () => {
        const canonicalPatch = normalizePatch(patch);
        const latest = await loadSwarmSettings(getPath());
        if (latest.kind === "invalid") {
          state = { ...state, issue: latest.issue, canSave: false };
          throw new Error(`Cannot update malformed or invalid settings: ${latest.issue.message}`);
        }
        const document = { ...latest.document, ...canonicalPatch };
        if (canonicalPatch.leaderRecycling && isRecord(latest.document.leaderRecycling)) {
          document.leaderRecycling = {
            ...latest.document.leaderRecycling,
            ...canonicalPatch.leaderRecycling,
          };
        }
        if (canonicalPatch.ledger && isRecord(latest.document.ledger)) {
          document.ledger = {
            ...latest.document.ledger,
            ...canonicalPatch.ledger,
          };
        }
        if (canonicalPatch.budget && isRecord(latest.document.budget)) {
          document.budget = {
            ...latest.document.budget,
            ...canonicalPatch.budget,
          };
        }
        if (canonicalPatch.cacheWarming && isRecord(latest.document.cacheWarming)) {
          document.cacheWarming = {
            ...latest.document.cacheWarming,
            ...canonicalPatch.cacheWarming,
          };
        }
        if (canonicalPatch.missionCountdown && isRecord(latest.document.missionCountdown)) {
          document.missionCountdown = {
            ...latest.document.missionCountdown,
            ...canonicalPatch.missionCountdown,
          };
        }
        const normalized = normalizeSwarmSettingsDocument(document);
        if (!normalized) throw new Error("Refusing to publish invalid Pi Agent Swarm settings.");
        await publishSettingsDocument(document, getPath(), operations);
        state = { ...normalized, canSave: true };
        return freezeState(state);
      });
    },
    async flush() {
      await queue;
    },
  };
}

function normalizePatch(patch: SwarmSettingsPatch): SwarmSettingsPatch {
  if (!isRecord(patch) || Object.keys(patch).some((key) => !SETTING_FIELD_SET.has(key))) {
    throw new Error("Refusing to update unknown Pi Agent Swarm settings.");
  }
  const normalized = normalizeSwarmSettingsDocument(patch);
  if (!normalized) throw new Error("Refusing to update invalid Pi Agent Swarm settings.");
  const canonical: SwarmSettingsPatch = {};
  for (const field of SETTING_FIELDS) {
    if (Object.hasOwn(patch, field)) assignSetting(canonical, field, normalized.settings[field]);
  }
  return canonical;
}

function assignSetting<K extends SwarmSettingsField>(
  settings: SwarmSettingsPatch,
  field: K,
  value: SwarmSettings[K],
): void {
  settings[field] = value;
}

async function publishSettingsDocument(
  document: Record<string, unknown>,
  path: string,
  operations: SwarmSettingsOperations,
): Promise<void> {
  const contents = `${JSON.stringify(document, null, "\t")}\n`;
  if (Buffer.byteLength(contents, "utf8") > MAX_SWARM_SETTINGS_BYTES) {
    throw new Error(`settings document exceeds ${MAX_SWARM_SETTINGS_BYTES} bytes`);
  }
  await mkdir(dirname(path), { recursive: true });
  const temporaryPath = join(dirname(path), `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    await operations.writeFile(temporaryPath, contents, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    await operations.rename(temporaryPath, path);
  } finally {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
  }
}

async function readSettingsDocument(path: string, signal?: AbortSignal): Promise<string> {
  throwIfAborted(signal);
  const flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);
  const handle = await open(path, flags);
  try {
    throwIfAborted(signal);
    const [descriptorStats, pathStats] = await Promise.all([handle.stat(), lstat(path)]);
    throwIfAborted(signal);
    if (pathStats.isSymbolicLink()) throw new Error("symbolic links are not accepted");
    if (!descriptorStats.isFile() || !pathStats.isFile()) {
      throw new Error("settings path is not a regular file");
    }
    if (descriptorStats.dev !== pathStats.dev || descriptorStats.ino !== pathStats.ino) {
      throw new Error("settings path changed while it was being opened");
    }
    if (descriptorStats.size > MAX_SWARM_SETTINGS_BYTES) {
      throw new Error(`settings file exceeds ${MAX_SWARM_SETTINGS_BYTES} bytes`);
    }
    const buffer = Buffer.alloc(MAX_SWARM_SETTINGS_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const result = await handle.read(buffer, offset, buffer.length - offset, offset);
      throwIfAborted(signal);
      if (result.bytesRead === 0) break;
      offset += result.bytesRead;
    }
    if (offset > MAX_SWARM_SETTINGS_BYTES) {
      throw new Error(`settings file exceeds ${MAX_SWARM_SETTINGS_BYTES} bytes`);
    }
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, offset));
    } catch {
      throw new Error("settings file is not valid UTF-8");
    }
  } finally {
    await handle.close();
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason;
}

function invalidLoad(path: string, reason: string): SwarmSettingsLoadResult {
  return {
    kind: "invalid",
    path,
    settings: defaultSettings(),
    sources: builtInSources(),
    issue: { kind: "invalid", message: `${SWARM_SETTINGS_FILE} ignored (${path}: ${reason})` },
  };
}

function builtInSources(): Record<SwarmSettingsField, SwarmSettingsSource> {
  return {
    autoName: "built-in",
    autoNameModel: "built-in",
    colorPalette: "built-in",
    confirmSessionLaunch: "built-in",
    externalCommand: "built-in",
    pinToLeadWorkspace: "built-in",
    exposeLeadMcp: "built-in",
    leaderActivation: "built-in",
    isolation: "built-in",
    resourceLeases: "built-in",
    leaderRecycling: "built-in",
    ledger: "built-in",
    budget: "built-in",
    cacheWarming: "built-in",
    missionCountdown: "built-in",
    reviewPolicy: "built-in",
    profilesDir: "built-in",
    allowedProfiles: "built-in",
    workerPiArgs: "built-in",
  };
}

function defaultSettings(): SwarmSettings {
  return {
    ...DEFAULT_SWARM_SETTINGS,
    leaderRecycling: { ...DEFAULT_LEADER_RECYCLING_SETTINGS },
    ledger: { ...DEFAULT_LEDGER_SETTINGS },
    budget: {
      maxChildren: DEFAULT_SWARM_BUDGET_SETTINGS.maxChildren,
      standard: { ...DEFAULT_STANDARD_BUDGET },
      heavy: { ...DEFAULT_HEAVY_BUDGET },
    },
    cacheWarming: { ...DEFAULT_CACHE_WARMING_SETTINGS },
    missionCountdown: { ...DEFAULT_MISSION_COUNTDOWN_SETTINGS },
    reviewPolicy: DEFAULT_REVIEW_POLICY,
  };
}

function freezeState(state: SwarmSettingsState): Readonly<SwarmSettingsState> {
  return Object.freeze({
    ...state,
    settings: Object.freeze({
      ...state.settings,
      leaderRecycling: Object.freeze({ ...state.settings.leaderRecycling }),
      ledger: Object.freeze({ ...state.settings.ledger }),
      budget: Object.freeze({
        maxChildren: state.settings.budget.maxChildren,
        standard: Object.freeze({ ...state.settings.budget.standard }),
        heavy: Object.freeze({ ...state.settings.budget.heavy }),
      }),
      cacheWarming: Object.freeze({ ...state.settings.cacheWarming }),
      missionCountdown: Object.freeze({ ...state.settings.missionCountdown }),
      ...(state.settings.allowedProfiles
        ? { allowedProfiles: Object.freeze([...state.settings.allowedProfiles]) }
        : {}),
      ...(state.settings.workerPiArgs ? { workerPiArgs: Object.freeze([...state.settings.workerPiArgs]) } : {}),
    }),
    sources: Object.freeze({ ...state.sources }),
    ...(state.warnings ? { warnings: Object.freeze([...state.warnings]) } : {}),
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
