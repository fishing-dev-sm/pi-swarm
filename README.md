# 🪟 Pi Swarm (`pi-agent-swarm` v1.0.0)

[![License: MITNC-1.0 + MIT](https://img.shields.io/badge/license-MITNC--1.0%20%2B%20MIT-red.svg)](./LICENSE) [![Pi extension](https://img.shields.io/badge/Pi-extension-blue)](https://pi.dev)

<p align="center">
  <a href="README.md"><strong>English</strong></a> |
  <a href="README.zh-CN.md">简体中文</a>
</p>

A window-manager-native multi-agent swarm runtime for the [Pi Coding Agent](https://pi.dev).
Instead of tmux or headless subprocesses, every agent runs in a **real terminal window** with a full Pi TUI, tiled by your window manager, with built-in governance for long-running leader/worker orchestration.

![Pi Swarm running under a tiling window manager](docs/images/pi-agent-swarm.png)

## Core Capabilities (v1.0.0)

- **Real terminal windows, no multiplexer** — spawns plain terminal windows (`externalCommand`, `pinToLeadWorkspace`) tiled natively by your window manager.
- **SOLO-first on-demand leadership** — ordinary human sessions start in `SOLO` mode and promote in-place to `LEADER` via `swarm_activate` or `/swarm start` without losing conversation history.
- **First-principles mission countdown & G-4 generation badge** — `session_bus` / `swarm_bus` (`action="mission"`) tracks bounded work windows with responsive ANSI footer badges (`SWM 蜂群`, LOCK-4 convergence, FINAL wrap-up) and live leader generation quotas (`Gn/M` / `Gn/∞`).
- **Leader & worker context recycling with runtime budget override** — same-window leader replacement (`leader_handoff` / `swarm_leader_handoff`), lineage-scoped runtime budget expansion (`action="leader_budget"`, `budgetOverride`, `/swarm handoff --override [+N | N | unlimited]`) with strict model guardrails and ledger auditing.
- **Multi-engine & vertical capability profiles** — supports Pi and external `agy` runtimes across vertical profiles (`default`, `write`, `pcb`, `pcb_qc`, `3d`, `design`, `re`, `game`), paired design/read-only QC final-draft gating, cross-model independent read-only reviewers, steer relay, and graceful peer shutdown.

See [`packages/pi-agent-swarm/README.md`](packages/pi-agent-swarm/README.md) and [`docs/`](docs/) for the full extension reference and architecture documentation.

## 🚀 Quick start

Build and load directly from this repository:

```bash
npm install
npm --workspace pi-agent-swarm run build
pi --no-extensions -e ./packages/pi-agent-swarm
```

Or install it as a local package:

```bash
pi install ./packages/pi-agent-swarm
```

Minimal `~/.pi/agent/pi-agent-swarm.json`:

```json
{
  "externalCommand": "alacritty -e",
  "confirmSessionLaunch": false,
  "pinToLeadWorkspace": true
}
```

Use `/swarm`, `swarm_activate`, `session_spawn`, `session_bus`, and `leader_handoff` to launch, steer, recycle, and shut down the swarm.

## 🗂️ Repository layout

```text
packages/pi-agent-swarm/        Authoritative extension implementation (src/, dist/, test/)
docs/                           Architecture guides (SOLO mode, recycling, mission countdown)
scripts/                        Verification, packaging, and terminal footer simulator scripts
```

## 📄 License

MITNC-1.0 (fishing-dev-sm) + MIT (upstream). See [`LICENSE`](./LICENSE).
