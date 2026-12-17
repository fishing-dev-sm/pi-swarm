# pi-agent-swarm

## 1.1.0

### Minor Changes

- - Exempt `lead.json` from endpoint manifest scanning (fixing persistent `invalid_manifest` false positives) and clean up stale `lead.json.tmp-*` files.
  - Narrow `isDeadEndpointError()` to `ENOENT` / `ECONNREFUSED` so live peers returning `ECONNRESET` or `ETIMEDOUT` never have their manifest or socket deleted.
  - Keep backward compatibility with pre-`taskStatus` v3 peers by stripping `taskStatus` on `ECONNRESET` retry and caching compatible endpoints.
  - Return explicit v3-compatible `delivery_failed` acknowledgements for post-authentication validation errors, and surface external worker reply delivery failures to local UI and structured ledger (`error_code`).
  - Include leader orchestration guard, design-QC gating, hotpath optimizations and invariant fixes, leader lineage rollback recovery with branch inheritance, and worker error reporting.

## 1.0.0

### Major Release — Independent `pi-swarm` Architecture

- **Window-manager-native multi-agent swarm**: Spawns every worker in a real terminal window (`externalCommand`, `pinToLeadWorkspace`) tiled by your window manager, connected via owner-only local sockets and ephemeral invites.
- **SOLO-first on-demand leadership**: Human sessions start cleanly in `SOLO` mode and promote in-place to `LEADER` via `swarm_activate`, `/swarm start`, or the `/swarm` menu without losing chat history.
- **First-principles mission countdown & shared footer**: Mandatory mission countdown (`session_bus` / `swarm_bus` `action="mission"`) with responsive ANSI progress badges (`SWM 蜂群`, LOCK-4 convergence, FINAL wrap-up) and seamless G-4 leader generation indicators (`Gn/M` / `Gn/∞`).
- **Leader & worker context recycling with runtime budget override**: Same-window leader replacement (`leader_handoff` / `swarm_leader_handoff`), worker boundary recycling, lineage-scoped runtime budget expansion (`action="leader_budget"`, `budgetOverride`, `/swarm handoff --override [+N | N | unlimited]`), model guardrails against unauthorized unlimited jumps, and structured ledger auditing.
- **Multi-engine & vertical profile orchestration**: Unified Pi + external `agy` lead/worker runtime, vertical capability profiles (`default`, `write`, `pcb`, `3d`, `design`, `re`, `game`), cross-model independent read-only reviewers with immutable JSON verdicts, resource leases, and cache-warming governance.
