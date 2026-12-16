import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { App } from '../App';

// Ticket #60: the "Servers" tab of the Configuration page (`#/configuration`, the default tab; also `?tab=servers`).
// Tests run in English (app/web/src/lib/i18n.ts). Backend: GET/PATCH api/config of #59 (mocked fetch below).
//
// UI contract:
//   - The tab loads GET api/config and shows a list (role "list", accessible name "Servers") with one list item per
//     configured server, in config order, each showing the server name, its URL and its update method:
//     "AdGuard built-in" (no updateUrl/updateContainer; matched /built-in/i), "Webhook" (/webhook/i) or
//     "Docker container" (/docker/i). Each item has the buttons "Edit <name>" (/edit/i) and "Delete <name>" (/delete/i).
//   - A button "Add server" below the list; disabled when 4 servers are configured.
//   - "Edit …" / "Add server" opens the server editor: a <form> with an accessible name matching /server/i (e.g.
//     "Edit server", "Add server"); only one editor at a time. Its fields, by label (label text starts with):
//       "Name", "URL", "Username", "Password", "Update method" (native <select>, values `adguard` | `webhook` |
//       `docker`), "Webhook URL", "Webhook token" (when webhook), "Container name" (when docker); also colour and DNS
//       address (not tested here). Secret fields (Password, Webhook token) are never prefilled: empty, with the
//       placeholder "unchanged" when a value is stored; a button "Remove password" clears the stored password
//       (sends `password: null`). A "Save" button sends PATCH api/config with `servers` = the complete list: existing
//       servers by `id` (secret fields only when typed or removed), a new server without `id`.
//       When the update method changes, the other method's fields are sent as `null`.
//   - API 400 `{ errors: [{ path, message }] }`: each message is shown next to its field — the field gets
//     aria-invalid="true" and its accessible description (aria-describedby / aria-errormessage) contains the message;
//     the form keeps the entered values.
//   - Sync and origin: a <form> with an accessible name matching /sync/i (e.g. "AdGuard Home Sync", it must not match
//     /server/i) with "Sync URL", "Sync username", "Sync password" (secret field as above), "Origin" (native <select>,
//     values `auto` and the server ids), a "Remove Sync" button (then "Save" sends `sync: null`) and "Save"
//     (sends PATCH api/config with `sync` and `origin`).
//   - Deleting a server: "Delete <name>" shows an inline confirmation (a button whose name contains "Confirm", plus
//     "Cancel"), never `window.confirm`. Confirming sends PATCH api/config with `servers` without that server.

class FakeEventSource {
  static nextOverview: Json | null = null;
  onerror: ((e: Event) => void) | null = null;
  constructor(public url: string) {}
  addEventListener(type: string, cb: (e: MessageEvent) => void) {
    if (type === 'overview' && FakeEventSource.nextOverview) {
      const payload = FakeEventSource.nextOverview;
      queueMicrotask(() => cb(new MessageEvent('overview', { data: JSON.stringify(payload) })));
    }
  }
  removeEventListener() {}
  close() {}
}

type Json = Record<string, any>;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const COMMON = {
  pollInterval: 10,
  querylogPollInterval: 5,
  historyRawDays: 7,
  historyHourlyDays: 365,
  dnsProbeDomain: 'probe.example.com',
  dnsProbeInterval: 60,
  updateCheckUrl: 'https://releases.example.com/version.json',
  sessionDays: 30,
  logLevel: 'info',
};

/** GET api/config as #59 answers it: secrets replaced by `…Set` flags. */
function config(): Json {
  return {
    ...COMMON,
    servers: [
      {
        id: 'dns1',
        name: 'Alpha',
        url: 'http://192.0.2.11',
        username: 'admin1',
        color: '#199e70',
        updateUrl: 'https://hooks.example.com/dns1',
        passwordSet: true,
        updateTokenSet: true,
      },
      { id: 'dns2', name: 'Beta', url: 'http://192.0.2.12', username: 'admin2', color: '#9085e9', passwordSet: true, updateTokenSet: false },
      {
        id: 'dns3',
        name: 'Gamma',
        url: 'http://192.0.2.13',
        username: 'admin3',
        color: '#e9a385',
        updateContainer: 'adguard-gamma',
        passwordSet: true,
        updateTokenSet: false,
      },
    ],
    sync: { url: 'http://192.0.2.30:8080', username: 'syncer', passwordSet: true },
    origin: 'dns1',
  };
}

const SECRETS: Record<string, 'passwordSet' | 'updateTokenSet'> = { password: 'passwordSet', updateToken: 'updateTokenSet' };

/** Applies a PATCH like the server does (servers = complete list, null clears, secrets become flags). */
function applyPatch(state: Json, patch: Json): Json {
  const next = structuredClone(state);
  if (Array.isArray(patch.servers)) {
    const taken = patch.servers.filter((e: Json) => e.id).map((e: Json) => e.id);
    next.servers = patch.servers.map((e: Json) => {
      const base = e.id ? structuredClone(state.servers.find((s: Json) => s.id === e.id) ?? {}) : {};
      if (!e.id) {
        base.id = ['dns1', 'dns2', 'dns3', 'dns4'].find((id) => !taken.includes(id));
        taken.push(base.id);
        base.passwordSet = false;
        base.updateTokenSet = false;
      }
      for (const [k, v] of Object.entries(e)) {
        if (k in SECRETS) base[SECRETS[k]] = typeof v === 'string' && v !== '';
        else if (v === null) delete base[k];
        else base[k] = v;
      }
      return base;
    });
  }
  if ('sync' in patch) {
    if (patch.sync === null) delete next.sync;
    else {
      const sync = { passwordSet: false, ...(next.sync ?? {}) };
      for (const [k, v] of Object.entries(patch.sync as Json)) {
        if (k === 'password') sync.passwordSet = typeof v === 'string' && v !== '';
        else if (v === null) delete (sync as Json)[k];
        else (sync as Json)[k] = v;
      }
      next.sync = sync;
    }
  }
  if (typeof patch.origin === 'string') next.origin = patch.origin;
  return next;
}

const isConfig = (url: string) => /(^|\/)api\/config(\?|$)/.test(url);
const isConfigTest = (url: string) => /(^|\/)api\/config\/test(\?|$)/.test(url);
const isOverview = (url: string) => /(^|\/)api\/overview(\?|$)/.test(url);

/** Mocked backend: session check, GET/PATCH api/config, POST api/config/test, optional GET api/overview. */
function backend(
  initial: Json,
  patchAnswer?: (body: Json) => Response | undefined,
  opts?: { overview?: Json; testAnswer?: (body: Json) => Response },
) {
  let state = structuredClone(initial);
  const patches: Json[] = [];
  const tests: Json[] = [];
  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    if (/(^|\/)api\/auth\/session(\?|$)/.test(url)) {
      return Promise.resolve(json({ authRequired: false, authenticated: false, username: null, methods: { password: false, oidc: null } }));
    }
    if (isOverview(url) && opts?.overview) {
      return Promise.resolve(json(opts.overview));
    }
    if (isConfigTest(url) && method === 'POST') {
      const body = JSON.parse(String(init?.body)) as Json;
      tests.push(body);
      return Promise.resolve(opts?.testAnswer ? opts.testAnswer(body) : json({ ok: true }));
    }
    if (isConfig(url)) {
      if (method === 'GET') return Promise.resolve(json(state));
      if (method === 'PATCH') {
        const body = JSON.parse(String(init?.body)) as Json;
        patches.push(body);
        const custom = patchAnswer?.(body);
        if (custom) return Promise.resolve(custom);
        state = applyPatch(state, body);
        return Promise.resolve(json(state));
      }
    }
    return new Promise<Response>(() => undefined);
  });
  vi.stubGlobal('fetch', fetchMock);
  return { patches, tests };
}

beforeEach(() => {
  vi.stubGlobal('EventSource', FakeEventSource);
});

afterEach(() => {
  FakeEventSource.nextOverview = null;
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.location.hash = '';
});

async function openTab() {
  window.location.hash = '#/configuration';
  render(<App />);
  return screen.findByRole('list', { name: 'Servers' });
}

function items(list: HTMLElement): HTMLElement[] {
  return within(list).getAllByRole('listitem');
}

/** The list item of the server with this name (the item whose text contains it). */
async function itemFor(name: string): Promise<HTMLElement> {
  let found: HTMLElement | undefined;
  await waitFor(() => {
    found = items(screen.getByRole('list', { name: 'Servers' })).find((li) => li.textContent?.includes(name));
    expect(found, `list item for ${name}`).toBeTruthy();
  });
  return found!;
}

async function editServer(name: string): Promise<HTMLElement> {
  fireEvent.click(within(await itemFor(name)).getByRole('button', { name: /edit/i }));
  return screen.findByRole('form', { name: /server/i });
}

async function editSync(): Promise<HTMLElement> {
  fireEvent.click(screen.getByRole('button', { name: /(edit|configure) sync/i }));
  return screen.findByRole('form', { name: /sync/i });
}

function field(form: HTMLElement, label: RegExp): HTMLInputElement {
  return within(form).getByLabelText(label) as HTMLInputElement;
}

function type(form: HTMLElement, label: RegExp, value: string) {
  fireEvent.change(field(form, label), { target: { value } });
}

function save(form: HTMLElement) {
  fireEvent.click(within(form).getByRole('button', { name: /^save/i }));
}

/** Text of the elements referenced by aria-describedby / aria-errormessage. */
function describedText(el: HTMLElement): string {
  const ids = [el.getAttribute('aria-describedby'), el.getAttribute('aria-errormessage')].filter(Boolean).join(' ');
  return ids
    .split(/\s+/)
    .filter(Boolean)
    .map((id) => document.getElementById(id)?.textContent ?? '')
    .join(' ');
}

const serverEntry = (body: Json, id: string): Json | undefined => (body.servers as Json[] | undefined)?.find((e) => e.id === id);

// ---------------------------------------------------------------- AC-1

test('AC-1: the Servers tab lists servers (name, URL, update method), Sync and origin without any secret value', async () => {
  backend(config());
  const list = await openTab();

  await waitFor(() => expect(items(list)).toHaveLength(3));
  const [alpha, beta, gamma] = items(list);
  expect(alpha.textContent).toContain('Alpha');
  expect(alpha.textContent).toContain('http://192.0.2.11');
  expect(alpha.textContent).toMatch(/webhook/i);
  expect(beta.textContent).toContain('Beta');
  expect(beta.textContent).toContain('http://192.0.2.12');
  expect(beta.textContent).toMatch(/built-in/i);
  expect(gamma.textContent).toContain('Gamma');
  expect(gamma.textContent).toContain('http://192.0.2.13');
  expect(gamma.textContent).toMatch(/docker/i);

  // Sync is shown as a collapsed summary first, without open form fields.
  expect(screen.queryByRole('form', { name: /sync/i })).toBeNull();
  expect(document.body.textContent).toContain('http://192.0.2.30:8080');
  expect(document.body.textContent).toContain('syncer');
  expect(document.body.textContent).toContain('Alpha');

  const sync = await editSync();
  expect(field(sync, /^sync url/i).value).toBe('http://192.0.2.30:8080');
  expect(field(sync, /^sync username/i).value).toBe('syncer');
  const syncPassword = field(sync, /^sync password/i);
  expect(syncPassword.value).toBe('');
  expect(syncPassword.getAttribute('placeholder') ?? '').toMatch(/unchanged/i);
  expect((within(sync).getByLabelText(/^origin/i) as HTMLSelectElement).value).toBe('dns1');

  // The editor of a server with a stored password and token shows neither.
  const editor = await editServer('Alpha');
  expect(field(editor, /^name/i).value).toBe('Alpha');
  expect(field(editor, /^url/i).value).toBe('http://192.0.2.11');
  expect(field(editor, /^password/i).value).toBe('');
  expect(field(editor, /^password/i).getAttribute('placeholder') ?? '').toMatch(/unchanged/i);
  expect((within(editor).getByLabelText(/^update method/i) as HTMLSelectElement).value).toBe('webhook');
  expect(field(editor, /^webhook url/i).value).toBe('https://hooks.example.com/dns1');
  expect(field(editor, /^webhook token/i).value).toBe('');
  expect(field(editor, /^webhook token/i).getAttribute('placeholder') ?? '').toMatch(/unchanged/i);

  for (const input of document.querySelectorAll<HTMLInputElement>('input[type="password"]')) expect(input.value).toBe('');
  expect(document.body.innerHTML).not.toMatch(/passwordSet|updateTokenSet/);
});

// ---------------------------------------------------------------- AC-2

test('AC-2: adding a server sends PATCH with the new server and the list shows it', async () => {
  const cfg = config();
  cfg.servers = cfg.servers.filter((s: Json) => s.id !== 'dns2');
  const { patches } = backend(cfg);
  const list = await openTab();
  await waitFor(() => expect(items(list)).toHaveLength(2));

  const add = screen.getByRole('button', { name: /add server/i }) as HTMLButtonElement;
  expect(add.disabled).toBe(false);
  fireEvent.click(add);
  const editor = await screen.findByRole('form', { name: /server/i });
  type(editor, /^name/i, 'Delta');
  type(editor, /^url/i, 'http://192.0.2.14');
  type(editor, /^username/i, 'admin4');
  type(editor, /^password/i, 'pw-delta-Rt6y');
  save(editor);

  await waitFor(() => expect(patches).toHaveLength(1));
  const servers = patches[0].servers as Json[];
  expect(Array.isArray(servers)).toBe(true);
  expect(servers).toHaveLength(3);
  expect(servers.filter((e) => e.id).map((e) => e.id).sort()).toEqual(['dns1', 'dns3']);
  const fresh = servers.filter((e) => !e.id);
  expect(fresh).toHaveLength(1);
  expect(fresh[0]).toMatchObject({ name: 'Delta', url: 'http://192.0.2.14', username: 'admin4', password: 'pw-delta-Rt6y' });
  // Existing servers keep their stored secrets: nothing is sent for them.
  for (const e of servers.filter((x) => x.id)) {
    expect(e).not.toHaveProperty('password');
    expect(e).not.toHaveProperty('updateToken');
  }

  await waitFor(() => expect(items(screen.getByRole('list', { name: 'Servers' }))).toHaveLength(3));
  const delta = await itemFor('Delta');
  expect(delta.textContent).toContain('http://192.0.2.14');
});

test('AC-2: with 4 servers the add button is disabled', async () => {
  const cfg = config();
  cfg.servers.push({ id: 'dns4', name: 'Delta', url: 'http://192.0.2.14', color: '#e66767', passwordSet: false, updateTokenSet: false });
  const { patches } = backend(cfg);
  const list = await openTab();
  await waitFor(() => expect(items(list)).toHaveLength(4));

  const add = screen.getByRole('button', { name: /add server/i }) as HTMLButtonElement;
  expect(add.disabled).toBe(true);
  fireEvent.click(add);
  expect(screen.queryByRole('form', { name: /server/i })).toBeNull();
  expect(patches).toHaveLength(0);
});

// ---------------------------------------------------------------- AC-3

test('AC-3: editing only the name sends no password field', async () => {
  const { patches } = backend(config());
  await openTab();

  const editor = await editServer('Beta');
  type(editor, /^name/i, 'Beta renamed');
  save(editor);

  await waitFor(() => expect(patches).toHaveLength(1));
  const beta = serverEntry(patches[0], 'dns2');
  expect(beta).toBeTruthy();
  expect(beta!.name).toBe('Beta renamed');
  expect(beta).not.toHaveProperty('password');
  expect(beta).not.toHaveProperty('updateToken');
  expect((patches[0].servers as Json[]).map((e) => e.id).sort()).toEqual(['dns1', 'dns2', 'dns3']);
  for (const e of patches[0].servers as Json[]) expect(e).not.toHaveProperty('password');
  await itemFor('Beta renamed');
});

test('AC-3: "Remove" on a stored password sends password: null', async () => {
  const { patches } = backend(config());
  await openTab();

  const editor = await editServer('Beta');
  fireEvent.click(within(editor).getByRole('button', { name: /remove password/i }));
  save(editor);

  await waitFor(() => expect(patches).toHaveLength(1));
  const beta = serverEntry(patches[0], 'dns2');
  expect(beta).toBeTruthy();
  expect(beta!.password).toBeNull();
  // The other servers' passwords are not touched.
  expect(serverEntry(patches[0], 'dns1')).not.toHaveProperty('password');
  expect(serverEntry(patches[0], 'dns3')).not.toHaveProperty('password');
});

test('AC-3: editing the Sync username only sends no Sync password', async () => {
  const { patches } = backend(config());
  await openTab();

  const sync = await editSync();
  await waitFor(() => expect(field(sync, /^sync username/i).value).toBe('syncer'));
  type(sync, /^sync username/i, 'syncer2');
  save(sync);

  await waitFor(() => expect(patches).toHaveLength(1));
  expect(patches[0].sync).toMatchObject({ username: 'syncer2' });
  expect(patches[0].sync).not.toHaveProperty('password');
  await waitFor(() => expect(screen.queryByRole('form', { name: /sync/i })).toBeNull());
});

// ---------------------------------------------------------------- AC-4

test('AC-4: field errors from a 400 are shown next to their fields and the entered values stay', async () => {
  // Messages only the server can know, so client-side checks cannot pre-empt the request.
  const urlMessage = 'Points to the same AdGuard Home as Alpha';
  const usernameMessage = 'This user is not allowed for this server';
  const cfg = config();
  cfg.servers = cfg.servers.filter((s: Json) => s.id !== 'dns2');
  const { patches } = backend(cfg, (body) => {
    const i = (body.servers as Json[]).findIndex((e) => !e.id);
    return json(
      {
        errors: [
          { path: `servers[${i}].url`, message: urlMessage },
          { path: `servers[${i}].username`, message: usernameMessage },
        ],
      },
      400,
    );
  });
  const list = await openTab();
  await waitFor(() => expect(items(list)).toHaveLength(2));

  fireEvent.click(screen.getByRole('button', { name: /add server/i }));
  const editor = await screen.findByRole('form', { name: /server/i });
  type(editor, /^name/i, 'Delta');
  type(editor, /^url/i, 'http://192.0.2.14');
  type(editor, /^username/i, 'admin4');
  type(editor, /^password/i, 'pw-delta-Hk3s');
  save(editor);

  await waitFor(() => expect(patches).toHaveLength(1));
  const url = field(editor, /^url/i);
  const username = field(editor, /^username/i);
  await waitFor(() => expect(describedText(url)).toContain(urlMessage));
  expect(url.getAttribute('aria-invalid')).toBe('true');
  expect(describedText(username)).toContain(usernameMessage);
  expect(username.getAttribute('aria-invalid')).toBe('true');
  // Each message belongs to its own field only.
  expect(describedText(url)).not.toContain(usernameMessage);
  expect(describedText(username)).not.toContain(urlMessage);
  const name = field(editor, /^name/i);
  expect(name.getAttribute('aria-invalid')).not.toBe('true');

  // The form keeps the entered values and the list is unchanged.
  expect(screen.getByRole('form', { name: /server/i })).toBe(editor);
  expect(name.value).toBe('Delta');
  expect(url.value).toBe('http://192.0.2.14');
  expect(username.value).toBe('admin4');
  expect(field(editor, /^password/i).value).toBe('pw-delta-Hk3s');
  expect(items(screen.getByRole('list', { name: 'Servers' }))).toHaveLength(2);
});

test('AC-4: a field error for an existing server is shown next to that field', async () => {
  const message = 'Another server already uses this name';
  const { patches } = backend(config(), (body) => {
    const i = (body.servers as Json[]).findIndex((e) => e.id === 'dns3');
    return json({ errors: [{ path: `servers[${i}].name`, message }] }, 400);
  });
  await openTab();

  const editor = await editServer('Gamma');
  type(editor, /^name/i, 'Alpha');
  save(editor);

  await waitFor(() => expect(patches).toHaveLength(1));
  const name = field(editor, /^name/i);
  await waitFor(() => expect(describedText(name)).toContain(message));
  expect(name.getAttribute('aria-invalid')).toBe('true');
  expect(name.value).toBe('Alpha');
});

// ---------------------------------------------------------------- AC-5

test('AC-5: switching from webhook to Docker sends only the container and clears the webhook fields', async () => {
  const { patches } = backend(config());
  await openTab();

  const editor = await editServer('Alpha');
  fireEvent.change(within(editor).getByLabelText(/^update method/i), { target: { value: 'docker' } });
  type(editor, /^container name/i, 'adguard-alpha');
  save(editor);

  await waitFor(() => expect(patches).toHaveLength(1));
  const alpha = serverEntry(patches[0], 'dns1')!;
  expect(alpha.updateContainer).toBe('adguard-alpha');
  expect(alpha.updateUrl).toBeNull();
  expect(alpha.updateToken).toBeNull();
});

test('AC-5: switching from Docker to webhook sends URL and token and clears the container', async () => {
  const { patches } = backend(config());
  await openTab();

  const editor = await editServer('Gamma');
  expect((within(editor).getByLabelText(/^update method/i) as HTMLSelectElement).value).toBe('docker');
  expect(field(editor, /^container name/i).value).toBe('adguard-gamma');
  fireEvent.change(within(editor).getByLabelText(/^update method/i), { target: { value: 'webhook' } });
  type(editor, /^webhook url/i, 'https://hooks.example.com/gamma');
  type(editor, /^webhook token/i, 'tok-gamma-Vb5n');
  save(editor);

  await waitFor(() => expect(patches).toHaveLength(1));
  const gamma = serverEntry(patches[0], 'dns3')!;
  expect(gamma.updateUrl).toBe('https://hooks.example.com/gamma');
  expect(gamma.updateToken).toBe('tok-gamma-Vb5n');
  expect(gamma.updateContainer).toBeNull();
});

test('AC-5: switching to the AdGuard built-in update clears webhook and Docker fields', async () => {
  const { patches } = backend(config());
  await openTab();

  const editor = await editServer('Alpha');
  fireEvent.change(within(editor).getByLabelText(/^update method/i), { target: { value: 'adguard' } });
  save(editor);

  await waitFor(() => expect(patches).toHaveLength(1));
  const alpha = serverEntry(patches[0], 'dns1')!;
  expect(alpha.updateUrl).toBeNull();
  expect(alpha.updateToken).toBeNull();
  expect(alpha.updateContainer ?? null).toBeNull();
});

// ---------------------------------------------------------------- AC-6 (UI flow)

test('AC-6: deleting a server needs an inline confirmation, then sends PATCH without it and the list drops it', async () => {
  const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
  const { patches } = backend(config());
  const list = await openTab();
  await waitFor(() => expect(items(list)).toHaveLength(3));

  // Cancel first: nothing is sent and the server stays.
  fireEvent.click(within(await itemFor('Gamma')).getByRole('button', { name: /delete/i }));
  fireEvent.click(await screen.findByRole('button', { name: /cancel/i }));
  expect(patches).toHaveLength(0);
  expect(screen.queryByRole('button', { name: /confirm/i })).toBeNull();
  expect(items(screen.getByRole('list', { name: 'Servers' }))).toHaveLength(3);

  // Delete and confirm.
  fireEvent.click(within(await itemFor('Gamma')).getByRole('button', { name: /delete/i }));
  const confirm = await screen.findByRole('button', { name: /confirm/i });
  expect(patches).toHaveLength(0);
  fireEvent.click(confirm);

  await waitFor(() => expect(patches).toHaveLength(1));
  expect((patches[0].servers as Json[]).map((e) => e.id).sort()).toEqual(['dns1', 'dns2']);
  for (const e of patches[0].servers as Json[]) expect(e).not.toHaveProperty('password');
  await waitFor(() => expect(items(screen.getByRole('list', { name: 'Servers' }))).toHaveLength(2));
  expect(screen.getByRole('list', { name: 'Servers' }).textContent).not.toContain('Gamma');
  expect(confirmSpy).not.toHaveBeenCalled();
});

// ---------------------------------------------------------------- AC-9 (UI flow)

test('AC-9: setting Sync URL, credentials and origin sends them in one PATCH', async () => {
  const cfg = config();
  delete cfg.sync;
  cfg.origin = 'auto';
  const { patches } = backend(cfg);
  await openTab();

  expect(screen.queryByRole('form', { name: /sync/i })).toBeNull();
  const sync = await editSync();
  expect(field(sync, /^sync url/i).value).toBe('');
  type(sync, /^sync url/i, 'http://192.0.2.30:8080');
  type(sync, /^sync username/i, 'syncer');
  type(sync, /^sync password/i, 'pw-sync-Ws2a');
  fireEvent.change(within(sync).getByLabelText(/^origin/i), { target: { value: 'dns3' } });
  save(sync);

  await waitFor(() => expect(patches).toHaveLength(1));
  expect(patches[0].sync).toEqual({ url: 'http://192.0.2.30:8080', username: 'syncer', password: 'pw-sync-Ws2a' });
  expect(patches[0].origin).toBe('dns3');
  await waitFor(() => expect(screen.queryByRole('form', { name: /sync/i })).toBeNull());
  expect(document.body.textContent).toContain('http://192.0.2.30:8080');
});

test('AC-9: "Remove Sync" asks for inline confirmation and sends sync: null', async () => {
  const { patches } = backend(config());
  await openTab();

  // Cancel first: nothing is sent.
  fireEvent.click(screen.getByRole('button', { name: /remove sync/i }));
  fireEvent.click(await screen.findByRole('button', { name: /cancel/i }));
  expect(patches).toHaveLength(0);

  // Remove and confirm.
  fireEvent.click(screen.getByRole('button', { name: /remove sync/i }));
  fireEvent.click(await screen.findByRole('button', { name: /confirm/i }));

  await waitFor(() => expect(patches).toHaveLength(1));
  expect(patches[0].sync).toBeNull();
});

test('Sync connection test uses stored password unless removed or replaced', async () => {
  const { tests } = backend(config());
  await openTab();

  const sync = await editSync();
  const testBtn = () => within(sync).getByRole('button', { name: /test connection/i });

  // With stored password left untouched: sends useStoredPassword: true.
  fireEvent.click(testBtn());
  await waitFor(() => expect(tests).toHaveLength(1));
  expect(tests[0]).toEqual({ kind: 'sync', url: 'http://192.0.2.30:8080', username: 'syncer', useStoredPassword: true });

  // After toggling "Remove password": does not send useStoredPassword.
  fireEvent.click(within(sync).getByRole('button', { name: /remove password/i }));
  fireEvent.click(testBtn());
  await waitFor(() => expect(tests).toHaveLength(2));
  expect(tests[1]).toEqual({ kind: 'sync', url: 'http://192.0.2.30:8080', username: 'syncer' });

  // After keeping password and typing a new one: sends the typed password without useStoredPassword.
  fireEvent.click(within(sync).getByRole('button', { name: /keep password/i }));
  type(sync, /^sync password/i, 'pw-new-sync');
  fireEvent.click(testBtn());
  await waitFor(() => expect(tests).toHaveLength(3));
  expect(tests[2]).toEqual({ kind: 'sync', url: 'http://192.0.2.30:8080', username: 'syncer', password: 'pw-new-sync' });
});

test('Sync summary shows live status from overview and header shows app version', async () => {
  FakeEventSource.nextOverview = {
    updatedAt: Date.now(),
    version: '2.2.0',
    originId: 'dns1',
    servers: [],
    rolloutOffer: null,
    rollout: null,
    combined: {},
    sync: { configured: true, reachable: true, running: false, error: null, lastSyncAt: null, origin: null, replicas: [] },
    drift: { checkedAt: Date.now(), differences: 0 },
    alerts: [],
  };
  backend(config());
  await openTab();

  await waitFor(() => expect(document.body.textContent).toContain('Connected'));
  expect(document.body.textContent).toContain('v2.2.0');
  expect(screen.queryByRole('form', { name: /sync/i })).toBeNull();
});
