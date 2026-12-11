import type { AgStatus } from './adguard/types.ts';
import { compareVersions, updateAvailable } from './alerts.ts';
import { errorMessage } from './http.ts';
import type { Poller, ServerState } from './poller.ts';
import { type DnsProbeResult, probeDns as defaultProbeDns } from './probe/dns.ts';
import { type Updater, updateMethod } from './update.ts';

/**
 * `current`: no newer version known. `ready`: newer version that can be installed now. `waiting`: newer version, but the
 * registry has no newer image yet. `unmanaged`: newer version, but the dashboard cannot update this server.
 */
export type Readiness = 'current' | 'ready' | 'waiting' | 'unmanaged';

export function readinessOf(s: ServerState, latestRelease?: string): { readiness: Readiness; imageCheckError?: string } {
  if (!updateAvailable(s, latestRelease)) return { readiness: 'current' };
  const method = updateMethod(s);
  if (!method) return { readiness: 'unmanaged' };
  if (method === 'docker') {
    // No result yet: the first registry lookup has not finished.
    if (!s.image) return { readiness: 'waiting' };
    if (s.image.error) return { readiness: 'ready', imageCheckError: s.image.error };
    if (!s.image.newer) return { readiness: 'waiting' };
  }
  return { readiness: 'ready' };
}

export interface OfferServer {
  id: string;
  isOrigin: boolean;
  readiness: Readiness;
  updateAvailable: string | null;
}

export interface RolloutOffer {
  target: string;
  /** Rollout order: servers that are not the origin first, the origin last. */
  servers: string[];
  excluded: string[];
}

/** `servers` in configured order. Offered when at least one server is ready and none is waiting. */
export function rolloutOffer(servers: ReadonlyArray<OfferServer>): RolloutOffer | null {
  if (servers.some((s) => s.readiness === 'waiting')) return null;
  const ready = servers.filter((s) => s.readiness === 'ready');
  if (ready.length === 0) return null;
  let target = ready[0].updateAvailable ?? '';
  for (const s of ready) {
    if (s.updateAvailable && (!target || (compareVersions(s.updateAvailable, target) ?? 0) > 0)) target = s.updateAvailable;
  }
  return {
    target,
    servers: [...ready.filter((s) => !s.isOrigin), ...ready.filter((s) => s.isOrigin)].map((s) => s.id),
    excluded: servers.filter((s) => s.readiness === 'unmanaged').map((s) => s.id),
  };
}

export interface RolloutChecks {
  api: boolean | null;
  version: boolean | null;
  protection: boolean | null;
  dns: boolean | null;
}

export interface RolloutStep {
  server: string;
  name: string;
  method: string;
  from: string;
  to?: string;
  state: 'pending' | 'updating' | 'verifying' | 'done' | 'failed' | 'skipped';
  error?: string;
  checks?: RolloutChecks;
  passes?: number;
}

export interface RolloutState {
  state: 'running' | 'done' | 'failed';
  target: string;
  startedAt: number;
  finishedAt?: number;
  error?: string;
  steps: RolloutStep[];
}

export type RolloutStart = { ok: true } | { ok: false; status: 409; error: string };

interface RolloutOptions {
  /** Clock in ms. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  probeDns?: (address: string, domain: string) => Promise<DnsProbeResult>;
  /** Fresh status read of a server. */
  readStatus?: (s: ServerState) => Promise<AgStatus>;
  /** Called after every state change. */
  onChange?: () => void;
}

/** Consecutive successful verification rounds a server needs. */
export const VERIFY_PASSES = 3;
export const VERIFY_ROUND_MS = 5_000;
/** Time after the update was reported done within which the verification must have passed. */
export const VERIFY_WINDOW_MS = 3 * 60_000;
const UPDATE_POLL_MS = 2_000;
/** Before a step, how long the other servers get to be online again. */
const ONLINE_POLL_MS = 2_000;
const ONLINE_WAIT_MS = 60_000;

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms).unref();
  });

/** The offer input for all servers of the poller, in configured order. */
export function offerServers(poller: Poller): OfferServer[] {
  const originId = poller.originId();
  return poller.servers.map((s) => ({
    id: s.cfg.id,
    isOrigin: s.cfg.id === originId,
    readiness: readinessOf(s, poller.latestRelease).readiness,
    updateAvailable: updateAvailable(s, poller.latestRelease),
  }));
}

/** Updates all ready servers one after the other and verifies each before touching the next. No I/O until started. */
export class Rollout {
  private readonly poller: Poller;
  private readonly updater: Updater;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly probe: (address: string, domain: string) => Promise<DnsProbeResult>;
  private readonly readStatus: (s: ServerState) => Promise<AgStatus>;
  private readonly onChange?: () => void;
  private current: RolloutState | null = null;

  constructor(poller: Poller, updater: Updater, options: RolloutOptions = {}) {
    this.poller = poller;
    this.updater = updater;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? defaultSleep;
    this.probe = options.probeDns ?? defaultProbeDns;
    this.readStatus = options.readStatus ?? ((s) => s.client.status());
    this.onChange = options.onChange;
  }

  get state(): RolloutState | null {
    return this.current ? structuredClone(this.current) : null;
  }

  get running(): boolean {
    return this.current?.state === 'running';
  }

  start(): RolloutStart {
    const refuse = (error: string): RolloutStart => ({ ok: false, status: 409, error });
    const { servers } = this.poller;
    if (this.running) return refuse('A rollout is already running');
    const updating = servers.find((s) => s.update?.state === 'running');
    if (updating) return refuse(`An update is already running on ${updating.cfg.name}`);

    const offer = rolloutOffer(offerServers(this.poller));
    if (!offer) {
      const waiting = servers.filter((s) => readinessOf(s, this.poller.latestRelease).readiness === 'waiting');
      return refuse(
        waiting.length > 0
          ? `Waiting for the Docker image of ${waiting.map((s) => s.cfg.name).join(', ')}`
          : 'No update is available for all servers',
      );
    }
    const offline = servers.find((s) => !s.online);
    if (offline) return refuse(`${offline.cfg.name} is offline`);
    const noDns = servers.find((s) => s.dns?.ok !== true);
    if (noDns) return refuse(`The last DNS probe of ${noDns.cfg.name} did not succeed`);

    const steps = offer.servers.map((id): RolloutStep => {
      const s = this.poller.server(id)!;
      return {
        server: id,
        name: s.cfg.name,
        method: updateMethod(s) ?? '',
        from: s.status?.version ?? '',
        state: 'pending',
      };
    });
    const run: RolloutState = { state: 'running', target: offer.target, startedAt: this.now(), steps };
    this.current = run;
    this.changed();
    void this.run(run).catch((err: unknown) => this.crash(run, err));
    return { ok: true };
  }

  private changed() {
    try {
      this.onChange?.();
    } catch {
      // Publishing must not break the run.
    }
  }

  private async run(run: RolloutState): Promise<void> {
    for (const step of run.steps) {
      const error = await this.runStep(step);
      if (error) {
        this.fail(run, step, error);
        return;
      }
    }
    run.state = 'done';
    run.finishedAt = this.now();
    this.changed();
  }

  /** Ends the rollout as failed for an unexpected error, so it never stays `running`. */
  private crash(run: RolloutState, err: unknown) {
    if (run.state !== 'running') return;
    const active = run.steps.find((s) => s.state === 'updating' || s.state === 'verifying') ?? run.steps.find((s) => s.state === 'pending');
    const message = `${active ? `${active.name}: ` : ''}Unexpected error: ${errorMessage(err)}`;
    if (active) this.fail(run, active, message);
    else {
      run.state = 'failed';
      run.error = message;
      run.finishedAt = this.now();
      this.changed();
    }
  }

  private fail(run: RolloutState, step: RolloutStep, error: string) {
    step.state = 'failed';
    step.error = error;
    let after = false;
    for (const s of run.steps) {
      if (s === step) after = true;
      else if (after) s.state = 'skipped';
    }
    run.state = 'failed';
    run.error = error;
    run.finishedAt = this.now();
    this.changed();
  }

  /** Returns an error text, or undefined when the step is done. */
  private async runStep(step: RolloutStep): Promise<string | undefined> {
    const s = this.poller.server(step.server);
    if (!s) return `${step.name}: server not found`;
    const protectionBefore = s.status?.protection_enabled;
    step.from = s.status?.version ?? step.from;
    step.state = 'updating';
    this.changed();

    // The cached online flag of the previously updated server can be stale; wait until the others are back.
    for (let waited = 0; ; waited += ONLINE_POLL_MS) {
      const offline = this.poller.servers.find((x) => x !== s && !x.online);
      if (!offline) break;
      if (waited >= ONLINE_WAIT_MS) return `${step.name}: ${offline.cfg.name} is not online, so DNS would be unavailable during the update`;
      await this.sleep(ONLINE_POLL_MS);
    }

    const started = this.updater.start(step.server);
    if (!started.ok) return `${step.name}: ${started.error}`;

    while (s.update?.state === 'running') {
      await this.sleep(UPDATE_POLL_MS);
      this.updater.observe();
    }
    const update = s.update;
    if (update?.state !== 'done') return `${step.name}: update failed: ${update?.error ?? 'unknown error'}`;

    const doneAt = update.finishedAt ?? this.now();
    step.state = 'verifying';
    step.checks = { api: null, version: null, protection: null, dns: null };
    step.passes = 0;
    this.changed();

    const address = s.cfg.dnsAddress ?? new URL(s.cfg.url).hostname;
    for (;;) {
      const round = await this.verifyRound(s, step, protectionBefore, address);
      step.checks = round.checks;
      step.passes = round.ok ? (step.passes ?? 0) + 1 : 0;
      if (round.ok && step.passes >= VERIFY_PASSES) {
        step.to = round.version;
        step.state = 'done';
        this.changed();
        return undefined;
      }
      if (this.now() - doneAt >= VERIFY_WINDOW_MS) {
        return `${step.name}: verification failed ${VERIFY_WINDOW_MS / 60_000} minutes after the update: ${round.problems.join('; ')}`;
      }
      this.changed();
      await this.sleep(VERIFY_ROUND_MS);
    }
  }

  private async verifyRound(s: ServerState, step: RolloutStep, protectionBefore: boolean | undefined, address: string) {
    const [status, probe] = await Promise.all([
      this.readStatus(s).then(
        (v) => ({ ok: true as const, v }),
        (err: unknown) => ({ ok: false as const, err }),
      ),
      this.probe(address, this.poller.config.dnsProbeDomain).catch(
        (err: unknown): DnsProbeResult => ({ ok: false, error: errorMessage(err), at: this.now() }),
      ),
    ]);
    const problems: string[] = [];
    const checks: RolloutChecks = { api: false, version: null, protection: null, dns: probe.ok };
    let version: string | undefined;
    if (!status.ok) {
      problems.push(`API not reachable (${errorMessage(status.err)})`);
    } else {
      const st = status.v;
      version = st.version;
      checks.api = st.running === true;
      if (!checks.api) problems.push('AdGuard Home is not running');
      checks.version = st.version !== step.from;
      if (!checks.version) problems.push(`the version is still ${st.version}`);
      checks.protection = !(protectionBefore === true && st.protection_enabled !== true);
      if (!checks.protection) problems.push('protection was enabled before the update and is disabled now');
    }
    if (!probe.ok) problems.push(`no DNS answer${probe.error ? ` (${probe.error})` : ''}`);
    return { checks, ok: problems.length === 0, problems, version };
  }
}
