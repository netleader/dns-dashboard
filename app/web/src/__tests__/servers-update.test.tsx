import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Overview } from '../lib/api';
import { ServersPage } from '../pages/Servers';

// UI contract of ticket #54 (AC-9 to AC-11) on the "Servers & sync" page. Tests run in English (app/web/src/lib/i18n.ts).
// The per-server update buttons of #47/#50 ("Update to <version>" in a server card, its dialog, the running/done/failed
// rows in the card) are gone; their tests were replaced by the ones below. The single-server API stays.
//
// Data (both the overview prop `o` and `GET api/servers` carry it; the page may use either, `o` is the live one):
//   - every server: `readiness: 'current' | 'ready' | 'waiting' | 'unmanaged'`, `imageCheckError?`, plus the #47/#50
//     fields `updateAvailable`, `updateMethod`, `update`.
//   - `rolloutOffer: null | { target, servers: [ids in rollout order], excluded: [ids] }` (overview).
//   - `rollout: null | { state: 'running' | 'done' | 'failed', target, startedAt, finishedAt?, error?, steps: [{ server,
//     name, method, from, to?, state, error?, checks?: { api, version, protection, dns: boolean | null }, passes? }] }`.
//
// Update panel: one card (<section>, like the other cards) above the server cards whose heading (CardHeader title) is
//   offer:   "Update to <v> available"          waiting: "<v> has been released"
//   running: "Update to <v> in progress"        failed:  "Update to <v> stopped"        done: "All servers run <v>"
// No panel at all when there is no offer, no waiting server and no rollout (the "Check for updates" button stays and
// sends POST api/actions/update-check).
//   - Offer: text "<v> is available for <n> servers" (e.g. "v0.107.61 is available for 2 servers"); one row per included
//     server in rollout order, each row an <li> containing the server name (in its own element), the "Origin" tag for the
//     origin and its method ("Docker", "Webhook", "AdGuard …"; matched case-insensitively); the excluded (unmanaged)
//     servers with the existing hint naming DNS<n>_UPDATE_CONTAINER and DNS<n>_UPDATE_URL ("… same Docker host …");
//     the button "Update all servers".
//   - Confirm dialog (role="dialog") after "Update all servers": explains one server at a time ("one at a time"), the
//     origin last, the checks after each update (API, version, protection, DNS answer) and that a failed check stops the
//     run and leaves the remaining servers unchanged. Buttons "Update now" (sends POST api/actions/update-all) and
//     "Cancel" (closes, sends nothing).
//   - Waiting: an info line naming the version, the waiting server(s) and "waiting for the Docker image"; no button.
//   - Running / failed / done: one <li> row per step in step order with the server name and the state label
//       pending "Pending" · updating "Updating" · verifying "Verifying (<passes> of 3)" · done "Updated and verified"
//       failed "Failed" · skipped "Skipped"
//     A step with `checks` shows four marks "API", "Version", "Protection", "DNS answer" (visible names); each mark has an
//     aria-label (or title) "<name>: passed" | "<name>: failed" | "<name>: pending" (true / false / null). Steps without
//     `checks` show no marks. Running also shows "Step <i> of <n>. You can leave this page, the run continues." (i = the
//     active step). Failed shows the rollout error and "The remaining servers were not changed.". While running there is
//     no "Update all servers" button. No server card has an update button in any state.

const CURRENT = 'v0.107.59';
const TARGET = 'v0.107.61';
const ALL_OK = { api: true, version: true, protection: true, dns: true };

type Detail = Record<string, unknown> & { id: string; name: string };

function server(id: string, name: string, extra: Record<string, unknown> = {}): Detail {
  return {
    id,
    name,
    color: id === 'dns1' ? '#199e70' : id === 'dns2' ? '#9085e9' : '#e9a385',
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
    readiness: 'current',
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

const ready = (method: string, extra: Record<string, unknown> = {}) => ({ updateAvailable: TARGET, updateMethod: method, readiness: 'ready', ...extra });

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

interface PageData {
  servers: Detail[];
  rolloutOffer?: unknown;
  rollout?: unknown;
}

/** Mocks the backend and renders the page with a matching overview. */
async function renderPage({ servers, rolloutOffer = null, rollout = null }: PageData) {
  const response = { servers, drift: { checkedAt: 1_700_000_000_000, differences: 0, areas: [] }, sync: SYNC, rollout, rolloutOffer };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      calls.push({ method, url, body });
      if (method === 'GET' && /(^|\/)api\/servers(\?|$)/.test(url)) return reply(200, structuredClone(response));
      if (method === 'POST' && /(^|\/)api\/actions\/update-all(\?|$)/.test(url)) return reply(202, { ok: true });
      if (method === 'POST' && /(^|\/)api\/actions\/update(\?|$)/.test(url)) return reply(202, { ok: true });
      if (method === 'POST' && /(^|\/)api\/actions\/update-check(\?|$)/.test(url)) {
        return reply(200, { results: servers.map((s) => ({ server: s.id, name: s.name, ok: true })) });
      }
      return new Promise<Response>(() => undefined);
    }),
  );
  const overview = {
    updatedAt: 1_700_000_000_000,
    originId: servers.find((s) => s.isOrigin)?.id ?? servers[0].id,
    servers: structuredClone(servers),
    combined: {},
    sync: SYNC,
    drift: { checkedAt: 1_700_000_000_000, differences: 0 },
    alerts: [],
    rolloutOffer: structuredClone(rolloutOffer),
    rollout: structuredClone(rollout),
  } as unknown as Overview;
  render(<ServersPage o={overview} />);
  await screen.findAllByRole('heading', { name: new RegExp(`^${servers[0].name}`) });
}

/** The card (<section>) of one server: the section whose first heading starts with the server name. */
function card(name: string) {
  const sections = screen
    .getAllByRole('heading', { name: new RegExp(`^${name}`) })
    .map((h) => ({ h, section: h.closest('section') }))
    .filter(({ h, section }) => section && section.querySelector('h1, h2, h3, h4') === h)
    .map(({ section }) => section as HTMLElement);
  expect(sections, `card of ${name}`).toHaveLength(1);
  return sections[0];
}

/** The update panel, found by its title. */
function panel(title: RegExp) {
  const heading = screen.getByRole('heading', { name: title });
  const section = heading.closest('section');
  expect(section, `panel "${title}"`).not.toBeNull();
  return section as HTMLElement;
}

const PANEL_TITLES = /available$|has been released|in progress|stopped|All servers run/;

/** The <li> row of a server inside the panel. */
function row(container: HTMLElement, name: string) {
  const li = within(container)
    .getAllByRole('listitem')
    .find((x) => within(x).queryAllByText(name).length > 0);
  expect(li, `row of ${name}`).toBeTruthy();
  return li as HTMLElement;
}

function assertOrder(container: HTMLElement, names: string[]) {
  const rows = names.map((n) => row(container, n));
  for (let i = 1; i < rows.length; i++) {
    expect(rows[i - 1].compareDocumentPosition(rows[i]) & Node.DOCUMENT_POSITION_FOLLOWING, `${names[i - 1]} before ${names[i]}`).toBeTruthy();
  }
}

const CHECK_NAMES = ['API', 'Version', 'Protection', 'DNS answer'];

/** The check marks of a row: name -> passed | failed | pending, read from aria-label or title "<name>: <result>". */
function checkMarks(el: HTMLElement): Record<string, string> {
  const marks: Record<string, string> = {};
  for (const node of Array.from(el.querySelectorAll('[aria-label], [title]'))) {
    for (const attr of ['aria-label', 'title']) {
      const m = (node.getAttribute(attr) ?? '').trim().match(/^(API|Version|Protection|DNS answer):\s*(passed|failed|pending)$/i);
      if (m) marks[CHECK_NAMES.find((n) => n.toLowerCase() === m[1].toLowerCase())!] = m[2].toLowerCase();
    }
  }
  return marks;
}

const marks = (api: string, version: string, protection: string, dns: string) => ({ API: api, Version: version, Protection: protection, 'DNS answer': dns });

const posts = (re: RegExp) => calls.filter((c) => c.method === 'POST' && re.test(c.url));
const updateAllPosts = () => posts(/(^|\/)api\/actions\/update-all$/);
const singleUpdatePosts = () => posts(/(^|\/)api\/actions\/update$/);
const checkPosts = () => posts(/(^|\/)api\/actions\/update-check$/);
const updateAllButton = () => screen.queryByRole('button', { name: 'Update all servers' });
const tick = () => new Promise((r) => setTimeout(r, 30));

function assertNoServerUpdateButtons(names: string[]) {
  expect(screen.queryAllByRole('button', { name: /^Update to / })).toHaveLength(0);
  for (const n of names) expect(within(card(n)).queryAllByRole('button', { name: /update/i }), `update button in the card of ${n}`).toHaveLength(0);
}

beforeEach(() => {
  calls = [];
  vi.stubGlobal('EventSource', FakeEventSource);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------- AC-9

/** Falcon (origin, docker) and Ibis (webhook) are included, Heron (no method) is not. */
const OFFER: PageData = {
  servers: [
    server('dns1', 'Falcon', ready('docker')),
    server('dns2', 'Heron', { updateAvailable: TARGET, updateMethod: null, readiness: 'unmanaged' }),
    server('dns3', 'Ibis', ready('webhook')),
  ],
  rolloutOffer: { target: TARGET, servers: ['dns3', 'dns1'], excluded: ['dns2'] },
};

test('AC-9: an offered rollout shows one panel with the target, the included servers in order and "Update all servers"; no card has an update button', async () => {
  await renderPage(OFFER);

  const p = panel(/Update to v0\.107\.61 available/);
  expect(p.textContent).toMatch(/v0\.107\.61 is available for 2 servers/);
  assertOrder(p, ['Ibis', 'Falcon']);
  expect(row(p, 'Ibis').textContent).toMatch(/webhook/i);
  expect(row(p, 'Falcon').textContent).toMatch(/docker/i);
  expect(row(p, 'Falcon').textContent).toMatch(/Origin/);
  expect(row(p, 'Ibis').textContent).not.toMatch(/Origin/);
  expect(within(p).getByRole('button', { name: 'Update all servers' })).toBeTruthy();
  expect(screen.getAllByRole('button', { name: 'Update all servers' })).toHaveLength(1);

  // The not-included server keeps the existing hint, naming its own variables.
  expect(p.textContent).toContain('DNS2_UPDATE_CONTAINER');
  expect(p.textContent).toContain('DNS2_UPDATE_URL');
  expect(p.textContent).toMatch(/same docker host/i);
  expect(p.textContent).not.toMatch(/DNS[13]_UPDATE/);

  assertNoServerUpdateButtons(['Falcon', 'Heron', 'Ibis']);
});

test('AC-9: the hint for a not-included server names that server\'s variables (dns1 -> DNS1_UPDATE_CONTAINER, DNS1_UPDATE_URL)', async () => {
  await renderPage({
    servers: [
      server('dns1', 'Falcon', { updateAvailable: TARGET, updateMethod: null, readiness: 'unmanaged' }),
      server('dns2', 'Heron', ready('adguard')),
    ],
    rolloutOffer: { target: TARGET, servers: ['dns2'], excluded: ['dns1'] },
  });

  const p = panel(/Update to v0\.107\.61 available/);
  expect(p.textContent).toMatch(/v0\.107\.61 is available for 1 server(?!s)/);
  expect(p.textContent).toContain('DNS1_UPDATE_CONTAINER');
  expect(p.textContent).toContain('DNS1_UPDATE_URL');
  expect(p.textContent).not.toContain('DNS2_UPDATE');
  expect(row(p, 'Heron').textContent).toMatch(/adguard/i);
  assertNoServerUpdateButtons(['Falcon', 'Heron']);
});

test('AC-9: "Update all servers" opens a dialog explaining the run; confirming sends POST api/actions/update-all', async () => {
  await renderPage(OFFER);

  fireEvent.click(screen.getByRole('button', { name: 'Update all servers' }));
  const dialog = await screen.findByRole('dialog');
  const text = dialog.textContent ?? '';
  expect(text).toMatch(/one (server )?at a time/i);
  expect(text).toMatch(/origin/i);
  expect(text).toMatch(/last/i);
  expect(text).toMatch(/API/);
  expect(text).toMatch(/version/i);
  expect(text).toMatch(/protection/i);
  expect(text).toMatch(/DNS answer/i);
  expect(text).toMatch(/stop/i);
  expect(text).toMatch(/unchanged|not (be )?changed/i);

  await tick();
  expect(updateAllPosts()).toHaveLength(0);

  fireEvent.click(within(dialog).getByRole('button', { name: 'Update now' }));
  await waitFor(() => expect(updateAllPosts()).toHaveLength(1));
  expect(singleUpdatePosts()).toHaveLength(0);
});

test('AC-9: cancelling the dialog closes it and sends nothing', async () => {
  await renderPage(OFFER);

  fireEvent.click(screen.getByRole('button', { name: 'Update all servers' }));
  const dialog = await screen.findByRole('dialog');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));

  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await tick();
  expect(updateAllPosts()).toHaveLength(0);
  expect(singleUpdatePosts()).toHaveLength(0);
});

// ---------------------------------------------------------------- AC-10

test('AC-10: a server waiting for its Docker image: the panel says so and there is no "Update all servers" button; with nothing to update there is no panel and "Check for updates" sends POST api/actions/update-check', async () => {
  await renderPage({
    servers: [
      server('dns1', 'Falcon', ready('adguard')),
      server('dns2', 'Heron', { updateAvailable: TARGET, updateMethod: 'docker', readiness: 'waiting' }),
    ],
    rolloutOffer: null,
  });

  const p = panel(/v0\.107\.61 has been released/);
  expect(p.textContent).toMatch(/waiting for the Docker image/i);
  expect(within(p).getAllByText(/Heron/).length).toBeGreaterThan(0);
  expect(updateAllButton()).toBeNull();
  assertNoServerUpdateButtons(['Falcon', 'Heron']);

  // Once the image is published everywhere and the run is over, nothing is left to do: the panel goes away.
  cleanup();
  vi.unstubAllGlobals();
  vi.stubGlobal('EventSource', FakeEventSource);
  calls = [];
  await renderPage({ servers: [server('dns1', 'Falcon', { version: TARGET }), server('dns2', 'Heron', { version: TARGET })] });

  expect(screen.queryAllByRole('heading', { name: PANEL_TITLES })).toHaveLength(0);
  expect(updateAllButton()).toBeNull();
  expect(document.body.textContent).not.toMatch(/waiting for the Docker image/i);
  assertNoServerUpdateButtons(['Falcon', 'Heron']);

  expect(checkPosts()).toHaveLength(0);
  fireEvent.click(screen.getAllByRole('button', { name: 'Check for updates' })[0]);
  await waitFor(() => expect(checkPosts()).toHaveLength(1));
  expect(updateAllPosts()).toHaveLength(0);
  expect(singleUpdatePosts()).toHaveLength(0);
});

// ---------------------------------------------------------------- AC-11

const RUN_SERVERS = [
  server('dns1', 'Falcon', ready('docker')),
  server('dns2', 'Heron', { version: TARGET }),
  server('dns3', 'Ibis', ready('webhook')),
];
const RUN_OFFER = { target: TARGET, servers: ['dns3', 'dns1'], excluded: [] };

function step(srv: string, name: string, state: string, extra: Record<string, unknown> = {}) {
  return { server: srv, name, method: srv === 'dns2' ? 'adguard' : srv === 'dns1' ? 'docker' : 'webhook', from: CURRENT, state, ...extra };
}

function rollout(state: string, steps: unknown[], extra: Record<string, unknown> = {}) {
  return { state, target: TARGET, startedAt: 1_700_000_000_000, steps, ...extra };
}

test('AC-11: a running rollout lists every step with its state, the checks of a verified step and the progress "Verifying (2 of 3)"', async () => {
  await renderPage({
    servers: RUN_SERVERS,
    rolloutOffer: RUN_OFFER,
    rollout: rollout('running', [
      step('dns2', 'Heron', 'done', { to: TARGET, checks: ALL_OK, passes: 3 }),
      step('dns3', 'Ibis', 'verifying', { checks: ALL_OK, passes: 2 }),
      step('dns1', 'Falcon', 'pending'),
    ]),
  });

  const p = panel(/Update to v0\.107\.61 in progress/);
  expect(p.textContent).toMatch(/Step 2 of 3/);
  expect(p.textContent).toMatch(/You can leave this page/i);
  assertOrder(p, ['Heron', 'Ibis', 'Falcon']);

  const heron = row(p, 'Heron');
  expect(heron.textContent).toMatch(/Updated and verified/);
  expect(checkMarks(heron)).toEqual(marks('passed', 'passed', 'passed', 'passed'));

  const ibis = row(p, 'Ibis');
  expect(ibis.textContent).toMatch(/Verifying \(2 of 3\)/);
  for (const n of CHECK_NAMES) expect(ibis.textContent).toContain(n);
  expect(checkMarks(ibis)).toEqual(marks('passed', 'passed', 'passed', 'passed'));

  const falcon = row(p, 'Falcon');
  expect(falcon.textContent).toMatch(/Pending/);
  expect(falcon.textContent).not.toMatch(/Updated and verified|Verifying|Skipped|Failed/);
  expect(checkMarks(falcon)).toEqual({});

  expect(updateAllButton()).toBeNull();
  assertNoServerUpdateButtons(['Falcon', 'Heron', 'Ibis']);
});

test('AC-11: a step that has just started verifying shows its checks as pending and "Verifying (0 of 3)"', async () => {
  await renderPage({
    servers: RUN_SERVERS,
    rolloutOffer: RUN_OFFER,
    rollout: rollout('running', [
      step('dns2', 'Heron', 'verifying', { checks: { api: null, version: null, protection: null, dns: null }, passes: 0 }),
      step('dns3', 'Ibis', 'pending'),
      step('dns1', 'Falcon', 'pending'),
    ]),
  });

  const p = panel(/Update to v0\.107\.61 in progress/);
  expect(p.textContent).toMatch(/Step 1 of 3/);
  const heron = row(p, 'Heron');
  expect(heron.textContent).toMatch(/Verifying \(0 of 3\)/);
  expect(checkMarks(heron)).toEqual(marks('pending', 'pending', 'pending', 'pending'));
  expect(row(p, 'Ibis').textContent).toMatch(/Pending/);
  expect(updateAllButton()).toBeNull();
});

test('AC-11: a step whose update runs shows "Updating" and no checks yet', async () => {
  await renderPage({
    servers: RUN_SERVERS,
    rolloutOffer: RUN_OFFER,
    rollout: rollout('running', [
      step('dns2', 'Heron', 'done', { to: TARGET, checks: ALL_OK, passes: 3 }),
      step('dns3', 'Ibis', 'updating'),
      step('dns1', 'Falcon', 'pending'),
    ]),
  });

  const p = panel(/Update to v0\.107\.61 in progress/);
  expect(p.textContent).toMatch(/Step 2 of 3/);
  const ibis = row(p, 'Ibis');
  expect(ibis.textContent).toMatch(/Updating/);
  expect(ibis.textContent).not.toMatch(/Verifying|Updated and verified/);
  expect(checkMarks(ibis)).toEqual({});
  expect(row(p, 'Heron').textContent).toMatch(/Updated and verified/);
  expect(row(p, 'Falcon').textContent).toMatch(/Pending/);
  expect(updateAllButton()).toBeNull();
});

test('AC-11: a failed rollout shows the error, the failed checks, the skipped steps and that the remaining servers were not changed', async () => {
  const error = 'Ibis: verification failed after 3 minutes: no DNS answer (queryA ETIMEOUT example.com)';
  await renderPage({
    servers: RUN_SERVERS,
    rolloutOffer: RUN_OFFER,
    rollout: rollout(
      'failed',
      [
        step('dns2', 'Heron', 'done', { to: TARGET, checks: ALL_OK, passes: 3 }),
        step('dns3', 'Ibis', 'failed', { error, checks: { ...ALL_OK, dns: false }, passes: 0 }),
        step('dns1', 'Falcon', 'skipped'),
      ],
      { error, finishedAt: 1_700_000_300_000 },
    ),
  });

  const p = panel(/Update to v0\.107\.61 stopped/);
  expect(p.textContent).toContain(error);
  expect(p.textContent).toMatch(/remaining servers were not changed/i);
  assertOrder(p, ['Heron', 'Ibis', 'Falcon']);
  expect(row(p, 'Heron').textContent).toMatch(/Updated and verified/);
  const ibis = row(p, 'Ibis');
  expect(ibis.textContent).toMatch(/Failed/);
  expect(checkMarks(ibis)).toEqual(marks('passed', 'passed', 'passed', 'failed'));
  const falcon = row(p, 'Falcon');
  expect(falcon.textContent).toMatch(/Skipped/);
  expect(checkMarks(falcon)).toEqual({});
  assertNoServerUpdateButtons(['Falcon', 'Heron', 'Ibis']);
});

test('AC-11: a finished rollout stays visible: "All servers run <v>" with every step updated and verified', async () => {
  await renderPage({
    servers: [server('dns1', 'Falcon', { version: TARGET }), server('dns2', 'Heron', { version: TARGET }), server('dns3', 'Ibis', { version: TARGET })],
    rolloutOffer: null,
    rollout: rollout(
      'done',
      [
        step('dns2', 'Heron', 'done', { to: TARGET, checks: ALL_OK, passes: 3 }),
        step('dns3', 'Ibis', 'done', { to: TARGET, checks: ALL_OK, passes: 3 }),
        step('dns1', 'Falcon', 'done', { to: TARGET, checks: ALL_OK, passes: 3 }),
      ],
      { finishedAt: 1_700_000_200_000 },
    ),
  });

  const p = panel(/All servers run v0\.107\.61/);
  assertOrder(p, ['Heron', 'Ibis', 'Falcon']);
  for (const n of ['Heron', 'Ibis', 'Falcon']) {
    expect(row(p, n).textContent).toMatch(/Updated and verified/);
    expect(checkMarks(row(p, n))).toEqual(marks('passed', 'passed', 'passed', 'passed'));
  }
  expect(p.textContent).not.toMatch(/remaining servers were not changed/i);
  expect(updateAllButton()).toBeNull();
  assertNoServerUpdateButtons(['Falcon', 'Heron', 'Ibis']);
});
