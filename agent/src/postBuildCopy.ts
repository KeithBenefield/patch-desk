import fs from 'node:fs';
import path from 'node:path';
import { resolveRepoPath } from './paths.ts';
import type { CommandCwdKey, ProgramConfig } from './types.js';

const ROOTS: readonly CommandCwdKey[] = ['cargo', 'npm', 'repo'];

function programRoot(program: ProgramConfig, key: CommandCwdKey): string | null {
  const rel =
    key === 'cargo'
      ? program.roots.cargo
      : key === 'npm'
        ? program.roots.npm
        : program.roots.repo ?? program.roots.npm ?? program.roots.cargo;
  if (!rel) return null;
  return resolveRepoPath(rel);
}

/** `cargo:target/release/pt-agent.exe` is that root plus a relative path. */
export function resolvePostBuildSource(program: ProgramConfig, from: string): string | null {
  const split = from.indexOf(':');
  if (split <= 0) return null;
  const key = from.slice(0, split);
  if (!ROOTS.includes(key as CommandCwdKey)) return null;
  const root = programRoot(program, key as CommandCwdKey);
  if (!root) return null;
  const rel = from.slice(split + 1).replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = rel.split('/').filter((part) => part.length > 0);
  if (!parts.length || parts.some((part) => part === '..')) return null;
  const abs = path.resolve(root, ...parts);
  const rootNorm = path.resolve(root);
  if (abs !== rootNorm && !abs.startsWith(rootNorm + path.sep)) return null;
  return abs;
}

/** Expand `%APPDATA%` and `%LOCALAPPDATA%` only. */
export function expandPostBuildDest(dest: string, env: NodeJS.ProcessEnv = process.env): string {
  const expanded = dest.replace(/%(APPDATA|LOCALAPPDATA)%/gi, (full, name: string) => {
    const value = env[name.toUpperCase()];
    return value && value.length > 0 ? value : full;
  });
  return path.normalize(expanded);
}

function inUse(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'EBUSY' || code === 'EPERM' || code === 'EACCES';
}

/**
 * Copy onto dest via a temp file in the same folder, then rename.
 * A destination that is in use is left as it is. This does not create a scheduled task.
 */
export function copyReplacing(source: string, dest: string): { ok: boolean; detail: string } {
  if (!fs.existsSync(source) || !fs.statSync(source).isFile()) {
    return { ok: false, detail: `source was not produced at ${source}` };
  }
  if (/%(APPDATA|LOCALAPPDATA)%/i.test(dest)) {
    return { ok: false, detail: `destination is not set: ${dest}` };
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.sd-copying`;
  try {
    fs.copyFileSync(source, tmp);
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* temp may not exist */
    }
    return { ok: false, detail: `could not copy to ${tmp}: ${(err as Error).message}` };
  }
  try {
    if (fs.existsSync(dest)) fs.unlinkSync(dest);
    fs.renameSync(tmp, dest);
    return { ok: true, detail: `copied ${source} to ${dest}` };
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* temp already gone */
    }
    if (inUse(err)) {
      return { ok: true, detail: `skipped ${dest}: destination is in use` };
    }
    return { ok: false, detail: `could not replace ${dest}: ${(err as Error).message}` };
  }
}

export function postBuildCopyPreview(program: ProgramConfig): string {
  const copies = program.postBuildCopies ?? [];
  if (!copies.length) return 'no post-build copies';
  const listed = copies.map((copy) => `${copy.from} -> ${copy.to}`).join('; ');
  return `would copy ${listed} after a successful build (not copied)`;
}

export function applyPostBuildCopies(
  program: ProgramConfig,
  buildSucceeded: boolean,
  env: NodeJS.ProcessEnv = process.env,
): { ok: boolean; detail: string } {
  const copies = program.postBuildCopies ?? [];
  const listed = copies.map((copy) => `${copy.from} -> ${copy.to}`).join('; ');
  if (!buildSucceeded) {
    return {
      ok: true,
      detail: `build failed; post-build copies skipped (${listed || 'none'})`,
    };
  }
  if (!copies.length) return { ok: true, detail: 'no post-build copies' };
  const details: string[] = [];
  for (const copy of copies) {
    const source = resolvePostBuildSource(program, copy.from);
    if (!source) {
      return { ok: false, detail: `post-build copy from "${copy.from}" does not name a program root` };
    }
    const one = copyReplacing(source, expandPostBuildDest(copy.to, env));
    details.push(one.detail);
    if (!one.ok) return { ok: false, detail: details.join('; ') };
  }
  return { ok: true, detail: details.join('; ') };
}
