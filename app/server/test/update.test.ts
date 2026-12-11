import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify, { type FastifyInstance } from 'fastify';
import { AdGuardClient } from '../src/adguard/client.ts';
import type { AgVersionInfo } from '../src/adguard/types.ts';
import { HttpError } from '../src/http.ts';
import { OverviewBuilder } from '../src/overview.ts';
import type { Poller, ServerState } from '../src/poller.ts';
import { registerApi } from '../src/routes/api.ts';
// ------------------------------------------------------------------------------------------------------------------
// Public interface fixed by these tests (ticket #47). Everything else is up to the implementation.
//
// app/server/src/update.ts
//   export class Updater {
//     constructor(poller: Poller, options?: { fetch?: typeof fetch; now?: () => number });
//       `fetch` is used for the webhook and the release channel (default: globalThis.fetch), `now` is the clock in ms
//       (default: Date.now). The constructor has no side effects: no I/O, no timers, no event listeners
//       (registerApi may build a default `new Updater(d.poller)` for callers that pass none, e.g. older tests whose
//       fake pollers have no `on`). Any timer the class creates must be unref()'d.
//     observe(): void;
//       Advances every running update against the current ServerState and the clock:
//       status.version !== from -> { state: 'done', to: <status.version>, finishedAt: now() };
//       now() - startedAt >= 10 min without a version change -> { state: 'failed', error: 'Timeout', finishedAt: now() }.
//       done/failed states are never changed by observe(). Production calls it on every poller 'update' event
//       before the overview is built (index.ts).
//   }
//   The Updater reads `poller.servers`, `poller.config.updateCheckUrl` and reads/writes `poller.latestRelease`;
//   it stores progress in `ServerState.update` (shape from the ticket).
//
// registerApi(app, deps): Deps gains `updater?: Updater` (optional, default `new Updater(d.poller)`).
//   POST /api/actions/update        body { server: string, force?: boolean }
//     202 { ok: true } once the update was started; the webhook is NOT awaited (Watchtower answers only after the
//     update). 400 { error } for a missing/unknown server id; 409 { error } for no available update, method null,
//     an update already running on any server, or (>= 2 configured servers) no other server online without force.
//   POST /api/actions/update-check
//     For every server `client.version(true)` (stored in ServerState.version), the release channel is fetched again
//     (GET poller.config.updateCheckUrl, JSON `{ version }` -> poller.latestRelease), then `d.refresh()` so the cached
//     overview reflects it. Answers 200 { results: [{ server, name, ok, error? }] } (one entry per server, in order).
//   GET /api/overview and GET /api/servers: every server has `updateAvailable`, `updateMethod` and `update`
//     (`update` is null when no update was started).
//
// AdGuardClient.beginUpdate(): POST /control/update (200 = started, any error status rejects with HttpError).
//
// Additions of ticket #50 (Docker update method; see the comment block of docker.test.ts for DockerClient):
//   ServerConfig.updateContainer?: string  -> updateMethod() is 'docker' whenever it is set (before webhook/adguard).
//   Updater options gain `docker?: DockerClient` (and keep `onChange?: () => void`). For a 'docker' server, start()
//   records { state: 'running', method: 'docker', from, to, startedAt } and calls
//   updateContainer(docker, cfg.updateContainer) without awaiting it (the container name comes from the config only,
//   never from the request body). A rejection moves the update to 'failed' with the error message and calls onChange.
//   Neither /control/update nor a webhook is called for a 'docker' server. The guards are the same as for #47.
//   These tests load docker.ts with a dynamic import so that the #47 tests above keep running without it.
// ------------------------------------------------------------------------------------------------------------------
import { Updater } from '../src/update.ts';

const CURRENT = 'v0.107.59';
const NATIVE_NEW = 'v0.107.60';
const CHANNEL = 'v0.107.61';
const CHANNEL_URL = 'https://release.example.test/adguardhome/release/version.json';
const HOOK_URL = 'http://watchtower.example.test:8080/v1/update';
const TOKEN = 'tok-Wt-9fQ2zLx';
const T0 = Date.UTC(2026, 11, 11, 10, 0, 0);
const TEN_MINUTES = 10 * 60_000;

/** AdGuard's own check reports a newer version and can update itself (native install). */
const native = (newVersion = NATIVE_NEW): AgVersionInfo => ({ disabled: false, new_version: newVersion, can_autoupdate: true });
/** The official Docker image disables the built-in check. */
const docker = (): AgVersionInfo => ({ disabled: true });

// ---------------------------------------------------------------- fakes (no network)

interface Srv {
  id: string;
  name: string;
  /** Running version (status.version); default CURRENT. */
  running?: string;
  /** Version info from POST /control/version.json; undefined = none known. */
  info?: AgVersionInfo;
  online?: boolean;
  updateUrl?: string;
  updateToken?: string;
  /** Name of the AdGuard Home container (ticket #50, method 'docker'). */
  updateContainer?: string;
  /** What /control/update does; default: started (resolves). */
  begin?: () => Promise<unknown>;
  /** What version.json answers on a recheck; default: `info` (or an error when undefined). */
  recheck?: () => Promise<AgVersionInfo>;
}

interface HttpCall {
  url: string;
  method: string;
  headers: Headers;
  body: unknown;
}

type Responder = () => Promise<Response>;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const release = (version: string) => () =>
  Promise.resolve(json(200, { version, announcement: `AdGuard Home ${version} is now available!`, announcement_url: 'https://example.test/notes' }));

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function status(version: string) {
  return { dns_addresses: ['192.0.2.1'], dns_port: 53, http_port: 80, protection_enabled: true, running: true, version };
}

interface HarnessOptions {
  latestRelease?: string;
  /** Release channel answer; default: CHANNEL. */
  channel?: Responder;
  /** Webhook answers by URL. */
  hooks?: Record<string, Responder>;
  /** getOverview returns a cached overview that is rebuilt only by deps.refresh() (like index.ts). */
  cachedOverview?: boolean;
  /** DockerClient passed to the Updater (ticket #50). */
  docker?: unknown;
  /** Passed to the Updater as onChange. */
  onChange?: () => void;
}

async function harness(srvs: Srv[], opts: HarnessOptions = {}) {
  const log: string[] = [];
  const clock = {
    t: T0,
    now: () => clock.t,
    advance: (ms: number) => {
      clock.t += ms;
    },
  };

  const servers = srvs.map((srv) => {
    const client = {
      async beginUpdate() {
        log.push(`beginUpdate:${srv.id}`);
        return srv.begin ? srv.begin() : 'OK';
      },
      async version(recheck = false) {
        log.push(`version:${srv.id}:${recheck}`);
        if (srv.recheck) return srv.recheck();
        if (!srv.info) throw new HttpError(500, '500 Internal Server Error: no version info');
        return srv.info;
      },
    };
    const cfg = {
      id: srv.id,
      name: srv.name,
      url: `http://${srv.id}.invalid`,
      color: '#fff',
      ...(srv.updateUrl ? { updateUrl: srv.updateUrl } : {}),
      ...(srv.updateToken ? { updateToken: srv.updateToken } : {}),
      ...(srv.updateContainer ? { updateContainer: srv.updateContainer } : {}),
    };
    const state = {
      cfg,
      client: client as unknown as AdGuardClient,
      online: srv.online ?? true,
      dnsSamples: [],
      status: status(srv.running ?? CURRENT),
      ...(srv.info ? { version: srv.info } : {}),
    };
    return state as unknown as ServerState;
  });

  const config = {
    servers: servers.map((s) => s.cfg),
    origin: 'auto',
    updateCheckUrl: CHANNEL_URL,
    pollInterval: 10,
    querylogPollInterval: 5,
    historyRawDays: 7,
    historyHourlyDays: 365,
    dnsProbeDomain: 'example.com',
    dnsProbeInterval: 60,
    dataDir: './.data',
    port: 0,
    logLevel: 'silent',
  };
  const fakePoller = {
    servers,
    config,
    sync: { configured: false, reachable: false },
    latestRelease: opts.latestRelease,
    server: (id: string) => servers.find((s) => s.cfg.id === id),
    originId: () => servers[0].cfg.id,
    serverIdFor: () => undefined,
    async refreshNow() {},
    async triggerSync() {
      throw new Error('AdGuard Home Sync is not configured');
    },
  };
  const poller = fakePoller as unknown as Poller;

  const http: HttpCall[] = [];
  const fakeFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    http.push({ url, method, headers, body: init?.body ?? null });
    if (url === CHANNEL_URL) return (opts.channel ?? release(CHANNEL))();
    const hook = opts.hooks?.[url];
    if (hook) return hook();
    throw new TypeError(`unexpected request to ${url}`);
  };

  const updaterOptions = {
    fetch: fakeFetch as typeof fetch,
    now: clock.now,
    ...(opts.docker ? { docker: opts.docker } : {}),
    ...(opts.onChange ? { onChange: opts.onChange } : {}),
  };
  const updater = new Updater(poller, updaterOptions as ConstructorParameters<typeof Updater>[1]);
  const builder = new OverviewBuilder(poller);
  let cached = builder.build(clock.now());
  let refreshes = 0;

  const app: FastifyInstance = Fastify();
  await registerApi(app, {
    poller,
    overview: builder,
    stats: {} as never,
    getOverview: () => (opts.cachedOverview ? cached : builder.build(clock.now())),
    refresh: async () => {
      refreshes++;
      cached = builder.build(clock.now());
    },
    subscribe: () => () => undefined,
    updater,
  });
  await app.ready();

  return {
    app,
    poller: fakePoller,
    servers,
    log,
    http,
    clock,
    updater,
    refreshes: () => refreshes,
    /** Requests other than the release channel (i.e. webhooks). */
    hookCalls: () => http.filter((c) => c.url !== CHANNEL_URL),
    channelCalls: () => http.filter((c) => c.url === CHANNEL_URL),
    begins: () => log.filter((l) => l.startsWith('beginUpdate:')),
  };
}

type Harness = Awaited<ReturnType<typeof harness>>;

/** Fails instead of hanging when a route waits for something that never comes (e.g. a pending webhook). */
async function withinMs<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Retries `check` until it passes (for state that changes after an asynchronous trigger request). */
async function eventually(check: () => Promise<void> | void, ms = 1000): Promise<void> {
  const end = Date.now() + ms;
  for (;;) {
    try {
      await check();
      return;
    } catch (err) {
      if (Date.now() > end) throw err;
    }
    await new Promise((r) => setTimeout(r, 5));
  }
}

const flush = () => new Promise((r) => setTimeout(r, 20));

async function startUpdate(h: Harness, payload?: unknown) {
  const res = await withinMs(
    h.app.inject({ method: 'POST', url: '/api/actions/update', ...(payload === undefined ? {} : { payload: payload as object }) }),
    2000,
    'POST /api/actions/update',
  );
  return { status: res.statusCode, body: res.json() as Record<string, unknown> };
}

type Summary = { id: string; updateAvailable: unknown; updateMethod: unknown; update: unknown } & Record<string, unknown>;

async function overviewServers(h: Harness): Promise<Summary[]> {
  const res = await h.app.inject({ method: 'GET', url: '/api/overview' });
  assert.equal(res.statusCode, 200);
  return (res.json() as { servers: Summary[] }).servers;
}

async function serversList(h: Harness): Promise<Summary[]> {
  const res = await h.app.inject({ method: 'GET', url: '/api/servers' });
  assert.equal(res.statusCode, 200);
  return (res.json() as { servers: Summary[] }).servers;
}

const byId = (list: Summary[], id: string) => {
  const s = list.find((x) => x.id === id);
  assert.ok(s, `server ${id} missing in ${JSON.stringify(list.map((x) => x.id))}`);
  return s;
};

/** Asserts a field of one server in both /api/overview and /api/servers. */
async function assertField(h: Harness, id: string, field: 'updateAvailable' | 'updateMethod' | 'update', expected: unknown) {
  const o = byId(await overviewServers(h), id);
  const s = byId(await serversList(h), id);
  assert.ok(field in o, `/api/overview: server ${id} has no "${field}"`);
  assert.ok(field in s, `/api/servers: server ${id} has no "${field}"`);
  assert.deepEqual(o[field], expected, `/api/overview ${id}.${field}`);
  assert.deepEqual(s[field], expected, `/api/servers ${id}.${field}`);
}

async function updateOf(h: Harness, id: string) {
  return byId(await serversList(h), id).update as Record<string, unknown> | null;
}

// ---------------------------------------------------------------- AC-2

test('AC-2: a server with disabled version info gets the newer channel version; a native server keeps its own new_version', async () => {
  const h = await harness(
    [
      { id: 'dns1', name: 'Falcon', info: native(NATIVE_NEW) },
      { id: 'dns2', name: 'Heron', info: docker() },
    ],
    { latestRelease: 'v0.107.62' },
  );
  try {
    await assertField(h, 'dns2', 'updateAvailable', 'v0.107.62');
    // Own new_version wins regardless of the (newer) channel.
    await assertField(h, 'dns1', 'updateAvailable', NATIVE_NEW);
  } finally {
    await h.app.close();
  }
});

test('AC-2: a server whose version info has no new_version uses the channel version', async () => {
  const h = await harness([{ id: 'dns1', name: 'Falcon', info: { disabled: false, can_autoupdate: false } }], { latestRelease: CHANNEL });
  try {
    await assertField(h, 'dns1', 'updateAvailable', CHANNEL);
  } finally {
    await h.app.close();
  }
});

test('AC-2: an equal, older or unknown channel version means updateAvailable null', async () => {
  for (const latestRelease of [CURRENT, 'v0.107.58', undefined]) {
    const h = await harness(
      [
        { id: 'dns1', name: 'Falcon', info: docker() },
        { id: 'dns2', name: 'Heron', info: { disabled: false } },
      ],
      { latestRelease },
    );
    try {
      await assertField(h, 'dns1', 'updateAvailable', null);
      await assertField(h, 'dns2', 'updateAvailable', null);
    } finally {
      await h.app.close();
    }
  }
});

test('AC-2: when the channel could not be fetched, updateAvailable stays null', async () => {
  for (const channel of [() => Promise.resolve(json(503, { error: 'unavailable' })), () => Promise.reject(new TypeError('fetch failed'))]) {
    const h = await harness([{ id: 'dns1', name: 'Falcon', info: docker() }], { channel });
    try {
      const res = await h.app.inject({ method: 'POST', url: '/api/actions/update-check' });
      assert.equal(res.statusCode, 200);
      assert.equal(h.channelCalls().length, 1, 'the channel was requested');
      await assertField(h, 'dns1', 'updateAvailable', null);
    } finally {
      await h.app.close();
    }
  }
});

test('AC-2: a working built-in check whose new_version is not newer is not overridden by a newer channel', async () => {
  const h = await harness([{ id: 'dns1', name: 'Falcon', info: native(CURRENT) }], { latestRelease: CHANNEL });
  try {
    await assertField(h, 'dns1', 'updateAvailable', null);
  } finally {
    await h.app.close();
  }
});

// ---------------------------------------------------------------- AC-3

test('AC-3: updateMethod is webhook with an update URL, else adguard with can_autoupdate, else null', async () => {
  const h = await harness(
    [
      { id: 'dns1', name: 'Falcon', info: native() },
      { id: 'dns2', name: 'Heron', info: docker(), updateUrl: HOOK_URL, updateToken: TOKEN },
      { id: 'dns3', name: 'Ibis', info: { disabled: false, new_version: NATIVE_NEW, can_autoupdate: false } },
      { id: 'dns4', name: 'Jay', info: native(), updateUrl: 'http://watchtower-jay.example.test:8080/v1/update' },
    ],
    { latestRelease: CHANNEL },
  );
  try {
    await assertField(h, 'dns1', 'updateMethod', 'adguard');
    await assertField(h, 'dns2', 'updateMethod', 'webhook');
    await assertField(h, 'dns3', 'updateMethod', null);
    await assertField(h, 'dns4', 'updateMethod', 'webhook');
    for (const id of ['dns1', 'dns2', 'dns3', 'dns4']) await assertField(h, id, 'update', null);
  } finally {
    await h.app.close();
  }
});

test('AC-3: a server without version info and without update URL has updateMethod null', async () => {
  const h = await harness([{ id: 'dns1', name: 'Falcon' }]);
  try {
    await assertField(h, 'dns1', 'updateMethod', null);
  } finally {
    await h.app.close();
  }
});

test('AC-3: neither /api/overview nor /api/servers contains the update token or the unredacted update URL', async () => {
  const secretUrl = 'http://hookuser:pw-hook-X1q@watchtower.example.test:8080/v1/update';
  const pending = deferred<Response>();
  const h = await harness(
    [
      { id: 'dns1', name: 'Falcon', info: native() },
      { id: 'dns2', name: 'Heron', info: docker(), updateUrl: secretUrl, updateToken: TOKEN },
    ],
    { latestRelease: CHANNEL, hooks: { [secretUrl]: () => pending.promise } },
  );
  try {
    const check = async () => {
      for (const url of ['/api/overview', '/api/servers']) {
        const raw = (await h.app.inject({ method: 'GET', url })).payload;
        assert.ok(!raw.includes(TOKEN), `${url} contains the update token`);
        assert.ok(!raw.includes(secretUrl), `${url} contains the unredacted update URL`);
        assert.ok(!raw.includes('pw-hook-X1q'), `${url} contains the password of the update URL`);
      }
    };
    await check();
    await assertField(h, 'dns2', 'updateMethod', 'webhook');
    // Also while an update of that server is running.
    const res = await startUpdate(h, { server: 'dns2' });
    assert.equal(res.status, 202);
    await check();
  } finally {
    pending.resolve(new Response('', { status: 200 }));
    await h.app.close();
  }
});

// ---------------------------------------------------------------- AC-4

test('AC-4: POST /api/actions/update calls /control/update on that server only, answers 202 and records a running update', async () => {
  const h = await harness([
    { id: 'dns1', name: 'Falcon', info: native(NATIVE_NEW) },
    { id: 'dns2', name: 'Heron', running: 'v0.107.58', info: native('v0.107.60') },
  ]);
  try {
    const res = await startUpdate(h, { server: 'dns2' });
    assert.equal(res.status, 202);
    assert.deepEqual(res.body, { ok: true });
    assert.deepEqual(h.begins(), ['beginUpdate:dns2']);
    assert.deepEqual(h.hookCalls(), [], 'no webhook for an adguard update');
    await assertField(h, 'dns2', 'update', {
      state: 'running',
      method: 'adguard',
      from: 'v0.107.58',
      to: 'v0.107.60',
      startedAt: T0,
    });
    await assertField(h, 'dns1', 'update', null);
  } finally {
    await h.app.close();
  }
});

test('AC-4: the started update uses the available version as "to" and the injected clock as startedAt', async () => {
  const h = await harness([
    { id: 'dns1', name: 'Falcon', running: 'v0.107.50', info: native('v0.107.57') },
    { id: 'dns2', name: 'Heron', info: native() },
  ]);
  try {
    h.clock.advance(12_345);
    const res = await startUpdate(h, { server: 'dns1' });
    assert.equal(res.status, 202);
    assert.deepEqual(h.begins(), ['beginUpdate:dns1']);
    assert.deepEqual(await updateOf(h, 'dns1'), {
      state: 'running',
      method: 'adguard',
      from: 'v0.107.50',
      to: 'v0.107.57',
      startedAt: T0 + 12_345,
    });
  } finally {
    await h.app.close();
  }
});

test('AC-4: AdGuardClient.beginUpdate() sends POST /control/update with the server credentials; an error status rejects', async () => {
  const seen: Array<{ url: string; method: string; auth: string | null }> = [];
  let answer = 200;
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    seen.push({ url, method: (init?.method ?? 'GET').toUpperCase(), auth: new Headers(init?.headers).get('authorization') });
    return new Response(answer === 200 ? 'OK' : 'update failed', { status: answer, headers: { 'Content-Type': 'text/plain' } });
  }) as typeof fetch;
  try {
    const client = new AdGuardClient({
      id: 'dns1',
      name: 'Falcon',
      url: 'http://adguard.example.test:3000',
      username: 'admin',
      password: 'pw-ag-Q1',
      color: '#fff',
    });
    await client.beginUpdate();
    assert.deepEqual(seen, [
      {
        url: 'http://adguard.example.test:3000/control/update',
        method: 'POST',
        auth: `Basic ${Buffer.from('admin:pw-ag-Q1').toString('base64')}`,
      },
    ]);
    answer = 500;
    await assert.rejects(() => client.beginUpdate(), (err: unknown) => err instanceof HttpError && err.status === 500);
  } finally {
    globalThis.fetch = original;
  }
});

// ---------------------------------------------------------------- AC-5

test('AC-5: webhook: exactly one POST with the bearer token, no /control/update, 202 without waiting for the webhook', async () => {
  const pending = deferred<Response>();
  const h = await harness(
    [
      { id: 'dns1', name: 'Falcon', info: native() },
      { id: 'dns2', name: 'Heron', info: docker(), updateUrl: HOOK_URL, updateToken: TOKEN },
    ],
    { latestRelease: CHANNEL, hooks: { [HOOK_URL]: () => pending.promise } },
  );
  try {
    // The webhook never answers during this request: the route must not wait for it.
    const res = await startUpdate(h, { server: 'dns2' });
    assert.equal(res.status, 202);
    assert.deepEqual(res.body, { ok: true });

    const hooks = h.hookCalls();
    assert.equal(hooks.length, 1, `expected exactly one webhook request, got ${JSON.stringify(hooks.map((c) => c.url))}`);
    assert.equal(hooks[0].url, HOOK_URL);
    assert.equal(hooks[0].method, 'POST');
    assert.equal(hooks[0].headers.get('authorization'), `Bearer ${TOKEN}`);
    assert.ok(hooks[0].body === null || hooks[0].body === undefined || hooks[0].body === '', 'the webhook body is empty');
    assert.deepEqual(h.begins(), [], "AdGuard's /control/update is not called");

    await assertField(h, 'dns2', 'update', { state: 'running', method: 'webhook', from: CURRENT, to: CHANNEL, startedAt: T0 });
    await assertField(h, 'dns1', 'update', null);
  } finally {
    pending.resolve(new Response('', { status: 200 }));
    await h.app.close();
  }
});

test('AC-5: without a configured token the webhook request has no Authorization header', async () => {
  const h = await harness(
    [
      { id: 'dns1', name: 'Falcon', info: docker(), updateUrl: HOOK_URL },
      { id: 'dns2', name: 'Heron', info: native() },
    ],
    { latestRelease: CHANNEL, hooks: { [HOOK_URL]: () => Promise.resolve(new Response('', { status: 200 })) } },
  );
  try {
    const res = await startUpdate(h, { server: 'dns1' });
    assert.equal(res.status, 202);
    const hooks = h.hookCalls();
    assert.equal(hooks.length, 1);
    assert.equal(hooks[0].method, 'POST');
    assert.equal(hooks[0].headers.has('authorization'), false);
    assert.deepEqual(h.begins(), []);
    const update = await updateOf(h, 'dns1');
    assert.equal(update?.method, 'webhook');
    assert.equal(update?.state, 'running');
  } finally {
    await h.app.close();
  }
});

// ---------------------------------------------------------------- AC-6

test('AC-6: a running update becomes done with the reported version and finishedAt once the version changes', async () => {
  const h = await harness([
    { id: 'dns1', name: 'Falcon', info: native(NATIVE_NEW) },
    { id: 'dns2', name: 'Heron', info: native(NATIVE_NEW) },
  ]);
  try {
    assert.equal((await startUpdate(h, { server: 'dns1' })).status, 202);

    // Same version reported: still running.
    h.clock.advance(10_000);
    h.updater.observe();
    assert.equal((await updateOf(h, 'dns1'))?.state, 'running');

    // The server comes back with a version different from `from` (here even newer than expected).
    h.clock.advance(35_000);
    h.servers[0].status = status('v0.107.61') as ServerState['status'];
    h.updater.observe();
    await assertField(h, 'dns1', 'update', {
      state: 'done',
      method: 'adguard',
      from: CURRENT,
      to: 'v0.107.61',
      startedAt: T0,
      finishedAt: T0 + 45_000,
    });
    await assertField(h, 'dns2', 'update', null);
  } finally {
    await h.app.close();
  }
});

test('AC-6: a webhook answering 2xx keeps the update running until the version changes, then done', async () => {
  const hook = deferred<Response>();
  const h = await harness(
    [
      { id: 'dns1', name: 'Falcon', info: native() },
      { id: 'dns2', name: 'Heron', info: docker(), updateUrl: HOOK_URL, updateToken: TOKEN },
    ],
    { latestRelease: CHANNEL, hooks: { [HOOK_URL]: () => hook.promise } },
  );
  try {
    assert.equal((await startUpdate(h, { server: 'dns2' })).status, 202);
    hook.resolve(new Response('', { status: 200 }));
    await flush();
    h.updater.observe();
    assert.equal((await updateOf(h, 'dns2'))?.state, 'running');

    h.clock.advance(90_000);
    h.servers[1].status = status(CHANNEL) as ServerState['status'];
    h.updater.observe();
    assert.deepEqual(await updateOf(h, 'dns2'), {
      state: 'done',
      method: 'webhook',
      from: CURRENT,
      to: CHANNEL,
      startedAt: T0,
      finishedAt: T0 + 90_000,
    });
  } finally {
    await h.app.close();
  }
});

test('AC-6: a failing /control/update marks the update failed with the error message', async () => {
  const message = '500 Internal Server Error: update failed: no space left on device';
  const h = await harness([
    { id: 'dns1', name: 'Falcon', info: native(), begin: () => Promise.reject(new HttpError(500, message)) },
    { id: 'dns2', name: 'Heron', info: native() },
  ]);
  try {
    await startUpdate(h, { server: 'dns1' });
    await eventually(async () => {
      const update = await updateOf(h, 'dns1');
      assert.equal(update?.state, 'failed');
    });
    const update = await updateOf(h, 'dns1');
    assert.equal(update?.error, message);
    assert.equal(update?.method, 'adguard');
    assert.equal(update?.from, CURRENT);
    assert.equal(update?.to, NATIVE_NEW);
    assert.equal((byId(await overviewServers(h), 'dns1').update as { state?: string } | null)?.state, 'failed');
  } finally {
    await h.app.close();
  }
});

test('AC-6: a webhook answering an error status marks the update failed; the error does not contain the token', async () => {
  const h = await harness(
    [
      { id: 'dns1', name: 'Falcon', info: native() },
      { id: 'dns2', name: 'Heron', info: docker(), updateUrl: HOOK_URL, updateToken: TOKEN },
    ],
    {
      latestRelease: CHANNEL,
      hooks: { [HOOK_URL]: () => Promise.resolve(new Response('watchtower: pulling image failed', { status: 500, statusText: 'Internal Server Error' })) },
    },
  );
  try {
    assert.equal((await startUpdate(h, { server: 'dns2' })).status, 202);
    await eventually(async () => assert.equal((await updateOf(h, 'dns2'))?.state, 'failed'));
    const update = await updateOf(h, 'dns2');
    assert.equal(update?.method, 'webhook');
    assert.equal(typeof update?.error, 'string');
    assert.match(update?.error as string, /500/);
    assert.ok(!(update?.error as string).includes(TOKEN), 'the error must not contain the token');
  } finally {
    await h.app.close();
  }
});

test('AC-6: a webhook network error marks the update failed with the error message', async () => {
  const unreachable = () => {
    const err = new TypeError('fetch failed');
    (err as { cause?: unknown }).cause = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    return Promise.reject(err);
  };
  const h = await harness(
    [
      { id: 'dns1', name: 'Falcon', info: docker(), updateUrl: HOOK_URL, updateToken: TOKEN },
      { id: 'dns2', name: 'Heron', info: native() },
    ],
    { latestRelease: CHANNEL, hooks: { [HOOK_URL]: unreachable } },
  );
  try {
    await startUpdate(h, { server: 'dns1' });
    await eventually(async () => assert.equal((await updateOf(h, 'dns1'))?.state, 'failed'));
    const update = await updateOf(h, 'dns1');
    assert.match(update?.error as string, /fetch failed/);
    assert.ok(!(update?.error as string).includes(TOKEN));
  } finally {
    await h.app.close();
  }
});

test('AC-6: after 10 minutes without a version change the update fails with error "Timeout" and stays failed', async () => {
  const h = await harness([
    { id: 'dns1', name: 'Falcon', info: native() },
    { id: 'dns2', name: 'Heron', info: native() },
  ]);
  try {
    assert.equal((await startUpdate(h, { server: 'dns1' })).status, 202);

    h.clock.advance(TEN_MINUTES - 1_000);
    h.updater.observe();
    assert.equal((await updateOf(h, 'dns1'))?.state, 'running', 'not yet timed out after 9:59');

    h.clock.advance(1_001);
    h.updater.observe();
    const failed = await updateOf(h, 'dns1');
    assert.equal(failed?.state, 'failed');
    assert.equal(failed?.error, 'Timeout');
    assert.equal(failed?.method, 'adguard');
    assert.equal(failed?.from, CURRENT);
    assert.equal(failed?.to, NATIVE_NEW);
    assert.equal(failed?.startedAt, T0);
    assert.equal((byId(await overviewServers(h), 'dns1').update as { error?: string } | null)?.error, 'Timeout');

    // A failed state stays visible until the next update is started.
    h.clock.advance(60_000);
    h.servers[0].status = status(NATIVE_NEW) as ServerState['status'];
    h.updater.observe();
    assert.equal((await updateOf(h, 'dns1'))?.state, 'failed');
    assert.equal((await updateOf(h, 'dns1'))?.error, 'Timeout');
  } finally {
    await h.app.close();
  }
});

// ---------------------------------------------------------------- AC-7

function assertNothingTriggered(h: Harness) {
  assert.deepEqual(h.begins(), [], 'no /control/update call');
  assert.deepEqual(h.hookCalls(), [], 'no webhook call');
}

test('AC-7: a missing or unknown server id is 400 and triggers nothing', async () => {
  const h = await harness(
    [
      { id: 'dns1', name: 'Falcon', info: native() },
      { id: 'dns2', name: 'Heron', info: docker(), updateUrl: HOOK_URL },
    ],
    { latestRelease: CHANNEL, hooks: { [HOOK_URL]: () => Promise.resolve(new Response('', { status: 200 })) } },
  );
  try {
    for (const payload of [{ server: 'dns9' }, {}, { server: 1 }, { server: '' }, { force: true }, undefined]) {
      const res = await startUpdate(h, payload);
      assert.equal(res.status, 400, `payload ${JSON.stringify(payload)}`);
      assert.equal(typeof res.body.error, 'string');
    }
    assertNothingTriggered(h);
    await assertField(h, 'dns1', 'update', null);
    await assertField(h, 'dns2', 'update', null);
  } finally {
    await h.app.close();
  }
});

test('AC-7: no available update or update method null is 409 with an error and triggers nothing', async () => {
  const h = await harness(
    [
      // Native, but AdGuard reports no newer version.
      { id: 'dns1', name: 'Falcon', info: native(CURRENT) },
      // Docker without update URL: an update is available from the channel, but there is no method.
      { id: 'dns2', name: 'Heron', info: docker() },
      { id: 'dns3', name: 'Ibis', info: native() },
    ],
    { latestRelease: CHANNEL },
  );
  try {
    await assertField(h, 'dns2', 'updateAvailable', CHANNEL);
    await assertField(h, 'dns2', 'updateMethod', null);
    for (const server of ['dns1', 'dns2']) {
      const res = await startUpdate(h, { server });
      assert.equal(res.status, 409, server);
      assert.equal(typeof res.body.error, 'string');
      assert.ok((res.body.error as string).length > 0);
    }
    assertNothingTriggered(h);
    for (const id of ['dns1', 'dns2', 'dns3']) await assertField(h, id, 'update', null);
  } finally {
    await h.app.close();
  }
});

test('AC-7: while an update runs on any server, starting another is 409; a done update no longer blocks', async () => {
  const h = await harness(
    [
      { id: 'dns1', name: 'Falcon', info: native() },
      { id: 'dns2', name: 'Heron', info: docker(), updateUrl: HOOK_URL, updateToken: TOKEN },
    ],
    { latestRelease: CHANNEL, hooks: { [HOOK_URL]: () => Promise.resolve(new Response('', { status: 200 })) } },
  );
  try {
    assert.equal((await startUpdate(h, { server: 'dns1' })).status, 202);

    for (const server of ['dns2', 'dns1']) {
      const res = await startUpdate(h, { server, force: true });
      assert.equal(res.status, 409, `second start for ${server}`);
      assert.equal(typeof res.body.error, 'string');
    }
    assert.deepEqual(h.begins(), ['beginUpdate:dns1']);
    assert.deepEqual(h.hookCalls(), []);
    await assertField(h, 'dns2', 'update', null);

    // dns1 finishes; its "done" state must not block the next update.
    h.clock.advance(30_000);
    h.servers[0].status = status(NATIVE_NEW) as ServerState['status'];
    h.updater.observe();
    assert.equal((await updateOf(h, 'dns1'))?.state, 'done');
    const res = await startUpdate(h, { server: 'dns2' });
    assert.equal(res.status, 202);
    assert.equal(h.hookCalls().length, 1);
  } finally {
    await h.app.close();
  }
});

test('AC-7: with two servers and the other one offline, 409 unless force: true', async () => {
  const h = await harness([
    { id: 'dns1', name: 'Falcon', info: native() },
    { id: 'dns2', name: 'Heron', info: native(), online: false },
  ]);
  try {
    for (const payload of [{ server: 'dns1' }, { server: 'dns1', force: false }]) {
      const res = await startUpdate(h, payload);
      assert.equal(res.status, 409, JSON.stringify(payload));
      assert.equal(typeof res.body.error, 'string');
    }
    assertNothingTriggered(h);
    await assertField(h, 'dns1', 'update', null);

    const forced = await startUpdate(h, { server: 'dns1', force: true });
    assert.equal(forced.status, 202);
    assert.deepEqual(forced.body, { ok: true });
    assert.deepEqual(h.begins(), ['beginUpdate:dns1']);
  } finally {
    await h.app.close();
  }
});

test('AC-7: one other online server is enough, and a single configured server needs no force', async () => {
  const three = await harness([
    { id: 'dns1', name: 'Falcon', info: native() },
    { id: 'dns2', name: 'Heron', info: native(), online: false },
    { id: 'dns3', name: 'Ibis', info: native() },
  ]);
  try {
    assert.equal((await startUpdate(three, { server: 'dns1' })).status, 202);
    assert.deepEqual(three.begins(), ['beginUpdate:dns1']);
  } finally {
    await three.app.close();
  }

  const single = await harness([{ id: 'dns1', name: 'Falcon', info: native() }]);
  try {
    assert.equal((await startUpdate(single, { server: 'dns1' })).status, 202);
    assert.deepEqual(single.begins(), ['beginUpdate:dns1']);
  } finally {
    await single.app.close();
  }
});

// ---------------------------------------------------------------- AC-8

test('AC-8: update-check rechecks every server with recheck_now, fetches the channel and answers per server', async () => {
  let channelVersion = CHANNEL;
  const h = await harness(
    [
      {
        id: 'dns1',
        name: 'Falcon',
        info: native(CURRENT),
        recheck: () => Promise.resolve(native('v0.107.62')),
      },
      {
        id: 'dns2',
        name: 'Heron',
        info: docker(),
        recheck: () => Promise.reject(new HttpError(502, '502 Bad Gateway')),
      },
    ],
    { cachedOverview: true, channel: () => release(channelVersion)() },
  );
  try {
    // Before: no update known anywhere.
    let servers = await overviewServers(h);
    assert.equal(byId(servers, 'dns1').updateAvailable, null);
    assert.equal(byId(servers, 'dns2').updateAvailable, null);

    const res = await h.app.inject({ method: 'POST', url: '/api/actions/update-check' });
    assert.equal(res.statusCode, 200);
    assert.deepEqual((res.json() as { results: unknown }).results, [
      { server: 'dns1', name: 'Falcon', ok: true },
      { server: 'dns2', name: 'Heron', ok: false, error: '502 Bad Gateway' },
    ]);
    assert.deepEqual(
      h.log.filter((l) => l.startsWith('version:')).sort(),
      ['version:dns1:true', 'version:dns2:true'],
      'every server is rechecked with recheck_now: true',
    );
    assert.equal(h.channelCalls().length, 1, 'the release channel is fetched');
    assert.equal(h.channelCalls()[0].method, 'GET');

    // Afterwards the (cached) overview reflects the new information.
    servers = await overviewServers(h);
    assert.equal(byId(servers, 'dns1').updateAvailable, 'v0.107.62');
    assert.equal(byId(servers, 'dns1').updateMethod, 'adguard');
    assert.equal(byId(servers, 'dns2').updateAvailable, CHANNEL);
    assert.equal(byId(await serversList(h), 'dns2').updateAvailable, CHANNEL);

    // A second check fetches the channel again.
    channelVersion = 'v0.107.63';
    const again = await h.app.inject({ method: 'POST', url: '/api/actions/update-check' });
    assert.equal(again.statusCode, 200);
    assert.equal(h.channelCalls().length, 2, 'the release channel is fetched again');
    assert.equal(byId(await overviewServers(h), 'dns2').updateAvailable, 'v0.107.63');
  } finally {
    await h.app.close();
  }
});

// ================================================================ ticket #50: Docker update method

type DockerReq = { method: string; path: string; body?: unknown };
type DockerRes = { status: number; body: string };

const DOCKER_SOCK = 'unix:///var/run/docker.sock';

/** Recording Docker transport; `answer` decides every response (no real Docker, no network). */
function dockerTransport(answer: (req: DockerReq) => Promise<DockerRes>) {
  const requests: string[] = [];
  const transport = async (req: DockerReq) => {
    requests.push(`${req.method.toUpperCase()} ${decodeURIComponent(req.path)}`);
    return answer(req);
  };
  return { requests, transport };
}

/** A DockerClient (from the new module, loaded lazily so the #47 tests above do not depend on it). */
async function dockerClient(host: string, transport: (req: DockerReq) => Promise<DockerRes>): Promise<unknown> {
  const { DockerClient } = await import('../src/docker.ts');
  return new DockerClient(host, { transport });
}

/** Docker never answers while the test runs. */
const never = () => new Promise<DockerRes>(() => undefined);

function assertNoAdGuardOrWebhook(h: Harness) {
  assert.deepEqual(h.begins(), [], "AdGuard's /control/update is not called");
  assert.deepEqual(h.hookCalls(), [], 'no webhook is called');
}

// ---------------------------------------------------------------- #50 AC-2

test('AC-2: a server with updateContainer has updateMethod "docker", also when AdGuard can update itself', async () => {
  const h = await harness(
    [
      { id: 'dns1', name: 'Falcon', info: native(), updateContainer: 'agh-falcon' },
      { id: 'dns2', name: 'Heron', info: docker(), updateContainer: 'agh-heron' },
      { id: 'dns3', name: 'Ibis', info: native() },
      { id: 'dns4', name: 'Jay', info: docker(), updateUrl: HOOK_URL },
    ],
    { latestRelease: CHANNEL },
  );
  try {
    await assertField(h, 'dns1', 'updateMethod', 'docker');
    await assertField(h, 'dns2', 'updateMethod', 'docker');
    // Without updateContainer the method is unchanged from #47.
    await assertField(h, 'dns3', 'updateMethod', 'adguard');
    await assertField(h, 'dns4', 'updateMethod', 'webhook');
    await assertField(h, 'dns2', 'updateAvailable', CHANNEL);
  } finally {
    await h.app.close();
  }
});

test('AC-2: a docker server without any version info still has updateMethod "docker"', async () => {
  const h = await harness([{ id: 'dns1', name: 'Falcon', updateContainer: 'adguardhome' }]);
  try {
    await assertField(h, 'dns1', 'updateMethod', 'docker');
  } finally {
    await h.app.close();
  }
});

// ---------------------------------------------------------------- #50 AC-3

test('AC-3: POST /api/actions/update for a docker server answers 202 without waiting for Docker and records method "docker"', async () => {
  const d = dockerTransport(never);
  const h = await harness(
    [
      { id: 'dns1', name: 'Falcon', info: native() },
      { id: 'dns2', name: 'Heron', info: docker(), updateContainer: 'agh-heron' },
    ],
    { latestRelease: CHANNEL, docker: await dockerClient(DOCKER_SOCK, d.transport) },
  );
  try {
    // A container name in the request body is ignored: the target comes from the configuration only.
    const res = await startUpdate(h, { server: 'dns2', container: 'dns-dashboard' });
    assert.equal(res.status, 202);
    assert.deepEqual(res.body, { ok: true });
    await assertField(h, 'dns2', 'update', { state: 'running', method: 'docker', from: CURRENT, to: CHANNEL, startedAt: T0 });
    await assertField(h, 'dns1', 'update', null);
    assertNoAdGuardOrWebhook(h);

    await eventually(() => assert.ok(d.requests.some((r) => /^GET \/(v[\d.]+\/)?containers\/agh-heron\/json/.test(r)), JSON.stringify(d.requests)));
    assert.ok(!d.requests.some((r) => r.includes('dns-dashboard')), `the request body must not choose the container: ${JSON.stringify(d.requests)}`);
    assertNoAdGuardOrWebhook(h);
  } finally {
    await h.app.close();
  }
});

test('AC-3: the #47 guards apply to docker servers and nothing reaches Docker when they refuse', async () => {
  const d = dockerTransport(never);
  const client = await dockerClient(DOCKER_SOCK, d.transport);

  // Unknown server, no available update.
  const noUpdate = await harness(
    [
      { id: 'dns1', name: 'Falcon', info: docker(), updateContainer: 'agh-falcon' },
      { id: 'dns2', name: 'Heron', info: native() },
    ],
    { latestRelease: CURRENT, docker: client },
  );
  try {
    assert.equal((await startUpdate(noUpdate, { server: 'dns9' })).status, 400);
    assert.equal((await startUpdate(noUpdate, { server: 'dns1' })).status, 409);
    assertNoAdGuardOrWebhook(noUpdate);
    await assertField(noUpdate, 'dns1', 'update', null);
  } finally {
    await noUpdate.app.close();
  }

  // Offline target.
  const offline = await harness(
    [
      { id: 'dns1', name: 'Falcon', info: docker(), updateContainer: 'agh-falcon', online: false },
      { id: 'dns2', name: 'Heron', info: native() },
    ],
    { latestRelease: CHANNEL, docker: client },
  );
  try {
    assert.equal((await startUpdate(offline, { server: 'dns1', force: true })).status, 409);
    await assertField(offline, 'dns1', 'update', null);
  } finally {
    await offline.app.close();
  }

  // No other server online: 409 without force, 202 with force.
  const alone = await harness(
    [
      { id: 'dns1', name: 'Falcon', info: docker(), updateContainer: 'agh-falcon' },
      { id: 'dns2', name: 'Heron', info: native(), online: false },
    ],
    { latestRelease: CHANNEL, docker: client },
  );
  try {
    assert.equal((await startUpdate(alone, { server: 'dns1' })).status, 409);
    await flush();
    assert.deepEqual(d.requests, [], 'Docker is not contacted when a guard refuses');
    await assertField(alone, 'dns1', 'update', null);

    const forced = await startUpdate(alone, { server: 'dns1', force: true });
    assert.equal(forced.status, 202);
    assert.equal((await updateOf(alone, 'dns1'))?.method, 'docker');
    await eventually(() => assert.ok(d.requests.some((r) => r.includes('/containers/agh-falcon/json')), JSON.stringify(d.requests)));
    assertNoAdGuardOrWebhook(alone);
  } finally {
    await alone.app.close();
  }
});

test('AC-3: while a docker update runs, starting another update is 409', async () => {
  const d = dockerTransport(never);
  const h = await harness(
    [
      { id: 'dns1', name: 'Falcon', info: docker(), updateContainer: 'agh-falcon' },
      { id: 'dns2', name: 'Heron', info: native() },
    ],
    { latestRelease: CHANNEL, docker: await dockerClient(DOCKER_SOCK, d.transport) },
  );
  try {
    assert.equal((await startUpdate(h, { server: 'dns1' })).status, 202);
    assert.equal((await updateOf(h, 'dns1'))?.method, 'docker');
    for (const server of ['dns1', 'dns2']) {
      const res = await startUpdate(h, { server, force: true });
      assert.equal(res.status, 409, `second start for ${server}`);
      assert.equal(typeof res.body.error, 'string');
    }
    assert.deepEqual(h.begins(), [], 'dns2 was not started');
    await assertField(h, 'dns2', 'update', null);
  } finally {
    await h.app.close();
  }
});

// ---------------------------------------------------------------- #50 AC-8

for (const [code, host, message] of [
  ['EACCES', 'unix:///var/run/docker.sock', 'connect EACCES /var/run/docker.sock'],
  ['ENOENT', 'unix:///run/docker.sock', 'connect ENOENT /run/docker.sock'],
  ['ECONNREFUSED', 'tcp://docker-socket-proxy:2375', 'connect ECONNREFUSED 172.18.0.9:2375'],
]) {
  test(`AC-8: Docker unreachable (${code}) marks the update failed with "Cannot reach Docker at ${host}: …" and calls onChange`, async () => {
    const d = dockerTransport(() => Promise.reject(Object.assign(new Error(message), { code, errno: -1, syscall: 'connect' })));
    let changes = 0;
    const h = await harness(
      [
        { id: 'dns1', name: 'Falcon', info: native() },
        { id: 'dns2', name: 'Heron', info: docker(), updateContainer: 'agh-heron' },
      ],
      { latestRelease: CHANNEL, docker: await dockerClient(host, d.transport), onChange: () => changes++ },
    );
    try {
      assert.equal((await startUpdate(h, { server: 'dns2' })).status, 202);
      await eventually(async () => assert.equal((await updateOf(h, 'dns2'))?.state, 'failed'));
      const update = await updateOf(h, 'dns2');
      assert.equal(update?.method, 'docker');
      assert.equal(update?.from, CURRENT);
      assert.equal(update?.to, CHANNEL);
      const error = String(update?.error);
      assert.ok(error.startsWith(`Cannot reach Docker at ${host}: `), `error: ${error}`);
      if (code === 'EACCES') assert.match(error, /group_add/);
      assert.ok(changes >= 1, 'onChange is called');
      assertNoAdGuardOrWebhook(h);
    } finally {
      await h.app.close();
    }
  });
}

test('AC-8: Docker answering 404 for the container marks the update failed with Container "<name>" not found', async () => {
  const d = dockerTransport(async (req) => ({
    status: 404,
    body: JSON.stringify({ message: `No such container: ${decodeURIComponent(req.path).split('/').at(-2)}` }),
  }));
  let changes = 0;
  const h = await harness(
    [
      { id: 'dns1', name: 'Falcon', info: native() },
      { id: 'dns2', name: 'Heron', info: docker(), updateContainer: 'agh-heron' },
    ],
    { latestRelease: CHANNEL, docker: await dockerClient(DOCKER_SOCK, d.transport), onChange: () => changes++ },
  );
  try {
    assert.equal((await startUpdate(h, { server: 'dns2' })).status, 202);
    await eventually(async () => assert.equal((await updateOf(h, 'dns2'))?.state, 'failed'));
    const update = await updateOf(h, 'dns2');
    assert.equal(update?.method, 'docker');
    assert.match(String(update?.error), /Container "agh-heron" not found/);
    assert.ok(changes >= 1, 'onChange is called');
    assertNoAdGuardOrWebhook(h);
  } finally {
    await h.app.close();
  }
});

// ---------------------------------------------------------------- #50 R-3 (AC-3): no overlapping Docker runs

test('AC-3 (R-3): a Docker update still in flight after the 10-minute timeout blocks new updates with 409 until it settles', async () => {
  // The first Docker request (inspect of agh-falcon) is answered only when the test says so; later ones never.
  const gate = deferred<DockerRes>();
  let first = true;
  const d = dockerTransport(() => {
    if (!first) return never();
    first = false;
    return gate.promise;
  });
  const h = await harness(
    [
      { id: 'dns1', name: 'Falcon', info: docker(), updateContainer: 'agh-falcon' },
      { id: 'dns2', name: 'Heron', info: docker(), updateContainer: 'agh-heron' },
    ],
    { latestRelease: CHANNEL, docker: await dockerClient(DOCKER_SOCK, d.transport) },
  );
  try {
    assert.equal((await startUpdate(h, { server: 'dns1' })).status, 202);
    await eventually(() => assert.equal(d.requests.length, 1, JSON.stringify(d.requests)));

    // The 10-minute limit marks the update failed while Docker is still working on it.
    h.clock.advance(TEN_MINUTES);
    h.updater.observe();
    const timedOut = await updateOf(h, 'dns1');
    assert.equal(timedOut?.state, 'failed');
    assert.equal(timedOut?.error, 'Timeout');

    for (const server of ['dns1', 'dns2']) {
      const res = await startUpdate(h, { server, force: true });
      assert.equal(res.status, 409, `start for ${server} while the Docker run is in flight`);
      assert.equal(typeof res.body.error, 'string');
    }
    await flush();
    assert.equal(d.requests.length, 1, `no second Docker run: ${JSON.stringify(d.requests)}`);
    await assertField(h, 'dns2', 'update', null);
    assert.equal((await updateOf(h, 'dns1'))?.state, 'failed', 'the refused start does not reset the failed state');

    // The first run settles (Docker finally answers); now a new update can be started.
    gate.resolve({ status: 404, body: JSON.stringify({ message: 'No such container: agh-falcon' }) });
    await flush();
    const res = await startUpdate(h, { server: 'dns2' });
    assert.equal(res.status, 202);
    assert.equal((await updateOf(h, 'dns2'))?.state, 'running');
    await eventually(() => assert.ok(d.requests.some((r) => r.includes('/containers/agh-heron/json')), JSON.stringify(d.requests)));
    assertNoAdGuardOrWebhook(h);
  } finally {
    await h.app.close();
  }
});
