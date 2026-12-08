/**
 * Active Swarm LEADER orchestration-only guardrails.
 *
 * Once a session is promoted to Swarm LEADER (or restored inside a LEADER lineage),
 * the LEADER strictly orchestrates: it inspects state read-only, starts a mission countdown,
 * delegates implementation to spawned workers, and verifies substantive results via an
 * independent read-only reviewer. Direct code edits and mutating/long-running shell commands
 * are hard-blocked.
 */

import { isRecord } from "./internal-utils.js";

export const LEADER_NO_MISSION_ANCHOR_CUSTOM_TYPE = "pi-agent-swarm:leader-no-mission-anchor";

const wordsSet = (list: string): ReadonlySet<string> => new Set(list.split(" "));

export const WRITE_TOOL_ALIASES: ReadonlySet<string> = wordsSet(
  "edit write edit_file write_file patch apply_patch delete delete_file remove remove_file create_file move_file copy_file mkdir notebook_edit",
);

export const EXECUTE_TOOL_ALIASES: ReadonlySet<string> = wordsSet(
  "bash shell run_command exec execute command terminal",
);

const LEADER_SAFE_READONLY_COMMANDS = wordsSet(
  "cd pwd ls dir tree cat head tail wc stat file du df realpath readlink dirname basename sort uniq cut tr diff cmp comm md5sum sha1sum sha256sum sha512sum cksum strings hexdump xxd od rg grep egrep fgrep jq zipinfo lsblk uname which type test [ true false echo printf",
);

const LEADER_SAFE_GIT_SUBCOMMANDS = wordsSet(
  "status diff log show ls-files ls-tree rev-parse rev-list describe blame grep cat-file shortlog merge-base name-rev for-each-ref show-ref count-objects diff-tree diff-index diff-files",
);

const GIT_BRANCH_ALLOWED_FLAGS = wordsSet(
  "-a --all -r --remotes -l --list -v -vv --verbose --show-current --no-color --color",
);
const GIT_TAG_FORBIDDEN_FLAGS = wordsSet("-d --delete -a -s -f --force -m");
const FIND_FORBIDDEN_FLAGS = wordsSet("-exec -execdir -ok -okdir -delete -fprint -fprint0 -fprintf -fls");
const UNSAFE_SHELL_CHARS = wordsSet("( ) { } ` < >");
const WORD_BREAK_CHARS = wordsSet(" \t ; | &");
const SAFE_ENV_ASSIGN_RE = /^(?:LANG|LC_[A-Z0-9_]+|TZ|NO_COLOR|CLICOLOR)=/u;

function hasOptWithValue(arg: string, prefixes: readonly string[]): boolean {
  return prefixes.some((flag) => arg === flag || arg.startsWith(`${flag}=`));
}

type ShellToken = { kind: "word"; value: string } | { kind: "sep"; value: "&&" | "||" | ";" | "|" };

function tokenizeSafeReadOnlyShell(commandLine: string): ShellToken[] | undefined {
  if (!commandLine || /[\r\n\0]/u.test(commandLine)) return undefined;
  const tokens: ShellToken[] = [];
  let i = 0;
  const n = commandLine.length;

  while (i < n) {
    while (i < n && (commandLine[i] === " " || commandLine[i] === "\t")) i += 1;
    if (i >= n) break;

    const ch = commandLine[i];
    const next = commandLine[i + 1] ?? "";

    if (UNSAFE_SHELL_CHARS.has(ch)) return undefined;

    if (ch === "2" && next === ">") {
      const safeStderr = /^2>(?:&1|\s*\/dev\/null)(?=$|[\s;|&])/u.exec(commandLine.slice(i));
      if (!safeStderr) return undefined;
      i += safeStderr[0].length;
      continue;
    }

    if (ch === "&" || ch === "|" || ch === ";") {
      if (ch === "&" && next !== "&") return undefined;
      const value = ch === ";" ? ";" : next === ch ? (`${ch}${ch}` as "&&" | "||") : "|";
      tokens.push({ kind: "sep", value });
      i += value.length;
      continue;
    }

    if (ch === "#") break;

    let word = "";
    while (i < n) {
      const c = commandLine[i];
      if (c === " " || WORD_BREAK_CHARS.has(c)) break;
      if (UNSAFE_SHELL_CHARS.has(c)) return undefined;
      if (c === "'") {
        i += 1;
        let closed = false;
        while (i < n) {
          if (commandLine[i] === "'") {
            i += 1;
            closed = true;
            break;
          }
          word += commandLine[i];
          i += 1;
        }
        if (!closed) return undefined;
        continue;
      }
      if (c === '"') {
        i += 1;
        let closed = false;
        while (i < n) {
          const qc = commandLine[i];
          if (qc === '"') {
            i += 1;
            closed = true;
            break;
          }
          if (qc === "`") return undefined;
          if (qc === "$" && commandLine[i + 1] === "(") return undefined;
          if (qc === "\\" && i + 1 < n) {
            word += commandLine[i + 1];
            i += 2;
            continue;
          }
          word += qc;
          i += 1;
        }
        if (!closed) return undefined;
        continue;
      }
      if (c === "$" && commandLine[i + 1] === "(") return undefined;
      if (c === "\\") {
        if (i + 1 >= n) return undefined;
        word += commandLine[i + 1];
        i += 2;
        continue;
      }
      word += c;
      i += 1;
    }
    if (word.length > 0) {
      tokens.push({ kind: "word", value: word });
    }
  }

  return tokens;
}

function normalizeSafeCommandName(raw: string): string | undefined {
  if (!raw || raw.startsWith("-")) return undefined;
  if (!raw.includes("/")) return raw;
  if (/^\/(?:usr\/)?bin\/[A-Za-z0-9._+-]+$/u.test(raw)) {
    return raw.split("/").pop();
  }
  return undefined;
}

function isReadOnlyGitArgs(args: readonly string[]): boolean {
  let idx = 0;
  while (idx < args.length) {
    const arg = args[idx];
    if (arg === "--no-pager" || arg === "-P" || arg === "--literal-pathspecs") {
      idx += 1;
      continue;
    }
    if (arg === "-C") {
      if (idx + 1 >= args.length) return false;
      idx += 2;
      continue;
    }
    if (arg.startsWith("-")) return false;
    break;
  }
  const sub = args[idx];
  if (!sub) return false;
  const rest = args.slice(idx + 1);
  if (LEADER_SAFE_GIT_SUBCOMMANDS.has(sub)) {
    return !rest.some(
      (a) =>
        a === "--ext-diff" ||
        a.startsWith("-O") ||
        hasOptWithValue(a, ["--output", "--open-files-in-pager", "--config-env"]),
    );
  }
  if (sub === "branch") {
    return rest.length === 0 || rest.every((a) => GIT_BRANCH_ALLOWED_FLAGS.has(a));
  }
  if (sub === "tag") {
    if (rest.length === 0) return true;
    return rest.some((a) => a === "-l" || a === "--list") && !rest.some((a) => GIT_TAG_FORBIDDEN_FLAGS.has(a));
  }
  return false;
}

const TAR_UNSAFE_FLAGS = wordsSet("-x --extract --get -c --create -r --append -u --update --delete -I");
const TAR_UNSAFE_OPTS = ["--to-command", "--checkpoint-action", "--use-compress-program", "--rsh-command"] as const;

function isReadOnlySimpleCommand(words: readonly string[]): boolean {
  let idx = 0;
  while (idx < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(words[idx])) {
    if (!SAFE_ENV_ASSIGN_RE.test(words[idx])) return false;
    idx += 1;
  }
  const cmd = words[idx] ? normalizeSafeCommandName(words[idx]) : undefined;
  if (!cmd) return false;
  const args = words.slice(idx + 1);

  if (cmd === "find") return !args.some((a) => FIND_FORBIDDEN_FLAGS.has(a));
  if (cmd === "git") return isReadOnlyGitArgs(args);
  if (cmd === "unzip") {
    return (
      args.some((a) => /^-[lZtpqv]+$/u.test(a) && /[lZtp]/u.test(a)) &&
      !args.some((a) => a === "-o" || a === "-u" || a === "-f" || a === "-n" || a.startsWith("-d"))
    );
  }
  if (cmd === "tar") {
    const hasList = args.some((a) => a === "-t" || a === "--list" || (/^-[A-Za-z]+$/u.test(a) && a.includes("t")));
    const hasUnsafe = args.some(
      (a) =>
        TAR_UNSAFE_FLAGS.has(a) ||
        hasOptWithValue(a, TAR_UNSAFE_OPTS) ||
        (/^-[A-Za-z]+$/u.test(a) && /[xcruI]/u.test(a)),
    );
    return hasList && !hasUnsafe;
  }
  if (cmd === "sort") {
    return !args.some(
      (a) => a.startsWith("-o") || /^-[A-Za-z]*o/u.test(a) || hasOptWithValue(a, ["--output", "--compress-program"]),
    );
  }
  if (cmd === "tail") {
    return !args.some((a) => /^-[A-Za-z]*[fF]/u.test(a) || hasOptWithValue(a, ["--follow"]));
  }
  if (cmd === "rg") {
    return !args.some((a) => hasOptWithValue(a, ["--pre", "--pre-glob"]));
  }
  return LEADER_SAFE_READONLY_COMMANDS.has(cmd);
}

/**
 * Fail-closed check: returns true only when every command segment in the shell line is a
 * short, side-effect-free read-only inspection command.
 */
export function isLeaderSafeReadOnlyBashCommand(commandLine: string): boolean {
  const tokens = tokenizeSafeReadOnlyShell(commandLine);
  if (!tokens || tokens.length === 0) return false;
  let current: string[] = [];
  for (const token of tokens) {
    if (token.kind === "sep") {
      if (current.length === 0 || !isReadOnlySimpleCommand(current)) return false;
      current = [];
    } else {
      current.push(token.value);
    }
  }
  return current.length > 0 && isReadOnlySimpleCommand(current);
}

function extractBashCommand(input: unknown): string | undefined {
  if (!isRecord(input)) return undefined;
  for (const key of ["command", "CommandLine", "command_line", "commandLine", "cmd"]) {
    if (typeof input[key] === "string") return input[key];
  }
  return undefined;
}

export function evaluateLeaderToolCallGuard(
  toolName: string,
  input: unknown,
): { block: true; reason: string } | undefined {
  const normalized = toolName.trim().toLowerCase();
  if (WRITE_TOOL_ALIASES.has(normalized)) {
    return {
      block: true,
      reason: `Tool "${toolName}" is disabled in active Swarm LEADER mode: LEADER orchestrates only and must not edit/write code directly. Start a mission via session_bus(action="mission", missionAction="start", ...) and spawn an implementer worker (followed by an independent read-only reviewer for verification).`,
    };
  }
  if (normalized === "bash" || normalized === "shell" || normalized === "run_command") {
    const command = extractBashCommand(input);
    if (!command || !isLeaderSafeReadOnlyBashCommand(command)) {
      return {
        block: true,
        reason: `Command blocked in active Swarm LEADER mode: LEADER orchestrates only and may run only short read-only inspection commands (ls, find without -exec/-delete, rg/grep, cat/head/tail, git status/diff/log/show). Start a mission via session_bus(action="mission", missionAction="start", ...) and delegate implementation, builds, training, or long tasks to a spawned worker.`,
      };
    }
  }
  return undefined;
}

export function formatLeaderNoMissionAnchor(
  busToolName: "session_bus" | "swarm_bus",
  spawnToolName: "session_spawn" | "swarm_spawn",
): string {
  return [
    "[Swarm LEADER Governance — No Active Mission]",
    "This session is an active Swarm LEADER lineage (NOT SOLO). You strictly orchestrate: do NOT edit/write code or run long-running build/train/debug/polling tasks directly.",
    `For any new work instruction (anything beyond pure read-only Q&A), you MUST first call ${busToolName}(action="mission", missionAction="start", firstPrinciples="...", acceptanceCriteria="...", estimatedMinutes=<number>), then delegate implementation via ${spawnToolName} (role="implementer") and verify via an independent read-only reviewer (role="reviewer") before signing off.`,
  ].join("\n");
}
