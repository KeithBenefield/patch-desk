/**
 * Which Apply results to show on a card. A later scan of that program hides them.
 */

export type ApplyPackageRow = {
  package: string;
  status: string;
  message: string;
  versionBefore: string | null;
  versionAfter: string | null;
};

export type ApplyJob = {
  finishedAt: string;
  programs: { programId: string; packages: ApplyPackageRow[] }[];
};

export function selectLastApply(jobs: ApplyJob[], programId: string, scannedAt: string | null): ApplyJob | null {
  const hits = jobs.filter((job) => job.programs.some((row) => row.programId === programId && row.packages.length));
  hits.sort((a, b) => (a.finishedAt < b.finishedAt ? 1 : a.finishedAt > b.finishedAt ? -1 : 0));
  const latest = hits[0];
  if (!latest) return null;
  if (scannedAt && scannedAt >= latest.finishedAt) return null;
  return latest;
}

export function programRows(job: ApplyJob, programId: string): ApplyPackageRow[] {
  return job.programs.find((row) => row.programId === programId)?.packages ?? [];
}
