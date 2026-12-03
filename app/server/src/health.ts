import type { FastifyInstance } from 'fastify';

/** Liveness only: answers as long as the process serves requests, independent of AdGuard Home being reachable. */
export function registerHealth(app: FastifyInstance, opts: { version: string }): void {
  app.get('/healthz', async () => ({ status: 'ok', version: opts.version }));
}
