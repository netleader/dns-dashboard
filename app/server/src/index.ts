import { ConfigError, buildApp, dataDirFrom } from './app.ts';
import { errorMessage } from './http.ts';
import { legacyEnvSet } from './legacy-env.ts';
import { redactUrl } from './redact.ts';

const env = process.env;
const ignored = legacyEnvSet(env);
if (ignored.length > 0) {
  console.warn(
    `Ignoring environment variables that no longer configure the dashboard: ${ignored.join(', ')}. Configure it in the web UI (first-run setup, then the Configuration page).`,
  );
}
let built: Awaited<ReturnType<typeof buildApp>>;
try {
  built = await buildApp({ env, dataDir: dataDirFrom(env) });
} catch (err) {
  if (!(err instanceof ConfigError)) throw err;
  console.error(`Configuration error:\n${errorMessage(err)}`);
  process.exit(1);
}

const { app, port, version } = built;
await app.listen({ host: '0.0.0.0', port });
const config = built.config();
console.log(
  `DNS Dashboard ${version} listening on :${port} – servers: ${config.servers.length > 0 ? config.servers.map((s) => `${s.name} (${redactUrl(s.url)})`).join(', ') : 'none yet'}` +
    (config.sync ? `, sync: ${redactUrl(config.sync.url)}` : ''),
);

const shutdown = async () => {
  await built.close();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
