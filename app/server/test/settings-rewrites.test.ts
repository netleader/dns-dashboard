import assert from 'node:assert/strict';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import Fastify, { type FastifyInstance } from 'fastify';
import { AdGuardClient } from '../src/adguard/client.ts';
import type { Poller, ServerState } from '../src/poller.ts';
import { registerApi } from '../src/routes/api.ts';

// Routes under test (ticket #29):
//   GET    /api/settings/rewrites  -> 200 [{ domain, answer }] read live from the origin's /control/rewrite/list
//   POST   /api/settings/rewrites  { domain, answer }                    -> /control/rewrite/add
//   PUT    /api/settings/rewrites  { target: {domain, answer}, update: {domain, answer} } -> /control/rewrite/update
//   DELETE /api/settings/rewrites  { domain, answer }                    -> /control/rewrite/delete
// Writes go through the #25 settings write helper: 200 { results, synced, syncError }.
//
// Only the AdGuard HTTP boundary is faked: one local HTTP server per AdGuard instance, talked to by the
// real AdGuardClient.

// ---------------------------------------------------------------- fake AdGuard over HTTP

interface Call {
  method: string;
  path: string;
  body: unknown;
}

interface FakeAdGuard {
  id: string;
  name: string;
  url: string;
  calls: Call[];
  /** Value served by GET /control/rewrite/list (may be null like real AdGuard). */
  list: unknown;
  /** When set, every POST/PUT answers with this status and text. */
  failWith?: { status: number; text: string };
  close(): Promise<void>;
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function fakeAdGuard(id: string, name: string, list: unknown = []): Promise<FakeAdGuard> {
  const ag: Partial<FakeAdGuard> & { calls: Call[] } = { id, name, calls: [], list };
  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const body = await readBody(req);
    const path = (req.url ?? '').split('?')[0];
    ag.calls.push({ method: req.method ?? '', path, body });
    if (req.method === 'GET' && path === '/control/rewrite/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(ag.list));
      return;
    }
    if (ag.failWith && req.method !== 'GET') {
      res.writeHead(ag.failWith.status, { 'Content-Type': 'text/plain' });
      res.end(ag.failWith.text);
      return;
    }
    if (
      (req.method === 'POST' && (path === '/control/rewrite/add' || path === '/control/rewrite/delete')) ||
      (req.method === 'PUT' && path === '/control/rewrite/update')
    ) {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('OK');
      return;
    }
    // Anything else (e.g. a refresh poll) is answered but irrelevant for these tests.
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  ag.url = `http://127.0.0.1:${port}`;
  ag.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return ag as FakeAdGuard;
}

/** Calls that touched the rewrite endpoints (ignores unrelated refresh traffic). */
const rewriteCalls = (ag: FakeAdGuard) => ag.calls.filter((c) => c.path.startsWith('/control/rewrite/'));
const writeCalls = (ag: FakeAdGuard) => rewriteCalls(ag).filter((c) => c.path !== '/control/rewrite/list');

// ---------------------------------------------------------------- fake poller + app

function fakePoller(ags: FakeAdGuard[], opts: { originId: string; sync: boolean }) {
  const servers: ServerState[] = ags.map((ag) => {
    const cfg = { id: ag.id, name: ag.name, url: ag.url, color: '#fff' };
    return { cfg, client: new AdGuardClient(cfg), online: true, dnsSamples: [] };
  });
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
  return { poller: poller as unknown as Poller, syncCalls: () => syncCalls };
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

/** Two fake AdGuards plus the API app; cleans everything up afterwards. */
async function withSetup(
  opts: { originId: string; sync: boolean; lists?: [unknown, unknown] },
  fn: (ctx: { app: FastifyInstance; dns1: FakeAdGuard; dns2: FakeAdGuard; syncCalls: () => number }) => Promise<void>,
) {
  const dns1 = await fakeAdGuard('dns1', 'DNS1', opts.lists?.[0] ?? []);
  const dns2 = await fakeAdGuard('dns2', 'DNS2', opts.lists?.[1] ?? []);
  const { poller, syncCalls } = fakePoller([dns1, dns2], opts);
  const app = await apiApp(poller);
  try {
    await fn({ app, dns1, dns2, syncCalls });
  } finally {
    await app.close();
    await dns1.close();
    await dns2.close();
  }
}

const URL_ = '/api/settings/rewrites';

// ---------------------------------------------------------------- AC-1

test('AC-1: GET returns the origin\'s rewrites as [{domain, answer}]', async () => {
  const originList = [
    { domain: 'nas.example.com', answer: '192.0.2.10' },
    { domain: '*.lab.example.com', answer: '2001:db8::7' },
    { domain: 'alias.example.com', answer: 'nas.example.com' },
  ];
  const otherList = [{ domain: 'other.example.com', answer: '192.0.2.99' }];
  // Origin is deliberately the second server, so "first server" implementations fail.
  await withSetup({ originId: 'dns2', sync: true, lists: [otherList, originList] }, async ({ app, dns1, dns2 }) => {
    const res = await app.inject({ method: 'GET', url: URL_ });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), originList);
    assert.deepEqual(
      rewriteCalls(dns2).map((c) => `${c.method} ${c.path}`),
      ['GET /control/rewrite/list'],
    );
    assert.deepEqual(rewriteCalls(dns1), []);
  });
});

test('AC-1: GET returns only domain and answer for each entry', async () => {
  const originList = [{ domain: 'nas.example.com', answer: '192.0.2.11', enabled: true }];
  await withSetup({ originId: 'dns1', sync: false, lists: [originList, []] }, async ({ app }) => {
    const res = await app.inject({ method: 'GET', url: URL_ });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), [{ domain: 'nas.example.com', answer: '192.0.2.11' }]);
  });
});

test('AC-1: GET returns an empty array when AdGuard answers null', async () => {
  await withSetup({ originId: 'dns1', sync: true, lists: [null, [{ domain: 'x.example.com', answer: '192.0.2.1' }]] }, async ({ app, dns1 }) => {
    const res = await app.inject({ method: 'GET', url: URL_ });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), []);
    assert.equal(rewriteCalls(dns1).length, 1);
  });
});

// ---------------------------------------------------------------- AC-2

const VALID_ADDS: Array<{ domain: string; answer: string }> = [
  { domain: 'nas.example.com', answer: '192.0.2.10' },
  { domain: '*.example.com', answer: '2001:db8::1' },
  { domain: 'alias.example.com', answer: 'target.example.org' },
  { domain: 'v4only.example.com', answer: 'A' },
  { domain: 'v6only.example.com', answer: 'AAAA' },
];

test('AC-2: POST with Sync forwards {domain, answer} to rewrite/add on the origin only, then syncs', async () => {
  await withSetup({ originId: 'dns2', sync: true }, async ({ app, dns1, dns2, syncCalls }) => {
    const res = await app.inject({ method: 'POST', url: URL_, payload: { domain: 'nas.example.com', answer: '192.0.2.10' } });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { results: [{ server: 'dns2', name: 'DNS2', ok: true }], synced: true, syncError: null });
    assert.deepEqual(writeCalls(dns2), [
      { method: 'POST', path: '/control/rewrite/add', body: { domain: 'nas.example.com', answer: '192.0.2.10' } },
    ]);
    assert.deepEqual(writeCalls(dns1), []);
    assert.equal(syncCalls(), 1);
  });
});

test('AC-2: POST accepts wildcard domains and IPv4, IPv6, domain, A and AAAA answers', async () => {
  for (const entry of VALID_ADDS) {
    await withSetup({ originId: 'dns1', sync: true }, async ({ app, dns1 }) => {
      const res = await app.inject({ method: 'POST', url: URL_, payload: entry });
      assert.equal(res.statusCode, 200, `${entry.domain} -> ${entry.answer}: ${res.body}`);
      assert.deepEqual(writeCalls(dns1), [{ method: 'POST', path: '/control/rewrite/add', body: entry }]);
    });
  }
});

test('AC-2: POST without Sync writes to every server and does not sync', async () => {
  await withSetup({ originId: 'dns1', sync: false }, async ({ app, dns1, dns2, syncCalls }) => {
    const entry = { domain: '*.example.com', answer: '192.0.2.20' };
    const res = await app.inject({ method: 'POST', url: URL_, payload: entry });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), {
      results: [
        { server: 'dns1', name: 'DNS1', ok: true },
        { server: 'dns2', name: 'DNS2', ok: true },
      ],
      synced: false,
      syncError: null,
    });
    for (const ag of [dns1, dns2]) assert.deepEqual(writeCalls(ag), [{ method: 'POST', path: '/control/rewrite/add', body: entry }]);
    assert.equal(syncCalls(), 0);
  });
});

test('AC-2: POST forwards only domain and answer to AdGuard', async () => {
  await withSetup({ originId: 'dns1', sync: true }, async ({ app, dns1 }) => {
    const res = await app.inject({
      method: 'POST',
      url: URL_,
      payload: { domain: 'nas.example.com', answer: '192.0.2.30', enabled: false, extra: 'x' },
    });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(writeCalls(dns1), [
      { method: 'POST', path: '/control/rewrite/add', body: { domain: 'nas.example.com', answer: '192.0.2.30' } },
    ]);
  });
});

const INVALID_ADDS: unknown[] = [
  {},
  { domain: 'nas.example.com' },
  { answer: '192.0.2.10' },
  { domain: '', answer: '192.0.2.10' },
  { domain: 'not a domain', answer: '192.0.2.10' },
  { domain: 'bad/domain.example.com', answer: '192.0.2.10' },
  { domain: 'nas.example.com', answer: '' },
  { domain: 'nas.example.com', answer: 'not an answer!' },
  { domain: 'nas.example.com', answer: '2001:db8::zz' },
  { domain: 42, answer: '192.0.2.10' },
  { domain: 'nas.example.com', answer: 42 },
];

test('AC-2: POST with invalid input answers 400 { error } without any AdGuard write or sync', async () => {
  for (const payload of INVALID_ADDS) {
    await withSetup({ originId: 'dns1', sync: true }, async ({ app, dns1, dns2, syncCalls }) => {
      const res = await app.inject({ method: 'POST', url: URL_, payload: payload as object });
      assert.equal(res.statusCode, 400, `expected 400 for ${JSON.stringify(payload)}, got ${res.statusCode}`);
      const body = res.json() as { error?: unknown };
      assert.equal(typeof body.error, 'string');
      assert.notEqual(body.error, '');
      assert.deepEqual(writeCalls(dns1), []);
      assert.deepEqual(writeCalls(dns2), []);
      assert.equal(syncCalls(), 0);
    });
  }
});

test('AC-2: an AdGuard 4xx on rewrite/add is answered with 400 and AdGuard\'s message', async () => {
  await withSetup({ originId: 'dns1', sync: true }, async ({ app, dns1, syncCalls }) => {
    dns1.failWith = { status: 400, text: 'rewrite already exists' };
    const res = await app.inject({ method: 'POST', url: URL_, payload: { domain: 'nas.example.com', answer: '192.0.2.10' } });
    assert.equal(res.statusCode, 400);
    const body = res.json() as { error: string };
    assert.deepEqual(Object.keys(body), ['error']);
    assert.match(body.error, /rewrite already exists/);
    assert.equal(syncCalls(), 0);
  });
});

// ---------------------------------------------------------------- AC-3

test('AC-3: PUT forwards {target, update} to rewrite/update on the origin, then syncs', async () => {
  const payload = {
    target: { domain: 'nas.example.com', answer: '192.0.2.10' },
    update: { domain: '*.nas.example.com', answer: '2001:db8::10' },
  };
  await withSetup({ originId: 'dns2', sync: true }, async ({ app, dns1, dns2, syncCalls }) => {
    const res = await app.inject({ method: 'PUT', url: URL_, payload });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { results: [{ server: 'dns2', name: 'DNS2', ok: true }], synced: true, syncError: null });
    assert.deepEqual(writeCalls(dns2), [{ method: 'PUT', path: '/control/rewrite/update', body: payload }]);
    assert.deepEqual(writeCalls(dns1), []);
    assert.equal(syncCalls(), 1);
  });
});

test('AC-3: PUT without Sync updates every server with the same payload', async () => {
  const payload = {
    target: { domain: 'v4only.example.com', answer: 'A' },
    update: { domain: 'v4only.example.com', answer: 'AAAA' },
  };
  await withSetup({ originId: 'dns1', sync: false }, async ({ app, dns1, dns2, syncCalls }) => {
    const res = await app.inject({ method: 'PUT', url: URL_, payload });
    assert.equal(res.statusCode, 200);
    for (const ag of [dns1, dns2]) assert.deepEqual(writeCalls(ag), [{ method: 'PUT', path: '/control/rewrite/update', body: payload }]);
    assert.equal(syncCalls(), 0);
  });
});

test('AC-3: PUT with an invalid target or update answers 400 without any AdGuard write', async () => {
  const ok = { domain: 'nas.example.com', answer: '192.0.2.10' };
  const bad: unknown[] = [
    {},
    { target: ok },
    { update: ok },
    { target: ok, update: { domain: 'not a domain', answer: '192.0.2.11' } },
    { target: ok, update: { domain: 'nas.example.com', answer: 'not an answer!' } },
    { target: { domain: '', answer: '192.0.2.10' }, update: ok },
    { target: { domain: 'nas.example.com' }, update: ok },
  ];
  for (const payload of bad) {
    await withSetup({ originId: 'dns1', sync: true }, async ({ app, dns1, dns2, syncCalls }) => {
      const res = await app.inject({ method: 'PUT', url: URL_, payload: payload as object });
      assert.equal(res.statusCode, 400, `expected 400 for ${JSON.stringify(payload)}, got ${res.statusCode}`);
      assert.equal(typeof (res.json() as { error?: unknown }).error, 'string');
      assert.deepEqual(writeCalls(dns1), []);
      assert.deepEqual(writeCalls(dns2), []);
      assert.equal(syncCalls(), 0);
    });
  }
});

// ---------------------------------------------------------------- AC-4

test('AC-4: DELETE forwards {domain, answer} to rewrite/delete on the origin, then syncs', async () => {
  const entry = { domain: '*.example.com', answer: '2001:db8::5' };
  await withSetup({ originId: 'dns2', sync: true }, async ({ app, dns1, dns2, syncCalls }) => {
    const res = await app.inject({ method: 'DELETE', url: URL_, payload: entry });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { results: [{ server: 'dns2', name: 'DNS2', ok: true }], synced: true, syncError: null });
    assert.deepEqual(writeCalls(dns2), [{ method: 'POST', path: '/control/rewrite/delete', body: entry }]);
    assert.deepEqual(writeCalls(dns1), []);
    assert.equal(syncCalls(), 1);
  });
});

test('AC-4: DELETE without Sync deletes on every server and does not sync', async () => {
  const entry = { domain: 'alias.example.com', answer: 'target.example.org' };
  await withSetup({ originId: 'dns1', sync: false }, async ({ app, dns1, dns2, syncCalls }) => {
    const res = await app.inject({ method: 'DELETE', url: URL_, payload: entry });
    assert.equal(res.statusCode, 200);
    for (const ag of [dns1, dns2]) assert.deepEqual(writeCalls(ag), [{ method: 'POST', path: '/control/rewrite/delete', body: entry }]);
    assert.equal(syncCalls(), 0);
  });
});

test('AC-4: DELETE with invalid input answers 400 without any AdGuard write', async () => {
  const bad: unknown[] = [{}, { domain: 'nas.example.com' }, { domain: 'not a domain', answer: '192.0.2.10' }, { domain: 'nas.example.com', answer: '' }];
  for (const payload of bad) {
    await withSetup({ originId: 'dns1', sync: true }, async ({ app, dns1, dns2, syncCalls }) => {
      const res = await app.inject({ method: 'DELETE', url: URL_, payload: payload as object });
      assert.equal(res.statusCode, 400, `expected 400 for ${JSON.stringify(payload)}, got ${res.statusCode}`);
      assert.equal(typeof (res.json() as { error?: unknown }).error, 'string');
      assert.deepEqual(writeCalls(dns1), []);
      assert.deepEqual(writeCalls(dns2), []);
      assert.equal(syncCalls(), 0);
    });
  }
});
