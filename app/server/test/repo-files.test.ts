import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

// Ticket #63: static checks on the deployment files and the documentation.
// Decisions recorded on the ticket:
//   compose.yaml: only Docker basics (image, container_name, restart, `environment: TZ`, the volume
//     dns-dashboard-data:/data, network/labels or a port mapping, the commented-out Docker socket mount + group_add).
//     No other environment variable (not even commented out), no `secrets`, no `${…}` interpolation.
//   The repo-root `.env.example` and `app/.env.example` are removed (`npm run dev:seed` replaces the latter).
//   README.md: "start the container, open it, finish the setup"; no environment variable table except TZ; the
//     Docker-socket section stays; a section "Upgrading to 2.0" (run the setup again, history in /data is kept,
//     re-enter the servers in the same order to keep their history).

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const read = (path: string) => readFileSync(`${ROOT}${path}`, 'utf8');

/** Former configuration variables; none of them may appear in compose.yaml any more. */
const OLD_VARIABLE = /\b(DNS\{?n?\d?\}?_[A-Z_]+|SYNC_(URL|USERNAME|PASSWORD)|ORIGIN|AUTH_[A-Z_]+|OIDC_[A-Z_]+|PUBLIC_URL|SESSION_DAYS|POLL_INTERVAL|QUERYLOG_POLL_INTERVAL|HISTORY_(RAW|HOURLY)_DAYS|DNS_PROBE_[A-Z_]+|UPDATE_CHECK_URL|DOCKER_HOST|LOG_LEVEL|[A-Z_]+_FILE)\b/;

/** compose.yaml without comment lines and trailing comments. */
function composeCode(): string[] {
  return read('compose.yaml')
    .split(/\r?\n/)
    .filter((l) => !/^\s*#/.test(l))
    .map((l) => l.replace(/\s+#.*$/, ''))
    .filter((l) => l.trim() !== '');
}

/** The variable names of every `environment:` block (map form `KEY: value` and list form `- KEY=value`). */
function environmentNames(code: string[]): string[][] {
  const blocks: string[][] = [];
  for (let i = 0; i < code.length; i++) {
    const m = /^(\s*)environment:\s*(.*)$/.exec(code[i]);
    if (!m) continue;
    const indent = m[1].length;
    const names: string[] = [];
    if (m[2].trim() !== '') names.push(`inline:${m[2].trim()}`);
    for (let j = i + 1; j < code.length; j++) {
      const line = code[j];
      const lineIndent = /^(\s*)/.exec(line)![1].length;
      if (lineIndent <= indent) break;
      const entry = /^\s*(?:-\s*)?["']?([A-Za-z_][A-Za-z0-9_]*)["']?\s*[:=]/.exec(line);
      names.push(entry ? entry[1] : `unparsed:${line.trim()}`);
    }
    blocks.push(names);
  }
  return blocks;
}

// ---------------------------------------------------------------- AC-4

test('AC-4: compose.yaml has exactly one environment block, its only variable is TZ, and the Docker basics stay', () => {
  const blocks = environmentNames(composeCode());
  assert.equal(blocks.length, 1, `expected one environment block, got ${blocks.length}: ${JSON.stringify(blocks)}`);
  assert.deepEqual(blocks[0], ['TZ'], `the only environment variable must be TZ, got ${JSON.stringify(blocks[0])}`);

  // The Docker basics stay: image, restart, data volume and the commented-out socket mount with group_add.
  const text = read('compose.yaml');
  const code = composeCode().join('\n');
  assert.match(code, /image:\s*ghcr\.io\/netleader\/dns-dashboard/);
  assert.match(code, /restart:\s*\S+/);
  assert.match(code, /-\s*dns-dashboard-data:\/data\b/, 'the data volume stays mounted on /data');
  assert.match(text, /^\s*#.*\/var\/run\/docker\.sock:\/var\/run\/docker\.sock/m, 'the socket mount stays, commented out');
  assert.match(text, /^\s*#\s*group_add:/m, 'group_add stays, commented out');
  assert.doesNotMatch(code, /docker\.sock/, 'the socket is not mounted by default');
});

test('AC-4: compose.yaml has no secrets and no ${…} interpolation, and names no former variable even in comments', () => {
  const code = composeCode();
  const secrets = code.filter((l) => /^\s*secrets\s*:/.test(l));
  assert.deepEqual(secrets, [], 'no `secrets` section (top level or per service)');
  const interpolated = code.filter((l) => /\$\{[^}]*\}|\$[A-Za-z_]/.test(l));
  assert.deepEqual(interpolated, [], 'no ${…} interpolation');
  assert.ok(!read('compose.yaml').includes('/run/secrets'), 'no Docker secret paths');

  const mentions = read('compose.yaml')
    .split(/\r?\n/)
    .filter((l) => OLD_VARIABLE.test(l));
  assert.deepEqual(mentions, [], 'former configuration variables are configured in the web UI now');
});

test('AC-4: the repo-root .env.example is removed (no .env any more)', () => {
  assert.equal(existsSync(`${ROOT}.env.example`), false, '.env.example must be removed');
});

// ---------------------------------------------------------------- AC-5 (files)

test('AC-5: app/.env.example is removed; npm run dev:seed replaces it', () => {
  assert.equal(existsSync(`${ROOT}app/.env.example`), false, 'app/.env.example must be removed');
  const scripts = (JSON.parse(read('app/package.json')) as { scripts?: Record<string, string> }).scripts ?? {};
  assert.equal(typeof scripts['dev:seed'], 'string', 'app/package.json needs a dev:seed script');
  assert.equal(typeof scripts.mock, 'string', 'npm run mock stays');
});

// ---------------------------------------------------------------- AC-6

/** The README's markdown table rows (lines starting with a pipe). */
function tableRows(md: string): string[] {
  return md.split(/\r?\n/).filter((l) => /^\s*\|/.test(l));
}

/** The text of the section whose heading matches, up to the next heading of the same or a higher level. */
function section(md: string, heading: RegExp): string | undefined {
  const lines = md.split(/\r?\n/);
  const start = lines.findIndex((l) => /^#{1,6}\s/.test(l) && heading.test(l));
  if (start < 0) return undefined;
  const level = /^(#+)/.exec(lines[start])![1].length;
  const end = lines.findIndex((l, i) => i > start && new RegExp(`^#{1,${level}}\\s`).test(l));
  return lines.slice(start, end < 0 ? undefined : end).join('\n');
}

test('AC-6: the README has no environment variable table except TZ', () => {
  const md = read('README.md');
  const variables = tableRows(md)
    .flatMap((row) => [...row.matchAll(/`([^`]+)`/g)].map((m) => m[1]))
    .filter((v) => /^[A-Z][A-Z0-9_{}n]*$/.test(v) && /[A-Z]{2}/.test(v));
  const notTz = [...new Set(variables)].filter((v) => v !== 'TZ');
  assert.deepEqual(notTz, [], `tables may only list TZ as an environment variable, found: ${notTz.join(', ')}`);
  assert.match(md, /`TZ`/, 'TZ stays documented');
  assert.ok(!md.includes('.env.example'), 'the README no longer refers to .env.example');
  assert.ok(!/<VAR>_FILE|_FILE=/.test(md), 'the README no longer documents the <VAR>_FILE mechanism');
});

test('AC-6: the README describes starting the container and finishing the setup in the web UI', () => {
  const md = read('README.md');
  const start = section(md, /quick start|getting started|installation/i);
  assert.ok(start, 'the README has a quick start section');
  assert.match(start, /docker compose up/, 'quick start: start the container');
  assert.match(start, /setup/i, 'quick start: finish the setup in the browser');
  assert.match(start, /\b(browser|web UI|open)\b/i, 'quick start: open the dashboard');
  assert.ok(!/\.env\b/.test(start), 'quick start needs no .env file');
  assert.match(md, /Configuration/, 'the README points to the Configuration page');
  // The Docker-socket section stays.
  assert.match(md, /group_add/);
  assert.match(md, /\/var\/run\/docker\.sock/);
  // Development uses the seed script instead of a .env file.
  assert.match(md, /npm run dev:seed/);
});

test('AC-6: the README has an "Upgrading to 2.0" section: setup again, history in /data kept, same server order', () => {
  const md = read('README.md');
  const upgrade = section(md, /Upgrading to 2\.0/);
  assert.ok(upgrade, 'the README needs a section "Upgrading to 2.0"');
  assert.match(upgrade, /setup/i, 'run the setup again');
  assert.match(upgrade, /\/data/, 'the history in /data is kept');
  assert.match(upgrade, /history/i);
  assert.match(upgrade, /order/i, 're-enter the servers in the same order to keep their history');
});

// ---------------------------------------------------------------- Ticket #71, AC-2
// `npm run dev:server` (in app/) must work without POSIX shell syntax (Windows shells): no `${VAR:-default}`
// expansion and no inline `VAR=value` assignment in the script. The dev default data dir stays `app/.data`, and
// DATA_DIR still overrides it. How the default is applied (a small Node launcher, the server's dev entry, …) is up to
// the implementation; the test starts the real script and checks where the server creates its config.db.

const APP_DIR = join(ROOT, 'app');
const DEV_DATA_DB = join(APP_DIR, '.data', 'config.db');
const DEV_START_TIMEOUT_MS = 30_000;

const devCleanups: Array<() => Promise<void> | void> = [];
after(async () => {
  for (const c of devCleanups.splice(0).reverse()) await c();
});

async function freePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address() as AddressInfo;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

/** ctime of a file (ns), or undefined when it does not exist. Opening the store chmods config.db, which bumps it. */
function ctimeOf(file: string): bigint | undefined {
  return existsSync(file) ? statSync(file, { bigint: true }).ctimeNs : undefined;
}

/**
 * Runs `npm run dev:server` in app/ with a minimal environment (no DATA_DIR unless given) until /healthz answers,
 * then stops the whole process group and returns the output.
 */
async function runDevServer(extra: Record<string, string>): Promise<string> {
  const port = await freePort();
  const env: Record<string, string> = { PATH: process.env.PATH ?? '', PORT: String(port), TZ: 'Europe/Berlin', ...extra };
  for (const k of ['HOME', 'TMPDIR', 'USERPROFILE', 'APPDATA', 'SystemRoot']) if (process.env[k]) env[k] = process.env[k]!;
  const child = spawn('npm', ['run', 'dev:server'], { cwd: APP_DIR, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout!.setEncoding('utf8').on('data', (d: string) => (output += d));
  child.stderr!.setEncoding('utf8').on('data', (d: string) => (output += d));
  const closed = new Promise<void>((resolve) => child.on('close', () => resolve()));
  let exited = false;
  void closed.then(() => (exited = true));
  const killGroup = (signal: NodeJS.Signals) => {
    try {
      process.kill(-child.pid!, signal);
    } catch {
      // already gone
    }
  };
  const stop = async () => {
    killGroup('SIGTERM');
    const timer = setTimeout(() => killGroup('SIGKILL'), 10_000);
    if (!exited) await closed;
    clearTimeout(timer);
    killGroup('SIGKILL');
  };
  devCleanups.push(stop);

  const deadline = Date.now() + DEV_START_TIMEOUT_MS;
  try {
    for (;;) {
      if (exited) assert.fail(`npm run dev:server exited instead of starting (code ${child.exitCode}): ${output}`);
      try {
        const res = await fetch(`http://127.0.0.1:${port}/healthz`, { signal: AbortSignal.timeout(1_000) });
        if (res.ok) break;
      } catch {
        // not listening yet
      }
      if (Date.now() > deadline) assert.fail(`npm run dev:server did not answer /healthz within ${DEV_START_TIMEOUT_MS} ms: ${output}`);
      await delay(100);
    }
  } finally {
    await stop();
  }
  return output;
}

test('AC-2: dev:server has no POSIX shell syntax, uses app/.data without DATA_DIR and still honours DATA_DIR', async () => {
  const devDataExisted = existsSync(join(APP_DIR, '.data'));
  if (!devDataExisted) devCleanups.push(() => rmSync(join(APP_DIR, '.data'), { recursive: true, force: true }));

  // DATA_DIR overrides the default: the store is created there, app/.data is left alone.
  const override = mkdtempSync(join(tmpdir(), 'dns-dashboard-dev-server-test-'));
  devCleanups.push(() => rmSync(override, { recursive: true, force: true }));
  const before = ctimeOf(DEV_DATA_DB);
  let output = await runDevServer({ DATA_DIR: override });
  assert.ok(existsSync(join(override, 'config.db')), `with DATA_DIR the store must be created there. Output: ${output}`);
  assert.equal(ctimeOf(DEV_DATA_DB), before, `with DATA_DIR set, app/.data/config.db must not be opened. Output: ${output}`);

  // Without DATA_DIR the dev default is app/.data (created when missing, opened when present).
  output = await runDevServer({});
  const opened = ctimeOf(DEV_DATA_DB);
  assert.ok(opened !== undefined, `without DATA_DIR the store must be created in app/.data. Output: ${output}`);
  if (before !== undefined) assert.ok(opened > before, `without DATA_DIR app/.data/config.db must be opened. Output: ${output}`);

  // The script itself contains no POSIX parameter expansion and no inline VAR=value assignment.
  const scripts = (JSON.parse(read('app/package.json')) as { scripts?: Record<string, string> }).scripts ?? {};
  const script = scripts['dev:server'];
  assert.equal(typeof script, 'string', 'app/package.json keeps a dev:server script');
  assert.doesNotMatch(script, /\$\{[^}]*:-[^}]*\}/, `dev:server must not use \${VAR:-default}: ${script}`);
  assert.doesNotMatch(script, /\$\{/, `dev:server must not use \${…} parameter expansion: ${script}`);
  assert.doesNotMatch(
    script,
    /(^|[\s;&|(])[A-Za-z_][A-Za-z0-9_]*=/,
    `dev:server must not assign an environment variable inline (VAR=value): ${script}`,
  );
});
