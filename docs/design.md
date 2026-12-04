# Patch Desk — Design

**Status:** v0.1 scaffold  
**Date:** 2026-08-10

## Purpose

A fleet security dashboard to **verify security posture** across desktop apps and **plan updates** from Cargo (RustSec) advisories — without coupling the desk to the same Rust/Tauri supply chain as the apps it watches.

## Locked decisions

| Topic | Decision |
|-------|----------|
| Manual scans | Fleet-wide and per-program buttons |
| Schedules | Daily / weekly / monthly (agent-side; durable OS task later) |
| Layout | Configurable **program cards** from `config/programs.json` |
| Card content | Advisory breakdown + **emergency** vs **normal** patch window |
| Stack | **Svelte 5 + Vite UI** + **Node (TypeScript) agent** — not Tauri |
| Desktop shell | Optional **WebView2** via minimal `desktop/` (wry/tao only) — loads local agent URL |
| Themes | Glass / light-dark theme (frontend only) |

## Why not Rust for the desk

If the security console shared Tauri/crypto crates with the fleet, a coordinated Cargo patch could break the only tool that surfaces those advisories. The agent **invokes** `cargo audit` as a subprocess; it does not link app crates.

## Architecture

```text
ui/          Svelte dashboard (port 5175 in dev; built → ui/dist)
agent/       Node HTTP API + scanner + scheduler (port 8787; serves ui/dist)
desktop/     Thin WebView2 shell (wry/tao only) → http://127.0.0.1:8787/
config/      programs.json, schedule.json (source of truth for registry)
data/        runtime reports + overrides (gitignored)
scripts/desktop.ps1   launches agent + WebView2
```

The desktop crate is **not** where scans or product crypto live. It only hosts the WebView so you do not need a separate browser window. Fleet apps remain separate Cargo projects.

### API (agent)

| Method | Path | Purpose |
|--------|------|---------|
| GET | `/api/health` | Agent up |
| GET | `/api/dashboard` | Programs + latest reports + schedule |
| POST | `/api/scan` | Body `{ programIds?: string[] }` — run cargo audit |
| GET/PUT | `/api/schedule` | Read/update schedule + auto-patch policy |
| POST | `/api/patch` | Apply `cargo update -p` for patchable findings; re-scan |
| PUT | `/api/findings/:programId/:advisoryId` | Urgency override / plan status |

### Patch automation

| Mode | Behavior |
|------|----------|
| **Manual (UI)** | Per finding **Apply fix**, per card **Patch emergency** / **Apply patches**, fleet **Patch all emergencies** |
| **Scheduled** | After scan, `autoPatchPolicy`: `off` \| `emergency` \| `emergency_and_normal` |
| **Mechanism** | `cargo update -p <crate>` in each program’s cargo root, then `cargo audit` re-scan |
| **Never** | git commit/push, track items without a fix, gtk “unmaintained” noise |

Jobs logged under `data/patches/`.

### Verify & release lifecycle

| Step | API | Behavior |
|------|-----|----------|
| **Run app** | `POST /api/programs/:id/run` | Spawn configured `commands.run` (e.g. `tauri:dev` / `cargo run --release`); log under `data/runs/` |
| **Stop** | `POST /api/programs/:id/stop` | Kill process tree (Windows `taskkill /T`) |
| **Mark verified** | `POST /api/programs/:id/verify` | Operator confirms smoke test |
| **Build & release** | `POST /api/programs/:id/release` | Bump semver in version files → append `CHANGELOG.md` from recent patches → `commands.build` → optional git commit; **push opt-in only** |

Program commands live in `config/programs.json`.

### Urgency (v1)

- **Emergency:** severity critical or high, fixed version available, and crate matches high-risk patterns (crypto, network, tauri/wry/tao, sqlite, auth) — or manual override.
- **Normal:** everything else with a fix, or lower severity.
- **Track:** no fixed version yet (or informational/unmaintained without fix).

## Non-goals (v0.1)

- Auto-applying `cargo update` or opening PRs
- Holding product encryption keys or opening app DBs
- npm audit (phase 2)
- Windows Task Scheduler registration (phase 1.1 — in-process schedule while agent runs)

## Adding a program

1. Add an entry to `config/programs.json` (copy `config/programs.example.json` first) with `id`, `name`, `kind`, `roots.cargo`.
2. Restart the agent (or call dashboard refresh after hot-reload in dev).
3. Run **Scan** — a new card appears with results.

## Example programs

See `config/programs.example.json` for sample entries (fake repos and ports). Copy it to `config/programs.json` (gitignored) and edit.
