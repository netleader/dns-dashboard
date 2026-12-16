import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { App } from '../App';

// Ticket #26, AC-4: "General" settings tab (`#/settings?tab=general`, component in pages/settings/General.tsx).
// The tab loads GET api/settings/general, shows each flag as an accessible switch or checkbox labelled with the
// feature name (e.g. "Safe Browsing", "Parental control"), and a "Save" button that sends
// PUT api/settings/general with only the changed fields. Success and failure are reported as toasts
// (success text contains "saved"; failure shows the server's `error` message).

class FakeEventSource {
  onerror: ((e: Event) => void) | null = null;
  constructor(public url: string) {}
  addEventListener() {}
  removeEventListener() {}
  close() {}
}

const DAY = 24 * 3600_000;

const GENERAL = {
  safebrowsing: true,
  parental: false,
  safesearch: { enabled: true, bing: true, duckduckgo: true, ecosia: true, google: true, pixabay: true, yandex: true, youtube: true },
  filtering: { enabled: true, interval: 24 },
  querylog: { enabled: true, interval: 7 * DAY, anonymize_client_ip: false, ignored: [] as string[] },
  stats: { enabled: true, interval: DAY, ignored: [] as string[] },
};

interface Put {
  url: string;
  body: unknown;
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/** Mocked backend: answers the general settings routes, every other request stays pending. */
function backend(putAnswer: () => Response) {
  const puts: Put[] = [];
  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    // Ticket #46: the app asks GET api/auth/session first; "no auth configured" lets the dashboard render (#56: with `methods`).
    if (/(^|\/)api\/auth\/session(\?|$)/.test(url)) {
      return Promise.resolve(json({ authRequired: false, authenticated: false, username: null, methods: { password: false, oidc: null } }));
    }
    if (url.includes('api/settings/general')) {
      if (method === 'GET') return Promise.resolve(json(GENERAL));
      if (method === 'PUT') {
        puts.push({ url, body: JSON.parse(String(init?.body)) });
        return Promise.resolve(putAnswer());
      }
    }
    return new Promise<Response>(() => undefined);
  });
  vi.stubGlobal('fetch', fetchMock);
  return { puts };
}

beforeEach(() => {
  vi.stubGlobal('EventSource', FakeEventSource);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.location.hash = '';
});

/** A toggle may be rendered as role "switch" or as a checkbox; either must carry the feature name. */
async function findToggle(name: RegExp): Promise<HTMLElement> {
  let el: HTMLElement | null = null;
  await waitFor(() => {
    el = screen.queryByRole('switch', { name }) ?? screen.queryByRole('checkbox', { name });
    expect(el).not.toBeNull();
  });
  return el!;
}

function isOn(el: HTMLElement) {
  return el.getAttribute('aria-checked') === 'true' || (el as HTMLInputElement).checked === true;
}

test('AC-4: the General tab sends a PUT with only the toggled flag and shows a success toast', async () => {
  const { puts } = backend(() => json({ results: [{ server: 'dns1', name: 'DNS1', ok: true }], synced: true, syncError: null }));
  window.location.hash = '#/settings?tab=general';
  render(<App />);
  await screen.findByRole('navigation'); // dashboard rendered once the session check answered

  const tab = screen.getByRole('tab', { name: 'General' });
  expect(tab.getAttribute('aria-selected')).toBe('true');

  const toggle = await findToggle(/safe ?browsing/i);
  expect(isOn(toggle)).toBe(true);
  expect(screen.queryByText(/saved/i)).toBeNull();

  fireEvent.click(toggle);
  fireEvent.click(screen.getByRole('button', { name: /save/i }));

  await waitFor(() => expect(puts).toHaveLength(1));
  expect(puts[0].body).toEqual({ safebrowsing: false });
  expect(await screen.findByText(/saved/i)).toBeTruthy();
});

test('AC-4: a rejected save shows the server error in a toast', async () => {
  const message = '400 Bad Request: parental control unavailable';
  const { puts } = backend(() => json({ error: message }, 400));
  window.location.hash = '#/settings?tab=general';
  render(<App />);

  const toggle = await findToggle(/parental/i);
  expect(isOn(toggle)).toBe(false);

  fireEvent.click(toggle);
  fireEvent.click(screen.getByRole('button', { name: /save/i }));

  await waitFor(() => expect(puts).toHaveLength(1));
  expect(puts[0].body).toEqual({ parental: true });
  expect(await screen.findByText(new RegExp(message))).toBeTruthy();
  expect(screen.queryByText(/saved/i)).toBeNull();
});
