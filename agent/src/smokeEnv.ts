/** Smoke-run environment for a program. Applied to the child process only. */

import type { ProgramConfig } from './types.js';

export type SmokeLaunch =
  | { ok: true; env: NodeJS.ProcessEnv }
  | { ok: false; error: string };

export type SmokeRunConfig = NonNullable<ProgramConfig['smokeRun']>;

/**
 * Copies parentEnv. Does not mutate it.
 * Every variable named in `smokeRun.env` is first removed from the copy, so a value
 * from the parent shell never leaks through. Then the configured values are set.
 * If any `smokeRun.requiredFiles` entry is missing, the run is refused.
 * A program with no `smokeRun` gets a plain copy of the parent environment.
 */
export function buildSmokeChildEnv(input: {
  programName: string;
  smokeRun?: SmokeRunConfig;
  parentEnv: NodeJS.ProcessEnv;
  missingFiles: string[];
}): SmokeLaunch {
  const env: NodeJS.ProcessEnv = { ...input.parentEnv };
  const vars = input.smokeRun?.env ?? {};
  for (const key of [...Object.keys(vars), ...(input.smokeRun?.clearEnv ?? [])]) delete env[key];
  if (!input.smokeRun) return { ok: true, env };
  if (input.missingFiles.length > 0) {
    return {
      ok: false,
      error: `Refusing to start ${input.programName}: required file(s) missing: ${input.missingFiles.join(', ')}.`,
    };
  }
  for (const [key, value] of Object.entries(vars)) env[key] = value;
  return { ok: true, env };
}
