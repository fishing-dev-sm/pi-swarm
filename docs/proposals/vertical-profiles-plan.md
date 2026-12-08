# 自动组建组织中的垂类 Bot 与双层模型统一调度计划

日期：2026-12-03  
配套文档：[agent-swarm-roadmap.md](file:///home/sim/code/pi-swarm/docs/proposals/agent-swarm-roadmap.md)、[absorbing-gemini-agent-playbook.md](file:///home/sim/code/pi-swarm/docs/proposals/absorbing-gemini-agent-playbook.md)、[extension-conventions.md](file:///home/sim/code/pi-swarm/docs/extension-conventions.md)、[extension-settings.md](file:///home/sim/code/pi-swarm/docs/extension-settings.md)

本计划回答两个合并问题：**在 `pi-agent-swarm` 沿 S0–S7 演进为受控自动组织的过程中，如何让组织统一调度（1）本机垂类能力包（`pi_3d` / `pi_pcb` / `pi_design` / `pi_write` / `pi_re` / `pi_game`）与（2）中系（Pi 原生）+ 美系（`pi-agy-acp`）双层模型（含 `agy` 同时作为 Leader 与 Worker），同时保证人工命令行习惯完全无感、项目指定文档与资产完整可见。**

---

## 0. 七条硬约束（不可违背）

1. **人工使用完全无感**：保留 `/home/sim/.local/bin/pi_{3d,pcb,re,design,write,game}` 的命令名、`-C/--cd`、环境变量开关（`PI_3D_ONLY`、`PI_PCB_LEGACY_KICAD`、`PI_DESIGN_3D`、`PI_GAME_ASSETS` 等）、`PI_WRAPPER_DRY=1` 干跑与参数透传；人类交互主窗口继续自由使用 `/agy on|off|model|mode`。
2. **严禁 Profile 篡改工作目录**：Profile JSON Schema **显式拒绝 `cwd` / `defaultCwd` 字段**。任何垂类 CLI 始终以启动目录（或显式 `-C/--cd`）为 `cwd`；任何 swarm worker 始终以 `session_spawn.cwd`（或 Lead 当前 cwd / S4 worktree）为 `cwd`。绝不继承旧 `pi_pcb` 强切 `~/code/PCB_AGENT` 的缺陷。
3. **三维正交解耦**：
   $$\text{WorkerSpec} = \text{Role（治理权限）} \times \text{Profile（领域能力包）} \times \text{ModelRef（具体模型/引擎）}$$
   - `Role`（`lead` / `implementer` / `researcher` / `reviewer`）管写权限、fresh context、不可改写 `verdict` 与预算；
   - `Profile` 管领域 MCP、skills、system prompt 与 GUI 单例锁；
   - `ModelRef` 管中系 Pi 原生引擎或美系 `pi-agy-acp` 引擎，**全链路使用真实具体模型名**（不做 `@alias` 抽象层）。
4. **模型自主选型 + 代码护栏**：具体会话选哪个中系/美系模型，由 Lead 模型根据任务难度、推进顺利程度、是否需要交叉评审等动态决定，不写死在静态规范里；代码层只负责提供实时统一 `model_catalog`、存在性白名单校验、S6 预算上限与 `sawQuota` 信号反馈。
5. **合规通道与扩展中立**：
   - 美系模型 100% 经由 `pi-agy-acp` → `agy acp` 合法路径驱动（绝不做 raw model proxy）；
   - `pi-agent-swarm` 不直接耦合 `pi-agy-acp`（遵守 [AGENTS.md](file:///home/sim/code/pi-swarm/AGENTS.md)），跨扩展交互仅走版本化、扩展中立协议（`pi.events` 与标准 MCP）；
   - `pi-agent-swarm` 不硬编码本机 `~/.local/bin/pi_*` 路径，仅消费 `<agentDir>/profiles/` 声明式清单。
6. **最小隔离且保全项目文档/资产**：
   - `agy` `implementer` 默认保留用户 `~/.gemini` 偏好；仅 `reviewer`/`researcher` 使用“保留 `~/.gemini/AGENTS.md` + `permissions.deny` + `trustedWorkspaces`、仅改 `toolPermission: "ask"` 且不载全局重型 MCP”的最小模板 `--gemini-dir`，绝不使用空目录抹掉用户规则。
   - 项目文档与资产可见性与 `--gemini-dir` 完全解耦，靠 `cwd` + `readableDirs`（透传 `agy acp --add-dir`）+ 显式 `contextFiles`/`assetDirs` + S3 handoff `artifacts` 保证。
7. **不越权、不跨界修改外部缺陷**：
   - Swarm 走 `resolvePiInvocation()` 直接拉起当前 Pi 核心，不经由 `/home/sim/.local/bin/pi` 隐式注入 `--auto-approve`；
   - 外部现网缺陷（旧 `pi_pcb` 强切目录、`solidcraft` 与 `photocraft` 共用 `127.0.0.1:7879`）由其他 agent 负责修复，本计划不触碰那些外部文件。

---

## 1. 总体架构

```text
                    ┌──────────────────────────────────────────┐
                    │  单一真相源：~/.pi/agent/profiles/*.json  │
                    │  （严禁含 cwd；定义 MCP/skills/锁/只读叠加）│
                    └───────────────┬──────────────────────────┘
                                    │
             ┌──────────────────────┴──────────────────────┐
             ▼                                             ▼
 人工 CLI 薄壳：~/.local/bin/pi_*              Pi Agent Swarm（核心编排）
 （保留全部习惯，零感知切换）                   │
                                               ├─ Lead 侧（中系 Pi 原生 或 美系 agy）：
                                               │   ├─ Pi Lead：原生调用 session_spawn / session_bus
                                               │   └─ agy Lead：通过 role=lead 专属本地 MCP Bridge
                                               │                经 pi-agy-acp/src/bridge.ts 自动桥接调用
                                               │
                                               ├─ 实时统一目录：
                                               │   ├─ profile_catalog（1 行/profile 渐进披露）
                                               │   └─ model_catalog（Pi modelRegistry + agy 具体模型 + quota 状态）
                                               │
                                               ├─ 四道确定性准入闸门（代码强制）：
                                               │   1. Profile & Model 白名单 + Role ∩ Profile 裁剪（reviewer 剥写 MCP）
                                               │   2. contextFiles / readableDirs 路径校验（保项目文档/资产可见）
                                               │   3. Pre-flight Probe + Resource Lease（GUI 单例互斥）
                                               │   4. confirmSessionLaunch 透明确认 + lineage 换代继承
                                               │
                                               └─ Worker 侧执行（单 worker 生命周期内绑定单一引擎）：
                                                   ├─ pi:<provider>/<id> → Pi Native Engine（原生 loop）
                                                   └─ agy:<modelId>      → pi-agent-swarm:external-runtime:v1
                                                                            ↓
                                                                      pi-agy-acp → agy acp
                                                                      （自动选模型/mode、桥接 Profile MCP、
                                                                        跑完自动回执 reply + usage + sawQuota）
```

### 1.1 统一具体模型标识（`ModelRef`）

全链路（`session_spawn`、`model_catalog`、`confirmSessionLaunch`、`ledger`、`lineage.launch`）只使用具体模型名：

| 写法 | 解析引擎 | 执行路径 |
|---|---|---|
| `pi:<provider>/<modelId>`（兼容省略 `pi:` 前缀，如 `kimi-coding-2nd/k3`、`qwen-local/qwen3.8-flash-next-iq3_s`） | Pi Native | `agy off`，走 Pi `setModel` + `setThinkingLevel` |
| `agy:<modelId>`（直接沿用 `agy` 原生 `<family>-<level>`，如 `agy:gemini-4-neon-high`、`agy:claude-opus-4-6-high`） | External ACP (`agy`) | `pi-agy-acp` 静默握手、设模型与档位、按 `Role` 设 `mode` |

**单 Worker 引擎绑定与动态升级纪律**：
- `pi-agy-acp` 与 Pi 的对话上下文物理隔离（[pi-agy-acp/index.ts](file:///home/sim/code/pi-agy-acp/index.ts#L723-L739)），因此**禁止在同一个运行中的 worker 窗口内半途切 `agy on/off`**。
- 当 Lead 观察到当前模型推进不顺、需要从便宜中系升级到高阶美系（或因 `sawQuota` 切到另一模型）时，通过 **S3 结构化 handoff + 新建/换代 worker** 完成跨模型接棒，完整保留上下文与 ledger 归因。

### 1.2 声明式 Profile Schema（`~/.pi/agent/profiles/<id>.json`）

未知顶层字段拒绝加载，**显式禁止 `cwd` / `defaultCwd` 字段**：

```jsonc
{
  "schemaVersion": 1,
  "id": "pcb",
  "summary": "嘉立创 EDA Pro (LCEDA) 原理图/PCB 设计与硬件评审",
  "budgetTier": "standard",             // "standard" | "heavy"
  "orchestration": "standard",          // "standard" | "macro-opaque"（如 pi_game）
  "detect": {
    "extensions": [".eprj", ".epro", ".kicad_pro", ".kicad_pcb"],
    "markers": []
  },
  "noDefaultSkills": false,
  "mcpProfiles": ["lceda"],             // 解析到 ~/.pi/mcp-profiles/<name>.ts
  "extraExtensions": [],
  "skills": [
    "~/.pi/lceda-skills/*",
    "~/.pi/pcb-skills/hw-review",
    "~/.pi/pcb-skills/pcb-layout",
    "~/.pi/pcb-skills/precision-afe-review",
    "~/.pi/esp-skills/skills/*"
  ],
  "appendSystemPrompt": null,
  "defaultModel": null,                 // 仅人工 CLI 缺省生效；swarm 显式 model 优先
  "reviewerProfile": "pcb_qc",          // 可选；省略时若存在 <id>_qc.json 也会自动配对
  "readonlyOverlay": {                  // role 为 reviewer / researcher 时强制生效
    "allowBash": false,                 // 可选；专职只读 QC profile 默认放行 bash 跑只读校验器但仍禁 edit/write
    "mcpProfiles": [],
    "skills": [
      "~/.pi/lceda-skills/easyeda-schematic-review-skill",
      "~/.pi/pcb-skills/hw-review",
      "~/.pi/pcb-skills/precision-afe-review"
    ]
  },
  "resources": [
    {
      "id": "gui:lceda",
      "concurrency": 1,
      "probe": { "kind": "command", "argv": ["lceda-pro", "doctor"], "timeoutMs": 3000 }
    }
  ],
  "cliEnvVariants": {                   // 仅服务于人工薄包装器的环境变量兼容开关
    "PI_PCB_LEGACY_KICAD=1": {
      "appendMcpProfiles": ["kicad"],
      "appendSkills": [
        "~/.pi/pcb-skills/pcb-workflow",
        "~/.pi/pcb-skills/autonomous-schematic-generation",
        "~/.pi/pcb-skills/pcb-routing-agent"
      ]
    }
  }
}
```

### 1.3 本机垂类边界表

> 注：`pi_pcb` 已拆分为纯设计画像 `pcb` 与专职只读质检画像 `pcb_qc`，动态配对与最终稿质检门禁的正式实现说明见 [design-qc-profile-gating.md](../design-qc-profile-gating.md)。

| Profile | 资源并发模型 | 只读角色（`reviewer`/`researcher`）行为 | 特殊约束 |
|---|---|---|---|
| `default` | 无锁，读并行 / 写靠 S4 worktree | 仅只读核心工具 | 常规编码/调研默认选它，零 MCP 税 |
| `write` | 无锁，读并行 / 写靠 S4 worktree | 保留评审/校对 skill（`xiezuo-review`/`xiezuo-finalize`） | 纯文本，适合章节级 fan-out |
| `3d` | `gui:solidcraft` / `gui:freecad` / `gui:blender` 各 `concurrency=1` | 剥离写 MCP 或仅允许截图/检查，禁止写模型 | 启动前 probe 控制端口 |
| `pcb` | `gui:lceda`（及可选 `kicad`）`concurrency=1` | 剥离 `lceda`/`kicad` 写 MCP，仅挂 review skills | 专注原理图/选型/PCB 布局布线；与 `pcb_qc` 配对（`qc=pcb_qc`），严禁默认目录跳转 |
| `pcb_qc` | 无锁（零写型 EDA MCP，可与 `pcb` 并行） | 禁用 `edit`/`write`，保留 `bash` 运行只读质检 CLI/仿真分析脚本（`boardproof`、`kicad-happy`、`ngspice`） | 专职只读质检与下单放行门禁（LCEDA Pro + KiCad 双轨）；`pcb` 最终稿交付前必须通过 `role="reviewer", profile="pcb_qc"` 放行 |
| `design` | `gui:photocraft` / `gui:vectorcraft` 各 `concurrency=1` | 剥离写 MCP，保留图解/审美评审 skill | 待外部修完端口冲突后可与 `3d` 并行 |
| `re` | 按目标样本隔离，`budgetTier: "heavy"` | 只读静态分析 | 独立长超时预算档位 |
| `game` | `orchestration: "macro-opaque"` | 默认拒绝作为 reviewer | 自带 49 subagent 扩展；swarm 中仅作黑盒部门接入，禁止双层套娃 |

### 1.4 协议兼容性与项目文档/资产可见性

- **保 v3 Socket 协议兼容**：[protocol.ts](file:///home/sim/code/pi-swarm/packages/pi-agent-swarm/src/protocol.ts#L479-L485) 的 `validatePeerDescription` 使用 `assertExactKeys`。不改 v3 socket 帧字段；子会话通过 `launch-envelope.ts` 获取 `PI_SWARM_ROLE`、`PI_SWARM_PROFILE`、`PI_SWARM_RUNTIME`、`PI_SWARM_RUNTIME_MODEL`、`PI_SWARM_READABLE_DIRS`；Lead 本地元数据表维护 `sessionId → { role, profile, engine, model, leases }` 并写入 ledger。
- **项目文档与资产可见性三层保障**（与 `--gemini-dir` 解耦）：
  1. **工作区与资产挂载**：`cwd` + 可选 `readableDirs[]`（透传给 `agy acp --add-dir <dir>` 与 Pi 侧路径说明），确保 S4 worktree 隔离模式下也能读到未进 git 的项目大资产/参考文档目录。
  2. **必读文档显式注入**：`session_spawn` / `kickoff` 支持可选 `contextFiles[]` / `assetDirs[]`，代码校验路径存在后置入首轮任务信封顶部，防止 worker 盲搜或遗漏项目指定规范。
  3. **工件接力契约**：跨垂类/跨模型交接走 S3 handoff 的 `artifacts/evidence`（精确路径 + hash 校验）。

---

## 2. 分阶段落地计划（严格对齐 `S0–S7`）

```text
Phase 0: 声明式 Profile Registry + 人工薄壳（可立即与 S0 并行）
   │
   ├─► Phase 1 (S0): ledger 预留 profile / engine / model / usage 字段
   │        │
   │        ▼
   └─► Phase 2 (S1 + S2): Role(含 reviewer) × Profile × ModelRef + model_catalog + 文档/资产挂载 + 换代继承
            │
            ▼
       Phase 3 (双层运行时闭环): external-runtime:v1（agy Worker）+ Lead 专属本地 MCP Bridge（agy Leader）
            │
            ▼
       Phase 4 (S4): 隔离扩展 = worktree（含 --add-dir 资产挂载）+ Resource Lease + Pre-flight Probe
            │
            ▼
       Phase 5 (S5/S6): 单例串行/读并行铁律 + 双层统一分级预算 + sawQuota 反馈与跨模型接棒
            │
            ▼
       Phase 6 (S7 + S3): org.json 跨垂类静态编队 + 确定性目录候选提示 + S3 工件契约交接
```

---

### Phase 0：抽离单一真相源 + 人工 CLI 无感切换（工作量：S）

**目标**：建立 `~/.pi/agent/profiles/*.json`（6 份垂类清单）与公共参数解析器，将 `/home/sim/.local/bin/pi_{3d,pcb,re,design,write,game}` 收敛为薄壳。

- **依赖**：无（与外部 agent 的 `pi_pcb` cwd 修复对齐，不覆盖其修改）。
- **落点文件**：
  - 新建 `~/.pi/agent/profiles/{3d,pcb,re,design,write,game}.json`
  - 新建 `~/.pi/mcp-profiles/resolve-profile.mjs`（读取 JSON、展开 skill、应用 `cliEnvVariants`、输出 `pi` 参数，**显式拒绝含 `cwd` 字段的 profile**）
  - 重构 `/home/sim/.local/bin/pi_{3d,pcb,re,design,write,game}` 为薄壳（保留 `-C/--cd`、`PI_WRAPPER_DRY=1` 与所有环境变量开关）
  - 扩展 [verify-profiles.mjs](file:///home/sim/.pi/mcp-profiles/verify-profiles.mjs)
- **先写失败模式清单**：
  1. `pi_pcb` 在 `/tmp` 或任意目录无参启动时，工作目录漂移到 `~/code/PCB_AGENT`。
  2. `PI_3D_ONLY=1`、`PI_PCB_LEGACY_KICAD=1`、`PI_DESIGN_3D=1`、`PI_GAME_ASSETS=1` 任一开关失效或少挂/多挂 MCP 与 skill。
  3. `pi_game` 缺省丢默认模型，或显式 `--model` 被覆盖，或 `security-audit` 产生 collision。
  4. Profile JSON 损坏、含 `cwd` 字段或路径逃逸时静默吞错。
- **E2E 验收与可复现产物**：运行 `node ~/.pi/mcp-profiles/verify-profiles.mjs`（原有 12 用例 + 新增“任意目录启动 cwd 不变”断言）全绿并输出校验日志；实测人工干跑与交互习惯完全一致。
- **回退**：保留原 6 个启动脚本 `.bak` 一键恢复。

---

### Phase 1（汇入 S0）：Ledger 证据面预留多维字段（工作量：XS）

**目标**：在 S0 `ledger.ts` 实施时同步纳入 `profile`、`engine`（`pi` / `agy`）、`model`（具体模型名）与 `usage` 字段，避免事后迁移。

- **落点文件**：`packages/pi-agent-swarm/src/ledger.ts`、`packages/pi-agent-swarm/src/swarm-controller.ts`。
- **E2E 验收**：跑一次真实 spawn→reply，用 `jq` 按 `profile`/`engine`/`model` 还原完整时间线与 token/壁钟统计；敏感字段 `invite|prompt|body` 计数为 0。
- **回退**：`ledger.enabled=false`。

---

### Phase 2（汇入 S1 + S2）：三轴建模 + 独立 `reviewer` + `model_catalog` + 资产挂载（工作量：M）

**目标**：建立 `Role × Profile × ModelRef` 核心模型、独立只读 `reviewer`（S2）、实时 `model_catalog`（Pi 池 + 外部 runtime 缓存池）、项目指定文档/资产参数（`contextFiles`、`readableDirs`）与 context recycling 换代继承。

- **依赖**：Phase 0 且 S0 验收通过。
- **实施前须通读**：[docs/extension-conventions.md](file:///home/sim/code/pi-swarm/docs/extension-conventions.md)、[docs/extension-settings.md](file:///home/sim/code/pi-swarm/docs/extension-settings.md)。
- **落点文件**：
  - 新建 `packages/pi-agent-swarm/src/profiles.ts`：读取与严格校验 `<agentDir>/profiles/*.json`（拒绝 `cwd` 字段、symlink 逃逸、NUL 字节）；实现 `resolveWorkerProfile(profileId, role)`（含 `readonlyOverlay` 剥离可写 MCP）；提供 `formatProfileCatalogSummary()`。
  - 新建 `packages/pi-agent-swarm/src/model-catalog.ts`：
    - 解析具体 `ModelRef`（`pi:<provider>/<id>` 与 `agy:<modelId>`）；
    - 聚合 Pi `ctx.modelRegistry` 与外部 runtime 报告的可用具体模型列表、contextWindow、本地免费/费用提示、近期 `sawQuota` 标记；
    - 存在性白名单校验，拒绝模型编造不存在的模型名。
  - 修改 [tools.ts](file:///home/sim/code/pi-swarm/packages/pi-agent-swarm/src/tools.ts)：
    - `session_spawn` 新增可选 `role`（`implementer` / `researcher` / `reviewer`）、`profile`（默认 `"default"`）、`model`（支持 `pi:` 与 `agy:` 具体模型名）、`contextFiles`（必读项目文档路径列表）、`readableDirs`（额外只读资产目录列表）；
    - 新增只读查询动作或工具视图 `catalog`（返回 `profile_catalog` + `model_catalog`），供 Lead 实时自主决策选型；
    - `session_bus list` 展示 Lead 本地记录的 `role`、`profile`、`model`。
  - 修改 [launch-envelope.ts](file:///home/sim/code/pi-swarm/packages/pi-agent-swarm/src/launch-envelope.ts)：新增 `PI_SWARM_ROLE`、`PI_SWARM_PROFILE`、`PI_SWARM_RUNTIME`、`PI_SWARM_RUNTIME_MODEL`、`PI_SWARM_READABLE_DIRS`。
  - 修改 [context-recycling.ts](file:///home/sim/code/pi-swarm/packages/pi-agent-swarm/src/context-recycling.ts)：`WorkerLaunchSpecification` 与 `assertKeys`（[第 472 行](file:///home/sim/code/pi-swarm/packages/pi-agent-swarm/src/context-recycling.ts#L472)）纳入 `role`、`profile`、`readableDirs`，确保 G1→G2 换代完整继承。
  - 修改 [swarm-controller.ts](file:///home/sim/code/pi-swarm/packages/pi-agent-swarm/src/swarm-controller.ts)：编译 profile CLI 参数传给 `resolveInvocation`；校验 `contextFiles`/`readableDirs` 并置入首轮任务信封顶部；在 `confirmSessionLaunch` 弹窗明示 `Role`、`Profile`、具体 `Model`、将挂 MCP、挂载目录与是否可写；实现 S2 `reviewer` 输出结构化 `verdict` 且协议层不可被 Lead 改写。
  - 修改 [settings.ts](file:///home/sim/code/pi-swarm/packages/pi-agent-swarm/src/settings.ts)：可选 `profilesDir`、`allowedProfiles`。
- **先写失败模式清单**：
  1. Lead 编造不存在的 `profile` 或具体 `model` 名 → 开窗前白名单拦截并给出可用列表。
  2. Profile JSON 含 `cwd` 字段、symlink 逃逸、NUL 字节 → 加载拒绝且不崩溃 swarm。
  3. `role: "reviewer"` + `profile: "pcb"` → 0 个可写 MCP，且写工具不可用。
  4. `contextFiles` 或 `readableDirs` 指向不存在路径 → 开窗前拒绝并返回清晰路径错误。
  5. `implementer × pcb` 指定 `cwd: "/tmp/work"` → 子进程实际 `cwd === "/tmp/work"`。
  6. G1→G2 context recycling → 完整继承 `role`、`profile`、`model` 与 `readableDirs`。
  7. 取消确认或 shutdown → 清理临时 launcher 文件，无残留。
- **E2E 验收与可复现产物**：
  - `npm run check`、`npm test`、`pi -e ./packages/pi-agent-swarm` 实机验证：
    1. Lead 查询 `catalog` 后自主选择不同中系模型拉起 `write` worker 与 `reviewer`；
    2. 构造 3 个“声称完成但实际没做”的样本，`reviewer` 检出 ≥ 2 且 Lead 无法改写 `verdict`；
    3. `contextFiles` 指向项目文档时，worker 首轮直接读取目标文档；
    4. 换代 G2 完整保留 profile 与 role。
- **回退**：不传 `role`/`profile`/`agy:` 时完全退回现状。

---

### Phase 3：中/美双层运行时闭环（`agy` Worker + `agy` Leader）（工作量：M–L）

**目标**：完整打通 `pi-agy-acp` 在组织中**既能当受控 Worker、又能当总控 Leader** 的双端闭环，遵守扩展中立边界。

- **依赖**：Phase 2 通过门控。
- **跨仓库落点（通过版本化协议解耦，零直接 import）**：

#### 3A. `agy` 作为受控 Worker（扩展中立事件协议 `pi-agent-swarm:external-runtime:v1`）
- **`packages/pi-agent-swarm` 侧**：
  - 新建 `packages/pi-agent-swarm/src/external-runtime.ts`：定义版本化事件契约：
    - `register` / `models_snapshot`（外部引擎上报支持的 runtime ID 与可用具体模型列表）；
    - `configure` / `ready`（子窗口 `session_start` 时由外部引擎完成握手、设具体模型与按 `Role` 设 `mode`、就绪后才通知 Lead `spawn_ready`）；
    - `run_turn` / `turn_completed`（`swarm-controller` 收到 `kickoff`/`request` 时，若会话绑定外部引擎，**不调 `pi.sendMessage(..., { triggerTurn: true })`**，改派 `run_turn`；完成后取回 `{ text, stopReason, error, sawQuota, usage, toolCalls }`，自动封装为 `session_bus(reply)` 发回 Lead，并把 `usage` 与 `sawQuota` 记入 ledger）；
    - `cancel` / `shutdown`（同步中止与回收子进程）。
- **`/home/sim/code/pi-agy-acp` 侧**：
  - 实现 `pi-agent-swarm:external-runtime:v1` 监听器：
    - 响应 `configure`：静默 `ensureSession()` + `setModel(exactModel)` + 按 `Role` 设 `mode`（`reviewer`/`researcher` 强制 `mode: "plan"`；`implementer` 用 `accept-edits` 或 `default`）；
    - 透传 `readableDirs` 到 `agy acp --add-dir <dir>`（需在 `src/agy.ts` 的 `AgyClientOptions` / `buildArgs()` 新增 `addDirs?: string[]`）；
    - **最小隔离 `--gemini-dir`**：
      - `implementer` 默认沿用 `~/.gemini`（保留全部用户偏好与规则）；
      - `reviewer` / `researcher` 自动准备最小模板 `--gemini-dir`（软链 `~/.gemini/AGENTS.md`、保留 `permissions.deny` 与 `trustedWorkspaces`，仅置 `toolPermission: "ask"` 且不含 `config/mcp_config.json`），所有写工具请求在 `PermissionGate` 内按只读策略直接拒绝；
    - 响应 `run_turn`：执行 `activeClient.prompt(...)`，将完整 `PromptResult.usage`、`state.text`、`state.sawQuota`、`state.error`、`state.toolCalls` 通过 `turn_completed` 回传，并保留 TUI 可视化进度渲染。

#### 3B. `agy` 作为总控 Leader（`role=lead` 专属本地 MCP Bridge）
- **`packages/pi-agent-swarm` 侧**：
  - 新建 `packages/pi-agent-swarm/src/lead-mcp-bridge.ts`：
    - 仅当当前会话是 `lead`（人类主窗口或显式授权的 Lead 会话）且开启设置项（如 `exposeLeadMcp: true`）时，启动一个本会话私有本地 stdio/IPC MCP bridge（带单会话随机 token，进程退出自动销毁），通过 `pi.registerMcpServer("swarm-lead", ...)` 注册；
    - 暴露 4 个窄工具：`swarm_catalog`（查实时 `profile_catalog` + `model_catalog`）、`swarm_spawn`、`swarm_bus`、`swarm_leader_handoff`；
    - **绝不向 worker 会话注册该 MCP**（防止 worker 越权拉子孙）。
  - 因 `pi-agy-acp` 的 [bridge.ts](file:///home/sim/code/pi-agy-acp/src/bridge.ts#L203) 会自动收集 `pi.getMcpServers()` 并注入 `agy` 的 `session/new.mcpServers`，开启 `/agy on` 的美系 Lead **无需任何硬编码耦合**即可直接调用上述工具组建与指挥中系/美系/垂类组织。
- **先写失败模式清单**：
  1. `agy` worker 收到 `kickoff` 时误触发 Pi 默认中系模型（必须断言 Pi native turn 次数为 0）。
  2. `agy` worker 撞配额（`sawQuota: true`）→ 必须上报 `error_class: "quota_exhausted"` 回传 Lead，不死循环重试。
  3. `agy` `reviewer` 尝试写文件或执行破坏性命令 → 最小模板 `--gemini-dir` 强制走 `PermissionGate` 拒绝，同时全局 `AGENTS.md` 仍生效、项目 `cwd` 与 `--add-dir` 资产正常可读。
  4. `agy` worker 断连/被取消/shutdown → 回收 `agy acp` 子进程，无僵尸进程残留。
  5. `agy` Lead 调用 `swarm_spawn` 拉起中系 `pi:kimi-coding-2nd/k3` worker 与美系 `agy:gemini-4-neon-high` reviewer → 确认弹窗、消息回执、ledger 归因全链路打通。
  6. 普通 `worker` 窗口里开启 `agy` → 绝不包含 `swarm-lead` MCP 工具。
- **E2E 验收与可复现产物**：
  - 端到端双向冒烟并产出可复现日志：
    1. **中系 Lead → 美系 `agy` Worker（含异构只读 `reviewer` + `usage` 进 ledger）**；
    2. **美系 `agy` Lead（`/agy on`）→ 拉起中系 `implementer` + 垂类 `profile` worker + 美系 `reviewer`**；
    3. 实测 `agy` `reviewer` 在最小模板 `--gemini-dir` 下可正常读取项目文档与 `--add-dir` 资产、遵循中文规则，且写文件请求 100% 被拦截。
- **回退**：关闭 `exposeLeadMcp` 或不传 `agy:` 模型即退回纯 Pi 模式；`pi-agy-acp` 未安装时 `pi-agent-swarm` 保持 100% 独立可用。

---

### Phase 4（汇入 S4）：隔离扩展 —— Worktree + Resource Lease + Pre-flight Probe（工作量：M）

**目标**：将 S4 隔离扩展为“代码 worktree（配 `--add-dir` 挂载未进 git 资产）+ 外部 GUI 单例资源锁 + 启动前探针”，阻止多 worker 撞 GUI 锁或 GUI 未启动时白开窗口烧 token。

- **依赖**：Phase 2 与 Phase 3 通过门控。
- **落点文件**：
  - 新建 `packages/pi-agent-swarm/src/resource-lease.ts`（0700 私有目录原子锁、死 PID 回收、同 `lineageId` 换代平滑移交 lease、异常/取消/shutdown 全路径释放）。
  - 新建 `packages/pi-agent-swarm/src/profile-probe.ts`（短超时 ≤ 3000ms 的 `tcp` 端口探测与固定 argv `command` 探测，禁止 shell 拼接）。
  - 接入 `swarm-controller.ts`：顺序执行 `白名单校验 → 路径校验 → Pre-flight Probe → Resource Lease → 人工确认 → 启动窗口`；worktree 模式下自动将显式 `readableDirs` 透传给 worker（Pi 路径说明 + `agy --add-dir`）。
- **先写失败模式清单**：
  1. 同时拉起两个 `implementer × pcb` → 第二个开窗前被 `gui:lceda` 互斥锁拦截。
  2. `implementer × pcb` + `reviewer × pcb` 并行 → 因 `reviewer` 走 `readonlyOverlay` 不占锁，放行并行。
  3. GUI 未运行 → 3 秒内开窗前失败并提示先开 GUI，0 token 消耗。
  4. 持锁 worker G1→G2 换代 → 同 `lineageId` 平滑接管锁；若 G2 失败则回滚释放。
  5. 持锁 worker 被 `kill -9` → 下次申请自动检测死 PID 并回收陈旧锁。
- **E2E 验收**：mock TCP 端口 + 真实 swarm 跑通 5 场景并输出可复现报告。
- **回退**：`resourceLeases: false` 或 profile 不声明 `resources`。

---

### Phase 5（汇入 S5/S6）：并发铁律 + 双层统一分级预算 + 跨模型动态接棒（工作量：M）

**目标**：让 `session_fanout` 与预算六件套（S6）同时覆盖中/美双层模型与垂类资源锁。

- **依赖**：Phase 4（S4）**且** S6 预算机制就绪。
- **核心规则（代码强制）**：
  1. **并发铁律**：`session_fanout` 批量预检所有分支的 `resources`——任意两分支争抢同一 `concurrency: 1` 锁则整批开窗前拒绝；`orchestration: "macro-opaque"`（如 `game`）禁止被 fan-out 复制。
  2. **双层统一预算**：基于 Pi usage 与 `agy` 回传的 `PromptResult.usage` 统一累计 token/cost/壁钟，按 profile 的 `budgetTier`（`standard` / `heavy`）套用不同上限；耗尽 100% escalate 到人。
  3. **推进不顺的动态模型升级**：当 worker 连续失败触发停止规则或返回 `sawQuota` 时，自动要求产出 S3 handoff（带失败证据），由 Lead 结合最新 `model_catalog` 自主决定换另一个具体模型（如中系升美系或美系换中系）接棒。
- **E2E 验收**：fan-out 3 个 `write` 并行成功；fan-out 2 个 `pcb` 写分支开窗前被拦截；模拟 `sawQuota` 后 Lead 自主选另一具体模型经 handoff 接棒完成任务。

---

### Phase 6（汇入 S7 + S3）：`org.json` 跨垂类编队 + 确定性候选提示 + 工件契约（工作量：L）

**目标**：用静态 `org.json` 描述跨垂类组织结构（角色权限 + 垂类能力包 + 资产目录），把具体模型选择权留给 Lead 动态决定（`org.json` 仅可写可选缺省提示，不强制锁死）。

- **依赖**：Phase 2–5、S3（handoff JSON 头 + evidence hash 校验）、S7（`org.json`）。
- **示例（硬件研发跨垂类组织）**：
  ```jsonc
  {
    "roles": {
      "lead":        { "role": "lead",        "profile": "default", "maxChildren": 4 },
      "pcb-eng":     { "role": "implementer", "profile": "pcb",     "readableDirs": ["docs/specs", "hardware/datasheets"] },
      "mech-eng":    { "role": "implementer", "profile": "3d",      "readableDirs": ["docs/specs", "cad/exports"] },
      "hw-reviewer": { "role": "reviewer",    "profile": "pcb",     "readableDirs": ["docs/specs", "hardware"] },
      "doc-writer":  { "role": "implementer", "profile": "write",   "readableDirs": ["docs"] }
    }
  }
  ```
  - 无 `org.json` 时，Lead 启动由代码做确定性目录后缀扫描（匹配 `profile.detect`），向 Lead 提供 1–3 行“候选 profile + probe 状态”客观提示。
  - 跨垂类接力（如 `pcb-eng → mech-eng → design`）强制通过 S3 handoff `artifacts/evidence` 传递磁盘工件（`.step` / `.dxf` / `BOM.csv` / 渲染图）与 hash 校验。
- **E2E 验收**：完成一次“美系或中系 Lead 自主选型 → 跨垂类两段接力 → 异构只读 reviewer 验收”的端到端演练，全链路事件、模型选择、usage 与工件 hash 可追溯。

---

## 3. 阶段门（Gate）与明确不做清单

### 阶段门

| 门 | 通过条件 | 不满足时 |
|---|---|---|
| G-P0 → P2 | `verify-profiles.mjs` 100% 通过且含“任意目录启动 `pi_pcb` 不改 cwd”断言 | 继续修薄壳与 JSON 解析，不接入 swarm |
| G-P2 → P3 | `reviewer × pcb` 0 写 MCP；`model_catalog` 生效；`contextFiles` 校验生效；换代不丢 profile | 不接入外部运行时与 MCP Bridge |
| G-P3 → P4 | `agy` Worker 自动接管/回执/usage 闭环 + `agy` Lead 经 MCP Bridge 指挥中/美 worker 双端跑通；`reviewer` 最小模板 `--gemini-dir` 写拦截生效且文档/资产可读 | 不进入锁与探针开发 |
| G-P4 → P5 | 同 GUI 锁并发写 100% 拦截；未开 GUI 3 秒内快速失败；死 PID 锁自愈 | 不开放垂类 fan-out |
| G-P5 → P6 | 并发铁律、双层预算与 `sawQuota` 跨模型接棒稳定 | 不做 `org.json` 跨垂类模板 |

### 明确不做

1. **不做** raw model proxy（美系模型永远只走 `pi-agy-acp` → `agy acp` 合法路径）。
2. **不做**逻辑模型别名层（全链路直接使用具体模型名）。
3. **不做**同一运行中 worker 窗口内半途切 `agy on/off`（跨引擎升降级一律走 handoff 接棒）。
4. **不做**完全空白的 `--gemini-dir` 抹掉用户全局规则与偏好。
5. **不做**模型自由传任意 `-e`/`--skill` 路径，或 swarm 直接 `exec ~/.local/bin/pi_*`。
6. **不做** `pi_game` 内部 49 subagent 与 `pi-agent-swarm` 的双层套娃编排。
7. **不越界修改**外部 agent 负责的 `pi_pcb` cwd 修复与 `solidcraft`/`photocraft` 7879 端口冲突。

---

## 4. 建议起手顺序

1. **Phase 0**（抽离 `~/.pi/agent/profiles/*.json` + 人工薄壳 + `verify-profiles.mjs` 扩展验收）可与仓库 **S0（含 Phase 1 ledger 字段）** 并行启动（Phase 0 与其他 agent 的 `pi_pcb` cwd 修复对齐后落地）。
2. S0 与 Phase 0 过门控后，顺次推进 **Phase 2（S1+S2 三轴与 reviewer）→ Phase 3（`agy` Worker + Leader 双端闭环）→ Phase 4（S4 隔离与 GUI 锁）**。
