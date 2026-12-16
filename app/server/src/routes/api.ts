import type { FastifyInstance, FastifyReply } from 'fastify';
import type { AgFilter } from '../adguard/types.ts';
import { isStale } from '../alerts.ts';
import { RANGES, type RangeKey, type StatsQueries, windowFor } from '../db/queries.ts';
import { errorMessage } from '../http.ts';
import { type Overview, type OverviewBuilder, clientNameResolver, serverSummary } from '../overview.ts';
import type { Poller, ServerState } from '../poller.ts';
import type { Rollout } from '../rollout.ts';
import { Updater } from '../update.ts';
import { type LogEntry, filterListNames, normalizeItem } from '../querylog.ts';
import { parseUserRules } from '../settings/rules.ts';
import { parseIds, parseSchedule, serviceCatalogue } from '../settings/blocked-services.ts';
import { accessLists, parseAccessBody } from '../settings/access.ts';
import { parseRewrite } from '../settings/rewrites.ts';
import { applyGeneral, parseGeneralPatch, readGeneral } from '../settings/general.ts';
import { registerDnsSettings } from '../settings/dns.ts';
import { clientsSettings, parseClient } from '../settings/clients.ts';
import { type SettingsWrite, applySettingsWrite, replySettingsWrite, settleWrites } from '../settings/write.ts';

const RESPONSE_STATUSES = new Set([
  'all',
  'filtered',
  'blocked',
  'blocked_safebrowsing',
  'blocked_parental',
  'whitelisted',
  'rewritten',
  'safe_search',
  'processed',
]);
const DOMAIN_RE = /^(?=.{1,253}$)[a-z0-9*_-]+(\.[a-z0-9*_-]+)*\.?$/i;

interface Deps {
  poller: Poller;
  overview: OverviewBuilder;
  stats: StatsQueries;
  getOverview: () => Overview;
  /** Re-polls after an action and pushes the fresh overview to all SSE clients. */
  refresh: () => Promise<void>;
  subscribe: (fn: (o: Overview) => void) => () => void;
  /** Starts and follows updates; defaults to a new Updater for the poller. */
  updater?: Updater;
  /** Rolls an update out to all servers one after the other. */
  rollout?: Rollout;
}

function rangeParam(v: unknown): RangeKey {
  return typeof v === 'string' && v in RANGES ? (v as RangeKey) : '24h';
}

export async function registerApi(app: FastifyInstance, d: Deps) {
  // The service graph is replaced when the configuration changes, so everything is read through `d` per request.
  let fallbackUpdater: Updater | undefined;
  const currentUpdater = () => d.updater ?? (fallbackUpdater ??= new Updater(d.poller));
  const serverIds = (v: unknown) => {
    const all = d.poller.servers.map((s) => s.cfg.id);
    return typeof v === 'string' && all.includes(v) ? [v] : all;
  };
  const listNames = () => new Map(d.poller.servers.map((s) => [s.cfg.id, filterListNames(s.filtering)]));
  const nameOf = () => clientNameResolver(d.poller.servers, d.stats.knownClientNames());

  /** Settings routes: applies the write, answers over HTTP and refreshes the overview on success. */
  const settingsWrite = (reply: FastifyReply, write: SettingsWrite) =>
    replySettingsWrite(reply, d.poller, write, { refresh: d.refresh });

  async function finish(reply: FastifyReply, body: object) {
    await d.refresh().catch(() => undefined);
    return reply.send(body);
  }

  app.get('/api/overview', async () => d.getOverview());

  app.get('/api/events', (req, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const send = (o: Overview) => reply.raw.write(`event: overview\ndata: ${JSON.stringify(o)}\n\n`);
    send(d.getOverview());
    const unsubscribe = d.subscribe(send);
    const ping = setInterval(() => reply.raw.write(': ping\n\n'), 20_000);
    req.raw.on('close', () => {
      clearInterval(ping);
      unsubscribe();
    });
  });

  app.get<{ Querystring: { range?: string; server?: string } }>('/api/stats', async (req) => {
    const range = rangeParam(req.query.range);
    return {
      range,
      ...d.stats.bundle(windowFor(range), {
        servers: serverIds(req.query.server),
        listNames: listNames(),
        clientName: nameOf(),
      }),
    };
  });

  app.get<{ Querystring: { search?: string; status?: string; server?: string; before?: string; limit?: string } }>(
    '/api/querylog',
    async (req) => {
      const limit = Math.min(200, Math.max(10, Number(req.query.limit) || 50));
      const status = RESPONSE_STATUSES.has(req.query.status ?? '') ? req.query.status : 'all';
      const targets = d.poller.servers.filter((s) => serverIds(req.query.server).includes(s.cfg.id) && s.online);
      const name = nameOf();
      const errors: Array<{ server: string; error: string }> = [];
      const entries: LogEntry[] = [];
      await Promise.all(
        targets.map(async (s) => {
          try {
            const res = await s.client.querylog({
              limit,
              olderThan: req.query.before || undefined,
              search: req.query.search?.trim() || undefined,
              responseStatus: status,
            });
            const lists = filterListNames(s.filtering);
            for (const item of res.data ?? []) entries.push(normalizeItem(s.cfg.id, item, lists));
          } catch (err) {
            errors.push({ server: s.cfg.id, error: errorMessage(err) });
          }
        }),
      );
      entries.sort((a, b) => b.tsUs - a.tsUs);
      const page = entries.slice(0, limit).map((e) => ({ ...e, clientName: e.clientName ?? name(e.client) }));
      return { entries: page, next: page.length === limit ? page.at(-1)!.time : null, errors };
    },
  );

  app.get<{ Querystring: { range?: string } }>('/api/clients', async (req) => {
    const ids = d.poller.servers.map((s) => s.cfg.id);
    const activity = d.stats.clientActivity(windowFor(rangeParam(req.query.range)), ids);
    const name = nameOf();

    type Row = {
      key: string;
      name?: string;
      source: string;
      ids: string[];
      tags: string[];
      count: number;
      blocked: number;
      perServer: Record<string, number>;
      lastSeen: number | null;
    };
    const rows = new Map<string, Row>();
    const configuredByName = new Map<string, Row>();
    // Configured clients are synced, so the same client appears on every server.
    for (const s of d.poller.servers) {
      for (const c of s.clients?.clients ?? []) {
        if (configuredByName.has(c.name)) continue;
        const row: Row = { key: c.name, name: c.name, source: 'configured', ids: c.ids ?? [], tags: c.tags ?? [], count: 0, blocked: 0, perServer: {}, lastSeen: null };
        configuredByName.set(c.name, row);
        rows.set(`cfg:${c.name}`, row);
      }
    }
    const byId = new Map<string, Row>();
    for (const row of configuredByName.values()) for (const id of row.ids) byId.set(id, row);
    for (const s of d.poller.servers) {
      for (const a of s.clients?.auto_clients ?? []) {
        if (byId.has(a.ip) || rows.has(a.ip)) continue;
        const row: Row = { key: a.ip, name: a.name || undefined, source: a.source, ids: [a.ip], tags: [], count: 0, blocked: 0, perServer: {}, lastSeen: null };
        rows.set(a.ip, row);
        byId.set(a.ip, row);
      }
    }
    for (const a of activity) {
      let row = byId.get(a.key);
      if (!row) {
        row = { key: a.key, name: name(a.key), source: 'querylog', ids: [a.key], tags: [], count: 0, blocked: 0, perServer: {}, lastSeen: null };
        rows.set(a.key, row);
        byId.set(a.key, row);
      }
      row.count += a.count;
      row.blocked += a.blocked;
      row.perServer[a.server] = (row.perServer[a.server] ?? 0) + a.count;
      row.lastSeen = Math.max(row.lastSeen ?? 0, a.last);
    }
    return { clients: [...rows.values()].sort((a, b) => b.count - a.count || (a.name ?? a.key).localeCompare(b.name ?? b.key)) };
  });

  app.get<{ Querystring: { ids?: string; range?: string } }>('/api/clients/detail', async (req) => {
    const ids = (req.query.ids ?? '').split(',').filter(Boolean).slice(0, 20);
    const w = windowFor(rangeParam(req.query.range));
    const details = ids.map((id) => d.stats.clientDetail(id, w));
    if (!details.length) return null;
    // Several ids (IP + MAC + ClientID) can belong to one configured client; add them up.
    const merge = (lists: Array<Array<{ key: string; count: number; blocked?: number }>>, limit = 15) => {
      const m = new Map<string, { key: string; count: number; blocked: number }>();
      for (const l of lists) {
        for (const r of l) {
          const e = m.get(r.key) ?? { key: r.key, count: 0, blocked: 0 };
          e.count += r.count;
          e.blocked += r.blocked ?? 0;
          m.set(r.key, e);
        }
      }
      return [...m.values()].sort((a, b) => b.count - a.count).slice(0, limit);
    };
    const sumArrays = (arrs: number[][]) => arrs[0].map((_, i) => arrs.reduce((a, x) => a + x[i], 0));
    return {
      unit: details[0].unit,
      t: details[0].t,
      queries: sumArrays(details.map((x) => x.queries)),
      blocked: sumArrays(details.map((x) => x.blocked)),
      topDomains: merge(details.map((x) => x.topDomains)),
      topBlocked: merge(details.map((x) => x.topBlocked)),
      servers: merge(details.map((x) => x.servers)),
      qtypes: merge(details.map((x) => x.qtypes), 8),
      rawFrom: d.stats.coverage().rawFrom,
    };
  });

  app.get('/api/servers', async () => {
    const originId = d.poller.originId();
    const now = Date.now();
    return {
      servers: d.poller.servers.map((s) => {
        const interval = s.filtering?.interval ?? 0;
        const lists = (all: AgFilter[] | null) =>
          (all ?? []).map((f) => ({
            name: f.name,
            url: f.url,
            enabled: f.enabled,
            rules: f.rules_count,
            lastUpdated: f.last_updated ?? null,
            stale: f.enabled && isStale(f.last_updated, interval, now),
          }));
        return {
          ...serverSummary(s, originId, now, d.poller.latestRelease),
          configAt: s.configAt ?? null,
          dnsInfo: s.dnsInfo ?? null,
          filtering: s.filtering
            ? {
                enabled: s.filtering.enabled,
                interval,
                filters: lists(s.filtering.filters),
                allowlists: lists(s.filtering.whitelist_filters),
                userRules: (s.filtering.user_rules ?? []).filter((r) => r.trim() && !r.startsWith('!') && !r.startsWith('#')).length,
              }
            : null,
          features: { safebrowsing: s.safebrowsing ?? null, parental: s.parental ?? null, safesearch: s.safesearch ?? null },
          counts: {
            clients: s.clients ? (s.clients.clients?.length ?? 0) : null,
            autoClients: s.clients ? (s.clients.auto_clients?.length ?? 0) : null,
            rewrites: s.rewrites?.length ?? null,
            blockedServices: s.blockedServices ? (s.blockedServices.ids?.length ?? 0) : null,
          },
        };
      }),
      drift: d.overview.drift,
      sync: d.getOverview().sync,
      rollout: d.rollout?.state ?? null,
    };
  });

  app.get<{ Querystring: { name?: string } }>('/api/check-host', async (req, reply) => {
    const name = (req.query.name ?? '').trim().toLowerCase();
    if (!DOMAIN_RE.test(name)) return reply.code(400).send({ error: 'Invalid domain' });
    const origin = d.poller.server(d.poller.originId())!;
    const rules = origin.filtering?.user_rules ?? [];
    const results = await Promise.all(
      d.poller.servers.map(async (s) => {
        try {
          const r = await s.client.checkHost(name);
          const lists = filterListNames(s.filtering);
          return {
            server: s.cfg.id,
            reason: r.reason,
            service: r.service_name ?? null,
            rules: (r.rules ?? []).map((x) => ({ text: x.text, listName: lists.get(x.filter_list_id) ?? null })),
          };
        } catch (err) {
          return { server: s.cfg.id, error: errorMessage(err) };
        }
      }),
    );
    return {
      name,
      results,
      userRule: rules.includes(blockRule(name)) ? 'block' : rules.some((r) => allowRules(name).includes(r)) ? 'allow' : null,
    };
  });

  // ---- Settings: filter lists ---------------------------------------------

  app.get('/api/settings/filters', async () => {
    const status = await d.poller.server(d.poller.originId())!.client.filteringStatus();
    const items = (all: AgFilter[] | null) =>
      (all ?? []).map((f) => ({
        name: f.name,
        url: f.url,
        enabled: f.enabled,
        rulesCount: f.rules_count,
        lastUpdated: f.last_updated ?? null,
      }));
    return { blocklists: items(status.filters), allowlists: items(status.whitelist_filters) };
  });

  app.post<{ Body: { name?: unknown; url?: unknown; whitelist?: unknown } }>('/api/settings/filters', async (req, reply) => {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    const url = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
    if (!name) return reply.code(400).send({ error: 'Name is required' });
    if (!isFilterUrl(url)) return reply.code(400).send({ error: 'URL must be an http(s) URL or an absolute file path' });
    const body = { name, url, whitelist: req.body.whitelist === true };
    return settingsWrite(reply, (s) => s.client.addFilterUrl(body));
  });

  app.patch<{ Body: { url?: unknown; whitelist?: unknown; data?: { name?: unknown; url?: unknown; enabled?: unknown } } }>(
    '/api/settings/filters',
    async (req, reply) => {
      const url = typeof req.body?.url === 'string' ? req.body.url : '';
      const data = req.body?.data;
      const name = typeof data?.name === 'string' ? data.name.trim() : '';
      const newUrl = typeof data?.url === 'string' ? data.url.trim() : '';
      if (!url) return reply.code(400).send({ error: 'URL is required' });
      if (!name) return reply.code(400).send({ error: 'Name is required' });
      if (!isFilterUrl(newUrl)) return reply.code(400).send({ error: 'URL must be an http(s) URL or an absolute file path' });
      if (typeof data?.enabled !== 'boolean') return reply.code(400).send({ error: 'enabled must be true or false' });
      const body = { url, whitelist: req.body.whitelist === true, data: { name, url: newUrl, enabled: data.enabled } };
      return settingsWrite(reply, (s) => s.client.setFilterUrl(body));
    },
  );

  app.delete<{ Body: { url?: unknown; whitelist?: unknown } }>('/api/settings/filters', async (req, reply) => {
    const url = typeof req.body?.url === 'string' ? req.body.url : '';
    if (!url) return reply.code(400).send({ error: 'URL is required' });
    const body = { url, whitelist: req.body.whitelist === true };
    return settingsWrite(reply, (s) => s.client.removeFilterUrl(body));
  });

  // ---- Settings: custom filtering rules -------------------------------------

  app.get('/api/settings/rules', async (_req, reply) => {
    try {
      const status = await d.poller.server(d.poller.originId())!.client.filteringStatus();
      return { rules: status.user_rules ?? [] };
    } catch (err) {
      return reply.code(502).send({ error: errorMessage(err) });
    }
  });

  // 50,000 long rules can exceed Fastify's default 1 MiB body limit; the line count is checked separately.
  app.put('/api/settings/rules', { bodyLimit: 16 * 1024 * 1024 }, async (req, reply) => {
    const parsed = parseUserRules(req.body);
    if ('error' in parsed) return reply.code(400).send({ error: parsed.error });
    return settingsWrite(reply, (s) => s.client.setUserRules(parsed.rules));
  });

  // ---- Settings: blocked services ------------------------------------------

  app.get('/api/settings/blocked-services', async (_req, reply) => {
    const origin = d.poller.server(d.poller.originId())!;
    try {
      const [all, selected] = await Promise.all([origin.client.blockedServicesAll(), origin.client.blockedServices()]);
      return {
        services: serviceCatalogue(all),
        groups: (all.groups ?? []).map((g) => g.id),
        ids: selected.ids,
        schedule: selected.schedule ?? null,
      };
    } catch (err) {
      return reply.code(502).send({ error: errorMessage(err) });
    }
  });

  app.put<{ Body: { ids?: unknown; schedule?: unknown } }>('/api/settings/blocked-services', async (req, reply) => {
    const ids = parseIds(req.body?.ids);
    if ('error' in ids) return reply.code(400).send({ error: ids.error });
    const schedule = parseSchedule(req.body?.schedule);
    if ('error' in schedule) return reply.code(400).send({ error: schedule.error });

    // Only ids from the origin's catalogue may be written.
    const origin = d.poller.server(d.poller.originId())!;
    let known: Set<string>;
    try {
      known = new Set(serviceCatalogue(await origin.client.blockedServicesAll()).map((s) => s.id));
    } catch (err) {
      return reply.code(502).send({ error: errorMessage(err) });
    }
    const unknown = ids.ids.filter((id) => !known.has(id));
    if (unknown.length) return reply.code(400).send({ error: `Unknown service ids: ${unknown.join(', ')}` });

    return settingsWrite(reply, (s) => s.client.updateBlockedServices(ids.ids, schedule.schedule));
  });

  // ---- Settings: access lists ----------------------------------------------

  app.get('/api/settings/access', async (_req, reply) => {
    try {
      return accessLists(await d.poller.server(d.poller.originId())!.client.accessList());
    } catch (err) {
      return reply.code(502).send({ error: errorMessage(err) });
    }
  });

  app.put('/api/settings/access', async (req, reply) => {
    const parsed = parseAccessBody(req.body);
    if (!parsed.ok) return reply.code(400).send({ error: parsed.error });
    return settingsWrite(reply, (s) => s.client.setAccessList(parsed.lists));
  });

  // ---- Settings: DNS rewrites ----------------------------------------------

  app.get('/api/settings/rewrites', async (_req, reply) => {
    const origin = d.poller.server(d.poller.originId())!;
    try {
      const list = (await origin.client.rewrites()) ?? [];
      return list.map((r) => ({ domain: r.domain, answer: r.answer }));
    } catch (err) {
      return reply.code(502).send({ error: errorMessage(err) });
    }
  });

  app.post('/api/settings/rewrites', async (req, reply) => {
    const entry = parseRewrite(req.body);
    if (!entry) return reply.code(400).send({ error: 'Invalid domain or answer' });
    return settingsWrite(reply, (s) => s.client.addRewrite(entry));
  });

  app.put('/api/settings/rewrites', async (req, reply) => {
    const body = (req.body ?? {}) as { target?: unknown; update?: unknown };
    const target = parseRewrite(body.target);
    const update = parseRewrite(body.update);
    if (!target || !update) return reply.code(400).send({ error: 'Invalid domain or answer' });
    return settingsWrite(reply, (s) => s.client.updateRewrite(target, update));
  });

  app.delete('/api/settings/rewrites', async (req, reply) => {
    const entry = parseRewrite(req.body);
    if (!entry) return reply.code(400).send({ error: 'Invalid domain or answer' });
    return settingsWrite(reply, (s) => s.client.deleteRewrite(entry));
  });

  // ---- Settings: general ---------------------------------------------------

  app.get('/api/settings/general', async (_req, reply) => {
    try {
      return await readGeneral(d.poller.server(d.poller.originId())!.client);
    } catch (err) {
      return reply.code(502).send({ error: errorMessage(err) });
    }
  });

  app.put('/api/settings/general', async (req, reply) => {
    const parsed = parseGeneralPatch(req.body);
    if ('error' in parsed) return reply.code(400).send({ error: parsed.error });
    return settingsWrite(reply, (s) => applyGeneral(s.client, parsed.patch));
  });

  // ---- Settings: persistent clients ----------------------------------------

  app.get('/api/settings/clients', async (_req, reply) => {
    try {
      return clientsSettings(await d.poller.server(d.poller.originId())!.client.clients());
    } catch (err) {
      return reply.code(502).send({ error: errorMessage(err) });
    }
  });

  /** Validates a client body against the origin's supported tags and existing names (except `currentName`). */
  async function validClient(reply: FastifyReply, body: unknown, currentName?: string) {
    let current;
    try {
      current = clientsSettings(await d.poller.server(d.poller.originId())!.client.clients());
    } catch (err) {
      reply.code(502).send({ error: errorMessage(err) });
      return null;
    }
    const takenNames = current.clients.map((c) => c.name).filter((n) => n !== currentName);
    const parsed = parseClient(body, { supportedTags: current.supportedTags, takenNames });
    if ('error' in parsed) {
      reply.code(400).send({ error: parsed.error });
      return null;
    }
    return parsed.client;
  }

  app.post('/api/settings/clients', async (req, reply) => {
    const client = await validClient(reply, req.body);
    if (!client) return reply;
    return settingsWrite(reply, (s) => s.client.addClient(client));
  });

  app.put<{ Params: { name: string } }>('/api/settings/clients/:name', async (req, reply) => {
    const name = req.params.name;
    const data = await validClient(reply, req.body, name);
    if (!data) return reply;
    return settingsWrite(reply, (s) => s.client.updateClient({ name, data }));
  });

  app.delete<{ Params: { name: string } }>('/api/settings/clients/:name', async (req, reply) => {
    const name = req.params.name;
    if (!name) return reply.code(400).send({ error: 'Name is required' });
    return settingsWrite(reply, (s) => s.client.deleteClient(name));
  });

  // ---- Actions -------------------------------------------------------------

  app.post<{ Body: { enabled?: boolean; durationMs?: number } }>('/api/actions/protection', async (req, reply) => {
    const enabled = req.body?.enabled === true;
    const durationMs = Number(req.body?.durationMs) || undefined;
    if (durationMs !== undefined && (durationMs < 1000 || durationMs > 24 * 3600_000)) {
      return reply.code(400).send({ error: 'Invalid duration' });
    }
    const results = await settleWrites(d.poller.servers, (s) => s.client.setProtection(enabled, durationMs));
    return finish(reply, { results });
  });

  app.post('/api/actions/cache-clear', async (_req, reply) =>
    finish(reply, { results: await settleWrites(d.poller.servers, (s) => s.client.clearCache()) }),
  );

  app.post('/api/actions/filters-refresh', async (_req, reply) =>
    finish(reply, { results: await settleWrites(d.poller.servers, (s) => s.client.refreshFilters()) }),
  );

  app.post('/api/actions/sync', async (_req, reply) => {
    try {
      await d.poller.triggerSync();
      return finish(reply, { ok: true });
    } catch (err) {
      return reply.code(502).send({ error: errorMessage(err) });
    }
  });

  app.post<{ Body: { server?: unknown; force?: unknown } }>('/api/actions/update', async (req, reply) => {
    if (d.rollout?.running) return reply.code(409).send({ error: 'A rollout is running' });
    const started = currentUpdater().start(req.body?.server, req.body?.force === true);
    if (!started.ok) return reply.code(started.status).send({ error: started.error });
    // The progress is part of the overview; push it right away.
    await d.refresh().catch(() => undefined);
    return reply.code(202).send({ ok: true });
  });

  app.post('/api/actions/update-all', async (_req, reply) => {
    if (!d.rollout) return reply.code(409).send({ error: 'Rollouts are not available' });
    const started = d.rollout.start();
    if (!started.ok) return reply.code(started.status).send({ error: started.error });
    return reply.code(202).send({ ok: true });
  });

  app.post('/api/actions/update-check', async (_req, reply) => {
    const results = await currentUpdater().check();
    return finish(reply, { results });
  });

  app.post<{ Body: { domain?: string; action?: string } }>('/api/actions/rule', async (req, reply) => {
    const domain = (req.body?.domain ?? '').trim().toLowerCase().replace(/\.$/, '');
    const action = req.body?.action;
    if (!DOMAIN_RE.test(domain) || !['block', 'allow', 'remove'].includes(action ?? '')) {
      return reply.code(400).send({ error: 'Invalid domain or action' });
    }
    const apply = async (s: ServerState) => {
      const current = (await s.client.filteringStatus()).user_rules ?? [];
      const managed = new Set([blockRule(domain), ...allowRules(domain)]);
      const rules = current.filter((r) => !managed.has(r.trim()));
      if (action === 'block') rules.push(blockRule(domain));
      if (action === 'allow') rules.push(allowRules(domain)[0]);
      await s.client.setUserRules(rules);
    };

    // With AdGuard Home Sync, write to the origin only and let sync distribute the change.
    return finish(reply, await applySettingsWrite(d.poller, apply));
  });

  // ---- Settings ------------------------------------------------------------

  registerDnsSettings(app, () => d.poller, settingsWrite);
}

/** Filter list sources AdGuard accepts: an http(s) URL or an absolute file path on the server. */
function isFilterUrl(url: string) {
  if (url.startsWith('/')) return !url.startsWith('//');
  try {
    const u = new URL(url);
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.hostname !== '';
  } catch {
    return false;
  }
}

function blockRule(domain: string) {
  return `||${domain}^`;
}

function allowRules(domain: string) {
  return [`@@||${domain}^$important`, `@@||${domain}^`];
}
