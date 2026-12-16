import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { App } from '../App';

// Ticket #62: the "Advanced" tab of the Configuration page (`#/configuration?tab=advanced`), English strings.
// API contract (see app/server/test/config-advanced.test.ts):
//   GET api/config -> { source, servers, origin, ..., <advanced option>?, defaults: { <all 9 options>: <default> } }.
//     An advanced option that is not stored is absent from the body; `defaults` holds every default.
//   PATCH api/config with ONLY the changed options; "Reset to default" sends the option as `null`.
//     Numbers are sent as JSON numbers. A 400 answers { errors: [{ path, message }] } (path = option name).
// UI contract:
//   Every option is a group (role "group", e.g. a fieldset with legend) whose accessible name starts with its label:
//     "Poll interval", "Query log poll interval", "Raw history", "Hourly history", "DNS probe domain",
//     "DNS probe interval", "Update check URL", "Docker host", "Log level" (case-insensitive; units may follow).
//   Each group contains one form control (input or select) showing the current value. When the option is not set,
//     the control shows the default (as its value, or as the placeholder of an empty input) and the group shows a
//     marker with exactly the text "Default"; there is no enabled "Reset to default" button then.
//     When the option is set, the group has no "Default" marker and a "Reset to default" button.
//   "Reset to default" switches the field back to the default display; a "Save" button in the tab panel sends the
//     PATCH. A field error from the API is shown inside that option's group and the control gets aria-invalid="true".

class FakeEventSource {
  onerror: ((e: Event) => void) | null = null;
  constructor(public url: string) {}
  addEventListener() {}
  removeEventListener() {}
  close() {}
}

const DEFAULTS = {
  pollInterval: 10,
  querylogPollInterval: 5,
  historyRawDays: 7,
  historyHourlyDays: 365,
  dnsProbeDomain: 'example.com',
  dnsProbeInterval: 60,
  updateCheckUrl: 'https://static.adtidy.org/adguardhome/release/version.json',
  dockerHost: 'unix:///var/run/docker.sock',
  logLevel: 'warn',
};
type Option = keyof typeof DEFAULTS;

const LABELS: Record<Option, RegExp> = {
  pollInterval: /^poll interval/i,
  querylogPollInterval: /^query ?log poll interval/i,
  historyRawDays: /^raw history/i,
  historyHourlyDays: /^hourly history/i,
  dnsProbeDomain: /^dns probe domain/i,
  dnsProbeInterval: /^dns probe interval/i,
  updateCheckUrl: /^update check url/i,
  dockerHost: /^docker host/i,
  logLevel: /^log level/i,
};

const BASE = {
  source: 'store',
  servers: [{ id: 'dns1', name: 'Alpha', url: 'http://192.0.2.11', color: '#199e70', passwordSet: false, updateTokenSet: false }],
  origin: 'auto',
  defaults: DEFAULTS,
};

interface Patch {
  url: string;
  body: Record<string, unknown>;
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const urlOf = (input: RequestInfo | URL) => (typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);

/** Mocked backend: session (no auth), GET/PATCH api/config; every other request stays pending. */
function backend(config: Record<string, unknown>, patchAnswer: (body: Record<string, unknown>) => Response) {
  const patches: Patch[] = [];
  let current = config;
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = urlOf(input);
      const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
      if (/(^|\/)api\/auth\/session(\?|$)/.test(url)) {
        return Promise.resolve(json({ authRequired: false, authenticated: false, username: null, methods: { password: false, oidc: null } }));
      }
      if (/(^|\/)api\/config(\?|$)/.test(url)) {
        if (method === 'GET') return Promise.resolve(json(current));
        if (method === 'PATCH') {
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          patches.push({ url, body });
          const res = patchAnswer(body);
          if (res.ok) {
            const next: Record<string, unknown> = { ...current };
            for (const [k, v] of Object.entries(body)) {
              if (v === null) delete next[k];
              else next[k] = v;
            }
            current = next;
            return Promise.resolve(json(current));
          }
          return Promise.resolve(res);
        }
      }
      return new Promise<Response>(() => undefined);
    }),
  );
  return { patches };
}

beforeEach(() => {
  vi.stubGlobal('EventSource', FakeEventSource);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.location.hash = '';
});

async function openAdvanced() {
  window.location.hash = '#/configuration?tab=advanced';
  render(<App />);
  await screen.findByRole('navigation');
  expect(screen.getByRole('tab', { name: 'Advanced' }).getAttribute('aria-selected')).toBe('true');
  await screen.findByRole('group', { name: LABELS.pollInterval });
}

function group(option: Option): HTMLElement {
  return screen.getByRole('group', { name: LABELS[option] });
}

function control(option: Option): HTMLInputElement | HTMLSelectElement {
  const controls = group(option).querySelectorAll<HTMLInputElement | HTMLSelectElement>('input, select');
  expect(controls.length, `${option}: exactly one form control`).toBe(1);
  return controls[0];
}

function resetButton(option: Option): HTMLButtonElement | null {
  return within(group(option)).queryByRole('button', { name: /reset to default/i }) as HTMLButtonElement | null;
}

function defaultMarker(option: Option): HTMLElement | null {
  return within(group(option)).queryByText(/^\s*default\s*$/i);
}

function expectShowsDefault(option: Option) {
  const c = control(option);
  const def = String(DEFAULTS[option]);
  const shown = c.value === def || (c.value === '' && 'placeholder' in c && c.placeholder.includes(def));
  expect(shown, `${option} must show its default "${def}" (value "${c.value}")`).toBe(true);
  expect(defaultMarker(option), `${option} must be marked as default`).not.toBeNull();
  const reset = resetButton(option);
  expect(reset === null || reset.disabled, `${option}: no enabled "Reset to default" while unset`).toBe(true);
}

function expectShowsValue(option: Option, value: string | number) {
  expect(control(option).value).toBe(String(value));
  expect(defaultMarker(option), `${option} is set and must not be marked as default`).toBeNull();
  const reset = resetButton(option);
  expect(reset, `${option}: "Reset to default" button`).not.toBeNull();
  expect(reset!.disabled).toBe(false);
}

function saveButton(): HTMLElement {
  return within(screen.getByRole('tabpanel')).getByRole('button', { name: /^save/i });
}

test('AC-1: the Advanced tab shows every option with its current value, or the default marked as default', async () => {
  backend(
    { ...BASE, pollInterval: 20, dnsProbeDomain: 'probe.example.com', dockerHost: 'tcp://192.0.2.40:2375', logLevel: 'debug' },
    () => json({}),
  );
  await openAdvanced();

  expectShowsValue('pollInterval', 20);
  expectShowsValue('dnsProbeDomain', 'probe.example.com');
  expectShowsValue('dockerHost', 'tcp://192.0.2.40:2375');
  expectShowsValue('logLevel', 'debug');

  expectShowsDefault('querylogPollInterval');
  expectShowsDefault('historyRawDays');
  expectShowsDefault('historyHourlyDays');
  expectShowsDefault('dnsProbeInterval');
  expectShowsDefault('updateCheckUrl');
});

test('AC-1: with every option set none is marked as default', async () => {
  const values = {
    pollInterval: 30,
    querylogPollInterval: 8,
    historyRawDays: 14,
    historyHourlyDays: 400,
    dnsProbeDomain: 'probe.example.com',
    dnsProbeInterval: 120,
    updateCheckUrl: 'https://releases.example.com/version.json',
    dockerHost: 'unix:///run/docker.sock',
    logLevel: 'error',
  };
  backend({ ...BASE, ...values }, () => json({}));
  await openAdvanced();
  for (const [option, value] of Object.entries(values)) expectShowsValue(option as Option, value);
});

test('AC-2: a 400 from the API shows each message at its field', async () => {
  const dockerMessage = 'Must be unix:///path or tcp://host:port (server check 7f3a)';
  const pollMessage = 'Must be an integer between 3 and 300 (server check 91c2)';
  const { patches } = backend({ ...BASE }, () =>
    json(
      {
        errors: [
          { path: 'dockerHost', message: dockerMessage },
          { path: 'pollInterval', message: pollMessage },
        ],
      },
      400,
    ),
  );
  await openAdvanced();

  fireEvent.change(control('pollInterval'), { target: { value: '30' } });
  fireEvent.change(control('dockerHost'), { target: { value: 'tcp://192.0.2.50:2375' } });
  fireEvent.click(saveButton());

  await waitFor(() => expect(patches).toHaveLength(1));
  expect(patches[0].body).toEqual({ pollInterval: 30, dockerHost: 'tcp://192.0.2.50:2375' });

  expect(await within(group('dockerHost')).findByText(literal(dockerMessage))).toBeTruthy();
  expect(within(group('pollInterval')).getByText(literal(pollMessage))).toBeTruthy();
  expect(control('dockerHost').getAttribute('aria-invalid')).toBe('true');
  expect(control('pollInterval').getAttribute('aria-invalid')).toBe('true');

  // Each message only at its own field; untouched fields are not marked invalid.
  expect(within(group('pollInterval')).queryByText(literal(dockerMessage))).toBeNull();
  expect(within(group('dockerHost')).queryByText(literal(pollMessage))).toBeNull();
  expect(control('logLevel').getAttribute('aria-invalid')).not.toBe('true');
  // The entered values stay in the form for correction.
  expect(control('dockerHost').value).toBe('tcp://192.0.2.50:2375');
});

test('AC-5: "Reset to default" and save removes the stored value and the default is shown', async () => {
  const { patches } = backend({ ...BASE, pollInterval: 20, historyRawDays: 30 }, () => json({}));
  await openAdvanced();
  expectShowsValue('pollInterval', 20);

  fireEvent.click(resetButton('pollInterval')!);
  // Only the form changes until the user saves.
  expectShowsDefault('pollInterval');
  expect(patches).toHaveLength(0);

  fireEvent.click(saveButton());
  await waitFor(() => expect(patches).toHaveLength(1));
  expect(patches[0].body).toEqual({ pollInterval: null });

  // After the save the field still shows the default, the other stored value is unchanged.
  await waitFor(() => expectShowsDefault('pollInterval'));
  expectShowsValue('historyRawDays', 30);
});

/** Matches `s` literally anywhere in a text (the UI may add a prefix such as the field name). */
function literal(s: string): RegExp {
  return new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
}
