import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { defaultRuntimeBaseDirectory } from "./runtime-directory.js";

const execFileAsync = promisify(execFile);

export type SwarmIsolationMode = "none" | "worktree";

export interface ProvisionedWorktree {
  repoRoot: string;
  worktreePath: string;
  taskId: string;
  branchOrDetached: string;
  cleanup: () => Promise<void>;
}

const SAFE_TASK_ID_RE = /^[A-Za-z0-9._-]{1,128}$/u;

export async function resolveGitTopLevel(cwd: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
      timeout: 5_000,
    });
    const root = stdout.trim();
    return root ? resolve(root) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Create an isolated git worktree OUTSIDE the repository root (under runtimeBaseDirectory/worktrees)
 * so nested worktrees never conflict with root Biome or repository tooling checks.
 */
export async function provisionTaskWorktree(options: {
  cwd: string;
  taskId: string;
  baseDirectory?: string;
}): Promise<ProvisionedWorktree> {
  if (!SAFE_TASK_ID_RE.test(options.taskId)) {
    throw new Error(`Invalid taskId for worktree isolation: "${options.taskId}"`);
  }
  const repoRoot = await resolveGitTopLevel(options.cwd);
  if (!repoRoot) {
    throw new Error(`Worktree isolation requires "${options.cwd}" to be inside a git repository`);
  }

  const worktreesBase = join(options.baseDirectory ?? defaultRuntimeBaseDirectory(), "worktrees");
  await mkdir(worktreesBase, { recursive: true, mode: 0o700 });
  await chmod(worktreesBase, 0o700).catch(() => undefined);

  const repoHash = createHash("sha256").update(repoRoot).digest("hex").slice(0, 12);
  const worktreePath = join(worktreesBase, `${repoHash}-${options.taskId}`);

  await execFileAsync("git", ["-C", repoRoot, "worktree", "add", "--detach", worktreePath, "HEAD"], {
    timeout: 15_000,
  });

  let cleaned = false;
  return {
    repoRoot,
    worktreePath,
    taskId: options.taskId,
    branchOrDetached: "HEAD",
    cleanup: async () => {
      if (cleaned) return;
      cleaned = true;
      await cleanupTaskWorktree(repoRoot, worktreePath);
    },
  };
}

/** Idempotent cleanup for a provisioned task worktree. */
export async function cleanupTaskWorktree(repoRoot: string, worktreePath: string): Promise<void> {
  try {
    await execFileAsync("git", ["-C", repoRoot, "worktree", "remove", "--force", worktreePath], {
      timeout: 10_000,
    });
  } catch {
    await rm(worktreePath, { recursive: true, force: true }).catch(() => undefined);
    await execFileAsync("git", ["-C", repoRoot, "worktree", "prune"], { timeout: 10_000 }).catch(() => undefined);
  }
}
