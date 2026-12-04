import type { ProgramCardStatus, Urgency } from './types';

export function statusLabel(status: ProgramCardStatus): string {
  switch (status) {
    case 'clean':
      return 'Clean';
    case 'patches_available':
      return 'Patches available';
    case 'emergency':
      return 'Emergency';
    case 'scan_failed':
      return 'Scan failed';
    case 'never_scanned':
      return 'Never scanned';
    case 'disabled':
      return 'Disabled';
  }
}

export function statusBadgeClass(status: ProgramCardStatus): string {
  switch (status) {
    case 'clean':
      return 'badge badge-success';
    case 'patches_available':
      return 'badge badge-warning';
    case 'emergency':
      return 'badge badge-danger';
    case 'scan_failed':
      return 'badge badge-danger';
    case 'never_scanned':
      return 'badge badge-muted';
    case 'disabled':
      return 'badge badge-muted';
  }
}

export function urgencyBadgeClass(urgency: Urgency): string {
  switch (urgency) {
    case 'emergency':
      return 'badge badge-danger';
    case 'normal':
      return 'badge badge-warning';
    case 'track':
      return 'badge badge-muted';
  }
}

export function formatWhen(iso: string | null | undefined): string {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}

export function planStatusLabel(plan: string): string {
  switch (plan) {
    case 'open':
      return 'Open';
    case 'planned':
      return 'Planned';
    case 'in_progress':
      return 'In progress';
    case 'applied':
      return 'Patch applied';
    case 'shipped':
      return 'Shipped';
    case 'accepted_risk':
      return 'Accepted risk';
    case 'blocked':
      return 'Blocked';
    case 'open_with_note':
      return 'Open with note';
    default:
      return plan;
  }
}
