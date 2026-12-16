import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildApp } from '../src/app.ts';
import { authModeOf } from '../src/config.ts';
import { ConfigStore, type StoredConfig, validateConfig } from '../src/config-store.ts';
import { verifyPassword } from '../src/password.ts';

// Ticket #63, AC-5: local development without .env files.
// Contract used here (decisions recorded on the ticket):
//   `npm run dev:seed` (script in app/package.json, run from `app`) writes a configuration for the mock servers of
//   `npm run mock` (app/dev/mock-adguard.ts) into `<DATA_DIR>/config.db`; DATA_DIR defaults to ./.data and is
//   honoured when set, like the server does. It does not need the mock to be running. It exits with 0.
//   The written configuration:
//     - is a complete, valid stored config (validateConfig(config) reports no problem),
//     - has the servers DNS1 http://127.0.0.1:3101 (DNS probe 127.0.0.1:5301) and DNS2 http://127.0.0.1:3102
//       (DNS probe 127.0.0.1:5302), in this order, with ids dns1 and dns2,
//     - has AdGuard Home Sync at http://127.0.0.1:3180,
//     - uses the mock's update webhook http://127.0.0.1:3190/v1/update for one server and the mock release
//       channel http://127.0.0.1:3190/release/version.json as updateCheckUrl,
//     - signs in either with the local account `admin` (stored as a scrypt hash only; the dev password is printed
//       on stdout as a whitespace-separated word) or with mode `none`.
//   The dashboard started on that data dir is not in setup mode.

const APP_DIR = fileURLToPath(new URL('../..', import.meta.url));

const dirs: string[] = [];
const open: Array<() => Promise<void>> = [];
after(async () => {
  for (const c of open.splice(0)) await c().catch(() => undefined);
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'dns-dashboard-dev-seed-test-'));
  dirs.push(d);
  return d;
}

/** Runs `npm run dev:seed` from `app` against a fresh data dir and returns it with the printed output. */
function seed(): { dataDir: string; stdout: string } {
  const dataDir = join(tempDir(), 'fresh', '.data');
  const child = spawnSync('npm', ['run', 'dev:seed'], {
    cwd: APP_DIR,
    env: { ...process.env, DATA_DIR: dataDir },
    encoding: 'utf8',
    timeout: 120_000,
  });
  const output = `${child.stdout ?? ''}${child.stderr ?? ''}`;
  assert.equal(child.status, 0, `npm run dev:seed failed (exit ${child.status}): ${output}`);
  assert.ok(existsSync(join(dataDir, 'config.db')), `dev:seed must write ${join(dataDir, 'config.db')}: ${output}`);
  return { dataDir, stdout: child.stdout ?? '' };
}

function stored(dir: string): StoredConfig | undefined {
  const store = new ConfigStore(dir);
  try {
    return store.get();
  } finally {
    store.close();
  }
}

const stripSlash = (url: unknown) => String(url).replace(/\/+$/, '');

function filesIn(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? filesIn(join(dir, n)) : [join(dir, n)]));
}

/** The printed dev password: the word of the output that verifies against the stored hash. */
async function printedPassword(stdout: string, hash: string): Promise<string | undefined> {
  const words = stdout
    .split(/\s+/)
    .map((w) => w.replace(/^[`'"(<\[]+|[`'")>\],.;]+$/g, ''))
    .filter((w) => w.length >= 8);
  for (const w of [...new Set(words)]) if (await verifyPassword(w, hash)) return w;
  return undefined;
}

test('AC-5: npm run dev:seed writes a valid config for the mock servers into DATA_DIR/config.db', async () => {
  const { dataDir, stdout } = seed();
  const cfg = stored(dataDir);
  assert.ok(cfg, 'config.db must hold a configuration');
  assert.deepEqual(validateConfig(cfg), [], `the seeded config must be valid: ${JSON.stringify(cfg)}`);

  assert.deepEqual(
    cfg.servers.map((s) => ({ id: s.id, url: stripSlash(s.url), dnsAddress: s.dnsAddress })),
    [
      { id: 'dns1', url: 'http://127.0.0.1:3101', dnsAddress: '127.0.0.1:5301' },
      { id: 'dns2', url: 'http://127.0.0.1:3102', dnsAddress: '127.0.0.1:5302' },
    ],
    'DNS1 and DNS2 point at the mock (HTTP API and DNS responder)',
  );
  assert.equal(stripSlash(cfg.sync?.url), 'http://127.0.0.1:3180', 'Sync points at the mock');
  assert.ok(
    cfg.servers.some((s) => s.updateUrl === 'http://127.0.0.1:3190/v1/update'),
    `one server updates through the mock webhook: ${JSON.stringify(cfg.servers)}`,
  );
  assert.equal(cfg.updateCheckUrl, 'http://127.0.0.1:3190/release/version.json', 'the mock release channel');

  const mode = authModeOf(cfg);
  assert.ok(mode === 'local' || mode === 'none', `sign-in is the local account or none, got ${mode}`);
  if (mode === 'local') {
    assert.equal(cfg.auth?.username, 'admin');
    assert.equal(cfg.auth?.password, undefined, 'no plain password in the store');
    assert.match(String(cfg.auth?.passwordHash), /^scrypt\$/);
    const password = await printedPassword(stdout, String(cfg.auth?.passwordHash));
    assert.ok(password, `the dev password must be printed: ${stdout}`);
    for (const file of filesIn(dataDir)) assert.ok(!readFileSync(file).includes(password), `${file} contains the plain password`);
  }
});

test('AC-5: the dashboard started on the seeded data dir is not in setup mode and runs the mock servers', async () => {
  const { dataDir } = seed();
  const built = await buildApp({ env: { DATA_DIR: dataDir } as NodeJS.ProcessEnv, dataDir, start: false, version: '0.0.0-test' });
  open.push(() => built.close());

  const setup = await built.app.inject({ method: 'GET', url: '/api/setup' });
  assert.equal(setup.statusCode, 200, setup.body);
  assert.deepEqual(setup.json(), { setupRequired: false });
  const overview = await built.app.inject({ method: 'GET', url: '/api/overview' });
  assert.notEqual(overview.statusCode, 503, `the API is not gated by the setup: ${overview.body.slice(0, 200)}`);

  assert.deepEqual(
    built.config().servers.map((s) => stripSlash(s.url)),
    ['http://127.0.0.1:3101', 'http://127.0.0.1:3102'],
  );
  assert.equal(stripSlash(built.config().sync?.url), 'http://127.0.0.1:3180');
});
