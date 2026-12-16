import { request as httpRequest } from 'node:http';
import { hostname as osHostname } from 'node:os';

export interface DockerRequest {
  method: string;
  /** Path including the query string, e.g. `/containers/adguardhome/json`. */
  path: string;
  /** JSON-serialisable body, sent as application/json. */
  body?: unknown;
  /** Idle timeout of this request in ms; the transport's default applies when absent. */
  timeoutMs?: number;
}

export interface DockerResponse {
  status: number;
  /** The complete response text; for the pull endpoint the whole progress stream. */
  body: string;
}

export type DockerTransport = (req: DockerRequest) => Promise<DockerResponse>;

/** Timeout (idle socket) for every call except the pull, which may run for minutes. */
const REQUEST_TIMEOUT_MS = 60_000;
/** Stopping waits for the container's own stop timeout and its shutdown. */
const STOP_TIMEOUT_MS = 5 * 60_000;
/** The pull is cancelled when Docker sends no data for this long. */
const PULL_IDLE_TIMEOUT_MS = 5 * 60_000;
const UNREACHABLE = new Set(['ENOENT', 'EACCES', 'ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ETIMEDOUT', 'ECONNRESET']);

type Json = Record<string, any>;

/** The error text Docker sends as `{"message": …}`, if any. */
function dockerMessage(body: string): string | undefined {
  try {
    const message = (JSON.parse(body) as { message?: unknown } | null)?.message;
    return typeof message === 'string' && message.trim() ? message.trim() : undefined;
  } catch {
    return body.trim() || undefined;
  }
}

/** Default transport: Node's http over the unix socket or plain TCP. */
function httpTransport(host: string): DockerTransport {
  const target: { socketPath: string } | { hostname: string; port: number } = host.startsWith('unix://')
    ? { socketPath: host.slice('unix://'.length) }
    : (() => {
        const u = new URL(host.replace(/^tcp:/, 'http:'));
        return { hostname: u.hostname.replace(/^\[|\]$/g, ''), port: Number(u.port) };
      })();
  return (req) =>
    new Promise<DockerResponse>((resolve, reject) => {
      const payload = req.body === undefined ? undefined : Buffer.from(JSON.stringify(req.body));
      const timeoutMs = req.timeoutMs ?? (req.path.startsWith('/images/create') ? PULL_IDLE_TIMEOUT_MS : REQUEST_TIMEOUT_MS);
      const r = httpRequest(
        {
          ...target,
          method: req.method,
          path: req.path,
          headers: {
            Host: 'docker',
            ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}),
          },
          agent: false,
          timeout: timeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('error', reject);
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
        },
      );
      r.on('timeout', () => r.destroy(Object.assign(new Error(`no answer within ${timeoutMs / 1000} s`), { code: 'ETIMEDOUT' })));
      r.on('error', reject);
      r.end(payload);
    });
}

/** Minimal Docker Engine API client. The constructor does no I/O. */
export class DockerClient {
  readonly host: string;
  private readonly transport: DockerTransport;

  constructor(host: string, options: { transport?: DockerTransport } = {}) {
    this.host = host;
    this.transport = options.transport ?? httpTransport(host);
  }

  /** Sends a request; transport failures and error statuses (>= 400) reject with a helpful message. */
  async request(method: string, path: string, body?: unknown, timeoutMs?: number): Promise<DockerResponse> {
    let res: DockerResponse;
    try {
      res = await this.transport({
        method,
        path,
        ...(body !== undefined ? { body } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      if (typeof code === 'string' && UNREACHABLE.has(code)) {
        const reason = err instanceof Error && err.message ? err.message : code;
        const hint =
          code === 'EACCES' ? ' (the dashboard needs access to the socket: add the socket\'s group id with group_add)' : '';
        throw new Error(`Cannot reach Docker at ${this.host}: ${reason}${hint}`);
      }
      throw err;
    }
    if (res.status >= 400) throw new DockerApiError(res.status, dockerMessage(res.body) ?? `Docker answered ${res.status}`);
    return res;
  }

  async json<T = Json>(method: string, path: string, body?: unknown): Promise<T> {
    return JSON.parse((await this.request(method, path, body)).body) as T;
  }

  /** Resolves when the Docker API answers `GET /_ping`. */
  async ping(timeoutMs?: number): Promise<void> {
    await this.request('GET', '/_ping', undefined, timeoutMs);
  }
}

export class DockerApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'DockerApiError';
    this.status = status;
  }
}

const enc = encodeURIComponent;
/** Image references keep their slashes (`/images/adguard/adguardhome:latest/json`). */
const encRef = (ref: string) => ref.split('/').map(enc).join('/');

/** Splits `registry:5000/repo:tag` into repository and tag; no tag means `latest`. */
function splitReference(ref: string): { repo: string; tag: string } {
  const slash = ref.lastIndexOf('/');
  const colon = ref.lastIndexOf(':');
  return colon > slash ? { repo: ref.slice(0, colon), tag: ref.slice(colon + 1) } : { repo: ref, tag: 'latest' };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const isEmpty = (v: unknown) =>
  v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0) || (typeof v === 'object' && !Array.isArray(v) && Object.keys(v as object).length === 0);

/** Reads the pull progress stream; an `error` entry is a failure. */
function checkPullStream(body: string): void {
  for (const line of body.split('\n')) {
    if (!line.trim()) continue;
    let entry: Json | null;
    try {
      entry = JSON.parse(line) as Json | null;
    } catch {
      continue;
    }
    const message = entry?.errorDetail?.message ?? entry?.error;
    if (typeof message === 'string' && message) throw new Error(message);
  }
}

/** `Config` of the new container: only what the user set, i.e. what differs from the old image's defaults. */
function userConfig(container: Json, oldImage: Json, sharedStack: boolean): Json {
  const cfg: Json = container.Config ?? {};
  const def: Json = oldImage.Config ?? {};
  const out: Json = {};

  // A container sharing another container's network stack cannot set these.
  if (!sharedStack && cfg.Hostname && cfg.Hostname !== String(container.Id).slice(0, 12)) out.Hostname = cfg.Hostname;
  for (const key of ['Domainname', 'MacAddress', 'StopTimeout', 'Shell']) {
    if (key === 'Domainname' && sharedStack) continue;
    if (!isEmpty(cfg[key])) out[key] = cfg[key];
  }
  for (const key of ['Tty', 'OpenStdin', 'StdinOnce']) {
    if (cfg[key]) out[key] = cfg[key];
  }
  for (const key of ['User', 'WorkingDir', 'Healthcheck', 'StopSignal', 'Entrypoint']) {
    if (!isEmpty(cfg[key]) && !same(cfg[key], def[key])) out[key] = cfg[key];
  }
  for (const key of ['ExposedPorts', 'Volumes']) {
    if (key === 'ExposedPorts' && sharedStack) continue;
    const inImage = (def[key] ?? {}) as Json;
    const added = Object.fromEntries(Object.entries((cfg[key] ?? {}) as Json).filter(([k]) => !(k in inImage)));
    if (Object.keys(added).length > 0) out[key] = added;
  }
  // An overridden entrypoint resets the image's command, so a command that equals the default must stay.
  if (!isEmpty(cfg.Cmd) && (out.Entrypoint !== undefined || !same(cfg.Cmd, def.Cmd))) out.Cmd = cfg.Cmd;

  const defEnv = new Set<string>(def.Env ?? []);
  const env = ((cfg.Env ?? []) as string[]).filter((e) => !defEnv.has(e));
  if (env.length > 0) out.Env = env;

  const defLabels: Json = def.Labels ?? {};
  const labels = Object.fromEntries(Object.entries((cfg.Labels ?? {}) as Json).filter(([k, v]) => defLabels[k] !== v));
  if (Object.keys(labels).length > 0) out.Labels = labels;
  return out;
}

/** HostConfig unchanged, plus the anonymous volumes re-attached by name at their old destination. */
function hostConfig(container: Json): Json {
  const hc: Json = structuredClone(container.HostConfig ?? {});
  const taken = new Set<string>();
  for (const b of (hc.Binds ?? []) as string[]) taken.add(b.split(':')[1] ?? '');
  for (const m of (hc.Mounts ?? []) as Json[]) taken.add(m.Target);
  for (const t of Object.keys(hc.Tmpfs ?? {})) taken.add(t);
  const anonymous = ((container.Mounts ?? []) as Json[]).filter(
    (m) => m.Type === 'volume' && m.Name && !taken.has(m.Destination),
  );
  // Compose declares anonymous volumes without a source; they get the old container's volume by destination.
  for (const m of (hc.Mounts ?? []) as Json[]) {
    if (m.Type !== 'volume' || m.Source) continue;
    const old = ((container.Mounts ?? []) as Json[]).find((o) => o.Type === 'volume' && o.Name && o.Destination === m.Target);
    if (old) m.Source = old.Name;
  }
  if (anonymous.length > 0) {
    hc.Mounts = [
      ...(hc.Mounts ?? []),
      ...anonymous.map((m) => ({ Type: 'volume', Source: m.Name, Target: m.Destination, ...(m.RW === false ? { ReadOnly: true } : {}) })),
    ];
  }
  return hc;
}

/** The endpoint configuration to recreate a network attachment (aliases, static addresses). */
function endpointConfig(network: string, ep: Json, oldId: string): Json {
  const out: Json = {};
  const aliases = ((ep.Aliases ?? []) as string[]).filter((a) => a !== oldId.slice(0, 12));
  if (aliases.length > 0 && network !== 'bridge') out.Aliases = aliases;
  if (!isEmpty(ep.IPAMConfig)) out.IPAMConfig = ep.IPAMConfig;
  if (!isEmpty(ep.Links)) out.Links = ep.Links;
  if (!isEmpty(ep.DriverOpts)) out.DriverOpts = ep.DriverOpts;
  return out;
}

/**
 * Asks the registry (through the Docker Engine API, nothing is pulled) whether the image of the container `name` has a
 * newer build: its digest is compared with the `RepoDigests` of the image the container runs.
 */
export async function newerImageAvailable(docker: DockerClient, name: string): Promise<boolean> {
  let container: Json;
  try {
    container = await docker.json('GET', `/containers/${enc(name)}/json`);
  } catch (err) {
    if (err instanceof DockerApiError && err.status === 404) throw new Error(`Container "${name}" not found`);
    throw err;
  }
  const reference = String(container.Config?.Image ?? '');
  if (reference.includes('@sha256:')) throw new Error(`Container "${name}" uses the image ${reference}, pinned by digest`);
  if (!reference || /^(sha256:)?[0-9a-f]{64}$/.test(reference)) throw new Error(`Container "${name}" was created from an image id, not a tag`);

  const running = await docker.json('GET', `/images/${encRef(String(container.Image))}/json`);
  const registry = await docker.json('GET', `/distribution/${encRef(reference)}/json`);
  const latest = registry.Descriptor?.digest;
  if (typeof latest !== 'string' || !latest) throw new Error(`The registry returned no digest for ${reference}`);
  const known = ((running.RepoDigests ?? []) as string[]).map((d) => d.slice(d.indexOf('@') + 1));
  return !known.includes(latest);
}

/**
 * Recreates the container `name` from the newest image of its reference, like `docker compose pull && docker compose up -d`
 * for that one container. The old container is kept (renamed) until the new one runs; failures roll back.
 */
export async function updateContainer(
  docker: DockerClient,
  name: string,
  opts: { now?: () => number; hostname?: string } = {},
): Promise<string> {
  const now = opts.now ?? Date.now;
  const own = opts.hostname ?? osHostname();

  let container: Json;
  try {
    container = await docker.json('GET', `/containers/${enc(name)}/json`);
  } catch (err) {
    if (err instanceof DockerApiError && err.status === 404) throw new Error(`Container "${name}" not found`);
    throw err;
  }
  const oldId = String(container.Id);
  const hostNetwork = String(container.HostConfig?.NetworkMode ?? '') === 'host';
  if (
    own &&
    ((/^[0-9a-f]{12,}$/i.test(own) && oldId.startsWith(own)) || (container.Config?.Hostname === own && !hostNetwork))
  ) {
    throw new Error('The dashboard cannot update its own container');
  }
  const containerName = String(container.Name ?? `/${name}`).replace(/^\//, '');

  const reference = String(container.Config?.Image ?? '');
  if (reference.includes('@sha256:')) {
    throw new Error(`Container "${name}" uses the image ${reference}, pinned by digest, which cannot be updated`);
  }
  if (!reference || /^(sha256:)?[0-9a-f]{64}$/.test(reference)) {
    throw new Error(`Container "${name}" was created from an image id, not a tag, which cannot be updated`);
  }

  const oldImage = await docker.json('GET', `/images/${encRef(String(container.Image))}/json`);
  const { repo, tag } = splitReference(reference);
  const pull = await docker.request('POST', `/images/create?fromImage=${enc(repo)}&tag=${enc(tag)}`);
  checkPullStream(pull.body);
  const newImage = await docker.json('GET', `/images/${encRef(`${repo}:${tag}`)}/json`);
  if (newImage.Id === oldImage.Id || newImage.Id === container.Image) throw new Error('Image is already up to date');

  const hc = hostConfig(container);
  const networks = Object.entries((container.NetworkSettings?.Networks ?? {}) as Json);
  const mode = String(hc.NetworkMode ?? '');
  const sharedStack = mode === 'host' || mode === 'none' || mode.startsWith('container:');
  const attachments = sharedStack ? [] : networks;
  const firstName = (attachments.find(([n]) => n === mode) ?? attachments[0])?.[0];
  const first = attachments.filter(([n]) => n === firstName);
  const rest = attachments.filter(([n]) => n !== firstName);

  const config = userConfig(container, oldImage, sharedStack);
  // Compose compares this label with the image id; keep it in step when it named the old image.
  const composeImage = 'com.docker.compose.image';
  if (container.Config?.Labels?.[composeImage] === container.Image) {
    config.Labels = { ...(config.Labels ?? {}), [composeImage]: newImage.Id };
  }

  const body: Json = {
    ...config,
    Image: reference,
    HostConfig: hc,
    ...(first.length > 0
      ? { NetworkingConfig: { EndpointsConfig: Object.fromEntries(first.map(([n, ep]) => [n, endpointConfig(n, ep, oldId)])) } }
      : {}),
  };

  const tempName = `${containerName}-old-${now()}`;
  let newId: string | undefined;
  let renamed = false;
  try {
    await docker.request('POST', `/containers/${enc(oldId)}/stop`, undefined, STOP_TIMEOUT_MS);
    await docker.request('POST', `/containers/${enc(oldId)}/rename?name=${enc(tempName)}`);
    renamed = true;
    newId = (await docker.json<{ Id: string }>('POST', `/containers/create?name=${enc(containerName)}`, body)).Id;
    for (const [network, ep] of rest) {
      await docker.request('POST', `/networks/${enc(network)}/connect`, {
        Container: newId,
        EndpointConfig: endpointConfig(network, ep, oldId),
      });
    }
    await docker.request('POST', `/containers/${enc(newId)}/start`);
  } catch (err) {
    // Every step is tried even when the one before failed, so DNS comes back as far as possible.
    const failed: string[] = [];
    const attempt = async (what: string, step: () => Promise<unknown>) => {
      try {
        await step();
      } catch (e) {
        failed.push(`${what}: ${e instanceof Error ? e.message : String(e)}`);
      }
    };
    if (newId) {
      const id = newId;
      await attempt('removing the new container', () => docker.request('DELETE', `/containers/${enc(id)}?force=true`));
    }
    if (renamed) {
      await attempt(`renaming the old container back to "${containerName}"`, () =>
        docker.request('POST', `/containers/${enc(oldId)}/rename?name=${enc(containerName)}`),
      );
    }
    await attempt('starting the old container', () => docker.request('POST', `/containers/${enc(oldId)}/start`));
    const cause = err instanceof Error ? err.message : String(err);
    if (failed.length === 0) throw new Error(`${cause} (the previous container is running again)`);
    throw new Error(`${cause} (rollback incomplete, check container "${containerName}": ${failed.join('; ')})`);
  }

  try {
    await docker.request('DELETE', `/containers/${enc(oldId)}`);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.warn(`Updated ${containerName}, but the old container ${tempName} could not be removed: ${detail}`);
  }
  return newId;
}
