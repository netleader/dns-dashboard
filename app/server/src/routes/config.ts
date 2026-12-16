import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ADVANCED_DEFAULTS, DEFAULT_COLORS, DEFAULT_OIDC_NAME, activeSignIn, authModeOf, isValidDockerHost } from '../config.ts';
import { DockerClient } from '../docker.ts';
import { HttpError, basicAuth, errorMessage, request } from '../http.ts';
import { type ConfigProblem, type StoredConfig, nextServerId, validateConfig } from '../config-store.ts';
import { MIN_PASSWORD_LENGTH, accountPasswordOk, hashPassword } from '../password.ts';

const DOCKER_TEST_TIMEOUT_MS = 5_000;

export type ConfigSource = 'store';

interface Deps {
  current: () => { source: ConfigSource; config: StoredConfig };
  /** Saves and applies a validated configuration; rejects when it cannot be applied (nothing is saved then). */
  apply: (config: StoredConfig) => Promise<void>;
  /** Signs the requester in as `username` with a fresh session cookie. */
  startSession: (req: FastifyRequest, reply: FastifyReply, username: string) => void;
  /** A reason while the configuration must not be changed (update or rollout running). */
  busy: () => string | undefined;
  /** The brute-force throttle shared with sign-in, per client address. */
  throttle: {
    retryAfter: (ip: string) => number;
    fail: (ip: string) => void;
    reset: (ip: string) => void;
  };
}

/** Checks a connection with the given credentials; the answer never contains secrets. */
async function checkConnection(kind: 'adguard' | 'sync', url: string, username: string | undefined, password: string | undefined) {
  const path = kind === 'adguard' ? '/control/status' : '/api/v1/status';
  try {
    const body = await request<{ version?: unknown }>(`${url.replace(/\/+$/, '')}${path}`, {
      headers: basicAuth(username, password),
      timeoutMs: 10_000,
    });
    if (kind === 'adguard') {
      if (!isObject(body) || typeof body.version !== 'string') return { ok: false, error: 'Not an AdGuard Home server' };
      return { ok: true, version: body.version };
    }
    return { ok: true };
  } catch (err) {
    let error = 'The server could not be reached';
    if (err instanceof HttpError) {
      error = err.status === 401 || err.status === 403 ? 'Sign-in rejected: check username and password' : `The server answered with HTTP ${err.status}`;
    } else if (err instanceof Error && err.name === 'TimeoutError') error = 'The server did not answer within 10 seconds';
    else if (err instanceof SyntaxError) error = 'The server did not answer with the expected data';
    return { ok: false, error };
  }
}

type Obj = Record<string, unknown>;

const isObject = (v: unknown): v is Obj => v !== null && typeof v === 'object' && !Array.isArray(v);
const present = (v: unknown) => v !== undefined && v !== null && v !== '';

const TOP_LEVEL_KEYS = [
  'servers',
  'sync',
  'origin',
  'pollInterval',
  'querylogPollInterval',
  'historyRawDays',
  'historyHourlyDays',
  'dnsProbeDomain',
  'dnsProbeInterval',
  'updateCheckUrl',
  'authMode',
  'oidc',
  'sessionDays',
  'logLevel',
  'dockerHost',
];
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
/** Fields of the nested objects, as in AppConfig; anything else is rejected. */
const NESTED_KEYS = {
  server: ['id', 'name', 'url', 'username', 'password', 'color', 'dnsAddress', 'updateUrl', 'updateToken', 'updateContainer'],
  sync: ['url', 'username', 'password'],
  oidc: ['issuer', 'clientId', 'clientSecret', 'publicUrl', 'name', 'scopes', 'allowedGroups'],
};
type NestedKind = keyof typeof NESTED_KEYS;
const URL_FIELDS = new Set(['url', 'updateUrl', 'publicUrl']);

/** The configuration as the API shows it: secrets are replaced by `<field>Set` flags. */
export function publicConfig(source: ConfigSource, cfg: StoredConfig) {
  const { servers, sync, auth, oidc, ...rest } = cfg;
  return {
    source,
    ...rest,
    defaults: ADVANCED_DEFAULTS,
    servers: servers.map(({ password, updateToken, ...s }) => ({ ...s, passwordSet: present(password), updateTokenSet: present(updateToken) })),
    ...(sync ? { sync: (({ password, ...s }) => ({ ...s, passwordSet: present(password) }))(sync) } : {}),
    authMode: authModeOf(cfg),
    ...(auth ? { auth: { username: auth.username, passwordSet: present(auth.password) || present(auth.passwordHash) } } : {}),
    ...(oidc ? { oidc: (({ clientSecret, ...o }) => ({ ...o, clientSecretSet: present(clientSecret) }))(oidc) } : {}),
  };
}

/** Merges `patch` onto `base`: a `null` removes a field (for a secret: clears it), an absent field is kept. */
function mergeObject(base: Obj | undefined, patch: Obj, kind: NestedKind, path: string, errors: ConfigProblem[]): Obj {
  const out: Obj = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (FORBIDDEN_KEYS.has(key) || !NESTED_KEYS[kind].includes(key)) {
      errors.push({ path: path ? `${path}.${key}` : key, message: 'Unknown setting' });
      continue;
    }
    if (value === null) delete out[key];
    else if (value !== undefined) out[key] = URL_FIELDS.has(key) && typeof value === 'string' ? value.replace(/\/+$/, '') : value;
  }
  return out;
}

/** Applies a partial configuration onto the current one. Returns the candidate (not yet validated) plus structural problems. */
export function mergePatch(current: StoredConfig, patch: unknown): { config: unknown; errors: ConfigProblem[] } {
  const errors: ConfigProblem[] = [];
  if (!isObject(patch)) return { config: current, errors: [{ path: '', message: 'The request body must be a JSON object' }] };
  for (const key of Object.keys(patch)) {
    if (key === 'auth') errors.push({ path: 'auth', message: 'The local account is changed with POST /api/config/account' });
    else if (FORBIDDEN_KEYS.has(key) || !TOP_LEVEL_KEYS.includes(key)) errors.push({ path: key, message: 'Unknown setting' });
  }

  const merged: Obj = { ...(current as unknown as Obj), authMode: authModeOf(current) };
  for (const key of TOP_LEVEL_KEYS) {
    if (key === 'servers' || !(key in patch)) continue;
    const value = patch[key];
    if (value === undefined) continue;
    if (value === null) delete merged[key];
    else if (isObject(value) && (key === 'sync' || key === 'oidc')) {
      merged[key] = mergeObject(isObject(merged[key]) ? (merged[key] as Obj) : undefined, value, key, key, errors);
    }
    else merged[key] = value;
  }

  if (isObject(merged.oidc)) {
    const oidc: Obj = { ...merged.oidc };
    if (oidc.name === undefined) oidc.name = DEFAULT_OIDC_NAME;
    // Blank entries are dropped as long as a real group remains; a list of blanks only is reported by validateConfig.
    if (Array.isArray(oidc.allowedGroups) && oidc.allowedGroups.every((g) => typeof g === 'string')) {
      const real = (oidc.allowedGroups as string[]).map((g) => g.trim()).filter((g) => g !== '');
      if (real.length > 0) oidc.allowedGroups = real;
    }
    merged.oidc = oidc;
  }

  if (patch.servers !== undefined) {
    if (!Array.isArray(patch.servers)) {
      merged.servers = patch.servers;
    } else {
      const existing = new Map(current.servers.map((s) => [s.id, s as unknown as Obj]));
      const entries = patch.servers.map((e: unknown, i) => {
        if (!isObject(e)) return { entry: e, fresh: false };
        if (typeof e.id === 'string' && e.id !== '') {
          if (!existing.has(e.id)) errors.push({ path: `servers[${i}].id`, message: 'Unknown server id' });
          return { entry: mergeObject(existing.get(e.id), e, 'server', `servers[${i}]`, errors), fresh: false };
        }
        return { entry: mergeObject(undefined, e, 'server', `servers[${i}]`, errors), fresh: true };
      });
      const taken = entries.flatMap(({ entry, fresh }) => (!fresh && isObject(entry) && typeof entry.id === 'string' ? [entry.id] : []));
      merged.servers = entries.map(({ entry, fresh }, i) => {
        if (!fresh || !isObject(entry)) return entry;
        const id = nextServerId(taken);
        if (id === undefined) return entry;
        taken.push(id);
        const n = Number(id.slice(3));
        return ({ name: id.toUpperCase(), color: DEFAULT_COLORS[(n - 1) % DEFAULT_COLORS.length], ...entry, id });
      });
    }
  }
  return { config: merged, errors };
}

export function registerConfigRoutes(app: FastifyInstance, d: Deps) {
  /** Checks a connection without saving anything; the answer is `{ ok }` or `{ ok: false, error }`. */
  app.post('/api/config/test', async (req, reply) => {
    const b = isObject(req.body) ? req.body : {};
    if (b.kind === 'docker') {
      if (!isValidDockerHost(b.dockerHost)) {
        return { ok: false, error: 'The Docker host must be unix:///path or tcp://host:port' };
      }
      try {
        await new DockerClient(b.dockerHost as string).ping(DOCKER_TEST_TIMEOUT_MS);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: errorMessage(err) || 'The Docker API did not answer' };
      }
    }
    if (b.kind !== 'adguard' && b.kind !== 'sync') {
      return reply.code(400).send({ errors: [{ path: 'kind', message: 'Unknown kind of connection check' }] });
    }
    if (typeof b.url !== 'string') return reply.code(400).send({ error: 'url is required' });
    let protocol = '';
    try {
      protocol = new URL(b.url).protocol;
    } catch {
      // reported below
    }
    if (protocol !== 'http:' && protocol !== 'https:') return { ok: false, error: 'The URL must be a valid http: or https: URL' };
    const username = typeof b.username === 'string' && b.username !== '' ? b.username : undefined;
    let password = typeof b.password === 'string' && b.password !== '' ? b.password : undefined;
    if (password === undefined && typeof b.serverId === 'string') {
      password = d.current().config.servers.find((s) => s.id === b.serverId)?.password;
    }
    return checkConnection(b.kind, b.url, username, password);
  });

  app.get('/api/config', async () => {
    const { source, config } = d.current();
    return publicConfig(source, config);
  });

  /** Applies a configuration; the cause of a failure may mention configured values, so only a fixed text is logged. */
  const applyOrFail = async (config: StoredConfig, reply: FastifyReply): Promise<boolean> => {
    try {
      await d.apply(config);
      return true;
    } catch {
      app.log.error('Applying the configuration failed; the previous configuration is still active');
      reply.code(500).send({ error: 'The configuration could not be applied; the previous configuration is still active' });
      return false;
    }
  };

  app.patch('/api/config', async (req, reply) => {
    const busy = d.busy();
    if (busy) return reply.code(409).send({ errors: [{ path: '', message: busy }] });
    const { config: base } = d.current();
    const { config, errors } = mergePatch(base, req.body);
    // A configuration without servers (right after the first-run setup) may keep none until servers are added.
    const noServersYet = base.servers.length === 0 && isObject(req.body) && !('servers' in req.body);
    errors.push(...validateConfig(config, { allowNoServers: noServersYet }));
    if (errors.length > 0) return reply.code(400).send({ errors });
    if (!(await applyOrFail(config as StoredConfig, reply))) return reply;
    const { source, config: applied } = d.current();
    return publicConfig(source, applied);
  });

  // Changing the local account: needs the current password (unless there is no account yet) and signs out all other sessions.
  app.post('/api/config/account', async (req, reply) => {
    const body = isObject(req.body) ? req.body : {};
    const { currentPassword, username, newPassword } = body;
    const { config: base } = d.current();
    const account = base.auth;
    const errors: ConfigProblem[] = [];

    if (account) {
      const wait = d.throttle.retryAfter(req.ip);
      if (wait > 0) return reply.code(429).header('Retry-After', String(wait)).send({ error: 'Too many failed attempts' });
    }
    if (account && (typeof currentPassword !== 'string' || !(await accountPasswordOk(account, currentPassword)))) {
      d.throttle.fail(req.ip);
      errors.push({ path: 'currentPassword', message: 'The current password is not correct' });
    }
    if (username !== undefined && (typeof username !== 'string' || username.trim() === '')) {
      errors.push({ path: 'username', message: 'Must be a non-empty text' });
    }
    if (newPassword !== undefined && (typeof newPassword !== 'string' || newPassword.length < MIN_PASSWORD_LENGTH)) {
      errors.push({ path: 'newPassword', message: `Must have at least ${MIN_PASSWORD_LENGTH} characters` });
    }
    if (!account) {
      if (username === undefined) errors.push({ path: 'username', message: 'A username is required' });
      if (newPassword === undefined) errors.push({ path: 'newPassword', message: 'A password is required' });
    } else if (username === undefined && newPassword === undefined) {
      errors.push({ path: 'newPassword', message: 'Nothing to change' });
    }
    if (errors.length > 0) return reply.code(400).send({ errors });

    const name = typeof username === 'string' ? username.trim() : account!.username;
    const plain = typeof newPassword === 'string' ? newPassword : (currentPassword as string);
    const next = { ...base, authMode: authModeOf(base), auth: { username: name, passwordHash: await hashPassword(plain) } };
    if (!(await applyOrFail(next, reply))) return reply;
    d.throttle.reset(req.ip);
    if (activeSignIn(d.current().config).auth) d.startSession(req, reply, name);
    return { ok: true, username: name };
  });
}
