import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { App } from '../App';

// jsdom has no EventSource; useOverview opens one on mount. This stub never delivers events,
// so the app falls back to polling, which hits the mocked fetch below.
class FakeEventSource {
  onerror: ((e: Event) => void) | null = null;
  constructor(public url: string) {}
  addEventListener() {}
  removeEventListener() {}
  close() {}
}

// Ticket #46: the app asks GET api/auth/session first; "no auth configured" lets the dashboard render (#56: with `methods`).
const NO_AUTH = { authRequired: false, authenticated: false, username: null, methods: { password: false, oidc: null } };
const isSession = (url: string) => /(^|\/)api\/auth\/session(\?|$)/.test(url);

beforeEach(() => {
  vi.stubGlobal('EventSource', FakeEventSource);
  // No backend in tests: apart from the session check every request stays pending, so pages render their loading state.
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

function navLinks() {
  return within(screen.getByRole('navigation')).getAllByRole('link');
}

test('AC-6: opening #settings activates the "Settings" navigation entry', async () => {
  window.location.hash = '#settings';
  render(<App />);

  const settings = within(await screen.findByRole('navigation')).getByRole('link', { name: 'Settings' });
  expect(settings.getAttribute('href')).toBe('#/settings');
  expect(settings.getAttribute('aria-current')).toBe('page');

  // Exactly one entry is active: the Settings one.
  const active = navLinks().filter((a) => a.getAttribute('aria-current') === 'page');
  expect(active).toEqual([settings]);
});

test('AC-6: the Settings page shows a tab bar', async () => {
  window.location.hash = '#settings';
  render(<App />);
  await screen.findByRole('navigation'); // dashboard rendered once the session check answered

  const main = screen.getByRole('main');
  const tablists = within(main).getAllByRole('tablist');
  expect(tablists).toHaveLength(1);
  // An empty tab list is allowed; any tabs present must be proper tab elements.
  for (const tab of within(tablists[0]).queryAllByRole('tab')) expect(tab.textContent?.trim()).not.toBe('');
});

test('AC-6: on another page the Settings entry is present but not active and no settings tab bar is shown', async () => {
  window.location.hash = '#/overview';
  render(<App />);

  const nav = within(await screen.findByRole('navigation'));
  const settings = nav.getByRole('link', { name: 'Settings' });
  expect(settings.getAttribute('aria-current')).toBeNull();
  expect(nav.getByRole('link', { name: 'Overview' }).getAttribute('aria-current')).toBe('page');
  expect(within(screen.getByRole('main')).queryByRole('tablist')).toBeNull();
});
