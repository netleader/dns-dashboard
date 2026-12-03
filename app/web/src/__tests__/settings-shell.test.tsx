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

beforeEach(() => {
  vi.stubGlobal('EventSource', FakeEventSource);
  // No backend in tests: every request stays pending, so pages render their loading state.
  vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => undefined)));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.location.hash = '';
});

function navLinks() {
  return within(screen.getByRole('navigation')).getAllByRole('link');
}

test('AC-6: opening #settings activates the "Settings" navigation entry', () => {
  window.location.hash = '#settings';
  render(<App />);

  const settings = within(screen.getByRole('navigation')).getByRole('link', { name: 'Settings' });
  expect(settings.getAttribute('href')).toBe('#/settings');
  expect(settings.getAttribute('aria-current')).toBe('page');

  // Exactly one entry is active: the Settings one.
  const active = navLinks().filter((a) => a.getAttribute('aria-current') === 'page');
  expect(active).toEqual([settings]);
});

test('AC-6: the Settings page shows a tab bar', () => {
  window.location.hash = '#settings';
  render(<App />);

  const main = screen.getByRole('main');
  const tablists = within(main).getAllByRole('tablist');
  expect(tablists).toHaveLength(1);
  // An empty tab list is allowed; any tabs present must be proper tab elements.
  for (const tab of within(tablists[0]).queryAllByRole('tab')) expect(tab.textContent?.trim()).not.toBe('');
});

test('AC-6: on another page the Settings entry is present but not active and no settings tab bar is shown', () => {
  window.location.hash = '#/overview';
  render(<App />);

  const nav = within(screen.getByRole('navigation'));
  const settings = nav.getByRole('link', { name: 'Settings' });
  expect(settings.getAttribute('aria-current')).toBeNull();
  expect(nav.getByRole('link', { name: 'Overview' }).getAttribute('aria-current')).toBe('page');
  expect(within(screen.getByRole('main')).queryByRole('tablist')).toBeNull();
});
