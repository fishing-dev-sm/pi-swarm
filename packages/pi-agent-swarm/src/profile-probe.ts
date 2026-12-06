import { execFile } from "node:child_process";
import { createConnection } from "node:net";
import type { ProfileResourceProbe, ProfileResourceSpec } from "./profiles.js";

const MAX_PROBE_TIMEOUT_MS = 3_000;
const DEFAULT_PROBE_TIMEOUT_MS = 1_500;

export interface ProbeOutcome {
  resourceId: string;
  ok: boolean;
  elapsedMs: number;
  detail: string;
}

export class ProfileProbeError extends Error {
  constructor(
    public readonly resourceId: string,
    message: string,
  ) {
    super(message);
    this.name = "ProfileProbeError";
  }
}

export async function runPreFlightProbes(
  resources: readonly ProfileResourceSpec[],
  signal?: AbortSignal,
): Promise<ProbeOutcome[]> {
  const results: ProbeOutcome[] = [];
  for (const spec of resources) {
    if (!spec.probe) continue;
    const outcome = await runSingleProbe(spec.id, spec.probe, signal);
    results.push(outcome);
    if (!outcome.ok) {
      throw new ProfileProbeError(
        spec.id,
        `Pre-flight probe failed for resource "${spec.id}" (${outcome.detail}). Please start the corresponding GUI/service before spawning this writable worker.`,
      );
    }
  }
  return results;
}

export async function runSingleProbe(
  resourceId: string,
  probe: ProfileResourceProbe,
  signal?: AbortSignal,
): Promise<ProbeOutcome> {
  const timeoutMs = Math.min(Math.max(100, probe.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS), MAX_PROBE_TIMEOUT_MS);
  const startedAt = Date.now();
  if (signal?.aborted) {
    return { resourceId, ok: false, elapsedMs: 0, detail: "aborted" };
  }
  if (probe.kind === "tcp") {
    return probeTcp(resourceId, probe.host, probe.port, timeoutMs, startedAt, signal);
  }
  return probeCommand(resourceId, probe.argv, timeoutMs, startedAt, signal);
}

function probeTcp(
  resourceId: string,
  host: string,
  port: number,
  timeoutMs: number,
  startedAt: number,
  signal?: AbortSignal,
): Promise<ProbeOutcome> {
  return new Promise((resolvePromise) => {
    let settled = false;
    const socket = createConnection({ host, port });

    const finish = (ok: boolean, detail: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      socket.destroy();
      resolvePromise({
        resourceId,
        ok,
        elapsedMs: Math.max(0, Date.now() - startedAt),
        detail,
      });
    };

    const onAbort = () => finish(false, "aborted");
    signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      finish(false, `tcp://${host}:${port} timed out after ${timeoutMs}ms`);
    }, timeoutMs);

    socket.once("connect", () => finish(true, `tcp://${host}:${port} reachable`));
    socket.once("error", (err) => finish(false, `tcp://${host}:${port} unreachable (${err.message})`));
  });
}

function probeCommand(
  resourceId: string,
  argv: readonly string[],
  timeoutMs: number,
  startedAt: number,
  signal?: AbortSignal,
): Promise<ProbeOutcome> {
  return new Promise((resolvePromise) => {
    const [cmd, ...args] = argv;
    if (!cmd) {
      resolvePromise({ resourceId, ok: false, elapsedMs: 0, detail: "empty probe command" });
      return;
    }
    // Use execFile with explicit argv array (never shell interpolation).
    const child = execFile(
      cmd,
      args,
      {
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 64 * 1024,
        signal,
      },
      (error, stdout, stderr) => {
        const elapsedMs = Math.max(0, Date.now() - startedAt);
        if (!error) {
          resolvePromise({
            resourceId,
            ok: true,
            elapsedMs,
            detail: stdout.trim().slice(0, 120) || `${cmd} exited 0`,
          });
          return;
        }
        const msg = (stderr || stdout || error.message).trim().slice(0, 200);
        resolvePromise({
          resourceId,
          ok: false,
          elapsedMs,
          detail: `${cmd} failed: ${msg}`,
        });
      },
    );
    child.unref?.();
  });
}
