import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { ConfigProblem } from '../config-store.ts';
import type { LocalAccount } from '../config.ts';
import { MIN_PASSWORD_LENGTH, hashPassword } from '../password.ts';

interface Deps {
  /** True until the first setup has finished. */
  pending: () => boolean;
  /** Stores the sign-in decision (the local account, or none for "a reverse proxy authenticates") and leaves setup mode. */
  finish: (account: LocalAccount | undefined) => Promise<void>;
  startSession: (req: FastifyRequest, reply: FastifyReply, username: string) => void;
}

const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** The first-run setup: whoever finishes it first owns the dashboard. */
export function registerSetupRoutes(app: FastifyInstance, d: Deps) {
  /** Set while a setup request is being processed, so two concurrent requests cannot both win. */
  let claimed = false;

  app.get('/api/setup', async () => ({ setupRequired: d.pending() }));

  app.post('/api/setup', async (req, reply) => {
    if (!d.pending() || claimed) return reply.code(409).send({ error: 'The dashboard is already set up' });
    const body = isObject(req.body) ? req.body : {};
    const errors: ConfigProblem[] = [];
    const { mode, username, password } = body;
    if (mode !== 'local' && mode !== 'none') errors.push({ path: 'mode', message: 'Must be "local" or "none"' });
    if (mode === 'local') {
      if (typeof username !== 'string' || username.trim() === '') errors.push({ path: 'username', message: 'A username is required' });
      if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
        errors.push({ path: 'password', message: `Must have at least ${MIN_PASSWORD_LENGTH} characters` });
      }
    }
    if (errors.length > 0) return reply.code(400).send({ errors });

    claimed = true;
    try {
      const account = mode === 'local' ? { username: (username as string).trim(), passwordHash: await hashPassword(password as string) } : undefined;
      await d.finish(account);
      if (account) d.startSession(req, reply, account.username);
    } catch {
      claimed = false;
      app.log.error('The setup could not be saved');
      return reply.code(500).send({ error: 'The setup could not be saved' });
    }
    return { ok: true };
  });
}
