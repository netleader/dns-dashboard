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
// Ticket #56: the session answer also carries `methods: { password: boolean, oidc: { name } | null }`; the fake
// backend below sends `{ password: true, oidc: null }` unless a test sets other methods.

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
type Methods = { password: boolean; oidc: { name: string } | null };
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
function fakeBackend(initial: {
  authRequired: boolean;
  authenticated: boolean;
  username?: string | null;
  session?: SessionMode;
  methods?: Methods;
}) {
  const state = {
    methods: initial.methods ?? (initial.authRequired ? { password: true, oidc: null } : { password: false, oidc: null }),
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
        methods: state.methods,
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
  window.history.replaceState(null, '', '/');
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

// ================================================================ Ticket #56 (sign in with OpenID Connect)
// UI contract:
// - methods.oidc set: a link (<a href>) or a submit button of a GET form (<form action>) with the accessible name exactly
//   "Sign in with <name>", whose target is the relative path `api/auth/oidc/start` (a leading "./" is accepted).
// - methods.password true: the existing form (Username, Password, "Sign in"). With both, the SSO control comes first
//   and an "or" divider separates it from the form. methods.password false: no username/password fields.
// - `?auth_error=<code>` in the page URL: a role="alert" message for the code (state, denied, forbidden, failed;
//   unknown codes show the `failed` message); the parameter is removed from the URL with the History API (no reload,
//   other parameters and the hash are kept).

const OIDC_START_RE = /^(\.\/)?api\/auth\/oidc\/start$/;
const AUTH_ERROR_CODES = ['state', 'denied', 'forbidden', 'failed'] as const;

/** The SSO control and the URL it navigates to. */
function ssoControl(name: string): { el: HTMLElement; target: string | null } {
  const label = `Sign in with ${name}`;
  const el = screen.queryByRole('link', { name: label }) ?? screen.getByRole('button', { name: label });
  if (el.tagName === 'A') return { el, target: el.getAttribute('href') };
  const form = el.closest('form');
  return { el, target: form && (form.getAttribute('method') ?? 'get').toLowerCase() === 'get' ? form.getAttribute('action') : null };
}

const noSsoControl = () => {
  expect(screen.queryByRole('link', { name: /^Sign in with/ })).toBeNull();
  expect(screen.queryByRole('button', { name: /^Sign in with/ })).toBeNull();
  expect(document.querySelector('a[href*="oidc"], form[action*="oidc"]')).toBeNull();
};

/** Puts `search` (e.g. "?auth_error=state") and a hash into the page URL before the app renders. */
function setPageUrl(search: string, hash = '#/overview') {
  window.history.replaceState(null, '', `/${search}${hash}`);
}

// ---------------------------------------------------------------- #56 AC-12

test('AC-12: with only OIDC the sign-in page shows "Sign in with Authentik" to api/auth/oidc/start and no password form', async () => {
  const backend = fakeBackend({ authRequired: true, authenticated: false, methods: { password: false, oidc: { name: 'Authentik' } } });
  render(<App />);

  await waitFor(() => ssoControl('Authentik'));
  const { target } = ssoControl('Authentik');
  expect(target).toMatch(OIDC_START_RE);

  await settle();
  expect(screen.queryByLabelText('Username')).toBeNull();
  expect(screen.queryByLabelText('Password')).toBeNull();
  expect(document.querySelector('input[type="password"]')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
  expect(screen.queryByRole('navigation')).toBeNull();
  expect(backend.callsTo('api/auth/login')).toEqual([]);
});

test('AC-12: the SSO label uses the configured name; with only password the page renders as before without SSO', async () => {
  fakeBackend({ authRequired: true, authenticated: false, methods: { password: false, oidc: { name: 'Keycloak' } } });
  render(<App />);

  await waitFor(() => ssoControl('Keycloak'));
  expect(ssoControl('Keycloak').target).toMatch(OIDC_START_RE);
  expect(screen.queryByText(/Authentik/)).toBeNull();
  cleanup();

  // Only password: the #46 form, no SSO control and no divider.
  fakeBackend({ authRequired: true, authenticated: false, methods: { password: true, oidc: null } });
  render(<App />);
  expect(await screen.findByLabelText('Username')).toBeTruthy();
  expect(passwordField().getAttribute('type')).toBe('password');
  expect(screen.getByRole('button', { name: 'Sign in' })).toBeTruthy();
  await settle();
  noSsoControl();
  expect(screen.queryByText(/^\s*or\s*$/i)).toBeNull();
});

test('AC-12: with both methods the SSO control comes first, then an "or" divider and the password form', async () => {
  const backend = fakeBackend({ authRequired: true, authenticated: false, methods: { password: true, oidc: { name: 'Authentik' } } });
  render(<App />);

  const username = await screen.findByLabelText('Username');
  const { el: sso, target } = ssoControl('Authentik');
  expect(target).toMatch(OIDC_START_RE);
  expect(passwordField()).toBeTruthy();
  const submit = screen.getByRole('button', { name: 'Sign in' });
  const divider = screen.getByText(/^\s*or\s*$/i);

  const follows = (a: Node, b: Node) => (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
  expect(follows(sso, divider)).toBe(true);
  expect(follows(divider, username)).toBe(true);

  // The password form still works.
  await signInWith('dash-admin', 'pw-web-Kx3');
  await waitFor(() => expect(backend.callsTo('api/auth/login', 'POST')).toHaveLength(1));
  expect(await screen.findByRole('navigation')).toBeTruthy();
  expect(submit.isConnected).toBe(false);
});

test('AC-12: after sign-out the sign-in page still offers the configured methods', async () => {
  const backend = fakeBackend({
    authRequired: true,
    authenticated: true,
    username: 'netleader',
    methods: { password: false, oidc: { name: 'Authentik' } },
  });
  window.location.hash = '#/overview';
  render(<App />);

  fireEvent.click(await screen.findByRole('button', { name: 'Sign out' }));
  await waitFor(() => expect(backend.callsTo('api/auth/logout', 'POST')).toHaveLength(1));
  await waitFor(() => ssoControl('Authentik'));
  expect(ssoControl('Authentik').target).toMatch(OIDC_START_RE);
  expect(screen.queryByLabelText('Username')).toBeNull();
});

// ---------------------------------------------------------------- #56 AC-13

/** Renders the app with `?auth_error=<code>` and returns the alert text; asserts the parameter is removed. */
async function authErrorText(code: string, methods: Methods, AppComponent: typeof App = App, extraSearch = ''): Promise<string> {
  fakeBackend({ authRequired: true, authenticated: false, methods });
  setPageUrl(`?${extraSearch}auth_error=${code}`);
  render(<AppComponent />);

  const alert = await screen.findByRole('alert');
  const text = (alert.textContent ?? '').trim();
  await waitFor(() => expect(new URLSearchParams(window.location.search).has('auth_error')).toBe(false));
  // Removed without a reload: same document, same page, hash kept.
  expect(alert.isConnected).toBe(true);
  expect(window.location.pathname).toBe('/');
  expect(window.location.hash).toBe('#/overview');
  cleanup();
  vi.unstubAllGlobals();
  vi.stubGlobal('EventSource', FakeEventSource);
  return text;
}

test('AC-13: each auth_error code shows its own human-readable message and the parameter is removed from the URL', async () => {
  const oidcOnly: Methods = { password: false, oidc: { name: 'Authentik' } };
  const texts: Record<string, string> = {};
  for (const code of AUTH_ERROR_CODES) {
    const text = await authErrorText(code, oidcOnly);
    expect(text.length, `message for ${code}`).toBeGreaterThan(10);
    expect(text).not.toMatch(/auth_error|signin\.|oidc\./);
    expect(text).not.toBe('Invalid username or password.');
    texts[code] = text;
  }
  expect(new Set(Object.values(texts)).size).toBe(AUTH_ERROR_CODES.length);
});

test('AC-13: an unknown auth_error code shows the generic failed message', async () => {
  const methods: Methods = { password: true, oidc: { name: 'Authentik' } };
  const failed = await authErrorText('failed', methods);
  const unknown = await authErrorText('no-such-code', methods);
  expect(unknown).toBe(failed);
  const forbidden = await authErrorText('forbidden', methods);
  expect(forbidden).not.toBe(failed);
});

test('AC-13: the auth_error messages exist in German too and only auth_error is removed from the URL', async () => {
  const methods: Methods = { password: false, oidc: { name: 'Authentik' } };
  const en: Record<string, string> = {};
  for (const code of AUTH_ERROR_CODES) en[code] = await authErrorText(code, methods);

  // A fresh module graph picks up ?lang=de (i18n detects the language on load).
  window.history.replaceState(null, '', '/?lang=de');
  vi.resetModules();
  const { App: AppDe } = await import('../App');
  const de: Record<string, string> = {};
  for (const code of AUTH_ERROR_CODES) {
    de[code] = await authErrorText(code, methods, AppDe, 'lang=de&');
    expect(de[code], `German message for ${code}`).not.toBe(en[code]);
    expect(de[code].length).toBeGreaterThan(10);
  }
  expect(new Set(Object.values(de)).size).toBe(AUTH_ERROR_CODES.length);

  // Other query parameters survive the removal.
  fakeBackend({ authRequired: true, authenticated: false, methods });
  setPageUrl('?lang=de&auth_error=denied');
  render(<AppDe />);
  await screen.findByRole('alert');
  await waitFor(() => expect(new URLSearchParams(window.location.search).has('auth_error')).toBe(false));
  expect(new URLSearchParams(window.location.search).get('lang')).toBe('de');
});
