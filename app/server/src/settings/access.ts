import { isIP } from 'node:net';
import type { AgAccessList } from '../adguard/types.ts';

export type AccessLists = { [K in keyof AgAccessList]: string[] };

const LIST_KEYS = ['allowed_clients', 'disallowed_clients', 'blocked_hosts'] as const;
/** AdGuard Home ClientIDs: lowercase letters, digits and hyphens, at most 63 characters. */
const CLIENT_ID_RE = /^[a-z0-9-]{1,63}$/;

/** True for an IP address, a CIDR range or a ClientID. */
export function isClientEntry(v: string): boolean {
  if (isIP(v)) return true;
  const slash = v.indexOf('/');
  if (slash > 0) {
    const family = isIP(v.slice(0, slash));
    const prefix = v.slice(slash + 1);
    if (!family || !/^\d{1,3}$/.test(prefix)) return false;
    return Number(prefix) <= (family === 4 ? 32 : 128);
  }
  return CLIENT_ID_RE.test(v);
}

/** Normalises AdGuard's access list (null lists become empty lists). */
export function accessLists(list: AgAccessList): AccessLists {
  return {
    allowed_clients: list.allowed_clients ?? [],
    disallowed_clients: list.disallowed_clients ?? [],
    blocked_hosts: list.blocked_hosts ?? [],
  };
}

export type AccessParse = { ok: true; lists: AccessLists } | { ok: false; error: string };

/**
 * Validates a PUT /api/settings/access body. A non-empty allowlist locks out every other client,
 * so it is only accepted with `confirmAllowlist: true`.
 */
export function parseAccessBody(body: unknown): AccessParse {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const lists = {} as AccessLists;
  for (const key of LIST_KEYS) {
    const v = b[key];
    if (!Array.isArray(v)) return { ok: false, error: `${key} must be a list` };
    for (const entry of v) {
      if (typeof entry !== 'string' || !entry.trim()) {
        return { ok: false, error: `${key} contains an empty or non-text entry` };
      }
      if (key !== 'blocked_hosts' && !isClientEntry(entry)) {
        return { ok: false, error: `${key}: "${entry}" is not an IP address, CIDR range or ClientID` };
      }
    }
    lists[key] = v as string[];
  }
  if (lists.allowed_clients.length && b.confirmAllowlist !== true) {
    return {
      ok: false,
      error: 'A non-empty allowed_clients list blocks every other client; confirm the allowlist with confirmAllowlist: true',
    };
  }
  return { ok: true, lists };
}
