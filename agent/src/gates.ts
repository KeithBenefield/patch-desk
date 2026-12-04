/**
 * Verify gate. A missing script or a crate with no lib target is skipped.
 * A script that exists and fails still fails. No package names are special.
 */

import path from 'node:path';

export type CommandRun = (
  command: string,
  args: string[],
  cwd: string,
  opts?: { timeoutMs?: number }
) => Promise<{ code: number | null; stdout: string; stderr: string }>;

export type GateRun = {
  ok: boolean;
  lines: string[];
  error: string | null;
};

export function readScriptMap(packageJsonText: string | null): Record<string, unknown> {
  if (!packageJsonText) return {};
  try {
    const pkg = JSON.parse(packageJsonText) as { scripts?: unknown };
    if (!pkg.scripts || typeof pkg.scripts !== 'object') return {};
    return pkg.scripts as Record<string, unknown>;
  } catch {
    return {};
  }
}

export function hasScript(scripts: Record<string, unknown>, name: string): boolean {
  return typeof scripts[name] === 'string' && scripts[name].trim().length > 0;
}

/** True when cargo metadata shows a lib target on the root package. Null if the document can't be read. */
export function rootHasLibTarget(metadataStdout: string): boolean | null {
  const text = metadataStdout.trim();
  if (!text) return null;
  let data: {
    resolve?: { root?: string };
    packages?: { id?: string; targets?: { kind?: string[] | string }[] }[];
  };
  try {
    data = JSON.parse(text) as typeof data;
  } catch {
    return null;
  }
  const rootId = data.resolve?.root;
  if (!rootId) return null;
  const pkg = (data.packages ?? []).find((row) => row.id === rootId);
  if (!pkg) return null;
  return (pkg.targets ?? []).some((target) => {
    const kind = target.kind;
    const kinds = Array.isArray(kind) ? kind : kind ? [kind] : [];
    return kinds.includes('lib');
  });
}

export function gatePreviewLine(input: {
  npm: boolean;
  scripts: Record<string, unknown> | null;
  cargo: boolean;
  hasLib: boolean | null;
}): string | null {
  const parts: string[] = [];
  if (input.npm) {
    const scripts = input.scripts ?? {};
    parts.push('npm ci');
    parts.push(hasScript(scripts, 'build') ? 'build' : 'build skipped (no build script)');
    parts.push(hasScript(scripts, 'test') ? 'test' : 'test skipped (no test script)');
  }
  if (input.cargo) {
    parts.push('cargo build');
    parts.push(input.hasLib === false ? 'cargo test skipped (no lib target)' : 'cargo test --lib');
  }
  if (!parts.length) return null;
  return `Gate: ${parts.join(', ')}`;
}

function tail(result: { stdout: string; stderr: string }): string {
  return (result.stderr || result.stdout).trim().slice(0, 800);
}

export async function runNpmGate(npmRoot: string, run: CommandRun, readText: (file: string) => string | null): Promise<GateRun> {
  const lines: string[] = [];
  const ci = await run('npm', ['ci'], npmRoot, { timeoutMs: 600_000 });
  if (ci.code !== 0) {
    const error = `npm ci failed: ${tail(ci)}`;
    lines.push(error);
    return { ok: false, lines, error };
  }
  lines.push('npm ci: ok');
  const scripts = readScriptMap(readText(path.join(npmRoot, 'package.json')));
  if (!hasScript(scripts, 'build')) {
    lines.push('npm run build: skipped (no build script)');
  } else {
    const build = await run('npm', ['run', 'build'], npmRoot, { timeoutMs: 900_000 });
    if (build.code !== 0) {
      const error = `npm run build failed: ${tail(build)}`;
      lines.push(error);
      return { ok: false, lines, error };
    }
    lines.push('npm run build: ok');
  }
  if (!hasScript(scripts, 'test')) {
    lines.push('npm test: skipped (no test script)');
  } else {
    const test = await run('npm', ['test'], npmRoot, { timeoutMs: 900_000 });
    if (test.code !== 0) {
      const error = `npm test failed: ${tail(test)}`;
      lines.push(error);
      return { ok: false, lines, error };
    }
    lines.push('npm test: ok');
  }
  return { ok: true, lines, error: null };
}

export async function runCargoGate(cargoRoot: string, run: CommandRun): Promise<GateRun> {
  const lines: string[] = [];
  const build = await run('cargo', ['build'], cargoRoot, { timeoutMs: 900_000 });
  if (build.code !== 0) {
    const error = `cargo build failed: ${tail(build)}`;
    lines.push(error);
    return { ok: false, lines, error };
  }
  lines.push('cargo build: ok');
  const meta = await run('cargo', ['metadata', '--locked', '--format-version', '1'], cargoRoot, { timeoutMs: 180_000 });
  if (meta.code !== 0) {
    const error = `cargo metadata failed: ${tail(meta)}`;
    lines.push(error);
    return { ok: false, lines, error };
  }
  const hasLib = rootHasLibTarget(meta.stdout);
  if (hasLib == null) {
    const error = 'cargo metadata failed: could not read the root package';
    lines.push(error);
    return { ok: false, lines, error };
  }
  if (!hasLib) {
    lines.push('cargo test: skipped (no lib target)');
    return { ok: true, lines, error: null };
  }
  const test = await run('cargo', ['test', '--lib'], cargoRoot, { timeoutMs: 900_000 });
  if (test.code !== 0) {
    const error = `cargo test --lib failed: ${tail(test)}`;
    lines.push(error);
    return { ok: false, lines, error };
  }
  lines.push('cargo test --lib: ok');
  return { ok: true, lines, error: null };
}
