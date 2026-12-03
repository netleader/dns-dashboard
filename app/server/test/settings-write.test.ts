import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify, { type FastifyInstance } from 'fastify';
import type { AdGuardClient } from '../src/adguard/client.ts';
import { HttpError } from '../src/http.ts';
import type { Poller, ServerState } from '../src/poller.ts';
import { registerApi } from '../src/routes/api.ts';
// Public interface this ticket asks for (module to be created):
//   applySettingsWrite(poller, write) -> Promise<{ results, synced, syncError }>
//     With Sync configured: runs `write` on the origin only (poller.originId()), then poller.triggerSync()
//     if the origin write succeeded. Without Sync: runs `write` on every server, never syncs.
//     Never throws for per-server failures; they show up in `results` ({ server, name, ok, error? }).
//   replySettingsWrite(reply, poller, write) -> Promise<FastifyReply>
//     Same as above, answered over HTTP: 200 with the outcome; 400 { error } when the origin answered 4xx
//     (error = AdGuard's message); 502 { error } when the origin is unreachable.
import { applySettingsWrite, replySettingsWrite } from '../src/settings/write.ts';

// ---------------------------------------------------------------- fakes (no network)

type Log = string[];

interface FakeServer {
  id: string;
  name: string;
  /** What the fake AdGuard does when written to; default succeeds. */
  fail?: unknown;
  userRules?: string[];
}

function fakeClient(srv: FakeServer, log: Log) {
  const client = {
    async filteringStatus() {
      log.push(`read:${srv.id}`);
      return { enabled: true, interval: 24, filters: [], whitelist_filters: [], user_rules: [...(srv.userRules ?? [])] };
    },
    async setUserRules(rules: string[]) {
      log.push(`write:${srv.id}`);
      if (srv.fail) throw srv.fail;
      srv.userRules = rules;
      return 'OK';
    },
  };
  return client as unknown as AdGuardClient;
}

function fakePoller(opts: { servers: FakeServer[]; originId: string; sync: boolean; syncFails?: Error }) {
  const log: Log = [];
  const servers: ServerState[] = opts.servers.map((s) => ({
    cfg: { id: s.id, name: s.name, url: `http://${s.id}.invalid`, color: '#fff' },
    client: fakeClient(s, log),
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
      log.push('sync');
      if (!opts.sync) throw new Error('AdGuard Home Sync is not configured');
      if (opts.syncFails) throw opts.syncFails;
    },
  };
  return { poller: poller as unknown as Poller, log, syncCalls: () => syncCalls };
}

/** A settings write as later tickets will use it: one AdGuard call per target server. */
const writeRules = (rules: string[]) => (s: ServerState) => s.client.setUserRules(rules);

const TWO = (): FakeServer[] => [
  { id: 'dns1', name: 'DNS1' },
  { id: 'dns2', name: 'DNS2' },
];

/** Fastify app with one settings route built on replySettingsWrite. */
async function settingsApp(poller: Poller): Promise<FastifyInstance> {
  const app = Fastify();
  app.post('/api/settings/test', async (_req, reply) => replySettingsWrite(reply, poller, writeRules(['||x.example^'])));
  await app.ready();
  return app;
}

function unreachable() {
  const err = new TypeError('fetch failed');
  (err as { cause?: unknown }).cause = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
  return err;
}

// ---------------------------------------------------------------- AC-1

test('AC-1: with Sync, the helper writes to the origin only and triggers a sync afterwards', async () => {
  // Origin is deliberately not the first server.
  const { poller, log, syncCalls } = fakePoller({ servers: TWO(), originId: 'dns2', sync: true });
  const out = await applySettingsWrite(poller, writeRules(['||a.example^']));

  assert.deepEqual(log, ['write:dns2', 'sync']);
  assert.equal(syncCalls(), 1);
  assert.equal(out.results.length, 1);
  assert.equal(out.results[0].server, 'dns2');
  assert.equal(out.results[0].name, 'DNS2');
  assert.equal(out.results[0].ok, true);
  assert.equal(out.results[0].error ?? null, null);
  assert.equal(out.synced, true);
  assert.equal(out.syncError, null);
});

test('AC-1: with Sync, the HTTP answer is 200 with results, synced: true and syncError: null', async () => {
  const { poller, log } = fakePoller({ servers: TWO(), originId: 'dns1', sync: true });
  const app = await settingsApp(poller);
  try {
    const res = await app.inject({ method: 'POST', url: '/api/settings/test' });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { results: [{ server: 'dns1', name: 'DNS1', ok: true }], synced: true, syncError: null });
    assert.deepEqual(log, ['write:dns1', 'sync']);
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------- AC-2

test('AC-2: when triggering the sync fails, the helper reports synced: false and the sync error message', async () => {
  const { poller, log } = fakePoller({
    servers: TWO(),
    originId: 'dns1',
    sync: true,
    syncFails: new HttpError(503, '503 Service Unavailable: sync busy'),
  });
  const out = await applySettingsWrite(poller, writeRules(['||b.example^']));

  assert.deepEqual(log, ['write:dns1', 'sync']);
  assert.equal(out.results.length, 1);
  assert.equal(out.results[0].ok, true);
  assert.equal(out.synced, false);
  assert.equal(out.syncError, '503 Service Unavailable: sync busy');
});

test('AC-2: when triggering the sync fails, the HTTP status still signals success', async () => {
  const { poller } = fakePoller({ servers: TWO(), originId: 'dns2', sync: true, syncFails: new Error('sync exploded') });
  const app = await settingsApp(poller);
  try {
    const res = await app.inject({ method: 'POST', url: '/api/settings/test' });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), {
      results: [{ server: 'dns2', name: 'DNS2', ok: true }],
      synced: false,
      syncError: 'sync exploded',
    });
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------- AC-3

test('AC-3: without Sync, every configured server receives the write and no sync is triggered', async () => {
  const servers: FakeServer[] = [...TWO(), { id: 'dns3', name: 'DNS3' }];
  const { poller, log, syncCalls } = fakePoller({ servers, originId: 'dns2', sync: false });
  const out = await applySettingsWrite(poller, writeRules(['||c.example^']));

  assert.deepEqual([...log].sort(), ['write:dns1', 'write:dns2', 'write:dns3']);
  assert.equal(syncCalls(), 0);
  assert.deepEqual(
    out.results.map((r) => [r.server, r.name, r.ok]),
    [
      ['dns1', 'DNS1', true],
      ['dns2', 'DNS2', true],
      ['dns3', 'DNS3', true],
    ],
  );
  assert.equal(out.synced, false);
  assert.equal(out.syncError, null);
  for (const s of servers) assert.deepEqual(s.userRules, ['||c.example^']);
});

test('AC-3: without Sync, the HTTP answer lists every server and synced: false', async () => {
  const { poller, log, syncCalls } = fakePoller({ servers: TWO(), originId: 'dns1', sync: false });
  const app = await settingsApp(poller);
  try {
    const res = await app.inject({ method: 'POST', url: '/api/settings/test' });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), {
      results: [
        { server: 'dns1', name: 'DNS1', ok: true },
        { server: 'dns2', name: 'DNS2', ok: true },
      ],
      synced: false,
      syncError: null,
    });
    assert.deepEqual([...log].sort(), ['write:dns1', 'write:dns2']);
    assert.equal(syncCalls(), 0);
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------- AC-4

test('AC-4: an AdGuard 4xx from the origin is answered with 400 and AdGuard\'s message, without syncing', async () => {
  const message = '400 Bad Request: upstream "tls://nope" is invalid';
  const servers: FakeServer[] = [{ id: 'dns1', name: 'DNS1' }, { id: 'dns2', name: 'DNS2', fail: new HttpError(400, message) }];
  const { poller, syncCalls } = fakePoller({ servers, originId: 'dns2', sync: true });
  const app = await settingsApp(poller);
  try {
    const res = await app.inject({ method: 'POST', url: '/api/settings/test' });
    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.json(), { error: message });
    assert.equal(syncCalls(), 0);
  } finally {
    await app.close();
  }
});

test('AC-4: other AdGuard 4xx codes (422) are passed through as 400 with the message as well', async () => {
  const message = '422 Unprocessable Entity: bad cache size';
  const servers: FakeServer[] = [{ id: 'dns1', name: 'DNS1', fail: new HttpError(422, message) }, { id: 'dns2', name: 'DNS2' }];
  const { poller } = fakePoller({ servers, originId: 'dns1', sync: true });
  const app = await settingsApp(poller);
  try {
    const res = await app.inject({ method: 'POST', url: '/api/settings/test' });
    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.json(), { error: message });
  } finally {
    await app.close();
  }
});

test('AC-4: an unreachable origin is answered with 502 and an error, without syncing', async () => {
  const servers: FakeServer[] = [{ id: 'dns1', name: 'DNS1', fail: unreachable() }, { id: 'dns2', name: 'DNS2' }];
  const { poller, syncCalls } = fakePoller({ servers, originId: 'dns1', sync: true });
  const app = await settingsApp(poller);
  try {
    const res = await app.inject({ method: 'POST', url: '/api/settings/test' });
    assert.equal(res.statusCode, 502);
    const body = res.json() as { error?: unknown };
    assert.deepEqual(Object.keys(body), ['error']);
    assert.equal(typeof body.error, 'string');
    assert.match(body.error as string, /fetch failed/);
    assert.equal(syncCalls(), 0);
  } finally {
    await app.close();
  }
});

test('AC-4: the helper itself reports a failed origin write in results and does not sync', async () => {
  const message = '400 Bad Request: invalid rule';
  const servers: FakeServer[] = [{ id: 'dns1', name: 'DNS1', fail: new HttpError(400, message) }, { id: 'dns2', name: 'DNS2' }];
  const { poller, log } = fakePoller({ servers, originId: 'dns1', sync: true });
  const out = await applySettingsWrite(poller, writeRules(['x']));

  assert.deepEqual(log, ['write:dns1']);
  assert.equal(out.results.length, 1);
  assert.equal(out.results[0].server, 'dns1');
  assert.equal(out.results[0].ok, false);
  assert.equal(out.results[0].error, message);
  assert.equal(out.synced, false);
  assert.equal(out.syncError, null);
});

// ---------------------------------------------------------------- AC-5 (regression for POST /api/actions/rule)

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

test('AC-5: rule action with Sync writes the block rule to the origin only, then syncs', async () => {
  const servers: FakeServer[] = [
    { id: 'dns1', name: 'DNS1', userRules: ['keep-1'] },
    { id: 'dns2', name: 'DNS2', userRules: ['keep-2', '@@||ads.example^'] },
  ];
  const { poller, log } = fakePoller({ servers, originId: 'dns2', sync: true });
  const { app, refreshes } = await apiApp(poller);
  try {
    const res = await app.inject({ method: 'POST', url: '/api/actions/rule', payload: { domain: 'Ads.Example.', action: 'block' } });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { results: [{ server: 'dns2', name: 'DNS2', ok: true }], synced: true, syncError: null });
    assert.deepEqual(log, ['read:dns2', 'write:dns2', 'sync']);
    assert.deepEqual(servers[1].userRules, ['keep-2', '||ads.example^']);
    assert.deepEqual(servers[0].userRules, ['keep-1']);
    assert.equal(refreshes(), 1);
  } finally {
    await app.close();
  }
});

test('AC-5: rule action without Sync writes to every server and does not sync', async () => {
  const servers: FakeServer[] = [
    { id: 'dns1', name: 'DNS1', userRules: ['||ads.example^'] },
    { id: 'dns2', name: 'DNS2', userRules: [] },
  ];
  const { poller, log, syncCalls } = fakePoller({ servers, originId: 'dns1', sync: false });
  const { app } = await apiApp(poller);
  try {
    const res = await app.inject({ method: 'POST', url: '/api/actions/rule', payload: { domain: 'ads.example', action: 'allow' } });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), {
      results: [
        { server: 'dns1', name: 'DNS1', ok: true },
        { server: 'dns2', name: 'DNS2', ok: true },
      ],
      synced: false,
      syncError: null,
    });
    assert.equal(syncCalls(), 0);
    assert.ok(!log.includes('sync'));
    assert.deepEqual(servers[0].userRules, ['@@||ads.example^$important']);
    assert.deepEqual(servers[1].userRules, ['@@||ads.example^$important']);
  } finally {
    await app.close();
  }
});

test('AC-5: rule action reports a failed sync as synced: false with syncError and status 200', async () => {
  const servers: FakeServer[] = [{ id: 'dns1', name: 'DNS1', userRules: ['||ads.example^'] }, { id: 'dns2', name: 'DNS2' }];
  const { poller } = fakePoller({ servers, originId: 'dns1', sync: true, syncFails: new Error('sync down') });
  const { app } = await apiApp(poller);
  try {
    const res = await app.inject({ method: 'POST', url: '/api/actions/rule', payload: { domain: 'ads.example', action: 'remove' } });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { results: [{ server: 'dns1', name: 'DNS1', ok: true }], synced: false, syncError: 'sync down' });
    assert.deepEqual(servers[0].userRules, []);
  } finally {
    await app.close();
  }
});

test('AC-5: rule action keeps answering 200 with the per-server error when the origin write fails', async () => {
  const servers: FakeServer[] = [{ id: 'dns1', name: 'DNS1', fail: new HttpError(400, '400 Bad Request: nope') }, { id: 'dns2', name: 'DNS2' }];
  const { poller, syncCalls } = fakePoller({ servers, originId: 'dns1', sync: true });
  const { app } = await apiApp(poller);
  try {
    const res = await app.inject({ method: 'POST', url: '/api/actions/rule', payload: { domain: 'ads.example', action: 'block' } });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), {
      results: [{ server: 'dns1', name: 'DNS1', ok: false, error: '400 Bad Request: nope' }],
      synced: false,
      syncError: null,
    });
    assert.equal(syncCalls(), 0);
  } finally {
    await app.close();
  }
});

test('AC-5: rule action still rejects an invalid domain or action with 400 before writing', async () => {
  const { poller, log } = fakePoller({ servers: TWO(), originId: 'dns1', sync: true });
  const { app } = await apiApp(poller);
  try {
    const bad = await app.inject({ method: 'POST', url: '/api/actions/rule', payload: { domain: 'not a domain', action: 'block' } });
    assert.equal(bad.statusCode, 400);
    assert.deepEqual(bad.json(), { error: 'Invalid domain or action' });
    const badAction = await app.inject({ method: 'POST', url: '/api/actions/rule', payload: { domain: 'ads.example', action: 'nuke' } });
    assert.equal(badAction.statusCode, 400);
    assert.deepEqual(log, []);
  } finally {
    await app.close();
  }
});
