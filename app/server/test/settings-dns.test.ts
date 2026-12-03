import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify, { type FastifyInstance } from 'fastify';
import type { AdGuardClient } from '../src/adguard/client.ts';
import { HttpError } from '../src/http.ts';
import type { Poller, ServerState } from '../src/poller.ts';
import { registerApi } from '../src/routes/api.ts';

// Ticket #32: DNS settings with upstream test.
//
// Production API these tests assume (to be created by the implementer):
//
//   AdGuardClient (src/adguard/client.ts)
//     dnsInfo()                 -> GET  /control/dns_info            (exists already)
//     setDnsConfig(body)        -> POST /control/dns_config          (body = partial AdGuard dns config)
//     testUpstreamDns(body)     -> POST /control/test_upstream_dns
//                                  body { upstream_dns, bootstrap_dns, fallback_dns, private_upstream }
//                                  resolves to AdGuard's map { "<upstream>": "OK" | "<error>" }
//
//   Routes (registered by registerApi in src/routes/api.ts)
//     GET  /api/settings/dns
//          200 with the origin's DNS settings: an object that has every field of the ticket at top level
//          (extra fields are allowed). Read from the origin only.
//     PUT  /api/settings/dns
//          body = partial DNS settings using the AdGuard field names.
//          Validation errors           -> 400 { error: string }, nothing written, no sync.
//          Upstream fields changed     -> origin's testUpstreamDns() first (local_ptr_upstreams is sent as
//                                         private_upstream). Any value !== 'OK' -> 400
//                                         { error: string, upstreams: <AdGuard's map, unchanged> }, no write.
//          Otherwise                   -> write via the #25 settings write helper (setDnsConfig with exactly the
//                                         provided fields; origin + sync, or every server without Sync);
//                                         200 { results, synced, syncError }; AdGuard 4xx -> 400 { error }.
//     POST /api/settings/dns/test-upstreams
//          body { upstream_dns: string[], bootstrap_dns?: string[], fallback_dns?: string[],
//                 local_ptr_upstreams?: string[] }
//          -> runs the origin's testUpstreamDns() and answers 200 with AdGuard's map as-is (even if some
//             upstreams failed). Never writes, never syncs.

// ---------------------------------------------------------------- fakes (no network)

type Log = string[];
type Json = Record<string, unknown>;

/** Every DNS field the ticket lists, as AdGuard's /control/dns_info returns them. */
const DNS_FIELDS = [
  'upstream_dns',
  'upstream_mode',
  'upstream_timeout',
  'bootstrap_dns',
  'fallback_dns',
  'local_ptr_upstreams',
  'use_private_ptr_resolvers',
  'resolve_clients',
  'cache_size',
  'cache_ttl_min',
  'cache_ttl_max',
  'cache_optimistic',
  'ratelimit',
  'ratelimit_subnet_len_ipv4',
  'ratelimit_subnet_len_ipv6',
  'ratelimit_whitelist',
  'blocking_mode',
  'blocking_ipv4',
  'blocking_ipv6',
  'blocked_response_ttl',
  'edns_cs_enabled',
  'edns_cs_use_custom',
  'edns_cs_custom_ip',
  'dnssec_enabled',
  'disable_ipv6',
] as const;

/** Origin settings: deliberately distinct values so a hardcoded or wrong-server answer is caught. */
function originInfo(): Json {
  return {
    upstream_dns: ['https://dns.example.com/dns-query', 'tls://192.0.2.53'],
    upstream_mode: 'parallel',
    upstream_timeout: 7,
    bootstrap_dns: ['192.0.2.10', '192.0.2.11'],
    fallback_dns: ['192.0.2.20'],
    local_ptr_upstreams: ['192.0.2.1'],
    use_private_ptr_resolvers: true,
    resolve_clients: false,
    cache_size: 4_194_304,
    cache_ttl_min: 30,
    cache_ttl_max: 86_400,
    cache_optimistic: true,
    ratelimit: 37,
    ratelimit_subnet_len_ipv4: 23,
    ratelimit_subnet_len_ipv6: 55,
    ratelimit_whitelist: ['192.0.2.99'],
    blocking_mode: 'custom_ip',
    blocking_ipv4: '192.0.2.250',
    blocking_ipv6: '2001:db8::250',
    blocked_response_ttl: 13,
    edns_cs_enabled: true,
    edns_cs_use_custom: true,
    edns_cs_custom_ip: '192.0.2.77',
    dnssec_enabled: true,
    disable_ipv6: true,
    protection_enabled: true,
  };
}

/** Non-origin settings: every value differs from originInfo(). */
function otherInfo(): Json {
  return {
    upstream_dns: ['tls://other.example.net'],
    upstream_mode: 'load_balance',
    upstream_timeout: 10,
    bootstrap_dns: ['198.51.100.1'],
    fallback_dns: [],
    local_ptr_upstreams: [],
    use_private_ptr_resolvers: false,
    resolve_clients: true,
    cache_size: 1000,
    cache_ttl_min: 0,
    cache_ttl_max: 0,
    cache_optimistic: false,
    ratelimit: 20,
    ratelimit_subnet_len_ipv4: 24,
    ratelimit_subnet_len_ipv6: 56,
    ratelimit_whitelist: [],
    blocking_mode: 'default',
    blocking_ipv4: '',
    blocking_ipv6: '',
    blocked_response_ttl: 10,
    edns_cs_enabled: false,
    edns_cs_use_custom: false,
    edns_cs_custom_ip: '',
    dnssec_enabled: false,
    disable_ipv6: false,
    protection_enabled: true,
  };
}

interface FakeServer {
  id: string;
  name: string;
  info: Json;
  /** Thrown by setDnsConfig when set. */
  writeFails?: unknown;
  /** Result of testUpstreamDns (or thrown when it is an Error). Default: every tested upstream is OK. */
  testResult?: Record<string, string> | Error;
  /** Bodies received by setDnsConfig / testUpstreamDns. */
  writes: Json[];
  tests: Json[];
}

function server(id: string, name: string, info: Json, extra: Partial<FakeServer> = {}): FakeServer {
  return { id, name, info, writes: [], tests: [], ...extra };
}

function fakeClient(srv: FakeServer, log: Log) {
  const client = {
    async dnsInfo() {
      log.push(`read:${srv.id}`);
      return structuredClone(srv.info);
    },
    async setDnsConfig(body: Json) {
      log.push(`write:${srv.id}`);
      srv.writes.push(structuredClone(body));
      if (srv.writeFails) throw srv.writeFails;
      Object.assign(srv.info, body);
      return 'OK';
    },
    async testUpstreamDns(body: Json) {
      log.push(`test:${srv.id}`);
      srv.tests.push(structuredClone(body));
      if (srv.testResult instanceof Error) throw srv.testResult;
      if (srv.testResult) return { ...srv.testResult };
      const all = ['upstream_dns', 'bootstrap_dns', 'fallback_dns', 'private_upstream'].flatMap((k) =>
        Array.isArray(body[k]) ? (body[k] as string[]) : [],
      );
      return Object.fromEntries(all.map((u) => [u, 'OK']));
    },
  };
  return client as unknown as AdGuardClient;
}

function fakePoller(opts: { servers: FakeServer[]; originId: string; sync: boolean }) {
  const log: Log = [];
  const servers: ServerState[] = opts.servers.map((s) => ({
    cfg: { id: s.id, name: s.name, url: `http://${s.id}.invalid`, color: '#fff' },
    client: fakeClient(s, log),
    online: true,
    dnsSamples: [],
    dnsInfo: structuredClone(s.info) as unknown as ServerState['dnsInfo'],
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
    },
  };
  return { poller: poller as unknown as Poller, log, syncCalls: () => syncCalls };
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

/** dns1 = non-origin, dns2 = origin (deliberately not the first server). */
function setup(opts: { sync: boolean; origin?: Partial<FakeServer>; other?: Partial<FakeServer> }) {
  const dns1 = server('dns1', 'DNS1', otherInfo(), opts.other);
  const dns2 = server('dns2', 'DNS2', originInfo(), opts.origin);
  const fake = fakePoller({ servers: [dns1, dns2], originId: 'dns2', sync: opts.sync });
  return { dns1, dns2, ...fake };
}

const writesIn = (log: Log) => log.filter((e) => e.startsWith('write:'));
const relevant = (log: Log) => log.filter((e) => !e.startsWith('read:'));

async function put(app: FastifyInstance, payload: Json) {
  return app.inject({ method: 'PUT', url: '/api/settings/dns', payload });
}

// ---------------------------------------------------------------- AC-1

test('AC-1: GET /api/settings/dns returns every listed DNS field with the origin\'s values', async () => {
  const { poller, log } = setup({ sync: true });
  const app = await apiApp(poller);
  try {
    const res = await app.inject({ method: 'GET', url: '/api/settings/dns' });
    assert.equal(res.statusCode, 200);
    const body = res.json() as Json;
    const expected = originInfo();
    for (const field of DNS_FIELDS) {
      assert.ok(field in body, `missing field ${field}`);
      assert.deepEqual(body[field], expected[field], `field ${field}`);
    }
    // Reads come from the origin, never from the other server; reading writes nothing.
    assert.ok(!log.includes('read:dns1'));
    assert.deepEqual(writesIn(log), []);
  } finally {
    await app.close();
  }
});

test('AC-1: GET /api/settings/dns follows the origin when another server is the origin', async () => {
  const dns1 = server('dns1', 'DNS1', originInfo());
  const dns2 = server('dns2', 'DNS2', otherInfo());
  const { poller, log } = fakePoller({ servers: [dns1, dns2], originId: 'dns1', sync: false });
  const app = await apiApp(poller);
  try {
    const res = await app.inject({ method: 'GET', url: '/api/settings/dns' });
    assert.equal(res.statusCode, 200);
    const body = res.json() as Json;
    for (const field of DNS_FIELDS) assert.deepEqual(body[field], originInfo()[field], `field ${field}`);
    assert.ok(!log.includes('read:dns2'));
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------- AC-2

test('AC-2: with Sync, a valid partial body reaches dns_config on the origin only with exactly the provided fields', async () => {
  const { dns1, dns2, poller, log, syncCalls } = setup({ sync: true });
  const app = await apiApp(poller);
  try {
    const payload = { cache_size: 8192, cache_ttl_min: 60, cache_ttl_max: 3600, dnssec_enabled: false, ratelimit: 0 };
    const res = await put(app, payload);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { results: [{ server: 'dns2', name: 'DNS2', ok: true }], synced: true, syncError: null });
    assert.deepEqual(dns2.writes, [payload]);
    assert.deepEqual(dns1.writes, []);
    assert.equal(syncCalls(), 1);
    const r = relevant(log).filter((e) => !e.startsWith('test:'));
    assert.deepEqual(r, ['write:dns2', 'sync']);
  } finally {
    await app.close();
  }
});

test('AC-2: without Sync, every server receives exactly the provided fields and no sync runs', async () => {
  const { dns1, dns2, poller, syncCalls } = setup({ sync: false });
  const app = await apiApp(poller);
  try {
    const payload = { blocking_mode: 'nxdomain', blocked_response_ttl: 60, upstream_mode: 'fastest_addr' };
    const res = await put(app, payload);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), {
      results: [
        { server: 'dns1', name: 'DNS1', ok: true },
        { server: 'dns2', name: 'DNS2', ok: true },
      ],
      synced: false,
      syncError: null,
    });
    assert.deepEqual(dns1.writes, [payload]);
    assert.deepEqual(dns2.writes, [payload]);
    assert.equal(syncCalls(), 0);
  } finally {
    await app.close();
  }
});

test('AC-2: custom_ip blocking with valid IPv4/IPv6 addresses and a valid EDNS custom IP is accepted', async () => {
  const { dns2, poller } = setup({ sync: true });
  const app = await apiApp(poller);
  try {
    const payload = {
      blocking_mode: 'custom_ip',
      blocking_ipv4: '192.0.2.1',
      blocking_ipv6: '2001:db8::1',
      edns_cs_use_custom: true,
      edns_cs_custom_ip: '2001:db8::77',
      upstream_timeout: 1,
      upstream_mode: 'load_balance',
    };
    const res = await put(app, payload);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(dns2.writes, [payload]);
  } finally {
    await app.close();
  }
});

const INVALID: Array<[string, Json]> = [
  ['negative cache size', { cache_size: -1 }],
  ['ttl_min greater than ttl_max', { cache_ttl_min: 600, cache_ttl_max: 60 }],
  ['zero upstream timeout', { upstream_timeout: 0 }],
  ['negative upstream timeout', { upstream_timeout: -5 }],
  ['unknown upstream_mode', { upstream_mode: 'random' }],
  ['unknown blocking_mode', { blocking_mode: 'drop' }],
  ['invalid custom IPv4', { blocking_mode: 'custom_ip', blocking_ipv4: '999.0.2.1', blocking_ipv6: '2001:db8::1' }],
  ['IPv6 given as custom IPv4', { blocking_mode: 'custom_ip', blocking_ipv4: '2001:db8::1', blocking_ipv6: '2001:db8::1' }],
  ['invalid custom IPv6', { blocking_mode: 'custom_ip', blocking_ipv4: '192.0.2.1', blocking_ipv6: 'not-an-ip' }],
  ['invalid EDNS custom IP', { edns_cs_use_custom: true, edns_cs_custom_ip: '192.0.2' }],
];

for (const [name, payload] of INVALID) {
  test(`AC-2: ${name} answers 400 { error } without writing`, async () => {
    for (const sync of [true, false]) {
      const { dns1, dns2, poller, log, syncCalls } = setup({ sync });
      const app = await apiApp(poller);
      try {
        const res = await put(app, payload);
        assert.equal(res.statusCode, 400, `sync=${sync}`);
        const body = res.json() as Json;
        assert.equal(typeof body.error, 'string');
        assert.notEqual(body.error, '');
        assert.deepEqual(writesIn(log), []);
        assert.deepEqual(dns1.writes, []);
        assert.deepEqual(dns2.writes, []);
        assert.equal(syncCalls(), 0);
      } finally {
        await app.close();
      }
    }
  });
}

test('AC-2: an AdGuard 4xx from dns_config on the origin becomes 400 with AdGuard\'s message, no sync', async () => {
  const message = '400 Bad Request: cache size is too large';
  const { poller, syncCalls } = setup({ sync: true, origin: { writeFails: new HttpError(400, message) } });
  const app = await apiApp(poller);
  try {
    const res = await put(app, { cache_size: 2_000_000_000 });
    assert.equal(res.statusCode, 400);
    assert.deepEqual(res.json(), { error: message });
    assert.equal(syncCalls(), 0);
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------- AC-3

test('AC-3: changed upstream_dns is tested on the origin first, then written and synced when all are OK', async () => {
  const { dns2, poller, log } = setup({ sync: true });
  const app = await apiApp(poller);
  try {
    const upstreams = ['https://new.example.com/dns-query', 'quic://192.0.2.54'];
    const res = await put(app, { upstream_dns: upstreams });
    assert.equal(res.statusCode, 200);
    assert.equal(dns2.tests.length >= 1, true);
    assert.deepEqual(dns2.tests[0].upstream_dns, upstreams);
    assert.deepEqual(relevant(log).filter((e) => e !== 'test:dns1'), ['test:dns2', 'write:dns2', 'sync']);
    assert.deepEqual(dns2.writes, [{ upstream_dns: upstreams }]);
  } finally {
    await app.close();
  }
});

test('AC-3: a failing upstream answers 400 with AdGuard\'s per-upstream results and writes nothing', async () => {
  const results = {
    'https://new.example.com/dns-query': 'OK',
    'tls://192.0.2.53': 'couldn\'t communicate with upstream: i/o timeout',
  };
  for (const sync of [true, false]) {
    const { dns1, dns2, poller, log, syncCalls } = setup({ sync, origin: { testResult: results }, other: { testResult: results } });
    const app = await apiApp(poller);
    try {
      const res = await put(app, { upstream_dns: Object.keys(results), cache_size: 1024 });
      assert.equal(res.statusCode, 400, `sync=${sync}`);
      const body = res.json() as Json;
      assert.equal(typeof body.error, 'string');
      assert.deepEqual(body.upstreams, results);
      assert.ok(log.includes('test:dns2'), 'origin was tested');
      assert.deepEqual(writesIn(log), []);
      assert.deepEqual(dns1.writes, []);
      assert.deepEqual(dns2.writes, []);
      assert.equal(syncCalls(), 0);
    } finally {
      await app.close();
    }
  }
});

for (const field of ['bootstrap_dns', 'fallback_dns', 'local_ptr_upstreams'] as const) {
  test(`AC-3: a changed ${field} is tested first and a non-OK result blocks the write`, async () => {
    const value = ['192.0.2.200'];
    const results = { '192.0.2.200': 'dial udp 192.0.2.200:53: connection refused' };
    const { dns2, poller, log, syncCalls } = setup({ sync: true, origin: { testResult: results } });
    const app = await apiApp(poller);
    try {
      const res = await put(app, { [field]: value });
      assert.equal(res.statusCode, 400);
      assert.deepEqual((res.json() as Json).upstreams, results);
      assert.equal(dns2.tests.length >= 1, true);
      const sentAs = field === 'local_ptr_upstreams' ? 'private_upstream' : field;
      assert.deepEqual(dns2.tests[0][sentAs], value);
      assert.deepEqual(writesIn(log), []);
      assert.equal(syncCalls(), 0);
    } finally {
      await app.close();
    }
  });
}

test('AC-3: when test_upstream_dns itself is rejected with a 4xx, nothing is written', async () => {
  const { poller, log, syncCalls } = setup({
    sync: true,
    origin: { testResult: new HttpError(400, '400 Bad Request: wrong upstream format "nope://x"') },
  });
  const app = await apiApp(poller);
  try {
    const res = await put(app, { upstream_dns: ['nope://x'] });
    assert.equal(res.statusCode, 400);
    assert.equal(typeof (res.json() as Json).error, 'string');
    assert.deepEqual(writesIn(log), []);
    assert.equal(syncCalls(), 0);
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------- AC-4

test('AC-4: POST /api/settings/dns/test-upstreams returns AdGuard\'s per-upstream result from the origin', async () => {
  const results = {
    'https://dns.example.com/dns-query': 'OK',
    'tls://192.0.2.53': 'couldn\'t communicate with upstream: i/o timeout',
    '192.0.2.10': 'OK',
  };
  const { dns1, dns2, poller, log, syncCalls } = setup({ sync: true, origin: { testResult: results } });
  const app = await apiApp(poller);
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/api/settings/dns/test-upstreams',
      payload: { upstream_dns: ['https://dns.example.com/dns-query', 'tls://192.0.2.53'], bootstrap_dns: ['192.0.2.10'] },
    });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), results);
    assert.equal(dns2.tests.length, 1);
    assert.deepEqual(dns2.tests[0].upstream_dns, ['https://dns.example.com/dns-query', 'tls://192.0.2.53']);
    assert.deepEqual(dns2.tests[0].bootstrap_dns, ['192.0.2.10']);
    assert.deepEqual(dns1.tests, []);
    assert.deepEqual(writesIn(log), []);
    assert.equal(syncCalls(), 0);
  } finally {
    await app.close();
  }
});

test('AC-4: the test route passes the upstream lines through and reflects a different AdGuard answer', async () => {
  const results = { 'tls://dns.example.org': 'OK' };
  const { dns2, poller, log } = setup({ sync: false, origin: { testResult: results } });
  const app = await apiApp(poller);
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/api/settings/dns/test-upstreams',
      payload: { upstream_dns: ['tls://dns.example.org'] },
    });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), results);
    assert.deepEqual(dns2.tests[0].upstream_dns, ['tls://dns.example.org']);
    assert.deepEqual(writesIn(log), []);
  } finally {
    await app.close();
  }
});
