import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { App } from '../App';

// Ticket #59, AC-11: "Configuration" page shell (English strings from app/web/src/lib/i18n.ts).
// UI contract: a nav link named exactly "Configuration" with href "#/configuration", active (aria-current="page")
// on #configuration; the page shows one tab list with the tabs "Servers", "Sign-in" and "Advanced" (in this order).
// It is separate from the existing "Settings" page.

// jsdom has no EventSource; this stub never delivers events.
class FakeEventSource {
  onerror: ((e: Event) => void) | null = null;
  constructor(public url: string) {}
  addEventListener() {}
  removeEventListener() {}
  close() {}
}

const NO_AUTH = { authRequired: false, authenticated: false, username: null, methods: { password: false, oidc: null } };
const isSession = (url: string) => /(^|\/)api\/auth\/session(\?|$)/.test(url);

beforeEach(() => {
  vi.stubGlobal('EventSource', FakeEventSource);
  // Apart from the session check every request stays pending, so pages render their loading state.
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (isSession(url)) {
        return Promise.resolve(
          new Response(JSON.stringify(NO_AUTH), { status: 200, headers: { 'Content-Type': 'application/json' } }),
        );
      }
      return new Promise<Response>(() => undefined);
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.location.hash = '';
});

test('AC-11: opening #configuration activates the "Configuration" navigation entry', async () => {
  window.location.hash = '#configuration';
  render(<App />);

  const nav = within(await screen.findByRole('navigation'));
  const configuration = nav.getByRole('link', { name: 'Configuration' });
  expect(configuration.getAttribute('href')).toBe('#/configuration');
  expect(configuration.getAttribute('aria-current')).toBe('page');

  // Exactly one entry is active, and the separate Settings entry still exists but is not active.
  const active = nav.getAllByRole('link').filter((a) => a.getAttribute('aria-current') === 'page');
  expect(active).toEqual([configuration]);
  expect(nav.getByRole('link', { name: 'Settings' }).getAttribute('aria-current')).toBeNull();
});

test('AC-11: the Configuration page shows the tabs Servers, Sign-in and Advanced', async () => {
  window.location.hash = '#configuration';
  render(<App />);
  await screen.findByRole('navigation');

  const main = screen.getByRole('main');
  const tablists = within(main).getAllByRole('tablist');
  expect(tablists).toHaveLength(1);
  const tabs = within(tablists[0]).getAllByRole('tab');
  expect(tabs.map((t) => t.textContent?.trim())).toEqual(['Servers', 'Sign-in', 'Advanced']);
  // One tab is selected, and the tab bar is not the Settings page's ("Settings areas").
  expect(tabs.filter((t) => t.getAttribute('aria-selected') === 'true')).toHaveLength(1);
  expect(tablists[0].getAttribute('aria-label')).not.toBe('Settings areas');
});

test('AC-11: on another page the Configuration entry is present but not active', async () => {
  window.location.hash = '#/overview';
  render(<App />);

  const nav = within(await screen.findByRole('navigation'));
  expect(nav.getByRole('link', { name: 'Configuration' }).getAttribute('aria-current')).toBeNull();
  expect(nav.getByRole('link', { name: 'Overview' }).getAttribute('aria-current')).toBe('page');
});

// ---------------------------------------------------------------- Ticket #71, AC-3
// GET/PATCH api/config no longer carry a `source` field. The Configuration page loads such a response: the Servers
// tab (default) lists the servers, the Advanced tab shows the stored values.

const CONFIG_WITHOUT_SOURCE = {
  servers: [
    { id: 'dns1', name: 'Alpha', url: 'http://192.0.2.11', color: '#199e70', passwordSet: false, updateTokenSet: false },
    { id: 'dns2', name: 'Beta', url: 'http://192.0.2.12', color: '#9085e9', passwordSet: true, updateTokenSet: false },
  ],
  sync: { url: 'http://192.0.2.30:8080', username: 'syncer', passwordSet: true },
  origin: 'dns2',
  pollInterval: 25,
  sessionDays: 30,
  authMode: 'none',
  defaults: {
    pollInterval: 10,
    querylogPollInterval: 5,
    historyRawDays: 7,
    historyHourlyDays: 365,
    dnsProbeDomain: 'example.com',
    dnsProbeInterval: 60,
    updateCheckUrl: 'https://static.adtidy.org/adguardhome/release/version.json',
    dockerHost: 'unix:///var/run/docker.sock',
    logLevel: 'warn',
  },
};

function serveConfigWithoutSource() {
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const ok = (body: unknown) =>
        Promise.resolve(new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      if (isSession(url)) return ok(NO_AUTH);
      if (/(^|\/)api\/config(\?|$)/.test(url)) return ok(CONFIG_WITHOUT_SOURCE);
      return new Promise<Response>(() => undefined);
    }),
  );
}

test('AC-3: the Configuration page loads a config response without a source field', async () => {
  expect(CONFIG_WITHOUT_SOURCE).not.toHaveProperty('source');
  serveConfigWithoutSource();
  window.location.hash = '#/configuration';
  render(<App />);

  const list = await screen.findByRole('list', { name: 'Servers' });
  const items = within(list).getAllByRole('listitem');
  expect(items).toHaveLength(2);
  expect(items[0].textContent).toContain('Alpha');
  expect(items[1].textContent).toContain('Beta');
  expect(document.body.textContent).toContain('http://192.0.2.30:8080');
  fireEvent.click(screen.getByRole('button', { name: /edit sync/i }));
  const sync = await screen.findByRole('form', { name: /sync/i });
  expect((within(sync).getByLabelText(/^sync url/i) as HTMLInputElement).value).toBe('http://192.0.2.30:8080');
  expect((within(sync).getByLabelText(/^origin/i) as HTMLSelectElement).value).toBe('dns2');
});

test('AC-3: the Advanced tab loads a config response without a source field', async () => {
  serveConfigWithoutSource();
  window.location.hash = '#/configuration?tab=advanced';
  render(<App />);

  const poll = await screen.findByRole('group', { name: /^poll interval/i });
  const controls = poll.querySelectorAll<HTMLInputElement>('input, select');
  expect(controls).toHaveLength(1);
  expect(controls[0].value).toBe('25');
});
