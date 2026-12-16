// Writes a configuration for the mock servers (npm run mock) into <DATA_DIR>/config.db, so that `npm run dev`
// starts without the first-run setup. DATA_DIR defaults to ./.data. Run: npm run dev:seed
import { ConfigStore, type StoredConfig } from '../server/src/config-store.ts';
import { hashPassword, randomPassword } from '../server/src/password.ts';

const dataDir = process.env.DATA_DIR?.trim() || './.data';
const password = randomPassword();

const config: StoredConfig = {
  servers: [
    { id: 'dns1', name: 'DNS1 · Primary', url: 'http://127.0.0.1:3101', color: '#199e70', dnsAddress: '127.0.0.1:5301' },
    {
      id: 'dns2',
      name: 'DNS2 · Secondary',
      url: 'http://127.0.0.1:3102',
      color: '#9085e9',
      dnsAddress: '127.0.0.1:5302',
      updateUrl: 'http://127.0.0.1:3190/v1/update',
    },
  ],
  sync: { url: 'http://127.0.0.1:3180' },
  origin: 'auto',
  updateCheckUrl: 'http://127.0.0.1:3190/release/version.json',
  authMode: 'local',
  auth: { username: 'admin', passwordHash: await hashPassword(password) },
  sessionDays: 30,
};

const store = new ConfigStore(dataDir);
try {
  store.save(config);
} finally {
  store.close();
}
console.log(`Seeded ${dataDir}/config.db for the mock servers.`);
console.log(`Sign in as admin with the password ${password}`);
