import { ConfigStore, type StoredConfig } from './config-store.ts';
import { type AuthMode, authModeOf, loadConfig } from './config.ts';
import { dataDirFrom } from './app.ts';
import { errorMessage } from './http.ts';
import { hashPassword, randomPassword } from './password.ts';

const USAGE = 'Usage: node server/src/cli.ts reset-password';
const DEFAULT_USERNAME = 'admin';

/** The mode after a reset: the local account must be able to sign in, an existing OIDC sign-in stays. */
function modeAfterReset(mode: AuthMode): AuthMode {
  return mode === 'none' ? 'local' : mode === 'oidc' ? 'local+oidc' : mode;
}

/**
 * Sets a new random password for the local account (creating it as "admin" if missing), makes sure the local
 * account can sign in and prints the credentials once. The running server reads the store at startup only.
 */
async function resetPassword(env: NodeJS.ProcessEnv): Promise<void> {
  const dataDir = dataDirFrom(env);
  const store = new ConfigStore(dataDir);
  try {
    let config: StoredConfig | undefined = store.get();
    if (!config) {
      if (!env.DNS1_URL?.trim() && !env.DNS1_URL_FILE?.trim()) {
        throw new Error(`There is no configuration in ${dataDir} yet: open the dashboard in a browser to run the setup`);
      }
      // The dashboard runs from the environment: take that configuration over into the store.
      const { dataDir: _dir, port: _port, ...fromEnvironment } = loadConfig(env);
      config = fromEnvironment;
    }
    const username = config.auth?.username ?? DEFAULT_USERNAME;
    const password = randomPassword();
    store.save({
      ...config,
      authMode: modeAfterReset(authModeOf(config)),
      auth: { username, passwordHash: await hashPassword(password) },
    });
    console.log(`Username: ${username}`);
    console.log(`New password: ${password}`);
    console.log('Shown once. Restart the container if the running dashboard does not accept it yet.');
  } finally {
    store.close();
  }
}

const command = process.argv[2];
if (command !== 'reset-password') {
  console.error(USAGE);
  process.exit(2);
}
try {
  await resetPassword(process.env);
} catch (err) {
  console.error(`reset-password failed: ${errorMessage(err)}`);
  process.exit(1);
}
