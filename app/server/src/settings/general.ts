// General settings (#26): protection features, filter update interval, query log and statistics retention.
import type { AdGuardClient } from '../adguard/client.ts';
import type { AgSafeSearch } from '../adguard/types.ts';

const HOUR = 3600_000;
const DAY = 24 * HOUR;

export const SAFESEARCH_KEYS = ['enabled', 'bing', 'duckduckgo', 'ecosia', 'google', 'pixabay', 'yandex', 'youtube'] as const;
/** Filter list update interval in hours (0 = never). */
export const FILTERING_INTERVALS = [0, 1, 12, 24, 72, 168];
/** Query log retention in milliseconds. */
export const QUERYLOG_INTERVALS = [6 * HOUR, DAY, 7 * DAY, 30 * DAY, 90 * DAY];
/** Statistics retention in milliseconds. */
export const STATS_INTERVALS = [DAY, 7 * DAY, 30 * DAY, 90 * DAY];

export interface GeneralSettings {
  safebrowsing: boolean;
  parental: boolean;
  safesearch: AgSafeSearch;
  filtering: { enabled: boolean; interval: number };
  querylog: { enabled: boolean; interval: number; anonymize_client_ip: boolean; ignored: string[] };
  stats: { enabled: boolean; interval: number; ignored: string[] };
}

/** PUT body: every section optional, every field inside a section optional. */
export interface GeneralPatch {
  safebrowsing?: boolean;
  parental?: boolean;
  safesearch?: Partial<GeneralSettings['safesearch']>;
  filtering?: Partial<GeneralSettings['filtering']>;
  querylog?: Partial<GeneralSettings['querylog']>;
  stats?: Partial<GeneralSettings['stats']>;
}

type GeneralClient = Pick<
  AdGuardClient,
  | 'safebrowsing'
  | 'parental'
  | 'safesearch'
  | 'filteringStatus'
  | 'querylogConfig'
  | 'statsConfig'
  | 'setSafebrowsing'
  | 'setParental'
  | 'setSafesearch'
  | 'setFilteringConfig'
  | 'setQuerylogConfig'
  | 'setStatsConfig'
>;

/** The global flag plus every known engine (missing ones count as off). */
function pickSafesearch(raw: Record<string, boolean>): AgSafeSearch {
  return Object.fromEntries(SAFESEARCH_KEYS.map((k) => [k, raw[k] === true])) as unknown as AgSafeSearch;
}

/** Reads the general settings of one server. */
export async function readGeneral(client: GeneralClient): Promise<GeneralSettings> {
  const [safebrowsing, parental, safesearch, filtering, querylog, stats] = await Promise.all([
    client.safebrowsing(),
    client.parental(),
    client.safesearch(),
    client.filteringStatus(),
    client.querylogConfig(),
    client.statsConfig(),
  ]);
  return {
    safebrowsing: safebrowsing.enabled,
    parental: parental.enabled,
    safesearch: pickSafesearch(safesearch),
    filtering: { enabled: filtering.enabled, interval: filtering.interval },
    querylog: {
      enabled: querylog.enabled,
      interval: querylog.interval,
      anonymize_client_ip: querylog.anonymize_client_ip,
      ignored: querylog.ignored ?? [],
    },
    stats: { enabled: stats.enabled, interval: stats.interval, ignored: stats.ignored ?? [] },
  };
}

// ---- Validation ------------------------------------------------------------

type Check = (v: unknown) => string | null;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const bool: Check = (v) => (typeof v === 'boolean' ? null : 'must be a boolean');
const oneOf =
  (allowed: number[]): Check =>
  (v) =>
    typeof v === 'number' && allowed.includes(v) ? null : `must be one of ${allowed.join(', ')}`;
const strings: Check = (v) => (Array.isArray(v) && v.every((x) => typeof x === 'string') ? null : 'must be an array of strings');

const SECTIONS: Record<string, Check | Record<string, Check>> = {
  safebrowsing: bool,
  parental: bool,
  safesearch: Object.fromEntries(SAFESEARCH_KEYS.map((k) => [k, bool])),
  filtering: { enabled: bool, interval: oneOf(FILTERING_INTERVALS) },
  querylog: { enabled: bool, interval: oneOf(QUERYLOG_INTERVALS), anonymize_client_ip: bool, ignored: strings },
  stats: { enabled: bool, interval: oneOf(STATS_INTERVALS), ignored: strings },
};

/** Validates the whole PUT body; returns the patch or an error message. */
export function parseGeneralPatch(body: unknown): { patch: GeneralPatch } | { error: string } {
  if (!isObject(body)) return { error: 'Body must be an object' };
  const keys = Object.keys(body);
  if (!keys.length) return { error: 'No settings given' };
  for (const key of keys) {
    const rule = SECTIONS[key];
    if (!rule) return { error: `Unknown setting: ${key}` };
    const value = body[key];
    if (typeof rule === 'function') {
      const err = rule(value);
      if (err) return { error: `${key} ${err}` };
      continue;
    }
    if (!isObject(value)) return { error: `${key} must be an object` };
    const fields = Object.keys(value);
    if (!fields.length) return { error: `${key} must contain at least one field` };
    for (const field of fields) {
      const check = rule[field];
      if (!check) return { error: `Unknown setting: ${key}.${field}` };
      const err = check(value[field]);
      if (err) return { error: `${key}.${field} ${err}` };
    }
  }
  return { patch: body as GeneralPatch };
}

// ---- Write -----------------------------------------------------------------

/**
 * Applies a validated patch to one server: object sections are merged into that server's current config
 * (AdGuard expects complete objects), only the endpoints of the given sections are written.
 * All reads happen before the first write.
 */
export async function applyGeneral(client: GeneralClient, patch: GeneralPatch): Promise<void> {
  const [safesearch, filtering, querylog, stats] = await Promise.all([
    patch.safesearch ? client.safesearch() : null,
    patch.filtering ? client.filteringStatus() : null,
    patch.querylog ? client.querylogConfig() : null,
    patch.stats ? client.statsConfig() : null,
  ]);

  // Run one after another: each AdGuard update rewrites its config file.
  const writes: Array<() => Promise<unknown>> = [];
  const { safebrowsing, parental } = patch;
  if (safebrowsing !== undefined) writes.push(() => client.setSafebrowsing(safebrowsing));
  if (parental !== undefined) writes.push(() => client.setParental(parental));
  if (patch.safesearch && safesearch) {
    const next = { ...pickSafesearch(safesearch), ...patch.safesearch };
    writes.push(() => client.setSafesearch(next));
  }
  if (patch.filtering && filtering) {
    const next = { enabled: patch.filtering.enabled ?? filtering.enabled, interval: patch.filtering.interval ?? filtering.interval };
    writes.push(() => client.setFilteringConfig(next));
  }
  if (patch.querylog && querylog) {
    // Spread the raw config so fields unknown to the dashboard survive the round trip.
    const next = { ...querylog, ignored: querylog.ignored ?? [], ...patch.querylog };
    writes.push(() => client.setQuerylogConfig(next));
  }
  if (patch.stats && stats) {
    const next = { ...stats, ignored: stats.ignored ?? [], ...patch.stats };
    writes.push(() => client.setStatsConfig(next));
  }
  for (const write of writes) await write();
}
