import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** security-desk repo root (agent/src → agent → root) */
export const REPO_ROOT = path.resolve(__dirname, '..', '..');

export const CONFIG_DIR = path.join(REPO_ROOT, 'config');
export const PROGRAMS_PATH = path.join(CONFIG_DIR, 'programs.json');
export const PROGRAMS_EXAMPLE_PATH = path.join(CONFIG_DIR, 'programs.example.json');
export const SCHEDULE_PATH = path.join(CONFIG_DIR, 'schedule.json');
export const DATA_DIR = path.join(REPO_ROOT, 'data');
export const REPORTS_DIR = path.join(DATA_DIR, 'reports');
export const LATEST_DIR = path.join(DATA_DIR, 'latest');
export const OVERRIDES_PATH = path.join(DATA_DIR, 'overrides.json');

export function resolveRepoPath(relativeOrAbsolute: string): string {
  if (path.isAbsolute(relativeOrAbsolute)) return path.normalize(relativeOrAbsolute);
  return path.resolve(REPO_ROOT, relativeOrAbsolute);
}
