# 🪟 Pi Swarm（`pi-agent-swarm` v1.0.0）

[![License: MITNC-1.0 + MIT](https://img.shields.io/badge/license-MITNC--1.0%20%2B%20MIT-red.svg)](./LICENSE) [![Pi extension](https://img.shields.io/badge/Pi-extension-blue)](https://pi.dev)

<p align="center">
  <a href="README.md">English</a> |
  <a href="README.zh-CN.md"><strong>简体中文</strong></a>
</p>

面向 [Pi Coding Agent](https://pi.dev) 的窗口管理器原生多 Agent 蜂群运行时。
不用 tmux，也不用无头子进程：每个 Agent 都是由平铺窗口管理器原生平铺的**真实终端窗口**，运行完整的 Pi TUI，并内置长周期多 Agent 编排治理能力。

![Pi Swarm 运行截图](docs/images/pi-agent-swarm.png)

## 核心能力（v1.0.0）

- **真实终端窗口，无需复用器** —— 通过 `externalCommand` 与 `pinToLeadWorkspace` 直接拉起真实终端窗口并钉到 Leader 所在工作区。
- **SOLO 优先、按需升格 LEADER** —— 普通人工会话默认以 `SOLO` 模式启动，通过 `swarm_activate` 或 `/swarm start` 原地升格为 `LEADER`，不丢失对话上下文。
- **第一性原理 Mission 倒计时与 G-4 代次徽章** —— 通过 `session_bus` / `swarm_bus`（`action="mission"`）管控任务时间窗，提供自适应终端宽度的真彩 ANSI 徽章（`SWM 蜂群`、`LOCK-4` 收敛、`FINAL` 终局）及 Leader 轮次配额显示（`Gn/M` / `Gn/∞`）。
- **Leader / Worker 上下文换代与运行时扩容提权** —— 支持同窗口无缝换代（`leader_handoff` / `swarm_leader_handoff`）及 lineage 级运行时扩容（`action="leader_budget"`、`budgetOverride`、`/swarm handoff --override [+N | N | unlimited]`），带模型防越权护栏与账本审计。
- **多引擎与垂直能力画像** —— 统一调度 Pi 与外部 `agy` 运行时，支持垂直画像（`default`、`write`、`pcb`、`pcb_qc`、`3d`、`design`、`re`、`game`）、设计/只读质检（如 `pcb` → `pcb_qc`）终稿放行门禁、跨模型族独立只读 Reviewer、信息回转（steer relay）与优雅回收。

完整参考与设计文档见 [`packages/pi-agent-swarm/README.md`](packages/pi-agent-swarm/README.md) 与 [`docs/`](docs/)。

## 🚀 快速开始

从本仓库构建并加载：

```bash
npm install
npm --workspace pi-agent-swarm run build
pi --no-extensions -e ./packages/pi-agent-swarm
```

或作为本地包安装：

```bash
pi install ./packages/pi-agent-swarm
```

最小配置 `~/.pi/agent/pi-agent-swarm.json`：

```json
{
  "externalCommand": "alacritty -e",
  "confirmSessionLaunch": false,
  "pinToLeadWorkspace": true
}
```

使用 `/swarm`、`swarm_activate`、`session_spawn`、`session_bus` 与 `leader_handoff` 启动、指挥、换代并回收蜂群。

## 🗂️ 仓库结构

```text
packages/pi-agent-swarm/        扩展核心实现（src/、dist/、test/）
docs/                           架构与机制文档（SOLO 模式、上下文换代、Mission 倒计时）
scripts/                        构建校验、打包与终端底栏仿真脚本
```

## 📄 许可证

MITNC-1.0 (fishing-dev-sm) + MIT (upstream)。见 [`LICENSE`](./LICENSE)。
