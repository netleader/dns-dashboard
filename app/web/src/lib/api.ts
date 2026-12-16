// Response types come straight from the server code (type-only imports, erased at build time).
import type { AgClient, AgSchedule, AgWeekday } from '../../../server/src/adguard/types.ts';
import type { Alert } from '../../../server/src/alerts.ts';
import type { StatsQueries } from '../../../server/src/db/queries.ts';
import type { DriftArea, DriftReport } from '../../../server/src/drift.ts';
import type { Overview } from '../../../server/src/overview.ts';
import type { LogEntry } from '../../../server/src/querylog.ts';
import type { BlockedService } from '../../../server/src/settings/blocked-services.ts';
import type { GeneralPatch, GeneralSettings } from '../../../server/src/settings/general.ts';
import type { ClientsSettings } from '../../../server/src/settings/clients.ts';

export type { AgClient, AgSchedule, AgWeekday, Alert, BlockedService, ClientsSettings, DriftArea, DriftReport, GeneralPatch, GeneralSettings, LogEntry, Overview };
export type StatsBundle = ReturnType<StatsQueries['bundle']> & { range: RangeKey };
export type ServerSummary = Overview['servers'][number];
export type RolloutState = NonNullable<Overview['rollout']>;
export type RolloutStep = RolloutState['steps'][number];
export type RolloutOffer = NonNullable<Overview['rolloutOffer']>;
export type TopEntry = StatsBundle['topDomains'][number];
export type KeyCount = StatsBundle['reasons'][number];

export type RangeKey = '24h' | '7d' | '30d' | '90d' | '365d';

export interface QueryLogPage {
  entries: LogEntry[];
  next: string | null;
  errors: Array<{ server: string; error: string }>;
}

export interface FilterList {
  name: string;
  url: string;
  enabled: boolean;
  rules: number;
  lastUpdated: string | null;
  stale: boolean;
}

export interface ServerDetail extends ServerSummary {
  configAt: number | null;
  dnsInfo: {
    upstream_dns: string[];
    bootstrap_dns?: string[];
    upstream_mode?: string;
    blocking_mode?: string;
    ratelimit?: number;
    cache_enabled?: boolean;
    cache_size?: number;
    cache_optimistic?: boolean;
    dnssec_enabled?: boolean;
  } | null;
  filtering: {
    enabled: boolean;
    interval: number;
    filters: FilterList[];
    allowlists: FilterList[];
    userRules: number;
  } | null;
  features: { safebrowsing: boolean | null; parental: boolean | null; safesearch: boolean | null };
  counts: { clients: number | null; autoClients: number | null; rewrites: number | null; blockedServices: number | null };
}

export interface ServersResponse {
  servers: ServerDetail[];
  drift: DriftReport;
  sync: Overview['sync'];
  rollout: Overview['rollout'];
}

export interface ClientRow {
  key: string;
  name?: string;
  source: string;
  ids: string[];
  tags: string[];
  count: number;
  blocked: number;
  perServer: Record<string, number>;
  lastSeen: number | null;
}

export interface ClientDetail {
  unit: 'hour' | 'day';
  t: number[];
  queries: number[];
  blocked: number[];
  topDomains: Array<{ key: string; count: number; blocked: number }>;
  topBlocked: Array<{ key: string; count: number; blocked: number }>;
  servers: Array<{ key: string; count: number; blocked: number }>;
  qtypes: Array<{ key: string; count: number; blocked: number }>;
  rawFrom: number | null;
}

export interface CheckHost {
  name: string;
  userRule: 'block' | 'allow' | null;
  results: Array<{
    server: string;
    reason?: string;
    service?: string | null;
    rules?: Array<{ text: string; listName: string | null }>;
    error?: string;
  }>;
}

export interface ActionResult {
  results?: Array<{ server: string; name: string; ok: boolean; error?: string }>;
  synced?: boolean;
  syncError?: string | null;
  ok?: boolean;
  error?: string;
}

/** `GET api/settings/blocked-services`: catalogue from the origin plus its current selection and pause schedule. */
export interface BlockedServicesSettings {
  services: BlockedService[];
  groups: string[];
  ids: string[];
  schedule: AgSchedule | null;
}

export class ApiError extends Error {
  /** Parsed JSON error body, when the server sent one. */
  readonly data?: unknown;
  /** HTTP status of the response. */
  readonly status?: number;

  constructor(message: string, data?: unknown, status?: number) {
    super(message);
    this.data = data;
    this.status = status;
  }
}

/** Sign-in methods the server offers (part of `GET api/auth/session`). */
export interface AuthMethods {
  /** Local username/password sign-in. */
  password: boolean;
  /** OpenID Connect single sign-on with the button label, or null when not configured. */
  oidc: { name: string } | null;
}

/** `GET api/auth/session`. */
export interface AuthSession {
  authRequired: boolean;
  authenticated: boolean;
  username: string | null;
  methods: AuthMethods;
}

/** `GET api/config` as far as the Sign-in tab uses it; secrets are never part of it. */
export interface SignInConfig {
  authMode: 'local' | 'oidc' | 'local+oidc' | 'none';
  auth?: { username: string; passwordSet: boolean };
  sessionDays?: number;
  oidc?: {
    issuer?: string;
    clientId?: string;
    clientSecretSet?: boolean;
    publicUrl?: string;
    name?: string;
    scopes?: string[];
    allowedGroups?: string[];
  };
}

/** One problem of a rejected request (`{ errors: [...] }` of the config and setup endpoints). */
export interface FieldError {
  path: string;
  message: string;
}

/** The field errors of a rejected request, or an empty list. */
export function fieldErrors(err: unknown): FieldError[] {
  const errors = err instanceof ApiError ? (err.data as { errors?: unknown } | undefined)?.errors : undefined;
  return Array.isArray(errors) ? (errors as FieldError[]) : [];
}

/** True when the server answered 503 `{ setupRequired: true }`: the first-run setup is pending. */
export function isSetupGate(err: unknown): boolean {
  if (!(err instanceof ApiError) || err.status !== 503) return false;
  try {
    return (JSON.parse(err.message) as { setupRequired?: unknown }).setupRequired === true;
  } catch {
    return false;
  }
}

/** Starts the OIDC sign-in (a full page navigation, relative like the other API paths). */
export const OIDC_START_PATH = 'api/auth/oidc/start';

const unauthorizedListeners = new Set<() => void>();

/** Calls `fn` whenever an API request answers 401 (session expired or revoked). Returns the unsubscribe function. */
export function onUnauthorized(fn: () => void): () => void {
  unauthorizedListeners.add(fn);
  return () => unauthorizedListeners.delete(fn);
}

function notifyUnauthorized(res: Response) {
  if (res.status === 401) for (const fn of [...unauthorizedListeners]) fn();
}

/** All URLs are relative so they also resolve below a reverse proxy path prefix. */
export async function getJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(path, { signal });
  if (!res.ok) {
    notifyUnauthorized(res);
    throw new ApiError((await res.text()) || res.statusText, undefined, res.status);
  }
  return res.json() as Promise<T>;
}

/** Signs in; a wrong password is an `ApiError` (status 401) and does not count as an expired session. */
export async function signIn(username: string, password: string): Promise<{ ok: boolean; username: string }> {
  const res = await fetch('api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const data = (await res.json().catch(() => ({}))) as { ok: boolean; username: string; error?: string };
  if (!res.ok) throw new ApiError(data.error ?? res.statusText, data, res.status);
  return data;
}

export function postJson<T = ActionResult>(path: string, body?: unknown): Promise<T> {
  return sendJson<T>('POST', path, body);
}

/** PUT JSON; same error handling as `postJson`. */
export function putJson<T = ActionResult>(path: string, body: unknown): Promise<T> {
  return sendJson<T>('PUT', path, body);
}

/** JSON request with any method (PATCH, PUT, DELETE, …); same error handling as `postJson`. */
export async function sendJson<T = ActionResult>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) {
    notifyUnauthorized(res);
    throw new ApiError(data.error ?? res.statusText, data, res.status);
  }
  return data;
}

/** A block list or allow list as returned by `GET api/settings/filters`. */
export interface FilterListItem {
  name: string;
  url: string;
  enabled: boolean;
  rulesCount: number;
  lastUpdated: string | null;
}

export interface FilterListsResponse {
  blocklists: FilterListItem[];
  allowlists: FilterListItem[];
}

export interface AccessLists {
  allowed_clients: string[];
  disallowed_clients: string[];
  blocked_hosts: string[];
}

export interface Rewrite {
  domain: string;
  answer: string;
}
