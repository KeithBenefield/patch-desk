/** Lines under each Apply step. The card keeps these until the next scan. */

export type StepResultInput = {
  status: string;
  message: string;
  package: string;
  versionBefore: string | null;
  versionAfter: string | null;
};

export function stepResultLine(result: StepResultInput): string {
  if (result.message.startsWith('Not run:')) return result.message;
  if (result.message.startsWith('no change:') || result.message.startsWith('No change:')) {
    return `No change: refresh didn't move ${result.package}`;
  }
  if (result.status === 'updated') {
    return `Applied: ${result.package} ${result.versionBefore ?? '?'} → ${result.versionAfter ?? '?'}`;
  }
  if (result.status === 'failed') {
    const reason = result.message.replace(/^rolled back:\s*/i, '');
    return `Rolled back: ${reason}`;
  }
  if (result.status === 'skipped') return `Skipped: ${result.message}`;
  return result.message;
}

export function lineForStep(
  rows: StepResultInput[] | null | undefined,
  step: { package: string }
): string | null {
  const row = rows?.find((item) => item.package === step.package);
  return row ? stepResultLine(row) : null;
}

export function lastApplyBanner(when: string, applied: number, rolledBack: number): string {
  return `Last Apply ${when}: ${applied} applied, ${rolledBack} rolled back`;
}
