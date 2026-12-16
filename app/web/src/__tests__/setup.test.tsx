import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { App } from '../App';

// Ticket #61: first-run setup page (AC-1 UI, AC-3). English strings from app/web/src/lib/i18n.ts.
//
// UI contract these tests assume (decisions recorded on the ticket):
// - While setup is pending the server answers `api/auth/session` (and every other API route except `api/setup`)
//   with 503 { setupRequired: true }; `GET api/setup` answers { setupRequired: true }. The app then shows the setup
//   page: no navigation, no sign-in form, no `api/events` stream.
// - The setup page explains that whoever finishes setup first owns the dashboard (text containing "first" and
//   "own"), offers two radio buttons named exactly "Local account" (checked by default) and
//   "Reverse proxy authenticates", fields labelled "Username" and "Password" for the local account (an additional
//   repeat field of type password is allowed) and a button named exactly "Finish setup".
// - "Finish setup" sends `POST api/setup` with { mode: 'local', username, password } or exactly { mode: 'none' }
//   (no confirmation step on the setup page). On success the app shows the dashboard at Configuration -> Servers.

class FakeEventSource {
  static urls: string[] = [];
  onerror: ((e: Event) => void) | null = null;
  url: string;
  constructor(url: string) {
    this.url = url;
    FakeEventSource.urls.push(url);
  }
  addEventListener() {}
  removeEventListener() {}
  close() {}
}

interface Call {
  path: string;
  method: string;
  body: unknown;
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function pathOf(input: RequestInfo | URL): string {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  return url
    .replace(/^https?:\/\/[^/]+/, '')
    .replace(/^\.?\/+/, '')
    .split('?')[0];
}

const SETUP_GATE = { setupRequired: true };

/** Fake server in setup mode; after a successful POST api/setup it behaves like a configured dashboard. */
function fakeBackend() {
  const state = { setup: 'pending' as 'pending' | 'local' | 'none', username: null as string | null };
  const calls: Call[] = [];

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = pathOf(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ path, method, body });

    if (path === 'api/setup' && method === 'GET') return json({ setupRequired: state.setup === 'pending' });
    if (path === 'api/setup' && method === 'POST') {
      if (state.setup !== 'pending') return json({ error: 'Setup has already been completed' }, 409);
      if (body?.mode === 'none') {
        state.setup = 'none';
        return json({ ok: true });
      }
      state.setup = 'local';
      state.username = body?.username ?? null;
      return json({ ok: true, username: state.username });
    }
    if (state.setup === 'pending') return json(SETUP_GATE, 503);
    if (path === 'api/auth/session') {
      return state.setup === 'local'
        ? json({ authRequired: true, authenticated: true, username: state.username, methods: { password: true, oidc: null } })
        : json({ authRequired: false, authenticated: false, username: null, methods: { password: false, oidc: null } });
    }
    return new Promise<Response>(() => undefined);
  });
  vi.stubGlobal('fetch', fetchMock);

  return {
    state,
    calls,
    callsTo: (path: string, method?: string) => calls.filter((c) => c.path === path && (!method || c.method === method)),
  };
}

beforeEach(() => {
  FakeEventSource.urls = [];
  vi.stubGlobal('EventSource', FakeEventSource);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.location.hash = '';
});

const finishButton = () => screen.findByRole('button', { name: 'Finish setup' });

function fillPasswords(value: string) {
  const fields = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="password"]'));
  expect(fields.length).toBeGreaterThanOrEqual(1);
  for (const f of fields) fireEvent.change(f, { target: { value } });
}

async function expectConfigurationServers() {
  const nav = within(await screen.findByRole('navigation'));
  await waitFor(() => expect(nav.getByRole('link', { name: 'Configuration' }).getAttribute('aria-current')).toBe('page'));
  expect(window.location.hash).toMatch(/configuration/);
  const servers = within(screen.getByRole('main')).getByRole('tab', { name: 'Servers' });
  expect(servers.getAttribute('aria-selected')).toBe('true');
  expect(screen.queryByRole('button', { name: 'Finish setup' })).toBeNull();
}

// ---------------------------------------------------------------- AC-1

test('AC-1: without any configuration the app shows the setup page instead of the dashboard or the sign-in form', async () => {
  fakeBackend();
  window.location.hash = '#/overview';
  render(<App />);

  expect(await finishButton()).toBeTruthy();
  expect(screen.queryByRole('navigation')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
  expect(FakeEventSource.urls.filter((u) => /api\/events/.test(u))).toEqual([]);

  // Whoever finishes setup first owns the dashboard.
  expect(document.body.textContent ?? '').toMatch(/first[\s\S]*\bown|\bown[\s\S]*first/i);

  const local = screen.getByRole('radio', { name: 'Local account' }) as HTMLInputElement;
  const proxy = screen.getByRole('radio', { name: 'Reverse proxy authenticates' }) as HTMLInputElement;
  expect(local.checked).toBe(true);
  expect(proxy.checked).toBe(false);
  expect(screen.getByLabelText('Username').tagName).toBe('INPUT');
  expect((screen.getByLabelText('Password') as HTMLInputElement).type).toBe('password');
});

test('AC-1: finishing setup with a local account sends POST api/setup and lands on Configuration -> Servers', async () => {
  const backend = fakeBackend();
  render(<App />);
  await finishButton();

  fireEvent.change(screen.getByLabelText('Username'), { target: { value: 'dash-admin' } });
  fillPasswords('setup-pw-Kq83vLm2');
  fireEvent.click(await finishButton());

  await waitFor(() => expect(backend.callsTo('api/setup', 'POST')).toHaveLength(1));
  expect(backend.callsTo('api/setup', 'POST')[0].body).toEqual({ mode: 'local', username: 'dash-admin', password: 'setup-pw-Kq83vLm2' });
  await expectConfigurationServers();
});

// ---------------------------------------------------------------- AC-3

test('AC-3: choosing "Reverse proxy authenticates" sends mode none and lands on Configuration -> Servers', async () => {
  const backend = fakeBackend();
  render(<App />);
  await finishButton();

  fireEvent.click(screen.getByRole('radio', { name: 'Reverse proxy authenticates' }));
  expect((screen.getByRole('radio', { name: 'Reverse proxy authenticates' }) as HTMLInputElement).checked).toBe(true);
  fireEvent.click(await finishButton());

  await waitFor(() => expect(backend.callsTo('api/setup', 'POST')).toHaveLength(1));
  expect(backend.callsTo('api/setup', 'POST')[0].body).toEqual({ mode: 'none' });
  await expectConfigurationServers();
  expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull();
});
