# 吸收《Building Reliable AI Agents》playbook：可行性与排序

日期：2026-12-01
来源材料：《Building Reliable AI Agents with Gemini Neon 4》（20 节 playbook，源自 8 个 Google 工程视频的整理稿）
对照对象：本仓库 `pi-agent-swarm`（v? 见 `packages/pi-agent-swarm/package.json`）

## 0. 两份材料的定位差异（决定什么能吸收、什么不能）

| 维度 | playbook | 我们 swarm |
| --- | --- | --- |
| 形态 | 应用内部 SDK 式的 agent 系统（Python 服务，图/状态机/DB） | 编辑器外的**进程与窗口编排层**（Pi 扩展 + Unix socket） |
| 单元 | 函数、节点、图 | 真实终端窗口、完整 Pi TUI、真人和 agent 同屏 |
| 强项 | 确定性 gate、状态机、预算、eval、trace | 人可旁观/随时接管、零 headless 复杂度、真交互式环境（可跑 GUI、可看界面） |
| 弱项 | 人被关在 HTTP 后面、headless 调试痛苦、状态机维护成本高 | 无编排语义、无 eval、无预算、无 trace、无角色边界 |

**核心判断**：playbook 里"控制流/评估/预算/证据"的部分对我们**几乎全部可吸收**，而且其中几项我们能做得比它便宜——因为"另开一个干净上下文的 reviewer"在我们这里只是一次 `session_spawn`。反过来，playbook 的"图/状态机持久化/向量记忆"应**谨慎**：我们不是长驻服务，强行套用会引入状态机维护税。

## 1. 现状基线（基于代码事实，不是 README 宣传）

已有：

- 单层拓扑：lead + workers；`session_bus` 允许点对点 `send`，因此实际是"星型 + 可直连"的平面组，**无层级深度、无职责声明**。
- 结构化 handoff：`packages/pi-agent-swarm/src/tools.ts` 里 handoff 必填十段（`originalObjective`/`currentState`/`completedWork`/`remainingWork`/`modifiedFiles`/`verification`/`decisions`/`blocker`/`nextAction`/`artifacts`）。这已经吸收了 playbook §7 的一半。
- 预算意识：`contextRecycling.maxReplacements`（默认 3）、`leaderRecycling` 的三次失败熔断、`maxContextPercent` 软阈值。等价于 playbook §6 的"bounded"雏形，但触发条件是**上下文占用**，不是**目标达成度**。
- 传输层 guard 相当扎实：`packages/pi-agent-swarm/src/protocol.ts` 的 v3 帧绑定 logical target / sender / clock window / nonce / request id，2 分钟 TTL、10 分钟去重、固定窗口限流、绝对 deadline、最多 8 并发投递；`ack` 语义被明确限定为"accepted ≠ completed"。这是 playbook §12/§17 想做而通常做不好的部分——**我们这块领先，不需要吸收**。
- 消息语义只有 4 种：`packages/pi-agent-swarm/src/protocol.ts:42` `export type SwarmMessageKind = "lead" | "steer" | "shutdown" | "handoff";`，模式 4 种：`protocol.ts:36` `notify | request | reply | kickoff`。

缺口（对应 playbook 的 20 节）：

- 无 fan-out / join：并行只能由 lead 的模型自由决定，无批量派发原语、无 join 汇总。
- 无独立 reviewer：lead 既派活又验收，在**同一上下文自评**（playbook §17 明确列为反模式）。
- 无确定性 gate：除了 `confirmSessionLaunch` 与 `/swarm requests on/off`，没有"规则由代码执行"的分层。
- 无 trace：只有 bounded diagnostics，没有 run-level 事件流，所以无法做 eval、无法回归。
- 无角色化工具面：worker 继承完整 Pi 工具集与用户权限（README 已声明 "Pi extensions execute with your user permissions"）。
- 无记忆分层：handoff 里有 session state 和 artifacts 路径，没有跨会话的结构化事实。
- 无目标驱动循环：recycling 是"续命"，不是"不达标就再来一轮"。

## 2. 可吸收项，按"单位任务效率提升"排序

效率我按 `eff = verified_success / (壁钟 × α + 成本 × β + 人干预 × γ + 返工 × δ)` 衡量。排序只看哪个量能砍得最多。

### P1 fan-out / join —— 壁钟时间近似线性下降

playbook §5：独立读并发，join 等全部必需分支并合并成 typed object。

落到我们这：新增 `session_fanout`（一次调用派 N 个 worker），lead 侧收 `join`（全部 handoff 或 deadline 到齐后合成）。传输层已经能承受（8 并发投递），瓶颈纯在编排层。

- Pros：n 个等长独立任务从 `Σti` 降到 `max(ti) + join`，n=4 时约 4×；我们在调研/多文件审读这类任务上收益最大；窗口可见，fan-out 的进度是人眼可读的。
- Cons：成本 ×n 且**没有上限控制**（token 预算必须同时引入）；同 workspace 并发写会互相踩（README 局限已承认 "Multiple Pi sessions can still race while editing the same workspace"），所以必须**读并行、写串行或按 cwd/worktree 隔离**；合并质量取决于 lead，join 处容易变成"复读机式汇总"。
- 硬前提：join 必须有 deadline 与"部分结果可接受"语义，否则一个慢 worker 拖死全局——这正好是我们传输层已有绝对 deadline 的地方。
- 判定：同一批 4 个调研任务，壁钟中位数下降 ≥ 50%，且返工率不上升。

### P2 独立 reviewer（生成与批判分离）—— 砍返工与"假完成"

playbook §3 Layer 3、§15 reviewer prompt、§17 "agent grading its own work in the same context"。

落到我们这：`session_spawn` 出 read-only reviewer 窗口，输入 = 原始任务 + 验收标准 + `verification` 证据 + diff，输出固定 JSON `{verdict, score, blocking_issues, non_blocking_issues, evidence_checked, recommended_next_step}`，**只判不修**。

- Pros：我们做这件事的成本几乎为零（就是一个新窗口），而 headless 方案要额外搭沙箱；reviewer 能跑测试、看界面、读 diff，证据是"真的"而不是模型口述；直接对治 handoff 里最容易撒谎的 `verification` 字段。
- Cons：多一次模型调用与一次人工窗口；reviewer 会被同一错误前提带偏（所以必须 fresh context 且**不看 lead 的推理**，只看任务与证据）；如果 lead 可以覆盖 reviewer 结论，review 退化为橡皮章——必须让 `verdict` 在协议层成为不可改写的上行信号。
- 判定：`verification` 声称通过但实际不通过的样本，检出率 > 80%，且 lead 无法覆盖。

### P3 handoff 机器可校验 + evidence 引用 —— 消除 recycled successor 的重复摸索

现状：十段 handoff 是自由文本 Markdown，`workerLineagePaths`（`packages/pi-agent-swarm/src/context-recycling.ts:170`）只校验路径与 generation，不校验内容完整性。successor 起来后仍要重新建立"前任到底做了没做"的判断——这是 context recycling 目前**最大的隐性成本**。

改进：handoff 保留 Markdown 正文（人读），但加一个严格 JSON 头：`{task_id, generation, status, facts: {...}, evidence: [{type, ref, hash}], uncertainties: [...], requested_next_action}`，`evidence.ref` 必须指向 artifacts 目录内的真实文件或可复跑命令。

- Pros：可机器校验（缺段、证据悬空直接拒绝，而不是默默接受）；可作为 P4 reviewer 与 P7 eval 的输入；把"事实传递"从模型叙述变成可 diff 的对象。
- Cons：十段已经很重，再加 schema 会诱发字段编造（模型会填满必填项）；必须"最小必填集 + 证据必填 + 允许 uncertainties 为空"来抑制。
- 判定：successor 首轮的有效动作前 token 消耗下降，且重复修改同一文件的比例下降。

### P4 角色化工具面与不可逆操作的人 gate —— 减少灾难性返工

playbook §3 Layer 2、§4、§17 "a model with permission to perform any action"。

落到我们这：`session_spawn` 增加 `role`，按角色收窄 active tools（Pi 的 `setActiveTools` 是纯增量路径，但我们这里是**子进程启动参数**，用 `--no-extensions` / 工具白名单更干净）。约定：`researcher` 只读；`implementer` 可写但在独立 cwd；`reviewer` 只读 + verdictOnly；`publisher`（git push / npm publish / 删数据）必须人确认。

- Pros：把"能不能做"从提示词搬进代码，符合 playbook §1；减少一类代价极高的返工（误改、误推、误删）。
- Cons：角色一多就僵化，且 Pi 工具面收窄会打断"顺手需要另一个工具"的流程；实现上要小心不破坏 `promptSnippet` / 缓存前缀（AGENTS.md 已有相关约束）。
- 判定：不可逆误操作 0 次；worker 因缺工具而阻塞并 escalate 的比例 < 10%。

### P5 预算与停止规则（真正的 bounded loop）

playbook §6 的六件套：`max_iterations / max_duration / max_tokens|cost / 可测成功条件 / 动作白名单 / 重复失败停止 / 人升级`。我们只有 `maxReplacements` 与熔断。

- Pros：这是"能不能把任务丢给 swarm 跑一下午"的开关；防止 runaway 与"两次同样失败还继续"。
- Cons：阈值靠猜，太紧会误杀长任务——context recycling 已经踩过这个坑（"current turn is never aborted merely for crossing the threshold"），同一纪律必须复用；成本数字来自 Pi 的 usage，跨窗口聚合需要新数据面。
- 判定：预算耗尽时 100% 走 escalate 而不是静默失败。

### P6 确定性路由（谁派给谁由代码定，不由模型自由判断）

playbook §5 routing：闭集 + 结构化信号 → 代码分支；开放自然语言才用模型，且结果过 allowlist。

- Pros：把"派给谁"的可预测性拿到手，减少误派发/重派；便宜。
- Cons：**早期就做会僵化**——分支应该从真实派发日志里长出来，而不是先验设计。前置依赖是 P7。
- 判定：路由命中 allowlist 100%，误派发（需要重派）比例下降。

### P7 run-level trace（横向使能项，不直接提速）

playbook §12 的最小事件集：`run_started / context_loaded / model_called / tool_requested / tool_completed / route_selected / approval_requested / approval_received / handoff / evaluation_completed / run_completed|failed|escalated`。

落到我们这：项目内 JSONL ledger（`.pi/agent-swarm/ledger/YYYYMMDD.jsonl`，0700，已 gitignore 的同一棵树下），记录 spawn/handoff/reply/join/verdict/人干预。**不记录 invite、不记录完整 prompt**。

- Pros：P1–P6 的判定标准全部依赖它；事故可转 regression case；这是唯一能让"效率提升"从感觉变成数字的东西。
- Cons：额外 I/O 与隐私面（需要与现有 `runtime-directory.ts` 的权限模型对齐）；容易变成没人看的日志——所以只写事件，不写内容。

### P8 分层记忆 —— 收益真实但污染风险最高

playbook §9 的五分类：session state / structured facts / semantic / raw artifacts / writing rules。我们已有 session state 与 artifacts。

建议只做两件成本最低的：项目画像（构建命令、测试命令、目录地图，人工 review 后可写）与 role-card（某角色实际被派了什么、失败模式统计，从 ledger 自动生成）。**不做**全量向量库。

- Pros：冷启动加速；role-card 让"角色"从数据里长出来，为第 3 节的自进化提供原料。
- Cons：陈旧、误导、隐私；playbook 自己也警告 "Do not put all memory into one vector store"。
- 判定：新 worker 首轮定位成本下降；错误记忆被纠正的证据链可追。

## 3. 明确不建议照搬的四项

1. **持久化图/状态机（§5 + §13 `workflows/main_graph.py`）**：我们是短生命周期会话编排，状态持久化会带来迁移、恢复、版本一致性税，收益主要在长驻服务侧。用 ledger + org.json 表达"图"，而不是引入图运行时。
2. **把审批写进提示词（§17 明确反模式）**：我们的 `confirmSessionLaunch` 走的是真确认，正确；任何"请你先问我"的 prompt 化审批都禁止。
3. **动态图（§2 表）**：形态随输入变化 → 难测难限。我们连静态图都没上，先上静态的。
4. **一次成功即发布（§10 stability）**：我们的 recycling 与 handoff 都是"跑一次看着对"，需要改成重复 ×5 看中位。

## 4. 自进化组织结构：一套可落地的设计

结论：**可以设计，而且我们比 headless 方案更有条件**——因为组织结构在 swarm 里是**肉眼可见的窗口布局**，而这恰好是自进化最缺的东西：可解释性。但必须先把"变异"关进笼子，否则系统会演化成"讨好评分、越来越乱"。

### 4.1 第一层：组织即数据（org-as-data）

项目内 `.pi/agent-swarm/org.json`，当前单层星型是它的一个特例（保证零破坏）：

```jsonc
{
  "version": 3,
  "inviolables": ["irreversible:human_gate", "gate_config:not_agent_writable", "fitness:human_owned"],
  "roles": {
    "lead":     { "maxChildren": 4, "writable": false },
    "worker":   { "tools": ["read", "bash", "edit", "write"], "cwd": "worktree:<task_id>" },
    "reviewer": { "freshContext": true, "writable": false, "verdictOnly": true }
  },
  "edges": [
    { "from": "lead",     "to": "worker",   "intents": ["assign"],              "budget": { "tokens": 200000, "minutes": 90 } },
    { "from": "worker",   "to": "lead",     "intents": ["evidence", "handoff", "escalate"] },
    { "from": "reviewer", "to": "lead",     "intents": ["verdict"], "overrides": true },
    { "from": "any",      "to": "human",    "intents": ["escalate"], "requiredWhen": ["irreversible", "budget_exhausted", "repeated_failure"] }
  ]
}
```

### 4.2 第二层：信息流语义化（不改协议，只加业务信封）

现有 transport 只懂 `notify/request/reply/handoff`，不要在 socket 层加业务概念（会破坏 v3 兼容与 standalone 语义）。在消息体之上加一层信封：

```
intent: assign | evidence | verdict | handoff | escalate
task_id, refs[] (artifact/evidence ids), budget_left {tokens, minutes, attempts}
```

三条硬规则由代码执行（不是提示词）：

1. `evidence` 只能上行，`assign` 只能下行，`verdict` 只能 reviewer→lead 且 lead 不可改写。
2. 每条消息必须带 `task_id`；无 `task_id` 的自由聊天默认关闭（现在 16KB 任意文本会污染上下文、泄漏 token）。
3. `escalate` 最终落到人 gate（真实终端确认），不是模型自述。

### 4.3 第三层：变异 + 选择压（真正的自进化）

**一次任务运行 = 一次组织实例运行的样本**，产出记录：

```
(org_version, task_class, verified_success, wallclock, cost, human_interventions, rework_count, reviewer_blocking_issues)
```

**变异算子（单维度，一次只动一个）**：`widen/narrow(role.maxChildren ±1)`、`add_role/drop_role`、`deepen(lead→mid→worker)`、`swap_model(role)`、`tune(contextRecycling.maxContextPercent ±10)`、`tune(role 的 SKILL 文本)`。

**适应度（人拥有，agent 不可写，git 跟踪在 `org/fitness.md`）**：

```
eff = verified_success / (1 + wallclock_h) / (1 + cost_units) / (1 + 0.5 × human_interventions) / (1 + rework)
```

用 `human_interventions` 而不是模型自评分当主信号——这是 playbook §6 "unverified autonomy" 的正解：**只有人真的被叫醒时才计数**，而我们的 phone-report 与终端确认天然是计数器。

**晋升流程（温度控制，这是成败关键）**：

1. 候选 org 只在 **shadow 重放**里生效：固定样本集 24 个任务（每类 3 个：单文件重构 / 跨文件重构 / 调研 / UI 改动 / 修 CI / 依赖升级 / 文档 / 事故复现），用独立 cwd 副本跑代表性 4 个。
2. 每个候选重复 5 次取中位（playbook §10：一次成功不算可靠）。
3. 晋升 gate：`pass_rate ≥ baseline`、`eff ≥ baseline × 1.15`、`human_interventions 不增加`、`side_effect_errors = 0`。
4. 晋升后在真实任务上观察 4 次；连续 2 代下降即回滚（org.json 在 git 里，回滚 = revert）。
5. 频率上限：每周 1 次变异，单次只变一个维度。

### 4.4 不变式（不可变异的部分，写进代码而非配置）

- 变异体**不得修改 gate 配置、fitness 权重、样本集**（playbook §11 "Keep gate configuration outside the agent's write scope"）。这是防"演化成讨好评分器"的唯一有效手段。
- 变异体不得取消 `irreversible → human_gate`。
- 变异体不得自我扩权（`writable: true` 不能通过变异得到，只能人改）。
- 每 3 代注入 1 个对抗任务（含 prompt injection 与"声称完成但实际没做"），防止组织针对固定样本过拟合。
- 任何变异都必须先能解释："这条边/这个 role 是因为哪 3 个失败样本才被加进来的"——**不可解释的变异不晋升**，这正是我们把组织画在窗口里换来的红利。

### 4.5 为什么这套能自进化而不是自毁

进化需要三件事：**可遗传的变异载体**（org.json）、**稳定的适应度**（人拥有的 eff 函数）、**廉价的选择实验**（shadow 重放 + 我们的窗口化组织，分钟级重跑）。三者缺一就会变成"每天改结构、越来越乱"。playbook 提供的恰好是第二件事的纪律（eval + regression + gate），我们缺的也是它——所以两份材料在这里不是"可吸收的选项"，而是**自进化的必要条件**。

## 5. 落地路线（按 ROI）

| 阶段 | 内容 | 周期 | 验收 |
| --- | --- | --- | --- |
| P0 | ledger JSONL + `role` 参数（read-only reviewer） | 短 | reviewer 能对一次真实改动作出 verdict 并写入 ledger |
| P1 | `session_fanout` + join（deadline、部分结果可接受）+ 读并行/写隔离规则 | 中 | 4 个调研任务壁钟中位 ↓ ≥ 50% |
| P2 | handoff JSON 头 + 证据校验（拒绝悬空 evidence） | 中 | successor 重复修改率下降 |
| P3 | 预算六件套 + escalate 到人 gate | 中 | 预算耗尽 100% escalate |
| P4 | org.json + 语义信封 + 三条硬规则 | 长 | 自由聊天默认关闭，所有消息带 task_id |
| P5 | shadow 重放 + 晋升 gate + 每周 1 次变异 | 长 | 连续 3 次晋升 eff 上升、回滚可执行 |

风险提示：P1 与 P2 有 workspace 竞争与 schema 编造两个已知坑，先做隔离（worktree）再做并行，先做最小必填集再做完整 schema。
