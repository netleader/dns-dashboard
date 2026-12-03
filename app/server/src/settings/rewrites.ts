import { isIPv4, isIPv6 } from 'node:net';
import type { AgRewrite } from '../adguard/types.ts';

const LABEL = '[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?';
const HOST_RE = new RegExp(`^(?=.{1,253}$)${LABEL}(?:\\.${LABEL})*\\.?$`, 'i');
const WILDCARD_RE = new RegExp(`^\\*\\.(?=.{1,251}$)${LABEL}(?:\\.${LABEL})*\\.?$`, 'i');

/** Rewrite domain: a host name, optionally with a leading `*.` wildcard. */
export function isRewriteDomain(v: string): boolean {
  return HOST_RE.test(v) || WILDCARD_RE.test(v);
}

/** Rewrite answer: IPv4, IPv6, a host name (CNAME) or the special values `A` / `AAAA`. */
export function isRewriteAnswer(v: string): boolean {
  return v === 'A' || v === 'AAAA' || isIPv4(v) || isIPv6(v) || HOST_RE.test(v);
}

/** Parses `{ domain, answer }`; returns only those two fields, or null when invalid. */
export function parseRewrite(v: unknown): AgRewrite | null {
  if (!v || typeof v !== 'object') return null;
  const { domain, answer } = v as Record<string, unknown>;
  if (typeof domain !== 'string' || typeof answer !== 'string') return null;
  const d = domain.trim();
  const a = answer.trim();
  return isRewriteDomain(d) && isRewriteAnswer(a) ? { domain: d, answer: a } : null;
}
