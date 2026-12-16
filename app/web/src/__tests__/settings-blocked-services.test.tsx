import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { App } from '../App';

// UI contract this ticket asks for (Settings tab "Blocked services"):
// - Data comes from `GET api/settings/blocked-services` ({ services: [{ id, name, group, icon }], groups, ids, schedule }).
// - Each service is a checkbox labelled with its name; services of one category share a group (fieldset / role="group").
// - A search field (type="search" or a textbox labelled "Search…") filters the visible services.
// - Each weekday has a group named after the day (e.g. "Monday") with time inputs labelled start/from and end/to/until;
//   an optional checkbox in that group enables the day.
// - "Save" sends `PUT api/settings/blocked-services` with JSON { ids, schedule } (schedule times in ms since midnight).

const HOUR = 3_600_000;
const MIN = 60_000;

class FakeEventSource {
  onerror: ((e: Event) => void) | null = null;
  constructor(public url: string) {}
  addEventListener() {}
  removeEventListener() {}
  close() {}
}

const CATALOGUE = {
  services: [
    { id: 'tiktok', name: 'TikTok', group: 'social_network', icon: 'PHN2Zz48L3N2Zz4=' },
    { id: 'facebook', name: 'Facebook', group: 'social_network', icon: 'PHN2Zz48L3N2Zz4=' },
    { id: 'reddit', name: 'Reddit', group: 'social_network', icon: 'PHN2Zz48L3N2Zz4=' },
    { id: 'youtube', name: 'YouTube', group: 'video', icon: 'PHN2Zz48L3N2Zz4=' },
    { id: 'twitch', name: 'Twitch', group: 'video', icon: 'PHN2Zz48L3N2Zz4=' },
    { id: 'steam', name: 'Steam', group: 'gaming', icon: 'PHN2Zz48L3N2Zz4=' },
  ],
  groups: [{ id: 'gaming' }, { id: 'social_network' }, { id: 'video' }],
  ids: ['facebook', 'reddit'],
  schedule: { time_zone: 'Europe/Berlin', sun: { start: 0, end: 8 * HOUR } },
};

interface Sent {
  method: string;
  url: string;
  body: unknown;
}

let puts: Sent[] = [];

// Ticket #46: the app asks GET api/auth/session first; "no auth configured" lets the dashboard render (#56: with `methods`).
const NO_AUTH = { authRequired: false, authenticated: false, username: null, methods: { password: false, oidc: null } };
const isSession = (url: string) => /(^|\/)api\/auth\/session(\?|$)/.test(url);

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

beforeEach(() => {
  puts = [];
  vi.stubGlobal('EventSource', FakeEventSource);
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = urlOf(input);
      const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
      if (isSession(url)) {
        return Promise.resolve(
          new Response(JSON.stringify(NO_AUTH), { status: 200, headers: { 'Content-Type': 'application/json' } }),
        );
      }
      if (url.includes('api/settings/blocked-services')) {
        if (method === 'GET') {
          return Promise.resolve(
            new Response(JSON.stringify(CATALOGUE), { status: 200, headers: { 'Content-Type': 'application/json' } }),
          );
        }
        if (method === 'PUT') {
          puts.push({ method, url, body: JSON.parse(String(init?.body ?? 'null')) });
          return Promise.resolve(
            new Response(JSON.stringify({ results: [{ server: 'dns1', name: 'DNS1', ok: true }], synced: true, syncError: null }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
          );
        }
      }
      // Everything else (overview polling etc.) stays pending.
      return new Promise<Response>(() => undefined);
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.location.hash = '';
});

/** Opens Settings, switches to the "Blocked services" tab and waits for the catalogue to render. */
async function openBlockedServices() {
  window.location.hash = '#settings';
  render(<App />);
  await screen.findByRole('navigation'); // dashboard rendered once the session check answered
  const tablist = within(screen.getByRole('main')).getByRole('tablist');
  fireEvent.click(within(tablist).getByRole('tab', { name: 'Blocked services' }));
  await screen.findByRole('checkbox', { name: 'TikTok' });
}

function searchField(): HTMLElement {
  return screen.queryByRole('searchbox') ?? screen.getByRole('textbox', { name: /search/i });
}

function categoryOf(el: HTMLElement): Element | null {
  return el.closest('fieldset, [role="group"]');
}

async function save() {
  fireEvent.click(screen.getByRole('button', { name: /^save/i }));
  await waitFor(() => expect(puts).toHaveLength(1));
  return puts[0];
}

// ---------------------------------------------------------------- AC-3

test('AC-3: the "Blocked services" tab lists services grouped by category with the current selection ticked', async () => {
  await openBlockedServices();

  const box = (name: string) => screen.getByRole('checkbox', { name }) as HTMLInputElement;
  expect(box('Facebook').checked).toBe(true);
  expect(box('Reddit').checked).toBe(true);
  expect(box('TikTok').checked).toBe(false);
  expect(box('YouTube').checked).toBe(false);

  // Grouped by category: same category -> same group container, different category -> different one.
  const social = categoryOf(box('TikTok'));
  const video = categoryOf(box('YouTube'));
  const gaming = categoryOf(box('Steam'));
  expect(social).not.toBeNull();
  expect(video).not.toBeNull();
  expect(gaming).not.toBeNull();
  expect(categoryOf(box('Facebook'))).toBe(social);
  expect(categoryOf(box('Twitch'))).toBe(video);
  expect(new Set([social, video, gaming]).size).toBe(3);
});

test('AC-3: searching filters the services, ticking and saving sends the PUT with the selected ids', async () => {
  await openBlockedServices();

  fireEvent.change(searchField(), { target: { value: 'tik' } });
  await waitFor(() => expect(screen.queryByRole('checkbox', { name: 'YouTube' })).toBeNull());
  expect(screen.queryByRole('checkbox', { name: 'Steam' })).toBeNull();
  fireEvent.click(screen.getByRole('checkbox', { name: 'TikTok' }));

  // Clear the search: everything is back, the ticked service stays ticked.
  fireEvent.change(searchField(), { target: { value: '' } });
  const youtube = await screen.findByRole('checkbox', { name: 'YouTube' });
  expect((screen.getByRole('checkbox', { name: 'TikTok' }) as HTMLInputElement).checked).toBe(true);

  fireEvent.click(youtube);
  fireEvent.click(screen.getByRole('checkbox', { name: 'Reddit' })); // untick a preselected one

  const sent = await save();
  expect(sent.method).toBe('PUT');
  expect(sent.url).toMatch(/(^|\/)api\/settings\/blocked-services$/);
  const body = sent.body as { ids: string[]; schedule: unknown };
  expect([...body.ids].sort()).toEqual(['facebook', 'tiktok', 'youtube']);
  // Schedule untouched: sent back as loaded.
  expect(body.schedule).toEqual(CATALOGUE.schedule);
});

// ---------------------------------------------------------------- AC-4

test('AC-4: setting a pause time for a weekday and saving sends that day in ms within the schedule', async () => {
  await openBlockedServices();

  const monday = screen.getByRole('group', { name: /monday/i });
  const toggle = within(monday).queryByRole('checkbox') as HTMLInputElement | null;
  if (toggle && !toggle.checked) fireEvent.click(toggle);

  const start = await within(monday).findByLabelText(/\b(start|from)/i);
  const end = within(monday).getByLabelText(/\b(end|until|to\b)/i);
  fireEvent.change(start, { target: { value: '09:30' } });
  fireEvent.change(end, { target: { value: '17:45' } });

  const sent = await save();
  expect(sent.method).toBe('PUT');
  const body = sent.body as { ids: string[]; schedule: Record<string, unknown> };
  expect(body.schedule).toEqual({
    time_zone: 'Europe/Berlin',
    sun: { start: 0, end: 8 * HOUR },
    mon: { start: 9 * HOUR + 30 * MIN, end: 17 * HOUR + 45 * MIN },
  });
  // Selection untouched.
  expect([...body.ids].sort()).toEqual(['facebook', 'reddit']);
});

test('AC-4: the loaded pause time of a weekday is shown in its time inputs', async () => {
  await openBlockedServices();

  const sunday = screen.getByRole('group', { name: /sunday/i });
  expect((within(sunday).getByLabelText(/\b(start|from)/i) as HTMLInputElement).value).toBe('00:00');
  expect((within(sunday).getByLabelText(/\b(end|until|to\b)/i) as HTMLInputElement).value).toBe('08:00');
});
