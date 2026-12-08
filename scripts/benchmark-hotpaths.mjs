#!/usr/bin/env node

import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { release, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const DEFAULT_RUNS = 7;
const DEFAULT_WARMUP = 2;
const REPO_ROOT = resolve(import.meta.dirname, "..");

export async function main(args = process.argv.slice(2)) {
  const options = parseArgs(args);
  if (options.help) {
    printHelp();
    return;
  }

  const cacheRoot = join(REPO_ROOT, "node_modules", ".cache");
  await mkdir(cacheRoot, { recursive: true });
  const bundleDir = await mkdtemp(join(cacheRoot, "pi-swarm-hotpaths-bundle-"));
  const fixtureDir = await mkdtemp(join(tmpdir(), "pi-swarm-hotpaths-fixture-"));
  try {
    const mod = await loadSwarmModules(bundleDir);
    const benchmarks = await runAllBenchmarks(mod, fixtureDir, options);
    const report = {
      protocolVersion: 1,
      measuredAt: new Date().toISOString(),
      runs: options.runs,
      warmup: options.warmup,
      environment: {
        platform: process.platform,
        release: release(),
        arch: process.arch,
        node: process.version,
      },
      benchmarks,
    };

    if (options.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      printTable(report);
    }
  } finally {
    await rm(fixtureDir, { recursive: true, force: true }).catch(() => undefined);
    await rm(bundleDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function loadSwarmModules(bundleDir) {
  const entrySource = [
    `export * as settings from ${JSON.stringify(join(REPO_ROOT, "packages/pi-agent-swarm/src/settings.ts"))};`,
    `export * as profiles from ${JSON.stringify(join(REPO_ROOT, "packages/pi-agent-swarm/src/profiles.ts"))};`,
    `export * as org from ${JSON.stringify(join(REPO_ROOT, "packages/pi-agent-swarm/src/org.ts"))};`,
    `export * as protocol from ${JSON.stringify(join(REPO_ROOT, "packages/pi-agent-swarm/src/protocol.ts"))};`,
    `export * as transport from ${JSON.stringify(join(REPO_ROOT, "packages/pi-agent-swarm/src/transport.ts"))};`,
    `export * as runtimeDirectory from ${JSON.stringify(join(REPO_ROOT, "packages/pi-agent-swarm/src/runtime-directory.ts"))};`,
    `export * as ledger from ${JSON.stringify(join(REPO_ROOT, "packages/pi-agent-swarm/src/ledger.ts"))};`,
  ].join("\n");

  const outfile = join(bundleDir, "swarm-modules.mjs");
  await build({
    stdin: {
      contents: entrySource,
      resolveDir: REPO_ROOT,
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node22",
    outfile,
    packages: "external",
    logLevel: "silent",
  });

  return import(pathToFileURL(outfile).href);
}

async function runAllBenchmarks(mod, fixtureDir, options) {
  const results = [];

  results.push(await benchSettingsGet(mod, options));
  results.push(await benchProfileCatalog(mod, fixtureDir, options));
  results.push(await benchOrgConfig(mod, fixtureDir, options));
  results.push(await benchManifestScan(mod, fixtureDir, options));
  results.push(await benchReplayWindow(mod, options));
  results.push(await benchJsonlDecoder(mod, options));
  results.push(await benchValidateMessage(mod, options));
  results.push(await benchLedgerRecord(mod, fixtureDir, options));
  results.push(await benchRuntimeDirectory(mod, options));

  return results;
}

async function measureBenchmark({ name, description, opsPerRun, runs, warmup, run }) {
  for (let i = 0; i < warmup; i += 1) {
    await run(i, true);
  }
  const durationsMs = [];
  for (let i = 0; i < runs; i += 1) {
    const start = performance.now();
    await run(i, false);
    durationsMs.push(performance.now() - start);
  }
  const medianMs = median(durationsMs);
  const minMs = Math.min(...durationsMs);
  const maxMs = Math.max(...durationsMs);
  const usPerOp = (medianMs * 1_000) / opsPerRun;
  const opsPerSec = medianMs > 0 ? (opsPerRun / medianMs) * 1_000 : Number.POSITIVE_INFINITY;
  return {
    name,
    description,
    opsPerRun,
    medianMs: round(medianMs, 4),
    minMs: round(minMs, 4),
    maxMs: round(maxMs, 4),
    usPerOp: round(usPerOp, 4),
    opsPerSec: Math.round(opsPerSec),
  };
}

async function benchSettingsGet(mod, options) {
  const runtime = mod.settings.createInMemorySwarmSettingsRuntime({
    autoName: true,
    reviewPolicy: "required",
    allowedProfiles: ["pcb", "pcb_qc"],
    workerPiArgs: ["--custom-flag=1"],
  });
  const opsPerRun = 20_000;
  let sink = 0;
  return measureBenchmark({
    name: "settings-get",
    description: "SwarmSettingsRuntime.get() hot read",
    opsPerRun,
    runs: options.runs,
    warmup: options.warmup,
    run: () => {
      for (let i = 0; i < opsPerRun; i += 1) {
        const snapshot = runtime.get();
        sink += snapshot.settings.budget.maxChildren;
      }
      if (sink < 0) throw new Error("unreachable");
    },
  });
}

async function benchProfileCatalog(mod, fixtureDir, options) {
  const profilesDir = join(fixtureDir, "profiles-20");
  await mkdir(profilesDir, { recursive: true });
  for (let i = 0; i < 20; i += 1) {
    const isQc = i % 2 === 1;
    const baseIdx = Math.floor(i / 2);
    const id = isQc ? `domain_${baseIdx}_qc` : `domain_${baseIdx}`;
    const doc = {
      schemaVersion: 1,
      id,
      summary: `Deterministic benchmark profile ${id} with domain metadata`,
      budgetTier: i % 4 === 0 ? "heavy" : "standard",
      orchestration: "standard",
      detect: {
        extensions: [`.ext${baseIdx}`, `.alt${baseIdx}`],
        markers: [`marker_${baseIdx}.toml`],
      },
      mcpProfiles: isQc ? [] : [`mcp_${baseIdx}`],
      skills: [],
      extraExtensions: [],
      readonlyOverlay: { mcpProfiles: [], skills: [] },
      resources: isQc ? [] : [{ id: `gui:tool_${baseIdx}`, concurrency: 1 }],
      ...(isQc ? {} : { reviewerProfile: `domain_${baseIdx}_qc` }),
    };
    await writeFile(join(profilesDir, `${id}.json`), JSON.stringify(doc), "utf8");
  }

  const opsPerRun = 100;
  let sink = 0;
  return measureBenchmark({
    name: "profile-catalog",
    description: "loadProfileCatalog() on 20 profile JSON files",
    opsPerRun,
    runs: options.runs,
    warmup: options.warmup,
    run: () => {
      for (let i = 0; i < opsPerRun; i += 1) {
        const catalog = mod.profiles.loadProfileCatalog({ profilesDir });
        sink += catalog.profiles.size;
      }
      if (sink < 0) throw new Error("unreachable");
    },
  });
}

async function benchOrgConfig(mod, fixtureDir, options) {
  const projectDir = join(fixtureDir, "org-project");
  const orgDir = join(projectDir, ".pi", "agent-swarm");
  await mkdir(orgDir, { recursive: true });
  await writeFile(
    join(orgDir, "org.json"),
    JSON.stringify({
      schemaVersion: 1,
      version: "v2-bench",
      strictTaskId: true,
      reviewPolicy: "required",
      roles: {
        lead: { id: "lead", role: "lead", profile: "default", maxChildren: 4 },
        impl: { id: "impl", role: "implementer", profile: "default", readableDirs: ["docs"] },
        rev: { id: "rev", role: "reviewer", profile: "default" },
        res: { id: "res", role: "researcher", profile: "default" },
      },
      edges: [
        { from: "lead", to: "impl", allowedIntents: ["assign"] },
        { from: "impl", to: "lead", allowedIntents: ["evidence"] },
        { from: "rev", to: "lead", allowedIntents: ["verdict"] },
      ],
    }),
    "utf8",
  );

  const opsPerRun = 1_000;
  let sink = 0;
  return measureBenchmark({
    name: "org-config",
    description: "loadProjectOrgConfig() repeated read",
    opsPerRun,
    runs: options.runs,
    warmup: options.warmup,
    run: () => {
      for (let i = 0; i < opsPerRun; i += 1) {
        const loaded = mod.org.loadProjectOrgConfig(projectDir);
        sink += loaded.config.edges.length;
      }
      if (sink < 0) throw new Error("unreachable");
    },
  });
}

async function benchManifestScan(mod, fixtureDir, options) {
  const baseDirectory = await mkdtemp("/tmp/pi-swarm-bench-tr-");
  const servers = [];
  const group = mod.protocol.createGroup(Buffer.alloc(32, 0x42));
  const localTransport = new mod.transport.SwarmTransport({
    group,
    baseDirectory,
    peer: {
      protocolVersion: mod.protocol.SWARM_PROTOCOL_VERSION,
      sessionId: "bench-lead",
      cwd: fixtureDir,
      pid: process.pid,
      acceptsRequests: true,
    },
    onMessage: () => undefined,
  });

  try {
    await localTransport.start();
    const groupDir = localTransport.endpointManifest.directory;

    // Publish 20 signed peer manifests with valid 0600 sockets
    for (let i = 1; i <= 20; i += 1) {
      const endpointId = i.toString(16).padStart(24, "0");
      const paths = mod.runtimeDirectory.createEndpointPaths(groupDir, endpointId);
      const server = createServer();
      await new Promise((res, rej) => {
        server.once("error", rej);
        server.listen(paths.socketPath, () => {
          server.off("error", rej);
          res();
        });
      });
      servers.push(server);
      await chmod(paths.socketPath, 0o600);
      await mod.runtimeDirectory.publishManifest(
        paths.manifestPath,
        mod.protocol.createSignedEndpointManifest(
          {
            groupId: group.id,
            endpointId,
            sessionId: `peer-session-${i}`,
            socketName: `${endpointId}.sock`,
            pid: process.pid,
            publishedAt: 1_800_000_000_000,
          },
          group.secret,
        ),
      );
    }

    const opsPerRun = 50;
    let sink = 0;
    return await measureBenchmark({
      name: "manifest-scan",
      description: "SwarmTransport.readManifests() scanning 20 signed peers",
      opsPerRun,
      runs: options.runs,
      warmup: options.warmup,
      run: async () => {
        for (let i = 0; i < opsPerRun; i += 1) {
          const result = await localTransport.readManifests();
          sink += result.records.length;
        }
        if (sink < 0) throw new Error("unreachable");
      },
    });
  } finally {
    await localTransport.stop().catch(() => undefined);
    await Promise.allSettled(
      servers.map(
        (srv) =>
          new Promise((res) => {
            srv.close(() => res());
          }),
      ),
    );
    await rm(baseDirectory, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function benchReplayWindow(mod, options) {
  const capacity = 2_048;
  const ttlMs = 120_000;
  const opsPerRun = 4_000;
  const keys = Array.from({ length: capacity + opsPerRun }, (_, i) => `sess:ep:req_${i}:nonce_${i}`);

  let sink = 0;
  return measureBenchmark({
    name: "replay-window",
    description: "ReplayWindow.has/record at full window (N=2048)",
    opsPerRun,
    runs: options.runs,
    warmup: options.warmup,
    run: () => {
      const replay = new mod.protocol.ReplayWindow(capacity, ttlMs);
      let t = 1_800_000_000_000;
      for (let i = 0; i < capacity; i += 1) {
        replay.record(keys[i], t);
        t += 1;
      }
      for (let i = 0; i < opsPerRun; i += 1) {
        const key = keys[capacity + i];
        if (!replay.has(key, t)) {
          replay.record(key, t);
          sink += 1;
        }
        t += 1;
      }
      if (sink < 0) throw new Error("unreachable");
    },
  });
}

async function benchJsonlDecoder(mod, options) {
  const payload = JSON.stringify({
    version: 3,
    kind: "message",
    body: "x".repeat(16_000),
  });
  const frameBuf = Buffer.from(`${payload}\n`, "utf8");
  const chunkSize = 64;
  const chunks = [];
  for (let offset = 0; offset < frameBuf.length; offset += chunkSize) {
    chunks.push(frameBuf.subarray(offset, Math.min(offset + chunkSize, frameBuf.length)));
  }

  const opsPerRun = 50; // 50 full 16KB frames (~12,500 fragmented pushes)
  let decodedCount = 0;
  return measureBenchmark({
    name: "jsonl-decoder",
    description: "JsonLineDecoder.push() 16KB frame in 64B fragments",
    opsPerRun,
    runs: options.runs,
    warmup: options.warmup,
    run: () => {
      const decoder = new mod.protocol.JsonLineDecoder({
        onValue: () => {
          decodedCount += 1;
        },
        onError: (err) => {
          throw err;
        },
      });
      for (let i = 0; i < opsPerRun; i += 1) {
        for (const chunk of chunks) {
          decoder.push(chunk);
        }
      }
      if (decodedCount < 0) throw new Error("unreachable");
    },
  });
}

async function benchValidateMessage(mod, options) {
  const now = 1_800_000_000_000;
  const sampleMessage = {
    id: "msg_bench_1234567890",
    fromSessionId: "sess_lead_0001",
    fromName: "LEADER",
    fromCwd: "/home/sim/code/pi-swarm",
    toSessionId: "sess_worker_0001",
    mode: "request",
    text: "Implement hotpath optimization and verify invariants.",
    issuedAt: now,
    expiresAt: now + 120_000,
    launchId: "launch_0001",
  };
  const opsPerRun = 20_000;
  let sink = 0;
  return measureBenchmark({
    name: "validate-message",
    description: "validateMessage() high-frequency validation",
    opsPerRun,
    runs: options.runs,
    warmup: options.warmup,
    run: () => {
      for (let i = 0; i < opsPerRun; i += 1) {
        const msg = mod.protocol.validateMessage(sampleMessage);
        sink += msg.text.length;
      }
      if (sink < 0) throw new Error("unreachable");
    },
  });
}

async function benchLedgerRecord(mod, fixtureDir, options) {
  const opsPerRun = 500;
  const settings = { enabled: true, retentionDays: 30 };
  const sampleEvent = {
    event: "task_sent",
    task_id: "launch_bench_001",
    role: "implementer",
    profile: "default",
    engine: "pi",
    model: "pi:anthropic/claude",
    chars: 256,
    mode: "notify",
  };

  let runIndex = 0;
  return measureBenchmark({
    name: "ledger-record",
    description: "SwarmLedger.record() x500 + flush()",
    opsPerRun,
    runs: options.runs,
    warmup: options.warmup,
    run: async () => {
      runIndex += 1;
      const projectDir = join(fixtureDir, `ledger-run-${runIndex}`);
      await mkdir(projectDir, { recursive: true });
      const clock = Date.UTC(2026, 11, 8, 12, 0, 0);
      const ledger = new mod.ledger.SwarmLedger(() => clock);
      for (let i = 0; i < opsPerRun; i += 1) {
        ledger.record(projectDir, settings, sampleEvent);
      }
      await ledger.flush();
    },
  });
}

async function benchRuntimeDirectory(mod, options) {
  const baseDirectory = await mkdtemp("/tmp/pi-swarm-bench-rd-");
  const groupId = "a".repeat(32);
  const opsPerRun = 200;
  try {
    await mod.runtimeDirectory.ensureGroupRuntimeDirectory(groupId, { baseDirectory });
    let sink = 0;
    return await measureBenchmark({
      name: "runtime-directory",
      description: "ensureGroupRuntimeDirectory() repeated private dir verification",
      opsPerRun,
      runs: options.runs,
      warmup: options.warmup,
      run: async () => {
        for (let i = 0; i < opsPerRun; i += 1) {
          const dir = await mod.runtimeDirectory.ensureGroupRuntimeDirectory(groupId, { baseDirectory });
          sink += dir.length;
        }
        if (sink < 0) throw new Error("unreachable");
      },
    });
  } finally {
    await rm(baseDirectory, { recursive: true, force: true }).catch(() => undefined);
  }
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function round(value, digits = 2) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function printTable(report) {
  const header = `Pi Agent Swarm Hotpaths Microbenchmark (Node ${report.environment.node}, runs=${report.runs}, warmup=${report.warmup})`;
  process.stdout.write(`${header}\n${"=".repeat(header.length)}\n`);
  process.stdout.write(
    `${"Benchmark".padEnd(20)} ${"ops/run".padStart(8)} ${"median(ms)".padStart(12)} ${"us/op".padStart(12)} ${"ops/sec".padStart(12)}\n`,
  );
  process.stdout.write(`${"-".repeat(68)}\n`);
  for (const row of report.benchmarks) {
    process.stdout.write(
      `${row.name.padEnd(20)} ${String(row.opsPerRun).padStart(8)} ${row.medianMs.toFixed(3).padStart(12)} ${row.usPerOp.toFixed(3).padStart(12)} ${String(row.opsPerSec).padStart(12)}\n`,
    );
  }
}

function parseArgs(args) {
  const options = { json: false, runs: DEFAULT_RUNS, warmup: DEFAULT_WARMUP, help: false };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--json") options.json = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--runs") options.runs = parsePositiveInt(args[++i], "--runs");
    else if (arg === "--warmup") options.warmup = parsePositiveInt(args[++i], "--warmup");
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

function parsePositiveInt(value, flag) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`${flag} requires a positive integer`);
  return parsed;
}

function printHelp() {
  process.stdout.write("Usage: node scripts/benchmark-hotpaths.mjs [--json] [--runs <n>] [--warmup <n>]\n");
}

const invokedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : undefined;
if (invokedPath === import.meta.url) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    process.exitCode = 2;
  });
}
