import assert from 'node:assert/strict';
import { type IncomingMessage, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import Fastify from 'fastify';
import { AdGuardClient } from '../src/adguard/client.ts';
import type { AgFilter, AgFilterStatus } from '../src/adguard/types.ts';
import { HttpError } from '../src/http.ts';
import type { Poller, ServerState } from '../src/poller.ts';
import { registerApi } from '../src/routes/api.ts';

// Interface this ticket (#27) asks for:
//
// AdGuardClient (app/server/src/adguard/client.ts), new methods:
//   addFilterUrl({ name, url, whitelist })            -> POST /control/filtering/add_url    with exactly that body
//   removeFilterUrl({ url, whitelist })               -> POST /control/filtering/remove_url with exactly that body
//   setFilterUrl({ url, whitelist, data: { name, url, enabled } })
//                                                     -> POST /control/filtering/set_url    with exactly that body
//   (filteringStatus() already exists and is used for reads.)
//
// Routes (app/server/src/routes/api.ts):
//   GET    /api/settings/filters  -> 200 { blocklists: Item[], allowlists: Item[] }, read from the origin only
//          Item = { name, url, enabled, rulesCount, lastUpdated }  (lastUpdated: string | null)
//   POST   /api/settings/filters  body { name, url, whitelist }  -> client.addFilterUrl(body)
//          400 { error } without any write when name is empty/blank or url is neither http(s) nor an absolute path
//   PATCH  /api/settings/filters  body { url, whitelist, data: { name, url, enabled } } -> client.setFilterUrl(body)
//   DELETE /api/settings/filters  body { url, whitelist }        -> client.removeFilterUrl(body)
//   All writes go through the #25 helper (settingsWrite in api.ts): with Sync the origin only, then a sync;
//   without Sync every server. Answer 200 { results, synced, syncError }; AdGuard 4xx from the origin -> 400 { error }.

// ---------------------------------------------------------------- fakes (no network)

type Log = string[];

interface FakeServer {
  id: string;
  name: string;
  status?: Partial<AgFilterStatus>;
  fail?: unknown;
}

function fakeClient(srv: FakeServer, log: Log, calls: Array<{ server: string; method: string; arg: unknown }>) {
  const record = (method: string, arg: unknown) => {
    log.push(`${method}:${srv.id}`);
    calls.push({ server: srv.id, method, arg: structuredClone(arg) });
    if (srv.fail) throw srv.fail;
    return 'OK';
  };
  const client = {
    async filteringStatus(): Promise<AgFilterStatus> {
      log.push(`read:${srv.id}`);
      return { enabled: true, interval: 24, filters: [], whitelist_filters: [], user_rules: [], ...srv.status };
    },
    async addFilterUrl(arg: unknown) {
      return record('add', arg);
    },
    async removeFilterUrl(arg: unknown) {
      return record('remove', arg);
    },
    async setFilterUrl(arg: unknown) {
      return record('set', arg);
    },
  };
  return client as unknown as AdGuardClient;
}

function fakePoller(opts: { servers: FakeServer[]; originId: string; sync: boolean }) {
  const log: Log = [];
  const calls: Array<{ server: string; method: string; arg: unknown }> = [];
  const servers: ServerState[] = opts.servers.map((s) => ({
    cfg: { id: s.id, name: s.name, url: `http://${s.id}.invalid`, color: '#fff' },
    client: fakeClient(s, log, calls),
    online: true,
    dnsSamples: [],
    // Deliberately stale cached state: the route must read fresh from the origin's client.
    filtering: { enabled: true, interval: 24, filters: [], whitelist_filters: [], user_rules: [] },
  }));
  let syncCalls = 0;
  const poller = {
    servers,
    sync: { configured: opts.sync, reachable: opts.sync },
    server: (id: string) => servers.find((s) => s.cfg.id === id),
    originId: () => opts.originId,
    async triggerSync() {
      syncCalls++;
      log.push('sync');
    },
  };
  return { poller: poller as unknown as Poller, log, calls, syncCalls: () => syncCalls };
}

async function apiApp(poller: Poller) {
  let refreshes = 0;
  const app = Fastify();
  await registerApi(app, {
    poller,
    overview: {} as never,
    stats: {} as never,
    getOverview: () => ({}) as never,
    refresh: async () => {
      refreshes++;
    },
    subscribe: () => () => undefined,
  });
  await app.ready();
  return { app, refreshes: () => refreshes };
}

const TWO = (): FakeServer[] => [
  { id: 'dns1', name: 'DNS1' },
  { id: 'dns2', name: 'DNS2' },
];

const URL_FILTERS = '/api/settings/filters';

function agFilter(f: Partial<AgFilter> & { id: number; name: string; url: string }): AgFilter {
  return { enabled: true, rules_count: 0, ...f };
}

// ---------------------------------------------------------------- AC-1

test('AC-1: GET returns the origin\'s block lists and allow lists separately with name, url, enabled, rule count and last update', async () => {
  const servers: FakeServer[] = [
    {
      id: 'dns1',
      name: 'DNS1',
      status: {
        filters: [agFilter({ id: 9, name: 'Not the origin', url: 'https://other.example.com/x.txt', rules_count: 1 })],
      },
    },
    {
      id: 'dns2',
      name: 'DNS2',
      status: {
        filters: [
          agFilter({ id: 1, name: 'Ads', url: 'https://lists.example.com/ads.txt', rules_count: 51234, last_updated: '2026-11-30T10:00:00Z' }),
          agFilter({ id: 2, name: 'Local', url: '/opt/adguard/lists/local.txt', enabled: false, rules_count: 7 }),
        ],
        whitelist_filters: [
          agFilter({ id: 3, name: 'Allowed', url: 'http://allow.example.org/list.txt', rules_count: 12, last_updated: '2026-12-01T08:30:00Z' }),
        ],
      },
    },
  ];
  const { poller, log } = fakePoller({ servers, originId: 'dns2', sync: true });
  const { app } = await apiApp(poller);
  try {
    const res = await app.inject({ method: 'GET', url: URL_FILTERS });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), {
      blocklists: [
        { name: 'Ads', url: 'https://lists.example.com/ads.txt', enabled: true, rulesCount: 51234, lastUpdated: '2026-11-30T10:00:00Z' },
        { name: 'Local', url: '/opt/adguard/lists/local.txt', enabled: false, rulesCount: 7, lastUpdated: null },
      ],
      allowlists: [
        { name: 'Allowed', url: 'http://allow.example.org/list.txt', enabled: true, rulesCount: 12, lastUpdated: '2026-12-01T08:30:00Z' },
      ],
    });
    // Read from the origin's client only; no writes, no sync.
    assert.deepEqual(log, ['read:dns2']);
  } finally {
    await app.close();
  }
});

test('AC-1: GET answers empty arrays when AdGuard reports null lists', async () => {
  const servers: FakeServer[] = [{ id: 'dns1', name: 'DNS1', status: { filters: null, whitelist_filters: null } }, { id: 'dns2', name: 'DNS2' }];
  const { poller, log } = fakePoller({ servers, originId: 'dns1', sync: false });
  const { app } = await apiApp(poller);
  try {
    const res = await app.inject({ method: 'GET', url: URL_FILTERS });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { blocklists: [], allowlists: [] });
    assert.deepEqual(log, ['read:dns1']);
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------- AC-2

test('AC-2: POST with Sync calls add_url on the origin only with the payload, then syncs', async () => {
  const { poller, log, calls } = fakePoller({ servers: TWO(), originId: 'dns2', sync: true });
  const { app, refreshes } = await apiApp(poller);
  try {
    const payload = { name: 'Ads', url: 'https://lists.example.com/ads.txt', whitelist: false };
    const res = await app.inject({ method: 'POST', url: URL_FILTERS, payload });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { results: [{ server: 'dns2', name: 'DNS2', ok: true }], synced: true, syncError: null });
    assert.deepEqual(calls, [{ server: 'dns2', method: 'add', arg: payload }]);
    assert.deepEqual(log, ['add:dns2', 'sync']);
    assert.equal(refreshes(), 1);
  } finally {
    await app.close();
  }
});

test('AC-2: POST without Sync adds an allow list (whitelist: true, absolute file path) on every server', async () => {
  const { poller, calls, syncCalls } = fakePoller({ servers: TWO(), originId: 'dns1', sync: false });
  const { app } = await apiApp(poller);
  try {
    const payload = { name: 'Local allow', url: '/opt/adguard/lists/allow.txt', whitelist: true };
    const res = await app.inject({ method: 'POST', url: URL_FILTERS, payload });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), {
      results: [
        { server: 'dns1', name: 'DNS1', ok: true },
        { server: 'dns2', name: 'DNS2', ok: true },
      ],
      synced: false,
      syncError: null,
    });
    assert.deepEqual(
      [...calls].sort((a, b) => a.server.localeCompare(b.server)),
      [
        { server: 'dns1', method: 'add', arg: payload },
        { server: 'dns2', method: 'add', arg: payload },
      ],
    );
    assert.equal(syncCalls(), 0);
  } finally {
    await app.close();
  }
});

test('AC-2: POST with an empty name or an invalid URL answers 400 without any write', async () => {
  const { poller, log } = fakePoller({ servers: TWO(), originId: 'dns1', sync: true });
  const { app, refreshes } = await apiApp(poller);
  try {
    const bad = [
      { name: '', url: 'https://lists.example.com/a.txt', whitelist: false },
      { name: '   ', url: 'https://lists.example.com/a.txt', whitelist: false },
      { name: 'A', url: '', whitelist: false },
      { name: 'A', url: 'not a url', whitelist: false },
      { name: 'A', url: 'ftp://lists.example.com/a.txt', whitelist: false },
      { name: 'A', url: 'lists/relative.txt', whitelist: true },
      { name: 'A', url: 'javascript:alert(1)', whitelist: false },
    ];
    for (const payload of bad) {
      const res = await app.inject({ method: 'POST', url: URL_FILTERS, payload });
      assert.equal(res.statusCode, 400, `expected 400 for ${JSON.stringify(payload)}`);
      const body = res.json() as { error?: unknown };
      assert.equal(typeof body.error, 'string', `expected { error } for ${JSON.stringify(payload)}`);
      assert.notEqual(body.error, '');
    }
    assert.deepEqual(log, []);
    assert.equal(refreshes(), 0);
  } finally {
    await app.close();
  }
});

test('AC-2: an AdGuard 4xx from the origin on add is answered with 400 and AdGuard\'s message', async () => {
  const message = '400 Bad Request: filter URL already added';
  const servers: FakeServer[] = [{ id: 'dns1', name: 'DNS1', fail: new HttpError(400, message) }, { id: 'dns2', name: 'DNS2' }];
  const { poller, syncCalls } = fakePoller({ servers, originId: 'dns1', sync: true });
  const { app } = await apiApp(poller);
  try {
    const res = await app.inject({
      method: 'POST',
      url: URL_FILTERS,
      payload: { name: 'Dup', url: 'https://lists.example.com/dup.txt', whitelist: false },
    });
    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.json(), { error: message });
    assert.equal(syncCalls(), 0);
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------- AC-3

test('AC-3: PATCH with Sync calls set_url on the origin with the original url and the full new data', async () => {
  const { poller, log, calls } = fakePoller({ servers: TWO(), originId: 'dns1', sync: true });
  const { app, refreshes } = await apiApp(poller);
  try {
    const payload = {
      url: 'https://lists.example.com/old.txt',
      whitelist: false,
      data: { name: 'Renamed', url: 'https://lists.example.com/new.txt', enabled: false },
    };
    const res = await app.inject({ method: 'PATCH', url: URL_FILTERS, payload });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { results: [{ server: 'dns1', name: 'DNS1', ok: true }], synced: true, syncError: null });
    assert.deepEqual(calls, [{ server: 'dns1', method: 'set', arg: payload }]);
    assert.deepEqual(log, ['set:dns1', 'sync']);
    assert.equal(refreshes(), 1);
  } finally {
    await app.close();
  }
});

test('AC-3: PATCH without Sync toggles an allow list on every server', async () => {
  const { poller, calls, syncCalls } = fakePoller({ servers: TWO(), originId: 'dns2', sync: false });
  const { app } = await apiApp(poller);
  try {
    const payload = {
      url: '/opt/adguard/lists/allow.txt',
      whitelist: true,
      data: { name: 'Local allow', url: '/opt/adguard/lists/allow.txt', enabled: true },
    };
    const res = await app.inject({ method: 'PATCH', url: URL_FILTERS, payload });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(
      [...calls].sort((a, b) => a.server.localeCompare(b.server)),
      [
        { server: 'dns1', method: 'set', arg: payload },
        { server: 'dns2', method: 'set', arg: payload },
      ],
    );
    assert.equal(syncCalls(), 0);
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------- AC-4

test('AC-4: DELETE with Sync calls remove_url on the origin with url and whitelist, then syncs', async () => {
  const { poller, log, calls } = fakePoller({ servers: TWO(), originId: 'dns2', sync: true });
  const { app, refreshes } = await apiApp(poller);
  try {
    const payload = { url: 'http://allow.example.org/list.txt', whitelist: true };
    const res = await app.inject({ method: 'DELETE', url: URL_FILTERS, payload });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { results: [{ server: 'dns2', name: 'DNS2', ok: true }], synced: true, syncError: null });
    assert.deepEqual(calls, [{ server: 'dns2', method: 'remove', arg: payload }]);
    assert.deepEqual(log, ['remove:dns2', 'sync']);
    assert.equal(refreshes(), 1);
  } finally {
    await app.close();
  }
});

test('AC-4: DELETE without Sync removes a block list on every server', async () => {
  const { poller, calls, syncCalls } = fakePoller({ servers: TWO(), originId: 'dns1', sync: false });
  const { app } = await apiApp(poller);
  try {
    const payload = { url: 'https://lists.example.com/ads.txt', whitelist: false };
    const res = await app.inject({ method: 'DELETE', url: URL_FILTERS, payload });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(
      [...calls].sort((a, b) => a.server.localeCompare(b.server)),
      [
        { server: 'dns1', method: 'remove', arg: payload },
        { server: 'dns2', method: 'remove', arg: payload },
      ],
    );
    assert.equal(syncCalls(), 0);
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------- AC-2..AC-4: AdGuard endpoints of the client

async function withAdGuard(run: (client: AdGuardClient, seen: Array<{ method: string; path: string; body: unknown }>) => Promise<void>) {
  const seen: Array<{ method: string; path: string; body: unknown }> = [];
  const readBody = async (req: IncomingMessage) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    return raw ? JSON.parse(raw) : undefined;
  };
  const srv = createServer(async (req, res) => {
    seen.push({ method: req.method ?? '', path: req.url ?? '', body: await readBody(req) });
    res.writeHead(200, { 'Content-Type': 'text/plain' }).end('OK');
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address() as AddressInfo;
  const client = new AdGuardClient({ id: 'dns1', name: 'DNS1', url: `http://127.0.0.1:${port}`, color: '#fff' });
  try {
    await run(client, seen);
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
}

test('AC-2: AdGuardClient.addFilterUrl posts { name, url, whitelist } to /control/filtering/add_url', async () => {
  await withAdGuard(async (client, seen) => {
    await client.addFilterUrl({ name: 'Ads', url: 'https://lists.example.com/ads.txt', whitelist: true });
    assert.deepEqual(seen, [
      { method: 'POST', path: '/control/filtering/add_url', body: { name: 'Ads', url: 'https://lists.example.com/ads.txt', whitelist: true } },
    ]);
  });
});

test('AC-3: AdGuardClient.setFilterUrl posts { url, whitelist, data } to /control/filtering/set_url', async () => {
  await withAdGuard(async (client, seen) => {
    const body = { url: '/opt/a.txt', whitelist: false, data: { name: 'B', url: '/opt/b.txt', enabled: false } };
    await client.setFilterUrl(body);
    assert.deepEqual(seen, [{ method: 'POST', path: '/control/filtering/set_url', body }]);
  });
});

test('AC-4: AdGuardClient.removeFilterUrl posts { url, whitelist } to /control/filtering/remove_url', async () => {
  await withAdGuard(async (client, seen) => {
    await client.removeFilterUrl({ url: 'https://lists.example.com/ads.txt', whitelist: false });
    assert.deepEqual(seen, [
      { method: 'POST', path: '/control/filtering/remove_url', body: { url: 'https://lists.example.com/ads.txt', whitelist: false } },
    ]);
  });
});
