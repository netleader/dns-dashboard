import assert from 'node:assert/strict';
import { type IncomingMessage, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import Fastify from 'fastify';
import { AdGuardClient } from '../src/adguard/client.ts';
import type { Poller, ServerState } from '../src/poller.ts';
import { registerApi } from '../src/routes/api.ts';

// Public interface this ticket asks for:
//   GET /api/settings/access -> { allowed_clients, disallowed_clients, blocked_hosts } read from the origin.
//   PUT /api/settings/access { allowed_clients, disallowed_clients, blocked_hosts, confirmAllowlist? }
//     -> POST /control/access/set with exactly the three lists, via the #25 settings write helper.
// The AdGuard servers are faked at the HTTP boundary (real AdGuardClient against a local HTTP server).

// ---------------------------------------------------------------- fake AdGuard HTTP servers

interface Lists {
  allowed_clients: string[] | null;
  disallowed_clients: string[] | null;
  blocked_hosts: string[] | null;
}

interface FakeAdGuard {
  id: string;
  name: string;
  lists: Lists;
  /** Bodies received on POST /control/access/set. */
  sets: unknown[];
  /** Every request as "METHOD path". */
  requests: string[];
  /** When set, POST /control/access/set answers with this status and text. */
  failSet?: { status: number; text: string };
}

type Started = { fake: FakeAdGuard; close: () => Promise<void>; url: string };

async function startFake(fake: FakeAdGuard): Promise<Started> {
  const srv = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const path = (req.url ?? '/').split('?')[0];
      fake.requests.push(`${req.method} ${path}`);
      if (req.method === 'GET' && path === '/control/access/list') {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(fake.lists));
        return;
      }
      if (req.method === 'POST' && path === '/control/access/set') {
        if (fake.failSet) {
          res.writeHead(fake.failSet.status, { 'Content-Type': 'text/plain' }).end(fake.failSet.text);
          return;
        }
        const body = JSON.parse(raw) as Lists;
        fake.sets.push(body);
        fake.lists = body;
        res.writeHead(200, { 'Content-Type': 'text/plain' }).end('OK');
        return;
      }
      res.writeHead(404).end('404 page not found');
    });
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address() as AddressInfo;
  return {
    fake,
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => srv.close(() => resolve())),
  };
}

function fake(id: string, name: string, lists?: Partial<Lists>): FakeAdGuard {
  return {
    id,
    name,
    lists: { allowed_clients: [], disallowed_clients: [], blocked_hosts: [], ...lists },
    sets: [],
    requests: [],
  };
}

async function setup(opts: { fakes: FakeAdGuard[]; originId: string; sync: boolean }) {
  const started = await Promise.all(opts.fakes.map(startFake));
  const servers: ServerState[] = started.map((s) => {
    const cfg = { id: s.fake.id, name: s.fake.name, url: s.url, color: '#fff' };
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
  } as unknown as Poller;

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
  return {
    app,
    syncCalls: () => syncCalls,
    async close() {
      await app.close();
      await Promise.all(started.map((s) => s.close()));
    },
  };
}

const TWO = () => [fake('dns1', 'DNS1'), fake('dns2', 'DNS2')];
const setCalls = (f: FakeAdGuard) => f.requests.filter((r) => r === 'POST /control/access/set').length;

const VALID = {
  allowed_clients: [] as string[],
  disallowed_clients: ['192.0.2.10', '2001:db8::1', '198.51.100.0/24', '2001:db8::/32', 'laptop-1'],
  blocked_hosts: ['ads.example.com', '||tracker.example.net^'],
};

// ---------------------------------------------------------------- AC-1

test('AC-1: GET /api/settings/access returns the three lists read from the origin', async () => {
  const dns1 = fake('dns1', 'DNS1', { allowed_clients: ['192.0.2.99'], disallowed_clients: [], blocked_hosts: ['wrong.example.com'] });
  const dns2 = fake('dns2', 'DNS2', {
    allowed_clients: ['192.0.2.1', '2001:db8::/48', 'kids-tablet'],
    disallowed_clients: ['198.51.100.7'],
    blocked_hosts: ['version.bind', 'id.server', 'ads.example.com'],
  });
  // Origin is deliberately not the first server.
  const env = await setup({ fakes: [dns1, dns2], originId: 'dns2', sync: true });
  try {
    const res = await env.app.inject({ method: 'GET', url: '/api/settings/access' });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), {
      allowed_clients: ['192.0.2.1', '2001:db8::/48', 'kids-tablet'],
      disallowed_clients: ['198.51.100.7'],
      blocked_hosts: ['version.bind', 'id.server', 'ads.example.com'],
    });
    assert.ok(dns2.requests.includes('GET /control/access/list'));
    assert.ok(!dns1.requests.includes('GET /control/access/list'), 'only the origin is read');
    assert.equal(setCalls(dns1) + setCalls(dns2), 0, 'a read never writes');
  } finally {
    await env.close();
  }
});

test('AC-1: GET /api/settings/access follows the configured origin', async () => {
  const dns1 = fake('dns1', 'DNS1', { allowed_clients: [], disallowed_clients: ['203.0.113.5'], blocked_hosts: ['one.example.org'] });
  const dns2 = fake('dns2', 'DNS2', { allowed_clients: [], disallowed_clients: ['203.0.113.6'], blocked_hosts: ['two.example.org'] });
  const env = await setup({ fakes: [dns1, dns2], originId: 'dns1', sync: false });
  try {
    const res = await env.app.inject({ method: 'GET', url: '/api/settings/access' });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { allowed_clients: [], disallowed_clients: ['203.0.113.5'], blocked_hosts: ['one.example.org'] });
  } finally {
    await env.close();
  }
});

// ---------------------------------------------------------------- AC-2

test('AC-2: with Sync, PUT forwards exactly the three lists to access/set on the origin only, then syncs', async () => {
  const fakes = TWO();
  const env = await setup({ fakes, originId: 'dns2', sync: true });
  try {
    const res = await env.app.inject({ method: 'PUT', url: '/api/settings/access', payload: VALID });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { results: [{ server: 'dns2', name: 'DNS2', ok: true }], synced: true, syncError: null });
    assert.deepEqual(fakes[1].sets, [VALID]);
    assert.deepEqual(fakes[0].sets, []);
    assert.equal(env.syncCalls(), 1);
  } finally {
    await env.close();
  }
});

test('AC-2: without Sync, PUT forwards the lists to access/set on every server and does not sync', async () => {
  const fakes = TWO();
  const body = {
    allowed_clients: [],
    disallowed_clients: ['203.0.113.0/24', 'phone-anna'],
    blocked_hosts: ['*.example.org'],
  };
  const env = await setup({ fakes, originId: 'dns1', sync: false });
  try {
    const res = await env.app.inject({ method: 'PUT', url: '/api/settings/access', payload: body });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), {
      results: [
        { server: 'dns1', name: 'DNS1', ok: true },
        { server: 'dns2', name: 'DNS2', ok: true },
      ],
      synced: false,
      syncError: null,
    });
    assert.deepEqual(fakes[0].sets, [body]);
    assert.deepEqual(fakes[1].sets, [body]);
    assert.equal(env.syncCalls(), 0);
  } finally {
    await env.close();
  }
});

test('AC-2: empty lists are forwarded as empty lists (clearing everything)', async () => {
  const fakes = [fake('dns1', 'DNS1', { disallowed_clients: ['192.0.2.3'], blocked_hosts: ['ads.example.com'] }), fake('dns2', 'DNS2')];
  const empty = { allowed_clients: [], disallowed_clients: [], blocked_hosts: [] };
  const env = await setup({ fakes, originId: 'dns1', sync: true });
  try {
    const res = await env.app.inject({ method: 'PUT', url: '/api/settings/access', payload: empty });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(fakes[0].sets, [empty]);
  } finally {
    await env.close();
  }
});

const INVALID: Array<[string, Record<string, unknown>]> = [
  ['a client entry with spaces', { ...VALID, disallowed_clients: ['not a client'] }],
  ['a client entry with an invalid CIDR prefix', { ...VALID, disallowed_clients: ['192.0.2.0/33'] }],
  ['a client entry with an invalid IPv4 address', { ...VALID, disallowed_clients: ['192.0.2.256'] }],
  ['a client entry with illegal characters', { ...VALID, disallowed_clients: ['laptop!'] }],
  ['an empty client entry', { ...VALID, disallowed_clients: ['192.0.2.10', ''] }],
  ['a non-string client entry', { ...VALID, disallowed_clients: [42] }],
  ['an invalid entry in allowed_clients (confirmed)', { ...VALID, allowed_clients: ['192.0.2.1', 'bad entry'], confirmAllowlist: true }],
  ['an empty host entry', { ...VALID, blocked_hosts: ['ads.example.com', ''] }],
  ['a whitespace-only host entry', { ...VALID, blocked_hosts: ['   '] }],
  ['a non-string host entry', { ...VALID, blocked_hosts: [null] }],
  ['a list that is not an array', { ...VALID, blocked_hosts: 'ads.example.com' }],
  ['a missing list', { allowed_clients: [], disallowed_clients: [] }],
];

for (const [what, payload] of INVALID) {
  test(`AC-2: ${what} is answered with 400 and nothing is written`, async () => {
    const fakes = TWO();
    const env = await setup({ fakes, originId: 'dns1', sync: false });
    try {
      const res = await env.app.inject({ method: 'PUT', url: '/api/settings/access', payload });
      assert.equal(res.statusCode, 400);
      const json = res.json() as { error?: unknown };
      assert.equal(typeof json.error, 'string');
      assert.notEqual((json.error as string).trim(), '');
      assert.equal(setCalls(fakes[0]) + setCalls(fakes[1]), 0);
      assert.equal(env.syncCalls(), 0);
    } finally {
      await env.close();
    }
  });
}

test('AC-2: an AdGuard 4xx from access/set is answered with 400 and AdGuard\'s message', async () => {
  const fakes = TWO();
  fakes[0].failSet = { status: 400, text: 'duplicate client 192.0.2.10' };
  const env = await setup({ fakes, originId: 'dns1', sync: true });
  try {
    const res = await env.app.inject({ method: 'PUT', url: '/api/settings/access', payload: VALID });
    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.json(), { error: '400 Bad Request: duplicate client 192.0.2.10' });
    assert.equal(env.syncCalls(), 0);
  } finally {
    await env.close();
  }
});

// ---------------------------------------------------------------- AC-3

const ALLOW = {
  allowed_clients: ['192.0.2.0/24', '2001:db8::5', 'dashboard-host'],
  disallowed_clients: [] as string[],
  blocked_hosts: ['ads.example.com'],
};

for (const [what, extra] of [
  ['without confirmAllowlist', {}],
  ['with confirmAllowlist: false', { confirmAllowlist: false }],
  ['with confirmAllowlist: "true" (string, not boolean)', { confirmAllowlist: 'true' }],
] as const) {
  test(`AC-3: a non-empty allowed_clients list ${what} is answered with 400 and a clear message, nothing written`, async () => {
    const fakes = TWO();
    const env = await setup({ fakes, originId: 'dns1', sync: true });
    try {
      const res = await env.app.inject({ method: 'PUT', url: '/api/settings/access', payload: { ...ALLOW, ...extra } });
      assert.equal(res.statusCode, 400);
      const json = res.json() as { error?: unknown };
      assert.deepEqual(Object.keys(json), ['error']);
      assert.equal(typeof json.error, 'string');
      // The message must explain that the allowlist needs an explicit confirmation.
      assert.match(json.error as string, /confirm/i);
      assert.match(json.error as string, /allow/i);
      assert.equal(setCalls(fakes[0]) + setCalls(fakes[1]), 0);
      assert.equal(env.syncCalls(), 0);
    } finally {
      await env.close();
    }
  });
}

test('AC-3: a non-empty allowed_clients list with confirmAllowlist: true is written (flag not forwarded)', async () => {
  const fakes = TWO();
  const env = await setup({ fakes, originId: 'dns1', sync: true });
  try {
    const res = await env.app.inject({ method: 'PUT', url: '/api/settings/access', payload: { ...ALLOW, confirmAllowlist: true } });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { results: [{ server: 'dns1', name: 'DNS1', ok: true }], synced: true, syncError: null });
    assert.deepEqual(fakes[0].sets, [ALLOW]);
    assert.deepEqual(fakes[1].sets, []);
    assert.equal(env.syncCalls(), 1);
  } finally {
    await env.close();
  }
});

test('AC-3: an empty allowed_clients list needs no confirmation', async () => {
  const fakes = TWO();
  const env = await setup({ fakes, originId: 'dns2', sync: false });
  try {
    const res = await env.app.inject({ method: 'PUT', url: '/api/settings/access', payload: VALID });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(fakes[0].sets, [VALID]);
    assert.deepEqual(fakes[1].sets, [VALID]);
  } finally {
    await env.close();
  }
});
