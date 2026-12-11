import type { DriftReport } from './drift.ts';
import type { ServerState, SyncState } from './poller.ts';

export type AlertLevel = 'critical' | 'warning' | 'info';

/** Alerts carry a code + params; the frontend turns them into text in the viewer's language. */
export type AlertCode =
  | 'api_down'
  | 'dns_down'
  | 'dns_slow'
  | 'paused'
  | 'protection_off'
  | 'not_running'
  | 'slow_processing'
  | 'update'
  | 'stale_lists'
  | 'sync_down'
  | 'sync_error'
  | 'drift'
  | 'version_mismatch';

export interface Alert {
  id: string;
  level: AlertLevel;
  code: AlertCode;
  params?: Record<string, string | number>;
  /** Raw technical detail (error message, list names) shown as-is. */
  detail?: string;
  server?: string;
}

const SLOW_DNS_MS = 150;
const SLOW_PROCESSING_MS = 100;
/** Minimum logged queries in the last hour for the median rule; fewer falls back to AdGuard's 24h average. */
const MIN_RECENT_QUERIES = 20;

/** A filter list is stale when it missed two update intervals (at least one day). */
export function isStale(lastUpdated: string | undefined, intervalHours: number, now = Date.now()): boolean {
  if (!lastUpdated || intervalHours <= 0) return false;
  const age = now - Date.parse(lastUpdated);
  return age > Math.max(2 * intervalHours, 24) * 3600_000;
}

interface SemVer {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/;

function parseVersion(raw: string): SemVer | null {
  const m = SEMVER_RE.exec(raw.trim());
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split('.') : [],
  };
}

/** Compares two semver strings (> 0 if a > b, < 0 if a < b, 0 if equal, null if unparseable). */
export function compareVersions(a: string, b: string): number | null {
  const va = parseVersion(a);
  const vb = parseVersion(b);
  if (!va || !vb) return null;
  if (va.major !== vb.major) return va.major - vb.major;
  if (va.minor !== vb.minor) return va.minor - vb.minor;
  if (va.patch !== vb.patch) return va.patch - vb.patch;
  const pa = va.prerelease;
  const pb = vb.prerelease;
  if (!pa.length && !pb.length) return 0;
  if (!pa.length) return 1;
  if (!pb.length) return -1;
  const len = Math.min(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    if (pa[i] === pb[i]) continue;
    const na = /^\d+$/.test(pa[i]);
    const nb = /^\d+$/.test(pb[i]);
    if (na && nb) return Number(pa[i]) - Number(pb[i]);
    if (na) return -1;
    if (nb) return 1;
    return pa[i] < pb[i] ? -1 : 1;
  }
  return pa.length - pb.length;
}

/**
 * AdGuard reports new_version even when it equals (or trails) the running one. For servers without a working
 * built-in check (disabled, e.g. the Docker image, or no new_version) the release channel's version is the candidate.
 */
export function updateAvailable(s: ServerState, latestRelease?: string): string | null {
  const v = s.version;
  const current = s.status?.version;
  if (!current) return null;
  const candidate = !v || v.disabled || !v.new_version ? latestRelease : v.new_version;
  if (!candidate) return null;
  const cmp = compareVersions(candidate, current);
  return cmp !== null && cmp > 0 ? candidate : null;
}

export function computeAlerts(
  servers: ServerState[],
  sync: SyncState,
  drift: DriftReport,
  now = Date.now(),
  latestRelease?: string,
  recent?: Map<string, { count: number; medianMs: number }>,
): Alert[] {
  const alerts: Alert[] = [];
  for (const s of servers) {
    const id = s.cfg.id;
    const add = (a: Omit<Alert, 'id' | 'server'>, suffix: string) => alerts.push({ id: `${id}-${suffix}`, server: id, ...a });
    if (!s.online) add({ level: 'critical', code: 'api_down', detail: s.error }, 'api');
    if (s.dns && !s.dns.ok) {
      add({ level: 'critical', code: 'dns_down', detail: s.dns.error }, 'dns');
    } else if (s.dns?.ms !== undefined && s.dns.ms > SLOW_DNS_MS) {
      add({ level: 'warning', code: 'dns_slow', params: { ms: s.dns.ms } }, 'dns-slow');
    }
    if (s.status && !s.status.protection_enabled) {
      const left = s.status.protection_disabled_duration ?? 0;
      if (left > 0) add({ level: 'info', code: 'paused', params: { until: now + left } }, 'paused');
      else add({ level: 'warning', code: 'protection_off' }, 'protection');
    }
    if (s.status && !s.status.running) add({ level: 'critical', code: 'not_running' }, 'running');
    const r = recent?.get(id);
    if (r && r.count >= MIN_RECENT_QUERIES) {
      if (r.medianMs > SLOW_PROCESSING_MS) {
        add({ level: 'warning', code: 'slow_processing', params: { ms: Math.round(r.medianMs), basis: 'median' } }, 'processing');
      }
    } else {
      const avgMs = (s.stats?.avg_processing_time ?? 0) * 1000;
      if (avgMs > SLOW_PROCESSING_MS) {
        add({ level: 'warning', code: 'slow_processing', params: { ms: Math.round(avgMs), basis: 'avg' } }, 'processing');
      }
    }
    const newVersion = updateAvailable(s, latestRelease);
    if (newVersion) add({ level: 'info', code: 'update', params: { version: newVersion } }, 'update');
    const interval = s.filtering?.interval ?? 0;
    const stale = [...(s.filtering?.filters ?? []), ...(s.filtering?.whitelist_filters ?? [])].filter(
      (f) => f.enabled && isStale(f.last_updated, interval, now),
    );
    if (stale.length) {
      add({ level: 'warning', code: 'stale_lists', params: { count: stale.length }, detail: stale.map((f) => f.name).join(', ') }, 'stale');
    }
  }

  if (sync.configured) {
    if (!sync.reachable) {
      alerts.push({ id: 'sync-down', level: 'warning', code: 'sync_down', detail: sync.error });
    } else {
      const instances = [sync.status?.origin, ...(sync.status?.replicas ?? [])].filter((i) => i !== undefined);
      for (const inst of instances) {
        if (inst.error || inst.status === 'danger' || inst.status === 'error') {
          alerts.push({
            id: `sync-${inst.url ?? inst.host}`,
            level: 'warning',
            code: 'sync_error',
            params: { host: inst.host ?? inst.url ?? '' },
            detail: inst.error,
          });
        }
      }
    }
  }

  const differing = drift.areas.filter((a) => a.status === 'differs');
  if (differing.length) {
    const onlyVersion = differing.length === 1 && differing[0].key === 'version';
    alerts.push({
      id: 'drift',
      level: onlyVersion ? 'info' : 'warning',
      code: onlyVersion ? 'version_mismatch' : 'drift',
      params: { areas: differing.map((a) => a.key).join(',') },
    });
  }

  const order: Record<AlertLevel, number> = { critical: 0, warning: 1, info: 2 };
  return alerts.sort((a, b) => order[a.level] - order[b.level]);
}
