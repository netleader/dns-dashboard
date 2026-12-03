import assert from 'node:assert/strict';
import { type IncomingMessage, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import Fastify, { type FastifyInstance } from 'fastify';
import { AdGuardClient } from '../src/adguard/client.ts';
import type { Poller, ServerState } from '../src/poller.ts';
import { registerApi } from '../src/routes/api.ts';

// Public interface this ticket asks for:
//   GET /api/settings/blocked-services
//     -> 200 { services: [{ id, name, group, icon }], ids: string[], schedule, ... } read from the origin
//        (services from AdGuard `GET /control/blocked_services/all`: group = group_id, icon = icon_svg;
//         ids/schedule from `GET /control/blocked_services/get`).
//   PUT /api/settings/blocked-services { ids, schedule }
//     -> written via the #25 settings write helper as `PUT /control/blocked_services/update` { ids, schedule }.
//        Unknown ids or an invalid schedule -> 400 { error } and no AdGuard write.
// Only the AdGuard HTTP boundary is faked (local HTTP servers); the real AdGuardClient is used.

const DAY = 86_400_000;
const HOUR = 3_600_000;

interface Call {
  method: string;
  path: string;
  body?: unknown;
}

interface FakeAdGuard {
  id: string;
  name: string;
  calls: Call[];
  catalogue: { blocked_services: Array<{ id: string; name: string; icon_svg: string; group_id: string }>; groups: Array<{ id: string }> };
  selected: { ids: string[]; schedule: unknown };
  url?: string;
  close?: () => Promise<void>;
}

function catalogue(prefix: string): FakeAdGuard['catalogue'] {
  return {
    blocked_services: [
      { id: 'tiktok', name: `${prefix}TikTok`, icon_svg: `${prefix}PHN2ZyB0aWt0b2s+`, group_id: 'social_network' },
      { id: 'facebook', name: `${prefix}Facebook`, icon_svg: `${prefix}PHN2ZyBmYWNlYm9vaz4=`, group_id: 'social_network' },
      { id: 'youtube', name: `${prefix}YouTube`, icon_svg: `${prefix}PHN2ZyB5b3V0dWJlPg==`, group_id: 'video' },
      { id: 'steam', name: `${prefix}Steam`, icon_svg: `${prefix}PHN2ZyBzdGVhbT4=`, group_id: 'gaming' },
    ],
    groups: [{ id: 'gaming' }, { id: 'social_network' }, { id: 'video' }],
  };
}

function sendJson(res: ServerResponse, body: unknown, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : undefined;
}

async function startAdGuard(ag: FakeAdGuard): Promise<FakeAdGuard> {
  const srv = createServer(async (req, res) => {
    const body = await readBody(req);
    const path = req.url ?? '/';
    ag.calls.push({ method: req.method ?? 'GET', path, ...(body !== undefined ? { body } : {}) });
    if (req.method === 'GET' && path === '/control/blocked_services/all') return sendJson(res, ag.catalogue);
    if (req.method === 'GET' && path === '/control/blocked_services/get') return sendJson(res, ag.selected);
    if (req.method === 'PUT' && path === '/control/blocked_services/update') {
      ag.selected = body as FakeAdGuard['selected'];
      return res.writeHead(200, { 'Content-Type': 'text/plain' }).end('OK\n');
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' }).end('404 page not found\n');
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  ag.url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  ag.close = () => new Promise<void>((resolve) => srv.close(() => resolve()));
  return ag;
}

function adguard(id: string, name: string, selected: FakeAdGuard['selected'], prefix = ''): FakeAdGuard {
  return { id, name, calls: [], catalogue: catalogue(prefix), selected };
}

function fakePoller(ags: FakeAdGuard[], originId: string, sync: boolean) {
  const log: string[] = [];
  const servers: ServerState[] = ags.map((ag) => {
    const cfg = { id: ag.id, name: ag.name, url: ag.url!, color: '#fff' };
    return { cfg, client: new AdGuardClient(cfg), online: true, dnsSamples: [] };
  });
  const poller = {
    servers,
    sync: { configured: sync, reachable: sync },
    server: (id: string) => servers.find((s) => s.cfg.id === id),
    originId: () => originId,
    async triggerSync() {
      log.push('sync');
      if (!sync) throw new Error('AdGuard Home Sync is not configured');
    },
  };
  return { poller: poller as unknown as Poller, log };
}

async function apiApp(poller: Poller): Promise<FastifyInstance> {
  const app = Fastify();
  await registerApi(app, {
    poller,
    overview: {} as never,
    stats: {} as never,
    getOverview: () => ({}) as never,
    refresh: async () => undefined,
    subscribe: () => () => undefined,
  });
  await app.ready();
  return app;
}

async function withSetup(
  ags: FakeAdGuard[],
  opts: { originId: string; sync: boolean },
  run: (app: FastifyInstance, log: string[]) => Promise<void>,
) {
  for (const ag of ags) await startAdGuard(ag);
  const { poller, log } = fakePoller(ags, opts.originId, opts.sync);
  const app = await apiApp(poller);
  try {
    await run(app, log);
  } finally {
    await app.close();
    for (const ag of ags) await ag.close!();
  }
}

const writes = (ag: FakeAdGuard) => ag.calls.filter((c) => c.method !== 'GET');

// ---------------------------------------------------------------- AC-1

test('AC-1: GET returns every available service (id, name, group, icon) plus selected ids and schedule from the origin', async () => {
  const originSchedule = { time_zone: 'Europe/Berlin', sun: { start: 0, end: 8 * HOUR }, wed: { start: 20 * HOUR, end: DAY } };
  // Origin is deliberately not the first server and differs from it, so a read from the wrong server shows.
  const dns1 = adguard('dns1', 'DNS1', { ids: ['steam'], schedule: { time_zone: 'UTC' } }, 'other-');
  const dns2 = adguard('dns2', 'DNS2', { ids: ['tiktok', 'youtube'], schedule: originSchedule });
  await withSetup([dns1, dns2], { originId: 'dns2', sync: true }, async (app) => {
    const res = await app.inject({ method: 'GET', url: '/api/settings/blocked-services' });
    assert.equal(res.statusCode, 200);
    const body = res.json() as {
      services: Array<Record<string, unknown>>;
      ids: string[];
      schedule: unknown;
    };

    assert.ok(Array.isArray(body.services), 'services must be an array');
    const byId = new Map(body.services.map((s) => [s.id, s]));
    assert.deepEqual([...byId.keys()].sort(), ['facebook', 'steam', 'tiktok', 'youtube']);
    for (const svc of dns2.catalogue.blocked_services) {
      const got = byId.get(svc.id)!;
      assert.equal(got.name, svc.name);
      assert.equal(got.group, svc.group_id);
      assert.equal(got.icon, svc.icon_svg);
    }
    assert.deepEqual([...body.ids].sort(), ['tiktok', 'youtube']);
    assert.deepEqual(body.schedule, originSchedule);

    // Read from the origin only, never a write.
    assert.equal(dns1.calls.length, 0);
    assert.ok(dns2.calls.some((c) => c.method === 'GET' && c.path === '/control/blocked_services/all'));
    assert.deepEqual(writes(dns2), []);
  });
});

test('AC-1: GET reflects a different selection and catalogue on the origin (no hardcoded data)', async () => {
  const dns1 = adguard('dns1', 'DNS1', { ids: ['facebook'], schedule: { time_zone: 'Local' } }, 'x-');
  dns1.catalogue.blocked_services.push({ id: 'reddit', name: 'Reddit', icon_svg: 'PHN2ZyByZWRkaXQ+', group_id: 'social_network' });
  await withSetup([dns1], { originId: 'dns1', sync: false }, async (app) => {
    const res = await app.inject({ method: 'GET', url: '/api/settings/blocked-services' });
    assert.equal(res.statusCode, 200);
    const body = res.json() as { services: Array<Record<string, unknown>>; ids: string[]; schedule: unknown };
    assert.equal(body.services.length, 5);
    const reddit = body.services.find((s) => s.id === 'reddit');
    assert.deepEqual(
      reddit && { id: reddit.id, name: reddit.name, group: reddit.group, icon: reddit.icon },
      { id: 'reddit', name: 'Reddit', group: 'social_network', icon: 'PHN2ZyByZWRkaXQ+' },
    );
    assert.equal(body.services.find((s) => s.id === 'tiktok')?.name, 'x-TikTok');
    assert.deepEqual(body.ids, ['facebook']);
    assert.deepEqual(body.schedule, { time_zone: 'Local' });
  });
});

// ---------------------------------------------------------------- AC-2

test('AC-2: PUT with known ids and a valid schedule sends {ids, schedule} to the origin, then syncs', async () => {
  const dns1 = adguard('dns1', 'DNS1', { ids: [], schedule: { time_zone: 'UTC' } });
  const dns2 = adguard('dns2', 'DNS2', { ids: [], schedule: { time_zone: 'UTC' } });
  const schedule = {
    time_zone: 'Europe/Berlin',
    mon: { start: 9 * HOUR + 30 * 60_000, end: 17 * HOUR + 45 * 60_000 },
    sun: { start: 0, end: DAY },
  };
  await withSetup([dns1, dns2], { originId: 'dns2', sync: true }, async (app, log) => {
    const res = await app.inject({
      method: 'PUT',
      url: '/api/settings/blocked-services',
      payload: { ids: ['tiktok', 'youtube'], schedule },
    });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { results: [{ server: 'dns2', name: 'DNS2', ok: true }], synced: true, syncError: null });

    assert.deepEqual(writes(dns2), [
      { method: 'PUT', path: '/control/blocked_services/update', body: { ids: ['tiktok', 'youtube'], schedule } },
    ]);
    assert.deepEqual(writes(dns1), []);
    assert.deepEqual(log, ['sync']);
  });
});

test('AC-2: PUT without Sync writes {ids, schedule} to every server', async () => {
  const dns1 = adguard('dns1', 'DNS1', { ids: ['steam'], schedule: { time_zone: 'UTC' } });
  const dns2 = adguard('dns2', 'DNS2', { ids: ['steam'], schedule: { time_zone: 'UTC' } });
  const schedule = { time_zone: 'Local', fri: { start: 22 * HOUR, end: 23 * HOUR } };
  await withSetup([dns1, dns2], { originId: 'dns1', sync: false }, async (app, log) => {
    const res = await app.inject({ method: 'PUT', url: '/api/settings/blocked-services', payload: { ids: ['facebook'], schedule } });
    assert.equal(res.statusCode, 200);
    const expected = [{ method: 'PUT', path: '/control/blocked_services/update', body: { ids: ['facebook'], schedule } }];
    assert.deepEqual(writes(dns1), expected);
    assert.deepEqual(writes(dns2), expected);
    assert.deepEqual(log, []);
  });
});

test('AC-2: PUT with an empty selection is allowed and clears the blocked services', async () => {
  const dns1 = adguard('dns1', 'DNS1', { ids: ['steam'], schedule: { time_zone: 'UTC' } });
  await withSetup([dns1], { originId: 'dns1', sync: false }, async (app) => {
    const res = await app.inject({
      method: 'PUT',
      url: '/api/settings/blocked-services',
      payload: { ids: [], schedule: { time_zone: 'UTC' } },
    });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(writes(dns1), [
      { method: 'PUT', path: '/control/blocked_services/update', body: { ids: [], schedule: { time_zone: 'UTC' } } },
    ]);
  });
});

test('AC-2: PUT with an id that is not in the catalogue answers 400 without any write', async () => {
  const dns1 = adguard('dns1', 'DNS1', { ids: [], schedule: { time_zone: 'UTC' } });
  const dns2 = adguard('dns2', 'DNS2', { ids: [], schedule: { time_zone: 'UTC' } });
  await withSetup([dns1, dns2], { originId: 'dns1', sync: true }, async (app, log) => {
    const res = await app.inject({
      method: 'PUT',
      url: '/api/settings/blocked-services',
      payload: { ids: ['tiktok', 'no_such_service'], schedule: { time_zone: 'UTC' } },
    });
    assert.equal(res.statusCode, 400);
    const body = res.json() as { error?: unknown };
    assert.equal(typeof body.error, 'string');
    assert.notEqual(body.error, '');
    assert.deepEqual(writes(dns1), []);
    assert.deepEqual(writes(dns2), []);
    assert.deepEqual(log, []);
  });
});

const INVALID_SCHEDULES: Array<[string, unknown]> = [
  ['start equals end', { time_zone: 'UTC', mon: { start: HOUR, end: HOUR } }],
  ['start after end', { time_zone: 'UTC', tue: { start: 10 * HOUR, end: 9 * HOUR } }],
  ['negative start', { time_zone: 'UTC', wed: { start: -1, end: HOUR } }],
  ['end beyond 24 h', { time_zone: 'UTC', thu: { start: 0, end: DAY + 1 } }],
  ['non-numeric times', { time_zone: 'UTC', fri: { start: '09:00', end: '10:00' } }],
  ['missing end', { time_zone: 'UTC', sat: { start: HOUR } }],
  ['missing time zone', { sun: { start: 0, end: HOUR } }],
  ['schedule not an object', 'always'],
];

for (const [label, schedule] of INVALID_SCHEDULES) {
  test(`AC-2: PUT with an invalid schedule (${label}) answers 400 without any write`, async () => {
    const dns1 = adguard('dns1', 'DNS1', { ids: [], schedule: { time_zone: 'UTC' } });
    const dns2 = adguard('dns2', 'DNS2', { ids: [], schedule: { time_zone: 'UTC' } });
    await withSetup([dns1, dns2], { originId: 'dns1', sync: false }, async (app, log) => {
      const res = await app.inject({ method: 'PUT', url: '/api/settings/blocked-services', payload: { ids: ['tiktok'], schedule } });
      assert.equal(res.statusCode, 400);
      const body = res.json() as { error?: unknown };
      assert.equal(typeof body.error, 'string');
      assert.notEqual(body.error, '');
      assert.deepEqual(writes(dns1), []);
      assert.deepEqual(writes(dns2), []);
      assert.deepEqual(log, []);
    });
  });
}

test('AC-2: PUT with ids that are not a list of strings answers 400 without any write', async () => {
  const dns1 = adguard('dns1', 'DNS1', { ids: [], schedule: { time_zone: 'UTC' } });
  await withSetup([dns1], { originId: 'dns1', sync: false }, async (app) => {
    for (const ids of ['tiktok', [1, 2]]) {
      const res = await app.inject({ method: 'PUT', url: '/api/settings/blocked-services', payload: { ids, schedule: { time_zone: 'UTC' } } });
      assert.equal(res.statusCode, 400, `ids=${JSON.stringify(ids)}`);
    }
    assert.deepEqual(writes(dns1), []);
  });
});
