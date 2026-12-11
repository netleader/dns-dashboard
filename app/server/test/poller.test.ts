import assert from 'node:assert/strict';
import { type IncomingMessage, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import type { AppConfig } from '../src/config.ts';
import { Poller } from '../src/poller.ts';

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      data += chunk;
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, body: unknown, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
}

const emptyStats = {
  time_units: 'hours',
  num_dns_queries: 0,
  num_blocked_filtering: 0,
  num_replaced_safebrowsing: 0,
  num_replaced_safesearch: 0,
  num_replaced_parental: 0,
  avg_processing_time: 0,
  top_queried_domains: [],
  top_clients: [],
  top_blocked_domains: [],
  dns_queries: [],
  blocked_filtering: [],
  replaced_safebrowsing: [],
  replaced_parental: [],
};

test('Poller clears stale version info and re-checks version.json when running version changes', async () => {
  let runningVersion = 'v1.0.0';
  let advertisedVersion = 'v1.0.0';
  const versionCalls: Array<{ recheck_now?: boolean }> = [];

  const srv = createServer(async (req, res) => {
    if (req.url === '/control/status') {
      return sendJson(res, {
        dns_addresses: ['127.0.0.1'],
        dns_port: 53,
        http_port: 80,
        protection_enabled: true,
        running: true,
        version: runningVersion,
      });
    }
    if (req.url?.startsWith('/control/stats')) {
      return sendJson(res, emptyStats);
    }
    if (req.url === '/control/version.json') {
      const body = JSON.parse(await readBody(req)) as { recheck_now?: boolean };
      versionCalls.push(body);
      return sendJson(res, { disabled: false, new_version: advertisedVersion, can_autoupdate: true });
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address() as AddressInfo;

  const config: AppConfig = {
    port: 0,
    logLevel: 'warn',
    dataDir: '/tmp',
    pollInterval: 30,
    querylogPollInterval: 30,
    historyRawDays: 7,
    historyHourlyDays: 90,
    dnsProbeDomain: 'example.com',
    dnsProbeInterval: 60,
    origin: 'auto',
    // #47: AppConfig.updateCheckUrl (release channel); never requested by this test.
    updateCheckUrl: 'http://127.0.0.1:9/release/version.json',
    servers: [{ id: 'dns1', name: 'DNS1', url: `http://127.0.0.1:${port}`, color: '#fff' }],
  };

  const poller = new Poller(config);
  try {
    // Initial poll on v1.0.0 with previously cached version info.
    await poller.pollFast();
    poller.servers[0].version = { disabled: false, new_version: 'v1.0.0' };
    assert.equal(versionCalls.length, 0);

    // Same version on subsequent poll: does not re-query version.json.
    await poller.pollFast();
    assert.equal(versionCalls.length, 0);
    assert.equal(poller.servers[0].version?.new_version, 'v1.0.0');

    // Upgrade server to v1.0.1: stale version is cleared and recheck_now=true is sent.
    runningVersion = 'v1.0.1';
    advertisedVersion = 'v1.0.1';
    const rechecked = new Promise<void>((resolve) => {
      let updates = 0;
      poller.on('update', () => {
        updates += 1;
        if (updates === 2) resolve();
      });
    });

    await poller.pollFast();
    await rechecked;

    assert.deepEqual(versionCalls, [{ recheck_now: true }]);
    assert.equal(poller.servers[0].status?.version, 'v1.0.1');
    assert.equal(poller.servers[0].version?.new_version, 'v1.0.1');
  } finally {
    poller.stop();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});
