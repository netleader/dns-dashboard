import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { App } from '../App';

// Ticket #32, AC-5: "DNS" settings tab.
//
// UI contract these tests assume (English locale, jsdom default):
// - SETTINGS_TABS (src/pages/Settings.tsx) has a tab with id `dns` and label "DNS" (via i18n.ts), so
//   `#/settings?tab=dns` opens it.
// - The tab loads `GET api/settings/dns` (relative or absolute URL both fine) and shows grouped sections, each
//   with a heading (any level) whose text matches: /upstream/i, /cache/i, /rate limit/i, /blocking mode/i,
//   /other/i.
// - Upstream servers are edited in one textbox (textarea, one upstream per line) whose accessible name matches
//   /upstream/i but not /bootstrap|fallback|private|ptr|timeout|mode/i.
// - A button named /^test/i sends `POST …/api/settings/dns/test-upstreams` with JSON `upstream_dns` = the lines;
//   the answer is AdGuard's map { "<upstream>": "OK" | "<error>" }. Results are shown per line: one
//   listitem per upstream containing the upstream and its result ("OK" or the error text).
// - A button named /^save/i sends `PUT …/api/settings/dns` with JSON containing `upstream_dns` = the lines.

class FakeEventSource {
  onerror: ((e: Event) => void) | null = null;
  constructor(public url: string) {}
  addEventListener() {}
  removeEventListener() {}
  close() {}
}

const CURRENT = {
  upstream_dns: ['https://dns.example.com/dns-query'],
  upstream_mode: 'load_balance',
  upstream_timeout: 10,
  bootstrap_dns: ['192.0.2.10'],
  fallback_dns: [],
  local_ptr_upstreams: [],
  use_private_ptr_resolvers: true,
  resolve_clients: true,
  cache_size: 4194304,
  cache_ttl_min: 0,
  cache_ttl_max: 0,
  cache_optimistic: false,
  ratelimit: 20,
  ratelimit_subnet_len_ipv4: 24,
  ratelimit_subnet_len_ipv6: 56,
  ratelimit_whitelist: [],
  blocking_mode: 'default',
  blocking_ipv4: '',
  blocking_ipv6: '',
  blocked_response_ttl: 10,
  edns_cs_enabled: false,
  edns_cs_use_custom: false,
  edns_cs_custom_ip: '',
  dnssec_enabled: false,
  disable_ipv6: false,
};

const NEW_LINES = ['https://dns.example.com/dns-query', 'tls://192.0.2.53'];

interface Call {
  url: string;
  method: string;
  body: unknown;
}

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
}

function installFetch(testResult: Record<string, string>) {
  const calls: Call[] = [];
  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ url, method, body });
    const path = url.replace(/^https?:\/\/[^/]+/, '').replace(/^\.?\//, '').split('?')[0];
    // Ticket #46: the app asks GET api/auth/session first; "no auth configured" lets the dashboard render (#56: with `methods`).
    if (path === 'api/auth/session') return Promise.resolve(json({ authRequired: false, authenticated: false, username: null, methods: { password: false, oidc: null } }));
    if (path === 'api/settings/dns' && method === 'GET') return Promise.resolve(json(CURRENT));
    if (path === 'api/settings/dns/test-upstreams' && method === 'POST') return Promise.resolve(json(testResult));
    if (path === 'api/settings/dns' && method === 'PUT') {
      return Promise.resolve(json({ results: [{ server: 'dns1', name: 'DNS1', ok: true }], synced: true, syncError: null }));
    }
    // Everything else (overview, events fallback, …) stays pending.
    return new Promise<Response>(() => undefined);
  });
  vi.stubGlobal('fetch', fetchMock);
  return calls;
}

const isCall = (c: Call, method: string, path: string) =>
  c.method === method && c.url.replace(/^https?:\/\/[^/]+/, '').replace(/^\.?\//, '').split('?')[0] === path;

beforeEach(() => {
  vi.stubGlobal('EventSource', FakeEventSource);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.location.hash = '';
});

async function openDnsTab() {
  window.location.hash = '#/settings?tab=dns';
  render(<App />);
  await screen.findByRole('navigation'); // dashboard rendered once the session check answered
  const main = within(screen.getByRole('main'));
  const tab = main.getByRole('tab', { name: 'DNS' });
  expect(tab.getAttribute('aria-selected')).toBe('true');
  const panel = within(main.getByRole('tabpanel'));
  const box = await waitFor(() => {
    const boxes = panel
      .getAllByRole('textbox', { name: /upstream/i })
      .filter((el) => !/bootstrap|fallback|private|ptr|timeout|mode/i.test(el.getAttribute('aria-label') ?? labelText(el)));
    expect(boxes).toHaveLength(1);
    return boxes[0] as HTMLTextAreaElement;
  });
  return { panel, box };
}

function labelText(el: HTMLElement) {
  const id = el.getAttribute('id');
  const byFor = id ? document.querySelector(`label[for="${id}"]`)?.textContent : null;
  return byFor ?? el.closest('label')?.textContent ?? '';
}

test('AC-5: the DNS tab shows grouped sections: upstreams, cache, rate limit, blocking mode, other', async () => {
  installFetch({});
  const { panel, box } = await openDnsTab();
  expect(box.value.split('\n').filter(Boolean)).toEqual(CURRENT.upstream_dns);

  const headings = panel.getAllByRole('heading').map((h) => h.textContent ?? '');
  for (const re of [/upstream/i, /cache/i, /rate limit/i, /blocking mode/i, /other/i]) {
    expect(headings.some((h) => re.test(h)), `section heading ${re}`).toBe(true);
  }
  // UI strings come from i18n, never raw keys.
  for (const h of headings) expect(h).not.toMatch(/settings\.|dns\./);
});

test('AC-5: editing upstreams and clicking "Test" shows the result per upstream line', async () => {
  const error = "couldn't communicate with upstream: i/o timeout";
  const calls = installFetch({ [NEW_LINES[0]]: 'OK', [NEW_LINES[1]]: error });
  const { panel, box } = await openDnsTab();

  fireEvent.change(box, { target: { value: NEW_LINES.join('\n') } });
  fireEvent.click(panel.getByRole('button', { name: /^test/i }));

  await waitFor(() => expect(panel.getByText(error, { exact: false })).toBeTruthy());

  const testCalls = calls.filter((c) => isCall(c, 'POST', 'api/settings/dns/test-upstreams'));
  expect(testCalls).toHaveLength(1);
  expect((testCalls[0].body as { upstream_dns?: unknown }).upstream_dns).toEqual(NEW_LINES);

  const items = panel.getAllByRole('listitem').map((li) => li.textContent ?? '');
  const failing = items.filter((t) => t.includes(NEW_LINES[1]));
  const passing = items.filter((t) => t.includes(NEW_LINES[0]) && !t.includes(NEW_LINES[1]));
  expect(failing).toHaveLength(1);
  expect(failing[0]).toContain(error);
  expect(passing).toHaveLength(1);
  expect(passing[0]).toMatch(/OK/);
  expect(passing[0]).not.toContain(error);

  // Testing never saves.
  expect(calls.some((c) => isCall(c, 'PUT', 'api/settings/dns'))).toBe(false);
});

test('AC-5: after a passing test, saving sends the PUT with the edited upstream lines', async () => {
  const calls = installFetch({ [NEW_LINES[0]]: 'OK', [NEW_LINES[1]]: 'OK' });
  const { panel, box } = await openDnsTab();

  fireEvent.change(box, { target: { value: NEW_LINES.join('\n') } });
  fireEvent.click(panel.getByRole('button', { name: /^test/i }));
  await waitFor(() => {
    const items = panel.getAllByRole('listitem').map((li) => li.textContent ?? '');
    expect(items.filter((t) => t.includes(NEW_LINES[1]) && /OK/.test(t))).toHaveLength(1);
  });

  fireEvent.click(panel.getByRole('button', { name: /^save/i }));
  await waitFor(() => expect(calls.some((c) => isCall(c, 'PUT', 'api/settings/dns'))).toBe(true));

  const puts = calls.filter((c) => isCall(c, 'PUT', 'api/settings/dns'));
  expect(puts).toHaveLength(1);
  expect((puts[0].body as { upstream_dns?: unknown }).upstream_dns).toEqual(NEW_LINES);
});
