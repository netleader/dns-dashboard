import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

const REALM = 'Basic realm="DNS Dashboard", charset="UTF-8"';

const sha256 = (value: string) => createHash('sha256').update(value, 'utf8').digest();

/** Compares hashes of both values, so the comparison time does not depend on where they differ or on their length. */
function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(sha256(a), sha256(b));
}

/**
 * Optional Basic Auth for every route except /healthz, plus protection of mutating requests
 * against cross-site requests via Sec-Fetch-Site.
 */
export function registerSecurity(app: FastifyInstance, opts: { auth?: { username: string; password: string } }): void {
  const { auth } = opts;

  app.addHook('onRequest', async (req, reply) => {
    const path = req.url.split('?')[0];
    if (path === '/healthz') return;

    if (auth) {
      const header = req.headers.authorization ?? '';
      let ok = false;
      if (/^basic /i.test(header)) {
        const decoded = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8');
        const sep = decoded.indexOf(':');
        if (sep >= 0) {
          // Evaluate both comparisons so timing does not reveal which part was wrong.
          const userOk = safeEqual(decoded.slice(0, sep), auth.username);
          const passOk = safeEqual(decoded.slice(sep + 1), auth.password);
          ok = userOk && passOk;
        }
      }
      if (!ok) return reply.code(401).header('WWW-Authenticate', REALM).send('Unauthorized');
    }

    if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
      const site = req.headers['sec-fetch-site'];
      if (site === 'cross-site' || site === 'same-site') return reply.code(403).send('Forbidden');
    }
  });
}
