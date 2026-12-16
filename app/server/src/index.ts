import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import { type AppConfig, DEFAULT_DOCKER_HOST, DEFAULT_SESSION_DAYS, loadConfig } from './config.ts';
import { DockerClient } from './docker.ts';
import { History } from './db/history.ts';
import { Ingestor } from './db/ingest.ts';
import { StatsQueries } from './db/queries.ts';
import { registerHealth } from './health.ts';
import { errorMessage } from './http.ts';
import { type Overview, OverviewBuilder } from './overview.ts';
import { Poller } from './poller.ts';
import { redactUrl } from './redact.ts';
import { Rollout } from './rollout.ts';
import { registerApi } from './routes/api.ts';
import { Updater } from './update.ts';
import { registerSecurity } from './security.ts';
import { registerStatic } from './static.ts';

const version: string = process.env.APP_VERSION || JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;

let config: AppConfig;
try {
  config = loadConfig();
} catch (err) {
  console.error(`Configuration error:\n${errorMessage(err)}`);
  process.exit(1);
}
const history = new History(config.dataDir, config.historyRawDays, config.historyHourlyDays);
const stats = new StatsQueries(history);
const poller = new Poller(config, history);
const ingestor = new Ingestor(history, poller);
const dockerHost = config.dockerHost ?? DEFAULT_DOCKER_HOST;
const docker = config.servers.some((s) => s.updateContainer) ? new DockerClient(dockerHost) : undefined;
const updater = new Updater(poller, { onChange: () => publish(), docker });
const rollout = new Rollout(poller, updater, { onChange: () => publish() });
const builder = new OverviewBuilder(poller, stats, rollout);
poller.imageCheck = () => updater.checkImages();

let overview: Overview = builder.build();
const listeners = new Set<(o: Overview) => void>();
const publish = () => {
  try {
    updater.observe();
    overview = builder.build();
  } catch (err) {
    console.error('overview failed:', errorMessage(err));
    return;
  }
  for (const fn of listeners) fn(overview);
};

poller.on('stats', (id, s) => {
  try {
    history.recordStats(id, s);
  } catch (err) {
    console.error('recordStats failed:', errorMessage(err));
  }
});
poller.on('update', publish);
poller.on('update', () => void updater.refreshImages());

const app = Fastify({ logger: { level: config.logLevel } });

registerHealth(app, { version });
registerSecurity(app, {
  auth: config.auth,
  oidc: config.oidc,
  dataDir: config.dataDir,
  sessionDays: config.sessionDays ?? DEFAULT_SESSION_DAYS,
});
if (!config.auth && !config.oidc) {
  console.warn(
    'Neither AUTH_USERNAME/AUTH_PASSWORD nor OIDC_* are set: the dashboard is open to everyone who can reach it. Use a reverse proxy with authentication or set them.',
  );
}
if (config.oidc) {
  console.log(`OIDC sign-in enabled (issuer ${redactUrl(config.oidc.issuer)}, redirect URI ${config.oidc.publicUrl}/api/auth/oidc/callback)`);
}

await registerApi(app, {
  poller,
  updater,
  rollout,
  overview: builder,
  stats,
  getOverview: () => overview,
  refresh: async () => {
    await poller.refreshNow();
  },
  subscribe: (fn) => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
});
registerStatic(app, process.env.WEB_DIST ?? fileURLToPath(new URL('../../web/dist', import.meta.url)));

for (const s of config.servers) {
  const method = s.updateContainer
    ? `docker (container ${s.updateContainer} via ${dockerHost})`
    : s.updateUrl ? `webhook (${redactUrl(s.updateUrl)})` : 'adguard (if AdGuard Home supports it)';
  console.log(`${s.name}: update method ${method}`);
}
if (docker) {
  docker.ping().then(
    () => console.log(`Docker API reachable at ${dockerHost}`),
    (err: unknown) => console.warn(`Docker API not reachable (updates through Docker will fail): ${errorMessage(err)}`),
  );
}
poller.start();
ingestor.start();
await app.listen({ host: '0.0.0.0', port: config.port });
console.log(
  `DNS Dashboard ${version} listening on :${config.port} – servers: ${config.servers.map((s) => `${s.name} (${redactUrl(s.url)})`).join(', ')}` +
    (config.sync ? `, sync: ${redactUrl(config.sync.url)}` : ''),
);

const shutdown = async () => {
  poller.stop();
  ingestor.stop();
  await app.close();
  history.close();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
