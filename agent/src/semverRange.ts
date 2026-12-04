/**
 * One range parser for advisory checks. No npm `semver` dependency.
 * A range that cannot be read in full is unreadable: callers must not
 * treat that as "outside the range".
 */

export type ParsedVersion = {
  core: number[];
  pre: string[] | null;
};

export function semverCore(version: string): number[] {
  const cleaned = version.trim().replace(/^v/i, '');
  const main = cleaned.split(/[-+]/)[0] ?? '';
  if (!main) return [0];
  return main.split('.').map((p) => parseInt(p.replace(/[^0-9].*$/, ''), 10) || 0);
}

export function parseVersion(version: string): ParsedVersion {
  const cleaned = version.trim().replace(/^v/i, '');
  const plus = cleaned.indexOf('+');
  const withoutBuild = plus >= 0 ? cleaned.slice(0, plus) : cleaned;
  const dash = withoutBuild.indexOf('-');
  const main = dash >= 0 ? withoutBuild.slice(0, dash) : withoutBuild;
  const pre = dash >= 0 ? withoutBuild.slice(dash + 1) : '';
  const core = (main || '0').split('.').map((p) => parseInt(p.replace(/[^0-9].*$/, ''), 10) || 0);
  return { core: core.length ? core : [0], pre: pre ? pre.split('.') : null };
}

function comparePreIdent(a: string, b: string): number {
  const aNum = /^[0-9]+$/.test(a);
  const bNum = /^[0-9]+$/.test(b);
  if (aNum && bNum) {
    const d = Number(a) - Number(b);
    return d < 0 ? -1 : d > 0 ? 1 : 0;
  }
  if (aNum !== bNum) return aNum ? -1 : 1;
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/** Semver 2.0 precedence. Build metadata is ignored. A release is greater than its own prerelease. */
export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  const n = Math.max(pa.core.length, pb.core.length, 3);
  for (let i = 0; i < n; i++) {
    const d = (pa.core[i] ?? 0) - (pb.core[i] ?? 0);
    if (d) return d < 0 ? -1 : 1;
  }
  if (!pa.pre && !pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i++) {
    if (i >= pa.pre.length) return -1;
    if (i >= pb.pre.length) return 1;
    const id = comparePreIdent(pa.pre[i] ?? '', pb.pre[i] ?? '');
    if (id) return id;
  }
  return 0;
}

const VERSION_SRC =
  String.raw`v?(?:\d+|[xX*])(?:\.(?:\d+|[xX*])){0,2}(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?(?:\+[0-9A-Za-z.-]+)?`;
const VERSION_TOKEN = new RegExp(`^(${VERSION_SRC})`);
const HYPHEN = new RegExp(`^\\s*(${VERSION_SRC})\\s+-\\s+(${VERSION_SRC})\\s*$`);

type PartialCore = {
  core: (number | null)[];
  pre: string[] | null;
};

type Bound =
  | { op: 'any' }
  | { op: 'exact'; version: string }
  | { op: 'cmp'; kind: '>=' | '>' | '<=' | '<' | '='; version: string }
  | { op: 'span'; min: string; maxExclusive: string | null; maxInclusive: string | null };

function parsePartial(token: string): PartialCore | null {
  const raw = token.trim().replace(/^[vV]/, '');
  if (raw === '*' || raw === 'x' || raw === 'X') return { core: [null, null, null], pre: null };
  const plus = raw.indexOf('+');
  const withoutBuild = plus >= 0 ? raw.slice(0, plus) : raw;
  const dash = withoutBuild.indexOf('-');
  const main = dash >= 0 ? withoutBuild.slice(0, dash) : withoutBuild;
  const pre = dash >= 0 ? withoutBuild.slice(dash + 1) : '';
  if (!main) return null;
  const bits = main.split('.');
  if (bits.length > 3) return null;
  const core: (number | null)[] = [];
  for (const bit of bits) {
    if (bit === 'x' || bit === 'X' || bit === '*') core.push(null);
    else if (/^\d+$/.test(bit)) core.push(parseInt(bit, 10));
    else return null;
  }
  while (core.length < 3) core.push(null);
  if (pre && core.some((c) => c == null)) return null;
  const preIds = pre ? pre.split('.') : null;
  if (preIds && preIds.some((id) => !/^[0-9A-Za-z-]+$/.test(id))) return null;
  return { core, pre: preIds };
}

function formatFull(core: (number | null)[], pre: string[] | null): string {
  const nums = [core[0] ?? 0, core[1] ?? 0, core[2] ?? 0];
  let text = nums.join('.');
  if (pre?.length) text += `-${pre.join('.')}`;
  return text;
}

function isFull(partial: PartialCore): boolean {
  return partial.core.length >= 3 && partial.core.every((c) => c != null);
}

function nextPartial(partial: PartialCore): string {
  const maj = partial.core[0] ?? 0;
  const min = partial.core[1];
  const pat = partial.core[2];
  if (min == null) return `${maj + 1}.0.0`;
  if (pat == null) return `${maj}.${min + 1}.0`;
  return `${maj}.${min}.${(pat ?? 0) + 1}`;
}

function caretSpan(partial: PartialCore): Bound | null {
  if (partial.core[0] == null) return { op: 'any' };
  const maj = partial.core[0];
  const min = partial.core[1];
  const pat = partial.core[2];
  const floor = formatFull(partial.core, partial.pre);
  if (maj > 0) return { op: 'span', min: floor, maxExclusive: `${maj + 1}.0.0`, maxInclusive: null };
  if (min == null) return { op: 'span', min: '0.0.0', maxExclusive: '1.0.0', maxInclusive: null };
  if (min > 0) {
    const start = pat == null ? `${maj}.${min}.0` : floor;
    return { op: 'span', min: start, maxExclusive: `${maj}.${min + 1}.0`, maxInclusive: null };
  }
  if (pat == null) return { op: 'span', min: '0.0.0', maxExclusive: '0.1.0', maxInclusive: null };
  return { op: 'span', min: floor, maxExclusive: `0.0.${pat + 1}`, maxInclusive: null };
}

function tildeSpan(partial: PartialCore): Bound | null {
  if (partial.core[0] == null) return { op: 'any' };
  const maj = partial.core[0];
  const min = partial.core[1];
  const floor = formatFull(
    [maj, min ?? 0, partial.core[2] ?? 0],
    partial.core[2] == null ? null : partial.pre
  );
  if (min == null) return { op: 'span', min: `${maj}.0.0`, maxExclusive: `${maj + 1}.0.0`, maxInclusive: null };
  return { op: 'span', min: floor, maxExclusive: `${maj}.${min + 1}.0`, maxInclusive: null };
}

function bareSpan(partial: PartialCore): Bound | null {
  if (partial.core.every((c) => c == null)) return { op: 'any' };
  if (isFull(partial)) return { op: 'exact', version: formatFull(partial.core, partial.pre) };
  const floor = formatFull(partial.core, null);
  return { op: 'span', min: floor, maxExclusive: nextPartial(partial), maxInclusive: null };
}

function hyphenSpan(leftRaw: string, rightRaw: string): Bound | null {
  const left = parsePartial(leftRaw);
  const right = parsePartial(rightRaw);
  if (!left || !right) return null;
  if (left.core.every((c) => c == null) || right.core.every((c) => c == null)) return null;
  const min = formatFull(left.core, left.pre);
  if (isFull(right)) {
    return { op: 'span', min, maxExclusive: null, maxInclusive: formatFull(right.core, right.pre) };
  }
  return { op: 'span', min, maxExclusive: nextPartial(right), maxInclusive: null };
}

function comparatorBound(op: string, token: string): Bound | null {
  const partial = parsePartial(token);
  if (!partial) return null;
  if (!op || op === '=') return bareSpan(partial);
  if (op === '^') return caretSpan(partial);
  if (op === '~') return tildeSpan(partial);
  if (op === '>=' || op === '>' || op === '<=' || op === '<') {
    return { op: 'cmp', kind: op, version: formatFull(partial.core, partial.pre) };
  }
  return null;
}

function parseAnd(part: string): Bound[] | null {
  const hyphen = part.match(HYPHEN);
  if (hyphen?.[1] && hyphen[2]) {
    const span = hyphenSpan(hyphen[1], hyphen[2]);
    return span ? [span] : null;
  }
  const bounds: Bound[] = [];
  let i = 0;
  const text = part.trim();
  if (!text) return null;
  while (i < text.length) {
    while (i < text.length && (text[i] === ' ' || text[i] === '\t' || text[i] === ',')) i++;
    if (i >= text.length) break;
    const rest = text.slice(i);
    const opMatch = rest.match(/^(>=|<=|>|<|=|\^|~)/);
    const op = opMatch?.[1] ?? '';
    if (op) i += op.length;
    while (i < text.length && text[i] === ' ') i++;
    const verMatch = text.slice(i).match(VERSION_TOKEN);
    if (!verMatch?.[1]) return null;
    i += verMatch[1].length;
    const bound = comparatorBound(op, verMatch[1]);
    if (!bound) return null;
    bounds.push(bound);
  }
  return bounds.length ? bounds : null;
}

function parseRange(range: string): Bound[][] | null {
  const trimmed = range.trim();
  if (!trimmed) return null;
  const parts = trimmed.split('||').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return null;
  const clauses: Bound[][] = [];
  for (const part of parts) {
    const and = parseAnd(part);
    if (!and) return null;
    clauses.push(and);
  }
  return clauses;
}

function matchesBound(version: string, bound: Bound): boolean {
  if (bound.op === 'any') return true;
  if (bound.op === 'exact') return compareVersions(version, bound.version) === 0;
  if (bound.op === 'cmp') {
    const c = compareVersions(version, bound.version);
    if (bound.kind === '>=') return c >= 0;
    if (bound.kind === '>') return c > 0;
    if (bound.kind === '<=') return c <= 0;
    if (bound.kind === '<') return c < 0;
    return c === 0;
  }
  if (compareVersions(version, bound.min) < 0) return false;
  if (bound.maxExclusive && compareVersions(version, bound.maxExclusive) >= 0) return false;
  if (bound.maxInclusive && compareVersions(version, bound.maxInclusive) > 0) return false;
  return true;
}

/** True when every comparator, wildcard, and hyphen in the range was read. */
export function rangeIsReadable(range: string | null | undefined): boolean {
  if (!range) return false;
  const trimmed = range.trim();
  if (!trimmed) return false;
  return parseRange(trimmed) != null;
}

/**
 * Practical npm range. Unreadable input does not match, so a caller must
 * check rangeIsReadable before treating a miss as "outside the range".
 * A prerelease that sits inside the numeric bounds counts as inside.
 */
export function versionSatisfiesRange(version: string, range: string): boolean {
  const trimmed = range.trim();
  if (!trimmed || trimmed.toLowerCase() === 'none' || trimmed.toLowerCase() === 'n/a') return false;
  if (trimmed.toLowerCase() === 'update available') return false;
  const clauses = parseRange(trimmed);
  if (!clauses) return false;
  return clauses.some((and) => and.every((bound) => matchesBound(version, bound)));
}

export type UpperBound =
  | { kind: 'exclusive'; version: string }
  | { kind: 'inclusive'; version: string }
  | { kind: 'unbounded' }
  | { kind: 'none' };

function tighterCeiling(
  current: { kind: 'exclusive' | 'inclusive'; version: string } | null,
  next: { kind: 'exclusive' | 'inclusive'; version: string }
): { kind: 'exclusive' | 'inclusive'; version: string } {
  if (!current) return next;
  if (current.kind === next.kind) {
    return compareVersions(current.version, next.version) <= 0 ? current : next;
  }
  const exclusive = current.kind === 'exclusive' ? current : next;
  const inclusive = current.kind === 'inclusive' ? current : next;
  if (compareVersions(inclusive.version, exclusive.version) < 0) return inclusive;
  return exclusive;
}

/** How one AND-clause (no `||`) can be escaped by going upward. */
export function upperBound(part: string): UpperBound {
  const clauses = parseRange(part.trim());
  if (!clauses || clauses.length !== 1) return { kind: 'none' };
  const and = clauses[0] ?? [];
  let ceiling: { kind: 'exclusive' | 'inclusive'; version: string } | null = null;
  let openAbove = false;
  for (const bound of and) {
    if (bound.op === 'any') return { kind: 'unbounded' };
    if (bound.op === 'cmp' && (bound.kind === '>=' || bound.kind === '>')) openAbove = true;
    if (bound.op === 'cmp' && bound.kind === '<') {
      ceiling = tighterCeiling(ceiling, { kind: 'exclusive', version: bound.version });
    } else if (bound.op === 'cmp' && (bound.kind === '<=' || bound.kind === '=')) {
      ceiling = tighterCeiling(ceiling, { kind: 'inclusive', version: bound.version });
    } else if (bound.op === 'exact') {
      ceiling = tighterCeiling(ceiling, { kind: 'inclusive', version: bound.version });
    } else if (bound.op === 'span') {
      if (bound.maxExclusive) ceiling = tighterCeiling(ceiling, { kind: 'exclusive', version: bound.maxExclusive });
      else if (bound.maxInclusive) ceiling = tighterCeiling(ceiling, { kind: 'inclusive', version: bound.maxInclusive });
      else openAbove = true;
    }
  }
  if (ceiling) return ceiling;
  if (openAbove) return { kind: 'unbounded' };
  return { kind: 'none' };
}

/** Sentinel strings are not advisory ranges. A real range that will not parse is returned as-is. */
export function unreadAdvisoryRange(range: string | null | undefined): string | null {
  if (!range) return null;
  const trimmed = range.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (lower === 'none' || lower === 'n/a' || lower === 'update available' || trimmed === '*') return null;
  if (rangeIsReadable(trimmed)) return null;
  return trimmed;
}
