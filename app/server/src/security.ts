import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import * as client from 'openid-client';
import type { LocalAccount } from './config.ts';
import { verifyPassword } from './password.ts';

const COOKIE = 'dns_dashboard_session';
const OIDC_COOKIE = 'dns_dashboard_oidc';
const OIDC_COOKIE_PATH = '/api/auth/oidc/';
const OIDC_TX_SECONDS = 600;
const OIDC_CALLBACK_PATH = '/api/auth/oidc/callback';
/** Seconds to wait for the identity provider (discovery, JWKS, token endpoint). */
const OIDC_TIMEOUT_SECONDS = 10;
const SESSIONS_FILE = 'sessions.json';
const DAY_MS = 86_400_000;
const MAX_FAILURES = 5;
const FAILURE_WINDOW_MS = 15 * 60_000;
const MAX_SESSIONS = 200;
const MAX_THROTTLE_ENTRIES = 10_000;
const INVALID_LOGIN = 'Invalid username or password';

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest();

/** Label of the fingerprint stored in sessions.json; the fingerprint is an HMAC of it under the session key. */
const FINGERPRINT_LABEL = 'dns-dashboard-session-fingerprint';

/** Identifies the credentials a session key is derived from (local account and OIDC client). */
const credentialsKey = (auth: LocalAccount | undefined, oidc: OidcOptions | undefined): string =>
  JSON.stringify([
    'dns-dashboard-session-v2',
    auth?.username ?? null,
    auth?.password ?? auth?.passwordHash ?? null,
    oidc?.issuer ?? null,
    oidc?.clientId ?? null,
    oidc?.clientSecret ?? null,
  ]);

/** Compares hashes of both values, so the comparison time does not depend on where they differ or on their length. */
function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(sha256(a), sha256(b));
}

export interface OidcOptions {
  /** Issuer URL, used exactly as given (the ID token's `iss` must match it). */
  issuer: string;
  clientId: string;
  /** A secret: never log it or send it to the browser. */
  clientSecret: string;
  /** External base URL of the dashboard without a trailing slash; the redirect URI is derived from it. */
  publicUrl: string;
  /** Label of the sign-in button. */
  name: string;
  scopes: string[];
  /** When set, the ID token's `groups` claim must contain at least one of these. */
  allowedGroups?: string[];
  /** Permits an http issuer. Only for in-process tests; never set from the environment. */
  allowInsecureRequests?: boolean;
}

/** What can change while the app runs. */
export interface SignInSettings {
  auth?: LocalAccount;
  /** Optional sign-in through OpenID Connect (authorization code flow with PKCE). */
  oidc?: OidcOptions;
  /** Session lifetime in days. */
  sessionDays: number;
}

export interface SecurityOptions {
  auth?: LocalAccount;
  /** Optional sign-in through OpenID Connect (authorization code flow with PKCE). */
  oidc?: OidcOptions;
  /** Directory where the sessions are persisted. */
  dataDir: string;
  /** Session lifetime in days. */
  sessionDays: number;
  /** While true, every /api route except the setup endpoints answers 503 `{ setupRequired: true }`. */
  setupRequired?: () => boolean;
  /** Clock in ms since the epoch (injectable for tests). */
  now?: () => number;
}

interface Session {
  /** Creation time (ms). */
  created: number;
  username: string;
}

/**
 * Persistent sessions. Only a keyed hash of each token is stored; the key is derived from all configured
 * credentials (local username and password, OIDC issuer, client id and client secret), so sessions stop working
 * when any of them changes.
 */
class SessionStore {
  private readonly file: string;
  private readonly key: Buffer;
  /** Identifies the key without revealing it; sessions.json is only trusted when it matches. */
  private readonly fingerprint: string;
  /** token hash -> session */
  private readonly sessions = new Map<string, Session>();
  private lifetimeMs: number;
  private readonly now: () => number;
  private readonly onPersistError: (err: unknown) => void;
  private persistWarned = false;

  constructor(
    dataDir: string,
    credentials: { auth?: LocalAccount; oidc?: OidcOptions },
    lifetimeMs: number,
    now: () => number,
    onPersistError: (err: unknown) => void,
  ) {
    this.lifetimeMs = lifetimeMs;
    this.now = now;
    this.onPersistError = onPersistError;
    this.file = join(dataDir, SESSIONS_FILE);
    this.key = sha256(credentialsKey(credentials.auth, credentials.oidc));
    this.fingerprint = createHmac('sha256', this.key).update(FINGERPRINT_LABEL, 'utf8').digest('hex');
    this.load();
  }

  private hash(token: string): string {
    return createHmac('sha256', this.key).update(token, 'utf8').digest('hex');
  }

  private load(): void {
    let data: { fp?: unknown; sessions?: Array<{ h?: unknown; c?: unknown; u?: unknown }> };
    try {
      data = JSON.parse(readFileSync(this.file, 'utf8'));
    } catch {
      // No file yet or unreadable: start without sessions.
      return;
    }
    if (data.fp !== this.fingerprint) {
      // Written under other credentials (or in an older format): none of its sessions may be revived, so drop them on disk too.
      this.save();
      return;
    }
    for (const s of data.sessions ?? []) {
      // Entries without a username (written before sessions carried one) are dropped.
      if (typeof s.h === 'string' && typeof s.c === 'number' && typeof s.u === 'string') {
        this.sessions.set(s.h, { created: s.c, username: s.u });
      }
    }
    this.prune();
  }

  private prune(): void {
    const now = this.now();
    for (const [h, s] of this.sessions) if (now - s.created >= this.lifetimeMs) this.sessions.delete(h);
    while (this.sessions.size > MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value as string);
  }

  /** Persists the sessions; on failure they stay in memory only and a warning is raised once. */
  private save(): void {
    try {
      mkdirSync(join(this.file, '..'), { recursive: true });
      const tmp = `${this.file}.tmp`;
      const sessions = [...this.sessions].map(([h, s]) => ({ h, c: s.created, u: s.username }));
      writeFileSync(tmp, JSON.stringify({ version: 3, fp: this.fingerprint, sessions }), { mode: 0o600 });
      renameSync(tmp, this.file);
    } catch (err) {
      if (!this.persistWarned) {
        this.persistWarned = true;
        this.onPersistError(err);
      }
    }
  }

  create(username: string): string {
    const token = randomBytes(32).toString('base64url');
    this.prune();
    this.sessions.set(this.hash(token), { created: this.now(), username });
    this.save();
    return token;
  }

  /** The username of a valid session, or undefined. */
  get(token: string | undefined): string | undefined {
    if (!token) return undefined;
    const h = this.hash(token);
    const s = this.sessions.get(h);
    if (s === undefined) return undefined;
    if (this.now() - s.created >= this.lifetimeMs) {
      this.sessions.delete(h);
      this.save();
      return undefined;
    }
    return s.username;
  }

  /** Forgets all sessions, in memory and on disk. */
  purge(): void {
    this.sessions.clear();
    this.save();
  }

  setLifetime(lifetimeMs: number): void {
    this.lifetimeMs = lifetimeMs;
  }

  destroy(token: string | undefined): void {
    if (token && this.sessions.delete(this.hash(token))) this.save();
  }
}

/** Failed credential checks per client address within a sliding window. */
class Throttle {
  private readonly failures = new Map<string, number[]>();
  private readonly now: () => number;

  constructor(now: () => number) {
    this.now = now;
  }

  private recent(ip: string): number[] {
    const since = this.now() - FAILURE_WINDOW_MS;
    const list = (this.failures.get(ip) ?? []).filter((t) => t > since);
    if (list.length > 0) this.failures.set(ip, list);
    else this.failures.delete(ip);
    return list;
  }

  /** Seconds until the next attempt is allowed, or 0 if the address is not blocked. */
  retryAfter(ip: string): number {
    const list = this.recent(ip);
    if (list.length < MAX_FAILURES) return 0;
    return Math.max(1, Math.ceil((list[0] + FAILURE_WINDOW_MS - this.now()) / 1000));
  }

  fail(ip: string): void {
    const list = this.recent(ip);
    list.push(this.now());
    this.failures.set(ip, list);
    this.sweep();
  }

  /** Drops expired addresses and caps the map size (oldest entries first). */
  private sweep(): void {
    const since = this.now() - FAILURE_WINDOW_MS;
    for (const [ip, list] of this.failures) {
      if (list.length === 0 || list[list.length - 1] <= since) this.failures.delete(ip);
    }
    while (this.failures.size > MAX_THROTTLE_ENTRIES) this.failures.delete(this.failures.keys().next().value as string);
  }

  reset(ip: string): void {
    this.failures.delete(ip);
  }
}

function readCookie(req: FastifyRequest, name: string): string | undefined {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

function isHttps(req: FastifyRequest): boolean {
  if ((req.raw.socket as { encrypted?: boolean }).encrypted) return true;
  const forwarded = req.headers['x-forwarded-proto'];
  const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(',')[0].trim().toLowerCase();
  return first === 'https';
}

function setCookie(
  reply: FastifyReply,
  req: FastifyRequest,
  value: string,
  maxAgeSeconds: number,
  cookie: { name: string; path: string; sameSite: 'Strict' | 'Lax' } = { name: COOKIE, path: '/', sameSite: 'Strict' },
): void {
  const attrs = [`${cookie.name}=${value}`, `Max-Age=${maxAgeSeconds}`, `Path=${cookie.path}`, 'HttpOnly', `SameSite=${cookie.sameSite}`];
  if (isHttps(req)) attrs.push('Secure');
  reply.header('Set-Cookie', attrs.join('; '));
}

/** The OIDC transaction cookie: Lax, so the browser sends it on the IdP's top-level redirect back to the callback. */
const OIDC_COOKIE_OPTS = { name: OIDC_COOKIE, path: OIDC_COOKIE_PATH, sameSite: 'Lax' } as const;

interface OidcTransaction {
  state: string;
  nonce: string;
  verifier: string;
  /** Creation time (ms). */
  created: number;
}

/**
 * Seals OIDC transactions into the cookie with AES-256-GCM under a per-process random key, so the client can
 * neither read nor forge them. A restart only invalidates sign-ins that are in progress.
 */
class TransactionSealer {
  private readonly key = randomBytes(32);

  seal(tx: OidcTransaction): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    const payload = JSON.stringify({ s: tx.state, n: tx.nonce, v: tx.verifier, c: tx.created });
    const data = Buffer.concat([cipher.update(payload, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64url');
  }

  open(value: string | undefined): OidcTransaction | undefined {
    if (!value || !/^[A-Za-z0-9_-]+$/.test(value)) return undefined;
    const raw = Buffer.from(value, 'base64url');
    if (raw.length <= 28) return undefined;
    try {
      const decipher = createDecipheriv('aes-256-gcm', this.key, raw.subarray(0, 12));
      decipher.setAuthTag(raw.subarray(12, 28));
      const plain = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
      const p = JSON.parse(plain) as { s?: unknown; n?: unknown; v?: unknown; c?: unknown };
      if (typeof p.s !== 'string' || typeof p.n !== 'string' || typeof p.v !== 'string' || typeof p.c !== 'number') return undefined;
      return { state: p.s, nonce: p.n, verifier: p.v, created: p.c };
    } catch {
      return undefined;
    }
  }
}

/** The username for an ID token: preferred_username, falling back to sub. */
function usernameOf(claims: client.IDToken): string {
  const preferred = claims.preferred_username;
  return typeof preferred === 'string' && preferred !== '' ? preferred : claims.sub;
}

function inAllowedGroups(claims: client.IDToken, allowed: string[] | undefined): boolean {
  if (!allowed || allowed.length === 0) return true;
  const groups = claims.groups;
  return Array.isArray(groups) && groups.some((g) => typeof g === 'string' && allowed.includes(g));
}

/** Loggable details of an OIDC error: message and code only, never tokens, secrets or response bodies. */
function oidcErrorDetails(err: unknown): { message: string; code?: string; error?: string } {
  if (!(err instanceof Error)) return { message: String(err) };
  const e = err as Error & { code?: unknown; error?: unknown };
  return {
    message: e.message,
    ...(typeof e.code === 'string' ? { code: e.code } : {}),
    ...(typeof e.error === 'string' ? { error: e.error } : {}),
  };
}

/**
 * Lazy OIDC discovery: the discovery document is fetched on first use and cached; after a failure the next call
 * tries again. The JWKS is fetched and cached by openid-client when the first ID token is validated.
 */
class OidcClient {
  private readonly opts: OidcOptions;
  private pending: Promise<client.Configuration> | undefined;

  constructor(opts: OidcOptions) {
    this.opts = opts;
  }

  get redirectUri(): string {
    return `${this.opts.publicUrl.replace(/\/+$/, '')}${OIDC_CALLBACK_PATH}`;
  }

  config(): Promise<client.Configuration> {
    if (!this.pending) {
      const execute = this.opts.allowInsecureRequests ? [client.allowInsecureRequests] : [];
      this.pending = client
        .discovery(new URL(this.opts.issuer), this.opts.clientId, this.opts.clientSecret, undefined, {
          execute,
          timeout: OIDC_TIMEOUT_SECONDS,
        })
        .then((config) => {
          // Without this, openid-client does not verify the ID token signature against the JWKS.
          client.enableNonRepudiationChecks(config);
          return config;
        });
      this.pending.catch(() => {
        this.pending = undefined;
      });
    }
    return this.pending;
  }
}

/**
 * Decides by the route Fastify matched and by the percent-decoded path, so no spelling of a protected route
 * is treated as public. A path that cannot be decoded counts as protected.
 */
function classify(req: FastifyRequest): { isHealth: boolean; isApi: boolean; isAuthRoute: boolean; isSetup: boolean } {
  const pattern = req.routeOptions?.url;
  const rawPath = req.url.split('?')[0];
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return { isHealth: false, isApi: true, isAuthRoute: false, isSetup: false };
  }

  const isHealth = pattern === '/healthz' || (pattern === undefined && decoded === '/healthz');
  const isApi = (pattern?.startsWith('/api/') ?? false) || decoded.startsWith('/api/');
  const isAuthRoute = pattern !== undefined ? pattern.startsWith('/api/auth/') : decoded.startsWith('/api/auth/');
  const isSetup = pattern !== undefined ? pattern === '/api/setup' : decoded === '/api/setup';
  return { isHealth, isApi, isAuthRoute, isSetup };
}

/** Controls of the sign-in that the rest of the app needs. */
export interface Security {
  /**
   * Applies new sign-in settings without a restart. Sessions stay valid only while the credentials (local account and
   * OIDC client) are unchanged; otherwise, and when sign-in is switched off, they are deleted from memory and disk.
   */
  update(next: SignInSettings): void;
  /** Signs the requester in as `username` (sets the session cookie). Needs a sign-in method to be active. */
  startSession(req: FastifyRequest, reply: FastifyReply, username: string): void;
  /** Seconds until the client address may try a credential check again, or 0 if it is not blocked. Shared with sign-in. */
  retryAfter(ip: string): number;
  /** Counts a failed credential check of the client address. */
  fail(ip: string): void;
  /** Clears the failures of the client address after a successful credential check. */
  reset(ip: string): void;
}

/** The state that `update` swaps. */
interface Active {
  auth?: LocalAccount;
  oidc?: OidcOptions;
  sessionDays: number;
  sessions?: SessionStore;
  oidcClient?: OidcClient;
}

/**
 * Optional sign-in for /api/*: a session cookie from POST /api/auth/login (local credentials) or from the OIDC
 * callback, or Basic Auth for scripts (local credentials only). Brute-force throttling for the local credentials,
 * plus protection of mutating requests against cross-site requests via Sec-Fetch-Site.
 * /healthz and everything outside /api/ (the static frontend) stay public; /api/setup is public as well, its
 * handler decides by itself.
 */
export function registerSecurity(app: FastifyInstance, opts: SecurityOptions): Security {
  const now = opts.now ?? Date.now;
  const throttle = new Throttle(now);
  const sealer = new TransactionSealer();
  const onPersistError = (err: unknown) =>
    app.log.warn({ err }, 'Sessions cannot be persisted; they are kept in memory only and are lost on restart');

  const build = (settings: SignInSettings, previous?: Active): Active => {
    const { auth, oidc, sessionDays } = settings;
    const lifetimeMs = sessionDays * DAY_MS;
    const signInOn = auth !== undefined || oidc !== undefined;
    const keep =
      previous?.sessions && signInOn && credentialsKey(previous.auth, previous.oidc) === credentialsKey(auth, oidc)
        ? previous.sessions
        : undefined;
    // Purged before a new store is created: the new store reads the same file and must not find the old sessions.
    if (previous?.sessions && previous.sessions !== keep) previous.sessions.purge();
    let sessions: SessionStore | undefined;
    if (signInOn) {
      if (keep) {
        sessions = keep;
        sessions.setLifetime(lifetimeMs);
      } else {
        sessions = new SessionStore(opts.dataDir, { auth, oidc }, lifetimeMs, now, onPersistError);
      }
    } else if (!previous?.sessions && existsSync(join(opts.dataDir, SESSIONS_FILE))) {
      // Sign-in is off: a stale sessions.json from earlier credentials must not survive on disk.
      new SessionStore(opts.dataDir, { auth, oidc }, lifetimeMs, now, onPersistError).purge();
    }
    const sameOidc = previous?.oidc !== undefined && oidc !== undefined && JSON.stringify(previous.oidc) === JSON.stringify(oidc);
    const oidcClient = oidc ? (sameOidc ? previous?.oidcClient : new OidcClient(oidc)) : undefined;
    return { auth, oidc, sessionDays, sessions, oidcClient };
  };

  let active = build({ auth: opts.auth, oidc: opts.oidc, sessionDays: opts.sessionDays });

  const credentialsOk = async (username: string, password: string): Promise<boolean> => {
    const { auth } = active;
    if (!auth) return false;
    // Evaluate both comparisons so timing does not reveal which part was wrong.
    const userOk = safeEqual(username, auth.username);
    const passOk = auth.passwordHash ? await verifyPassword(password, auth.passwordHash) : safeEqual(password, auth.password ?? '');
    return userOk && passOk;
  };

  const basicOk = (header: string): Promise<boolean> => {
    const decoded = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8');
    const sep = decoded.indexOf(':');
    return sep >= 0 ? credentialsOk(decoded.slice(0, sep), decoded.slice(sep + 1)) : Promise.resolve(false);
  };

  const tooMany = (reply: FastifyReply, seconds: number) =>
    reply.code(429).header('Retry-After', String(seconds)).send({ error: 'Too many failed attempts' });

  app.addHook('onRequest', async (req, reply) => {
    const { isHealth, isApi, isAuthRoute, isSetup } = classify(req);
    if (isHealth) return;
    if (isApi && !isSetup && opts.setupRequired?.()) return reply.code(503).send({ setupRequired: true });

    const { sessions, auth } = active;
    if (sessions && isApi && !isAuthRoute && !isSetup) {
      if (sessions.get(readCookie(req, COOKIE)) === undefined) {
        const header = req.headers.authorization ?? '';
        // Basic Auth exists only with local credentials.
        if (!auth || !/^basic /i.test(header)) return reply.code(401).send({ error: 'Unauthorized' });
        const wait = throttle.retryAfter(req.ip);
        if (wait > 0) return tooMany(reply, wait);
        if (!(await basicOk(header))) {
          throttle.fail(req.ip);
          return reply.code(401).send({ error: 'Unauthorized' });
        }
      }
    }

    if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
      const site = req.headers['sec-fetch-site'];
      if (site === 'cross-site' || site === 'same-site') return reply.code(403).send('Forbidden');
    }
  });

  app.get('/api/auth/session', async (req) => {
    const { auth, oidc, sessions } = active;
    const username = sessions?.get(readCookie(req, COOKIE));
    return {
      authRequired: sessions !== undefined,
      authenticated: username !== undefined,
      username: username ?? null,
      methods: { password: auth !== undefined, oidc: oidc ? { name: oidc.name } : null },
    };
  });

  app.post('/api/auth/login', async (req, reply) => {
    const { auth, sessions, sessionDays } = active;
    if (!auth || !sessions) return reply.code(404).send({ error: 'Not Found' });
    const wait = throttle.retryAfter(req.ip);
    if (wait > 0) return tooMany(reply, wait);

    const body = req.body as { username?: unknown; password?: unknown } | null | undefined;
    const username = typeof body === 'object' && body !== null ? body.username : undefined;
    const password = typeof body === 'object' && body !== null ? body.password : undefined;
    const ok = typeof username === 'string' && typeof password === 'string' && (await credentialsOk(username, password));
    if (!ok) {
      throttle.fail(req.ip);
      return reply.code(401).send({ error: INVALID_LOGIN });
    }
    throttle.reset(req.ip);
    setCookie(reply, req, sessions.create(auth.username), sessionDays * 86_400);
    return { ok: true, username: auth.username };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    active.sessions?.destroy(readCookie(req, COOKIE));
    setCookie(reply, req, '', 0);
    return { ok: true };
  });

  // The OIDC routes always exist, so the static catch-all never answers them; without OIDC they are 404.
  app.get('/api/auth/oidc/start', async (req, reply) => {
    const { oidc, oidcClient } = active;
    if (!oidc || !oidcClient) return reply.code(404).send({ error: 'Not Found' });
    let config: client.Configuration;
    try {
      config = await oidcClient.config();
    } catch (err) {
      req.log.warn({ oidc: oidcErrorDetails(err) }, 'OIDC discovery failed');
      return reply.redirect('/?auth_error=failed', 302);
    }
    const verifier = client.randomPKCECodeVerifier();
    const tx: OidcTransaction = { state: client.randomState(), nonce: client.randomNonce(), verifier, created: now() };
    const url = client.buildAuthorizationUrl(config, {
      redirect_uri: oidcClient.redirectUri,
      scope: oidc.scopes.join(' '),
      state: tx.state,
      nonce: tx.nonce,
      code_challenge: await client.calculatePKCECodeChallenge(verifier),
      code_challenge_method: 'S256',
    });
    setCookie(reply, req, sealer.seal(tx), OIDC_TX_SECONDS, OIDC_COOKIE_OPTS);
    return reply.redirect(url.href, 302);
  });

  app.get('/api/auth/oidc/callback', async (req, reply) => {
    const { oidc, oidcClient, sessions, sessionDays } = active;
    if (!oidc || !oidcClient || !sessions) return reply.code(404).send({ error: 'Not Found' });
    // The transaction is single-use: the cookie is cleared on every outcome.
    setCookie(reply, req, '', 0, OIDC_COOKIE_OPTS);
    const fail = (code: 'state' | 'denied' | 'forbidden' | 'failed') => reply.redirect(`/?auth_error=${code}`, 302);

    const query = req.query as Record<string, unknown>;
    if (typeof query.error === 'string') {
      req.log.info({ error: query.error }, 'OIDC sign-in: the identity provider returned an error');
      return fail('denied');
    }

    const tx = sealer.open(readCookie(req, OIDC_COOKIE));
    const state = typeof query.state === 'string' ? query.state : undefined;
    if (!tx || now() - tx.created >= OIDC_TX_SECONDS * 1000 || state === undefined || !safeEqual(state, tx.state)) {
      req.log.info('OIDC sign-in: missing, expired or mismatching transaction');
      return fail('state');
    }

    let claims: client.IDToken | undefined;
    try {
      const config = await oidcClient.config();
      const queryIndex = req.url.indexOf('?');
      const currentUrl = new URL(oidcClient.redirectUri);
      currentUrl.search = queryIndex >= 0 ? req.url.slice(queryIndex) : '';
      const tokens = await client.authorizationCodeGrant(config, currentUrl, {
        pkceCodeVerifier: tx.verifier,
        expectedState: tx.state,
        expectedNonce: tx.nonce,
        idTokenExpected: true,
      });
      claims = tokens.claims();
    } catch (err) {
      req.log.warn({ oidc: oidcErrorDetails(err) }, 'OIDC sign-in failed');
      return fail('failed');
    }
    if (!claims) {
      req.log.warn('OIDC sign-in failed: no ID token');
      return fail('failed');
    }
    if (!inAllowedGroups(claims, oidc.allowedGroups)) {
      req.log.info({ sub: claims.sub }, 'OIDC sign-in refused: the user is in none of the allowed groups');
      return fail('forbidden');
    }

    setCookie(reply, req, sessions.create(usernameOf(claims)), sessionDays * 86_400);
    return reply.redirect('/', 302);
  });

  return {
    update: (next) => {
      active = build(next, active);
    },
    startSession: (req, reply, username) => {
      const { sessions, sessionDays } = active;
      if (sessions) setCookie(reply, req, sessions.create(username), sessionDays * 86_400);
    },
    retryAfter: (ip) => throttle.retryAfter(ip),
    fail: (ip) => throttle.fail(ip),
    reset: (ip) => throttle.reset(ip),
  };
}
