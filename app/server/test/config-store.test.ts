import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { ConfigStore, type StoredConfig, nextServerId, validateConfig } from '../src/config-store.ts';

// Ticket #59: persistent configuration store (store, validation, server ids).
// Public interface used here (app/server/src/config-store.ts):
//   type StoredConfig = Omit<AppConfig, 'dataDir' | 'port'>   (dataDir and port stay Docker/environment basics)
//   new ConfigStore(dataDir)  opens or creates <dataDir>/config.db (node:sqlite, file mode 0600)
//     .get(): StoredConfig | undefined   exactly what was saved last (secrets included), undefined if nothing saved
//     .save(cfg: StoredConfig): void      replaces the stored document
//     .close(): void
//   validateConfig(cfg: unknown): { path: string; message: string }[]   [] when valid; all problems at once.
//     Paths use dots and [index]: 'servers', 'servers[0].url', 'servers[1].password', 'sync.url', 'origin', 'pollInterval'.
//     Username/password pairs report the missing half; update container + webhook report 'servers[i].updateContainer'.
//     Messages never contain a secret value (passwords, update tokens, OIDC client secret).
//   nextServerId(existingIds: readonly string[]): string | undefined   lowest free 'dns1'..'dns4', undefined if all taken.

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'dns-dashboard-config-store-test-'));
  dirs.push(d);
  return d;
}

const SECRETS = ['pw-dns1-Zq9x', 'tok-dns1-Hh4p', 'pw-sync-Rr3w', 'pw-auth-Q7x!', 'oidc-secret-Mm2v'];

/** A complete, valid configuration using every field (placeholder hosts only). */
const FULL: StoredConfig = {
  servers: [
    {
      id: 'dns1',
      name: 'Primary',
      url: 'https://adguard1.example.com',
      username: 'admin1',
      password: 'pw-dns1-Zq9x',
      color: '#199e70',
      dnsAddress: '192.0.2.11',
      updateUrl: 'https://hooks.example.com/update',
      updateToken: 'tok-dns1-Hh4p',
    },
    { id: 'dns2', name: 'Secondary', url: 'http://192.0.2.12:8083', color: '#9085e9', updateContainer: 'adguard2' },
  ],
  sync: { url: 'https://adguard-sync.example.com', username: 'syncer', password: 'pw-sync-Rr3w' },
  origin: 'dns1',
  pollInterval: 15,
  querylogPollInterval: 5,
  historyRawDays: 7,
  historyHourlyDays: 365,
  dnsProbeDomain: 'probe.example.com',
  dnsProbeInterval: 60,
  updateCheckUrl: 'https://releases.example.com/version.json',
  auth: { username: 'dash-admin', password: 'pw-auth-Q7x!' },
  oidc: {
    issuer: 'https://sso.example.com/application/o/dns/',
    clientId: 'dns-dashboard',
    clientSecret: 'oidc-secret-Mm2v',
    publicUrl: 'https://dns.example.com',
    name: 'Authentik',
    scopes: ['openid', 'profile', 'email'],
    allowedGroups: ['dns-admins'],
  },
  sessionDays: 30,
  logLevel: 'warn',
  dockerHost: 'unix:///var/run/docker.sock',
};

type Mutable = Record<string, unknown> & { servers: Array<Record<string, unknown>> };

/** Deep copy of FULL, changed by fn. */
function variant(fn: (c: Mutable) => void): Mutable {
  const c = structuredClone(FULL) as unknown as Mutable;
  fn(c);
  return c;
}

const server = (n: number) => ({ id: `dns${n}`, name: `DNS${n}`, url: `http://192.0.2.${10 + n}`, color: '#199e70' });

function pathsOf(cfg: unknown): string[] {
  const errors = validateConfig(cfg);
  assert.ok(Array.isArray(errors), 'validateConfig must return an array');
  for (const e of errors) {
    assert.equal(typeof e.path, 'string', `path must be a string: ${JSON.stringify(e)}`);
    assert.equal(typeof e.message, 'string', `message must be a string: ${JSON.stringify(e)}`);
    assert.ok(e.message.trim() !== '', `message must not be empty: ${JSON.stringify(e)}`);
    for (const secret of SECRETS) {
      assert.ok(!e.message.includes(secret), `message must not contain the secret "${secret}": ${e.message}`);
      assert.ok(!e.path.includes(secret), `path must not contain the secret "${secret}": ${e.path}`);
    }
  }
  return errors.map((e) => e.path);
}

/** Asserts exactly one problem, reported at the given path. */
function assertOnly(cfg: unknown, path: string) {
  assert.deepEqual(pathsOf(cfg), [path]);
}

const fileMode = (p: string) => statSync(p).mode & 0o777;

// ---------------------------------------------------------------- AC-1

test('AC-1: opening an empty data directory creates config.db with mode 0600 and reports no configuration', () => {
  const dir = tempDir();
  assert.deepEqual(readdirSync(dir), []);
  const store = new ConfigStore(dir);
  try {
    const file = join(dir, 'config.db');
    assert.ok(existsSync(file), 'config.db must exist right after opening the store');
    assert.equal(fileMode(file).toString(8), '600');
    assert.equal(store.get(), undefined);
  } finally {
    store.close();
  }
});

test('AC-1: a freshly created store still reports no configuration after reopening', () => {
  const dir = tempDir();
  new ConfigStore(dir).close();
  const store = new ConfigStore(dir);
  try {
    assert.equal(store.get(), undefined);
    assert.equal(fileMode(join(dir, 'config.db')).toString(8), '600');
  } finally {
    store.close();
  }
});

// ---------------------------------------------------------------- AC-2

test('AC-2: a saved config is returned unchanged by a new store instance, secrets included', () => {
  const dir = tempDir();
  const first = new ConfigStore(dir);
  first.save(structuredClone(FULL));
  first.close();

  const second = new ConfigStore(dir);
  try {
    assert.deepEqual(second.get(), FULL);
    const got = second.get()!;
    assert.equal(got.servers[0].password, 'pw-dns1-Zq9x');
    assert.equal(got.servers[0].updateToken, 'tok-dns1-Hh4p');
    assert.equal(got.sync?.password, 'pw-sync-Rr3w');
    assert.equal(got.auth?.password, 'pw-auth-Q7x!');
    assert.equal(got.oidc?.clientSecret, 'oidc-secret-Mm2v');
    assert.equal(fileMode(join(dir, 'config.db')).toString(8), '600');
  } finally {
    second.close();
  }
});

test('AC-2: saving again replaces the stored config (last save wins after reopening)', () => {
  const dir = tempDir();
  const changed = variant((c) => {
    c.servers = [{ ...server(3), name: 'Only' }];
    c.origin = 'auto';
    c.pollInterval = 42;
    delete c.sync;
  }) as unknown as StoredConfig;

  const store = new ConfigStore(dir);
  store.save(structuredClone(FULL));
  store.save(structuredClone(changed));
  assert.deepEqual(store.get(), changed);
  store.close();

  const reopened = new ConfigStore(dir);
  try {
    assert.deepEqual(reopened.get(), changed);
  } finally {
    reopened.close();
  }
});

// ---------------------------------------------------------------- AC-3

test('AC-3: a complete valid config has no problems', () => {
  assert.deepEqual(validateConfig(structuredClone(FULL)), []);
  assert.deepEqual(validateConfig({ ...structuredClone(FULL), origin: 'auto' }), []);
  assert.deepEqual(validateConfig({ ...structuredClone(FULL), servers: [server(1), server(2), server(3), server(4)] }), []);
});

test('AC-3: a non-http(s) server URL is reported at servers[i].url without leaking credentials', () => {
  assertOnly(variant((c) => (c.servers[1].url = 'ftp://192.0.2.12')), 'servers[1].url');
  assertOnly(variant((c) => (c.servers[0].url = 'ftp://admin1:pw-dns1-Zq9x@192.0.2.11')), 'servers[0].url');
  assertOnly(variant((c) => (c.servers[0].url = 'not a url')), 'servers[0].url');
});

test('AC-3: a non-http(s) sync URL is reported at sync.url', () => {
  assertOnly(variant((c) => ((c.sync as Record<string, unknown>).url = 'ftp://syncer:pw-sync-Rr3w@192.0.2.30')), 'sync.url');
});

test('AC-3: poll interval and other integers outside their range are reported at their field', () => {
  assertOnly(variant((c) => (c.pollInterval = 2)), 'pollInterval');
  assertOnly(variant((c) => (c.pollInterval = 301)), 'pollInterval');
  assertOnly(variant((c) => (c.pollInterval = 10.5)), 'pollInterval');
  assertOnly(variant((c) => (c.pollInterval = '10')), 'pollInterval');
  assertOnly(variant((c) => (c.querylogPollInterval = 1)), 'querylogPollInterval');
  assertOnly(variant((c) => (c.historyRawDays = 91)), 'historyRawDays');
  assertOnly(variant((c) => (c.dnsProbeInterval = 9)), 'dnsProbeInterval');
  // Range borders are valid.
  assert.deepEqual(pathsOf(variant((c) => (c.pollInterval = 3))), []);
  assert.deepEqual(pathsOf(variant((c) => (c.pollInterval = 300))), []);
});

test('AC-3: username without password (and vice versa) reports the missing half', () => {
  assertOnly(variant((c) => (c.servers[1].username = 'admin2')), 'servers[1].password');
  assertOnly(variant((c) => delete c.servers[0].username), 'servers[0].username');
  assertOnly(variant((c) => delete (c.sync as Record<string, unknown>).password), 'sync.password');
});

test('AC-3: update container and webhook on one server are reported at servers[i].updateContainer', () => {
  assertOnly(variant((c) => (c.servers[1].updateUrl = 'https://hooks.example.com/dns2')), 'servers[1].updateContainer');
  assertOnly(variant((c) => (c.servers[0].updateContainer = 'adguard1')), 'servers[0].updateContainer');
});

test('AC-3: an origin naming a server that does not exist is reported at origin', () => {
  assertOnly(variant((c) => (c.origin = 'dns3')), 'origin');
  assertOnly(variant((c) => (c.origin = 'primary')), 'origin');
});

test('AC-3: zero or five servers are reported at servers', () => {
  assert.ok(pathsOf(variant((c) => ((c.servers = []), (c.origin = 'auto')))).includes('servers'));
  const five = [server(1), server(2), server(3), server(4), { ...server(4), id: 'dns5', url: 'http://192.0.2.15' }];
  assert.ok(pathsOf(variant((c) => ((c.servers = five), (c.origin = 'auto')))).includes('servers'));
});

test('AC-3: several problems are all reported at once, none with a secret in its message', () => {
  const bad = variant((c) => {
    c.servers[0].url = 'ftp://admin1:pw-dns1-Zq9x@192.0.2.11';
    c.servers[1].username = 'admin2';
    c.servers[1].updateUrl = 'https://hooks.example.com/dns2';
    c.origin = 'dns4';
    c.pollInterval = 0;
  });
  assert.deepEqual(
    pathsOf(bad).sort(),
    ['origin', 'pollInterval', 'servers[0].url', 'servers[1].password', 'servers[1].updateContainer'].sort(),
  );
  const all = JSON.stringify(validateConfig(bad));
  for (const secret of SECRETS) assert.ok(!all.includes(secret), `errors must not contain "${secret}": ${all}`);
});

// ---------------------------------------------------------------- AC-9

test('AC-9: a new server gets the lowest free id (dns2 while dns1 and dns3 exist)', () => {
  assert.equal(nextServerId(['dns1', 'dns3']), 'dns2');
  assert.equal(nextServerId(['dns3', 'dns1']), 'dns2');
});

test('AC-9: lowest free id in other situations, undefined once dns1 to dns4 are taken', () => {
  assert.equal(nextServerId([]), 'dns1');
  assert.equal(nextServerId(['dns2', 'dns4']), 'dns1');
  assert.equal(nextServerId(['dns1', 'dns2', 'dns3']), 'dns4');
  assert.equal(nextServerId(['dns1', 'dns2', 'dns4']), 'dns3');
  assert.equal(nextServerId(['dns1', 'dns2', 'dns3', 'dns4']), undefined);
});
