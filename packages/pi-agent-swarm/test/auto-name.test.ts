import assert from "node:assert/strict";
import { test } from "vitest";
import { createMockContext } from "../../../test/support.js";
import {
  AUTO_NAME_EXTERNAL_MIN_CHARS,
  AUTO_NAME_EXTERNAL_TURN_EVENT,
  AUTO_NAME_MAX_ATTEMPTS,
  AUTO_NAME_MAX_TITLE_CHARS,
  AUTO_NAME_NON_REASONING_MAX_TOKENS,
  AUTO_NAME_SYSTEM_PROMPT,
  AUTO_NAME_TURN_THRESHOLD,
  AutoNamer,
  buildAutoNamePrompt,
  collectAutoNameMessages,
  completeSessionTitle,
  isAutoNameModel,
  isDefaultManagerName,
  parseExternalTurnEvent,
  resolveAutoNameModel,
  toAutoName,
} from "../src/auto-name.js";

test("isDefaultManagerName matches only the MANAGER-<id8> bootstrap name", () => {
  assert.equal(isDefaultManagerName("MANAGER-0a1b2c3d"), true);
  assert.equal(isDefaultManagerName("MANAGER-deadbeef"), true);
  assert.equal(isDefaultManagerName("MAN-修复登录页样式"), false);
  assert.equal(isDefaultManagerName("MANAGER-short"), false);
  // Non-hex session ids (for example a hyphen inside the first 8 characters)
  // still produce the bootstrap name shape.
  assert.equal(isDefaultManagerName("MANAGER-test-ses"), true);
  assert.equal(isDefaultManagerName("MANAGER-0A1B2C3D"), true);
  assert.equal(isDefaultManagerName("my-manager-0a1b2c3d"), false);
  assert.equal(isDefaultManagerName(undefined), false);
});

test("isAutoNameModel validates the provider/id shape", () => {
  assert.equal(isAutoNameModel("openai/gpt-5-mini"), true);
  assert.equal(isAutoNameModel("deepseek/deepseek-v4-pro"), true);
  assert.equal(isAutoNameModel("no-slash"), false);
  assert.equal(isAutoNameModel("provider/"), false);
  assert.equal(isAutoNameModel("/model"), false);
  assert.equal(isAutoNameModel("pro vider/model"), false);
  assert.equal(isAutoNameModel("provider/mo del"), false);
});

test("toAutoName sanitizes model output into a MAN- name", () => {
  assert.equal(toAutoName("修复登录页样式"), "MAN-修复登录页样式");
  // Quotes, markdown emphasis, and trailing punctuation are stripped.
  assert.equal(toAutoName('"Add payments API retry".'), "MAN-Add payments API retry");
  assert.equal(toAutoName("`**调试渲染卡顿**`。"), "MAN-调试渲染卡顿");
  // Plain multi-line output keeps the first usable line, and terminal controls are removed.
  assert.equal(toAutoName("第一行标题\n解释说明的第二行"), "MAN-第一行标题");
  assert.equal(toAutoName("标题\u0007带控制符"), "MAN-标题带控制符");
  // Structured <title> extraction ignores proxy-injected markers and preambles.
  assert.equal(
    toAutoName(
      "\n📊 [ACP] acp_status result:\n<acp_status_report>\nContext: 12%\n</acp_status_report>\n<title>修复登录页样式</title>",
    ),
    "MAN-修复登录页样式",
  );
  assert.equal(
    toAutoName("好的，标题如下：\n<title>旧示例</title>\n最终结果：\n<title>MAN-排查显卡掉卡</title>"),
    "MAN-排查显卡掉卡",
  );
  // Fallback strips paired XML report blocks and bracketed proxy status lines.
  assert.equal(
    toAutoName("\n📊 [ACP] acp_status result:\n<acp_status_report>\nContext: 12%\n</acp_status_report>\n排查显卡掉卡"),
    "MAN-排查显卡掉卡",
  );
  // Pure proxy status noise with no real title is rejected so the session keeps its default name and retries.
  assert.equal(
    toAutoName("\n📊 [ACP] acp_status result:\n<acp_status_report>\nContext: 12%\n</acp_status_report>\n"),
    undefined,
  );
  assert.equal(toAutoName("📊 [ACP] acp_status result:"), undefined);
  assert.equal(toAutoName("❌ [ACP] compress FAILED: invalid range"), undefined);
  assert.equal(toAutoName("📦 [ACP] Compressed 10 messages"), undefined);
  // Long titles are truncated to the character budget by code points.
  const long = "这是一个非常非常长的标题它一定会超过二十四字符的限制所以需要截断处理";
  const truncated = toAutoName(long);
  assert.ok(truncated);
  assert.equal([...truncated.slice(4)].length, AUTO_NAME_MAX_TITLE_CHARS);
  assert.equal(toAutoName(""), undefined);
  assert.equal(toAutoName("   \n  "), undefined);
  assert.equal(toAutoName('"""'), undefined);
  assert.equal(toAutoName(undefined), undefined);
  // A truncated name always fits the 200-byte transport name budget.
  assert.ok(Buffer.byteLength(toAutoName("汉".repeat(40)) ?? "", "utf8") <= 200);
});

test("collectAutoNameMessages keeps the first user messages with caps", () => {
  const userEntry = (text: string) => ({
    type: "message",
    message: { role: "user", content: text, timestamp: 1 },
  });
  const context = createMockContext({
    sessionManager: {
      getSessionId: () => "s",
      getBranch: () => [
        { type: "custom_message", customType: "x" },
        { type: "message", message: { role: "assistant", content: [], timestamp: 0 } },
        userEntry("第一个问题"),
        userEntry(""),
        userEntry("第二个问题"),
        { type: "message", message: { role: "user", content: [{ type: "text", text: "第三个问题" }], timestamp: 2 } },
        userEntry("第四个问题"),
      ],
    },
  });
  assert.deepEqual(collectAutoNameMessages(context.ctx), ["第一个问题", "第二个问题", "第三个问题"]);

  const huge = createMockContext({
    sessionManager: {
      getSessionId: () => "s",
      getBranch: () => [userEntry("字".repeat(1_000))],
    },
  });
  assert.equal([...collectAutoNameMessages(huge.ctx)[0]].length, 500);

  // Merges branch user messages with external-turn messages up to the cap without duplicates.
  const mixed = createMockContext({
    sessionManager: {
      getSessionId: () => "s",
      getBranch: () => [userEntry("原生第一条")],
    },
  });
  assert.deepEqual(collectAutoNameMessages(mixed.ctx, ["原生第一条", "外部第二条", "外部第三条", "外部第四条"]), [
    "原生第一条",
    "外部第二条",
    "外部第三条",
  ]);
});

test("buildAutoNamePrompt lists the messages and requests <title> tagging", () => {
  const prompt = buildAutoNamePrompt(["帮我修复登录页", "还有样式问题"]);
  assert.match(prompt, /1\. 帮我修复登录页/u);
  assert.match(prompt, /2\. 还有样式问题/u);
  assert.match(prompt, /<title>/u);
  assert.match(AUTO_NAME_SYSTEM_PROMPT, /tool/iu);
});

test("completeSessionTitle sets systemPrompt and caps maxTokens only for non-reasoning models", async () => {
  const calls: Array<{ context: unknown; options: unknown }> = [];
  const context = createMockContext({
    modelRegistry: {
      complete: async (_model: unknown, requestContext: unknown, options: unknown) => {
        calls.push({ context: requestContext, options });
        return { content: [{ type: "text", text: "<title>测试标题</title>" }] };
      },
    },
  });
  const nonReasoning = { provider: "p", id: "fast", reasoning: false } as never;
  const reasoning = { provider: "p", id: "thinker", reasoning: true } as never;

  const first = await completeSessionTitle(context.ctx, nonReasoning, "prompt-1");
  const second = await completeSessionTitle(context.ctx, reasoning, "prompt-2");
  assert.equal(first, "<title>测试标题</title>");
  assert.equal(second, "<title>测试标题</title>");
  assert.equal((calls[0]?.context as { systemPrompt?: string })?.systemPrompt, AUTO_NAME_SYSTEM_PROMPT);
  assert.equal((calls[0]?.options as { maxTokens?: number })?.maxTokens, AUTO_NAME_NON_REASONING_MAX_TOKENS);
  assert.equal((calls[1]?.context as { systemPrompt?: string })?.systemPrompt, AUTO_NAME_SYSTEM_PROMPT);
  assert.equal((calls[1]?.options as { maxTokens?: number })?.maxTokens, undefined);
});

test("parseExternalTurnEvent validates extension-neutral payloads", () => {
  assert.equal(AUTO_NAME_EXTERNAL_TURN_EVENT, "pi-agent-swarm:external-turn:v1");
  assert.equal(AUTO_NAME_EXTERNAL_MIN_CHARS, 20);
  assert.deepEqual(parseExternalTurnEvent({ userText: "  设计一个风扇控制 PCB  ", completedRun: true }), {
    userText: "设计一个风扇控制 PCB",
    completedRun: true,
  });
  assert.deepEqual(parseExternalTurnEvent({ userText: "继续\n下一步" }), {
    userText: "继续 下一步",
    completedRun: false,
  });
  assert.equal(parseExternalTurnEvent(null), undefined);
  assert.equal(parseExternalTurnEvent("raw"), undefined);
  assert.equal(parseExternalTurnEvent({ userText: "   " }), undefined);
  assert.equal(parseExternalTurnEvent({ userText: 123 }), undefined);
});

test("resolveAutoNameModel prefers the configured override and falls back to the current model", () => {
  const current = { provider: "current", id: "model" };
  const override = { provider: "other", id: "cheap" };
  const context = createMockContext({
    model: current,
    modelRegistry: { find: (provider: string, id: string) => (id === "cheap" ? { ...override, provider } : undefined) },
  });
  assert.equal(resolveAutoNameModel(context.ctx, undefined), current);
  assert.deepEqual(resolveAutoNameModel(context.ctx, "other/cheap"), override);
  assert.equal(resolveAutoNameModel(context.ctx, "other/missing"), undefined);
});

test("AutoNamer fires on the threshold turn and retries while the default name stands", () => {
  const namer = new AutoNamer();
  for (let turn = 1; turn < AUTO_NAME_TURN_THRESHOLD; turn++) {
    assert.equal(namer.noteTurn("MANAGER-0a1b2c3d", true), false);
  }
  // One attempt per turn, retried until the attempt budget runs out.
  for (let attempt = 0; attempt < AUTO_NAME_MAX_ATTEMPTS; attempt++) {
    assert.equal(namer.noteTurn("MANAGER-0a1b2c3d", true), true);
  }
  assert.equal(namer.noteTurn("MANAGER-0a1b2c3d", true), false);
});

test("AutoNamer settles permanently once the attempt succeeds", () => {
  const namer = new AutoNamer();
  for (let turn = 1; turn < AUTO_NAME_TURN_THRESHOLD; turn++) namer.noteTurn("MANAGER-0a1b2c3d", true);
  assert.equal(namer.noteTurn("MANAGER-0a1b2c3d", true), true);
  // The applied MAN-<title> name is not a default name, so later turns settle.
  assert.equal(namer.noteTurn("MAN-调试构建脚本", true), false);
  assert.equal(namer.noteTurn("MAN-调试构建脚本", true), false);
});

test("AutoNamer stays silent when disabled or when the user owns the name", () => {
  const disabled = new AutoNamer();
  for (let turn = 0; turn < AUTO_NAME_TURN_THRESHOLD; turn++) {
    disabled.noteTurn("MANAGER-0a1b2c3d", false);
  }
  // Disabled turns consume no attempt, so enabling later still fires.
  assert.equal(disabled.noteTurn("MANAGER-0a1b2c3d", true), true);

  const renamed = new AutoNamer();
  renamed.noteExternalName("我的窗口");
  for (let turn = 0; turn < AUTO_NAME_TURN_THRESHOLD; turn++) {
    assert.equal(renamed.noteTurn("我的窗口", true), false);
  }

  // The bootstrap MANAGER-<id> name is not treated as a user rename.
  const bootstrap = new AutoNamer();
  bootstrap.noteExternalName("MANAGER-0a1b2c3d");
  for (let turn = 1; turn < AUTO_NAME_TURN_THRESHOLD; turn++) bootstrap.noteTurn("MANAGER-0a1b2c3d", true);
  assert.equal(bootstrap.noteTurn("MANAGER-0a1b2c3d", true), true);

  // A cleared name also counts as the user taking over.
  const cleared = new AutoNamer();
  cleared.noteExternalName(undefined);
  for (let turn = 0; turn < AUTO_NAME_TURN_THRESHOLD; turn++) {
    assert.equal(cleared.noteTurn(undefined, true), false);
  }

  // A custom current name at the threshold turn blocks the attempt.
  const custom = new AutoNamer();
  for (let turn = 1; turn < AUTO_NAME_TURN_THRESHOLD; turn++) custom.noteTurn("MANAGER-0a1b2c3d", true);
  assert.equal(custom.noteTurn("手动命名", true), false);
});

test("AutoNamer reset re-arms the one-shot attempt", () => {
  const namer = new AutoNamer();
  for (let turn = 0; turn < AUTO_NAME_TURN_THRESHOLD; turn++) namer.noteTurn("MANAGER-0a1b2c3d", true);
  namer.reset();
  for (let turn = 1; turn < AUTO_NAME_TURN_THRESHOLD; turn++) namer.noteTurn("MANAGER-0a1b2c3d", true);
  assert.equal(namer.noteTurn("MANAGER-0a1b2c3d", true), true);
});
