/**
 * After a step, note a package that left the lockfile but is still named in a
 * config file. The note never changes a verdict.
 */

import fs from 'node:fs';
import path from 'node:path';
import { copiesFromPackageLock } from './depChain.ts';
import { readScriptMap } from './gates.ts';

export function packageNamesFromNpmLock(raw: string): string[] {
  return [...copiesFromPackageLock(raw).keys()];
}

export function removedPackageNames(before: string[], after: string[]): string[] {
  const next = new Set(after);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const name of before) {
    if (!name || next.has(name) || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

function mentions(text: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^A-Za-z0-9_@])${escaped}(?=$|[^A-Za-z0-9_-])`).test(text);
}

export function removalNotes(
  removed: string[],
  files: { file: string; text: string }[]
): string[] {
  const notes: string[] = [];
  for (const name of removed) {
    for (const file of files) {
      if (!mentions(file.text, name)) continue;
      const note = `${name} was removed; ${file.file} still mentions it`;
      if (!notes.includes(note)) notes.push(note);
    }
  }
  return notes;
}

function workspaceDirs(root: string): string[] {
  const file = path.join(root, 'package.json');
  if (!fs.existsSync(file)) return [];
  let workspaces: unknown;
  try {
    workspaces = (JSON.parse(fs.readFileSync(file, 'utf8')) as { workspaces?: unknown }).workspaces;
  } catch {
    return [];
  }
  const patterns = Array.isArray(workspaces)
    ? workspaces
    : workspaces && typeof workspaces === 'object' && Array.isArray((workspaces as { packages?: unknown }).packages)
      ? ((workspaces as { packages: unknown[] }).packages)
      : [];
  const dirs: string[] = [];
  for (const pattern of patterns) {
    if (typeof pattern !== 'string' || pattern.includes('..')) continue;
    if (!pattern.includes('*')) {
      dirs.push(path.join(root, pattern));
      continue;
    }
    if (!pattern.endsWith('/*')) continue;
    const base = path.join(root, pattern.slice(0, -2));
    if (!fs.existsSync(base)) continue;
    for (const name of fs.readdirSync(base)) {
      if (name === 'node_modules') continue;
      const dir = path.join(base, name);
      try {
        if (fs.statSync(dir).isDirectory()) dirs.push(dir);
      } catch {
        /* skip */
      }
    }
  }
  return dirs;
}

/** `*.config.*`, `tsconfig*.json`, and package.json script text. Relative paths use `/`. */
export function configMentionFiles(root: string): { file: string; text: string }[] {
  const out: { file: string; text: string }[] = [];
  const dirs = [root, ...workspaceDirs(root)];
  for (const dir of dirs) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      if (name === 'node_modules') continue;
      const full = path.join(dir, name);
      let isFile = false;
      try {
        isFile = fs.statSync(full).isFile();
      } catch {
        continue;
      }
      if (!isFile) continue;
      const rel = path.relative(root, full).split(path.sep).join('/');
      if (name.includes('.config.') || /^tsconfig.*\.json$/i.test(name)) {
        out.push({ file: rel, text: fs.readFileSync(full, 'utf8') });
      }
      if (name === 'package.json') {
        const scripts = readScriptMap(fs.readFileSync(full, 'utf8'));
        const text = Object.entries(scripts)
          .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
          .map(([key, value]) => `${key}\n${value}`)
          .join('\n');
        if (text.trim()) {
          out.push({ file: rel === 'package.json' ? 'package.json scripts' : `${rel} scripts`, text });
        }
      }
    }
  }
  return out;
}
