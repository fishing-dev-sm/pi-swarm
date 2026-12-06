import type { CacheWarmingSettings } from "./settings.js";

export interface CacheWarmingModelLike {
  provider?: string;
  id?: string;
  baseUrl?: string;
  promptCache?: {
    short?: number;
    long?: number;
  };
}

export interface CacheWarmingDecisionInput {
  /** Pi's own default decision ("warm" | "stop"). */
  defaultAction: "warm" | "stop";
  /** Current native model attached to the Pi session. */
  model: CacheWarmingModelLike | undefined;
  /** Whether this session is the swarm lead. */
  isLead: boolean;
  /** Whether an external direct runtime (e.g. /agy on) currently owns the leader loop. */
  externalDirectActive: boolean;
  /** Count of active in-flight workers / pending kickoff replies the lead is waiting on. */
  inFlightWorkerCount: number;
  /** User/built-in cache warming settings. */
  settings: CacheWarmingSettings;
  /** Current epoch timestamp in ms. */
  now: number;
}

export type CacheModelTier = "local_infinite" | "deepseek_long" | "cloud_short" | "unknown";

/**
 * Classifies a native model's prompt-cache retention profile.
 * Matches Pi core & famous-anime-cache-countdown semantics:
 * - Loopback / RFC1918 private hosts have process-memory KV cache (no time TTL -> never warm).
 * - DeepSeek cloud cache survives 12h+ -> no short-window keepalive needed.
 * - Models declaring `promptCache.short <= 600` or known short-window cloud providers -> warmable.
 */
export function classifyModelCacheTier(model: CacheWarmingModelLike | undefined | null): CacheModelTier {
  if (!model) return "unknown";
  if (isLocalHostedModel(model)) return "local_infinite";
  if (isDeepSeekModel(model)) return "deepseek_long";
  const shortSec = model.promptCache?.short;
  if (typeof shortSec === "number" && shortSec > 0) {
    return shortSec <= 3600 ? "cloud_short" : "deepseek_long";
  }
  const provider = (model.provider ?? "").toLowerCase();
  const id = (model.id ?? "").toLowerCase();
  if (
    provider.includes("anthropic") ||
    provider.includes("kimi") ||
    provider.includes("moonshot") ||
    id.includes("claude") ||
    id.startsWith("k3") ||
    id.includes("kimi")
  ) {
    return "cloud_short";
  }
  return "unknown";
}

export function isDeepSeekModel(model: CacheWarmingModelLike | undefined | null): boolean {
  const provider = (model?.provider ?? "").toLowerCase();
  const id = (model?.id ?? "").toLowerCase();
  return provider === "deepseek" || provider.includes("deepseek") || id.startsWith("deepseek");
}

export function isLocalHostedModel(model: CacheWarmingModelLike | undefined | null): boolean {
  if (!model?.baseUrl) return false;
  let host: string;
  try {
    host = new URL(model.baseUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1" || host === "[::1]" || host === "0.0.0.0") {
    return true;
  }
  const ipv4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/u.exec(host);
  if (!ipv4) return false;
  const a = Number(ipv4[1]);
  const b = Number(ipv4[2]);
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

export interface CacheWarmingEvaluation {
  action: "warm" | "stop";
  tier: CacheModelTier;
  reason: string;
}

/**
 * Stateful bounded policy for Pi's `cache_warming_decision` hook.
 * Extends native Leader prompt-cache lifetime while waiting on active workers,
 * while strictly skipping local/DeepSeek/external-direct sessions and enforcing
 * hard wait-duration and refresh-count caps.
 */
export class SwarmCacheWarmingPolicy {
  private waitStartedAt: number | undefined;
  private refreshesInWait = 0;

  /** Reset wait window counters when a real native turn starts or session resets. */
  resetWaitWindow(): void {
    this.waitStartedAt = undefined;
    this.refreshesInWait = 0;
  }

  evaluate(input: CacheWarmingDecisionInput): CacheWarmingEvaluation {
    const tier = classifyModelCacheTier(input.model);

    if (input.externalDirectActive) {
      this.resetWaitWindow();
      return { action: "stop", tier, reason: "external_direct_runtime_active" };
    }

    if (tier === "local_infinite") {
      this.resetWaitWindow();
      return { action: "stop", tier, reason: "local_model_infinite_kv" };
    }

    if (tier === "deepseek_long") {
      this.resetWaitWindow();
      return { action: "stop", tier, reason: "deepseek_long_retention" };
    }

    if (!input.settings.enabled) {
      return { action: input.defaultAction, tier, reason: "swarm_cache_warming_disabled" };
    }

    if (!input.isLead || input.inFlightWorkerCount <= 0) {
      this.resetWaitWindow();
      return { action: input.defaultAction, tier, reason: "no_inflight_workers" };
    }

    this.waitStartedAt ??= input.now;
    const elapsedMs = Math.max(0, input.now - this.waitStartedAt);
    if (elapsedMs >= input.settings.maxWaitDurationMs) {
      return { action: "stop", tier, reason: "wait_duration_cap_reached" };
    }
    if (this.refreshesInWait >= input.settings.maxRefreshesPerWait) {
      return { action: "stop", tier, reason: "refresh_count_cap_reached" };
    }

    this.refreshesInWait += 1;
    return { action: "warm", tier, reason: "lead_waiting_for_active_workers" };
  }
}
