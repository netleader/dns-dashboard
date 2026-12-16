import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { App } from '../App';
import { SETTINGS_TABS } from '../pages/Settings';

// UI contract this ticket (#31, AC-5) asks for (English strings, from app/web/src/lib/i18n.ts):
//   - SETTINGS_TABS has a tab `{ id: 'clients', label: 'Clients' }`, reachable at `#/settings?tab=clients`
//     (component e.g. `ClientsTab` in app/web/src/pages/settings/Clients.tsx).
//   - The tab loads `GET api/settings/clients` -> { clients: Client[], autoClients: [{ ip, name, source }], supportedTags }.
//     Client keeps AdGuard's v0.107 field names (name, ids, tags, use_global_settings, …, ignore_statistics).
//   - Two sections with an accessible name (e.g. <section aria-labelledby=…>): "Persistent clients" and "Runtime clients".
//   - Each runtime client has a button whose accessible name contains "Add" and its IP (e.g. "Add 192.0.2.50").
//     It opens the client form with the ids pre-filled with that IP.
//   - Each persistent client has an "Edit" button and a "Delete" button whose accessible names contain the client name.
//   - The client form has a textbox labelled "Name", a textbox (textarea) labelled "IDs…" holding one id per line,
//     one checkbox per supported tag labelled with the tag (e.g. "device_laptop"), and a "Save" button.
//   - Saving a new client sends `POST api/settings/clients` with the client data as JSON body;
//     saving an edited client sends `PUT api/settings/clients/<encodeURIComponent(original name)>` with the full client
//     data (all loaded fields kept, data.name = new name for a rename).
//   - "Delete" only shows an inline confirmation (a button whose name contains "Confirm"); confirming sends
//     `DELETE api/settings/clients/<encodeURIComponent(name)>`.
//   - After every successful write the tab reloads the list (a new GET) and shows the fresh state.
//   - The form may load `GET api/settings/blocked-services` (#30 catalogue) for the per-client services; it is served.

class FakeEventSource {
  onerror: ((e: Event) => void) | null = null;
  constructor(public url: string) {}
  addEventListener() {}
  removeEventListener() {}
  close() {}
}

type Client = Record<string, unknown> & { name: string; ids: string[]; tags: string[] };

// Ticket #46: the app asks GET api/auth/session first; "no auth configured" lets the dashboard render (#56: with `methods`).
const NO_AUTH = { authRequired: false, authenticated: false, username: null, methods: { password: false, oidc: null } };
const isSession = (url: string) => /(^|\/)api\/auth\/session(\?|$)/.test(url);

const SAFE_SEARCH = { enabled: true, bing: true, duckduckgo: true, ecosia: true, google: true, pixabay: false, yandex: true, youtube: false };

function officePc(): Client {
  return {
    name: 'Office PC',
    ids: ['192.0.2.10', '00:1a:2b:3c:4d:5e'],
    tags: ['device_pc'],
    use_global_settings: false,
    filtering_enabled: true,
    parental_enabled: true,
    safebrowsing_enabled: false,
    safe_search: { ...SAFE_SEARCH },
    use_global_blocked_services: false,
    blocked_services: ['tiktok'],
    blocked_services_schedule: { time_zone: 'Europe/Berlin', mon: { start: 0, end: 25_200_000 } },
    upstreams: ['https://dns.example.com/dns-query'],
    upstreams_cache_enabled: true,
    upstreams_cache_size: 4096,
    ignore_querylog: true,
    ignore_statistics: false,
  };
}

const CATALOGUE = {
  services: [
    { id: 'tiktok', name: 'TikTok', group: 'social_network', icon: 'PHN2Zz48L3N2Zz4=' },
    { id: 'youtube', name: 'YouTube', group: 'video', icon: 'PHN2Zz48L3N2Zz4=' },
  ],
  groups: ['social_network', 'video'],
  ids: [],
  schedule: { time_zone: 'UTC' },
};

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

const CLIENTS_URL = /(^|\/)api\/settings\/clients(?:\/([^?]*))?(\?|$)/;

/** Fake dashboard backend for /api/settings/clients with in-memory state; everything else stays pending. */
function fakeBackend() {
  const state = {
    clients: [officePc()],
    autoClients: [
      { ip: '192.0.2.50', name: 'laptop.example.com', source: 'rDNS' },
      { ip: '192.0.2.60', name: '', source: 'ARP' },
    ],
    supportedTags: ['device_pc', 'device_laptop', 'device_phone', 'user_child'],
  };
  const calls: Call[] = [];
  const ok = { results: [{ server: 'dns1', name: 'DNS1', ok: true }], synced: true, syncError: null };

  const fetchMock = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
    const method = (init?.method ?? 'GET').toUpperCase();
    if (isSession(url)) return reply(200, NO_AUTH);
    if (/(^|\/)api\/settings\/blocked-services(\?|$)/.test(url) && method === 'GET') return reply(200, CATALOGUE);
    const m = CLIENTS_URL.exec(url);
    if (!m) return new Promise<Response>(() => undefined);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, body });
    const name = m[2] ? decodeURIComponent(m[2]) : undefined;

    if (method === 'GET' && !name) return reply(200, structuredClone(state));
    if (method === 'POST' && !name) {
      state.clients.push(body);
      return reply(200, ok);
    }
    if (method === 'PUT' && name) {
      const idx = state.clients.findIndex((c) => c.name === name);
      if (idx < 0) return reply(400, { error: 'client not found' });
      state.clients[idx] = body;
      return reply(200, ok);
    }
    if (method === 'DELETE' && name) {
      const idx = state.clients.findIndex((c) => c.name === name);
      if (idx < 0) return reply(400, { error: 'client not found' });
      state.clients.splice(idx, 1);
      return reply(200, ok);
    }
    return reply(405, { error: 'unexpected request' });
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

async function openTab() {
  window.location.hash = '#/settings?tab=clients';
  render(<App />);
  await screen.findByRole('navigation'); // dashboard rendered once the session check answered
  const main = within(screen.getByRole('main'));
  const tab = main.getByRole('tab', { name: 'Clients' });
  expect(tab.getAttribute('aria-selected')).toBe('true');
  const persistent = within(await screen.findByRole('region', { name: 'Persistent clients' }));
  await persistent.findByText('Office PC');
  return { persistent, runtime: within(screen.getByRole('region', { name: 'Runtime clients' })) };
}

const nameField = () => screen.getByRole('textbox', { name: /^name$/i }) as HTMLInputElement;
const idsField = () => screen.getByRole('textbox', { name: /^ids/i }) as HTMLTextAreaElement;
const tagBox = (tag: string) => screen.getByRole('checkbox', { name: new RegExp(`^${tag}$`) }) as HTMLInputElement;
const idLines = (v: string) => v.split('\n').map((s) => s.trim()).filter(Boolean);

async function save() {
  fireEvent.click(screen.getByRole('button', { name: /^save/i }));
  await waitFor(() => expect(backend.writes()).toHaveLength(1));
  return backend.writes()[0];
}

test('AC-5: the settings tab registry has a "Clients" tab that lists persistent and runtime clients', async () => {
  expect(SETTINGS_TABS.map((t) => t.id)).toContain('clients');
  expect(SETTINGS_TABS.find((t) => t.id === 'clients')?.label).toBe('Clients');

  const { persistent, runtime } = await openTab();
  expect(backend.calls[0]).toMatchObject({ method: 'GET' });
  expect(persistent.getByText('Office PC')).toBeTruthy();
  expect(runtime.getByText(/192\.0\.2\.50/)).toBeTruthy();
  expect(runtime.getByText(/192\.0\.2\.60/)).toBeTruthy();
  expect(runtime.queryByText('Office PC')).toBeNull();
});

test('AC-5: creating a client from a runtime client pre-fills its id, saving sends POST with the form data and reloads', async () => {
  const { runtime } = await openTab();
  const getsBefore = backend.gets();

  fireEvent.click(runtime.getByRole('button', { name: /add.*192\.0\.2\.50|192\.0\.2\.50.*add/i }));

  // The form opens with the runtime client's IP as the only id.
  await waitFor(() => expect(idLines(idsField().value)).toEqual(['192.0.2.50']));

  fireEvent.change(nameField(), { target: { value: 'Kids Laptop' } });
  fireEvent.change(idsField(), { target: { value: '192.0.2.50\nkids-laptop' } });
  fireEvent.click(tagBox('device_laptop'));

  const sent = await save();
  expect(sent.method).toBe('POST');
  expect(sent.url).toMatch(/(^|\/)api\/settings\/clients$/);
  const body = sent.body as Client;
  expect(body.name).toBe('Kids Laptop');
  expect(body.ids).toEqual(['192.0.2.50', 'kids-laptop']);
  expect([...body.tags].sort()).toEqual(['device_laptop']);

  await waitFor(() => expect(backend.gets()).toBeGreaterThan(getsBefore));
  const persistentAfter = within(screen.getByRole('region', { name: 'Persistent clients' }));
  expect(await persistentAfter.findByText('Kids Laptop')).toBeTruthy();
});

test('AC-5: editing a client pre-fills the form, saving sends PUT to its old name with the full data and reloads', async () => {
  const { persistent } = await openTab();
  const getsBefore = backend.gets();

  fireEvent.click(persistent.getByRole('button', { name: /edit.*Office PC|Office PC.*edit/i }));

  await waitFor(() => expect(nameField().value).toBe('Office PC'));
  expect(idLines(idsField().value)).toEqual(['192.0.2.10', '00:1a:2b:3c:4d:5e']);
  expect(tagBox('device_pc').checked).toBe(true);
  expect(tagBox('device_laptop').checked).toBe(false);

  fireEvent.change(nameField(), { target: { value: 'Office PC 2' } });
  fireEvent.click(tagBox('device_laptop'));

  const sent = await save();
  expect(sent.method).toBe('PUT');
  expect(sent.url).toMatch(/(^|\/)api\/settings\/clients\/Office%20PC$/);
  const body = sent.body as Client;
  // Full client data: every loaded field is kept, only the edited ones change.
  const { tags: _tags, ...rest } = officePc();
  expect(body).toMatchObject({ ...rest, name: 'Office PC 2' });
  expect([...body.tags].sort()).toEqual(['device_laptop', 'device_pc']);

  await waitFor(() => expect(backend.gets()).toBeGreaterThan(getsBefore));
  const persistentAfter = within(screen.getByRole('region', { name: 'Persistent clients' }));
  expect(await persistentAfter.findByText('Office PC 2')).toBeTruthy();
});

test('AC-5: deleting a client needs an inline confirmation, then sends DELETE and reloads', async () => {
  const { persistent } = await openTab();
  const getsBefore = backend.gets();

  fireEvent.click(persistent.getByRole('button', { name: /delete.*Office PC|Office PC.*delete/i }));
  // Nothing is sent before the user confirms.
  await new Promise((r) => setTimeout(r, 20));
  expect(backend.writes()).toHaveLength(0);

  fireEvent.click(persistent.getByRole('button', { name: /confirm/i }));

  await waitFor(() => expect(backend.writes()).toHaveLength(1));
  expect(backend.writes()[0].method).toBe('DELETE');
  expect(backend.writes()[0].url).toMatch(/(^|\/)api\/settings\/clients\/Office%20PC$/);
  await waitFor(() => expect(backend.gets()).toBeGreaterThan(getsBefore));
  await waitFor(() => expect(screen.queryByText('Office PC')).toBeNull());
});
