# Design and read-only QC profile gating

Vertical capability profiles can split authoring/design from independent read-only verification into a paired design profile and dedicated QC profile (for example, `pcb` for schematic/PCB design and `pcb_qc` for read-only inspection, simulation/EMC/DFM checks, and release gating). When both profiles are configured in the active profile directory, `pi-agent-swarm` teaches native Pi and external `agy` leaders how to select each profile appropriately and enforces a final-draft QC gate before a design deliverable can be closed as `achieved`.

## Pairing discovery and schema

Pairing is discovered dynamically from `~/.pi/agent/profiles/*.json` (or the configured `profilesDir`) with zero hardcoded profile names:

- **Explicit field**: A profile document may declare `"reviewerProfile": "<qc-profile-id>"` (validated against the profile id pattern, self-references rejected). The pairing activates only when the referenced profile exists in the loaded catalog.
- **Naming convention**: When `reviewerProfile` is omitted, a profile `<id>` automatically pairs with `<id>_qc` if `<id>_qc.json` is present in the catalog (for example, `pcb` -> `pcb_qc`).
- **Silent when absent**: If `<id>_qc.json` is not configured in the current environment, no pairing metadata or workflow hints are emitted.

```jsonc
{
  "schemaVersion": 1,
  "id": "pcb",
  "reviewerProfile": "pcb_qc",          // Optional; inferred automatically when pcb_qc.json exists
  "mcpProfiles": ["lceda"],
  "resources": [{ "id": "gui:lceda", "concurrency": 1 }]
}
```

A profile is classified as a **dedicated read-only QC profile** (`isDedicatedQcProfile`) when it is the QC target of a pair, declares no `denyAsReviewer: true`, attaches zero write MCP profiles (`mcpProfiles: []`), and claims zero exclusive write resources (`resources: []`).

## Read-only verifier tool boundary

Ordinary read-only workers (`role: "reviewer"` or `"researcher"`) exclude `edit`, `write`, and `bash` via both `--exclude-tools` and `SwarmController.beforeToolCall()`.

Dedicated read-only QC profiles (such as `pcb_qc`) rely on deterministic read-only verification CLIs and analyzers (`boardproof`, `analyze_schematic.py`, `analyze_pcb.py`, `analyze_gerbers.py`, `fab_release_gate.py`, `ngspice`, and similar scripts) rather than write MCPs. For these profiles—or any profile that explicitly sets `"readonlyOverlay": { "allowBash": true }`—read-only roles apply a verifier boundary:

| Profile class | Excluded tools (`--exclude-tools` + `beforeToolCall`) | Reviewer task envelope guidance |
| --- | --- | --- |
| Ordinary profile (`default`, `pcb`, `3d`, `write`, …) | `edit,write,bash` | Read-only file inspection and side-effect-free shell commands only; no script interpreters. |
| Dedicated QC profile (`pcb_qc`) or `readonlyOverlay.allowBash: true` | `edit,write` | Read-only inspection plus the profile's verification CLIs/analyzers without modifying original project files. |

Set `"readonlyOverlay": { "allowBash": false }` to force a dedicated QC profile back to `edit,write,bash` exclusion.

## Leader disclosure channels

Leaders learn about configured design/QC pairs through every orchestration entry point without breaking prompt-cache prefix stability:

- **Native Pi leader**:
  - `swarm_activate` result text includes the dynamic vertical capability list and the `Design / QC profile workflow` block.
  - `/swarm start` injects the same hidden block (`display: false`) once on the first `before_agent_start` turn and emits nothing on subsequent ordinary turns.
  - `session_bus(action="catalog")` returns structured `reviewerProfile` / `qcFor` metadata on each profile entry, `qc=<id>` / `qc-for=<id>` tags in the catalog summary, and pair-specific final-draft QC guidance.
- **External `agy` leader (`LeadMcpBridge`)**:
  - `tools/list` appends the live vertical capability and design/QC workflow block to `swarm_spawn.inputSchema.properties.profile.description`.
  - `swarm_activate` and `swarm_catalog` return the same dynamic pairing guidance.
- **Active-profile self-recursion guard**: When a leader itself starts under `PI_ACTIVE_PROFILE=pcb`, `pcb` is excluded from spawnable candidates to avoid redundant nesting, while `pcb_qc` and the `pcb -> pcb_qc` final-draft gate remain visible.

## Final-draft QC gate and revision loop

```mermaid
flowchart LR
  Design["Implementer (profile=pcb)"] -->|reply| Gate["Pending QC task (required: pcb_qc)"]
  Gate -->|"Final-Draft QC Required"| QC["Reviewer (role=reviewer, profile=pcb_qc)"]
  QC -->|"verdict: fail"| Revise["Route fixes back to profile=pcb"]
  Revise --> Design
  QC -->|"2 consecutive fails"| Escalate["Circuit open -> escalate to human"]
  QC -->|"verdict: pass"| Clear["Clear pending QC task"]
  Clear --> Done["mission complete (outcome=achieved)"]
```

1. **Implementer completion reminder**: When an `implementer` running a paired design profile (such as `pcb`) reports results, the controller records the task with `recommendedReviewerProfile: "pcb_qc"`. Unless `reviewPolicy` is `"off"`, the reminder upgrades to `[Swarm Governance — Final-Draft QC Required]`, instructing the leader to spawn `role="reviewer"` with `profile="pcb_qc"` (preferring a different model family than the implementer) and not to use writable `pcb` for inspection.
2. **Dedicated QC matching**:
   - A `pass` verdict from a non-matching reviewer (such as `profile="default"`) does **not** clear a pending `pcb_qc` requirement and emits `[Swarm Governance — Dedicated QC Profile Required]`.
   - A `pass` verdict from an independently spawned `role="reviewer", profile="pcb_qc"` session clears pending tasks whose `recommendedReviewerProfile === "pcb_qc"`, even when the reviewer has its own `launchId`/`taskId`.
3. **Failure routing and circuit breaker**: A single `fail` verdict from `pcb_qc` appends `[Swarm Governance — Route QC Fixes Back To Design]`, directing fixes back to `role="implementer", profile="pcb"` followed by `pcb_qc` re-verification. Two consecutive `fail` verdicts on the same task open the reviewer circuit breaker and escalate to the human user.
4. **Mission completion gate**:
   - During normal execution (not timeout-converging), calling `mission(missionAction="complete")` with `outcome="achieved"` while any paired dedicated-QC task remains unverified throws an explicit error telling the leader to run the QC reviewer first or declare `outcome="with_residuals"`.
   - During timeout convergence (`LOCK-4` / `FINAL`) or explicit `outcome="with_residuals"`, completion is never deadlocked; unverified design tasks are transparently appended to `residuals` naming the missing `profile="pcb_qc"` gate.
5. **Cross-generation persistence and shutdown**: `leader_handoff` preserves `required QC profile: pcb_qc` inside `[Pending Independent Review]`, and shutting down a design implementer before QC passes emits a governance warning.

## Verification

```sh
npx vitest run packages/pi-agent-swarm/test/pcb-qc-pairing-e2e.test.ts
```

The E2E suite covers dynamic `pcb` ↔ `pcb_qc` discovery across Pi and `LeadMcpBridge`, zero-leak behavior when `pcb_qc` is absent, `PI_ACTIVE_PROFILE=pcb` disclosure, `edit,write` vs `bash` enforcement in both `resolveWorkerProfile` and `beforeToolCall`, generic-reviewer rejection, `fail` -> design revision -> independent `pcb_qc` `pass` resolution, `leader_handoff` persistence, and non-deadlocking `with_residuals` completion.
