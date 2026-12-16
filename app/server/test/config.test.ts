import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { loadConfig } from '../src/config.ts';

type Env = Record<string, string | undefined>;

const TMP = mkdtempSync(join(tmpdir(), 'dns-dashboard-config-test-'));
after(() => rmSync(TMP, { recursive: true, force: true }));

let fileCounter = 0;
/** Writes content to a fresh temp file and returns its path. */
function tempFile(content: string): string {
  const path = join(TMP, `value-${++fileCounter}.txt`);
  writeFileSync(path, content);
  return path;
}

/** Smallest valid configuration: one server, nothing else. */
const MINIMAL: Env = { DNS1_URL: 'http://192.168.1.2' };

/** The full scenario of AC-1 (placeholder hosts only). */
const FULL: Env = {
  DNS1_URL: 'https://adguard.example.com/',
  DNS1_NAME: 'Primary',
  DNS1_USERNAME: 'admin1',
  DNS1_PASSWORD: 'pw-dns1-Zq9x',
  DNS1_COLOR: '#123456',
  DNS1_DNS_ADDRESS: '192.168.1.2',
  DNS2_URL: 'http://192.168.1.3:8083//',
  DNS2_NAME: 'Secondary',
  DNS2_USERNAME: 'admin2',
  DNS2_PASSWORD: 'pw-dns2-Kk7y',
  DNS2_COLOR: '#abcdef',
  DNS2_DNS_ADDRESS: '192.168.1.3',
  SYNC_URL: 'https://adguard-sync.example.com/',
  SYNC_USERNAME: 'syncer',
  SYNC_PASSWORD: 'pw-sync-Rr3w',
  ORIGIN: 'dns1',
};

/** Calls loadConfig(env), expects an Error and returns its message. */
function errorOf(env: Env): string {
  let caught: unknown;
  try {
    loadConfig(env as NodeJS.ProcessEnv);
  } catch (err) {
    caught = err;
  }
  assert.ok(caught !== undefined, `expected loadConfig to throw for ${JSON.stringify(env)}`);
  assert.ok(caught instanceof Error, 'expected an Error instance');
  return caught.message;
}

/** Asserts loadConfig(env) throws an Error whose message contains every needle and none of the forbidden strings. */
function assertConfigError(env: Env, needles: string[], forbidden: string[] = []): string {
  const message = errorOf(env);
  for (const needle of needles) {
    assert.ok(message.includes(needle), `message should contain "${needle}": ${message}`);
  }
  for (const secret of forbidden) {
    assert.ok(!message.includes(secret), `message must not contain "${secret}": ${message}`);
  }
  return message;
}

const load = (env: Env) => loadConfig(env as NodeJS.ProcessEnv);

// ---------------------------------------------------------------- AC-1

test('AC-1: env-only configuration returns both servers, sync and origin with trailing slashes stripped', () => {
  const cfg = load(FULL);
  assert.deepEqual(cfg.servers, [
    {
      id: 'dns1',
      name: 'Primary',
      url: 'https://adguard.example.com',
      username: 'admin1',
      password: 'pw-dns1-Zq9x',
      color: '#123456',
      dnsAddress: '192.168.1.2',
    },
    {
      id: 'dns2',
      name: 'Secondary',
      url: 'http://192.168.1.3:8083',
      username: 'admin2',
      password: 'pw-dns2-Kk7y',
      color: '#abcdef',
      dnsAddress: '192.168.1.3',
    },
  ]);
  assert.deepEqual(cfg.sync, {
    url: 'https://adguard-sync.example.com',
    username: 'syncer',
    password: 'pw-sync-Rr3w',
  });
  assert.equal(cfg.origin, 'dns1');
});

test('AC-1: a different env produces a different configuration (values come from env)', () => {
  const cfg = load({
    DNS1_URL: 'http://192.168.1.20:3000',
    DNS1_NAME: 'Alpha',
    DNS2_URL: 'https://dns-b.example.com',
    DNS2_NAME: 'Beta',
    DNS3_URL: 'https://dns-c.example.com/',
    DNS3_NAME: 'Gamma',
    ORIGIN: 'dns3',
  });
  assert.deepEqual(
    cfg.servers.map((s) => [s.id, s.name, s.url]),
    [
      ['dns1', 'Alpha', 'http://192.168.1.20:3000'],
      ['dns2', 'Beta', 'https://dns-b.example.com'],
      ['dns3', 'Gamma', 'https://dns-c.example.com'],
    ],
  );
  assert.equal(cfg.servers[0].username, undefined);
  assert.equal(cfg.servers[0].password, undefined);
  assert.equal(cfg.sync, undefined);
  assert.equal(cfg.origin, 'dns3');
});

test('AC-1: the old *_USER/*_PASS names are not read', () => {
  const cfg = load({
    ...MINIMAL,
    DNS1_USER: 'legacy-user',
    DNS1_PASS: 'legacy-pass',
    SYNC_URL: 'https://adguard-sync.example.com',
    SYNC_USER: 'legacy-sync',
    SYNC_PASS: 'legacy-sync-pass',
  });
  assert.equal(cfg.servers[0].username, undefined);
  assert.equal(cfg.servers[0].password, undefined);
  assert.equal(cfg.sync?.url, 'https://adguard-sync.example.com');
  assert.equal(cfg.sync?.username, undefined);
  assert.equal(cfg.sync?.password, undefined);
});

// ---------------------------------------------------------------- AC-2

test('AC-2: a file named by OPTIONS_PATH is ignored and INGRESS_ONLY has no effect', () => {
  const optionsPath = tempFile(
    JSON.stringify({
      servers: [
        { name: 'FromFile1', url: 'http://192.0.2.50' },
        { name: 'FromFile2', url: 'http://192.0.2.51' },
        { name: 'FromFile3', url: 'http://192.0.2.52' },
      ],
      sync_url: 'http://192.0.2.60',
      origin: 'dns3',
    }),
  );
  const cfg = load({ ...MINIMAL, DNS1_NAME: 'EnvOnly', OPTIONS_PATH: optionsPath, INGRESS_ONLY: 'true' });
  assert.deepEqual(
    cfg.servers.map((s) => [s.id, s.name, s.url]),
    [['dns1', 'EnvOnly', 'http://192.168.1.2']],
  );
  assert.equal(cfg.sync, undefined);
  assert.equal(cfg.origin, 'auto');
  assert.equal('ingressOnly' in cfg, false, 'AppConfig must not have ingressOnly');
});

test('AC-2: an env without DNS1_URL fails even if OPTIONS_PATH names a file with servers', () => {
  const optionsPath = tempFile(JSON.stringify({ servers: [{ name: 'FromFile', url: 'http://192.0.2.50' }] }));
  // Control: with DNS1_URL in env, the env server is used and the file's server is not.
  assert.deepEqual(
    load({ ...MINIMAL, OPTIONS_PATH: optionsPath }).servers.map((s) => s.url),
    ['http://192.168.1.2'],
  );
  assertConfigError({ OPTIONS_PATH: optionsPath }, ['DNS1_URL']);
});

// ---------------------------------------------------------------- AC-3

test('AC-3: missing or empty DNS1_URL throws an Error naming DNS1_URL', () => {
  // Control: the same env with DNS1_URL loads, so the error is caused by DNS1_URL alone.
  assert.equal(load({ DNS1_URL: 'http://192.168.1.2', DNS1_NAME: 'One' }).servers.length, 1);
  assertConfigError({ DNS1_NAME: 'One' }, ['DNS1_URL']);
  assertConfigError({ DNS1_URL: '', DNS1_NAME: 'One' }, ['DNS1_URL']);
  assertConfigError({}, ['DNS1_URL']);
});

// ---------------------------------------------------------------- AC-4

test('AC-4: DNS3_URL without DNS2_URL throws an Error naming DNS2_URL', () => {
  // Control: without the gap, three servers load.
  assert.equal(
    load({ DNS1_URL: 'http://192.168.1.2', DNS2_URL: 'http://192.168.1.3', DNS3_URL: 'http://192.168.1.4' }).servers
      .length,
    3,
  );
  assertConfigError({ DNS1_URL: 'http://192.168.1.2', DNS3_URL: 'http://192.168.1.4' }, ['DNS2_URL']);
});

test('AC-4: DNS4_URL without DNS3_URL throws an Error naming DNS3_URL', () => {
  assertConfigError(
    { DNS1_URL: 'http://192.168.1.2', DNS2_URL: 'http://192.168.1.3', DNS4_URL: 'http://192.168.1.5' },
    ['DNS3_URL'],
  );
});

// ---------------------------------------------------------------- AC-5

for (const value of ['not-a-url', 'ftp://192.0.2.1', 'file:///etc/passwd']) {
  test(`AC-5: DNS1_URL=${value} throws an Error naming DNS1_URL and the value`, () => {
    assertConfigError({ DNS1_URL: value }, ['DNS1_URL', value]);
  });
}

test('AC-5: an invalid DNS2_URL throws an Error naming DNS2_URL and the value', () => {
  assertConfigError({ ...MINIMAL, DNS2_URL: 'ftp://192.0.2.2' }, ['DNS2_URL', 'ftp://192.0.2.2']);
});

test('AC-5: an invalid SYNC_URL throws an Error naming SYNC_URL and the value', () => {
  assertConfigError({ ...MINIMAL, SYNC_URL: 'sync-host-without-scheme' }, ['SYNC_URL', 'sync-host-without-scheme']);
  assertConfigError({ ...MINIMAL, SYNC_URL: 'ftp://192.0.2.3' }, ['SYNC_URL', 'ftp://192.0.2.3']);
});

test('AC-5: http: and https: URLs are accepted', () => {
  const cfg = load({
    DNS1_URL: 'http://192.168.1.2',
    DNS2_URL: 'https://adguard.example.com',
    SYNC_URL: 'http://192.168.1.9:8080',
  });
  assert.equal(cfg.servers[0].url, 'http://192.168.1.2');
  assert.equal(cfg.servers[1].url, 'https://adguard.example.com');
  assert.equal(cfg.sync?.url, 'http://192.168.1.9:8080');
});

// ---------------------------------------------------------------- AC-6

const PAIRS: Array<{ user: string; pass: string; base: Env }> = [
  { user: 'DNS1_USERNAME', pass: 'DNS1_PASSWORD', base: MINIMAL },
  { user: 'DNS2_USERNAME', pass: 'DNS2_PASSWORD', base: { ...MINIMAL, DNS2_URL: 'http://192.168.1.3' } },
  { user: 'SYNC_USERNAME', pass: 'SYNC_PASSWORD', base: { ...MINIMAL, SYNC_URL: 'https://adguard-sync.example.com' } },
  { user: 'AUTH_USERNAME', pass: 'AUTH_PASSWORD', base: MINIMAL },
];

for (const { user, pass, base } of PAIRS) {
  test(`AC-6: ${user} without ${pass} throws an Error naming both variables`, () => {
    assertConfigError({ ...base, [user]: 'someone' }, [user, pass]);
  });

  test(`AC-6: ${pass} without ${user} throws an Error naming both variables`, () => {
    assertConfigError({ ...base, [pass]: 'pw-lonely-Qx81' }, [user, pass], ['pw-lonely-Qx81']);
  });
}

// ---------------------------------------------------------------- AC-7

test('AC-7: ORIGIN=dns3 with two servers throws an Error naming ORIGIN', () => {
  const env = { DNS1_URL: 'http://192.168.1.2', DNS2_URL: 'http://192.168.1.3' };
  // Control: valid origins load.
  assert.equal(load({ ...env, ORIGIN: 'dns2' }).origin, 'dns2');
  assert.equal(load({ ...env, ORIGIN: 'auto' }).origin, 'auto');
  assertConfigError({ ...env, ORIGIN: 'dns3' }, ['ORIGIN']);
});

test('AC-7: ORIGIN=foo throws an Error naming ORIGIN', () => {
  assertConfigError({ ...MINIMAL, ORIGIN: 'foo' }, ['ORIGIN']);
});

test('AC-7: unset ORIGIN means auto', () => {
  assert.equal(load(MINIMAL).origin, 'auto');
});

// ---------------------------------------------------------------- AC-8

const NUMERIC: Array<{ name: string; key: string; min: number; max: number; def: number }> = [
  { name: 'POLL_INTERVAL', key: 'pollInterval', min: 3, max: 300, def: 10 },
  { name: 'QUERYLOG_POLL_INTERVAL', key: 'querylogPollInterval', min: 2, max: 300, def: 5 },
  { name: 'HISTORY_RAW_DAYS', key: 'historyRawDays', min: 1, max: 90, def: 7 },
  { name: 'HISTORY_HOURLY_DAYS', key: 'historyHourlyDays', min: 7, max: 1825, def: 365 },
  { name: 'DNS_PROBE_INTERVAL', key: 'dnsProbeInterval', min: 10, max: 3600, def: 60 },
  { name: 'PORT', key: 'port', min: 1, max: 65535, def: 8099 },
];

const numberOf = (cfg: ReturnType<typeof loadConfig>, key: string) => (cfg as unknown as Record<string, unknown>)[key];

/** Asserts the message names the allowed range, i.e. contains both bounds as standalone numbers. */
function assertNamesRange(message: string, min: number, max: number): void {
  assert.match(message, new RegExp(`(^|[^\\d.])${min}([^\\d.]|$)`), `message should name the minimum ${min}: ${message}`);
  assert.match(message, new RegExp(`(^|[^\\d.])${max}([^\\d.]|$)`), `message should name the maximum ${max}: ${message}`);
}

for (const { name, key, min, max, def } of NUMERIC) {
  for (const value of ['abc', '1.5', 'Infinity', String(min - 1), String(max + 1)]) {
    test(`AC-8: ${name}=${value} throws an Error naming the variable, the value and the range ${min}-${max}`, () => {
      const message = assertConfigError({ ...MINIMAL, [name]: value }, [name, value]);
      assertNamesRange(message, min, max);
    });
  }

  test(`AC-8: ${name} accepts the bounds ${min} and ${max}`, () => {
    assert.equal(numberOf(load({ ...MINIMAL, [name]: String(min) }), key), min);
    assert.equal(numberOf(load({ ...MINIMAL, [name]: String(max) }), key), max);
  });

  test(`AC-8: ${name} unset or empty means the default ${def}`, () => {
    assert.equal(numberOf(load(MINIMAL), key), def);
    assert.equal(numberOf(load({ ...MINIMAL, [name]: '' }), key), def);
  });
}

test('AC-8: valid POLL_INTERVAL=15 and PORT=9000 are used as numbers', () => {
  const cfg = load({ ...MINIMAL, POLL_INTERVAL: '15', PORT: '9000' });
  assert.equal(cfg.pollInterval, 15);
  assert.equal(cfg.port, 9000);
});

test('AC-8: POLL_INTERVAL=1 is an error, not clamped', () => {
  const message = assertConfigError({ ...MINIMAL, POLL_INTERVAL: '1' }, ['POLL_INTERVAL']);
  assertNamesRange(message, 3, 300);
});

// ---------------------------------------------------------------- AC-9

test('AC-9: several invalid values are all listed in one Error, one per line', () => {
  const message = errorOf({
    DNS1_URL: 'http://192.168.1.2',
    DNS2_URL: 'not-a-url',
    HISTORY_RAW_DAYS: 'abc',
    PORT: '0',
    LOG_LEVEL: 'verbose',
    ORIGIN: 'foo',
  });
  const lines = message.split('\n');
  const names = ['DNS2_URL', 'HISTORY_RAW_DAYS', 'PORT', 'LOG_LEVEL', 'ORIGIN'];
  const indexes = names.map((name) => {
    const i = lines.findIndex((line) => line.includes(name));
    assert.ok(i >= 0, `message should list ${name}: ${message}`);
    return i;
  });
  assert.equal(new Set(indexes).size, names.length, `each problem should be on its own line: ${message}`);
});

// ---------------------------------------------------------------- AC-10

test('AC-10: DNS1_PASSWORD_FILE is read and its trailing newline trimmed', () => {
  const cfg = load({ ...MINIMAL, DNS1_USERNAME: 'admin', DNS1_PASSWORD_FILE: tempFile('secret\n') });
  assert.equal(cfg.servers[0].password, 'secret');
  assert.equal(cfg.servers[0].username, 'admin');
});

test('AC-10: <VAR>_FILE works for every kind of variable', () => {
  const cfg = load({
    DNS1_URL_FILE: tempFile('https://adguard.example.com/\n'),
    DNS1_USERNAME_FILE: tempFile('file-user\n'),
    DNS1_PASSWORD: 'pw-inline-Tt5',
    SYNC_URL: 'https://adguard-sync.example.com',
    SYNC_USERNAME: 'syncer',
    SYNC_PASSWORD_FILE: tempFile('sync-secret \r\n'),
    AUTH_USERNAME: 'dash',
    AUTH_PASSWORD_FILE: tempFile('dash-secret\n\n'),
    POLL_INTERVAL_FILE: tempFile('42\n'),
    LOG_LEVEL_FILE: tempFile('debug\n'),
  });
  assert.equal(cfg.servers[0].url, 'https://adguard.example.com');
  assert.equal(cfg.servers[0].username, 'file-user');
  assert.equal(cfg.servers[0].password, 'pw-inline-Tt5');
  assert.equal(cfg.sync?.password, 'sync-secret');
  assert.deepEqual(cfg.auth, { username: 'dash', password: 'dash-secret' });
  assert.equal(cfg.pollInterval, 42);
  assert.equal(cfg.logLevel, 'debug');
});

// ---------------------------------------------------------------- AC-11

test('AC-11: both DNS1_PASSWORD and DNS1_PASSWORD_FILE set throws an Error naming the variable', () => {
  const path = tempFile('file-secret-Hh2\n');
  assertConfigError(
    { ...MINIMAL, DNS1_USERNAME: 'admin', DNS1_PASSWORD: 'inline-secret-Gg1', DNS1_PASSWORD_FILE: path },
    ['DNS1_PASSWORD'],
    ['inline-secret-Gg1', 'file-secret-Hh2'],
  );
});

test('AC-11: both POLL_INTERVAL and POLL_INTERVAL_FILE set throws an Error naming the variable', () => {
  assertConfigError({ ...MINIMAL, POLL_INTERVAL: '15', POLL_INTERVAL_FILE: tempFile('20\n') }, ['POLL_INTERVAL']);
});

test('AC-11: an unreadable <VAR>_FILE throws an Error naming the variable and the path', () => {
  const missing = join(TMP, 'does-not-exist', 'password.txt');
  assertConfigError({ ...MINIMAL, DNS1_USERNAME: 'admin', DNS1_PASSWORD_FILE: missing }, ['DNS1_PASSWORD', missing]);
});

// ---------------------------------------------------------------- AC-12

test('AC-12: error messages never contain *_PASSWORD values or *_FILE contents', () => {
  const dnsPw = 'pw-dns1-Leak1';
  const syncPw = 'pw-sync-Leak2';
  const authFileContent = 'pw-auth-Leak3';
  const message = assertConfigError(
    {
      DNS1_URL: 'http://192.168.1.2',
      DNS1_USERNAME: 'admin',
      DNS1_PASSWORD: dnsPw,
      DNS2_URL: 'http://192.168.1.3',
      DNS2_PASSWORD: 'pw-dns2-Leak4',
      SYNC_URL: 'https://adguard-sync.example.com',
      SYNC_USERNAME: 'syncer',
      SYNC_PASSWORD: syncPw,
      AUTH_PASSWORD: 'pw-auth-inline-Leak5',
      AUTH_PASSWORD_FILE: tempFile(`${authFileContent}\n`),
      POLL_INTERVAL: 'abc',
    },
    ['DNS2_USERNAME', 'AUTH_PASSWORD', 'POLL_INTERVAL'],
  );
  for (const secret of [dnsPw, 'pw-dns2-Leak4', syncPw, 'pw-auth-inline-Leak5', authFileContent]) {
    assert.ok(!message.includes(secret), `message must not contain "${secret}": ${message}`);
  }
});

// ---------------------------------------------------------------- AC-13

test('AC-13: AUTH_*, LOG_LEVEL and DATA_DIR are taken from env', () => {
  const cfg = load({
    ...MINIMAL,
    AUTH_USERNAME: 'dash',
    AUTH_PASSWORD: 'pw-auth-Mm4',
    LOG_LEVEL: 'info',
    DATA_DIR: '/srv/dns-dashboard-data',
  });
  assert.deepEqual(cfg.auth, { username: 'dash', password: 'pw-auth-Mm4' });
  assert.equal(cfg.logLevel, 'info');
  assert.equal(cfg.dataDir, '/srv/dns-dashboard-data');
});

test('AC-13: defaults are auth undefined, logLevel warn, dataDir ./.data', () => {
  const cfg = load(MINIMAL);
  assert.equal(cfg.auth, undefined);
  assert.equal(cfg.logLevel, 'warn');
  assert.equal(cfg.dataDir, './.data');
});

test('AC-13: every allowed LOG_LEVEL is accepted', () => {
  for (const level of ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']) {
    assert.equal(load({ ...MINIMAL, LOG_LEVEL: level }).logLevel, level);
  }
});

test('AC-13: LOG_LEVEL outside the allowed set throws an Error naming LOG_LEVEL', () => {
  assertConfigError({ ...MINIMAL, LOG_LEVEL: 'verbose' }, ['LOG_LEVEL']);
  assertConfigError({ ...MINIMAL, LOG_LEVEL: 'warning' }, ['LOG_LEVEL']);
});

// ---------------------------------------------------------------- #46 AC-10 (SESSION_DAYS)

const sessionDaysOf = (env: Env) => numberOf(load(env), 'sessionDays');

test('AC-10: SESSION_DAYS unset or empty means the default 30', () => {
  assert.equal(sessionDaysOf(MINIMAL), 30);
  assert.equal(sessionDaysOf({ ...MINIMAL, SESSION_DAYS: '' }), 30);
});

test('AC-10: SESSION_DAYS accepts 1, 365 and values in between as AppConfig.sessionDays', () => {
  for (const value of [1, 7, 90, 365]) {
    assert.equal(sessionDaysOf({ ...MINIMAL, SESSION_DAYS: String(value) }), value);
  }
});

test('AC-10: SESSION_DAYS_FILE is read like the other numeric options', () => {
  assert.equal(sessionDaysOf({ ...MINIMAL, SESSION_DAYS_FILE: tempFile('14\n') }), 14);
});

for (const value of ['abc', '1.5', 'Infinity', '0', '-3', '366']) {
  test(`AC-10: SESSION_DAYS=${value} is a startup error naming SESSION_DAYS, the value and the range 1-365`, () => {
    const message = assertConfigError({ ...MINIMAL, SESSION_DAYS: value }, ['SESSION_DAYS', value]);
    assertNamesRange(message, 1, 365);
  });
}

// ---------------------------------------------------------------- #47 AC-1 (update webhook and release channel)
// Interface: ServerConfig.updateUrl?: string, ServerConfig.updateToken?: string (keys absent when unset, so the
// deepEqual in the first AC-1 test above stays valid), AppConfig.updateCheckUrl: string.

const UPDATE_HOOK = 'http://watchtower:8080/v1/update';
const UPDATE_TOKEN = 'tok-update-Vb83qZ';
const DEFAULT_UPDATE_CHECK_URL = 'https://static.adtidy.org/adguardhome/release/version.json';
const TWO_SERVERS: Env = { DNS1_URL: 'http://192.168.1.2', DNS2_URL: 'http://192.168.1.3' };

test('AC-1: DNS2_UPDATE_URL and DNS2_UPDATE_TOKEN set updateUrl and updateToken of that server only', () => {
  const cfg = load({ ...TWO_SERVERS, DNS2_UPDATE_URL: UPDATE_HOOK, DNS2_UPDATE_TOKEN: UPDATE_TOKEN });
  assert.equal(cfg.servers[1].updateUrl, UPDATE_HOOK);
  assert.equal(cfg.servers[1].updateToken, UPDATE_TOKEN);
  assert.equal(cfg.servers[0].updateUrl, undefined);
  assert.equal(cfg.servers[0].updateToken, undefined);
});

test('AC-1: DNS1_UPDATE_URL works without a token', () => {
  const cfg = load({ ...TWO_SERVERS, DNS1_UPDATE_URL: 'https://hooks.example.com/adguard/update' });
  assert.equal(cfg.servers[0].updateUrl, 'https://hooks.example.com/adguard/update');
  assert.equal(cfg.servers[0].updateToken, undefined);
  assert.equal(cfg.servers[1].updateUrl, undefined);
});

test('AC-1: DNS{n}_UPDATE_URL_FILE and DNS{n}_UPDATE_TOKEN_FILE are read and trimmed', () => {
  const cfg = load({
    ...TWO_SERVERS,
    DNS2_UPDATE_URL_FILE: tempFile('http://watchtower.example.com:8080/v1/update\n'),
    DNS2_UPDATE_TOKEN_FILE: tempFile('tok-from-file-Jx7\n'),
  });
  assert.equal(cfg.servers[1].updateUrl, 'http://watchtower.example.com:8080/v1/update');
  assert.equal(cfg.servers[1].updateToken, 'tok-from-file-Jx7');
});

for (const value of ['not-a-url', 'ftp://192.0.2.9/v1/update', 'file:///etc/passwd']) {
  test(`AC-1: DNS2_UPDATE_URL=${value} is a startup error naming DNS2_UPDATE_URL and not containing the token`, () => {
    // Control: the same env with a valid URL loads.
    assert.equal(load({ ...TWO_SERVERS, DNS2_UPDATE_URL: UPDATE_HOOK, DNS2_UPDATE_TOKEN: UPDATE_TOKEN }).servers.length, 2);
    assertConfigError({ ...TWO_SERVERS, DNS2_UPDATE_URL: value, DNS2_UPDATE_TOKEN: UPDATE_TOKEN }, ['DNS2_UPDATE_URL'], [UPDATE_TOKEN]);
  });
}

test('AC-1: DNS1_UPDATE_TOKEN without DNS1_UPDATE_URL is a startup error naming the variable, never the token', () => {
  // Control: with the URL the token is accepted.
  assert.equal(load({ ...MINIMAL, DNS1_UPDATE_URL: UPDATE_HOOK, DNS1_UPDATE_TOKEN: UPDATE_TOKEN }).servers[0].updateToken, UPDATE_TOKEN);
  assertConfigError({ ...MINIMAL, DNS1_UPDATE_TOKEN: UPDATE_TOKEN }, ['DNS1_UPDATE_TOKEN'], [UPDATE_TOKEN]);
  assertConfigError({ ...MINIMAL, DNS1_UPDATE_TOKEN_FILE: tempFile('tok-file-Pp41\n') }, ['DNS1_UPDATE_TOKEN'], ['tok-file-Pp41']);
});

test('AC-1: DNS2_UPDATE_TOKEN without DNS2_UPDATE_URL is an error for that server (DNS1 has a URL)', () => {
  assertConfigError(
    { ...TWO_SERVERS, DNS1_UPDATE_URL: UPDATE_HOOK, DNS2_UPDATE_TOKEN: 'tok-second-Ty6' },
    ['DNS2_UPDATE_TOKEN'],
    ['tok-second-Ty6'],
  );
});

test('AC-1: UPDATE_CHECK_URL unset or empty means the AdGuard release channel', () => {
  assert.equal(load(MINIMAL).updateCheckUrl, DEFAULT_UPDATE_CHECK_URL);
  assert.equal(load({ ...MINIMAL, UPDATE_CHECK_URL: '' }).updateCheckUrl, DEFAULT_UPDATE_CHECK_URL);
});

test('AC-1: UPDATE_CHECK_URL (and UPDATE_CHECK_URL_FILE) override the release channel URL', () => {
  assert.equal(
    load({ ...MINIMAL, UPDATE_CHECK_URL: 'http://localhost:8091/release/version.json' }).updateCheckUrl,
    'http://localhost:8091/release/version.json',
  );
  assert.equal(
    load({ ...MINIMAL, UPDATE_CHECK_URL_FILE: tempFile('https://mirror.example.com/adguard/version.json\n') }).updateCheckUrl,
    'https://mirror.example.com/adguard/version.json',
  );
});

for (const value of ['not-a-url', 'ftp://static.example.com/version.json']) {
  test(`AC-1: UPDATE_CHECK_URL=${value} is a startup error naming UPDATE_CHECK_URL`, () => {
    assertConfigError({ ...MINIMAL, UPDATE_CHECK_URL: value }, ['UPDATE_CHECK_URL']);
  });
}

// ---------------------------------------------------------------- #50 AC-1 (Docker update method)
// Interface: ServerConfig.updateContainer?: string (key absent when unset, so the deepEqual in the first AC-1 test above
// stays valid), AppConfig.dockerHost: string (always set; default unix:///var/run/docker.sock, returned unchanged).
// Valid DOCKER_HOST values: `unix://<absolute path>` and `tcp://<host>:<port>` (port 1-65535); anything else is a
// startup error naming DOCKER_HOST. DNS{n}_UPDATE_CONTAINER together with DNS{n}_UPDATE_URL is a startup error naming
// both variables.

const DEFAULT_DOCKER_HOST = 'unix:///var/run/docker.sock';

test('AC-1: DNS2_UPDATE_CONTAINER sets updateContainer of that server only; the key is absent when unset', () => {
  const cfg = load({ ...TWO_SERVERS, DNS2_UPDATE_CONTAINER: 'adguardhome' });
  assert.equal(cfg.servers[1].updateContainer, 'adguardhome');
  assert.equal('updateContainer' in cfg.servers[0], false, 'dns1 must not have an updateContainer key');

  const other = load({ ...TWO_SERVERS, DNS1_UPDATE_CONTAINER: 'agh-primary' });
  assert.equal(other.servers[0].updateContainer, 'agh-primary');
  assert.equal('updateContainer' in other.servers[1], false, 'dns2 must not have an updateContainer key');

  const none = load(TWO_SERVERS);
  for (const s of none.servers) assert.equal('updateContainer' in s, false, `${s.id} must not have an updateContainer key`);
});

test('AC-1: DNS1_UPDATE_CONTAINER_FILE is read and trimmed like every other variable', () => {
  const cfg = load({ ...MINIMAL, DNS1_UPDATE_CONTAINER_FILE: tempFile('adguard-home\n') });
  assert.equal(cfg.servers[0].updateContainer, 'adguard-home');
});

test('AC-1: DOCKER_HOST unset or empty means unix:///var/run/docker.sock', () => {
  assert.equal(load(MINIMAL).dockerHost, DEFAULT_DOCKER_HOST);
  assert.equal(load({ ...MINIMAL, DOCKER_HOST: '' }).dockerHost, DEFAULT_DOCKER_HOST);
  assert.equal(load({ ...MINIMAL, DNS1_UPDATE_CONTAINER: 'adguardhome' }).dockerHost, DEFAULT_DOCKER_HOST);
});

for (const value of ['unix:///run/docker.sock', 'unix:///var/run/docker.sock', 'tcp://docker-socket-proxy:2375', 'tcp://192.168.1.10:2375']) {
  test(`AC-1: DOCKER_HOST=${value} is accepted as AppConfig.dockerHost`, () => {
    assert.equal(load({ ...MINIMAL, DNS1_UPDATE_CONTAINER: 'adguardhome', DOCKER_HOST: value }).dockerHost, value);
  });
}

for (const value of [
  'unix://',
  'unix://var/run/docker.sock',
  '/var/run/docker.sock',
  'http://localhost:2375',
  'https://docker.example.com:2376',
  'tcp://socket-proxy',
  'tcp://:2375',
  'tcp://socket-proxy:http',
  'ssh://admin@docker-host',
  'npipe:////./pipe/docker_engine',
]) {
  test(`AC-1: DOCKER_HOST=${value} is a startup error naming DOCKER_HOST`, () => {
    assertConfigError({ ...MINIMAL, DNS1_UPDATE_CONTAINER: 'adguardhome', DOCKER_HOST: value }, ['DOCKER_HOST']);
  });
}

test('AC-1: DNS1_UPDATE_CONTAINER together with DNS1_UPDATE_URL is a startup error naming both variables', () => {
  // Control: each one alone loads.
  assert.equal(load({ ...MINIMAL, DNS1_UPDATE_CONTAINER: 'adguardhome' }).servers[0].updateContainer, 'adguardhome');
  assert.equal(load({ ...MINIMAL, DNS1_UPDATE_URL: UPDATE_HOOK }).servers[0].updateUrl, UPDATE_HOOK);
  assertConfigError(
    { ...MINIMAL, DNS1_UPDATE_CONTAINER: 'adguardhome', DNS1_UPDATE_URL: UPDATE_HOOK, DNS1_UPDATE_TOKEN: UPDATE_TOKEN },
    ['DNS1_UPDATE_CONTAINER', 'DNS1_UPDATE_URL'],
    [UPDATE_TOKEN],
  );
});

test('AC-1: the conflict is per server: DNS2 with both is an error, a container on dns1 and a URL on dns2 is fine', () => {
  const mixed = load({ ...TWO_SERVERS, DNS1_UPDATE_CONTAINER: 'adguardhome', DNS2_UPDATE_URL: UPDATE_HOOK });
  assert.equal(mixed.servers[0].updateContainer, 'adguardhome');
  assert.equal(mixed.servers[0].updateUrl, undefined);
  assert.equal(mixed.servers[1].updateUrl, UPDATE_HOOK);
  assert.equal('updateContainer' in mixed.servers[1], false);

  const message = assertConfigError(
    { ...TWO_SERVERS, DNS2_UPDATE_CONTAINER: 'adguardhome', DNS2_UPDATE_URL: UPDATE_HOOK },
    ['DNS2_UPDATE_CONTAINER', 'DNS2_UPDATE_URL'],
  );
  assert.ok(!message.includes('DNS1_UPDATE'), `the error belongs to dns2 only: ${message}`);
});

// ---------------------------------------------------------------- #56 AC-11 (OIDC)
// Interface: AppConfig.oidc?: { issuer, clientId, clientSecret, publicUrl, name, scopes, allowedGroups? } (absent when
// OIDC is not configured). allowInsecureRequests is never set from the environment. The issuer is used exactly as
// given (Authentik's issuer ends with a slash and the ID token's `iss` must match it); only PUBLIC_URL loses a
// trailing slash.

const OIDC_SECRET = 'oidc-cfg-secret-Hn52Qa';
const OIDC_ENV: Env = {
  OIDC_ISSUER: 'https://auth.home.darkstate.net/application/o/dns-dashboard/',
  OIDC_CLIENT_ID: 'dns-dashboard',
  OIDC_CLIENT_SECRET: OIDC_SECRET,
  PUBLIC_URL: 'https://dns.home.darkstate.net',
};

type OidcCfg = {
  issuer: string;
  clientId: string;
  clientSecret: string;
  publicUrl: string;
  name: string;
  scopes: string[];
  allowedGroups?: string[];
  allowInsecureRequests?: boolean;
};
const oidcOf = (env: Env) => (load(env) as unknown as { oidc?: OidcCfg }).oidc;

test('AC-11: all four required variables build oidc with name SSO, scopes openid profile email and no allowedGroups', () => {
  const oidc = oidcOf({ ...MINIMAL, ...OIDC_ENV });
  assert.ok(oidc, 'oidc must be set');
  assert.deepEqual(
    { issuer: oidc.issuer, clientId: oidc.clientId, clientSecret: oidc.clientSecret, publicUrl: oidc.publicUrl, name: oidc.name, scopes: oidc.scopes },
    {
      issuer: 'https://auth.home.darkstate.net/application/o/dns-dashboard/',
      clientId: 'dns-dashboard',
      clientSecret: OIDC_SECRET,
      publicUrl: 'https://dns.home.darkstate.net',
      name: 'SSO',
      scopes: ['openid', 'profile', 'email'],
    },
  );
  assert.equal('allowedGroups' in oidc, false, 'allowedGroups must be absent');
  assert.notEqual(oidc.allowInsecureRequests, true, 'allowInsecureRequests is never set from the environment');

  // Without the OIDC variables oidc is absent; PUBLIC_URL alone does not enable OIDC.
  assert.equal(oidcOf(MINIMAL), undefined);
  assert.equal(oidcOf({ ...MINIMAL, PUBLIC_URL: 'https://dns.home.darkstate.net' }), undefined);
});

test('AC-11: OIDC_NAME and OIDC_SCOPES are taken from env (scopes split on whitespace)', () => {
  const oidc = oidcOf({ ...MINIMAL, ...OIDC_ENV, OIDC_NAME: 'Authentik', OIDC_SCOPES: '  openid   email groups ' });
  assert.ok(oidc);
  assert.equal(oidc.name, 'Authentik');
  assert.deepEqual(oidc.scopes, ['openid', 'email', 'groups']);
});

test('AC-11: OIDC_ALLOWED_GROUPS=" admins, dns " gives ["admins","dns"]', () => {
  assert.deepEqual(oidcOf({ ...MINIMAL, ...OIDC_ENV, OIDC_ALLOWED_GROUPS: ' admins, dns ' })?.allowedGroups, ['admins', 'dns']);
  assert.deepEqual(oidcOf({ ...MINIMAL, ...OIDC_ENV, OIDC_ALLOWED_GROUPS: 'family' })?.allowedGroups, ['family']);
});

test('AC-11: OIDC_CLIENT_SECRET_FILE is read and trimmed', () => {
  const { OIDC_CLIENT_SECRET: _inline, ...rest } = OIDC_ENV;
  const oidc = oidcOf({ ...MINIMAL, ...rest, OIDC_CLIENT_SECRET_FILE: tempFile('oidc-secret-from-file-K1\n') });
  assert.equal(oidc?.clientSecret, 'oidc-secret-from-file-K1');
});

test('AC-11: a trailing slash on PUBLIC_URL is removed', () => {
  assert.equal(oidcOf({ ...MINIMAL, ...OIDC_ENV, PUBLIC_URL: 'https://dns.home.darkstate.net/' })?.publicUrl, 'https://dns.home.darkstate.net');
  assert.equal(oidcOf({ ...MINIMAL, ...OIDC_ENV, PUBLIC_URL: 'http://192.168.1.20:8099/' })?.publicUrl, 'http://192.168.1.20:8099');
});

test('AC-11: only OIDC_ISSUER set is a startup error naming OIDC_CLIENT_ID, OIDC_CLIENT_SECRET and PUBLIC_URL', () => {
  assertConfigError({ ...MINIMAL, OIDC_ISSUER: OIDC_ENV.OIDC_ISSUER }, ['OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET', 'PUBLIC_URL']);
});

test('AC-11: partial OIDC settings are startup errors naming the missing variables, never the secret', () => {
  const { OIDC_ISSUER: _i, ...noIssuer } = OIDC_ENV;
  assertConfigError({ ...MINIMAL, ...noIssuer }, ['OIDC_ISSUER'], [OIDC_SECRET]);
  const { PUBLIC_URL: _p, ...noPublicUrl } = OIDC_ENV;
  assertConfigError({ ...MINIMAL, ...noPublicUrl }, ['PUBLIC_URL'], [OIDC_SECRET]);
  assertConfigError({ ...MINIMAL, OIDC_CLIENT_SECRET: OIDC_SECRET }, ['OIDC_ISSUER', 'OIDC_CLIENT_ID', 'PUBLIC_URL'], [OIDC_SECRET]);
});

test('AC-11: OIDC_ISSUER with http:// is a startup error naming OIDC_ISSUER', () => {
  assertConfigError({ ...MINIMAL, ...OIDC_ENV, OIDC_ISSUER: 'http://auth.home.darkstate.net/application/o/dns-dashboard/' }, ['OIDC_ISSUER'], [OIDC_SECRET]);
  assertConfigError({ ...MINIMAL, ...OIDC_ENV, OIDC_ISSUER: 'not a url' }, ['OIDC_ISSUER'], [OIDC_SECRET]);
});

test('AC-11: PUBLIC_URL with ftp:// is a startup error naming PUBLIC_URL', () => {
  assertConfigError({ ...MINIMAL, ...OIDC_ENV, PUBLIC_URL: 'ftp://dns.home.darkstate.net' }, ['PUBLIC_URL'], [OIDC_SECRET]);
});

test('AC-11: OIDC_SCOPES without openid is a startup error naming OIDC_SCOPES', () => {
  assertConfigError({ ...MINIMAL, ...OIDC_ENV, OIDC_SCOPES: 'profile email' }, ['OIDC_SCOPES'], [OIDC_SECRET]);
});

test('AC-11: no error message contains the client secret value (inline or from a file)', () => {
  const fileSecret = 'oidc-file-secret-Leak7';
  const broken: Env = { OIDC_ISSUER: 'http://insecure.example/', OIDC_SCOPES: 'profile', PUBLIC_URL: 'ftp://x.example' };
  const inline = assertConfigError({ ...MINIMAL, ...OIDC_ENV, ...broken }, ['OIDC_ISSUER', 'OIDC_SCOPES', 'PUBLIC_URL'], [OIDC_SECRET]);
  assert.ok(!inline.includes(OIDC_SECRET));
  const { OIDC_CLIENT_SECRET: _s, ...rest } = OIDC_ENV;
  assertConfigError(
    { ...MINIMAL, ...rest, ...broken, OIDC_CLIENT_SECRET_FILE: tempFile(`${fileSecret}\n`) },
    ['OIDC_ISSUER', 'OIDC_SCOPES', 'PUBLIC_URL'],
    [fileSecret],
  );
  // The secret set without the other variables is named but not shown.
  assertConfigError({ ...MINIMAL, OIDC_CLIENT_SECRET: OIDC_SECRET, OIDC_CLIENT_ID: 'dns-dashboard' }, ['OIDC_ISSUER'], [OIDC_SECRET]);
});
