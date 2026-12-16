import type { FastifyInstance } from 'fastify';
import { ADVANCED_DEFAULTS, DEFAULT_COLORS, isValidDockerHost } from '../config.ts';
import { DockerClient } from '../docker.ts';
import { errorMessage } from '../http.ts';
import { type ConfigProblem, type StoredConfig, nextServerId, validateConfig } from '../config-store.ts';

const DOCKER_TEST_TIMEOUT_MS = 5_000;

export type ConfigSource = 'store' | 'environment';

interface Deps {
  current: () => { source: ConfigSource; config: StoredConfig };
  /** Saves and applies a validated configuration. */
  apply: (config: StoredConfig) => void;
  /** A reason while the configuration must not be changed (update or rollout running). */
  busy: () => string | undefined;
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
  'auth',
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
  auth: ['username', 'password'],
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
    ...(auth ? { auth: (({ password, ...a }) => ({ ...a, passwordSet: present(password) }))(auth) } : {}),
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
    if (FORBIDDEN_KEYS.has(key) || !TOP_LEVEL_KEYS.includes(key)) errors.push({ path: key, message: 'Unknown setting' });
  }

  const merged: Obj = { ...(current as unknown as Obj) };
  for (const key of TOP_LEVEL_KEYS) {
    if (key === 'servers' || !(key in patch)) continue;
    const value = patch[key];
    if (value === undefined) continue;
    if (value === null) delete merged[key];
    else if (isObject(value) && (key === 'sync' || key === 'auth' || key === 'oidc')) {
      merged[key] = mergeObject(isObject(merged[key]) ? (merged[key] as Obj) : undefined, value, key, key, errors);
    }
    else merged[key] = value;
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
  app.get('/api/config', async () => {
    const { source, config } = d.current();
    return publicConfig(source, config);
  });

  app.patch('/api/config', async (req, reply) => {
    const busy = d.busy();
    if (busy) return reply.code(409).send({ errors: [{ path: '', message: busy }] });
    const { config: base } = d.current();
    const { config, errors } = mergePatch(base, req.body);
    errors.push(...validateConfig(config));
    if (errors.length > 0) return reply.code(400).send({ errors });
    try {
      d.apply(config as StoredConfig);
    } catch {
      // The cause may mention configured values, so it is neither returned nor logged.
      app.log.error('The configuration could not be applied; the previous configuration is still active');
      return reply.code(500).send({ error: 'The configuration could not be applied; the previous configuration is still active' });
    }
    const { source, config: applied } = d.current();
    return publicConfig(source, applied);
  });

  /** Checks a connection without saving anything; the answer is always 200 with `{ ok }` or `{ ok: false, error }`. */
  app.post('/api/config/test', async (req, reply) => {
    const body = isObject(req.body) ? req.body : {};
    if (body.kind !== 'docker') return reply.code(400).send({ errors: [{ path: 'kind', message: 'Unknown kind of connection check' }] });
    if (!isValidDockerHost(body.dockerHost)) {
      return { ok: false, error: 'The Docker host must be unix:///path or tcp://host:port' };
    }
    try {
      await new DockerClient(body.dockerHost as string).ping(DOCKER_TEST_TIMEOUT_MS);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: errorMessage(err) || 'The Docker API did not answer' };
    }
  });
}
