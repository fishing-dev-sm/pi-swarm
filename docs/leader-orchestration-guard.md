# LEADER orchestration-only guard and lineage continuation

Once a session is promoted to Swarm `LEADER` (or restored into an active `LEADER` lineage across generations), it strictly orchestrates instead of editing code or executing long-running tasks directly. Implementation is delegated to spawned `implementer` workers, substantive deliverables require independent read-only `reviewer` sign-off before closing as `achieved`, and every new work instruction inside a `LEADER` lineage—including after an idle standby handoff—continues under SWARM rules (`mission start` + worker delegation).

## Incident background and root causes

In long-running lineages (`G24` / `G25`), a successor `LEADER` restored after an idle completion boundary (`In-flight workers: 0`, `Exact next action: standby`) still retained active `LEADER` runtime state and `swarm-lead` MCP access, yet fell back to SOLO-like direct execution (editing files, running remote training/benchmarks, and polling with `schedule`) without starting a mission countdown or spawning workers.

Four structural gaps enabled that drift:

1. **No direct-execution guardrail for `LEADER`**: `beforeToolCall` restricted read-only workers, but left `edit`, `write`, and arbitrary `bash` unrestricted for `sessionRole === "lead"`.
2. **Mission gate only checked worker spawns**: `missionCountdown.requireBeforeSpawn` only blocked `spawn` / `fanout`; a `LEADER` that worked directly bypassed the countdown completely.
3. **Idle lineage handoffs had no mission-first re-anchor**: when a new user instruction arrived in an idle successor generation, no tail governance reminder reinforced mission-first SWARM orchestration.
4. **Ordinary `implementer` deliverables lacked an `achieved` mission gate**: `manageMission(complete)` previously enforced final-draft review only for dedicated QC pairs (such as `pcb -> pcb_qc`), and independent `reviewer` `pass` verdicts did not clear ordinary pending implementer tasks whose `taskId` differed from the reviewer's `launchId`.

## Design boundaries (including intentional non-changes)

- **Static MCP tool list and system-prompt prefix preserved**: `LeadMcpBridge` continues exposing the exact same 5 tools (`swarm_activate`, `swarm_catalog`, `swarm_spawn`, `swarm_bus`, `swarm_leader_handoff`) in both `SOLO` and `LEADER` states, and external runtimes keep a single static lead-MCP system prompt block. No dynamic tool hiding or per-role system-prompt rewriting is performed, preserving prompt-cache prefix stability.
- **Extension-neutral coordination**: `pi-agent-swarm` and external runtimes (such as `pi-agy-acp`) communicate strictly over the versioned `pi-agent-swarm:external-runtime:v1` event bus without importing each other's internals.

## Native Pi `LEADER` tool guardrail

Implemented in [`packages/pi-agent-swarm/src/leader-guard.ts`](../packages/pi-agent-swarm/src/leader-guard.ts) and enforced in `SwarmController.beforeToolCall()` whenever `sessionRole === "lead"`:

| Tool / operation | `SOLO` / `implementer` | Active `LEADER` |
| --- | --- | --- |
| `edit`, `write`, `edit_file`, `write_file`, `patch`, `delete`, `notebook_edit` | Allowed | **Hard-blocked** (`block: true`) |
| `bash` / `shell` / `run_command` (short side-effect-free read-only inspection: `ls`, `find` without `-exec`/`-delete`, `rg`/`grep`, `cat`/`head`/`tail` without `-f`, `wc`/`stat`/`file`, `git status`/`diff`/`log`/`show`/`ls-files`/`rev-parse`, `unzip -l`, `tar -t`) | Allowed | Allowed |
| `bash` / `shell` / `run_command` (any write redirection, command/process substitution, background `&`, script interpreter `python`/`node`/`bash`/`sh`, `ssh`, `rsync`, `npm`/`pytest`/builds, `git commit`, etc.) | Allowed | **Hard-blocked** (`block: true`) |
| `read`, `session_spawn`, `session_bus`, `leader_handoff` | Per role rules | Allowed |

Every block reason directs the `LEADER` to start a mission via `session_bus(action="mission", missionAction="start", ...)` and delegate implementation or long-running execution to a spawned worker followed by an independent read-only reviewer.

## Independent reviewer sign-off gate

- **Reviewer verdict resolution**: when an independently spawned `role: "reviewer"` reports `verdict: "pass"` with its own `launchId`/`taskId`, `SwarmController` clears matching dedicated QC pending tasks (`info.recommendedReviewerProfile === replyProfile`) as well as ordinary non-dedicated pending `implementer` tasks (`!info.recommendedReviewerProfile`). Mismatched dedicated QC profiles still trigger `formatQcProfileMismatchNotice` without clearing the dedicated QC requirement.
- **Mission completion gate (`manageMission(complete)`)**:
  - When the mission is **not** in timeout convergence and `outcome !== "with_residuals"`, `outcome: "achieved"` is rejected if any pending dedicated QC task exists **or** if `effectiveReviewPolicy !== "off"` and any pending `implementer` task remains unreviewed.
  - Timeout convergence (`converging` / `final_wrap_up`) and explicit `outcome: "with_residuals"` are never deadlocked; unreviewed tasks are recorded transparently in `residuals`.
  - `leader_handoff` is never blocked and appends `[Pending Independent Review]` to `remainingWork`.

## Lineage mission-first continuation and external runtime protocol

```mermaid
flowchart LR
  Handoff["Successor LEADER restored (idle, no mission)"] --> Policy["Emit direct_policy / direct_restore (leader_orchestrator, missionActive=false)"]
  Handoff --> Native["Native Pi beforeAgentStart tail anchor (once per idle window)"]
  Policy --> External["External runtime (e.g. pi-agy-acp): isolated ask gate + input tail anchor"]
  Native --> Start["mission start -> missionActive=true"]
  External --> Start
  Start --> Impl["Spawn implementer worker(s)"]
  Impl --> Rev["Spawn independent read-only reviewer"]
  Rev --> Complete["mission complete (achieved) -> missionActive=false"]
  Complete --> Handoff
```

1. **Successor kickoff contract** (`packages/pi-agent-swarm/src/leader-runtime.ts`): both external and native successor kickoffs state explicitly that leadership is already active for the lineage, direct coding/long tasks are prohibited, and any new work instruction—even after idle standby—must begin with `mission start` followed by worker delegation and independent reviewer verification.
2. **Native Pi tail anchor** (`SwarmController.beforeAgentStart`): when `sessionRole === "lead"`, `missionCountdown.enabled && missionCountdown.requireBeforeSpawn`, and no mission is live, `beforeAgentStart` appends a hidden (`display: false`) `[Swarm LEADER Governance — No Active Mission]` message (`pi-agent-swarm:leader-no-mission-anchor`) at the conversation tail once per idle window. Starting a mission suppresses it; closing a mission back to idle resets the window for the next work instruction.
3. **External runtime protocol (`pi-agent-swarm:external-runtime:v1`)**:
   - `direct_policy` event: emitted on `sessionStart`, `promoteToLeadInternal`, `manageMission(start)`, `closeActiveMission`, and `onDirectState(active: true)` with `{ sessionId, runtimeId?, orchestrationMode: "solo" | "leader_orchestrator", missionActive: boolean, requireMissionStart: boolean }`.
   - `direct_restore` event: carries `orchestrationMode: "leader_orchestrator"`, `missionActive: false`, and `requireMissionStart` so the external runtime initializes the successor session directly inside its orchestration-only permission boundary.

## Verification

```sh
npx vitest run packages/pi-agent-swarm/test/leader-orchestration-guard-e2e.test.ts
```

The E2E suite verifies:

1. `SOLO` sessions remain unrestricted on `edit`, `write`, and `bash`, while promoted `LEADER` sessions hard-block code writes and mutating/long-running shell commands and allow safe read-only inspection plus orchestration tools.
2. Restored idle `LEADER` lineages emit `direct_policy(leader_orchestrator, missionActive=false)`, append the tail no-mission governance anchor on idle turns, clear it while a mission is active, and re-arm it after mission completion.
3. Ordinary `implementer` tasks block `mission complete(outcome="achieved")` until an independent `reviewer` returns `verdict: "pass"` (with `fail` still blocking and `with_residuals` never deadlocking).
4. `LeadMcpBridge` `tools/list` remains identical across `SOLO` and `LEADER` states (`swarm_activate` is never dynamically hidden).
