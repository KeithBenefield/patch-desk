/** Exit reasons the daily scan prints and the Windows task log records. */
export type DailyScanReason = 'ok' | 'scan failed' | 'push failed' | 'nothing to push';

/**
 * Scan failure wins over a push failure. A successful push is "ok".
 * A scan that did not push (unchanged file, not on main, or --no-push) is "nothing to push".
 */
export function classifyDailyScan(input: {
  scanFailed: boolean;
  committed: boolean;
  pushed: boolean;
}): { code: number; reason: DailyScanReason } {
  if (input.scanFailed) return { code: 1, reason: 'scan failed' };
  if (input.committed && !input.pushed) return { code: 1, reason: 'push failed' };
  if (input.pushed) return { code: 0, reason: 'ok' };
  return { code: 0, reason: 'nothing to push' };
}
