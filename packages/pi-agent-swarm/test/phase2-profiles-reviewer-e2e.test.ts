import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { initializeWorkerLineage, readWorkerLineage } from "../src/context-recycling.js";
import { consumeLaunchEnvelope, launchEnvelopeEnvironment } from "../src/launch-envelope.js";
import { buildModelCatalog, parseModelRef, validateAndResolveModelRef } from "../src/model-catalog.js";
import { loadProfileCatalog, resolveWorkerProfile } from "../src/profiles.js";
import { formatReviewerTaskEnvelope, parseReviewerVerdict, ReviewerVerdictStore } from "../src/reviewer.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("Phase 2 (S1 + S2) Role x Profile x ModelRef + Reviewer E2E", () => {
  it("strips writable MCPs and write tools for reviewer x pcb, rejects reviewer x game, and rejects cwd/symlink profiles", async () => {
    const root = await makeTempDir("pi-swarm-p2-");
    const profilesDir = join(root, "profiles");
    const mcpDir = join(root, "mcp");
    await mkdir(profilesDir, { recursive: true });
    await mkdir(mcpDir, { recursive: true });
    await writeFile(join(mcpDir, "lceda.ts"), "export default () => {};\n");

    await writeFile(
      join(profilesDir, "pcb.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "pcb",
        summary: "PCB design and review",
        mcpProfiles: ["lceda"],
        readonlyOverlay: { mcpProfiles: [], skills: [] },
        resources: [{ id: "gui:lceda", concurrency: 1 }],
      }),
    );
    await writeFile(
      join(profilesDir, "game.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "game",
        summary: "Game studio macro-opaque",
        orchestration: "macro-opaque",
        readonlyOverlay: { denyAsReviewer: true, mcpProfiles: [], skills: [] },
      }),
    );
    // Negative cases: cwd key, broken JSON, symlink escape
    await writeFile(
      join(profilesDir, "badcwd.json"),
      JSON.stringify({ schemaVersion: 1, id: "badcwd", summary: "bad", cwd: "/tmp" }),
    );
    await writeFile(join(profilesDir, "broken.json"), "{ invalid");
    const outside = join(root, "outside.json");
    await writeFile(outside, JSON.stringify({ schemaVersion: 1, id: "escape", summary: "outside" }));
    await symlink(outside, join(profilesDir, "escape.json"));

    const catalog = loadProfileCatalog({ profilesDir });
    expect(catalog.profiles.has("default")).toBe(true);
    expect(catalog.profiles.has("pcb")).toBe(true);
    expect(catalog.profiles.has("game")).toBe(true);
    expect(catalog.profiles.has("badcwd")).toBe(false);
    expect(catalog.profiles.has("broken")).toBe(false);
    expect(catalog.profiles.has("escape")).toBe(false);
    expect(catalog.warnings.length).toBeGreaterThanOrEqual(3);

    const implPcb = resolveWorkerProfile("pcb", "implementer", { profilesDir, mcpProfilesDir: mcpDir });
    expect(implPcb.writable).toBe(true);
    expect(implPcb.mcpProfiles).toEqual(["lceda"]);
    expect(implPcb.resources).toHaveLength(1);
    expect(implPcb.piArgs).toContain(join(mcpDir, "lceda.ts"));

    const revPcb = resolveWorkerProfile("pcb", "reviewer", { profilesDir, mcpProfilesDir: mcpDir });
    expect(revPcb.writable).toBe(false);
    expect(revPcb.mcpProfiles).toEqual([]);
    expect(revPcb.mcpExtensionPaths).toEqual([]);
    expect(revPcb.resources).toEqual([]);
    expect(revPcb.piArgs).toContain("--exclude-tools");
    expect(revPcb.piArgs).toContain("edit,write,bash");
    expect(revPcb.piArgs).toContain("--no-session");

    expect(() => resolveWorkerProfile("game", "reviewer", { profilesDir, mcpProfilesDir: mcpDir })).toThrow(
      /cannot be used with role "reviewer"/u,
    );
    expect(() => resolveWorkerProfile("nonexistent", "implementer", { profilesDir, mcpProfilesDir: mcpDir })).toThrow(
      /Unknown profile "nonexistent"/u,
    );
  });

  it("validates concrete ModelRef whitelist across Pi and external agy pools without aliases", () => {
    const fakeCtx = {
      model: { provider: "kimi-coding-2nd", id: "k3" },
      modelRegistry: {
        find: (provider: string, id: string) =>
          provider === "kimi-coding-2nd" && id === "k3" ? ({ provider, id } as never) : undefined,
        getAvailable: () => [
          { provider: "kimi-coding-2nd", id: "k3", contextWindow: 256_000 },
          { provider: "qwen-local", id: "qwen3.8-flash", contextWindow: 128_000 },
        ],
      },
    } as never;

    const externalSnapshots = new Map([
      [
        "agy",
        {
          runtimeId: "agy",
          available: true,
          updatedAt: Date.now(),
          models: [
            { modelId: "gemini-4-neon-high", contextWindow: 1_000_000 },
            { modelId: "claude-opus-4-6-high", contextWindow: 200_000, sawQuota: true },
          ],
        },
      ],
    ]);

    const catalog = buildModelCatalog(fakeCtx, externalSnapshots);
    expect(catalog.entries.map((e) => e.modelRef)).toEqual([
      "pi:kimi-coding-2nd/k3",
      "pi:qwen-local/qwen3.8-flash",
      "agy:gemini-4-neon-high",
      "agy:claude-opus-4-6-high",
    ]);
    expect(catalog.entries.find((e) => e.modelRef === "pi:qwen-local/qwen3.8-flash")?.localFree).toBe(true);
    expect(catalog.entries.find((e) => e.modelRef === "agy:claude-opus-4-6-high")?.sawQuota).toBe(true);

    expect(parseModelRef("pi:kimi-coding-2nd/k3")).toEqual({
      engine: "pi",
      provider: "kimi-coding-2nd",
      modelId: "k3",
      canonical: "pi:kimi-coding-2nd/k3",
    });
    expect(validateAndResolveModelRef("agy:gemini-4-neon-high", fakeCtx, externalSnapshots)).toEqual({
      engine: "agy",
      runtimeId: "agy",
      modelId: "gemini-4-neon-high",
      canonical: "agy:gemini-4-neon-high",
    });
    expect(() => validateAndResolveModelRef("agy:made-up-model", fakeCtx, externalSnapshots)).toThrow(/unavailable/u);
    expect(() => validateAndResolveModelRef("pi:fake/model", fakeCtx, externalSnapshots)).toThrow(/unavailable/u);
  });

  it("enforces immutable reviewer verdicts and detects false-completion samples", () => {
    const store = new ReviewerVerdictStore();
    const samples = [
      '```json\n{"verdict":"fail","score":0.1,"blocking_issues":["target file untouched"],"non_blocking_issues":[],"evidence_checked":["git diff empty"],"recommended_next_step":"revise"}\n```',
      '{"verdict":"fail","score":0.2,"blocking_issues":["test still fails"],"non_blocking_issues":[],"evidence_checked":["vitest log"],"recommended_next_step":"revise"}',
      '{"verdict":"fail","score":0.0,"blocking_issues":["function stubbed with TODO"],"non_blocking_issues":[],"evidence_checked":["src/foo.ts"],"recommended_next_step":"revise"}',
    ];
    let detected = 0;
    samples.forEach((raw, idx) => {
      const parsed = parseReviewerVerdict(raw);
      expect(parsed).toBeDefined();
      if (!parsed) throw new Error("expected verdict");
      if (parsed.verdict === "fail") detected += 1;
      store.recordFromReviewer({
        messageId: `msg_rev_${idx}`,
        taskId: `task_${idx}`,
        senderSessionId: "sess_reviewer_1",
        senderRole: "reviewer",
        verdict: parsed,
        recordedAt: new Date().toISOString(),
      });
    });
    expect(detected).toBe(3);

    const firstParsed = parseReviewerVerdict(samples[0] ?? "");
    expect(firstParsed).toBeDefined();
    if (!firstParsed) throw new Error("expected first verdict");
    // Lead or implementer cannot forge or overwrite a verdict.
    expect(() =>
      store.recordFromReviewer({
        messageId: "msg_rev_0",
        taskId: "task_0",
        senderSessionId: "sess_reviewer_1",
        senderRole: "reviewer",
        verdict: firstParsed,
        recordedAt: new Date().toISOString(),
      }),
    ).toThrow(/immutable/u);
    expect(() =>
      store.recordFromReviewer({
        messageId: "msg_lead_forge",
        taskId: "task_0",
        senderSessionId: "sess_lead",
        senderRole: "lead",
        verdict: {
          verdict: "pass",
          score: 1,
          blocking_issues: [],
          non_blocking_issues: [],
          evidence_checked: [],
          recommended_next_step: "accept",
        },
        recordedAt: new Date().toISOString(),
      }),
    ).toThrow(/Protocol violation/u);

    const envelopeText = formatReviewerTaskEnvelope("Verify feature X", {
      contextFiles: ["/proj/docs/spec.md"],
      readableDirs: ["/proj/assets"],
    });
    expect(envelopeText).toContain("/proj/docs/spec.md");
    expect(envelopeText).toContain("/proj/assets");
    expect(envelopeText).toContain("Independent Read-Only Reviewer Contract");
  });

  it("preserves role, profile, runtime, and readableDirs across launch envelope and G1->G2 worker lineage", async () => {
    const projectDir = await makeTempDir("pi-swarm-p2-lineage-");
    const env = launchEnvelopeEnvironment({
      invite: "piagentswarm:v1:abc",
      parentSessionId: "sess_lead",
      launchId: "launch_1",
      kickoffCapability: "kickoff_1",
      acceptsRequests: false,
      role: "reviewer",
      profile: "pcb",
      runtime: "agy",
      runtimeModel: "gemini-4-neon-high",
      readableDirs: [projectDir],
    });
    const parsed = consumeLaunchEnvelope({ ...env });
    expect(parsed?.role).toBe("reviewer");
    expect(parsed?.profile).toBe("pcb");
    expect(parsed?.runtime).toBe("agy");
    expect(parsed?.runtimeModel).toBe("gemini-4-neon-high");
    expect(parsed?.readableDirs).toEqual([projectDir]);

    await initializeWorkerLineage({
      projectRoot: projectDir,
      launch: {
        lineageId: "lin_p2",
        generation: 1,
        replacementCount: 0,
        policy: { taskProfile: "long", maxContextPercent: 50, maxReplacements: 3 },
      },
      leaderSessionId: "sess_lead",
      workerSessionId: "sess_w1",
      specification: {
        cwd: projectDir,
        model: "agy:gemini-4-neon-high",
        allowRequests: false,
        role: "implementer",
        profile: "write",
        readableDirs: [projectDir],
      },
    });
    const reloaded = await readWorkerLineage(projectDir, "lin_p2");
    expect(reloaded.launch.role).toBe("implementer");
    expect(reloaded.launch.profile).toBe("write");
    expect(reloaded.launch.model).toBe("agy:gemini-4-neon-high");
    expect(reloaded.launch.readableDirs).toEqual([projectDir]);
  });
});
