# Pi Agent Swarm 落地路线图（含自进化组织）

日期：2026-12-01
配套文档：`docs/proposals/absorbing-gemini-agent-playbook.md`（分析与 pros/cons）、`GEMINI.md`（来源 playbook）

本文件只回答一个问题：**这些该按什么顺序做，每个阶段什么时候允许进入下一阶段，哪一项默认不做。**

## 0. 先纠正一个混淆：收益排序 ≠ 落地排序

前一份文档按"单位任务效率提升"排序，fan-out/join 排第一。但**它不该第一个做**，原因有两个：

1. fan-out 会让同 workspace 的并发写从"偶发"变成"必然"，而我们现在连隔离都没有（README 已承认 `Multiple Pi sessions can still race while editing the same workspace`）。先并行 = 放大失败。
2. fan-out 是成本 ×n 且无上限。没有预算机制就开并行，等于把 token 支出交给模型心情。

所以落地顺序由**五个原则**决定，不是由收益大小决定：

- **A. 先冻结证据面，再改行为。** 没有 trace 就无法判断任何改动是否有效，也无法判断是否回退。
- **B. 先隔离，再并行。**
- **C. 先约束，再自动化。** 角色、预算、人 gate 必须先于任何自动派发与自动替换。
- **D. 先能表达静态结构，再允许变异。** org.json 先能稳定描述当前组织，才谈得上改它。
- **E. 每阶段必须有可测验收与回退方式。** 没有指标的不进路线。

由此得到的关键路径：**S0 → S1 → S4 → S5**（S6 并行汇入并充当 S5 的准入门）。S2/S3 是低风险快赢，可与 S4 并行。S9（自进化）在最后，且**默认不做**。

## 1. 依赖图

```
S0 证据面（ledger + 任务样本开始归档）
 │
 ├─► S1 角色与工具面（role: implementer / reviewer / researcher）
 │     │
 │     ├─► S2 独立 reviewer（fresh context，只判不修）
 │     │
 │     └─► S4 隔离（worktree / 按 task 分 cwd）
 │           │
 ├─► S6 预算六件套 + escalate 到人 ──┘
 │                              │
 │                              ▼
 │                        S5 fan-out / join   ◄── 准入门 = S4 完成 且 S6 完成
 │
 ├─► S3 handoff JSON 头 + 证据校验（提升 S2 的输入质量）
 │
 └─► S7 org.json + 语义信封 + 三条硬规则
       │
       └─► S8 shadow 回归基座（org 快照 × 固定样本集）
             │
             └─► S9 定向变异 + 谱系 + 不变式守护   ◄── 门控：样本量条件，默认不做
```

## 2. 阶段表

工作量用 S/M/L 表示相对规模，不写周数（写死周数等于编造）。

### S0 证据面 —— 唯一的全员前置

内容：项目内 JSONL ledger（`.pi/agent-swarm/ledger/YYYYMMDD.jsonl`，0700，与 `runtime-directory.ts` 同一棵权限树），记录事件：`spawn_requested / spawn_ready / task_sent / reply / handoff_published / handoff_accepted / verdict / join / approval_requested / approval_received / run_completed|failed|escalated`，外加 `org_version / task_id / role / model / tokens / wallclock`。**不写 invite、不写完整 prompt、不写消息正文**。

同阶段并行做一件没有代码的事：**归档任务样本**。每次真实派发，把指令原文与验收标准存成 `evals/cases/<date>-<slug>.md`。

样本现状（回溯第一批已完成）：已从本机 1111 个 session 中提取 1481 个任务段，人工审核定稿 14 条入池（8 条 L0-A、4 条 L0-B、2 条 L0-C），明细见 `docs/proposals/l0-sample-annotations.md`。**但按 S8 的 8 类划分，调研/依赖升级/修 CI 三类仍为 0**，需定向补。回溯样本缺 `trace_id`，无法与 ledger 关联，因此 ledger 建成后以自动记录为主、回溯为辅。

- 依赖：无
- 工作量：S
- 验收：跑一次真实 spawn→handoff→reply，ledger 里能拼出完整时间线；`grep -c` 能算出一次任务的 tokens 与壁钟
- 回退：删目录，无行为影响（只写不读）

#### S0 交付任务单（可直接交给开发 agent）

**目标**：任何一次 `spawn → task → handoff → reply` 都能在事后用一条命令还原时间线、tokens、壁钟、成本。

**落点文件**

- 新建 `packages/pi-agent-swarm/src/ledger.ts`（预计 120–180 行）
- 接入 `packages/pi-agent-swarm/src/swarm-controller.ts` 的 spawn / handoff / reply 三条路径
- 复用 `packages/pi-agent-swarm/src/runtime-directory.ts` 的目录创建与 0700 权限逻辑
- 配置加到 `packages/pi-agent-swarm/src/settings.ts`：`ledger.enabled`（默认 `true`）、`ledger.retentionDays`（默认 `30`）

**事件 schema**（每行一个 JSON，字段名固定，公共字段 `ts` / `event` / `task_id` / `org_version` / `role` / `model`）

| event | 追加字段 | 触发点 |
|---|---|---|
| `spawn_requested` | `direction` `allowRequests` `contextRecycling` `parent_task_id` | controller 收到 spawn 请求 |
| `spawn_ready` | `session_id` `ready_ms` | 子会话认证就绪 |
| `task_sent` | `chars` `mode` | 消息投递（mode 取 notify/request/reply） |
| `reply` | `chars` `mode` | 收到回复 |
| `handoff_published` | `generation` `lineage_id` | worker 发布 handoff |
| `handoff_accepted` | `accepted` `reason` | lead 接收或拒绝 |
| `verdict` | `verdict` `source` | reviewer 或 lead 给出结论 |
| `join` | `expected` `received` `timed_out` | fan-out 汇合（S5 之前 `expected` 恒为 1） |
| `approval_requested` | `action` `irreversible` | 需要人确认 |
| `approval_received` | `approved` `by` | 人确认 |
| `run_completed` | `tokens` `wallclock_ms` `cost_usd` `stop_reason` | 任务结束 |
| `run_failed` | `error_class` `retryable` | 失败 |
| `run_escalated` | `reason` `budget_left` | 升级到人 |

**硬性禁止**（写进代码注释，并各配一条测试断言）

- 不写 invite token、不写完整 prompt、不写消息正文，只写长度与摘要
- 不记录用户输入原文
- 超过 `retentionDays` 的文件在启动时归档为 `.jsonl.gz`，不删除，保留可审计

**验收（三条都要能跑通）**

```sh
# 1. 手动开一个 worker 派一个任务，然后还原时间线
f=.pi/agent-swarm/ledger/$(date +%Y%m%d).jsonl
jq -r 'select(.task_id=="<id>") | "\(.ts) \(.event)"' "$f"

# 2. tokens 与壁钟可算
jq -s 'map(select(.event=="run_completed"))[0] | {tokens, wallclock_ms}' "$f"

# 3. 敏感内容缺席
grep -c -E '"invite"|"prompt"|"body"' "$f"   # 必须为 0
```

**不做**

- 不做查询 CLI（能 `jq` 即可）
- 不做远程上报、不做实时订阅
- 不改任何现有行为（只写不读）

**回退**：`ledger.enabled=false` 或删目录，行为零变化。

### S1 角色与工具面

内容：`session_spawn` 增加 `role`（`implementer` / `researcher` / `reviewer`），由 `pi-invocation.ts` 拼出不同的启动参数：`researcher`/`reviewer` 只读工具面，`reviewer` 强制 fresh context 且不给写工具。角色进 ledger 的 `role` 字段。

- 依赖：S0（要先能记录角色）
- 工作量：S
- 验收：`reviewer` 窗口里 `edit`/`write`/`bash` 写操作不可用（不是靠提示词）；ledger 每条 spawn 都有 role
- 回退：role 默认 `implementer` = 现状

### S2 独立 reviewer（快赢）

内容：`spawn role=reviewer` + 固定输出 JSON `{verdict, score, blocking_issues, non_blocking_issues, evidence_checked, recommended_next_step}`，输入只有"原始任务 + 验收标准 + diff + 工作区"，**不给 lead 的推理链**。协议层约束：`verdict` 是上行信号，lead 不得改写，只能在下次派发里回应。

- 依赖：S0、S1
- 工作量：S
- 验收：构造 3 个"声称完成但实际没做"的样本，检出 ≥ 2；ledger 里 verdict 与 handoff 的 `verification` 冲突时能被统计
- 回退：不 spawn reviewer 即回到现状

### S3 handoff 机器可校验 + evidence 引用

内容：handoff 保留 Markdown 正文（人读），加严格 JSON 头 `{task_id, generation, status, facts, evidence:[{type, ref, hash}], uncertainties, requested_next_action}`；校验逻辑放在 `context-recycling.ts` 的 `workerLineagePaths`（`packages/pi-agent-swarm/src/context-recycling.ts:170`）旁边，证据悬空直接拒绝接收。必填集取最小（`task_id/status/nextAction/evidence`），其余可选——防止模型填满必填项编造内容。

- 依赖：S0
- 工作量：M
- 验收：故意提交一条 `evidence.ref` 指向不存在文件的 handoff，被拒绝且错误信息可读；successor 首轮有效动作前的 token 消耗下降
- 回退：JSON 头可选，缺失时退回现有十段解析

### S4 隔离

内容：每个可写 worker 得到独立 cwd（git worktree 或复制副本），默认不在主工作区写；隔离目录命名绑定 `task_id`，成功后由人决定是否合并。这是 S5 的硬前置。

- 依赖：S1（按角色决定谁需要隔离）
- 工作量：M
- 验收：两个 worker 同时改同一仓库不同文件，互不干扰且 `git status` 清晰；清理脚本幂等
- 回退：配置项 `isolation: "none"` 回到现状（默认 none，人开）

### S6 预算六件套 + escalate

内容：`max_iterations / max_duration / max_tokens|cost / 可测成功条件 / 动作白名单 / 重复失败停止`，配置放进 `settings.ts`（已有原子写与未知字段保留）。预算耗尽的唯一出口是 `escalate` 到人 gate（真实终端确认），不是静默失败、不是模型自述已完成。

- 依赖：S0（需要 cost 数据）
- 工作量：M
- 验收：预算打满时 100% 走 escalate；连续两次相同失败即停
- 回退：预算值设成极大 = 现状

纪律复用：`contextRecycling` 已经确立的规则必须原样继承——**当前 turn 永不因越过阈值被中止**。

### S5 fan-out / join —— 效率杠杆最大，但排在第四位

内容：`session_fanout` 一次派 N 个 worker（N 受 `maxChildren` 限制），`join` 等全部 handoff 或 deadline 到达后合成 typed 结果，支持"部分结果可接受"。

**读并行、写串行**：`researcher` 可 fan-out；`implementer` 的写分支只能并行在各自隔离 cwd（S4）里。

- 依赖：S4 **且** S6（两者都是准入门，缺一不开）
- 工作量：L
- 验收：4 个调研任务壁钟中位 ↓ ≥ 50%；单 worker 超时不影响 join 交付；成本不超预算上限
- 回退：不调 `session_fanout` 即回到逐个 spawn

### S7 org.json + 语义信封

内容：项目内 `.pi/agent-swarm/org.json` 表达 roles / edges / budget / `maxChildren`，当前单层星型是它的一个特例（零破坏）。消息加业务信封 `intent: assign|evidence|verdict|handoff|escalate` + `task_id` + `budget_left`，**不改 socket 协议**（保 v3 兼容与 standalone 语义）。

三条硬规则由代码执行：evidence 只上行、assign 只下行、verdict 只能 reviewer→lead 且不可改写；无 `task_id` 的自由消息默认关闭。

- 依赖：S1、S6
- 工作量：L
- 验收：org.json 能完整描述"现状"且行为零变化（这是回归测试本身）；缺 task_id 的消息被拒
- 回退：不读 org.json，用内置默认

### S8 shadow 回归基座 —— 它首先是 eval，其次才是晋升台

内容：固定任务样本集（24 个，每类 3 个：单文件重构 / 跨文件重构 / 调研 / UI / 修 CI / 依赖升级 / 文档 / 事故复现），在隔离副本上重放某个 org 版本，重复 5 次取中位，产出 `(pass_rate, eff, human_interventions, rework, side_effect_errors)`。

**价值独立于自进化**：改 role、改 prompt、改 fanout 宽度后，你需要它来知道有没有回退。这是 S1–S5 所有改动的安全网。

- 依赖：S0、S4、S7（需要 org 快照才能绑定版本）
- 工作量：L
- 验收：对同一 org 连续重放两次，pass_rate 波动可解释；对一次故意退化的改动给出明显下降
- 回退：不跑即无影响

### S9 定向变异 + 谱系 + 不变式守护 —— 默认不做

内容（只有触发条件满足才启动）：

- **变异算子（单维度，一次一个）**：`widen/narrow(maxChildren±1)`、`add_role/drop_role`、`deepen(lead→mid→worker)`、`swap_model(role)`、`tune(softContextPercent±10)`
- **提案来源**：从 ledger 的失败聚类反推，人（或 lead）指定其中 1 个算子。不做自动搜索。
- **谱系账本**：`org_version`、每代 eff、变异理由、晋级/回滚记录，与 org.json 同仓 git 跟踪
- **晋升 gate**：`pass_rate ≥ baseline`、`eff ≥ baseline × 1.15`、`human_interventions 不增加`、`side_effect_errors = 0`
- **观察与回滚**：晋升后观察 4 次真实任务；连续 2 代下降即 revert
- **不变式守护（代码，不是注释）**：变异体不得修改 gate 配置 / fitness 权重 / 样本集，不得自我扩权（`writable` 只能人改），不得取消 `irreversible → human_gate`；不可解释的变异不晋升
- **对抗注入**：每 3 代注入 1 个 prompt injection 与 1 个"假完成"任务

**触发条件（写死，不按时间）**：连续 4 周、每周 ≥ 20 次真实派发、任务类分布稳定。达不到就不做，只保留 S8。

- 依赖：S8 + 触发条件
- 工作量：L
- 验收：连续 3 次晋升 eff 上升且无回滚；执行一次 revert 验证回滚可用
- 回退：org.json 在 git 里，`git revert` 即回退

**为什么默认不做**：一次变异判定需要 40 次任务级运行（4 任务 × 5 次 × 基线/候选），而 4 个样本 × 5 次重复的统计力不足以区分 1.15× 的 eff 差异。在个人仓库的任务量下，自动变异等于在噪声上做选择，最可能的结果是 org 过拟合 shadow 集、真实任务退化。S9 的正确形态是"人工定向变异 + 自动评估"，不是"自动搜索"。

## 3. 阶段门（gate）

| 门 | 条件 | 不满足时 |
| --- | --- | --- |
| G0 → S1 | ledger 能拼出一次完整任务时间线 | 继续修 S0，不往上堆 |
| G1 → S4 | role 生效且 reviewer 无写工具 | 不进入隔离改造 |
| G2 → S5 | S4 隔离验证通过 **且** S6 预算生效 | fan-out 不开（成本与竞争双重失控） |
| G3 → S7 | S2/S3 至少一个上线并跑过真实任务 | 不引入 org.json（会变成空壳配置） |
| G4 → S8 | S5 或 S6 至少一个产生可测收益 | 先修收益，不做回归基座 |
| G5 → S9 | 连续 4 周每周 ≥ 20 次真实派发 | 只保留 S8 回归能力 |

## 4. 明确不做（含"以后可能"）

1. 持久化图 / 状态机运行时（playbook §5/§13 的 `main_graph.py` 形状）——收益建立在长驻进程上，我们是会话级。
2. 动态图（形态随输入变化）。
3. 全量向量记忆。最多做两件：人工 review 后的项目画像、从 ledger 自动生成的 role-card。
4. 把审批写进提示词（playbook §17 反模式）。
5. 自动变异搜索（见 S9 的统计力论证）。
6. 在共享 workspace 上并行写——任何阶段都不做。

## 5. 一页速览

```
顺序        阶段                        性质        依赖
 1   S0  ledger + 开始攒任务样本      前置使能       —
 2   S1  role / 工具面                 约束          S0
 3   S2  独立 reviewer（快赢）         效率/质量      S0,S1
 4   S3  handoff schema + 证据         效率/质量      S0
 5   S4  隔离（worktree）              正确性        S1
 6   S6  预算六件套 + escalate         约束          S0
 7   S5  fan-out / join                效率（最大）   S4且S6
 8   S7  org.json + 语义信封           结构          S1,S6
 9   S8  shadow 回归基座              安全网        S0,S4,S7
10   S9  定向变异（默认不做）          演化          S8+样本量门
```

关键路径 S0→S1→S4→S5。若只能做三件事：**S0、S2、S4**——证据面让你知道发生了什么，reviewer 拦住假完成，隔离让后续并行成为可能。

## 6. 当前进度快照

| 阶段 | 状态 | 证据 |
|---|---|---|
| S0 ledger | **未开始** | `.pi/agent-swarm/ledger/` 不存在 |
| S0 样本归档 | **部分完成** | 回溯 1481 段 → 定稿 14 条入池；调研/依赖升级/修 CI 三类为 0 |
| S1–S9 | 未开始 | — |

**当前唯一该交付开发的事是 S0 的 ledger**，规格见上方任务单。理由不是它最紧急，而是它是 S1/S2/S3/S4/S6 的共同数据源，且建成后每次真实派发都会自动产生比回溯提取更高质量的数据（带 `trace_id`、精确 commit、真实成本）。

L0 事务的剩余工作不阻塞 ledger：按 S8 的 8 类定向补 10 条样本，与 S0 并行。
