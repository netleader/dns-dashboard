import { chmodSync, closeSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ADVANCED_RANGES, AUTH_MODES, type AdvancedKey, type AppConfig, LOG_LEVELS, authModeOf, isValidDockerHost } from './config.ts';
import { isPasswordHash } from './password.ts';

/** Everything that is configurable at runtime; `dataDir` and `port` stay Docker/environment basics. */
export type StoredConfig = Omit<AppConfig, 'dataDir' | 'port' | AdvancedKey> & Partial<Pick<AppConfig, AdvancedKey>>;

export interface ConfigProblem {
  path: string;
  message: string;
}

const SCHEMA_VERSION = 1;
const SERVER_IDS = ['dns1', 'dns2', 'dns3', 'dns4'];

/** Persistent configuration: one JSON document (with a schema version) in `<dataDir>/config.db`, readable by the owner only. */
export class ConfigStore {
  private readonly db: DatabaseSync;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true });
    const file = join(dataDir, 'config.db');
    // Create the file with 0600 before SQLite touches it; SQLite gives its journal files the same mode.
    closeSync(openSync(file, 'a', 0o600));
    chmodSync(file, 0o600);
    this.db = new DatabaseSync(file);
    this.db.exec('CREATE TABLE IF NOT EXISTS config (id INTEGER PRIMARY KEY CHECK (id = 1), doc TEXT NOT NULL)');
  }

  /** The saved configuration, or undefined while nothing has been saved. */
  get(): StoredConfig | undefined {
    const row = this.db.prepare('SELECT doc FROM config WHERE id = 1').get() as { doc: string } | undefined;
    if (!row) return undefined;
    try {
      const { schemaVersion: _version, ...config } = JSON.parse(row.doc) as StoredConfig & { schemaVersion: number };
      if (config === null || typeof config !== 'object' || !Array.isArray(config.servers)) throw new Error('shape');
      return config;
    } catch {
      throw new Error('config.db contains an invalid configuration document');
    }
  }

  save(cfg: StoredConfig): void {
    const doc = JSON.stringify({ schemaVersion: SCHEMA_VERSION, ...cfg });
    this.db
      .prepare('INSERT INTO config (id, doc) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET doc = excluded.doc')
      .run(doc);
  }

  close(): void {
    this.db.close();
  }
}

/** The lowest free server id (`dns1`..`dns4`), or undefined when all are taken. */
export function nextServerId(existingIds: readonly string[]): string | undefined {
  return SERVER_IDS.find((id) => !existingIds.includes(id));
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

function isUrl(v: unknown, protocols: string[]): boolean {
  if (typeof v !== 'string') return false;
  try {
    return protocols.includes(new URL(v).protocol);
  } catch {
    return false;
  }
}

/**
 * Validates a whole configuration with the rules `loadConfig` applies to the environment. Reports every problem
 * with its field path. Messages never contain values of the configuration, so secrets cannot leak through them.
 */
export function validateConfig(cfg: unknown, opts: { allowNoServers?: boolean } = {}): ConfigProblem[] {
  const errors: ConfigProblem[] = [];
  const err = (path: string, message: string) => errors.push({ path, message });
  if (!isObject(cfg)) return [{ path: '', message: 'The configuration must be an object' }];

  const present = (v: unknown) => v !== undefined && v !== null && v !== '';
  const text = (path: string, v: unknown, required: boolean) => {
    if (v === undefined || v === null) {
      if (required) err(path, 'A value is required');
    } else if (typeof v !== 'string' || (required && v.trim() === '')) {
      err(path, required ? 'Must be a non-empty text' : 'Must be a text');
    }
  };
  const url = (path: string, v: unknown, required: boolean) => {
    if (v === undefined || v === null) {
      if (required) err(path, 'A URL is required');
    } else if (!isUrl(v, ['http:', 'https:'])) {
      err(path, 'Must be a valid http: or https: URL');
    }
  };
  const int = (path: string, v: unknown, min: number, max: number, required = true) => {
    if (v === undefined && !required) return;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
      err(path, `Must be an integer between ${min} and ${max}`);
    }
  };
  /** Username and password come together; the message names the missing half. */
  const pair = (base: string, o: Record<string, unknown>) => {
    const hasUser = present(o.username);
    const hasPass = present(o.password);
    if (hasUser && !hasPass) err(`${base}.password`, 'A password is required when a username is set');
    if (hasPass && !hasUser) err(`${base}.username`, 'A username is required when a password is set');
    text(`${base}.username`, o.username, false);
    if (o.password !== undefined && o.password !== null && typeof o.password !== 'string') {
      err(`${base}.password`, 'Must be a text');
    }
  };

  // Servers: 1 to 4.
  let serverIds: string[] | undefined;
  const minServers = opts.allowNoServers ? 0 : 1;
  if (!Array.isArray(cfg.servers) || cfg.servers.length < minServers || cfg.servers.length > 4) {
    err('servers', `Between ${minServers} and 4 servers are required`);
  } else {
    serverIds = [];
    cfg.servers.forEach((s: unknown, i) => {
      const base = `servers[${i}]`;
      if (!isObject(s)) {
        err(base, 'Must be an object');
        return;
      }
      if (typeof s.id !== 'string' || !SERVER_IDS.includes(s.id)) err(`${base}.id`, 'Must be one of dns1, dns2, dns3, dns4');
      else if (serverIds!.includes(s.id)) err(`${base}.id`, 'Is used by another server');
      else serverIds!.push(s.id);
      text(`${base}.name`, s.name, true);
      url(`${base}.url`, s.url, true);
      text(`${base}.color`, s.color, true);
      pair(base, s);
      text(`${base}.dnsAddress`, s.dnsAddress, false);
      url(`${base}.updateUrl`, s.updateUrl, false);
      text(`${base}.updateToken`, s.updateToken, false);
      text(`${base}.updateContainer`, s.updateContainer, false);
      if (present(s.updateToken) && !present(s.updateUrl)) err(`${base}.updateToken`, 'An update token requires an update URL');
      if (present(s.updateContainer) && present(s.updateUrl)) {
        err(`${base}.updateContainer`, 'Use either an update container or an update URL, not both');
      }
    });
  }

  if (cfg.sync !== undefined && cfg.sync !== null) {
    if (!isObject(cfg.sync)) err('sync', 'Must be an object');
    else {
      url('sync.url', cfg.sync.url, true);
      pair('sync', cfg.sync);
    }
  }

  if (typeof cfg.origin !== 'string') err('origin', 'Must be "auto" or a server id');
  else if (cfg.origin !== 'auto' && serverIds !== undefined && !serverIds.includes(cfg.origin)) {
    err('origin', `Must be one of: ${['auto', ...serverIds].join(', ')}`);
  }

  // Advanced options are optional: absent means the default.
  for (const key of Object.keys(ADVANCED_RANGES) as Array<keyof typeof ADVANCED_RANGES>) {
    const [min, max] = ADVANCED_RANGES[key];
    int(key, cfg[key], min, max, false);
  }
  int('sessionDays', cfg.sessionDays, 1, 365, false);
  if (cfg.dnsProbeDomain !== undefined) text('dnsProbeDomain', cfg.dnsProbeDomain, true);
  if (cfg.updateCheckUrl !== undefined) url('updateCheckUrl', cfg.updateCheckUrl, true);
  if (cfg.logLevel !== undefined && (typeof cfg.logLevel !== 'string' || !LOG_LEVELS.includes(cfg.logLevel))) {
    err('logLevel', `Must be one of: ${LOG_LEVELS.join(', ')}`);
  }
  if (cfg.dockerHost !== undefined && !isValidDockerHost(cfg.dockerHost)) {
    err('dockerHost', 'Must be unix:///path or tcp://host:port');
  }

  const authMode = cfg.authMode;
  if (authMode !== undefined && (typeof authMode !== 'string' || !(AUTH_MODES as readonly string[]).includes(authMode))) {
    err('authMode', `Must be one of: ${AUTH_MODES.join(', ')}`);
  }
  const mode = authMode === undefined || (AUTH_MODES as readonly string[]).includes(authMode as string)
    ? authModeOf({ authMode: authMode as AppConfig['authMode'], auth: cfg.auth as AppConfig['auth'], oidc: cfg.oidc as AppConfig['oidc'] })
    : 'none';
  const localOn = mode === 'local' || mode === 'local+oidc';
  const oidcOn = mode === 'oidc' || mode === 'local+oidc';

  if (cfg.auth !== undefined && cfg.auth !== null) {
    if (!isObject(cfg.auth)) err('auth', 'Must be an object');
    else {
      if (!present(cfg.auth.username)) err('auth.username', 'A username is required');
      if (!present(cfg.auth.password) && !present(cfg.auth.passwordHash)) err('auth.password', 'A password is required');
      text('auth.username', cfg.auth.username, false);
      text('auth.password', cfg.auth.password, false);
      if (present(cfg.auth.passwordHash) && !isPasswordHash(cfg.auth.passwordHash)) err('auth.passwordHash', 'Must be a scrypt hash');
    }
  } else if (localOn) {
    err('auth', 'This sign-in mode needs a local account');
  }

  if (cfg.oidc !== undefined && cfg.oidc !== null) {
    const o = cfg.oidc;
    if (!isObject(o)) err('oidc', 'Must be an object');
    else if (oidcOn) {
      if (!isUrl(o.issuer, ['https:'])) err('oidc.issuer', 'Must be a valid https: URL');
      text('oidc.clientId', o.clientId, true);
      text('oidc.clientSecret', o.clientSecret, true);
      url('oidc.publicUrl', o.publicUrl, true);
      text('oidc.name', o.name, true);
      if (!Array.isArray(o.scopes) || o.scopes.some((s) => typeof s !== 'string') || !o.scopes.includes('openid')) {
        err('oidc.scopes', 'Must be a list of scopes containing "openid"');
      }
      if (o.allowedGroups !== undefined && o.allowedGroups !== null) {
        const g = o.allowedGroups;
        if (!Array.isArray(g) || g.some((x) => typeof x !== 'string')) err('oidc.allowedGroups', 'Must be a list of group names');
        else if (g.length > 0 && g.every((x) => x.trim() === '')) err('oidc.allowedGroups', 'Needs at least one group name; leave it out to allow everyone');
      }
    }
  } else if (oidcOn) {
    err('oidc', 'This sign-in mode needs the OIDC settings');
  }

  return errors;
}
