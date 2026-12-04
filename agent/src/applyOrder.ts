/**
 * Turn apply-verdict findings into numbered steps.
 * Order comes from the dependency chain only: no package names are special.
 */

import type { ApplyOrder, ApplyOrderStep, Finding, Urgency } from './types.ts';
import { severityRank } from './verdict.ts';

export type OrderStep = ApplyOrderStep & {
  source: 'npm' | 'cargo';
  urgency: Urgency;
  severity: number;
  /** Lockfile package names this step would change. */
  lockEntries: string[];
  /** Other step packages this step depends on, including peers. */
  dependsOn: string[];
};

export type OrderResult = {
  steps: OrderStep[];
  unclear: string | null;
};

const URGENCY_RANK: Record<Urgency, number> = { emergency: 0, normal: 1, track: 2 };

function stepKey(step: { package: string; version: string }): string {
  return `${step.package}@${step.version}`;
}

export function stepsFromFindings(
  findings: Finding[],
  edges: { from: string; to: string }[]
): OrderStep[] {
  const groups = new Map<string, Finding[]>();
  for (const finding of findings) {
    if (finding.verdict !== 'apply') continue;
    const targets = finding.applyTargets?.length
      ? finding.applyTargets
      : finding.applyTarget
        ? [finding.applyTarget]
        : [];
    for (const target of targets) {
      const key = stepKey(target);
      const list = groups.get(key) ?? [];
      list.push({ ...finding, applyTarget: target });
      groups.set(key, list);
    }
  }
  const steps: OrderStep[] = [];
  for (const list of groups.values()) {
    const target = list[0]?.applyTarget;
    if (!target) continue;
    const sources = new Set(list.map((f) => (f.source === 'npm' ? 'npm' : 'cargo')));
    const source: 'npm' | 'cargo' = sources.has('cargo') && !sources.has('npm') ? 'cargo' : sources.has('npm') && !sources.has('cargo') ? 'npm' : list[0]?.source === 'npm' ? 'npm' : 'cargo';
    let urgency: Urgency = 'track';
    if (list.some((f) => f.urgency === 'emergency')) urgency = 'emergency';
    else if (list.some((f) => f.urgency === 'normal')) urgency = 'normal';
    const severity = Math.max(...list.map((f) => severityRank(f.severity)));
    const lockEntries = [...new Set([target.package, ...list.map((f) => f.package)])];
    const dependsOn = [
      ...new Set(
        edges
          .filter((e) => e.from === target.package)
          .map((e) => e.to)
          .filter((name) => name !== target.package)
      ),
    ];
    steps.push({
      package: target.package,
      version: target.version,
      advisoryIds: [...new Set(list.map((f) => f.advisoryId))].sort(),
      source,
      urgency,
      severity,
      lockEntries,
      dependsOn,
    });
  }
  return steps;
}

function shareLock(a: OrderStep, b: OrderStep): boolean {
  return a.lockEntries.some((name) => b.lockEntries.includes(name));
}

/** Lower sorts first. */
function compareReady(a: OrderStep, b: OrderStep): number {
  if (shareLock(a, b) && a.advisoryIds.length !== b.advisoryIds.length) {
    return b.advisoryIds.length - a.advisoryIds.length;
  }
  const urg = URGENCY_RANK[a.urgency] - URGENCY_RANK[b.urgency];
  if (urg) return urg;
  if (a.severity !== b.severity) return b.severity - a.severity;
  if (a.source !== b.source) return a.source === 'cargo' ? -1 : 1;
  return a.package.localeCompare(b.package) || a.version.localeCompare(b.version);
}

/**
 * (a) depended-on package first, including peers and build tools the graph names.
 * (b) shared lockfile entries: the step that clears more findings first.
 * (c) emergency before normal, then higher severity.
 * (d) independent cargo steps before npm steps.
 * A cycle stops the list. Steps already ordered are kept.
 */
export function orderSteps(steps: OrderStep[]): OrderResult {
  const remaining = new Map(steps.map((s) => [stepKey(s), s]));
  const indegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const step of steps) {
    indegree.set(stepKey(step), 0);
    dependents.set(stepKey(step), []);
  }
  for (const step of steps) {
    for (const dep of step.dependsOn) {
      const provider = steps.find((s) => s.package === dep);
      if (!provider) continue;
      const from = stepKey(step);
      const to = stepKey(provider);
      if (from === to) continue;
      indegree.set(from, (indegree.get(from) ?? 0) + 1);
      dependents.get(to)?.push(from);
    }
  }

  const ordered: OrderStep[] = [];
  const ready = [...remaining.values()].filter((s) => (indegree.get(stepKey(s)) ?? 0) === 0);
  while (ready.length) {
    ready.sort(compareReady);
    const next = ready.shift();
    if (!next) break;
    ordered.push(next);
    remaining.delete(stepKey(next));
    for (const child of dependents.get(stepKey(next)) ?? []) {
      const deg = (indegree.get(child) ?? 1) - 1;
      indegree.set(child, deg);
      if (deg === 0) {
        const step = remaining.get(child);
        if (step) ready.push(step);
      }
    }
  }

  if (!remaining.size) return { steps: ordered, unclear: null };
  const stuck = [...remaining.values()].sort((a, b) => a.package.localeCompare(b.package));
  const a = stuck[0]?.package ?? 'a';
  const b = stuck[1]?.package ?? stuck[0]?.package ?? 'b';
  return {
    steps: ordered,
    unclear: `Order unclear: ${a} and ${b} depend on each other; apply by hand`,
  };
}

export function toApplyOrder(result: OrderResult): ApplyOrder {
  return {
    steps: result.steps.map((s) => ({
      package: s.package,
      version: s.version,
      advisoryIds: s.advisoryIds,
    })),
    unclear: result.unclear,
  };
}

export type OrderedApplyEvent = {
  applied: string[];
  stopped: { step: string; reason: string } | null;
  remaining: ApplyOrderStep[];
};

/**
 * Apply steps one at a time. `gate` is the verify gate after each apply.
 * A failed gate stops the run. After a rescan, a step whose version changed
 * stops the run; a step the rescan cleared is dropped.
 */
export async function runOrderedApply(opts: {
  steps: ApplyOrderStep[];
  mode: 'first' | 'all';
  applyAndGate: (step: ApplyOrderStep) => Promise<{ ok: boolean; detail: string }>;
  rescan: () => Promise<ApplyOrderStep[]>;
}): Promise<OrderedApplyEvent> {
  let planned = opts.steps.map((s) => ({ ...s, advisoryIds: [...s.advisoryIds] }));
  const applied: string[] = [];
  while (planned.length) {
    const step = planned[0]!;
    const label = `${step.package}@${step.version}`;
    const result = await opts.applyAndGate(step);
    if (!result.ok) {
      return {
        applied,
        stopped: { step: label, reason: result.detail },
        remaining: planned,
      };
    }
    applied.push(label);
    const next = await opts.rescan();
    if (opts.mode === 'first') {
      return { applied, stopped: null, remaining: next };
    }
    const rest = planned.slice(1);
    const changed = planChangedAfterRescan(rest, next);
    if (changed) {
      return {
        applied,
        stopped: { step: changed.step, reason: changed.reason },
        remaining: next,
      };
    }
    planned = next;
  }
  return { applied, stopped: null, remaining: [] };
}

export function planChangedAfterRescan(
  expected: ApplyOrderStep[],
  actual: ApplyOrderStep[]
): { step: string; reason: string } | null {
  for (const step of expected) {
    const now = actual.find((s) => s.package === step.package);
    if (!now) continue;
    if (now.version !== step.version) {
      return {
        step: `${now.package}@${now.version}`,
        reason: `plan changed after rescan: ${step.package} ${step.version} is now ${now.version}`,
      };
    }
  }
  if (!actual.length || !expected.length) return null;
  const actualFirst = actual[0]!;
  const stillExpected = expected.some(
    (s) => s.package === actualFirst.package && s.version === actualFirst.version
  );
  if (!stillExpected) {
    return {
      step: `${actualFirst.package}@${actualFirst.version}`,
      reason: `plan changed after rescan: ${actualFirst.package}@${actualFirst.version} was not the next step`,
    };
  }
  return null;
}

export function nonApplyError(findings: Finding[], advisoryIds: string[] | undefined): string | null {
  if (!advisoryIds?.length) return null;
  for (const id of advisoryIds) {
    const finding = findings.find((f) => f.advisoryId === id);
    if (!finding) continue;
    if (finding.verdict && finding.verdict !== 'apply') {
      return `cannot apply ${finding.package}: verdict is ${finding.verdict}`;
    }
  }
  return null;
}
