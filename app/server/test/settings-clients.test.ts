import assert from 'node:assert/strict';
import { type IncomingMessage, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import Fastify, { type FastifyInstance } from 'fastify';
import { AdGuardClient } from '../src/adguard/client.ts';
import type { Poller, ServerState } from '../src/poller.ts';
import { registerApi } from '../src/routes/api.ts';

// Public interface this ticket (#31) asks for (AdGuard Home v0.107.x client shape):
//
//   GET    /api/settings/clients
//     -> 200 { clients: Client[], autoClients: AutoClient[], supportedTags: string[] }, read from the origin only
//        (AdGuard `GET /control/clients`: clients / auto_clients / supported_tags).
//        Client keeps AdGuard's field names and carries every editable field:
//          name, ids, tags, use_global_settings, filtering_enabled, safebrowsing_enabled, parental_enabled,
//          safe_search, use_global_blocked_services, blocked_services, blocked_services_schedule, upstreams,
//          upstreams_cache_enabled, upstreams_cache_size, ignore_querylog, ignore_statistics
//        AutoClient = { ip, name, source }.
//   POST   /api/settings/clients            body = Client
//     -> AdGuard `POST /control/clients/add` with the client data.
//        400 { error } and no write when: name empty/blank or already used by a persistent client on the origin,
//        ids empty / not a list, any id not an IP, CIDR, MAC or ClientID ([a-z0-9-], 1..64 chars),
//        any tag not in the origin's supported_tags.
//   PUT    /api/settings/clients/:name      body = Client (the full new data; data.name may differ -> rename)
//     -> AdGuard `POST /control/clients/update` { name: <:name, URL-decoded>, data: <body> }
//   DELETE /api/settings/clients/:name
//     -> AdGuard `POST /control/clients/delete` { name: <:name, URL-decoded> }
//   All writes go through the #25 settings write helper (settingsWrite in api.ts): with Sync the origin only,
//   then a sync; without Sync every server. 200 { results, synced, syncError }; AdGuard 4xx on the origin
//   -> 400 { error } carrying AdGuard's message.
// Only the AdGuard HTTP boundary is faked (local HTTP servers); the real AdGuardClient is used.

interface Call {
  method: string;
  path: string;
  body?: unknown;
}

type AgClientData = Record<string, unknown> & { name: string; ids: string[] };

interface ClientsState {
  clients: AgClientData[];
  auto_clients: Array<{ ip: string; name: string; source: string; whois_info?: Record<string, string> }>;
  supported_tags: string[];
}

interface FakeAdGuard {
  id: string;
  name: string;
  calls: Call[];
  state: ClientsState;
  /** When set, every write answers with this status and text. */
  rejectWrites?: { status: number; text: string };
  url?: string;
  close?: () => Promise<void>;
}

const TAGS = ['device_pc', 'device_phone', 'device_laptop', 'user_child', 'user_admin', 'os_linux'];

const SCHEDULE = { time_zone: 'Europe/Berlin', mon: { start: 0, end: 7 * 3_600_000 } };

const SAFE_SEARCH = {
  enabled: true,
  bing: true,
  duckduckgo: true,
  ecosia: true,
  google: true,
  pixabay: false,
  yandex: true,
  youtube: false,
};

/** A persistent client in AdGuard v0.107.x shape, every editable field set to a non-default value. */
function officePc(): AgClientData {
  return {
    name: 'Office PC',
    ids: ['192.0.2.10', '00:1a:2b:3c:4d:5e'],
    tags: ['device_pc', 'os_linux'],
    use_global_settings: false,
    filtering_enabled: true,
    parental_enabled: true,
    safebrowsing_enabled: false,
    safe_search: { ...SAFE_SEARCH },
    use_global_blocked_services: false,
    blocked_services: ['tiktok', 'steam'],
    blocked_services_schedule: structuredClone(SCHEDULE),
    upstreams: ['https://dns.example.com/dns-query', '192.0.2.53'],
    upstreams_cache_enabled: true,
    upstreams_cache_size: 4096,
    ignore_querylog: true,
    ignore_statistics: false,
  };
}

function kidsTablet(): AgClientData {
  return {
    name: 'Kids Tablet',
    ids: ['198.51.100.0/28', 'kids-tablet'],
    tags: ['user_child'],
    use_global_settings: true,
    filtering_enabled: true,
    parental_enabled: false,
    safebrowsing_enabled: true,
    safe_search: { ...SAFE_SEARCH, enabled: false },
    use_global_blocked_services: true,
    blocked_services: [],
    blocked_services_schedule: { time_zone: 'Local' },
    upstreams: [],
    upstreams_cache_enabled: false,
    upstreams_cache_size: 0,
    ignore_querylog: false,
    ignore_statistics: true,
  };
}

const EDITABLE = Object.keys(officePc());

function initialState(): ClientsState {
  return {
    clients: [officePc(), kidsTablet()],
    auto_clients: [
      { ip: '192.0.2.50', name: 'laptop.example.com', source: 'rDNS', whois_info: {} },
      { ip: '2001:db8::7', name: '', source: 'ARP', whois_info: {} },
    ],
    supported_tags: [...TAGS],
  };
}

function sendJson(res: ServerResponse, body: unknown, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : undefined;
}

async function startAdGuard(ag: FakeAdGuard): Promise<FakeAdGuard> {
  const srv = createServer(async (req, res) => {
    const body = await readBody(req);
    const path = req.url ?? '/';
    ag.calls.push({ method: req.method ?? 'GET', path, ...(body !== undefined ? { body } : {}) });
    if (req.method === 'GET' && path === '/control/clients') return sendJson(res, ag.state);
    if (req.method === 'POST' && path.startsWith('/control/clients/')) {
      if (ag.rejectWrites) {
        return res.writeHead(ag.rejectWrites.status, { 'Content-Type': 'text/plain' }).end(ag.rejectWrites.text);
      }
      const b = body as Record<string, unknown>;
      if (path === '/control/clients/add') ag.state.clients.push(b as AgClientData);
      else if (path === '/control/clients/update') {
        const idx = ag.state.clients.findIndex((c) => c.name === b.name);
        if (idx < 0) return res.writeHead(400, { 'Content-Type': 'text/plain' }).end('client not found\n');
        ag.state.clients[idx] = b.data as AgClientData;
      } else if (path === '/control/clients/delete') {
        const idx = ag.state.clients.findIndex((c) => c.name === b.name);
        if (idx < 0) return res.writeHead(400, { 'Content-Type': 'text/plain' }).end('client not found\n');
        ag.state.clients.splice(idx, 1);
      } else return res.writeHead(404, { 'Content-Type': 'text/plain' }).end('404 page not found\n');
      return res.writeHead(200, { 'Content-Type': 'text/plain' }).end('OK\n');
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('404 page not found\n');
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  ag.url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  ag.close = () => new Promise<void>((resolve) => srv.close(() => resolve()));
  return ag;
}

function adguard(id: string, name: string, state: ClientsState = initialState()): FakeAdGuard {
  return { id, name, calls: [], state };
}

function fakePoller(ags: FakeAdGuard[], originId: string, sync: boolean) {
  const log: string[] = [];
  const servers: ServerState[] = ags.map((ag) => {
    const cfg = { id: ag.id, name: ag.name, url: ag.url!, color: '#fff' };
    // Deliberately stale cached clients: routes must read fresh from the origin's AdGuard.
    return { cfg, client: new AdGuardClient(cfg), online: true, dnsSamples: [], clients: { clients: [], auto_clients: [], supported_tags: [] } };
  });
  const poller = {
    servers,
    sync: { configured: sync, reachable: sync },
    server: (id: string) => servers.find((s) => s.cfg.id === id),
    originId: () => originId,
    async triggerSync() {
      log.push('sync');
      if (!sync) throw new Error('AdGuard Home Sync is not configured');
    },
  };
  return { poller: poller as unknown as Poller, log };
}

async function apiApp(poller: Poller): Promise<FastifyInstance> {
  const app = Fastify();
  await registerApi(app, {
    poller,
    overview: {} as never,
    stats: {} as never,
    getOverview: () => ({}) as never,
    refresh: async () => undefined,
    subscribe: () => () => undefined,
  });
  await app.ready();
  return app;
}

async function withSetup(
  ags: FakeAdGuard[],
  opts: { originId: string; sync: boolean },
  run: (app: FastifyInstance, log: string[]) => Promise<void>,
) {
  for (const ag of ags) await startAdGuard(ag);
  const { poller, log } = fakePoller(ags, opts.originId, opts.sync);
  const app = await apiApp(poller);
  try {
    await run(app, log);
  } finally {
    await app.close();
    for (const ag of ags) await ag.close!();
  }
}

const writes = (ag: FakeAdGuard) => ag.calls.filter((c) => c.method !== 'GET');

const OK_SYNCED = (id: string, name: string) => ({ results: [{ server: id, name, ok: true }], synced: true, syncError: null });

function assertError400(res: { statusCode: number; json: () => unknown }, label = '') {
  assert.equal(res.statusCode, 400, label);
  const body = res.json() as { error?: unknown };
  assert.equal(typeof body.error, 'string', label);
  assert.notEqual(body.error, '', label);
}

/** A new, valid client (all editable fields). */
function newClient(): AgClientData {
  return {
    name: 'Kids Laptop',
    ids: ['192.0.2.50', '198.51.100.0/24', '2001:db8::1', 'aa:bb:cc:dd:ee:01', 'kids-laptop'],
    tags: ['device_laptop', 'user_child'],
    use_global_settings: false,
    filtering_enabled: true,
    parental_enabled: true,
    safebrowsing_enabled: true,
    safe_search: { ...SAFE_SEARCH },
    use_global_blocked_services: false,
    blocked_services: ['youtube'],
    blocked_services_schedule: { time_zone: 'UTC', sat: { start: 3_600_000, end: 2 * 3_600_000 } },
    upstreams: ['tls://dns.example.com'],
    upstreams_cache_enabled: true,
    upstreams_cache_size: 1024,
    ignore_querylog: false,
    ignore_statistics: false,
  };
}

// ---------------------------------------------------------------- AC-1

test('AC-1: GET returns the origin\'s persistent clients with every editable field, the runtime clients and the supported tags', async () => {
  // The origin is not the first server, and the other server has different data, so a read from the wrong one shows.
  const other = adguard('dns1', 'DNS1', {
    clients: [{ ...officePc(), name: 'Not the origin', ids: ['203.0.113.9'] }],
    auto_clients: [{ ip: '203.0.113.99', name: 'other.example.com', source: 'rDNS' }],
    supported_tags: ['device_other'],
  });
  const origin = adguard('dns2', 'DNS2');
  await withSetup([other, origin], { originId: 'dns2', sync: true }, async (app) => {
    const res = await app.inject({ method: 'GET', url: '/api/settings/clients' });
    assert.equal(res.statusCode, 200);
    const body = res.json() as {
      clients: Array<Record<string, unknown>>;
      autoClients: Array<Record<string, unknown>>;
      supportedTags: string[];
    };

    assert.ok(Array.isArray(body.clients), 'clients must be an array');
    assert.deepEqual(body.clients.map((c) => c.name), ['Office PC', 'Kids Tablet']);
    for (const expected of [officePc(), kidsTablet()]) {
      const got = body.clients.find((c) => c.name === expected.name)!;
      for (const field of EDITABLE) assert.deepEqual(got[field], expected[field], `${expected.name}.${field}`);
    }

    assert.ok(Array.isArray(body.autoClients), 'autoClients must be an array');
    assert.deepEqual(
      body.autoClients.map((a) => ({ ip: a.ip, name: a.name, source: a.source })),
      [
        { ip: '192.0.2.50', name: 'laptop.example.com', source: 'rDNS' },
        { ip: '2001:db8::7', name: '', source: 'ARP' },
      ],
    );
    assert.deepEqual(body.supportedTags, TAGS);

    // Read from the origin only, never a write.
    assert.equal(other.calls.length, 0);
    assert.ok(origin.calls.some((c) => c.method === 'GET' && c.path === '/control/clients'));
    assert.deepEqual(writes(origin), []);
  });
});

test('AC-1: GET with no persistent and no runtime clients (AdGuard null lists) returns empty lists', async () => {
  const origin = adguard('dns1', 'DNS1', { clients: null as never, auto_clients: null as never, supported_tags: ['device_nas'] });
  await withSetup([origin], { originId: 'dns1', sync: false }, async (app) => {
    const res = await app.inject({ method: 'GET', url: '/api/settings/clients' });
    assert.equal(res.statusCode, 200);
    const body = res.json() as Record<string, unknown>;
    assert.deepEqual(body.clients, []);
    assert.deepEqual(body.autoClients, []);
    assert.deepEqual(body.supportedTags, ['device_nas']);
  });
});

// ---------------------------------------------------------------- AC-2

test('AC-2: POST with a valid client calls clients/add on the origin with the client data, then syncs', async () => {
  const dns1 = adguard('dns1', 'DNS1');
  const dns2 = adguard('dns2', 'DNS2');
  const client = newClient();
  await withSetup([dns1, dns2], { originId: 'dns2', sync: true }, async (app, log) => {
    const res = await app.inject({ method: 'POST', url: '/api/settings/clients', payload: client });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), OK_SYNCED('dns2', 'DNS2'));

    const w = writes(dns2);
    assert.equal(w.length, 1);
    assert.equal(w[0].method, 'POST');
    assert.equal(w[0].path, '/control/clients/add');
    const sent = w[0].body as Record<string, unknown>;
    for (const field of EDITABLE) assert.deepEqual(sent[field], client[field], `clients/add body.${field}`);

    assert.deepEqual(writes(dns1), []);
    assert.deepEqual(log, ['sync']);
  });
});

test('AC-2: POST without Sync calls clients/add on every server', async () => {
  const dns1 = adguard('dns1', 'DNS1');
  const dns2 = adguard('dns2', 'DNS2');
  const client = { ...newClient(), name: 'NAS', ids: ['192.0.2.77'], tags: [] };
  await withSetup([dns1, dns2], { originId: 'dns1', sync: false }, async (app, log) => {
    const res = await app.inject({ method: 'POST', url: '/api/settings/clients', payload: client });
    assert.equal(res.statusCode, 200);
    for (const ag of [dns1, dns2]) {
      const w = writes(ag);
      assert.equal(w.length, 1, ag.id);
      assert.equal(w[0].path, '/control/clients/add', ag.id);
      const sent = w[0].body as Record<string, unknown>;
      assert.equal(sent.name, 'NAS');
      assert.deepEqual(sent.ids, ['192.0.2.77']);
    }
    assert.deepEqual(log, []);
  });
});

const INVALID_CLIENTS: Array<[string, (c: AgClientData) => unknown]> = [
  ['an empty name', (c) => ({ ...c, name: '' })],
  ['a blank name', (c) => ({ ...c, name: '   ' })],
  ['a missing name', (c) => ({ ...c, name: undefined })],
  ['a name already used by a persistent client', (c) => ({ ...c, name: 'Office PC' })],
  ['no ids', (c) => ({ ...c, ids: [] })],
  ['ids that are not a list', (c) => ({ ...c, ids: '192.0.2.50' })],
  ['an id that is not a string', (c) => ({ ...c, ids: ['192.0.2.50', 42] })],
  ['an invalid IPv4 address', (c) => ({ ...c, ids: ['192.0.2.300'] })],
  ['an invalid CIDR prefix', (c) => ({ ...c, ids: ['198.51.100.0/33'] })],
  ['an invalid MAC address', (c) => ({ ...c, ids: ['zz:zz:zz:zz:zz:zz'] })],
  ['an id with spaces and punctuation', (c) => ({ ...c, ids: ['192.0.2.50', 'not a valid id!'] })],
  ['an upper-case ClientID', (c) => ({ ...c, ids: ['Kids_Laptop'] })],
  ['a ClientID longer than 64 characters', (c) => ({ ...c, ids: ['a'.repeat(65)] })],
  ['a tag that is not supported', (c) => ({ ...c, tags: ['device_laptop', 'device_toaster'] })],
  ['tags that are not a list', (c) => ({ ...c, tags: 'device_laptop' })],
];

for (const [label, mutate] of INVALID_CLIENTS) {
  test(`AC-2: POST with ${label} answers 400 without any write`, async () => {
    const dns1 = adguard('dns1', 'DNS1');
    const dns2 = adguard('dns2', 'DNS2');
    await withSetup([dns1, dns2], { originId: 'dns1', sync: true }, async (app, log) => {
      const res = await app.inject({ method: 'POST', url: '/api/settings/clients', payload: mutate(newClient()) as object });
      assertError400(res, label);
      assert.deepEqual(writes(dns1), []);
      assert.deepEqual(writes(dns2), []);
      assert.deepEqual(log, []);
    });
  });
}

test('AC-2: the supported tags and existing names are taken from the origin, not hardcoded', async () => {
  // A tag that is not in the usual AdGuard list but supported by this origin is accepted, and a name that only
  // exists on the non-origin server is not a duplicate.
  const state = initialState();
  state.supported_tags = ['custom_tag'];
  const dns1 = adguard('dns1', 'DNS1', state);
  const dns2 = adguard('dns2', 'DNS2', { ...initialState(), clients: [{ ...officePc(), name: 'Only On DNS2' }] });
  await withSetup([dns1, dns2], { originId: 'dns1', sync: true }, async (app) => {
    const ok = await app.inject({
      method: 'POST',
      url: '/api/settings/clients',
      payload: { ...newClient(), name: 'Only On DNS2', tags: ['custom_tag'] },
    });
    assert.equal(ok.statusCode, 200);
    assert.equal(writes(dns1).length, 1);

    const bad = await app.inject({ method: 'POST', url: '/api/settings/clients', payload: { ...newClient(), name: 'Other', tags: ['device_laptop'] } });
    assertError400(bad, 'device_laptop is not supported by this origin');
    assert.equal(writes(dns1).length, 1);
  });
});

test('AC-2: an AdGuard 4xx from the origin on add is answered with 400 and AdGuard\'s message', async () => {
  const dns1 = adguard('dns1', 'DNS1');
  dns1.rejectWrites = { status: 400, text: 'another client uses the same id' };
  await withSetup([dns1], { originId: 'dns1', sync: true }, async (app, log) => {
    const res = await app.inject({ method: 'POST', url: '/api/settings/clients', payload: newClient() });
    assertError400(res);
    assert.match((res.json() as { error: string }).error, /another client uses the same id/);
    assert.deepEqual(log, []);
  });
});

// ---------------------------------------------------------------- AC-3

test('AC-3: PUT calls clients/update with {name, data} carrying the full client data, then syncs', async () => {
  const dns1 = adguard('dns1', 'DNS1');
  const dns2 = adguard('dns2', 'DNS2');
  const data = { ...officePc(), ids: ['192.0.2.11'], tags: ['device_pc'], filtering_enabled: false, upstreams: [] };
  await withSetup([dns1, dns2], { originId: 'dns1', sync: true }, async (app, log) => {
    const res = await app.inject({ method: 'PUT', url: '/api/settings/clients/Office%20PC', payload: data });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), OK_SYNCED('dns1', 'DNS1'));

    const w = writes(dns1);
    assert.equal(w.length, 1);
    assert.equal(w[0].method, 'POST');
    assert.equal(w[0].path, '/control/clients/update');
    const sent = w[0].body as { name: unknown; data: Record<string, unknown> };
    assert.equal(sent.name, 'Office PC');
    for (const field of EDITABLE) assert.deepEqual(sent.data[field], data[field as keyof typeof data], `data.${field}`);

    assert.deepEqual(writes(dns2), []);
    assert.deepEqual(log, ['sync']);
  });
});

test('AC-3: PUT renames a client through data.name (old name in the URL, new name in data)', async () => {
  const dns1 = adguard('dns1', 'DNS1');
  const dns2 = adguard('dns2', 'DNS2');
  const data = { ...kidsTablet(), name: 'Kids Tablet (living room)' };
  await withSetup([dns1, dns2], { originId: 'dns2', sync: false }, async (app, log) => {
    const res = await app.inject({ method: 'PUT', url: `/api/settings/clients/${encodeURIComponent('Kids Tablet')}`, payload: data });
    assert.equal(res.statusCode, 200);
    for (const ag of [dns1, dns2]) {
      const w = writes(ag);
      assert.equal(w.length, 1, ag.id);
      assert.equal(w[0].path, '/control/clients/update', ag.id);
      const sent = w[0].body as { name: unknown; data: Record<string, unknown> };
      assert.equal(sent.name, 'Kids Tablet', ag.id);
      assert.equal(sent.data.name, 'Kids Tablet (living room)', ag.id);
      assert.deepEqual(sent.data.ids, kidsTablet().ids, ag.id);
      assert.deepEqual(ag.state.clients.map((c) => c.name), ['Office PC', 'Kids Tablet (living room)'], ag.id);
    }
    assert.deepEqual(log, []);
  });
});

test('AC-3: an AdGuard 4xx from the origin on update is answered with 400 and AdGuard\'s message', async () => {
  const dns1 = adguard('dns1', 'DNS1');
  dns1.rejectWrites = { status: 400, text: 'invalid upstream' };
  await withSetup([dns1], { originId: 'dns1', sync: false }, async (app) => {
    const res = await app.inject({ method: 'PUT', url: '/api/settings/clients/Office%20PC', payload: officePc() });
    assertError400(res);
    assert.match((res.json() as { error: string }).error, /invalid upstream/);
  });
});

// ---------------------------------------------------------------- AC-4

test('AC-4: DELETE calls clients/delete with {name} on the origin, then syncs', async () => {
  const dns1 = adguard('dns1', 'DNS1');
  const dns2 = adguard('dns2', 'DNS2');
  await withSetup([dns1, dns2], { originId: 'dns2', sync: true }, async (app, log) => {
    const res = await app.inject({ method: 'DELETE', url: '/api/settings/clients/Kids%20Tablet' });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), OK_SYNCED('dns2', 'DNS2'));
    assert.deepEqual(writes(dns2), [{ method: 'POST', path: '/control/clients/delete', body: { name: 'Kids Tablet' } }]);
    assert.deepEqual(dns2.state.clients.map((c) => c.name), ['Office PC']);
    assert.deepEqual(writes(dns1), []);
    assert.deepEqual(log, ['sync']);
  });
});

test('AC-4: DELETE without Sync calls clients/delete on every server', async () => {
  const dns1 = adguard('dns1', 'DNS1');
  const dns2 = adguard('dns2', 'DNS2');
  await withSetup([dns1, dns2], { originId: 'dns1', sync: false }, async (app, log) => {
    const res = await app.inject({ method: 'DELETE', url: '/api/settings/clients/Office%20PC' });
    assert.equal(res.statusCode, 200);
    const expected = [{ method: 'POST', path: '/control/clients/delete', body: { name: 'Office PC' } }];
    assert.deepEqual(writes(dns1), expected);
    assert.deepEqual(writes(dns2), expected);
    assert.deepEqual(log, []);
  });
});

test('AC-4: an AdGuard 4xx from the origin on delete is answered with 400 and AdGuard\'s message', async () => {
  const dns1 = adguard('dns1', 'DNS1');
  dns1.rejectWrites = { status: 400, text: 'client is in use' };
  await withSetup([dns1], { originId: 'dns1', sync: false }, async (app) => {
    const res = await app.inject({ method: 'DELETE', url: '/api/settings/clients/Office%20PC' });
    assertError400(res);
    assert.match((res.json() as { error: string }).error, /client is in use/);
  });
});
