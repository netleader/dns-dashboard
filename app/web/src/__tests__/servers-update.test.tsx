import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Overview } from '../lib/api';
import { ServersPage } from '../pages/Servers';

// UI contract of ticket #47 (AC-9 to AC-11) on the "Servers & sync" page (English strings, app/web/src/lib/i18n.ts):
//   - Data: every server of `GET api/servers` (and of the overview prop) has `updateAvailable: string | null`,
//     `updateMethod: 'adguard' | 'webhook' | null` and `update: null | { state: 'running' | 'done' | 'failed', method,
//     from, to, startedAt, finishedAt?, error? }`.
//   - Each server card stays a <section> (Card) whose heading starts with the server name (as today).
//   - A server with `updateAvailable` and a non-null `updateMethod` has a button "Update to <version>" in its card,
//     e.g. "Update to v0.107.61".
//   - Clicking it opens a confirm dialog (role="dialog") that names the server and says
//     "<name> restarts and its DNS is briefly unavailable." (the test checks the name and "briefly unavailable").
//     Buttons in the dialog: "Update now" (confirm) and "Cancel". Cancel closes the dialog and sends nothing.
//   - When no other server is online, the dialog additionally warns
//     "No other DNS server is online: your network has no DNS until the update has finished."
//     (the test checks /no other (DNS )?server is online/i) and the request carries `force: true`.
//   - Confirming sends `POST api/actions/update` with `{ server: <id> }` (plus `force: true` in the case above).
//   - `update.state === 'running'`: the card shows "Updating …" and every "Update to …" button of every server is disabled.
//   - `update.state === 'done'`: the card shows "Updated to <update.to>".
//   - `update.state === 'failed'`: the card shows "Update failed: <update.error>"; the update button is enabled again.
//   - `updateAvailable` set but `updateMethod: null`: no update button; the card shows the hint (changed by #50)
//     "Docker install: set DNS<n>_UPDATE_CONTAINER (AdGuard Home on the same Docker host) or DNS<n>_UPDATE_URL
//     (webhook) to update from the dashboard." where DNS<n> is the server id in upper case
//     (dns2 -> DNS2_UPDATE_CONTAINER, DNS2_UPDATE_URL). The tests check both variable names, "Docker" and
//     "same Docker host" (case-insensitive). German (i18n de) names the same two variables.
//   - A page action button "Check for updates" sends `POST api/actions/update-check`.
//
// Ticket #50 (AC-10): `updateMethod` can also be 'docker'; such a server gets the same "Update to <version>" button and
// confirm dialog as 'adguard' and 'webhook' servers, and `update.method` can be 'docker'.

const CURRENT = 'v0.107.59';

type Detail = Record<string, unknown> & { id: string; name: string };

function server(id: string, name: string, extra: Record<string, unknown> = {}): Detail {
  return {
    id,
    name,
    color: id === 'dns1' ? '#199e70' : '#9085e9',
    url: `http://${id}.example.test`,
    online: true,
    error: null,
    lastOk: 1_700_000_000_000,
    isOrigin: id === 'dns1',
    version: CURRENT,
    running: true,
    startTime: null,
    updateAvailable: null,
    updateMethod: null,
    update: null,
    protection: { enabled: true, pausedUntil: null },
    dns: { ok: true, ms: 4 },
    stats: null,
    configAt: null,
    dnsInfo: null,
    filtering: null,
    features: { safebrowsing: null, parental: null, safesearch: null },
    counts: { clients: null, autoClients: null, rewrites: null, blockedServices: null },
    ...extra,
  };
}

const SYNC = { configured: false, reachable: false, running: false, error: null, lastSyncAt: null, origin: null, replicas: [] };

interface Call {
  method: string;
  url: string;
  body: Record<string, unknown> | undefined;
}

function reply(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: String(status),
    headers: new Headers({ 'Content-Type': 'application/json' }),
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

let calls: Call[] = [];

class FakeEventSource {
  onerror: ((e: Event) => void) | null = null;
  constructor(public url: string) {}
  addEventListener() {}
  removeEventListener() {}
  close() {}
}

/** Mocks the backend for the given servers and renders the page with a matching overview. */
async function renderPage(servers: Detail[]) {
  const response = { servers, drift: { checkedAt: 1_700_000_000_000, differences: 0, areas: [] }, sync: SYNC };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      calls.push({ method, url, body });
      if (method === 'GET' && /(^|\/)api\/servers(\?|$)/.test(url)) return reply(200, structuredClone(response));
      if (method === 'POST' && /(^|\/)api\/actions\/update(\?|$)/.test(url)) return reply(202, { ok: true });
      if (method === 'POST' && /(^|\/)api\/actions\/update-check(\?|$)/.test(url)) {
        return reply(200, { results: servers.map((s) => ({ server: s.id, name: s.name, ok: true })) });
      }
      return new Promise<Response>(() => undefined);
    }),
  );
  const overview = {
    updatedAt: 1_700_000_000_000,
    originId: 'dns1',
    servers: structuredClone(servers),
    combined: {},
    sync: SYNC,
    drift: { checkedAt: 1_700_000_000_000, differences: 0 },
    alerts: [],
  } as unknown as Overview;
  render(<ServersPage o={overview} />);
  await screen.findByRole('heading', { name: new RegExp(`^${servers[0].name}`) });
}

/** The card (<section>) of one server, found by its heading. */
function card(name: string) {
  const heading = screen.getByRole('heading', { name: new RegExp(`^${name}`) });
  const section = heading.closest('section');
  expect(section, `card of ${name}`).not.toBeNull();
  return section as HTMLElement;
}

const updatePosts = () => calls.filter((c) => c.method === 'POST' && /(^|\/)api\/actions\/update$/.test(c.url));
const checkPosts = () => calls.filter((c) => c.method === 'POST' && /(^|\/)api\/actions\/update-check$/.test(c.url));
const updateButtons = () => screen.queryAllByRole('button', { name: /^Update to / }) as HTMLButtonElement[];
const tick = () => new Promise((r) => setTimeout(r, 30));

beforeEach(() => {
  calls = [];
  vi.stubGlobal('EventSource', FakeEventSource);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------- AC-9

test('AC-9: "Update to <version>" opens a dialog naming the server; confirming sends POST api/actions/update with its id', async () => {
  await renderPage([
    server('dns1', 'Falcon', { updateAvailable: 'v0.107.60', updateMethod: 'adguard' }),
    server('dns2', 'Heron', { updateAvailable: 'v0.107.61', updateMethod: 'webhook' }),
  ]);

  fireEvent.click(within(card('Heron')).getByRole('button', { name: 'Update to v0.107.61' }));
  const dialog = await screen.findByRole('dialog');
  expect(dialog.textContent).toContain('Heron');
  expect(dialog.textContent).not.toContain('Falcon');
  expect(dialog.textContent).toMatch(/briefly unavailable/i);
  // Another server is online: no extra warning.
  expect(dialog.textContent).not.toMatch(/no other (dns )?server is online/i);

  await tick();
  expect(updatePosts()).toHaveLength(0);

  fireEvent.click(within(dialog).getByRole('button', { name: 'Update now' }));
  await waitFor(() => expect(updatePosts()).toHaveLength(1));
  const body = updatePosts()[0].body ?? {};
  expect(body.server).toBe('dns2');
  expect(body.force ?? false).toBe(false);
});

test('AC-9: with no other server online the dialog warns additionally and the request carries force: true', async () => {
  await renderPage([
    server('dns1', 'Falcon', { updateAvailable: 'v0.107.60', updateMethod: 'adguard' }),
    server('dns2', 'Heron', { online: false, error: 'connect ECONNREFUSED' }),
  ]);

  fireEvent.click(within(card('Falcon')).getByRole('button', { name: 'Update to v0.107.60' }));
  const dialog = await screen.findByRole('dialog');
  expect(dialog.textContent).toContain('Falcon');
  expect(dialog.textContent).toMatch(/briefly unavailable/i);
  expect(dialog.textContent).toMatch(/no other (dns )?server is online/i);

  fireEvent.click(within(dialog).getByRole('button', { name: 'Update now' }));
  await waitFor(() => expect(updatePosts()).toHaveLength(1));
  expect(updatePosts()[0].body).toMatchObject({ server: 'dns1', force: true });
});

test('AC-9: cancelling the dialog closes it and sends nothing', async () => {
  await renderPage([
    server('dns1', 'Falcon', { updateAvailable: 'v0.107.60', updateMethod: 'adguard' }),
    server('dns2', 'Heron'),
  ]);

  fireEvent.click(within(card('Falcon')).getByRole('button', { name: 'Update to v0.107.60' }));
  const dialog = await screen.findByRole('dialog');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));

  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await tick();
  expect(updatePosts()).toHaveLength(0);
});

// ---------------------------------------------------------------- AC-10

test('AC-10: a running update shows "Updating …" for that server and disables the update buttons of all servers', async () => {
  await renderPage([
    server('dns1', 'Falcon', {
      updateAvailable: 'v0.107.60',
      updateMethod: 'adguard',
      update: { state: 'running', method: 'adguard', from: CURRENT, to: 'v0.107.60', startedAt: 1_700_000_000_000 },
    }),
    server('dns2', 'Heron', { updateAvailable: 'v0.107.61', updateMethod: 'webhook' }),
  ]);

  expect(card('Falcon').textContent).toMatch(/Updating\s*(…|\.\.\.)/);
  expect(card('Heron').textContent).not.toMatch(/Updating/);

  const heronButton = within(card('Heron')).getByRole('button', { name: 'Update to v0.107.61' }) as HTMLButtonElement;
  expect(heronButton.disabled).toBe(true);
  const buttons = updateButtons();
  expect(buttons.length).toBeGreaterThan(0);
  for (const b of buttons) expect(b.disabled, b.textContent ?? '').toBe(true);

  // A disabled button cannot open the dialog.
  fireEvent.click(heronButton);
  await tick();
  expect(screen.queryByRole('dialog')).toBeNull();
});

test('AC-10: a done update shows the new version as updated', async () => {
  await renderPage([
    server('dns1', 'Falcon', {
      version: 'v0.107.60',
      update: { state: 'done', method: 'adguard', from: CURRENT, to: 'v0.107.60', startedAt: 1_700_000_000_000, finishedAt: 1_700_000_045_000 },
    }),
    server('dns2', 'Heron'),
  ]);

  expect(card('Falcon').textContent).toMatch(/Updated to v0\.107\.60/);
  expect(card('Falcon').textContent).not.toMatch(/Updating/);
  expect(card('Heron').textContent).not.toMatch(/Updated to/);
});

test('AC-10: a failed update shows the error text and the update button is usable again', async () => {
  const error = '500 Internal Server Error: watchtower pull failed';
  await renderPage([
    server('dns1', 'Falcon', { updateAvailable: 'v0.107.61', updateMethod: 'webhook' }),
    server('dns2', 'Heron', {
      updateAvailable: 'v0.107.61',
      updateMethod: 'webhook',
      update: { state: 'failed', method: 'webhook', from: CURRENT, to: 'v0.107.61', startedAt: 1_700_000_000_000, finishedAt: 1_700_000_005_000, error },
    }),
  ]);

  const heron = card('Heron');
  expect(heron.textContent).toContain(error);
  expect(heron.textContent).toMatch(/update failed/i);
  expect(card('Falcon').textContent).not.toContain(error);
  const button = within(heron).getByRole('button', { name: 'Update to v0.107.61' }) as HTMLButtonElement;
  expect(button.disabled).toBe(false);
});

// ---------------------------------------------------------------- AC-11

test('AC-11: an available update without a method shows no update button but a hint naming DNS2_UPDATE_URL', async () => {
  await renderPage([
    server('dns1', 'Falcon', { updateAvailable: 'v0.107.60', updateMethod: 'adguard' }),
    server('dns2', 'Heron', { updateAvailable: 'v0.107.61', updateMethod: null }),
  ]);

  const heron = card('Heron');
  expect(within(heron).queryAllByRole('button', { name: /^Update to / })).toHaveLength(0);
  expect(heron.textContent).toContain('DNS2_UPDATE_URL');
  expect(heron.textContent).toMatch(/docker/i);
  // The server with a method has its button and no hint.
  const falcon = card('Falcon');
  expect(within(falcon).getAllByRole('button', { name: 'Update to v0.107.60' })).toHaveLength(1);
  expect(falcon.textContent).not.toMatch(/UPDATE_URL/);
});

test('AC-11: the hint names the variable of the server it belongs to (dns1 -> DNS1_UPDATE_URL)', async () => {
  await renderPage([
    server('dns1', 'Falcon', { updateAvailable: 'v0.107.61', updateMethod: null }),
    server('dns2', 'Heron'),
  ]);

  expect(card('Falcon').textContent).toContain('DNS1_UPDATE_URL');
  expect(card('Falcon').textContent).not.toContain('DNS2_UPDATE_URL');
  expect(card('Heron').textContent).not.toMatch(/UPDATE_URL/);
  expect(updateButtons()).toHaveLength(0);
});

test('AC-11: "Check for updates" sends POST api/actions/update-check', async () => {
  await renderPage([server('dns1', 'Falcon'), server('dns2', 'Heron')]);

  expect(checkPosts()).toHaveLength(0);
  fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
  await waitFor(() => expect(checkPosts()).toHaveLength(1));
  expect(updatePosts()).toHaveLength(0);
});

// ---------------------------------------------------------------- #50 AC-10

test('AC-10: a docker server gets the update button and dialog; a server without method shows a hint naming DNS2_UPDATE_CONTAINER and DNS2_UPDATE_URL', async () => {
  await renderPage([
    server('dns1', 'Falcon', { updateAvailable: 'v0.107.61', updateMethod: 'docker' }),
    server('dns2', 'Heron', { updateAvailable: 'v0.107.61', updateMethod: null }),
  ]);

  // Without a method: no button, the hint names both variables of this server and the same-Docker-host case.
  const heron = card('Heron');
  expect(within(heron).queryAllByRole('button', { name: /^Update to / })).toHaveLength(0);
  expect(heron.textContent).toContain('DNS2_UPDATE_CONTAINER');
  expect(heron.textContent).toContain('DNS2_UPDATE_URL');
  expect(heron.textContent).toMatch(/same docker host/i);
  expect(heron.textContent).not.toContain('DNS1_UPDATE');

  // The docker server: no hint, the button opens the usual dialog and confirming posts its id.
  const falcon = card('Falcon');
  expect(falcon.textContent).not.toMatch(/UPDATE_(CONTAINER|URL)/);
  fireEvent.click(within(falcon).getByRole('button', { name: 'Update to v0.107.61' }));
  const dialog = await screen.findByRole('dialog');
  expect(dialog.textContent).toContain('Falcon');
  expect(dialog.textContent).toMatch(/briefly unavailable/i);
  fireEvent.click(within(dialog).getByRole('button', { name: 'Update now' }));
  await waitFor(() => expect(updatePosts()).toHaveLength(1));
  expect(updatePosts()[0].body?.server).toBe('dns1');
  expect(updatePosts()[0].body?.force ?? false).toBe(false);
});

test('AC-10: the hint names the variables of the server it belongs to (dns1 -> DNS1_UPDATE_CONTAINER, DNS1_UPDATE_URL)', async () => {
  await renderPage([
    server('dns1', 'Falcon', { updateAvailable: 'v0.107.61', updateMethod: null }),
    server('dns2', 'Heron', {
      updateAvailable: 'v0.107.61',
      updateMethod: 'docker',
      update: { state: 'running', method: 'docker', from: CURRENT, to: 'v0.107.61', startedAt: 1_700_000_000_000 },
    }),
  ]);

  const falcon = card('Falcon');
  expect(falcon.textContent).toContain('DNS1_UPDATE_CONTAINER');
  expect(falcon.textContent).toContain('DNS1_UPDATE_URL');
  expect(falcon.textContent).not.toContain('DNS2_UPDATE');
  // A running docker update is shown like any other method.
  expect(card('Heron').textContent).toMatch(/Updating\s*(…|\.\.\.)/);
  expect(card('Heron').textContent).not.toMatch(/UPDATE_(CONTAINER|URL)/);
});
