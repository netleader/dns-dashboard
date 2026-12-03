import assert from 'node:assert/strict';
import { type IncomingMessage, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { AdGuardClient } from '../src/adguard/client.ts';
import { HttpError } from '../src/http.ts';

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

async function withServer(handler: Handler, run: (client: AdGuardClient, paths: string[]) => Promise<void>) {
  const paths: string[] = [];
  const srv = createServer((req, res) => {
    paths.push(req.url ?? '/');
    handler(req, res);
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address() as AddressInfo;
  const client = new AdGuardClient({
    id: 'dns1',
    name: 'DNS1',
    url: `http://127.0.0.1:${port}`,
    color: '#fff',
  });
  try {
    await run(client, paths);
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
}

function sendJson(res: ServerResponse, body: unknown, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
}

test('blockedServices recovers from transient 404 on AdGuard Home 1.0.0 (no /list endpoint)', async () => {
  let starting = true;
  await withServer(
    (req, res) => {
      if (req.url === '/control/blocked_services/get' && !starting) {
        return sendJson(res, { ids: ['tiktok', 'youtube'], schedule: { time_zone: 'Local' } });
      }
      res.writeHead(404).end('404 page not found\n');
    },
    async (client, paths) => {
      await assert.rejects(() => client.blockedServices(), (err: unknown) => err instanceof HttpError && err.status === 404);
      starting = false;
      const result = await client.blockedServices();
      assert.deepEqual(result.ids, ['tiktok', 'youtube']);
      assert.deepEqual(paths, [
        '/control/blocked_services/get',
        '/control/blocked_services/list',
        '/control/blocked_services/get',
      ]);
    },
  );
});

test('blockedServices falls back to /list on older servers and switches back after upgrade to 1.0.0', async () => {
  let modern = false;
  await withServer(
    (req, res) => {
      if (!modern && req.url === '/control/blocked_services/list') {
        return sendJson(res, ['tiktok']);
      }
      if (modern && req.url === '/control/blocked_services/get') {
        return sendJson(res, { ids: ['tiktok', 'facebook'], schedule: { time_zone: 'Local' } });
      }
      res.writeHead(404).end('not found');
    },
    async (client, paths) => {
      assert.deepEqual((await client.blockedServices()).ids, ['tiktok']);
      // Second call uses latched /list directly without probing /get.
      assert.deepEqual((await client.blockedServices()).ids, ['tiktok']);

      // Simulate server upgrade to AdGuard Home 1.0.0 (/list removed, /get available).
      modern = true;
      assert.deepEqual((await client.blockedServices()).ids, ['tiktok', 'facebook']);
      // Subsequent calls use /get directly again.
      assert.deepEqual((await client.blockedServices()).ids, ['tiktok', 'facebook']);

      assert.deepEqual(paths, [
        '/control/blocked_services/get',
        '/control/blocked_services/list',
        '/control/blocked_services/list',
        '/control/blocked_services/list',
        '/control/blocked_services/get',
        '/control/blocked_services/get',
      ]);
    },
  );
});

test('blockedServices normalizes null ids and null response body to empty ids array', async () => {
  let body: unknown = { ids: null, schedule: { time_zone: 'Local' } };
  await withServer(
    (req, res) => {
      if (req.url === '/control/blocked_services/get') return sendJson(res, body);
      res.writeHead(404).end('not found');
    },
    async (client) => {
      assert.deepEqual(await client.blockedServices(), { ids: [], schedule: { time_zone: 'Local' } });
      body = null;
      assert.deepEqual(await client.blockedServices(), { ids: [], schedule: undefined });
    },
  );
});

test('blockedServices does not fall back to /list on non-404/405 errors', async () => {
  await withServer(
    (_req, res) => {
      res.writeHead(500).end('internal error');
    },
    async (client, paths) => {
      await assert.rejects(() => client.blockedServices(), (err: unknown) => err instanceof HttpError && err.status === 500);
      assert.deepEqual(paths, ['/control/blocked_services/get']);
    },
  );
});
