import { isIP, isIPv4, isIPv6 } from 'node:net';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { AgDnsConfig, AgUpstreamTestRequest, AgUpstreamTestResult } from '../adguard/types.ts';
import { HttpError, errorMessage } from '../http.ts';
import type { Poller } from '../poller.ts';
import type { SettingsWrite } from './write.ts';

export const UPSTREAM_MODES = ['load_balance', 'parallel', 'fastest_addr'] as const;
export const BLOCKING_MODES = ['default', 'refused', 'nxdomain', 'null_ip', 'custom_ip'] as const;

type Kind =
  | { type: 'lines' }
  | { type: 'bool' }
  | { type: 'int'; min: number; max?: number }
  | { type: 'enum'; values: readonly string[] }
  | { type: 'ip' };

/** Every DNS setting the dashboard manages, with the shape AdGuard expects. */
const FIELDS: Record<keyof AgDnsConfig, Kind> = {
  upstream_dns: { type: 'lines' },
  upstream_mode: { type: 'enum', values: UPSTREAM_MODES },
  upstream_timeout: { type: 'int', min: 1 },
  bootstrap_dns: { type: 'lines' },
  fallback_dns: { type: 'lines' },
  local_ptr_upstreams: { type: 'lines' },
  use_private_ptr_resolvers: { type: 'bool' },
  resolve_clients: { type: 'bool' },
  cache_size: { type: 'int', min: 0 },
  cache_ttl_min: { type: 'int', min: 0 },
  cache_ttl_max: { type: 'int', min: 0 },
  cache_optimistic: { type: 'bool' },
  ratelimit: { type: 'int', min: 0 },
  ratelimit_subnet_len_ipv4: { type: 'int', min: 0, max: 32 },
  ratelimit_subnet_len_ipv6: { type: 'int', min: 0, max: 128 },
  ratelimit_whitelist: { type: 'lines' },
  blocking_mode: { type: 'enum', values: BLOCKING_MODES },
  blocking_ipv4: { type: 'ip' },
  blocking_ipv6: { type: 'ip' },
  blocked_response_ttl: { type: 'int', min: 0 },
  edns_cs_enabled: { type: 'bool' },
  edns_cs_use_custom: { type: 'bool' },
  edns_cs_custom_ip: { type: 'ip' },
  dnssec_enabled: { type: 'bool' },
  disable_ipv6: { type: 'bool' },
};

/** Fields whose change can break resolution; they must pass test_upstream_dns before being written. */
const UPSTREAM_FIELDS = ['upstream_dns', 'bootstrap_dns', 'fallback_dns', 'local_ptr_upstreams'] as const;

const isLines = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');

function checkField(key: string, kind: Kind, v: unknown): string | null {
  switch (kind.type) {
    case 'lines':
      return isLines(v) ? null : `${key} must be a list of strings`;
    case 'bool':
      return typeof v === 'boolean' ? null : `${key} must be true or false`;
    case 'int':
      if (typeof v !== 'number' || !Number.isInteger(v)) return `${key} must be a whole number`;
      if (v < kind.min) return `${key} must be at least ${kind.min}`;
      if (kind.max !== undefined && v > kind.max) return `${key} must be at most ${kind.max}`;
      return null;
    case 'enum':
      return typeof v === 'string' && kind.values.includes(v) ? null : `${key} must be one of ${kind.values.join(', ')}`;
    case 'ip':
      return typeof v === 'string' ? null : `${key} must be a string`;
  }
}

/** True when the list holds at least one real upstream (not just blank lines or `#` comments). */
const hasUpstream = (lines: string[]) => lines.some((l) => l.trim() !== '' && !l.trim().startsWith('#'));

/**
 * Validates the shape of a partial DNS settings body. Returns the config to send to AdGuard (exactly the
 * provided fields) or an error message. Rules spanning several settings are checked by checkDnsConfig.
 */
export function parseDnsConfig(body: unknown): { config: AgDnsConfig } | { error: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'Expected a JSON object' };
  const entries = Object.entries(body as Record<string, unknown>);
  if (!entries.length) return { error: 'No settings given' };
  for (const [key, value] of entries) {
    const kind = FIELDS[key as keyof AgDnsConfig];
    if (!kind) return { error: `Unknown setting ${key}` };
    const error = checkField(key, kind, value);
    if (error) return { error };
  }
  const config = Object.fromEntries(entries) as AgDnsConfig;
  if (config.upstream_dns !== undefined && !hasUpstream(config.upstream_dns)) {
    return { error: 'upstream_dns must contain at least one upstream' };
  }
  return { config };
}

/** Whether checkDnsConfig needs the origin's current settings to validate this config. */
export function needsCurrent(c: AgDnsConfig): boolean {
  return (
    (c.cache_ttl_min !== undefined) !== (c.cache_ttl_max !== undefined) ||
    ((c.blocking_ipv4 !== undefined || c.blocking_ipv6 !== undefined) && c.blocking_mode === undefined) ||
    (c.edns_cs_custom_ip !== undefined && c.edns_cs_use_custom === undefined)
  );
}

/**
 * Checks rules spanning several settings against the merged state: the provided values over the
 * origin's current settings (`current`), so a partial body cannot produce an invalid combination.
 */
export function checkDnsConfig(c: AgDnsConfig, current: AgDnsConfig = {}): string | null {
  if (c.cache_ttl_min !== undefined || c.cache_ttl_max !== undefined) {
    const ttlMin = c.cache_ttl_min ?? current.cache_ttl_min;
    const ttlMax = c.cache_ttl_max ?? current.cache_ttl_max;
    // cache_ttl_max 0 means "no maximum" (AdGuard semantics), so any minimum is allowed then.
    if (ttlMin !== undefined && ttlMax !== undefined && ttlMax > 0 && ttlMin > ttlMax) {
      return 'cache_ttl_min must not be greater than cache_ttl_max';
    }
  }
  // Custom blocking IPs: the right address family; empty is only allowed when the blocking mode is not custom_ip.
  const customIp = (c.blocking_mode ?? current.blocking_mode) === 'custom_ip';
  if (c.blocking_ipv4 !== undefined && !(isIPv4(c.blocking_ipv4) || (!customIp && c.blocking_ipv4 === ''))) {
    return 'blocking_ipv4 must be an IPv4 address';
  }
  if (c.blocking_ipv6 !== undefined && !(isIPv6(c.blocking_ipv6) || (!customIp && c.blocking_ipv6 === ''))) {
    return 'blocking_ipv6 must be an IPv6 address';
  }
  const customEdns = (c.edns_cs_use_custom ?? current.edns_cs_use_custom) === true;
  if (c.edns_cs_custom_ip !== undefined && !(isIP(c.edns_cs_custom_ip) || (!customEdns && c.edns_cs_custom_ip === ''))) {
    return 'edns_cs_custom_ip must be an IP address';
  }
  return null;
}

/** A result without any entries tested nothing, so it does not count as passing. */
const failedUpstreams = (result: AgUpstreamTestResult) => {
  const values = Object.values(result);
  return !values.length || values.some((v) => v !== 'OK');
};

function sendError(reply: FastifyReply, err: unknown) {
  if (err instanceof HttpError && err.status >= 400 && err.status < 500) return reply.code(400).send({ error: err.message });
  return reply.code(502).send({ error: errorMessage(err) });
}

/**
 * DNS settings routes (ticket #32): read from the origin, write via the settings write helper, and
 * test upstreams on the origin before any upstream change is written.
 */
export function registerDnsSettings(
  app: FastifyInstance,
  getPoller: () => Poller,
  settingsWrite: (reply: FastifyReply, write: SettingsWrite) => Promise<FastifyReply>,
) {
  const origin = () => {
    const poller = getPoller();
    return poller.server(poller.originId())!;
  };

  app.get('/api/settings/dns', async (_req, reply) => {
    try {
      return reply.send(await origin().client.dnsInfo());
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post<{ Body: Partial<Record<(typeof UPSTREAM_FIELDS)[number], unknown>> }>('/api/settings/dns/test-upstreams', async (req, reply) => {
    const body = req.body ?? {};
    if (!isLines(body.upstream_dns)) return reply.code(400).send({ error: 'upstream_dns must be a list of strings' });
    for (const key of UPSTREAM_FIELDS) {
      if (body[key] !== undefined && !isLines(body[key])) return reply.code(400).send({ error: `${key} must be a list of strings` });
    }
    const lines = (v: unknown) => (isLines(v) ? v : []);
    try {
      return reply.send(
        await origin().client.testUpstreamDns({
          upstream_dns: body.upstream_dns,
          bootstrap_dns: lines(body.bootstrap_dns),
          fallback_dns: lines(body.fallback_dns),
          private_upstream: lines(body.local_ptr_upstreams),
        }),
      );
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.put('/api/settings/dns', async (req, reply) => {
    const parsed = parseDnsConfig(req.body);
    if ('error' in parsed) return reply.code(400).send({ error: parsed.error });
    const { config } = parsed;
    const changesUpstreams = UPSTREAM_FIELDS.some((k) => config[k] !== undefined);

    // Cross-field rules are checked against the origin's current settings; read them once, only when needed.
    let current: AgDnsConfig = {};
    if (changesUpstreams || needsCurrent(config)) {
      try {
        current = (await origin().client.dnsInfo()) as AgDnsConfig;
      } catch (err) {
        return sendError(reply, err);
      }
    }
    const error = checkDnsConfig(config, current);
    if (error) return reply.code(400).send({ error });

    if (changesUpstreams) {
      try {
        const client = origin().client;
        // Test the new upstream set as a whole: fields that are not changed keep the origin's current values.
        const request: AgUpstreamTestRequest = {
          upstream_dns: config.upstream_dns ?? current.upstream_dns ?? [],
          bootstrap_dns: config.bootstrap_dns ?? current.bootstrap_dns ?? [],
          fallback_dns: config.fallback_dns ?? current.fallback_dns ?? [],
          private_upstream: config.local_ptr_upstreams ?? current.local_ptr_upstreams ?? [],
        };
        const result = await client.testUpstreamDns(request);
        if (failedUpstreams(result)) {
          return reply.code(400).send({ error: 'Upstream test failed; nothing was saved', upstreams: result });
        }
      } catch (err) {
        return sendError(reply, err);
      }
    }
    return settingsWrite(reply, (s) => s.client.setDnsConfig(config));
  });
}
