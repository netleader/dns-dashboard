import type { FastifyReply } from 'fastify';
import { HttpError, errorMessage } from '../http.ts';
import type { Poller, ServerState } from '../poller.ts';

export interface WriteResult {
  server: string;
  name: string;
  ok: boolean;
  error?: string;
}

export interface SettingsWriteOutcome {
  results: WriteResult[];
  /** True when AdGuard Home Sync was triggered successfully after the origin write. */
  synced: boolean;
  syncError: string | null;
}

export type SettingsWrite = (s: ServerState) => Promise<unknown>;

interface Attempt {
  outcome: SettingsWriteOutcome;
  /** The origin write failed; `originError` holds the raw error (used to pick the HTTP status). */
  originFailed: boolean;
  originError?: unknown;
}

export interface SettingsWriteOptions {
  /** Called after a successful write (e.g. re-poll and push the fresh overview); its errors are ignored. */
  refresh?: () => Promise<void>;
}

/** Runs `fn` on every target in parallel; per-server results plus the raw rejection reasons by index. */
async function settle(targets: ServerState[], fn: SettingsWrite) {
  const settled = await Promise.allSettled(targets.map(fn));
  const reasons = settled.map((r) => (r.status === 'rejected' ? r.reason : undefined));
  const results = targets.map(
    (s, i): WriteResult => ({
      server: s.cfg.id,
      name: s.cfg.name,
      ok: settled[i].status === 'fulfilled',
      error: settled[i].status === 'rejected' ? errorMessage(reasons[i]) : undefined,
    }),
  );
  return { results, reasons };
}

/** Runs `fn` on every target in parallel and reports per-server results; never throws. */
export async function settleWrites(targets: ServerState[], fn: SettingsWrite): Promise<WriteResult[]> {
  return (await settle(targets, fn)).results;
}

async function attempt(poller: Poller, write: SettingsWrite): Promise<Attempt> {
  const originId = poller.originId();
  // With AdGuard Home Sync, write to the origin only and let sync distribute the change.
  const targets = poller.sync.configured ? [poller.server(originId)!] : poller.servers;
  const { results, reasons } = await settle(targets, write);
  const originIdx = targets.findIndex((s) => s.cfg.id === originId);
  const originFailed = originIdx >= 0 && !results[originIdx].ok;
  const originError = originFailed ? reasons[originIdx] : undefined;

  let synced = false;
  let syncError: string | null = null;
  if (poller.sync.configured && results[0].ok) {
    try {
      await poller.triggerSync();
      synced = true;
    } catch (err) {
      syncError = errorMessage(err);
    }
  }
  return { outcome: { results, synced, syncError }, originFailed, originError };
}

/**
 * Applies a settings write: with Sync configured to the origin only, followed by a sync;
 * without Sync to every server. Per-server failures are reported in `results`, never thrown.
 */
export async function applySettingsWrite(poller: Poller, write: SettingsWrite): Promise<SettingsWriteOutcome> {
  return (await attempt(poller, write)).outcome;
}

/**
 * Applies a settings write and answers over HTTP: 200 with the outcome, 400 `{ error }` when the origin
 * rejected the write with a 4xx (AdGuard's message), 502 `{ error }` when the origin was unreachable.
 * On success `options.refresh` runs before replying, so the dashboard reflects the change.
 */
export async function replySettingsWrite(
  reply: FastifyReply,
  poller: Poller,
  write: SettingsWrite,
  options: SettingsWriteOptions = {},
): Promise<FastifyReply> {
  const { outcome, originFailed, originError } = await attempt(poller, write);
  if (originFailed) {
    if (originError instanceof HttpError && originError.status >= 400 && originError.status < 500) {
      return reply.code(400).send({ error: originError.message });
    }
    return reply.code(502).send({ error: errorMessage(originError) });
  }
  await options.refresh?.().catch(() => undefined);
  return reply.send(outcome);
}
