import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  computeFileSha256,
  parseStructuredHandoffHeader,
  publishWorkerHandoff,
  verifyWorkerHandoffReadable,
  type WorkerHandoffContent,
} from "../src/context-recycling.js";
import { DEFAULT_LEDGER_SETTINGS, ledgerFilePathForDate, SwarmLedger } from "../src/ledger.js";
import {
  loadProjectOrgConfig,
  orgConfigPathForProject,
  validateOrgDocument,
  validateSemanticEnvelopeRouting,
} from "../src/org.js";
import { detectProjectProfileHints, loadProfileCatalog } from "../src/profiles.js";
import { parseReviewerVerdict, ReviewerVerdictStore } from "../src/reviewer.js";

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

function baseHandoff(overrides: Partial<WorkerHandoffContent> = {}): WorkerHandoffContent {
  return {
    originalObjective: "Design controller PCB and enclosure",
    currentState: "PCB layout exported",
    completedWork: "Generated BOM.csv and board.step",
    remainingWork: "Design enclosure in SolidCraft",
    modifiedFiles: "hardware/BOM.csv, cad/exports/board.step",
    verification: "DRC clean, STEP geometry verified",
    decisions: "4-layer stackup with USB-C",
    blocker: "None",
    nextAction: "Import board.step into SolidCraft enclosure assembly",
    artifacts: ["hardware/BOM.csv", "cad/exports/board.step"],
    ...overrides,
  };
}

describe("Phase 6 (S7 + S3) org.json Cross-Vertical Team + Artifact Hash Handoff E2E", () => {
  it("enforces S3 structured handoff evidence existence and SHA-256 hash integrity while preserving legacy fallback", async () => {
    const projectRoot = await makeTempDir("pi-swarm-p6-s3-");
    await mkdir(join(projectRoot, "hardware"), { recursive: true });
    await mkdir(join(projectRoot, "cad", "exports"), { recursive: true });
    const bomPath = join(projectRoot, "hardware", "BOM.csv");
    const stepPath = join(projectRoot, "cad", "exports", "board.step");
    await writeFile(bomPath, "Ref,Part\nU1,ESP32-S3\n", "utf8");
    await writeFile(stepPath, "ISO-10303-21;\nEND-ISO-10303-21;\n", "utf8");

    const bomHash = await computeFileSha256(bomPath);
    const stepHash = await computeFileSha256(stepPath);

    // 1. Valid S3 handoff with real evidence + SHA-256 passes publish and successor verification
    const published = await publishWorkerHandoff({
      projectRoot,
      lineageId: "lin_hw_1",
      generation: 1,
      leaderSessionId: "sess_lead",
      policy: { taskProfile: "long", maxContextPercent: 50, maxReplacements: 3 },
      launch: { cwd: projectRoot, allowRequests: false, role: "implementer", profile: "pcb" },
      nextAction: "Import board.step into SolidCraft",
      content: baseHandoff({
        structuredHeader: {
          task_id: "hw_task_1",
          generation: 1,
          status: "handoff",
          nextAction: "Import board.step into SolidCraft",
          facts: { boardOutlineMm: [65, 42] },
          evidence: [
            { type: "artifact", ref: "hardware/BOM.csv", hash: bomHash },
            { type: "artifact", ref: "cad/exports/board.step", hash: stepHash },
          ],
        },
      }),
    });

    const markdown = await readFile(published.handoffPath, "utf8");
    const parsedHeader = parseStructuredHandoffHeader(markdown);
    expect(parsedHeader?.task_id).toBe("hw_task_1");
    expect(parsedHeader?.evidence).toHaveLength(2);

    await expect(
      verifyWorkerHandoffReadable(projectRoot, {
        lineageId: "lin_hw_1",
        generation: 2,
        replacementCount: 1,
        policy: { taskProfile: "long", maxContextPercent: 50, maxReplacements: 3 },
        handoffPath: published.handoffPath,
      }),
    ).resolves.toBeUndefined();

    // 2. Tampering with an artifact on disk causes successor verification to fail on hash mismatch
    await writeFile(stepPath, "TAMPERED-STEP-DATA\n", "utf8");
    await expect(
      verifyWorkerHandoffReadable(projectRoot, {
        lineageId: "lin_hw_1",
        generation: 2,
        replacementCount: 1,
        policy: { taskProfile: "long", maxContextPercent: 50, maxReplacements: 3 },
        handoffPath: published.handoffPath,
      }),
    ).rejects.toThrow(/hash mismatch/u);

    // 3. Dangling evidence ref (non-existent file) is rejected at publish time
    await expect(
      publishWorkerHandoff({
        projectRoot,
        lineageId: "lin_hw_bad",
        generation: 1,
        leaderSessionId: "sess_lead",
        policy: { taskProfile: "short", maxContextPercent: 50, maxReplacements: 1 },
        launch: { cwd: projectRoot, allowRequests: false },
        nextAction: "check missing",
        content: baseHandoff({
          artifacts: [],
          structuredHeader: {
            task_id: "hw_bad",
            status: "handoff",
            nextAction: "check missing",
            evidence: [{ type: "file", ref: "does/not/exist.csv" }],
          },
        }),
      }),
    ).rejects.toThrow(/does not exist on disk/u);

    // 4. Legacy 10-section handoff without structuredHeader still works seamlessly
    const legacy = await publishWorkerHandoff({
      projectRoot,
      lineageId: "lin_legacy",
      generation: 1,
      leaderSessionId: "sess_lead",
      policy: { taskProfile: "short", maxContextPercent: 50, maxReplacements: 1 },
      launch: { cwd: projectRoot, allowRequests: false },
      nextAction: "continue",
      content: baseHandoff({ artifacts: [] }),
    });
    const legacyMd = await readFile(legacy.handoffPath, "utf8");
    expect(parseStructuredHandoffHeader(legacyMd)).toBeUndefined();
  });

  it("loads org.json cross-vertical team, detects project hints, enforces 3 routing laws, and traces full 2-stage relay + reviewer verdict in ledger", async () => {
    const projectRoot = await makeTempDir("pi-swarm-p6-org-");
    const profilesDir = join(projectRoot, ".test-profiles");
    await mkdir(profilesDir, { recursive: true });
    await writeFile(
      join(profilesDir, "pcb.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "pcb",
        summary: "PCB design",
        detect: { extensions: [".eprj"], markers: [] },
      }),
    );
    await writeFile(
      join(profilesDir, "3d.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "3d",
        summary: "3D CAD",
        detect: { extensions: [".step"], markers: [] },
      }),
    );
    await writeFile(join(projectRoot, "main.eprj"), "dummy", "utf8");
    await writeFile(join(projectRoot, "enclosure.step"), "dummy", "utf8");

    // 1. Deterministic project profile hints
    const catalog = loadProfileCatalog({ profilesDir });
    const hints = detectProjectProfileHints(projectRoot, catalog);
    expect(hints.map((h) => h.profileId).sort()).toEqual(["3d", "pcb"]);

    // 2. Reject org.json containing forbidden cwd field
    expect(() =>
      validateOrgDocument({
        roles: { bad: { role: "implementer", profile: "pcb", cwd: "/tmp" } },
      }),
    ).toThrow(/forbids working-directory key "cwd"/u);

    // 3. Write hardware cross-vertical org.json
    const orgPath = orgConfigPathForProject(projectRoot);
    await mkdir(join(projectRoot, ".pi", "agent-swarm"), { recursive: true });
    await writeFile(
      orgPath,
      JSON.stringify(
        {
          schemaVersion: 1,
          version: "hw-team-v1",
          strictTaskId: true,
          roles: {
            lead: { role: "lead", profile: "default", maxChildren: 4 },
            "pcb-eng": { role: "implementer", profile: "pcb", readableDirs: ["docs/specs"] },
            "mech-eng": { role: "implementer", profile: "3d", readableDirs: ["docs/specs", "cad/exports"] },
            "hw-reviewer": { role: "reviewer", profile: "pcb", readableDirs: ["docs/specs"] },
            "doc-writer": { role: "implementer", profile: "write", readableDirs: ["docs"] },
          },
        },
        null,
        2,
      ),
    );
    const loaded = loadProjectOrgConfig(projectRoot);
    expect(loaded.source).toBe("project");
    expect(loaded.config.version).toBe("hw-team-v1");
    expect(Object.keys(loaded.config.roles)).toEqual(["lead", "pcb-eng", "mech-eng", "hw-reviewer", "doc-writer"]);

    // 4. Enforce three semantic routing laws + strictTaskId
    expect(() =>
      validateSemanticEnvelopeRouting({
        envelope: undefined,
        fromRole: "lead",
        toRole: "implementer",
        strictTaskId: true,
      }),
    ).toThrow(/task_id is required/u);
    expect(() =>
      validateSemanticEnvelopeRouting({
        envelope: { intent: "assign", task_id: "t1" },
        fromRole: "implementer",
        toRole: "lead",
        strictTaskId: true,
      }),
    ).toThrow(/strictly downward/u);
    expect(() =>
      validateSemanticEnvelopeRouting({
        envelope: { intent: "evidence", task_id: "t1" },
        fromRole: "lead",
        toRole: "implementer",
        strictTaskId: true,
      }),
    ).toThrow(/strictly upward/u);
    expect(() =>
      validateSemanticEnvelopeRouting({
        envelope: { intent: "verdict", task_id: "t1" },
        fromRole: "implementer",
        toRole: "lead",
        strictTaskId: true,
      }),
    ).toThrow(/reviewer -> lead/u);
    expect(() =>
      validateSemanticEnvelopeRouting({
        envelope: { intent: "verdict", task_id: "t1" },
        fromRole: "reviewer",
        toRole: "lead",
        strictTaskId: true,
      }),
    ).not.toThrow();

    // 5. Full two-stage relay (pcb-eng [pi] -> mech-eng [agy] -> hw-reviewer [agy]) traced to ledger
    const ledger = new SwarmLedger(() => Date.UTC(2026, 11, 4, 1, 0, 0));
    const verdictStore = new ReviewerVerdictStore();
    const orgVersion = loaded.config.version;

    ledger.record(projectRoot, DEFAULT_LEDGER_SETTINGS, {
      event: "spawn_requested",
      task_id: "relay_1",
      org_version: orgVersion,
      role: "implementer",
      profile: "pcb",
      engine: "pi",
      model: "pi:kimi-coding-2nd/k3",
      direction: "right",
      allowRequests: false,
      contextRecycling: false,
    });
    ledger.record(projectRoot, DEFAULT_LEDGER_SETTINGS, {
      event: "handoff_published",
      task_id: "relay_1",
      org_version: orgVersion,
      role: "implementer",
      profile: "pcb",
      engine: "pi",
      model: "pi:kimi-coding-2nd/k3",
      generation: 1,
      lineage_id: "lin_relay_1",
    });
    ledger.record(projectRoot, DEFAULT_LEDGER_SETTINGS, {
      event: "spawn_requested",
      task_id: "relay_1",
      org_version: orgVersion,
      role: "implementer",
      profile: "3d",
      engine: "agy",
      model: "agy:gemini-4-neon-high",
      direction: "down",
      allowRequests: false,
      contextRecycling: false,
    });
    const verdict = parseReviewerVerdict(
      '{"verdict":"pass","score":0.95,"blocking_issues":[],"non_blocking_issues":[],"evidence_checked":["hardware/BOM.csv","cad/exports/board.step"],"recommended_next_step":"accept"}',
    );
    expect(verdict).toBeDefined();
    if (!verdict) throw new Error("expected verdict");
    verdictStore.recordFromReviewer({
      messageId: "msg_verdict_1",
      taskId: "relay_1",
      senderSessionId: "sess_hw_rev",
      senderRole: "reviewer",
      verdict,
      recordedAt: new Date(Date.UTC(2026, 11, 4, 1, 0, 0)).toISOString(),
    });
    ledger.record(projectRoot, DEFAULT_LEDGER_SETTINGS, {
      event: "verdict",
      task_id: "relay_1",
      org_version: orgVersion,
      role: "reviewer",
      profile: "pcb",
      engine: "agy",
      model: "agy:claude-opus-4-6-high",
      verdict: verdict.verdict,
      source: "sess_hw_rev",
      score: verdict.score,
    });
    await ledger.flush();

    const ledgerContent = await readFile(
      ledgerFilePathForDate(projectRoot, new Date(Date.UTC(2026, 11, 4, 1, 0, 0))),
      "utf8",
    );
    const records = ledgerContent
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(records).toHaveLength(4);
    expect(records.every((r) => r.org_version === "hw-team-v1")).toBe(true);
    expect(records.map((r) => r.engine)).toEqual(["pi", "pi", "agy", "agy"]);
    expect(records[3]?.verdict).toBe("pass");
  });
});
