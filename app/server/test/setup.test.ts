import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { buildApp } from '../src/app.ts';
import { ConfigStore } from '../src/config-store.ts';

// Ticket #61: first-run setup (AC-1 to AC-3).
// Public interface used here (decisions recorded on the ticket):
//   buildApp({ env, dataDir, start: false }) does not throw when the store is empty: the app starts in setup mode.
//   Setup mode = the store holds no configuration. Since #63 the environment (DNS1_URL, AUTH_*, …) is ignored, so
//     it does not prevent the setup either. In setup mode every route except /healthz, static files and the setup endpoints answers
//     503 { setupRequired: true } (including /api/auth/session and /api/auth/login).
//   GET  /api/setup -> 200 { setupRequired: boolean } (always public)
//   POST /api/setup { mode: 'local', username, password } | { mode: 'none' }
//     -> 200 on success; for 'local' it sets the session cookie dns_dashboard_session.
//     -> 400 { errors: [{ path, message }] } for an empty username ('username') or a password shorter than 12
//        characters ('password'); setup stays pending.
//     -> 409 once setup is no longer pending (the first successful call wins).
//   The sign-in decision lives in the stored config as `authMode` ('local' | 'oidc' | 'local+oidc' | 'none'); the
//   local account as `auth: { username, passwordHash }` where passwordHash is a scrypt hash ("scrypt$…"), never the
//   plain password. GET /api/config reports `authMode` and `auth: { username, passwordSet }`.

type Res = LightMyRequestResponse;
type Json = Record<string, any>;

const COOKIE = 'dns_dashboard_session';
const ADMIN = { username: 'dash-admin', password: 'setup-pw-Kq83vLm2' };

const dirs: string[] = [];
const open: Array<() => Promise<void>> = [];
after(async () => {
  for (const c of open.splice(0)) await c().catch(() => undefined);
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'dns-dashboard-setup-test-'));
  dirs.push(d);
  return d;
}

interface Started {
  app: FastifyInstance;
  dir: string;
  close: () => Promise<void>;
}

/** Starts the app (timers off) on a data dir; only DATA_DIR plus the given variables are in its environment. */
async function start(opts: { env?: Record<string, string>; dir?: string } = {}): Promise<Started> {
  const dir = opts.dir ?? tempDir();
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

function jsonOf(res: Res): Json {
  assert.match(
    String(res.headers['content-type'] ?? ''),
    /^application\/json/,
    `expected JSON, got ${res.statusCode} ${String(res.headers['content-type'])}: ${res.body.slice(0, 300)}`,
  );
  return res.json() as Json;
}

function sessionCookie(res: Res): string | undefined {
  const lines = [res.headers['set-cookie'] ?? []].flat().map(String);
  const line = lines.find((l) => l.trimStart().startsWith(`${COOKIE}=`));
  if (!line) return undefined;
  const value = line.split(';')[0].slice(COOKIE.length + 1).trim();
  return value === '' ? undefined : value;
}

const withCookie = (value: string) => ({ cookie: `${COOKIE}=${value}` });

const getSetup = (app: FastifyInstance) => app.inject({ method: 'GET', url: '/api/setup' });
const postSetup = (app: FastifyInstance, body: unknown) =>
  app.inject({ method: 'POST', url: '/api/setup', payload: body as object, headers: { 'sec-fetch-site': 'same-origin' } });
const login = (app: FastifyInstance, body: unknown, ip = '198.51.100.10') =>
  app.inject({ method: 'POST', url: '/api/auth/login', payload: body as object, remoteAddress: ip });

async function assertSetupRequired(app: FastifyInstance, expected: boolean) {
  const res = await getSetup(app);
  assert.equal(res.statusCode, 200, res.body);
  assert.deepEqual(jsonOf(res), { setupRequired: expected });
}

function assertSetupGate(res: Res, label: string) {
  assert.equal(res.statusCode, 503, `${label}: expected 503, got ${res.statusCode}: ${res.body.slice(0, 200)}`);
  assert.deepEqual(jsonOf(res), { setupRequired: true }, label);
}

/** All file contents below dir (recursive). */
function filesIn(dir: string): Array<{ path: string; data: Buffer }> {
  const out: Array<{ path: string; data: Buffer }> = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...filesIn(p));
    else out.push({ path: p, data: readFileSync(p) });
  }
  return out;
}

function storedDoc(dir: string): Json | undefined {
  const store = new ConfigStore(dir);
  try {
    return store.get() as Json | undefined;
  } finally {
    store.close();
  }
}

// ---------------------------------------------------------------- AC-1

test('AC-1: with an empty store and no DNS1_URL, API routes answer 503 { setupRequired: true }', async () => {
  const s = await start();
  const requests: Array<{ method: 'GET' | 'POST' | 'PATCH'; url: string; payload?: object }> = [
    { method: 'GET', url: '/api/overview' },
    { method: 'GET', url: '/api/servers' },
    { method: 'GET', url: '/api/config' },
    { method: 'PATCH', url: '/api/config', payload: { pollInterval: 20 } },
    { method: 'GET', url: '/api/settings/rules' },
    { method: 'POST', url: '/api/actions/cache-clear' },
    { method: 'GET', url: '/api/auth/session' },
    { method: 'POST', url: '/api/auth/login', payload: { username: 'x', password: 'y' } },
  ];
  for (const r of requests) {
    const res = await s.app.inject({ ...r, headers: { 'sec-fetch-site': 'same-origin' } });
    assertSetupGate(res, `${r.method} ${r.url}`);
  }
});

test('AC-1: in setup mode /healthz, GET /api/setup and the static frontend still work', async () => {
  const s = await start();
  const health = await s.app.inject({ method: 'GET', url: '/healthz' });
  assert.equal(health.statusCode, 200, health.body);
  assert.deepEqual(jsonOf(health), { status: 'ok', version: '0.0.0-test' });

  await assertSetupRequired(s.app, true);

  const index = await s.app.inject({ method: 'GET', url: '/' });
  assert.notEqual(index.statusCode, 503, `the static frontend must not be gated: ${index.body.slice(0, 200)}`);
  assert.ok(!index.body.includes('setupRequired'), 'the static frontend must not answer the setup gate');
});

test('AC-1: with an empty store but DNS1_URL set, the setup is still offered (#63: the environment is ignored)', async () => {
  const s = await start({ env: { DNS1_URL: 'http://192.0.2.21', AUTH_USERNAME: 'env-admin', AUTH_PASSWORD: 'env-pw-Lr73Kq90' } });
  await assertSetupRequired(s.app, true);
  assertSetupGate(await s.app.inject({ method: 'GET', url: '/api/overview' }), 'GET /api/overview');

  // The first visitor sets the dashboard up; the environment account plays no part.
  const res = await postSetup(s.app, { mode: 'local', ...ADMIN });
  assert.equal(res.statusCode, 200, res.body);
  assert.ok(sessionCookie(res), 'setup signs the visitor in');
  await assertSetupRequired(s.app, false);
  assert.equal((await login(s.app, { username: 'env-admin', password: 'env-pw-Lr73Kq90' }, '198.51.100.40')).statusCode, 401);
  const cfg = await s.app.inject({ method: 'GET', url: '/api/config', headers: withCookie(sessionCookie(res)!) });
  assert.equal(cfg.statusCode, 200, cfg.body);
  assert.deepEqual(jsonOf(cfg).servers, [], 'no server is taken over from DNS1_URL');
});

// ---------------------------------------------------------------- AC-2

test('AC-2: setup with a local account signs the visitor in and leaves setup mode', async () => {
  const s = await start();
  const res = await postSetup(s.app, { mode: 'local', ...ADMIN });
  assert.equal(res.statusCode, 200, res.body);
  const cookie = sessionCookie(res);
  assert.ok(cookie, `setup must set ${COOKIE}: ${String(res.headers['set-cookie'])}`);
  assert.ok(cookie.length >= 43, 'the session token carries 256 random bits');

  await assertSetupRequired(s.app, false);

  const session = await s.app.inject({ method: 'GET', url: '/api/auth/session', headers: withCookie(cookie) });
  assert.equal(session.statusCode, 200, session.body);
  assert.deepEqual(jsonOf(session), {
    authRequired: true,
    authenticated: true,
    username: ADMIN.username,
    methods: { password: true, oidc: null },
  });

  const cfg = await s.app.inject({ method: 'GET', url: '/api/config', headers: withCookie(cookie) });
  assert.equal(cfg.statusCode, 200, cfg.body);
  const body = jsonOf(cfg);
  assert.equal(body.authMode, 'local');
  assert.equal(body.auth.username, ADMIN.username);
  assert.equal(body.auth.passwordSet, true);
  assert.ok(!cfg.body.includes(ADMIN.password), 'the password is never returned');
  assert.ok(!('passwordHash' in body.auth) && !('password' in body.auth), `no password or hash in the API: ${cfg.body}`);

  // Sign-in is now required: without credentials the API answers 401, no longer 503.
  const anonymous = await s.app.inject({ method: 'GET', url: '/api/overview' });
  assert.equal(anonymous.statusCode, 401, anonymous.body);
  assert.deepEqual(jsonOf(anonymous), { error: 'Unauthorized' });
  const signedIn = await s.app.inject({ method: 'GET', url: '/api/overview', headers: withCookie(cookie) });
  assert.notEqual(signedIn.statusCode, 503, signedIn.body);
  assert.notEqual(signedIn.statusCode, 401, signedIn.body);
});

test('AC-2: the local account is stored as a scrypt hash; the plain password is in no file of the data dir', async () => {
  const s = await start();
  assert.equal((await postSetup(s.app, { mode: 'local', ...ADMIN })).statusCode, 200);
  await s.close();

  for (const { path, data } of filesIn(s.dir)) {
    assert.ok(!data.includes(ADMIN.password), `${path} contains the plain password`);
  }
  const doc = storedDoc(s.dir);
  assert.ok(doc, 'the setup is saved in the config store');
  assert.equal(doc.authMode, 'local');
  assert.equal(doc.auth?.username, ADMIN.username);
  assert.equal(doc.auth?.password, undefined, 'no plain password field');
  assert.match(String(doc.auth?.passwordHash), /^scrypt\$/, 'auth.passwordHash is a scrypt hash');
  assert.ok(!String(doc.auth?.passwordHash).includes(ADMIN.password));

  // After a restart the account still works and setup stays done.
  const again = await start({ dir: s.dir });
  await assertSetupRequired(again.app, false);
  const ok = await login(again.app, ADMIN);
  assert.equal(ok.statusCode, 200, ok.body);
  assert.deepEqual(jsonOf(ok), { ok: true, username: ADMIN.username });
  const wrong = await login(again.app, { username: ADMIN.username, password: 'setup-pw-Kq83vLm3' }, '198.51.100.11');
  assert.equal(wrong.statusCode, 401, wrong.body);
});

test('AC-2: a second POST /api/setup answers 409 and does not change the account', async () => {
  const s = await start();
  assert.equal((await postSetup(s.app, { mode: 'local', ...ADMIN })).statusCode, 200);

  const intruder = { username: 'intruder', password: 'intruder-pw-Zt61' };
  for (const body of [{ mode: 'local', ...intruder }, { mode: 'none' }]) {
    const res = await postSetup(s.app, body);
    assert.equal(res.statusCode, 409, `${JSON.stringify(body)}: ${res.body}`);
    assert.equal(sessionCookie(res), undefined, 'a refused setup sets no session');
  }

  assert.equal((await login(s.app, intruder, '198.51.100.20')).statusCode, 401);
  assert.equal((await login(s.app, ADMIN, '198.51.100.21')).statusCode, 200);
  const session = await s.app.inject({ method: 'GET', url: '/api/auth/session' });
  assert.equal(jsonOf(session).authRequired, true, 'mode none was not applied');
});

test('AC-2: of two concurrent setup requests exactly one wins, the other answers 409', async () => {
  const s = await start();
  const other = { username: 'second-admin', password: 'second-pw-Hx52Lq' };
  const [a, b] = await Promise.all([postSetup(s.app, { mode: 'local', ...ADMIN }), postSetup(s.app, { mode: 'local', ...other })]);
  assert.deepEqual([a.statusCode, b.statusCode].sort(), [200, 409], `${a.body} | ${b.body}`);

  const winner = a.statusCode === 200 ? ADMIN : other;
  const loser = a.statusCode === 200 ? other : ADMIN;
  assert.equal((await login(s.app, winner, '198.51.100.30')).statusCode, 200);
  assert.equal((await login(s.app, loser, '198.51.100.31')).statusCode, 401);
});

test('AC-2: setup rejects an empty username and a password shorter than 12 characters, then accepts 12', async () => {
  const s = await start();
  const cases: Array<[unknown, string]> = [
    [{ mode: 'local', username: ADMIN.username, password: 'short-pw-11' }, 'password'],
    [{ mode: 'local', username: '', password: ADMIN.password }, 'username'],
  ];
  for (const [body, path] of cases) {
    const res = await postSetup(s.app, body);
    assert.equal(res.statusCode, 400, `${JSON.stringify(body)}: ${res.body}`);
    const errors = jsonOf(res).errors as Array<{ path: string; message: string }>;
    assert.ok(Array.isArray(errors) && errors.some((e) => e.path === path), `expected an error at "${path}": ${res.body}`);
    assert.equal(sessionCookie(res), undefined);
    assert.ok(!res.body.includes(ADMIN.password) && !res.body.includes('short-pw-11'), 'errors never echo the password');
    await assertSetupRequired(s.app, true);
  }

  const ok = await postSetup(s.app, { mode: 'local', username: ADMIN.username, password: 'exactly-12ch' });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal((await login(s.app, { username: ADMIN.username, password: 'exactly-12ch' })).statusCode, 200);
});

// ---------------------------------------------------------------- AC-3

test('AC-3: setup with mode none stores it and opens the API without sign-in', async () => {
  const s = await start();
  const res = await postSetup(s.app, { mode: 'none' });
  assert.equal(res.statusCode, 200, res.body);

  await assertSetupRequired(s.app, false);
  const session = await s.app.inject({ method: 'GET', url: '/api/auth/session' });
  assert.equal(session.statusCode, 200, session.body);
  assert.deepEqual(jsonOf(session), {
    authRequired: false,
    authenticated: false,
    username: null,
    methods: { password: false, oidc: null },
  });
  const cfg = await s.app.inject({ method: 'GET', url: '/api/config' });
  assert.equal(cfg.statusCode, 200, cfg.body);
  assert.equal(jsonOf(cfg).authMode, 'none');
  const overview = await s.app.inject({ method: 'GET', url: '/api/overview' });
  assert.notEqual(overview.statusCode, 503, overview.body);
  assert.notEqual(overview.statusCode, 401, overview.body);

  // The decision is final for later visitors and survives a restart.
  assert.equal((await postSetup(s.app, { mode: 'local', ...ADMIN })).statusCode, 409);
  await s.close();
  assert.equal(storedDoc(s.dir)?.authMode, 'none');
  const again = await start({ dir: s.dir });
  await assertSetupRequired(again.app, false);
  const cfg2 = await again.app.inject({ method: 'GET', url: '/api/config' });
  assert.equal(cfg2.statusCode, 200, cfg2.body);
  assert.equal(jsonOf(cfg2).authMode, 'none');
});
