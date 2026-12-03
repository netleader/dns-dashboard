import { isIP } from 'node:net';
import type { AgAutoClient, AgClient, AgClients, AgSafeSearch } from '../adguard/types.ts';
import { parseSchedule } from './blocked-services.ts';

/** `GET /api/settings/clients`: persistent clients (AdGuard field names), runtime clients and supported tags. */
export interface ClientsSettings {
  clients: AgClient[];
  autoClients: AgAutoClient[];
  supportedTags: string[];
}

/** Maps AdGuard's `GET /control/clients` answer (lists may be null) to the dashboard's shape. */
export function clientsSettings(all: AgClients): ClientsSettings {
  return {
    clients: all.clients ?? [],
    autoClients: (all.auto_clients ?? []).map((a) => ({ ip: a.ip, name: a.name, source: a.source })),
    supportedTags: all.supported_tags ?? [],
  };
}

const CLIENT_ID_RE = /^[a-z0-9-]{1,64}$/;

function isCidr(v: string): boolean {
  const m = /^([^/]+)\/(\d{1,3})$/.exec(v);
  if (!m) return false;
  const family = isIP(m[1]);
  const bits = Number(m[2]);
  return (family === 4 && bits <= 32) || (family === 6 && bits <= 128);
}

/** A MAC address (EUI-48, EUI-64 or 20-octet) with `:` or `-` separators. */
function isMac(v: string): boolean {
  const octets = v.split(v.includes('-') ? '-' : ':');
  return [6, 8, 20].includes(octets.length) && octets.every((o) => /^[0-9a-f]{2}$/i.test(o));
}

/** A client id as AdGuard accepts it: IP address, CIDR range, MAC address or ClientID. */
export function isClientId(v: string): boolean {
  return isIP(v) !== 0 || isCidr(v) || isMac(v) || CLIENT_ID_RE.test(v);
}

const BOOL_FIELDS = [
  'use_global_settings',
  'filtering_enabled',
  'parental_enabled',
  'safebrowsing_enabled',
  'use_global_blocked_services',
  'upstreams_cache_enabled',
  'ignore_querylog',
  'ignore_statistics',
] as const;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStringList = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

export interface ClientContext {
  /** Tags the origin supports (`supported_tags`). */
  supportedTags: string[];
  /** Names of the origin's persistent clients that the new name must not collide with. */
  takenNames: string[];
}

/**
 * Validates a persistent client body and returns AdGuard's client data with only the editable fields,
 * or an error message. Optional fields that are missing are left out (AdGuard applies its defaults).
 */
export function parseClient(body: unknown, ctx: ClientContext): { client: AgClient } | { error: string } {
  if (!isObject(body)) return { error: 'Client data must be an object' };
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name) return { error: 'Name is required' };
  if (ctx.takenNames.includes(name)) return { error: `A client named "${name}" already exists` };

  if (!isStringList(body.ids)) return { error: 'ids must be a list of IP addresses, CIDR ranges, MAC addresses or ClientIDs' };
  const ids = body.ids.map((id) => id.trim());
  if (ids.length === 0) return { error: 'At least one id is required' };
  const badId = ids.find((id) => !isClientId(id));
  if (badId !== undefined) return { error: `Invalid id: "${badId}" (expected an IP, CIDR, MAC or ClientID)` };

  const client: AgClient = { name, ids };

  if (body.tags !== undefined && body.tags !== null) {
    if (!isStringList(body.tags)) return { error: 'tags must be a list of strings' };
    const unknown = body.tags.filter((tag) => !ctx.supportedTags.includes(tag));
    if (unknown.length) return { error: `Unsupported tags: ${unknown.join(', ')}` };
    client.tags = [...new Set(body.tags)];
  }

  for (const field of BOOL_FIELDS) {
    const v = body[field];
    if (v === undefined) continue;
    if (typeof v !== 'boolean') return { error: `${field} must be true or false` };
    client[field] = v;
  }

  for (const field of ['blocked_services', 'upstreams'] as const) {
    const v = body[field];
    if (v === undefined || v === null) continue;
    if (!isStringList(v)) return { error: `${field} must be a list of strings` };
    client[field] = field === 'upstreams' ? v.map((u) => u.trim()).filter(Boolean) : v;
  }

  if (body.upstreams_cache_size !== undefined) {
    const size = body.upstreams_cache_size;
    if (typeof size !== 'number' || !Number.isInteger(size) || size < 0) {
      return { error: 'upstreams_cache_size must be a non-negative integer' };
    }
    client.upstreams_cache_size = size;
  }

  if (body.safe_search !== undefined) {
    const ss = body.safe_search;
    if (!isObject(ss) || !Object.values(ss).every((v) => typeof v === 'boolean') || typeof ss.enabled !== 'boolean') {
      return { error: 'safe_search must be an object of true/false flags including enabled' };
    }
    client.safe_search = ss as unknown as AgSafeSearch;
  }

  if (body.blocked_services_schedule !== undefined) {
    const schedule = parseSchedule(body.blocked_services_schedule);
    if ('error' in schedule) return { error: `blocked_services_${schedule.error}` };
    client.blocked_services_schedule = schedule.schedule;
  }

  return { client };
}
