import assert from 'node:assert/strict';
import { type IncomingMessage, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import Fastify, { type FastifyInstance } from 'fastify';
import { AdGuardClient } from '../src/adguard/client.ts';
import type { Poller, ServerState } from '../src/poller.ts';
import { registerApi } from '../src/routes/api.ts';

// Ticket #26: general settings (protection features, log and stats retention).
//
// Routes under test (registered by registerApi):
//   GET /api/settings/general  -> reads from the origin only:
//     { safebrowsing, parental, safesearch: { enabled, bing, duckduckgo, ecosia, google, pixabay, yandex, youtube },
//       filtering: { enabled, interval }, querylog: { enabled, interval, anonymize_client_ip, ignored },
//       stats: { enabled, interval, ignored } }
//   PUT /api/settings/general  -> partial body, written through the #25 helper (with Sync: origin only, then sync;
//     without Sync: every server). Object sections are merged into the target server's current config.
//
// AdGuardClient methods the route uses (existing ones are reused):
//   reads:  safebrowsing() -> { enabled }            (existing, GET /control/safebrowsing/status)
//           parental()     -> { enabled }            (existing, GET /control/parental/status)
//           safesearch()   -> { enabled, <engine>... } (existing, GET /control/safesearch/status)
//           filteringStatus() -> { enabled, interval, ... } (existing, GET /control/filtering/status)
//           querylogConfig() -> { enabled, interval, anonymize_client_ip, ignored }  (new, GET /control/querylog/config)
//           statsConfig()    -> { enabled, interval, ignored }                       (new, GET /control/stats/config)
//   writes: setSafebrowsing(enabled: boolean)   (new, POST /control/safebrowsing/enable|disable)
//           setParental(enabled: boolean)       (new, POST /control/parental/enable|disable)
//           setSafesearch(settings)             (new, PUT  /control/safesearch/settings, full object)
//           setFilteringConfig({ enabled, interval }) (new, POST /control/filtering/config)
//           setQuerylogConfig(config)           (new, PUT  /control/querylog/config/update, full object)
//           setStatsConfig(config)              (new, PUT  /control/stats/config/update, full object)

const HOUR = 3600_000;
const DAY = 24 * HOUR;

// ---------------------------------------------------------------- fakes (no network)

interface SafeSearch {
  enabled: boolean;
  bing: boolean;
  duckduckgo: boolean;
  ecosia: boolean;
  google: boolean;
  pixabay: boolean;
  yandex: boolean;
  youtube: boolean;
}
interface QuerylogConfig {
  enabled: boolean;
  interval: number;
  anonymize_client_ip: boolean;
  ignored: string[];
}
interface StatsConfig {
  enabled: boolean;
  interval: number;
  ignored: string[];
}

interface FakeServer {
  id: string;
  name: string;
  safebrowsing: boolean;
  parental: boolean;
  safesearch: SafeSearch;
  filtering: { enabled: boolean; interval: number };
  querylog: QuerylogConfig;
  stats: StatsConfig;
}

interface Call {
  server: string;
  method: string;
  arg?: unknown;
}

const clone = <T>(v: T): T => structuredClone(v);

function fakeClient(srv: FakeServer, calls: Call[]) {
  const read = (method: string) => calls.push({ server: srv.id, method });
  const write = (method: string, arg: unknown) => calls.push({ server: srv.id, method, arg: clone(arg) });
  const client = {
    async safebrowsing() {
      read('safebrowsing');
      return { enabled: srv.safebrowsing };
    },
    async parental() {
      read('parental');
      return { enabled: srv.parental };
    },
    async safesearch() {
      read('safesearch');
      return clone(srv.safesearch);
    },
    async filteringStatus() {
      read('filteringStatus');
      return {
        enabled: srv.filtering.enabled,
        interval: srv.filtering.interval,
        filters: [{ id: 1, name: 'List', url: 'https://x.invalid', enabled: true, rules_count: 1 }],
        whitelist_filters: [],
        user_rules: ['||x.example^'],
      };
    },
    async querylogConfig() {
      read('querylogConfig');
      return clone(srv.querylog);
    },
    async statsConfig() {
      read('statsConfig');
      return clone(srv.stats);
    },
    async setSafebrowsing(enabled: boolean) {
      write('setSafebrowsing', enabled);
      srv.safebrowsing = enabled;
      return 'OK';
    },
    async setParental(enabled: boolean) {
      write('setParental', enabled);
      srv.parental = enabled;
      return 'OK';
    },
    async setSafesearch(s: SafeSearch) {
      write('setSafesearch', s);
      srv.safesearch = clone(s);
      return 'OK';
    },
    async setFilteringConfig(c: { enabled: boolean; interval: number }) {
      write('setFilteringConfig', c);
      srv.filtering = clone(c);
      return 'OK';
    },
    async setQuerylogConfig(c: QuerylogConfig) {
      write('setQuerylogConfig', c);
      srv.querylog = clone(c);
      return 'OK';
    },
    async setStatsConfig(c: StatsConfig) {
      write('setStatsConfig', c);
      srv.stats = clone(c);
      return 'OK';
    },
  };
  return client as unknown as AdGuardClient;
}

function fakePoller(opts: { servers: FakeServer[]; originId: string; sync: boolean }) {
  const calls: Call[] = [];
  const servers: ServerState[] = opts.servers.map((s) => ({
    cfg: { id: s.id, name: s.name, url: `http://${s.id}.invalid`, color: '#fff' },
    client: fakeClient(s, calls),
    online: true,
    dnsSamples: [],
  }));
  let syncCalls = 0;
  const poller = {
    servers,
    sync: { configured: opts.sync, reachable: opts.sync },
    server: (id: string) => servers.find((s) => s.cfg.id === id),
    originId: () => opts.originId,
    async triggerSync() {
      syncCalls++;
      if (!opts.sync) throw new Error('AdGuard Home Sync is not configured');
    },
  };
  return { poller: poller as unknown as Poller, calls, syncCalls: () => syncCalls };
}

const writes = (calls: Call[]) => calls.filter((c) => c.method.startsWith('set'));

function dns1(): FakeServer {
  return {
    id: 'dns1',
    name: 'DNS1',
    safebrowsing: true,
    parental: false,
    safesearch: { enabled: true, bing: true, duckduckgo: true, ecosia: true, google: true, pixabay: true, yandex: true, youtube: true },
    filtering: { enabled: true, interval: 24 },
    querylog: { enabled: true, interval: 7 * DAY, anonymize_client_ip: false, ignored: ['a.lan'] },
    stats: { enabled: true, interval: DAY, ignored: [] },
  };
}

function dns2(): FakeServer {
  return {
    id: 'dns2',
    name: 'DNS2',
    safebrowsing: false,
    parental: true,
    safesearch: { enabled: false, bing: false, duckduckgo: true, ecosia: false, google: true, pixabay: false, yandex: true, youtube: false },
    filtering: { enabled: false, interval: 12 },
    querylog: { enabled: false, interval: 90 * DAY, anonymize_client_ip: true, ignored: [] },
    stats: { enabled: true, interval: 30 * DAY, ignored: ['b.lan', 'c.lan'] },
  };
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

async function put(poller: Poller, payload: unknown) {
  const app = await apiApp(poller);
  try {
    return await app.inject({ method: 'PUT', url: '/api/settings/general', payload: payload as object });
  } finally {
    await app.close();
  }
}

// ---------------------------------------------------------------- AC-1

test('AC-1: GET /api/settings/general returns all general settings of the origin in one object', async () => {
  // Origin is deliberately not the first server.
  const { poller, calls } = fakePoller({ servers: [dns1(), dns2()], originId: 'dns2', sync: true });
  const app = await apiApp(poller);
  try {
    const res = await app.inject({ method: 'GET', url: '/api/settings/general' });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), {
      safebrowsing: false,
      parental: true,
      safesearch: { enabled: false, bing: false, duckduckgo: true, ecosia: false, google: true, pixabay: false, yandex: true, youtube: false },
      filtering: { enabled: false, interval: 12 },
      querylog: { enabled: false, interval: 90 * DAY, anonymize_client_ip: true, ignored: [] },
      stats: { enabled: true, interval: 30 * DAY, ignored: ['b.lan', 'c.lan'] },
    });
    assert.ok(calls.length > 0, 'expected reads from AdGuard');
    assert.ok(calls.every((c) => c.server === 'dns2'), `only the origin is read, got ${JSON.stringify(calls)}`);
    assert.deepEqual(writes(calls), []);
  } finally {
    await app.close();
  }
});

test('AC-1: GET /api/settings/general follows the origin (dns1 as origin, no Sync)', async () => {
  const { poller, calls } = fakePoller({ servers: [dns1(), dns2()], originId: 'dns1', sync: false });
  const app = await apiApp(poller);
  try {
    const res = await app.inject({ method: 'GET', url: '/api/settings/general' });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), {
      safebrowsing: true,
      parental: false,
      safesearch: { enabled: true, bing: true, duckduckgo: true, ecosia: true, google: true, pixabay: true, yandex: true, youtube: true },
      filtering: { enabled: true, interval: 24 },
      querylog: { enabled: true, interval: 7 * DAY, anonymize_client_ip: false, ignored: ['a.lan'] },
      stats: { enabled: true, interval: DAY, ignored: [] },
    });
    assert.ok(calls.every((c) => c.server === 'dns1'));
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------- AC-2

test('AC-2: PUT { safebrowsing } with Sync calls only setSafebrowsing on the origin, then syncs', async () => {
  const { poller, calls, syncCalls } = fakePoller({ servers: [dns1(), dns2()], originId: 'dns2', sync: true });
  const res = await put(poller, { safebrowsing: true });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { results: [{ server: 'dns2', name: 'DNS2', ok: true }], synced: true, syncError: null });
  assert.deepEqual(writes(calls), [{ server: 'dns2', method: 'setSafebrowsing', arg: true }]);
  assert.equal(syncCalls(), 1);
});

test('AC-2: PUT { parental } without Sync calls only setParental on every server', async () => {
  const { poller, calls, syncCalls } = fakePoller({ servers: [dns1(), dns2()], originId: 'dns1', sync: false });
  const res = await put(poller, { parental: false });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), {
    results: [
      { server: 'dns1', name: 'DNS1', ok: true },
      { server: 'dns2', name: 'DNS2', ok: true },
    ],
    synced: false,
    syncError: null,
  });
  const w = writes(calls).sort((a, b) => a.server.localeCompare(b.server));
  assert.deepEqual(w, [
    { server: 'dns1', method: 'setParental', arg: false },
    { server: 'dns2', method: 'setParental', arg: false },
  ]);
  assert.equal(syncCalls(), 0);
});

test('AC-2: PUT { safesearch: { youtube } } writes the full safesearch object merged into the origin config', async () => {
  const { poller, calls } = fakePoller({ servers: [dns1(), dns2()], originId: 'dns1', sync: true });
  const res = await put(poller, { safesearch: { youtube: false } });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(writes(calls), [
    {
      server: 'dns1',
      method: 'setSafesearch',
      arg: { enabled: true, bing: true, duckduckgo: true, ecosia: true, google: true, pixabay: true, yandex: true, youtube: false },
    },
  ]);
});

test('AC-2: without Sync, object sections are merged into each target server\'s own current config', async () => {
  const { poller, calls } = fakePoller({ servers: [dns1(), dns2()], originId: 'dns1', sync: false });
  const res = await put(poller, { safesearch: { enabled: true }, stats: { interval: 7 * DAY } });
  assert.equal(res.statusCode, 200);
  const w = writes(calls).sort((a, b) => (a.server + a.method).localeCompare(b.server + b.method));
  assert.deepEqual(w, [
    {
      server: 'dns1',
      method: 'setSafesearch',
      arg: { enabled: true, bing: true, duckduckgo: true, ecosia: true, google: true, pixabay: true, yandex: true, youtube: true },
    },
    { server: 'dns1', method: 'setStatsConfig', arg: { enabled: true, interval: 7 * DAY, ignored: [] } },
    {
      server: 'dns2',
      method: 'setSafesearch',
      arg: { enabled: true, bing: false, duckduckgo: true, ecosia: false, google: true, pixabay: false, yandex: true, youtube: false },
    },
    { server: 'dns2', method: 'setStatsConfig', arg: { enabled: true, interval: 7 * DAY, ignored: ['b.lan', 'c.lan'] } },
  ]);
});

test('AC-2: PUT { filtering: { interval } } calls only setFilteringConfig with { enabled, interval }', async () => {
  const { poller, calls } = fakePoller({ servers: [dns1(), dns2()], originId: 'dns2', sync: true });
  const res = await put(poller, { filtering: { interval: 72 } });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(writes(calls), [{ server: 'dns2', method: 'setFilteringConfig', arg: { enabled: false, interval: 72 } }]);
});

test('AC-2: PUT { querylog } calls only setQuerylogConfig with the full merged config', async () => {
  const { poller, calls } = fakePoller({ servers: [dns1(), dns2()], originId: 'dns2', sync: true });
  const res = await put(poller, { querylog: { interval: 6 * HOUR, ignored: ['x.lan', 'y.lan'] } });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(writes(calls), [
    {
      server: 'dns2',
      method: 'setQuerylogConfig',
      arg: { enabled: false, interval: 6 * HOUR, anonymize_client_ip: true, ignored: ['x.lan', 'y.lan'] },
    },
  ]);
});

test('AC-2: PUT { stats } calls only setStatsConfig with the full merged config', async () => {
  const { poller, calls } = fakePoller({ servers: [dns1(), dns2()], originId: 'dns1', sync: true });
  const res = await put(poller, { stats: { enabled: false, ignored: ['z.lan'] } });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(writes(calls), [{ server: 'dns1', method: 'setStatsConfig', arg: { enabled: false, interval: DAY, ignored: ['z.lan'] } }]);
});

test('AC-2: PUT with several sections calls exactly the endpoints of those sections', async () => {
  const { poller, calls, syncCalls } = fakePoller({ servers: [dns1(), dns2()], originId: 'dns1', sync: true });
  const res = await put(poller, {
    safebrowsing: false,
    parental: true,
    filtering: { enabled: false, interval: 0 },
    querylog: { anonymize_client_ip: true },
  });
  assert.equal(res.statusCode, 200);
  const w = writes(calls).sort((a, b) => a.method.localeCompare(b.method));
  assert.deepEqual(w, [
    { server: 'dns1', method: 'setFilteringConfig', arg: { enabled: false, interval: 0 } },
    { server: 'dns1', method: 'setParental', arg: true },
    { server: 'dns1', method: 'setQuerylogConfig', arg: { enabled: true, interval: 7 * DAY, anonymize_client_ip: true, ignored: ['a.lan'] } },
    { server: 'dns1', method: 'setSafebrowsing', arg: false },
  ]);
  assert.equal(syncCalls(), 1);
});

// AdGuard HTTP payload shapes produced by the new client methods (fake AdGuard HTTP server).

interface Seen {
  method: string;
  url: string;
  body: unknown;
}

interface GeneralClient {
  querylogConfig(): Promise<unknown>;
  statsConfig(): Promise<unknown>;
  setSafebrowsing(enabled: boolean): Promise<unknown>;
  setParental(enabled: boolean): Promise<unknown>;
  setSafesearch(s: SafeSearch): Promise<unknown>;
  setFilteringConfig(c: { enabled: boolean; interval: number }): Promise<unknown>;
  setQuerylogConfig(c: QuerylogConfig): Promise<unknown>;
  setStatsConfig(c: StatsConfig): Promise<unknown>;
}

async function withAdGuard(
  respond: (req: IncomingMessage, res: ServerResponse) => void,
  run: (client: GeneralClient, seen: Seen[]) => Promise<void>,
) {
  const seen: Seen[] = [];
  const srv = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', body: raw ? JSON.parse(raw) : undefined });
      respond(req, res);
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address() as AddressInfo;
  const client = new AdGuardClient({ id: 'dns1', name: 'DNS1', url: `http://127.0.0.1:${port}`, color: '#fff' });
  try {
    await run(client as unknown as GeneralClient, seen);
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
}

const ok = (_req: IncomingMessage, res: ServerResponse) => res.writeHead(200, { 'Content-Type': 'text/plain' }).end('OK');

test('AC-2: client sends safebrowsing/parental toggles to the enable/disable endpoints via POST', async () => {
  await withAdGuard(ok, async (client, seen) => {
    await client.setSafebrowsing(true);
    await client.setSafebrowsing(false);
    await client.setParental(true);
    await client.setParental(false);
    assert.deepEqual(
      seen.map((s) => `${s.method} ${s.url}`),
      [
        'POST /control/safebrowsing/enable',
        'POST /control/safebrowsing/disable',
        'POST /control/parental/enable',
        'POST /control/parental/disable',
      ],
    );
  });
});

test('AC-2: client sends safesearch, filtering, querylog and stats configs with the AdGuard shapes', async () => {
  await withAdGuard(ok, async (client, seen) => {
    const ss = dns2().safesearch;
    const ql = { enabled: true, interval: DAY, anonymize_client_ip: true, ignored: ['q.lan'] };
    const st = { enabled: false, interval: 90 * DAY, ignored: ['s.lan'] };
    await client.setSafesearch(ss);
    await client.setFilteringConfig({ enabled: true, interval: 168 });
    await client.setQuerylogConfig(ql);
    await client.setStatsConfig(st);
    assert.deepEqual(seen, [
      { method: 'PUT', url: '/control/safesearch/settings', body: ss },
      { method: 'POST', url: '/control/filtering/config', body: { enabled: true, interval: 168 } },
      { method: 'PUT', url: '/control/querylog/config/update', body: ql },
      { method: 'PUT', url: '/control/stats/config/update', body: st },
    ]);
  });
});

test('AC-2: client reads querylog and stats configs from their GET endpoints', async () => {
  const ql = { enabled: true, interval: 30 * DAY, anonymize_client_ip: false, ignored: ['r.lan'] };
  const st = { enabled: true, interval: 7 * DAY, ignored: [] };
  await withAdGuard(
    (req, res) => {
      const body = req.url === '/control/querylog/config' ? ql : req.url === '/control/stats/config' ? st : null;
      if (!body) return res.writeHead(404).end('not found');
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    },
    async (client, seen) => {
      assert.deepEqual(await client.querylogConfig(), ql);
      assert.deepEqual(await client.statsConfig(), st);
      assert.deepEqual(
        seen.map((s) => `${s.method} ${s.url}`),
        ['GET /control/querylog/config', 'GET /control/stats/config'],
      );
    },
  );
});

// ---------------------------------------------------------------- AC-3

const INVALID: Array<[string, unknown]> = [
  ['empty body', {}],
  ['unknown top-level key', { theme: 'dark' }],
  ['non-boolean safebrowsing flag', { safebrowsing: 'yes' }],
  ['non-boolean parental flag', { parental: 1 }],
  ['non-boolean safesearch engine flag', { safesearch: { google: 'true' } }],
  ['unknown safesearch engine', { safesearch: { altavista: true } }],
  ['filtering interval not in {0,1,12,24,72,168}', { filtering: { interval: 6 } }],
  ['non-boolean filtering enabled', { filtering: { enabled: null } }],
  ['unknown querylog retention interval', { querylog: { interval: 2 * DAY } }],
  ['querylog ignored not an array of strings', { querylog: { ignored: ['ok.lan', 5] } }],
  ['non-boolean anonymize_client_ip', { querylog: { anonymize_client_ip: 'no' } }],
  ['stats interval 6h (allowed for querylog only)', { stats: { interval: 6 * HOUR } }],
  ['unknown stats retention interval', { stats: { interval: 365 * DAY } }],
  ['stats ignored not an array', { stats: { ignored: 'a.lan' } }],
  ['unknown key inside a section', { stats: { enabled: true, foo: 1 } }],
  ['section that is not an object', { querylog: true }],
  ['valid section next to an invalid one', { safebrowsing: true, querylog: { interval: 12345 } }],
];

for (const [label, body] of INVALID) {
  test(`AC-3: PUT with ${label} answers 400 { error } and writes nothing`, async () => {
    for (const sync of [true, false]) {
      const { poller, calls, syncCalls } = fakePoller({ servers: [dns1(), dns2()], originId: 'dns1', sync });
      const res = await put(poller, body);
      assert.equal(res.statusCode, 400, `sync=${sync}: ${res.body}`);
      const json = res.json() as { error?: unknown };
      assert.deepEqual(Object.keys(json), ['error']);
      assert.equal(typeof json.error, 'string');
      assert.notEqual(json.error, '');
      assert.deepEqual(writes(calls), []);
      assert.equal(syncCalls(), 0);
    }
  });
}

test('AC-3: every allowed retention and update interval is accepted (control for the 400 cases)', async () => {
  for (const interval of [0, 1, 12, 24, 72, 168]) {
    const { poller } = fakePoller({ servers: [dns1()], originId: 'dns1', sync: false });
    assert.equal((await put(poller, { filtering: { interval } })).statusCode, 200, `filtering ${interval}`);
  }
  for (const interval of [6 * HOUR, DAY, 7 * DAY, 30 * DAY, 90 * DAY]) {
    const { poller } = fakePoller({ servers: [dns1()], originId: 'dns1', sync: false });
    assert.equal((await put(poller, { querylog: { interval } })).statusCode, 200, `querylog ${interval}`);
  }
  for (const interval of [DAY, 7 * DAY, 30 * DAY, 90 * DAY]) {
    const { poller } = fakePoller({ servers: [dns1()], originId: 'dns1', sync: false });
    assert.equal((await put(poller, { stats: { interval } })).statusCode, 200, `stats ${interval}`);
  }
});
