import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type TestContext, after, test } from 'node:test';
import type { AgStats } from '../src/adguard/types.ts';
import { type Alert, computeAlerts } from '../src/alerts.ts';
import { HOUR_MS, History } from '../src/db/history.ts';
import { StatsQueries } from '../src/db/queries.ts';
import type { DriftReport } from '../src/drift.ts';
import { OverviewBuilder } from '../src/overview.ts';
import type { Poller, ServerState, SyncState } from '../src/poller.ts';
import type { LogEntry } from '../src/querylog.ts';

// ------------------------------------------------------------------------------------------------------------------
// Public interface fixed by these tests (ticket #51).
//
// app/server/src/db/queries.ts
//   StatsQueries.recentProcessing(servers: string[], now?: number, windowMs = 3_600_000)
//     : Map<string, { count: number; medianMs: number }>
//     Per requested server: count and median of raw.queries.elapsed_ms for `now - windowMs <= ts/1000 < now`
//     (ts in µs). Even count -> mean of the two middle values. Servers without entries are absent or count 0.
//
// app/server/src/alerts.ts
//   computeAlerts(servers, sync, drift, now, latestRelease, recent?) – `recent` is the map above.
//   >= 20 recent entries: slow_processing iff median > 100 ms, params { ms: round(median), basis: 'median' }.
//   Otherwise: slow_processing iff avg_processing_time * 1000 > 100, params { ms: round(avg), basis: 'avg' }.
//
// app/server/src/overview.ts
//   OverviewBuilder.build passes this.stats?.recentProcessing(ids, now) to computeAlerts.
// ------------------------------------------------------------------------------------------------------------------

type Recent = Map<string, { count: number; medianMs: number }>;

const dir = mkdtempSync(join(tmpdir(), 'dns-dashboard-processing-'));
after(() => rmSync(dir, { recursive: true, force: true }));

const MIN = 60_000;
const NOW = Date.UTC(2026, 0, 15, 12, 17, 30);
const noSync: SyncState = { configured: false, reachable: false };
const noDrift: DriftReport = { checkedAt: 0, differences: 0, areas: [] };

const stats = (avgSec: number): AgStats => ({
  time_units: 'hours',
  num_dns_queries: 1000,
  num_blocked_filtering: 10,
  num_replaced_safebrowsing: 0,
  num_replaced_safesearch: 0,
  num_replaced_parental: 0,
  avg_processing_time: avgSec,
  top_queried_domains: [],
  top_clients: [],
  top_blocked_domains: [],
  top_upstreams_responses: [],
  top_upstreams_avg_time: [],
  dns_queries: [],
  blocked_filtering: [],
  replaced_safebrowsing: [],
  replaced_parental: [],
});

const server = (id: string, avgSec: number): ServerState =>
  ({
    cfg: { id, name: id.toUpperCase(), url: `http://${id}`, color: '#fff' },
    online: true,
    dnsSamples: [],
    status: { version: 'v0.107.66', running: true, protection_enabled: true },
    stats: stats(avgSec),
  }) as unknown as ServerState;

const slow = (alerts: Alert[], id: string) => alerts.filter((a) => a.code === 'slow_processing' && a.server === id);

let seq = 0;
const entry = (srv: string, tsUs: number, elapsedMs: number): LogEntry => ({
  server: srv,
  time: new Date(Math.floor(tsUs / 1000)).toISOString(),
  ts: Math.floor(tsUs / 1000),
  tsUs,
  client: '10.0.0.1',
  domain: `q${seq++}.example`,
  qtype: 'A',
  reason: 'NotFilteredNotFound',
  blocked: false,
  rcode: 'NOERROR',
  cached: false,
  upstream: '1.1.1.1:53',
  elapsedMs,
  proto: 'dns',
  rules: [],
  answers: [],
  dnssec: false,
});
/** Real history DB in its own temp sub-directory, closed after the test even when an assertion fails. */
const openHistory = (t: TestContext, name: string) => {
  const h = new History(join(dir, name), 7, 365);
  t.after(() => h.close());
  return { h, q: new StatsQueries(h) };
};

/** Entry `minAgo` minutes before NOW (negative = in the future). */
const at = (srv: string, minAgo: number, elapsedMs: number) => entry(srv, Math.round((NOW - minAgo * MIN) * 1000), elapsedMs);

// ---------------------------------------------------------------------------------------------------------------- AC-1

test('AC-1: no slow_processing alert when the recent median is <= 100 ms although the 24h average is high', () => {
  const servers = [server('dns1', 0.56), server('dns2', 0.32), server('dns3', 0.2)];
  const recent: Recent = new Map([
    ['dns1', { count: 120, medianMs: 4.2 }],
    ['dns2', { count: 20, medianMs: 100 }], // exactly the threshold and exactly the minimum count
    ['dns3', { count: 45, medianMs: 99.6 }],
  ]);
  const alerts = computeAlerts(servers, noSync, noDrift, NOW, undefined, recent);
  assert.deepEqual(slow(alerts, 'dns1'), [], 'spike in the 24h average must not raise the alert');
  assert.deepEqual(slow(alerts, 'dns2'), [], 'median of exactly 100 ms is not above the threshold');
  assert.deepEqual(slow(alerts, 'dns3'), []);
  assert.equal(alerts.filter((a) => a.code === 'slow_processing').length, 0);
});

// ---------------------------------------------------------------------------------------------------------------- AC-2

test('AC-2: slow_processing warning with the rounded median and basis "median" when the recent median is > 100 ms', () => {
  const servers = [server('dns1', 0.02), server('dns2', 0.5), server('dns3', 0.01)];
  const recent: Recent = new Map([
    ['dns1', { count: 20, medianMs: 180.6 }],
    ['dns2', { count: 300, medianMs: 250.4 }],
    ['dns3', { count: 25, medianMs: 100.5 }],
  ]);
  const alerts = computeAlerts(servers, noSync, noDrift, NOW, undefined, recent);

  const a1 = slow(alerts, 'dns1');
  assert.equal(a1.length, 1, 'fast 24h average must not hide a slow recent median');
  assert.equal(a1[0].level, 'warning');
  assert.deepEqual(a1[0].params, { ms: 181, basis: 'median' });

  const a2 = slow(alerts, 'dns2');
  assert.equal(a2.length, 1);
  assert.equal(a2[0].level, 'warning');
  assert.deepEqual(a2[0].params, { ms: 250, basis: 'median' }, 'ms is the median, not the 500 ms average');

  const a3 = slow(alerts, 'dns3');
  assert.equal(a3.length, 1);
  assert.deepEqual(a3[0].params, { ms: 101, basis: 'median' });
});

// ---------------------------------------------------------------------------------------------------------------- AC-3

test('AC-3: with fewer than 20 recent queries the 24h average decides, with basis "avg"', () => {
  const servers = [server('dns1', 0.1504), server('dns2', 0.05), server('dns3', 0.2346), server('dns4', 0.1)];
  const recent: Recent = new Map([
    ['dns1', { count: 19, medianMs: 3 }], // too few: a fast median must not suppress the alert
    ['dns2', { count: 19, medianMs: 500 }], // too few: a slow median must not raise one
    ['dns3', { count: 0, medianMs: 0 }],
    // dns4 absent from the map
  ]);
  const alerts = computeAlerts(servers, noSync, noDrift, NOW, undefined, recent);

  const a1 = slow(alerts, 'dns1');
  assert.equal(a1.length, 1);
  assert.equal(a1[0].level, 'warning');
  assert.deepEqual(a1[0].params, { ms: 150, basis: 'avg' });

  assert.deepEqual(slow(alerts, 'dns2'), []);

  const a3 = slow(alerts, 'dns3');
  assert.equal(a3.length, 1);
  assert.deepEqual(a3[0].params, { ms: 235, basis: 'avg' });

  assert.deepEqual(slow(alerts, 'dns4'), [], 'average of exactly 100 ms is not above the threshold');
});

test('AC-3: without a recent map the previous average rule applies, with basis "avg"', () => {
  const servers = [server('dns1', 0.3127), server('dns2', 0.04)];
  for (const alerts of [
    computeAlerts(servers, noSync, noDrift, NOW),
    computeAlerts(servers, noSync, noDrift, NOW, undefined, undefined),
    computeAlerts(servers, noSync, noDrift, NOW, undefined, new Map()),
  ]) {
    const a1 = slow(alerts, 'dns1');
    assert.equal(a1.length, 1);
    assert.equal(a1[0].level, 'warning');
    assert.deepEqual(a1[0].params, { ms: 313, basis: 'avg' });
    assert.deepEqual(slow(alerts, 'dns2'), []);
  }
});

// ---------------------------------------------------------------------------------------------------------------- AC-4

test('AC-4: recentProcessing returns count and median of only the entries inside [now - 60 min, now)', (t) => {
  const { h, q } = openHistory(t, 'ac4');
  const startUs = (NOW - HOUR_MS) * 1000;
  const nowUs = NOW * 1000;
  h.insertQueries([
    // dns1 inside the window: 7 (at the inclusive start), 5, 1, 9, 3, 2 (1 µs before now) -> sorted 1 2 3 5 7 9 -> 4
    entry('dns1', startUs, 7),
    at('dns1', 50, 5),
    at('dns1', 30, 1),
    at('dns1', 10, 9),
    at('dns1', 1, 3),
    entry('dns1', nowUs - 1, 2),
    // dns1 outside: restart spike two hours ago, 1 µs before the window, exactly now, in the future
    ...Array.from({ length: 10 }, (_, i) => at('dns1', 120 + i, 560 + i)),
    entry('dns1', startUs - 1, 900),
    entry('dns1', nowUs, 800),
    at('dns1', -5, 850),
    // dns2 inside: 12, 30, 11 -> median 12; outside: old and future
    at('dns2', 59, 12),
    at('dns2', 20, 30),
    at('dns2', 2, 11),
    at('dns2', 61, 400),
    at('dns2', 180, 700),
    at('dns2', -1, 650),
    // dns3 has only old entries, dns9 is not asked for
    at('dns3', 90, 300),
    at('dns9', 5, 42),
  ]);

  const r = q.recentProcessing(['dns1', 'dns2', 'dns3'], NOW);
  assert.deepEqual(r.get('dns1'), { count: 6, medianMs: 4 });
  assert.deepEqual(r.get('dns2'), { count: 3, medianMs: 12 });
  assert.ok(!r.has('dns3') || r.get('dns3')!.count === 0, 'server without recent entries is absent or has count 0');
  assert.equal(r.has('dns9'), false, 'only requested servers are reported');
});

test('AC-4: recentProcessing honours a custom window and a later now', (t) => {
  const { h, q } = openHistory(t, 'ac4-window');
  h.insertQueries([at('dns1', 50, 200), at('dns1', 8, 10), at('dns1', 4, 30), at('dns1', 2, 20), at('dns1', 70, 900)]);

  assert.deepEqual(q.recentProcessing(['dns1'], NOW, 10 * MIN).get('dns1'), { count: 3, medianMs: 20 });
  // Default window: 50, 8, 4, 2 min ago -> 10 20 30 200 -> (20 + 30) / 2
  assert.deepEqual(q.recentProcessing(['dns1'], NOW).get('dns1'), { count: 4, medianMs: 25 });
  // 30 minutes later only the entry from 50 min ago (now 80 min ago) dropped out; 70 min ago is now 100 min ago.
  assert.deepEqual(q.recentProcessing(['dns1'], NOW + 30 * MIN).get('dns1'), { count: 3, medianMs: 20 });
});

// ---------------------------------------------------------------------------------------------------------------- AC-5

test('AC-5: the overview ignores an old slow spike and uses the recent median for slow_processing', (t) => {
  const { h, q } = openHistory(t, 'ac5');
  h.insertQueries([
    // dns1: slow restart spike 90-120 min ago, fast since then
    ...Array.from({ length: 30 }, (_, i) => at('dns1', 90 + i, 560)),
    ...Array.from({ length: 25 }, (_, i) => at('dns1', 1 + i * 2, 5 + (i % 3))),
    // dns2: genuinely slow right now
    ...Array.from({ length: 21 }, (_, i) => at('dns2', 1 + i * 2, 300)),
  ]);
  h.rollup();

  const servers = [server('dns1', 0.25), server('dns2', 0.25), server('dns3', 0.25)];
  const fakePoller = {
    servers,
    sync: noSync,
    latestRelease: undefined,
    originId: () => 'dns1',
    serverIdFor: () => undefined,
  };
  const builder = new OverviewBuilder(fakePoller as unknown as Poller, q);
  const overview = builder.build(NOW);

  assert.deepEqual(slow(overview.alerts, 'dns1'), [], 'old spike and high 24h average must not raise the alert');

  const a2 = slow(overview.alerts, 'dns2');
  assert.equal(a2.length, 1);
  assert.deepEqual(a2[0].params, { ms: 300, basis: 'median' });

  // dns3 has no logged queries: fallback to AdGuard's 24h average.
  const a3 = slow(overview.alerts, 'dns3');
  assert.equal(a3.length, 1);
  assert.deepEqual(a3[0].params, { ms: 250, basis: 'avg' });
});
