import type { VersionBump } from './types.js';

export function versionHeadingPattern(version: string): RegExp {
  const bare = version.trim().replace(/^v/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^##\\s+v?${bare}\\b`, 'm');
}

export function changelogHasVersion(existing: string, version: string): boolean {
  return versionHeadingPattern(version).test(existing);
}

export function stripFirstHeading(entry: string): string {
  const lines = entry.replace(/^\uFEFF/, '').split(/\r?\n/);
  if (lines[0]?.startsWith('## ')) {
    let i = 1;
    while (lines[i] === '') i += 1;
    return lines.slice(i).join('\n').trim();
  }
  return entry.trim();
}

function headingLine(existing: string, version: string): number {
  const re = versionHeadingPattern(version);
  const lines = existing.split(/\r?\n/);
  return lines.findIndex((line) => re.test(line));
}

function firstHeadingVersion(existing: string): string | null {
  const m = existing.match(/^##\s+v?([0-9]+\.[0-9]+\.[0-9]+)\b/m);
  return m?.[1] ?? null;
}

/** Insert body after an existing heading. Does not add a heading line. */
export function insertUnderHeading(existing: string, version: string, body: string): string {
  const note = body.trim();
  if (!note) return existing;
  const lines = existing.split(/\r?\n/);
  const idx = headingLine(existing, version);
  if (idx < 0) return existing;
  const section = lines.slice(idx).join('\n');
  if (section.includes(note)) return existing;
  const insertAt = idx + 1;
  const chunk = ['', note, ''];
  lines.splice(insertAt, 0, ...chunk);
  return lines.join('\n').replace(/\n{3,}/g, '\n\n');
}

export type ChangelogWrite = {
  text: string;
  action: 'unchanged' | 'appended-under' | 'new-heading';
};

/**
 * Never writes a second heading for a version that already has one.
 * Bump "none" never invents a heading; notes append under the latest heading.
 */
export function mergeChangelog(
  existing: string,
  entry: string,
  version: string,
  bump: VersionBump
): ChangelogWrite {
  const body = stripFirstHeading(entry);
  if (changelogHasVersion(existing, version)) {
    if (!body) return { text: existing, action: 'unchanged' };
    const text = insertUnderHeading(existing, version, body);
    return { text, action: text === existing ? 'unchanged' : 'appended-under' };
  }
  if (bump === 'none') {
    if (!body) return { text: existing, action: 'unchanged' };
    const latest = firstHeadingVersion(existing);
    if (!latest) return { text: existing, action: 'unchanged' };
    const text = insertUnderHeading(existing, latest, body);
    return { text, action: text === existing ? 'unchanged' : 'appended-under' };
  }
  return { text: prependChangelogEntry(existing, entry), action: 'new-heading' };
}

export function prependChangelogEntry(existing: string, entry: string): string {
  const block = entry.endsWith('\n') ? entry : `${entry}\n`;
  if (existing.startsWith('# ')) {
    const nl = existing.indexOf('\n');
    const head = existing.slice(0, nl + 1);
    const rest = existing.slice(nl + 1).replace(/^\n+/, '');
    return `${head}\n${block}${rest}`;
  }
  return `${block}${existing}`;
}
