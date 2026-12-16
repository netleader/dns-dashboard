import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { buildApp } from '../src/app.ts';
import { ConfigStore, type StoredConfig } from '../src/config-store.ts';

// Ticket #59: config API and live re-configuration.
// Public interface used here:
//   app/server/src/app.ts
//     buildApp(opts: { env: NodeJS.ProcessEnv; dataDir: string; start?: boolean; version?: string })
//       : Promise<{ app: FastifyInstance; close(): Promise<void> }>
//     Builds the whole service graph (store, history, poller, updater, rollout, overview, security, API routes)
//     without listening. It runs from <dataDir>/config.db; the environment (apart from DATA_DIR/PORT) is ignored,
//     even if invalid. Since #63 an empty store means setup mode, also when old variables such as DNS1_URL are set.
//     start (default true) starts poller/ingestor timers; these tests pass false, so nothing touches the network.
//     close() stops timers and closes Fastify, the history DB and the store.
//   GET /api/config  -> 200 { ...effective config }, secrets replaced by flags (no `source` field since #71):
//     servers[i].passwordSet, servers[i].updateTokenSet, sync.passwordSet, auth.passwordSet, oidc.clientSecretSet.
//     No `password`, `updateToken` or `clientSecret` key and no secret value anywhere in the response.
//   PATCH /api/config (partial config) -> 200 with the same shape as GET, saved to the store and
//     applied live: poller, overview etc. are rebuilt and the new overview is published to all SSE subscribers.
//     Objects are deep-merged. `servers`, when given, is the complete new list: an entry with an existing `id` is
//     merged onto that server, an entry without `id` is a new server and gets the lowest free id (dns1..dns4).
//     Secret fields: omitted = keep, null = clear, string = replace.
//     Invalid result -> 400 { errors: [{ path, message }] } (paths as in validateConfig), nothing saved or applied.

type Res = LightMyRequestResponse;
type Json = Record<string, any>;

const dirs: string[] = [];
/** Cleanups for open apps and event streams; run before the temp dirs are removed. */
const open: Array<() => Promise<void>> = [];
after(async () => {
  for (const c of open.splice(0)) await c().catch(() => undefined);
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'dns-dashboard-config-api-test-'));
  dirs.push(d);
  return d;
}

const AUTH = { username: 'dash-admin', password: 'pw-auth-Q7x!' };
const COOKIE = 'dns_dashboard_session';
const SECRETS = ['pw-dns1-Zq9x', 'tok-dns1-Hh4p', 'pw-sync-Rr3w', 'pw-auth-Q7x!', 'oidc-secret-Mm2v'];

/** Stored config without sign-in: dns1 (with secrets) and dns3, so dns2 is free. */
const BASE: StoredConfig = {
  servers: [
    {
      id: 'dns1',
      name: 'Alpha',
      url: 'http://192.0.2.11',
      username: 'admin1',
      password: 'pw-dns1-Zq9x',
      color: '#199e70',
      updateUrl: 'https://hooks.example.com/dns1',
      updateToken: 'tok-dns1-Hh4p',
    },
    { id: 'dns3', name: 'Gamma', url: 'http://192.0.2.13', color: '#9085e9' },
  ],
  sync: { url: 'http://192.0.2.30:8080', username: 'syncer', password: 'pw-sync-Rr3w' },
  origin: 'dns1',
  pollInterval: 10,
  querylogPollInterval: 5,
  historyRawDays: 7,
  historyHourlyDays: 365,
  dnsProbeDomain: 'probe.example.com',
  dnsProbeInterval: 60,
  updateCheckUrl: 'https://releases.example.com/version.json',
  sessionDays: 30,
  logLevel: 'warn',
  dockerHost: 'unix:///var/run/docker.sock',
};

const OIDC = {
  issuer: 'https://sso.example.com/application/o/dns/',
  clientId: 'dns-dashboard',
  clientSecret: 'oidc-secret-Mm2v',
  publicUrl: 'https://dns.example.com',
  name: 'Authentik',
  scopes: ['openid', 'profile', 'email'],
};

const clone = <T>(v: T): T => structuredClone(v);

function seed(dir: string, cfg: StoredConfig): void {
  const store = new ConfigStore(dir);
  store.save(clone(cfg));
  store.close();
}

/** The stored config as a fresh store instance sees it. */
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

/** Starts the app (timers off) on a data dir, optionally seeded with a stored config. */
async function start(opts: { cfg?: StoredConfig; env?: Record<string, string>; dir?: string } = {}): Promise<Started> {
  const dir = opts.dir ?? tempDir();
  if (opts.cfg) seed(dir, opts.cfg);
  const env = { DATA_DIR: dir, ...opts.env } as NodeJS.ProcessEnv;
  const built = await buildApp({ env, dataDir: dir, start: false, version: '0.0.0-test' });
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
const AS_ADMIN = { authorization: basic(AUTH.username, AUTH.password) };

function jsonOf(res: Res): Json {
  assert.match(
    String(res.headers['content-type'] ?? ''),
    /^application\/json/,
    `expected JSON, got ${res.statusCode} ${String(res.headers['content-type'])}: ${res.body.slice(0, 300)}`,
  );
  return res.json() as Json;
}

async function getConfig(app: FastifyInstance, headers: Record<string, string> = {}): Promise<Json> {
  const res = await app.inject({ method: 'GET', url: '/api/config', headers });
  assert.equal(res.statusCode, 200, res.body);
  return jsonOf(res);
}

async function patchConfig(app: FastifyInstance, body: unknown, headers: Record<string, string> = {}): Promise<Res> {
  return app.inject({ method: 'PATCH', url: '/api/config', payload: body as object, headers });
}

async function patchOk(app: FastifyInstance, body: unknown, headers: Record<string, string> = {}): Promise<Json> {
  const res = await patchConfig(app, body, headers);
  assert.equal(res.statusCode, 200, res.body);
  return jsonOf(res);
}

/** All object keys at any depth. */
function keysDeep(v: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(v)) for (const x of v) keysDeep(x, out);
  else if (v !== null && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      out.add(k);
      keysDeep(x, out);
    }
  }
  return out;
}

function assertNoSecrets(body: string, secrets: string[] = SECRETS) {
  for (const s of secrets) assert.ok(!body.includes(s), `response must not contain "${s}": ${body}`);
  const keys = keysDeep(JSON.parse(body));
  for (const k of ['password', 'updateToken', 'clientSecret']) assert.ok(!keys.has(k), `response must not have a "${k}" key: ${body}`);
}

type Listed = { id: string; name: string; url: string };
const listed = (servers: Listed[]) =>
  servers.map(({ id, name, url }) => ({ id, name, url })).sort((a, b) => a.id.localeCompare(b.id));

async function serversRoute(app: FastifyInstance, headers: Record<string, string> = {}): Promise<Listed[]> {
  const res = await app.inject({ method: 'GET', url: '/api/servers', headers });
  assert.equal(res.statusCode, 200, res.body);
  return listed(jsonOf(res).servers);
}

async function overviewRoute(app: FastifyInstance): Promise<Listed[]> {
  const res = await app.inject({ method: 'GET', url: '/api/overview' });
  assert.equal(res.statusCode, 200, res.body);
  return listed(jsonOf(res).servers);
}

// ---------------------------------------------------------------- SSE client (loopback only)

interface EventStream {
  next(timeoutMs?: number): Promise<Json>;
  close(): void;
}

async function openEvents(url: string): Promise<EventStream> {
  const ctrl = new AbortController();
  const res = await fetch(url, { signal: ctrl.signal });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /^text\/event-stream/);
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let pending: Promise<ReadableStreamReadResult<Uint8Array>> | undefined;
  return {
    async next(timeoutMs = 5000) {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const sep = buf.indexOf('\n\n');
        if (sep >= 0) {
          const block = buf.slice(0, sep);
          buf = buf.slice(sep + 2);
          let event = 'message';
          const data: string[] = [];
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) event = line.slice(6).trim();
            else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
          }
          if (event === 'overview' && data.length > 0) return JSON.parse(data.join('\n')) as Json;
          continue;
        }
        const left = deadline - Date.now();
        if (left <= 0) throw new Error('timed out waiting for an overview event');
        if (!pending) {
          pending = reader.read();
          pending.catch(() => undefined);
        }
        let timer: NodeJS.Timeout | undefined;
        const r = await Promise.race([
          pending,
          new Promise<'timeout'>((resolve) => {
            timer = setTimeout(() => resolve('timeout'), left);
          }),
        ]);
        clearTimeout(timer);
        if (r === 'timeout') throw new Error('timed out waiting for an overview event');
        pending = undefined;
        if (r.done) throw new Error('event stream ended');
        buf += decoder.decode(r.value, { stream: true });
      }
    },
    close() {
      ctrl.abort();
      reader.cancel().catch(() => undefined);
    },
  };
}

/** Starts listening on loopback, opens /api/events and checks the first overview lists `before`. */
async function withEvents(s: Started, before: Listed[]): Promise<EventStream> {
  await s.app.listen({ host: '127.0.0.1', port: 0 });
  const { port } = s.app.server.address() as AddressInfo;
  const events = await openEvents(`http://127.0.0.1:${port}/api/events`);
  open.unshift(async () => events.close());
  assert.deepEqual(listed((await events.next()).servers), before);
  return events;
}

const ALPHA: Listed = { id: 'dns1', name: 'Alpha', url: 'http://192.0.2.11' };
const GAMMA: Listed = { id: 'dns3', name: 'Gamma', url: 'http://192.0.2.13' };

// ---------------------------------------------------------------- AC-4

test('AC-4: with an empty store the environment is ignored: setup mode, nothing imported (#63)', async () => {
  const s = await start({
    env: {
      DNS1_URL: 'http://192.0.2.21/',
      DNS1_NAME: 'Env One',
      DNS1_USERNAME: 'envadmin',
      DNS1_PASSWORD: 'pw-env-Tt5k',
      DNS2_URL: 'http://192.0.2.22',
      POLL_INTERVAL: '25',
    },
  });
  const setup = await s.app.inject({ method: 'GET', url: '/api/setup' });
  assert.deepEqual(jsonOf(setup), { setupRequired: true });
  const cfg = await s.app.inject({ method: 'GET', url: '/api/config' });
  assert.equal(cfg.statusCode, 503, cfg.body);
  assert.deepEqual(jsonOf(cfg), { setupRequired: true });
  assert.ok(!cfg.body.includes('pw-env-Tt5k'));

  // Hard cut: the environment is not imported into the store.
  await s.close();
  assert.equal(stored(s.dir), undefined);
});

test('AC-4: with a stored config the environment is ignored', async () => {
  const s = await start({
    cfg: BASE,
    env: { DNS1_URL: 'http://192.0.2.21', DNS1_NAME: 'Env One', DNS2_URL: 'http://192.0.2.22', POLL_INTERVAL: '25' },
  });
  const cfg = await getConfig(s.app);
  assert.deepEqual(listed(cfg.servers), [ALPHA, GAMMA]);
  assert.equal(cfg.pollInterval, 10);
  assert.deepEqual(await serversRoute(s.app), [ALPHA, GAMMA]);
  assert.deepEqual(await overviewRoute(s.app), [ALPHA, GAMMA]);
});

test('AC-4: with a stored config even invalid environment variables do not stop the app', async () => {
  const s = await start({ cfg: BASE, env: { DNS1_URL: 'ftp://192.0.2.21', POLL_INTERVAL: 'often', LOG_LEVEL: 'loud' } });
  const cfg = await getConfig(s.app);
  assert.deepEqual(listed(cfg.servers), [ALPHA, GAMMA]);
});

// ---------------------------------------------------------------- AC-5

test('AC-5: GET /api/config never returns secret values and flags every secret field', async () => {
  const cfg = clone(BASE);
  cfg.auth = clone(AUTH);
  cfg.oidc = clone(OIDC);
  const s = await start({ cfg });
  const res = await s.app.inject({ method: 'GET', url: '/api/config', headers: AS_ADMIN });
  assert.equal(res.statusCode, 200, res.body);
  assertNoSecrets(res.body);
  const body = jsonOf(res);

  const [dns1, dns3] = body.servers;
  assert.equal(dns1.id, 'dns1');
  assert.equal(dns1.username, 'admin1');
  assert.equal(dns1.passwordSet, true);
  assert.equal(dns1.updateUrl, 'https://hooks.example.com/dns1');
  assert.equal(dns1.updateTokenSet, true);
  assert.equal(dns3.id, 'dns3');
  assert.equal(dns3.passwordSet, false);
  assert.equal(dns3.updateTokenSet, false);
  assert.equal(body.sync.url, 'http://192.0.2.30:8080');
  assert.equal(body.sync.username, 'syncer');
  assert.equal(body.sync.passwordSet, true);
  assert.equal(body.auth.username, AUTH.username);
  assert.equal(body.auth.passwordSet, true);
  assert.equal(body.oidc.issuer, OIDC.issuer);
  assert.equal(body.oidc.clientId, OIDC.clientId);
  assert.equal(body.oidc.clientSecretSet, true);
  assert.equal(body.origin, 'dns1');
});

test('AC-5: a sync without credentials reports passwordSet false', async () => {
  const cfg = clone(BASE);
  cfg.sync = { url: 'http://192.0.2.30:8080' };
  const s = await start({ cfg });
  const body = await getConfig(s.app);
  assert.equal(body.sync.passwordSet, false);
  assertNoSecrets(JSON.stringify(body));
});

// ---------------------------------------------------------------- AC-6

test('AC-6: omitted secret fields keep the stored secrets', async () => {
  const s = await start({ cfg: BASE });
  const res = await patchOk(s.app, {
    servers: [{ id: 'dns1', name: 'Alpha renamed' }, { id: 'dns3' }],
    sync: { username: 'syncer2' },
  });
  assertNoSecrets(JSON.stringify(res));
  assert.equal(res.servers[0].passwordSet, true);
  assert.equal(res.servers[0].updateTokenSet, true);
  assert.equal(res.sync.passwordSet, true);

  const after1 = stored(s.dir)!;
  assert.equal(after1.servers[0].name, 'Alpha renamed');
  assert.equal(after1.servers[0].password, 'pw-dns1-Zq9x');
  assert.equal(after1.servers[0].updateToken, 'tok-dns1-Hh4p');
  assert.equal(after1.sync?.username, 'syncer2');
  assert.equal(after1.sync?.password, 'pw-sync-Rr3w');

  // A PATCH that does not touch servers or sync keeps everything as well.
  await patchOk(s.app, { pollInterval: 20 });
  const after2 = stored(s.dir)!;
  assert.equal(after2.pollInterval, 20);
  assert.deepEqual(after2.servers, after1.servers);
  assert.deepEqual(after2.sync, after1.sync);
});

test('AC-6: a secret field set to null clears the stored secret', async () => {
  const s = await start({ cfg: BASE });
  const res = await patchOk(s.app, { servers: [{ id: 'dns1', updateToken: null }, { id: 'dns3' }] });
  assert.equal(res.servers[0].updateTokenSet, false);
  assert.equal(res.servers[0].passwordSet, true);

  const after1 = stored(s.dir)!;
  assert.equal(after1.servers[0].updateToken, undefined);
  assert.equal(after1.servers[0].updateUrl, 'https://hooks.example.com/dns1');
  assert.equal(after1.servers[0].password, 'pw-dns1-Zq9x');
  assert.equal(after1.sync?.password, 'pw-sync-Rr3w');
  assert.equal((await getConfig(s.app)).servers[0].updateTokenSet, false);
});

test('AC-6: a secret field set to a string replaces the stored secret', async () => {
  const s = await start({ cfg: BASE });
  const res = await patchOk(s.app, {
    servers: [{ id: 'dns1', password: 'pw-new-Nn8b', updateToken: 'tok-new-Ww2c' }, { id: 'dns3' }],
    sync: { password: 'pw-sync-new-Pp6d' },
  });
  assertNoSecrets(JSON.stringify(res), ['pw-new-Nn8b', 'tok-new-Ww2c', 'pw-sync-new-Pp6d', ...SECRETS]);

  const after1 = stored(s.dir)!;
  assert.equal(after1.servers[0].password, 'pw-new-Nn8b');
  assert.equal(after1.servers[0].updateToken, 'tok-new-Ww2c');
  assert.equal(after1.servers[0].username, 'admin1');
  assert.equal(after1.sync?.password, 'pw-sync-new-Pp6d');
  assert.equal(after1.sync?.username, 'syncer');
});

// ---------------------------------------------------------------- AC-7

async function assertRejected(s: Started, body: unknown, path: string) {
  const before = stored(s.dir);
  const res = await patchConfig(s.app, body);
  assert.equal(res.statusCode, 400, res.body);
  const json = jsonOf(res);
  assert.deepEqual(Object.keys(json), ['errors']);
  assert.ok(Array.isArray(json.errors) && json.errors.length > 0, res.body);
  for (const e of json.errors) {
    assert.equal(typeof e.path, 'string', res.body);
    assert.equal(typeof e.message, 'string', res.body);
    assert.ok(e.message.trim() !== '', res.body);
  }
  assert.ok(
    json.errors.some((e: Json) => e.path === path),
    `expected an error at "${path}": ${res.body}`,
  );
  for (const secret of SECRETS) assert.ok(!res.body.includes(secret), `errors must not contain "${secret}": ${res.body}`);
  assert.deepEqual(stored(s.dir), before, 'the stored config must stay unchanged');
}

test('AC-7: invalid PATCH values answer 400 with field errors and leave the stored config unchanged', async () => {
  const s = await start({ cfg: BASE });
  await assertRejected(s, { pollInterval: 1 }, 'pollInterval');
  await assertRejected(s, { pollInterval: 20, servers: [{ id: 'dns1', url: 'ftp://admin1:pw-dns1-Zq9x@192.0.2.11' }, { id: 'dns3' }] }, 'servers[0].url');
  await assertRejected(s, { origin: 'dns2' }, 'origin');
  await assertRejected(s, { servers: [], origin: 'auto' }, 'servers');
  await assertRejected(s, { servers: [{ id: 'dns1' }, { id: 'dns3', username: 'admin3' }] }, 'servers[1].password');
  await assertRejected(s, { sync: { url: 'ftp://192.0.2.30' } }, 'sync.url');

  // Nothing was applied either: the app still runs the old config.
  assert.deepEqual(stored(s.dir), BASE);
  const cfg = await getConfig(s.app);
  assert.equal(cfg.pollInterval, 10);
  assert.deepEqual(listed(cfg.servers), [ALPHA, GAMMA]);
  assert.deepEqual(await serversRoute(s.app), [ALPHA, GAMMA]);
});

// ---------------------------------------------------------------- AC-8

test('AC-8: adding a server applies live: poller and the next overview (also via SSE) list exactly the servers', async () => {
  const s = await start({ cfg: BASE });
  const events = await withEvents(s, [ALPHA, GAMMA]);
  const BETA: Listed = { id: 'dns2', name: 'Beta', url: 'http://192.0.2.12' };

  await patchOk(s.app, { servers: [{ id: 'dns1' }, { id: 'dns3' }, { name: 'Beta', url: 'http://192.0.2.12', color: '#e66767' }] });

  assert.deepEqual(listed((await events.next()).servers), [ALPHA, BETA, GAMMA]);
  assert.deepEqual(await serversRoute(s.app), [ALPHA, BETA, GAMMA]);
  assert.deepEqual(await overviewRoute(s.app), [ALPHA, BETA, GAMMA]);
});

test('AC-8: changing a server applies live: poller and the next overview (also via SSE) show the new values', async () => {
  const s = await start({ cfg: BASE });
  const events = await withEvents(s, [ALPHA, GAMMA]);
  const CHANGED: Listed = { id: 'dns1', name: 'Alpha prime', url: 'http://192.0.2.31' };

  await patchOk(s.app, { servers: [{ id: 'dns1', name: 'Alpha prime', url: 'http://192.0.2.31' }, { id: 'dns3' }] });

  assert.deepEqual(listed((await events.next()).servers), [CHANGED, GAMMA]);
  assert.deepEqual(await serversRoute(s.app), [CHANGED, GAMMA]);
  assert.deepEqual(await overviewRoute(s.app), [CHANGED, GAMMA]);
});

test('AC-8: removing a server applies live: poller and the next overview (also via SSE) drop it', async () => {
  const s = await start({ cfg: BASE });
  const events = await withEvents(s, [ALPHA, GAMMA]);

  await patchOk(s.app, { servers: [{ id: 'dns3' }], origin: 'auto' });

  assert.deepEqual(listed((await events.next()).servers), [GAMMA]);
  assert.deepEqual(await serversRoute(s.app), [GAMMA]);
  assert.deepEqual(await overviewRoute(s.app), [GAMMA]);
  assert.deepEqual(listed((await getConfig(s.app)).servers), [GAMMA]);
});

// ---------------------------------------------------------------- AC-9 (through the API)

test('AC-9: a server added by PATCH while dns1 and dns3 exist is saved as dns2', async () => {
  const s = await start({ cfg: BASE });
  const res = await patchOk(s.app, {
    servers: [{ id: 'dns1' }, { id: 'dns3' }, { name: 'Beta', url: 'http://192.0.2.12', color: '#e66767' }],
  });
  const beta = res.servers.find((x: Json) => x.name === 'Beta');
  assert.equal(beta?.id, 'dns2');
  assert.deepEqual(
    stored(s.dir)!.servers.map((x) => x.id).sort(),
    ['dns1', 'dns2', 'dns3'],
  );
  assert.equal(stored(s.dir)!.servers.find((x) => x.name === 'Beta')?.id, 'dns2');
});

// ---------------------------------------------------------------- AC-10

test('AC-10: with sign-in from the store, GET and PATCH /api/config without valid credentials answer 401', async () => {
  const cfg = clone(BASE);
  cfg.auth = clone(AUTH);
  const s = await start({ cfg });

  assert.equal((await s.app.inject({ method: 'GET', url: '/api/config' })).statusCode, 401);
  assert.equal((await patchConfig(s.app, { pollInterval: 20 })).statusCode, 401);
  const wrong = { authorization: basic(AUTH.username, 'wrong-password') };
  assert.equal((await s.app.inject({ method: 'GET', url: '/api/config', headers: wrong })).statusCode, 401);
  assert.equal((await patchConfig(s.app, { pollInterval: 20 }, wrong)).statusCode, 401);
  assert.equal(stored(s.dir)!.pollInterval, 10, 'an unauthenticated PATCH must not change anything');

  // Valid Basic Auth and a valid session both get through.
  assert.deepEqual(listed((await getConfig(s.app, AS_ADMIN)).servers), [ALPHA, GAMMA]);
  const login = await s.app.inject({ method: 'POST', url: '/api/auth/login', payload: AUTH });
  assert.equal(login.statusCode, 200, login.body);
  const setCookie = [login.headers['set-cookie']].flat().map(String).find((l) => l.startsWith(`${COOKIE}=`));
  assert.ok(setCookie, 'login must set the session cookie');
  const cookie = { cookie: setCookie.split(';')[0] };
  assert.deepEqual(listed((await getConfig(s.app, cookie)).servers), [ALPHA, GAMMA]);
  await patchOk(s.app, { pollInterval: 20 }, cookie);
  assert.equal(stored(s.dir)!.pollInterval, 20);
});

test('AC-10: with OIDC-only sign-in from the store, /api/config without a session answers 401', async () => {
  const cfg = clone(BASE);
  cfg.oidc = clone(OIDC);
  const s = await start({ cfg });
  assert.equal((await s.app.inject({ method: 'GET', url: '/api/config' })).statusCode, 401);
  assert.equal((await patchConfig(s.app, { pollInterval: 20 })).statusCode, 401);
  assert.equal(stored(s.dir)!.pollInterval, 10);
});

// ---------------------------------------------------------------- Ticket #71, AC-3
// `ConfigSource` is gone: GET and PATCH /api/config answer the effective config without a `source` field.

test('AC-3: GET /api/config answers the effective config without a source field', async () => {
  const s = await start({ cfg: BASE });
  const res = await s.app.inject({ method: 'GET', url: '/api/config' });
  assert.equal(res.statusCode, 200, res.body);
  const body = jsonOf(res);
  assert.equal(Object.hasOwn(body, 'source'), false, `GET /api/config must not have a "source" field: ${res.body}`);
  // Still the full effective config.
  assert.deepEqual(listed(body.servers), [ALPHA, GAMMA]);
  assert.equal(body.origin, 'dns1');
  assert.equal(body.pollInterval, 10);
  assert.equal(body.sync.url, 'http://192.0.2.30:8080');
  assertNoSecrets(res.body);
});

test('AC-3: PATCH /api/config answers the applied config without a source field', async () => {
  const s = await start({ cfg: BASE });
  const res = await patchConfig(s.app, { pollInterval: 20, origin: 'dns3' });
  assert.equal(res.statusCode, 200, res.body);
  const body = jsonOf(res);
  assert.equal(Object.hasOwn(body, 'source'), false, `PATCH /api/config must not have a "source" field: ${res.body}`);
  assert.equal(body.pollInterval, 20);
  assert.equal(body.origin, 'dns3');
  assert.deepEqual(listed(body.servers), [ALPHA, GAMMA]);
  assert.equal(stored(s.dir)!.pollInterval, 20);
  assertNoSecrets(res.body);
});
