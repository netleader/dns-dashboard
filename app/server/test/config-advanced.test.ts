import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { type BuiltApp, buildApp } from '../src/app.ts';
import { DEFAULT_DOCKER_HOST, DEFAULT_UPDATE_CHECK_URL } from '../src/config.ts';
import { ConfigStore, type StoredConfig } from '../src/config-store.ts';
import { HOUR_MS, History } from '../src/db/history.ts';
import { normalizeItem } from '../src/querylog.ts';

// Ticket #62: advanced options (former POLL_INTERVAL, QUERYLOG_POLL_INTERVAL, HISTORY_RAW_DAYS, HISTORY_HOURLY_DAYS,
// DNS_PROBE_DOMAIN, DNS_PROBE_INTERVAL, UPDATE_CHECK_URL, DOCKER_HOST, LOG_LEVEL) configurable through the API.
// Public interface used here (builds on #59, see config-api.test.ts):
//   Stored config: the advanced options keep their AppConfig names and are all OPTIONAL in the store:
//     pollInterval (3..300, default 10), querylogPollInterval (2..300, 5), historyRawDays (1..90, 7),
//     historyHourlyDays (7..1825, 365), dnsProbeDomain (non-empty text, 'example.com'), dnsProbeInterval (10..3600, 60),
//     updateCheckUrl (http/https URL, DEFAULT_UPDATE_CHECK_URL), dockerHost (unix:///path | tcp://host:port,
//     DEFAULT_DOCKER_HOST), logLevel (fatal|error|warn|info|debug|trace|silent, 'warn').
//     An absent option means "default". A stored config with only servers + origin is valid.
//   buildApp(...).config() returns the effective AppConfig: absent options are filled with their defaults.
//   GET /api/config and the PATCH answer: an advanced option that is not stored is ABSENT from the body; the body
//     always has `defaults: { <each of the 9 options>: <default value> }`. With source 'environment' the values come
//     from loadConfig(env) as before (all present).
//   PATCH /api/config { <option>: null } removes the option from the stored config; the default applies live.
//     Invalid values -> 400 { errors: [{ path, message }] } with exactly the offending field path(s), nothing saved.
//   Live apply: poll interval on the running poller, log level on app.log immediately, retention at the next prune
//     (the prune runs when the rebuilt ingestor starts its first run).
//   POST /api/config/test { kind: 'docker', dockerHost } pings `GET /_ping` at that host (not the configured one)
//     -> 200 { ok: true } when it answers 2xx, otherwise 200 { ok: false, error: <non-empty text> }.
//     Nothing is saved or applied.

type Res = LightMyRequestResponse;
type Json = Record<string, any>;

const dirs: string[] = [];
const open: Array<() => Promise<void>> = [];
after(async () => {
  for (const c of open.splice(0)) await c().catch(() => undefined);
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  // Short prefix: a unix socket path must stay below ~104 characters on macOS.
  const d = mkdtempSync(join(tmpdir(), 'dd-adv-'));
  dirs.push(d);
  return d;
}

const ADVANCED = [
  'pollInterval',
  'querylogPollInterval',
  'historyRawDays',
  'historyHourlyDays',
  'dnsProbeDomain',
  'dnsProbeInterval',
  'updateCheckUrl',
  'dockerHost',
  'logLevel',
] as const;

const DEFAULTS = {
  pollInterval: 10,
  querylogPollInterval: 5,
  historyRawDays: 7,
  historyHourlyDays: 365,
  dnsProbeDomain: 'example.com',
  dnsProbeInterval: 60,
  updateCheckUrl: DEFAULT_UPDATE_CHECK_URL,
  dockerHost: DEFAULT_DOCKER_HOST,
  logLevel: 'warn',
};

/** A stored config that may leave out the advanced options (the type still requires them until #62 is done). */
const sparse = (cfg: Record<string, unknown>) => cfg as unknown as StoredConfig;

/** Only servers and origin: every advanced option is at its default. */
const MINIMAL = sparse({
  servers: [{ id: 'dns1', name: 'Alpha', url: 'http://192.0.2.11', color: '#199e70' }],
  origin: 'auto',
});

/** Every advanced option set to a non-default value. */
const FULL = sparse({
  servers: [{ id: 'dns1', name: 'Alpha', url: 'http://192.0.2.11', color: '#199e70' }],
  origin: 'auto',
  pollInterval: 20,
  querylogPollInterval: 15,
  historyRawDays: 14,
  historyHourlyDays: 400,
  dnsProbeDomain: 'probe.example.com',
  dnsProbeInterval: 120,
  updateCheckUrl: 'https://releases.example.com/version.json',
  dockerHost: 'tcp://192.0.2.40:2375',
  logLevel: 'error',
});

const clone = <T>(v: T): T => structuredClone(v);

function seed(dir: string, cfg: StoredConfig): void {
  const store = new ConfigStore(dir);
  store.save(clone(cfg));
  store.close();
}

function stored(dir: string): Json | undefined {
  const store = new ConfigStore(dir);
  try {
    return store.get() as Json | undefined;
  } finally {
    store.close();
  }
}

interface Started {
  app: FastifyInstance;
  built: BuiltApp;
  dir: string;
  close: () => Promise<void>;
}

async function start(opts: { cfg?: StoredConfig; env?: Record<string, string>; dir?: string; run?: boolean } = {}): Promise<Started> {
  const dir = opts.dir ?? tempDir();
  if (opts.cfg) seed(dir, opts.cfg);
  const env = { DATA_DIR: dir, ...opts.env } as NodeJS.ProcessEnv;
  const built = await buildApp({ env, dataDir: dir, start: opts.run ?? false, version: '0.0.0-test' });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await built.close();
  };
  open.unshift(close);
  return { app: built.app, built, dir, close };
}

function jsonOf(res: Res): Json {
  assert.match(
    String(res.headers['content-type'] ?? ''),
    /^application\/json/,
    `expected JSON, got ${res.statusCode} ${String(res.headers['content-type'])}: ${res.body.slice(0, 300)}`,
  );
  return res.json() as Json;
}

async function getConfig(app: FastifyInstance): Promise<Json> {
  const res = await app.inject({ method: 'GET', url: '/api/config' });
  assert.equal(res.statusCode, 200, res.body);
  return jsonOf(res);
}

async function patchConfig(app: FastifyInstance, body: unknown): Promise<Res> {
  return app.inject({ method: 'PATCH', url: '/api/config', payload: body as object });
}

async function patchOk(app: FastifyInstance, body: unknown): Promise<Json> {
  const res = await patchConfig(app, body);
  assert.equal(res.statusCode, 200, res.body);
  const json = jsonOf(res);
  assert.equal(json.source, 'store');
  return json;
}

async function testDocker(app: FastifyInstance, dockerHost: string): Promise<Json> {
  const res = await app.inject({ method: 'POST', url: '/api/config/test', payload: { kind: 'docker', dockerHost } });
  assert.equal(res.statusCode, 200, res.body);
  return jsonOf(res);
}

async function listen(srv: Server, target: number | string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    srv.once('error', reject);
    if (typeof target === 'string') srv.listen(target, () => resolve());
    else srv.listen(target, '127.0.0.1', () => resolve());
  });
  open.push(() => new Promise<void>((resolve) => srv.close(() => resolve())));
}

/** A loopback port on which nothing listens. */
async function closedPort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', () => resolve()));
  const { port } = s.address() as AddressInfo;
  await new Promise<void>((resolve) => s.close(() => resolve()));
  return port;
}

// ---------------------------------------------------------------- fakes

function sendJson(res: ServerResponse, body: unknown, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
}

interface FakeAdGuard {
  url: string;
  port: number;
  /** Times (Date.now()) of every GET /control/status. */
  statusTimes: number[];
}

/** A minimal AdGuard Home on loopback (status, stats, empty query log) plus a release channel at /release.json. */
async function fakeAdGuard(): Promise<FakeAdGuard> {
  const statusTimes: number[] = [];
  const srv = createServer((req: IncomingMessage, res: ServerResponse) => {
    const path = (req.url ?? '').split('?')[0];
    if (path === '/control/status') {
      statusTimes.push(Date.now());
      return sendJson(res, { dns_addresses: ['127.0.0.1'], dns_port: 53, http_port: 80, protection_enabled: true, running: true, version: 'v0.107.60' });
    }
    if (path === '/control/stats') {
      return sendJson(res, {
        time_units: 'hours',
        num_dns_queries: 0,
        num_blocked_filtering: 0,
        num_replaced_safebrowsing: 0,
        num_replaced_safesearch: 0,
        num_replaced_parental: 0,
        avg_processing_time: 0,
        top_queried_domains: [],
        top_clients: [],
        top_blocked_domains: [],
        dns_queries: [],
        blocked_filtering: [],
        replaced_safebrowsing: [],
        replaced_parental: [],
      });
    }
    if (path === '/control/querylog') return sendJson(res, { data: [], oldest: '' });
    if (path === '/control/version.json') return sendJson(res, { disabled: true });
    if (path === '/release.json') return sendJson(res, { version: 'v0.107.60' });
    res.writeHead(404).end();
  });
  await listen(srv, 0);
  const { port } = srv.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, port, statusTimes };
}

interface FakeDocker {
  pings: number;
}

/** A Docker Engine API stand-in that answers GET /_ping with `status` ("OK" for 200). */
function fakeDocker(status = 200): { srv: Server; state: FakeDocker } {
  const state: FakeDocker = { pings: 0 };
  const srv = createServer((req, res) => {
    const path = (req.url ?? '').split('?')[0].replace(/^\/v[\d.]+/, '');
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (path === '/_ping') {
        state.pings++;
        res.writeHead(status, { 'Content-Type': 'text/plain' }).end(status === 200 ? 'OK' : 'not docker');
        return;
      }
      if (path === '/version' && status === 200) return sendJson(res, { Version: '27.0.0', ApiVersion: '1.46' });
    }
    sendJson(res, { message: 'page not found' }, 404);
  });
  return { srv, state };
}

/** A stored config that is safe to run with timers on: everything points at the local fake, nothing at the internet. */
function runnable(fake: FakeAdGuard, extra: Record<string, unknown>): StoredConfig {
  return sparse({
    servers: [{ id: 'dns1', name: 'Alpha', url: fake.url, color: '#199e70', dnsAddress: `127.0.0.1:${fake.port}` }],
    origin: 'dns1',
    querylogPollInterval: 300,
    dnsProbeInterval: 3600,
    updateCheckUrl: `${fake.url}/release.json`,
    ...extra,
  });
}

async function waitUntil(cond: () => boolean, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await delay(50);
  }
}

// ---------------------------------------------------------------- AC-1 (server side of "current value or default")

test('AC-1: GET /api/config omits unset advanced options and reports every default', async () => {
  const s = await start({ cfg: sparse({ ...clone(MINIMAL), pollInterval: 20, logLevel: 'debug' }) });
  const cfg = await getConfig(s.app);
  assert.equal(cfg.source, 'store');
  assert.deepEqual(cfg.defaults, DEFAULTS);
  assert.equal(cfg.pollInterval, 20);
  assert.equal(cfg.logLevel, 'debug');
  for (const key of ADVANCED.filter((k) => k !== 'pollInterval' && k !== 'logLevel')) {
    assert.ok(!(key in cfg), `unset option "${key}" must be absent from GET /api/config: ${JSON.stringify(cfg)}`);
  }
  // The running app uses the defaults for the unset options.
  const effective = s.built.config();
  assert.equal(effective.pollInterval, 20);
  assert.equal(effective.logLevel, 'debug');
  assert.equal(effective.querylogPollInterval, 5);
  assert.equal(effective.historyRawDays, 7);
  assert.equal(effective.historyHourlyDays, 365);
  assert.equal(effective.dnsProbeDomain, 'example.com');
  assert.equal(effective.dnsProbeInterval, 60);
  assert.equal(effective.updateCheckUrl, DEFAULT_UPDATE_CHECK_URL);
  assert.equal(effective.dockerHost, DEFAULT_DOCKER_HOST);
});

test('AC-1: with an empty store the environment values are shown and the defaults are reported as well', async () => {
  const s = await start({ env: { DNS1_URL: 'http://192.0.2.21', POLL_INTERVAL: '25', LOG_LEVEL: 'info' } });
  const cfg = await getConfig(s.app);
  assert.equal(cfg.source, 'environment');
  assert.equal(cfg.pollInterval, 25);
  assert.equal(cfg.logLevel, 'info');
  assert.equal(cfg.historyRawDays, 7);
  assert.deepEqual(cfg.defaults, DEFAULTS);
});

// ---------------------------------------------------------------- AC-2

async function assertRejected(s: Started, body: Json, path: string) {
  const before = stored(s.dir);
  const res = await patchConfig(s.app, body);
  assert.equal(res.statusCode, 400, `${JSON.stringify(body)} -> ${res.body}`);
  const json = jsonOf(res);
  assert.deepEqual(Object.keys(json), ['errors']);
  assert.deepEqual(
    json.errors.map((e: Json) => e.path),
    [path],
    `${JSON.stringify(body)} must be rejected at exactly "${path}": ${res.body}`,
  );
  assert.equal(typeof json.errors[0].message, 'string');
  assert.ok(json.errors[0].message.trim() !== '', res.body);
  assert.deepEqual(stored(s.dir), before, 'the stored config must stay unchanged');
}

test('AC-2: out-of-range advanced values answer 400 with exactly their field path', async () => {
  const s = await start({ cfg: MINIMAL });
  await assertRejected(s, { pollInterval: 2 }, 'pollInterval');
  await assertRejected(s, { pollInterval: 301 }, 'pollInterval');
  await assertRejected(s, { pollInterval: 7.5 }, 'pollInterval');
  await assertRejected(s, { querylogPollInterval: 1 }, 'querylogPollInterval');
  await assertRejected(s, { historyRawDays: 0 }, 'historyRawDays');
  await assertRejected(s, { historyRawDays: 91 }, 'historyRawDays');
  await assertRejected(s, { historyHourlyDays: 6 }, 'historyHourlyDays');
  await assertRejected(s, { historyHourlyDays: 1826 }, 'historyHourlyDays');
  await assertRejected(s, { dnsProbeInterval: 9 }, 'dnsProbeInterval');
  await assertRejected(s, { dnsProbeInterval: 3601 }, 'dnsProbeInterval');
  await assertRejected(s, { dnsProbeDomain: '' }, 'dnsProbeDomain');
  await assertRejected(s, { updateCheckUrl: 'ftp://releases.example.com/version.json' }, 'updateCheckUrl');
  await assertRejected(s, { dockerHost: 'docker.example.com:2375' }, 'dockerHost');
  await assertRejected(s, { dockerHost: 'tcp://192.0.2.40:70000' }, 'dockerHost');
  await assertRejected(s, { logLevel: 'verbose' }, 'logLevel');

  // Nothing was applied either.
  assert.equal(s.built.config().pollInterval, 10);
  assert.equal(s.built.config().logLevel, 'warn');
  assert.ok(!('pollInterval' in (await getConfig(s.app))));
});

test('AC-2: values at the range limits are accepted and stored', async () => {
  const s = await start({ cfg: MINIMAL });
  const low = { pollInterval: 3, querylogPollInterval: 2, historyRawDays: 1, historyHourlyDays: 7, dnsProbeInterval: 10 };
  const res = await patchOk(s.app, { ...low, dockerHost: 'unix:///run/docker.sock', logLevel: 'trace' });
  for (const [k, v] of Object.entries(low)) assert.equal(res[k], v);
  assert.equal(res.dockerHost, 'unix:///run/docker.sock');
  const high = { pollInterval: 300, querylogPollInterval: 300, historyRawDays: 90, historyHourlyDays: 1825, dnsProbeInterval: 3600 };
  await patchOk(s.app, { ...high, dockerHost: 'tcp://192.0.2.40:2375', updateCheckUrl: 'https://releases.example.com/v.json' });
  const after1 = stored(s.dir)!;
  for (const [k, v] of Object.entries(high)) assert.equal(after1[k], v);
  assert.equal(after1.dockerHost, 'tcp://192.0.2.40:2375');
  assert.equal(after1.logLevel, 'trace');
  // Options that were never set stay absent from the store.
  assert.ok(!('dnsProbeDomain' in after1), JSON.stringify(after1));
});

// ---------------------------------------------------------------- AC-3

test('AC-3: a changed poll interval is used by the running poller without a restart', async () => {
  const fake = await fakeAdGuard();
  const s = await start({ cfg: runnable(fake, {}), run: true });
  assert.equal(s.built.config().pollInterval, 10, 'the unset poll interval runs with its default');

  await waitUntil(() => fake.statusTimes.length >= 1, 5000, 'the first poll');
  const patchedAt = Date.now();
  await patchOk(s.app, { pollInterval: 3 });
  assert.equal(s.built.config().pollInterval, 3);

  // With 3 s the next poll follows ~3 s after the first one after the change; with the old 10 s it would not.
  const polls = () => fake.statusTimes.filter((t) => t >= patchedAt);
  await waitUntil(() => polls().length >= 2, 6000, 'two polls after the change');
  const [first, second] = polls();
  const gap = second - first;
  assert.ok(gap >= 2500 && gap <= 4500, `expected ~3 s between polls, got ${gap} ms`);
  assert.equal(stored(s.dir)!.pollInterval, 3);
});

// ---------------------------------------------------------------- AC-4

test('AC-4: changing the log level to debug sets the Fastify logger level immediately', async () => {
  const s = await start({ cfg: MINIMAL });
  assert.equal(s.app.log.level, 'warn', 'the unset log level runs with its default');

  await patchOk(s.app, { logLevel: 'debug' });
  assert.equal(s.app.log.level, 'debug');
  assert.equal(s.built.config().logLevel, 'debug');
  assert.equal(stored(s.dir)!.logLevel, 'debug');

  await patchOk(s.app, { logLevel: 'error' });
  assert.equal(s.app.log.level, 'error');
});

// ---------------------------------------------------------------- AC-5

test('AC-5: null removes a stored advanced option and its default applies live', async () => {
  const s = await start({ cfg: FULL });
  assert.equal(s.app.log.level, 'error');

  const res = await patchOk(s.app, { pollInterval: null, logLevel: null });
  assert.ok(!('pollInterval' in res) && !('logLevel' in res), JSON.stringify(res));
  assert.deepEqual(res.defaults, DEFAULTS);
  assert.equal(res.historyRawDays, 14, 'other options are kept');

  const after1 = stored(s.dir)!;
  assert.ok(!('pollInterval' in after1), `pollInterval must be removed from the store: ${JSON.stringify(after1)}`);
  assert.ok(!('logLevel' in after1), `logLevel must be removed from the store: ${JSON.stringify(after1)}`);
  assert.equal(after1.historyRawDays, 14);

  const cfg = await getConfig(s.app);
  assert.ok(!('pollInterval' in cfg) && !('logLevel' in cfg));
  assert.equal(cfg.defaults.pollInterval, 10);
  assert.equal(s.built.config().pollInterval, 10);
  assert.equal(s.built.config().logLevel, 'warn');
  assert.equal(s.app.log.level, 'warn');
});

test('AC-5: every advanced option can be reset; after a restart the defaults still apply', async () => {
  const s = await start({ cfg: FULL });
  const reset = Object.fromEntries(ADVANCED.map((k) => [k, null]));
  const res = await patchOk(s.app, reset);
  for (const k of ADVANCED) assert.ok(!(k in res), `"${k}" must be absent after the reset: ${JSON.stringify(res)}`);
  const after1 = stored(s.dir)!;
  for (const k of ADVANCED) assert.ok(!(k in after1), `"${k}" must be removed from the store: ${JSON.stringify(after1)}`);
  assert.deepEqual(after1.servers, (FULL as unknown as Json).servers);
  await s.close();

  const again = await start({ dir: s.dir });
  const effective = again.built.config();
  for (const [k, v] of Object.entries(DEFAULTS)) assert.deepEqual((effective as unknown as Json)[k], v, k);
  assert.equal(again.app.log.level, 'warn');
  assert.equal((await getConfig(again.app)).source, 'store');
});

// ---------------------------------------------------------------- AC-6

test('AC-6: the Docker test answers { ok: true } for a reachable Docker API over TCP', async () => {
  const { srv, state } = fakeDocker();
  await listen(srv, 0);
  const { port } = srv.address() as AddressInfo;
  const s = await start({ cfg: MINIMAL });

  assert.deepEqual(await testDocker(s.app, `tcp://127.0.0.1:${port}`), { ok: true });
  assert.ok(state.pings >= 1, 'the Docker API must really be pinged');
  // A test neither saves nor applies anything.
  assert.ok(!('dockerHost' in stored(s.dir)!));
  assert.equal(s.built.config().dockerHost, DEFAULT_DOCKER_HOST);
});

test('AC-6: the Docker test answers { ok: true } for a reachable Docker API on a unix socket', async () => {
  const { srv, state } = fakeDocker();
  const socket = join(tempDir(), 'docker.sock');
  await listen(srv, socket);
  // The configured host is unreachable: the test must use the host from the request.
  const s = await start({ cfg: sparse({ ...clone(MINIMAL), dockerHost: `tcp://127.0.0.1:${await closedPort()}` }) });

  assert.deepEqual(await testDocker(s.app, `unix://${socket}`), { ok: true });
  assert.ok(state.pings >= 1, 'the Docker API must really be pinged');
});

test('AC-6: the Docker test answers { ok: false, error } when the Docker API is unreachable or not healthy', async () => {
  const { srv: reachable } = fakeDocker();
  await listen(reachable, 0);
  const { port: goodPort } = reachable.address() as AddressInfo;
  const s = await start({ cfg: sparse({ ...clone(MINIMAL), dockerHost: `tcp://127.0.0.1:${goodPort}` }) });

  const assertFailed = (body: Json, what: string) => {
    assert.equal(body.ok, false, `${what}: ${JSON.stringify(body)}`);
    assert.equal(typeof body.error, 'string', `${what}: ${JSON.stringify(body)}`);
    assert.ok(body.error.trim() !== '', `${what}: ${JSON.stringify(body)}`);
  };

  assertFailed(await testDocker(s.app, `tcp://127.0.0.1:${await closedPort()}`), 'refused TCP port');
  assertFailed(await testDocker(s.app, `unix://${join(tempDir(), 'missing.sock')}`), 'missing socket');

  const { srv: broken, state } = fakeDocker(500);
  await listen(broken, 0);
  const { port: brokenPort } = broken.address() as AddressInfo;
  assertFailed(await testDocker(s.app, `tcp://127.0.0.1:${brokenPort}`), '/_ping answers 500');
  assert.ok(state.pings >= 1);

  // Still nothing saved.
  assert.equal(stored(s.dir)!.dockerHost, `tcp://127.0.0.1:${goodPort}`);
});

// ---------------------------------------------------------------- AC-7

const DAY_MS = 24 * HOUR_MS;

/** Seeds raw queries and hourly counters at the given ages (in days) into the data dir's history databases. */
function seedHistory(dir: string, rawAges: number[], hourlyAges: number[], now: number) {
  const h = new History(dir, 90, 1825);
  try {
    h.insertQueries(
      rawAges.map((age, i) =>
        normalizeItem('dns1', {
          time: new Date(now - age * DAY_MS).toISOString(),
          client: '192.0.2.100',
          question: { name: `q${i}.example.com`, type: 'A' },
          reason: 'NotFilteredNotFound',
          status: 'NOERROR',
          elapsedMs: '1.0',
          cached: false,
          upstream: '192.0.2.53:53',
          rules: [],
        } as Parameters<typeof normalizeItem>[1]),
      ),
    );
    const stmt = h.db.prepare(
      'INSERT INTO hourly_stats (server, hour, queries, blocked, safebrowsing, parental) VALUES (?, ?, 1, 0, 0, 0)',
    );
    for (const age of hourlyAges) stmt.run('dns1', Math.floor((now - age * DAY_MS) / HOUR_MS) * HOUR_MS);
  } finally {
    h.close();
  }
}

/** Ages in whole days (rounded) of the rows currently in the data dir, read through separate connections. */
function ages(dir: string, now: number): { raw: number[]; hourly: number[] } {
  const raw = new DatabaseSync(join(dir, 'raw.db'), { readOnly: true });
  const hist = new DatabaseSync(join(dir, 'history.db'), { readOnly: true });
  try {
    const r = raw.prepare('SELECT ts FROM queries ORDER BY ts').all() as Array<{ ts: number }>;
    const h = hist.prepare('SELECT hour FROM hourly_stats ORDER BY hour').all() as Array<{ hour: number }>;
    return {
      raw: r.map((x) => Math.round((now - x.ts / 1000) / DAY_MS)).sort((a, b) => a - b),
      hourly: h.map((x) => Math.round((now - x.hour) / DAY_MS)).sort((a, b) => a - b),
    };
  } finally {
    raw.close();
    hist.close();
  }
}

test('AC-7: after lowering the retention the next prune removes rows older than the new retention', async () => {
  const fake = await fakeAdGuard();
  const dir = tempDir();
  const now = Date.now();
  seedHistory(dir, [20, 10, 3, 0], [200, 60, 10, 0], now);

  // Generous retention at start: the first prune keeps everything.
  const s = await start({ dir, cfg: runnable(fake, { historyRawDays: 30, historyHourlyDays: 365 }), run: true });
  await waitUntil(() => fake.statusTimes.length >= 1, 5000, 'the first poll');
  await delay(300);
  assert.deepEqual(ages(dir, now), { raw: [0, 3, 10, 20], hourly: [0, 10, 60, 200] });

  await patchOk(s.app, { historyRawDays: 5, historyHourlyDays: 30 });
  assert.equal(s.built.config().historyRawDays, 5);
  assert.equal(s.built.config().historyHourlyDays, 30);

  const expected = { raw: [0, 3], hourly: [0, 10] };
  await waitUntil(() => JSON.stringify(ages(dir, now)) === JSON.stringify(expected), 5000, 'the prune with the new retention')
    .catch((err: Error) => assert.fail(`${err.message}; rows left: ${JSON.stringify(ages(dir, now))}`));
  assert.deepEqual(ages(dir, now), expected);
});

test('AC-7: resetting the raw retention to its default (7 days) prunes with the default at the next prune', async () => {
  const fake = await fakeAdGuard();
  const dir = tempDir();
  const now = Date.now();
  seedHistory(dir, [20, 10, 3, 0], [], now);

  const s = await start({ dir, cfg: runnable(fake, { historyRawDays: 30 }), run: true });
  await waitUntil(() => fake.statusTimes.length >= 1, 5000, 'the first poll');
  await delay(300);
  assert.deepEqual(ages(dir, now).raw, [0, 3, 10, 20]);

  await patchOk(s.app, { historyRawDays: null });
  assert.equal(s.built.config().historyRawDays, 7);
  await waitUntil(() => JSON.stringify(ages(dir, now).raw) === JSON.stringify([0, 3]), 5000, 'the prune with the default retention')
    .catch((err: Error) => assert.fail(`${err.message}; rows left: ${JSON.stringify(ages(dir, now))}`));
});
