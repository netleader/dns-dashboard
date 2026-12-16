import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { buildApp } from '../src/app.ts';
import { loadConfig } from '../src/config.ts';
import { ConfigStore } from '../src/config-store.ts';
import { LEGACY_ENV_NAMES, legacyEnvSet } from '../src/legacy-env.ts';

// Ticket #63: the environment configuration is removed (hard cut, no import).
// Public interface used here (decisions recorded on the ticket):
//   app/server/src/config.ts
//     loadConfig(env?: NodeJS.ProcessEnv): { port: number; dataDir: string }
//       The reduced environment loader. It reads only PORT (default 8099) and DATA_DIR (default './.data'; the image
//       sets DATA_DIR=/data). The result has exactly these two keys. Every other variable (DNS1_URL, AUTH_*, OIDC_*,
//       POLL_INTERVAL, …) and the whole `<VAR>_FILE` mechanism (incl. PORT_FILE and DATA_DIR_FILE) are ignored:
//       they never change the result and never make it throw, even with invalid values or unreadable files.
//       Unset or blank PORT / DATA_DIR mean the default.
//   app/server/src/app.ts
//     buildApp({ env, dataDir, start: false }) with an empty store is in setup mode whatever old variables are set:
//     GET /api/setup -> { setupRequired: true }, API routes answer 503 { setupRequired: true }; nothing is imported
//     into the store. `port` of the result comes from PORT.

type Env = Record<string, string>;
type Res = LightMyRequestResponse;

const dirs: string[] = [];
const open: Array<() => Promise<void>> = [];
after(async () => {
  for (const c of open.splice(0)) await c().catch(() => undefined);
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'dns-dashboard-config-test-'));
  dirs.push(d);
  return d;
}

/** A readable file holding `content` (for the former `<VAR>_FILE` variables). */
function tempFile(content: string): string {
  const path = join(tempDir(), 'value.txt');
  writeFileSync(path, content);
  return path;
}

/**
 * A 1.x environment (placeholder hosts only): servers, sync, sign-in, OIDC, advanced options and `_FILE` variants,
 * some of them invalid or naming unreadable files, which the old loader rejected.
 */
const OLD_ENV: Env = {
  DNS1_URL: 'http://192.0.2.10',
  DNS1_NAME: 'Legacy One',
  DNS1_USERNAME: 'legacy-admin',
  DNS1_PASSWORD: 'legacy-dns1-pw-Hq83',
  DNS2_URL: 'ftp://192.0.2.11',
  DNS4_URL: 'http://192.0.2.14',
  DNS2_UPDATE_TOKEN_FILE: '/run/secrets/does-not-exist-Tk19',
  SYNC_URL: 'http://192.0.2.30:8080',
  SYNC_USERNAME: 'syncer',
  ORIGIN: 'dns9',
  POLL_INTERVAL: 'often',
  HISTORY_RAW_DAYS: '5000',
  LOG_LEVEL: 'loud',
  UPDATE_CHECK_URL: 'not a url',
  AUTH_USERNAME: 'legacy-user',
  AUTH_PASSWORD: 'some-secret-value-Vb27',
  AUTH_PASSWORD_FILE: '/run/secrets/dns_dashboard_password-missing',
  SESSION_DAYS: '0',
  OIDC_ISSUER: 'https://auth.example.com/application/o/dns-dashboard/',
  OIDC_CLIENT_SECRET: 'oidc-secret-Lm40',
};

/** loadConfig(env); a throw is reported as an assertion failure (the reduced loader never throws for these envs). */
function load(env: Env): unknown {
  try {
    return loadConfig(env as NodeJS.ProcessEnv);
  } catch (err) {
    assert.fail(`loadConfig must only read PORT and DATA_DIR and not throw, but threw: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ---------------------------------------------------------------- AC-3: the reduced loader

test('AC-3: loadConfig returns exactly { port, dataDir } from PORT and DATA_DIR', () => {
  assert.deepEqual(load({ PORT: '9123', DATA_DIR: '/srv/dns-dashboard/data' }), {
    port: 9123,
    dataDir: '/srv/dns-dashboard/data',
  });
  // Other values give other results: nothing is hardcoded.
  assert.deepEqual(load({ PORT: '18099', DATA_DIR: './somewhere-else' }), {
    port: 18099,
    dataDir: './somewhere-else',
  });
});

test('AC-3: without PORT and DATA_DIR loadConfig uses port 8099 and the data dir ./.data', () => {
  assert.deepEqual(load({}), { port: 8099, dataDir: './.data' });
  assert.deepEqual(load({ PORT: '', DATA_DIR: '   ' }), { port: 8099, dataDir: './.data' });
  // PORT and DATA_DIR are independent of each other.
  assert.deepEqual(load({ PORT: '9200' }), { port: 9200, dataDir: './.data' });
  assert.deepEqual(load({ DATA_DIR: '/data' }), { port: 8099, dataDir: '/data' });
});

test('AC-3: the <VAR>_FILE mechanism is gone: PORT_FILE and DATA_DIR_FILE are ignored', () => {
  const env: Env = { PORT_FILE: tempFile('9444\n'), DATA_DIR_FILE: tempFile('/from/a/file\n') };
  assert.deepEqual(load(env), { port: 8099, dataDir: './.data' });
  assert.deepEqual(load({ ...env, PORT: '9555', DATA_DIR: '/data' }), { port: 9555, dataDir: '/data' });
});

// ---------------------------------------------------------------- AC-1: old variables are ignored

test('AC-1: old variables (even invalid ones or unreadable _FILE paths) neither throw nor change the loader result', () => {
  assert.deepEqual(load({ ...OLD_ENV }), { port: 8099, dataDir: './.data' });
  assert.deepEqual(load({ ...OLD_ENV, PORT: '9321', DATA_DIR: '/data' }), { port: 9321, dataDir: '/data' });
});

test('AC-1: valid old variables (DNS1_URL, AUTH_*, complete OIDC_*) are not read either', () => {
  const valid: Env = {
    DNS1_URL: 'http://192.0.2.10',
    AUTH_USERNAME: 'legacy-user',
    AUTH_PASSWORD: 'some-secret-value-Vb27',
    OIDC_ISSUER: 'https://auth.example.com/application/o/dns-dashboard/',
    OIDC_CLIENT_ID: 'dns-dashboard',
    OIDC_CLIENT_SECRET: 'oidc-secret-Lm40',
    PUBLIC_URL: 'https://dns-dashboard.example.com',
  };
  const result = load(valid) as Record<string, unknown>;
  assert.deepEqual(Object.keys(result).sort(), ['dataDir', 'port'], `only port and dataDir: ${JSON.stringify(result)}`);
  assert.deepEqual(result, { port: 8099, dataDir: './.data' });
});

interface Started {
  app: FastifyInstance;
  built: Awaited<ReturnType<typeof buildApp>>;
  dir: string;
}

/** Builds the whole app (timers off) on a fresh, empty data dir with the given environment. */
async function startWith(env: Env): Promise<Started> {
  const dir = join(tempDir(), 'data');
  let built: Awaited<ReturnType<typeof buildApp>>;
  try {
    built = await buildApp({ env: { DATA_DIR: dir, ...env } as NodeJS.ProcessEnv, dataDir: dir, start: false, version: '0.0.0-test' });
  } catch (err) {
    assert.fail(`buildApp must ignore the old variables and start, but threw: ${err instanceof Error ? err.message : String(err)}`);
  }
  open.push(() => built.close());
  return { app: built.app, built, dir };
}

function assertSetupGate(res: Res, label: string) {
  assert.equal(res.statusCode, 503, `${label}: expected 503, got ${res.statusCode}: ${res.body.slice(0, 200)}`);
  assert.deepEqual(res.json(), { setupRequired: true }, label);
}

function storedDoc(dir: string): unknown {
  const store = new ConfigStore(dir);
  try {
    return store.get();
  } finally {
    store.close();
  }
}

test('AC-1: with old variables and an empty store the app is in setup mode and imports nothing', async () => {
  const s = await startWith({
    DNS1_URL: 'http://192.0.2.10',
    DNS1_USERNAME: 'legacy-admin',
    DNS1_PASSWORD: 'legacy-dns1-pw-Hq83',
    AUTH_USERNAME: 'legacy-user',
    AUTH_PASSWORD: 'some-secret-value-Vb27',
    OIDC_ISSUER: 'https://auth.example.com/application/o/dns-dashboard/',
  });
  const setup = await s.app.inject({ method: 'GET', url: '/api/setup' });
  assert.equal(setup.statusCode, 200, setup.body);
  assert.deepEqual(setup.json(), { setupRequired: true });

  for (const url of ['/api/overview', '/api/servers', '/api/config', '/api/auth/session']) {
    assertSetupGate(await s.app.inject({ method: 'GET', url }), `GET ${url}`);
  }
  assert.deepEqual(s.built.config().servers, [], 'no server comes from DNS1_URL');
  assert.equal(s.built.config().auth, undefined, 'no account comes from AUTH_USERNAME / AUTH_PASSWORD');
  assert.equal(s.built.config().oidc, undefined, 'no OIDC comes from OIDC_*');

  await s.built.close();
  assert.equal(storedDoc(s.dir), undefined, 'hard cut: the environment is not imported into the store');
});

test('AC-1: even invalid old variables do not stop the start; the setup is offered', async () => {
  const s = await startWith(OLD_ENV);
  const setup = await s.app.inject({ method: 'GET', url: '/api/setup' });
  assert.deepEqual(setup.json(), { setupRequired: true });
  assertSetupGate(await s.app.inject({ method: 'GET', url: '/api/overview' }), 'GET /api/overview');
});

test('AC-3: buildApp listens on PORT and keeps config.db in its data dir, whatever old variables say', async () => {
  const s = await startWith({ ...OLD_ENV, PORT: '9321', DATA_DIR_FILE: tempFile('/elsewhere\n') });
  assert.equal(s.built.port, 9321);
  assert.equal(s.built.config().port, 9321);
  assert.equal(s.built.config().dataDir, s.dir);
  assert.ok(existsSync(join(s.dir, 'config.db')), `config.db must be created in ${s.dir}`);
});

// ---------------------------------------------------------------- Ticket #71, AC-1
// app/server/src/legacy-env.ts: legacyEnvSet(env) returns the names (never values) of the ignored variables that are
// set. Before 2.0 every variable accepted `_FILE`; PORT and DATA_DIR now take only the plain value, so PORT_FILE and
// DATA_DIR_FILE are ignored and must be warned about. PORT and DATA_DIR themselves stay valid and are never listed.

test('AC-1: legacyEnvSet lists PORT_FILE and DATA_DIR_FILE by name, but not PORT or DATA_DIR', () => {
  const portFile = '/run/secrets/port-value-Qx71';
  const dataDirFile = '/run/secrets/data-dir-value-Zr71';
  const env = { PORT: '9321', DATA_DIR: '/data', TZ: 'Europe/Berlin', PORT_FILE: portFile, DATA_DIR_FILE: dataDirFile };

  assert.deepEqual([...legacyEnvSet(env)].sort(), ['DATA_DIR_FILE', 'PORT_FILE']);
  assert.deepEqual(legacyEnvSet({ PORT_FILE: portFile }), ['PORT_FILE']);
  assert.deepEqual(legacyEnvSet({ DATA_DIR_FILE: dataDirFile }), ['DATA_DIR_FILE']);
  for (const value of [portFile, dataDirFile]) {
    assert.ok(!legacyEnvSet(env).join(' ').includes(value), 'names only, never values');
  }

  assert.ok(LEGACY_ENV_NAMES.includes('PORT_FILE'));
  assert.ok(LEGACY_ENV_NAMES.includes('DATA_DIR_FILE'));
  for (const kept of ['PORT', 'DATA_DIR', 'TZ']) {
    assert.ok(!LEGACY_ENV_NAMES.includes(kept), `${kept} is still a valid variable`);
  }
  assert.deepEqual(legacyEnvSet({ PORT: '9321', DATA_DIR: '/data', TZ: 'Europe/Berlin' }), []);
});
