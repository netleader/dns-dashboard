import assert from 'node:assert/strict';
import { type KeyObject, createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { type IncomingHttpHeaders, type Server, createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance, type LightMyRequestResponse } from 'fastify';
import { buildApp as buildDashboard } from '../src/app.ts';
import { ConfigStore, type StoredConfig } from '../src/config-store.ts';
import { registerHealth } from '../src/health.ts';
import { registerSecurity } from '../src/security.ts';

// Ticket #56: sign in with OpenID Connect (AC-2 to AC-10, flows that need an identity provider).
// Public interface used here:
//   registerSecurity(app, { auth?, dataDir, sessionDays, now?, oidc?: { issuer, clientId, clientSecret, publicUrl, name,
//     scopes, allowedGroups?, allowInsecureRequests? } })
//   GET /api/auth/oidc/start    -> 302 to the IdP's authorization endpoint, sets the transaction cookie dns_dashboard_oidc
//   GET /api/auth/oidc/callback -> 302 to / (session cookie dns_dashboard_session) or to /?auth_error=<code>
// The fake IdP below is an in-process node:http server on 127.0.0.1 (random port) with discovery, a JWKS and a token
// endpoint. ID tokens are RS256 JWTs signed here with node:crypto. ID token times (iat/exp) use the real clock, the
// dashboard's transaction and session lifetimes use the injected clock.

type Res = LightMyRequestResponse;

const SESSION_COOKIE = 'dns_dashboard_session';
const OIDC_COOKIE = 'dns_dashboard_oidc';
const CLIENT_ID = 'dns-dashboard-client-7Qx';
const CLIENT_SECRET = 'oidc-secret-Vb93kLmZ0pQ';
const PUBLIC_URL = 'http://dns.home.test:8099';
const REDIRECT_URI = `${PUBLIC_URL}/api/auth/oidc/callback`;
const LOCAL = { username: 'dash-admin', password: 'pw-oidc-local-4R!' };
const SEC = 1000;

const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'dns-dashboard-oidc-test-'));
  dirs.push(d);
  return d;
}

/** Injectable clock for the dashboard (ms since epoch); starts at the real time so ID token times line up. */
class Clock {
  t = Date.now();
  now = () => this.t;
  advance(ms: number) {
    this.t += ms;
  }
}

// ---------------------------------------------------------------- fake identity provider

const b64u = (value: Buffer | string) => Buffer.from(value).toString('base64url');

/** Builds an RS256-signed JWT (compact serialization). */
function signJwt(claims: Record<string, unknown>, key: KeyObject, kid: string): string {
  const input = `${b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid }))}.${b64u(JSON.stringify(claims))}`;
  return `${input}.${b64u(sign('sha256', Buffer.from(input), key))}`;
}

interface TokenRequest {
  headers: IncomingHttpHeaders;
  params: URLSearchParams;
}

const KID = 'idp-signing-key-1';
const IDP_KEY = generateKeyPairSync('rsa', { modulusLength: 2048 });
/** Not published in the JWKS; used to sign forged tokens (same kid, so only the signature check can reject them). */
const ROGUE_KEY = generateKeyPairSync('rsa', { modulusLength: 2048 });

class FakeIdp {
  readonly server: Server;
  port = 0;
  readonly code = `code-${randomBytes(12).toString('hex')}`;
  readonly tokenRequests: TokenRequest[] = [];
  /** ID token the token endpoint returns next; set per test. */
  idToken: string | undefined;

  constructor() {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => this.handle(req.method ?? 'GET', req.url ?? '/', req.headers, Buffer.concat(chunks).toString('utf8'), res));
    });
  }

  get base() {
    return `http://127.0.0.1:${this.port}`;
  }
  /** Authentik-style issuer: path with trailing slash. */
  get issuer() {
    return `${this.base}/application/o/dns-dashboard/`;
  }
  get authorizationEndpoint() {
    return `${this.base}/application/o/authorize/`;
  }
  get tokenEndpoint() {
    return `${this.base}/application/o/token/`;
  }
  get jwksUri() {
    return `${this.base}/application/o/dns-dashboard/jwks/`;
  }

  async listen(port = 0): Promise<this> {
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(port, '127.0.0.1', () => resolve());
    });
    const addr = this.server.address();
    assert.ok(addr && typeof addr === 'object');
    this.port = addr.port;
    return this;
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private handle(method: string, url: string, headers: IncomingHttpHeaders, body: string, res: import('node:http').ServerResponse) {
    const path = url.split('?')[0];
    const send = (status: number, data: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(data));
    };
    if (method === 'GET' && path.includes('/.well-known/openid-configuration')) {
      return send(200, {
        issuer: this.issuer,
        authorization_endpoint: this.authorizationEndpoint,
        token_endpoint: this.tokenEndpoint,
        jwks_uri: this.jwksUri,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
        code_challenge_methods_supported: ['S256'],
        grant_types_supported: ['authorization_code'],
        scopes_supported: ['openid', 'profile', 'email', 'groups'],
      });
    }
    if (method === 'GET' && path === new URL(this.jwksUri).pathname) {
      const jwk = IDP_KEY.publicKey.export({ format: 'jwk' });
      return send(200, { keys: [{ ...jwk, kid: KID, alg: 'RS256', use: 'sig' }] });
    }
    if (method === 'POST' && path === new URL(this.tokenEndpoint).pathname) {
      const params = new URLSearchParams(body);
      this.tokenRequests.push({ headers, params });
      if (params.get('grant_type') !== 'authorization_code' || params.get('code') !== this.code) {
        return send(400, { error: 'invalid_grant' });
      }
      if (this.idToken === undefined) return send(500, { error: 'server_error' });
      return send(200, {
        access_token: `at-${randomBytes(8).toString('hex')}`,
        token_type: 'Bearer',
        expires_in: 300,
        id_token: this.idToken,
      });
    }
    if (method === 'GET' && path === new URL(this.authorizationEndpoint).pathname) {
      // Never called by the dashboard server (the browser goes there).
      return send(400, { error: 'unexpected call of the authorization endpoint' });
    }
    return send(404, { error: 'not_found' });
  }
}

const idps: FakeIdp[] = [];
after(async () => {
  for (const idp of idps) await idp.close();
});

async function startIdp(port = 0): Promise<FakeIdp> {
  const idp = await new FakeIdp().listen(port);
  idps.push(idp);
  return idp;
}

/** A port that is free right now (nothing listens on it until the test starts the IdP there). */
async function freePort(): Promise<number> {
  const s = createNetServer();
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', () => resolve()));
  const addr = s.address();
  assert.ok(addr && typeof addr === 'object');
  await new Promise<void>((resolve) => s.close(() => resolve()));
  return addr.port;
}

/** Valid ID token claims for the given nonce; `over` replaces or (with undefined) removes claims. */
function claims(idp: FakeIdp, nonce: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  const iat = Math.floor(Date.now() / 1000);
  return {
    iss: idp.issuer,
    aud: CLIENT_ID,
    sub: 'ak-user-5f0c2e',
    iat,
    exp: iat + 300,
    nonce,
    preferred_username: 'netleader',
    ...over,
  };
}

// ---------------------------------------------------------------- dashboard side

interface OidcOpts {
  issuer: string;
  clientId: string;
  clientSecret: string;
  publicUrl: string;
  name: string;
  scopes: string[];
  allowedGroups?: string[];
  allowInsecureRequests?: boolean;
}

function oidcFor(issuer: string, over: Partial<OidcOpts> = {}): OidcOpts {
  return {
    issuer,
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    publicUrl: PUBLIC_URL,
    name: 'Authentik',
    scopes: ['openid', 'profile', 'email'],
    allowInsecureRequests: true,
    ...over,
  };
}

interface Built {
  app: FastifyInstance;
  clock: Clock;
  dataDir: string;
}

/** Fastify app with health, security (incl. the auth routes) and a dummy protected route. */
async function buildApp(opts: {
  oidc?: OidcOpts;
  auth?: { username: string; password: string };
  dataDir?: string;
  clock?: Clock;
  sessionDays?: number;
}): Promise<Built> {
  const clock = opts.clock ?? new Clock();
  const dataDir = opts.dataDir ?? tempDir();
  const app = Fastify();
  registerHealth(app, { version: '1.0.0' });
  await registerSecurity(app, {
    auth: opts.auth,
    dataDir,
    sessionDays: opts.sessionDays ?? 30,
    now: clock.now,
    oidc: opts.oidc,
  } as Parameters<typeof registerSecurity>[1]);
  app.get('/api/ping', async () => ({ pong: true }));
  await app.ready();
  return { app, clock, dataDir };
}

function setCookieLines(res: Res): string[] {
  const h = res.headers['set-cookie'];
  if (h === undefined) return [];
  return Array.isArray(h) ? h : [String(h)];
}

interface Cookie {
  value: string;
  /** Attribute names lower-cased; flags map to true. */
  attrs: Map<string, string | true>;
}

function cookieOf(res: Res, name: string): Cookie | undefined {
  const line = setCookieLines(res).find((l) => l.trimStart().startsWith(`${name}=`));
  if (line === undefined) return undefined;
  const [first, ...rest] = line.split(';');
  const value = first.slice(first.indexOf('=') + 1).trim();
  const attrs = new Map<string, string | true>();
  for (const part of rest) {
    const p = part.trim();
    if (p === '') continue;
    const eq = p.indexOf('=');
    if (eq < 0) attrs.set(p.toLowerCase(), true);
    else attrs.set(p.slice(0, eq).trim().toLowerCase(), p.slice(eq + 1).trim());
  }
  return { value, attrs };
}

/** A response "sets no session cookie" if it has none, or only one that clears it. */
function assertNoSessionSet(res: Res): void {
  const c = cookieOf(res, SESSION_COOKIE);
  if (c === undefined) return;
  assert.ok(c.value === '' || c.attrs.get('max-age') === '0', `unexpected session cookie: ${setCookieLines(res).join(' | ')}`);
}

/** The response clears the transaction cookie (on the path it was set for). */
function assertTxCleared(res: Res): void {
  const c = cookieOf(res, OIDC_COOKIE);
  assert.ok(c, `expected a Set-Cookie clearing ${OIDC_COOKIE}: ${setCookieLines(res).join(' | ')}`);
  assert.ok(c.value === '' || c.attrs.get('max-age') === '0', `${OIDC_COOKIE} must be cleared: ${setCookieLines(res).join(' | ')}`);
  assert.equal(c.attrs.get('max-age'), '0', `${OIDC_COOKIE} must be cleared with Max-Age=0`);
  assert.equal(c.attrs.get('path'), '/api/auth/oidc/', 'clearing must use the path the cookie was set for');
}

/** Asserts a failed callback: 302 to /?auth_error=<code>, no session, transaction cookie cleared. */
function assertAuthError(res: Res, code: string): void {
  assert.equal(res.statusCode, 302, `expected 302, got ${res.statusCode}: ${res.body}`);
  assert.equal(res.headers.location, `/?auth_error=${code}`);
  assertNoSessionSet(res);
  assertTxCleared(res);
}

const ping = (app: FastifyInstance, cookie?: string) =>
  app.inject({ method: 'GET', url: '/api/ping', headers: cookie ? { cookie: `${SESSION_COOKIE}=${cookie}` } : {} });

const session = (app: FastifyInstance, cookie?: string) =>
  app.inject({ method: 'GET', url: '/api/auth/session', headers: cookie ? { cookie: `${SESSION_COOKIE}=${cookie}` } : {} });

function assertUnauthorized(res: Res): void {
  assert.equal(res.statusCode, 401, `expected 401, got ${res.statusCode}: ${res.body}`);
  assert.deepEqual(res.json(), { error: 'Unauthorized' });
}

interface Started {
  res: Res;
  location: URL;
  state: string;
  nonce: string;
  challenge: string;
  /** Raw value of the transaction cookie. */
  tx: string;
}

/** GET /api/auth/oidc/start, asserts the redirect to the IdP and returns its parameters and the transaction cookie. */
async function start(app: FastifyInstance, idp: FakeIdp, headers: Record<string, string> = {}): Promise<Started> {
  const res = await app.inject({ method: 'GET', url: '/api/auth/oidc/start', headers });
  assert.equal(res.statusCode, 302, `start: expected 302, got ${res.statusCode}: ${res.body}`);
  const location = new URL(String(res.headers.location));
  assert.equal(`${location.origin}${location.pathname}`, idp.authorizationEndpoint, `start must redirect to the IdP: ${location.href}`);
  const p = location.searchParams;
  const tx = cookieOf(res, OIDC_COOKIE);
  assert.ok(tx && tx.value !== '', `start must set ${OIDC_COOKIE}: ${setCookieLines(res).join(' | ')}`);
  return { res, location, state: p.get('state') ?? '', nonce: p.get('nonce') ?? '', challenge: p.get('code_challenge') ?? '', tx: tx.value };
}

function callback(app: FastifyInstance, query: Record<string, string>, tx?: string, headers: Record<string, string> = {}) {
  return app.inject({
    method: 'GET',
    url: `/api/auth/oidc/callback?${new URLSearchParams(query)}`,
    // The IdP redirects the browser here: a cross-site top-level navigation.
    headers: { 'sec-fetch-site': 'cross-site', ...(tx === undefined ? {} : { cookie: `${OIDC_COOKIE}=${tx}` }), ...headers },
  });
}

/**
 * Runs start -> (IdP issues an ID token built from `makeClaims`) -> callback. Returns the callback response and
 * the started transaction.
 */
async function flow(
  app: FastifyInstance,
  idp: FakeIdp,
  opts: { over?: Record<string, unknown>; key?: KeyObject } = {},
): Promise<{ res: Res; started: Started }> {
  const started = await start(app, idp);
  idp.idToken = signJwt(claims(idp, started.nonce, opts.over), opts.key ?? IDP_KEY.privateKey, KID);
  const res = await callback(app, { code: idp.code, state: started.state }, started.tx);
  return { res, started };
}

/** Asserts a successful callback and returns the session cookie value. */
function assertSignedIn(res: Res, sessionDays = 30): string {
  assert.equal(res.statusCode, 302, `callback: expected 302, got ${res.statusCode}: ${res.body}`);
  assert.equal(res.headers.location, '/');
  const c = cookieOf(res, SESSION_COOKIE);
  assert.ok(c && c.value !== '', `callback must set ${SESSION_COOKIE}: ${setCookieLines(res).join(' | ')}`);
  assert.ok(c.value.length >= 43, `token must carry 256 random bits, got "${c.value}"`);
  assert.equal(c.attrs.get('httponly'), true, 'HttpOnly');
  assert.equal(String(c.attrs.get('samesite')).toLowerCase(), 'strict', 'SameSite=Strict as in #46');
  assert.equal(c.attrs.get('path'), '/', 'Path=/');
  assert.equal(c.attrs.get('max-age'), String(sessionDays * 86_400), 'Max-Age = sessionDays in seconds');
  assertTxCleared(res);
  return c.value;
}

/** Plain-text and simply decoded forms of a cookie value (raw, URI-decoded, base64/base64url-decoded segments). */
function readableForms(value: string): string[] {
  const forms = [value];
  try {
    forms.push(decodeURIComponent(value));
  } catch {
    // ignore
  }
  for (const v of [...forms]) {
    for (const seg of v.split(/[^A-Za-z0-9+/_=-]+/)) {
      if (seg.length < 4) continue;
      forms.push(Buffer.from(seg, 'base64').toString('latin1'), Buffer.from(seg, 'base64url').toString('latin1'));
    }
  }
  return forms;
}

function assertNotReadable(cookie: string, secret: string, label: string): void {
  for (const form of readableForms(cookie)) {
    assert.ok(!form.includes(secret), `the transaction cookie reveals the ${label} ("${secret}"): ${cookie}`);
  }
}

const s256 = (verifier: string) => createHash('sha256').update(verifier, 'ascii').digest('base64url');

// ---------------------------------------------------------------- AC-2

test('AC-2: GET /api/auth/oidc/start answers 302 to the authorization endpoint with all code flow parameters', async () => {
  const idp = await startIdp();
  const { app } = await buildApp({ oidc: oidcFor(idp.issuer, { scopes: ['openid', 'profile', 'groups'] }) });
  try {
    const { location, state, nonce, challenge } = await start(app, idp);
    const p = location.searchParams;
    assert.equal(p.get('response_type'), 'code');
    assert.equal(p.get('client_id'), CLIENT_ID);
    assert.equal(p.get('redirect_uri'), REDIRECT_URI);
    assert.equal(p.get('scope'), 'openid profile groups', 'the configured scopes, space-separated');
    assert.equal(p.get('code_challenge_method'), 'S256');
    assert.ok(state.length >= 16, `state must be a non-empty random value, got "${state}"`);
    assert.ok(nonce.length >= 16, `nonce must be a non-empty random value, got "${nonce}"`);
    assert.match(challenge, /^[A-Za-z0-9_-]{43}$/, 'an S256 code_challenge is 43 base64url characters');
    assert.equal(idp.tokenRequests.length, 0, 'start does not call the token endpoint');
  } finally {
    await app.close();
  }
});

test('AC-2: the transaction cookie is HttpOnly, SameSite=Lax, Path=/api/auth/oidc/, Max-Age=600 and Secure only under HTTPS', async () => {
  const idp = await startIdp();
  const { app } = await buildApp({ oidc: oidcFor(idp.issuer) });
  try {
    const plain = cookieOf((await start(app, idp)).res, OIDC_COOKIE);
    assert.ok(plain);
    assert.equal(plain.attrs.get('httponly'), true, 'HttpOnly');
    assert.equal(String(plain.attrs.get('samesite')).toLowerCase(), 'lax', 'SameSite=Lax');
    assert.equal(plain.attrs.get('path'), '/api/auth/oidc/', 'Path=/api/auth/oidc/');
    assert.equal(plain.attrs.get('max-age'), '600', 'Max-Age=600');
    assert.equal(plain.attrs.has('secure'), false, 'no Secure on plain HTTP');

    const https = cookieOf((await start(app, idp, { 'x-forwarded-proto': 'https' })).res, OIDC_COOKIE);
    assert.ok(https);
    assert.equal(https.attrs.has('secure'), true, 'Secure under HTTPS (X-Forwarded-Proto) as in #46');
  } finally {
    await app.close();
  }
});

test('AC-2: two starts produce different state and nonce, and the cookie does not contain the state in plain text', async () => {
  const idp = await startIdp();
  const { app } = await buildApp({ oidc: oidcFor(idp.issuer) });
  try {
    const a = await start(app, idp);
    const b = await start(app, idp);
    assert.notEqual(a.state, b.state, 'state must be random per transaction');
    assert.notEqual(a.nonce, b.nonce, 'nonce must be random per transaction');
    assert.notEqual(a.challenge, b.challenge, 'code verifier must be random per transaction');
    assert.notEqual(a.tx, b.tx);
    for (const s of [a, b]) {
      assertNotReadable(s.tx, s.state, 'state');
      assertNotReadable(s.tx, s.nonce, 'nonce');
    }
  } finally {
    await app.close();
  }
});

test('AC-2: the transaction cookie does not contain the PKCE code verifier in plain text', async () => {
  const idp = await startIdp();
  const { app } = await buildApp({ oidc: oidcFor(idp.issuer) });
  try {
    const { res, started } = await flow(app, idp);
    assertSignedIn(res);
    const verifier = idp.tokenRequests.at(-1)?.params.get('code_verifier');
    assert.ok(verifier, 'the token request carries the code verifier');
    assertNotReadable(started.tx, verifier, 'code verifier');
  } finally {
    await app.close();
  }
});

test('AC-2: a tampered transaction cookie is not accepted (signed or encrypted server-side)', async () => {
  const idp = await startIdp();
  const { app } = await buildApp({ oidc: oidcFor(idp.issuer) });
  try {
    const started = await start(app, idp);
    idp.idToken = signJwt(claims(idp, started.nonce), IDP_KEY.privateKey, KID);
    // Flip one character in the middle of the cookie value.
    const i = Math.floor(started.tx.length / 2);
    const flipped = started.tx[i] === 'A' ? 'B' : 'A';
    const tampered = `${started.tx.slice(0, i)}${flipped}${started.tx.slice(i + 1)}`;
    const res = await callback(app, { code: idp.code, state: started.state }, tampered);
    assertAuthError(res, 'state');
    assert.equal(idp.tokenRequests.length, 0, 'no code exchange for an invalid transaction');

    // Control: the untouched cookie still works.
    assertSignedIn(await callback(app, { code: idp.code, state: started.state }, started.tx));
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------- AC-3

test('AC-3: a valid callback answers 302 to / and creates a session that reports the OIDC username', async () => {
  const idp = await startIdp();
  const { app } = await buildApp({ oidc: oidcFor(idp.issuer), sessionDays: 14 });
  try {
    // Without a session the protected route is closed.
    assertUnauthorized(await ping(app));

    const { res } = await flow(app, idp);
    const value = assertSignedIn(res, 14);

    const get = await ping(app, value);
    assert.equal(get.statusCode, 200);
    assert.deepEqual(get.json(), { pong: true });

    const s = await session(app, value);
    assert.equal(s.statusCode, 200);
    const body = s.json();
    assert.deepEqual(body, {
      authRequired: true,
      authenticated: true,
      username: 'netleader',
      methods: { password: false, oidc: { name: 'Authentik' } },
    });
    assert.deepEqual(Object.keys(body), ['authRequired', 'authenticated', 'username', 'methods'], 'key order');
  } finally {
    await app.close();
  }
});

test('AC-3: the token request carries the PKCE code verifier, the code, the redirect URI and client authentication', async () => {
  const idp = await startIdp();
  const { app } = await buildApp({ oidc: oidcFor(idp.issuer) });
  try {
    const { res, started } = await flow(app, idp);
    assertSignedIn(res);

    assert.equal(idp.tokenRequests.length, 1, 'exactly one token request');
    const { headers, params } = idp.tokenRequests[0];
    assert.equal(params.get('grant_type'), 'authorization_code');
    assert.equal(params.get('code'), idp.code);
    assert.equal(params.get('redirect_uri'), REDIRECT_URI);
    const verifier = params.get('code_verifier');
    assert.ok(verifier && verifier.length >= 43, `code_verifier must be sent, got ${verifier}`);
    assert.equal(s256(verifier), started.challenge, 'code_verifier must match the code_challenge of the start');

    // client_secret_basic or client_secret_post for the configured client.
    const authorization = headers.authorization ?? '';
    if (/^basic /i.test(authorization)) {
      const decoded = Buffer.from(authorization.slice(6).trim(), 'base64').toString('utf8');
      assert.equal(decoded, `${CLIENT_ID}:${CLIENT_SECRET}`, 'Basic client authentication with the configured client');
    } else {
      assert.equal(params.get('client_id'), CLIENT_ID, 'client_secret_post: client_id');
      assert.equal(params.get('client_secret'), CLIENT_SECRET, 'client_secret_post: client_secret');
    }
  } finally {
    await app.close();
  }
});

test('AC-3: without preferred_username the session reports the sub claim', async () => {
  const idp = await startIdp();
  const { app } = await buildApp({ oidc: oidcFor(idp.issuer) });
  try {
    const { res } = await flow(app, idp, { over: { preferred_username: undefined, sub: 'subject-9d41' } });
    const value = assertSignedIn(res);
    const s = await session(app, value);
    assert.equal(s.json().username, 'subject-9d41');
    assert.equal(s.json().authenticated, true);
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------- AC-4

test('AC-4: a wrong state answers 302 to /?auth_error=state without a session and without a code exchange', async () => {
  const idp = await startIdp();
  const { app } = await buildApp({ oidc: oidcFor(idp.issuer) });
  try {
    const a = await start(app, idp);
    const b = await start(app, idp);
    idp.idToken = signJwt(claims(idp, a.nonce), IDP_KEY.privateKey, KID);
    assertAuthError(await callback(app, { code: idp.code, state: 'not-the-state' }, a.tx), 'state');
    // The state of another transaction does not match this cookie either.
    assertAuthError(await callback(app, { code: idp.code, state: b.state }, a.tx), 'state');
    assertAuthError(await callback(app, { code: idp.code }, a.tx), 'state');
    assert.equal(idp.tokenRequests.length, 0, 'no code exchange without a matching state');
  } finally {
    await app.close();
  }
});

test('AC-4: a callback without the transaction cookie answers 302 to /?auth_error=state', async () => {
  const idp = await startIdp();
  const { app } = await buildApp({ oidc: oidcFor(idp.issuer) });
  try {
    const started = await start(app, idp);
    idp.idToken = signJwt(claims(idp, started.nonce), IDP_KEY.privateKey, KID);
    assertAuthError(await callback(app, { code: idp.code, state: started.state }), 'state');
    assert.equal(idp.tokenRequests.length, 0, 'no code exchange without a transaction');
  } finally {
    await app.close();
  }
});

test('AC-4: a transaction older than 600 s answers 302 to /?auth_error=state; one at 599 s still works', async () => {
  const idp = await startIdp();
  const { app, clock } = await buildApp({ oidc: oidcFor(idp.issuer) });
  try {
    const late = await start(app, idp);
    const inTime = await start(app, idp);

    clock.advance(599 * SEC);
    idp.idToken = signJwt(claims(idp, inTime.nonce), IDP_KEY.privateKey, KID);
    assertSignedIn(await callback(app, { code: idp.code, state: inTime.state }, inTime.tx));

    clock.advance(2 * SEC);
    const before = idp.tokenRequests.length;
    idp.idToken = signJwt(claims(idp, late.nonce), IDP_KEY.privateKey, KID);
    assertAuthError(await callback(app, { code: idp.code, state: late.state }, late.tx), 'state');
    assert.equal(idp.tokenRequests.length, before, 'no code exchange for an expired transaction');
  } finally {
    await app.close();
  }
});

test('AC-4: a callback with error=access_denied answers 302 to /?auth_error=denied', async () => {
  const idp = await startIdp();
  const { app } = await buildApp({ oidc: oidcFor(idp.issuer) });
  try {
    const started = await start(app, idp);
    const res = await callback(
      app,
      { error: 'access_denied', error_description: 'The user denied access', state: started.state },
      started.tx,
    );
    assertAuthError(res, 'denied');
    assert.equal(idp.tokenRequests.length, 0, 'no code exchange after an IdP error');
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------- AC-5

async function assertTokenRejected(opts: { over?: Record<string, unknown>; key?: KeyObject }): Promise<void> {
  const idp = await startIdp();
  const { app } = await buildApp({ oidc: oidcFor(idp.issuer) });
  try {
    const { res } = await flow(app, idp, opts);
    assert.equal(idp.tokenRequests.length, 1, 'the code was exchanged');
    assertAuthError(res, 'failed');
    // Control: the same setup with a valid token signs in.
    assertSignedIn((await flow(app, idp)).res);
  } finally {
    await app.close();
  }
}

test('AC-5: an ID token signed with a key not in the JWKS answers 302 to /?auth_error=failed', async () => {
  await assertTokenRejected({ key: ROGUE_KEY.privateKey });
});

test('AC-5: an ID token with a wrong aud answers 302 to /?auth_error=failed', async () => {
  await assertTokenRejected({ over: { aud: 'some-other-client' } });
});

test('AC-5: an ID token with a wrong iss answers 302 to /?auth_error=failed', async () => {
  await assertTokenRejected({ over: { iss: 'http://127.0.0.1:1/application/o/other-app/' } });
});

test('AC-5: an expired ID token answers 302 to /?auth_error=failed', async () => {
  const iat = Math.floor(Date.now() / 1000) - 7200;
  await assertTokenRejected({ over: { iat, exp: iat + 3600 } });
});

test('AC-5: an ID token with a wrong nonce answers 302 to /?auth_error=failed', async () => {
  await assertTokenRejected({ over: { nonce: 'nonce-of-another-transaction' } });
});

// ---------------------------------------------------------------- AC-6

test('AC-6: with allowedGroups admins,dns a token with groups ["family"] answers 302 to /?auth_error=forbidden', async () => {
  const idp = await startIdp();
  const { app } = await buildApp({ oidc: oidcFor(idp.issuer, { allowedGroups: ['admins', 'dns'] }) });
  try {
    const { res } = await flow(app, idp, { over: { groups: ['family'] } });
    assertAuthError(res, 'forbidden');
  } finally {
    await app.close();
  }
});

test('AC-6: with allowedGroups admins,dns a token without groups answers 302 to /?auth_error=forbidden', async () => {
  const idp = await startIdp();
  const { app } = await buildApp({ oidc: oidcFor(idp.issuer, { allowedGroups: ['admins', 'dns'] }) });
  try {
    const { res } = await flow(app, idp);
    assertAuthError(res, 'forbidden');
  } finally {
    await app.close();
  }
});

test('AC-6: with allowedGroups admins,dns a token with groups ["family","dns"] signs in', async () => {
  const idp = await startIdp();
  const { app } = await buildApp({ oidc: oidcFor(idp.issuer, { allowedGroups: ['admins', 'dns'] }) });
  try {
    const value = assertSignedIn((await flow(app, idp, { over: { groups: ['family', 'dns'] } })).res);
    assert.equal((await ping(app, value)).statusCode, 200);
    assert.equal((await session(app, value)).json().username, 'netleader');
  } finally {
    await app.close();
  }
});

test('AC-6: without allowedGroups a token without groups signs in', async () => {
  const idp = await startIdp();
  const { app } = await buildApp({ oidc: oidcFor(idp.issuer) });
  try {
    const value = assertSignedIn((await flow(app, idp)).res);
    assert.equal((await ping(app, value)).statusCode, 200);
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------- AC-8

test('AC-8: with local credentials and OIDC both sessions work and report their own usernames', async () => {
  const idp = await startIdp();
  const { app } = await buildApp({ oidc: oidcFor(idp.issuer), auth: LOCAL });
  try {
    const oidcSession = assertSignedIn((await flow(app, idp)).res);

    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: LOCAL });
    assert.equal(login.statusCode, 200, `local sign-in failed: ${login.body}`);
    assert.deepEqual(login.json(), { ok: true, username: LOCAL.username });
    const localSession = cookieOf(login, SESSION_COOKIE)?.value;
    assert.ok(localSession);

    const methods = { password: true, oidc: { name: 'Authentik' } };
    assert.deepEqual((await session(app, oidcSession)).json(), { authRequired: true, authenticated: true, username: 'netleader', methods });
    assert.deepEqual((await session(app, localSession)).json(), {
      authRequired: true,
      authenticated: true,
      username: LOCAL.username,
      methods,
    });
    assert.equal((await ping(app, oidcSession)).statusCode, 200);
    assert.equal((await ping(app, localSession)).statusCode, 200);
  } finally {
    await app.close();
  }
});

test('AC-8: POST /api/auth/logout destroys an OIDC session like a local one', async () => {
  const idp = await startIdp();
  const { app } = await buildApp({ oidc: oidcFor(idp.issuer), auth: LOCAL });
  try {
    const oidcSession = assertSignedIn((await flow(app, idp)).res);
    const login = await app.inject({ method: 'POST', url: '/api/auth/login', payload: LOCAL });
    const localSession = cookieOf(login, SESSION_COOKIE)?.value;
    assert.ok(localSession);

    const out = await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie: `${SESSION_COOKIE}=${oidcSession}` } });
    assert.equal(out.statusCode, 200);
    assert.equal(cookieOf(out, SESSION_COOKIE)?.attrs.get('max-age'), '0', 'logout clears the cookie');

    assertUnauthorized(await ping(app, oidcSession));
    assert.deepEqual((await session(app, oidcSession)).json(), {
      authRequired: true,
      authenticated: false,
      username: null,
      methods: { password: true, oidc: { name: 'Authentik' } },
    });
    // Only that session is gone.
    assert.equal((await ping(app, localSession)).statusCode, 200);
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------- AC-9

test('AC-9: with the IdP down the server starts, start answers /?auth_error=failed, and works once the IdP is up', async () => {
  const port = await freePort();
  const issuer = `http://127.0.0.1:${port}/application/o/dns-dashboard/`;
  const { app } = await buildApp({ oidc: oidcFor(issuer) });
  try {
    const health = await app.inject({ method: 'GET', url: '/healthz' });
    assert.equal(health.statusCode, 200, 'the server is up although the IdP is unreachable');

    const down = await app.inject({ method: 'GET', url: '/api/auth/oidc/start' });
    assert.equal(down.statusCode, 302, `expected 302, got ${down.statusCode}: ${down.body}`);
    assert.equal(down.headers.location, '/?auth_error=failed');
    assertNoSessionSet(down);

    const idp = await startIdp(port);
    assert.equal(idp.issuer, issuer);
    const { location } = await start(app, idp);
    assert.equal(location.searchParams.get('client_id'), CLIENT_ID);

    // And the whole flow works without a restart.
    const value = assertSignedIn((await flow(app, idp)).res);
    assert.equal((await ping(app, value)).statusCode, 200);
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------- AC-10

test('AC-10: an OIDC session survives a restart with the same dataDir and config, not with another client secret', async () => {
  const idp = await startIdp();
  const dataDir = tempDir();
  const clock = new Clock();
  const first = await buildApp({ oidc: oidcFor(idp.issuer), dataDir, clock });
  const value = assertSignedIn((await flow(first.app, idp)).res);
  await first.app.close();

  const same = await buildApp({ oidc: oidcFor(idp.issuer), dataDir, clock });
  try {
    const res = await ping(same.app, value);
    assert.equal(res.statusCode, 200, 'same dataDir and config: the session is still valid');
    assert.deepEqual(res.json(), { pong: true });
    const s = await session(same.app, value);
    assert.equal(s.json().authenticated, true);
    assert.equal(s.json().username, 'netleader', 'the username is persisted with the session');
  } finally {
    await same.app.close();
  }

  const rotated = await buildApp({ oidc: oidcFor(idp.issuer, { clientSecret: 'oidc-secret-rotated-Wq2' }), dataDir, clock });
  try {
    assertUnauthorized(await ping(rotated.app, value));
    assert.equal((await session(rotated.app, value)).json().authenticated, false);
  } finally {
    await rotated.app.close();
  }
});

// ================================================================ Ticket #61: OIDC configured in the web UI
// Public interface used here (decisions recorded on the ticket):
//   buildApp({ env, dataDir, start: false }) from app.ts; the stored config holds `authMode`
//     ('local' | 'oidc' | 'local+oidc' | 'none'), the local account `auth`, the OIDC settings `oidc`
//     ({ issuer, clientId, clientSecret, publicUrl, name?, scopes, allowedGroups? }) and `sessionDays`.
//   PATCH /api/config { authMode, oidc } saves and applies live. OIDC settings are kept while OIDC is disabled
//     (authMode 'local' or 'none'); `name` defaults to "SSO". While OIDC is enabled: issuer must be https
//     ('oidc.issuer'), scopes must contain "openid" ('oidc.scopes'), allowedGroups must not consist of blank
//     entries only ('oidc.allowedGroups'). Scopes are only validated while OIDC is enabled.
//   The client secret is write-only: responses carry `oidc.clientSecretSet`, never the value or a `clientSecret` key.
// The OIDC issuer below is an https URL on a closed loopback port, so discovery fails fast without any network:
// GET /api/auth/oidc/start then answers 302 /?auth_error=failed (404 while OIDC is off).

const UI_ADMIN = { username: 'dash-admin', password: 'oidc-ui-local-Tb58Wk' };
const UI_SECRET = 'oidc-ui-secret-Pq73WsLx';

const UI_SEEDED: StoredConfig & { authMode: string } = {
  servers: [{ id: 'dns1', name: 'Alpha', url: 'http://192.0.2.11', color: '#199e70' }],
  origin: 'auto',
  pollInterval: 10,
  querylogPollInterval: 5,
  historyRawDays: 7,
  historyHourlyDays: 365,
  dnsProbeDomain: 'probe.example.com',
  dnsProbeInterval: 60,
  updateCheckUrl: 'https://releases.example.com/version.json',
  authMode: 'local',
  auth: { username: UI_ADMIN.username, password: UI_ADMIN.password },
  sessionDays: 30,
  logLevel: 'warn',
  dockerHost: 'unix:///var/run/docker.sock',
};

const AS_UI_ADMIN = { authorization: `Basic ${Buffer.from(`${UI_ADMIN.username}:${UI_ADMIN.password}`).toString('base64')}` };

async function uiOidc(over: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  return {
    issuer: `https://127.0.0.1:${await freePort()}/application/o/dns-dashboard/`,
    clientId: 'dns-dashboard-ui',
    clientSecret: UI_SECRET,
    publicUrl: 'https://dns.example.com',
    name: 'Authentik',
    scopes: ['openid', 'profile', 'email'],
    allowedGroups: ['dns-admins'],
    ...over,
  };
}

const dashboards: Array<() => Promise<void>> = [];
after(async () => {
  for (const c of dashboards.splice(0)) await c().catch(() => undefined);
});

/** Starts the whole app (timers off) on a data dir seeded with a stored config. */
async function startDashboard(cfg: object): Promise<{ app: FastifyInstance; dir: string }> {
  const dir = tempDir();
  const store = new ConfigStore(dir);
  store.save(structuredClone(cfg) as StoredConfig);
  store.close();
  const built = await buildDashboard({ env: { DATA_DIR: dir } as NodeJS.ProcessEnv, dataDir: dir, start: false, version: '0.0.0-test' });
  dashboards.push(() => built.close());
  return { app: built.app, dir };
}

function storedOf(dir: string): Record<string, any> | undefined {
  const store = new ConfigStore(dir);
  try {
    return store.get() as Record<string, any> | undefined;
  } finally {
    store.close();
  }
}

/** All object keys at any depth. */
function keysDeep(v: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(v)) for (const x of v) keysDeep(x, out);
  else if (v !== null && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      out.add(k);
      keysDeep(x, out);
    }
  }
  return out;
}

function assertNoClientSecret(res: Res, label: string): void {
  assert.ok(!res.body.includes(UI_SECRET), `${label}: the client secret must not appear: ${res.body}`);
  if (/^application\/json/.test(String(res.headers['content-type'] ?? ''))) {
    assert.ok(!keysDeep(res.json()).has('clientSecret'), `${label}: no clientSecret key: ${res.body}`);
  }
}

const patchConfig = (app: FastifyInstance, body: object) =>
  app.inject({ method: 'PATCH', url: '/api/config', payload: body, headers: AS_UI_ADMIN });

async function methodsOf(app: FastifyInstance): Promise<unknown> {
  const res = await session(app);
  assert.equal(res.statusCode, 200, res.body);
  assertNoClientSecret(res, 'GET /api/auth/session');
  return res.json().methods;
}

/** Asserts a 400 whose error paths are exactly `paths`, with nothing saved and OIDC still off. */
async function assertRejected(d: { app: FastifyInstance; dir: string }, body: object, paths: string[]): Promise<void> {
  const before = storedOf(d.dir);
  const res = await patchConfig(d.app, body);
  assert.equal(res.statusCode, 400, res.body);
  const errors = res.json().errors as Array<{ path: string; message: string }>;
  assert.deepEqual(errors.map((e) => e.path), paths, res.body);
  assertNoClientSecret(res, 'PATCH 400');
  assert.deepEqual(storedOf(d.dir), before, 'nothing is saved');
  assert.deepEqual(await methodsOf(d.app), { password: true, oidc: null }, 'nothing is applied');
}

// ---------------------------------------------------------------- #61 AC-6

test('AC-6: saving valid OIDC settings offers OIDC sign-in without restart and never returns the client secret', async () => {
  const d = await startDashboard(UI_SEEDED);
  assert.deepEqual(await methodsOf(d.app), { password: true, oidc: null });
  assert.equal((await d.app.inject({ method: 'GET', url: '/api/auth/oidc/start' })).statusCode, 404, 'OIDC is off before');

  const oidc = await uiOidc();
  const res = await patchConfig(d.app, { authMode: 'local+oidc', oidc });
  assert.equal(res.statusCode, 200, res.body);
  assertNoClientSecret(res, 'PATCH 200');
  const saved = res.json();
  assert.equal(saved.authMode, 'local+oidc');
  assert.equal(saved.oidc.issuer, oidc.issuer);
  assert.equal(saved.oidc.clientId, 'dns-dashboard-ui');
  assert.equal(saved.oidc.clientSecretSet, true);
  assert.deepEqual(saved.oidc.allowedGroups, ['dns-admins']);

  // Live: the sign-in page now offers OIDC next to the password, and the OIDC routes are active.
  assert.deepEqual(await methodsOf(d.app), { password: true, oidc: { name: 'Authentik' } });
  const startRes = await d.app.inject({ method: 'GET', url: '/api/auth/oidc/start' });
  assert.equal(startRes.statusCode, 302, startRes.body);
  assert.equal(startRes.headers.location, '/?auth_error=failed', 'discovery is attempted against the new issuer');

  const cfg = await d.app.inject({ method: 'GET', url: '/api/config', headers: AS_UI_ADMIN });
  assert.equal(cfg.statusCode, 200, cfg.body);
  assertNoClientSecret(cfg, 'GET /api/config');
  assert.equal(cfg.json().oidc.clientSecretSet, true);

  // The secret is kept when the settings are saved again without it.
  const rename = await patchConfig(d.app, { oidc: { name: 'Home SSO' } });
  assert.equal(rename.statusCode, 200, rename.body);
  assertNoClientSecret(rename, 'PATCH rename');
  assert.equal(storedOf(d.dir)?.oidc?.clientSecret, UI_SECRET);
  assert.deepEqual(await methodsOf(d.app), { password: true, oidc: { name: 'Home SSO' } });
});

test('AC-6: without a button label the OIDC sign-in is offered as "SSO"', async () => {
  const d = await startDashboard(UI_SEEDED);
  const { name: _name, ...oidc } = await uiOidc();
  const res = await patchConfig(d.app, { authMode: 'local+oidc', oidc });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().oidc.name, 'SSO');
  assert.deepEqual(await methodsOf(d.app), { password: true, oidc: { name: 'SSO' } });
});

test('AC-6: an http issuer answers 400 at oidc.issuer', async () => {
  const d = await startDashboard(UI_SEEDED);
  await assertRejected(d, { authMode: 'local+oidc', oidc: await uiOidc({ issuer: 'http://sso.example.com/application/o/dns/' }) }, ['oidc.issuer']);
});

test('AC-6: scopes without openid answer 400 at oidc.scopes while OIDC is enabled', async () => {
  const d = await startDashboard(UI_SEEDED);
  await assertRejected(d, { authMode: 'local+oidc', oidc: await uiOidc({ scopes: ['profile', 'email'] }) }, ['oidc.scopes']);
});

test('AC-6: allowed groups without a real entry answer 400 at oidc.allowedGroups instead of allowing everyone', async () => {
  const d = await startDashboard(UI_SEEDED);
  await assertRejected(d, { authMode: 'local+oidc', oidc: await uiOidc({ allowedGroups: ['', '   '] }) }, ['oidc.allowedGroups']);
});

// ---------------------------------------------------------------- #61 AC-7

test('AC-7: with OIDC disabled, scopes without openid are saved; enabling OIDC with them answers 400', async () => {
  const d = await startDashboard(UI_SEEDED);
  const oidc = await uiOidc({ scopes: ['profile'] });
  const res = await patchConfig(d.app, { oidc });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(res.json().authMode, 'local');
  assert.deepEqual(res.json().oidc.scopes, ['profile']);
  assert.deepEqual(storedOf(d.dir)?.oidc?.scopes, ['profile']);

  // OIDC stays off: not offered, routes inactive.
  assert.deepEqual(await methodsOf(d.app), { password: true, oidc: null });
  assert.equal((await d.app.inject({ method: 'GET', url: '/api/auth/oidc/start' })).statusCode, 404);

  await assertRejected(d, { authMode: 'local+oidc' }, ['oidc.scopes']);
});

// ---------------------------------------------------------------- #61 AC-10

test('AC-10: with request logging at info the logged callback URL contains neither code nor state', async () => {
  const dir = tempDir();
  const store = new ConfigStore(dir);
  store.save({ ...structuredClone(UI_SEEDED), logLevel: 'info', authMode: 'local+oidc', oidc: await uiOidc() } as unknown as StoredConfig);
  store.close();

  const secrets = ['authcode-Xq81Zr5Lp0', 'state-Mv27Hc94Td', 'authcode-Bn40Yt7Kw3', 'state-Gs15Pe62Rj', 'state-Wd93Lc08Fv'];
  const urls = [
    `/api/auth/oidc/callback?code=${secrets[0]}&state=${secrets[1]}`,
    `/api/auth/oidc/callback?state=${secrets[3]}&iss=https%3A%2F%2Fsso.example.com&code=${secrets[2]}`,
    `/api/auth/oidc/callback?error=access_denied&state=${secrets[4]}`,
  ];
  // Fastify writes its log to stdout, so the app runs in a child process whose output is captured.
  const appModule = new URL('../src/app.ts', import.meta.url).href;
  const script = `
    const { buildApp } = await import(${JSON.stringify(appModule)});
    const dir = ${JSON.stringify(dir)};
    const built = await buildApp({ env: { DATA_DIR: dir }, dataDir: dir, start: false, version: '0.0.0-test' });
    for (const url of ${JSON.stringify(urls)}) {
      await built.app.inject({ method: 'GET', url, headers: { 'sec-fetch-site': 'cross-site' } });
    }
    await built.close();
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { PATH: process.env.PATH ?? '' },
    encoding: 'utf8',
    timeout: 60_000,
  });
  const output = `${child.stdout}\n${child.stderr}`;
  assert.equal(child.status, 0, `the app process failed: ${output}`);
  assert.ok(output.includes('/api/auth/oidc/callback'), `the request log must still show the callback path: ${output}`);
  for (const value of secrets) assert.ok(!output.includes(value), `the log contains "${value}": ${output}`);
});
