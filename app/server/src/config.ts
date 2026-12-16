import { readFileSync } from 'node:fs';
import { redactUrl } from './redact.ts';

export interface ServerConfig {
  id: string;
  name: string;
  url: string;
  username?: string;
  password?: string;
  color: string;
  /** Address used for the port-53 probe; defaults to the URL's host. */
  dnsAddress?: string;
  /** Webhook that updates this server (e.g. Watchtower's HTTP API); POSTed to by the update action. */
  updateUrl?: string;
  /** Sent as `Authorization: Bearer <token>` to updateUrl. A secret: never log it or send it to the browser. */
  updateToken?: string;
  /** Name of the AdGuard Home container, updated through the Docker Engine API (see AppConfig.dockerHost). */
  updateContainer?: string;
}

export interface SyncConfig {
  url: string;
  username?: string;
  password?: string;
}

export interface AppConfig {
  servers: ServerConfig[];
  sync?: SyncConfig;
  /** 'auto' = take the origin from AdGuard Home Sync, otherwise a server id. */
  origin: string;
  pollInterval: number;
  querylogPollInterval: number;
  historyRawDays: number;
  historyHourlyDays: number;
  dnsProbeDomain: string;
  /** Seconds between port-53 probes. Every probe is a real query and shows up in AdGuard's log. */
  dnsProbeInterval: number;
  /** Release channel (JSON with a `version`) for servers without a working built-in update check. */
  updateCheckUrl: string;
  dataDir: string;
  port: number;
  /**
   * How users sign in. Absent in the environment configuration and in stores written before the sign-in tab;
   * authModeOf() derives it from `auth` and `oidc` then.
   */
  authMode?: AuthMode;
  /**
   * The local account (session cookie; Basic Auth stays accepted for API clients). The store keeps a scrypt
   * `passwordHash`; a plain `password` comes from the environment or a store written before hashing.
   */
  auth?: LocalAccount;
  /** Optional sign-in through OpenID Connect; set when OIDC_ISSUER, OIDC_CLIENT_ID, OIDC_CLIENT_SECRET and PUBLIC_URL are set. */
  oidc?: OidcConfig;
  /** Lifetime of a sign-in session in days; loadConfig always sets it, DEFAULT_SESSION_DAYS applies if absent. */
  sessionDays?: number;
  logLevel: string;
  /** Docker Engine API: `unix:///path` or `tcp://host:port` (plain HTTP, for a socket proxy). loadConfig always sets it. */
  dockerHost?: string;
}

export type AuthMode = 'local' | 'oidc' | 'local+oidc' | 'none';
export const AUTH_MODES: readonly AuthMode[] = ['local', 'oidc', 'local+oidc', 'none'];

export interface LocalAccount {
  username: string;
  /** A secret: plain only for the environment configuration or legacy stores. */
  password?: string;
  /** `scrypt$…`, see password.ts. */
  passwordHash?: string;
}

export interface OidcConfig {
  /** Issuer URL exactly as configured (the ID token's `iss` must match it, including a trailing slash). */
  issuer: string;
  clientId: string;
  /** A secret: never log it, echo it in errors or send it to the browser. */
  clientSecret: string;
  /** External base URL of the dashboard without a trailing slash. */
  publicUrl: string;
  /** Label of the sign-in button. */
  name: string;
  scopes: string[];
  /** When set, the ID token's `groups` claim must contain at least one of these. */
  allowedGroups?: string[];
}

export const DEFAULT_DOCKER_HOST = 'unix:///var/run/docker.sock';
export const DEFAULT_SESSION_DAYS = 30;
export const DEFAULT_OIDC_NAME = 'SSO';
export const DEFAULT_OIDC_SCOPES = ['openid', 'profile', 'email'];
export const DEFAULT_UPDATE_CHECK_URL = 'https://static.adtidy.org/adguardhome/release/version.json';
export const DEFAULT_COLORS = ['#199e70', '#9085e9', '#e66767', '#c98500'];
export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'];
export const DEFAULT_DNS_PROBE_DOMAIN = 'example.com';
export const DEFAULT_LOG_LEVEL = 'warn';

/** Allowed integer range `[min, max]` of the numeric advanced options (shared by loadConfig and the stored-config validation). */
export const ADVANCED_RANGES = {
  pollInterval: [3, 300],
  querylogPollInterval: [2, 300],
  historyRawDays: [1, 90],
  historyHourlyDays: [7, 1825],
  dnsProbeInterval: [10, 3600],
} as const;

/** The advanced options: optional in the stored configuration, where an absent one means its default. */
export const ADVANCED_DEFAULTS = {
  pollInterval: 10,
  querylogPollInterval: 5,
  historyRawDays: 7,
  historyHourlyDays: 365,
  dnsProbeDomain: DEFAULT_DNS_PROBE_DOMAIN,
  dnsProbeInterval: 60,
  updateCheckUrl: DEFAULT_UPDATE_CHECK_URL,
  dockerHost: DEFAULT_DOCKER_HOST,
  logLevel: DEFAULT_LOG_LEVEL,
};
export type AdvancedKey = keyof typeof ADVANCED_DEFAULTS;

/** True for `unix:///path` and `tcp://host:port` (port 1..65535). */
export function isValidDockerHost(v: unknown): boolean {
  if (typeof v !== 'string') return false;
  if (/^unix:\/\/\/.+/.test(v)) return true;
  const tcp = /^tcp:\/\/([^/:\s]+|\[[0-9a-fA-F:.]+\]):(\d{1,5})$/.exec(v);
  return tcp !== null && Number(tcp[2]) >= 1 && Number(tcp[2]) <= 65535;
}

/** Fills the advanced options a stored configuration leaves out with their defaults. */
export function withDefaults<T extends Partial<typeof ADVANCED_DEFAULTS>>(cfg: T): T & typeof ADVANCED_DEFAULTS {
  return { ...ADVANCED_DEFAULTS, ...cfg };
}

/** The sign-in mode of a configuration: the explicit one, otherwise derived from the configured account and OIDC. */
export function authModeOf(cfg: Pick<AppConfig, 'authMode' | 'auth' | 'oidc'>): AuthMode {
  if (cfg.authMode !== undefined) return cfg.authMode;
  if (cfg.auth && cfg.oidc) return 'local+oidc';
  if (cfg.oidc) return 'oidc';
  return cfg.auth ? 'local' : 'none';
}

/** What is switched on by the sign-in mode: the local account and/or OIDC (nothing for mode `none`). */
export function activeSignIn(cfg: Pick<AppConfig, 'authMode' | 'auth' | 'oidc'>): { auth?: LocalAccount; oidc?: OidcConfig } {
  const mode = authModeOf(cfg);
  return {
    ...(mode !== 'oidc' && mode !== 'none' && cfg.auth ? { auth: cfg.auth } : {}),
    ...(mode !== 'local' && mode !== 'none' && cfg.oidc ? { oidc: cfg.oidc } : {}),
  };
}

/** The configuration while the first-run setup is pending: no servers yet, every other option at its default. */
export function emptyConfig(): Omit<AppConfig, 'dataDir' | 'port' | AdvancedKey> {
  return { servers: [], origin: 'auto', sessionDays: DEFAULT_SESSION_DAYS };
}


interface Raw {
  value: string;
  /** True if the value was read from a `<VAR>_FILE`; such values are never echoed in error messages. */
  fromFile: boolean;
}

/**
 * Builds the configuration from environment variables only. Every variable also accepts `<VAR>_FILE`
 * (path to a file holding the value, e.g. a Docker secret). All problems are collected and thrown as
 * one Error with one line per problem; messages never contain passwords or file contents.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const errors: string[] = [];

  /** Reads a variable (or its _FILE variant). Unset or blank means undefined. */
  const read = (name: string): Raw | undefined => {
    const inline = env[name];
    const file = env[`${name}_FILE`];
    const hasInline = inline !== undefined && inline.trim() !== '';
    const hasFile = file !== undefined && file.trim() !== '';
    if (hasInline && hasFile) {
      errors.push(`${name} and ${name}_FILE are both set; use only one`);
      return undefined;
    }
    if (hasFile) {
      try {
        const content = readFileSync(file, 'utf8').trim();
        return content === '' ? undefined : { value: content, fromFile: true };
      } catch {
        errors.push(`${name}_FILE: cannot read file "${file}"`);
        return undefined;
      }
    }
    return hasInline ? { value: inline.trim(), fromFile: false } : undefined;
  };

  const str = (name: string): string | undefined => read(name)?.value;

  /** Shows a value in an error message unless it came from a file. */
  const shown = (raw: Raw) => (raw.fromFile ? '(value from file)' : `"${raw.value}"`);

  const url = (name: string): string | undefined => {
    const raw = read(name);
    if (!raw) return undefined;
    let ok = false;
    try {
      const u = new URL(raw.value);
      ok = u.protocol === 'http:' || u.protocol === 'https:';
    } catch {
      // handled below
    }
    if (!ok) {
      const display = raw.fromFile ? '(value from file)' : `"${redactUrl(raw.value)}"`;
      errors.push(`${name}: invalid URL ${display} (only http: and https: URLs are allowed)`);
      return undefined;
    }
    return raw.value.replace(/\/+$/, '');
  };

  const int = (name: string, def: number, min: number, max: number): number => {
    const raw = read(name);
    if (!raw) return def;
    const n = Number(raw.value);
    if (!/^[+-]?\d+$/.test(raw.value) || !Number.isInteger(n) || n < min || n > max) {
      errors.push(`${name}: invalid value ${shown(raw)}, expected an integer between ${min} and ${max}`);
      return def;
    }
    return n;
  };

  /** Username and password must come together. */
  const credentials = (userVar: string, passVar: string) => {
    const username = str(userVar);
    const password = str(passVar);
    if ((username === undefined) !== (password === undefined)) {
      errors.push(`${userVar} and ${passVar} must be set together`);
    }
    return { username, password };
  };

  /** OIDC sign-in: enabled when the issuer, client id, client secret and PUBLIC_URL are all set. */
  const loadOidc = (): OidcConfig | undefined => {
    const before = errors.length;
    const issuerRaw = read('OIDC_ISSUER');
    const clientId = str('OIDC_CLIENT_ID');
    const clientSecret = str('OIDC_CLIENT_SECRET');
    const publicUrl = url('PUBLIC_URL');

    if (issuerRaw) {
      let ok = false;
      try {
        ok = new URL(issuerRaw.value).protocol === 'https:';
      } catch {
        // handled below
      }
      if (!ok) {
        const display = issuerRaw.fromFile ? '(value from file)' : `"${redactUrl(issuerRaw.value)}"`;
        errors.push(`OIDC_ISSUER: invalid URL ${display} (must be an https: URL)`);
      }
    }

    let scopes = DEFAULT_OIDC_SCOPES;
    const scopesRaw = read('OIDC_SCOPES');
    if (scopesRaw) {
      scopes = scopesRaw.value.split(/\s+/).filter((s) => s !== '');
      if (!scopes.includes('openid')) errors.push(`OIDC_SCOPES: invalid value ${shown(scopesRaw)}, must contain "openid"`);
    }

    const groupsRaw = str('OIDC_ALLOWED_GROUPS');
    const allowedGroups = groupsRaw?.split(',').map((g) => g.trim()).filter((g) => g !== '');
    const name = str('OIDC_NAME') ?? DEFAULT_OIDC_NAME;

    const required = { OIDC_ISSUER: issuerRaw, OIDC_CLIENT_ID: clientId, OIDC_CLIENT_SECRET: clientSecret };
    if (Object.values(required).every((v) => v === undefined)) return undefined;
    const missing = Object.entries(required).filter(([, v]) => v === undefined).map(([k]) => k);
    if (!isSet('PUBLIC_URL')) missing.push('PUBLIC_URL');
    if (missing.length > 0) {
      errors.push(`OIDC is only partially configured; also set ${missing.join(', ')}`);
    }
    if (errors.length > before || !issuerRaw || !clientId || !clientSecret || !publicUrl) return undefined;
    return {
      issuer: issuerRaw.value,
      clientId,
      clientSecret,
      publicUrl,
      name,
      scopes,
      ...(allowedGroups !== undefined && allowedGroups.length > 0 ? { allowedGroups } : {}),
    };
  };

  // Servers: DNS1..DNS4, no gaps.
  const servers: ServerConfig[] = [];
  const isSet = (name: string) => (env[name] ?? '').trim() !== '' || (env[`${name}_FILE`] ?? '').trim() !== '';
  const highest = [1, 2, 3, 4].filter((n) => isSet(`DNS${n}_URL`)).pop() ?? 0;
  for (let n = 1; n <= Math.max(highest, 1); n++) {
    const before = errors.length;
    if (!isSet(`DNS${n}_URL`)) {
      errors.push(
        n === 1
          ? 'DNS1_URL is required (URL of the first AdGuard Home server)'
          : `DNS${n}_URL is required because DNS${highest}_URL is set (no gaps allowed)`,
      );
      continue;
    }
    const u = url(`DNS${n}_URL`);
    const { username, password } = credentials(`DNS${n}_USERNAME`, `DNS${n}_PASSWORD`);
    const name = str(`DNS${n}_NAME`) ?? `DNS${n}`;
    const color = str(`DNS${n}_COLOR`) ?? DEFAULT_COLORS[(n - 1) % DEFAULT_COLORS.length];
    const dnsAddress = str(`DNS${n}_DNS_ADDRESS`);
    const updateUrl = url(`DNS${n}_UPDATE_URL`);
    const updateToken = str(`DNS${n}_UPDATE_TOKEN`);
    if (updateToken !== undefined && !isSet(`DNS${n}_UPDATE_URL`)) {
      errors.push(`DNS${n}_UPDATE_TOKEN requires DNS${n}_UPDATE_URL`);
    }
    const updateContainer = str(`DNS${n}_UPDATE_CONTAINER`);
    if (updateContainer !== undefined && isSet(`DNS${n}_UPDATE_URL`)) {
      errors.push(`DNS${n}_UPDATE_CONTAINER and DNS${n}_UPDATE_URL are both set; use only one update method`);
    }
    if (u === undefined || errors.length > before) continue;
    servers.push({
      id: `dns${n}`,
      name,
      url: u,
      username,
      password,
      color,
      dnsAddress,
      ...(updateUrl !== undefined ? { updateUrl } : {}),
      ...(updateToken !== undefined ? { updateToken } : {}),
      ...(updateContainer !== undefined ? { updateContainer } : {}),
    });
  }

  let sync: SyncConfig | undefined;
  const syncUrl = url('SYNC_URL');
  const syncCreds = credentials('SYNC_USERNAME', 'SYNC_PASSWORD');
  if (syncUrl) sync = { url: syncUrl, username: syncCreds.username, password: syncCreds.password };

  const originRaw = read('ORIGIN');
  const origin = originRaw?.value ?? 'auto';
  const serverIds = Array.from({ length: Math.max(highest, 1) }, (_, i) => `dns${i + 1}`);
  if (originRaw && origin !== 'auto' && !serverIds.includes(origin)) {
    const ids = ['auto', ...serverIds].join(', ');
    errors.push(`ORIGIN: invalid value ${shown(originRaw)}, expected one of: ${ids}`);
  }

  const R = ADVANCED_RANGES;
  const pollInterval = int('POLL_INTERVAL', ADVANCED_DEFAULTS.pollInterval, ...R.pollInterval);
  const querylogPollInterval = int('QUERYLOG_POLL_INTERVAL', ADVANCED_DEFAULTS.querylogPollInterval, ...R.querylogPollInterval);
  const historyRawDays = int('HISTORY_RAW_DAYS', ADVANCED_DEFAULTS.historyRawDays, ...R.historyRawDays);
  const historyHourlyDays = int('HISTORY_HOURLY_DAYS', ADVANCED_DEFAULTS.historyHourlyDays, ...R.historyHourlyDays);
  const dnsProbeInterval = int('DNS_PROBE_INTERVAL', ADVANCED_DEFAULTS.dnsProbeInterval, ...R.dnsProbeInterval);
  const port = int('PORT', 8099, 1, 65535);

  const sessionDays = int('SESSION_DAYS', DEFAULT_SESSION_DAYS, 1, 365);

  const authCreds = credentials('AUTH_USERNAME', 'AUTH_PASSWORD');
  const auth =
    authCreds.username !== undefined && authCreds.password !== undefined
      ? { username: authCreds.username, password: authCreds.password }
      : undefined;

  const oidc = loadOidc();

  const levelRaw = read('LOG_LEVEL');
  let logLevel = DEFAULT_LOG_LEVEL;
  if (levelRaw) {
    if (LOG_LEVELS.includes(levelRaw.value)) logLevel = levelRaw.value;
    else errors.push(`LOG_LEVEL: invalid value ${shown(levelRaw)}, expected one of: ${LOG_LEVELS.join(', ')}`);
  }

  let dockerHost = DEFAULT_DOCKER_HOST;
  const dockerRaw = read('DOCKER_HOST');
  if (dockerRaw) {
    const v = dockerRaw.value;
    if (isValidDockerHost(v)) dockerHost = v;
    else errors.push(`DOCKER_HOST: invalid value ${shown(dockerRaw)}, expected unix:///path or tcp://host:port`);
  }

  const updateCheckUrl = url('UPDATE_CHECK_URL') ?? DEFAULT_UPDATE_CHECK_URL;
  const dnsProbeDomain = str('DNS_PROBE_DOMAIN') ?? DEFAULT_DNS_PROBE_DOMAIN;
  const dataDir = str('DATA_DIR') ?? './.data';

  if (errors.length > 0) throw new Error(errors.join('\n'));

  return {
    servers,
    sync,
    origin,
    pollInterval,
    querylogPollInterval,
    historyRawDays,
    historyHourlyDays,
    dnsProbeDomain,
    dnsProbeInterval,
    updateCheckUrl,
    dataDir,
    port,
    auth,
    ...(oidc !== undefined ? { oidc } : {}),
    sessionDays,
    logLevel,
    dockerHost,
  };
}
