# Mission countdown and footer badge

A mission gives one leader generation a first-principles objective, acceptance criteria, and a bounded time estimate. The leader controls it through `session_bus action="mission"` (native Pi) or `swarm_bus action="mission"` (`agy`). The active record survives `/reload`; a leader handoff closes the previous generation's mission as `closed_by_handoff` so the successor can re-evaluate the objective.

## Settings

Edit `~/.pi/agent/pi-agent-swarm.json`:

```json
{
  "missionCountdown": {
    "enabled": true,
    "requireBeforeSpawn": false,
    "minMinutes": 2,
    "maxMinutes": 90,
    "wrapUpGraceMs": 300000
  }
}
```

- `enabled` controls mission storage, timers, and the footer badge.
- `requireBeforeSpawn` rejects worker spawn and fan-out until a mission has started. It defaults to `false`; when disabled, starting a mission is still available explicitly.
- Estimates are clamped to `minMinutes` through `maxMinutes`. The allowed ranges are `0 < minMinutes <= 60` and `minMinutes <= maxMinutes <= 480`.
- `wrapUpGraceMs` is the convergence window after the initial deadline. It must be an integer from 100 through 3,600,000 ms.

Mission state is project-local under `.pi/agent-swarm/missions/`: `active.json` is the live record and `history/` contains archived records. These files contain objectives and outcomes, not bearer invites.

## Lifecycle

| State | Meaning | Footer treatment |
| --- | --- | --- |
| `active` | The estimated work window is running. | Green `推進 ACTIVE`, yellow `巡航 CRUISE`, then orange `収束 CLOSE`. The full badge starts with `SWM 蜂群`; narrower tiers use `SWM`. |
| `converging` | The initial deadline expired. Finish, review, and document residuals instead of expanding the round. | LOCK-4: `SWM`/`鎖閘`, `╱┄` progress cells, `⊘`, `MM:SS`, and `収斂 WRAP`, reduced by tier. |
| `final_wrap_up` | The convergence grace window expired; only final completion remains. | Red `SWM`/`FINAL`, `╳` cells, `MM:SS`, and `AUTO`; warning badges invert every 400 ms. |
| terminal | `completed`, `auto_completed`, or `closed_by_handoff`. | The mission status is removed. |

At the initial deadline, new worker expansion locks and the leader receives a convergence request. After `wrapUpGraceMs`, the mission enters `final_wrap_up`. The autonomous close window is 40% of `wrapUpGraceMs` (minimum 100 ms), after which the runtime archives the mission as `auto_completed` with residuals when necessary.

A timed-out mission also closes the current leader generation's work window. Before starting another mission, a leader that can recycle must call `leader_handoff` (or the external-lead MCP tool `swarm_leader_handoff`) and start the new mission in the successor. Automatic mode requests that handoff at an idle settled boundary and drains the external direct-delivery queue first. Leaders that cannot recycle may continue after the gate reports why replacement is unavailable.

## Leader generation display (G-4)

Every active `LEADER` displays its 1-based generation together with its quota as `Gn/M` (where `M = maxReplacements + 1` from the persisted leader lineage or `leaderRecycling.maxReplacements`), or `Gn/∞` when leader recycling is disabled / unlimited. `SOLO` and `WORKER` sessions do not show a generation badge.

- **With a live mission**: the generation segment is attached seamlessly to the `SWM` header (`[ SWM 蜂群 ][ G2/4 ]`, `[ SWM ][ 鎖閘 ][ G3/4 ]`, `[ SWM ][ FINAL ][ G4/4 ]`), while `swarm-roster` stays compact without repeating the generation.
- **Without a live mission**: the generation segment falls back seamlessly onto the `LEADER` roster badge (`[ LEADER ][ G1/4 ]` or `[ LEADER ][ G1/∞ ]`).
- **Heat colors**: normal / unlimited generations use dark amber (`#3d3118`) with warm gold text (`#ffc85a`); the penultimate generation (`M - 1`, when `M >= 3`) shifts to dark copper (`#6e3819`); reaching the cap (`n >= M`) switches to dark crimson (`#8a1c2b`) with white text.
- **Reload recovery & runtime expansion**: on `/reload` or persisted leader restart, the controller recovers `currentGeneration` and the effective `policy.maxReplacements` (`null` for unlimited) from `.pi/agent-swarm/leader-lineages/`. Runtime expansions via `session_bus` / `swarm_bus` (`action="leader_budget"`), `budgetOverride`, or `/swarm handoff --override` immediately refresh the badge (`G6/6` → `G6/10` or `G6/∞`).

## Shared footer width

The extension publishes two active visual status keys (the legacy plain-text `swarm-leader-gen` status is cleared to avoid duplicate unstyled badges):

- `swarm-roster`: session identity, role, and fallback `[Gn/M]` / `[Gn/∞]` when no mission is live.
- `swarm-mission`: the countdown badge carrying `[Gn/M]` / `[Gn/∞]` on its `SWM` header while a mission is live.

They are intended to share one footer line. With pi-slim-footer, configure the same line number for the swarm keys:

```json
{
  "pluginLines": {
    "swarm-roster": 1,
    "swarm-leader-gen": 1,
    "swarm-mission": 1
  }
}
```

The mission renderer subtracts the visible roster and temporary `swarm` status widths, plus one separator for each present sibling, from the terminal columns. It does not assume that it owns a separate line.

The base minimum widths (excluding the seamless `[Gn/M]` / `[Gn/∞]` segment, whose visible width is added automatically before tier selection) are:

| Tier | Base columns | Active content |
| --- | ---: | --- |
| full | 51 | `SWM 蜂群`, `[Gn/M]`, 10 cells, time/budget, bilingual state |
| L1 | 40 | `SWM`, `[Gn/M]`, 6 cells, time, bilingual state |
| L2 | 27 | `SWM`, `[Gn/M]`, 4 cells, time, short state |
| L3 | 18 | `SWM`, `[Gn/M]`, 2 cells, time |
| L4 | 13 | compact label and time (keeps `[Gn/M]` when it fits) |

If the actual remainder is narrower than the selected badge, the final string is cell-safely truncated with an ellipsis. ANSI styles are generated by pi-agent-swarm and pass through pi-slim-footer unchanged.

The active timer refreshes every second when the total budget is at most three minutes or at most 125 seconds remain; otherwise it refreshes at most every 15 seconds and lands on the 120-second display boundary. Convergence refreshes every second, and final wrap-up refreshes every 400 ms.

The visual language references famous-anime-cache-countdown, but this implementation and its state machine are local to pi-agent-swarm; there is no runtime dependency on that extension.

## Verification

```sh
npx vitest run packages/pi-agent-swarm/test/mission-countdown-e2e.test.ts
node scripts/preview-mission-footer.mjs
```

The E2E coverage includes state transitions, timeout completion, post-timeout leader rotation, G-4 leader generation placement (`Gn/M` and `Gn/∞`), `/reload` lineage generation recovery, shared-width degradation, and session shutdown. The terminal design simulator lives in `scripts/preview-mission-footer.mjs`.
