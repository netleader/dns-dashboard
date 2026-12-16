import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import Fastify, { type FastifyInstance, type LightMyRequestResponse } from 'fastify';
import { type OidcOptions, type Security, type SignInSettings, registerSecurity } from '../src/security.ts';

// Ticket #70: do not revive old sessions when sign-in settings are switched back.
// Public interface used here:
//   registerSecurity(app, { auth?, oidc?, dataDir, sessionDays, now? }) -> Security { update(next: SignInSettings), ... }
//   Mode `none` = update({ sessionDays }), mode `local` = update({ auth, sessionDays }), mode `oidc` = update({ oidc, sessionDays })
//   (the same mapping app.ts applies through activeSignIn).
// Sessions are persisted in <dataDir>/sessions.json. OIDC discovery is lazy (only on /api/auth/oidc/start), so the
// cookie path below never needs the identity provider; the placeholder issuer is never contacted.

type Res = LightMyRequestResponse;
type Auth = { username: string; password: string };

const COOKIE = 'dns_dashboard_session';
const SESSIONS_FILE = 'sessions.json';
const DAYS = 30;
const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);

const AUTH: Auth = { username: 'revival-admin', password: 'pw-revival-K8p!zQ' };
const OIDC: OidcOptions = {
  issuer: 'https://idp.example.com/realms/home',
  clientId: 'dns-dashboard-revival',
  clientSecret: 'oidc-revival-secret-Xr72mNq',
  publicUrl: 'https://dns.example.com',
  name: 'Example SSO',
  scopes: ['openid', 'profile'],
};

const LOCAL: SignInSettings = { auth: { ...AUTH }, sessionDays: DAYS };
const NONE: SignInSettings = { sessionDays: DAYS };
const OIDC_ONLY: SignInSettings = { oidc: { ...OIDC }, sessionDays: DAYS };

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'dns-dashboard-revival-test-'));
  dirs.push(d);
  return d;
}

interface Built {
  app: FastifyInstance;
  security: Security;
}

/** Bare Fastify app with the security layer and one protected dummy route. */
async function start(dataDir: string, settings: SignInSettings): Promise<Built> {
  const app = Fastify();
  const security = registerSecurity(app, {
    ...(settings.auth ? { auth: { ...settings.auth } } : {}),
    ...(settings.oidc ? { oidc: { ...settings.oidc } } : {}),
    dataDir,
    sessionDays: settings.sessionDays,
    now: () => T0,
  });
  app.get('/api/ping', async () => ({ pong: true }));
  await app.ready();
  return { app, security };
}

function sessionCookieValue(res: Res): string | undefined {
  const h = res.headers['set-cookie'];
  const lines = h === undefined ? [] : Array.isArray(h) ? h : [String(h)];
  const line = lines.find((l) => l.trimStart().startsWith(`${COOKIE}=`));
  if (line === undefined) return undefined;
  const first = line.split(';')[0];
  return first.slice(first.indexOf('=') + 1).trim();
}

/** Signs in with the local account, asserts success and returns the session cookie value. */
async function signIn(app: FastifyInstance, auth: Auth = AUTH): Promise<string> {
  const res = await app.inject({ method: 'POST', url: '/api/auth/login', payload: { username: auth.username, password: auth.password } });
  assert.equal(res.statusCode, 200, `sign-in failed: ${res.statusCode} ${res.body}`);
  const value = sessionCookieValue(res);
  assert.ok(value !== undefined && value !== '', 'sign-in must set the session cookie');
  return value;
}

const ping = (app: FastifyInstance, cookie: string) =>
  app.inject({ method: 'GET', url: '/api/ping', headers: { cookie: `${COOKIE}=${cookie}` } });

const sessionInfo = (app: FastifyInstance, cookie: string) =>
  app.inject({ method: 'GET', url: '/api/auth/session', headers: { cookie: `${COOKIE}=${cookie}` } });

async function assertAccepted(app: FastifyInstance, cookie: string, what: string): Promise<void> {
  const res = await ping(app, cookie);
  assert.equal(res.statusCode, 200, `${what}: expected 200, got ${res.statusCode}: ${res.body}`);
  assert.deepEqual(res.json(), { pong: true });
  const s = await sessionInfo(app, cookie);
  assert.equal(s.statusCode, 200);
  assert.equal((s.json() as { authenticated: unknown }).authenticated, true, `${what}: session must report authenticated`);
  assert.equal((s.json() as { username: unknown }).username, AUTH.username);
}

async function assertRejected(app: FastifyInstance, cookie: string, what: string): Promise<void> {
  const res = await ping(app, cookie);
  assert.equal(res.statusCode, 401, `${what}: expected 401, got ${res.statusCode}: ${res.body}`);
  assert.deepEqual(res.json(), { error: 'Unauthorized' });
  const s = await sessionInfo(app, cookie);
  assert.equal(s.statusCode, 200);
  assert.equal((s.json() as { authenticated: unknown }).authenticated, false, `${what}: session must report not authenticated`);
}

/** Number of sessions stored in sessions.json, or undefined when the file does not exist. */
function storedSessionCount(dataDir: string): number | undefined {
  const file = join(dataDir, SESSIONS_FILE);
  if (!existsSync(file)) return undefined;
  const data = JSON.parse(readFileSync(file, 'utf8')) as { sessions?: unknown };
  assert.ok(Array.isArray(data.sessions), `${SESSIONS_FILE} must hold a sessions array: ${readFileSync(file, 'utf8')}`);
  return data.sessions.length;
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

test('AC-1: local -> none -> local with the same account rejects the old session cookie and a new sign-in works', async () => {
  const dataDir = tempDir();
  const { app, security } = await start(dataDir, LOCAL);
  try {
    const old = [await signIn(app), await signIn(app)];
    for (const c of old) await assertAccepted(app, c, 'before the switch');

    security.update(NONE);
    security.update({ auth: { ...AUTH }, sessionDays: DAYS });

    for (const c of old) await assertRejected(app, c, 'old cookie after local -> none -> local');

    const fresh = await signIn(app);
    assert.ok(!old.includes(fresh), 'a new sign-in must issue a new token');
    await assertAccepted(app, fresh, 'new sign-in after switching back');
    for (const c of old) await assertRejected(app, c, 'old cookie after the new sign-in');
  } finally {
    await app.close();
  }
});

test('AC-1: after local -> none -> local the old session cookie stays rejected after a restart, the new one stays valid', async () => {
  const dataDir = tempDir();
  const first = await start(dataDir, LOCAL);
  let old: string;
  let fresh: string;
  try {
    old = await signIn(first.app);
    first.security.update(NONE);
    first.security.update({ auth: { ...AUTH }, sessionDays: DAYS });
    fresh = await signIn(first.app);
  } finally {
    await first.app.close();
  }

  const restarted = await start(dataDir, LOCAL);
  try {
    await assertRejected(restarted.app, old, 'old cookie after switching back and restarting');
    await assertAccepted(restarted.app, fresh, 'session created after switching back, after a restart');
  } finally {
    await restarted.app.close();
  }
});

// ---------------------------------------------------------------- AC-2

test('AC-2: local -> oidc -> local rejects the old session cookie and a new sign-in works', async () => {
  const dataDir = tempDir();
  const { app, security } = await start(dataDir, LOCAL);
  try {
    const old = await signIn(app);
    await assertAccepted(app, old, 'before the switch');

    security.update(OIDC_ONLY);
    await assertRejected(app, old, 'local cookie while only OIDC is active');

    security.update({ auth: { ...AUTH }, sessionDays: DAYS });
    await assertRejected(app, old, 'old cookie after local -> oidc -> local');

    const fresh = await signIn(app);
    assert.notEqual(fresh, old);
    await assertAccepted(app, fresh, 'new sign-in after switching back');
  } finally {
    await app.close();
  }
});

test('AC-2: after local -> oidc -> local the old session cookie stays rejected after a restart', async () => {
  const dataDir = tempDir();
  const first = await start(dataDir, LOCAL);
  let old: string;
  try {
    old = await signIn(first.app);
    first.security.update(OIDC_ONLY);
    first.security.update({ auth: { ...AUTH }, sessionDays: DAYS });
  } finally {
    await first.app.close();
  }

  const restarted = await start(dataDir, LOCAL);
  try {
    await assertRejected(restarted.app, old, 'old cookie after local -> oidc -> local and a restart');
  } finally {
    await restarted.app.close();
  }
});

// ---------------------------------------------------------------- AC-3

test('AC-3: switching to mode none leaves no sessions in sessions.json', async () => {
  const dataDir = tempDir();
  const { app, security } = await start(dataDir, LOCAL);
  try {
    await signIn(app);
    await signIn(app);
    assert.equal(storedSessionCount(dataDir), 2, 'precondition: both sessions are persisted');

    security.update(NONE);

    const count = storedSessionCount(dataDir);
    assert.ok(count === undefined || count === 0, `${SESSIONS_FILE} must contain no sessions after switching to none, found ${count}`);
  } finally {
    await app.close();
  }
});

test('AC-3: after switching to mode none a restart with the same local account does not accept the old cookie', async () => {
  const dataDir = tempDir();
  const first = await start(dataDir, LOCAL);
  let old: string;
  try {
    old = await signIn(first.app);
    first.security.update(NONE);
  } finally {
    await first.app.close();
  }

  const restarted = await start(dataDir, LOCAL);
  try {
    await assertRejected(restarted.app, old, 'old cookie after switching to none and restarting with the same account');
  } finally {
    await restarted.app.close();
  }
});

// ---------------------------------------------------------------- AC-4

test('AC-4: with unchanged local credentials sessions stay valid across a restart', async () => {
  const dataDir = tempDir();
  const first = await start(dataDir, LOCAL);
  let cookies: string[];
  try {
    cookies = [await signIn(first.app), await signIn(first.app)];
  } finally {
    await first.app.close();
  }

  const restarted = await start(dataDir, { auth: { ...AUTH }, sessionDays: DAYS });
  try {
    for (const c of cookies) await assertAccepted(restarted.app, c, 'after a restart with unchanged credentials');
  } finally {
    await restarted.app.close();
  }
  // A second restart still keeps them (loading must not drop sessions written by the previous run).
  const again = await start(dataDir, LOCAL);
  try {
    for (const c of cookies) await assertAccepted(again.app, c, 'after a second restart with unchanged credentials');
  } finally {
    await again.app.close();
  }
});

test('AC-4: with unchanged local and OIDC credentials sessions stay valid across a restart and a same-credential update', async () => {
  const dataDir = tempDir();
  const BOTH: SignInSettings = { auth: { ...AUTH }, oidc: { ...OIDC }, sessionDays: DAYS };
  const first = await start(dataDir, BOTH);
  let cookie: string;
  try {
    cookie = await signIn(first.app);
    first.security.update({ auth: { ...AUTH }, oidc: { ...OIDC }, sessionDays: DAYS + 1 });
    await assertAccepted(first.app, cookie, 'after an update that keeps the credentials');
  } finally {
    await first.app.close();
  }

  const restarted = await start(dataDir, BOTH);
  try {
    await assertAccepted(restarted.app, cookie, 'after a restart with unchanged local and OIDC credentials');
  } finally {
    await restarted.app.close();
  }
});

// ---------------------------------------------------------------- AC-5

/** The session key as derived today; checked in several encodings so neither it nor a rename of it is stored. */
function knownKeyEncodings(settings: SignInSettings): string[] {
  const key = createHash('sha256')
    .update(
      JSON.stringify([
        'dns-dashboard-session-v2',
        settings.auth?.username ?? null,
        settings.auth?.password ?? null,
        settings.oidc?.issuer ?? null,
        settings.oidc?.clientId ?? null,
        settings.oidc?.clientSecret ?? null,
      ]),
      'utf8',
    )
    .digest();
  return [key.toString('hex'), key.toString('base64'), key.toString('base64url')];
}

test('AC-5: sessions.json contains neither a session token, the session key nor the credentials in plain text', async () => {
  const dataDir = tempDir();
  const BOTH: SignInSettings = { auth: { ...AUTH }, oidc: { ...OIDC }, sessionDays: DAYS };
  const { app, security } = await start(dataDir, BOTH);
  const tokens: string[] = [];
  try {
    tokens.push(await signIn(app), await signIn(app));
    // A change of credentials rewrites the store under another key.
    security.update(LOCAL);
    tokens.push(await signIn(app));
  } finally {
    await app.close();
  }

  const file = join(dataDir, SESSIONS_FILE);
  assert.ok(existsSync(file), `${SESSIONS_FILE} must exist`);
  const files = filesIn(dataDir);
  const secrets = [
    ...tokens.map((t) => ({ what: 'a session token', value: t })),
    ...tokens.map((t) => ({ what: 'a session token (hex)', value: Buffer.from(t, 'base64url').toString('hex') })),
    { what: 'the local password', value: AUTH.password },
    { what: 'the OIDC client secret', value: OIDC.clientSecret },
    ...knownKeyEncodings(BOTH).map((value) => ({ what: 'the session key (local + OIDC)', value })),
    ...knownKeyEncodings(LOCAL).map((value) => ({ what: 'the session key (local)', value })),
  ];
  for (const { path, data } of files) {
    for (const { what, value } of secrets) {
      assert.ok(!data.includes(value), `${path} contains ${what} in plain text`);
    }
  }
});
