import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SwarmEngineKind } from "./ledger.js";

export type ParsedModelRef =
  | {
      engine: "pi";
      provider: string;
      modelId: string;
      canonical: string;
    }
  | {
      engine: "agy";
      runtimeId: "agy";
      modelId: string;
      canonical: string;
    };

export interface ExternalRuntimeModelEntry {
  modelId: string;
  label?: string;
  contextWindow?: number;
  costHint?: string;
  sawQuota?: boolean;
  quotaSeenAt?: number;
}

export interface ExternalRuntimeSnapshot {
  runtimeId: string;
  available: boolean;
  models: ExternalRuntimeModelEntry[];
  updatedAt: number;
}

export type ModelUnavailableReason = "quota_exhausted" | "auth_error";

export interface ModelUnavailableRecord {
  reason: ModelUnavailableReason;
  at: number;
}

export interface ModelTransientWarningRecord {
  reason: "rate_limited" | "provider_error";
  at: number;
}

export interface ModelAvailabilityState {
  unavailableByModel?: ReadonlyMap<string, ModelUnavailableRecord>;
  unavailableByProvider?: ReadonlyMap<string, ModelUnavailableRecord>;
  transientWarningByModel?: ReadonlyMap<string, ModelTransientWarningRecord>;
}

export interface ModelCatalogEntry {
  modelRef: string;
  engine: SwarmEngineKind;
  provider?: string;
  modelId: string;
  contextWindow?: number;
  localFree?: boolean;
  sawQuota?: boolean;
  sawAuthError?: boolean;
  unavailableReason?: ModelUnavailableReason;
  transientWarning?: "rate_limited" | "provider_error";
}

export interface ModelCatalogSnapshot {
  entries: ModelCatalogEntry[];
  runtimes: Array<{ runtimeId: string; available: boolean; modelCount: number }>;
}

const AGY_MODEL_ID_RE = /^[A-Za-z0-9._:-]{1,160}$/u;

export function parseModelRef(raw: string): ParsedModelRef {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\0") || /\s/u.test(trimmed)) {
    throw new Error(`Invalid model reference "${raw}": whitespace and NUL bytes are not allowed`);
  }
  if (trimmed.startsWith("agy:")) {
    const modelId = trimmed.slice("agy:".length);
    if (!modelId || !AGY_MODEL_ID_RE.test(modelId)) {
      throw new Error(`Invalid agy model reference "${raw}": expected agy:<modelId>`);
    }
    return {
      engine: "agy",
      runtimeId: "agy",
      modelId,
      canonical: `agy:${modelId}`,
    };
  }
  const withoutPrefix = trimmed.startsWith("pi:") ? trimmed.slice("pi:".length) : trimmed;
  const slash = withoutPrefix.indexOf("/");
  if (slash <= 0 || slash === withoutPrefix.length - 1) {
    throw new Error(
      "session_spawn model must be in provider/id (or pi:provider/id) or agy:<modelId> form (e.g. deepseek/deepseek-v4-pro, agy:gemini-4-neon-high)",
    );
  }
  const provider = withoutPrefix.slice(0, slash);
  const modelId = withoutPrefix.slice(slash + 1);
  return {
    engine: "pi",
    provider,
    modelId,
    canonical: `pi:${provider}/${modelId}`,
  };
}

export function buildModelCatalog(
  ctx: Pick<ExtensionContext, "modelRegistry">,
  externalSnapshots: ReadonlyMap<string, ExternalRuntimeSnapshot> = new Map(),
  quotaByModel: ReadonlyMap<string, number> = new Map(),
  availability?: ModelAvailabilityState,
): ModelCatalogSnapshot {
  const entries: ModelCatalogEntry[] = [];
  const registryModels = listRegistryModels(ctx.modelRegistry);
  for (const model of registryModels) {
    const ref = `pi:${model.provider}/${model.id}`;
    const isLocal = isLikelyLocalProvider(model.provider);
    const providerState = availability?.unavailableByProvider?.get(model.provider);
    const modelState = availability?.unavailableByModel?.get(ref);
    const sawAuthError = providerState?.reason === "auth_error" || modelState?.reason === "auth_error";
    const sawQuota =
      quotaByModel.has(ref) || providerState?.reason === "quota_exhausted" || modelState?.reason === "quota_exhausted";
    const unavailableReason: ModelUnavailableReason | undefined = sawAuthError
      ? "auth_error"
      : sawQuota
        ? "quota_exhausted"
        : undefined;
    const transientWarning = !unavailableReason ? availability?.transientWarningByModel?.get(ref)?.reason : undefined;
    entries.push({
      modelRef: ref,
      engine: "pi",
      provider: model.provider,
      modelId: model.id,
      ...(typeof model.contextWindow === "number" ? { contextWindow: model.contextWindow } : {}),
      ...(isLocal ? { localFree: true } : {}),
      ...(sawQuota ? { sawQuota: true } : {}),
      ...(sawAuthError ? { sawAuthError: true } : {}),
      ...(unavailableReason ? { unavailableReason } : {}),
      ...(transientWarning ? { transientWarning } : {}),
    });
  }

  const runtimes: Array<{ runtimeId: string; available: boolean; modelCount: number }> = [
    { runtimeId: "pi", available: true, modelCount: entries.length },
  ];

  for (const snapshot of externalSnapshots.values()) {
    runtimes.push({
      runtimeId: snapshot.runtimeId,
      available: snapshot.available,
      modelCount: snapshot.models.length,
    });
    if (!snapshot.available || snapshot.runtimeId !== "agy") continue;
    for (const model of snapshot.models) {
      const ref = `agy:${model.modelId}`;
      // Aggregate external runtimes (agy) are scoped strictly per modelRef so one vendor's
      // quota/auth failure never poisons unrelated model families sharing the agy bridge.
      const modelState = availability?.unavailableByModel?.get(ref);
      const sawAuthError = modelState?.reason === "auth_error";
      const sawQuota = Boolean(model.sawQuota) || quotaByModel.has(ref) || modelState?.reason === "quota_exhausted";
      const unavailableReason: ModelUnavailableReason | undefined = sawAuthError
        ? "auth_error"
        : sawQuota
          ? "quota_exhausted"
          : undefined;
      const transientWarning = !unavailableReason ? availability?.transientWarningByModel?.get(ref)?.reason : undefined;
      entries.push({
        modelRef: ref,
        engine: "agy",
        modelId: model.modelId,
        ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
        ...(sawQuota ? { sawQuota: true } : {}),
        ...(sawAuthError ? { sawAuthError: true } : {}),
        ...(unavailableReason ? { unavailableReason } : {}),
        ...(transientWarning ? { transientWarning } : {}),
      });
    }
  }

  return { entries, runtimes };
}

export function validateAndResolveModelRef(
  rawModel: string | undefined,
  ctx: Pick<ExtensionContext, "model" | "modelRegistry">,
  externalSnapshots: ReadonlyMap<string, ExternalRuntimeSnapshot> = new Map(),
): ParsedModelRef | undefined {
  if (!rawModel) {
    if (!ctx.model) return undefined;
    return {
      engine: "pi",
      provider: ctx.model.provider,
      modelId: ctx.model.id,
      canonical: `pi:${ctx.model.provider}/${ctx.model.id}`,
    };
  }
  const parsed = parseModelRef(rawModel);
  if (parsed.engine === "pi") {
    if (!ctx.modelRegistry.find(parsed.provider, parsed.modelId)) {
      const available = listRegistryModels(ctx.modelRegistry)
        .slice(0, 12)
        .map((m) => `pi:${m.provider}/${m.id}`)
        .join(", ");
      throw new Error(
        `session_spawn model "${rawModel}" is unavailable.${available ? ` Available Pi models include: ${available}` : ""}`,
      );
    }
    return parsed;
  }

  const agySnapshot = externalSnapshots.get("agy");
  if (!agySnapshot?.available) {
    throw new Error(
      `session_spawn model "${rawModel}" requires an active "agy" external runtime (pi-agy-acp), which is currently unavailable.`,
    );
  }
  if (agySnapshot.models.length > 0 && !agySnapshot.models.some((m) => m.modelId === parsed.modelId)) {
    const available = agySnapshot.models.map((m) => `agy:${m.modelId}`).join(", ");
    throw new Error(`session_spawn model "${rawModel}" is unavailable in agy runtime. Available: ${available}`);
  }
  return parsed;
}

export function formatModelCatalogSummary(catalog: ModelCatalogSnapshot, maxEntries = 48): string {
  const lines: string[] = [];
  for (const entry of catalog.entries.slice(0, maxEntries)) {
    const tags: string[] = [];
    if (entry.contextWindow) tags.push(`ctx=${entry.contextWindow}`);
    if (entry.localFree) tags.push("local/free");
    if (entry.sawAuthError || entry.unavailableReason === "auth_error") tags.push("authError");
    if (entry.sawQuota || entry.unavailableReason === "quota_exhausted") tags.push("sawQuota");
    if (entry.transientWarning && !entry.unavailableReason) tags.push(`recent:${entry.transientWarning}`);
    const suffix = tags.length > 0 ? ` (${tags.join(", ")})` : "";
    lines.push(`- ${entry.modelRef}${suffix}`);
  }
  if (catalog.entries.length > maxEntries) {
    lines.push(`... (${catalog.entries.length - maxEntries} more models omitted)`);
  }
  return lines.join("\n");
}

function listRegistryModels(
  registry: Pick<ExtensionContext["modelRegistry"], "find"> & {
    getAll?: () => Array<{ provider: string; id: string; contextWindow?: number }>;
    getAvailable?: () => Array<{ provider: string; id: string; contextWindow?: number }>;
  },
): Array<{ provider: string; id: string; contextWindow?: number }> {
  try {
    if (typeof registry.getAvailable === "function") {
      const available = registry.getAvailable();
      if (Array.isArray(available) && available.length > 0) return available;
    }
    if (typeof registry.getAll === "function") {
      const all = registry.getAll();
      if (Array.isArray(all)) return all;
    }
  } catch {
    // Ignore registry enumeration errors in minimal test doubles.
  }
  return [];
}

function isLikelyLocalProvider(provider: string): boolean {
  const lower = provider.toLowerCase();
  return lower.includes("local") || lower.includes("ollama") || lower.includes("llama");
}
