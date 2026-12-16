import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import Fastify, { type FastifyInstance, type LightMyRequestResponse } from 'fastify';
import { buildApp as buildDashboard } from '../src/app.ts';
import { ConfigStore, type StoredConfig } from '../src/config-store.ts';
import { registerHealth } from '../src/health.ts';
import { registerSecurity } from '../src/security.ts';

// Ticket #46: sign-in page with sessions (server side).
// Public interface used here:
//   registerSecurity(app, { auth?: { username, password }, dataDir, sessionDays, now?: () => number })
//   registers the security hook plus GET /api/auth/session, POST /api/auth/login, POST /api/auth/logout.
// Session cookie: dns_dashboard_session (HttpOnly, SameSite=Strict, Path=/, Max-Age = sessionDays in seconds,
// Secure on HTTPS). Throttle: 5 failed credential checks per client address (req.ip) within 15 minutes.

type Auth = { username: string; password: string };
type Res = LightMyRequestResponse;

const AUTH: Auth = { username: 'dash-admin', password: 'pw-auth-Q7x!' };
const COOKIE = 'dns_dashboard_session';
const SEC = 1000;
const MIN = 60 * SEC;
const DAY = 86_400 * SEC;
const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);

// Ticket #56: GET /api/auth/session also reports the sign-in methods (`methods`), last key of the body.
const NO_METHODS = { password: false, oidc: null };
const PASSWORD_ONLY = { password: true, oidc: null };

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'dns-dashboard-auth-test-'));
  dirs.push(d);
  return d;
}

/** Injectable clock (ms since epoch). */
class Clock {
  t = T0;
  now = () => this.t;
  set(ms: number) {
    this.t = ms;
  }
}

/** registerSecurity's `oidc` option (ticket #56). */
interface OidcOpts {
  issuer: string;
  clientId: string;
  clientSecret: string;
  publicUrl: string;
  name: string;
  scopes: string[];
  allowedGroups?: string[];
  allowInsecureRequests?: boolean;
}

interface Built {
  app: FastifyInstance;
  clock: Clock;
  dataDir: string;
}

/** Bare Fastify app: health, security (incl. auth routes), a dummy API route and a catch-all static route. */
async function buildApp(
  opts: { auth?: Auth; dataDir?: string; sessionDays?: number; clock?: Clock; oidc?: OidcOpts } = {},
): Promise<Built> {
  const clock = opts.clock ?? new Clock();
  const dataDir = opts.dataDir ?? tempDir();
  const app = Fastify();
  registerHealth(app, { version: '1.0.0' });
  const security = { auth: opts.auth, dataDir, sessionDays: opts.sessionDays ?? 30, now: clock.now };
  await registerSecurity(app, (opts.oidc ? { ...security, oidc: opts.oidc } : security) as Parameters<typeof registerSecurity>[1]);
  app.get('/api/ping', async () => ({ pong: true }));
  app.post('/api/ping', async () => ({ posted: true }));
  app.get('/*', async (req, reply) =>
    reply.type('text/html; charset=utf-8').send(`<!doctype html><title>spa</title><!-- ${req.url} -->`),
  );
  await app.ready();
  return { app, clock, dataDir };
}

const basic = (username: string, password: string) =>
  `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`;

const withCookie = (value: string) => ({ cookie: `${COOKIE}=${value}` });

/** Asserts a JSON response and returns the parsed body. */
function jsonOf(res: Res): unknown {
  assert.match(
    String(res.headers['content-type'] ?? ''),
    /^application\/json/,
    `expected a JSON response, got ${res.statusCode} ${String(res.headers['content-type'])}: ${res.body.slice(0, 200)}`,
  );
  return res.json();
}

function setCookieLines(res: Res): string[] {
  const h = res.headers['set-cookie'];
  if (h === undefined) return [];
  return Array.isArray(h) ? h : [String(h)];
}

interface Cookie {
  value: string;
  /** Attribute names lower-cased; flags map to true. */
  attrs: Map<string, string | true>;
}

/** The Set-Cookie for the session cookie, parsed; undefined if the response sets none. */
function sessionCookie(res: Res): Cookie | undefined {
  const line = setCookieLines(res).find((l) => l.trimStart().startsWith(`${COOKIE}=`));
  if (line === undefined) return undefined;
  const [first, ...rest] = line.split(';');
  const value = first.slice(first.indexOf('=') + 1).trim();
  const attrs = new Map<string, string | true>();
  for (const part of rest) {
    const p = part.trim();
    if (p === '') continue;
    const eq = p.indexOf('=');
    if (eq < 0) attrs.set(p.toLowerCase(), true);
    else attrs.set(p.slice(0, eq).trim().toLowerCase(), p.slice(eq + 1).trim());
  }
  return { value, attrs };
}

/** A response "sets no session cookie" if it has none, or only one that clears it. */
function assertNoSessionSet(res: Res): void {
  const c = sessionCookie(res);
  if (c === undefined) return;
  assert.ok(c.value === '' || c.attrs.get('max-age') === '0', `unexpected session cookie: ${setCookieLines(res).join(' | ')}`);
}

async function login(app: FastifyInstance, body: unknown, opts: { ip?: string; headers?: Record<string, string> } = {}) {
  return app.inject({
    method: 'POST',
    url: '/api/auth/login',
    ...(body === undefined ? {} : { payload: body as object }),
    headers: opts.headers,
    remoteAddress: opts.ip,
  });
}

/** Signs in with the given credentials, asserts success and returns the cookie value. */
async function signIn(app: FastifyInstance, auth: Auth = AUTH, ip?: string): Promise<string> {
  const res = await login(app, { username: auth.username, password: auth.password }, { ip });
  assert.equal(res.statusCode, 200, `sign-in failed: ${res.statusCode} ${res.body}`);
  const c = sessionCookie(res);
  assert.ok(c && c.value !== '', `sign-in must set ${COOKIE}: ${setCookieLines(res).join(' | ')}`);
  return c.value;
}

const ping = (app: FastifyInstance, headers: Record<string, string> = {}, ip?: string) =>
  app.inject({ method: 'GET', url: '/api/ping', headers, remoteAddress: ip });

const session = (app: FastifyInstance, headers: Record<string, string> = {}) =>
  app.inject({ method: 'GET', url: '/api/auth/session', headers });

/** Asserts the 401 for unauthenticated API requests: JSON body, no Basic challenge, route not run. */
function assertUnauthorized(res: Res): void {
  assert.equal(res.statusCode, 401, `expected 401, got ${res.statusCode}: ${res.body}`);
  assert.equal(res.headers['www-authenticate'], undefined, 'no WWW-Authenticate header (no browser popup)');
  assert.deepEqual(jsonOf(res), { error: 'Unauthorized' });
}

/** Asserts a 429 with Retry-After = expected seconds and no session cookie. */
function assertThrottled(res: Res, retryAfter: number): void {
  assert.equal(res.statusCode, 429, `expected 429, got ${res.statusCode}: ${res.body}`);
  assert.equal(res.headers['retry-after'], String(retryAfter), 'Retry-After must hold the remaining seconds');
  assertNoSessionSet(res);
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

// ---------------------------------------------------------------- AC-1

test('AC-1: without auth GET /api/auth/session reports no auth required and /api/* works without credentials', async () => {
  const { app } = await buildApp();
  try {
    const res = await session(app);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(jsonOf(res), { authRequired: false, authenticated: false, username: null, methods: NO_METHODS });

    const get = await ping(app);
    assert.equal(get.statusCode, 200);
    assert.deepEqual(get.json(), { pong: true });

    const post = await app.inject({ method: 'POST', url: '/api/ping' });
    assert.equal(post.statusCode, 200);
    assert.deepEqual(post.json(), { posted: true });
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------- AC-2

test('AC-2: with auth an /api/* route without cookie or Basic header answers 401 JSON without WWW-Authenticate', async () => {
  const { app } = await buildApp({ auth: AUTH });
  try {
    assertUnauthorized(await ping(app));
    const post = await app.inject({ method: 'POST', url: '/api/ping' });
    assertUnauthorized(post);
    assert.ok(!post.body.includes('posted'), 'route must not run');
    // An unknown session cookie is no better than none.
    assertUnauthorized(await ping(app, withCookie('not-a-real-session-token-0123456789abcdefghijklmnop')));
  } finally {
    await app.close();
  }
});

test('AC-2: with auth /healthz, / and static files answer without credentials', async () => {
  const { app } = await buildApp({ auth: AUTH });
  try {
    const health = await app.inject({ method: 'GET', url: '/healthz' });
    assert.equal(health.statusCode, 200);
    assert.deepEqual(health.json(), { status: 'ok', version: '1.0.0' });

    for (const url of ['/', '/index.html', '/assets/index-abc123.js', '/favicon.svg']) {
      const res = await app.inject({ method: 'GET', url });
      assert.equal(res.statusCode, 200, `${url} must be public, got ${res.statusCode}`);
      assert.ok(res.body.includes('<title>spa</title>'), `${url} must be served by the static route`);
      assert.equal(res.headers['www-authenticate'], undefined);
    }
  } finally {
    await app.close();
  }
});

test('AC-2: with auth GET /api/auth/session without credentials reports authRequired and not authenticated', async () => {
  const { app } = await buildApp({ auth: AUTH });
  try {
    const res = await session(app);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(jsonOf(res), { authRequired: true, authenticated: false, username: null, methods: PASSWORD_ONLY });
  } finally {
    await app.close();
  }
});

/**
 * Regression for an auth bypass via percent-encoding: the router decodes the path before matching, so an
 * encoded spelling of /api/ping may reach the protected handler. Without credentials the answer must be the
 * AC-2 401 or, for spellings the router does not map to the API route, the public static catch-all; never the
 * protected route's payload.
 */
function assertNotReached(res: Res, label: string): void {
  assert.ok(!/pong|posted/.test(res.body), `${label}: protected handler ran (${res.statusCode}: ${res.body})`);
  if (res.statusCode === 401) {
    assert.equal(res.headers['www-authenticate'], undefined, `${label}: no WWW-Authenticate header`);
    assert.deepEqual(jsonOf(res), { error: 'Unauthorized' }, label);
    return;
  }
  assert.equal(res.statusCode, 200, `${label}: expected 401 or the static route, got ${res.statusCode}: ${res.body}`);
  assert.ok(res.body.includes('<title>spa</title>'), `${label}: expected the static route, got: ${res.body.slice(0, 200)}`);
}

test('AC-2: with auth percent-encoded spellings of a protected GET route without credentials do not reach the handler', async () => {
  const { app } = await buildApp({ auth: AUTH });
  try {
    for (const url of [
      '/%61pi/ping',
      '/a%70i/ping',
      '/ap%69/ping',
      '/%61%70%69/ping',
      '/api/%70ing',
      '/%61pi/%70ing',
      '/%61pi/ping?x=1',
      '/%61pi/ping?x=%zz',
      '/%41PI/ping',
      '/%2561pi/ping',
    ]) {
      assertNotReached(await app.inject({ method: 'GET', url }), `GET ${url}`);
    }
  } finally {
    await app.close();
  }
});

test('AC-2: with auth percent-encoded spellings of a protected POST route without credentials answer 401', async () => {
  const { app } = await buildApp({ auth: AUTH });
  try {
    for (const url of ['/%61pi/ping', '/a%70i/ping', '/api/%70ing', '/%61%70%69/%70ing']) {
      const res = await app.inject({ method: 'POST', url, headers: { 'sec-fetch-site': 'same-origin' } });
      assert.ok(!res.body.includes('posted'), `POST ${url}: protected handler ran (${res.statusCode}: ${res.body})`);
      assertUnauthorized(res);
    }
  } finally {
    await app.close();
  }
});

test('AC-2: with auth malformed escapes in an API path neither reach the handler nor crash the server', async () => {
  const { app } = await buildApp({ auth: AUTH });
  try {
    for (const method of ['GET', 'POST'] as const) {
      for (const url of ['/api/%zz', '/%61pi/%zz', '/%61pi/ping%zz', '/%zzapi/ping', '/api/ping%', '/%61pi/ping%E0%A4%A']) {
        const res = await app.inject({ method, url });
        const label = `${method} ${url}`;
        assert.ok(!/pong|posted/.test(res.body), `${label}: protected handler ran (${res.statusCode}: ${res.body})`);
        assert.ok(res.statusCode < 500, `${label}: server error ${res.statusCode}: ${res.body}`);
        assert.notEqual(res.statusCode, 200, `${label}: must not answer 200 for an API path without credentials`);
      }
    }
    // The server still works afterwards.
    assertUnauthorized(await ping(app));
    assert.equal((await ping(app, { authorization: basic(AUTH.username, AUTH.password) })).statusCode, 200);
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------- AC-3

test('AC-3: a correct sign-in answers ok with the username and sets the session cookie attributes', async () => {
  const { app } = await buildApp({ auth: AUTH, sessionDays: 7 });
  try {
    const res = await login(app, { username: AUTH.username, password: AUTH.password });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(jsonOf(res), { ok: true, username: AUTH.username });
    const c = sessionCookie(res);
    assert.ok(c, `expected a ${COOKIE} cookie: ${setCookieLines(res).join(' | ')}`);
    assert.ok(c.value.length >= 43, `token must carry 256 random bits, got "${c.value}"`);
    assert.equal(c.attrs.get('httponly'), true, 'HttpOnly');
    assert.equal(String(c.attrs.get('samesite')).toLowerCase(), 'strict', 'SameSite=Strict');
    assert.equal(c.attrs.get('path'), '/', 'Path=/');
    assert.equal(c.attrs.get('max-age'), String(7 * 86_400), 'Max-Age = sessionDays in seconds');
    assert.equal(c.attrs.has('secure'), false, 'no Secure on plain HTTP');

    // Every sign-in gets its own random token.
    const second = await signIn(app);
    assert.notEqual(second, c.value);
  } finally {
    await app.close();
  }
});

test('AC-3: Max-Age follows the configured sessionDays', async () => {
  const { app } = await buildApp({ auth: AUTH, sessionDays: 30 });
  try {
    const res = await login(app, { username: AUTH.username, password: AUTH.password });
    assert.equal(res.statusCode, 200);
    assert.equal(sessionCookie(res)?.attrs.get('max-age'), String(30 * 86_400));
  } finally {
    await app.close();
  }
});

test('AC-3: the cookie is Secure when X-Forwarded-Proto starts with https, otherwise not', async () => {
  const { app } = await buildApp({ auth: AUTH });
  try {
    const cases: Array<[Record<string, string>, boolean]> = [
      [{ 'x-forwarded-proto': 'https' }, true],
      [{ 'x-forwarded-proto': 'https, http' }, true],
      [{ 'x-forwarded-proto': 'http' }, false],
      [{ 'x-forwarded-proto': 'http, https' }, false],
      [{}, false],
    ];
    for (const [headers, secure] of cases) {
      const res = await login(app, { username: AUTH.username, password: AUTH.password }, { headers });
      assert.equal(res.statusCode, 200);
      const c = sessionCookie(res);
      assert.ok(c, 'session cookie set');
      assert.equal(c.attrs.has('secure'), secure, `Secure for ${JSON.stringify(headers)}`);
    }
  } finally {
    await app.close();
  }
});

test('AC-3: with the session cookie protected routes answer normally and the session reports the user', async () => {
  const other: Auth = { username: 'operator', password: 'p:ss:wörd' };
  const { app } = await buildApp({ auth: other });
  try {
    // Credentials come from the configuration, not a fixed value.
    const wrong = await login(app, { username: AUTH.username, password: AUTH.password });
    assert.equal(wrong.statusCode, 401);

    const res = await login(app, { username: other.username, password: other.password });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(jsonOf(res), { ok: true, username: 'operator' });
    const value = sessionCookie(res)?.value;
    assert.ok(value);

    const get = await ping(app, withCookie(value));
    assert.equal(get.statusCode, 200);
    assert.deepEqual(get.json(), { pong: true });

    const post = await app.inject({ method: 'POST', url: '/api/ping', headers: withCookie(value) });
    assert.equal(post.statusCode, 200);
    assert.deepEqual(post.json(), { posted: true });

    const s = await session(app, withCookie(value));
    assert.equal(s.statusCode, 200);
    assert.deepEqual(jsonOf(s), { authRequired: true, authenticated: true, username: 'operator', methods: PASSWORD_ONLY });
  } finally {
    await app.close();
  }
});

test('AC-3: a cross-site sign-in is rejected with 403 (Sec-Fetch-Site check covers the auth routes)', async () => {
  const { app } = await buildApp({ auth: AUTH });
  try {
    const res = await login(
      app,
      { username: AUTH.username, password: AUTH.password },
      { headers: { 'sec-fetch-site': 'cross-site' } },
    );
    assert.equal(res.statusCode, 403);
    assertNoSessionSet(res);
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------- AC-4

test('AC-4: wrong username, wrong password and malformed bodies answer the same 401 and set no cookie', async () => {
  const { app } = await buildApp({ auth: AUTH });
  try {
    const cases: Array<[string, unknown, Record<string, string>?]> = [
      ['wrong username', { username: 'dash-admin2', password: AUTH.password }],
      ['wrong password', { username: AUTH.username, password: 'pw-auth-Q7x?' }],
      ['password prefix', { username: AUTH.username, password: 'pw-auth' }],
      ['empty object', {}],
      ['missing password', { username: AUTH.username }],
      ['non-string fields', { username: 1, password: ['pw-auth-Q7x!'] }],
      ['JSON null', 'null', { 'content-type': 'application/json' }],
      ['JSON string', JSON.stringify(`${AUTH.username}:${AUTH.password}`), { 'content-type': 'application/json' }],
      ['plain text body', `${AUTH.username}:${AUTH.password}`, { 'content-type': 'text/plain' }],
      ['no body', undefined],
    ];
    let n = 0;
    for (const [label, body, headers] of cases) {
      // A fresh address per case, so the throttle (AC-8) does not interfere.
      const res = await login(app, body, { headers, ip: `198.51.100.${++n}` });
      assert.equal(res.statusCode, 401, `${label}: expected 401, got ${res.statusCode}: ${res.body}`);
      assert.deepEqual(jsonOf(res), { error: 'Invalid username or password' }, label);
      assert.equal(res.headers['www-authenticate'], undefined, label);
      assertNoSessionSet(res);
    }
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------- AC-5

test('AC-5: sign-out answers 200, clears the cookie and the old cookie is rejected afterwards', async () => {
  const { app } = await buildApp({ auth: AUTH });
  try {
    const value = await signIn(app);
    assert.equal((await ping(app, withCookie(value))).statusCode, 200);

    const res = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: withCookie(value) });
    assert.equal(res.statusCode, 200);
    const cleared = sessionCookie(res);
    assert.ok(cleared, `logout must send a ${COOKIE} Set-Cookie: ${setCookieLines(res).join(' | ')}`);
    assert.equal(cleared.attrs.get('max-age'), '0', 'Max-Age=0 clears the cookie');

    assertUnauthorized(await ping(app, withCookie(value)));
    const s = await session(app, withCookie(value));
    assert.deepEqual(jsonOf(s), { authRequired: true, authenticated: false, username: null, methods: PASSWORD_ONLY });
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------- AC-6

test('AC-6: a session is accepted one second before sessionDays have passed and rejected after', async () => {
  const { app, clock } = await buildApp({ auth: AUTH, sessionDays: 2 });
  try {
    clock.set(T0);
    const early = await signIn(app);
    const late = await signIn(app);

    clock.set(T0 + 2 * DAY - SEC);
    const ok = await ping(app, withCookie(early));
    assert.equal(ok.statusCode, 200, 'still valid one second before the limit');
    assert.deepEqual(ok.json(), { pong: true });

    clock.set(T0 + 2 * DAY + SEC);
    assertUnauthorized(await ping(app, withCookie(late)));
    const s = await session(app, withCookie(late));
    assert.deepEqual(jsonOf(s), { authRequired: true, authenticated: false, username: null, methods: PASSWORD_ONLY });
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------- AC-7

test('AC-7: sessions survive a restart with the same dataDir and credentials, not with other credentials', async () => {
  const dataDir = tempDir();
  const first = await buildApp({ auth: AUTH, dataDir });
  const value = await signIn(first.app);
  await first.app.close();

  const same = await buildApp({ auth: { ...AUTH }, dataDir });
  try {
    const res = await ping(same.app, withCookie(value));
    assert.equal(res.statusCode, 200, 'same dataDir and credentials: session still valid');
    assert.deepEqual(res.json(), { pong: true });
    const s = await session(same.app, withCookie(value));
    assert.deepEqual(jsonOf(s), { authRequired: true, authenticated: true, username: AUTH.username, methods: PASSWORD_ONLY });
  } finally {
    await same.app.close();
  }

  // Control: the session lives in dataDir, not in process memory.
  const elsewhere = await buildApp({ auth: AUTH, dataDir: tempDir() });
  try {
    assertUnauthorized(await ping(elsewhere.app, withCookie(value)));
  } finally {
    await elsewhere.app.close();
  }

  const newPassword = await buildApp({ auth: { username: AUTH.username, password: 'pw-auth-rotated-9' }, dataDir });
  try {
    assertUnauthorized(await ping(newPassword.app, withCookie(value)));
  } finally {
    await newPassword.app.close();
  }
});

test('AC-7: a changed AUTH_USERNAME also invalidates older sessions', async () => {
  const dataDir = tempDir();
  const first = await buildApp({ auth: AUTH, dataDir });
  const value = await signIn(first.app);
  await first.app.close();

  const renamed = await buildApp({ auth: { username: 'dash-admin-new', password: AUTH.password }, dataDir });
  try {
    assertUnauthorized(await ping(renamed.app, withCookie(value)));
  } finally {
    await renamed.app.close();
  }
});

test('AC-7: the session token is not stored in dataDir in plain text', async () => {
  const dataDir = tempDir();
  const first = await buildApp({ auth: AUTH, dataDir });
  const tokens = [await signIn(first.app), await signIn(first.app)];
  await first.app.close();

  const files = filesIn(dataDir);
  assert.ok(files.length > 0, 'sessions must be persisted in dataDir');
  for (const { path, data } of files) {
    for (const token of tokens) {
      assert.ok(!data.includes(token), `${path} contains a session token in plain text`);
    }
  }
});

// ---------------------------------------------------------------- AC-8

const IP = '203.0.113.5';
const OTHER_IP = '203.0.113.77';
const WRONG = { username: AUTH.username, password: 'wrong-password' };
const RIGHT = { username: AUTH.username, password: AUTH.password };

async function failLogins(app: FastifyInstance, count: number, ip = IP) {
  for (let i = 0; i < count; i++) {
    const res = await login(app, WRONG, { ip });
    assert.equal(res.statusCode, 401, `failed attempt ${i + 1} must answer 401, got ${res.statusCode}`);
  }
}

test('AC-8: after 5 failed sign-ins the 6th attempt answers 429 with Retry-After even with correct credentials', async () => {
  const { app, clock } = await buildApp({ auth: AUTH });
  try {
    clock.set(T0);
    await failLogins(app, 5);

    clock.set(T0 + MIN);
    assertThrottled(await login(app, RIGHT, { ip: IP }), 14 * 60);

    clock.set(T0 + 10 * MIN);
    assertThrottled(await login(app, RIGHT, { ip: IP }), 5 * 60);

    // The block is per client address.
    const other = await login(app, RIGHT, { ip: OTHER_IP });
    assert.equal(other.statusCode, 200, 'another address is not blocked');
  } finally {
    await app.close();
  }
});

test('AC-8: after the window has passed a correct sign-in succeeds again', async () => {
  const { app, clock } = await buildApp({ auth: AUTH });
  try {
    clock.set(T0);
    await failLogins(app, 5);
    clock.set(T0 + MIN);
    assertThrottled(await login(app, RIGHT, { ip: IP }), 14 * 60);

    clock.set(T0 + 15 * MIN + SEC);
    const res = await login(app, RIGHT, { ip: IP });
    assert.equal(res.statusCode, 200, `expected 200 after the window, got ${res.statusCode}: ${res.body}`);
    assert.ok(sessionCookie(res)?.value);
  } finally {
    await app.close();
  }
});

test('AC-8: failures spread over more than 15 minutes do not block', async () => {
  const { app, clock } = await buildApp({ auth: AUTH });
  try {
    clock.set(T0);
    await failLogins(app, 4);
    clock.set(T0 + 15 * MIN + SEC);
    await failLogins(app, 1);
    const res = await login(app, RIGHT, { ip: IP });
    assert.equal(res.statusCode, 200, `only one failure lies within the last 15 minutes, got ${res.statusCode}`);
  } finally {
    await app.close();
  }
});

test('AC-8: a successful sign-in before the limit resets the counter', async () => {
  const { app, clock } = await buildApp({ auth: AUTH });
  try {
    clock.set(T0);
    await failLogins(app, 4);
    assert.equal((await login(app, RIGHT, { ip: IP })).statusCode, 200);

    // Without the reset these would be failures 5–8 and the block would start after the 5th.
    await failLogins(app, 4);
    const res = await login(app, RIGHT, { ip: IP });
    assert.equal(res.statusCode, 200, `counter must have been reset, got ${res.statusCode}`);

    // The counter still works after a reset.
    await failLogins(app, 5);
    assertThrottled(await login(app, RIGHT, { ip: IP }), 15 * 60);
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------- AC-9

test('AC-9: a valid Basic header is accepted, invalid Basic credentials answer 401 without WWW-Authenticate', async () => {
  const { app } = await buildApp({ auth: AUTH });
  try {
    const authorization = basic(AUTH.username, AUTH.password);
    const get = await ping(app, { authorization });
    assert.equal(get.statusCode, 200);
    assert.deepEqual(get.json(), { pong: true });
    const post = await app.inject({ method: 'POST', url: '/api/ping', headers: { authorization } });
    assert.equal(post.statusCode, 200);
    assert.deepEqual(post.json(), { posted: true });

    let n = 0;
    for (const header of [basic(AUTH.username, 'nope'), basic('someone', AUTH.password), 'Basic !!!garbage!!!']) {
      assertUnauthorized(await ping(app, { authorization: header }, `198.51.100.${++n}`));
    }
  } finally {
    await app.close();
  }
});

test('AC-9: failed Basic checks count towards the throttle', async () => {
  const { app, clock } = await buildApp({ auth: AUTH });
  try {
    clock.set(T0);
    for (let i = 0; i < 5; i++) assertUnauthorized(await ping(app, { authorization: basic(AUTH.username, 'nope') }, IP));

    clock.set(T0 + MIN);
    assertThrottled(await login(app, RIGHT, { ip: IP }), 14 * 60);
    const blockedBasic = await ping(app, { authorization: basic(AUTH.username, AUTH.password) }, IP);
    assert.equal(blockedBasic.statusCode, 429, 'while blocked, even a valid Basic header answers 429');
    assert.ok(!blockedBasic.body.includes('pong'), 'route must not run');

    const other = await ping(app, { authorization: basic(AUTH.username, AUTH.password) }, OTHER_IP);
    assert.equal(other.statusCode, 200, 'another address is not blocked');
  } finally {
    await app.close();
  }
});

test('AC-9: failed sign-ins and failed Basic checks share one counter', async () => {
  const { app, clock } = await buildApp({ auth: AUTH });
  try {
    clock.set(T0);
    await failLogins(app, 3);
    for (let i = 0; i < 2; i++) assertUnauthorized(await ping(app, { authorization: basic('x', 'y') }, IP));
    assertThrottled(await login(app, RIGHT, { ip: IP }), 15 * 60);
  } finally {
    await app.close();
  }
});

// ================================================================ Ticket #56 (OIDC), parts without an IdP
// The flows that need an identity provider are in oidc.test.ts. Discovery is lazy, so an unreachable issuer is fine
// here: none of these tests calls GET /api/auth/oidc/start with OIDC configured.

const OIDC: OidcOpts = {
  issuer: 'https://auth.home.example.invalid/application/o/dns-dashboard/',
  clientId: 'dns-dashboard-client',
  clientSecret: 'oidc-secret-auth-test-Z8',
  publicUrl: 'https://dns.home.example.invalid',
  name: 'Authentik',
  scopes: ['openid', 'profile', 'email'],
};
const SESSION_KEYS = ['authRequired', 'authenticated', 'username', 'methods'];

/** Asserts the exact GET /api/auth/session body, including the key order. */
async function assertSessionBody(app: FastifyInstance, expected: object, headers: Record<string, string> = {}) {
  const res = await session(app, headers);
  assert.equal(res.statusCode, 200);
  const body = jsonOf(res) as object;
  assert.deepEqual(body, expected);
  assert.deepEqual(Object.keys(body), SESSION_KEYS, 'key order authRequired, authenticated, username, methods');
  assert.equal(res.body, JSON.stringify(expected), 'serialized body');
}

// ---------------------------------------------------------------- #56 AC-1 (session reports the sign-in methods)

test('AC-1: with only local credentials GET /api/auth/session reports methods password true, oidc null', async () => {
  const { app } = await buildApp({ auth: AUTH });
  try {
    await assertSessionBody(app, { authRequired: true, authenticated: false, username: null, methods: { password: true, oidc: null } });
  } finally {
    await app.close();
  }
});

test('AC-1: with nothing configured GET /api/auth/session reports no auth and no methods', async () => {
  const { app } = await buildApp();
  try {
    await assertSessionBody(app, { authRequired: false, authenticated: false, username: null, methods: { password: false, oidc: null } });
  } finally {
    await app.close();
  }
});

test('AC-1: with only OIDC GET /api/auth/session reports authRequired and the OIDC name, protected routes answer 401', async () => {
  const { app } = await buildApp({ oidc: OIDC });
  try {
    await assertSessionBody(app, {
      authRequired: true,
      authenticated: false,
      username: null,
      methods: { password: false, oidc: { name: 'Authentik' } },
    });
    assertUnauthorized(await ping(app));
    const post = await app.inject({ method: 'POST', url: '/api/ping' });
    assertUnauthorized(post);
    assert.ok(!post.body.includes('posted'), 'route must not run');
    assertUnauthorized(await ping(app, withCookie('not-a-real-session-token-0123456789abcdefghijklmnop')));
    // Public parts stay public.
    assert.equal((await app.inject({ method: 'GET', url: '/healthz' })).statusCode, 200);
    assert.equal((await app.inject({ method: 'GET', url: '/' })).statusCode, 200);
  } finally {
    await app.close();
  }
});

test('AC-1: the OIDC name in methods comes from the configuration', async () => {
  const { app } = await buildApp({ oidc: { ...OIDC, name: 'Home SSO' }, auth: AUTH });
  try {
    await assertSessionBody(app, {
      authRequired: true,
      authenticated: false,
      username: null,
      methods: { password: true, oidc: { name: 'Home SSO' } },
    });
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------- #56 AC-7 (routes per configured method)

test('AC-7: without OIDC GET /api/auth/oidc/start and /api/auth/oidc/callback answer 404', async () => {
  for (const auth of [undefined, AUTH]) {
    const { app } = await buildApp({ auth });
    try {
      for (const url of ['/api/auth/oidc/start', '/api/auth/oidc/callback', '/api/auth/oidc/callback?code=abc&state=xyz']) {
        const res = await app.inject({ method: 'GET', url });
        assert.equal(res.statusCode, 404, `${url} (local auth: ${auth !== undefined}): expected 404, got ${res.statusCode}`);
        assert.equal(res.headers.location, undefined, `${url}: no redirect`);
        assert.equal(res.headers['set-cookie'], undefined, `${url}: no cookie`);
      }
    } finally {
      await app.close();
    }
  }
});

test('AC-7: with only OIDC POST /api/auth/login answers 404 and any Authorization: Basic header answers 401', async () => {
  const { app } = await buildApp({ oidc: OIDC });
  try {
    for (const body of [{ username: AUTH.username, password: AUTH.password }, { username: '', password: '' }, {}]) {
      const res = await login(app, body);
      assert.equal(res.statusCode, 404, `login: expected 404, got ${res.statusCode}: ${res.body}`);
      assertNoSessionSet(res);
    }
    let n = 0;
    for (const header of [
      basic(AUTH.username, AUTH.password),
      basic('netleader', 'anything'),
      basic(OIDC.clientId, OIDC.clientSecret),
      basic('', ''),
      'Basic !!!garbage!!!',
    ]) {
      const res = await ping(app, { authorization: header }, `198.51.100.${++n}`);
      assert.ok(!res.body.includes('pong'), `${header}: route must not run`);
      assertUnauthorized(res);
    }
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------- #56 AC-8 (both methods: #46 behaviour holds)

test('AC-8: with local credentials and OIDC local sign-in, the session and Basic Auth work as in #46', async () => {
  const { app } = await buildApp({ auth: AUTH, oidc: OIDC, sessionDays: 7 });
  try {
    const res = await login(app, { username: AUTH.username, password: AUTH.password });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(jsonOf(res), { ok: true, username: AUTH.username });
    const c = sessionCookie(res);
    assert.ok(c && c.value.length >= 43);
    assert.equal(c.attrs.get('httponly'), true);
    assert.equal(String(c.attrs.get('samesite')).toLowerCase(), 'strict');
    assert.equal(c.attrs.get('path'), '/');
    assert.equal(c.attrs.get('max-age'), String(7 * 86_400));

    const get = await ping(app, withCookie(c.value));
    assert.equal(get.statusCode, 200);
    assert.deepEqual(get.json(), { pong: true });
    await assertSessionBody(
      app,
      { authRequired: true, authenticated: true, username: AUTH.username, methods: { password: true, oidc: { name: 'Authentik' } } },
      withCookie(c.value),
    );

    const viaBasic = await ping(app, { authorization: basic(AUTH.username, AUTH.password) });
    assert.equal(viaBasic.statusCode, 200);
    assert.deepEqual(viaBasic.json(), { pong: true });
    assertUnauthorized(await ping(app, { authorization: basic(AUTH.username, 'nope') }, '198.51.100.200'));

    const wrong = await login(app, { username: AUTH.username, password: 'nope' }, { ip: '198.51.100.201' });
    assert.equal(wrong.statusCode, 401);
    assert.deepEqual(jsonOf(wrong), { error: 'Invalid username or password' });
  } finally {
    await app.close();
  }
});

test('AC-8: with local credentials and OIDC the throttle blocks after 5 failures and logout ends the session', async () => {
  const { app, clock } = await buildApp({ auth: AUTH, oidc: OIDC });
  try {
    clock.set(T0);
    await failLogins(app, 3);
    for (let i = 0; i < 2; i++) assertUnauthorized(await ping(app, { authorization: basic('x', 'y') }, IP));
    clock.set(T0 + MIN);
    assertThrottled(await login(app, RIGHT, { ip: IP }), 14 * 60);
    assert.equal((await ping(app, { authorization: basic(AUTH.username, AUTH.password) }, IP)).statusCode, 429);

    const value = await signIn(app, AUTH, OTHER_IP);
    assert.equal((await ping(app, withCookie(value))).statusCode, 200);
    const out = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: withCookie(value) });
    assert.equal(out.statusCode, 200);
    assert.equal(sessionCookie(out)?.attrs.get('max-age'), '0');
    assertUnauthorized(await ping(app, withCookie(value)));
    await assertSessionBody(
      app,
      { authRequired: true, authenticated: false, username: null, methods: { password: true, oidc: { name: 'Authentik' } } },
      withCookie(value),
    );
  } finally {
    await app.close();
  }
});

// ================================================================ Ticket #61: sign-in configured in the store
// Public interface used here (decisions recorded on the ticket):
//   buildApp({ env, dataDir, start: false }) from app.ts (the whole app; an empty store without DNS1_URL starts in
//     setup mode). POST /api/setup { mode: 'local', username, password } creates the local account (scrypt hash in
//     the store) and answers with a session cookie.
//   Stored config: `authMode` ('local' | 'oidc' | 'local+oidc' | 'none'), `auth` (local account), `oidc`, `sessionDays`.
//     A stored `auth: { username, password }` from #59 (plain) is still accepted.
//   POST /api/config/account { currentPassword, username?, newPassword? } (signed in) changes the local account:
//     -> 200 { ok: true, username }; the response may set a fresh session cookie for the caller.
//     -> 400 { errors: [{ path, message }] }: wrong current password at 'currentPassword', a new password shorter
//        than 12 characters at 'newPassword'. Nothing changes.
//     A successful change invalidates all other sessions.
//   PATCH /api/config cannot change the local account (400 with an error path starting with 'auth').
//   PATCH /api/config { sessionDays } (1..365, else 400 at 'sessionDays') applies live to new sessions.

const STORE_ADMIN: Auth = { username: 'dash-admin', password: 'store-pw-Lm47Qz9w' };

/** A stored config with servers and the #59-style local account. */
const SEEDED: StoredConfig & { authMode: string } = {
  servers: [{ id: 'dns1', name: 'Alpha', url: 'http://192.0.2.11', color: '#199e70' }],
  origin: 'auto',
  pollInterval: 10,
  querylogPollInterval: 5,
  historyRawDays: 7,
  historyHourlyDays: 365,
  dnsProbeDomain: 'probe.example.com',
  dnsProbeInterval: 60,
  updateCheckUrl: 'https://releases.example.com/version.json',
  authMode: 'local',
  auth: { username: STORE_ADMIN.username, password: STORE_ADMIN.password },
  sessionDays: 30,
  logLevel: 'warn',
  dockerHost: 'unix:///var/run/docker.sock',
};

const dashboards: Array<() => Promise<void>> = [];
after(async () => {
  for (const c of dashboards.splice(0)) await c().catch(() => undefined);
});

interface Dashboard {
  app: FastifyInstance;
  dir: string;
  close: () => Promise<void>;
}

/** Starts the whole app (timers off) on a data dir, optionally seeded with a stored config; env holds DATA_DIR only. */
async function startDashboard(opts: { cfg?: object; dir?: string } = {}): Promise<Dashboard> {
  const dir = opts.dir ?? tempDir();
  if (opts.cfg) {
    const store = new ConfigStore(dir);
    store.save(structuredClone(opts.cfg) as StoredConfig);
    store.close();
  }
  const built = await buildDashboard({ env: { DATA_DIR: dir } as NodeJS.ProcessEnv, dataDir: dir, start: false, version: '0.0.0-test' });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await built.close();
  };
  dashboards.push(close);
  return { app: built.app, dir, close };
}

/** Starts the app on an empty data dir and creates the local account through the first-run setup. */
async function setUpLocal(account: Auth = STORE_ADMIN): Promise<Dashboard & { cookie: string }> {
  const d = await startDashboard();
  const res = await d.app.inject({
    method: 'POST',
    url: '/api/setup',
    payload: { mode: 'local', username: account.username, password: account.password },
    headers: { 'sec-fetch-site': 'same-origin' },
  });
  assert.equal(res.statusCode, 200, `setup failed: ${res.statusCode} ${res.body}`);
  const c = sessionCookie(res);
  assert.ok(c && c.value !== '', 'setup must set the session cookie');
  return { ...d, cookie: c.value };
}

const getConfigAs = (app: FastifyInstance, headers: Record<string, string>, ip?: string) =>
  app.inject({ method: 'GET', url: '/api/config', headers, remoteAddress: ip });

const changeAccount = (app: FastifyInstance, cookie: string, body: object) =>
  app.inject({
    method: 'POST',
    url: '/api/config/account',
    payload: body,
    headers: { ...withCookie(cookie), 'sec-fetch-site': 'same-origin' },
  });

/** Whether a session cookie is (still) signed in. */
async function signedIn(app: FastifyInstance, cookie: string): Promise<boolean> {
  const res = await session(app, withCookie(cookie));
  assert.equal(res.statusCode, 200, res.body);
  return (jsonOf(res) as { authenticated: boolean }).authenticated;
}

function errorPaths(res: Res): string[] {
  const body = jsonOf(res) as { errors?: Array<{ path: string; message: string }> };
  assert.ok(Array.isArray(body.errors), `expected { errors: [...] }: ${res.body}`);
  return body.errors.map((e) => e.path);
}

// ---------------------------------------------------------------- #61 AC-4

test('AC-4: with the local account from the store, form sign-in succeeds or fails exactly as before', async () => {
  const d = await setUpLocal();
  const ok = await login(d.app, { username: STORE_ADMIN.username, password: STORE_ADMIN.password }, { ip: '198.51.100.40' });
  assert.equal(ok.statusCode, 200, ok.body);
  assert.deepEqual(jsonOf(ok), { ok: true, username: STORE_ADMIN.username });
  const c = sessionCookie(ok);
  assert.ok(c && c.value.length >= 43);
  assert.equal(c.attrs.get('httponly'), true);
  assert.equal(String(c.attrs.get('samesite')).toLowerCase(), 'strict');
  assert.equal(c.attrs.get('path'), '/');
  assert.equal(c.attrs.get('max-age'), String(30 * 86_400), 'default session lifetime of 30 days');
  assert.equal(await signedIn(d.app, c.value), true);

  const cases: Array<[string, unknown]> = [
    ['wrong password', { username: STORE_ADMIN.username, password: 'store-pw-Lm47Qz9x' }],
    ['wrong username', { username: 'dash-admin2', password: STORE_ADMIN.password }],
    ['password prefix', { username: STORE_ADMIN.username, password: 'store-pw' }],
    ['empty object', {}],
    ['non-string fields', { username: 1, password: [STORE_ADMIN.password] }],
  ];
  let n = 0;
  for (const [label, body] of cases) {
    const res = await login(d.app, body, { ip: `198.51.100.${50 + ++n}` });
    assert.equal(res.statusCode, 401, `${label}: ${res.body}`);
    assert.deepEqual(jsonOf(res), { error: 'Invalid username or password' }, label);
    assert.equal(res.headers['www-authenticate'], undefined, label);
    assertNoSessionSet(res);
  }
});

test('AC-4: with the local account from the store, Basic Auth succeeds or fails exactly as before', async () => {
  const d = await setUpLocal();
  const ok = await getConfigAs(d.app, { authorization: basic(STORE_ADMIN.username, STORE_ADMIN.password) });
  assert.equal(ok.statusCode, 200, ok.body);

  let n = 0;
  for (const header of [
    basic(STORE_ADMIN.username, 'nope'),
    basic('someone', STORE_ADMIN.password),
    basic(STORE_ADMIN.username, ''),
    'Basic !!!garbage!!!',
  ]) {
    assertUnauthorized(await getConfigAs(d.app, { authorization: header }, `198.51.100.${60 + ++n}`));
  }
  assertUnauthorized(await getConfigAs(d.app, {}));
});

test('AC-4: with the local account from the store, 5 failed checks (form and Basic) block the address with 429', async () => {
  const d = await setUpLocal();
  for (let i = 0; i < 3; i++) {
    const res = await login(d.app, { username: STORE_ADMIN.username, password: 'wrong-password' }, { ip: IP });
    assert.equal(res.statusCode, 401, res.body);
  }
  for (let i = 0; i < 2; i++) {
    assertUnauthorized(await getConfigAs(d.app, { authorization: basic(STORE_ADMIN.username, 'wrong-password') }, IP));
  }

  // Even the right password is refused now, with Retry-After close to the 15-minute window.
  const blocked = await login(d.app, { username: STORE_ADMIN.username, password: STORE_ADMIN.password }, { ip: IP });
  assert.equal(blocked.statusCode, 429, blocked.body);
  const wait = Number(blocked.headers['retry-after']);
  assert.ok(Number.isInteger(wait) && wait > 14 * 60 && wait <= 15 * 60, `Retry-After ${String(blocked.headers['retry-after'])}`);
  assertNoSessionSet(blocked);
  const blockedBasic = await getConfigAs(d.app, { authorization: basic(STORE_ADMIN.username, STORE_ADMIN.password) }, IP);
  assert.equal(blockedBasic.statusCode, 429, blockedBasic.body);

  // Another address is not blocked.
  const other = await login(d.app, { username: STORE_ADMIN.username, password: STORE_ADMIN.password }, { ip: OTHER_IP });
  assert.equal(other.statusCode, 200, other.body);
});

// ---------------------------------------------------------------- #61 AC-5

const NEW_PASSWORD = 'changed-pw-Rv62Nd8q';

test('AC-5: a password change with a wrong current password answers 400 and changes nothing', async () => {
  const d = await setUpLocal();
  const res = await changeAccount(d.app, d.cookie, { currentPassword: 'not-the-password-1', newPassword: NEW_PASSWORD });
  assert.equal(res.statusCode, 400, res.body);
  assert.deepEqual(errorPaths(res), ['currentPassword']);
  assert.ok(!res.body.includes(NEW_PASSWORD), 'errors never echo a password');

  // A new password shorter than 12 characters is refused even with the right current password.
  const short = await changeAccount(d.app, d.cookie, { currentPassword: STORE_ADMIN.password, newPassword: 'short-pw-11' });
  assert.equal(short.statusCode, 400, short.body);
  assert.deepEqual(errorPaths(short), ['newPassword']);

  assert.equal(await signedIn(d.app, d.cookie), true, 'the session is untouched');
  const old = await login(d.app, { username: STORE_ADMIN.username, password: STORE_ADMIN.password }, { ip: '198.51.100.70' });
  assert.equal(old.statusCode, 200, 'the old password still works');
  const fresh = await login(d.app, { username: STORE_ADMIN.username, password: NEW_PASSWORD }, { ip: '198.51.100.71' });
  assert.equal(fresh.statusCode, 401, 'the new password was not set');
  const short2 = await login(d.app, { username: STORE_ADMIN.username, password: 'short-pw-11' }, { ip: '198.51.100.72' });
  assert.equal(short2.statusCode, 401, 'the short password was not set');
});

test('AC-5: with the right current password the new password works, the old fails and all other sessions end', async () => {
  const d = await setUpLocal();
  const other = await signIn(d.app, STORE_ADMIN, '198.51.100.80');
  const third = await signIn(d.app, STORE_ADMIN, '198.51.100.81');
  assert.equal(await signedIn(d.app, other), true);

  const res = await changeAccount(d.app, d.cookie, { currentPassword: STORE_ADMIN.password, newPassword: NEW_PASSWORD });
  assert.equal(res.statusCode, 200, res.body);
  assert.ok(!res.body.includes(NEW_PASSWORD), 'the response never contains the password');
  // The caller stays signed in (with the cookie it holds now); every other session is invalid.
  const mine = sessionCookie(res)?.value || d.cookie;
  assert.equal(await signedIn(d.app, mine), true, 'the caller stays signed in');
  assert.equal(await signedIn(d.app, other), false, 'other sessions are signed out');
  assert.equal(await signedIn(d.app, third), false, 'other sessions are signed out');
  assertUnauthorized(await getConfigAs(d.app, withCookie(other)));

  const fresh = await login(d.app, { username: STORE_ADMIN.username, password: NEW_PASSWORD }, { ip: '198.51.100.82' });
  assert.equal(fresh.statusCode, 200, fresh.body);
  const old = await login(d.app, { username: STORE_ADMIN.username, password: STORE_ADMIN.password }, { ip: '198.51.100.83' });
  assert.equal(old.statusCode, 401, 'the old password no longer works');
  assert.equal((await getConfigAs(d.app, { authorization: basic(STORE_ADMIN.username, NEW_PASSWORD) })).statusCode, 200);
  assertUnauthorized(await getConfigAs(d.app, { authorization: basic(STORE_ADMIN.username, STORE_ADMIN.password) }, '198.51.100.84'));

  // The new password is stored as a hash, never in plain text.
  await d.close();
  for (const { path, data } of filesIn(d.dir)) assert.ok(!data.includes(NEW_PASSWORD), `${path} contains the new password`);
});

test('AC-5: a username change needs the current password and signs out the other sessions', async () => {
  const d = await setUpLocal();
  const other = await signIn(d.app, STORE_ADMIN, '198.51.100.90');

  const wrong = await changeAccount(d.app, d.cookie, { currentPassword: 'not-the-password-1', username: 'new-admin' });
  assert.equal(wrong.statusCode, 400, wrong.body);
  assert.deepEqual(errorPaths(wrong), ['currentPassword']);
  assert.equal((await login(d.app, { username: 'new-admin', password: STORE_ADMIN.password }, { ip: '198.51.100.91' })).statusCode, 401);

  const res = await changeAccount(d.app, d.cookie, { currentPassword: STORE_ADMIN.password, username: 'new-admin' });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(await signedIn(d.app, other), false, 'other sessions are signed out');
  const renamed = await login(d.app, { username: 'new-admin', password: STORE_ADMIN.password }, { ip: '198.51.100.92' });
  assert.equal(renamed.statusCode, 200, renamed.body);
  assert.deepEqual(jsonOf(renamed), { ok: true, username: 'new-admin' });
  const oldName = await login(d.app, { username: STORE_ADMIN.username, password: STORE_ADMIN.password }, { ip: '198.51.100.93' });
  assert.equal(oldName.statusCode, 401);
});

test('AC-5: PATCH /api/config cannot change the local account without the current password', async () => {
  const d = await startDashboard({ cfg: SEEDED });
  const admin = { authorization: basic(STORE_ADMIN.username, STORE_ADMIN.password) };
  for (const auth of [{ password: NEW_PASSWORD }, { username: 'new-admin' }, null]) {
    const res = await d.app.inject({ method: 'PATCH', url: '/api/config', payload: { auth }, headers: admin });
    assert.equal(res.statusCode, 400, `${JSON.stringify(auth)}: ${res.body}`);
    assert.ok(errorPaths(res).some((p) => p === 'auth' || p.startsWith('auth.')), res.body);
  }
  assert.equal((await getConfigAs(d.app, admin)).statusCode, 200, 'the old password still works');
  assertUnauthorized(await getConfigAs(d.app, { authorization: basic(STORE_ADMIN.username, NEW_PASSWORD) }, '198.51.100.95'));
});

// ---------------------------------------------------------------- #61 AC-11

test('AC-11: a session lifetime outside 1–365 answers 400, a valid one applies to new sessions without restart', async () => {
  const d = await startDashboard({ cfg: SEEDED });
  const admin = { authorization: basic(STORE_ADMIN.username, STORE_ADMIN.password) };
  const patch = (sessionDays: unknown) =>
    d.app.inject({ method: 'PATCH', url: '/api/config', payload: { sessionDays }, headers: admin });

  const before = await login(d.app, { username: STORE_ADMIN.username, password: STORE_ADMIN.password });
  assert.equal(sessionCookie(before)?.attrs.get('max-age'), String(30 * 86_400));

  for (const value of [0, 366, -1, 7.5, '7']) {
    const res = await patch(value);
    assert.equal(res.statusCode, 400, `${JSON.stringify(value)}: ${res.body}`);
    assert.deepEqual(errorPaths(res), ['sessionDays'], JSON.stringify(value));
  }
  const unchanged = await login(d.app, { username: STORE_ADMIN.username, password: STORE_ADMIN.password });
  assert.equal(sessionCookie(unchanged)?.attrs.get('max-age'), String(30 * 86_400), 'a refused value changes nothing');

  const ok = await patch(7);
  assert.equal(ok.statusCode, 200, ok.body);
  assert.equal((jsonOf(ok) as { sessionDays: number }).sessionDays, 7);
  const after7 = await login(d.app, { username: STORE_ADMIN.username, password: STORE_ADMIN.password });
  assert.equal(after7.statusCode, 200, after7.body);
  assert.equal(sessionCookie(after7)?.attrs.get('max-age'), String(7 * 86_400), 'new sessions use the new lifetime');

  // The range borders are valid.
  for (const value of [1, 365]) {
    assert.equal((await patch(value)).statusCode, 200, String(value));
    const res = await login(d.app, { username: STORE_ADMIN.username, password: STORE_ADMIN.password });
    assert.equal(sessionCookie(res)?.attrs.get('max-age'), String(value * 86_400));
  }
});
