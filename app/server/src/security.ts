import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

const COOKIE = 'dns_dashboard_session';
const SESSIONS_FILE = 'sessions.json';
const DAY_MS = 86_400_000;
const MAX_FAILURES = 5;
const FAILURE_WINDOW_MS = 15 * 60_000;
const MAX_SESSIONS = 200;
const MAX_THROTTLE_ENTRIES = 10_000;
const INVALID_LOGIN = 'Invalid username or password';

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest();

/** Compares hashes of both values, so the comparison time does not depend on where they differ or on their length. */
function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(sha256(a), sha256(b));
}

export interface SecurityOptions {
  auth?: { username: string; password: string };
  /** Directory where the sessions are persisted. */
  dataDir: string;
  /** Session lifetime in days. */
  sessionDays: number;
  /** Clock in ms since the epoch (injectable for tests). */
  now?: () => number;
}

/**
 * Persistent sessions. Only a keyed hash of each token is stored; the key is derived from the configured
 * credentials, so sessions stop working when the username or password changes.
 */
class SessionStore {
  private readonly file: string;
  private readonly key: Buffer;
  /** token hash -> creation time (ms) */
  private readonly sessions = new Map<string, number>();
  private readonly lifetimeMs: number;
  private readonly now: () => number;
  private readonly onPersistError: (err: unknown) => void;
  private persistWarned = false;

  constructor(
    dataDir: string,
    credentials: { username: string; password: string },
    lifetimeMs: number,
    now: () => number,
    onPersistError: (err: unknown) => void,
  ) {
    this.lifetimeMs = lifetimeMs;
    this.now = now;
    this.onPersistError = onPersistError;
    this.file = join(dataDir, SESSIONS_FILE);
    this.key = sha256(`dns-dashboard-session\0${credentials.username}\0${credentials.password}`);
    this.load();
  }

  private hash(token: string): string {
    return createHmac('sha256', this.key).update(token, 'utf8').digest('hex');
  }

  private load(): void {
    try {
      const data = JSON.parse(readFileSync(this.file, 'utf8')) as { sessions?: Array<{ h?: unknown; c?: unknown }> };
      for (const s of data.sessions ?? []) {
        if (typeof s.h === 'string' && typeof s.c === 'number') this.sessions.set(s.h, s.c);
      }
    } catch {
      // No file yet or unreadable: start without sessions.
    }
    this.prune();
  }

  private prune(): void {
    const now = this.now();
    for (const [h, created] of this.sessions) if (now - created >= this.lifetimeMs) this.sessions.delete(h);
    while (this.sessions.size > MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value as string);
  }

  /** Persists the sessions; on failure they stay in memory only and a warning is raised once. */
  private save(): void {
    try {
      mkdirSync(join(this.file, '..'), { recursive: true });
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify({ version: 1, sessions: [...this.sessions].map(([h, c]) => ({ h, c })) }), { mode: 0o600 });
      renameSync(tmp, this.file);
    } catch (err) {
      if (!this.persistWarned) {
        this.persistWarned = true;
        this.onPersistError(err);
      }
    }
  }

  create(): string {
    const token = randomBytes(32).toString('base64url');
    this.prune();
    this.sessions.set(this.hash(token), this.now());
    this.save();
    return token;
  }

  valid(token: string | undefined): boolean {
    if (!token) return false;
    const h = this.hash(token);
    const created = this.sessions.get(h);
    if (created === undefined) return false;
    if (this.now() - created >= this.lifetimeMs) {
      this.sessions.delete(h);
      this.save();
      return false;
    }
    return true;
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

function setCookie(reply: FastifyReply, req: FastifyRequest, value: string, maxAgeSeconds: number): void {
  const attrs = [`${COOKIE}=${value}`, `Max-Age=${maxAgeSeconds}`, 'Path=/', 'HttpOnly', 'SameSite=Strict'];
  if (isHttps(req)) attrs.push('Secure');
  reply.header('Set-Cookie', attrs.join('; '));
}

/**
 * Decides by the route Fastify matched and by the percent-decoded path, so no spelling of a protected route
 * is treated as public. A path that cannot be decoded counts as protected.
 */
function classify(req: FastifyRequest): { isHealth: boolean; isApi: boolean; isAuthRoute: boolean } {
  const pattern = req.routeOptions?.url;
  const rawPath = req.url.split('?')[0];
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    return { isHealth: false, isApi: true, isAuthRoute: false };
  }

  const isHealth = pattern === '/healthz' || (pattern === undefined && decoded === '/healthz');
  const isApi = (pattern?.startsWith('/api/') ?? false) || decoded.startsWith('/api/');
  const isAuthRoute = pattern !== undefined ? pattern.startsWith('/api/auth/') : decoded.startsWith('/api/auth/');
  return { isHealth, isApi, isAuthRoute };
}

/**
 * Optional sign-in for /api/* (session cookie from POST /api/auth/login, or Basic Auth for scripts), brute-force
 * throttling, plus protection of mutating requests against cross-site requests via Sec-Fetch-Site.
 * /healthz and everything outside /api/ (the static frontend) stay public.
 */
export function registerSecurity(app: FastifyInstance, opts: SecurityOptions): void {
  const { auth } = opts;
  const now = opts.now ?? Date.now;
  const lifetimeMs = opts.sessionDays * DAY_MS;
  const sessions = auth ? new SessionStore(opts.dataDir, auth, lifetimeMs, now, (err) =>
        app.log.warn({ err }, 'Sessions cannot be persisted; they are kept in memory only and are lost on restart'),
      ) : undefined;
  const throttle = new Throttle(now);

  const credentialsOk = (username: string, password: string): boolean => {
    if (!auth) return false;
    // Evaluate both comparisons so timing does not reveal which part was wrong.
    const userOk = safeEqual(username, auth.username);
    const passOk = safeEqual(password, auth.password);
    return userOk && passOk;
  };

  const basicOk = (header: string): boolean => {
    const decoded = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8');
    const sep = decoded.indexOf(':');
    return sep >= 0 && credentialsOk(decoded.slice(0, sep), decoded.slice(sep + 1));
  };

  const tooMany = (reply: FastifyReply, seconds: number) =>
    reply.code(429).header('Retry-After', String(seconds)).send({ error: 'Too many failed attempts' });

  app.addHook('onRequest', async (req, reply) => {
    const { isHealth, isApi, isAuthRoute } = classify(req);
    if (isHealth) return;

    if (auth && sessions && isApi && !isAuthRoute) {
      if (!sessions.valid(readCookie(req, COOKIE))) {
        const header = req.headers.authorization ?? '';
        if (!/^basic /i.test(header)) return reply.code(401).send({ error: 'Unauthorized' });
        const wait = throttle.retryAfter(req.ip);
        if (wait > 0) return tooMany(reply, wait);
        if (!basicOk(header)) {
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
    if (!auth || !sessions) return { authRequired: false, authenticated: false, username: null };
    const authenticated = sessions.valid(readCookie(req, COOKIE));
    return { authRequired: true, authenticated, username: authenticated ? auth.username : null };
  });

  app.post('/api/auth/login', async (req, reply) => {
    if (!auth || !sessions) return reply.code(404).send({ error: 'Not Found' });
    const wait = throttle.retryAfter(req.ip);
    if (wait > 0) return tooMany(reply, wait);

    const body = req.body as { username?: unknown; password?: unknown } | null | undefined;
    const username = typeof body === 'object' && body !== null ? body.username : undefined;
    const password = typeof body === 'object' && body !== null ? body.password : undefined;
    const ok = typeof username === 'string' && typeof password === 'string' && credentialsOk(username, password);
    if (!ok) {
      throttle.fail(req.ip);
      return reply.code(401).send({ error: INVALID_LOGIN });
    }
    throttle.reset(req.ip);
    setCookie(reply, req, sessions.create(), opts.sessionDays * 86_400);
    return { ok: true, username: auth.username };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    sessions?.destroy(readCookie(req, COOKIE));
    setCookie(reply, req, '', 0);
    return { ok: true };
  });
}
