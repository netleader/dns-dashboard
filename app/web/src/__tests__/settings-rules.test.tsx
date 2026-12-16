import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { App } from '../App';
import { SETTINGS_TABS } from '../pages/Settings';

// Ticket #28, AC-4: "Custom rules" settings tab.
// Contract assumed (en strings from lib/i18n.ts):
//   - SETTINGS_TABS entry with id 'rules' and label 'Custom rules' (route #/settings?tab=rules).
//   - Tab panel holds one <textarea> with the rules joined by '\n', loaded via GET api/settings/rules.
//   - Text 'Unsaved changes' is shown while the textarea differs from the loaded state.
//   - Buttons 'Save' (PUT api/settings/rules, JSON body { rules: value.split('\n') }) and 'Reset'.

class FakeEventSource {
  onerror: ((e: Event) => void) | null = null;
  constructor(public url: string) {}
  addEventListener() {}
  removeEventListener() {}
  close() {}
}

const LOADED = ['||ads.example^', '', '! keep this comment', '@@||ok.example^'];

interface Req {
  url: string;
  method: string;
  body: unknown;
}

let requests: Req[] = [];

const isRules = (url: string) => /(^|\/)api\/settings\/rules$/.test(url);

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

beforeEach(() => {
  requests = [];
  vi.stubGlobal('EventSource', FakeEventSource);
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      requests.push({ url, method, body });
      // Ticket #46: the app asks GET api/auth/session first; "no auth configured" lets the dashboard render (#56: with `methods`).
      if (/(^|\/)api\/auth\/session(\?|$)/.test(url)) {
        return Promise.resolve(json({ authRequired: false, authenticated: false, username: null, methods: { password: false, oidc: null } }));
      }
      if (isRules(url) && method === 'GET') return Promise.resolve(json({ rules: LOADED }));
      if (isRules(url) && method === 'PUT') {
        return Promise.resolve(json({ results: [{ server: 'dns1', name: 'DNS1', ok: true }], synced: true, syncError: null }));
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

async function openRulesTab() {
  window.location.hash = '#/settings?tab=rules';
  render(<App />);
  const panel = await screen.findByRole('tabpanel');
  const textarea = (await within(panel).findByRole('textbox')) as HTMLTextAreaElement;
  expect(textarea.tagName).toBe('TEXTAREA');
  await waitFor(() => expect(textarea.value).toBe(LOADED.join('\n')));
  return { panel: within(panel), textarea };
}

const rulesPuts = () => requests.filter((r) => isRules(r.url) && r.method === 'PUT');

test('AC-4: the Settings registry has a "Custom rules" tab shown in the tab bar', async () => {
  const tab = SETTINGS_TABS.find((t) => t.id === 'rules');
  expect(tab?.label).toBe('Custom rules');

  window.location.hash = '#/settings?tab=rules';
  render(<App />);
  await screen.findByRole('navigation'); // dashboard rendered once the session check answered
  const tablist = within(screen.getByRole('main')).getByRole('tablist');
  const rulesTab = within(tablist).getByRole('tab', { name: 'Custom rules' });
  expect(rulesTab.getAttribute('aria-selected')).toBe('true');
});

test('AC-4: the textarea is loaded from GET api/settings/rules and shows no unsaved marker', async () => {
  const { panel } = await openRulesTab();
  expect(requests.some((r) => isRules(r.url) && r.method === 'GET')).toBe(true);
  expect(panel.queryByText('Unsaved changes')).toBeNull();
  expect(rulesPuts()).toEqual([]);
});

test('AC-4: editing the textarea marks unsaved changes', async () => {
  const { panel, textarea } = await openRulesTab();
  fireEvent.change(textarea, { target: { value: `${LOADED.join('\n')}\n||new.example^` } });
  expect(await panel.findByText('Unsaved changes')).toBeTruthy();
  // Editing alone sends nothing.
  expect(rulesPuts()).toEqual([]);
});

test('AC-4: saving sends a PUT with the edited lines (empty lines and order kept) and clears the marker', async () => {
  const { panel, textarea } = await openRulesTab();
  const edited = ['||new.example^', '||ads.example^', '', '', '@@||ok.example^'];
  fireEvent.change(textarea, { target: { value: edited.join('\n') } });
  await panel.findByText('Unsaved changes');

  fireEvent.click(panel.getByRole('button', { name: 'Save' }));

  await waitFor(() => expect(rulesPuts()).toHaveLength(1));
  expect(rulesPuts()[0].body).toEqual({ rules: edited });
  await waitFor(() => expect(panel.queryByText('Unsaved changes')).toBeNull());
  expect(textarea.value).toBe(edited.join('\n'));
});

test('AC-4: reset restores the loaded rules and removes the unsaved marker without sending a PUT', async () => {
  const { panel, textarea } = await openRulesTab();
  fireEvent.change(textarea, { target: { value: 'something else entirely' } });
  await panel.findByText('Unsaved changes');

  fireEvent.click(panel.getByRole('button', { name: 'Reset' }));

  await waitFor(() => expect(textarea.value).toBe(LOADED.join('\n')));
  expect(panel.queryByText('Unsaved changes')).toBeNull();
  expect(rulesPuts()).toEqual([]);
});
