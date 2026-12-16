import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { App } from '../App';

// Ticket #61: Configuration -> Sign-in tab (AC-3 warning, AC-8 inline confirmation). English strings from
// app/web/src/lib/i18n.ts.
//
// UI contract these tests assume (decisions recorded on the ticket):
// - `#configuration?tab=signin` shows the Sign-in tab, filled from `GET api/config`, which carries
//   `authMode` ('local' | 'oidc' | 'local+oidc' | 'none'), `auth: { username, passwordSet }`, `sessionDays` and
//   `oidc: { issuer, clientId, clientSecretSet, publicUrl, name, scopes, allowedGroups }` (when stored).
// - The sign-in mode is a radio group with the options named exactly "Local account", "Local account + OIDC",
//   "OIDC only" and "Reverse proxy authenticates". The session lifetime is an input labelled "Session lifetime (days)".
//   One button named exactly "Save" sends `PATCH api/config` with (at least) `authMode` and `sessionDays`.
// - With mode "Reverse proxy authenticates" selected, the tab panel shows a warning (role="alert") mentioning the
//   reverse proxy.
// - Switching from a mode with the local account to "Reverse proxy authenticates" or to "OIDC only" needs an inline
//   confirmation: "Save" alone sends nothing and shows a button whose name contains "Confirm"; only that button sends
//   the PATCH. `window.confirm` is not used. Changes without lockout risk are saved by "Save" directly.

class FakeEventSource {
  onerror: ((e: Event) => void) | null = null;
  constructor(public url: string) {}
  addEventListener() {}
  removeEventListener() {}
  close() {}
}

interface Call {
  path: string;
  method: string;
  body: any;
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

const OIDC_PUBLIC = {
  issuer: 'https://sso.example.com/application/o/dns/',
  clientId: 'dns-dashboard',
  clientSecretSet: true,
  publicUrl: 'https://dns.example.com',
  name: 'Authentik',
  scopes: ['openid', 'profile', 'email'],
  allowedGroups: ['dns-admins'],
};

function configFor(authMode: string, withOidc: boolean) {
  return {
    source: 'store',
    servers: [{ id: 'dns1', name: 'Alpha', url: 'http://192.0.2.11', color: '#199e70', passwordSet: false, updateTokenSet: false }],
    origin: 'auto',
    pollInterval: 10,
    querylogPollInterval: 5,
    historyRawDays: 7,
    historyHourlyDays: 365,
    dnsProbeDomain: 'probe.example.com',
    dnsProbeInterval: 60,
    updateCheckUrl: 'https://releases.example.com/version.json',
    logLevel: 'warn',
    dockerHost: 'unix:///var/run/docker.sock',
    authMode,
    ...(authMode === 'none' ? {} : { auth: { username: 'dash-admin', passwordSet: true } }),
    ...(withOidc ? { oidc: OIDC_PUBLIC } : {}),
    sessionDays: 30,
  };
}

function fakeBackend(authMode: string, withOidc = false) {
  let config: Record<string, any> = configFor(authMode, withOidc);
  const calls: Call[] = [];
  const signedIn = authMode !== 'none';

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = pathOf(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ path, method, body });

      if (path === 'api/auth/session') {
        return json({
          authRequired: signedIn,
          authenticated: signedIn,
          username: signedIn ? 'dash-admin' : null,
          methods: { password: signedIn, oidc: withOidc && authMode.includes('oidc') ? { name: 'Authentik' } : null },
        });
      }
      if (path === 'api/setup' && method === 'GET') return json({ setupRequired: false });
      if (path === 'api/config' && method === 'GET') return json(config);
      if (path === 'api/config' && method === 'PATCH') {
        const { oidc, ...rest } = body ?? {};
        config = { ...config, ...rest, ...(oidc ? { oidc: { ...config.oidc, ...oidc } } : {}) };
        return json(config);
      }
      return new Promise<Response>(() => undefined);
    }),
  );
  const confirmSpy = vi.fn(() => true);
  vi.stubGlobal('confirm', confirmSpy);

  return { calls, patches: () => calls.filter((c) => c.path === 'api/config' && c.method === 'PATCH'), confirmSpy };
}

beforeEach(() => {
  vi.stubGlobal('EventSource', FakeEventSource);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.location.hash = '';
});

/** Opens the Sign-in tab and waits until the given mode is shown as selected. */
async function openSignInTab(checkedMode: string) {
  window.location.hash = '#configuration?tab=signin';
  render(<App />);
  const panel = await screen.findByRole('tabpanel');
  const radio = (await within(panel).findByRole('radio', { name: checkedMode })) as HTMLInputElement;
  await waitFor(() => expect(radio.checked).toBe(true));
  return within(panel);
}

const settle = () => new Promise((r) => setTimeout(r, 50));

// ---------------------------------------------------------------- AC-3

test('AC-3: with mode none the Sign-in tab shows a reverse-proxy warning', async () => {
  fakeBackend('none');
  const panel = await openSignInTab('Reverse proxy authenticates');
  const alerts = panel.getAllByRole('alert');
  expect(alerts.some((a) => /reverse proxy/i.test(a.textContent ?? ''))).toBe(true);
});

test('AC-3: with mode local the Sign-in tab shows no reverse-proxy warning until that mode is selected', async () => {
  fakeBackend('local');
  const panel = await openSignInTab('Local account');
  expect(panel.queryAllByRole('alert').filter((a) => /reverse proxy/i.test(a.textContent ?? ''))).toEqual([]);

  fireEvent.click(panel.getByRole('radio', { name: 'Reverse proxy authenticates' }));
  await waitFor(() =>
    expect(panel.getAllByRole('alert').some((a) => /reverse proxy/i.test(a.textContent ?? ''))).toBe(true),
  );
});

// ---------------------------------------------------------------- AC-8

test('AC-8: switching from local to "Reverse proxy authenticates" needs an inline confirmation before saving', async () => {
  const backend = fakeBackend('local');
  const panel = await openSignInTab('Local account');

  fireEvent.click(panel.getByRole('radio', { name: 'Reverse proxy authenticates' }));
  fireEvent.click(panel.getByRole('button', { name: 'Save' }));
  const confirm = await panel.findByRole('button', { name: /confirm/i });
  await settle();
  expect(backend.patches()).toEqual([]);
  expect(backend.confirmSpy).not.toHaveBeenCalled();

  fireEvent.click(confirm);
  await waitFor(() => expect(backend.patches()).toHaveLength(1));
  expect(backend.patches()[0].body.authMode).toBe('none');
  expect(backend.confirmSpy).not.toHaveBeenCalled();
});

test('AC-8: disabling the local account while OIDC is enabled needs an inline confirmation before saving', async () => {
  const backend = fakeBackend('local+oidc', true);
  const panel = await openSignInTab('Local account + OIDC');

  fireEvent.click(panel.getByRole('radio', { name: 'OIDC only' }));
  fireEvent.click(panel.getByRole('button', { name: 'Save' }));
  const confirm = await panel.findByRole('button', { name: /confirm/i });
  await settle();
  expect(backend.patches()).toEqual([]);
  expect(backend.confirmSpy).not.toHaveBeenCalled();

  fireEvent.click(confirm);
  await waitFor(() => expect(backend.patches()).toHaveLength(1));
  expect(backend.patches()[0].body.authMode).toBe('oidc');
  // The stored client secret is not sent back (write-only).
  expect(JSON.stringify(backend.patches()[0].body)).not.toMatch(/clientSecret"\s*:/);
});

test('AC-8: a change without lockout risk (session lifetime) is saved without a confirmation', async () => {
  const backend = fakeBackend('local');
  const panel = await openSignInTab('Local account');

  fireEvent.change(panel.getByLabelText('Session lifetime (days)'), { target: { value: '14' } });
  fireEvent.click(panel.getByRole('button', { name: 'Save' }));

  await waitFor(() => expect(backend.patches()).toHaveLength(1));
  expect(backend.patches()[0].body.sessionDays).toBe(14);
  expect(backend.patches()[0].body.authMode).toBe('local');
  expect(panel.queryByRole('button', { name: /confirm/i })).toBeNull();
  expect(backend.confirmSpy).not.toHaveBeenCalled();
});
