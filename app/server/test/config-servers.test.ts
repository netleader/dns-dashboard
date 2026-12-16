import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import type { AgStats } from '../src/adguard/types.ts';
import { buildApp } from '../src/app.ts';
import { ConfigStore, type StoredConfig } from '../src/config-store.ts';
import { History } from '../src/db/history.ts';
import type { LogEntry } from '../src/querylog.ts';

// Ticket #60: servers, Sync and origin managed through the configuration API (server side of AC-6 to AC-9).
// Public interface used here (see also server/test/config-api.test.ts for #59):
//   buildApp({ env, dataDir, start: false, version }) from app/server/src/app.ts, driven with Fastify inject.
//   PATCH /api/config with `servers` (the complete new list) / `sync` (object or null) / `origin`.
//   AC-6: a server that a successful PATCH removes from `servers` also loses its rows in the history database
//     (<dataDir>/history.db + raw.db: hourly_stats, rollup, raw.queries), because its id may be reused later.
//     Other servers' rows stay as they are; a rejected PATCH (400) deletes nothing.
//   AC-7/AC-8: POST /api/config/test with { kind: 'adguard' | 'sync', url, username?, password?, serverId? }
//     -> HTTP 200 { ok: true, version } or HTTP 200 { ok: false, error } (never the password in the answer).
//     kind 'adguard' checks GET <url>/control/status with Basic Auth; `version` is the `version` AdGuard Home reports.
//     kind 'sync' checks GET <url>/api/v1/status of AdGuard Home Sync with Basic Auth.
//     Without `password` but with `serverId` the stored password of that server is used (with the given url/username).
//     Same authentication as the other /api routes.
//   AC-9: after PATCHing sync + origin, GET /api/overview reports `sync.configured: true` without a restart;
//     PATCH { sync: null } turns it back to false.
// Fake AdGuard Home / Sync servers listen on 127.0.0.1 ephemeral ports inside the tests; no real hosts.

type Res = LightMyRequestResponse;
type Json = Record<string, any>;

const dirs: string[] = [];
const open: Array<() => Promise<void>> = [];
after(async () => {
  for (const c of open.splice(0)) await c().catch(() => undefined);
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'dns-dashboard-config-servers-test-'));
  dirs.push(d);
  return d;
}

const AUTH = { username: 'dash-admin', password: 'pw-auth-K3v!' };

/** Three servers without sync: dns1, dns2, dns3. */
const BASE: StoredConfig = {
  servers: [
    { id: 'dns1', name: 'Alpha', url: 'http://192.0.2.11', username: 'admin1', password: 'pw-dns1-Lm4q', color: '#199e70' },
    { id: 'dns2', name: 'Beta', url: 'http://192.0.2.12', username: 'admin2', password: 'pw-dns2-Xc7t', color: '#9085e9' },
    { id: 'dns3', name: 'Gamma', url: 'http://192.0.2.13', color: '#e9a385' },
  ],
  origin: 'auto',
  pollInterval: 10,
  querylogPollInterval: 5,
  historyRawDays: 7,
  historyHourlyDays: 365,
  dnsProbeDomain: 'probe.example.com',
  dnsProbeInterval: 60,
  updateCheckUrl: 'https://releases.example.com/version.json',
  sessionDays: 30,
  logLevel: 'warn',
};

const clone = <T>(v: T): T => structuredClone(v);

function seed(dir: string, cfg: StoredConfig): void {
  const store = new ConfigStore(dir);
  store.save(clone(cfg));
  store.close();
}

function stored(dir: string): StoredConfig | undefined {
  const store = new ConfigStore(dir);
  try {
    return store.get();
  } finally {
    store.close();
  }
}

interface Started {
  app: FastifyInstance;
  dir: string;
  close: () => Promise<void>;
}

async function start(cfg: StoredConfig, dir = tempDir()): Promise<Started> {
  seed(dir, cfg);
  const built = await buildApp({ env: { DATA_DIR: dir } as NodeJS.ProcessEnv, dataDir: dir, start: false, version: '0.0.0-test' });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await built.close();
  };
  open.push(close);
  return { app: built.app, dir, close };
}

const basic = (username: string, password: string) =>
  `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`;

function jsonOf(res: Res): Json {
  assert.match(
    String(res.headers['content-type'] ?? ''),
    /^application\/json/,
    `expected JSON, got ${res.statusCode} ${String(res.headers['content-type'])}: ${res.body.slice(0, 300)}`,
  );
  return res.json() as Json;
}

async function getJson(app: FastifyInstance, url: string): Promise<Json> {
  const res = await app.inject({ method: 'GET', url });
  assert.equal(res.statusCode, 200, res.body);
  return jsonOf(res);
}

async function patchOk(app: FastifyInstance, body: unknown): Promise<Json> {
  const res = await app.inject({ method: 'PATCH', url: '/api/config', payload: body as object });
  assert.equal(res.statusCode, 200, res.body);
  return jsonOf(res);
}

async function testConnection(app: FastifyInstance, body: unknown, headers: Record<string, string> = {}): Promise<Res> {
  return app.inject({ method: 'POST', url: '/api/config/test', payload: body as object, headers });
}

/** POST /api/config/test must answer HTTP 200 with JSON either way. */
async function testResult(app: FastifyInstance, body: unknown, headers: Record<string, string> = {}): Promise<{ json: Json; raw: string }> {
  const res = await testConnection(app, body, headers);
  assert.equal(res.statusCode, 200, `POST /api/config/test must answer 200: ${res.statusCode} ${res.body.slice(0, 300)}`);
  return { json: jsonOf(res), raw: res.body };
}

function assertFailed(result: { json: Json; raw: string }, secrets: string[]) {
  assert.equal(result.json.ok, false, result.raw);
  assert.equal(typeof result.json.error, 'string', result.raw);
  assert.ok(result.json.error.trim() !== '', `error must be a non-empty message: ${result.raw}`);
  for (const s of secrets) assert.ok(!result.raw.includes(s), `the answer must not contain "${s}": ${result.raw}`);
}

// ---------------------------------------------------------------- fake AdGuard Home / Sync (loopback only)

interface Fake {
  url: string;
  /** Requests seen as "METHOD path". */
  requests: string[];
}

function sendJson(res: ServerResponse, body: unknown, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
}

/**
 * A fake AdGuard Home (`kind` adguard: GET /control/status) or AdGuard Home Sync (`kind` sync: GET /api/v1/status).
 * Every request needs Basic Auth with exactly `username:password`, otherwise 401.
 */
async function fake(kind: 'adguard' | 'sync', creds: { username: string; password: string }, version = 'v0.107.0'): Promise<Fake> {
  const requests: string[] = [];
  const expected = basic(creds.username, creds.password);
  const srv: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const path = (req.url ?? '/').split('?')[0];
    requests.push(`${req.method} ${path}`);
    if (req.headers.authorization !== expected) {
      res.writeHead(401, { 'Content-Type': 'text/plain' }).end('Unauthorized');
      return;
    }
    if (kind === 'adguard' && req.method === 'GET' && path === '/control/status') {
      return sendJson(res, {
        version,
        running: true,
        protection_enabled: true,
        dns_addresses: ['127.0.0.1'],
        dns_port: 53,
        http_port: 80,
        language: 'en',
      });
    }
    if (kind === 'sync' && req.method === 'GET' && path === '/api/v1/status') {
      return sendJson(res, {
        syncRunning: false,
        origin: { host: '192.0.2.11', url: 'http://192.0.2.11', status: 'success', protection_enabled: true },
        replicas: [{ host: '192.0.2.12', url: 'http://192.0.2.12', status: 'success', protection_enabled: true }],
      });
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('404 page not found');
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  open.push(() => new Promise<void>((resolve) => srv.close(() => resolve())));
  const { port } = srv.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, requests };
}

/** A loopback URL where nothing listens. */
async function unreachableUrl(): Promise<string> {
  const srv = createServer();
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address() as AddressInfo;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}

const randomVersion = () => `v0.107.${100 + Math.floor(Math.random() * 800)}`;

// ---------------------------------------------------------------- history helpers

const HOURS = 6;

function statsFor(n: number): AgStats {
  const series = (k: number) => Array.from({ length: HOURS }, (_, i) => n * 10 + i + k);
  return {
    time_units: 'hours',
    num_dns_queries: 0,
    num_blocked_filtering: 0,
    num_replaced_safebrowsing: 0,
    num_replaced_safesearch: 0,
    num_replaced_parental: 0,
    avg_processing_time: 0,
    top_queried_domains: [],
    top_clients: [],
    top_blocked_domains: [],
    dns_queries: series(100),
    blocked_filtering: series(1),
    replaced_safebrowsing: series(0),
    replaced_parental: series(0),
  } as AgStats;
}

function entry(server: string, tsMs: number, i: number): LogEntry {
  return {
    server,
    time: new Date(tsMs).toISOString(),
    ts: tsMs,
    tsUs: tsMs * 1000 + i,
    client: `192.0.2.${50 + i}`,
    domain: `host${i}.example.com`,
    qtype: 'A',
    reason: i % 2 ? 'FilteredBlackList' : 'NotFilteredNotFound',
    blocked: i % 2 === 1,
    rcode: 'NOERROR',
    cached: false,
    upstream: '192.0.2.53:53',
    elapsedMs: 1.5,
    proto: 'dns',
    rules: [],
    answers: [],
    dnssec: false,
  };
}

/** Writes hourly stats, raw queries and their rollup for each server (through the History class). */
function seedHistory(dir: string, servers: string[]) {
  const h = new History(dir, 7, 365);
  try {
    const now = Date.now();
    servers.forEach((id, n) => {
      h.recordStats(id, statsFor(n + 1), now);
      h.insertQueries(Array.from({ length: 5 }, (_, i) => entry(id, now - (i + 1) * 60_000, i)));
    });
    h.rollup();
  } finally {
    h.close();
  }
}

type Counts = Record<string, { hourly: number; rollup: number; raw: number }>;

/** Rows per server in the history database files of `dir`. */
function historyCounts(dir: string): Counts {
  const h = new History(dir, 7, 365);
  try {
    const out: Counts = {};
    const add = (sql: string, key: 'hourly' | 'rollup' | 'raw') => {
      for (const row of h.db.prepare(sql).all() as Array<{ server: string; n: number }>) {
        out[row.server] ??= { hourly: 0, rollup: 0, raw: 0 };
        out[row.server][key] = Number(row.n);
      }
    };
    add('SELECT server, COUNT(*) AS n FROM hourly_stats GROUP BY server', 'hourly');
    add('SELECT server, COUNT(*) AS n FROM rollup GROUP BY server', 'rollup');
    add('SELECT server, COUNT(*) AS n FROM raw.queries GROUP BY server', 'raw');
    return out;
  } finally {
    h.close();
  }
}

// ---------------------------------------------------------------- AC-6

test('AC-6: deleting a server removes it from the config and deletes its history rows; other servers keep theirs', async () => {
  const dir = tempDir();
  seedHistory(dir, ['dns1', 'dns2', 'dns3']);
  const before = historyCounts(dir);
  for (const id of ['dns1', 'dns2', 'dns3']) {
    assert.ok(before[id] && before[id].hourly > 0 && before[id].rollup > 0 && before[id].raw > 0, `seeded history for ${id}`);
  }

  const s = await start(BASE, dir);
  const res = await patchOk(s.app, { servers: [{ id: 'dns1' }, { id: 'dns3' }] });
  assert.deepEqual(res.servers.map((x: Json) => x.id), ['dns1', 'dns3']);
  assert.deepEqual((await getJson(s.app, '/api/config')).servers.map((x: Json) => x.id), ['dns1', 'dns3']);
  assert.deepEqual(stored(dir)!.servers.map((x) => x.id), ['dns1', 'dns3']);
  await s.close();

  const afterDelete = historyCounts(dir);
  assert.equal(afterDelete.dns2, undefined, `dns2 must have no history rows left: ${JSON.stringify(afterDelete.dns2)}`);
  assert.deepEqual(afterDelete.dns1, before.dns1, 'dns1 history must be untouched');
  assert.deepEqual(afterDelete.dns3, before.dns3, 'dns3 history must be untouched');
});

test('AC-6: a server added later under the freed id starts without the old history', async () => {
  const dir = tempDir();
  seedHistory(dir, ['dns1', 'dns2', 'dns3']);
  const before = historyCounts(dir);

  const s = await start(BASE, dir);
  await patchOk(s.app, { servers: [{ id: 'dns1' }, { id: 'dns3' }] });
  const res = await patchOk(s.app, {
    servers: [{ id: 'dns1' }, { id: 'dns3' }, { name: 'Delta', url: 'http://192.0.2.14', color: '#e66767' }],
  });
  assert.equal(res.servers.find((x: Json) => x.name === 'Delta')?.id, 'dns2');
  await s.close();

  const counts = historyCounts(dir);
  assert.equal(counts.dns2, undefined, `the new dns2 must not inherit history: ${JSON.stringify(counts.dns2)}`);
  assert.deepEqual(counts.dns1, before.dns1);
  assert.deepEqual(counts.dns3, before.dns3);
});

test('AC-6: a rejected PATCH that would remove a server deletes no history', async () => {
  const dir = tempDir();
  seedHistory(dir, ['dns1', 'dns2', 'dns3']);
  const before = historyCounts(dir);

  const s = await start(BASE, dir);
  const bad = await s.app.inject({ method: 'PATCH', url: '/api/config', payload: { servers: [{ id: 'dns1' }, { id: 'dns3' }], origin: 'dns2' } });
  assert.equal(bad.statusCode, 400, bad.body);
  // A valid change that keeps every server deletes nothing either.
  await patchOk(s.app, { servers: [{ id: 'dns1', name: 'Alpha renamed' }, { id: 'dns2' }, { id: 'dns3' }] });
  // And a real removal still works afterwards (so this test needs the feature, not just its absence).
  await patchOk(s.app, { servers: [{ id: 'dns2' }, { id: 'dns3' }] });
  await s.close();

  const counts = historyCounts(dir);
  assert.equal(counts.dns1, undefined, `dns1 was removed by the last PATCH: ${JSON.stringify(counts.dns1)}`);
  assert.deepEqual(counts.dns2, before.dns2, 'the rejected PATCH must not delete dns2 history');
  assert.deepEqual(counts.dns3, before.dns3);
});

// ---------------------------------------------------------------- AC-7

test('AC-7: testing a reachable AdGuard Home with valid credentials answers { ok: true, version }', async () => {
  const creds = { username: 'admin-t', password: 'pw-test-Gg5n' };
  const version = randomVersion();
  const ag = await fake('adguard', creds, version);
  const s = await start(BASE);

  const result = await testResult(s.app, { kind: 'adguard', url: ag.url, username: creds.username, password: creds.password });
  assert.deepEqual(result.json, { ok: true, version });
  assert.ok(ag.requests.includes('GET /control/status'), `the fake must have been asked: ${ag.requests.join(', ')}`);
  assert.ok(!result.raw.includes(creds.password));
});

test('AC-7: wrong credentials answer { ok: false, error } without the password', async () => {
  const ag = await fake('adguard', { username: 'admin-t', password: 'pw-right-Bb2m' }, randomVersion());
  const s = await start(BASE);

  const wrong = 'pw-wrong-Yy8r';
  const result = await testResult(s.app, { kind: 'adguard', url: ag.url, username: 'admin-t', password: wrong });
  assertFailed(result, [wrong, 'pw-right-Bb2m']);
  assert.ok(ag.requests.length > 0, 'the fake must have been asked');

  // No credentials at all fail as well.
  assertFailed(await testResult(s.app, { kind: 'adguard', url: ag.url }), ['pw-right-Bb2m']);
});

test('AC-7: an unreachable URL answers { ok: false, error } without the password', async () => {
  const s = await start(BASE);
  const password = 'pw-unreach-Jj6s';
  const result = await testResult(s.app, { kind: 'adguard', url: await unreachableUrl(), username: 'admin-t', password });
  assertFailed(result, [password]);
});

test('AC-7: the connection test also checks AdGuard Home Sync (kind "sync")', async () => {
  const creds = { username: 'syncer', password: 'pw-sync-Ff1d' };
  const sync = await fake('sync', creds);
  const s = await start(BASE);

  const good = await testResult(s.app, { kind: 'sync', url: sync.url, username: creds.username, password: creds.password });
  assert.equal(good.json.ok, true, good.raw);
  assert.ok(sync.requests.includes('GET /api/v1/status'), `the fake must have been asked: ${sync.requests.join(', ')}`);
  assert.ok(!good.raw.includes(creds.password));

  const wrong = 'pw-sync-wrong-Uu3e';
  assertFailed(await testResult(s.app, { kind: 'sync', url: sync.url, username: creds.username, password: wrong }), [wrong, creds.password]);
  assertFailed(await testResult(s.app, { kind: 'sync', url: await unreachableUrl(), username: creds.username, password: wrong }), [wrong]);
});

test('AC-7: POST /api/config/test needs the same sign-in as the other /api routes', async () => {
  const creds = { username: 'admin-t', password: 'pw-test-Pp0z' };
  const version = randomVersion();
  const ag = await fake('adguard', creds, version);
  const cfg = clone(BASE);
  cfg.auth = clone(AUTH);
  const s = await start(cfg);
  const body = { kind: 'adguard', url: ag.url, username: creds.username, password: creds.password };

  assert.equal((await testConnection(s.app, body)).statusCode, 401);
  assert.equal((await testConnection(s.app, body, { authorization: basic(AUTH.username, 'nope') })).statusCode, 401);
  assert.deepEqual(ag.requests, [], 'an unauthenticated test must not reach the server');

  const ok = await testResult(s.app, body, { authorization: basic(AUTH.username, AUTH.password) });
  assert.deepEqual(ok.json, { ok: true, version });
});

// ---------------------------------------------------------------- AC-8

test('AC-8: without a password but with serverId the stored password of that server is used', async () => {
  const stored1 = 'pw-dns1-Lm4q'; // BASE dns1 password
  const version = randomVersion();
  const ag = await fake('adguard', { username: 'admin1', password: stored1 }, version);
  const s = await start(BASE);

  // The URL is the one being edited (the fake), not the stored one; only the password comes from the store.
  const result = await testResult(s.app, { kind: 'adguard', url: ag.url, username: 'admin1', serverId: 'dns1' });
  assert.deepEqual(result.json, { ok: true, version });
  assert.ok(!result.raw.includes(stored1));

  // Control: without serverId no stored password is used, so the same request fails.
  assertFailed(await testResult(s.app, { kind: 'adguard', url: ag.url, username: 'admin1' }), [stored1]);
  // Another server's stored password does not fit.
  assertFailed(await testResult(s.app, { kind: 'adguard', url: ag.url, username: 'admin1', serverId: 'dns2' }), [stored1, 'pw-dns2-Xc7t']);
  // An explicit password wins over the stored one.
  assertFailed(
    await testResult(s.app, { kind: 'adguard', url: ag.url, username: 'admin1', password: 'pw-typed-Qq4w', serverId: 'dns1' }),
    [stored1, 'pw-typed-Qq4w'],
  );
});

test('AC-8: without a password but with useStoredPassword the stored Sync password is used', async () => {
  const storedSync = 'pw-sync-stored-Rt9m';
  const sync = await fake('sync', { username: 'syncer', password: storedSync });
  const cfg = clone(BASE);
  cfg.sync = { url: 'http://192.0.2.30:8080', username: 'syncer', password: storedSync };
  const s = await start(cfg);

  const result = await testResult(s.app, { kind: 'sync', url: sync.url, username: 'syncer', useStoredPassword: true });
  assert.deepEqual(result.json, { ok: true });
  assert.ok(!result.raw.includes(storedSync));

  // Control: without useStoredPassword no stored password is used, so the same request fails.
  assertFailed(await testResult(s.app, { kind: 'sync', url: sync.url, username: 'syncer' }), [storedSync]);
  // An explicit password wins over the stored one.
  assertFailed(
    await testResult(s.app, { kind: 'sync', url: sync.url, username: 'syncer', password: 'pw-typed-Zz1k', useStoredPassword: true }),
    [storedSync, 'pw-typed-Zz1k'],
  );
});

// ---------------------------------------------------------------- AC-9

test('AC-9: saving Sync settings and an origin applies them live; removing Sync makes it not configured', async () => {
  const s = await start(BASE);
  const overview = await getJson(s.app, '/api/overview');
  assert.equal(overview.sync.configured, false);
  assert.equal(overview.version, '0.0.0-test');

  const syncPassword = 'pw-sync-Ee9k';
  const res = await patchOk(s.app, {
    sync: { url: 'http://192.0.2.30:8080', username: 'syncer', password: syncPassword },
    origin: 'dns3',
  });
  assert.ok(!JSON.stringify(res).includes(syncPassword));

  const cfg = await getJson(s.app, '/api/config');
  assert.deepEqual(cfg.sync, { url: 'http://192.0.2.30:8080', username: 'syncer', passwordSet: true });
  assert.equal(cfg.origin, 'dns3');
  assert.deepEqual(stored(s.dir)!.sync, { url: 'http://192.0.2.30:8080', username: 'syncer', password: syncPassword });
  assert.equal((await getJson(s.app, '/api/overview')).sync.configured, true);

  await patchOk(s.app, { sync: null });
  const cfg2 = await getJson(s.app, '/api/config');
  assert.equal(cfg2.sync, undefined);
  assert.equal(cfg2.origin, 'dns3');
  assert.equal(stored(s.dir)!.sync, undefined);
  assert.equal((await getJson(s.app, '/api/overview')).sync.configured, false);
});
