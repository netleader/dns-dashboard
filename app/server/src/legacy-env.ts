/** Variables of the 1.x environment configuration. They are ignored since 2.0; everything is set up in the web UI. */
const PER_SERVER = ['URL', 'NAME', 'USERNAME', 'PASSWORD', 'COLOR', 'DNS_ADDRESS', 'UPDATE_URL', 'UPDATE_TOKEN', 'UPDATE_CONTAINER'];

const BASE_NAMES = [
  ...[1, 2, 3, 4].flatMap((n) => PER_SERVER.map((suffix) => `DNS${n}_${suffix}`)),
  'SYNC_URL',
  'SYNC_USERNAME',
  'SYNC_PASSWORD',
  'ORIGIN',
  'POLL_INTERVAL',
  'QUERYLOG_POLL_INTERVAL',
  'HISTORY_RAW_DAYS',
  'HISTORY_HOURLY_DAYS',
  'DNS_PROBE_DOMAIN',
  'DNS_PROBE_INTERVAL',
  'UPDATE_CHECK_URL',
  'DOCKER_HOST',
  'AUTH_USERNAME',
  'AUTH_PASSWORD',
  'OIDC_ISSUER',
  'OIDC_CLIENT_ID',
  'OIDC_CLIENT_SECRET',
  'OIDC_NAME',
  'OIDC_SCOPES',
  'OIDC_ALLOWED_GROUPS',
  'PUBLIC_URL',
  'SESSION_DAYS',
  'LOG_LEVEL',
];

/** PORT and DATA_DIR stay valid (plain value only); their `_FILE` forms were accepted before 2.0 and are ignored now. */
export const LEGACY_ENV_NAMES: readonly string[] = [
  ...BASE_NAMES.flatMap((name) => [name, `${name}_FILE`]),
  'PORT_FILE',
  'DATA_DIR_FILE',
];

/** The names (never the values) of the old configuration variables that are set. */
export function legacyEnvSet(env: NodeJS.ProcessEnv): string[] {
  return LEGACY_ENV_NAMES.filter((name) => env[name] !== undefined && env[name] !== '');
}
