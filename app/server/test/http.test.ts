import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import Fastify, { type FastifyInstance } from 'fastify';
import { registerHealth } from '../src/health.ts';
import { registerSecurity } from '../src/security.ts';

type Auth = { username: string; password: string };

const AUTH: Auth = { username: 'dash-admin', password: 'pw-http-Xy7' };

// Ticket #46 replaced the Basic challenge: unauthenticated /api/* requests get 401 without WWW-Authenticate, and
// the static frontend (/) is public. Those parts are covered by auth.test.ts; this file keeps the checks that
// are still valid.
const dirs: string[] = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** Bare Fastify app with security + health and dummy routes standing in for the real ones. */
async function buildApp(opts: { auth?: Auth; version?: string } = {}): Promise<FastifyInstance> {
  const app = Fastify();
  const dataDir = mkdtempSync(join(tmpdir(), 'dns-dashboard-http-test-'));
  dirs.push(dataDir);
  await registerSecurity(app, { auth: opts.auth, dataDir, sessionDays: 30 });
  registerHealth(app, { version: opts.version ?? '1.0.0' });
  app.get('/', async (_req, reply) => reply.type('text/html').send('<!doctype html><title>page</title>'));
  app.get('/api/overview', async () => ({ overview: true }));
  app.post('/api/actions/cache-clear', async () => ({ action: 'cache-clear' }));
  app.post('/api/actions/filters-refresh', async () => ({ action: 'filters-refresh' }));
  await app.ready();
  return app;
}

const basic = (username: string, password: string) =>
  `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`;

// ---------------------------------------------------------------- AC-14

test('AC-14: GET /healthz without credentials returns 200 JSON with status and version', async () => {
  const app = await buildApp({ auth: AUTH, version: '1.0.0' });
  try {
    const res = await app.inject({ method: 'GET', url: '/healthz' });
    assert.equal(res.statusCode, 200);
    assert.match(String(res.headers['content-type']), /^application\/json/);
    assert.deepEqual(res.json(), { status: 'ok', version: '1.0.0' });
  } finally {
    await app.close();
  }
});

test('AC-14: /healthz reports the version passed to registerHealth', async () => {
  const app = await buildApp({ auth: AUTH, version: '9.8.7' });
  try {
    const res = await app.inject({ method: 'GET', url: '/healthz' });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { status: 'ok', version: '9.8.7' });
  } finally {
    await app.close();
  }
});

test('AC-14: /healthz is served without auth configured, too', async () => {
  const app = await buildApp({ version: '1.0.0' });
  try {
    const res = await app.inject({ method: 'GET', url: '/healthz' });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { status: 'ok', version: '1.0.0' });
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------- AC-15

test('AC-15: GET /api/overview without credentials returns 401', async () => {
  const app = await buildApp({ auth: AUTH });
  try {
    const res = await app.inject({ method: 'GET', url: '/api/overview' });
    assert.equal(res.statusCode, 401);
    assert.ok(!res.body.includes('overview'), 'route must not run');
  } finally {
    await app.close();
  }
});

const WRONG_AUTH_HEADERS: Array<[string, string]> = [
  ['wrong password', basic(AUTH.username, 'pw-http-Xy8')],
  ['wrong username', basic('dash-admin2', AUTH.password)],
  ['password prefix', basic(AUTH.username, 'pw-http')],
  ['password with suffix', basic(AUTH.username, `${AUTH.password}x`)],
  ['empty credentials', basic('', '')],
  ['swapped username and password', basic(AUTH.password, AUTH.username)],
  ['Bearer scheme', `Bearer ${Buffer.from(`${AUTH.username}:${AUTH.password}`).toString('base64')}`],
  ['Basic without colon', `Basic ${Buffer.from(`${AUTH.username}${AUTH.password}`).toString('base64')}`],
  ['garbage', 'Basic !!!not-base64!!!'],
];

for (const [label, header] of WRONG_AUTH_HEADERS) {
  test(`AC-15: GET /api/overview with ${label} returns 401`, async () => {
    const app = await buildApp({ auth: AUTH });
    try {
      const res = await app.inject({ method: 'GET', url: '/api/overview', headers: { authorization: header } });
      assert.equal(res.statusCode, 401);
    } finally {
      await app.close();
    }
  });
}

test('AC-15: POST /api/actions/cache-clear without credentials returns 401', async () => {
  const app = await buildApp({ auth: AUTH });
  try {
    const res = await app.inject({ method: 'POST', url: '/api/actions/cache-clear' });
    assert.equal(res.statusCode, 401);
    assert.ok(!res.body.includes('cache-clear'), 'route must not run');
  } finally {
    await app.close();
  }
});

test('AC-15: correct credentials let / and /api/overview answer normally', async () => {
  const app = await buildApp({ auth: AUTH });
  try {
    const authorization = basic(AUTH.username, AUTH.password);
    const page = await app.inject({ method: 'GET', url: '/', headers: { authorization } });
    assert.equal(page.statusCode, 200);
    assert.equal(page.body, '<!doctype html><title>page</title>');

    const api = await app.inject({ method: 'GET', url: '/api/overview', headers: { authorization } });
    assert.equal(api.statusCode, 200);
    assert.deepEqual(api.json(), { overview: true });

    const action = await app.inject({ method: 'POST', url: '/api/actions/cache-clear', headers: { authorization } });
    assert.equal(action.statusCode, 200);
    assert.deepEqual(action.json(), { action: 'cache-clear' });
  } finally {
    await app.close();
  }
});

test('AC-15: credentials are compared against the configured auth, not a fixed value', async () => {
  const other: Auth = { username: 'operator', password: 'p:ss:wörd' };
  const app = await buildApp({ auth: other });
  try {
    const ok = await app.inject({
      method: 'GET',
      url: '/api/overview',
      headers: { authorization: basic(other.username, other.password) },
    });
    assert.equal(ok.statusCode, 200, 'password containing ":" and UTF-8 must be accepted');
    assert.deepEqual(ok.json(), { overview: true });

    const old = await app.inject({
      method: 'GET',
      url: '/api/overview',
      headers: { authorization: basic(AUTH.username, AUTH.password) },
    });
    assert.equal(old.statusCode, 401);
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------- AC-16

test('AC-16: without auth every route is served without credentials', async () => {
  const app = await buildApp();
  try {
    const page = await app.inject({ method: 'GET', url: '/' });
    assert.equal(page.statusCode, 200);
    assert.equal(page.body, '<!doctype html><title>page</title>');
    assert.equal(page.headers['www-authenticate'], undefined);

    const api = await app.inject({ method: 'GET', url: '/api/overview' });
    assert.equal(api.statusCode, 200);
    assert.deepEqual(api.json(), { overview: true });

    const action = await app.inject({ method: 'POST', url: '/api/actions/cache-clear' });
    assert.equal(action.statusCode, 200);
    assert.deepEqual(action.json(), { action: 'cache-clear' });

    const withHeader = await app.inject({
      method: 'GET',
      url: '/api/overview',
      headers: { authorization: basic('anyone', 'anything') },
    });
    assert.equal(withHeader.statusCode, 200);
  } finally {
    await app.close();
  }
});

// ---------------------------------------------------------------- AC-17

for (const site of ['cross-site', 'same-site']) {
  for (const url of ['/api/actions/cache-clear', '/api/actions/filters-refresh']) {
    test(`AC-17: POST ${url} with Sec-Fetch-Site: ${site} returns 403`, async () => {
      const app = await buildApp();
      try {
        const res = await app.inject({ method: 'POST', url, headers: { 'sec-fetch-site': site } });
        assert.equal(res.statusCode, 403);
        assert.ok(!res.body.includes('"action"'), 'route must not run');
      } finally {
        await app.close();
      }
    });
  }
}

test('AC-17: cross-site POST is rejected with 403 even with correct credentials', async () => {
  const app = await buildApp({ auth: AUTH });
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/api/actions/cache-clear',
      headers: { authorization: basic(AUTH.username, AUTH.password), 'sec-fetch-site': 'cross-site' },
    });
    assert.equal(res.statusCode, 403);
  } finally {
    await app.close();
  }
});

for (const site of ['same-origin', 'none', undefined]) {
  test(`AC-17: POST /api/actions/cache-clear with ${site ? `Sec-Fetch-Site: ${site}` : 'no Sec-Fetch-Site'} passes`, async () => {
    const app = await buildApp();
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/api/actions/cache-clear',
        headers: site ? { 'sec-fetch-site': site } : {},
      });
      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.json(), { action: 'cache-clear' });
    } finally {
      await app.close();
    }
  });
}

test('AC-17: GET requests are not affected by Sec-Fetch-Site', async () => {
  const app = await buildApp();
  try {
    for (const site of ['cross-site', 'same-site']) {
      const res = await app.inject({ method: 'GET', url: '/api/overview', headers: { 'sec-fetch-site': site } });
      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.json(), { overview: true });
    }
  } finally {
    await app.close();
  }
});
