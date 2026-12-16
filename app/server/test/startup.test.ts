import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { ConfigStore } from '../src/config-store.ts';

// Ticket #63: starting the real server process (`node server/src/index.ts`, as the image does) with variables of
// a 1.x installation.
// Contract used here (decisions recorded on the ticket):
//   - Only PORT, DATA_DIR and TZ (plus build internals APP_VERSION / WEB_DIST) are read. All former configuration
//     variables (DNS{n}_*, SYNC_*, ORIGIN, AUTH_*, OIDC_*, PUBLIC_URL, SESSION_DAYS, POLL_INTERVAL, LOG_LEVEL,
//     UPDATE_CHECK_URL, HISTORY_*, DNS_PROBE_*, and their `<VAR>_FILE` variants) are ignored: the app starts normally.
//   - If any of them is set, the process prints exactly ONE line (stdout or stderr) that names all of the set
//     variables and points to the setup / Configuration page. It never contains a value of them. Without such
//     variables no line names them.
//   - With an empty store the API is in setup mode: 503 { setupRequired: true }.
//   - The process listens on PORT and creates its config.db in DATA_DIR (created if missing).

const APP_DIR = fileURLToPath(new URL('../..', import.meta.url));
const START_TIMEOUT_MS = 30_000;

const dirs: string[] = [];
const children = new Set<ChildProcess>();
after(async () => {
  for (const c of children) c.kill('SIGKILL');
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'dns-dashboard-startup-test-'));
  dirs.push(d);
  return d;
}

async function freePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address() as AddressInfo;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

interface Running {
  base: string;
  dataDir: string;
  /** Stops the process (SIGTERM, SIGKILL after 10 s) and returns everything it printed. */
  stop: () => Promise<string>;
}

/** Starts `node server/src/index.ts` with only PATH, PORT, DATA_DIR, TZ and `extra` in its environment. */
async function startServer(extra: Record<string, string>): Promise<Running> {
  const port = await freePort();
  const dataDir = join(tempDir(), 'nested', 'data');
  const env = { PATH: process.env.PATH ?? '', PORT: String(port), DATA_DIR: dataDir, TZ: 'Europe/Berlin', ...extra };
  const child = spawn(process.execPath, ['server/src/index.ts'], { cwd: APP_DIR, env, stdio: ['ignore', 'pipe', 'pipe'] });
  children.add(child);
  let output = '';
  child.stdout!.setEncoding('utf8').on('data', (d: string) => (output += d));
  child.stderr!.setEncoding('utf8').on('data', (d: string) => (output += d));
  const closed = new Promise<void>((resolve) => child.on('close', () => resolve()));
  let exited = false;
  void closed.then(() => (exited = true));

  const stop = async () => {
    if (!exited) {
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
      await closed;
      clearTimeout(timer);
    }
    children.delete(child);
    return output;
  };

  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + START_TIMEOUT_MS;
  for (;;) {
    if (exited) {
      await stop();
      assert.fail(`the server exited instead of starting (code ${child.exitCode}): ${output}`);
    }
    try {
      const res = await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(1_000) });
      if (res.ok) break;
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline) {
      await stop();
      assert.fail(`the server did not answer /healthz on port ${port} within ${START_TIMEOUT_MS} ms: ${output}`);
    }
    await delay(100);
  }
  return { base, dataDir, stop };
}

/** Variables of a 1.x installation (placeholder hosts only) and their values. */
const OLD_VARS: Record<string, string> = {
  DNS1_URL: 'http://192.0.2.10',
  DNS1_NAME: 'Legacy-Primary-Wq61',
  DNS1_USERNAME: 'legacy-admin-Jr52',
  DNS1_PASSWORD: 'legacy-dns1-pw-Hq83',
  DNS2_URL: 'http://192.0.2.11:8083',
  DNS2_UPDATE_TOKEN_FILE: '/run/secrets/watchtower-token-Kd83',
  DNS3_UPDATE_CONTAINER: 'adguard-container-Xe40',
  SYNC_URL: 'https://adguard-sync.example.com',
  SYNC_PASSWORD: 'legacy-sync-pw-Pz27',
  ORIGIN: 'dns1',
  POLL_INTERVAL: '25',
  HISTORY_RAW_DAYS: '14',
  DNS_PROBE_DOMAIN: 'probe-Nc74.example.com',
  UPDATE_CHECK_URL: 'https://releases.example.com/version-Ys19.json',
  LOG_LEVEL: 'error',
  AUTH_USERNAME: 'legacy-user-Bt36',
  AUTH_PASSWORD: 'some-secret-value-Vb27',
  AUTH_PASSWORD_FILE: '/run/secrets/dns_dashboard_password-Gm58',
  SESSION_DAYS: '30',
  OIDC_ISSUER: 'https://auth.example.com/application/o/dns-dashboard-Fh92/',
  OIDC_CLIENT_ID: 'legacy-client-Rq15',
  OIDC_CLIENT_SECRET: 'oidc-secret-Lm40',
  OIDC_ALLOWED_GROUPS: 'admins-Uw83,dns-Ok21',
  PUBLIC_URL: 'https://dns-dashboard-Ta64.example.com',
};
const OLD_NAMES = Object.keys(OLD_VARS);

/** Matches the variable name as a whole word (AUTH_PASSWORD must not match inside AUTH_PASSWORD_FILE). */
const nameRe = (name: string) => new RegExp(`(^|[^A-Za-z0-9_])${name}([^A-Za-z0-9_]|$)`);
const lines = (output: string) => output.split(/\r?\n/).filter((l) => l.trim() !== '');

function storedDoc(dir: string): unknown {
  const store = new ConfigStore(dir);
  try {
    return store.get();
  } finally {
    store.close();
  }
}

// ---------------------------------------------------------------- AC-1

test('AC-1: with DNS1_URL, AUTH_* and OIDC_* set and an empty store, the started server is in setup mode', async () => {
  const server = await startServer(OLD_VARS);
  let output = '';
  try {
    const setup = await fetch(`${server.base}/api/setup`);
    assert.equal(setup.status, 200);
    assert.deepEqual(await setup.json(), { setupRequired: true });

    for (const path of ['/api/overview', '/api/servers', '/api/config', '/api/auth/session']) {
      const res = await fetch(`${server.base}${path}`);
      assert.equal(res.status, 503, `GET ${path}`);
      assert.deepEqual(await res.json(), { setupRequired: true }, `GET ${path}`);
    }
    // The old account does not work: Basic Auth with AUTH_USERNAME / AUTH_PASSWORD meets the setup gate as well.
    const basic = `Basic ${Buffer.from(`${OLD_VARS.AUTH_USERNAME}:${OLD_VARS.AUTH_PASSWORD}`).toString('base64')}`;
    const res = await fetch(`${server.base}/api/overview`, { headers: { authorization: basic } });
    assert.equal(res.status, 503);
  } finally {
    output = await server.stop();
  }
  assert.equal(storedDoc(server.dataDir), undefined, `hard cut: nothing is imported into the store. Output: ${output}`);
});

// ---------------------------------------------------------------- AC-2

test('AC-2: exactly one warning names every ignored variable, no value; without old variables there is none', async () => {
  const server = await startServer(OLD_VARS);
  // The warning is printed at startup; give a late console write a moment before stopping.
  await delay(300);
  const output = await server.stop();

  const naming = lines(output).filter((l) => OLD_NAMES.some((n) => nameRe(n).test(l)));
  assert.equal(naming.length, 1, `expected exactly one line naming the ignored variables, got ${naming.length}:\n${output}`);
  const warning = naming[0];
  for (const name of OLD_NAMES) assert.match(warning, nameRe(name), `the warning must name ${name}: ${warning}`);
  for (const kept of ['PORT', 'DATA_DIR', 'TZ', 'PATH']) {
    assert.doesNotMatch(warning, nameRe(kept), `${kept} is not an ignored variable: ${warning}`);
  }
  assert.match(warning, /setup|configuration/i, `the warning points to the setup / Configuration page: ${warning}`);

  // No value appears anywhere in the output (short, generic values such as "30" are skipped).
  for (const [name, value] of Object.entries(OLD_VARS)) {
    if (value.length < 6) continue;
    assert.ok(!output.includes(value), `the output contains the value of ${name}: ${output}`);
  }
  for (const part of ['Hq83', 'Vb27', 'Lm40', 'Pz27', 'Kd83', 'Gm58']) {
    assert.ok(!output.includes(part), `the output contains part of a secret value (${part}): ${output}`);
  }

  // Control: a clean start names none of them and prints no ignore warning.
  const clean = await startServer({});
  await delay(300);
  const cleanOutput = await clean.stop();
  for (const line of lines(cleanOutput)) {
    assert.ok(!OLD_NAMES.some((n) => nameRe(n).test(line)), `no old variable is set, yet a line names one: ${line}`);
    assert.doesNotMatch(line, /ignor/i, `no old variable is set, yet a line mentions ignored variables: ${line}`);
  }
});

// ---------------------------------------------------------------- AC-3

test('AC-3: the server listens on PORT and creates its config.db in DATA_DIR (also when old variables are set)', async () => {
  const server = await startServer({ DNS1_URL: 'http://192.0.2.10', AUTH_PASSWORD_FILE: '/run/secrets/dns_dashboard_password-Gm58' });
  let output = '';
  try {
    const health = await fetch(`${server.base}/healthz`);
    assert.equal(health.status, 200);
    assert.equal(((await health.json()) as { status?: string }).status, 'ok');
    assert.ok(existsSync(join(server.dataDir, 'config.db')), `config.db must be created in DATA_DIR ${server.dataDir}`);
  } finally {
    output = await server.stop();
  }
  assert.equal(storedDoc(server.dataDir), undefined, `the store in DATA_DIR is still empty (setup pending). Output: ${output}`);
});

// ---------------------------------------------------------------- Ticket #71, AC-1
// PORT_FILE and DATA_DIR_FILE (accepted before 2.0) are ignored now: PORT and DATA_DIR take only the plain value.
// Setting one of them yields the startup warning that names it, never its value; PORT and DATA_DIR are not named.

for (const name of ['PORT_FILE', 'DATA_DIR_FILE']) {
  test(`AC-1: with only ${name} set, the startup warning names ${name} and contains no value`, async () => {
    const value = `/run/secrets/${name.toLowerCase()}-value-Jt71`;
    const server = await startServer({ [name]: value });
    await delay(300);
    const output = await server.stop();

    const naming = lines(output).filter((l) => nameRe(name).test(l));
    assert.equal(naming.length, 1, `expected exactly one line naming ${name}, got ${naming.length}:\n${output}`);
    const warning = naming[0];
    assert.match(warning, /ignor/i, `the line naming ${name} is the ignore warning: ${warning}`);
    assert.match(warning, /setup|configuration/i, `the warning points to the setup / Configuration page: ${warning}`);
    for (const kept of ['PORT', 'DATA_DIR', 'TZ', 'PATH']) {
      assert.doesNotMatch(warning, nameRe(kept), `${kept} is not an ignored variable: ${warning}`);
    }
    assert.ok(!output.includes(value), `the output contains the value of ${name}: ${output}`);
    assert.ok(!output.includes('Jt71'), `the output contains part of the value of ${name}: ${output}`);
  });
}

test('AC-1: with PORT_FILE and DATA_DIR_FILE set, one warning names both and contains neither value', async () => {
  const vars = { PORT_FILE: '/run/secrets/port-value-Wd71', DATA_DIR_FILE: '/run/secrets/data-dir-value-Ce71' };
  const server = await startServer(vars);
  await delay(300);
  const output = await server.stop();

  const naming = lines(output).filter((l) => Object.keys(vars).some((n) => nameRe(n).test(l)));
  assert.equal(naming.length, 1, `expected exactly one line naming the ignored variables, got ${naming.length}:\n${output}`);
  for (const name of Object.keys(vars)) assert.match(naming[0], nameRe(name), `the warning must name ${name}: ${naming[0]}`);
  for (const kept of ['PORT', 'DATA_DIR']) assert.doesNotMatch(naming[0], nameRe(kept), `${kept} is still valid: ${naming[0]}`);
  for (const [name, value] of Object.entries(vars)) {
    assert.ok(!output.includes(value), `the output contains the value of ${name}: ${output}`);
  }
  assert.ok(!/Wd71|Ce71/.test(output), `the output contains part of a value: ${output}`);
});
