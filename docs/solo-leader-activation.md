# SOLO mode and on-demand leader activation

Human-started Pi sessions begin in `SOLO` mode instead of immediately claiming swarm leadership. In `SOLO` mode, orchestration tools, worker spawning, and automatic/advisory leader context recycling stay disabled so ordinary single-agent work cannot accidentally trigger swarms or replace the chat session. When collaboration is actually needed, the session promotes in-place to `LEADER` without restarting or discarding conversation history.

## Session roles

| Role | Footer badge | Default bootstrap name | Active swarm tools | `leaderRecycling` |
| --- | --- | --- | --- | --- |
| `solo` | `SOLO` (`#94a3b8`) | `SOLO-<id8>` | `swarm_activate` only | Disabled |
| `lead` | `LEADER` (`#ffc85a`) | `MANAGER-<id8>` | `swarm_activate`, `session_spawn`, `session_bus`, plus `leader_handoff` when enabled | Follows `leaderRecycling` policy |
| worker (`implementer`, `researcher`, `reviewer`) | `WORKER` (`#ffc85a`) | Spawned name | `session_bus` only | Disabled |

Auto-naming produces plain `<title>` in `SOLO` mode and `MAN-<title>` once promoted to `LEADER`. Promoting a `SOLO` session whose name is still `SOLO-<id8>` renames it to `MANAGER-<id8>` automatically; custom or already auto-named titles are preserved.

## Activation paths

A `SOLO` session can become `LEADER` through either model-initiated or human-initiated paths:

- **Explicit user swarm request (`swarm_activate` with `trigger: "user_requested"`)**: requires a non-empty `reason` explaining the user's request.
- **Large multi-workstream task (`swarm_activate` with `trigger: "large_task"`)**: requires a non-empty `reason` and at least **two distinct non-empty entries** in `workstreams` (deduplicated case-insensitively). Single-stream tasks, quick edits, and routine reading are rejected deterministically before promotion.
- **Manual commands**: `/swarm start`, `/swarm` menu **Spawn**, and `/lead` always promote the human session directly regardless of `leaderActivation`.

Worker sessions cannot call `swarm_activate` and never start the external `LeadMcpBridge`.

## Settings

Edit `~/.pi/agent/pi-agent-swarm.json`:

```json
{
  "leaderActivation": "auto"
}
```

- `auto` (default): `swarm_activate` promotes immediately after structural validation.
- `confirm`: `swarm_activate` shows a confirmation dialog with the trigger, reason, and workstreams before promoting. After awaiting confirmation, the controller revalidates session generation and abort state before mutating active tools or role.
- `manual`: rejects model-initiated `swarm_activate` and directs the user to `/swarm start` or the `/swarm` menu.

Invalid `leaderActivation` values fall back to `"auto"` with a readable warning. Unknown fields are preserved and malformed settings files are never overwritten.

## Additive tool activation and prefix stability

`session_spawn`, `session_bus`, and `leader_handoff` are registered with `defaultActive: false`. Starting a `SOLO` session performs no `setActiveTools()` mutation and keeps orchestration prompt guidelines out of the initial system prompt.

Promotion appends missing leader tools through a single additive `pi.setActiveTools()` call without removing existing active tools. Repeated `swarm_activate` calls on an already-active `LEADER` session are idempotent no-ops and do not modify the active tool list.

## Branch persistence across reload, resume, and fork

When a session activates leadership, the controller writes a custom session entry (`pi-agent-swarm:leader-activation`) recording the trigger, reason, workstreams, and timestamp. Reconstructing a branch on `/reload`, `--resume`, or `/fork` restores `LEADER` state if that branch contains an activation entry, while sibling or unactivated branches remain `SOLO`.

## External `agy` runtime (`LeadMcpBridge`)

For `/agy on` sessions, the session-private `swarm-lead` MCP server stays attached in `SOLO` mode so the session can promote in-place without tearing down the ACP connection or losing transcript history:

- Before activation, `swarm_catalog`, `swarm_spawn`, `swarm_bus`, and `swarm_leader_handoff` are hard-gated and return an error instructing the model to call `swarm_activate` only when warranted.
- Calling `swarm_activate` over MCP invokes the same controller validation and `leaderActivation` policy as native Pi, promotes the session to `LEADER`, updates the footer badge and bootstrap name, and immediately unlocks the remaining MCP tools on the same connection.

## Verification

```sh
npx vitest run packages/pi-agent-swarm/test/solo-leader-activation-e2e.test.ts
```

The E2E suite covers default `SOLO` startup, `leaderRecycling` suppression in `SOLO` mode, `user_requested` and `large_task` structural validation, `auto`/`confirm`/`manual` policies, additive idempotent tool activation, branch persistence across reload/resume/fork, worker rejection, and `LeadMcpBridge` in-place promotion.
