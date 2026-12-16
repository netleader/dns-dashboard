// Starts the server in watch mode for development (npm run dev:server). The dev data directory is app/.data unless
// DATA_DIR is set. The default is applied here instead of in the npm script, so the script runs in every shell.
// Run: npm run dev:server (from app/)
import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const appDir = fileURLToPath(new URL('..', import.meta.url));
const dataDir = process.env.DATA_DIR?.trim();
const env = { ...process.env, DATA_DIR: dataDir ? resolve(dataDir) : join(appDir, '.data') };

const child = spawn(process.execPath, ['--watch', 'src/index.ts'], {
  cwd: join(appDir, 'server'),
  env,
  stdio: 'inherit',
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => child.kill(signal));
}
child.on('exit', (code, signal) => {
  process.exit(code ?? (signal ? 1 : 0));
});
