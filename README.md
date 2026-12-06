# 🔥 ThermoWorks Tools

[![CI](https://github.com/jongio/thermoworks/actions/workflows/ci.yml/badge.svg)](https://github.com/jongio/thermoworks/actions/workflows/ci.yml)
[![npm: thermoworks](https://img.shields.io/npm/v/thermoworks?label=thermoworks&color=cb3837)](https://www.npmjs.com/package/thermoworks)
[![npm: thermoworks-sdk](https://img.shields.io/npm/v/thermoworks-sdk?label=thermoworks-sdk&color=cb3837)](https://www.npmjs.com/package/thermoworks-sdk)
[![VS Code Marketplace](https://img.shields.io/visual-studio-marketplace/v/jongio.thermoworks?label=VS%20Code&color=007acc)](https://marketplace.visualstudio.com/items?itemName=jongio.thermoworks)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Node.js](https://img.shields.io/badge/node-%3E%3D18-brightgreen)](https://nodejs.org)

> **Disclaimer:** This project is not affiliated with, endorsed by, or connected to [ThermoWorks](https://www.thermoworks.com/) in any way. It is an unofficial, community-built tool created by ThermoWorks customers for personal use.

Fork of [jongio/thermoworks](https://github.com/jongio/thermoworks) focused on a self-hostable, read-only **MCP server** for ThermoWorks Cloud thermometers, built on the official Integrations API. Any MCP client can use it over stdio, or remotely over OAuth.

---

## About this fork

This fork drops the GitHub Copilot app canvas, Copilot agent skills and evals, and makes the
**MCP server** a first-class, self-hostable service built on the **official ThermoWorks Cloud
Integrations API**.

> **Why:** in November 2026 ThermoWorks turned on Firebase App Check, so the old email/password
> login used by the SDK, CLI, VS Code extension and web dashboard now fails with
> `Firebase App Check token is invalid`. API keys are the supported path for third-party tools.

### MCP server (API key, read-only)

1. In the [ThermoWorks Cloud web app](https://cloud.thermoworks.com), open **Account → Integrations**
   and create an API key (`twk_…`). Keys are read-only and can be limited to specific devices.
2. Run it:

```bash
# stdio, for any MCP client (Claude Desktop, Cursor, Hermes, …)
pnpm install && pnpm --filter thermoworks-sdk build && pnpm --filter thermoworks-mcp build
THERMOWORKS_API_KEY=twk_... node packages/mcp/dist/cli.js         # MCP server on stdio
THERMOWORKS_API_KEY=twk_... node packages/mcp/dist/cli.js check   # verify the key, list devices

# Docker (recorder + optional OAuth-protected remote server)
printf 'THERMOWORKS_API_KEY=twk_...\n' > thermoworks.env && chmod 600 thermoworks.env
docker compose up -d --build
docker exec -i thermoworks-mcp thermoworks-mcp        # stdio into the running stack
```

| Tool | What it does |
|---|---|
| `get_devices` / `get_device` | Devices and channels with readings, alarm thresholds, freshness (`readingAgeSeconds`, `stale`) and probe status |
| `get_live_cook_snapshot` | Every live probe now, with rate of change and ETA to the high alarm |
| `get_alarm_targets` | Alarm thresholds and degrees remaining |
| `get_temperature_history` | Recorded readings for a channel (needs the recorder) |
| `get_eta` | ETA to a target plus stall detection (needs the recorder) |
| `get_device_health_summary` | Battery, signal, missed check-ins, failed probes, stale readings |
| `get_api_status` | Key tier, rate limits, scopes and recorder status |
| `check_food_safety` | Pasteurization time-at-temperature for a probe or manual reading |
| `plan_cook` | Backwards cook plan to a serve time (offline) |

**Recorder.** The API only returns the latest reading per channel. `thermoworks-mcp record`
(the `recorder` service in `compose.yaml`) polls once a minute with ETags, which is about half the free
tier's 3,000 calls/day. It saves a snapshot plus daily JSONL samples under `THERMOWORKS_DATA_DIR`. With it, the live
tools cost no extra API calls, and history, ETA and stall detection work. Readings are never invented: failed or
unplugged probes report `value: null`, and old readings are flagged `stale`.

**Remote access.** The image also contains a small FastMCP gateway (`remote/`) that serves the
MCP server as Streamable HTTP at `/mcp`, protected by OAuth through any OIDC provider (tested with
Pocket ID). It is pinned to one issuer and one user subject, requires S256 PKCE and consent, and exposes a
reviewed tool allowlist. It is designed to sit behind a reverse proxy such as Pangolin, Traefik or Caddy,
with no published ports. See the comments in `compose.yaml` for the env vars.

The legacy email/password MCP mode (`THERMOWORKS_EMAIL`/`THERMOWORKS_PASSWORD`) is still in the code
for reference, but ThermoWorks now blocks it.

## Products

### 🔥 VS Code Extension

Full sidebar device panel + status bar integration. See all your devices, channels, battery, firmware status, and alarm states embedded in your editor.

![ThermoWorks device panel in VS Code](docs/images/vscode-panel-demo.png)

**Install:** Search "ThermoWorks" in VS Code Extensions, or get it from the [Marketplace](https://marketplace.visualstudio.com/items?itemName=jongio.thermoworks).

### ⌨️ CLI + Copilot Statusline

Live temperatures in your terminal footer while you code. Interactive wizard to pick devices and channels. 47 commands for device monitoring, alarms, sessions, data export, and more.

![ThermoWorks statusline in GitHub Copilot CLI](docs/images/statusline.png)

![ThermoWorks statusline with per-channel display](docs/images/statusline-channels.png)

**Install:** `npx thermoworks`

### 🌐 Web Dashboard

Real-time temperature dashboard with Recharts history graphs, alarm color coding, light/dark theme, and public share viewer — all in the browser. Built with React 19, Vite, and Tailwind CSS.

**Live:** [jongio.github.io/thermoworks](https://jongio.github.io/thermoworks/)

**Run locally:**

```bash
# Clone and start the dev server
git clone https://github.com/jongio/thermoworks.git
cd thermoworks && pnpm install
pnpm --filter thermoworks-web dev
```

### 🛠️ SDK

Node.js SDK for programmatic access — build your own dashboards, alerts, or automations with full access to devices, channels, events, archives, calibration data, and more.

**Install:** `npm install thermoworks-sdk`

### 🤖 MCP Server

Model Context Protocol server that exposes your ThermoWorks device data to AI assistants like GitHub Copilot, Claude, and ChatGPT.

**Start:**

```bash
# Via npx (no install needed)
npx thermoworks mcp start

# Or if installed globally
thermoworks mcp start
```

---

## Quick Start

```bash
# Sign in to ThermoWorks Cloud
npx thermoworks auth login

# List your devices with channel readings
npx thermoworks devices

# Watch temperatures live (auto-refresh)
npx thermoworks watch

# Run the Copilot statusline setup wizard
npx thermoworks copilot setup
```

For command details, see the [CLI reference](docs/cli-reference.md).

---

## Feature Highlights

### 🚨 Temperature Alerts

Instant visual alarms when temperatures cross thresholds — red for too high, blue for too low. VS Code blinks the status bar; the CLI uses ANSI color codes.

![VS Code high alarm — red background](docs/images/vscode-alarm-high.png)

![VS Code low alarm — blue text](docs/images/vscode-alarm-low.png)

![CLI high alarm — red ANSI text](docs/images/cli-alarm-high.png)

![CLI low alarm — blue ANSI text](docs/images/cli-alarm-low.png)

### ⬆️ Firmware Update Alerts

Automatically detects outdated device firmware by comparing against the latest version from ThermoWorks Cloud. Orange warning visible at every tree level — device folder, device node, and expanded details.

![Firmware update alert in VS Code](docs/images/vscode-firmware-update.png)

### 📊 Per-Channel Selection

Pick averages or individual channels for multi-probe devices like the Signals 4-channel or Smoke 2-channel.

### 🔐 Secure Credential Storage

Credentials stored in the OS keychain (macOS Keychain, Windows Credential Vault, libsecret). Sign in once — CLI and VS Code share access. Environment variables (`THERMOWORKS_EMAIL` / `THERMOWORKS_PASSWORD`) supported for headless environments.

### 🔔 Activity Bar Badge

The fire icon in the VS Code Activity Bar shows a badge count of devices with active alarms — you'll know something needs attention without even opening the panel.

### 🔗 Cloud Dashboard Link

One-click link to [cloud.thermoworks.com](https://cloud.thermoworks.com) from within the VS Code panel.

### 🎬 Demo Mode

Test alarm styling and take screenshots without real credentials:

```bash
# CLI one-shot demo
npx thermoworks demo high    # red text
npx thermoworks demo low     # blue text
npx thermoworks demo normal  # no color

# Auto-cycling statusline demo
npx thermoworks copilot setup --demo
```

In VS Code: Command Palette → **ThermoWorks: Demo (Simulate Alarm)** — populates the full panel and status bar with fake devices.

---

## Packages

| Package | Description |
|---------|-------------|
| [`thermoworks` canvas](.github/extensions/thermoworks) | **🆕** GitHub Copilot app canvas — live cook dashboard, interactive graphs, AI pit master, in-canvas sign-in |
| [`thermoworks`](https://www.npmjs.com/package/thermoworks) | CLI for authentication, Copilot statusline setup, device listing, MCP server, and demo mode |
| [`thermoworks-sdk`](https://www.npmjs.com/package/thermoworks-sdk) | Node.js SDK for programmatic access to ThermoWorks Cloud |
| [`thermoworks-mcp`](https://www.npmjs.com/package/thermoworks-mcp) | MCP server exposing device data to AI assistants (GitHub Copilot, Claude, ChatGPT) |
| [`thermoworks-web`](packages/web) | Local web dashboard with real-time temperature display, history charts, and public share viewer |
| [ThermoWorks for VS Code](https://marketplace.visualstudio.com/items?itemName=jongio.thermoworks) | Extension with status bar, device panel, alarm indicators, and firmware alerts |

## Documentation

- [ThermoWorks Canvas](.github/extensions/thermoworks/README.md) - GitHub Copilot app canvas (install + features)
- [CLI Reference](docs/cli-reference.md) - all commands, flags, and options
- [SDK Examples](docs/sdk-examples.md) - real-world usage cookbook
- [API Reference](docs/api-reference.md) - ThermoWorks Cloud Firestore REST API
- [MCP Server](packages/mcp/README.md) - MCP server for AI assistants
- [VS Code Extension](packages/vscode/README.md) - panel, status bar, alarms, firmware detection
- [Web Dashboard](packages/web/README.md) - local web app with real-time temps and charts

## Development

This repository uses `pnpm` workspaces.

```bash
# Verify your environment matches CI (first thing after cloning)
pnpm dev:doctor

# Install dependencies
pnpm install

# Lint the monorepo
pnpm lint

# Run tests
pnpm test

# Build all packages
pnpm build

# Type-check all packages
pnpm typecheck
```

## License

MIT
