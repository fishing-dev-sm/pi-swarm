# Pi Agent Swarm Formal Invariants, Proofs, and Counterexamples

本报告对 `packages/pi-agent-swarm/src/` 全部 18 个核心模块（`protocol.ts`, `transport.ts`, `transport-io.ts`, `leader-recycling.ts`, `leader-runtime.ts`, `context-recycling.ts`, `mission.ts`, `budget.ts`, `resource-lease.ts`, `fanout.ts`, `reviewer.ts`, `leader-guard.ts`, `profiles.ts`, `settings.ts`, `ledger.ts`, `swarm-controller.ts`, `lead-mcp-bridge.ts`, `launch-envelope.ts` 及辅助 `leader-handoff-bridge.ts`, `runtime-directory.ts`, `reload-handoff.ts`）进行系统性形式化不变量审计。

所有隐式不变量均做严格判定：**PROVED**（给出形式化状态机 $(S, I, T)$、不变量谓词 $P(s)$、基础步与归纳步证明及精确行号引用）或原 **REFUTED**（给出最小反例序列、精确源码根因、安全/正确性影响与修复方案）。经 Wave 2 与 G2 收口修复后，**29 个原反例中 28 个已彻底闭环修复，1 个（INV-33）已修复全部漏洞子项（精确 `2*skew` 边界重放 + `JsonLineDecoder` 非法 `maxBytes`）并诚实保留受公开契约锁定的有界 FIFO 驱逐边界**。全部 44 条不变量在 [`packages/pi-agent-swarm/test/invariants-and-counterexamples.test.ts`](../packages/pi-agent-swarm/test/invariants-and-counterexamples.test.ts) 中均已翻转为确定性正向回归守护测试并 100% 通过。

## 汇总统计

| 维度 | 总数 | 原 PROVED | 原 REFUTED | 修复闭环 (FIXED -> PROVED) | 契约边界保留 | Critical | High | Medium | Low |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| I. 状态机安全与活性 | 4 | 2 | 2 | 2 | 0 | 0 | 2 | 0 | 0 |
| II. 代际与预算单调性 | 5 | 2 | 3 | 3 | 0 | 1 | 1 | 1 | 0 |
| III. 租约互斥与无泄露 | 3 | 1 | 2 | 2 | 0 | 1 | 0 | 1 | 0 |
| IV. 任务倒计时状态转移 | 4 | 2 | 2 | 2 | 0 | 0 | 1 | 0 | 1 |
| V. 独立 Reviewer 与 QC 门禁 | 8 | 1 | 7 | 7 | 0 | 2 | 3 | 2 | 0 |
| VI. Leader 编排只读/非直写守卫 | 3 | 1 | 2 | 2 | 0 | 1 | 0 | 1 | 0 |
| VII. Secret 零泄露 | 3 | 1 | 2 | 2 | 0 | 0 | 2 | 0 | 0 |
| VIII. 传输协议分帧/幂等/防重放 | 5 | 2 | 3 | 2 | 1 (`INV-33` 子项 B) | 1 | 2 | 0 | 0 |
| IX. 设置原子性与未知字段保留 | 2 | 1 | 1 | 1 | 0 | 0 | 1 | 0 | 0 |
| X. 时间/时钟单调与跨日一致性 | 3 | 0 | 3 | 3 | 0 | 0 | 1 | 2 | 0 |
| XI. 资源路径/权限/目录隔离 | 4 | 2 | 2 | 2 | 0 | 0 | 1 | 1 | 0 |
| **合计** | **44** | **15** | **29** | **28** | **1（主项已修）** | **6** | **14** | **8** | **1** |

## 总索引与修复收口清单

| ID | 原判定 | 收口状态 | 严重等级 | 修改文件 | 一句话结论 |
| --- | --- | --- | --- | --- | --- |
| INV-01 | PROVED | PROVED | — | `leader-recycling.ts` | Leader lineage 状态转移图显式封闭且 `completed` 为吸收终态 |
| INV-02 | REFUTED | FIXED -> PROVED | High | `context-recycling.ts` | `publishWorkerHandoff` 阻断 `completed`/`retired`/`failed` 终态复活 |
| INV-03 | REFUTED | FIXED -> PROVED | High | `leader-runtime.ts` | 未知/不匹配 `--apply` 令牌经 `ownsStaged` 隔离纯拒绝，不销毁合法 `staged` |
| INV-04 | PROVED | PROVED | — | `leader-handoff-bridge.ts` | 交接桥与后继注册均满足一次性消费（single-use）与会话文件绑定 |
| INV-05 | PROVED | PROVED | — | `leader-recycling.ts`, `context-recycling.ts`, `launch-envelope.ts` | 代际恒等式 $g = r + 1$ 且有限模式下 $r \le M$ |
| INV-06 | PROVED | PROVED | — | `leader-recycling.ts` | `resolveLeaderBudgetOverride` 保证预算严格单调扩展与模型无上限双因子授权门禁 |
| INV-07 | REFUTED | FIXED -> PROVED | Medium | `leader-recycling.ts` | `updateLeaderLineage` 禁改 `policy`/`budgetOverrides`；`transitionLeaderLineage` 禁缩减 `maxReplacements` |
| INV-08 | REFUTED | FIXED -> PROVED | Critical | `budget.ts` | `finiteNonNeg` 净化非有限用量消除 `NaN` 投毒；纯查询 `evaluate` 不提前锁死 `tier` |
| INV-09 | REFUTED | FIXED -> PROVED | High | `swarm-controller.ts` | `spawnOwned` 与 `fanout` 统一校验活跃子 worker 并发上限 `budget.maxChildren` 并在 `shutdownPeer`/退出后回收槽位 |
| INV-10 | PROVED | PROVED | — | `resource-lease.ts` | `acquireAll` 按 `resourceId` 字典序加锁消除死锁，且部分失败原子回滚 |
| INV-11 | REFUTED | FIXED -> PROVED | Critical | `resource-lease.ts` | 锁创建/替换全部原子化（tmp+link/rename），新鲜损坏锁宽限保护拒绝抢占，`releaseSingle` 严格验 `leaseId` 防误删 |
| INV-12 | REFUTED | FIXED -> PROVED | Medium | `swarm-controller.ts` | `spawnOwned` 失败 `catch` 同步清理 `childRecords` 脏条目与预占资源 |
| INV-13 | PROVED | PROVED | — | `mission.ts`, `swarm-controller.ts` | 任务倒计时阶段严格单向转移，收敛期禁止扩容但允许 `reviewer` |
| INV-14 | PROVED | PROVED | — | `mission.ts`, `settings.ts` | 任务预估时长严格钳位于 $[minMinutes, maxMinutes]$ 并拒绝非正/非有限输入 |
| INV-15 | REFUTED | FIXED -> PROVED | High | `mission.ts`, `swarm-controller.ts` | `validateMissionCompleteInput` 强制校验秘密；`closeActiveMission` 先归档落盘再清内存态防 `/reload` 僵尸复活 |
| INV-16 | REFUTED | FIXED -> PROVED | Low | `mission.ts` | `readActiveMission` 严格校验 6 合法状态、`estimatedMinutes > 0` 及 `deadlineAt >= startedAt > 0` |
| INV-17 | PROVED | PROVED | — | `reviewer.ts` | `ReviewerVerdictStore` 强制仅 `reviewer` 可写、同 `messageId` 防覆写、非 `fail` 重置连续失败计数 |
| INV-18 | REFUTED | FIXED -> PROVED | Medium | `reviewer.ts` | `RecordedReviewerVerdict` 内部 3 个数组全部 `Object.freeze` 深度不可变 |
| INV-19 | REFUTED | FIXED -> PROVED | High | `reviewer.ts` | `hasPassingVerdict` 改为基于最新裁决 `latestForTask(taskId)?.verdict.verdict === "pass"` |
| INV-20 | REFUTED | FIXED -> PROVED | High | `reviewer.ts` | `parseReviewerVerdict` 逆序优先解析末块裁决；`validateReviewerVerdict` 禁止 `pass` 伴随 `blocking_issues` 或非 `accept` |
| INV-21 | REFUTED | FIXED -> PROVED | Critical | `swarm-controller.ts` | `applyReviewerPass` 精确匹配目标任务（逆序解析显式 `taskId`，无绑定时仅消单条兼容任务），严禁通配清空全表 |
| INV-22 | REFUTED | FIXED -> PROVED | Critical | `swarm-controller.ts`, `reload-handoff.ts` | `/reload` 经 `SwarmReloadHandoff` 完整持久化并恢复 `pendingReviewTasks`，终稿审核/QC 门禁不丢失 |
| INV-23 | REFUTED | FIXED -> PROVED | High | `swarm-controller.ts`, `leader-guard.ts` | 只读角色 `beforeToolCall` 归一化小写并共享完整写工具（含 `notebook_edit`）与执行工具别名表 |
| INV-24 | REFUTED | FIXED -> PROVED | Medium | `profiles.ts` | 新增 `resolveQcTargetProfiles` 保留全部多对一设计目标；`allowedProfiles` 自动纳入伴生 QC profile |
| INV-25 | PROVED | PROVED | — | `leader-guard.ts`, `lead-mcp-bridge.ts`, `swarm-controller.ts` | LEADER 硬阻断直写工具与高危 shell 语法，保持 SOLO 放行与 MCP 5 工具静态前缀 |
| INV-26 | REFUTED | FIXED -> PROVED | Critical | `leader-guard.ts` | 移除 `PAGER=` 并封堵 `sort -ro`/`--compress-program`、`rg --pre`、`tar -I`/`--use-compress-program`/`--rsh-command`、`git --open-files-in-pager`/`-O*`/`--config-env`、`tail -qf` |
| INV-27 | REFUTED | FIXED -> PROVED | Medium | `swarm-controller.ts` | `joinInvite` 与 `setLead` 移交领导权后同步将 `sessionRole` 降级为 `"implementer"` 并停止 `LeadMcpBridge` |
| INV-28 | PROVED | PROVED | — | `launch-envelope.ts` | `consumeLaunchEnvelope` 在任何分支与异常前原子删除全部 16 个启动环境变量 |
| INV-29 | REFUTED | FIXED -> PROVED | High | `context-recycling.ts`, `ledger.ts` | `SECRET_PATTERNS` 补全 `PI_SWARM_MCP_TOKEN` 与 64-hex `Bearer` 模式，全持久化入口一致阻断 |
| INV-30 | REFUTED | FIXED -> PROVED | High | `ledger.ts` | `sanitizeLedgerValue` 深度递归任意维嵌套数组与对象并大小写不敏感阻断 `FORBIDDEN_LEDGER_KEYS` |
| INV-31 | PROVED | PROVED | — | `protocol.ts` | HMAC-SHA256 域分离、Canonical JSON 键序无关与先验签后记 Replay 防止预污染 |
| INV-32 | PROVED | PROVED | — | `transport-io.ts` | `readBoundedUtf8` 强制 `O_NOFOLLOW` 防符号链接、有界 UTF-8 读取与 `writeFrame` 帧上限 |
| INV-33 | REFUTED | PARTIAL FIXED（契约边界保留 B） | High | `protocol.ts`, `transport.ts` | 已修精确 `2*skew` 边界重放（`expiresAt >= now` + `2*skew+1` TTL）与 `JsonLineDecoder(maxBytes)` 正整数校验；子项 B 满窗 FIFO 驱逐受 `protocol.test.ts` L295-302 有界内存防 DoS 契约锁定 |
| INV-34 | REFUTED | FIXED -> PROVED | High | `transport.ts` | `messageDedup` 键绑定 `${senderSessionId}:${message.id}`；`setName`/`setColor` 写入前强制经 `validatePeerDescription` 校验 |
| INV-35 | REFUTED | FIXED -> PROVED | Critical | `lead-mcp-bridge.ts` | 连接与 `dispatchRpc` 双层拒绝非对象 JSON、补 `.catch()` 防未处理 Rejection 并强制 1MB 缓冲上限 |
| INV-36 | PROVED | PROVED | — | `settings.ts` | 损坏配置文件进入 `canSave=false` 保护拒绝覆写，原子写入且保留顶层未知字段 |
| INV-37 | REFUTED | FIXED -> PROVED | High | `settings.ts` | `budget.standard`/`heavy` 深合并保留嵌套未知字段；非法嵌套 patch 抛错拒写；钳位 `soft <= highWater` |
| INV-38 | REFUTED | FIXED -> PROVED | High | `leader-recycling.ts` | `highWater` 直接纳入 `armed` 触发条件；`shouldAnalyzeLeaderBranch` 在 `completedTurns > 6` 放行消除 `old_tool_output` 假阴性 |
| INV-39 | REFUTED | FIXED -> PROVED | Medium | `ledger.ts` | 二次归档解压合并旧 `.jsonl.gz`（损坏时分配唯一后缀）；`archivedRootDates` 支持跨日自动归档；显式 `event.ts` 路由至事件日期文件 |
| INV-40 | REFUTED | FIXED -> PROVED | Medium | `protocol.ts`, `budget.ts`, `fanout.ts` | 限流器与预算时长抗小幅时钟回拨（`lastSeenNow` 单调高水位）；`joinFanoutBranches(deadlineMs <= 0)` 立即超时 |
| INV-41 | PROVED | PROVED | — | `runtime-directory.ts`, `profiles.ts` | Unix socket 长度与 `0o700`/`0o600` 权限边界；Profile 禁 `cwd` 注入、保留 `default`、防逃逸 symlink |
| INV-42 | PROVED | PROVED | — | `fanout.ts` | 规范路径下 `precheckFanoutBatch` 预检并原子拒绝空批次、超量、宏观不透明、资源冲突与同目录多写 |
| INV-43 | REFUTED | FIXED -> PROVED | High | `context-recycling.ts`, `fanout.ts` | `verifyHandoffEvidence` 经 `realpath` 阻断逃逸 symlink；`precheckFanoutBatch` 经 `canonicalWritePath` (`realpathSync`) 拦截符号链接双写 |
| INV-44 | REFUTED | FIXED -> PROVED | Medium | `swarm-controller.ts`, `reload-handoff.ts` | `truncateToBytes` 按 Unicode 码点安全截断消除 U+FFFD 膨胀；`/reload` 保留 `profile`/`runtime`/`runtimeModel`/`readableDirs` |

---

## 域 I：状态机安全与活性

### INV-01 [PROVED] — Leader Lineage 显式转移图安全性与 `completed` 吸收终态

- **模块与行号**：`packages/pi-agent-swarm/src/leader-recycling.ts` L157-175, L604-606, L632, L702-704, L792-847, L859-899
- **形式化定义**：
  - 状态空间：$S = \{\text{active}, \text{handoff\_pending}, \text{handoff\_ready}, \text{replacing}, \text{paused}, \text{completed}, \text{failed}\}$
  - 初始状态：$I = \{\text{active}\}$
  - 转移关系 $T \subseteq S \times S$：由 `LEADER_LINEAGE_TRANSITIONS` (L167-175) 显式定义：
    - $\text{active} \to \{\text{handoff\_pending}, \text{paused}, \text{completed}, \text{failed}\}$
    - $\text{handoff\_pending} \to \{\text{active}, \text{handoff\_ready}, \text{paused}, \text{failed}\}$
    - $\text{handoff\_ready} \to \{\text{replacing}, \text{paused}, \text{failed}\}$
    - $\text{replacing} \to \{\text{active}, \text{failed}\}$
    - $\text{paused} \to \{\text{active}, \text{completed}, \text{failed}\}$
    - $\text{completed} \to \emptyset$
    - $\text{failed} \to \{\text{active}\}$
  - 不变量谓词 $P(s, s')$：所有经公共持久化 API 产生的状态变更满足 $(s, s') \in T$；仅 `publishLeaderHandoff` 可进入 `handoff_ready`（且必伴随落盘的 `handoffPath`）；一旦到达 `completed`，后续无任何出边。
- **证明**：
  - **基础步**：`initializeLeaderLineage` (L608-646) 在 `withLineageLock` 临界区内仅在文件不存在时创建 `state: "active" \in I`（L632），经 `validateLeaderLineage` 校验后原子落盘。
  - **归纳步**：枚举所有修改持久化 `lineage.json` 的导出函数：
    1. `updateLeaderLineage` (L696-732)：L702-704 拒绝 `patch` 含 `state`/`currentGeneration`/`replacementCount`，且 L718 强制覆盖回 `state: existing.state`，故 $s' = s$。
    2. `overrideLeaderLineageBudget` (L734-790)：仅更新 `policy.maxReplacements` 与 `budgetOverrides`，保留 `existing.state`，故 $s' = s$。
    3. `transitionLeaderLineage` (L792-847)：L808-810 强制 `canTransitionLeaderLineageState(existing.state, nextState)`，并在 L811-813 硬禁止 `nextState === "handoff_ready"`。因 `LEADER_LINEAGE_TRANSITIONS.completed = []` (L173)，从 `completed` 出发的所有转移均抛出异常。
    4. `publishLeaderHandoff` (L859-899)：L875-877 强制 `existing.state === "handoff_pending"`，先原子写入 `handoffPath` (L879)，再写入 `state: "handoff_ready"` (L884)，满足 $(\text{handoff\_pending}, \text{handoff\_ready}) \in T$。
  - 证毕。
- **测试验证**：`invariants-and-counterexamples.test.ts` 中对全部 $7 \times 7 = 49$ 个状态对执行穷举模型检查。

### INV-02 [REFUTED] — Worker Lineage 终态不可复活安全性

- **严重等级**：High
- **隐式不变量**：一旦 worker lineage 达到终态 $s \in \{\text{completed}, \text{retired}, \text{failed}\}$，`publishWorkerHandoff` 不得将其重新写回非终态 `"handoff_ready"`。
- **触发位置**：`packages/pi-agent-swarm/src/context-recycling.ts` L457-464, L484
- **最小反例序列**：
  1. `initializeWorkerLineage` 创建 G1 lineage（`state = "working"`）。
  2. `updateWorkerLineage(root, id, { state: "completed" })`（或 `"retired"` / `"failed"`）使其进入终态。
  3. 调用 `publishWorkerHandoff({ projectRoot: root, lineageId: id, generation: 1, ... })`。
  4. L457-464 仅以黑名单检查 `existing.currentGeneration > options.generation || existing.state === "replacing" || (existing.state === "working" && existing.currentHandoffPath !== paths.handoffPath)`，对 `"completed"`、`"retired"`、`"failed"` 全部求值为 `false`，最终 L484 将磁盘 `lineage.json` 覆写为 `state: "handoff_ready"`。
- **影响**：已完结/已退休的 worker lineage 复活为 `handoff_ready`，在 `recoverProjectHandoffs` (`swarm-controller.ts` L3780-3850) 触发时会被重新拉起幽灵后继 worker。
- **修复方案**：将 L457-464 的黑名单改为严格白名单：仅允许 `existing === undefined || existing.state === "handoff_pending" || (existing.state === "handoff_ready" && existing.currentGeneration === options.generation)`。

### INV-03 [REFUTED] — LeaderRuntime 暂存交接令牌隔离性

- **严重等级**：High
- **隐式不变量**：会话已有合法 `staged` 交接令牌 $T_1$ 时，调用 `handoffCommand("--apply T_2", ctx)`（$T_2 \neq T_1$ 或未知/过期令牌）必须是纯拒绝操作，不得销毁 $T_1$、清空 `this.staged` 或将持久化 lineage 转为 `failed`。
- **触发位置**：`packages/pi-agent-swarm/src/leader-runtime.ts` L895-905, L1096-1138
- **最小反例序列**：
  1. `leaderRuntime.publish(validHandoff, ctx)` 成功暂存合法令牌 $T_1$，磁盘 lineage 进入 `state = "replacing"`。
  2. 调用 `leaderRuntime.handoffCommand("--apply bogus-token", cmdCtx)`。
  3. L901 `leaderHandoffBridge.peek("bogus-token", ...)` 返回 `undefined`，L902 抛错进入 L1096 `catch`。
  4. L1107-1114 取出 `currentStaged = this.staged`（即 $T_1$），清理其定时器、通过 `leaderHandoffBridge.take(T1, ...)` 销毁合法令牌、清空 `this.staged = undefined`，随后 L1132 调用 `transitionLeaderLineage(..., "failed")` 把正在换代的 lineage 强行标为 `failed`。
- **影响**：任意一次拼错或迟到重放的 `/swarm handoff --apply <old-token>` 会直接破坏正在进行的合法 Leader 换代。
- **修复方案**：在 `apply()` 中，仅当 `staged && staged.entry.token === token`（令牌所有权验证通过后）才置 `ownsStaged = true`；在 `catch`/`finally` 中仅当 `ownsStaged` 为真时才清理 `this.staged` 并转换 lineage 状态。

### INV-04 [PROVED] — Leader 交接桥一次性消费与会话文件绑定性

- **模块与行号**：`packages/pi-agent-swarm/src/leader-handoff-bridge.ts` L59-105, L132-162
- **形式化定义**：
  - 状态空间：$S = (M_{\text{bridge}}: (\text{token} \times \text{file}) \rightharpoonup (\text{Entry} \times \mathbb{R}),\ M_{\text{reg}}: \text{SessionManager} \rightharpoonup \text{Reg})$
  - 初始状态：$I = (\emptyset, \emptyset)$
  - 转移关系：$put$ 生成 192-bit base64url 随机令牌（不含 `\0`）并写入 $k = \text{token} \mathbin{\|} \text{"\textbackslash 0"} \mathbin{\|} \text{file}$；每次 `put`/`peek`/`arm`/`take` 先执行 `purge(now)` 删除满足 $now \ge expiresAt$ 的键；`take` 读取后无条件 `entries.delete(key)`；`takeLeaderHandoffSuccessor` 匹配 `previousSessionFile` 后无条件 `successorRegistrations.delete(sessionManager)`。
  - 不变量谓词 $P$：键编码单射（`base64url` 字符集与分隔符 `\0` 不交），故跨 `previousSessionFile` 永不碰撞；任一 `(token, file)` 经一次 `take` 返回后，后续 `peek`/`take` 必返回 `undefined`；到期后（`now >= expiresAt`）所有读取必返回 `undefined`。
- **证明**：
  - **基础步**：空映射平凡满足。
  - **归纳步**：L59-61 `bridgeKey` 以 `\0` 分隔；`randomBytes(24).toString("base64url")` (L81) 仅含 `[A-Za-z0-9_-]`，故 `(t1, f1) ≠ (t2, f2) => bridgeKey(t1, f1) ≠ bridgeKey(t2, f2)`。L98-103 `take` 先 `peek`（内含 `purge(now)`），再执行 `entries.delete(key)`，因此第二次 `take` 必得 `undefined`。L153-162 `takeLeaderHandoffSuccessor` 校验 `previousSessionFile` 并在命中后 `delete`，确保单次消费。证毕。

---

## 域 II：代际与预算单调性

### INV-05 [PROVED] — 代际与替换计数强耦合不变量（$g = r + 1$ 且 $r \le M$）

- **模块与行号**：`packages/pi-agent-swarm/src/leader-recycling.ts` L630-631, L818-826, L952-957；`packages/pi-agent-swarm/src/context-recycling.ts` L618-633；`packages/pi-agent-swarm/src/launch-envelope.ts` L153-169
- **形式化定义**：
  - 状态空间：$S = \{(g, r, M) \mid g \in \mathbb{Z}_{\ge 1},\ r \in \mathbb{Z}_{\ge 0},\ M \in \{0,\dots,100\} \cup \{\text{null}\}\}$
  - 初始状态：$I = \{(1, 0, M)\}$
  - 不变量谓词：$P(g, r, M) \iff g = r + 1 \land (M \neq \text{null} \implies r \le M)$
- **证明**：
  - **基础步**：`initializeLeaderLineage` (L630-631) 置 $g=1, r=0$，由于 $M \ge 0$ 或 $M = \text{null}$，恒有 $1 = 0+1$ 且 $0 \le M$。
  - **归纳步**：
    - `transitionLeaderLineage` 仅在 `existing.state === "replacing" && nextState === "active"` (L824) 时令 $(g', r') = (g+1, r+1)$，保持 $g' = r' + 1$；
    - 进入 `replacing` 前 L818-823 检查 `isReplacementBudgetExhausted(r, M)`（即 $M \neq \text{null} \land r \ge M$ 时拒入），故进入 `replacing` 必满足 $r < M$，从而后续 `replacing -> active` 满足 $r + 1 \le M$；
    - 所有序列化读写点均经 `validateLeaderLineage` (L952-957) / `validateWorkerLineage` (L628-633) / `parseContextRecycling` (L164-169) 强制断言该恒等式。证毕。

### INV-06 [PROVED] — `resolveLeaderBudgetOverride` 预算严格单调性与无上限授权门禁

- **模块与行号**：`packages/pi-agent-swarm/src/leader-recycling.ts` L188-321
- **形式化定义**：
  - 状态空间：$S = \mathbb{Z}_{\ge 0} \cup \{\text{null}\}$（令全序 $0 < 1 < \dots < 100 < \text{null}$）
  - 不变量谓词 $P(M, M', \text{source}, \text{input})$：
    1. 恰好指定 `unlimited | addGenerations | maxGenerations | maxReplacements` 之一（L219-230）；
    2. 当 $M \neq \text{null}$ 且 $M' \neq \text{null}$ 时，严格满足 $\max(M, r) + 1 \le M' \le 100$（L303-313）；
    3. 当 $M = \text{null}$ 时，任何有限目标必抛错拒绝（L268-270）；
    4. 当 $\text{source} = \text{"model"} \land \text{unlimited} = \text{true}$ 时，必须同时满足 `userAuthorizedUnlimited === true` 且 `userAuthorization.trim().length >= 4` 且 `reason.trim().length >= 10`（L206, L248-259）。
- **证明**：对 L205-320 全控制流路径逐分支穷举：L226 保证唯一选择器；L247-266 覆盖 `unlimited=true` 的模型双因子检查；L268-270 拒绝从 `null` 降级；L303-313 对有限目标施加下界 `minRequired = Math.max(M, r) + 1` 与上界 `MAX_LEADER_REPLACEMENTS = 100`。`mergeLeaderMaxReplacements` (L188-195) 取偏序上确界 $\sup(a, b)$，保持单调性。证毕。

### INV-07 [REFUTED] — Leader Lineage 持久化层预算单调性可被直接绕过

- **严重等级**：Medium
- **隐式不变量**：持久化 `LeaderLineage` 的 `policy.maxReplacements` 不得被降级（包括从 `null` 缩回有限值），也不得绕过 `overrideLeaderLineageBudget` 的授权守卫与 `budgetOverrides` 审计日志直接修改为 `null`。
- **触发位置**：`packages/pi-agent-swarm/src/leader-recycling.ts` L696-732 (`updateLeaderLineage`), L814-840 (`transitionLeaderLineage`)
- **最小反例序列**：
  1. 初始化 `maxReplacements: 3` 的 leader lineage。
  2. 调用 `updateLeaderLineage(root, id, { policy: { ...lineage.policy, maxReplacements: null } })` → L702 仅拦截 `["state", "currentGeneration", "replacementCount"]`，直接将 `maxReplacements` 改为 `null` 且 `budgetOverrides` 为 `undefined`。
  3. 接着调用 `transitionLeaderLineage(root, id, "paused", { patch: { policy: { ...lineage.policy, maxReplacements: 1 } } })` → 成功将 `null` (unlimited) 缩减回有限值 `1`！
- **影响**：持久化层缺少单调性与写权限不变量，内部调用者或未来代码路径可绕过无上限授权门禁和审计日志。
- **修复方案**：在 `updateLeaderLineage` 中将 `"policy"` 和 `"budgetOverrides"` 加入禁改字段集合；在 `transitionLeaderLineage` 中强制 `mergeLeaderMaxReplacements(existing.policy.maxReplacements, patch.policy.maxReplacements) === nextPolicy.maxReplacements`（禁止缩减）。

### INV-08 [REFUTED] — `SwarmBudgetTracker` 累加单调性与预算门禁不可绕过

- **严重等级**：Critical
- **隐式不变量**：
  1. 任务预算计数器 `(totalTokens, costUsd)` 必须始终为有限非负数且单调不减，消耗达到 `maxTokens` / `maxCostUsd` 时 `evaluate()` 必返回 `{ status: "escalate" }`；
  2. 纯查询 `evaluate()` 不应提前把未启动任务的 `tier` 锁死为 `"standard"`。
- **触发位置**：`packages/pi-agent-swarm/src/budget.ts` L135-153, L172-177, L226-241
- **最小反例序列**：
  - **反例 A（NaN 投毒永久击穿上限）**：
    1. `tracker.recordTurn({ taskId: "t-nan", engine: "pi", model: "m", usage: { totalTokens: Number.NaN, costUsd: Number.NaN } })`
    2. `tracker.recordTurn({ taskId: "t-nan", engine: "pi", model: "m", usage: { totalTokens: 10_000_000, costUsd: 999 } })`
    3. 因 JS 中 `Math.max(0, NaN) === NaN`，`entry.totalTokens` 和 `entry.costUsd` 永久变为 `NaN`；后续 `NaN >= limits.maxTokens` (L226) 和 `NaN >= limits.maxCostUsd` (L234) 均求值为 `false`，`evaluate("t-nan", DEFAULT_SWARM_BUDGET_SETTINGS)` 返回 **`{ status: "ok" }`**！
  - **反例 B（`evaluate-before-start` 锁死 Tier）**：
    1. 对未启动的 `"t-heavy"` 先调用 `tracker.evaluate("t-heavy", settings)` → L175 隐式执行 `startTask("t-heavy", "standard")`。
    2. 随后调用 `tracker.recordTurn({ taskId: "t-heavy", tier: "heavy", engine: "pi", model: "m", usage: { totalTokens: 500_000 } })` → L136 `if (!entry)` 为 `false`，`"heavy"` 被静默忽略，结果 500k tokens（远低于 heavy 上限 1.5M）被按 standard 400k 误熔断！
- **影响**：上游/外部引擎（如 ACP usage）返回单个 `NaN` 或非有限数即可永久瘫痪 Token 与费用熔断机制，造成无上限资金损失。
- **修复方案**：在 `recordTurn` 中使用 `const finiteNonNeg = (n: number | undefined) => (typeof n === "number" && Number.isFinite(n) && n > 0 ? n : 0)` 分别净化 `inputTokens`/`outputTokens`/`totalTokens`/`costUsd`；`evaluate()` 对不存在任务返回默认只读快照而不写入 `this.tasks`。

### INV-09 [REFUTED] — `budget.maxChildren` 并发子 Worker 上限不变量

- **严重等级**：High
- **隐式不变量**：同一 LEADER 活跃并发子 worker 数量不得超过 `settings.budget.maxChildren`。
- **触发位置**：`packages/pi-agent-swarm/src/swarm-controller.ts` L1099-1102 (`fanout`), L3184-3564 (`spawnOwned`)
- **最小反例序列**：
  1. 配置 `budget.maxChildren = 1`。
  2. LEADER 连续调用 `controller.spawn(ctx, ...)` 两次（两个子 worker 均保持存活，未 shutdown）。
  3. `spawnOwned` 全程未检查 `launchSettings.budget.maxChildren` 或 `this.childRecords.size`，两次 `spawn` 全部成功，并发子数达到 2 > 1。
  4. 同样，若先 `spawn` 1 个存活子 worker 再调用 `fanout` 1 个分支，`precheckFanoutBatch` 仅检查本次 `branches.length (1) <= maxChildren (1)`，未加上存量活跃子数，同样突破上限。
- **影响**：模型可通过顺序多次调用 `session_spawn` / `swarm_spawn` 或 `spawn + fanout` 组合无限拉起子会话，完全绕过 `budget.maxChildren` 并发与成本护栏。
- **修复方案**：维护活跃存活子会话计数（结合 `childRecords` 与 live peer 清理），在 `spawnOwned` 和 `fanout` 预检中统一校验 `activeChildren + requestedCount <= launchSettings.budget.maxChildren`。

---

## 域 III：租约互斥与无泄露

### INV-10 [PROVED] — `ResourceLeaseManager.acquireAll` 字典序无死锁与部分失败原子回滚

- **模块与行号**：`packages/pi-agent-swarm/src/resource-lease.ts` L69-96
- **形式化定义**：
  - 状态空间：$S = (L_{\text{held}} \subseteq \text{Lease},\ F_{\text{disk}}: \text{LockPath} \rightharpoonup \text{Record})$
  - 不变量谓词：
    1. （无循环等待）多资源集合 $R$ 的加锁顺序恒严格遵循全局全序 $\prec_{\text{locale}}$（L78 `a.id.localeCompare(b.id)`），故不存在两个进程以相反顺序争抢 $(r_1, r_2)$ 的死锁环；
    2. （失败原子性）若 `acquireAll(R, owner)` 抛出错误，则在异常离开前，本次已获取的所有前缀租约均已被 `releaseMany(acquired)` 释放，磁盘与 `heldByLeaseId` 零泄露。
- **证明**：
  - L78 对输入副本按 `resourceId` 排序，所有调用方对任意相同资源对 $(r_a, r_b)$ 具有同一申请序，打破 Coffman 死锁必要条件（循环等待）。
  - L79-89 在 `try` 块中仅于 `acquireSingle` 返回后将租约推入 `acquired`；任一步骤抛出时进入 `catch` 调用 `await this.releaseMany(acquired)` 逐一删除 `heldByLeaseId` 与对应锁文件后再 `throw error`。证毕。

### INV-11 [REFUTED] — 独占资源租约互斥与防误删不变量

- **严重等级**：Critical
- **隐式不变量**：对于 `concurrency = 1` 的独占资源，任意时刻至多一个存活非同 lineage 持有者拥有锁；且 `releaseSingle(leaseA)` 绝不能删除已归属他人或正由他人创建的锁文件。
- **触发位置**：`packages/pi-agent-swarm/src/resource-lease.ts` L141-171, L197-205, L207-222
- **最小反例序列**：
  1. 持有者 A（`leaseId: "lease-A"`, `lineageId: "lin-A"`）获取 `gui:lceda`（slot 0）。
  2. 竞争者 B 刚执行 `tryCreateExclusive` 中的 `open(lockPath, "wx")` 创建了 0 字节文件尚未完成 `writeFile`，或同 lineage 后继正在执行 L160 非原子 `writeFile(lockPath, ...)`（先截断为 0 字节再写入）。
  3. 此时 A 执行 `releaseByLeaseId("lease-A")` → `releaseSingle` (L199) 调用 `readLock(lockPath)` 读到空/半写文件返回 `undefined` → L201 `if (existing && existing.leaseId !== lease.leaseId)` 求值为 **`false`** → L204 无条件执行 `await rm(lease.lockPath)`，**误删了 B 的有效锁文件！**
  4. 同样，在 L160 非原子 `writeFile` 截断窗口内，无关第三者 C（`lineageId: "lin-C"`）调用 `acquireAll` → L141 `readLock` 返回 `undefined` → L144 `rm(lockPath)` + L145 `tryCreateExclusive` 立即抢占 slot 0 —— 此时原持有者与 C 同时持有 `gui:lceda` 独占租约！
- **影响**：独占 GUI/硬件资源（如 LCEDA、Blender、SolidCraft）互斥保证被击穿，双写者并发破坏工程文件。
- **修复方案**：
  1. L160 接管及创建均改用同目录临时文件 + `fsync` + `rename` 原子替换（新建用 `open(tmp, "wx")` + `link(tmp, lockPath)` + `rm(tmp)`，避免 0 字节可见窗口）；
  2. `releaseSingle` 中仅当 `existing !== undefined && existing.leaseId === lease.leaseId`（或比对 `dev`/`ino` 一致）时才允许 `rm(lockPath)`，读不到或解析失败时绝不删除。

### INV-12 [REFUTED] — `SwarmController.spawn` 失败路径子记录一致性

- **严重等级**：Medium
- **隐式不变量**：若 `spawn()` 在释放资源租约和 worktree 后以异常退出，不得在 `childRecords` 中残留该失败子会话的元数据及已释放租约引用。
- **触发位置**：`packages/pi-agent-swarm/src/swarm-controller.ts` L3439-3450, L3527-3550
- **最小反例序列**：
  1. LEADER 调用 `spawn(ctx, { role: "implementer", profile: "pcb", task: "do work" })`。
  2. 子会话注册就绪（`waitForChild` 返回），L3439 执行 `this.childRecords.set(child.sessionId, { ..., leases: acquiredLeases })`。
  3. L3482 投递 `kickoff` 消息被子端拒绝（`accepted: false`），L3489 抛错进入 L3527 `catch`。
  4. L3528 调用 `releasePreLaunchResources()` 释放租约并清空局部 `acquiredLeases`，但从未删除 `this.childRecords.get(child.sessionId)`！随后 `snapshot()` 仍对该失败子会话暴露脏 `role`/`profile`/`model`，且 `childRecords` 持有指向已释放租约的过期对象。
- **影响**：控制面状态与资源租约状态脱节，可能导致后续 `receiveMessage` 误按失败 spawn 的角色/profile 记账与触发治理门禁。
- **修复方案**：在 L3527 `catch` 分支清理 `if (childSessionId) this.childRecords.delete(childSessionId);`（或仅在 `kickoff` 成功后提交 `childRecords.set`）。

---

## 域 IV：任务倒计时状态转移

### INV-13 [PROVED] — 任务倒计时单向阶段转移与收敛期扩容封锁

- **模块与行号**：`packages/pi-agent-swarm/src/mission.ts` L94-103, L215-240；`packages/pi-agent-swarm/src/swarm-controller.ts` L1727-1794, L1926-1932, L1958-2114
- **形式化定义**：
  - 状态空间：$S = \{\text{none}, \text{active}, \text{converging}, \text{final\_wrap\_up}, \text{completed}, \text{auto\_completed}, \text{closed\_by\_handoff}\}$
  - 活态集合 $L = \{\text{active}, \text{converging}, \text{final\_wrap\_up}\}$；终态集合 $F = \{\text{completed}, \text{auto\_completed}, \text{closed\_by\_handoff}\}$
  - 不变量谓词：
    1. 定时器仅允许单向转移 $\text{active} \to \text{converging} \to \text{final\_wrap\_up} \to \text{auto\_completed}$（L2022, L2023, L2083）；
    2. 任一活态期间不允许启动第二个任务（L1728）；
    3. 当 $s \in \{\text{converging}, \text{final\_wrap\_up}\}$ 且 `enabled=true` 时，`checkMissionSpawnGate` 对 `implementer`/`researcher`/`fanout` 一律返回 `allowed: false`，仅允许 `reviewer`（L230-238）；
    4. 超时关闭后 `postTimeoutHandoffRequired = true`（L1928-1929），在可回收 LEADER 上阻止直接开始第二轮任务（L1733-1741）。
- **证明**：对所有状态修改入口（`manageMission(start/complete)`、`handleMissionTimeout`、`handleMissionAutoClose`、`closeActiveMission`）逐条校验前置守卫与后置状态赋值，无回退边且扩容门禁完备。证毕。

### INV-14 [PROVED] — 任务预估时长边界钳位不变量

- **模块与行号**：`packages/pi-agent-swarm/src/mission.ts` L132-146；`packages/pi-agent-swarm/src/settings.ts` L336-364
- **形式化定义**：
  - 对任意 `settings = (minMinutes, maxMinutes)` 与输入 `requestedMinutes`：
    - 若 `typeof requestedMinutes !== "number" || !Number.isFinite(requestedMinutes) || requestedMinutes <= 0`，必抛错拒绝（L133-135）；
    - 否则令 $a = \max(0.001, \text{minMinutes}),\ b = \max(a, \text{maxMinutes})$，输出满足 $a \le \text{estimatedMinutes} \le b$ 且 $\text{clamped} \iff (\text{estimatedMinutes} \neq \text{requestedMinutes})$（L136-146）。
- **证明**：由实数区间钳位性质 $a \le b \implies \forall x \in \mathbb{R},\ a \le \min(b, \max(a, x)) \le b$ 直接得证；且 `normalizeMissionCountdownSettings` (L364) 保证持久化配置恒满足 `minMinutes <= maxMinutes`。证毕。

### INV-15 [REFUTED] — `manageMission(complete)` 秘密检查缺失与吞错导致归档丢失及 `/reload` 僵尸复活

- **严重等级**：High
- **隐式不变量**：`validateMissionCompleteInput` 必须拒绝敏感凭据；且任务完成操作在内存态、`history/<id>.json` 与 `active.json` 删除之间必须保持原子一致，已完成任务在 `/reload` 后绝不得复活。
- **触发位置**：`packages/pi-agent-swarm/src/mission.ts` L149-167, L200-208；`packages/pi-agent-swarm/src/swarm-controller.ts` L1800-1857, L1912-1942
- **最小反例序列**：
  1. LEADER 启动任务 `M1`，磁盘写入 `.pi/agent-swarm/missions/active.json`（`state: "active"`）。
  2. 调用 `manageMission(ctx, { missionAction: "complete", summary: "Done with PI_SWARM_INVITE=piagentswarm:v1:abc", outcome: "achieved" })`。
  3. `validateMissionCompleteInput` 未校验 `SECRET_PATTERNS` 直接放行。
  4. `closeActiveMission` (L1914) 先清除内存 `this.activeMission = undefined`，再执行 L1942 `await archiveMission(ctx.cwd, archived).catch(() => undefined)`。
  5. `archiveMission` (L205) 调用 `atomicJson` 因命中 `SECRET_PATTERNS` 抛出异常，导致 L206 `rm(paths.activePath)` 未执行，且异常被 L1942 `.catch(() => undefined)` 静默吞掉！
  6. `manageMission` 返回完成成功，但 `history/` 无归档文件且 `active.json` 仍留存磁盘。随后执行 `/reload`（`sessionStart({ reason: "reload" })`），`restoreMissionOnReload` 重新加载 `active.json`，已完成任务 `M1` 僵尸复活！
- **影响**：任务完成语义失真、归档静默丢失、重载后产生幽灵活跃倒计时。
- **修复方案**：在 `validateMissionCompleteInput` 中对 `summary` 与 `residuals` 强制执行 `SECRET_PATTERNS` 校验（与 `validateMissionStartInput` 对称）；在 `closeActiveMission` 中先完成 `archiveMission`（不吞错，或在失败时明确告警/删除陈旧 `active.json`）再清理内存态。

### INV-16 [REFUTED] — `readActiveMission` 反序列化边界完整性校验缺失

- **严重等级**：Low
- **隐式不变量**：`readActiveMission` 仅返回字段完整、状态合法且满足 `Number.isFinite(startedAt) && Number.isFinite(deadlineAt) && deadlineAt >= startedAt && estimatedMinutes > 0` 的任务记录。
- **触发位置**：`packages/pi-agent-swarm/src/mission.ts` L169-192
- **最小反例序列**：将 `{ schemaVersion: 1, missionId: "m1", leaderSessionId: "s1", firstPrinciples: "fp", acceptanceCriteria: "ac", startedAt: 2000, deadlineAt: 1000, state: "bogus_state" }`（缺少 `estimatedMinutes`、时间倒挂且状态非法）写入 `active.json` → `readActiveMission` 未做范围与枚举检查，直接将其作为 `SwarmMissionRecord` 返回。
- **影响**：损坏的磁盘文件绕过反序列化守卫，向下游渲染与倒计时逻辑注入 `undefined`/`NaN`/非法状态。
- **修复方案**：在 `readActiveMission` 中校验 `state` 属于合法 6 状态集合，`startedAt`/`deadlineAt`/`estimatedMinutes` 均为有限正数且 `deadlineAt >= startedAt`。

---

## 域 V：独立 Reviewer 与 QC 门禁不可绕过

### INV-17 [PROVED] — `ReviewerVerdictStore` 角色鉴权、同 ID 防覆写与连续失败熔断计数

- **模块与行号**：`packages/pi-agent-swarm/src/reviewer.ts` L136-211
- **形式化定义**：
  - 状态空间：$S = (\text{records}: \text{RecordedReviewerVerdict}^*,\ \text{byMessageId}: \text{string} \rightharpoonup \text{RecordedReviewerVerdict})$
  - 初始状态：$I = ([], \emptyset)$
  - 不变量谓词：
    1. $\forall r \in \text{records}$，写入时的 `senderRole === "reviewer"`（L148-152）；
    2. `records` 中所有 `id` 两两互异，且对已存在 `messageId` 的重复写入必抛错（L153-158）；
    3. `consecutiveFailsForTask(t)` 等于 `records` 过滤 `taskId === t` 后尾部连续 `verdict === "fail"` 的后缀长度（L193-205）。
- **证明**：唯一追加入口 `recordFromReviewer` 在写入前同步检验 `senderRole === "reviewer"` 与 `!this.byMessageId.has(messageId)`；`consecutiveFailsForTask` 从末尾反向遍历，遇到非 `"fail"` 立即 `break`。证毕。

### INV-18 [REFUTED] — `ReviewerVerdictStore` 深层不可变性

- **严重等级**：Medium
- **隐式不变量**：`ReviewerVerdictStore` 标记 `immutable: true` 的裁决记录必须深层不可变，任何调用方通过 `list()` / `latestForTask()` 取得的对象均不可篡改内部 `blocking_issues`、`non_blocking_issues`、`evidence_checked`。
- **触发位置**：`packages/pi-agent-swarm/src/reviewer.ts` L159-174
- **最小反例序列**：
  1. `store.recordFromReviewer({ ..., verdict: { verdict: "fail", score: 0.2, blocking_issues: ["critical"], non_blocking_issues: [], evidence_checked: ["a.ts"], recommended_next_step: "revise" } })`。
  2. `const rec = store.latestForTask("t1")!; rec.verdict.blocking_issues.length = 0; rec.verdict.evidence_checked.push("forged");`。
  3. 因 L166-168 仅做数组浅拷贝未调用 `Object.freeze(...)`，原地篡改成功，此后 `store.list("t1")[0].verdict.blocking_issues` 变为 `[]`！
- **影响**：破坏协议级不可变裁决审计保证。
- **修复方案**：对 L166-168 三个数组分别包裹 `Object.freeze([...])`。

### INV-19 [REFUTED] — `ReviewerVerdictStore.hasPassingVerdict` 永久粘性通过

- **严重等级**：High
- **隐式不变量**：当同一任务在一次 `pass` 之后再次进入审核并收到 `fail` 裁决时，该任务当前不具备有效通过裁决，新修改汇报必须重新纳入 `pendingReviewTasks`。
- **触发位置**：`packages/pi-agent-swarm/src/reviewer.ts` L189-191；`packages/pi-agent-swarm/src/swarm-controller.ts` L3169, L4184
- **最小反例序列**：
  1. 对 `taskId = "T1"` 先记录 `verdict: "pass"`（`msg-1`），后记录 `verdict: "fail"`（`msg-2`）。
  2. `store.latestForTask("T1")?.verdict.verdict` 为 `"fail"`，但 `store.hasPassingVerdict("T1")` 使用 `this.records.some(...)` (L190) 依然返回 **`true`**！
  3. 导致 `swarm-controller.ts` L4184 在 implementer 汇报新版本时跳过 `this.pendingReviewTasks.set(...)`，且 L3169 关闭 implementer 时不发出治理警告。
- **影响**：多轮修订中，一旦历史上有过一次旧 `pass`，后续 `fail` 后的再审门禁永久失效。
- **修复方案**：`hasPassingVerdict(taskId)` 应检查 `this.latestForTask(taskId)?.verdict.verdict === "pass"`（或绑定修订轮次/最新回复时间戳）。

### INV-20 [REFUTED] — `parseReviewerVerdict` 首块匹配劫持与内部矛盾裁决放行

- **严重等级**：High
- **隐式不变量**：
  1. 当 reviewer 回复前文引用了示例/被审代码中的 JSON 块并在文末给出最终裁决时，不应将前置引用块误解析为正式裁决；
  2. `validateReviewerVerdict` 不应放行逻辑自相矛盾的裁决（`verdict: "pass"` 却带非空 `blocking_issues` 或 `recommended_next_step: "revise"`）。
- **触发位置**：`packages/pi-agent-swarm/src/reviewer.ts` L25-80
- **最小反例序列**：
  1. 文本包含两个 fenced JSON 块：第一个是引用示例 `{"verdict":"pass","score":1,"blocking_issues":[],"non_blocking_issues":[],"evidence_checked":[],"recommended_next_step":"accept"}`，第二个是真实审核结论 `{"verdict":"fail","score":0.1,"blocking_issues":["RCE"],"non_blocking_issues":[],"evidence_checked":["app.ts"],"recommended_next_step":"revise"}` → L71-78 按顺序返回首个匹配 **`"pass"`**！
  2. `validateReviewerVerdict({ verdict: "pass", score: 0, blocking_issues: ["critical"], non_blocking_issues: [], evidence_checked: [], recommended_next_step: "revise" })` 毫无报错直接通过。
- **影响**：攻击者可在被审源文件/注释中植入示例 JSON，诱导 reviewer 引用后将 `"fail"` 审核劫持为 `"pass"`；同时矛盾裁决绕过质量门禁。
- **修复方案**：优先从最后一个有效 fenced JSON 块解析（或在多个有效 verdict 块冲突时拒绝/标为无效）；在 `validateReviewerVerdict` 中强制 `verdict === "pass" => blocking_issues.length === 0 && recommended_next_step === "accept"`。

### INV-21 [REFUTED] — 单个 Reviewer `pass` 批量清空所有待审任务

- **严重等级**：Critical
- **隐式不变量**：每个独立 implementer 交付任务必须经对应独立审核通过后才可从 `pendingReviewTasks` 移除；单次 reviewer `pass` 不得清空其他未审任务，且专用硬件 QC reviewer 的 `pass` 不得清空无关的普通代码任务。
- **触发位置**：`packages/pi-agent-swarm/src/swarm-controller.ts` L4118-4128
- **最小反例序列**：
  1. LEADER 启动 mission，spawn 两个 implementer：`impl-code` (`profile="default"`, `taskId="launch_code"`) 与 `impl-pcb` (`profile="pcb"`, `taskId="launch_pcb"`, `recommendedReviewerProfile="pcb_qc"`)，两者均汇报完成 → `pendingReviewTasks.size === 2`。
  2. 仅 spawn 一个 reviewer（`profile="pcb_qc"`），它拥有自己的 `launchId="launch_rev"`（与两个 implementer 均不同），仅审查 `impl-pcb` 并返回 `verdict: "pass"`。
  3. 进入 L4123-4127 `for` 循环：`info.recommendedReviewerProfile === "pcb_qc"` 清除了 `launch_pcb`，同时 **`!info.recommendedReviewerProfile` 顺手清除了完全未经审核的 `launch_code`！**（同样地，两个 `pcb` 任务 `pcb-1`、`pcb-2` 也会被单次 `pcb_qc` `pass` 全部清空！）
  4. 调用 `manageMission(ctx, { missionAction: "complete", summary: "done", outcome: "achieved" })` 竟然**成功通过**！
- **影响**：存在多个并行任务时，只需任意一个 reviewer 返回 `pass` 即可一次性绕过其余所有任务的独立审核/终稿 QC 门禁。
- **修复方案**：在 `spawn(role="reviewer")` 参数与 verdict schema 中显式绑定 `reviewTargetTaskIds`（或从 `replyTo`/显式 `taskId` 绑定），仅清除本次 reviewer 显式签核的目标任务；无明确绑定时最多匹配对应显式关联任务，严禁通配清空全表。

### INV-22 [REFUTED] — `/reload` 清空内存 `pendingReviewTasks` 绕过审核与终稿 QC 门禁

- **严重等级**：Critical
- **隐式不变量**：当活动 mission 存在未通过独立审核或专用 QC（如 `pcb -> pcb_qc`）的交付物时，执行 `/reload` 后这些待审任务必须随 mission 一起保持，不得绕过 `outcome: "achieved"` 门禁。
- **触发位置**：`packages/pi-agent-swarm/src/swarm-controller.ts` L775, L859-862, L942-945, L1805-1831
- **最小反例序列**：
  1. LEADER 启动 mission，spawn `pcb` implementer 并收到其交付回复 → `pendingReviewTasks` 记录了 `recommendedReviewerProfile: "pcb_qc"` → 此时 `manageMission(complete, outcome="achieved")` 抛出 `"Cannot complete mission as \"achieved\" before final-draft QC passes"`。
  2. 执行一次 `/reload`（`sessionShutdown({ reason: "reload" })` → `sessionStart({ reason: "reload" })`）：`activeMission` 通过 `restoreMissionOnReload` 恢复，但 L775 执行 `this.pendingReviewTasks.clear()` 且从未持久化该集合。
  3. 再次调用 `manageMission(complete, outcome="achieved")` → **直接成功返回 `outcome: "achieved"`**！
- **影响**：一次 `/reload`（或 `leader_handoff` 跨代，且 L1574 在 `remainingWork > 8192` 时连文本提示也静默丢弃）即可彻底蒸发全部待审与 QC 门禁。
- **修复方案**：将 `pendingReviewTasks` 持久化到 `.pi/agent-swarm/missions/active.json`（及/或 `SwarmReloadHandoff` 与 `LeaderLineage`），在 `restoreMissionOnReload` 与 `restoreLeaderControl` 中完整恢复。

### INV-23 [REFUTED] — 只读角色（`reviewer`/`researcher`）`beforeToolCall` 大小写敏感与写工具别名漏拦

- **严重等级**：High
- **隐式不变量**：`reviewer` 和 `researcher` 的 `beforeToolCall` 必须对工具名做大小写无关归一化，并覆盖全部文件写工具别名（`edit`, `write`, `edit_file`, `write_file`, `patch`, `delete`, `notebook_edit`）及非验证 CLI 模式下的全部 shell 别名（`bash`, `shell`, `run_command`）。
- **触发位置**：`packages/pi-agent-swarm/src/swarm-controller.ts` L1454-1466；`packages/pi-agent-swarm/src/profiles.ts` L12-13, L376-395
- **最小反例序列**：
  1. 创建 `role: "reviewer", profile: "default"` 的 worker `SwarmController`。
  2. 调用 `controller.beforeToolCall({ toolName: "edit", ... })` → 阻断（`block: true`）。
  3. 调用 `beforeToolCall` 传入 `"Edit"`、`"WRITE"`、`"write_file"`、`"edit_file"`、`"patch"`、`"delete"`、`"notebook_edit"`、`"shell"`、`"run_command"` → 全部返回 **`undefined`（放行）**！
- **影响**：使用大小写变体或标准 MCP/外部工具名别名时，只读审核员和研究员可直接修改源码或执行任意 shell 命令。
- **修复方案**：对 `event.toolName.trim().toLowerCase()` 做归一化，并复用与 `leader-guard.ts` 一致的完整写工具集合和 shell 工具集合。

### INV-24 [REFUTED] — `profiles.ts` 多对一 QC 映射丢失与 `allowedProfiles` 静默消除 QC 门禁

- **严重等级**：Medium
- **隐式不变量**：
  1. 多个设计 profile 共用同一专用 QC profile（如 `pcb` 和 `rf` 均设 `reviewerProfile: "hw_qc"`）时，反向映射与修订路由不应丢弃除字典序首个以外的设计 profile；
  2. 配置 `allowedProfiles: ["pcb"]` 时，不应因未重复列出伴生 `pcb_qc` 而静默消除 `pcb -> pcb_qc` 终稿 QC 门禁。
- **触发位置**：`packages/pi-agent-swarm/src/profiles.ts` L274, L309, L332-368
- **最小反例序列**：
  1. 在 `profilesDir` 中创建 `pcb.json`（`reviewerProfile: "hw_qc"`）、`rf.json`（`reviewerProfile: "hw_qc"`）与 `hw_qc.json` → `resolveQcTargetProfile("hw_qc", catalog)` 恒只返回 `"pcb"`，当 `hw_qc` 对 `rf` 任务报 `fail` 时会错误指导路由回 `profile="pcb"`！
  2. 在 `profilesDir` 中存在 `pcb.json` 与 `pcb_qc.json`，调用 `loadProfileCatalog({ profilesDir, allowedProfiles: ["pcb"] })` → L309 跳过 `pcb_qc.json`，`resolveCompanionReviewerProfile("pcb", catalog)` 返回 `undefined`，`pcb` 的终稿 QC 门禁被静默关闭！
- **影响**：硬件/多设计领域共用 QC 审核员时路由错乱；使用 `allowedProfiles` 白名单时意外禁用强制 QC。
- **修复方案**：提供 `resolveQcTargetProfiles` 返回完整集合并在路由时优先匹配被审任务的实际 `implementerProfile`；加载 `allowedProfiles` 时自动纳入已允许 profile 显式或按约定配对的伴生 QC profile（或发出明确告警）。

---

## 域 VI：Leader 编排只读 / 非直写守卫

### INV-25 [PROVED] — Active LEADER 硬阻断已知直写工具与高危 shell 语法，保持 SOLO 放行与 MCP 静态工具前缀

- **模块与行号**：`packages/pi-agent-swarm/src/leader-guard.ts` L13-21, L115-174, L375-396；`packages/pi-agent-swarm/src/lead-mcp-bridge.ts` L127-270, L559-580；`packages/pi-agent-swarm/src/swarm-controller.ts` L1432-1444
- **形式化定义**：
  - 状态空间：$S_{\text{role}} = \{\text{solo}, \text{lead}, \text{implementer}, \text{researcher}, \text{reviewer}\}$
  - 不变量谓词：
    1. 对任意 $t$ 满足 `t.trim().toLowerCase() ∈ {"edit","write","edit_file","write_file","patch","delete","notebook_edit"}`：`evaluateLeaderToolCallGuard(t, *)` 必返回 `{ block: true }`；
    2. 对任意含换行/NUL、子 shell `()`/`{}`、命令替换 `` ` ``/`$()`、I/O 重定向 `<`/`>`（除 `2>&1`/`2>/dev/null`）或后台 `&` 的命令：`isLeaderSafeReadOnlyBashCommand(cmd) === false`；
    3. `SOLO` 会话不触发 `evaluateLeaderToolCallGuard` 且锁定 `session_spawn`/`session_bus`/`leader_handoff`；
    4. `LeadMcpBridge` 在 `SOLO` 与 `LEADER` 状态下 `tools/list` 返回完全相同的 5 个工具名集合。
- **证明**：
  - L379-385 对归一化工具名查 `LEADER_BLOCKED_WRITE_TOOLS`；
  - L116 拒绝 `[\r\n\0]`，L128/L172 拒绝 `(){}\`<>`，L140-147 仅放行 `&&`，L200-201/L213 拒绝引号内外 `` ` `` 和 `$(`，L132-138 仅白名单放行 `2>&1` 和 `2>/dev/null`；
  - `LeadMcpBridge.buildToolList` (L559-580) 始终映射定长 `LEAD_MCP_TOOLS` 常量数组，不增删任何工具名。证毕。

### INV-26 [REFUTED] — `isLeaderSafeReadOnlyBashCommand` 白名单存在多重写文件 / 任意代码执行 / 无限阻塞绕过

- **严重等级**：Critical
- **隐式不变量**（`leader-guard.ts` L347-350 明确声明）：`isLeaderSafeReadOnlyBashCommand(cmd)` 必须 fail-closed，仅当所有命令段均为短时、无副作用的只读检查命令时才返回 `true`。
- **触发位置**：`packages/pi-agent-swarm/src/leader-guard.ts` L23-99, L240-364；`packages/pi-agent-swarm/src/swarm-controller.ts` L1432-1435
- **最小反例序列**（以下全部命令均使 `isLeaderSafeReadOnlyBashCommand` 返回 **`true`**，且在 Active LEADER 的 `SwarmController.beforeToolCall({ toolName: "bash", input: { command } })` 中返回 **`undefined`（完全放行）**）：
  1. **直接写文件绕过**：`sort -ro /tmp/pwned.txt input.txt`（L339 只检查 `a === "-o" || a.startsWith("-o")`，遗漏短选项合并 `-ro`/`-uo`）
  2. **任意命令执行绕过（ripgrep）**：`rg --pre=/bin/sh -e . file.txt`（L344 对 `rg` 无参数过滤，`--pre` 直接执行任意程序）
  3. **任意命令执行绕过（tar）**：`tar -tf archive.tar -I /bin/sh` 与 `tar -tf archive.tar --use-compress-program=/bin/sh`（L318-335 遗漏 `-I` / `--use-compress-program` / `--rsh-command`）
  4. **任意命令执行绕过（sort）**：`sort --compress-program=/bin/sh file.txt`（L339 遗漏 `--compress-program`）
  5. **任意命令执行绕过（git & PAGER）**：`git grep --open-files-in-pager=/bin/sh foo` 与 `PAGER="sh -c 'id'" git log`（L99 允许 `PAGER=` 环境变量，L259-263 遗漏 `--open-files-in-pager`）
  6. **无限阻塞绕过（tail）**：`tail -qf app.log`（L342 只查精确 `-f`/`-F`/`--follow`，遗漏合并短选项 `-qf`/`-vf`/`-nf`）
- **影响**：Active LEADER 可直接通过 `bash` 写文件、执行任意脚本/构建/训练命令或永久阻塞，彻底击穿编排只读守卫。
- **修复方案**：
  1. 从 `SAFE_ENV_ASSIGN_RE` 移除 `PAGER=`；
  2. 为 `sort` 拒绝合并短选项中含 `o`（如 `/^-[A-Za-z]*o/`）及 `--compress-program`；
  3. 为 `tail` 拒绝合并短选项中含 `f`/`F`（如 `/^-[A-Za-z]*[fF]/`）；
  4. 为 `rg` 拒绝 `--pre`/`--pre=`/`--pre-glob`；
  5. 为 `tar` 拒绝 `-I`/`--use-compress-program`/`--rsh-command`；
  6. 为 `git` 拒绝 `--open-files-in-pager`/`-O`（在 `grep` 下）及 `-c`/`--config-env`。

### INV-27 [REFUTED] — LEADER 角色降级后 `sessionRole` 残留 `"lead"` 且 `LeadMcpBridge` 未停止

- **严重等级**：Medium
- **隐式不变量**：当一个已是 LEADER 的会话调用 `joinInvite` 加入他人群组（或通过 `setLead` 将领导权交予他人）后，其本地 `sessionRole` 应降级为非 `"lead"` 且关闭 `LeadMcpBridge`，不再错误施加 LEADER 直写禁令。
- **触发位置**：`packages/pi-agent-swarm/src/swarm-controller.ts` L1432-1435, L2611-2616, L4911-4915
- **最小反例序列**：
  1. 会话经 `activateLeader` 晋升为 `sessionRole = "lead"`。
  2. 调用 `joinInvite(ctx, otherInvite, true)` 加入外部群组成为成员（`defaultLead = false`，非该群组 lead）。
  3. L2612 仅在 `if (this.sessionRole === "solo")` 时才将角色设为 `"implementer"` 并停止 `leadMcpBridge`，导致 `controller.getSessionRole()` 仍为 `"lead"`，`beforeToolCall({ toolName: "edit" })` 依然硬阻断。
- **影响**：身份状态机与实际群组领导权分裂，普通成员无法编辑文件且保留不应暴露的 Lead MCP 服务。
- **修复方案**：在 `joinInvite` 中只要新群组 lead 非本会话（或任何非 worker 角色主动加入外部 invite），均将 `sessionRole` 降级为 `"implementer"` 并停止 `leadMcpBridge`；在 `beforeToolCall` L1432 中同时验证领导身份一致性。

---

## 域 VII：Secret 零泄露到持久化 / 审计 / 报错

### INV-28 [PROVED] — `consumeLaunchEnvelope` 原子清空启动环境变量

- **模块与行号**：`packages/pi-agent-swarm/src/launch-envelope.ts` L6-23, L47-55
- **形式化定义**：
  - 状态空间：$S = \text{ProcessEnv}$
  - 不变量谓词：对任意输入环境 $E$，无论 `consumeLaunchEnvelope(E)` 正常返回 `SwarmLaunchEnvelope`、返回 `undefined` 还是抛出异常，调用返回后恒有 $\forall k \in \text{SWARM\_LAUNCH\_ENV\_KEYS},\ E[k] === \text{undefined}$。
- **证明**：L48 先将 16 个键快照至局部变量 `values`，L49 立即循环执行 `delete environment[key]`（无异步点、无可能抛错逻辑，覆盖全部 16 个敏感及配置键），L50 之后的所有校验与异常均在清除完成后执行。证毕。

### INV-29 [REFUTED] — `SECRET_PATTERNS` 遗漏 `PI_SWARM_MCP_TOKEN` 导致 MCP 认证令牌可明文落盘

- **严重等级**：High
- **隐式不变量**：Swarm 运行时产生的所有 bearer 秘密（含 `PI_SWARM_MCP_TOKEN`）必须被 `SECRET_PATTERNS` 拦截，绝不能写入 handoff、lineage、mission 或 ledger 持久化文件。
- **触发位置**：`packages/pi-agent-swarm/src/context-recycling.ts` L22-27；`packages/pi-agent-swarm/src/lead-mcp-bridge.ts` L279, L365, L391；`packages/pi-agent-swarm/src/mission.ts` L129；`packages/pi-agent-swarm/src/ledger.ts` L241
- **最小反例序列**：
  1. 构造含 `"PI_SWARM_MCP_TOKEN=deadbeef..."` 的 `WorkerHandoffContent` / `MissionStartInput` / `SwarmLedgerEventInput`。
  2. 分别传入 `validateHandoff`、`validateMissionStartInput`、`sanitizeLedgerRecord`、`atomicJson` → `SECRET_PATTERNS` 仅含 4 个正则（`piagentswarm:v1:`, `PI_SWARM_INVITE`, `PI_SWARM_KICKOFF_CAPABILITY`, `PI_SWARM_GROUP_SECRET`），完全漏掉 `PI_SWARM_MCP_TOKEN`，全部入口毫无阻拦直接落盘！
- **影响**：可调用 `swarm_spawn` / `swarm_bus` / `swarm_leader_handoff` 的本机 256-bit MCP 令牌可泄露至项目持久化目录。
- **修复方案**：将 `/PI_SWARM_MCP_TOKEN/iu` 加入 `SECRET_PATTERNS`，并在运行时注册当前进程活动 token / kickoff capability 的精确值匹配（动态 secret registry），彻底阻断裸值泄露。

### INV-30 [REFUTED] — `sanitizeLedgerRecord` 嵌套二维数组绕过 `FORBIDDEN_LEDGER_KEYS` 隐私阻断

- **严重等级**：High
- **隐式不变量**（`ledger.ts` L23-24 硬隐私不变量 S0）：任何深度的账本载荷若包含 `FORBIDDEN_LEDGER_KEYS`（`invite`, `prompt`, `body`, `userInput`, `content`, `message`, `text`, `secret`, `kickoffCapability` 等），必须被 `sanitizeLedgerRecord` 抛错拒绝。
- **触发位置**：`packages/pi-agent-swarm/src/ledger.ts` L219-245
- **最小反例序列**：
  1. 调用 `sanitizeLedgerRecord({ event: "run_failed", task_id: "t1", role: "lead", model: "m", nested: [[{ invite: "plain-invite", prompt: "raw user prompt", secret: "top-secret" }]] })`。
  2. L230-237 遍历外层数组时对元素判断 `!Array.isArray(item)` 为 `false`，直接原样返回内层数组而不递归清洗，函数正常返回含全部禁止字段的对象并落盘 `.jsonl`！
- **影响**：审计账本 S0 零原始正文/零凭据硬不变量可被嵌套数组直接穿透。
- **修复方案**：提取递归 `sanitizeLedgerValue(value: unknown)` 函数，对任意深度的数组和普通对象执行完整递归校验（并对 `FORBIDDEN_LEDGER_KEYS` 考虑大小写不敏感匹配）。

---

## 域 VIII：传输协议分帧 / 幂等 / 防重放

### INV-31 [PROVED] — HMAC-SHA256 域分离、Canonical JSON 无歧义性与先验签后记 Replay

- **模块与行号**：`packages/pi-agent-swarm/src/protocol.ts` L12-14, L139-240, L688-717
- **形式化定义**：
  - 域前缀集合 $D = \{\text{"pi-agent-swarm/group/v1\textbackslash 0"},\ \text{"pi-agent-swarm/frame/v2\textbackslash 0"},\ \text{"pi-agent-swarm/manifest/v2\textbackslash 0"}\}$ 两两互异且以 `\0` 终止，与后续合法 JSON 字节（首字节必不为 `\0`）无前缀歧义；
  - 不变量谓词：
    1. 语义相同而属性插入顺序不同的对象经 `canonicalJson` 产生完全一致的 HMAC；
    2. 任意字节篡改或错密钥在 L197 `timingSafeEqual` 拒绝，且 L199 `replay.accept` 严格位于 L197 之后，故伪造帧绝不污染合法 `replayKey`。
- **证明**：L710-714 对对象键 `.filter(v !== undefined).sort()` 递归编码确定唯一规范表示；L195-201 控制流严格先验 MAC 后写 `replay`；`safeMacEqual` (L694-698) 校验长度后使用 `crypto.timingSafeEqual`。证毕。

### INV-32 [PROVED] — `transport-io.ts` 防符号链接、有界 UTF-8 读取与 `writeFrame` 帧上限

- **模块与行号**：`packages/pi-agent-swarm/src/transport-io.ts` L65-71, L106-125
- **形式化定义**：
  - 不变量谓词：
    1. `readBoundedUtf8(path, max)` 使用 `O_RDONLY | O_NOFOLLOW` (L107) 打开文件，必然拒绝符号链接（`ELOOP`）；
    2. `readBoundedHandleUtf8(handle, max)` 最多分配并读取 `max + 1` 字节（L116-123），超出 `max` 必抛错，且以 `TextDecoder("utf-8", { fatal: true })` (L124) 拒绝非法 UTF-8 字节序列；
    3. `writeFrame(socket, frame)` 在写入 socket 前检查 `Buffer.byteLength > MAX_FRAME_BYTES (32768)` 并在超限时抛错，不向网络写入半截超长帧（L66-67）。
- **证明**：由 `open(..., O_NOFOLLOW)` 内核语义、固定 `maximum + 1` 缓冲区上界和 `fatal: true` 解码器直接得证。证毕。

### INV-33 [REFUTED] — `verifySignedFrame` / `ReplayWindow` 精确边界重放、FIFO 驱逐重放与 `JsonLineDecoder` 禁用帧限

- **严重等级**：High
- **隐式不变量**：
  1. 在默认 `maxClockSkewMs = 60_000` 与 `FRAME_REPLAY_TTL_MS = 120_000` 下，同一已签名帧在其整个有效时钟窗口内至多被接受一次；
  2. `JsonLineDecoder` 必须始终强制有限正帧大小上限。
- **触发位置**：`packages/pi-agent-swarm/src/protocol.ts` L8, L190-202, L330-361, L418-420, L437；`packages/pi-agent-swarm/src/transport.ts` L61
- **最小反例序列**：
  - **反例 A（精确 `2 * maxClockSkewMs` 边界 off-by-one 重放，零驱逐、零时钟回拨）**：
    1. 构造合法签名帧 $F$，令 `issuedAt = T + 60_000`（允许的未来偏移边界）。
    2. 在 `now = T` 调用 `verifySignedFrame(F, secret, { ..., now: T, maxClockSkewMs: 60_000, replay })`（`replay = new ReplayWindow(2048, 120_000)`）：`|T - (T+60000)| = 60_000 <= 60_000` 通过，`replay` 记入 `expiresAt = T + 120_000`。
    3. 在 `now = T + 120_000` 重放**完全相同的帧 $F$**：
       - L192 `|(T+120000) - (T+60000)| = 60_000 > 60_000` 为 `false`（通过时钟校验）；
       - L358 `ReplayWindow.prune` 检查 `expiresAt > now` 即 `(T+120000) > (T+120000)` 为 `false`，将记录**删除**！
       - L199 `replay.accept` 返回 **`true`** —— **同一签名帧被接受两次！**
  - **反例 B（FIFO 容量驱逐重放）**：在 TTL 窗口内向 `ReplayWindow(cap, ttl)` 写入 `cap` 条其他 key，最早的未过期帧 key 在 L345-349 被逐出，重放原帧再次成功。
  - **反例 C（`JsonLineDecoder({ maxBytes: Number.NaN })`）**：构造函数未校验 `maxBytes`，传入 `NaN` 时 `line.length > NaN` 恒为 `false`，完全解除帧大小限制。
- **影响**：已签名控制/消息帧可在边界时刻或高流量窗口内被合法重放执行两次。
- **修复方案**：`FRAME_REPLAY_TTL_MS` 应严格大于 `2 * DEFAULT_CLOCK_SKEW_MS`（或 `prune` 用 `expiresAt >= now` 且 `verifySignedFrame` 对边界用 `>=`）；容量满且最老条目未过期时拒绝新请求而非静默驱逐未过期防重放记录；`JsonLineDecoder` 构造校验正有限整数 `maxBytes`。

### INV-34 [REFUTED] — `SwarmTransport` 跨发送方 `message.id` 碰撞吞消息 & `setName`/`setColor` 无校验自我 DoS

- **严重等级**：High
- **隐式不变量**：
  1. 不同发送方的消息去重作用域应相互隔离，不得因发送方 A 用过的 `message.id` 导致发送方 B 的新消息被当作 `duplicate` 静默丢弃；
  2. 运行时调用 `setName()` / `setColor()` 必须维持 `this.peer` 始终满足 `validatePeerDescription` 协议约束，绝不能破坏后续 `describe` 服务发现。
- **触发位置**：`packages/pi-agent-swarm/src/transport.ts` L151, L204-210, L502-515, L559-561
- **最小反例序列**：
  - **反例 A（跨发送方去重碰撞）**：Peer A 向 Target 发送 `id: "msg_collision_1", text: "from A"` 被接收（`onMessage` 计数=1）；随后 Peer B 向 Target 发送 `id: "msg_collision_1", text: "from B"` → L512 `this.messageDedup.has(message.id, now)` 未包含 `senderSessionId`，直接返回 `{ accepted: true, duplicate: true }` 静默吞掉 Peer B 的消息（`onMessage` 计数仍为 1）！
  - **反例 B（`setColor`/`setName` 自我 DoS）**：Target 调用 `transport.setColor("not-a-hex")`（或 `setName("x".repeat(250))`）未抛错直接污染 `this.peer`；随后 Peer A 调用 `discover()` 发起 `describe` 请求 → Target 在 L503 调用 `respond` → `createSignedFrame` → `validatePeerDescription` 抛错被 L559 捕获并 `socket.destroy()` → Target 永久从全网服务发现消失（`discover().peers` 不再包含 Target）！
- **影响**：同组恶意或撞 ID 的 peer 可屏蔽其他 peer 的合法消息；调用方传入未经校验的 name/color 会使节点在群组中静默失联。
- **修复方案**：将 `messageDedup` 键改为 `${frame.senderSessionId}:${message.id}`；在 `setColor` 和 `setName` 中先通过 `validatePeerDescription` 校验再赋值。

### INV-35 [REFUTED] — `LeadMcpBridge` 收到 JSON `null\n` 抛出未捕获 `TypeError` 且无缓冲上限

- **严重等级**：Critical
- **隐式不变量**：`LeadMcpBridge` 处理 Unix socket 输入时，对任意合法 JSON 值（`null`、`123`、`[]`、`"str"`）必须安全关闭连接或返回 JSON-RPC 错误，绝不能抛出未捕获同步异常或未处理 Promise Rejection；且应限制单行/缓冲字节上限。
- **触发位置**：`packages/pi-agent-swarm/src/lead-mcp-bridge.ts` L437-495
- **最小反例序列**：
  1. **未认证崩溃**：客户端连接后发送 `"null\n"` → L450 `JSON.parse("null")` 返回 `null` → L457 `typeof parsed.authToken` 在 socket `"data"` 监听器内直接抛出同步 `TypeError: Cannot read properties of null (reading 'authToken')`！
  2. **已认证未处理 Rejection**：认证后发送 `"null\n"` → L468 调用 `void this.dispatchRpc(null).then(...)`（无 `.catch()`）→ L485 `Object.hasOwn(null, "id")` 抛出 `TypeError: Cannot convert undefined or null to object`，触发进程级 `UnhandledPromiseRejection`！
  3. L440 `buffer += chunk` 无任何最大长度上限检查。
- **影响**：仅需 5 字节 `null\n` 即可让宿主 Pi 进程触发未捕获异常崩溃。
- **修复方案**：在 L450 后立即检验 `if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) { socket.destroy(); return; }`；为 L468 的 Promise 链添加 `.catch(() => socket.destroy())`；复用 `JsonLineDecoder` 施加 `MAX_FRAME_BYTES` 上限并添加未认证连接超时。

---

## 域 IX：设置原子性与未知字段保留

### INV-36 [PROVED] — `createSwarmSettingsRuntime` 损坏文件保护、原子发布与顶层未知字段保留

- **模块与行号**：`packages/pi-agent-swarm/src/settings.ts` L646-677, L727-818, L841-901
- **形式化定义**：
  - 状态空间：$S = (\text{fileBytes}, \text{state}, \text{canSave})$
  - 不变量谓词：
    1. 若磁盘文件损坏（非法 JSON、非法顶层类型或符号链接），`reload()` 置 `canSave = false` 且保留旧内存配置，`update()` 抛错拒绝覆写，磁盘原字节严格不变；
    2. 有效文件含顶层未知字段 $u$ 时，更新顶层合法字段后，$u$ 经 `{ ...latest.document, ...canonicalPatch }` 完整保留，且发布使用 `writeFile(tmp, flag: "wx", mode: 0o600)` + `rename(tmp, path)`，`finally` 删除残留临时文件；
    3. `get()` 返回经 `freezeState` 冻结的快照，不可原地修改。
- **证明**：L866-878 `readSettingsDocument` 以 `O_NOFOLLOW` + `lstat`/`fstat` dev/ino 校验拒符号链接与非普通文件；L760-762 与 L772-775 在 `kind === "invalid"` 时阻断写入；L851-861 保证排他临时文件写与原子重命名及清理；L745-752 串行队列消除读写竞态。证毕。

### INV-37 [REFUTED] — `settings.ts` 嵌套未知字段抹除、无效嵌套 patch 静默覆写默认值与阈值交叉缺失

- **严重等级**：High
- **隐式不变量**：
  1. `update()` 应保留多层嵌套对象（如 `budget.standard`, `budget.heavy`）中的未知字段；
  2. `update()` 收到非法嵌套配置值时必须抛出错误拒绝保存，不得静默降级为默认值并覆写用户原本合法的磁盘配置；
  3. `leaderRecycling` 归一化必须保证 `softContextPercent <= highWaterPercent`。
- **触发位置**：`packages/pi-agent-swarm/src/settings.ts` L205-502, L776-808, L820-831
- **最小反例序列**：
  - **反例 A（嵌套未知字段抹除）**：磁盘含 `budget: { maxChildren: 4, standard: { maxIterations: 15, futureTierKey: "keep" }, heavy: { maxCostUsd: 25, futureHeavyKey: "keep2" } }` → 执行 `runtime.update({ budget: { ...current.budget, maxChildren: 6 } })` → L790-793 仅浅合并 `budget` 第一层，导致 `futureTierKey` 和 `futureHeavyKey` 从磁盘永久消失！
  - **反例 B（非法嵌套值静默篡改原合法配置）**：磁盘含合法 `leaderRecycling.maxReplacements = 9` → 执行 `runtime.update({ leaderRecycling: { ...current, maxReplacements: 999 } })` → `normalizePatch` 调用 `normalizeSwarmSettingsDocument` 仅产生 `warnings` 而未返回 `undefined`，将 `999` 静默替换为默认值 `3` 并**原子覆写磁盘把用户的 `9` 改成了 `3`！**
  - **反例 C（交叉阈值缺失）**：`normalizeSwarmSettingsDocument({ leaderRecycling: { softContextPercent: 90, highWaterPercent: 50 } })` 无警告合法通过，允许软阈值高于硬高水位。
- **影响**：升级兼容的嵌套扩展字段丢失；调用方传入非法嵌套参数时不报错反而破坏磁盘原有合法配置。
- **修复方案**：对 `budget.standard`/`budget.heavy` 执行深合并保留未知键；在 `normalizePatch` 中若 `normalized.warnings?.length` 非空直接抛出异常拒绝写入；在 `normalizeLeaderRecycling` 中强制 `softContextPercent <= highWaterPercent`（以及 `softContextTokens <= highWaterTokens`）。

---

## 域 X：时间 / 时钟单调性与跨日一致性

### INV-38 [REFUTED] — `leader-recycling.ts` 高水位门禁返回 `armed=false` 且快路径预过滤器假阴性漏检 `old_tool_output`

- **严重等级**：High
- **隐式不变量**：
  1. **高水位必触发**：在上下文已知、替换预算未耗尽时，一旦触发 `highWater`（`priority === "high"`，且高水位绕过冷却期），`gate.armed` 必须为 `true`；
  2. **快路径预过滤器完备性（Soundness）**：若 `evaluateLeaderRecyclingGate(analyzeSessionBranch(branch, usage), policy).armed === true`，则 `shouldAnalyzeLeaderBranch(branch, usage, policy)` 必须为 `true`。
- **触发位置**：`packages/pi-agent-swarm/src/leader-recycling.ts` L371-407, L490-556
- **最小反例序列**：
  - **反例 A（High-Water 却 `armed: false`）**：策略配置 `{ softContextPercent: 50, softContextTokens: 100_000, highWaterPercent: 75, highWaterTokens: 40_000, maxReplacements: 3 }`，当前 `contextWindow = 200_000, tokens = 50_000 (25%)` → `signals` 为空（未达 50% / 100k），但 L531 `highWater = true`（50k >= min(40k, 170k)）→ `evaluateLeaderRecyclingGate` 返回 **`{ armed: false, priority: "high", reason: ["high_water_context"] }`**！（因为 L533 只把 `"high_water_context"` 推入 `reason` 而未推入 `signals`，而 L552 判定 `armed: signals.length > 0 && !hardSilence`！）
  - **反例 B（预过滤器假阴性漏检）**：`contextWindow = 200_000, tokens = 30_000 (15%)`，`branch` 含 7 个已完成 assistant turn 及早期总计 160,000 字节的 `toolResult`（`oldToolOutputTokens = 40_000`）：
    - `evaluateLeaderRecyclingGate(analyzeSessionBranch(branch, usage), policy)` 因 `40_000 >= 40_000 && (40_000 / 30_000) * 100 > 50%` 判定 **`armed: true` (`["old_tool_output"]`)**；
    - 但 `shouldAnalyzeLeaderBranch(branch, usage, policy)` L405 判定 `tokens (30_000) >= 40_000` 为 `false`，整体返回 **`false`**，导致 `leader-runtime.ts` L1189 跳过分析！
- **影响**：用户设置绝对 `highWaterTokens` 时高水位保护完全失灵；旧工具输出在 UTF-8 字节/token 比率偏高（如中文或高压缩文本）时被快路径静默漏检。
- **修复方案**：在 `evaluateLeaderRecyclingGate` 中若 `highWater` 为真也将其计入触发条件（`armed: (signals.length > 0 || highWater) && !hardSilence`）；在 `shouldAnalyzeLeaderBranch` 中移除以 `usage.tokens >= LEADER_OLD_TOOL_OUTPUT_TOKENS` 作为 `old_tool_output` 必要条件的错误假设（或在 `completedTurns > LEADER_RECENT_TURNS_TO_EXCLUDE` 时放行分析）。

### INV-39 [REFUTED] — `SwarmLedger` 二次归档覆写丢失历史审计、长驻不归档与 `event.ts` 跨日错位

- **严重等级**：Medium
- **隐式不变量**（`ledger.ts` L26）：过期审计日志仅归档压缩为 `.jsonl.gz`，绝不丢失或删除已有归档记录；长驻跨日运行持续归档过期日志；事件写入日期文件与其 `ts` 一致。
- **触发位置**：`packages/pi-agent-swarm/src/ledger.ts` L208-217, L249, L258-289, L342-372
- **最小反例序列**：
  - **反例 A（已有 `.jsonl.gz` 被静默覆盖丢失历史数据）**：磁盘已存在归档 `20250101.jsonl.gz`（含记录 A），同日后出现新的 `20250101.jsonl`（含记录 B）→ 调用 `ledger.archiveNow(...)` → L362 `rename(tempPath, gzPath)` 直接覆盖原 `20250101.jsonl.gz`，**记录 A 永久销毁！**
  - **反例 B（`archivedRoots` 缓存致长驻进程停止归档）**：Day 1 调用 `ledger.record(...)` 后 `archivedRoots.add(root)`；时钟推进 40 天后（`retentionDays = 30`）再次调用 `ledger.record(...)`，因 `shouldArchive === false`，Day 1 的过期 `.jsonl` 永不被自动归档！
  - **反例 C（`event.ts` 跨日错位）**：时钟为 `2026-12-08`，传入 `event.ts = "2026-01-01T12:00:00.000Z"`，记录被写入 `20261208.jsonl` 而非 `20260101.jsonl`（且 `formatLedgerDate` 用本地时区而 `ts` 用 UTC）。
- **影响**：违反 "never deleted" 审计留存保证，长运行 LEADER 的旧日志持续堆积不压缩。
- **修复方案**：归档目标 `.jsonl.gz` 已存在时采用增量后缀（如 `YYYYMMDD.2.jsonl.gz`）或合并解压追加后原子替换；`archivedRoots` 改为按 `root -> lastArchivedDate` 缓存每日触发一次；统一按 UTC 日期或解析后的 `event.ts` 路由文件名。

### INV-40 [REFUTED] — 时钟回拨安全退化 & `joinFanoutBranches(deadlineMs <= 0)` 禁用超时

- **严重等级**：Medium
- **隐式不变量**：
  1. 系统时钟小幅回拨（NTP 校时）不得重置限流窗口配额，也不得令已超过 `maxDurationMs` 的任务恢复 `"ok"`；
  2. `joinFanoutBranches` 传入非正 `deadlineMs <= 0` 时应拒绝参数或立即超时，而非关闭定时器变成无限等待。
- **触发位置**：`packages/pi-agent-swarm/src/protocol.ts` L377-390；`packages/pi-agent-swarm/src/budget.ts` L179, L218；`packages/pi-agent-swarm/src/fanout.ts` L147-153
- **最小反例序列**：
  - **反例 A（`FixedWindowRateLimiter` 回拨重置）**：`limit = 2, windowMs = 60_000`；在 `t = 1000` 消耗 2 次（第 3 次返回 `false`）；时钟回拨 1ms 至 `t = 999` → L379 `now < current.start` 直接重置 `count = 1`，立刻再度放行 2 次！
  - **反例 B（`SwarmBudgetTracker` 回拨撤回熔断）**：`t = 0` 启动任务，`maxDurationMs = 1000`；`t = 1500` 时 `evaluate()` 返回 `escalate (max_duration_exceeded)`；时钟回拨至 `t = 500` → L179 `elapsedMs = 500 < 1000`，`evaluate()` 退回 **`status: "ok"`**！
  - **反例 C（`joinFanoutBranches` 非正 deadline 禁用超时）**：调用 `joinFanoutBranches([slowBranch(30ms)], { deadlineMs: 0 })` → L148 `deadlineMs > 0` 为 `false`，未创建超时定时器，分支完整运行 30ms 后返回 `completed` 而非立即超时或报错。
- **影响**：时钟抖动可绕过限流与时长熔断；误传 `deadlineMs: 0` 将带超时的并行 fanout 变成永不超时的潜在挂起。
- **修复方案**：限流器与预算时长改用单调时钟（如 `performance.now()` / 记录高水位 `maxElapsedMs`）；`joinFanoutBranches` 校验 `deadlineMs` 须为正有限数（否则立即抛出非法参数异常）。

---

## 域 XI：资源路径 / 权限 / 目录隔离与边界编码

### INV-41 [PROVED] — `runtime-directory.ts` 路径与权限边界 & `profiles.ts` 禁工作目录注入与保留 `default`

- **模块与行号**：`packages/pi-agent-swarm/src/runtime-directory.ts` L6-15, L54-82, L161-171, L203-235；`packages/pi-agent-swarm/src/profiles.ts` L39-41, L176-196, L303-328
- **形式化定义**：
  - 不变量谓词：
    1. `ensureGroupRuntimeDirectory` / `createEndpointPaths` 强制 `SAFE_GROUP_ID` (32 hex) 与 `SAFE_ENDPOINT_ID` (24 hex) 且 `Buffer.byteLength(socketPath) <= 103`；目录拒绝符号链接、要求当前 UID 且模式严格 `0o700`；`publishManifest` 拒绝超过 8KB 且权限严格 `0o600`；
    2. `validateProfileDocument` 拒绝所有 `FORBIDDEN_CWD_KEYS` (`cwd`, `defaultCwd`, `workingDirectory`, `workdir`)、所有未知顶层键及自引用 `reviewerProfile === id`；`loadProfileCatalog` 忽略外部 `default.json` 保护内置 `default`，且以 `realpathSync` 阻止逃逸 `profilesDir` 的符号链接 profile 文件。
- **证明**：L58/L62/L71/L73 正则与字节长度前置拦截；L205-235 检查 `lstat` 非 symlink、UID 与 `0o700`；`profiles.ts` L180-187 拒绝禁用键与未知键，L305 保留 `default`，L312-316 对每个 `.json` 执行 `realpathSync` 并校验相对路径不逃逸。证毕。

### INV-42 [PROVED] — `precheckFanoutBatch` 规范路径下全批次并发定律

- **模块与行号**：`packages/pi-agent-swarm/src/fanout.ts` L48-107
- **形式化定义**：
  - 在输入目录均为规范物理路径（无目录符号链接别名）且单分支无重复资源声明的前提下：
    - `branches.length === 0` $\implies$ `empty_branches`
    - `branches.length > maxChildren` $\implies$ `max_children_exceeded`
    - $\exists b,\ b.\text{profile.orchestration} = \text{"macro-opaque"}$ $\implies$ `macro_opaque_forbidden`
    - $\exists r,\ |\{b \mid r \in b.\text{profile.resources}\}| > \min_b r.\text{concurrency}$ $\implies$ `resource_lock_conflict`
    - $\text{isolation} \neq \text{"worktree"} \land \exists d,\ |\{b \mid b.\text{profile.writable} \land \text{resolve}(b.\text{cwd}) = d\}| > 1$ $\implies$ `shared_workspace_write_conflict`
    - 且所有检验在启动任何分支之前纯内存同步完成，满足全批次原子拒绝。
- **证明**：`precheckFanoutBatch` 为纯同步函数，按序检查 L49, L52, L63, L89, L99 五条守卫，任一违规即抛 `FanoutConcurrencyError` 中断后续启动。证毕。

### INV-43 [REFUTED] — 符号链接路径隔离逃逸（Handoff 证据读取项目外文件 + Fanout 写冲突绕过）

- **严重等级**：High
- **隐式不变量**：
  1. `verifyHandoffEvidence`、`publishWorkerHandoff`、`validateLeaderHandoffContent` 必须确保所有引用文件的真实物理路径（解符号链接后）位于项目根目录或 `extraAllowedDirs` 内；
  2. `precheckFanoutBatch` 在 `isolation === "none"` 下必须阻断指向同一物理目录的多个可写分支（即使通过符号链接传入）。
- **触发位置**：`packages/pi-agent-swarm/src/context-recycling.ts` L325-356, L446-450；`packages/pi-agent-swarm/src/leader-recycling.ts` L849-857；`packages/pi-agent-swarm/src/fanout.ts` L80-85, L97-106
- **最小反例序列**：
  - **反例 A（`verifyHandoffEvidence` symlink 越界读取）**：在项目根目录外创建 `outsideDir/secret.txt`，在 `projectRoot/escape-link.txt` 创建指向 `outsideDir/secret.txt` 的符号链接 → 调用 `verifyHandoffEvidence(projectRoot, [{ type: "file", ref: "escape-link.txt", hash: sha256(secret) }])` → L334-335 仅对词法路径 `resolve(root, item.ref)` 检查 `isWithin`，随后 L340 `stat()` 与 L348 `readFile()` 跟随符号链接读取并校验了项目外部文件！
  - **反例 B（`precheckFanoutBatch` 共享目录写冲突 symlink 绕过）**：创建物理目录 `workDir` 与指向它的符号链接 `workDirLink` → 传入两个 `writable: true` 的 `implementer` 分支，分别指定 `cwd: workDir` 与 `cwd: workDirLink`，`isolation: "none"` → L81 仅调用 `resolve(branch.cwd)` 得到两个不同字符串，直接放行并发写同一物理目录！
- **影响**：项目目录沙箱可被符号链接突破（含 SHA-256 hash oracle 探测外部文件）；并行可写分支可绕过共享目录写冲突检查并发破坏工作区。
- **修复方案**：在 `verifyHandoffEvidence` 中对 `allowedRoots` 与 `candidate` 调用 `realpath` 后再执行 `isWithin` 校验（或打开文件时禁符号链接）；在 `precheckFanoutBatch` 中使用 `realpathSync` 规范化可写分支的 `cwd`（在 `SwarmController.fanout` L1082 虽然已调 `realpath`，但直接调用 `precheckFanoutBatch` 的调用方未受保护）。

### INV-44 [REFUTED] — `relaySteerInput` UTF-8 截断字节膨胀超限 & `/reload` 丢失 Worker Profile/Runtime 上下文

- **严重等级**：Medium
- **隐式不变量**：
  1. `relaySteerInput` 对任意超长多字节 UTF-8 输入构造出的 `SwarmMessage` 必须恒满足 `Buffer.byteLength(message.text, "utf8") <= MAX_MESSAGE_BYTES (16384)` 并通过 `validateMessage`；
  2. worker 会话执行 `/reload` 后必须完整保留 `sessionProfile`、`sessionRuntime`、`sessionRuntimeModel`、`sessionReadableDirs`（防止专用只读 QC worker 重载后降级为 `"default"` profile）。
- **触发位置**：`packages/pi-agent-swarm/src/swarm-controller.ts` L884-892, L994-1011, L5115, L5289-5292；`packages/pi-agent-swarm/src/reload-handoff.ts` L6-18
- **最小反例序列**：
  - **反例 A（UTF-8 截断膨胀超限）**：worker 调用 `relaySteerInput("中".repeat(6000), ctx)`（每字符 3 字节，共 18,000 字节 > 16,384）→ `truncateToBytes` 执行 `Buffer.from(value, "utf8").subarray(0, 16384).toString("utf8")` → 因 `16384 % 3 === 1`，末尾 1 字节残缺 UTF-8 被解码为 3 字节替换字符 `\uFFFD`，产出 **16,386 字节**（超出 `MAX_MESSAGE_BYTES` 2 字节！）→ 传给 `validateMessage` 抛出 `"Pi Agent Swarm message is too large"`，steer 消息在 L5124 被静默丢弃！
  - **反例 B（`/reload` 丢失 profile/runtime）**：以 `role="reviewer", profile="pcb_qc"` 启动 worker → 执行 `/reload`（`sessionShutdown({ reason: "reload" })` → `sessionStart({ reason: "reload" })`）→ `SwarmReloadHandoff` 不含 `profile`/`runtime`/`runtimeModel`/`readableDirs`，重载后 `beforeToolCall` 查到的 `this.sessionProfile` 重置为 `"default"`（原本允许只读验证 CLI 的 `pcb_qc` 失去 profile 身份，且 `agy` worker 重置回 `"pi"`）！
- **影响**：中文等多字节长 steer 输入必然投递失败被静默丢弃；worker 重载后能力边界与引擎绑定失真。
- **修复方案**：将 `truncateToBytes` 替换为按 Unicode 码点安全累加字节数的 `truncateUtf8`（同 `leader-runtime.ts` L1402）；在 `SwarmReloadHandoff` 与 `sessionStart` reload 分支中保存并恢复 `profile`、`runtime`、`runtimeModel`、`readableDirs`。

---

## 收口修复与回归验证说明（Wave 2 + G2）

- **回归守护测试**：[`packages/pi-agent-swarm/test/invariants-and-counterexamples.test.ts`](../packages/pi-agent-swarm/test/invariants-and-counterexamples.test.ts) 中全部 44 条测试（15 条原 `[PROVED]` + 28 条 `[FIXED -> PROVED]` + 1 条 `[FIXED -> PROVED (PARTIAL CONTRACT BOUNDARY)]`）均已翻转为正向不变量回归守护断言并全部通过。
- **对齐的既有测试契约**：
  - [`packages/pi-agent-swarm/test/bug-history-properties.test.ts`](../packages/pi-agent-swarm/test/bug-history-properties.test.ts) 中 `PROP-20` 对齐修复后的 `ReviewerVerdictStore.hasPassingVerdict()` 最新裁决语义（`INV-19`）以及 `validateReviewerVerdict()` 对矛盾 `pass` 的拒绝规则（`INV-20`）。
  - [`packages/pi-agent-swarm/test/leader-runtime.test.ts`](../packages/pi-agent-swarm/test/leader-runtime.test.ts) 中未知 apply 令牌用例对齐 `INV-03` 令牌隔离安全性（未知/不匹配令牌纯拒绝，保留当前合法 `staged` 令牌与 `replacing` 状态）。
- **唯一诚实保留的契约边界（`INV-33` 子项 B）**：
  - `INV-33` 的两个安全缺陷——精确 `2 * maxClockSkewMs` 边界 off-by-one 重放（子项 A）和 `JsonLineDecoder({ maxBytes: NaN })` 解除帧上限（子项 C）——均已在 `protocol.ts` 与 `transport.ts` 彻底修复并加回归守护。
  - 子项 B（`ReplayWindow` 满 `capacity` 后按 FIFO 驱逐最老条目以维持 O(`capacity`) 有界内存）受公开单元测试 [`packages/pi-agent-swarm/test/protocol.test.ts`](../packages/pi-agent-swarm/test/protocol.test.ts#L295-L302) 显式锁定（满窗继续接受新键并维持 `size === capacity`），属于单机本地 Unix socket 传输层在有界内存防 OOM/拒绝服务与满窗驱逐之间的既有设计契约，因此保持契约不变并在测试与文档中诚实标注。
