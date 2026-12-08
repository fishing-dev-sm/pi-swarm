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
import { errorMessage, isMissingError, isRecord } from "./internal-utils.js";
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
  | (NormalizedSwarmSettings & { kind: "missing" | "loaded"; path: string; document: Record<string, unknown> })
  | (NormalizedSwarmSettings & { kind: "invalid"; path: string; issue: SwarmSettingsIssue });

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
const RESERVED_WORKER_PI_FLAGS = new Set(
  "-- --name -n --mode --print -p --no-session --session --session-id --continue -c --resume -r --fork --help -h --version -v".split(
    " ",
  ),
);
const PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const MAX_WORKER_PI_ARGS = 32;
const MAX_WORKER_PI_ARG_LENGTH = 256;
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
const BUDGET_INT_FIELDS = ["maxIterations", "maxDurationMs", "maxTokens", "maxRepeatedFailures"] as const;
const BOOLEAN_FIELDS = [
  "autoName",
  "confirmSessionLaunch",
  "pinToLeadWorkspace",
  "exposeLeadMcp",
  "resourceLeases",
] as const;
const ENUM_VALIDATORS = {
  colorPalette: ["muted", "bright"],
  leaderActivation: ["auto", "confirm", "manual"],
  isolation: ["none", "worktree"],
  reviewPolicy: ["off", "suggest", "required"],
} as const;

export function swarmSettingsFilePath(): string {
  return join(getAgentDir(), SWARM_SETTINGS_FILE);
}

function isIntInRange(candidate: unknown, min: number, max: number): candidate is number {
  return typeof candidate === "number" && Number.isInteger(candidate) && candidate >= min && candidate <= max;
}

function readBool(src: Record<string, unknown>, field: string, prefix: string, fallback: boolean, warnings: string[]) {
  const v = src[field];
  if (v === undefined) return fallback;
  if (typeof v === "boolean") return v;
  warnings.push(`${prefix}.${field} must be a boolean; using ${String(fallback)}.`);
  return fallback;
}

function readInt(
  src: Record<string, unknown>,
  field: string,
  prefix: string,
  fallback: number,
  min: number,
  max: number,
  warnings: string[],
): number {
  const v = src[field];
  if (v === undefined) return fallback;
  if (isIntInRange(v, min, max)) return v;
  const msg =
    max === Number.MAX_SAFE_INTEGER ? "must be a positive integer" : `must be an integer from ${min} to ${max}`;
  warnings.push(`${prefix}.${field} ${msg}; using ${String(fallback)}.`);
  return fallback;
}

function normalizeSection<T>(
  value: unknown,
  label: string,
  cloneDefault: () => T,
  parse: (record: Record<string, unknown>, warnings: string[]) => T,
  fallbackDesc = label,
): { settings: T; warnings: string[] } {
  if (value === undefined) return { settings: cloneDefault(), warnings: [] };
  if (!isRecord(value)) {
    return { settings: cloneDefault(), warnings: [`${label} must be an object; using all ${fallbackDesc} defaults.`] };
  }
  const warnings: string[] = [];
  return { settings: parse(value, warnings), warnings };
}

function normalizeLeaderRecycling(value: unknown) {
  const d = DEFAULT_LEADER_RECYCLING_SETTINGS;
  return normalizeSection(
    value,
    "leaderRecycling",
    () => ({ ...d }),
    (rec, warnings) => {
      const enabled = readBool(rec, "enabled", "leaderRecycling", d.enabled, warnings);
      let mode: "ask" | "auto" = d.mode;
      if (rec.mode !== undefined) {
        if (rec.mode === "ask" || rec.mode === "auto") mode = rec.mode;
        else warnings.push(`leaderRecycling.mode must be "ask" or "auto"; using ${mode}.`);
      }
      let softContextPercent = readInt(
        rec,
        "softContextPercent",
        "leaderRecycling",
        d.softContextPercent,
        1,
        100,
        warnings,
      );
      let softContextTokens = readInt(
        rec,
        "softContextTokens",
        "leaderRecycling",
        d.softContextTokens,
        1,
        10_000_000,
        warnings,
      );
      const highWaterPercent = readInt(
        rec,
        "highWaterPercent",
        "leaderRecycling",
        d.highWaterPercent,
        1,
        100,
        warnings,
      );
      let highWaterTokens: number | undefined;
      if (rec.highWaterTokens !== undefined) {
        if (isIntInRange(rec.highWaterTokens, 1, 10_000_000)) highWaterTokens = rec.highWaterTokens;
        else
          warnings.push(
            "leaderRecycling.highWaterTokens must be an integer from 1 to 10000000; ignoring invalid value.",
          );
      }
      let maxReplacements: number | null = d.maxReplacements;
      if (rec.maxReplacements !== undefined) {
        if (rec.maxReplacements === null || isIntInRange(rec.maxReplacements, 0, 10)) {
          maxReplacements = rec.maxReplacements;
        } else {
          warnings.push(
            `leaderRecycling.maxReplacements must be an integer from 0 to 10 or null; using ${String(maxReplacements)}.`,
          );
        }
      }
      if (softContextPercent > highWaterPercent) {
        warnings.push(
          `leaderRecycling.softContextPercent (${softContextPercent}) must be <= highWaterPercent (${highWaterPercent}); clamping to ${highWaterPercent}.`,
        );
        softContextPercent = highWaterPercent;
      }
      if (highWaterTokens !== undefined && softContextTokens > highWaterTokens) {
        warnings.push(
          `leaderRecycling.softContextTokens (${softContextTokens}) must be <= highWaterTokens (${highWaterTokens}); clamping to ${highWaterTokens}.`,
        );
        softContextTokens = highWaterTokens;
      }
      return {
        enabled,
        mode,
        softContextPercent,
        softContextTokens,
        highWaterPercent,
        ...(highWaterTokens !== undefined ? { highWaterTokens } : {}),
        maxReplacements,
      };
    },
    "leader recycling",
  );
}

function normalizeCacheWarmingSettings(value: unknown) {
  const d = DEFAULT_CACHE_WARMING_SETTINGS;
  return normalizeSection(
    value,
    "cacheWarming",
    () => ({ ...d }),
    (rec, warnings) => ({
      enabled: readBool(rec, "enabled", "cacheWarming", d.enabled, warnings),
      maxWaitDurationMs: readInt(
        rec,
        "maxWaitDurationMs",
        "cacheWarming",
        d.maxWaitDurationMs,
        60_000,
        3_600_000,
        warnings,
      ),
      maxRefreshesPerWait: readInt(rec, "maxRefreshesPerWait", "cacheWarming", d.maxRefreshesPerWait, 1, 30, warnings),
    }),
  );
}

function normalizeMissionCountdownSettings(value: unknown) {
  const d = DEFAULT_MISSION_COUNTDOWN_SETTINGS;
  return normalizeSection(
    value,
    "missionCountdown",
    () => ({ ...d }),
    (rec, warnings) => {
      const enabled = readBool(rec, "enabled", "missionCountdown", d.enabled, warnings);
      const requireBeforeSpawn = readBool(
        rec,
        "requireBeforeSpawn",
        "missionCountdown",
        d.requireBeforeSpawn,
        warnings,
      );
      let minMinutes = d.minMinutes;
      if (rec.minMinutes !== undefined) {
        if (
          typeof rec.minMinutes === "number" &&
          Number.isFinite(rec.minMinutes) &&
          rec.minMinutes > 0 &&
          rec.minMinutes <= 60
        ) {
          minMinutes = rec.minMinutes;
        } else {
          warnings.push(`missionCountdown.minMinutes must be a positive number <= 60; using ${String(minMinutes)}.`);
        }
      }
      let maxMinutes = d.maxMinutes;
      if (rec.maxMinutes !== undefined) {
        if (
          typeof rec.maxMinutes === "number" &&
          Number.isFinite(rec.maxMinutes) &&
          rec.maxMinutes >= minMinutes &&
          rec.maxMinutes <= 480
        ) {
          maxMinutes = rec.maxMinutes;
        } else {
          warnings.push(
            `missionCountdown.maxMinutes must be a number from ${String(minMinutes)} to 480; using ${String(maxMinutes)}.`,
          );
        }
      }
      if (maxMinutes < minMinutes) maxMinutes = minMinutes;
      const wrapUpGraceMs = readInt(
        rec,
        "wrapUpGraceMs",
        "missionCountdown",
        d.wrapUpGraceMs,
        100,
        3_600_000,
        warnings,
      );
      return { enabled, requireBeforeSpawn, minMinutes, maxMinutes, wrapUpGraceMs };
    },
  );
}

function normalizeLedgerSettings(value: unknown) {
  const d = DEFAULT_LEDGER_SETTINGS;
  return normalizeSection(
    value,
    "ledger",
    () => ({ ...d }),
    (rec, warnings) => ({
      enabled: readBool(rec, "enabled", "ledger", d.enabled, warnings),
      retentionDays: readInt(rec, "retentionDays", "ledger", d.retentionDays, 1, 3650, warnings),
    }),
  );
}

function normalizeBudgetTier(value: unknown, fallback: Readonly<BudgetTierLimits>, prefix: string) {
  if (value === undefined) return { limits: { ...fallback }, warnings: [] as string[] };
  if (!isRecord(value)) return { limits: { ...fallback }, warnings: [`${prefix} must be an object; using defaults.`] };
  const warnings: string[] = [];
  const limits: BudgetTierLimits = { ...fallback };
  for (const field of BUDGET_INT_FIELDS) {
    limits[field] = readInt(value, field, prefix, fallback[field], 1, Number.MAX_SAFE_INTEGER, warnings);
  }
  if (value.maxCostUsd !== undefined) {
    if (typeof value.maxCostUsd === "number" && Number.isFinite(value.maxCostUsd) && value.maxCostUsd > 0) {
      limits.maxCostUsd = value.maxCostUsd;
    } else {
      warnings.push(`${prefix}.maxCostUsd must be a positive number; using ${String(fallback.maxCostUsd)}.`);
    }
  }
  return { limits, warnings };
}

function normalizeBudgetSettings(value: unknown) {
  return normalizeSection(
    value,
    "budget",
    () => ({
      maxChildren: DEFAULT_SWARM_BUDGET_SETTINGS.maxChildren,
      standard: { ...DEFAULT_STANDARD_BUDGET },
      heavy: { ...DEFAULT_HEAVY_BUDGET },
    }),
    (rec, warnings) => {
      const maxChildren = readInt(
        rec,
        "maxChildren",
        "budget",
        DEFAULT_SWARM_BUDGET_SETTINGS.maxChildren,
        1,
        16,
        warnings,
      );
      const standard = normalizeBudgetTier(rec.standard, DEFAULT_STANDARD_BUDGET, "budget.standard");
      const heavy = normalizeBudgetTier(rec.heavy, DEFAULT_HEAVY_BUDGET, "budget.heavy");
      warnings.push(...standard.warnings, ...heavy.warnings);
      return { maxChildren, standard: standard.limits, heavy: heavy.limits };
    },
  );
}

export function normalizeSwarmSettingsDocument(value: unknown): NormalizedSwarmSettings | undefined {
  if (!isRecord(value)) return undefined;
  const settings: SwarmSettings = { ...DEFAULT_SWARM_SETTINGS };
  const sources = builtInSources();

  for (const field of BOOLEAN_FIELDS) {
    if (Object.hasOwn(value, field)) {
      if (typeof value[field] !== "boolean") return undefined;
      settings[field] = value[field];
      sources[field] = "user";
    }
  }
  for (const field of ["colorPalette", "leaderActivation", "isolation", "reviewPolicy"] as const) {
    if (Object.hasOwn(value, field)) {
      const allowed: readonly string[] = ENUM_VALIDATORS[field];
      if (typeof value[field] !== "string" || !allowed.includes(value[field])) return undefined;
      assignSetting(settings, field, value[field] as SwarmSettings[typeof field]);
      sources[field] = "user";
    }
  }
  if (Object.hasOwn(value, "autoNameModel")) {
    if (typeof value.autoNameModel !== "string" || !isAutoNameModel(value.autoNameModel.trim())) return undefined;
    settings.autoNameModel = value.autoNameModel.trim();
    sources.autoNameModel = "user";
  }
  if (Object.hasOwn(value, "externalCommand")) {
    if (typeof value.externalCommand !== "string" || value.externalCommand.trim().length === 0) return undefined;
    settings.externalCommand = value.externalCommand.trim();
    sources.externalCommand = "user";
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
      value.allowedProfiles.some((item) => typeof item !== "string" || !PROFILE_ID_RE.test(item))
    ) {
      return undefined;
    }
    settings.allowedProfiles = [...new Set(value.allowedProfiles)];
    sources.allowedProfiles = "user";
  }
  if (Object.hasOwn(value, "workerPiArgs")) {
    if (!Array.isArray(value.workerPiArgs) || value.workerPiArgs.length > MAX_WORKER_PI_ARGS) return undefined;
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
      const eq = trimmed.indexOf("=");
      if (RESERVED_WORKER_PI_FLAGS.has(eq >= 0 ? trimmed.slice(0, eq) : trimmed)) return undefined;
      normalizedArgs.push(trimmed);
    }
    settings.workerPiArgs = normalizedArgs;
    sources.workerPiArgs = "user";
  }

  const leaderRecycling = normalizeLeaderRecycling(value.leaderRecycling);
  const ledger = normalizeLedgerSettings(value.ledger);
  const budget = normalizeBudgetSettings(value.budget);
  const cacheWarming = normalizeCacheWarmingSettings(value.cacheWarming);
  const missionCountdown = normalizeMissionCountdownSettings(value.missionCountdown);
  settings.leaderRecycling = leaderRecycling.settings;
  settings.ledger = ledger.settings;
  settings.budget = budget.settings;
  settings.cacheWarming = cacheWarming.settings;
  settings.missionCountdown = missionCountdown.settings;
  for (const key of ["leaderRecycling", "ledger", "budget", "cacheWarming", "missionCountdown"] as const) {
    if (Object.hasOwn(value, key)) sources[key] = "user";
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
    if (isMissingError(error)) {
      return { kind: "missing", path, document: {}, settings: defaultSettings(), sources: builtInSources() };
    }
    return invalidLoad(path, errorMessage(error));
  }
  try {
    const document = JSON.parse(text) as unknown;
    const normalized = normalizeSwarmSettingsDocument(document);
    if (!normalized || !isRecord(document)) {
      return invalidLoad(path, "the document is malformed or contains an invalid setting");
    }
    return { kind: "loaded", path, document, ...normalized };
  } catch (error) {
    return invalidLoad(path, errorMessage(error));
  }
}

export function createInMemorySwarmSettingsRuntime(initial: SwarmSettingsPatch = {}): SwarmSettingsRuntime {
  const canonicalInitial = normalizePatch(initial);
  let state: SwarmSettingsState = {
    settings: { ...defaultSettings(), ...canonicalInitial },
    sources: markUserSources(builtInSources(), canonicalInitial),
    canSave: true,
  };
  let frozenSnapshot = freezeState(state);
  return {
    get: () => frozenSnapshot,
    getPath: () => "",
    reload: async () => frozenSnapshot,
    update: async (patch) => {
      const canonical = normalizePatch(patch);
      state = {
        settings: { ...state.settings, ...canonical },
        sources: markUserSources(state.sources, canonical),
        canSave: true,
      };
      frozenSnapshot = freezeState(state);
      return frozenSnapshot;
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
  const operations: SwarmSettingsOperations = { writeFile, rename, ...options.operations };
  let state: SwarmSettingsState = { settings: defaultSettings(), sources: builtInSources(), canSave: true };
  let frozenSnapshot = freezeState(state);
  let queue = Promise.resolve();

  const setState = (next: SwarmSettingsState): Readonly<SwarmSettingsState> => {
    state = next;
    frozenSnapshot = freezeState(next);
    return frozenSnapshot;
  };
  const enqueue = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = queue.then(operation, operation);
    queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };

  return {
    get: () => frozenSnapshot,
    getPath,
    reload(signal) {
      return enqueue(async () => {
        const loaded = await loadSwarmSettings(getPath(), signal);
        if (loaded.kind === "invalid") return setState({ ...state, issue: loaded.issue, canSave: false });
        return setState({
          settings: loaded.settings,
          sources: loaded.sources,
          warnings: loaded.warnings,
          canSave: true,
        });
      });
    },
    update(patch) {
      return enqueue(async () => {
        const canonicalPatch = normalizePatch(patch);
        const latest = await loadSwarmSettings(getPath());
        if (latest.kind === "invalid") {
          setState({ ...state, issue: latest.issue, canSave: false });
          throw new Error(`Cannot update malformed or invalid settings: ${latest.issue.message}`);
        }
        const document: Record<string, unknown> = { ...latest.document, ...canonicalPatch };
        for (const section of [
          { key: "leaderRecycling", nested: undefined },
          { key: "ledger", nested: undefined },
          { key: "budget", nested: ["standard", "heavy"] as const },
          { key: "cacheWarming", nested: undefined },
          { key: "missionCountdown", nested: undefined },
        ] as const) {
          const patchSection = canonicalPatch[section.key];
          const existingSection = latest.document[section.key];
          if (patchSection && isRecord(existingSection)) {
            document[section.key] = mergeSectionRecord(
              existingSection,
              patchSection as unknown as Record<string, unknown>,
              section.nested,
            );
          }
        }
        const normalized = normalizeSwarmSettingsDocument(document);
        if (!normalized) throw new Error("Refusing to publish invalid Pi Agent Swarm settings.");
        await publishSettingsDocument(document, getPath(), operations);
        return setState({ ...normalized, canSave: true });
      });
    },
    async flush() {
      await queue;
    },
  };
}

function mergeSectionRecord(
  existing: Record<string, unknown>,
  incoming: Record<string, unknown>,
  nestedKeys?: readonly string[],
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...existing, ...incoming };
  if (nestedKeys) {
    for (const key of nestedKeys) {
      if (isRecord(existing[key]) && isRecord(incoming[key])) {
        merged[key] = { ...existing[key], ...incoming[key] };
      }
    }
  }
  return merged;
}

function markUserSources(
  base: Partial<Record<SwarmSettingsField, SwarmSettingsSource>>,
  patch: SwarmSettingsPatch,
): Partial<Record<SwarmSettingsField, SwarmSettingsSource>> {
  const next: Partial<Record<SwarmSettingsField, SwarmSettingsSource>> = { ...base };
  for (const field of SETTING_FIELDS) {
    if (patch[field] !== undefined) next[field] = "user";
  }
  return next;
}

function normalizePatch(patch: SwarmSettingsPatch): SwarmSettingsPatch {
  if (!isRecord(patch) || Object.keys(patch).some((key) => !SETTING_FIELD_SET.has(key))) {
    throw new Error("Refusing to update unknown Pi Agent Swarm settings.");
  }
  const normalized = normalizeSwarmSettingsDocument(patch);
  if (!normalized || (normalized.warnings && normalized.warnings.length > 0)) {
    const reason = normalized?.warnings?.length ? `: ${normalized.warnings.join(" ")}` : ".";
    throw new Error(`Refusing to update invalid Pi Agent Swarm settings${reason}`);
  }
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
    await operations.writeFile(temporaryPath, contents, { encoding: "utf8", flag: "wx", mode: 0o600 });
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
    if (!descriptorStats.isFile() || !pathStats.isFile()) throw new Error("settings path is not a regular file");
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
    if (offset > MAX_SWARM_SETTINGS_BYTES) throw new Error(`settings file exceeds ${MAX_SWARM_SETTINGS_BYTES} bytes`);
    try {
      return UTF8_DECODER.decode(buffer.subarray(0, offset));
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
  const sources = {} as Record<SwarmSettingsField, SwarmSettingsSource>;
  for (const field of SETTING_FIELDS) sources[field] = "built-in";
  return sources;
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
