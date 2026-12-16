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
   * How users sign in. Absent in stores written before the sign-in tab;
   * authModeOf() derives it from `auth` and `oidc` then.
   */
  authMode?: AuthMode;
  /**
   * The local account (session cookie; Basic Auth stays accepted for API clients). The store keeps a scrypt
   * `passwordHash`; a plain `password` only appears in a store written before hashing.
   */
  auth?: LocalAccount;
  /** Optional sign-in through OpenID Connect; configured under Configuration → Sign-in. */
  oidc?: OidcConfig;
  /** Lifetime of a sign-in session in days; DEFAULT_SESSION_DAYS applies if absent. */
  sessionDays?: number;
  logLevel: string;
  /** Docker Engine API: `unix:///path` or `tcp://host:port` (plain HTTP, for a socket proxy). */
  dockerHost?: string;
}

export type AuthMode = 'local' | 'oidc' | 'local+oidc' | 'none';
export const AUTH_MODES: readonly AuthMode[] = ['local', 'oidc', 'local+oidc', 'none'];

export interface LocalAccount {
  username: string;
  /** A secret: plain only in legacy stores. */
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

/** Allowed integer range `[min, max]` of the numeric advanced options (used by the stored-config validation). */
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


/**
 * The environment is read for two settings only: PORT (default 8099) and DATA_DIR (default `./.data`; the image
 * sets `/data`). Everything else is configured in the web UI and kept in the store. Blank or invalid values
 * mean the default.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): { port: number; dataDir: string } {
  const portText = env.PORT?.trim() ?? '';
  const port = Number(portText);
  return {
    port: /^\d+$/.test(portText) && port >= 1 && port <= 65535 ? port : 8099,
    dataDir: env.DATA_DIR?.trim() || './.data',
  };
}
