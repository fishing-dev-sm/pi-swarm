import { type Dirent, existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { errorMessage, isMissingError, isRecord } from "./internal-utils.js";

export type WorkerRole = "implementer" | "researcher" | "reviewer";
export type SwarmRole = "solo" | "lead" | WorkerRole;
export type ProfileBudgetTier = "standard" | "heavy";
export type ProfileOrchestrationMode = "standard" | "macro-opaque";

export const WORKER_ROLES = ["implementer", "researcher", "reviewer"] as const;
export const READONLY_EXCLUDED_TOOLS = ["edit", "write", "bash"] as const;
export const READONLY_VERIFIER_EXCLUDED_TOOLS = ["edit", "write"] as const;

export function isWorkerRole(role: SwarmRole): role is WorkerRole {
  return role === "implementer" || role === "researcher" || role === "reviewer";
}

const ALLOWED_TOP_LEVEL_KEYS = new Set(
  "schemaVersion id summary budgetTier orchestration detect noDefaultSkills mcpProfiles extraExtensions skills appendSystemPrompt defaultModel reviewerProfile readonlyOverlay resources cliEnvVariants cliRequirements".split(
    " ",
  ),
);

const FORBIDDEN_CWD_KEYS = new Set(["cwd", "defaultCwd", "workingDirectory", "workdir"]);
const PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const MCP_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const MAX_CATALOG_CACHE_ENTRIES = 32;
const CATALOG_FILE_REVALIDATE_MS = 1_000;

interface CachedFileMeta {
  path: string;
  dev: number;
  ino: number;
  mtimeMs: number;
  ctimeMs: number;
  size: number;
}

interface CachedProfileDirEntry {
  dev: number;
  ino: number;
  mtimeMs: number;
  ctimeMs: number;
  size: number;
  fileCount: number;
  fileMetas: CachedFileMeta[];
  docs: Map<string, SwarmProfileDocument>;
  warnings: string[];
  verifiedAt: number;
}

const profileDirCache = new Map<string, CachedProfileDirEntry>();

export type ProfileResourceProbe =
  | {
      kind: "tcp";
      host: string;
      port: number;
      timeoutMs?: number;
    }
  | {
      kind: "command";
      argv: string[];
      timeoutMs?: number;
    };

export interface ProfileResourceSpec {
  id: string;
  concurrency: number;
  probe?: ProfileResourceProbe;
}

export interface ProfileReadonlyOverlay {
  denyAsReviewer?: boolean;
  allowBash?: boolean;
  noDefaultSkills?: boolean;
  mcpProfiles?: string[];
  extraExtensions?: string[];
  skills?: string[];
  appendSystemPrompt?: string | null;
}

export interface ProfileDetectSpec {
  extensions: string[];
  markers: string[];
}

export interface SwarmProfileDocument {
  schemaVersion: 1;
  id: string;
  summary: string;
  budgetTier: ProfileBudgetTier;
  orchestration: ProfileOrchestrationMode;
  detect: ProfileDetectSpec;
  noDefaultSkills: boolean;
  mcpProfiles: string[];
  extraExtensions: string[];
  skills: string[];
  appendSystemPrompt: string | null;
  defaultModel: string | null;
  reviewerProfile: string | null;
  readonlyOverlay: ProfileReadonlyOverlay | null;
  resources: ProfileResourceSpec[];
}

export interface ProfileDesignQcPair {
  designProfileId: string;
  qcProfileId: string;
}

export interface ResolvedWorkerProfile {
  id: string;
  role: WorkerRole;
  summary: string;
  budgetTier: ProfileBudgetTier;
  orchestration: ProfileOrchestrationMode;
  writable: boolean;
  allowVerificationCli: boolean;
  excludedTools: readonly string[];
  reviewerProfile: string | null;
  noDefaultSkills: boolean;
  mcpProfiles: string[];
  mcpExtensionPaths: string[];
  extraExtensions: string[];
  skillPaths: string[];
  appendSystemPrompt: string | null;
  resources: ProfileResourceSpec[];
  piArgs: string[];
}

export interface ProfileCatalog {
  profilesDir: string;
  profiles: Map<string, SwarmProfileDocument>;
  warnings: string[];
}

export interface LoadProfileCatalogOptions {
  profilesDir?: string;
  allowedProfiles?: readonly string[];
}

export interface ResolveProfileOptions extends LoadProfileCatalogOptions {
  mcpProfilesDir?: string;
  homeDir?: string;
}

export const BUILTIN_DEFAULT_PROFILE: Readonly<SwarmProfileDocument> = Object.freeze({
  schemaVersion: 1,
  id: "default",
  summary: "General coding and research workspace (zero extra MCP overhead)",
  budgetTier: "standard",
  orchestration: "standard",
  detect: { extensions: [], markers: [] },
  noDefaultSkills: false,
  mcpProfiles: [],
  extraExtensions: [],
  skills: [],
  appendSystemPrompt: null,
  defaultModel: null,
  reviewerProfile: null,
  readonlyOverlay: {
    mcpProfiles: [],
    extraExtensions: [],
    skills: [],
  },
  resources: [],
});

export function defaultProfilesDirectory(configuredDir?: string): string {
  if (configuredDir?.trim()) {
    return resolve(expandHome(configuredDir.trim()));
  }
  return join(getAgentDir(), "profiles");
}

export function defaultMcpProfilesDirectory(env: NodeJS.ProcessEnv = process.env): string {
  if (env.PI_MCP_PROFILES_DIR?.trim()) {
    return resolve(expandHome(env.PI_MCP_PROFILES_DIR.trim()));
  }
  return join(dirname(getAgentDir()), "mcp-profiles");
}

export function isReadOnlyRole(role: SwarmRole): boolean {
  return role === "reviewer" || role === "researcher";
}

export function validateProfileDocument(raw: unknown, expectedId?: string): SwarmProfileDocument {
  if (!isRecord(raw)) {
    throw new Error("Profile document must be a JSON object");
  }
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_CWD_KEYS.has(key)) {
      throw new Error(`Profile forbids working-directory key "${key}"`);
    }
    if (!ALLOWED_TOP_LEVEL_KEYS.has(key)) {
      throw new Error(`Profile contains unknown top-level key "${key}"`);
    }
  }
  if (raw.schemaVersion !== 1) {
    throw new Error(`Unsupported profile schemaVersion: ${String(raw.schemaVersion)}`);
  }
  if (typeof raw.id !== "string" || !PROFILE_ID_RE.test(raw.id)) {
    throw new Error(`Invalid profile id: ${String(raw.id)}`);
  }
  if (expectedId && raw.id !== expectedId) {
    throw new Error(`Profile id "${raw.id}" does not match filename "${expectedId}.json"`);
  }
  if (typeof raw.summary !== "string" || raw.summary.trim().length === 0) {
    throw new Error(`Profile "${raw.id}" requires a non-empty summary`);
  }
  assertNoNul(raw.summary, "summary");

  const budgetTier = raw.budgetTier ?? "standard";
  if (budgetTier !== "standard" && budgetTier !== "heavy") {
    throw new Error(`Profile "${raw.id}" has invalid budgetTier "${String(budgetTier)}"`);
  }
  const orchestration = raw.orchestration ?? "standard";
  if (orchestration !== "standard" && orchestration !== "macro-opaque") {
    throw new Error(`Profile "${raw.id}" has invalid orchestration "${String(orchestration)}"`);
  }
  if (raw.noDefaultSkills !== undefined && typeof raw.noDefaultSkills !== "boolean") {
    throw new Error(`Profile "${raw.id}" noDefaultSkills must be a boolean`);
  }
  const mcpProfiles = normalizeStringArray(raw.mcpProfiles, "mcpProfiles", MCP_NAME_RE);
  const extraExtensions = normalizeStringArray(raw.extraExtensions, "extraExtensions");
  const skills = normalizeStringArray(raw.skills, "skills");

  let appendSystemPrompt: string | null = null;
  if (raw.appendSystemPrompt !== undefined && raw.appendSystemPrompt !== null) {
    if (typeof raw.appendSystemPrompt !== "string" || raw.appendSystemPrompt.length === 0) {
      throw new Error(`Profile "${raw.id}" appendSystemPrompt must be a non-empty string or null`);
    }
    assertNoNul(raw.appendSystemPrompt, "appendSystemPrompt");
    appendSystemPrompt = raw.appendSystemPrompt;
  }

  let defaultModel: string | null = null;
  if (raw.defaultModel !== undefined && raw.defaultModel !== null) {
    if (typeof raw.defaultModel !== "string" || raw.defaultModel.trim().length === 0) {
      throw new Error(`Profile "${raw.id}" defaultModel must be a non-empty string or null`);
    }
    assertNoNul(raw.defaultModel, "defaultModel");
    defaultModel = raw.defaultModel.trim();
  }

  let reviewerProfile: string | null = null;
  if (raw.reviewerProfile !== undefined && raw.reviewerProfile !== null) {
    if (typeof raw.reviewerProfile !== "string" || !PROFILE_ID_RE.test(raw.reviewerProfile.trim())) {
      throw new Error(`Profile "${raw.id}" reviewerProfile must be a valid profile id or null`);
    }
    const trimmedReviewer = raw.reviewerProfile.trim();
    if (trimmedReviewer === raw.id) {
      throw new Error(`Profile "${raw.id}" reviewerProfile cannot reference itself`);
    }
    reviewerProfile = trimmedReviewer;
  }

  return {
    schemaVersion: 1,
    id: raw.id,
    summary: raw.summary.trim(),
    budgetTier,
    orchestration,
    detect: normalizeDetect(raw.detect),
    noDefaultSkills: raw.noDefaultSkills ?? false,
    mcpProfiles,
    extraExtensions,
    skills,
    appendSystemPrompt,
    defaultModel,
    reviewerProfile,
    readonlyOverlay: normalizeReadonlyOverlay(raw.readonlyOverlay),
    resources: normalizeResources(raw.resources),
  };
}

function loadRawProfileDirectory(profilesDir: string): {
  docs: Map<string, SwarmProfileDocument>;
  warnings: string[];
} {
  let dirStat: ReturnType<typeof lstatSync>;
  try {
    dirStat = lstatSync(profilesDir);
  } catch (error) {
    profileDirCache.delete(profilesDir);
    if (isMissingError(error)) return { docs: new Map(), warnings: [] };
    return { docs: new Map(), warnings: [`Unable to read profilesDir ${profilesDir}: ${errorMessage(error)}`] };
  }

  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    profileDirCache.delete(profilesDir);
    return {
      docs: new Map(),
      warnings: [`Ignored profilesDir ${profilesDir}: must be a regular directory`],
    };
  }

  const cached = profileDirCache.get(profilesDir);
  if (
    cached &&
    cached.dev === dirStat.dev &&
    cached.ino === dirStat.ino &&
    cached.mtimeMs === dirStat.mtimeMs &&
    cached.ctimeMs === dirStat.ctimeMs &&
    cached.size === dirStat.size
  ) {
    const now = performance.now();
    if (now - cached.verifiedAt < CATALOG_FILE_REVALIDATE_MS || areCachedFilesUnchanged(cached.fileMetas)) {
      cached.verifiedAt = now;
      return { docs: cached.docs, warnings: cached.warnings };
    }
  }

  let realProfilesDir: string;
  try {
    realProfilesDir = realpathSync(profilesDir);
  } catch (error) {
    profileDirCache.delete(profilesDir);
    return { docs: new Map(), warnings: [`Unable to read profilesDir ${profilesDir}: ${errorMessage(error)}`] };
  }

  let entries: string[];
  try {
    entries = readdirSync(realProfilesDir)
      .filter((name) => name.endsWith(".json"))
      .sort();
  } catch (error) {
    profileDirCache.delete(profilesDir);
    return { docs: new Map(), warnings: [`Unable to list profilesDir ${realProfilesDir}: ${errorMessage(error)}`] };
  }

  const docs = new Map<string, SwarmProfileDocument>();
  const warnings: string[] = [];
  const fileMetas: CachedFileMeta[] = [];

  for (const filename of entries) {
    const expectedId = filename.slice(0, -".json".length);
    if (expectedId === "default") {
      warnings.push(`Ignored ${filename}: "default" is reserved`);
      continue;
    }
    const candidatePath = join(realProfilesDir, filename);
    try {
      const realFile = realpathSync(candidatePath);
      const rel = relative(realProfilesDir, realFile);
      if (rel.startsWith("..") || rel.includes("..")) {
        throw new Error(`symlink escapes ${realProfilesDir}`);
      }
      const fileStat = lstatSync(realFile);
      if (!fileStat.isFile()) {
        throw new Error("not a regular file");
      }
      fileMetas.push({
        path: candidatePath,
        dev: fileStat.dev,
        ino: fileStat.ino,
        mtimeMs: fileStat.mtimeMs,
        ctimeMs: fileStat.ctimeMs,
        size: fileStat.size,
      });
      const parsed = JSON.parse(readFileSync(realFile, "utf8")) as unknown;
      const doc = validateProfileDocument(parsed, expectedId);
      docs.set(doc.id, doc);
    } catch (error) {
      warnings.push(`Rejected profile ${filename}: ${errorMessage(error)}`);
    }
  }

  if (profileDirCache.size >= MAX_CATALOG_CACHE_ENTRIES) {
    const oldest = profileDirCache.keys().next().value as string | undefined;
    if (oldest !== undefined) profileDirCache.delete(oldest);
  }
  profileDirCache.set(profilesDir, {
    dev: dirStat.dev,
    ino: dirStat.ino,
    mtimeMs: dirStat.mtimeMs,
    ctimeMs: dirStat.ctimeMs,
    size: dirStat.size,
    fileCount: entries.length,
    fileMetas,
    docs,
    warnings,
    verifiedAt: performance.now(),
  });
  return { docs, warnings };
}

function areCachedFilesUnchanged(metas: readonly CachedFileMeta[]): boolean {
  for (const meta of metas) {
    try {
      const s = lstatSync(meta.path);
      if (
        !s.isFile() ||
        s.dev !== meta.dev ||
        s.ino !== meta.ino ||
        s.mtimeMs !== meta.mtimeMs ||
        s.ctimeMs !== meta.ctimeMs ||
        s.size !== meta.size
      ) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

export function loadProfileCatalog(options: LoadProfileCatalogOptions = {}): ProfileCatalog {
  const profilesDir = defaultProfilesDirectory(options.profilesDir);
  const raw = loadRawProfileDirectory(profilesDir);
  const warnings = [...raw.warnings];
  if (!options.allowedProfiles) {
    const profiles = new Map<string, SwarmProfileDocument>(raw.docs);
    profiles.set("default", { ...BUILTIN_DEFAULT_PROFILE });
    return { profilesDir, profiles, warnings };
  }

  const profiles = new Map<string, SwarmProfileDocument>([["default", { ...BUILTIN_DEFAULT_PROFILE }]]);

  const allowedSet = new Set(options.allowedProfiles);
  for (const [id, doc] of raw.docs) {
    if (allowedSet.has(id)) profiles.set(id, doc);
  }

  // INV-24: Auto-include companion QC profiles for allowed design profiles so allowedProfiles
  // never silently disables a configured or convention-paired final-draft QC gate.
  for (const [id, doc] of [...profiles.entries()]) {
    if (id === "default") continue;
    const explicitQc = doc.reviewerProfile && doc.reviewerProfile !== id ? doc.reviewerProfile : undefined;
    if (explicitQc) {
      const qcDoc = raw.docs.get(explicitQc);
      if (qcDoc) {
        profiles.set(explicitQc, qcDoc);
      } else {
        warnings.push(`Profile "${id}" references companion QC profile "${explicitQc}", which is missing.`);
      }
      continue;
    }
    const conventionQc = `${id}_qc`;
    const conventionDoc = raw.docs.get(conventionQc);
    if (conventionDoc) {
      profiles.set(conventionQc, conventionDoc);
    }
  }

  return { profilesDir, profiles, warnings };
}

export function resolveCompanionReviewerProfile(profileId: string, catalog: ProfileCatalog): string | undefined {
  const normalized = profileId.trim();
  if (!normalized || normalized === "default") return undefined;
  const doc = catalog.profiles.get(normalized);
  if (!doc) return undefined;
  if (doc.reviewerProfile && doc.reviewerProfile !== doc.id && catalog.profiles.has(doc.reviewerProfile)) {
    return doc.reviewerProfile;
  }
  const conventionId = `${doc.id}_qc`;
  if (conventionId !== doc.id && catalog.profiles.has(conventionId)) {
    return conventionId;
  }
  return undefined;
}

export function listDesignQcPairs(catalog: ProfileCatalog): ProfileDesignQcPair[] {
  const pairs: ProfileDesignQcPair[] = [];
  for (const id of [...catalog.profiles.keys()].sort()) {
    if (id === "default") continue;
    const qcProfileId = resolveCompanionReviewerProfile(id, catalog);
    if (qcProfileId) {
      pairs.push({ designProfileId: id, qcProfileId });
    }
  }
  return pairs;
}

export function resolveQcTargetProfiles(profileId: string, catalog: ProfileCatalog): string[] {
  const normalized = profileId.trim();
  if (!normalized || normalized === "default") return [];
  const targets: string[] = [];
  for (const pair of listDesignQcPairs(catalog)) {
    if (pair.qcProfileId === normalized) {
      targets.push(pair.designProfileId);
    }
  }
  return targets;
}

export function resolveQcTargetProfile(
  profileId: string,
  catalog: ProfileCatalog,
  preferredTarget?: string,
): string | undefined {
  const targets = resolveQcTargetProfiles(profileId, catalog);
  if (targets.length === 0) return undefined;
  const preferred = preferredTarget?.trim();
  if (preferred && targets.includes(preferred)) return preferred;
  return targets[0];
}

export function isDedicatedQcProfile(doc: SwarmProfileDocument, catalog: ProfileCatalog): boolean {
  if (doc.readonlyOverlay?.denyAsReviewer) return false;
  if (resolveQcTargetProfiles(doc.id, catalog).length === 0) return false;
  return doc.mcpProfiles.length === 0 && doc.resources.length === 0;
}

function shouldAllowVerificationCli(doc: SwarmProfileDocument, catalog: ProfileCatalog): boolean {
  const overlay = doc.readonlyOverlay;
  return overlay?.allowBash === true || (overlay?.allowBash !== false && isDedicatedQcProfile(doc, catalog));
}

export function resolveReadOnlyExcludedTools(
  profileIdInput: string | undefined,
  options: LoadProfileCatalogOptions = {},
): readonly string[] {
  const profileId = profileIdInput?.trim() || "default";
  if (profileId === "default" || !PROFILE_ID_RE.test(profileId)) return READONLY_EXCLUDED_TOOLS;
  try {
    const catalog = loadProfileCatalog(options);
    const doc = catalog.profiles.get(profileId);
    if (!doc) return READONLY_EXCLUDED_TOOLS;
    return shouldAllowVerificationCli(doc, catalog) ? READONLY_VERIFIER_EXCLUDED_TOOLS : READONLY_EXCLUDED_TOOLS;
  } catch {
    return READONLY_EXCLUDED_TOOLS;
  }
}

export function resolveWorkerProfile(
  profileIdInput: string | undefined,
  role: WorkerRole,
  options: ResolveProfileOptions = {},
): ResolvedWorkerProfile {
  const profileId = profileIdInput?.trim() || "default";
  if (profileId.includes("\0") || !PROFILE_ID_RE.test(profileId)) {
    throw new Error(`Invalid profile id "${profileId}"`);
  }
  const catalog = loadProfileCatalog(options);
  const doc = catalog.profiles.get(profileId);
  if (!doc) {
    const available = [...catalog.profiles.keys()].sort().join(", ");
    throw new Error(`Unknown profile "${profileId}". Available profiles: ${available}`);
  }
  const readOnly = isReadOnlyRole(role);
  if (role === "reviewer" && doc.readonlyOverlay?.denyAsReviewer) {
    throw new Error(`Profile "${doc.id}" cannot be used with role "reviewer" (orchestration=${doc.orchestration})`);
  }

  const homeDir = options.homeDir ?? homedir();
  const mcpProfilesDir = options.mcpProfilesDir ?? defaultMcpProfilesDirectory();

  const overlay = readOnly ? doc.readonlyOverlay : null;
  const allowVerificationCli = readOnly && shouldAllowVerificationCli(doc, catalog);
  const excludedTools: readonly string[] = !readOnly
    ? []
    : allowVerificationCli
      ? READONLY_VERIFIER_EXCLUDED_TOOLS
      : READONLY_EXCLUDED_TOOLS;
  const noDefaultSkills = overlay?.noDefaultSkills ?? doc.noDefaultSkills;
  const mcpProfiles = readOnly ? [...(overlay?.mcpProfiles ?? [])] : [...doc.mcpProfiles];
  const rawExtensions = readOnly ? [...(overlay?.extraExtensions ?? [])] : [...doc.extraExtensions];
  const rawSkills = readOnly ? [...(overlay?.skills ?? doc.skills)] : [...doc.skills];
  const rawSystemPrompt =
    readOnly && overlay?.appendSystemPrompt !== undefined ? overlay.appendSystemPrompt : doc.appendSystemPrompt;

  // Readonly roles never acquire exclusive GUI write locks so reviewers can run alongside implementers.
  const resources = readOnly ? [] : doc.resources.map((r) => ({ ...r }));

  const mcpExtensionPaths: string[] = [];
  for (const mcpName of mcpProfiles) {
    const candidate = join(mcpProfilesDir, `${mcpName}.ts`);
    if (existsSync(candidate)) mcpExtensionPaths.push(candidate);
  }

  const extraExtensions: string[] = [];
  for (const ext of rawExtensions) {
    const resolvedExt = expandHome(ext, homeDir);
    if (existsSync(resolvedExt)) extraExtensions.push(resolvedExt);
  }

  const skillPaths: string[] = [];
  const seenSkills = new Set<string>();
  for (const skillEntry of rawSkills) {
    for (const expandedDir of expandSkillEntry(skillEntry, homeDir)) {
      if (seenSkills.has(expandedDir)) continue;
      seenSkills.add(expandedDir);
      skillPaths.push(expandedDir);
    }
  }

  const expandedSystemPrompt = rawSystemPrompt ? expandHome(rawSystemPrompt, homeDir) : null;
  const appendSystemPrompt = expandedSystemPrompt && existsSync(expandedSystemPrompt) ? expandedSystemPrompt : null;

  const piArgs: string[] = [];
  if (readOnly) piArgs.push("--exclude-tools", excludedTools.join(","));
  if (role === "reviewer") piArgs.push("--no-session");
  if (noDefaultSkills) piArgs.push("--no-skills");
  for (const extPath of [...mcpExtensionPaths, ...extraExtensions]) piArgs.push("--extension", extPath);
  if (appendSystemPrompt) piArgs.push("--append-system-prompt", appendSystemPrompt);
  for (const skillPath of skillPaths) piArgs.push("--skill", skillPath);

  return {
    id: doc.id,
    role,
    summary: doc.summary,
    budgetTier: doc.budgetTier,
    orchestration: doc.orchestration,
    writable: !readOnly,
    allowVerificationCli,
    excludedTools,
    reviewerProfile: resolveCompanionReviewerProfile(doc.id, catalog) ?? null,
    noDefaultSkills,
    mcpProfiles,
    mcpExtensionPaths,
    extraExtensions,
    skillPaths,
    appendSystemPrompt,
    resources,
    piArgs,
  };
}

export function formatProfileCatalogSummary(catalog: ProfileCatalog): string {
  const lines: string[] = [];
  for (const id of [...catalog.profiles.keys()].sort()) {
    const doc = catalog.profiles.get(id);
    if (!doc) continue;
    const tags: string[] = [];
    if (doc.budgetTier === "heavy") tags.push("heavy-budget");
    if (doc.orchestration === "macro-opaque") tags.push("macro-opaque");
    if (doc.readonlyOverlay?.denyAsReviewer) tags.push("no-reviewer");
    const companionQc = resolveCompanionReviewerProfile(doc.id, catalog);
    if (companionQc) tags.push(`qc=${companionQc}`);
    const qcTargets = resolveQcTargetProfiles(doc.id, catalog);
    if (qcTargets.length > 0) tags.push(`qc-for=${qcTargets.join(",")}`);
    if (doc.resources.length > 0) tags.push(`locks=${doc.resources.map((r) => r.id).join(",")}`);
    const suffix = tags.length > 0 ? ` [${tags.join("; ")}]` : "";
    lines.push(`- ${doc.id}: ${doc.summary}${suffix}`);
  }
  return lines.join("\n");
}

const MAX_VERTICAL_HINT_PROFILES = 16;
const MAX_VERTICAL_HINT_BYTES = 4_096;

export interface FormatVerticalCapabilitiesHintOptions {
  activeProfile?: string;
}

/**
 * Formats a concise, deterministic list of non-default capability profiles available in this
 * environment for LEADER sessions. Returns `undefined` when no non-default delegatable profiles
 * exist so environments without vertical profiles stay completely silent.
 */
export function formatVerticalCapabilitiesHint(
  catalog: ProfileCatalog,
  projectHints: readonly { profileId: string; reasons: string[] }[] = [],
  options: FormatVerticalCapabilitiesHintOptions = {},
): string | undefined {
  const activeProfile = options.activeProfile?.trim();
  const candidates = [...catalog.profiles.values()]
    .filter((doc) => doc.id !== "default" && doc.id !== activeProfile)
    .sort((a, b) => a.id.localeCompare(b.id));

  if (candidates.length === 0) return undefined;

  const lines: string[] = [
    "Available worker capability profiles (identical to default workers except they load extra domain MCPs/skills; as LEADER, autonomously select the matching profile whenever a subtask requires capabilities not loaded in the current session):",
  ];
  if (activeProfile && activeProfile !== "default") {
    lines.push(
      `Current session already runs with profile "${activeProfile}" (excluded below to avoid redundant nesting).`,
    );
  }

  let usedBytes = Buffer.byteLength(lines.join("\n"), "utf8");
  const headerCount = lines.length;

  for (const doc of candidates.slice(0, MAX_VERTICAL_HINT_PROFILES)) {
    const capabilities: string[] = [];
    if (doc.mcpProfiles.length > 0) capabilities.push(`mcp: ${doc.mcpProfiles.join(", ")}`);
    if (doc.skills.length > 0) capabilities.push(`+${doc.skills.length} skill${doc.skills.length === 1 ? "" : "s"}`);
    if (doc.extraExtensions.length > 0) capabilities.push(`+${doc.extraExtensions.length} ext`);
    const companionQc = resolveCompanionReviewerProfile(doc.id, catalog);
    if (companionQc) capabilities.push(`design -> QC: ${companionQc}`);
    const qcTargets = resolveQcTargetProfiles(doc.id, catalog);
    if (qcTargets.length > 0) capabilities.push(`read-only QC gate for ${qcTargets.join(", ")}`);
    const capSuffix = capabilities.length > 0 ? ` [${capabilities.join("; ")}]` : "";
    const line = `- ${doc.id}${capSuffix}: ${doc.summary}`;
    const nextBytes = usedBytes + 1 + Buffer.byteLength(line, "utf8");
    if (nextBytes > MAX_VERTICAL_HINT_BYTES) break;
    lines.push(line);
    usedBytes = nextBytes;
  }
  if (lines.length === headerCount) return undefined;

  const candidateIds = new Set(candidates.map((doc) => doc.id));
  const relevantPairs = listDesignQcPairs(catalog).filter(
    (pair) => candidateIds.has(pair.designProfileId) || candidateIds.has(pair.qcProfileId),
  );
  if (relevantPairs.length > 0) {
    const pairingLines = ["Design / QC profile workflow:"];
    for (const pair of relevantPairs) {
      pairingLines.push(
        `- Use profile="${pair.designProfileId}" (role="implementer") for design/implementation/modifications, and profile="${pair.qcProfileId}" (role="reviewer") for read-only inspection, verification, and release gating (do not spawn writable "${pair.designProfileId}" for inspection-only tasks).`,
        `- Final-draft QC gate (${pair.designProfileId} -> ${pair.qcProfileId}): before accepting or delivering a final "${pair.designProfileId}" deliverable, ALWAYS spawn an independent read-only reviewer with role="reviewer" and profile="${pair.qcProfileId}" (preferring a different model family than the designer) to obtain an immutable pass/fail JSON verdict; if it fails/blocks, route fixes back to role="implementer" with profile="${pair.designProfileId}" and re-verify with profile="${pair.qcProfileId}".`,
      );
    }
    const pairingBytes = 1 + Buffer.byteLength(pairingLines.join("\n"), "utf8");
    if (usedBytes + pairingBytes <= MAX_VERTICAL_HINT_BYTES) {
      lines.push(...pairingLines);
      usedBytes += pairingBytes;
    }
  }

  const filteredHints = projectHints
    .filter((h) => h.profileId !== "default" && h.profileId !== activeProfile)
    .slice(0, 3);
  if (filteredHints.length > 0) {
    const hintLine = `Detected project hints in cwd: ${filteredHints.map((h) => `${h.profileId} (${h.reasons.join(", ")})`).join("; ")}`;
    const hintBytes = 1 + Buffer.byteLength(hintLine, "utf8");
    if (usedBytes + hintBytes <= MAX_VERTICAL_HINT_BYTES) {
      lines.push(hintLine);
    }
  }
  return lines.join("\n");
}

export function detectProjectProfileHints(
  cwd: string,
  catalog: ProfileCatalog,
): Array<{ profileId: string; reasons: string[] }> {
  let entries: string[];
  try {
    entries = readdirSync(cwd);
  } catch {
    return [];
  }
  const entrySet = new Set(entries);
  const lowerExts = new Set<string>();
  for (const name of entries) {
    const dot = name.lastIndexOf(".");
    if (dot > 0) lowerExts.add(name.slice(dot).toLowerCase());
  }
  const hints: Array<{ profileId: string; reasons: string[] }> = [];
  for (const [id, doc] of catalog.profiles.entries()) {
    if (id === "default") continue;
    const reasons: string[] = [];
    for (const marker of doc.detect.markers) {
      if (entrySet.has(marker)) reasons.push(`marker:${marker}`);
    }
    for (const ext of doc.detect.extensions) {
      if (lowerExts.has(ext.toLowerCase())) reasons.push(`ext:${ext}`);
    }
    if (reasons.length > 0) hints.push({ profileId: id, reasons });
  }
  return hints.sort((a, b) => b.reasons.length - a.reasons.length || a.profileId.localeCompare(b.profileId));
}

function expandHome(rawPath: string, home = homedir()): string {
  if (rawPath === "~") return home;
  if (rawPath.startsWith("~/")) return join(home, rawPath.slice(2));
  return rawPath;
}

function expandSkillEntry(entry: string, home: string): string[] {
  const expanded = expandHome(entry, home);
  if (expanded.endsWith("/*")) {
    const parent = expanded.slice(0, -2);
    if (!existsSync(parent)) return [];
    let entries: Dirent[];
    try {
      entries = readdirSync(parent, { withFileTypes: true });
    } catch {
      return [];
    }
    const dirs: string[] = [];
    for (const entryItem of entries) {
      const candidate = join(parent, entryItem.name);
      let isDir = entryItem.isDirectory();
      if (!isDir && entryItem.isSymbolicLink()) {
        try {
          isDir = statSync(candidate).isDirectory();
        } catch {
          isDir = false;
        }
      }
      if (isDir && existsSync(join(candidate, "SKILL.md"))) dirs.push(candidate);
    }
    dirs.sort((a, b) => basename(a).localeCompare(basename(b)));
    return dirs;
  }
  return existsSync(join(expanded, "SKILL.md")) ? [expanded] : [];
}

function normalizeDetect(value: unknown): ProfileDetectSpec {
  if (value === undefined) return { extensions: [], markers: [] };
  if (!isRecord(value)) throw new Error("detect must be an object");
  return {
    extensions: normalizeStringArray(value.extensions, "detect.extensions"),
    markers: normalizeStringArray(value.markers, "detect.markers"),
  };
}

function normalizeReadonlyOverlay(value: unknown): ProfileReadonlyOverlay | null {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) throw new Error("readonlyOverlay must be an object or null");
  const overlay: ProfileReadonlyOverlay = {};
  for (const boolKey of ["denyAsReviewer", "allowBash", "noDefaultSkills"] as const) {
    if (value[boolKey] !== undefined) {
      if (typeof value[boolKey] !== "boolean") throw new Error(`readonlyOverlay.${boolKey} must be a boolean`);
      overlay[boolKey] = value[boolKey];
    }
  }
  if (value.mcpProfiles !== undefined) {
    overlay.mcpProfiles = normalizeStringArray(value.mcpProfiles, "readonlyOverlay.mcpProfiles", MCP_NAME_RE);
  }
  if (value.extraExtensions !== undefined) {
    overlay.extraExtensions = normalizeStringArray(value.extraExtensions, "readonlyOverlay.extraExtensions");
  }
  if (value.skills !== undefined) {
    overlay.skills = normalizeStringArray(value.skills, "readonlyOverlay.skills");
  }
  if (value.appendSystemPrompt !== undefined) {
    if (value.appendSystemPrompt !== null && typeof value.appendSystemPrompt !== "string") {
      throw new Error("readonlyOverlay.appendSystemPrompt must be a string or null");
    }
    if (typeof value.appendSystemPrompt === "string") {
      assertNoNul(value.appendSystemPrompt, "readonlyOverlay.appendSystemPrompt");
    }
    overlay.appendSystemPrompt = value.appendSystemPrompt;
  }
  return overlay;
}

function normalizeResources(value: unknown): ProfileResourceSpec[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error("resources must be an array");
  return value.map((item) => {
    if (!isRecord(item)) throw new Error("resource entry must be an object");
    if (typeof item.id !== "string" || item.id.trim().length === 0) {
      throw new Error("resource.id must be a non-empty string");
    }
    assertNoNul(item.id, "resource.id");
    if (typeof item.concurrency !== "number" || !Number.isInteger(item.concurrency) || item.concurrency < 1) {
      throw new Error(`resource "${item.id}" concurrency must be a positive integer`);
    }
    let probe: ProfileResourceProbe | undefined;
    if (item.probe !== undefined) {
      if (!isRecord(item.probe)) throw new Error(`resource "${item.id}" probe must be an object`);
      let timeoutMs: number | undefined;
      if (item.probe.timeoutMs !== undefined) {
        if (
          typeof item.probe.timeoutMs !== "number" ||
          !Number.isInteger(item.probe.timeoutMs) ||
          item.probe.timeoutMs < 100 ||
          item.probe.timeoutMs > 3000
        ) {
          throw new Error(`resource "${item.id}" probe.timeoutMs must be an integer between 100 and 3000`);
        }
        timeoutMs = item.probe.timeoutMs;
      }
      if (item.probe.kind === "tcp") {
        if (typeof item.probe.host !== "string" || item.probe.host.trim().length === 0) {
          throw new Error(`resource "${item.id}" tcp probe requires host`);
        }
        assertNoNul(item.probe.host, "probe.host");
        if (
          typeof item.probe.port !== "number" ||
          !Number.isInteger(item.probe.port) ||
          item.probe.port < 1 ||
          item.probe.port > 65535
        ) {
          throw new Error(`resource "${item.id}" tcp probe requires a valid port`);
        }
        probe = {
          kind: "tcp",
          host: item.probe.host.trim(),
          port: item.probe.port,
          ...(timeoutMs ? { timeoutMs } : {}),
        };
      } else if (item.probe.kind === "command") {
        const argv = normalizeStringArray(item.probe.argv, `resource "${item.id}" probe.argv`);
        if (argv.length === 0) throw new Error(`resource "${item.id}" command probe requires non-empty argv`);
        probe = { kind: "command", argv, ...(timeoutMs ? { timeoutMs } : {}) };
      } else {
        throw new Error(`resource "${item.id}" has unsupported probe kind "${String(item.probe.kind)}"`);
      }
    }
    return { id: item.id.trim(), concurrency: item.concurrency, ...(probe ? { probe } : {}) };
  });
}

function normalizeStringArray(value: unknown, label: string, pattern?: RegExp): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || item.length === 0) {
      throw new Error(`${label} entries must be non-empty strings`);
    }
    assertNoNul(item, label);
    if (pattern && !pattern.test(item)) throw new Error(`${label} entry "${item}" has invalid format`);
    out.push(item);
  }
  return out;
}

function assertNoNul(value: string, label: string): void {
  if (value.includes("\0")) throw new Error(`Invalid NUL byte in ${label}`);
}
