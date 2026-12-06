# Leader 会话接力机制探针

## 结论

在 Pi 1.5.0 上，预定的同窗口接力链路通过了全部四项实证。

| 前提 | 结论 | 核心证据 |
| --- | --- | --- |
| 1. `agent_settled` 发送扩展命令，命令内执行 `ctx.newSession()` | **PASS** | terminating tool 触发 settled；`/probe-handoff-apply` 进入命令上下文；`waitForIdle()` 返回；新旧会话完成切换 |
| 2. `setup`、`withSession`、消息投递和生命周期顺序 | **PASS** | 旧 shutdown → setup → 新 start → withSession；slash 命令和普通 prompt 均实际执行 |
| 3. model、thinkingLevel 和扩展自定义 name/color | **PASS** | model、thinkingLevel、sessionName 不继承；探针模块的 privateName/privateColor 保留 |
| 4. 编辑器草稿和旧 JSONL `/resume` | **PASS** | TUI 草稿自动保留；`ctx.switchSession()` 和内建 `/resume` 均恢复旧会话及旧消息 |

最终可重复证据目录：

`/home/sim/code/pi-swarm/node_modules/.cache/e2e-leader-handoff-probe/2026-11-23T17-48-24-329Z/`

其中 `report.json` 是机器可读结论，`rpc-events.jsonl` 和 `tui-events.jsonl` 是顺序证据，`old-session-before-resume.jsonl` 与 `new-session.jsonl` 是切换后的实际会话文件。

## 验证方法

探针使用两个隔离进程：

1. RPC 模式验证完整 terminating tool → settled → command → newSession → kickoff → resume 链路。
2. `script(1)` pseudo-TTY 模式验证真实编辑器草稿和内建 `/resume` 选择器。

模型侧使用进程内 faux provider。每次运行有两次确定性模型轮次：第一次返回 terminating tool call，第二次返回普通 assistant 文本。没有外部模型请求，也不依赖网络。

```bash
cd /home/sim/code/pi-swarm
node scripts/e2e-leader-handoff-probe.mjs
npm exec vitest run packages/pi-agent-swarm/test/leader-handoff-probe.test.ts -- --testTimeout=5000
```

Vitest 文件只测试脚本导出的纯 `evaluateEvidence` 判定器，不启动模型或子进程。三个用例分别验证完整证据通过、kickoff/生命周期错误失败、缺 TUI 证据失败。

## 前提 1：settled → 扩展命令 → newSession

**结论：PASS。**

探针工具返回 `terminate: true`，并登记一次性 token：

```ts
stagedSwitch = { token: args.token };
return {
  content: [{ type: "text", text: `staged ${args.token}` }],
  details: { token: args.token },
  terminate: true,
};
```

`agent_settled` 先清除 staged 状态并设置 `applying`，再发送命令：

```ts
stagedSwitch = undefined;
applying = true;
pi.sendUserMessage(`/probe-handoff-apply ${pending.token}`, {
  expandPromptTemplates: true,
});
```

命令处理器中的执行证据依次为：

```text
staged
agent_end
agent_settled
settled_send
apply_enter
after_wait
session_shutdown(reason="new")
session_start(reason="new")
```

`apply_enter` 证明扩展命令收到的是 `ExtensionCommandContext`，而不是普通模型输入。`after_wait` 证明命令里的 `await ctx.waitForIdle()` 没有死锁。后续新旧 session 文件和 withSession 事件证明 `ctx.newSession()` 可用并完成。

一个边界事实：只执行普通扩展 slash 命令不会产生 `agent_settled`。因此不能用一个 `/stage` 命令代替真实 agent turn。预定实现从 terminating tool 进入 settled，符合本探针验证的路径。

`stagedSwitch` 必须在发送 apply 前清除。新会话的普通 kickoff 也会结束一个 agent turn 并再次触发 settled；探针的 `applying` 和空 staged 状态阻止了重入。

## 前提 2：setup、withSession、消息与生命周期

**结论：PASS。**

最终 RPC 事件顺序如下：

```text
staged
agent_end                         # 旧 agent turn 终止
agent_settled
settled_send
apply_enter
after_wait                        # waitForIdle 已返回
session_shutdown(reason="new")  # 旧实例
setup                             # 收到新 SessionManager
session_start(reason="new")     # 新实例，带 previousSessionFile
with_session_enter
kickoff                           # 新 ctx 中执行 slash 命令
with_session_sent                 # await slash sendUserMessage 返回
agent_end                         # 新会话普通 prompt 的模型轮次完成
agent_settled
with_session_kickoff_sent         # await 普通 sendUserMessage 返回
new_session_result                # ctx.newSession 返回 success
```

因此，关键顺序是：

```text
await ctx.waitForIdle()
  < 旧 session_shutdown
  < setup(newSessionManager)
  < 新 session_start(reason="new")
  < withSession(replacedCtx)
```

`setup` 在新 `session_start` 前运行。它向新 SessionManager 追加的 `NEW-SESSION-SETUP-SENTINEL` 出现在新 JSONL 中。

withSession 内验证了两种投递：

- `await replacedCtx.sendUserMessage("/probe-kickoff", { expandPromptTemplates: true })` 实际执行扩展命令。
- `await replacedCtx.sendUserMessage("NEW-SESSION-KICKOFF-SENTINEL", { deliverAs: "followUp" })` 实际产生 faux 模型回答 `NEW-SESSION-MODEL-RESPONSE`。

RPC `get_messages` 同时看到普通 prompt 和模型回答。普通 prompt 的 await 在该轮 `agent_end`/`agent_settled` 后才返回，不能只把它当作同步入队操作。

`session_start` 事件早于 withSession，因此新 leader 应在 withSession 内使用 `replacedCtx`。旧 `pi`、旧 command ctx 和旧 SessionManager 不应跨切换继续使用；闭包只应携带普通数据。

## 前提 3：会话状态是否跨代继承

**结论：PASS，已测出差分。**

探针先把旧会话改为 `leader-probe/probe-b`、thinking `high`、sessionName `PROBE-CUSTOM-NAME`。新会话默认值是 `leader-probe/probe-a`、thinking `medium`。

| 状态 | 旧会话 | 新会话 | 恢复旧会话后 | 结论 |
| --- | --- | --- | --- | --- |
| model | `probe-b` | `probe-a` | `probe-b` | newSession 不继承，回退默认值 |
| thinkingLevel | `high` | `medium` | `high` | newSession 不继承，回退默认值 |
| sessionName | `PROBE-CUSTOM-NAME` | 空 | `PROBE-CUSTOM-NAME` | newSession 不继承 |
| privateName | `probe-private-name` | `probe-private-name` | 不适用 | 本次探针中保留 |
| privateColor | `magenta` | `magenta` | 不适用 | 本次探针中保留 |

privateName/privateColor 是同一扩展模块中的模块级字符串。新会话重新执行 extension factory，但复用模块缓存，所以普通模块变量保留。这只证明这种简单自定义状态的当前行为，不代表任意 session-scoped 资源都能安全复用。

实现必须显式恢复会话状态：

1. 切换前把 model provider/id、thinkingLevel、sessionName 保存为普通数据。
2. 在 withSession 内通过 `replacedCtx.pi.setModel()`、`replacedCtx.pi.setThinkingLevel()` 和 `replacedCtx.pi.setSessionName()` 恢复。
3. model 不存在或 setModel 失败时，要明确报错或采用产品定义的降级，不能静默继续使用默认模型。

## 前提 4：草稿和旧会话恢复

**结论：PASS。**

### 草稿

在真实 pseudo-TTY 中写入：

```text
LEADER-HANDOFF-DRAFT-SENTINEL
```

该字符串同时出现在：

- 切换前 `ctx.ui.getEditorText()`；
- 新 `session_start(reason="new")`；
- withSession 的 `replacedCtx.ui.getEditorText()`。

所以当前 TUI 下草稿没有被清空，实现不必为了现状强制恢复草稿。`replacedCtx.ui.setEditorText(draft)` 补偿路径也已执行并验证有效；若保留防御性补偿，必须使用新 ctx。

证据记录后，探针主动清空编辑器，只是为了继续输入内建 `/resume`。这次主动清空不属于切换行为。

### 旧 JSONL 与 parentSession

切换时显式传入：

```ts
const oldSessionFile = ctx.sessionManager.getSessionFile();
await ctx.newSession({
  parentSession: oldSessionFile,
  setup,
  withSession,
});
```

旧 JSONL 切换后仍存在且可解析，并保留 `OLD-SESSION-RESUME-SENTINEL`。新 JSONL header 和新 `session_start.previousSessionFile` 都指向旧文件。

两条恢复路径均通过：

1. `ctx.switchSession(oldSessionFile)` 后发生旧 shutdown 和 `session_start(reason="resume")`，旧 sentinel 可见。
2. pseudo-TTY 输入内建 `/resume`，选择已命名的旧父会话后，同样发生 `session_start(reason="resume")` 且旧 sentinel 可见。

恢复旧会话还恢复了旧 model、thinkingLevel 和 sessionName。

## 实现阶段必须补做的动作

- 在 `agent_settled` 发送 apply 前消费并清除 staged token，防止新会话 kickoff 的 settled 重入。
- 切换前捕获普通数据：旧 session 文件、model provider/id、thinkingLevel、sessionName，以及选择保留的草稿。
- 始终显式传 `parentSession: oldSessionFile`，不要假设 newSession 自动链接父会话。
- 在 `setup(newSessionManager)` 写入接力所需的新会话初始化信息；此处先于新 session_start。
- 在 withSession 中只使用 `replacedCtx`，显式恢复 model、thinkingLevel 和 sessionName。
- 使用 `await replacedCtx.sendUserMessage(...)` 投递下一任 leader 的首个 prompt，并等待其完成；同时设计超时和失败上报。
- 草稿在当前 TUI 中自动保留；可以保留 `getEditorText()`/`setEditorText()` 防御性补偿，但不能使用旧 UI context。
- 不要依赖旧扩展实例在 `session_shutdown` 后仍可用。简单模块数据可跨 factory 保留，session-scoped 监听器和异步任务仍需按生命周期释放和重建。

## 未验证范围

- 未使用真实在线 provider；模型轮次由确定性 faux provider 驱动。
- 未验证生产 swarm 扩展的私有 name/color 实现，只验证独立探针的模块级字段。
- 未验证崩溃、断电、并发 stagedSwitch 或切换中途进程退出的恢复。
- 内建 `/resume` 只在隔离目录的 Linux pseudo-TTY 中验证，未覆盖其他终端和平台。
- 四个目标前提均为 PASS，因此没有启用替代桥接方案，也未验证替代方案。

## 交付文件

- `/home/sim/code/pi-swarm/scripts/e2e-leader-handoff-probe.mjs`
- `/home/sim/code/pi-swarm/packages/pi-agent-swarm/test/leader-handoff-probe.test.ts`
- `/home/sim/code/pi-swarm/docs/leader-recycling-probe.md`
