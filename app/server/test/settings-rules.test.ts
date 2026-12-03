import assert from 'node:assert/strict';
import { type IncomingMessage, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import Fastify, { type FastifyInstance } from 'fastify';
import { AdGuardClient } from '../src/adguard/client.ts';
import type { Poller, ServerState } from '../src/poller.ts';
import { registerApi } from '../src/routes/api.ts';

// Ticket #28: custom filtering rules editor.
//   GET /api/settings/rules -> { rules: string[] } read live from the origin's GET /control/filtering/status (user_rules).
//   PUT /api/settings/rules { rules: string[] } -> POST /control/filtering/set_rules { rules } via the #25 write helper
//     (origin + sync, or every server without Sync). Trailing whitespace trimmed, empty lines kept, order kept.
//     400 without any write when `rules` is not an array of strings or has more than 50,000 lines.
// Only the AdGuard HTTP boundary is faked: real AdGuardClient instances talk to local in-process HTTP servers.

// ---------------------------------------------------------------- fake AdGuard (local HTTP)

interface Call {
  server: string;
  method: string;
  path: string;
  body: unknown;
}

interface FakeAdGuard {
  id: string;
  name: string;
  userRules: string[];
  url: string;
  close: () => Promise<void>;
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

async function fakeAdGuard(id: string, name: string, userRules: string[], calls: Call[]): Promise<FakeAdGuard> {
  const state = { id, name, userRules: [...userRules], url: '', close: async () => undefined } as FakeAdGuard;
  const srv = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const body = await readBody(req);
    const path = req.url ?? '/';
    calls.push({ server: id, method: req.method ?? 'GET', path, body });
    if (req.method === 'GET' && path === '/control/filtering/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({ enabled: true, interval: 24, filters: [], whitelist_filters: [], user_rules: state.userRules }),
      );
      return;
    }
    if (req.method === 'POST' && path === '/control/filtering/set_rules') {
      state.userRules = (body as { rules: string[] }).rules;
      res.writeHead(200, { 'Content-Type': 'text/plain' }).end('OK');
      return;
    }
    res.writeHead(404).end('404 page not found\n');
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address() as AddressInfo;
  state.url = `http://127.0.0.1:${port}`;
  state.close = () => new Promise<void>((resolve) => srv.close(() => resolve()));
  return state;
}

interface Env {
  app: FastifyInstance;
  servers: FakeAdGuard[];
  calls: Call[];
  syncCalls: () => number;
  refreshes: () => number;
  close: () => Promise<void>;
}

async function setup(opts: { rules: Record<string, string[]>; originId: string; sync: boolean }): Promise<Env> {
  const calls: Call[] = [];
  const servers: FakeAdGuard[] = [];
  for (const [id, rules] of Object.entries(opts.rules)) servers.push(await fakeAdGuard(id, id.toUpperCase(), rules, calls));

  const states: ServerState[] = servers.map((s) => {
    const cfg = { id: s.id, name: s.name, url: s.url, color: '#fff' };
    return { cfg, client: new AdGuardClient(cfg), online: true, dnsSamples: [] };
  });
  let syncCalls = 0;
  const poller = {
    servers: states,
    sync: { configured: opts.sync, reachable: opts.sync },
    server: (id: string) => states.find((s) => s.cfg.id === id),
    originId: () => opts.originId,
    async triggerSync() {
      syncCalls++;
      if (!opts.sync) throw new Error('AdGuard Home Sync is not configured');
    },
  } as unknown as Poller;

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

  return {
    app,
    servers,
    calls,
    syncCalls: () => syncCalls,
    refreshes: () => refreshes,
    close: async () => {
      await app.close();
      await Promise.all(servers.map((s) => s.close()));
    },
  };
}

const writes = (calls: Call[]) => calls.filter((c) => c.path === '/control/filtering/set_rules');

// ---------------------------------------------------------------- AC-1

test('AC-1: GET /api/settings/rules returns the origin user rules in AdGuard order', async () => {
  const originRules = ['||zeta.example^', '', '! a comment', '@@||alpha.example^$important', '||mid.example^'];
  // Origin is deliberately not the first server, and the other server has different rules.
  const env = await setup({ rules: { dns1: ['||other.example^'], dns2: originRules }, originId: 'dns2', sync: true });
  try {
    const res = await env.app.inject({ method: 'GET', url: '/api/settings/rules' });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { rules: originRules });
    // Read from the origin only, and nothing written.
    assert.deepEqual(
      env.calls.map((c) => [c.server, c.method, c.path]),
      [['dns2', 'GET', '/control/filtering/status']],
    );
    assert.equal(env.syncCalls(), 0);
  } finally {
    await env.close();
  }
});

test('AC-1: GET /api/settings/rules returns an empty list when the origin has no user rules', async () => {
  const env = await setup({ rules: { dns1: [], dns2: ['||x.example^'] }, originId: 'dns1', sync: false });
  try {
    const res = await env.app.inject({ method: 'GET', url: '/api/settings/rules' });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { rules: [] });
  } finally {
    await env.close();
  }
});

// ---------------------------------------------------------------- AC-2

test('AC-2: PUT /api/settings/rules with Sync sends exactly the lines to the origin set_rules, then syncs', async () => {
  const env = await setup({ rules: { dns1: ['keep-1'], dns2: ['old'] }, originId: 'dns2', sync: true });
  const input = ['||b.example^  ', '', '! comment\t', '  @@||a.example^', '', '||c.example^ \t '];
  const expected = ['||b.example^', '', '! comment', '  @@||a.example^', '', '||c.example^'];
  try {
    const res = await env.app.inject({ method: 'PUT', url: '/api/settings/rules', payload: { rules: input } });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { results: [{ server: 'dns2', name: 'DNS2', ok: true }], synced: true, syncError: null });

    const w = writes(env.calls);
    assert.equal(w.length, 1);
    assert.equal(w[0].server, 'dns2');
    assert.equal(w[0].method, 'POST');
    assert.deepEqual(w[0].body, { rules: expected });
    assert.deepEqual(env.servers[1].userRules, expected);
    assert.deepEqual(env.servers[0].userRules, ['keep-1']);
    assert.equal(env.syncCalls(), 1);
    assert.equal(env.refreshes(), 1);
  } finally {
    await env.close();
  }
});

test('AC-2: PUT /api/settings/rules without Sync writes the same lines to every server', async () => {
  const env = await setup({ rules: { dns1: ['a'], dns2: ['b'], dns3: ['c'] }, originId: 'dns1', sync: false });
  const input = ['||z.example^', '||y.example^   ', '', '', '||x.example^'];
  const expected = ['||z.example^', '||y.example^', '', '', '||x.example^'];
  try {
    const res = await env.app.inject({ method: 'PUT', url: '/api/settings/rules', payload: { rules: input } });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), {
      results: [
        { server: 'dns1', name: 'DNS1', ok: true },
        { server: 'dns2', name: 'DNS2', ok: true },
        { server: 'dns3', name: 'DNS3', ok: true },
      ],
      synced: false,
      syncError: null,
    });
    const w = writes(env.calls);
    assert.deepEqual(w.map((c) => c.server).sort(), ['dns1', 'dns2', 'dns3']);
    for (const c of w) assert.deepEqual(c.body, { rules: expected });
    assert.equal(env.syncCalls(), 0);
  } finally {
    await env.close();
  }
});

test('AC-2: PUT /api/settings/rules with an empty list clears the rules', async () => {
  const env = await setup({ rules: { dns1: ['x'], dns2: ['y'] }, originId: 'dns1', sync: true });
  try {
    const res = await env.app.inject({ method: 'PUT', url: '/api/settings/rules', payload: { rules: [] } });
    assert.equal(res.statusCode, 200);
    const w = writes(env.calls);
    assert.equal(w.length, 1);
    assert.deepEqual(w[0].body, { rules: [] });
  } finally {
    await env.close();
  }
});

test('AC-2: PUT /api/settings/rules accepts exactly 50,000 lines', async () => {
  const env = await setup({ rules: { dns1: [], dns2: [] }, originId: 'dns1', sync: true });
  const input = Array.from({ length: 50_000 }, (_, i) => `r${i} `);
  try {
    const res = await env.app.inject({ method: 'PUT', url: '/api/settings/rules', payload: { rules: input } });
    assert.equal(res.statusCode, 200);
    const w = writes(env.calls);
    assert.equal(w.length, 1);
    const sent = (w[0].body as { rules: string[] }).rules;
    assert.equal(sent.length, 50_000);
    assert.equal(sent[0], 'r0');
    assert.equal(sent[49_999], 'r49999');
  } finally {
    await env.close();
  }
});

// ---------------------------------------------------------------- AC-3

const INVALID_BODIES: Array<[string, unknown]> = [
  ['no body field', {}],
  ['rules is a string', { rules: '||a.example^\n||b.example^' }],
  ['rules is null', { rules: null }],
  ['rules is an object', { rules: { 0: '||a.example^' } }],
  ['rules contains a number', { rules: ['||a.example^', 42] }],
  ['rules contains null', { rules: ['||a.example^', null] }],
  ['rules contains an array', { rules: [['||a.example^']] }],
  ['body is an array', ['||a.example^']],
];

for (const [label, payload] of INVALID_BODIES) {
  test(`AC-3: PUT /api/settings/rules answers 400 without a write when ${label}`, async () => {
    const env = await setup({ rules: { dns1: ['keep'], dns2: ['keep'] }, originId: 'dns1', sync: false });
    try {
      const res = await env.app.inject({ method: 'PUT', url: '/api/settings/rules', payload: payload as object });
      assert.equal(res.statusCode, 400);
      const body = res.json() as { error?: unknown };
      assert.equal(typeof body.error, 'string');
      assert.notEqual(body.error, '');
      assert.deepEqual(writes(env.calls), []);
      assert.equal(env.syncCalls(), 0);
      assert.deepEqual(env.servers[0].userRules, ['keep']);
    } finally {
      await env.close();
    }
  });
}

test('AC-3: PUT /api/settings/rules answers 400 without a write for 50,001 lines', async () => {
  const env = await setup({ rules: { dns1: ['keep'], dns2: ['keep'] }, originId: 'dns1', sync: true });
  const input = Array.from({ length: 50_001 }, (_, i) => `r${i}`);
  try {
    const res = await env.app.inject({ method: 'PUT', url: '/api/settings/rules', payload: { rules: input } });
    assert.equal(res.statusCode, 400);
    const body = res.json() as { error?: unknown };
    assert.equal(typeof body.error, 'string');
    assert.deepEqual(writes(env.calls), []);
    assert.equal(env.syncCalls(), 0);
  } finally {
    await env.close();
  }
});
