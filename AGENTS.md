# Contributor and agent notes

Patch Desk is a local security dashboard for Rust (Cargo) and npm projects. It is
deliberately not Rust/Tauri itself (Svelte 5 + Vite + Tailwind UI, Node 20+ TypeScript
agent running `cargo audit` and `npm audit`), so a dependency patch to the apps it
watches can't break the console that reports it.

Ground rules for humans and coding agents:

- Keep changes small and focused, and run `npm test` and `npm run build` before opening a PR.
- Never commit `config/programs.json`, anything under `data/`, or local paths, usernames,
  hostnames, or secrets. Use `config/programs.example.json` for samples.
- The desk never runs `git commit` or `git push` on its own except the opt-in
  Build & release flow. Keep it that way.
- No new dependencies without discussion; no GPL/LGPL/AGPL code.

See README.md for setup.
