import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { buildApp } from '../src/app.ts';

// Ticket #69: throttle current-password checks on POST /api/config/account.
// Public interface used here:
//   buildApp({ env, dataDir, start: false, version, now?: () => number }) from app.ts. `now` is the clock that
//     sign-in (sessions and the brute-force throttle) uses; it defaults to Date.now. This is the seam for AC-3.
//   POST /api/setup { mode: 'local', username, password } creates the local account and answers with a session cookie.
//   POST /api/config/account { currentPassword, username?, newPassword? } (signed in):
//     a wrong currentPassword answers 400 { errors: [{ path: 'currentPassword', … }] } and counts as a failure on the
//     same throttle as POST /api/auth/login (5 failures per client address within 15 minutes). While the address is
//     blocked the route answers 429 with Retry-After (remaining seconds) and changes nothing. A successful change
//     resets the counter.

type Res = LightMyRequestResponse;

const COOKIE = 'dns_dashboard_session';
const SEC = 1000;
const MIN = 60 * SEC;
const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);
const IP = '203.0.113.5';
const OTHER_IP = '203.0.113.77';
const ADMIN = { username: 'dash-admin', password: 'store-pw-Lm47Qz9w' };
const WRONG_PASSWORD = 'not-the-password-1';
const NEW_PASSWORD = 'changed-pw-Rv62Nd8q';

/** Injectable clock (ms since epoch). */
class Clock {
  t = T0;
  now = () => this.t;
  set(ms: number) {
    this.t = ms;
  }
}

const dirs: string[] = [];
const closers: Array<() => Promise<void>> = [];
after(async () => {
  for (const c of closers.splice(0)) await c().catch(() => undefined);
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'dns-dashboard-account-throttle-test-'));
  dirs.push(d);
  return d;
}

function sessionValue(res: Res): string | undefined {
  const h = res.headers['set-cookie'];
  const lines = h === undefined ? [] : Array.isArray(h) ? h : [String(h)];
  const line = lines.find((l) => l.trimStart().startsWith(`${COOKIE}=`));
  if (line === undefined) return undefined;
  const first = line.split(';')[0];
  const value = first.slice(first.indexOf('=') + 1).trim();
  const cleared = /max-age=0(;|$)/i.test(line.replace(/\s/g, ''));
  return value === '' || cleared ? undefined : value;
}

interface Dashboard {
  app: FastifyInstance;
  clock: Clock;
  /** Session cookie of the user who ran the first-run setup. */
  cookie: string;
}

/** Starts the whole app (timers off) on an empty data dir with an injected clock and creates the local account. */
async function setUpLocal(): Promise<Dashboard> {
  const clock = new Clock();
  const dir = tempDir();
  const opts = { env: { DATA_DIR: dir } as NodeJS.ProcessEnv, dataDir: dir, start: false, version: '0.0.0-test', now: clock.now };
  const built = await buildApp(opts as Parameters<typeof buildApp>[0]);
  closers.push(() => built.close());
  const res = await built.app.inject({
    method: 'POST',
    url: '/api/setup',
    payload: { mode: 'local', username: ADMIN.username, password: ADMIN.password },
    headers: { 'sec-fetch-site': 'same-origin' },
  });
  assert.equal(res.statusCode, 200, `setup failed: ${res.statusCode} ${res.body}`);
  const cookie = sessionValue(res);
  assert.ok(cookie, 'setup must set the session cookie');
  return { app: built.app, clock, cookie };
}

const changeAccount = (app: FastifyInstance, cookie: string, body: object, ip = IP) =>
  app.inject({
    method: 'POST',
    url: '/api/config/account',
    payload: body,
    headers: { cookie: `${COOKIE}=${cookie}`, 'sec-fetch-site': 'same-origin' },
    remoteAddress: ip,
  });

const login = (app: FastifyInstance, password: string, ip = IP, username = ADMIN.username) =>
  app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password }, remoteAddress: ip });

/** Whether a session cookie is (still) signed in. */
async function signedIn(app: FastifyInstance, cookie: string): Promise<boolean> {
  const res = await app.inject({ method: 'GET', url: '/api/auth/session', headers: { cookie: `${COOKIE}=${cookie}` } });
  assert.equal(res.statusCode, 200, res.body);
  return (res.json() as { authenticated: boolean }).authenticated;
}

/** Sends `count` account changes with a wrong current password; each must answer 400 at 'currentPassword'. */
async function failChanges(d: Dashboard, count: number, ip = IP) {
  for (let i = 0; i < count; i++) {
    const res = await changeAccount(d.app, d.cookie, { currentPassword: WRONG_PASSWORD, newPassword: NEW_PASSWORD }, ip);
    assert.equal(res.statusCode, 400, `failed attempt ${i + 1} must answer 400, got ${res.statusCode}: ${res.body}`);
    const body = res.json() as { errors?: Array<{ path: string }> };
    assert.deepEqual(
      body.errors?.map((e) => e.path),
      ['currentPassword'],
      `failed attempt ${i + 1}: ${res.body}`,
    );
  }
}

/** Sends `count` sign-ins with a wrong password; each must answer 401. */
async function failLogins(app: FastifyInstance, count: number, ip = IP) {
  for (let i = 0; i < count; i++) {
    const res = await login(app, WRONG_PASSWORD, ip);
    assert.equal(res.statusCode, 401, `failed sign-in ${i + 1} must answer 401, got ${res.statusCode}: ${res.body}`);
  }
}

/** Asserts a 429 with Retry-After = expected seconds that neither sets a session cookie nor reports field errors. */
function assertThrottled(res: Res, retryAfter: number): void {
  assert.equal(res.statusCode, 429, `expected 429, got ${res.statusCode}: ${res.body}`);
  assert.equal(res.headers['retry-after'], String(retryAfter), 'Retry-After must hold the remaining seconds');
  assert.equal(sessionValue(res), undefined, 'a throttled answer sets no session cookie');
  assert.ok(!res.body.includes('currentPassword'), `a throttled answer does not check the password: ${res.body}`);
}

/** Asserts that the local account still has its original credentials (checked from a fresh address). */
async function assertAccountUnchanged(app: FastifyInstance, ip: string) {
  const fresh = await login(app, NEW_PASSWORD, ip);
  assert.equal(fresh.statusCode, 401, `the new password must not have been set: ${fresh.body}`);
  const old = await login(app, ADMIN.password, ip);
  assert.equal(old.statusCode, 200, `the old password must still work: ${old.body}`);
}

// ---------------------------------------------------------------- AC-1

test('AC-1: 5 wrong current passwords answer 400 each, the 6th answers 429 with Retry-After', async () => {
  const d = await setUpLocal();
  d.clock.set(T0);
  await failChanges(d, 5);

  // Same instant: the whole 15-minute window remains.
  assertThrottled(await changeAccount(d.app, d.cookie, { currentPassword: WRONG_PASSWORD, newPassword: NEW_PASSWORD }), 15 * 60);

  // The remaining time follows the clock.
  d.clock.set(T0 + MIN);
  assertThrottled(await changeAccount(d.app, d.cookie, { currentPassword: WRONG_PASSWORD, newPassword: NEW_PASSWORD }), 14 * 60);

  // The block is per client address: another address still gets the normal 400.
  await failChanges(d, 1, OTHER_IP);
});

test('AC-1: 4 wrong current passwords do not block yet', async () => {
  const d = await setUpLocal();
  d.clock.set(T0);
  await failChanges(d, 4);
  const res = await changeAccount(d.app, d.cookie, { currentPassword: WRONG_PASSWORD, newPassword: NEW_PASSWORD });
  assert.equal(res.statusCode, 400, `the 5th attempt is still checked: ${res.body}`);
  assertThrottled(await changeAccount(d.app, d.cookie, { currentPassword: WRONG_PASSWORD, newPassword: NEW_PASSWORD }), 15 * 60);
});

// ---------------------------------------------------------------- AC-2

test('AC-2: while throttled the correct current password answers 429 and the account stays unchanged', async () => {
  const d = await setUpLocal();
  d.clock.set(T0);
  await failChanges(d, 5);

  d.clock.set(T0 + 2 * MIN);
  const res = await changeAccount(d.app, d.cookie, { currentPassword: ADMIN.password, newPassword: NEW_PASSWORD });
  assertThrottled(res, 13 * 60);
  assert.ok(!res.body.includes(NEW_PASSWORD), 'the answer never echoes a password');

  // A username change is refused the same way.
  assertThrottled(await changeAccount(d.app, d.cookie, { currentPassword: ADMIN.password, username: 'new-admin' }), 13 * 60);

  // Nothing changed: the caller is still signed in, the old credentials work, the new ones do not.
  assert.equal(await signedIn(d.app, d.cookie), true, 'the caller session is untouched');
  assert.equal((await login(d.app, ADMIN.password, OTHER_IP, 'new-admin')).statusCode, 401, 'the username was not changed');
  await assertAccountUnchanged(d.app, OTHER_IP);
});

// ---------------------------------------------------------------- AC-3

test('AC-3: after 15 minutes have passed since the failures the correct current password changes the account', async () => {
  const d = await setUpLocal();
  d.clock.set(T0);
  await failChanges(d, 5);

  // One second before the window ends the address is still blocked.
  d.clock.set(T0 + 15 * MIN - SEC);
  assertThrottled(await changeAccount(d.app, d.cookie, { currentPassword: ADMIN.password, newPassword: NEW_PASSWORD }), 1);

  d.clock.set(T0 + 15 * MIN + SEC);
  const res = await changeAccount(d.app, d.cookie, { currentPassword: ADMIN.password, newPassword: NEW_PASSWORD });
  assert.equal(res.statusCode, 200, `expected 200 after the window, got ${res.statusCode}: ${res.body}`);
  assert.deepEqual(res.json(), { ok: true, username: ADMIN.username });

  assert.equal((await login(d.app, NEW_PASSWORD, OTHER_IP)).statusCode, 200, 'the new password works');
  assert.equal((await login(d.app, ADMIN.password, OTHER_IP)).statusCode, 401, 'the old password no longer works');
});

test('AC-3: a successful change resets the counter', async () => {
  const d = await setUpLocal();
  d.clock.set(T0);
  await failChanges(d, 4);
  const ok = await changeAccount(d.app, d.cookie, { currentPassword: ADMIN.password, username: 'renamed-admin' });
  assert.equal(ok.statusCode, 200, ok.body);
  const cookie = sessionValue(ok) ?? d.cookie;
  const again = { ...d, cookie };

  // Without the reset these would be failures 5-8 and the block would start after the 5th.
  await failChanges(again, 4);
  const second = await changeAccount(d.app, cookie, { currentPassword: ADMIN.password, username: 'renamed-twice' });
  assert.equal(second.statusCode, 200, `the counter must have been reset: ${second.body}`);

  // The counter still works after a reset.
  const latest = { ...d, cookie: sessionValue(second) ?? cookie };
  await failChanges(latest, 5);
  assertThrottled(await changeAccount(d.app, latest.cookie, { currentPassword: ADMIN.password, username: 'renamed-thrice' }), 15 * 60);
});

// ---------------------------------------------------------------- AC-4

test('AC-4: failed account changes count towards the sign-in throttle of the same client', async () => {
  const d = await setUpLocal();
  d.clock.set(T0);
  await failChanges(d, 3);
  await failLogins(d.app, 2);

  d.clock.set(T0 + MIN);
  const blocked = await login(d.app, ADMIN.password);
  assert.equal(blocked.statusCode, 429, `sign-in must be blocked after 5 shared failures: ${blocked.body}`);
  assert.equal(blocked.headers['retry-after'], String(14 * 60));
  assert.equal(sessionValue(blocked), undefined, 'a blocked sign-in sets no session cookie');

  // Another client has its own budget.
  assert.equal((await login(d.app, ADMIN.password, OTHER_IP)).statusCode, 200, 'another address is not blocked');
});

test('AC-4: failed sign-ins count towards the account-change throttle of the same client', async () => {
  const d = await setUpLocal();
  d.clock.set(T0);
  await failLogins(d.app, 3);
  await failChanges(d, 2);

  d.clock.set(T0 + MIN);
  assertThrottled(await changeAccount(d.app, d.cookie, { currentPassword: ADMIN.password, newPassword: NEW_PASSWORD }), 14 * 60);
  await assertAccountUnchanged(d.app, OTHER_IP);
});

test('AC-4: five failed account changes alone block sign-in of the same client', async () => {
  const d = await setUpLocal();
  d.clock.set(T0);
  await failChanges(d, 5);
  const blocked = await login(d.app, ADMIN.password);
  assert.equal(blocked.statusCode, 429, `sign-in must be blocked: ${blocked.body}`);
  assert.equal(blocked.headers['retry-after'], String(15 * 60));
});
