export const APP_STATE_META = {
  healthy: {
    label: 'Healthy',
    badgeClass: 'bg-tertiary-container/30 text-tertiary border-tertiary/30',
    dotClass: 'bg-tertiary',
  },
  degraded: {
    label: 'Degraded',
    badgeClass: 'bg-[#f59e0b]/20 text-[#f59e0b] border-[#f59e0b]/30',
    dotClass: 'bg-[#f59e0b]',
  },
  down: {
    label: 'Down',
    badgeClass: 'bg-error-container/40 text-error border-error/40',
    dotClass: 'bg-error animate-pulse',
  },
  paused: {
    label: 'Paused',
    badgeClass: 'bg-surface-container-high text-outline border-outline-variant/30',
    dotClass: 'bg-outline',
  },
  pending_verification: {
    label: 'Pending Verification',
    badgeClass: 'bg-secondary-container/25 text-secondary border-secondary/30',
    dotClass: 'bg-secondary',
  },
  pending_first_check: {
    label: 'Pending First Check',
    badgeClass: 'bg-primary/15 text-primary border-primary/30',
    dotClass: 'bg-primary',
  },
  stale: {
    label: 'Stale Schedule',
    badgeClass: 'bg-[#f59e0b]/15 text-[#f59e0b] border-[#f59e0b]/30',
    dotClass: 'bg-[#f59e0b]',
  },
  monitoring_unavailable: {
    label: 'Monitoring Unavailable',
    badgeClass: 'bg-surface-container text-outline border-outline-variant/40',
    dotClass: 'bg-outline',
  },
};

export function getAppStateMeta(state) {
  return APP_STATE_META[state] || APP_STATE_META.monitoring_unavailable;
}

export function formatShortTimestamp(isoStr) {
  if (!isoStr) return '—';
  try {
    return new Date(isoStr).toLocaleString('en-US', {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
  } catch {
    return isoStr;
  }
}

export function formatRelativeTimestamp(isoStr) {
  if (!isoStr) return '';
  try {
    const diffSec = Math.floor((Date.now() - new Date(isoStr).getTime()) / 1000);
    if (diffSec < 0) {
      const aheadSec = Math.abs(diffSec);
      if (aheadSec < 60) return `in ${aheadSec}s`;
      const aheadMin = Math.ceil(aheadSec / 60);
      return `in ${aheadMin}m`;
    }
    if (diffSec < 60) return `${diffSec}s ago`;
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin}m ago`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr}h ago`;
    return `${Math.floor(diffHr / 24)}d ago`;
  } catch {
    return '';
  }
}
