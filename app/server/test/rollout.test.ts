import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify, { type FastifyInstance } from 'fastify';
import type { AdGuardClient } from '../src/adguard/client.ts';
import type { AgStatus, AgVersionInfo } from '../src/adguard/types.ts';
import { DockerClient, type DockerRequest, type DockerResponse } from '../src/docker.ts';
import { HttpError } from '../src/http.ts';
import { OverviewBuilder } from '../src/overview.ts';
import type { Poller, ServerState } from '../src/poller.ts';
import type { DnsProbeResult } from '../src/probe/dns.ts';
import { registerApi } from '../src/routes/api.ts';
import type { Readiness, Rollout as RolloutClass } from '../src/rollout.ts';
import { IMAGE_RECHECK_MS, Updater } from '../src/update.ts';
// ------------------------------------------------------------------------------------------------------------------
// Public interface fixed by these tests (ticket #54). Everything else is up to the implementation.
//
// app/server/src/rollout.ts (new; loaded with a dynamic import so the readiness tests report assertion failures)
//   export type Readiness = 'current' | 'ready' | 'waiting' | 'unmanaged';
//   export function rolloutOffer(
//     servers: ReadonlyArray<{ id: string; isOrigin: boolean; readiness: Readiness; updateAvailable: string | null }>,
//   ): { target: string; servers: string[]; excluded: string[] } | null;
//     Pure. `servers` is in configured order (the shape is a subset of serverSummary(), so the overview can pass its
//     server list). null unless at least one server is 'ready' and none is 'waiting'. servers = ids of the 'ready'
//     servers, non-origin ones in configured order, the origin last; excluded = ids of the 'unmanaged' servers (in
//     configured order); target = the highest `updateAvailable` (semver, compareVersions) among the 'ready' servers.
//
//   export interface RolloutState  { state: 'running' | 'done' | 'failed'; target: string; startedAt: number;
//                                    finishedAt?: number; error?: string; steps: RolloutStep[] }
//   export interface RolloutStep   { server: string; name: string; method: string; from: string; to?: string;
//                                    state: 'pending' | 'updating' | 'verifying' | 'done' | 'failed' | 'skipped';
//                                    error?: string; checks?: { api: boolean | null; version: boolean | null;
//                                    protection: boolean | null; dns: boolean | null }; passes?: number }
//   export class Rollout {
//     constructor(poller: Poller, updater: Updater, options?: {
//       now?: () => number;                                    // clock in ms, default Date.now
//       sleep?: (ms: number) => Promise<void>;                 // default: an unref()'d setTimeout
//       probeDns?: (address: string, domain: string) => Promise<DnsProbeResult>;  // default probeDns (probe/dns.ts)
//       readStatus?: (s: ServerState) => Promise<AgStatus>;    // fresh status read, default s.client.status()
//       onChange?: () => void;                                 // called after state changes (index.ts publishes)
//     });
//       No side effects in the constructor (no I/O, no timers, no poller event listeners).
//     get state(): RolloutState | null;      // null until the first start; a finished run stays until the next start
//     start(): { ok: true } | { ok: false; status: 409; error: string };
//       Synchronous pre-checks (409 + error naming the first problem, nothing started, state unchanged):
//       a rollout or single update is running; no rollout is offered; a configured server is offline (`online`) or its
//       last DNS probe (`ServerState.dns.ok`) failed. Otherwise sets state 'running' with one 'pending' step per
//       included server in offer order and runs in the background. The run only waits through the injected `sleep`
//       (the tests advance a virtual clock in it and resolve it at once; no real timers) and must not depend on poller
//       events. Per step: updater.start(id); wait (sleep) until ServerState.update is 'done' or 'failed' (the tests call
//       updater.observe() inside every sleep, like index.ts does on every poll); then verification rounds, 5 s apart:
//       one readStatus(s) and one probeDns(cfg.dnsAddress ?? hostname of cfg.url, config.dnsProbeDomain) per round;
//       api = read succeeded && running === true, version = version !== step.from, protection = protection_enabled
//       === ServerState.status.protection_enabled at the start of the step, dns = probe ok. 3 consecutive successful
//       rounds -> step 'done' (to = the reported version); not reached 3 min after the update was reported done ->
//       step 'failed'. A failed step: error names the server and what failed, later steps 'skipped' (no update call),
//       rollout 'failed' with the same error and finishedAt.
//
// app/server/src/overview.ts
//   new OverviewBuilder(poller, stats?, rollout?: Rollout). build() gains `rolloutOffer` (rolloutOffer() of the
//   server summaries) and `rollout` (rollout?.state ?? null). serverSummary() gains `readiness: Readiness` and
//   `imageCheckError?: string` (absent or null when not set).
// app/server/src/routes/api.ts
//   Deps gains `rollout?: Rollout`. GET /api/servers gains `rollout` (state or null) and readiness per server.
//   POST /api/actions/update-all -> rollout.start(): 202 (not waiting for the run) or 409 { error }.
//   POST /api/actions/update -> 409 { error } while rollout.state.state === 'running' (otherwise unchanged).
//   POST /api/actions/update-check additionally repeats the image lookup (below) for every 'docker' server with an
//   available update (after the version recheck and the release channel), before the overview is refreshed.
//
// Image lookup (AC-1/AC-8), through the DockerClient given to the Updater (`new Updater(poller, { docker })`):
//   GET /containers/<container>/json -> `Image` (id) and `Config.Image` (reference); GET /images/<Image>/json ->
//   `RepoDigests`; GET /distribution/<reference>/json -> `Descriptor.digest`. Digest among the RepoDigests (the part
//   after '@') -> 'waiting', else 'ready'; a failing lookup -> 'ready' with imageCheckError = the error text. GET only,
//   never a pull. The fake Docker below accepts an API version prefix and percent-encoded paths.
// ------------------------------------------------------------------------------------------------------------------

type RolloutModule = typeof import('../src/rollout.ts');
const loadRollout = (): Promise<RolloutModule> => import('../src/rollout.ts');

const CURRENT = 'v0.107.59';
const OLDER = 'v0.107.58';
const TARGET = 'v0.107.61';
const NEWER = 'v0.107.62';
const CHANNEL_URL = 'https://release.example.test/adguardhome/release/version.json';
const PROBE_DOMAIN = 'probe.example.test';
const DOCKER_SOCK = 'unix:///var/run/docker.sock';
const T0 = Date.UTC(2026, 11, 11, 10, 0, 0);
/** How long a server is unreachable after its update was triggered (virtual time). */
const RESTART_MS = 15_000;
const VERIFY_WINDOW_MS = 3 * 60_000;
const ROUND_GAP_MS = 5_000;
/** Safety net: an implementation that never finishes stops getting its sleeps resolved after this many. */
const MAX_SLEEPS = 20_000;

/** AdGuard reports a newer version and can update itself (method 'adguard'). */
const native = (newVersion = TARGET): AgVersionInfo => ({ disabled: false, new_version: newVersion, can_autoupdate: true });
/** The official Docker image disables the built-in check; the release channel decides. */
const dockerInfo = (): AgVersionInfo => ({ disabled: true });

function status(version: string, over: Partial<AgStatus> = {}): AgStatus {
  return { dns_addresses: ['192.0.2.1'], dns_port: 53, http_port: 80, protection_enabled: true, running: true, version, ...over };
}

// ---------------------------------------------------------------- fake world (no network, virtual time)

/** What a server does after its update was triggered. */
interface After {
  /** /control/update rejects with this error (the update becomes 'failed'). */
  beginError?: Error;
  /** Version reported after the restart; default: the version the update was started for. */
  version?: string;
  /** `running` after the restart; default true. */
  running?: boolean;
  /** `protection_enabled` after the restart; default: as before. */
  protection?: boolean;
  /** The poller sees the new version once, then the API is unreachable (fresh reads always fail after the restart). */
  crash?: boolean;
  /** The poller sees the new version once, then the server reports the old version again (AdGuard rolled back). */
  rollback?: boolean;
  /** Overrides for the k-th fresh status read (1-based) while the server's step is 'verifying'. */
  read?: (k: number) => Partial<AgStatus>;
  /** Result of the k-th DNS probe (1-based) while the server's step is 'verifying'; default true. */
  dns?: (k: number) => boolean;
}

interface Srv {
  id: string;
  name: string;
  /** Running version before the update; default CURRENT. */
  version?: string;
  info?: AgVersionInfo;
  online?: boolean;
  /** Result of the poller's last DNS probe (ServerState.dns.ok); default true. */
  dnsOk?: boolean;
  /** protection_enabled before the update; default true. */
  protection?: boolean;
  dnsAddress?: string;
  updateUrl?: string;
  updateContainer?: string;
  after?: After;
}

interface HarnessOptions {
  /** Origin server id; default the first server. */
  origin?: string;
  latestRelease?: string;
  /** Version the release channel answers; default TARGET. */
  channel?: string;
  /** Docker transport for the Updater's DockerClient. */
  docker?: (req: DockerRequest) => Promise<DockerResponse>;
  /** getOverview returns a cached overview that only deps.refresh() rebuilds (like index.ts). */
  cachedOverview?: boolean;
  /** Passed to the Updater as `onChange`. */
  onChange?: () => void;
}

interface Begin {
  server: string;
  at: number;
  /** States of the rollout steps when the update trigger was called. */
  steps: string[] | null;
}

interface ProbeCall {
  server: string;
  address: string;
  domain: string;
  at: number;
  ok: boolean;
}

interface Snapshot {
  server: string;
  /** Number of completed verification rounds (fresh reads and probes) of this server. */
  round: number;
  state: string;
  checks: unknown;
  passes: unknown;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function harness(srvs: Srv[], opts: HarnessOptions = {}) {
  const clock = {
    t: T0,
    now: () => clock.t,
  };
  const channel = { version: opts.channel ?? TARGET, calls: 0 };
  const begins: Begin[] = [];
  const probes: ProbeCall[] = [];
  const reads: Array<{ server: string; at: number }> = [];
  const snapshots: Snapshot[] = [];
  /** Every view of a 'verifying' step taken at a sleep. */
  const verifyingViews: Array<Record<string, unknown>> = [];
  const trigger = new Map<string, number>();
  const newVersion = new Map<string, string>();
  const seenUp = new Set<string>();
  const verifyReads = new Map<string, number>();
  const verifyProbes = new Map<string, number>();
  const lastSnapshot = new Map<string, number>();
  let rollout: RolloutClass | undefined;
  let sleeps = 0;

  const def = (id: string) => srvs.find((x) => x.id === id)!;
  const stepOf = (id: string) => rollout?.state?.steps.find((st) => st.server === id);
  const verifying = (id: string) => stepOf(id)?.state === 'verifying';
  const bump = (m: Map<string, number>, id: string) => {
    const n = (m.get(id) ?? 0) + 1;
    m.set(id, n);
    return n;
  };
  const before = (srv: Srv) => status(srv.version ?? CURRENT, { protection_enabled: srv.protection ?? true });
  const down = (id: string) => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(`connect ECONNREFUSED ${id}`), { code: 'ECONNREFUSED' }) });

  /** A fresh status read (the rollout's own, not the poller's). */
  async function fresh(id: string): Promise<AgStatus> {
    const srv = def(id);
    const k = verifying(id) ? bump(verifyReads, id) : 0;
    reads.push({ server: id, at: clock.t });
    const t = trigger.get(id);
    if (t === undefined) return before(srv);
    const a = srv.after ?? {};
    if (clock.t < t + RESTART_MS || a.crash) throw down(id);
    const version = a.rollback ? (srv.version ?? CURRENT) : newVersion.get(id)!;
    const base = status(version, { running: a.running ?? true, protection_enabled: a.protection ?? srv.protection ?? true });
    return { ...base, ...(k > 0 && a.read ? a.read(k) : {}) };
  }

  const probeAddress = (srv: Srv) => srv.dnsAddress ?? `${srv.id}.invalid`;

  async function probeDns(address: string, domain: string): Promise<DnsProbeResult> {
    const srv = srvs.find((x) => probeAddress(x) === address);
    const id = srv?.id ?? '?';
    const k = srv && verifying(id) ? bump(verifyProbes, id) : 0;
    let ok = !!srv;
    const t = trigger.get(id);
    if (srv && t !== undefined) {
      if (clock.t < t + RESTART_MS) ok = false;
      else if (k > 0 && srv.after?.dns) ok = srv.after.dns(k);
    }
    probes.push({ server: id, address, domain, at: clock.t, ok });
    return ok ? { ok: true, ms: 3.4, at: clock.t } : { ok: false, error: `queryA ETIMEOUT ${domain}`, at: clock.t };
  }

  const servers = srvs.map((srv) => {
    const client = {
      async beginUpdate() {
        const s = servers.find((x) => x.cfg.id === srv.id)!;
        begins.push({ server: srv.id, at: clock.t, steps: rollout?.state?.steps.map((st) => st.state) ?? null });
        if (srv.after?.beginError) throw srv.after.beginError;
        trigger.set(srv.id, clock.t);
        newVersion.set(srv.id, srv.after?.version ?? s.update?.to ?? TARGET);
        return 'OK';
      },
      async version() {
        if (!srv.info) throw new HttpError(500, '500 Internal Server Error: no version info');
        return srv.info;
      },
      status: () => fresh(srv.id),
    };
    const cfg = {
      id: srv.id,
      name: srv.name,
      url: `http://${srv.id}.invalid`,
      color: '#fff',
      ...(srv.dnsAddress ? { dnsAddress: srv.dnsAddress } : {}),
      ...(srv.updateUrl ? { updateUrl: srv.updateUrl } : {}),
      ...(srv.updateContainer ? { updateContainer: srv.updateContainer } : {}),
    };
    const dnsOk = srv.dnsOk ?? true;
    const state = {
      cfg,
      client: client as unknown as AdGuardClient,
      online: srv.online ?? true,
      ...(srv.online === false ? { error: 'connect ECONNREFUSED' } : {}),
      dnsSamples: [],
      dns: dnsOk ? { ok: true, ms: 4, at: T0 } : { ok: false, error: `queryA ETIMEOUT ${PROBE_DOMAIN}`, at: T0 },
      status: before(srv),
      ...(srv.info ? { version: srv.info } : {}),
    };
    return state as unknown as ServerState;
  });

  const config = {
    servers: servers.map((s) => s.cfg),
    origin: opts.origin ?? 'auto',
    updateCheckUrl: CHANNEL_URL,
    pollInterval: 10,
    querylogPollInterval: 5,
    historyRawDays: 7,
    historyHourlyDays: 365,
    dnsProbeDomain: PROBE_DOMAIN,
    dnsProbeInterval: 60,
    dataDir: './.data',
    port: 0,
    logLevel: 'silent',
  };
  const originId = opts.origin ?? servers[0].cfg.id;
  const fakePoller = {
    servers,
    config,
    sync: { configured: false, reachable: false },
    latestRelease: opts.latestRelease,
    server: (id: string) => servers.find((s) => s.cfg.id === id),
    originId: () => originId,
    serverIdFor: () => undefined,
    async refreshNow() {},
    async triggerSync() {
      throw new Error('AdGuard Home Sync is not configured');
    },
  };
  const poller = fakePoller as unknown as Poller;

  const fakeFetch = async (input: string | URL | Request): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === CHANNEL_URL) {
      channel.calls++;
      return json(200, { version: channel.version, announcement: `AdGuard Home ${channel.version} is now available!` });
    }
    return new Response('', { status: 200 });
  };

  const docker = opts.docker ? new DockerClient(DOCKER_SOCK, { transport: opts.docker }) : undefined;
  const updater = new Updater(poller, {
    fetch: fakeFetch as typeof fetch,
    now: clock.now,
    ...(docker ? { docker } : {}),
    ...(opts.onChange ? { onChange: opts.onChange } : {}),
  });

  /** What the poller would see at the current virtual time (it keeps the last status while a server is down). */
  function pollerTick() {
    for (const s of servers) {
      const id = s.cfg.id;
      const t = trigger.get(id);
      if (t === undefined) continue;
      const srv = def(id);
      const a = srv.after ?? {};
      if (clock.t < t + RESTART_MS || (a.crash && seenUp.has(id))) {
        s.online = false;
        s.error = `connect ECONNREFUSED ${id}`;
        continue;
      }
      const version = a.rollback && seenUp.has(id) ? (srv.version ?? CURRENT) : newVersion.get(id)!;
      s.status = status(version, { running: a.running ?? true, protection_enabled: a.protection ?? srv.protection ?? true });
      s.online = true;
      s.error = undefined;
      seenUp.add(id);
    }
  }

  function snapshotTick() {
    for (const st of rollout?.state?.steps ?? []) {
      if (st.state !== 'verifying') continue;
      verifyingViews.push(structuredClone({ ...st }) as Record<string, unknown>);
      const r = verifyReads.get(st.server) ?? 0;
      const p = verifyProbes.get(st.server) ?? 0;
      if (r === p && r > (lastSnapshot.get(st.server) ?? 0)) {
        lastSnapshot.set(st.server, r);
        snapshots.push({ server: st.server, round: r, state: st.state, checks: structuredClone(st.checks), passes: st.passes });
      }
    }
  }

  const pause = { when: (() => false) as () => boolean, released: false, hit: deferred<void>(), gate: deferred<void>() };

  async function sleep(ms: number): Promise<void> {
    if (++sleeps > MAX_SLEEPS) return new Promise<void>(() => undefined);
    if (!pause.released && pause.when()) {
      pause.hit.resolve();
      await pause.gate.promise;
    }
    clock.t += Math.max(0, Number(ms) || 0);
    pollerTick();
    updater.observe();
    snapshotTick();
    await new Promise<void>((r) => setImmediate(r));
  }

  const { Rollout } = await loadRollout();
  rollout = new Rollout(poller, updater, {
    now: clock.now,
    sleep,
    probeDns,
    readStatus: (s: ServerState) => fresh(s.cfg.id),
  });
  const builder = new OverviewBuilder(poller, undefined, rollout);
  let cached = builder.build(clock.now());

  const app: FastifyInstance = Fastify();
  await registerApi(app, {
    poller,
    overview: builder,
    stats: {} as never,
    getOverview: () => (opts.cachedOverview ? cached : builder.build(clock.now())),
    refresh: async () => {
      cached = builder.build(clock.now());
    },
    subscribe: () => () => undefined,
    updater,
    rollout,
  });
  await app.ready();

  return {
    app,
    clock,
    channel,
    poller: fakePoller,
    servers,
    updater,
    rollout,
    begins,
    probes,
    reads,
    snapshots,
    verifyingViews,
    sleeps: () => sleeps,
    beginIds: () => begins.map((b) => b.server),
    /** Holds the run inside its next sleep at which `when()` is true, until release(). */
    pauseWhen(when: () => boolean) {
      pause.when = when;
      return pause.hit.promise;
    },
    release() {
      pause.released = true;
      pause.gate.resolve();
    },
    serverState: (id: string) => servers.find((s) => s.cfg.id === id)!,
  };
}

type Harness = Awaited<ReturnType<typeof harness>>;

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

async function post(h: Harness, url: string, payload?: object) {
  const res = await withinMs(h.app.inject({ method: 'POST', url, ...(payload ? { payload } : {}) }), 3000, `POST ${url}`);
  let body: Record<string, unknown> = {};
  try {
    body = res.json() as Record<string, unknown>;
  } catch {
    // empty body
  }
  return { status: res.statusCode, body };
}

type Summary = Record<string, unknown> & { id: string };
type Step = Record<string, unknown> & { server: string; state: string };
type RolloutView = (Record<string, unknown> & { state: string; steps: Step[] }) | null;

async function getJson(h: Harness, url: string) {
  const res = await h.app.inject({ method: 'GET', url });
  assert.equal(res.statusCode, 200, `GET ${url}`);
  return res.json() as Record<string, unknown>;
}

async function overview(h: Harness) {
  const o = await getJson(h, '/api/overview');
  return o as { servers: Summary[]; rolloutOffer: unknown; rollout: RolloutView } & Record<string, unknown>;
}

async function serversList(h: Harness) {
  const o = await getJson(h, '/api/servers');
  return o as { servers: Summary[]; rollout: RolloutView } & Record<string, unknown>;
}

const byId = (list: Summary[], id: string) => {
  const s = list.find((x) => x.id === id);
  assert.ok(s, `server ${id} missing in ${JSON.stringify(list.map((x) => x.id))}`);
  return s;
};

/** Asserts readiness (and imageCheckError) of one server in /api/overview and /api/servers. */
async function assertReadiness(h: Harness, id: string, readiness: Readiness, imageCheckError?: RegExp) {
  for (const [url, list] of [
    ['/api/overview', (await overview(h)).servers],
    ['/api/servers', (await serversList(h)).servers],
  ] as const) {
    const s = byId(list, id);
    assert.equal(s.readiness, readiness, `${url} ${id}.readiness`);
    if (imageCheckError) {
      assert.equal(typeof s.imageCheckError, 'string', `${url} ${id}.imageCheckError is set`);
      assert.match(s.imageCheckError as string, imageCheckError, `${url} ${id}.imageCheckError`);
    } else {
      assert.ok(s.imageCheckError === undefined || s.imageCheckError === null, `${url} ${id}.imageCheckError must not be set: ${JSON.stringify(s.imageCheckError)}`);
    }
  }
}

/** Lets the run go on until it is no longer 'running' (real-time guard; the virtual clock moves in the sleeps). */
async function runToEnd(h: Harness, ms = 10_000) {
  const end = Date.now() + ms;
  while (h.rollout.state?.state === 'running') {
    if (Date.now() > end || h.sleeps() > MAX_SLEEPS) {
      assert.fail(`the rollout did not finish (sleeps: ${h.sleeps()}, virtual time +${(h.clock.t - T0) / 1000} s): ${JSON.stringify(h.rollout.state)}`);
    }
    await new Promise((r) => setImmediate(r));
  }
}

async function startRollout(h: Harness) {
  const res = await post(h, '/api/actions/update-all');
  assert.equal(res.status, 202, `update-all: ${JSON.stringify(res.body)}`);
  return res;
}

const pick = (o: Record<string, unknown>, keys: string[]) => Object.fromEntries(keys.filter((k) => k in o).map((k) => [k, o[k]]));
const ALL_OK = { api: true, version: true, protection: true, dns: true };

/** Three healthy native servers; Heron (dns2) is the origin, so the order is Falcon, Ibis, Heron. */
function trio(over: Partial<Record<'dns1' | 'dns2' | 'dns3', Partial<Srv>>> = {}): Srv[] {
  return [
    { id: 'dns1', name: 'Falcon', info: native(), dnsAddress: '192.0.2.53', ...over.dns1 },
    { id: 'dns2', name: 'Heron', version: OLDER, info: native(), protection: false, ...over.dns2 },
    { id: 'dns3', name: 'Ibis', info: native(), dnsAddress: '[2001:db8::53]:5353', after: { version: NEWER }, ...over.dns3 },
  ];
}
const ORDER = ['dns1', 'dns3', 'dns2'];

// ---------------------------------------------------------------- fake Docker Engine (image lookup)

interface FakeImage {
  id: string;
  tags: string[];
  repoDigests: string[];
}

interface FakeContainer {
  name: string;
  /** Config.Image, the reference the container was created from. */
  ref: string;
  /** Id of the image the container runs. */
  image: string;
}

type RegistryAnswer = string | { status: number; body: string };

/** Adds ':latest' to a reference without tag and drops a default 'docker.io/' prefix. */
function normaliseRef(ref: string): string {
  const r = ref.replace(/^docker\.io\//, '');
  const last = r.slice(r.lastIndexOf('/') + 1);
  return last.includes(':') ? r : `${r}:latest`;
}

const digest = (seed: string) => `sha256:${seed.repeat(32).slice(0, 60)}6da8`;
const imageId = (seed: string) => `sha256:${seed.repeat(64).slice(0, 64)}`;

function fakeDocker(containers: FakeContainer[], images: FakeImage[], registry: Record<string, RegistryAnswer>) {
  const calls: string[] = [];
  const state = { unreachable: undefined as undefined | { code: string; message: string } };
  const ok = (status: number, body: unknown) => ({ status, body: typeof body === 'string' ? body : JSON.stringify(body) });

  async function transport(req: DockerRequest): Promise<DockerResponse> {
    const method = req.method.toUpperCase();
    const url = new URL(req.path, 'http://docker');
    const path = decodeURIComponent(url.pathname).replace(/^\/v\d+(\.\d+)?(?=\/)/, '');
    calls.push(`${method} ${path}`);
    if (state.unreachable) {
      throw Object.assign(new Error(state.unreachable.message), { code: state.unreachable.code, errno: -1, syscall: 'connect' });
    }
    let m: RegExpMatchArray | null;
    if (method === 'GET' && (path === '/_ping' || path === '/version')) return ok(200, path === '/_ping' ? 'OK' : { ApiVersion: '1.47' });
    if (method === 'GET' && (m = path.match(/^\/distribution\/(.+)\/json$/))) {
      const answer = registry[normaliseRef(m[1])];
      if (answer === undefined) return ok(404, { message: 'manifest unknown: manifest unknown' });
      if (typeof answer !== 'string') return answer;
      return ok(200, {
        Descriptor: { mediaType: 'application/vnd.oci.image.index.v1+json', digest: answer, size: 8422 },
        Platforms: [
          { architecture: 'amd64', os: 'linux' },
          { architecture: 'arm64', os: 'linux', variant: 'v8' },
        ],
      });
    }
    if (method === 'GET' && (m = path.match(/^\/containers\/([^/]+)\/json$/))) {
      const c = containers.find((x) => x.name === m![1]);
      if (!c) return ok(404, { message: `No such container: ${m[1]}` });
      const id = `${c.name.replace(/[^a-f0-9]/g, 'a')}${'4f1c'.repeat(16)}`.slice(0, 64);
      return ok(200, {
        Id: id,
        Name: `/${c.name}`,
        Image: c.image,
        State: { Status: 'running', Running: true },
        Config: { Hostname: id.slice(0, 12), Image: c.ref, Env: ['TZ=Europe/Berlin'] },
        HostConfig: { NetworkMode: 'bridge' },
      });
    }
    if (method === 'GET' && (m = path.match(/^\/images\/(.+)\/json$/))) {
      const key = m[1];
      const img = key.startsWith('sha256:') ? images.find((i) => i.id === key) : images.find((i) => i.tags.map(normaliseRef).includes(normaliseRef(key)));
      if (!img) return ok(404, { message: `No such image: ${key}` });
      return ok(200, { Id: img.id, RepoTags: img.tags, RepoDigests: img.repoDigests, Architecture: 'amd64', Os: 'linux' });
    }
    return ok(500, { message: `fake docker: unexpected request ${method} ${req.path}` });
  }

  return {
    transport,
    calls,
    state,
    registry,
    distributionCalls: () => calls.filter((c) => c.startsWith('GET /distribution/')),
    nonGet: () => calls.filter((c) => !c.startsWith('GET ')),
  };
}

function assertNoPull(d: ReturnType<typeof fakeDocker>) {
  assert.deepEqual(d.nonGet(), [], 'the image lookup only reads (no pull, nothing created or changed)');
  assert.ok(!d.calls.some((c) => c.includes('/images/create')), 'no pull');
}

// ---------------------------------------------------------------- AC-1

test('AC-1: the registry digest decides per docker server: not among the RepoDigests of the running image -> ready, among them -> waiting, failing lookup -> ready with imageCheckError', async () => {
  const falconOld = imageId('a1');
  const falconPulled = imageId('c3');
  const heronImg = imageId('b2');
  const ibisImg = imageId('d4');
  const d = fakeDocker(
    [
      { name: 'agh-falcon', ref: 'adguard/adguardhome:latest', image: falconOld },
      { name: 'agh-heron', ref: 'adguard/adguardhome:edge', image: heronImg },
      { name: 'agh-ibis', ref: 'registry.example.test:5000/adguard/adguardhome:v0.107', image: ibisImg },
    ],
    [
      { id: falconOld, tags: [], repoDigests: [`adguard/adguardhome@${digest('11')}`] },
      // The new image was already pulled by hand: the tag points to it, but the container still runs the old one.
      { id: falconPulled, tags: ['adguard/adguardhome:latest'], repoDigests: [`adguard/adguardhome@${digest('22')}`] },
      {
        id: heronImg,
        tags: ['adguard/adguardhome:edge'],
        repoDigests: [`registry.example.test/mirror/adguardhome@${digest('44')}`, `adguard/adguardhome@${digest('33')}`],
      },
      { id: ibisImg, tags: ['registry.example.test:5000/adguard/adguardhome:v0.107'], repoDigests: [`registry.example.test:5000/adguard/adguardhome@${digest('55')}`] },
    ],
    {
      'adguard/adguardhome:latest': digest('22'),
      'adguard/adguardhome:edge': digest('33'),
      // registry.example.test:5000/adguard/adguardhome:v0.107 is unknown -> 404 manifest unknown
    },
  );
  const h = await harness(
    [
      { id: 'dns1', name: 'Falcon', info: dockerInfo(), updateContainer: 'agh-falcon' },
      { id: 'dns2', name: 'Heron', info: dockerInfo(), updateContainer: 'agh-heron' },
      { id: 'dns3', name: 'Ibis', info: dockerInfo(), updateContainer: 'agh-ibis' },
    ],
    { latestRelease: TARGET, channel: TARGET, docker: d.transport },
  );
  try {
    const res = await post(h, '/api/actions/update-check');
    assert.equal(res.status, 200);

    await assertReadiness(h, 'dns1', 'ready');
    await assertReadiness(h, 'dns2', 'waiting');
    await assertReadiness(h, 'dns3', 'ready', /manifest unknown/);

    const asked = d.distributionCalls().map((c) => normaliseRef(c.replace(/^GET \/distribution\//, '').replace(/\/json$/, ''))).sort();
    assert.deepEqual(
      [...new Set(asked)],
      ['adguard/adguardhome:edge', 'adguard/adguardhome:latest', 'registry.example.test:5000/adguard/adguardhome:v0.107'],
      `the registry is asked for each container's own reference: ${JSON.stringify(d.calls)}`,
    );
    assertNoPull(d);
  } finally {
    await h.app.close();
  }
});

for (const [label, setup, expected] of [
  [
    'the socket proxy denies the distribution endpoint (403)',
    (d: ReturnType<typeof fakeDocker>) => {
      d.registry['adguard/adguardhome:latest'] = {
        status: 403,
        body: '<html><body><h1>403 Forbidden</h1>\nRequest forbidden by administrative rules.\n</body></html>\n',
      };
    },
    /403|forbidden/i,
  ],
  [
    'Docker is unreachable',
    (d: ReturnType<typeof fakeDocker>) => {
      d.state.unreachable = { code: 'ECONNREFUSED', message: 'connect ECONNREFUSED /var/run/docker.sock' };
    },
    /ECONNREFUSED/,
  ],
] as const) {
  test(`AC-1: when the image lookup fails (${label}) the server is ready with imageCheckError, and nothing is pulled`, async () => {
    const img = imageId('a1');
    const d = fakeDocker(
      [{ name: 'adguardhome', ref: 'adguard/adguardhome:latest', image: img }],
      [{ id: img, tags: ['adguard/adguardhome:latest'], repoDigests: [`adguard/adguardhome@${digest('11')}`] }],
      { 'adguard/adguardhome:latest': digest('11') },
    );
    setup(d);
    const h = await harness(
      [
        { id: 'dns1', name: 'Falcon', info: native() },
        { id: 'dns2', name: 'Heron', info: dockerInfo(), updateContainer: 'adguardhome' },
      ],
      { latestRelease: TARGET, docker: d.transport },
    );
    try {
      assert.equal((await post(h, '/api/actions/update-check')).status, 200);
      await assertReadiness(h, 'dns2', 'ready', expected);
      await assertReadiness(h, 'dns1', 'ready');
      assert.ok(d.calls.length > 0, 'Docker was asked');
      assertNoPull(d);
      // A failing check never locks the user out: the rollout is offered.
      assert.deepEqual((await overview(h)).rolloutOffer, { target: TARGET, servers: ['dns2', 'dns1'], excluded: [] });
    } finally {
      await h.app.close();
    }
  });
}

// ---------------------------------------------------------------- AC-2

test('AC-2: readiness is current without a newer version, ready for adguard/webhook and unmanaged for method null, in /api/overview and /api/servers', async () => {
  const h = await harness(
    [
      { id: 'dns1', name: 'Falcon', info: native(TARGET) },
      { id: 'dns2', name: 'Heron', info: dockerInfo(), updateUrl: 'http://watchtower.example.test:8080/v1/update' },
      { id: 'dns3', name: 'Ibis', info: dockerInfo() },
      { id: 'dns4', name: 'Jay', info: native(CURRENT) },
      { id: 'dns5', name: 'Kite', version: TARGET, info: dockerInfo() },
      { id: 'dns6', name: 'Lark', version: TARGET, info: dockerInfo(), updateUrl: 'http://watchtower-lark.example.test:8080/v1/update' },
    ],
    { latestRelease: TARGET },
  );
  try {
    await assertReadiness(h, 'dns1', 'ready');
    await assertReadiness(h, 'dns2', 'ready');
    await assertReadiness(h, 'dns3', 'unmanaged');
    await assertReadiness(h, 'dns4', 'current');
    await assertReadiness(h, 'dns5', 'current');
    await assertReadiness(h, 'dns6', 'current');
  } finally {
    await h.app.close();
  }
});

test('AC-2: readiness follows the available version: no release known -> current, a newer channel version -> ready / unmanaged', async () => {
  const h = await harness(
    [
      { id: 'dns1', name: 'Falcon', info: dockerInfo(), updateUrl: 'http://watchtower.example.test:8080/v1/update' },
      { id: 'dns2', name: 'Heron', info: dockerInfo() },
    ],
    { channel: NEWER },
  );
  try {
    await assertReadiness(h, 'dns1', 'current');
    await assertReadiness(h, 'dns2', 'current');
    assert.equal((await post(h, '/api/actions/update-check')).status, 200);
    await assertReadiness(h, 'dns1', 'ready');
    await assertReadiness(h, 'dns2', 'unmanaged');
  } finally {
    await h.app.close();
  }
});

// ---------------------------------------------------------------- AC-3

const sv = (id: string, readiness: Readiness, updateAvailable: string | null, isOrigin = false) => ({ id, isOrigin, readiness, updateAvailable });

test('AC-3: rolloutOffer is null unless at least one server is ready and none is waiting', async () => {
  const { rolloutOffer } = await loadRollout();
  assert.equal(rolloutOffer([sv('dns1', 'current', null, true), sv('dns2', 'current', null)]), null, 'nothing to update');
  assert.equal(rolloutOffer([sv('dns1', 'ready', TARGET, true), sv('dns2', 'waiting', TARGET)]), null, 'one server waits for its image');
  assert.equal(rolloutOffer([sv('dns1', 'waiting', TARGET, true), sv('dns2', 'ready', TARGET), sv('dns3', 'unmanaged', TARGET)]), null);
  assert.equal(rolloutOffer([sv('dns1', 'unmanaged', TARGET, true), sv('dns2', 'current', null)]), null, 'only unmanaged servers');
  assert.equal(rolloutOffer([]), null);
});

test('AC-3: the offer lists the ready servers with non-origin servers in configured order and the origin last, unmanaged servers as excluded', async () => {
  const { rolloutOffer } = await loadRollout();
  assert.deepEqual(
    rolloutOffer([sv('dns1', 'ready', TARGET, true), sv('dns2', 'ready', TARGET), sv('dns3', 'ready', TARGET)]),
    { target: TARGET, servers: ['dns2', 'dns3', 'dns1'], excluded: [] },
  );
  assert.deepEqual(
    rolloutOffer([
      sv('dns1', 'ready', TARGET),
      sv('dns2', 'unmanaged', TARGET),
      sv('dns3', 'ready', TARGET, true),
      sv('dns4', 'current', null),
      sv('dns5', 'ready', TARGET),
      sv('dns6', 'unmanaged', NEWER),
    ]),
    { target: TARGET, servers: ['dns1', 'dns5', 'dns3'], excluded: ['dns2', 'dns6'] },
  );
  // The origin is not included (current): order stays configured order.
  assert.deepEqual(rolloutOffer([sv('dns1', 'current', null, true), sv('dns2', 'ready', TARGET), sv('dns3', 'ready', TARGET)]), {
    target: TARGET,
    servers: ['dns2', 'dns3'],
    excluded: [],
  });
});

test('AC-3: target is the highest available version among the included servers (semver, unmanaged ones do not count)', async () => {
  const { rolloutOffer } = await loadRollout();
  assert.deepEqual(rolloutOffer([sv('dns1', 'ready', 'v0.107.60', true), sv('dns2', 'ready', 'v0.107.61'), sv('dns3', 'unmanaged', 'v0.108.0')]), {
    target: 'v0.107.61',
    servers: ['dns2', 'dns1'],
    excluded: ['dns3'],
  });
  assert.equal(rolloutOffer([sv('dns1', 'ready', 'v0.107.10'), sv('dns2', 'ready', 'v0.107.9', true)])?.target, 'v0.107.10');
  assert.equal(rolloutOffer([sv('dns1', 'ready', 'v0.107.9', true), sv('dns2', 'ready', 'v0.107.10')])?.target, 'v0.107.10');
});

test('AC-3: /api/overview carries rolloutOffer built from the readiness of all servers, and rollout null before any run', async () => {
  const h = await harness(
    [
      { id: 'dns1', name: 'Falcon', info: native(TARGET) },
      { id: 'dns2', name: 'Heron', info: dockerInfo(), updateUrl: 'http://watchtower.example.test:8080/v1/update' },
      { id: 'dns3', name: 'Ibis', info: dockerInfo() },
      { id: 'dns4', name: 'Jay', info: native('v0.107.60') },
    ],
    { latestRelease: TARGET, origin: 'dns1' },
  );
  try {
    const o = await overview(h);
    assert.ok('rolloutOffer' in o, '/api/overview has rolloutOffer');
    assert.deepEqual(o.rolloutOffer, { target: TARGET, servers: ['dns2', 'dns4', 'dns1'], excluded: ['dns3'] });
    assert.ok('rollout' in o, '/api/overview has rollout');
    assert.equal(o.rollout, null);
    const s = await serversList(h);
    assert.ok('rollout' in s, '/api/servers has rollout');
    assert.equal(s.rollout, null);
  } finally {
    await h.app.close();
  }
});

// ---------------------------------------------------------------- AC-4

test('AC-4: update-all answers 202 at once with a running rollout whose steps follow the rollout order', async () => {
  const h = await harness(trio(), { latestRelease: TARGET, origin: 'dns2' });
  try {
    const held = h.pauseWhen(() => true);
    h.clock.t += 7_000;
    const startedAt = h.clock.t;
    await startRollout(h);

    for (const [url, r] of [
      ['/api/overview', (await overview(h)).rollout],
      ['/api/servers', (await serversList(h)).rollout],
    ] as const) {
      assert.ok(r, `${url}: rollout is set`);
      assert.equal(r.state, 'running', url);
      assert.equal(r.target, TARGET, url);
      assert.equal(r.startedAt, startedAt, url);
      assert.deepEqual(
        r.steps.map((s) => pick(s, ['server', 'name', 'method', 'from'])),
        [
          { server: 'dns1', name: 'Falcon', method: 'adguard', from: CURRENT },
          { server: 'dns3', name: 'Ibis', method: 'adguard', from: CURRENT },
          { server: 'dns2', name: 'Heron', method: 'adguard', from: OLDER },
        ],
        url,
      );
      assert.ok(['pending', 'updating'].includes(r.steps[0].state), `${url}: first step ${r.steps[0].state}`);
      assert.deepEqual(r.steps.slice(1).map((s) => s.state), ['pending', 'pending'], url);
    }
    assert.ok(h.beginIds().every((id) => id === 'dns1'), `only the first server may have been triggered: ${JSON.stringify(h.beginIds())}`);
    await held;
    h.release();
    await runToEnd(h);
  } finally {
    h.release();
    await h.app.close();
  }
});

test('AC-4: the servers are updated strictly one after the other: the next trigger only after the previous step is done', async () => {
  const h = await harness(trio(), { latestRelease: TARGET, origin: 'dns2' });
  try {
    await startRollout(h);
    await runToEnd(h);
    assert.deepEqual(h.beginIds(), ORDER, 'every included server is triggered exactly once, in rollout order');
    assert.equal(h.begins[1].steps?.[0], 'done', `Ibis was triggered while the Falcon step was ${h.begins[1].steps?.[0]}`);
    assert.deepEqual(h.begins[2].steps?.slice(0, 2), ['done', 'done'], `Heron was triggered while the steps were ${JSON.stringify(h.begins[2].steps)}`);
    // The next trigger comes after the last verification round of the previous server.
    for (let i = 1; i < ORDER.length; i++) {
      const lastProbe = Math.max(...h.probes.filter((p) => p.server === ORDER[i - 1]).map((p) => p.at));
      assert.ok(h.begins[i].at >= lastProbe, `${ORDER[i]} triggered at +${h.begins[i].at - T0} before ${ORDER[i - 1]} was verified (+${lastProbe - T0})`);
    }
  } finally {
    await h.app.close();
  }
});

// ---------------------------------------------------------------- AC-5

test('AC-5: each verified step is done with the reported version, the next one starts, and the rollout ends done with finishedAt', async () => {
  const h = await harness(trio(), { latestRelease: TARGET, origin: 'dns2' });
  try {
    await startRollout(h);
    await runToEnd(h);
    const o = await overview(h);
    const r = o.rollout;
    assert.ok(r);
    assert.equal(r.state, 'done', JSON.stringify(r));
    assert.equal(r.target, TARGET);
    assert.equal(r.startedAt, T0);
    assert.equal(typeof r.finishedAt, 'number');
    assert.ok((r.finishedAt as number) <= h.clock.t && (r.finishedAt as number) >= Math.max(...h.probes.map((p) => p.at)), 'finishedAt is the end of the run');
    assert.ok(!('error' in r) || r.error === undefined || r.error === null, `no error: ${JSON.stringify(r.error)}`);
    assert.deepEqual(
      r.steps.map((s) => pick(s, ['server', 'name', 'method', 'from', 'to', 'state', 'checks', 'passes'])),
      [
        { server: 'dns1', name: 'Falcon', method: 'adguard', from: CURRENT, to: TARGET, state: 'done', checks: ALL_OK, passes: 3 },
        // Ibis came back with an even newer version: `to` is what the server reports.
        { server: 'dns3', name: 'Ibis', method: 'adguard', from: CURRENT, to: NEWER, state: 'done', checks: ALL_OK, passes: 3 },
        // Heron had protection disabled before: still disabled afterwards counts as unchanged.
        { server: 'dns2', name: 'Heron', method: 'adguard', from: OLDER, to: TARGET, state: 'done', checks: ALL_OK, passes: 3 },
      ],
    );
    for (const s of r.steps) assert.ok(!s.error, `${s.server}: no error`);
    assert.deepEqual((await serversList(h)).rollout, r, '/api/servers shows the same rollout');
  } finally {
    await h.app.close();
  }
});

test('AC-5: verification uses fresh status reads and DNS probes of the probe domain, 3 successful rounds at least 5 s apart after the update is done', async () => {
  const h = await harness(trio(), { latestRelease: TARGET, origin: 'dns2' });
  try {
    await startRollout(h);
    await runToEnd(h);
    assert.equal(h.rollout.state?.state, 'done', JSON.stringify(h.rollout.state));
    const address: Record<string, string> = { dns1: '192.0.2.53', dns2: 'dns2.invalid', dns3: '[2001:db8::53]:5353' };
    for (const id of ORDER) {
      const done = h.serverState(id).update;
      assert.equal(done?.state, 'done', `${id}: the update itself is done`);
      const mine = h.probes.filter((p) => p.server === id);
      assert.ok(mine.length >= 3, `${id}: at least 3 DNS probes (got ${mine.length})`);
      for (const p of mine) {
        assert.equal(p.address, address[id], `${id}: probe address`);
        assert.equal(p.domain, PROBE_DOMAIN, `${id}: probe domain`);
      }
      const last3 = mine.slice(-3);
      assert.ok(last3.every((p) => p.ok && p.at >= (done?.finishedAt ?? Infinity)), `${id}: the deciding probes come after the update was done`);
      for (let i = 1; i < 3; i++) {
        const gap = last3[i].at - last3[i - 1].at;
        assert.ok(gap >= ROUND_GAP_MS && gap <= 2 * ROUND_GAP_MS, `${id}: rounds ${gap} ms apart`);
      }
      assert.ok(h.reads.filter((x) => x.server === id && x.at >= (done?.finishedAt ?? Infinity)).length >= 3, `${id}: fresh status reads during verification`);
    }
  } finally {
    await h.app.close();
  }
});

// ---------------------------------------------------------------- AC-6

const VERIFY_FAILURES: Array<{
  label: string;
  after: After;
  error: RegExp;
  notError?: RegExp;
  check: keyof typeof ALL_OK;
}> = [
  { label: 'API unreachable', after: { crash: true }, error: /\bAPI\b|unreachable|not reachable|ECONNREFUSED/i, check: 'api' },
  { label: 'running: false', after: { running: false }, error: /running/i, notError: /DNS|protection/i, check: 'api' },
  { label: 'unchanged version', after: { rollback: true }, error: /version/i, notError: /DNS|protection/i, check: 'version' },
  { label: 'changed protection state', after: { protection: false }, error: /protection/i, notError: /DNS/i, check: 'protection' },
  { label: 'failing DNS probe', after: { dns: () => false }, error: /DNS/i, notError: /protection/i, check: 'dns' },
];

for (const f of VERIFY_FAILURES) {
  test(`AC-6: a verification that does not pass within 3 minutes (${f.label}) fails the step, skips the rest and fails the rollout`, async () => {
    const h = await harness(trio({ dns1: { after: f.after } }), { latestRelease: TARGET, origin: 'dns2' });
    try {
      await startRollout(h);
      await runToEnd(h);
      const r = (await overview(h)).rollout;
      assert.ok(r);
      const [falcon, ibis, heron] = r.steps;
      assert.equal(falcon.state, 'failed', JSON.stringify(r));
      assert.equal(typeof falcon.error, 'string');
      assert.match(falcon.error as string, /Falcon/, 'the error names the server');
      assert.match(falcon.error as string, f.error, `the error says what failed: ${falcon.error}`);
      if (f.notError) assert.doesNotMatch(falcon.error as string, f.notError, `the error blames only what failed: ${falcon.error}`);
      assert.equal((falcon.checks as Record<string, unknown>)?.[f.check], false, `checks.${f.check} of the last round: ${JSON.stringify(falcon.checks)}`);

      assert.deepEqual([ibis.state, heron.state], ['skipped', 'skipped']);
      assert.deepEqual(h.beginIds(), ['dns1'], 'the skipped servers receive no update call');
      assert.equal(h.serverState('dns3').update, undefined);
      assert.equal(h.serverState('dns2').update, undefined);
      assert.ok(!h.probes.some((p) => p.server !== 'dns1'), 'the skipped servers are not touched');

      assert.equal(r.state, 'failed');
      assert.equal(r.error, falcon.error, 'the rollout carries the error of the failed step');
      assert.equal(typeof r.finishedAt, 'number');
      // The window: 3 minutes after the update was reported done (plus at most a few rounds of slack).
      const doneAt = h.serverState('dns1').update?.finishedAt;
      assert.equal(h.serverState('dns1').update?.state, 'done', 'the update itself reached done');
      const window = (r.finishedAt as number) - (doneAt as number);
      assert.ok(window >= VERIFY_WINDOW_MS && window <= VERIFY_WINDOW_MS + 20_000, `failed ${window / 1000} s after the update was done`);
    } finally {
      await h.app.close();
    }
  });
}

test('AC-6: an update that becomes failed fails its step with the update error; later steps are skipped and get no update call', async () => {
  const message = '500 Internal Server Error: update failed: no space left on device';
  const h = await harness(trio({ dns3: { after: { beginError: new HttpError(500, message) } } }), { latestRelease: TARGET, origin: 'dns2' });
  try {
    await startRollout(h);
    await runToEnd(h);
    const r = (await overview(h)).rollout;
    assert.ok(r);
    assert.deepEqual(r.steps.map((s) => s.state), ['done', 'failed', 'skipped'], JSON.stringify(r));
    const ibis = r.steps[1];
    assert.match(ibis.error as string, /Ibis/);
    assert.ok((ibis.error as string).includes('no space left on device'), `the error says what failed: ${ibis.error}`);
    assert.deepEqual(h.beginIds(), ['dns1', 'dns3'], 'Heron receives no update call');
    assert.equal(h.serverState('dns2').update, undefined);
    assert.equal(r.state, 'failed');
    assert.equal(r.error, ibis.error);
    assert.equal(typeof r.finishedAt, 'number');
  } finally {
    await h.app.close();
  }
});

// ---------------------------------------------------------------- AC-7

async function assertNothingStarted(h: Harness) {
  assert.deepEqual(h.beginIds(), [], 'no update was triggered');
  assert.equal(h.rollout.state, null, 'no rollout state');
  assert.equal((await overview(h)).rollout, null);
  assert.equal((await serversList(h)).rollout, null);
}

function assert409(res: { status: number; body: Record<string, unknown> }, names?: RegExp) {
  assert.equal(res.status, 409, JSON.stringify(res.body));
  assert.equal(typeof res.body.error, 'string');
  assert.ok((res.body.error as string).length > 0);
  if (names) assert.match(res.body.error as string, names);
}

test('AC-7: update-all is 409 and starts nothing when no rollout is offered (nothing to update, only unmanaged servers)', async () => {
  const none = await harness(trio({ dns1: { info: native(CURRENT) }, dns2: { info: native(OLDER) }, dns3: { info: native(CURRENT) } }), { latestRelease: CURRENT });
  try {
    assert409(await post(none, '/api/actions/update-all'));
    await assertNothingStarted(none);
  } finally {
    await none.app.close();
  }
  const unmanaged = await harness(
    [
      { id: 'dns1', name: 'Falcon', info: dockerInfo() },
      { id: 'dns2', name: 'Heron', info: dockerInfo() },
    ],
    { latestRelease: TARGET },
  );
  try {
    assert409(await post(unmanaged, '/api/actions/update-all'));
    await assertNothingStarted(unmanaged);
  } finally {
    await unmanaged.app.close();
  }
});

test('AC-7: update-all is 409 while a server waits for its Docker image', async () => {
  const img = imageId('a1');
  const d = fakeDocker(
    [{ name: 'adguardhome', ref: 'adguard/adguardhome:latest', image: img }],
    [{ id: img, tags: ['adguard/adguardhome:latest'], repoDigests: [`adguard/adguardhome@${digest('11')}`] }],
    { 'adguard/adguardhome:latest': digest('11') },
  );
  const h = await harness(
    [
      { id: 'dns1', name: 'Falcon', info: native() },
      { id: 'dns2', name: 'Heron', info: dockerInfo(), updateContainer: 'adguardhome' },
    ],
    { latestRelease: TARGET, docker: d.transport },
  );
  try {
    assert.equal((await post(h, '/api/actions/update-check')).status, 200);
    await assertReadiness(h, 'dns2', 'waiting');
    assert409(await post(h, '/api/actions/update-all'));
    await assertNothingStarted(h);
    assertNoPull(d);
  } finally {
    await h.app.close();
  }
});

test('AC-7: update-all is 409 naming the server when a configured server is offline or its last DNS probe failed', async () => {
  // Ibis is not even part of the rollout (no update), but it must be online.
  const offline = await harness(trio({ dns3: { info: native(CURRENT), online: false } }), { latestRelease: TARGET, origin: 'dns2' });
  try {
    assert409(await post(offline, '/api/actions/update-all'), /Ibis/);
    await assertNothingStarted(offline);
  } finally {
    await offline.app.close();
  }
  const dnsDown = await harness(trio({ dns1: { dnsOk: false } }), { latestRelease: TARGET, origin: 'dns2' });
  try {
    assert409(await post(dnsDown, '/api/actions/update-all'), /Falcon/);
    await assertNothingStarted(dnsDown);
    assert.equal(dnsDown.probes.length, 0);
  } finally {
    await dnsDown.app.close();
  }
});

test('AC-7: update-all is 409 while a single update is running', async () => {
  const h = await harness(trio(), { latestRelease: TARGET, origin: 'dns2' });
  try {
    assert.equal((await post(h, '/api/actions/update', { server: 'dns3' })).status, 202);
    assert.deepEqual(h.beginIds(), ['dns3']);
    assert409(await post(h, '/api/actions/update-all'), /Ibis/);
    assert.deepEqual(h.beginIds(), ['dns3'], 'nothing else was triggered');
    assert.equal(h.rollout.state, null);
    assert.equal((await overview(h)).rollout, null);
  } finally {
    await h.app.close();
  }
});

test('AC-7: while a rollout runs, update-all and the single update both answer 409 (also between two updates)', async () => {
  const h = await harness(trio(), { latestRelease: TARGET, origin: 'dns2' });
  try {
    const held = h.pauseWhen(() => h.rollout.state?.steps[0]?.state === 'verifying');
    await startRollout(h);
    await withinMs(held, 5000, 'reaching the verification of the first step');
    // No single update is running now (Falcon's update is done), only the rollout.
    assert.equal(h.serverState('dns1').update?.state, 'done');
    assert.equal(h.rollout.state?.state, 'running');

    assert409(await post(h, '/api/actions/update-all'));
    assert409(await post(h, '/api/actions/update', { server: 'dns3' }));
    assert409(await post(h, '/api/actions/update', { server: 'dns3', force: true }));
    assert.deepEqual(h.beginIds(), ['dns1'], 'the refused requests triggered nothing');

    h.release();
    await runToEnd(h);
    assert.equal(h.rollout.state?.state, 'done', JSON.stringify(h.rollout.state));
    assert.deepEqual(h.beginIds(), ORDER, 'each server was updated once, by the rollout');
  } finally {
    h.release();
    await h.app.close();
  }
});

// ---------------------------------------------------------------- AC-8

test('AC-8: update-check repeats the image lookup for docker servers with an available update and the overview reflects the new readiness', async () => {
  const img = imageId('a1');
  const d = fakeDocker(
    [{ name: 'agh-heron', ref: 'adguard/adguardhome:latest', image: img }],
    [{ id: img, tags: ['adguard/adguardhome:latest'], repoDigests: [`adguard/adguardhome@${digest('11')}`] }],
    { 'adguard/adguardhome:latest': digest('11') },
  );
  const h = await harness(
    [
      { id: 'dns1', name: 'Falcon', info: native(CURRENT) },
      { id: 'dns2', name: 'Heron', info: dockerInfo(), updateContainer: 'agh-heron' },
    ],
    { channel: CURRENT, cachedOverview: true, docker: d.transport },
  );
  try {
    // 1. No newer version: no lookup at all.
    assert.equal((await post(h, '/api/actions/update-check')).status, 200);
    assert.deepEqual(d.distributionCalls(), [], 'no lookup for a server without an available update');
    await assertReadiness(h, 'dns2', 'current');

    // 2. The release channel names a new version, the registry has no newer image yet.
    h.channel.version = TARGET;
    assert.equal((await post(h, '/api/actions/update-check')).status, 200);
    assert.equal(d.distributionCalls().length, 1, JSON.stringify(d.calls));
    await assertReadiness(h, 'dns2', 'waiting');
    assert.equal((await overview(h)).rolloutOffer, null);

    // 3. The image is published: the next check makes it ready.
    d.registry['adguard/adguardhome:latest'] = digest('22');
    assert.equal((await post(h, '/api/actions/update-check')).status, 200);
    assert.equal(d.distributionCalls().length, 2);
    await assertReadiness(h, 'dns2', 'ready');
    assert.deepEqual((await overview(h)).rolloutOffer, { target: TARGET, servers: ['dns2'], excluded: [] });

    // 4. The lookup fails: ready with the error; 5. it works again: the error is gone.
    d.registry['adguard/adguardhome:latest'] = { status: 500, body: JSON.stringify({ message: 'Get "https://registry-1.docker.io/v2/": net/http: TLS handshake timeout' }) };
    assert.equal((await post(h, '/api/actions/update-check')).status, 200);
    await assertReadiness(h, 'dns2', 'ready', /TLS handshake timeout/);
    d.registry['adguard/adguardhome:latest'] = digest('11');
    assert.equal((await post(h, '/api/actions/update-check')).status, 200);
    assert.equal(d.distributionCalls().length, 4);
    await assertReadiness(h, 'dns2', 'waiting');
    assertNoPull(d);
  } finally {
    await h.app.close();
  }
});

// ---------------------------------------------------------------- AC-2 (D-1): image re-check
//
// Decision D-1 (ticket comment): `Updater.refreshImages(): Promise<void>` re-runs the registry lookup (no pull) for every
// 'docker' server with an available update whose `ServerState.image` is missing, or whose last lookup said "no newer
// image" or failed and is at least IMAGE_RECHECK_MS (30 min, injected `now`) old. Known newer (no error) -> no lookup.
// One refresh at a time; never throws (failure -> { newer: true, error }); no Docker I/O when nothing is due; onChange
// only when an image state changed. A lookup by checkImages() starts the 30-minute window too.

const IMG_REF = 'adguard/adguardhome:latest';
const RUNNING_DIGEST = digest('11');
const PUBLISHED_DIGEST = digest('22');
const MIN = 60_000;

/** Container 'adguardhome' runs the image with RUNNING_DIGEST; the registry answers `answer` for its reference. */
function imageDocker(answer: RegistryAnswer = RUNNING_DIGEST) {
  const img = imageId('a1');
  return fakeDocker(
    [{ name: 'adguardhome', ref: IMG_REF, image: img }],
    [{ id: img, tags: [IMG_REF], repoDigests: [`adguard/adguardhome@${RUNNING_DIGEST}`] }],
    { [IMG_REF]: answer },
  );
}

/** Falcon (adguard, origin) and Heron (docker container 'adguardhome'), both with an update to TARGET; counts onChange. */
async function imageWorld(transport?: (req: DockerRequest) => Promise<DockerResponse>, srvs?: Srv[]) {
  const changes = { n: 0 };
  const h = await harness(
    srvs ?? [
      { id: 'dns1', name: 'Falcon', info: native() },
      { id: 'dns2', name: 'Heron', info: dockerInfo(), updateContainer: 'adguardhome' },
    ],
    {
      latestRelease: TARGET,
      ...(transport ? { docker: transport } : {}),
      onChange: () => {
        changes.n++;
      },
    },
  );
  return { h, changes, heron: h.serverState('dns2') };
}

const atMin = (h: Harness, minutes: number) => {
  h.clock.t = T0 + minutes * MIN;
};

test('AC-2 (D-1): IMAGE_RECHECK_MS is 30 minutes', () => {
  assert.equal(IMAGE_RECHECK_MS, 30 * MIN);
});

test('AC-2 (D-1): refreshImages looks up a docker server with an update and no image state: waiting -> ready once the registry has a newer image, onChange once', async () => {
  const d = imageDocker(PUBLISHED_DIGEST);
  const { h, changes, heron } = await imageWorld(d.transport);
  try {
    assert.equal(heron.image, undefined);
    await assertReadiness(h, 'dns2', 'waiting');
    assert.equal((await overview(h)).rolloutOffer, null, 'nothing offered while the image state is missing');

    await h.updater.refreshImages();
    assert.equal(d.distributionCalls().length, 1, JSON.stringify(d.calls));
    assert.deepEqual(heron.image, { newer: true });
    await assertReadiness(h, 'dns2', 'ready');
    assert.deepEqual((await overview(h)).rolloutOffer, { target: TARGET, servers: ['dns2', 'dns1'], excluded: [] });
    assert.equal(changes.n, 1, 'onChange once for the changed image state');
    assertNoPull(d);
  } finally {
    await h.app.close();
  }
});

test('AC-2 (D-1): refreshImages looks up a docker server without image state and stores "no newer image" (stays waiting)', async () => {
  const d = imageDocker(RUNNING_DIGEST);
  const { h, heron } = await imageWorld(d.transport);
  try {
    await h.updater.refreshImages();
    assert.equal(d.distributionCalls().length, 1, JSON.stringify(d.calls));
    assert.deepEqual(heron.image, { newer: false });
    await assertReadiness(h, 'dns2', 'waiting');
    assertNoPull(d);
  } finally {
    await h.app.close();
  }
});

test('AC-2 (D-1): a "no newer image" result younger than 30 minutes is not looked up again (no Docker I/O, no onChange)', async () => {
  const d = imageDocker(RUNNING_DIGEST);
  const { h, changes, heron } = await imageWorld(d.transport);
  try {
    await h.updater.checkImages();
    assert.deepEqual(heron.image, { newer: false });
    const calls = d.calls.length;
    changes.n = 0;
    // The image is published meanwhile; a lookup would see it.
    d.registry[IMG_REF] = PUBLISHED_DIGEST;
    for (const t of [0, 1 / 60, 10, 29]) {
      atMin(h, t);
      await h.updater.refreshImages();
    }
    h.clock.t = T0 + IMAGE_RECHECK_MS - 1;
    await h.updater.refreshImages();
    assert.equal(d.calls.length, calls, `no Docker I/O before 30 minutes: ${JSON.stringify(d.calls.slice(calls))}`);
    assert.equal(changes.n, 0);
    assert.deepEqual(heron.image, { newer: false });
    await assertReadiness(h, 'dns2', 'waiting');
  } finally {
    await h.app.close();
  }
});

test('AC-2 (D-1): a "no newer image" result 30 minutes old is looked up again; the changed state calls onChange once and makes the server ready', async () => {
  const d = imageDocker(RUNNING_DIGEST);
  const { h, changes, heron } = await imageWorld(d.transport);
  try {
    await h.updater.checkImages();
    changes.n = 0;
    d.registry[IMG_REF] = PUBLISHED_DIGEST;
    h.clock.t = T0 + IMAGE_RECHECK_MS;
    await h.updater.refreshImages();
    assert.equal(d.distributionCalls().length, 2, JSON.stringify(d.calls));
    assert.deepEqual(heron.image, { newer: true });
    assert.equal(changes.n, 1, 'onChange exactly once');
    await assertReadiness(h, 'dns2', 'ready');
    assertNoPull(d);
  } finally {
    await h.app.close();
  }
});

test('AC-2 (D-1): an unchanged lookup result calls no onChange, and the refresh lookup starts a new 30-minute window', async () => {
  const d = imageDocker(RUNNING_DIGEST);
  const { h, changes, heron } = await imageWorld(d.transport);
  try {
    await h.updater.checkImages();
    changes.n = 0;
    atMin(h, 30);
    await h.updater.refreshImages();
    assert.equal(d.distributionCalls().length, 2, 'looked up again after 30 minutes');
    assert.deepEqual(heron.image, { newer: false });
    assert.equal(changes.n, 0, 'no onChange for an unchanged image state');

    const calls = d.calls.length;
    atMin(h, 59);
    await h.updater.refreshImages();
    assert.equal(d.calls.length, calls, 'the window counts from the last lookup (minute 30), not from the first');
    atMin(h, 60);
    await h.updater.refreshImages();
    assert.equal(d.distributionCalls().length, 3);
    assert.equal(changes.n, 0);
  } finally {
    await h.app.close();
  }
});

test('AC-2 (D-1): a failed lookup is stored as { newer: true, error } and retried after 30 minutes, not before', async () => {
  const d = imageDocker(RUNNING_DIGEST);
  d.state.unreachable = { code: 'ECONNREFUSED', message: 'connect ECONNREFUSED /var/run/docker.sock' };
  const { h, changes, heron } = await imageWorld(d.transport);
  try {
    await assert.doesNotReject(h.updater.refreshImages());
    assert.equal(heron.image?.newer, true);
    assert.match(String(heron.image?.error), /ECONNREFUSED/);
    await assertReadiness(h, 'dns2', 'ready', /ECONNREFUSED/);
    assert.equal(changes.n, 1);

    d.state.unreachable = undefined;
    const calls = d.calls.length;
    atMin(h, 29);
    await h.updater.refreshImages();
    assert.equal(d.calls.length, calls, 'no retry before 30 minutes');
    assert.match(String(heron.image?.error), /ECONNREFUSED/);

    atMin(h, 30);
    await h.updater.refreshImages();
    assert.equal(d.distributionCalls().length, 1, `retried at 30 minutes: ${JSON.stringify(d.calls)}`);
    assert.deepEqual(heron.image, { newer: false });
    await assertReadiness(h, 'dns2', 'waiting');
    assert.equal(changes.n, 2);
    assertNoPull(d);
  } finally {
    await h.app.close();
  }
});

test('AC-2 (D-1): a server whose image is known to be newer is never looked up again (no Docker I/O, no onChange)', async () => {
  const d = imageDocker(PUBLISHED_DIGEST);
  const { h, changes, heron } = await imageWorld(d.transport);
  try {
    await h.updater.checkImages();
    assert.deepEqual(heron.image, { newer: true });
    const calls = d.calls.length;
    changes.n = 0;
    // A lookup now would say "no newer image".
    d.registry[IMG_REF] = RUNNING_DIGEST;
    for (const t of [0, 1, 30, 31, 6 * 60, 48 * 60]) {
      atMin(h, t);
      await h.updater.refreshImages();
    }
    assert.equal(d.calls.length, calls, `no Docker I/O: ${JSON.stringify(d.calls.slice(calls))}`);
    assert.equal(changes.n, 0);
    assert.deepEqual(heron.image, { newer: true });
    await assertReadiness(h, 'dns2', 'ready');
  } finally {
    await h.app.close();
  }
});

test('AC-2 (D-1): servers without an available update or without the docker method are never looked up', async () => {
  const d = imageDocker(PUBLISHED_DIGEST);
  const { h, changes } = await imageWorld(d.transport, [
    // docker method, but already on the latest version
    { id: 'dns1', name: 'Falcon', version: TARGET, info: dockerInfo(), updateContainer: 'adguardhome' },
    // adguard, webhook and null methods with an update available
    { id: 'dns2', name: 'Heron', info: native() },
    { id: 'dns3', name: 'Ibis', info: dockerInfo(), updateUrl: 'http://watchtower.example.test:8080/v1/update' },
    { id: 'dns4', name: 'Jay', info: dockerInfo() },
  ]);
  try {
    for (const t of [0, 30, 6 * 60]) {
      atMin(h, t);
      await h.updater.refreshImages();
    }
    assert.deepEqual(d.calls, [], 'no Docker I/O');
    assert.equal(changes.n, 0);
    for (const id of ['dns1', 'dns2', 'dns3', 'dns4']) assert.equal(h.serverState(id).image, undefined, `${id}.image`);
    await assertReadiness(h, 'dns1', 'current');
    await assertReadiness(h, 'dns2', 'ready');
    await assertReadiness(h, 'dns3', 'ready');
    await assertReadiness(h, 'dns4', 'unmanaged');
  } finally {
    await h.app.close();
  }
});

test('AC-2 (D-1): a refreshImages call while one is running returns at once and causes no second lookup; the next call after it works again', async () => {
  const d = imageDocker(RUNNING_DIGEST);
  const gate = deferred<void>();
  const hit = deferred<void>();
  let lookups = 0;
  const gated = async (req: DockerRequest): Promise<DockerResponse> => {
    if (req.path.includes('/distribution/')) {
      lookups++;
      hit.resolve();
      if (lookups === 1) await gate.promise;
    }
    return d.transport(req);
  };
  const { h, heron } = await imageWorld(gated);
  try {
    const first = h.updater.refreshImages();
    await withinMs(hit.promise, 2000, 'the first lookup');
    await withinMs(h.updater.refreshImages(), 1000, 'a refresh during a running refresh');
    await withinMs(h.updater.refreshImages(), 1000, 'another refresh during a running refresh');
    assert.equal(lookups, 1, 'no second lookup while the first runs');
    assert.equal(heron.image, undefined, 'the first lookup has not finished yet');

    gate.resolve();
    await withinMs(first, 2000, 'the first refresh');
    assert.equal(lookups, 1);
    assert.deepEqual(heron.image, { newer: false });

    d.registry[IMG_REF] = PUBLISHED_DIGEST;
    atMin(h, 30);
    await withinMs(h.updater.refreshImages(), 2000, 'a later refresh');
    assert.equal(lookups, 2, 'a refresh after the first one finished looks up again');
    assert.deepEqual(heron.image, { newer: true });
  } finally {
    gate.resolve();
    await h.app.close();
  }
});

for (const [label, setup, expected] of [
  [
    'the socket proxy denies the distribution endpoint (403)',
    (d: ReturnType<typeof fakeDocker>) => {
      d.registry[IMG_REF] = { status: 403, body: '<html><body><h1>403 Forbidden</h1>\nRequest forbidden by administrative rules.\n</body></html>\n' };
      return d.transport;
    },
    /403|forbidden/i,
  ],
  [
    'Docker is unreachable',
    (d: ReturnType<typeof fakeDocker>) => {
      d.state.unreachable = { code: 'ECONNREFUSED', message: 'connect ECONNREFUSED /var/run/docker.sock' };
      return d.transport;
    },
    /ECONNREFUSED/,
  ],
  ['no Docker client is configured', () => undefined, /\S/],
] as const) {
  test(`AC-2 (D-1): refreshImages never throws when the lookup fails (${label}): it resolves and stores { newer: true, error }`, async () => {
    const d = imageDocker(PUBLISHED_DIGEST);
    const { h, changes, heron } = await imageWorld(setup(d));
    try {
      await assert.doesNotReject(withinMs(h.updater.refreshImages(), 2000, 'refreshImages'));
      assert.equal(heron.image?.newer, true, JSON.stringify(heron.image));
      assert.equal(typeof heron.image?.error, 'string');
      assert.match(heron.image!.error!, expected);
      await assertReadiness(h, 'dns2', 'ready', expected);
      assert.equal(changes.n, 1);
      assertNoPull(d);
    } finally {
      await h.app.close();
    }
  });
}

test('AC-2 (D-1): a lookup by checkImages() (version poll / update-check) starts the 30-minute window, also when it failed', async () => {
  const d = imageDocker(RUNNING_DIGEST);
  const { h, heron } = await imageWorld(d.transport);
  try {
    await h.updater.checkImages();
    assert.equal(d.distributionCalls().length, 1);
    atMin(h, 20);
    assert.equal((await post(h, '/api/actions/update-check')).status, 200);
    assert.equal(d.distributionCalls().length, 2, 'update-check looked up the image');

    let calls = d.calls.length;
    atMin(h, 49);
    await h.updater.refreshImages();
    assert.equal(d.calls.length, calls, 'the window counts from the update-check lookup at minute 20');
    atMin(h, 50);
    await h.updater.refreshImages();
    assert.equal(d.distributionCalls().length, 3, 'looked up 30 minutes after the update-check lookup');

    // A failed lookup by checkImages() starts the window too.
    atMin(h, 60);
    d.state.unreachable = { code: 'ECONNREFUSED', message: 'connect ECONNREFUSED /var/run/docker.sock' };
    await h.updater.checkImages();
    assert.match(String(heron.image?.error), /ECONNREFUSED/);
    d.state.unreachable = undefined;
    calls = d.calls.length;
    atMin(h, 89);
    await h.updater.refreshImages();
    assert.equal(d.calls.length, calls, 'no retry within 30 minutes of the failed checkImages() lookup');
    atMin(h, 90);
    await h.updater.refreshImages();
    assert.equal(d.distributionCalls().length, 4);
    assert.deepEqual(heron.image, { newer: false });
  } finally {
    await h.app.close();
  }
});

// ---------------------------------------------------------------- AC-12

test('AC-12: each round sets checks and passes counts consecutive successful rounds, resetting to 0 after a failed round', async () => {
  // Falcon: round 1 no DNS answer, round 4 protection differs, all other rounds fine -> passes 0,1,2,0,1,2,3.
  const h = await harness(
    trio({ dns1: { after: { dns: (k) => k !== 1, read: (k) => (k === 4 ? { protection_enabled: false } : {}) } } }),
    { latestRelease: TARGET, origin: 'dns2' },
  );
  try {
    await startRollout(h);
    await runToEnd(h);
    const falcon = h.snapshots.filter((s) => s.server === 'dns1').map((s) => ({ round: s.round, checks: s.checks, passes: s.passes }));
    assert.deepEqual(falcon, [
      { round: 1, checks: { ...ALL_OK, dns: false }, passes: 0 },
      { round: 2, checks: ALL_OK, passes: 1 },
      { round: 3, checks: ALL_OK, passes: 2 },
      { round: 4, checks: { ...ALL_OK, protection: false }, passes: 0 },
      { round: 5, checks: ALL_OK, passes: 1 },
      { round: 6, checks: ALL_OK, passes: 2 },
    ]);
    const step = h.rollout.state?.steps[0];
    assert.equal(step?.state, 'done');
    assert.deepEqual(step?.checks, ALL_OK);
    assert.equal(step?.passes, 3);
    assert.equal(h.rollout.state?.state, 'done');

    // From the moment a step is verifying it carries all four checks (null = not evaluated yet) and passes 0..3.
    assert.ok(h.verifyingViews.length > 0);
    for (const v of h.verifyingViews) {
      const checks = v.checks as Record<string, unknown>;
      assert.deepEqual(Object.keys(checks ?? {}).sort(), ['api', 'dns', 'protection', 'version'], JSON.stringify(v));
      for (const value of Object.values(checks)) assert.ok(value === null || typeof value === 'boolean', JSON.stringify(v));
      assert.ok(typeof v.passes === 'number' && v.passes >= 0 && v.passes <= 3, JSON.stringify(v));
    }
  } finally {
    await h.app.close();
  }
});

test('AC-12: a failed step keeps the checks of its last round and passes 0 after a streak was broken', async () => {
  // Falcon: two good rounds, then the DNS answer is gone for good.
  const h = await harness(trio({ dns1: { after: { dns: (k) => k <= 2 } } }), { latestRelease: TARGET, origin: 'dns2' });
  try {
    await startRollout(h);
    await runToEnd(h);
    const falcon = h.snapshots.filter((s) => s.server === 'dns1');
    assert.deepEqual(
      falcon.slice(0, 4).map((s) => ({ round: s.round, checks: s.checks, passes: s.passes })),
      [
        { round: 1, checks: ALL_OK, passes: 1 },
        { round: 2, checks: ALL_OK, passes: 2 },
        { round: 3, checks: { ...ALL_OK, dns: false }, passes: 0 },
        { round: 4, checks: { ...ALL_OK, dns: false }, passes: 0 },
      ],
    );
    const r = (await overview(h)).rollout;
    assert.ok(r);
    assert.equal(r.steps[0].state, 'failed');
    assert.deepEqual(r.steps[0].checks, { ...ALL_OK, dns: false }, 'the checks of the last round stay');
    assert.equal(r.steps[0].passes, 0);
    assert.equal(r.state, 'failed');
  } finally {
    await h.app.close();
  }
});
