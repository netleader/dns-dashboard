import type { AgBlockedServicesAll, AgSchedule, AgWeekday } from '../adguard/types.ts';

export const WEEKDAYS: AgWeekday[] = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const DAY_MS = 86_400_000;

export interface BlockedService {
  id: string;
  name: string;
  group: string | null;
  icon: string;
}

/** Maps AdGuard's catalogue (`blocked_services/all`) to the dashboard's service list. */
export function serviceCatalogue(all: AgBlockedServicesAll): BlockedService[] {
  return (all.blocked_services ?? []).map((s) => ({ id: s.id, name: s.name, group: s.group_id ?? null, icon: s.icon_svg }));
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Validates the list of service ids; returns an error message or the ids. */
export function parseIds(v: unknown): { ids: string[] } | { error: string } {
  if (!Array.isArray(v) || !v.every((id) => typeof id === 'string')) return { error: 'ids must be a list of service ids' };
  return { ids: [...new Set(v as string[])] };
}

/**
 * Validates a weekly pause schedule: a time zone plus optional per-weekday `{start, end}` in ms since midnight
 * with 0 <= start < end <= 24 h. Returns an error message or a normalized schedule.
 */
export function parseSchedule(v: unknown): { schedule: AgSchedule } | { error: string } {
  if (!isObject(v)) return { error: 'schedule must be an object' };
  if (typeof v.time_zone !== 'string' || !v.time_zone.trim()) return { error: 'schedule.time_zone is required' };
  const schedule: AgSchedule = { time_zone: v.time_zone };
  for (const key of Object.keys(v)) {
    if (key === 'time_zone') continue;
    if (!WEEKDAYS.includes(key as AgWeekday)) return { error: `Unknown schedule day: ${key}` };
    const range = v[key];
    if (!isObject(range)) return { error: `schedule.${key} must be an object with start and end` };
    const { start, end } = range;
    if (typeof start !== 'number' || typeof end !== 'number' || !Number.isInteger(start) || !Number.isInteger(end)) {
      return { error: `schedule.${key} needs numeric start and end in ms` };
    }
    if (start < 0 || end > DAY_MS || start >= end) {
      return { error: `schedule.${key} must satisfy 0 <= start < end <= ${DAY_MS}` };
    }
    schedule[key as AgWeekday] = { start, end };
  }
  return { schedule };
}
