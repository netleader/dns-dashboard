import { updateAvailable } from './alerts.ts';
import { type DockerClient, newerImageAvailable, updateContainer } from './docker.ts';
import { errorMessage } from './http.ts';
import { type Poller, type ServerState, type UpdateState, fetchLatestRelease } from './poller.ts';

/** How long a started update may take until the server reports a different version. */
export const UPDATE_TIMEOUT_MS = 10 * 60_000;

/** Minimum age of a "no newer image" or failed lookup before `refreshImages` repeats it. */
export const IMAGE_RECHECK_MS = 30 * 60_000;

export type UpdateMethod = 'adguard' | 'webhook' | 'docker';

/**
 * `docker` when a container is configured, `webhook` when an update URL is configured, otherwise `adguard`
 * when AdGuard Home can update itself.
 */
export function updateMethod(s: ServerState): UpdateMethod | null {
  if (s.cfg.updateContainer) return 'docker';
  if (s.cfg.updateUrl) return 'webhook';
  return s.version?.can_autoupdate ? 'adguard' : null;
}

export type StartResult = { ok: true } | { ok: false; status: 400 | 409; error: string };

export interface CheckResult {
  server: string;
  name: string;
  ok: boolean;
  error?: string;
}

interface UpdaterOptions {
  /** Used for the webhook and the release channel. */
  fetch?: typeof fetch;
  /** Clock in ms. */
  now?: () => number;
  /** Called after an asynchronous state change (the trigger request failed). */
  onChange?: () => void;
  /** Docker Engine API client for servers with the `docker` method. */
  docker?: DockerClient;
}

/** Starts updates on the servers and follows their progress in `ServerState.update`. No I/O until used. */
export class Updater {
  private readonly poller: Poller;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly onChange?: () => void;
  private readonly docker?: DockerClient;
  /** A Docker run that has not settled yet; it may outlive the 10-minute limit of its state. */
  private dockerBusy = false;
  /** When each server's image was last looked up (ms), for the re-check in `refreshImages`. */
  private readonly imageCheckedAt = new Map<string, number>();
  private refreshing = false;

  constructor(poller: Poller, options: UpdaterOptions = {}) {
    this.poller = poller;
    this.docker = options.docker;
    this.onChange = options.onChange;
    this.fetchFn = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.now = options.now ?? Date.now;
  }

  /** Validates and starts an update; the trigger request itself is not awaited. */
  start(serverId: unknown, force = false): StartResult {
    const { servers } = this.poller;
    const s = typeof serverId === 'string' && serverId ? servers.find((x) => x.cfg.id === serverId) : undefined;
    if (!s) return { ok: false, status: 400, error: 'Unknown server' };
    const to = updateAvailable(s, this.poller.latestRelease);
    const method = updateMethod(s);
    if (!to) return { ok: false, status: 409, error: `No update available for ${s.cfg.name}` };
    if (!method) return { ok: false, status: 409, error: `Updating ${s.cfg.name} from the dashboard is not enabled` };
    if (s.online === false) return { ok: false, status: 409, error: 'Server is offline' };
    if (this.dockerBusy) return { ok: false, status: 409, error: 'A Docker update is still in progress' };
    const running = servers.find((x) => x.update?.state === 'running');
    if (running) return { ok: false, status: 409, error: `An update is already running on ${running.cfg.name}` };
    if (!force && servers.length >= 2 && !servers.some((x) => x !== s && x.online)) {
      return { ok: false, status: 409, error: `No other server is online: DNS would be unavailable while ${s.cfg.name} restarts` };
    }

    const update: UpdateState = { state: 'running', method, from: s.status?.version ?? '', to, startedAt: this.now() };
    s.update = update;
    const trigger =
      method === 'docker' ? this.runDocker(s) : method === 'webhook' ? this.callWebhook(s) : s.client.beginUpdate();
    void Promise.resolve(trigger).catch((err: unknown) => {
      // A stale request must not touch a newer state.
      if (s.update !== update || update.state !== 'running') return;
      s.update = { ...update, state: 'failed', error: this.safeMessage(s, err), finishedAt: this.now() };
      this.onChange?.();
    });
    return { ok: true };
  }

  /** Moves running updates to done (version changed) or failed (timeout). */
  observe(): void {
    const now = this.now();
    for (const s of this.poller.servers) {
      const u = s.update;
      if (u?.state !== 'running') continue;
      const version = s.status?.version;
      if (version && version !== u.from) s.update = { ...u, state: 'done', to: version, finishedAt: now };
      else if (now - u.startedAt >= UPDATE_TIMEOUT_MS) s.update = { ...u, state: 'failed', error: 'Timeout', finishedAt: now };
    }
  }

  /** Re-requests every server's version info and the release channel. */
  async check(): Promise<CheckResult[]> {
    const [results] = await Promise.all([
      Promise.all(
        this.poller.servers.map(async (s): Promise<CheckResult> => {
          try {
            s.version = await s.client.version(true);
            return { server: s.cfg.id, name: s.cfg.name, ok: true };
          } catch (err) {
            return { server: s.cfg.id, name: s.cfg.name, ok: false, error: errorMessage(err) };
          }
        }),
      ),
      this.fetchRelease(),
    ]);
    await this.checkImages();
    return results;
  }

  /**
   * Looks up the registry image of every `docker` server that has an update available (no pull). A failing lookup is
   * stored as an error and does not block the update.
   */
  async checkImages(): Promise<void> {
    await Promise.all(
      this.poller.servers.map(async (s) => {
        const name = s.cfg.updateContainer;
        if (!name || updateMethod(s) !== 'docker' || !updateAvailable(s, this.poller.latestRelease)) {
          s.image = undefined;
          this.imageCheckedAt.delete(s.cfg.id);
          return;
        }
        try {
          if (!this.docker) throw new Error('Docker is not available');
          s.image = { newer: await newerImageAvailable(this.docker, name) };
        } catch (err) {
          s.image = { newer: true, error: errorMessage(err) };
        }
        this.imageCheckedAt.set(s.cfg.id, this.now());
      }),
    );
  }

  /**
   * Cheap, frequent re-lookup for `docker` servers with an update available whose image state is missing, or whose
   * last lookup said "no newer image" or failed and is older than {@link IMAGE_RECHECK_MS}. One run at a time; no I/O
   * when nothing is due; never throws.
   */
  async refreshImages(): Promise<void> {
    if (this.refreshing) return;
    this.refreshing = true;
    try {
      const now = this.now();
      const due = this.poller.servers.filter((s) => {
        if (!s.cfg.updateContainer || updateMethod(s) !== 'docker' || !updateAvailable(s, this.poller.latestRelease)) {
          return false;
        }
        if (!s.image) return true;
        if (s.image.newer && !s.image.error) return false;
        const at = this.imageCheckedAt.get(s.cfg.id);
        return at === undefined || now - at >= IMAGE_RECHECK_MS;
      });
      if (!due.length) return;
      const changed = await Promise.all(
        due.map(async (s) => {
          const name = s.cfg.updateContainer ?? '';
          const before = s.image;
          let after: NonNullable<ServerState['image']>;
          try {
            if (!this.docker) throw new Error('Docker is not available');
            after = { newer: await newerImageAvailable(this.docker, name) };
          } catch (err) {
            after = { newer: true, error: errorMessage(err) };
          }
          this.imageCheckedAt.set(s.cfg.id, this.now());
          s.image = after;
          return before?.newer !== after.newer || before?.error !== after.error;
        }),
      );
      if (changed.some(Boolean)) this.onChange?.();
    } catch {
      // Best effort; the next poll tries again.
    } finally {
      this.refreshing = false;
    }
  }

  private async fetchRelease() {
    try {
      this.poller.latestRelease = await fetchLatestRelease(this.poller.config.updateCheckUrl, this.fetchFn);
    } catch {
      // The channel can be unreachable; the last known version stays.
    }
  }

  private async runDocker(s: ServerState) {
    this.dockerBusy = true;
    try {
      const name = s.cfg.updateContainer;
      if (!name || !this.docker) throw new Error('Docker is not available');
      await updateContainer(this.docker, name);
    } finally {
      this.dockerBusy = false;
    }
  }

  private async callWebhook(s: ServerState) {
    const { updateUrl, updateToken } = s.cfg;
    if (!updateUrl) return;
    const res = await this.fetchFn(updateUrl, {
      method: 'POST',
      headers: updateToken ? { Authorization: `Bearer ${updateToken}` } : {},
      // A redirect would turn the POST into a GET and report a false success.
      redirect: 'error',
      signal: AbortSignal.timeout(UPDATE_TIMEOUT_MS),
    });
    await res.body?.cancel().catch(() => undefined);
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`.trim());
  }

  /** Error text for the browser: never the token or the unredacted webhook URL. */
  private safeMessage(s: ServerState, err: unknown): string {
    let message = errorMessage(err);
    for (const secret of [s.cfg.updateToken, s.cfg.updateUrl]) {
      if (secret) message = message.split(secret).join('***');
    }
    return message;
  }
}
