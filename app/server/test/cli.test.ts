import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { buildApp } from '../src/app.ts';
import { ConfigStore, type StoredConfig } from '../src/config-store.ts';

// Ticket #61, AC-9: password recovery on the command line.
// Interface used here (decisions recorded on the ticket):
//   `node server/src/cli.ts reset-password`, run from the app directory (as `docker exec -it dns-dashboard node
//   server/src/cli.ts reset-password` does), finds the data dir like the server (DATA_DIR, default ./.data).
//   It sets a new random password for the local account (creating the account with username "admin" if missing),
//   turns mode 'none' into 'local' and 'oidc' into 'local+oidc', stores only a scrypt hash, exits with 0 and prints
//   the credentials once on stdout, one per line:
//     Username: <username>
//     New password: <password>
//   The new password takes effect when the app (re)starts on that data dir.
//   Ticket #63: with an empty store it fails (exit code != 0) and tells the user to run the setup in the browser,
//   also when old variables such as DNS1_URL are set: the environment is never copied into the store.

type Res = LightMyRequestResponse;
type Json = Record<string, any>;

const APP_DIR = fileURLToPath(new URL('../..', import.meta.url));
const OLD = { username: 'dash-admin', password: 'old-pw-Jw28Hn5Lq' };

const dirs: string[] = [];
const open: Array<() => Promise<void>> = [];
after(async () => {
  for (const c of open.splice(0)) await c().catch(() => undefined);
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'dns-dashboard-cli-test-'));
  dirs.push(d);
  return d;
}

const BASE: StoredConfig & { authMode: string } = {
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
  auth: { ...OLD },
  sessionDays: 30,
  logLevel: 'warn',
  dockerHost: 'unix:///var/run/docker.sock',
};

const OIDC = {
  issuer: 'https://sso.example.com/application/o/dns/',
  clientId: 'dns-dashboard',
  clientSecret: 'oidc-secret-Cl94Rm',
  publicUrl: 'https://dns.example.com',
  name: 'Authentik',
  scopes: ['openid', 'profile', 'email'],
};

function seed(cfg: object): string {
  const dir = tempDir();
  const store = new ConfigStore(dir);
  store.save(structuredClone(cfg) as StoredConfig);
  store.close();
  return dir;
}

function stored(dir: string): Json | undefined {
  const store = new ConfigStore(dir);
  try {
    return store.get() as Json | undefined;
  } finally {
    store.close();
  }
}

/** Runs the reset command against the data dir and returns the printed credentials. */
function resetPassword(dir: string): { username: string; password: string; output: string } {
  const child = spawnSync(process.execPath, ['server/src/cli.ts', 'reset-password'], {
    cwd: APP_DIR,
    env: { PATH: process.env.PATH ?? '', DATA_DIR: dir },
    encoding: 'utf8',
    timeout: 60_000,
  });
  const output = `${child.stdout ?? ''}${child.stderr ?? ''}`;
  assert.equal(child.status, 0, `reset-password failed (exit ${child.status}): ${output}`);
  const username = /^Username: (.+)$/m.exec(child.stdout)?.[1]?.trim();
  const password = /^New password: (\S+)$/m.exec(child.stdout)?.[1];
  assert.ok(username, `expected a "Username: …" line: ${child.stdout}`);
  assert.ok(password, `expected a "New password: …" line: ${child.stdout}`);
  assert.ok(password.length >= 12, `the new password must have at least 12 characters, got ${password.length}`);
  assert.equal(output.split(password).length - 1, 1, 'the password is printed exactly once');
  return { username, password, output };
}

async function start(dir: string): Promise<FastifyInstance> {
  const built = await buildApp({ env: { DATA_DIR: dir } as NodeJS.ProcessEnv, dataDir: dir, start: false, version: '0.0.0-test' });
  open.push(() => built.close());
  return built.app;
}

let ipCounter = 0;
const login = (app: FastifyInstance, username: string, password: string): Promise<Res> =>
  app.inject({ method: 'POST', url: '/api/auth/login', payload: { username, password }, remoteAddress: `198.51.100.${++ipCounter}` });

async function sessionOf(app: FastifyInstance): Promise<Json> {
  const res = await app.inject({ method: 'GET', url: '/api/auth/session' });
  assert.equal(res.statusCode, 200, res.body);
  return res.json() as Json;
}

/** The new password is in no file of the data dir, and the store holds a scrypt hash instead. */
function assertHashedOnly(dir: string, password: string): void {
  const walk = (d: string): string[] =>
    readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)]));
  for (const file of walk(dir)) assert.ok(!readFileSync(file).includes(password), `${file} contains the new password`);
  const doc = stored(dir);
  assert.equal(doc?.auth?.password, undefined, 'no plain password field');
  assert.match(String(doc?.auth?.passwordHash), /^scrypt\$/);
}

// ---------------------------------------------------------------- AC-9

test('AC-9: reset-password prints a new random password that signs in, the previous one no longer does', async () => {
  const dir = seed(BASE);
  const { username, password } = resetPassword(dir);
  assert.equal(username, OLD.username, 'the existing account keeps its username');
  assert.notEqual(password, OLD.password);
  assertHashedOnly(dir, password);
  assert.equal(stored(dir)?.authMode, 'local');

  const app = await start(dir);
  const ok = await login(app, OLD.username, password);
  assert.equal(ok.statusCode, 200, ok.body);
  assert.deepEqual(ok.json(), { ok: true, username: OLD.username });
  assert.equal((await login(app, OLD.username, OLD.password)).statusCode, 401, 'the previous password no longer works');
});

test('AC-9: every run sets a different random password and only the latest one works', async () => {
  const dir = seed(BASE);
  const first = resetPassword(dir);
  const second = resetPassword(dir);
  assert.notEqual(first.password, second.password, 'the password is random');

  const app = await start(dir);
  assert.equal((await login(app, OLD.username, second.password)).statusCode, 200);
  assert.equal((await login(app, OLD.username, first.password)).statusCode, 401);
  assert.equal((await login(app, OLD.username, OLD.password)).statusCode, 401);
});

test('AC-9: in mode none reset-password creates the local account and switches the mode to local', async () => {
  const { auth: _auth, ...rest } = structuredClone(BASE);
  const dir = seed({ ...rest, authMode: 'none' });
  const before = await start(dir);
  assert.equal((await sessionOf(before)).authRequired, false);

  const { username, password } = resetPassword(dir);
  assert.equal(username, 'admin', 'a missing account is created as "admin"');
  assertHashedOnly(dir, password);
  assert.equal(stored(dir)?.authMode, 'local');

  const app = await start(dir);
  const s = await sessionOf(app);
  assert.equal(s.authRequired, true, 'sign-in is required now');
  assert.deepEqual(s.methods, { password: true, oidc: null });
  assert.equal((await app.inject({ method: 'GET', url: '/api/config' })).statusCode, 401);
  const ok = await login(app, 'admin', password);
  assert.equal(ok.statusCode, 200, ok.body);
});

test('AC-9: with OIDC only, reset-password enables the local account next to OIDC', async () => {
  const { auth: _auth, ...rest } = structuredClone(BASE);
  const dir = seed({ ...rest, authMode: 'oidc', oidc: OIDC });

  const { username, password } = resetPassword(dir);
  assert.equal(username, 'admin');
  assertHashedOnly(dir, password);
  assert.equal(stored(dir)?.authMode, 'local+oidc');
  assert.equal(stored(dir)?.oidc?.clientSecret, OIDC.clientSecret, 'the OIDC settings are kept');

  const app = await start(dir);
  assert.deepEqual((await sessionOf(app)).methods, { password: true, oidc: { name: 'Authentik' } });
  assert.equal((await login(app, 'admin', password)).statusCode, 200);
});

// ---------------------------------------------------------------- #63

test('AC-1: with an empty store and DNS1_URL set, reset-password fails and points to the setup (no copy of the environment)', () => {
  const dir = tempDir();
  const child = spawnSync(process.execPath, ['server/src/cli.ts', 'reset-password'], {
    cwd: APP_DIR,
    env: {
      PATH: process.env.PATH ?? '',
      DATA_DIR: dir,
      DNS1_URL: 'http://192.0.2.10',
      DNS1_USERNAME: 'legacy-admin',
      DNS1_PASSWORD: 'legacy-dns1-pw-Hq83',
      AUTH_USERNAME: 'legacy-user',
      AUTH_PASSWORD: 'some-secret-value-Vb27',
    },
    encoding: 'utf8',
    timeout: 60_000,
  });
  const output = `${child.stdout ?? ''}${child.stderr ?? ''}`;
  assert.notEqual(child.status, 0, `reset-password must fail without a stored configuration: ${output}`);
  assert.match(child.stderr, /setup/i, `the message tells the user to run the setup: ${output}`);
  assert.doesNotMatch(child.stdout, /^New password:/m, 'no password is set or printed');
  assert.ok(!output.includes('some-secret-value-Vb27') && !output.includes('legacy-dns1-pw-Hq83'), 'no value is echoed');
  assert.equal(stored(dir), undefined, 'nothing is written into the store');
});
