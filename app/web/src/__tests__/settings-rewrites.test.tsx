import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { App } from '../App';

// UI contract for the "DNS rewrites" settings tab (ticket #29, AC-5):
// - SETTINGS_TABS has an entry with id `rewrites`, label "DNS rewrites" (en), reachable via #/settings?tab=rewrites.
// - The tab panel shows a <table>; every rewrite is one row showing its domain and answer as text.
// - Add form (outside the table): textboxes named "Domain" and "Answer", button "Add" -> POST api/settings/rewrites {domain, answer}.
// - Each row: button "Edit" turns that row into inline textboxes "Domain"/"Answer" (prefilled) plus button "Save"
//   -> PUT api/settings/rewrites {target: {domain, answer}, update: {domain, answer}}.
// - Each row: button "Delete" first shows an inline confirmation in the same row (button named /confirm/i and
//   "Cancel"); only confirming sends DELETE api/settings/rewrites {domain, answer} (JSON body).
// - After every successful write the list is reloaded with GET api/settings/rewrites.

class FakeEventSource {
  onerror: ((e: Event) => void) | null = null;
  constructor(public url: string) {}
  addEventListener() {}
  removeEventListener() {}
  close() {}
}

interface Rewrite {
  domain: string;
  answer: string;
}

interface Req {
  method: string;
  body: unknown;
}

/** In-memory fake of the dashboard backend for /api/settings/rewrites; every other request stays pending. */
function fakeBackend(initial: Rewrite[]) {
  let rewrites = initial.map((r) => ({ ...r }));
  const requests: Req[] = [];
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const ok = () => json({ results: [{ server: 'dns1', name: 'DNS1', ok: true }], synced: true, syncError: null });
  const same = (a: Rewrite, b: Rewrite) => a.domain === b.domain && a.answer === b.answer;

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const path = url.replace(/^https?:\/\/[^/]+/, '').replace(/^\/+/, '').split('?')[0];
    // Ticket #46: the app asks GET api/auth/session first; "no auth configured" lets the dashboard render (#56: with `methods`).
    if (/(^|\/)api\/auth\/session$/.test(path)) return json({ authRequired: false, authenticated: false, username: null, methods: { password: false, oidc: null } });
    if (path !== 'api/settings/rewrites') return new Promise<Response>(() => undefined);
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    requests.push({ method, body });
    if (method === 'GET') return json(rewrites);
    if (method === 'POST') {
      rewrites = [...rewrites, body as Rewrite];
      return ok();
    }
    if (method === 'PUT') {
      const { target, update } = body as { target: Rewrite; update: Rewrite };
      rewrites = rewrites.map((r) => (same(r, target) ? { ...update } : r));
      return ok();
    }
    if (method === 'DELETE') {
      rewrites = rewrites.filter((r) => !same(r, body as Rewrite));
      return ok();
    }
    return json({ error: 'unexpected' }, 405);
  });
  return {
    fetchMock,
    requests,
    gets: () => requests.filter((r) => r.method === 'GET').length,
    writes: () => requests.filter((r) => r.method !== 'GET'),
  };
}

const INITIAL: Rewrite[] = [
  { domain: 'nas.example.com', answer: '192.0.2.10' },
  { domain: '*.lab.example.com', answer: '2001:db8::7' },
];

let backend: ReturnType<typeof fakeBackend>;

beforeEach(() => {
  backend = fakeBackend(INITIAL);
  vi.stubGlobal('EventSource', FakeEventSource);
  vi.stubGlobal('fetch', backend.fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.location.hash = '';
});

/** Opens the rewrites tab and waits for the initial list. */
async function openTab() {
  window.location.hash = '#/settings?tab=rewrites';
  render(<App />);
  const tab = await screen.findByRole('tab', { name: 'DNS rewrites' });
  expect(tab.getAttribute('aria-selected')).toBe('true');
  const panel = screen.getByRole('tabpanel');
  const table = await within(panel).findByRole('table');
  await within(table).findByText('nas.example.com');
  return { panel, table };
}

/** The current table (re-queried, since a reload may re-render it). */
const currentTable = () => within(screen.getByRole('tabpanel')).getByRole('table');

function rowOf(table: HTMLElement, domain: string): HTMLElement {
  const row = within(table).getByText(domain).closest('tr');
  if (!row) throw new Error(`no table row for ${domain}`);
  return row as HTMLElement;
}

test('AC-5: the DNS rewrites tab lists the rewrites from GET api/settings/rewrites', async () => {
  const { table } = await openTab();
  const nas = rowOf(table, 'nas.example.com');
  expect(within(nas).getByText('192.0.2.10')).toBeTruthy();
  const lab = rowOf(table, '*.lab.example.com');
  expect(within(lab).getByText('2001:db8::7')).toBeTruthy();
  expect(backend.gets()).toBeGreaterThanOrEqual(1);
  expect(backend.writes()).toEqual([]);
});

test('AC-5: adding an entry sends POST {domain, answer} and reloads the table', async () => {
  const { panel } = await openTab();
  const getsBefore = backend.gets();

  fireEvent.change(within(panel).getByRole('textbox', { name: 'Domain' }), { target: { value: 'printer.example.com' } });
  fireEvent.change(within(panel).getByRole('textbox', { name: 'Answer' }), { target: { value: '192.0.2.44' } });
  fireEvent.click(within(panel).getByRole('button', { name: 'Add' }));

  await waitFor(() => expect(backend.writes()).toHaveLength(1));
  expect(backend.writes()[0]).toEqual({ method: 'POST', body: { domain: 'printer.example.com', answer: '192.0.2.44' } });

  await waitFor(() => expect(backend.gets()).toBeGreaterThan(getsBefore));
  await waitFor(() => expect(within(rowOf(currentTable(), 'printer.example.com')).getByText('192.0.2.44')).toBeTruthy());
});

test('AC-5: editing an entry sends PUT {target, update} and reloads the table', async () => {
  const { table } = await openTab();
  const getsBefore = backend.gets();
  const row = rowOf(table, 'nas.example.com');

  fireEvent.click(within(row).getByRole('button', { name: 'Edit' }));
  const domainInput = within(row).getByRole('textbox', { name: 'Domain' }) as HTMLInputElement;
  const answerInput = within(row).getByRole('textbox', { name: 'Answer' }) as HTMLInputElement;
  expect(domainInput.value).toBe('nas.example.com');
  expect(answerInput.value).toBe('192.0.2.10');

  fireEvent.change(answerInput, { target: { value: 'AAAA' } });
  fireEvent.click(within(row).getByRole('button', { name: 'Save' }));

  await waitFor(() => expect(backend.writes()).toHaveLength(1));
  expect(backend.writes()[0]).toEqual({
    method: 'PUT',
    body: {
      target: { domain: 'nas.example.com', answer: '192.0.2.10' },
      update: { domain: 'nas.example.com', answer: 'AAAA' },
    },
  });

  await waitFor(() => expect(backend.gets()).toBeGreaterThan(getsBefore));
  await waitFor(() => {
    const updated = rowOf(currentTable(), 'nas.example.com');
    expect(within(updated).getByText('AAAA')).toBeTruthy();
    expect(within(updated).queryByText('192.0.2.10')).toBeNull();
  });
});

test('AC-5: deleting needs an inline confirmation; cancelling sends nothing', async () => {
  const { table } = await openTab();
  const row = rowOf(table, '*.lab.example.com');

  fireEvent.click(within(row).getByRole('button', { name: 'Delete' }));
  // The confirmation is shown inline in the same row, and nothing has been sent yet.
  expect(within(row).getByRole('button', { name: /confirm/i })).toBeTruthy();
  expect(backend.writes()).toEqual([]);

  fireEvent.click(within(row).getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(within(row).queryByRole('button', { name: /confirm/i })).toBeNull());
  expect(backend.writes()).toEqual([]);
  expect(within(table).getByText('*.lab.example.com')).toBeTruthy();
});

test('AC-5: confirming a delete sends DELETE {domain, answer} and reloads the table', async () => {
  const { table } = await openTab();
  const getsBefore = backend.gets();
  const row = rowOf(table, '*.lab.example.com');

  fireEvent.click(within(row).getByRole('button', { name: 'Delete' }));
  expect(backend.writes()).toEqual([]);
  fireEvent.click(within(row).getByRole('button', { name: /confirm/i }));

  await waitFor(() => expect(backend.writes()).toHaveLength(1));
  expect(backend.writes()[0]).toEqual({ method: 'DELETE', body: { domain: '*.lab.example.com', answer: '2001:db8::7' } });

  await waitFor(() => expect(backend.gets()).toBeGreaterThan(getsBefore));
  await waitFor(() => expect(within(currentTable()).queryByText('*.lab.example.com')).toBeNull());
  expect(within(currentTable()).getByText('nas.example.com')).toBeTruthy();
});
