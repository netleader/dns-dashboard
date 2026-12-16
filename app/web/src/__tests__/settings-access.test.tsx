import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { App } from '../App';

// Contract for the "Access" settings tab (ticket #33):
// - Tab "Access" in the Settings tab bar; its panel loads GET api/settings/access and shows three textareas
//   (allowed clients, disallowed clients, blocked hosts), one entry per line.
// - A "Save" button sends PUT api/settings/access with { allowed_clients, disallowed_clients, blocked_hosts }.
// - A non-empty allowlist shows a warning (role="alert") and a confirmation checkbox; checking it sends
//   confirmAllowlist: true with the PUT.

class FakeEventSource {
  onerror: ((e: Event) => void) | null = null;
  constructor(public url: string) {}
  addEventListener() {}
  removeEventListener() {}
  close() {}
}

const INITIAL = {
  allowed_clients: [] as string[],
  disallowed_clients: ['192.0.2.50'],
  blocked_hosts: ['ads.example.com'],
};

interface Call {
  url: string;
  method: string;
  body: unknown;
}

let calls: Call[] = [];

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const ACCESS_RE = /(^|\/)api\/settings\/access(\?|$)/;

// Ticket #46: the app asks GET api/auth/session first; "no auth configured" lets the dashboard render (#56: with `methods`).
const NO_AUTH = { authRequired: false, authenticated: false, username: null, methods: { password: false, oidc: null } };
const isSession = (url: string) => /(^|\/)api\/auth\/session(\?|$)/.test(url);

beforeEach(() => {
  calls = [];
  vi.stubGlobal('EventSource', FakeEventSource);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
      const rawBody = init?.body ?? undefined;
      const body = typeof rawBody === 'string' ? JSON.parse(rawBody) : rawBody;
      calls.push({ url, method, body });
      if (isSession(url)) return json(NO_AUTH);
      if (ACCESS_RE.test(url) && method === 'GET') return json(INITIAL);
      if (ACCESS_RE.test(url) && method === 'PUT') {
        return json({ results: [{ server: 'dns1', name: 'DNS1', ok: true }], synced: true, syncError: null });
      }
      // Everything else (overview, …) stays pending, so other pages render their loading state.
      return new Promise<Response>(() => undefined);
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.location.hash = '';
});

const puts = () => calls.filter((c) => ACCESS_RE.test(c.url) && c.method === 'PUT');

/** Opens Settings, selects the "Access" tab and waits until the three textareas show the loaded lists. */
async function openAccessTab() {
  window.location.hash = '#settings';
  render(<App />);
  await screen.findByRole('navigation'); // dashboard rendered once the session check answered
  const main = within(screen.getByRole('main'));
  fireEvent.click(main.getByRole('tab', { name: 'Access' }));
  const panel = await screen.findByRole('tabpanel');
  const areas = await waitFor(() => {
    const found = Array.from(panel.querySelectorAll('textarea'));
    expect(found).toHaveLength(3);
    expect(found.some((t) => t.value === '192.0.2.50')).toBe(true);
    return found;
  });
  const disallowed = areas.find((t) => t.value === '192.0.2.50')!;
  const blocked = areas.find((t) => t.value === 'ads.example.com')!;
  const allowed = areas.find((t) => t !== disallowed && t !== blocked)!;
  expect(allowed.value).toBe('');
  return { panel, allowed, disallowed, blocked };
}

test('AC-4: the Settings page has an "Access" tab that loads the three lists into three textareas', async () => {
  const { allowed, disallowed, blocked } = await openAccessTab();
  expect(allowed).toBeDefined();
  expect(disallowed).toBeDefined();
  expect(blocked).toBeDefined();
  expect(calls.some((c) => ACCESS_RE.test(c.url) && c.method === 'GET')).toBe(true);
});

test('AC-4: editing the textareas and saving sends a PUT with the three lists', async () => {
  const { panel, disallowed, blocked } = await openAccessTab();
  const p = within(panel);
  // Empty allowlist: no warning and no confirmation checkbox.
  expect(p.queryByRole('checkbox')).toBeNull();
  expect(p.queryByRole('alert')).toBeNull();

  fireEvent.change(disallowed, { target: { value: '192.0.2.50\n198.51.100.0/24\nlaptop-1' } });
  fireEvent.change(blocked, { target: { value: 'ads.example.com\ntracker.example.net' } });
  fireEvent.click(p.getByRole('button', { name: /save/i }));

  await waitFor(() => expect(puts()).toHaveLength(1));
  const body = puts()[0].body as Record<string, unknown>;
  expect(body.allowed_clients).toEqual([]);
  expect(body.disallowed_clients).toEqual(['192.0.2.50', '198.51.100.0/24', 'laptop-1']);
  expect(body.blocked_hosts).toEqual(['ads.example.com', 'tracker.example.net']);
  expect(body.confirmAllowlist === true).toBe(false);
});

test('AC-4: a non-empty allowlist shows a warning and a confirmation checkbox that sets confirmAllowlist', async () => {
  const { panel, allowed } = await openAccessTab();
  const p = within(panel);
  expect(p.queryByRole('checkbox')).toBeNull();
  expect(p.queryByRole('alert')).toBeNull();

  fireEvent.change(allowed, { target: { value: '192.0.2.1\n2001:db8::/32' } });

  const warning = await p.findByRole('alert');
  expect(warning.textContent?.trim()).not.toBe('');
  const confirm = p.getByRole('checkbox') as HTMLInputElement;
  expect(confirm.checked).toBe(false);

  // Unconfirmed: saving must not send a confirmed allowlist.
  const save = p.getByRole('button', { name: /save/i });
  fireEvent.click(save);
  await new Promise((r) => setTimeout(r, 20));
  expect(puts().some((c) => (c.body as { confirmAllowlist?: unknown }).confirmAllowlist === true)).toBe(false);
  const before = puts().length;

  fireEvent.click(confirm);
  expect(confirm.checked).toBe(true);
  fireEvent.click(p.getByRole('button', { name: /save/i }));

  await waitFor(() => expect(puts().length).toBe(before + 1));
  const body = puts().at(-1)!.body as Record<string, unknown>;
  expect(body.allowed_clients).toEqual(['192.0.2.1', '2001:db8::/32']);
  expect(body.disallowed_clients).toEqual(['192.0.2.50']);
  expect(body.blocked_hosts).toEqual(['ads.example.com']);
  expect(body.confirmAllowlist).toBe(true);
});

test('AC-4: clearing the allowlist again hides the warning and the confirmation checkbox', async () => {
  const { panel, allowed } = await openAccessTab();
  const p = within(panel);
  fireEvent.change(allowed, { target: { value: '192.0.2.1' } });
  await p.findByRole('alert');
  expect(p.getByRole('checkbox')).toBeDefined();

  fireEvent.change(allowed, { target: { value: '' } });
  await waitFor(() => expect(p.queryByRole('checkbox')).toBeNull());
  expect(p.queryByRole('alert')).toBeNull();
});
