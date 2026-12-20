# 🚀 Pi Agent Swarm — Launch and Connect Local Pi Sessions

[![npm](https://img.shields.io/npm/v/pi-agent-swarm)](https://www.npmjs.com/package/pi-agent-swarm) [![Pi extension](https://img.shields.io/badge/Pi-extension-blue)](https://pi.dev) [![License: MITNC-1.0 + MIT](https://img.shields.io/badge/license-MITNC--1.0%20%2B%20MIT-red.svg)](./LICENSE)

Launch another Pi process in an external terminal window without replacing the current session.
You can also connect trusted local Pi sessions for bounded notifications and one-turn requests.
Every agent is a real terminal window tiled by your window manager — never a headless child process.

## ✨ Features

- Starts ordinary human sessions in `SOLO` mode (with orchestration tools and leader recycling disabled) and promotes in-place to `LEADER` via `swarm_activate` or `/swarm start` without losing chat history.
- Opens a distinct Pi process in an external terminal window while preserving the parent session.
- Pins each new window to the lead session's workspace instead of the focused one.
- Inherits the cwd, model, thinking level, and optional first task after launch review.
- Waits for the child to authenticate before reporting that the new session is ready.
- Connects explicitly joined same-user sessions through owner-only local sockets and ephemeral invites.
- Delivers notifications without a model turn and bounds each allowed request to one turn.
- Supports explicit follow-up requests so a leader can review a worker's reply and continue the same session.
- Recycles an opted-in unfinished worker at a stable boundary after a soft context threshold, preserving a concise project-local handoff for its successor.
- Optionally hands off a long-running leader in the same terminal, restoring its model, identity, group, and expected worker replies.
- Relays user input from a worker window into the leader's model context.
- Shows a colored footer badge with the session name, id, and role, degrading through full, compact, and minimal tiers as the terminal narrows.
- Authenticates and bounds local protocol traffic, peers, retries, rates, deadlines, and diagnostics.
- Cleans all sockets, launchers, tasks, timers, and status on leave, reload, replacement, or shutdown.

## 📦 Install

Install persistently:

```bash
pi install npm:pi-agent-swarm
```

Try the published package without a permanent install:

```bash
pi -e npm:pi-agent-swarm
```

Build and load the extension from a local checkout:

```bash
npm --workspace pi-agent-swarm run build
pi --no-extensions --no-skills --no-session -e ./packages/pi-agent-swarm
```

The package declares `dist/index.ts`, so an unbuilt local checkout must run the build before Pi loads the package directory.
A child started in any terminal uses normal Pi extension discovery.
Install Pi Agent Swarm persistently to test spawn-and-auto-join because the child does not inherit the parent's temporary `-e` argument.

Pi extensions execute with your user permissions.
Review extension source before installing it.

## 🚀 Quick start

Run `/swarm` to open the menu and spawn a worker Pi session, rename this session, change its footer color, or toggle follow-up requests.
Start a local group with `/swarm start`, then ask your model to launch a child session with the `session_spawn` tool; the child joins the group automatically.
Before creating a window, Pi Agent Swarm asks for the configured launch confirmation.

For a review-and-revise workflow, select **Allow paid turns from trusted peers** when spawning, or set `allowRequests: true` in `session_spawn`.
The worker can then report with `session_bus reply`, and the leader can request revisions in that same session with `session_bus send mode=request`.
In an existing joined session, the local user can run `/swarm requests on` to enable this workflow and `/swarm requests off` to block it again.

For long or unpredictable work, set `contextRecycling` in `session_spawn` and launch with a task. After a turn finishes at or above the soft threshold, an unfinished worker enters `handoff_pending`, publishes a structured handoff with `session_bus`, and freezes. The leader starts one bounded successor with the same cwd, model, request permission, and lineage. The current turn is never aborted merely for crossing the threshold; a completed task is not replaced. A worker that cannot publish a handoff after two attempts stays frozen on a durable `failed` lineage, and the leader is notified.

See [Worker context recycling and handoff storage](../../docs/worker-context-recycling.md) for lifecycle and recovery details.

Leader recycling is separately opt-in through `leaderRecycling.enabled`. In `ask` mode an armed advisory lets the leader decline; `auto` mode instructs it to publish at a non-aborted settled boundary. Three consecutive automatic failures open a lineage-persisted circuit that survives reload and failed replacement attempts; only a fully restored successor resets it, while manual `/swarm handoff` remains available. Run `/swarm handoff` to request a handoff manually, including while the agent is streaming. The `leader_handoff` tool writes the ten-section artifact, then the same terminal creates a successor with the outgoing session as parent. See [Leader context recycling](../../docs/leader-context-recycling.md).

## 🧭 Launch flow

Edit `pi-agent-swarm.json` to change final launch confirmation or toggle lead-workspace pinning.
New windows are launched through the configured external terminal command.

After any configured launch confirmation, Pi Agent Swarm:

1. Creates or reuses an ephemeral local group.
2. Starts the external terminal command.
3. Starts a separate named Pi process in the selected cwd.
4. Waits for the child to authenticate and report readiness.
5. Sends the optional first task through a launch-specific one-time kickoff.

If the terminal creates a window but the child does not become ready, Pi Agent Swarm reports a partial launch.
It leaves the visible window open instead of closing a potentially useful process.

## 🛠️ Tools

### `swarm_activate`

Promotes a human-started `SOLO` session in-place to Swarm `LEADER`, unlocking `session_spawn`, `session_bus`, and (when `leaderRecycling.enabled` is true) `leader_handoff` additively without restarting the session or discarding chat history.

| Parameter | Required | Description |
| --- | --- | --- |
| `trigger` | Yes | `"user_requested"` (explicit user swarm/worker request) or `"large_task"` (2+ independent parallel workstreams). |
| `reason` | Yes | Concise justification for activating swarm leadership instead of working solo. |
| `workstreams` | When `large_task` | At least 2 distinct independent workstreams when `trigger="large_task"`. |

Human-started sessions begin in `SOLO` mode: `session_spawn`, `session_bus`, `leader_handoff`, and automatic/advisory leader recycling remain disabled until leadership is activated via `swarm_activate`, `/swarm start`, or the `/swarm` menu **Spawn** action. Activation is persisted as a session branch entry (`pi-agent-swarm:leader-activation`) so `/reload`, `--resume`, and `/fork` reconstruct the branch's role. Worker sessions cannot call `swarm_activate`. Once active as `LEADER`, direct code edits and mutating/long-running shell commands are blocked so the leader strictly orchestrates workers and independent read-only reviewers across the lineage. See [SOLO mode and on-demand leader activation](../../docs/solo-leader-activation.md) and [LEADER orchestration-only guard](../../docs/leader-orchestration-guard.md).

### `session_spawn`

Creates a separate Pi process in an external terminal window.

| Parameter | Required | Description |
| --- | --- | --- |
| `direction` | No | `right`, `down`, `left`, or `up`; defaults to `right`. |
| `allowRequests` | No | Allows trusted peers to request follow-up turns after the initial task; defaults to `false`. |
| `contextRecycling` | No | Opts into automatic lineage handoff. Fields: `taskProfile` (`short`, `long`, or `auto`), optional `maxContextPercent` (1–100, default 50), and optional `maxReplacements` (0–10, default 3). |
| `task` | No | First task sent only after authenticated readiness. |
| `name` | No | Child session display name. |
| `color` | No | Child color: a palette name or a `#rrggbb` hex. |
| `model` | No | Child model as `provider/id`, `pi:provider/id`, or `agy:<modelId>`; defaults to inheriting the current session model. |
| `role` | No | Worker governance role: `implementer` (default, writable), `researcher` (read-only), or `reviewer` (independent fresh-context read-only with immutable JSON verdict). |
| `profile` | No | Optional vertical capability profile id from `~/.pi/agent/profiles/*.json` (defaults to `"default"`). Paired design/QC profiles (such as `pcb` and `pcb_qc`) are discovered dynamically. |
| `cwd` | No | Existing directory; defaults to the current cwd. |

The tool supports only TUI and RPC modes because launch may require confirmation.
In JSON and print modes, it fails before creating a group, launcher, or window.
Successful details include `terminalId` and `terminalVersion`.
Context recycling requires a non-empty initial task and `allowRequests: true`. The replacement budget is authorization for automatic launches, not a per-turn deadline.
When a domain pairs a design profile with a dedicated read-only QC profile (for example, `pcb` -> `pcb_qc`), leaders are guided to run final-draft verification through `role: "reviewer"` with the QC profile before closing a mission as `achieved`. See [Design and read-only QC profile gating](../../docs/design-qc-profile-gating.md).

### `session_bus`

Lists or messages sessions in the active Pi Agent Swarm group.

| Action | Fields | Behavior |
| --- | --- | --- |
| `list` | none | Lists authenticated live peers and request policy. |
| `send` | `targetSessionId`, `message`, optional `mode` | Sends `notify` by default or a permitted one-turn `request`. |
| `reply` | `targetSessionId`, `message`, `replyTo`, optional `taskStatus` | Correlates a reply without starting another automatic turn. `taskStatus` is `working` or `completed`. |
| `send` | `kind: "handoff"`, `handoff` | Publishes the current worker's structured handoff to the leader without injecting it into model context. |
| `shutdown` | `targetSessionId` | Asks a peer to shut down gracefully. |

An accepted acknowledgement means the recipient extension accepted or deduplicated the message, not that the remote agent completed the work.
Rejected and busy acknowledgements use stable codes such as `requests_disabled`, `context_handoff`, `rate_limited`, `target_busy`, `shutdown_unauthorized`, and `delivery_failed`.
A recycled worker that is frozen for handoff, replacement, or retirement answers requests with `context_handoff` so a leader does not mistake the freeze for a disabled request policy.
Rate-limited responses may include a bounded retry delay.
Peer-list text and details share a 40 KiB UTF-8 result budget below Pi's tool-output limit.

A handoff requires `originalObjective`, `currentState`, `completedWork`, `remainingWork`, `modifiedFiles`, `verification`, `decisions`, `blocker`, `nextAction`, and `artifacts`. Artifacts are absolute paths within the worker project, not inline logs. The leader receives only the bounded handoff path and its launch metadata; it reads the document when constructing the successor kickoff. `taskStatus` is available on `reply` and defaults to `completed`; ordinary `send` remains a working notification or request.

### `leader_handoff`

Publishes the current lead session's ten-section handoff and stages a same-terminal successor. It uses the same bounded fields as worker handoff. During `session_start`, after settings load and before the first request, the active-tool list excludes it by default or includes it when leader recycling is enabled. Calls are rejected when leader recycling is disabled, from non-lead sessions, without a persisted session file, or when another handoff is already staged. Call it alone in its assistant batch; mixed or duplicate batches reject the handoff, and no tools may run after a successful handoff is staged. Success returns `terminate: true`; the actual replacement begins only after the current agent run settles. Once the successor atomically commits the next lineage generation, recovery failures only degrade individual steps and warn: they never roll leadership or worker ownership back to the closed predecessor. See [Leader context recycling](../../docs/leader-context-recycling.md) for replacement and retry behavior.

## 💬 Commands

| Command | Purpose |
| --- | --- |
| `/swarm` | Open the menu to spawn a worker, rename this session, or set its color. |
| `/swarm start` | Start a local group with this session as lead. |
| `/swarm requests <on\|off>` | Allow or block follow-up agent requests in this joined session; blocked by default. |
| `/swarm handoff` | Ask the lead model to publish a leader handoff and continue in a same-terminal successor; requires `leaderRecycling.enabled`. |
| `/swarm <piagentswarm:v1:invite>` | Review the join confirmation and join one ephemeral local group. |
| `/lead` | Promote a session to leader or inspect the current leader. |
| `/color` | Set the current session's footer color. |

All routes support TUI and RPC, reject unknown or trailing arguments, and fail in print or JSON mode before opening sockets.
Review the [launch flow](#-launch-flow) and [Security and privacy](#-security-and-privacy): accepted peer requests can start paid model turns.

## 🏷️ Footer badge

Each window shows a footer badge with its swarm color, session name, session id, and role (`SOLO`, `LEADER`, or `WORKER`).
The badge never wraps and never drops the role; it degrades through three tiers as the terminal narrows, re-rendering on resize:

- **FULL**: name + full session id + role, when the badge fits within 55% of the terminal columns.
- **COMPACT**: name truncated with an ellipsis + 8-column id prefix + role. The prefix is a first-class identifier shared by `SOLO-<prefix>`/`MANAGER-<prefix>` naming and `/lead` prefix matching, so it carries no ellipsis.
- **MINIMAL**: swarm-colored dot + role. The full identity stays available in the `/swarm` menu and message envelopes.

A live mission adds a `swarm-mission` countdown beside the roster and `swarm-leader-gen` generation marker. Its full Active badge uses `SWM 蜂群`; narrower Active tiers, LOCK-4 convergence (`鎖閘`/`収斂 WRAP`), and flashing FINAL use `SWM`. Five tiers degrade from 51 to 13 columns, and the renderer subtracts sibling status widths instead of assuming a separate footer line. See [Mission countdown and footer badge](../../docs/mission-countdown.md) for states, timing, storage, and shared-line configuration.

## 🖥️ External terminal backend

Pi Agent Swarm launches each session as a plain terminal window through a configurable command (default `alacritty -e`).
The window manager — any tiling window manager — decides where the window appears.

When `pinToLeadWorkspace` is enabled, Pi Agent Swarm snapshots the window tree before creating the window, locates the lead session's workspace by walking the process tree to the terminal's `_NET_WM_PID`, and moves the new window onto that workspace as soon as it appears.
Placement is best-effort: if the window manager cannot move the window, it stays where it was placed.

## ⚙️ Settings

Edit user settings in `<getAgentDir()>/pi-agent-swarm.json`, normally `~/.pi/agent/pi-agent-swarm.json`:

```json
{
  "colorPalette": "muted",
  "externalCommand": "alacritty -e",
  "confirmSessionLaunch": true,
  "leaderActivation": "auto",
  "pinToLeadWorkspace": false,
  "autoName": true,
  "autoNameModel": "anthropic/claude-haiku-4-5",
  "workerPiArgs": ["--auto-approve"],
  "leaderRecycling": {
    "enabled": false,
    "mode": "ask",
    "softContextPercent": 50,
    "softContextTokens": 100000,
    "highWaterPercent": 75,
    "maxReplacements": 3
  },
  "missionCountdown": {
    "enabled": true,
    "requireBeforeSpawn": false,
    "minMinutes": 2,
    "maxMinutes": 90,
    "wrapUpGraceMs": 300000
  }
}
```

| Setting | Values | Default | Behavior |
| --- | --- | --- | --- |
| `colorPalette` | `muted`, `bright` | `muted` | Roster badge palette derived from GitHub Linguist language colors: `muted` is the low-saturation set whose yellow matches the ROLE badge, `bright` is GitHub's original vivid set. Both share slot order, so a session keeps its hue when the palette switches. Switch live with `/swarm` → **Set theme** (persisted to this file) or edit the value directly and `/reload`. |
| `externalCommand` | any terminal command | `alacritty -e` | Command used to open each new window. |
| `confirmSessionLaunch` | `true`, `false` | `true` | Shows or skips the final launch preview for tool launches. |
| `leaderActivation` | `auto`, `confirm`, `manual` | `auto` | Controls model-initiated `SOLO` → `LEADER` promotion via `swarm_activate`: `auto` promotes immediately after structural validation, `confirm` prompts for confirmation first, and `manual` blocks model self-promotion (human `/swarm start` always works). |
| `pinToLeadWorkspace` | `true`, `false` | `false` | Moves each new window onto the lead session's workspace instead of the focused one. |
| `autoName` | `true`, `false` | `true` | Renames a human-started session from its bootstrap `SOLO-<id>` (or `MANAGER-<id>` once activated) name to a short summary of its first three completed turns (plain `<title>` in `SOLO` mode, `MAN-<title>` once `LEADER`, or after the first completed external-agent run reported over `pi-agent-swarm:external-turn:v1` with at least 20 user characters). The rename uses a one-shot completion, ignores proxy/tool status noise, retries on later turns if the completion fails, and steps aside forever as soon as you set a name yourself. Spawned child sessions keep their launch names. |
| `autoNameModel` | `provider/id` | unset | Model used for the `MAN-<title>` completion. When unset, the session's current model is used, so no extra authentication is needed. An unresolvable value keeps the default name and reports a warning. |
| `workerPiArgs` | string array | unset | Extra Pi CLI arguments appended after profile arguments for every spawned worker. At most 32 non-empty arguments of 256 characters each are accepted. NUL and line breaks are rejected, as are session-identity and output-mode flags such as `--session`, `--resume`, `--mode`, and `--print`. Do not put credentials in this process-argument setting. |
| `leaderRecycling` | object | disabled | Leader handoff policy: `enabled` defaults to `false`; `mode` is `ask` or `auto`; soft thresholds default to 50% and 100,000 tokens; high water defaults to 75%; at most three replacements are authorized by default. Invalid fields fall back individually with warnings. A timed-out mission requires a recyclable leader to hand off before starting another mission. |
| `missionCountdown` | object | enabled | Mission deadline policy. `requireBeforeSpawn` defaults to `false`; estimates are clamped to 2–90 minutes by default; `wrapUpGraceMs` defaults to 300,000 ms. The badge and lifecycle are documented in [Mission countdown](../../docs/mission-countdown.md). |

Pi Agent Swarm does not read project settings or extension-specific environment-variable overrides.
A missing file uses the defaults without creating the file.
Writes preserve unknown fields, run in order within one Pi process, and publish atomically through a private temporary file and rename.
Malformed or invalid files are reported and never overwritten.
Separate Pi processes do not share a settings lock, so do not edit this file concurrently from multiple sessions.
A change takes effect on the next session start or `/reload`.

Group secrets, request permission, peers, readiness state, and deduplication state stay in memory.
The `piagentswarm:v1` prefix versions the bearer-invite encoding separately from the version-3 socket protocol.
Version-3 messages normally expire after two minutes and cannot declare a lifetime longer than five minutes.
Accepted message ids remain deduplicated for ten minutes, longer than their valid delivery window.
A copied invite is still a reusable bearer secret, so discard it or start a new group when you need to rotate access.
A short-lived in-process handoff preserves a group across `/reload` for the same `sessionManager` only.
Membership does not carry into ordinary `/new`, `/resume`, or another logical session without a new invite. The single exception is an explicitly staged leader handoff: its token-bound successor rejoins the group, broadcasts the new lead, and restores expected worker replies. Replies arriving during restoration are rejected rather than ghost-acknowledged, and failed deferred delivery retains its body for recovery with a warning.

The terminal child receives an internal launch-only environment envelope containing a parent-only kickoff capability.
The child consumes and deletes those values during `session_start` before Pi tools can inherit them.
These values are not user settings or supported environment overrides.

Incoming agent requests are blocked by default.
Enable them explicitly during spawn or with `/swarm requests on` in the target session.
Enabling them permits trusted invite holders to start paid model turns that may edit the same workspace concurrently.

## 🔒 Security and privacy

- Runtime directories are owned by the current user and restricted to `0700`, which is the portable filesystem access boundary.
- Endpoint manifests and Unix sockets are restricted to `0600` as additional platform-specific defense in depth.
- Discovery ignores symlinks, non-regular files, oversized manifests, wrong owners, malformed records, endpoint filename mismatches, and incompatible versions.
- Discovery scans at most 512 directory entries, accepts at most 64 valid manifests, probes at most 16 peers concurrently, and finishes under one overall deadline.
- Invalid manifests do not consume the valid-peer quota, and bounded non-secret diagnostics distinguish saturation, conflicts, protocol failures, deadlines, and unreachable peers.
- Every manifest, request, and response is authenticated for its group and endpoint instance.
  Frames also bind the logical target, claimed sender, clock window, nonce, and request id.
- The shared group MAC proves possession of the bearer invite, not a separate cryptographic identity for each peer.
- A trusted invite holder can claim another session id, so session and endpoint labels are collaboration hints rather than a separate authorization boundary.
- Launch kickoffs also require a random capability shared only through the parent-to-child launch envelope.
  It is not published through peer discovery or persisted with delivered messages.
- Two simultaneously live endpoints claiming one session id are omitted from discovery and rejected as an explicit identity conflict.
- Bearer invites are consumed only from direct join input or the parent-to-child launch envelope.
- Pi Agent Swarm does not retain invites as durable settings or group state, but a recipient can copy and reuse one until every holder discards it or moves to a new group.
- Invites are not placed in tool output, status, notifications, custom renderers, or model context.
- Launch values briefly exist in a private `0700` launcher that unlinks itself before starting Pi, so terminal command metadata cannot retain them.
- Worker and leader lineage/handoff files are project-local, owner-restricted, atomically published, and excluded by `.pi/agent-swarm/.gitignore`. Leader records use the separate `leader-lineages/` tree. They reject bearer secrets and artifact paths outside the project, but are not a boundary against same-user processes.
- Handoffs contain structured progress and artifact references rather than a copied session transcript. Large artifacts remain opt-in reads.
- Peer names, paths, messages, model ids, and errors are treated as untrusted terminal text and sanitized only at display boundaries.
- A same-user process or another privileged Pi extension is outside the security boundary and may inspect process arguments, private runtime files, memory, or environment.
- Pi Agent Swarm separates groups but does not sandbox them from the operating-system user.

## 🚧 Limitations

- Local same-user communication only.
- POSIX Unix-socket transport only.
- No LAN, internet, cross-user, remote-host, or public-room transport.
- No daemon, offline mailbox, separate Swarm history, delivery receipt, global ordering, or exactly-once guarantee.
- No automatic trust or discovery of every Pi process.
- No automatic close of a window after partial child startup.
- Protocol version 3 intentionally rejects version-1 and version-2 manifests and frames.
- One request uses one short-lived socket connection; there is no persistent multiplexed channel or delivery stream.
- Server connections use an absolute request deadline rather than an activity-reset timeout, and at most eight message deliveries run concurrently.
- Per-sender and endpoint-wide rate limits are fixed windows, so a busy response can require waiting before retrying.
- Old orphan temporary files, private launchers, and sockets are removed after a grace period.
  Empty private group directories may remain to avoid cross-process startup races.
- No tab, window, resize, focus-navigation, or general layout manager.
- Multiple Pi sessions can still race while editing the same workspace.

## 🗂️ Package layout

```text
packages/pi-agent-swarm/
├── src/                               # Authoritative implementation and helpers
│   ├── index.ts                       # Thin Pi entrypoint
│   ├── pi-agent-swarm.ts              # Local session launch and messaging
│   ├── footer.ts                      # Width-adaptive roster badge (full/compact/minimal)
│   └── i3-workspace.ts                # Lead-workspace window pinning
├── dist/                              # Generated Jiti runtime
├── scripts/build-runtime.mjs          # Runtime builder
└── test/                              # Behavior and lifecycle coverage
```

The generated runtime is built from `src/index.ts` and does not import back into `src`.

## 🔎 Keywords

Pi extension, Pi Agent Swarm, Pi sessions, external terminal, tiling window manager, local agents, agent communication, Unix socket, TypeScript.

## 📄 License

MITNC-1.0 (fishing-dev-sm) + MIT (upstream). See [LICENSE](./LICENSE).
See [`LICENSE`](./LICENSE).
