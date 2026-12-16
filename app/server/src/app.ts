import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import { type AppConfig, DEFAULT_DOCKER_HOST, DEFAULT_SESSION_DAYS, loadConfig, withDefaults } from './config.ts';
import { ConfigStore, type StoredConfig } from './config-store.ts';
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
import { type ConfigSource, registerConfigRoutes } from './routes/config.ts';
import { registerSecurity } from './security.ts';
import { registerStatic } from './static.ts';
import { Updater } from './update.ts';

export interface BuildAppOptions {
  env: NodeJS.ProcessEnv;
  dataDir: string;
  /** Start the poller and ingestor timers (default true). Without it nothing touches the network. */
  start?: boolean;
  version?: string;
}

export interface BuiltApp {
  app: FastifyInstance;
  /** The configuration currently applied. */
  config: () => AppConfig;
  port: number;
  version: string;
  /** Stops the timers and closes Fastify, the history database and the configuration store. */
  close: () => Promise<void>;
}

/** The environment configuration is invalid (only reported while the store holds no configuration). */
export class ConfigError extends Error {}

/** The service graph that is rebuilt whenever the configuration changes. */
interface Graph {
  config: AppConfig;
  poller: Poller;
  ingestor: Ingestor;
  updater: Updater;
  rollout: Rollout;
  builder: OverviewBuilder;
  docker?: DockerClient;
}

/** DATA_DIR (or the file named by DATA_DIR_FILE): the one setting needed before the configuration can be read. */
export function dataDirFrom(env: NodeJS.ProcessEnv): string {
  const inline = env.DATA_DIR?.trim();
  if (inline) return inline;
  const file = env.DATA_DIR_FILE?.trim();
  if (file) {
    try {
      const value = readFileSync(file, 'utf8').trim();
      if (value) return value;
    } catch {
      // loadConfig reports the unreadable file
    }
  }
  return './.data';
}

function portFrom(env: NodeJS.ProcessEnv): number {
  const n = Number(env.PORT?.trim());
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : 8099;
}

function defaultVersion(): string {
  return process.env.APP_VERSION || JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
}

/**
 * Builds the whole service graph and the HTTP app without listening. The configuration comes from the store
 * once it holds one (the environment is then ignored), otherwise from the environment variables.
 */
export async function buildApp(opts: BuildAppOptions): Promise<BuiltApp> {
  const { env, dataDir } = opts;
  const run = opts.start ?? true;
  const version = opts.version ?? defaultVersion();

  const storeFile = join(dataDir, 'config.db');
  const storeExisted = existsSync(storeFile);
  const store = new ConfigStore(dataDir);
  let source: ConfigSource;
  let config: AppConfig;
  /** What the configuration page shows and patches: the stored document (advanced options only when set). */
  let shown: StoredConfig;
  try {
    const stored = store.get();
    if (stored) {
      source = 'store';
      shown = stored;
      config = { ...withDefaults(stored), dataDir, port: portFrom(env) };
    } else {
      source = 'environment';
      config = { ...loadConfig(env), dataDir };
      const { dataDir: _dir, port: _port, ...fromEnv } = config;
      shown = fromEnv;
    }
  } catch (err) {
    store.close();
    // Do not leave a fresh, empty store behind when the start fails.
    if (!storeExisted) rmSync(storeFile, { force: true });
    throw new ConfigError(errorMessage(err));
  }

  const history = new History(dataDir, config.historyRawDays, config.historyHourlyDays);
  const stats = new StatsQueries(history);
  const listeners = new Set<(o: Overview) => void>();
  let graph: Graph;
  let overview: Overview;

  const publish = () => {
    try {
      graph.updater.observe();
      overview = graph.builder.build();
    } catch (err) {
      console.error('overview failed:', errorMessage(err));
      return;
    }
    for (const fn of listeners) fn(overview);
  };

  const createGraph = (cfg: AppConfig): Graph => {
    const poller = new Poller(cfg, history);
    const ingestor = new Ingestor(history, poller);
    const dockerHost = cfg.dockerHost ?? DEFAULT_DOCKER_HOST;
    const docker = cfg.servers.some((s) => s.updateContainer) ? new DockerClient(dockerHost) : undefined;
    // A replaced graph must not publish any more.
    const live = () => graph === g;
    const onChange = () => {
      if (live()) publish();
    };
    const updater = new Updater(poller, { onChange, docker });
    const rollout = new Rollout(poller, updater, { onChange });
    const builder = new OverviewBuilder(poller, stats, rollout);
    const g: Graph = { config: cfg, poller, ingestor, updater, rollout, builder, docker };
    poller.imageCheck = () => updater.checkImages();
    poller.on('stats', (id, s) => {
      try {
        history.recordStats(id, s);
      } catch (err) {
        console.error('recordStats failed:', errorMessage(err));
      }
    });
    poller.on('update', onChange);
    poller.on('update', () => void updater.refreshImages());
    return g;
  };

  const startGraph = (g: Graph) => {
    for (const s of g.config.servers) {
      const dockerHost = g.config.dockerHost ?? DEFAULT_DOCKER_HOST;
      const method = s.updateContainer
        ? `docker (container ${s.updateContainer} via ${dockerHost})`
        : s.updateUrl ? `webhook (${redactUrl(s.updateUrl)})` : 'adguard (if AdGuard Home supports it)';
      console.log(`${s.name}: update method ${method}`);
    }
    if (g.docker) {
      const dockerHost = g.config.dockerHost ?? DEFAULT_DOCKER_HOST;
      g.docker.ping().then(
        () => console.log(`Docker API reachable at ${dockerHost}`),
        (err: unknown) => console.warn(`Docker API not reachable (updates through Docker will fail): ${errorMessage(err)}`),
      );
    }
    g.poller.start();
    g.ingestor.start();
  };

  graph = createGraph(config);
  overview = graph.builder.build();

  const app = Fastify({ logger: { level: config.logLevel } });
  registerHealth(app, { version });
  registerSecurity(app, {
    auth: config.auth,
    oidc: config.oidc,
    dataDir,
    sessionDays: config.sessionDays ?? DEFAULT_SESSION_DAYS,
  });
  if (run) {
    if (!config.auth && !config.oidc) {
      console.warn(
        source === 'store'
          ? 'No sign-in is configured: the dashboard is open to everyone who can reach it. Use a reverse proxy with authentication or configure sign-in.'
          : 'Neither AUTH_USERNAME/AUTH_PASSWORD nor OIDC_* are set: the dashboard is open to everyone who can reach it. Use a reverse proxy with authentication or set them.',
      );
    }
    if (config.oidc) {
      console.log(`OIDC sign-in enabled (issuer ${redactUrl(config.oidc.issuer)}, redirect URI ${config.oidc.publicUrl}/api/auth/oidc/callback)`);
    }
  }

  await registerApi(app, {
    get poller() {
      return graph.poller;
    },
    get updater() {
      return graph.updater;
    },
    get rollout() {
      return graph.rollout;
    },
    get overview() {
      return graph.builder;
    },
    stats,
    getOverview: () => overview,
    refresh: async () => {
      await graph.poller.refreshNow();
    },
    subscribe: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  });

  /** Swaps in an already built graph; the old one is stopped only now. */
  const swapGraph = (next: Graph) => {
    const old = graph;
    old.poller.stop();
    old.ingestor.stop();
    old.poller.removeAllListeners();
    history.setRetention(next.config.historyRawDays, next.config.historyHourlyDays);
    graph = next;
    app.log.level = next.config.logLevel;
    if (run) startGraph(graph);
    publish();
  };

  registerConfigRoutes(app, {
    current: () => {
      return { source, config: shown };
    },
    busy: () =>
      graph.rollout.running || graph.poller.servers.some((s) => s.update?.state === 'running')
        ? 'An update or rollout is running; try again when it has finished'
        : undefined,
    apply: (next) => {
      // Build first: if that fails the old graph keeps running and nothing is saved.
      const built = createGraph({ ...withDefaults(next), dataDir, port: graph.config.port });
      store.save(next);
      source = 'store';
      shown = next;
      // Removed servers lose their history: a later server may reuse the id.
      const kept = new Set(next.servers.map((x) => x.id));
      for (const old of graph.config.servers) {
        if (kept.has(old.id)) continue;
        try {
          history.deleteServer(old.id);
        } catch (err) {
          console.error('deleting history failed:', errorMessage(err));
        }
      }
      swapGraph(built);
    },
  });

  registerStatic(app, process.env.WEB_DIST ?? fileURLToPath(new URL('../../web/dist', import.meta.url)));
  if (run) startGraph(graph);

  return {
    app,
    config: () => graph.config,
    port: config.port,
    version,
    close: async () => {
      graph.poller.stop();
      graph.ingestor.stop();
      await app.close();
      history.close();
      store.close();
    },
  };
}
