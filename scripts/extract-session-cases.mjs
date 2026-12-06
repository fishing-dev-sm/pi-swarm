#!/usr/bin/env node
/**
 * 从本机 Pi session 历史中回溯提取"任务样本候选池"。
 *
 * 只读 ~/.pi/agent/sessions，不改动任何 session 文件，不触碰 packages/。
 *
 * 切分口径：一个 session 不等于一个任务。以 role=user 的普通消息为边界切段，
 * 每段 = 一次派发 = 一个任务候选。壁钟只算段内首末消息之差，不取 session 起止。
 *
 * 判定口径（v2，四轮人工审核后修正）：
 *  1. 验证命令必须是"真命令"，按子命令首词白名单判定，heredoc 体先剥离。
 *  2. 验证通过不等于任务完成：还要看验收对象是否与指令点名的对象有交集。
 *  3. 下一条指令的纠正信号只有在句首出现且不是新任务时才采信。
 *  4. 段末没有后续指令佐证时，success 标记 verdict_source=verify_only 单独成组。
 *  5. 该判定是启发式，用于预筛，不替代人工标注。历史数据只能产出
 *     verdict_at_session_end，无法产出 verdict_final（需要冷却期人工确认）。
 *
 * 用法：
 *   node scripts/extract-session-cases.mjs [--out <dir>] [--min-tools 3] [--min-instr 40] [--min-quality 4]
 */

import { createReadStream, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const EXTRACTOR_VERSION = 2;
const HOME = process.env.HOME ?? "/home/sim";
const SESSIONS_ROOT = join(HOME, ".pi", "agent", "sessions");
const DEFAULT_OUT = join(process.cwd(), ".pi", "agent-swarm", "evals");

const argv = process.argv.slice(2);
const argOf = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const OUT_DIR = argOf("--out", DEFAULT_OUT);
const MIN_TOOLS = Number(argOf("--min-tools", "3"));
const MIN_INSTR = Number(argOf("--min-instr", "40"));
const MIN_QUALITY = Number(argOf("--min-quality", "0"));
const FRESH_GUARD_MS = 5 * 60 * 1000;

/** 写操作工具：用于判断这一段是否真的产出了东西。 */
const WRITE_TOOLS = new Set(["edit", "write", "apply_patch", "multiedit"]);

/* ---------- D1：验证命令识别 ---------- */

/** heredoc 体是脚本文本不是命令，先剥离，避免把里面的 test/build 当成验证动作。 */
const stripHeredoc = (command) => {
  const kept = [];
  let delimiter = null;
  for (const line of String(command).split("\n")) {
    if (delimiter) {
      if (line.trim() === delimiter) delimiter = null;
      continue;
    }
    const match = line.match(/<<-?\s*['"]?([A-Za-z_]\w*)['"]?/);
    if (match) {
      delimiter = match[1];
      kept.push(line.slice(0, match.index));
      continue;
    }
    kept.push(line);
  }
  return kept.join("\n");
};

/** 按 && || ; 换行切子命令，取首词，剥掉路径与包装命令。 */
const subcommands = (command) => {
  const stripped = stripHeredoc(command);
  const parts = stripped.split(/\s*(?:&&|\|\||;|\n)\s*/);
  const out = [];
  for (const part of parts) {
    const match = part.trim().match(/^(?:sudo\s+|time\s+|command\s+|env\s+)?([\w.@/-]+)\s*(.*)$/);
    if (!match) continue;
    out.push({ head: match[1].replace(/^.*\//, ""), rest: match[2] ?? "", raw: part.trim() });
  }
  return out;
};

/** 直接以验证器命名的命令首词。 */
const VERIFY_HEADS = new Set([
  "npm",
  "pnpm",
  "yarn",
  "bun",
  "npx",
  "vitest",
  "jest",
  "mocha",
  "tsc",
  "eslint",
  "biome",
  "prettier",
  "pytest",
  "tox",
  "nox",
  "mypy",
  "ruff",
  "black",
  "cargo",
  "rustc",
  "go",
  "make",
  "cmake",
  "ctest",
  "gradle",
  "gradlew",
  "mvn",
  "dotnet",
  "deno",
  "playwright",
  "phpunit",
  "rspec",
  "bats",
]);

/** 包管理器要跑的是验证类脚本，`npm run dev` 不算。 */
const RUNNER_HEADS = new Set(["npm", "pnpm", "yarn", "bun", "npx"]);
const RUNNER_TARGET_RE =
  /\b(?:test|tests|check|build|lint|typecheck|type-check|ci|e2e[\w:-]*|verify|coverage|validate|audit)\b/;

/** 首词不在白名单但形式固定可判的验证命令。 */
const VERIFY_PATTERN_RE =
  /\bpython3?\s+-m\s+(?:pytest|unittest|mypy|compileall)\b|\bnode\s+(?:--test|scripts\/)|\bshellcheck\b|\bdocker\s+(?:build|compose)\b/;

const isVerifyCommand = (command) => {
  const text = String(command ?? "");
  if (!text.trim()) return false;
  if (VERIFY_PATTERN_RE.test(stripHeredoc(text))) return true;
  for (const { head, rest } of subcommands(text)) {
    if (VERIFY_HEADS.has(head)) return true;
    if (RUNNER_HEADS.has(head) && RUNNER_TARGET_RE.test(rest)) return true;
  }
  return false;
};

/* ---------- 失败/通过文本信号 ---------- */

/**
 * 成败只能从工具输出文本里读。
 * 实测：Pi session 不记录 bash 退出码（用户习惯 `| tail -25` 包命令，退出码被管道吞掉），
 * 且 `isError` 几乎恒为 false（实测 86237 次 bash 调用中仅 2 条带 exit_code 字段）。
 * 所以只能对输出文本做模式匹配，且必须能区分 "0 failed" 与 "1 failed"。
 */
const FAIL_TEXT_RE =
  /(?:^|[^\d])([1-9]\d*)\s+(?:failed|failing|errors?\b)|^\s*FAIL\b|error TS\d+|\bERR!|AssertionError|exited with code [1-9]\d*|Build failed|Command failed|[✗✖]/m;
const PASS_TEXT_RE =
  /\b\d+\s+passed\b|No fixes applied|No errors|All \d+ tests? passed|Successfully (?:built|compiled|completed|installed)|build succeeded|✓/i;
/** 只在没有验证命令时才用；`No such file or directory` / `Permission denied` 是探索噪声，已移除。 */
const STRONG_FAIL_TEXT_RE =
  /Build failed|Command failed|npm ERR!|exited with code [1-9]\d*|Cannot find module|SyntaxError:/;

const classifyOutput = (text) => {
  if (typeof text !== "string" || !text) return "unknown";
  if (FAIL_TEXT_RE.test(text)) return "fail";
  if (PASS_TEXT_RE.test(text)) return "pass";
  return "unknown";
};

const extractExitCode = (text) => {
  if (typeof text !== "string") return null;
  const match = text.match(/\\?"exit_code\\?"\s*:\s*(-?\d+)/);
  return match ? Number(match[1]) : null;
};

/* ---------- D3 + D2：纠正信号 ---------- */

/** 下一条指令里的"上一段没收好"信号。 */
const CORRECTION_RE =
  /(?:不对|不是这个|不(?:是|对)|不好|还是(?:不行|没|报错|失败|有|不能|打不开|一样)|仍然|又(?:错|失败|报错|不行)|没有(?:生效|改|做|成功|更新|反应)|没(?:有)?(?:生效|改对|做|通过|成功|反应|更新|变化)|失败|报错|错的|错了|重新(?:做|来|改)|回滚|revert|undo|broken|doesn'?t\s+work|still\s+(?:fail|not|broken)|未发现|无法|不能用|显示不了|打不开|没成功|不生效|不一致)/i;

/** 明显是"开新活"的措辞：出现即不按纠正处理，除非纠正词在句首。 */
const NEW_TASK_RE =
  /(?:帮我|请你?|麻烦|实现|新增|再(?:加|做|写)|另外|接下来(?:做|实现|改)|需要(?:加|实现|支持)|写个|做个|重构|支持|安装|部署|检查|生成|设计)/;

const isCorrection = (next) => {
  const text = String(next ?? "").trim();
  if (!text) return false;
  // 长指令多半是新任务，不是对上一段的裁决。
  if (text.length > 120) return false;
  const match = text.match(CORRECTION_RE);
  if (!match || match.index === undefined) return false;
  // 否定词必须在句首附近，避免"新任务里恰好提到失败"被误判。
  if (match.index > 12) return false;
  if (NEW_TASK_RE.test(text) && match.index > 6) return false;
  return true;
};

/** 下一条指令里的"上一段被接受"信号。 */
const ACCEPT_RE =
  /^(?:好|可以|行|对|ok|okay|继续|下一步|接着|谢谢|收到|done|nice|great|完美|没问题|是的|没错|嗯|成了|成功了)/i;

/** 系统注入的伪 user 消息（不是人派的任务）。 */
const INJECTED_RE = /^(?:\[acp_delegate|\[acp_|\[Handoff|\[Reminder|\[\d{4}-\d{2}-\d{2}|<(?:system|task|reminder))/i;

/** 指令看起来是粘贴的终端输出/UI 状态栏，不是人派的任务。 */
const PASTED_RE =
  /^\s*(?:changed \d+ packages|\d+ packages are looking for funding|upload-\d|npm (?:warn|notice)|\$\s|●\s|>[^\n]*\n)/;

/* ---------- D4：验收对象是否对得上指令 ---------- */

const OBJECT_RE = /`([^`\n]{2,60})`|([\w./-]+\.(?:ts|tsx|js|mjs|cjs|py|md|json|ya?ml|rs|go|toml|sh|swift|kt))/g;

/** 抽取指令点名的可识别对象（反引号标识符与带扩展名的路径）。 */
const extractObjects = (text) => {
  const out = new Set();
  for (const match of String(text ?? "").matchAll(OBJECT_RE)) {
    const token = (match[1] ?? match[2] ?? "").trim().toLowerCase();
    if (token.length < 3) continue;
    out.add(token.toLowerCase());
  }
  return out;
};

/**
 * 验证通过但验的是别的东西，是 S-07/S-14 那类假完成的来源。
 * 返回 null 表示指令里没有可识别对象，无从判断（不惩罚）。
 */
const acceptanceMatches = (instruction, writePaths, verifyCommands) => {
  const want = extractObjects(instruction);
  if (want.size === 0) return { matched: null, overlap: [] };
  const haystack = [...writePaths, ...verifyCommands].join(" ").toLowerCase();
  const overlap = [...want].filter((token) => haystack.includes(token));
  return { matched: overlap.length > 0, overlap };
};

/* ---------- L0-B：可分片性 ---------- */

const SHARD_MARKERS_RE =
  /(?:每个|各自|分别|逐个|逐一|每一个|一口气|批量|\d+\s*(?:个|份|门|种|套)|each\b|per\s+\w+|for\s+each)/i;

const analyzeShard = (segment, instruction, writePaths, maxEditRepeat) => {
  const signals = [];
  let score = 0;
  if (SHARD_MARKERS_RE.test(instruction)) {
    score += 3;
    signals.push("指令含枚举/分片词");
  }
  const dirs = new Set(writePaths.map((p) => p.replace(/\/[^/]+$/, "")));
  if (writePaths.length >= 4 && dirs.size >= 2) {
    score += 2;
    signals.push(`写了 ${writePaths.length} 个文件跨 ${dirs.size} 个目录`);
  }
  const objects = extractObjects(instruction);
  if (objects.size >= 3) {
    score += 2;
    signals.push(`指令点名 ${objects.size} 个对象`);
  }
  if (writePaths.length >= 2 && writePaths.length === objects.size) {
    score += 1;
    signals.push("文件数与对象数一致（可分派一一对应）");
  }
  if (maxEditRepeat >= 3) {
    score -= 3;
    signals.push(`同一文件反复编辑 ${maxEditRepeat} 次（强耦合，不可并行）`);
  }
  return {
    shardScore: Math.max(0, score),
    shardSignals: signals.join(" | "),
    writeFileCount: writePaths.length,
    distinctDirs: dirs.size,
  };
};

/* ---------- 解析 ---------- */

const extractText = (content) => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
};

const firstLine = (text, max = 220) => {
  const flat = String(text).replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};

const isNoiseCwd = (cwd) => {
  if (!cwd) return true;
  if (cwd.startsWith("/tmp") || cwd.startsWith("/mnt") || cwd.startsWith("/var/")) return true;
  if (cwd.includes("/node_modules/")) return true;
  return false;
};

const listSessionFiles = (root) => {
  const files = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push(full);
    }
  };
  walk(root);
  return files;
};

/** 把一个 session 的行流切分成任务段。 */
const parseSession = async (file) => {
  const segments = [];
  let cwd = null;
  let sessionId = null;
  let current = null;
  const rl = createInterface({ input: createReadStream(file), crlfDelay: Number.POSITIVE_INFINITY });

  const openSegment = (message) => {
    if (current) segments.push(current);
    current = {
      instruction: extractText(message.content),
      startedAt: message.timestamp,
      endedAt: message.timestamp,
      assistantMsgs: 0,
      costUsd: 0,
      tokens: 0,
      toolCalls: [],
      toolResults: new Map(),
      models: new Set(),
    };
  };

  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let record;
    try {
      record = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (record.type === "session") {
      cwd = record.cwd ?? null;
      sessionId = record.id ?? null;
      continue;
    }
    if (record.type !== "message") continue;
    const message = record.message;
    if (!message || !message.role) continue;

    if (message.role === "user") {
      if (!extractText(message.content).trim()) continue;
      openSegment(message);
      continue;
    }
    if (!current) continue;

    current.endedAt = message.timestamp ?? current.endedAt;
    if (message.role === "assistant") {
      current.assistantMsgs += 1;
      if (message.model) current.models.add(message.model);
      const cost = message.usage?.cost?.total;
      if (typeof cost === "number") current.costUsd += cost;
      const tokens = message.usage?.totalTokens;
      if (typeof tokens === "number") current.tokens += tokens;
      for (const block of Array.isArray(message.content) ? message.content : []) {
        if (block?.type === "toolCall") {
          current.toolCalls.push({ id: block.id, name: block.name, args: block.arguments ?? {} });
        }
      }
      continue;
    }
    if (message.role === "toolResult") {
      const text = extractText(message.content);
      current.toolResults.set(message.toolCallId, {
        toolName: message.toolName,
        isError: message.isError === true,
        exitCode: extractExitCode(text),
        text: text.slice(0, 4000),
      });
    }
  }
  if (current) segments.push(current);
  rl.close();
  return { sessionId, cwd, segments };
};

const summarizeCall = (call) => {
  const args = call.args ?? {};
  const detail = args.command ?? args.path ?? args.filePath ?? args.query ?? args.question ?? args.name ?? "";
  return `${call.name}: ${firstLine(detail, 110)}`;
};

const judgeSegment = (segment, nextInstruction) => {
  const reasons = [];
  const results = [...segment.toolResults.values()];
  const errorCount = results.filter((r) => r.isError).length;
  const wroteFiles = segment.toolCalls.some((c) => WRITE_TOOLS.has(c.name));

  const writePaths = new Set();
  const editCounts = new Map();
  for (const call of segment.toolCalls) {
    if (!WRITE_TOOLS.has(call.name)) continue;
    const path = call.args.path ?? call.args.filePath ?? null;
    if (typeof path !== "string") continue;
    writePaths.add(path);
    editCounts.set(path, (editCounts.get(path) ?? 0) + 1);
  }
  const maxEditRepeat = editCounts.size ? Math.max(...editCounts.values()) : 0;

  const bashCalls = segment.toolCalls.filter((c) => c.name === "bash");
  const sleepRatio = bashCalls.length
    ? bashCalls.filter((c) => /^\s*sleep\s+\d/.test(String(c.args.command ?? ""))).length / bashCalls.length
    : 0;

  const verify = [];
  let lastBashSignal = "unknown";
  let lastBashStrongFail = false;
  for (const call of bashCalls) {
    const result = segment.toolResults.get(call.id);
    const command = String(call.args.command ?? "");
    if (result) {
      lastBashSignal = classifyOutput(result.text);
      // D6：只看最后一条 bash 的强失败文案。段内任何一次探索性报错都不代表任务失败。
      lastBashStrongFail = STRONG_FAIL_TEXT_RE.test(result.text);
    }
    if (!isVerifyCommand(command)) continue;
    verify.push({
      command: firstLine(command, 120),
      signal: result ? classifyOutput(result.text) : "unknown",
      exitCode: result ? result.exitCode : null,
    });
  }
  const lastVerify = verify.length ? verify[verify.length - 1] : null;
  const anyVerifyPass = verify.some((v) => v.signal === "pass");

  // D4：验证通过还要看验的是不是指令要的东西。
  const acceptance = acceptanceMatches(
    segment.instruction,
    [...writePaths],
    verify.map((v) => v.command),
  );

  let verdict = "unclear";
  let verdictSource = "none";
  if (lastVerify && lastVerify.signal === "pass") {
    if (acceptance.matched === false) {
      verdict = "weak_success";
      reasons.push(`验证通过但验收对象与指令不匹配: ${lastVerify.command}`);
      verdictSource = "verify_mismatch";
    } else {
      verdict = "success";
      reasons.push(`最后一条验证命令输出为通过: ${lastVerify.command}`);
      verdictSource = "verify";
    }
  } else if (lastVerify && lastVerify.signal === "fail") {
    verdict = "fail";
    reasons.push(`最后一条验证命令输出为失败: ${lastVerify.command}`);
    verdictSource = "verify";
  } else if (!lastVerify && wroteFiles && lastBashSignal === "pass") {
    verdict = "weak_success";
    reasons.push("无验证命令，但写了文件且最后一条 bash 输出正常");
    verdictSource = "text";
  } else if (!lastVerify && !wroteFiles) {
    reasons.push("无验证命令且未写文件（可能是纯问答或纯调研）");
  } else if (lastVerify && lastVerify.signal === "unknown") {
    reasons.push(`有验证命令但输出无法判定: ${lastVerify.command}`);
  } else if (lastBashStrongFail) {
    verdict = "fail";
    reasons.push("无验证命令，但最后一条 bash 输出强失败文案");
    verdictSource = "text";
  }

  if (errorCount > 0) reasons.push(`段内有 ${errorCount} 次工具错误`);

  if (nextInstruction) {
    if (isCorrection(nextInstruction)) {
      reasons.push("下一条指令含纠正词（用户事后判定未达要求）");
      // 验证通过但用户仍纠正 -> 存疑；其余一律按失败处理。
      verdict = verdict === "success" ? "uncertain" : "fail";
      verdictSource = "human_signal";
    } else if (ACCEPT_RE.test(nextInstruction.trim())) {
      reasons.push("下一条指令以确认词开头（用户事后接受）");
      if (verdict === "unclear" && wroteFiles) verdict = "weak_success";
      if (verdict === "weak_success") verdict = "success";
      verdictSource = "human_signal";
    } else if (verdict === "success") {
      // D7：验证通过但下一条指令既非接受也非纠正——没有人确认过，不能算 success。
      verdict = "weak_success";
      reasons.push("下一条指令无接受或纠正信号（验证通过但未获人工确认）");
      verdictSource = "verify_unconfirmed";
    }
  } else if (verdict === "success" || verdict === "weak_success") {
    // D5：段末没有后续指令佐证，单独成组，不能与有人确认的混在一起。
    reasons.push("段末无后续指令佐证（只有验证信号，无人工确认）");
    verdictSource = verdict === "success" ? "verify_only" : "text_only";
  }

  const monitor = sleepRatio > 0.3 && !wroteFiles;
  if (monitor) reasons.push(`轮询等待型（sleep 占 bash ${(sleepRatio * 100).toFixed(0)}%）`);

  const shard = analyzeShard(segment, segment.instruction, [...writePaths], maxEditRepeat);

  return {
    verdict,
    verdictSource,
    reasons,
    wroteFiles,
    writeFileCount: shard.writeFileCount,
    distinctDirs: shard.distinctDirs,
    shardScore: shard.shardScore,
    shardSignals: shard.shardSignals,
    acceptanceMatched: acceptance.matched,
    acceptanceOverlap: acceptance.overlap.length,
    maxEditRepeat,
    errorCount,
    verifyCount: verify.length,
    anyVerifyPass,
    lastVerify,
    lastBashSignal,
    sleepRatio,
    monitor,
  };
};

const qualityScore = (row) => {
  let score = 0;
  if (row.verdict === "success") score += 4;
  else if (row.verdict === "fail") score += 3;
  else if (row.verdict === "weak_success") score += 2;
  if (row.verify_count > 0) score += 2;
  if (row.any_verify_pass) score += 1;
  if (row.wrote_files) score += 2;
  if (row.acceptance_matched === true) score += 1;
  if (row.wallclock_sec && row.wallclock_sec >= 60 && row.wallclock_sec <= 3600) score += 1;
  if (row.monitor) score -= 5;
  if (row.pasted_output) score -= 6;
  if (!row.wrote_files && row.verify_count === 0) score -= 3;
  if (row.instruction_chars > 2000) score -= 1;
  return score;
};

const main = async () => {
  if (!existsSync(SESSIONS_ROOT)) {
    console.error(`找不到 session 目录: ${SESSIONS_ROOT}`);
    process.exit(1);
  }
  const files = listSessionFiles(SESSIONS_ROOT);
  const now = Date.now();
  const rows = [];
  let scanned = 0;
  let skippedNoise = 0;
  let skippedInjected = 0;

  for (const file of files) {
    let stat;
    try {
      stat = statSync(file);
    } catch {
      continue;
    }
    if (now - stat.mtimeMs < FRESH_GUARD_MS) continue; // 跳过正在进行的会话

    let parsed;
    try {
      parsed = await parseSession(file);
    } catch {
      continue;
    }
    scanned += 1;
    if (isNoiseCwd(parsed.cwd)) {
      skippedNoise += 1;
      continue;
    }

    for (let i = 0; i < parsed.segments.length; i += 1) {
      const segment = parsed.segments[i];
      const next = parsed.segments[i + 1]?.instruction ?? "";
      const instruction = segment.instruction.trim();
      if (instruction.length < MIN_INSTR) continue;
      if (INJECTED_RE.test(instruction)) {
        skippedInjected += 1;
        continue;
      }
      if (segment.toolCalls.length < MIN_TOOLS) continue;

      const judged = judgeSegment(segment, next);
      const wallclockSec =
        typeof segment.startedAt === "number" && typeof segment.endedAt === "number"
          ? Math.round((segment.endedAt - segment.startedAt) / 1000)
          : null;

      const row = {
        extractor_version: EXTRACTOR_VERSION,
        session_id: parsed.sessionId,
        session_path: file,
        cwd: parsed.cwd,
        segment_index: i,
        started_at: segment.startedAt ? new Date(segment.startedAt).toISOString() : null,
        wallclock_sec: wallclockSec,
        instruction,
        instruction_chars: instruction.length,
        assistant_msgs: segment.assistantMsgs,
        tool_calls: segment.toolCalls.length,
        tool_names: [...new Set(segment.toolCalls.map((c) => c.name))].join(","),
        tool_errors: judged.errorCount,
        cost_usd: Number(segment.costUsd.toFixed(4)),
        tokens: segment.tokens,
        models: [...segment.models].join(","),
        wrote_files: judged.wroteFiles,
        write_file_count: judged.writeFileCount,
        distinct_dirs: judged.distinctDirs,
        max_edit_repeat: judged.maxEditRepeat,
        verify_count: judged.verifyCount,
        any_verify_pass: judged.anyVerifyPass,
        last_verify_cmd: judged.lastVerify ? judged.lastVerify.command : "",
        last_verify_signal: judged.lastVerify ? judged.lastVerify.signal : null,
        acceptance_matched: judged.acceptanceMatched,
        shard_score: judged.shardScore,
        shard_signals: judged.shardSignals,
        sleep_ratio: Number(judged.sleepRatio.toFixed(2)),
        monitor: judged.monitor,
        pasted_output: PASTED_RE.test(instruction),
        verdict: judged.verdict,
        verdict_source: judged.verdictSource,
        verdict_reasons: judged.reasons.join(" | "),
        next_instruction_head: firstLine(next, 160),
        trajectory_head: segment.toolCalls.slice(0, 6).map(summarizeCall).join("\n"),
        trajectory_tail: segment.toolCalls.slice(-6).map(summarizeCall).join("\n"),
      };
      row.quality_score = qualityScore(row);
      rows.push(row);
    }
  }

  rows.sort((a, b) => b.quality_score - a.quality_score || (b.started_at ?? "").localeCompare(a.started_at ?? ""));
  const kept = MIN_QUALITY > 0 ? rows.filter((row) => row.quality_score >= MIN_QUALITY) : rows;

  mkdirSync(OUT_DIR, { recursive: true });
  const jsonlPath = join(OUT_DIR, "candidates.jsonl");
  writeFileSync(jsonlPath, kept.map((row) => JSON.stringify(row)).join("\n"), "utf8");

  const tsvHeader = [
    "q",
    "shard",
    "started_at",
    "verdict",
    "source",
    "wallclock_s",
    "cost_usd",
    "tools",
    "verify",
    "wrote",
    "cwd",
    "instruction_head",
    "session_id",
    "segment_index",
  ];
  const tsvLines = kept.map((row) =>
    [
      row.quality_score,
      row.shard_score,
      row.started_at ?? "",
      row.verdict,
      row.verdict_source,
      row.wallclock_sec ?? "",
      row.cost_usd,
      row.tool_calls,
      row.verify_count,
      row.wrote_files ? "Y" : "-",
      row.cwd,
      firstLine(row.instruction, 100).replace(/\t/g, " "),
      row.session_id,
      row.segment_index,
    ].join("\t"),
  );
  const tsvPath = join(OUT_DIR, "candidates.tsv");
  writeFileSync(tsvPath, [tsvHeader.join("\t"), ...tsvLines].join("\n"), "utf8");

  const byVerdict = kept.reduce((acc, row) => {
    acc[row.verdict] = (acc[row.verdict] ?? 0) + 1;
    return acc;
  }, {});
  const bySource = kept.reduce((acc, row) => {
    acc[row.verdict_source] = (acc[row.verdict_source] ?? 0) + 1;
    return acc;
  }, {});
  const shardCandidates = kept.filter((row) => row.shard_score >= 3).length;

  console.log(`扫描 session 文件: ${files.length}（解析成功 ${scanned}，cwd 噪声跳过 ${skippedNoise}）`);
  console.log(`过滤系统注入的伪任务: ${skippedInjected}`);
  console.log(
    `产出任务候选段: ${rows.length}${MIN_QUALITY > 0 ? `（quality >= ${MIN_QUALITY}: ${kept.length}）` : ""}`,
  );
  console.log("判定分布:", byVerdict);
  console.log("判定来源:", bySource);
  console.log(`可分片候选（shard_score >= 3）: ${shardCandidates}`);
  console.log(`输出: ${jsonlPath}`);
  console.log(`输出: ${tsvPath}`);
};

await main();
