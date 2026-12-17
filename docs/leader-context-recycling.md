# Leader context recycling

Leader context recycling preserves a long-running, user-facing leader objective across Pi sessions in the same terminal. It is disabled by default, and remains inactive in human-started `SOLO` sessions until swarm leadership is explicitly activated via `swarm_activate`, `/swarm start`, or the `/swarm` menu **Spawn** action (see [SOLO mode and on-demand leader activation](./solo-leader-activation.md)). Once active as a `LEADER`, the leader publishes the handoff through `leader_handoff`; the runtime then replaces the session at an idle boundary.

## Leader and worker lineages are independent

A worker lineage belongs to a task in a separate Pi process. `SwarmController.recoverProjectHandoffs()` scans `.pi/agent-swarm/lineages/*` with the worker schema.

A leader lineage belongs to the session through which the user directly interacts with Pi. Its records, handoffs, and locks live under `leader-lineages/`, so leader records never enter worker recovery even when IDs collide. Both implementations share handoff validation, secret rejection, atomic writes, path-boundary checks, and lineage locks from `src/context-recycling.ts`.

```text
<projectRoot>/.pi/agent-swarm/
├── .gitignore
├── lineages/                          # workers only
│   └── <lineageId>/
└── leader-lineages/                   # leaders only
    └── <lineageId>/
        ├── lineage.json
        ├── lineage.json.lock          # transient mutation lock
        └── generations/
            ├── 0001-handoff.md
            └── 0002-handoff.md
```

Generation one has replacement count zero. A successful replacement increments generation and replacement count together. The default static budget is three replacements and the maximum configurable static budget in `pi-agent-swarm.json` is ten (or `null` for unlimited). A lineage can also be expanded at runtime without mutating global defaults (up to 100 replacements or `null` unlimited when explicitly authorized). A failed or pending publication retains its lineage and replacement budget for retry. Update-only mutations (`updateLeaderLineage`, `transitionLeaderLineage`, `publishLeaderHandoff`, and `updateWorkerLineage`) acquire locks with `{ createDir: false }`, so targeting a missing lineage fails with `ENOENT` instead of creating an empty damaged directory. One malformed lineage file produces a warning without preventing discovery of other valid lineages.

## Settings

```json
{
  "leaderRecycling": {
    "enabled": false,
    "mode": "ask",
    "softContextPercent": 50,
    "softContextTokens": 100000,
    "highWaterPercent": 75,
    "maxReplacements": 3
  }
}
```

`enabled` defaults to `false`; disabled startup performs no leader analysis, tool-list mutation, advisory, or replacement. `mode: "ask"` preserves the leader's explicit refusal to hand off. `mode: "auto"` requests the handoff at a non-aborted `agent_settled`, so the triggering user turn and its text or images finish normally; an Esc or Ctrl+C abort does not request a handoff. Invalid leader fields fall back individually to their defaults and produce readable warnings at session start. Unknown setting fields survive updates; malformed existing files are not overwritten.

Automatic replacement failures persist as `autoFailures` and `autoCircuitOpen` in the leader lineage, so a reloaded leader on the same lineage inherits the circuit state. Three consecutive automatic failures open the circuit: every automatic trigger, including compaction triggers, stops until the user runs `/swarm handoff`. Only failures of an automatic handoff count; manual command failures never increment the count, and manual publication alone does not clear an open circuit. A successor that commits and restores the next generation resets both counters, so an open circuit does not survive a completed replacement. The 12-second apply-delivery watchdog covers only delivery of the `/swarm handoff --apply` command: it redispatches an unconsumed command, and only the exhausted redispatch counts once through the same automatic failure path, never as an extra failure.

## Runtime generation budget expansion

When an active leader hits its replacement ceiling (for example `G6/6` with `maxReplacements: 5`), it can expand the **current lineage's** budget at runtime without editing global `pi-agent-swarm.json`:

1. **In-place expansion (immediate unlock + footer refresh)**:
   - Native Pi: `session_bus(action="leader_budget", budgetAction="expand", ...)` (or `budgetAction="status"`).
   - External `agy` lead: `swarm_bus(action="leader_budget", budgetAction="expand", ...)`.
2. **One-step handoff override**:
   - Pass `budgetOverride` directly to `leader_handoff` or `swarm_leader_handoff` to expand and hand off in one tool call.
3. **Human slash command**:
   - `/swarm handoff --override` (`+1` generation), `/swarm handoff --override +N`, `/swarm handoff --override N` (target total generations), or `/swarm handoff --override unlimited`.

**Model guardrails**:
- The model may invoke runtime expansion only after explicit authorization in the user's prompt.
- If the user did not specify a concrete number, the model must estimate a reasonable finite cap (`addGenerations`, `maxGenerations`, or `maxReplacements`, up to 100 replacements / 101 generations) and justify why that number is appropriate in `reason` (at least 10 characters; secret patterns are rejected).
- **One-shot jump to unlimited is forbidden for models unless the user explicitly authorized unlimited iterations**: `unlimited: true` requires `userAuthorizedUnlimited: true` and a non-empty `userAuthorization` citing the user's explicit authorization.
- Every expansion applies immediately without a blocking modal, persists to the lineage's `policy.maxReplacements` and `budgetOverrides[]` audit trail, appends a `leader_budget_expanded` event to the swarm ledger, refreshes the footer badge (`G6/6` → `G6/10` or `G6/∞`), and unlocks automatic recycling and post-timeout rotation across subsequent generations and `/reload`.

## Rollback recovery and branch inheritance

When a user resumes or forks a pre-handoff leader session (for example, rolling back from an untimely `G37` handoff to the predecessor `G36` session), the ancestor `lineage.json` already points `leaderSessionId` at the superseded successor. Without historical recovery, the rolled-back session would fall back to `G1` with the global default cap (such as `G1/6`), lose its `budgetOverrides` history, and split into an unlinked `G1` lineage on the next write.

### Durable lineage history and branch metadata

`schemaVersion: 1` remains backwards-compatible with existing `lineage.json` files and adds four optional, validated fields (protected against direct `updateLeaderLineage` mutation):

- `generationSessions`: ordered `Array<{ generation: number; sessionId: string }>` populated on `initializeLeaderLineage` and updated on every `replacing → active` commit so any generation—including `G1`, which has no injected handoff message—can be traced back to its lineage.
- `parentLineageId`, `branchedFromGeneration`, and `branchedFromSessionId`: provenance recorded when a rolled-back session forks a child lineage. `validateLeaderLineage` enforces safe lineage IDs (`SAFE_LINEAGE_ID`) and `1 <= branchedFromGeneration <= currentGeneration`.

### Three-tier session resolution

`LeaderRuntime.resolveSessionLineage(ctx)` is the single source of truth used by footer restoration (`restoreLeaderGenerationFromLineage`), `getBudgetStatus`, `canRecycleLeader`, recycling advisories, post-timeout budget checks, and write-path lineage acquisition:

1. **Active tip match (`isHistoricalBranch: false`)**: matches an active/recoverable lineage whose `leaderSessionId === sessionId`.
2. **Historical membership match (`isHistoricalBranch: true`)**: calls `findHistoricalLeaderLineage()` to scan `generationSessions` across `leader-lineages/*`, picking the most recently updated matching lineage and returning that session's recorded `generation` (`replacementCount = generation - 1`).
3. **Legacy / forked branch fallback (`isHistoricalBranch: true`)**: scans the current session branch for the latest `pi-agent-swarm:leader-handoff` custom message (`details: { lineageId, generation: prevGen }`), validates `lineageId` against `SAFE_LINEAGE_ID`, and derives `generation = prevGen + 1`. It reads the ancestor `lineage.json` when present to inherit `policy.maxReplacements` and `budgetOverrides`. If the ancestor file was deleted or damaged, it still recovers `generation = prevGen + 1` and floors the effective cap at `max(configuredMax, replacementCount)` (or `null` if `replacementCount > MAX_LEADER_REPLACEMENTS`), preserving real generation accounting without silently granting extra replacements.

Read-only paths always evaluate the rolled-back session's own `generation` and `replacementCount` rather than the superseded tip's counters, and do not inherit automatic-circuit failures recorded on a later generation. For example, rolling back from an exhausted `G37/37` successor to `G36` restores `G36/37` with one remaining replacement and preserves successor cooldown protection.

### Branch inheritance on write

Read-only inspection and footer restoration never mutate disk state. On the first write operation from a historical branch (`publish`, `expandBudget`, or `noteAutoFailure` without a known lineage ID), the runtime calls `forkLeaderLineage()` to atomically create a new child lineage under its own directory:

- Inherits `currentGeneration = resolved.generation`, `replacementCount = resolved.generation - 1`, `effectiveMaxReplacements`, cloned `budgetOverrides`, and `generationSessions` prior to the branch point plus `{ generation, sessionId }`.
- Leaves the ancestor `lineage.json` and all previously published `generations/*.md` handoff files completely untouched, so switching back to the original successor remains intact.
- Preflights exhausted budgets in `publish()` when no `budgetOverride` is supplied, rejecting without creating an orphan branch directory.
- Once forked, the rolled-back session owns the new branch as its active `leaderSessionId`, so subsequent `/reload`, `/resume`, and writes hit tier 1 directly without creating duplicate forks.

## Post-timeout mission rotation

Completing a mission after its initial deadline, or allowing final wrap-up to close it automatically, marks the current leader generation as timed out. If leader recycling is enabled, the session is persisted, replacement budget remains, and the automatic circuit is closed, the next `mission start` is rejected until the leader calls `leader_handoff` (native Pi) or `swarm_leader_handoff` (`agy`). This prevents multiple expired work windows from accumulating in one leader context. A leader that cannot recycle clears the gate and may start the next mission directly.

In `auto` mode, a settled idle leader receives a high-priority handoff request even when no context-pressure threshold armed the ordinary recycling gate. External direct delivery reports its pending queue length; automatic evaluation waits for both the runtime and that queue to become idle. Tagged mission-timeout messages are replaced or removed at mission and handoff boundaries so stale convergence prompts cannot enter the successor. Active leaders display their generation and quota (`G1/4`, `G2/4`, …, or `G1/∞` when unlimited) on the `SWM` mission badge header while a mission is active, falling back seamlessly onto the `LEADER` roster badge when no mission is live, and recover the generation from the persisted lineage on `/reload`.

See [Mission countdown and footer badge](./mission-countdown.md) for the mission state machine and shared footer width.

## Handoff contract

Handoffs contain ten required sections:

1. Original objective and constraints
2. Current state
3. Completed work
4. Remaining work
5. Modified files and Git state
6. Verification performed and its results
7. Key decisions and their rationale
8. Current problem or blocker
9. Exact next action
10. Required project files and artifact paths

Each text field is limited to 8 KiB, serialized handoff Markdown to 40 KiB, and artifacts to 32 entries. Every artifact must resolve inside the project root. Known invite and secret formats are rejected before persistence. Writes use a same-directory temporary file and atomic rename under a lineage lock. Content and artifact validation complete before the lineage leaves `active`; invalid publication leaves it active and retryable.

The `leader_handoff` tool is statically registered with `defaultActive: false` and rejects disabled, `SOLO`, or non-lead callers. After settings reload or leader activation, an enabled lead appends the tool only if absent. A `SOLO`, worker, or disabled session never calls `setActiveTools()` for this feature, preserving deferred-tool recovery and every other active tool.

A handoff must be the only executing tool in its assistant batch. For tool-use assistant messages, the runtime records every call at `message_end`; tool-result `message_end` events never clear that assistant-batch guard. A mixed or duplicate batch rejects **every tool in that batch** without terminating it, with an instruction to retry `leader_handoff` alone on a later turn; this also covers batches containing an invalid tool that never reach `before_tool_call`. Once a valid handoff is staged, every subsequent tool call is blocked with `terminate: true`, preventing the predecessor from changing the workspace before replacement.

## Analysis, milestones, and cooldown

`analyzeSessionBranch(branch, usage)` reports completed turns, current context usage, estimated old tool-output tokens, tool results over 2 KiB, compactions, and replacement count supplied by the caller. Stop, length, and tool-use responses count as completed turns. Old-output estimation starts after the latest compaction, preventing discarded pre-compaction payloads from producing a false ratio. It measures text and image bytes directly with `Buffer.byteLength`; estimated tokens are `ceil(UTF8 bytes / 4)`, not tokenizer-exact values. Null token usage remains unknown.

`evaluateLeaderRecyclingGate(snapshot, policy, cooldown)` returns `{ armed, reason, priority }`. These signals can arm the gate:

| Signal | Default condition |
| --- | --- |
| `soft_context_percent` | `percent >= 50` |
| `soft_context_tokens` | `tokens >= min(100_000, 0.6 × contextWindow)` |
| `old_tool_output` | Old output exceeds half of known current context and is at least 40,000 estimated tokens |
| `compaction_detected` | `compactionCount >= 1` |
| `long_running_session` | `completedTurns >= 25` and `tokens >= 35_000` |

The soft token threshold is 76,800 at 128K and 100,000 at 1M. `high_water_context` at `percent >= 75` sets `priority=high`. High-water and compaction signals bypass cooldown; after a successful replacement, other signals require at least five completed turns and 20,000 context tokens **on the current fresh branch**. A first-generation lineage with `replacementCount: 0` has no turn or token cooldown, including after a failed publication, and retains the stable milestone identity `new:1`. Counts are never subtracted from the predecessor's peak, so a successor can arm normally. Previous-generation usage remains diagnostic only.

`before_agent_start` returns a hidden `message` with custom type `pi-agent-swarm:leader-advisory`; it never changes the system prompt or existing message prefix. Milestones are independently deduplicated: one soft advisory, one upgrade to high water, and one advisory for every newly observed compaction. The advisory reports ranges, composition, signal names, in-flight workers, remaining budget, and priority without exact percentages. It also states when to hand off and how to refuse.

## Replacement lifecycle

```text
active
  → handoff_pending
  → handoff_ready
  → replacing
  → active (next generation)
```

Nonterminal states may enter `failed`; `active`, `handoff_pending`, and `handoff_ready` may enter `paused`. Same-state, skipped, and stale-generation transitions are rejected. Publishing writes Markdown before `handoff_ready`; only `replacing → active` advances the generation and consumes one replacement.

The wired path is:

1. `before_agent_start` analyzes the stable branch and tail-appends a milestone advisory. Auto mode waits for `agent_settled` and sends a follow-up request instead of terminating the current user turn.
2. `leader_handoff` validates all ten sections, appends in-flight worker evidence, publishes the handoff, enters `replacing`, and stages the bridge entry.
3. At `agent_settled`, the outgoing leader dispatches `/swarm handoff --apply <token>` outside Pi's deferred-settled queue, with prompt-template expansion. A 12-second watchdog makes one explicit redispatch; if that is also not consumed, it releases `staged`, marks the lineage `failed`, and notifies the predecessor without waiting for another settled event. Duplicate settled events cannot apply twice, and a synchronous applying guard rejects concurrent apply commands before a second `newSession`.
4. The command renews the bridge for replacement before waiting for idle, then pre-reads and validates the handoff before calling `ctx.newSession({ parentSession, setup, withSession })`. A missing or malformed file reports an error without entering `newSession`, but still consumes the staged entry and marks the lineage `failed` so the predecessor can use tools, receive messages, and publish a fresh handoff. `parentSession` is always the outgoing session file.
5. `setup(newSessionManager)` performs only synchronous in-memory registration and handoff-message injection inside a catch boundary. Injection failure is reported during successor restore instead of rejecting `newSession` and reaching Pi's fatal runtime handler.
6. Successor restoration has one atomic boundary. Before commit it only takes the bridge, validates the lineage and handoff, restores expected pending-kickoff IDs, and validates durable worker ownership; it does not start transport, write `lead.json`, or activate `leader_handoff`. `replacing → active` then atomically makes the successor the sole legal leader and resets the automatic failure circuit. After commit, transport join, `lead.json`, lead broadcast, worker rebinding, project recovery, and deferred delivery are independent idempotent recovery steps. A failed step warns and remains retryable while the committed successor stays online. It never leaves the group, deletes leadership, or rebinds workers to the irreversibly closed predecessor. Only a pre-commit failure may run best-effort rollback, guarded by current-session checks.
7. `withSession(replacedCtx)` independently catches model, thinking-level, session-name, draft, and kickoff failures and reports each with `notify(..., "error")`. Model restoration has a ten-second bound; failure or timeout degrades to an error notification and continues. The editor draft is restored only when the new editor is empty. Kickoff submission is not awaited for the successor's whole agent run; asynchronous rejection is reported without escaping `withSession`.

The normal `/swarm handoff` command uses a follow-up with `triggerTurn: true`. `/swarm handoff --override [+N | N | unlimited]` first records a `user_command` lineage budget expansion and then dispatches the same follow-up handoff request. Pi starts it directly while idle or routes it through `agent.followUp` while streaming, so a busy command is consumed instead of remaining in the pending-custom-message queue. `--apply` is internal, rejects unknown, expired, foreign, or malformed tokens, and is not offered by public Tab completion.

Unknown-token, ownership, preflight, or other pre-successor apply failures all clear the staged entry and move the lineage to `failed`, allowing retry without leaving a permanent tool or message freeze. Every lifecycle entry resets per-session leader runtime state; cancellation and shutdown do not retain staged work in a replacement.

## Control-plane preservation and worker replies

An ordinary `session_shutdown(reason: "new")` still stops transport, clears group secrets, and deletes the local lead record. Only an applying leader replacement receives the same lead-record preservation as reload; a merely staged handoff does not. The successor creates a new transport rather than retaining callbacks owned by the old session. A later publish after reset recovers an orphaned `replacing`/`handoff_ready` lineage as `failed`, then reuses its id, generation, and `replacementCount` instead of creating a second lineage. A worker that published a complete handoff document but could not deliver it keeps `handoff_ready` and may re-deliver it through `session_bus action=handoff`; the durable lineage stays authoritative, so the retry never writes the replaced leader back into `lineage.json`; a lineage still marked `handoff_pending` is adopted by the committed successor once its own generation document is complete, because recovery never resurrects a `failed` lineage. The committed successor advertises the lead change only after its restore gate opens, so an early worker reply is delivered instead of being rejected and dropped.

Lead-record refreshes use a monotonically increasing epoch to discard stale asynchronous writes, and every path that observes this session as lead activates `leader_handoff`. Reload waits for the lead footer refresh before activation. A failed invite parse or join leaves the standalone default-lead privilege intact; only a successful join clears it.

While staged, incoming follow-ups are retained without triggering a turn and replayed after successor control is restored; applying without a staged entry rejects rather than silently dropping them. During restore, ordinary replies and worker handoffs are rejected until pending-kickoff IDs and leadership are ready, preventing both ghost acknowledgements and turns in an unready session. Stale or empty-active-context callbacks also throw. Replay reconciles pending kickoff IDs even when `triggerTurn` is false, allowing the final deferred worker reply to wake the successor. A delivery or injection failure retains the complete follow-up in the recovery slot and emits a bounded readable warning instead of silently dropping it. If apply fails before reaching a successor, already acknowledged deferred follow-ups replay to the surviving predecessor. Replies always try their original target first; a throw or `{ accepted: false }` refreshes `lead.json` and retries the recomputed lead, continuing across multiple retired generations. A live predecessor still receives its peer replies, observing a session as lead again removes it from the retired set, and ordinary peer replies retain their target. Durable worker lineages whose `leaderSessionId` matched the predecessor are updated only to the committed successor.

The replacement still has a process-local transport gap. Transport acknowledgements are not an exactly-once mailbox; pending kickoff IDs and in-flight evidence preserve recovery information.

A worker message that arrives between `before_agent_start` and `agent_start` still enters Pi's own follow-up queue, so a handoff published in that same window can strand it in the predecessor transcript. The window is short and requires either pre-compaction or a slow extension hook, and the rest of the turn is protected by deferral.

## Process-local bridge

`leader-handoff-bridge.ts` stores serializable entries at `globalThis[Symbol.for("pi-agent-swarm/leader-handoff-bridge")]`. `put()` generates a random 192-bit token with a 30-minute fallback expiry, so an interrupted publication cannot retain an invite indefinitely. `arm()` starts a 30-second TTL at settled delivery; apply renews the entry for ten minutes before idle waiting, file preflight, and session creation. Reset consumes a staged entry. `peek()` and `take()` require the token and exact previous session file; `take()` consumes immediately. A missing or expired entry during registered successor restore moves that lineage to `failed` rather than starting an empty replacement.

The payload contains lineage coordinates, policy, handoff and previous-session paths, display/model preferences, invite, group directory, request policy, next action, editor draft, and deferred follow-ups. It contains no `SessionManager`, UI object, or callback. Successor registration and action maps use `globalThis[Symbol.for(...)]` storage keyed by the new `SessionManager`, so duplicate module instances cannot strand setup or restoration state.

## Why the same terminal

The leader is the user's primary interactive session. Opening another terminal would split the conversation and make leader replacement look like worker spawning. `ctx.newSession()` creates a fresh model context in the current terminal while `parentSession` preserves lineage and the durable handoff preserves recovery evidence.

Ordinary `/new`, `/resume`, and other logical sessions still do not inherit membership. Only this explicitly staged, token-bound leader replacement restores the group.

## Verification

```sh
npm run check
npm test
npm run e2e:leader-handoff
```

Tests use temporary directories, mocked Pi lifecycle boundaries, and the real AgentSession/RPC faux-provider handoff E2E. They cover preflight failure without `newSession` followed by retry and deferred-message replay, streaming handoff consumption, bounded model restoration, fresh-generation cooldown, pre-commit rollback and post-commit degradation, committed-successor isolation when a stale restore unblocks after S3 takes over, durable automatic failure counting with a successor reset, retained deferred bodies, timer cleanup, lineage reuse after reset, disabled deferred-tool preservation, real tool-result interleaving in mixed and duplicate handoff batches, concurrent apply rejection, bounded apply redispatch and release, a 35-second idle wait, milestone advisories, stale-callback rejection, G1→G2→G3 reply refresh, rollback generation recovery and branch inheritance (`packages/pi-agent-swarm/test/leader-lineage-rollback-e2e.test.ts`), and repeatable handoff artifacts.
