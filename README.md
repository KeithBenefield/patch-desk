# Patch Desk

A local security dashboard for your own Rust (Cargo) and npm projects. It scans each
project with `cargo audit` and `npm audit`, gives every finding one clear verdict
(apply, waiting on upstream, needs a major, no fix yet, accepted risk, or resolved),
and can apply safe same-major fixes one step at a time, with a build-and-test gate and
rollback.

Patch Desk is deliberately **not** Rust/Tauri itself, so a dependency patch to the apps
it watches can't break the console that reports it.

| Layer | Stack |
|-------|--------|
| UI | Svelte 5 + Vite + Tailwind 4 |
| Agent | Node 20+ TypeScript: HTTP API, `cargo audit`, `npm audit`, schedules |
| Desktop shell (optional, Windows) | Thin WebView2 window (wry/tao, not Tauri) |
| Config | `config/programs.json`, your own list of projects (gitignored) |

## Prerequisites

- **Node.js 20+**
- **Rust / Cargo** on PATH (for scanning Cargo projects)
- **[cargo-audit](https://github.com/rustsec/rustsec/tree/main/cargo-audit)**: `cargo install cargo-audit --locked`
- Windows desktop shell only: the **WebView2** runtime (already on modern Windows)

## Setup

```bash
git clone <this repo> patch-desk
cd patch-desk
npm ci
cp config/programs.example.json config/programs.json   # then edit it (see below)
npm run dev                                            # agent + UI in your browser
```

Open http://localhost:5175 (dev UI). The agent API is on http://localhost:8787.

If `config/programs.json` doesn't exist yet, the desk still starts and shows the two
disabled samples from `config/programs.example.json`, with a console note telling you to
copy it.

### Windows desktop window (optional)

```powershell
npm run desktop:build      # once: UI + desktop shell .exe
npm run desktop:shortcut   # optional: Desktop shortcut
```

Then double-click `Patch Desk.vbs` (or the shortcut). Closing the window stops the agent.
If you copy the `.exe` somewhere else, set `SECURITY_DESK_ROOT` to your checkout folder.

## Add your own projects

Each entry in `config/programs.json` is one card:

```json
{
  "id": "my-app",
  "name": "My App",
  "kind": "tauri-rust",
  "enabled": true,
  "roots": { "cargo": "../my-app/src-tauri", "npm": "../my-app", "repo": "../my-app" },
  "commands": {
    "run":   { "cwd": "npm", "command": "npm", "args": ["run", "tauri", "--", "dev"] },
    "build": { "cwd": "npm", "command": "npm", "args": ["run", "tauri", "--", "build"] }
  },
  "processNames": ["my-app"],
  "devPorts": [5199],
  "versionFiles": [{ "root": "npm", "path": "package.json" }]
}
```

- `kind`: `tauri-rust` (Cargo + npm) or `rust-bin` (Cargo only).
- `roots` are relative to this repo's folder (or absolute).
- Optional `smokeRun`: environment variables set on the **child process only** when you
  press Run (for example a throwaway test database), plus `requiredFiles` that must exist
  or the run is refused.
- Optional `releaseBackupCheck.path`: a backup file that must exist and be non-empty before
  Build & release. `%APPDATA%`, `%LOCALAPPDATA%` and `{yesterday}` (YYYYMMDD) are expanded.
- Optional `postBuildCopies`: files to copy after a successful build.

## Scripts

| Command | What it does |
|---------|----------------|
| `npm run dev` | Agent + UI in your browser |
| `npm run scan` | One-shot cargo + npm audit of every enabled program |
| `npm run daily-scan` | One-shot scan that writes `data/blocked-fixes.json` (local, gitignored). Nothing is committed or pushed |
| `npm run patch -- --preview <id>` | Preview patches for one program |
| `npm run release -- --dry-run <id>` | Preview a release. A real release needs `--apply` |
| `npm run build` / `npm test` | Build agent + UI / run the agent tests |
| `scripts\install-daily-scan.ps1` | Optional Windows task "Patch Desk Daily Scan" at 7:00 AM |

## How Apply stays safe

Apply installs only rows with the `apply` verdict, in dependency order, one step at a time.
It refuses a real major upgrade (including a `0.x` bump) and a peer break, and a lower
version is never treated as a fix. After each step the program is re-audited and
`npm ci`, `npm run build` and `npm test` run (plus `cargo build` / `cargo test --lib` for
Cargo changes). A failure rolls the manifest and lock files back. The desk never commits
patches; Build & release can commit if you opt in, and pushing is a separate opt-in.

See [docs/design.md](docs/design.md) for the design notes.

## License

MIT. Copyright (c) 2026 KCB Solutions / Keith Benefield. See [LICENSE](LICENSE).
