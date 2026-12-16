import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { App } from '../App';

// UI contract this ticket (#27, AC-5) asks for (English strings, from app/web/src/lib/i18n.ts):
//   - SETTINGS_TABS has a tab `{ id: 'filters', label: 'Filter lists' }`, reachable at `#/settings?tab=filters`.
//   - The tab loads `GET api/settings/filters` -> { blocklists: Item[], allowlists: Item[] },
//     Item = { name, url, enabled, rulesCount, lastUpdated }.
//   - Two sections with an accessible name (e.g. <section aria-labelledby=…>): "Block lists" and "Allow lists".
//     Each section shows its lists and has its own add form: textboxes labelled "Name" and "URL" and a button "Add".
//     Adding sends `POST api/settings/filters` { name, url, whitelist } (whitelist = true in "Allow lists").
//   - Each list has an enable toggle (checkbox or switch) whose accessible name contains the list name;
//     toggling sends `PATCH api/settings/filters` { url, whitelist, data: { name, url, enabled: <new value> } }.
//   - Each list has a "Remove" button whose accessible name contains "Remove" and the list name. Clicking it only
//     shows an inline confirmation (a button whose name contains "Confirm"); confirming sends
//     `DELETE api/settings/filters` { url, whitelist }.
//   - After every successful write the tab reloads the list (a new GET) and shows the fresh state.

class FakeEventSource {
  onerror: ((e: Event) => void) | null = null;
  constructor(public url: string) {}
  addEventListener() {}
  removeEventListener() {}
  close() {}
}

interface Item {
  name: string;
  url: string;
  enabled: boolean;
  rulesCount: number;
  lastUpdated: string | null;
}

interface Call {
  method: string;
  url: string;
  body: unknown;
}

function reply(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: String(status),
    headers: new Headers({ 'Content-Type': 'application/json' }),
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

/** Fake dashboard backend for /api/settings/filters with in-memory state; everything else stays pending. */
function fakeBackend() {
  const state: { blocklists: Item[]; allowlists: Item[] } = {
    blocklists: [
      { name: 'Ads list', url: 'https://lists.example.com/ads.txt', enabled: true, rulesCount: 1200, lastUpdated: '2026-12-01T08:00:00Z' },
    ],
    allowlists: [
      { name: 'Allow list', url: '/opt/adguard/lists/allow.txt', enabled: false, rulesCount: 3, lastUpdated: null },
    ],
  };
  const calls: Call[] = [];
  const ok = { results: [{ server: 'dns1', name: 'DNS1', ok: true }], synced: true, syncError: null };
  const listOf = (whitelist: boolean) => (whitelist ? state.allowlists : state.blocklists);

  const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
    // Ticket #46: the app asks GET api/auth/session first; "no auth configured" lets the dashboard render (#56: with `methods`).
    if (/(^|\/)api\/auth\/session(\?|$)/.test(url)) return reply(200, { authRequired: false, authenticated: false, username: null, methods: { password: false, oidc: null } });
    if (!/(^|\/)api\/settings\/filters(\?|$)/.test(url)) return new Promise<Response>(() => undefined);
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, body });

    if (method === 'GET') return reply(200, structuredClone(state));
    if (method === 'POST') {
      listOf(body.whitelist).push({ name: body.name, url: body.url, enabled: true, rulesCount: 0, lastUpdated: null });
      return reply(200, ok);
    }
    if (method === 'PATCH') {
      const item = listOf(body.whitelist).find((i) => i.url === body.url);
      if (item) Object.assign(item, body.data);
      return reply(200, ok);
    }
    if (method === 'DELETE') {
      const list = listOf(body.whitelist);
      const idx = list.findIndex((i) => i.url === body.url);
      if (idx >= 0) list.splice(idx, 1);
      return reply(200, ok);
    }
    return reply(405, { error: 'unexpected method' });
  });

  return {
    fetchMock,
    calls,
    gets: () => calls.filter((c) => c.method === 'GET').length,
    writes: () => calls.filter((c) => c.method !== 'GET'),
  };
}

let backend: ReturnType<typeof fakeBackend>;

beforeEach(() => {
  vi.stubGlobal('EventSource', FakeEventSource);
  backend = fakeBackend();
  vi.stubGlobal('fetch', backend.fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.location.hash = '';
});

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

async function openTab() {
  window.location.hash = '#/settings?tab=filters';
  render(<App />);
  await screen.findByRole('navigation'); // dashboard rendered once the session check answered
  const main = within(screen.getByRole('main'));
  const tab = main.getByRole('tab', { name: 'Filter lists' });
  expect(tab.getAttribute('aria-selected')).toBe('true');
  await screen.findByText('Ads list');
  return {
    block: within(screen.getByRole('region', { name: 'Block lists' })),
    allow: within(screen.getByRole('region', { name: 'Allow lists' })),
  };
}

function toggleFor(scope: ReturnType<typeof within>, name: string) {
  const re = new RegExp(escape(name));
  return scope.queryByRole('switch', { name: re }) ?? scope.getByRole('checkbox', { name: re });
}

/** Native checkbox: `checked`; ARIA switch/checkbox: `aria-checked`. */
function isOn(el: HTMLElement) {
  return el instanceof HTMLInputElement ? el.checked : el.getAttribute('aria-checked') === 'true';
}

test('AC-5: the "Filter lists" tab shows block lists and allow lists from GET api/settings/filters', async () => {
  const { block, allow } = await openTab();

  expect(backend.calls[0]).toMatchObject({ method: 'GET' });
  expect(block.getByText('Ads list')).toBeTruthy();
  expect(block.queryByText('Allow list')).toBeNull();
  expect(allow.getByText('Allow list')).toBeTruthy();
  expect(allow.queryByText('Ads list')).toBeNull();
  expect(isOn(toggleFor(block, 'Ads list'))).toBe(true);
  expect(isOn(toggleFor(allow, 'Allow list'))).toBe(false);
});

test('AC-5: adding an allow list sends POST { name, url, whitelist: true } and reloads the list', async () => {
  const { allow } = await openTab();
  const getsBefore = backend.gets();

  fireEvent.change(allow.getByRole('textbox', { name: /^name$/i }), { target: { value: 'Local extra' } });
  fireEvent.change(allow.getByRole('textbox', { name: /^url$/i }), { target: { value: 'https://allow.example.org/extra.txt' } });
  fireEvent.click(allow.getByRole('button', { name: /^add/i }));

  await waitFor(() => expect(backend.writes()).toHaveLength(1));
  expect(backend.writes()[0]).toMatchObject({
    method: 'POST',
    body: { name: 'Local extra', url: 'https://allow.example.org/extra.txt', whitelist: true },
  });
  await waitFor(() => expect(backend.gets()).toBeGreaterThan(getsBefore));
  const allowAfter = within(screen.getByRole('region', { name: 'Allow lists' }));
  expect(await allowAfter.findByText('Local extra')).toBeTruthy();
});

test('AC-5: adding a block list sends POST with whitelist: false', async () => {
  const { block } = await openTab();

  fireEvent.change(block.getByRole('textbox', { name: /^name$/i }), { target: { value: 'Trackers' } });
  fireEvent.change(block.getByRole('textbox', { name: /^url$/i }), { target: { value: '/opt/adguard/lists/trackers.txt' } });
  fireEvent.click(block.getByRole('button', { name: /^add/i }));

  await waitFor(() => expect(backend.writes()).toHaveLength(1));
  expect(backend.writes()[0]).toMatchObject({
    method: 'POST',
    body: { name: 'Trackers', url: '/opt/adguard/lists/trackers.txt', whitelist: false },
  });
  const blockAfter = within(screen.getByRole('region', { name: 'Block lists' }));
  expect(await blockAfter.findByText('Trackers')).toBeTruthy();
});

test('AC-5: toggling a list sends PATCH with the original url and full new data, then reloads', async () => {
  const { block } = await openTab();
  const getsBefore = backend.gets();

  fireEvent.click(toggleFor(block, 'Ads list'));

  await waitFor(() => expect(backend.writes()).toHaveLength(1));
  expect(backend.writes()[0]).toMatchObject({
    method: 'PATCH',
    body: {
      url: 'https://lists.example.com/ads.txt',
      whitelist: false,
      data: { name: 'Ads list', url: 'https://lists.example.com/ads.txt', enabled: false },
    },
  });
  await waitFor(() => expect(backend.gets()).toBeGreaterThan(getsBefore));
});

test('AC-5: toggling a disabled allow list enables it via PATCH with whitelist: true', async () => {
  const { allow } = await openTab();

  fireEvent.click(toggleFor(allow, 'Allow list'));

  await waitFor(() => expect(backend.writes()).toHaveLength(1));
  expect(backend.writes()[0]).toMatchObject({
    method: 'PATCH',
    body: {
      url: '/opt/adguard/lists/allow.txt',
      whitelist: true,
      data: { name: 'Allow list', url: '/opt/adguard/lists/allow.txt', enabled: true },
    },
  });
});

test('AC-5: removing a list needs an inline confirmation, then sends DELETE { url, whitelist } and reloads', async () => {
  const { block } = await openTab();
  const getsBefore = backend.gets();

  fireEvent.click(block.getByRole('button', { name: /remove.*Ads list|Ads list.*remove/i }));
  // Nothing is sent before the user confirms.
  await new Promise((r) => setTimeout(r, 20));
  expect(backend.writes()).toHaveLength(0);

  fireEvent.click(block.getByRole('button', { name: /confirm/i }));

  await waitFor(() => expect(backend.writes()).toHaveLength(1));
  expect(backend.writes()[0]).toMatchObject({
    method: 'DELETE',
    body: { url: 'https://lists.example.com/ads.txt', whitelist: false },
  });
  await waitFor(() => expect(backend.gets()).toBeGreaterThan(getsBefore));
  await waitFor(() => expect(screen.queryByText('Ads list')).toBeNull());
});
