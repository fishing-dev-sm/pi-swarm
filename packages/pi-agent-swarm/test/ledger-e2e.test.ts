import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import {
  DEFAULT_LEDGER_SETTINGS,
  ledgerDirectoryForProject,
  ledgerFilePathForDate,
  SwarmLedger,
  sanitizeLedgerRecord,
} from "../src/ledger.js";

const tempDirs: string[] = [];

async function makeProjectDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pi-swarm-ledger-e2e-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("Phase 1 (S0) JSONL Ledger E2E", () => {
  it("records a complete spawn -> task_sent -> handoff -> reply -> run_completed timeline with 0700 dir and zero secret leakage", async () => {
    const projectDir = await makeProjectDir();
    let clock = Date.UTC(2026, 11, 4, 0, 15, 0);
    const ledger = new SwarmLedger(() => {
      clock += 250;
      return clock;
    });

    const taskId = "launch_e2e_001";
    ledger.record(projectDir, DEFAULT_LEDGER_SETTINGS, {
      event: "spawn_requested",
      task_id: taskId,
      role: "implementer",
      profile: "pcb",
      engine: "pi",
      model: "kimi-coding-2nd/k3",
      direction: "right",
      allowRequests: false,
      contextRecycling: true,
    });
    ledger.record(projectDir, DEFAULT_LEDGER_SETTINGS, {
      event: "spawn_ready",
      task_id: taskId,
      role: "implementer",
      profile: "pcb",
      engine: "pi",
      model: "kimi-coding-2nd/k3",
      session_id: "sess_child_1",
      ready_ms: 420,
    });
    ledger.record(projectDir, DEFAULT_LEDGER_SETTINGS, {
      event: "task_sent",
      task_id: taskId,
      role: "implementer",
      profile: "pcb",
      engine: "pi",
      model: "kimi-coding-2nd/k3",
      chars: 128,
      mode: "kickoff",
    });
    ledger.record(projectDir, DEFAULT_LEDGER_SETTINGS, {
      event: "handoff_published",
      task_id: taskId,
      role: "implementer",
      profile: "pcb",
      engine: "pi",
      model: "kimi-coding-2nd/k3",
      generation: 1,
      lineage_id: "lineage_001",
    });
    ledger.record(projectDir, DEFAULT_LEDGER_SETTINGS, {
      event: "reply",
      task_id: taskId,
      role: "implementer",
      profile: "pcb",
      engine: "pi",
      model: "kimi-coding-2nd/k3",
      chars: 64,
      mode: "reply",
    });
    ledger.record(projectDir, DEFAULT_LEDGER_SETTINGS, {
      event: "run_completed",
      task_id: taskId,
      role: "implementer",
      profile: "pcb",
      engine: "pi",
      model: "kimi-coding-2nd/k3",
      tokens: 1850,
      wallclock_ms: 1500,
      cost_usd: 0.012,
      stop_reason: "completed",
      usage: { inputTokens: 1200, outputTokens: 650, totalTokens: 1850, costUsd: 0.012 },
    });

    await ledger.flush();

    const ledgerDir = ledgerDirectoryForProject(projectDir);
    const dirStat = await stat(ledgerDir);
    expect(dirStat.mode & 0o777).toBe(0o700);

    const filePath = ledgerFilePathForDate(projectDir, new Date(clock));
    const raw = await readFile(filePath, "utf8");
    // Sensitive keys must never appear anywhere in the JSONL output.
    expect(/"(invite|prompt|body)"/u.test(raw)).toBe(false);

    const rows = raw
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(rows.map((r) => r.event)).toEqual([
      "spawn_requested",
      "spawn_ready",
      "task_sent",
      "handoff_published",
      "reply",
      "run_completed",
    ]);
    for (const row of rows) {
      expect(row.task_id).toBe(taskId);
      expect(row.profile).toBe("pcb");
      expect(row.engine).toBe("pi");
      expect(row.model).toBe("kimi-coding-2nd/k3");
    }
    const completed = rows[rows.length - 1];
    expect(completed?.tokens).toBe(1850);
    expect(completed?.wallclock_ms).toBe(1500);
  });

  it("rejects forbidden sensitive keys and secret patterns before writing", () => {
    expect(() => sanitizeLedgerRecord({ event: "task_sent", invite: "piagentswarm:v1:abc" })).toThrow(/forbids/u);
    expect(() => sanitizeLedgerRecord({ event: "task_sent", prompt: "secret instructions" })).toThrow(/forbids/u);
    expect(() => sanitizeLedgerRecord({ event: "task_sent", body: "raw user text" })).toThrow(/forbids/u);
    expect(() => sanitizeLedgerRecord({ event: "task_sent", summary: "piagentswarm:v1:leak" })).toThrow(/secret/u);
  });

  it("performs zero filesystem side effects when disabled and archives expired JSONL files to .jsonl.gz", async () => {
    const disabledDir = await makeProjectDir();
    const disabledLedger = new SwarmLedger();
    disabledLedger.record(
      disabledDir,
      { enabled: false, retentionDays: 30 },
      {
        event: "spawn_requested",
        task_id: "t_disabled",
        role: "implementer",
        model: "unknown",
        direction: "right",
        allowRequests: false,
        contextRecycling: false,
      },
    );
    await disabledLedger.flush();
    await expect(stat(ledgerDirectoryForProject(disabledDir))).rejects.toThrow();

    const archiveDir = await makeProjectDir();
    const ledgerDir = ledgerDirectoryForProject(archiveDir);
    await mkdir(ledgerDir, { recursive: true, mode: 0o700 });
    const oldFile = join(ledgerDir, "20200101.jsonl");
    const sampleLine = '{"event":"spawn_requested","task_id":"old"}\n';
    await writeFile(oldFile, sampleLine, { mode: 0o600 });

    const ledger = new SwarmLedger(() => Date.UTC(2026, 11, 4, 0, 0, 0));
    const archived = await ledger.archiveNow(archiveDir, { enabled: true, retentionDays: 30 });
    expect(archived).toBe(1);
    await expect(stat(oldFile)).rejects.toThrow();
    const gzBuffer = await readFile(`${oldFile}.gz`);
    expect(gunzipSync(gzBuffer).toString("utf8")).toBe(sampleLine);
  });
});
