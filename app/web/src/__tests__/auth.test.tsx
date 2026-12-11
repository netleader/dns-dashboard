import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { App } from '../App';

// Ticket #46, AC-11 to AC-14: sign-in page (English strings, from app/web/src/lib/i18n.ts).
//
// UI contract these tests assume:
// - On load the app requests `GET api/auth/session` -> { authRequired, authenticated, username } (relative URL).
//   Until it answers, neither the dashboard (navigation) nor the sign-in form is rendered; if it fails
//   (network error or non-2xx) the app keeps that neutral state and retries within 60 seconds.
// - Sign-in page (authRequired && !authenticated): no navigation, no `api/events` EventSource, no `api/overview`
//   request. Fields with visible labels exactly "Username" (input, autocomplete="username") and "Password"
//   (input type="password", autocomplete="current-password"); a button named exactly "Sign in".
// - Submitting sends `POST api/auth/login` with JSON { username, password }. 200 -> dashboard (navigation) without a
//   page reload. 401 -> an error message in an element with role="alert", password field cleared, page stays.
//   429 -> a role="alert" message telling the user to wait (text matches /wait|try again|later/i).
// - Dashboard with authRequired && authenticated: a button named exactly "Sign out"; clicking it sends
//   `POST api/auth/logout` and shows the sign-in page. With authRequired false there is no "Sign out" button.
// - Any API request answering 401 while the dashboard is shown switches to the sign-in page.

const WAIT_RE = /wait|try again|later/i;

/** EventSource stub that never delivers events; records the URLs it was opened with. */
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

type SessionMode = 'ok' | 'pending' | 'fail';
type LoginAnswer = 'ok' | 401 | 429;

const RULES = ['||ads.example^', '@@||ok.example^'];
const WRITE_OK = { results: [{ server: 'dns1', name: 'DNS1', ok: true }], synced: true, syncError: null };

function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

/** `api/auth/session` for relative, root-relative and absolute URLs, without query string. */
function pathOf(input: RequestInfo | URL): string {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  return url
    .replace(/^https?:\/\/[^/]+/, '')
    .replace(/^\.?\/+/, '')
    .split('?')[0];
}

/** Fake dashboard backend with session state. Unknown routes stay pending (loading state). */
function fakeBackend(initial: { authRequired: boolean; authenticated: boolean; username?: string | null; session?: SessionMode }) {
  const state = {
    authRequired: initial.authRequired,
    authenticated: initial.authenticated,
    username: initial.username ?? null,
    session: initial.session ?? ('ok' as SessionMode),
    login: 'ok' as LoginAnswer,
  };
  const calls: Call[] = [];
  let sessionCount = 0;

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = pathOf(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ path, method, body });

    if (path === 'api/auth/session') {
      sessionCount++;
      if (state.session === 'pending') return new Promise<Response>(() => undefined);
      if (state.session === 'fail') {
        if (sessionCount % 2 === 1) throw new TypeError('Failed to fetch');
        return json({ error: 'Internal Server Error' }, 500);
      }
      return json({
        authRequired: state.authRequired,
        authenticated: state.authRequired && state.authenticated,
        username: state.authRequired && state.authenticated ? state.username : null,
      });
    }
    if (path === 'api/auth/login' && method === 'POST') {
      if (state.login === 401) return json({ error: 'Invalid username or password' }, 401);
      if (state.login === 429) return json({ error: 'Too many attempts' }, 429, { 'Retry-After': '840' });
      state.authenticated = true;
      state.username = body?.username ?? null;
      return json({ ok: true, username: state.username });
    }
    if (path === 'api/auth/logout' && method === 'POST') {
      state.authenticated = false;
      state.username = null;
      return json({ ok: true });
    }

    // Every other /api/* route is protected.
    if (state.authRequired && !state.authenticated) return json({ error: 'Unauthorized' }, 401);
    if (path === 'api/settings/rules' && method === 'GET') return json({ rules: RULES });
    if (path === 'api/settings/rules' && method === 'PUT') return json(WRITE_OK);
    return new Promise<Response>(() => undefined);
  });
  vi.stubGlobal('fetch', fetchMock);

  return {
    state,
    calls,
    sessionCalls: () => calls.filter((c) => c.path === 'api/auth/session').length,
    callsTo: (path: string, method?: string) => calls.filter((c) => c.path === path && (!method || c.method === method)),
  };
}

beforeEach(() => {
  FakeEventSource.urls = [];
  vi.stubGlobal('EventSource', FakeEventSource);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.location.hash = '';
});

const usernameField = () => screen.getByLabelText('Username') as HTMLInputElement;
const passwordField = () => screen.getByLabelText('Password') as HTMLInputElement;
const eventStreams = () => FakeEventSource.urls.filter((u) => /api\/events/.test(u));

/** Lets pending promises and effects settle. */
async function settle(ms = 50) {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
}

function expectNeutralState() {
  expect(screen.queryByRole('navigation')).toBeNull();
  expect(screen.queryByLabelText('Username')).toBeNull();
  expect(screen.queryByLabelText('Password')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
}

async function signInWith(username: string, password: string) {
  fireEvent.change(usernameField(), { target: { value: username } });
  fireEvent.change(passwordField(), { target: { value: password } });
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
}

// ---------------------------------------------------------------- AC-11

test('AC-11: when the session requires sign-in the app renders the sign-in page instead of the dashboard', async () => {
  const backend = fakeBackend({ authRequired: true, authenticated: false });
  window.location.hash = '#/overview';
  render(<App />);

  const username = (await screen.findByLabelText('Username')) as HTMLInputElement;
  expect(username.tagName).toBe('INPUT');
  expect(username.getAttribute('autocomplete')).toBe('username');
  const password = passwordField();
  expect(password.tagName).toBe('INPUT');
  expect(password.getAttribute('type')).toBe('password');
  expect(password.getAttribute('autocomplete')).toBe('current-password');
  expect(screen.getByRole('button', { name: 'Sign in' })).toBeTruthy();

  await settle();
  expect(backend.sessionCalls()).toBeGreaterThanOrEqual(1);
  expect(screen.queryByRole('navigation')).toBeNull();
  expect(screen.queryByRole('link', { name: 'Overview' })).toBeNull();
  expect(eventStreams()).toEqual([]);
  expect(backend.callsTo('api/overview')).toEqual([]);
});

test('AC-11: while the session request is pending neither the dashboard nor the sign-in form is rendered', async () => {
  const backend = fakeBackend({ authRequired: true, authenticated: false, session: 'pending' });
  render(<App />);

  await settle(200);
  expect(backend.sessionCalls()).toBeGreaterThanOrEqual(1);
  expectNeutralState();
  expect(eventStreams()).toEqual([]);
  expect(backend.callsTo('api/overview')).toEqual([]);
});

test('AC-11: if the session request fails the app stays in the neutral state and retries', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const backend = fakeBackend({ authRequired: true, authenticated: false, session: 'fail' });
  render(<App />);

  await waitFor(() => expect(backend.sessionCalls()).toBeGreaterThanOrEqual(1));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60_000);
  });
  // Retried (network error and 500 alike) without leaving the neutral state.
  expect(backend.sessionCalls()).toBeGreaterThanOrEqual(2);
  expectNeutralState();
  expect(eventStreams()).toEqual([]);

  // Once the server answers, the retry brings up the sign-in page.
  backend.state.session = 'ok';
  await act(async () => {
    await vi.advanceTimersByTimeAsync(60_000);
  });
  expect(await screen.findByLabelText('Username')).toBeTruthy();
  expect(screen.queryByRole('navigation')).toBeNull();
});

// ---------------------------------------------------------------- AC-12

test('AC-12: correct credentials send POST api/auth/login and show the dashboard without a reload', async () => {
  const backend = fakeBackend({ authRequired: true, authenticated: false });
  window.location.hash = '#/overview';
  render(<App />);
  await screen.findByLabelText('Username');

  await signInWith('dash-admin', 'pw-web-Kx3');

  await waitFor(() => expect(backend.callsTo('api/auth/login', 'POST')).toHaveLength(1));
  expect(backend.callsTo('api/auth/login', 'POST')[0].body).toEqual({ username: 'dash-admin', password: 'pw-web-Kx3' });
  expect(await screen.findByRole('navigation')).toBeTruthy();
  expect(screen.queryByLabelText('Username')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
});

test('AC-12: a 401 answer shows an error, clears the password and stays on the sign-in page', async () => {
  const backend = fakeBackend({ authRequired: true, authenticated: false });
  backend.state.login = 401;
  render(<App />);
  await screen.findByLabelText('Username');

  await signInWith('dash-admin', 'wrong-password');

  await waitFor(() => expect(backend.callsTo('api/auth/login', 'POST')).toHaveLength(1));
  const alert = await screen.findByRole('alert');
  expect(alert.textContent?.trim()).not.toBe('');
  expect(alert.textContent ?? '').not.toMatch(WAIT_RE);
  await waitFor(() => expect(passwordField().value).toBe(''));
  expect(usernameField()).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Sign in' })).toBeTruthy();
  expect(screen.queryByRole('navigation')).toBeNull();
});

test('AC-12: a 429 answer shows a message telling the user to wait', async () => {
  const backend = fakeBackend({ authRequired: true, authenticated: false });
  backend.state.login = 429;
  render(<App />);
  await screen.findByLabelText('Username');

  await signInWith('dash-admin', 'pw-web-Kx3');

  await waitFor(() => expect(backend.callsTo('api/auth/login', 'POST')).toHaveLength(1));
  const alert = await screen.findByRole('alert');
  expect(alert.textContent ?? '').toMatch(WAIT_RE);
  expect(usernameField()).toBeTruthy();
  expect(screen.queryByRole('navigation')).toBeNull();
});

// ---------------------------------------------------------------- AC-13

test('AC-13: "Sign out" sends POST api/auth/logout and shows the sign-in page', async () => {
  const backend = fakeBackend({ authRequired: true, authenticated: true, username: 'dash-admin' });
  window.location.hash = '#/overview';
  render(<App />);

  await screen.findByRole('navigation');
  fireEvent.click(await screen.findByRole('button', { name: 'Sign out' }));

  await waitFor(() => expect(backend.callsTo('api/auth/logout', 'POST')).toHaveLength(1));
  expect(await screen.findByLabelText('Username')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Sign in' })).toBeTruthy();
  expect(screen.queryByRole('navigation')).toBeNull();
});

test('AC-13: without auth the dashboard renders directly and has no "Sign out" control', async () => {
  const backend = fakeBackend({ authRequired: false, authenticated: false });
  window.location.hash = '#/overview';
  render(<App />);

  expect(await screen.findByRole('navigation')).toBeTruthy();
  await waitFor(() => expect(backend.sessionCalls()).toBeGreaterThanOrEqual(1));
  await settle();
  expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull();
  expect(screen.queryByLabelText('Username')).toBeNull();
});

// ---------------------------------------------------------------- AC-14

test('AC-14: a GET answering 401 on the dashboard switches to the sign-in page', async () => {
  const backend = fakeBackend({ authRequired: true, authenticated: true, username: 'dash-admin' });
  window.location.hash = '#/overview';
  render(<App />);
  await screen.findByRole('button', { name: 'Sign out' });

  // Session expires on the server; the next request (Custom rules tab) answers 401.
  backend.state.authenticated = false;
  act(() => {
    window.location.hash = '#/settings?tab=rules';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
  });

  await waitFor(() => expect(backend.callsTo('api/settings/rules', 'GET').length).toBeGreaterThanOrEqual(1));
  expect(await screen.findByLabelText('Username')).toBeTruthy();
  expect(screen.queryByRole('navigation')).toBeNull();
});

test('AC-14: a write answering 401 on the dashboard switches to the sign-in page', async () => {
  const backend = fakeBackend({ authRequired: true, authenticated: true, username: 'dash-admin' });
  window.location.hash = '#/settings?tab=rules';
  render(<App />);
  const panel = await screen.findByRole('tabpanel');
  const textarea = (await waitFor(() => {
    const el = panel.querySelector('textarea');
    expect(el?.value).toBe(RULES.join('\n'));
    return el;
  })) as HTMLTextAreaElement;

  backend.state.authenticated = false;
  fireEvent.change(textarea, { target: { value: '||new.example^' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));

  await waitFor(() => expect(backend.callsTo('api/settings/rules', 'PUT')).toHaveLength(1));
  expect(await screen.findByLabelText('Username')).toBeTruthy();
  expect(screen.queryByRole('navigation')).toBeNull();
});
