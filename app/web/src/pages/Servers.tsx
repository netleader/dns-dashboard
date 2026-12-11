import { ArrowUpCircle, CheckCircle2, ChevronRight, Eraser, GitCompare, ListFilter, RefreshCw, ShieldCheck, XCircle } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useToast } from '../components/bits';
import { serverTone } from '../components/Header';
import { Badge, Button, Card, CardHeader, Dot, Empty, ErrorNote, Skeleton, cx } from '../components/ui';
import { type ActionResult, type DriftArea, type Overview, type ServerDetail, type ServersResponse, postJson } from '../lib/api';
import { fmtAgo, fmtDuration, fmtMs, fmtNum, fmtTime, shortUpstream } from '../lib/format';
import { useApi, useNow } from '../lib/hooks';
import { type Key, t } from '../lib/i18n';

export function ServersPage({ o }: { o: Overview | null }) {
  const { data, error, reload } = useApi<ServersResponse>('api/servers', 15_000);
  const [confirm, setConfirm] = useState<ServerDetail | null>(null);
  if (error) return <ErrorNote>{error}</ErrorNote>;
  if (!data || !o)
    return (
      <div className="grid gap-5 lg:grid-cols-2">
        <Skeleton className="h-96 rounded-xl" />
        <Skeleton className="h-96 rounded-xl" />
      </div>
    );
  // The overview (live via SSE) carries the freshest update progress.
  const servers = data.servers.map((s) => {
    const live = o.servers.find((x) => x.id === s.id);
    return live ? { ...s, updateAvailable: live.updateAvailable, updateMethod: live.updateMethod, update: live.update } : s;
  });
  const updating = servers.some((s) => s.update?.state === 'running');
  return (
    <div className="space-y-5">
      <Actions onDone={reload} sync={data.sync} />
      <div className="grid gap-5 lg:grid-cols-2">
        {servers.map((s) => (
          <ServerCard key={s.id} s={s} updating={updating} onUpdate={() => setConfirm(s)} />
        ))}
      </div>
      {confirm && (
        <UpdateDialog
          s={confirm}
          alone={servers.length >= 2 && !servers.some((x) => x.id !== confirm.id && x.online)}
          onClose={() => setConfirm(null)}
          onDone={reload}
        />
      )}
      <div className="grid gap-5 lg:grid-cols-5">
        <SyncCard sync={data.sync} servers={data.servers} />
        <DriftCard areas={data.drift.areas} servers={data.servers} checkedAt={data.drift.checkedAt} />
      </div>
    </div>
  );
}

function Actions({ onDone, sync }: { onDone: () => void; sync: ServersResponse['sync'] }) {
  const [busy, setBusy] = useState<string | null>(null);
  const toast = useToast();
  const run = async (key: string, path: string, success: string) => {
    setBusy(key);
    try {
      const r = await postJson<ActionResult>(path);
      const failed = r.results?.filter((x) => !x.ok) ?? [];
      if (failed.length) toast('critical', failed.map((f) => `${f.name}: ${f.error}`).join(' · '));
      else toast('good', success);
      onDone();
    } catch (err) {
      toast('critical', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="flex flex-wrap gap-2">
      <Button icon={<Eraser className="size-4" />} loading={busy === 'cache'} onClick={() => run('cache', 'api/actions/cache-clear', t('sv.toast.cache'))}>
        {t('sv.clearCache')}
      </Button>
      <Button icon={<ListFilter className="size-4" />} loading={busy === 'filters'} onClick={() => run('filters', 'api/actions/filters-refresh', t('sv.toast.filters'))}>
        {t('sv.refreshFilters')}
      </Button>
      <Button icon={<ArrowUpCircle className="size-4" />} loading={busy === 'update-check'} onClick={() => run('update-check', 'api/actions/update-check', t('sv.toast.updateCheck'))}>
        {t('sv.checkUpdates')}
      </Button>
      {sync.configured && (
        <Button icon={<RefreshCw className="size-4" />} loading={busy === 'sync' || sync.running} onClick={() => run('sync', 'api/actions/sync', t('sv.toast.sync'))}>
          {t('sv.syncNow')}
        </Button>
      )}
    </div>
  );
}

function UpdateDialog({ s, alone, onClose, onDone }: { s: ServerDetail; alone: boolean; onClose: () => void; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const confirmUpdate = async () => {
    setBusy(true);
    try {
      await postJson('api/actions/update', alone ? { server: s.id, force: true } : { server: s.id });
      onDone();
    } catch (err) {
      toast('critical', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
      onClose();
    }
  };
  const dialog = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const on = (e: KeyboardEvent) => e.key === 'Escape' && !busy && onClose();
    window.addEventListener('keydown', on);
    return () => window.removeEventListener('keydown', on);
  }, [busy, onClose]);
  useEffect(() => {
    // Focus the safe choice, and give focus back to the button that opened the dialog.
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialog.current?.querySelector<HTMLElement>('[data-cancel]')?.focus();
    return () => opener?.focus();
  }, []);
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <button aria-label={t('common.close')} tabIndex={-1} disabled={busy} className="absolute inset-0 bg-black/60" onClick={onClose} />
      <div ref={dialog} role="dialog" aria-modal="true" aria-label={t('sv.update.title', { name: s.name })} className="relative w-full max-w-md space-y-3 rounded-xl border border-line bg-page p-5">
        <h3 className="text-[15px] font-semibold">{t('sv.update.title', { name: s.name })}</h3>
        <p className="text-[13px] text-ink-2">{t('sv.update.warn', { name: s.name })}</p>
        {alone && <p className="rounded-lg bg-critical/12 px-3 py-2 text-[13px]">{t('sv.update.noOther')}</p>}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" data-cancel disabled={busy} onClick={onClose}>
            {t('sv.update.cancel')}
          </Button>
          <Button variant="primary" loading={busy} onClick={() => void confirmUpdate()}>
            {t('sv.update.confirm')}
          </Button>
        </div>
      </div>
    </div>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4 border-t border-line py-2 text-[13px]">
      <span className="shrink-0 text-ink-3">{label}</span>
      <span className="min-w-0 flex-1 text-right break-words">{children}</span>
    </div>
  );
}

const onOff = (v: boolean | null | undefined) =>
  v === null || v === undefined ? '–' : v ? <span className="inline-flex items-center gap-1"><CheckCircle2 className="size-3.5 text-good" />{t('common.on')}</span> : <span className="inline-flex items-center gap-1 text-ink-2"><XCircle className="size-3.5 text-ink-3" />{t('common.off')}</span>;

/** "[/a.com/b.com/]https://dns…" routes only those domains to that upstream. */
function parseUpstream(line: string): { upstream: string; domains: string[] } {
  const m = line.match(/^\[\/(.*)\/\](.*)$/);
  if (!m) return { upstream: line, domains: [] };
  return { upstream: m[2].trim() === '#' ? '' : m[2].trim(), domains: m[1].split('/').filter(Boolean) };
}

function ServerCard({ s, updating, onUpdate }: { s: ServerDetail; updating: boolean; onUpdate: () => void }) {
  const now = useNow(30_000);
  const [showLists, setShowLists] = useState(false);
  const tone = serverTone(s);
  const lists = [...(s.filtering?.filters ?? []), ...(s.filtering?.allowlists ?? [])];
  const stale = lists.filter((l) => l.stale).length;
  const d = s.dnsInfo;
  return (
    <Card>
      <CardHeader
        title={
          <span className="flex items-center gap-2">
            <span className="size-3 rounded-[4px]" style={{ background: s.color }} />
            {s.name}
            {s.isOrigin && <span className="rounded-md bg-white/[0.07] px-1.5 py-px text-[10px] font-semibold tracking-wide text-ink-2 uppercase">{t('header.origin')}</span>}
          </span>
        }
        subtitle={s.url}
        right={<Badge tone={tone}>{tone === 'good' ? t('sv.ok') : tone === 'warning' ? t('sv.attention') : t('sv.problem')}</Badge>}
      />
      <div className="px-5 pb-5">
        {!s.online && <div className="mb-3 rounded-lg bg-critical/12 px-3 py-2 text-[13px]">{t('sv.apiDown', { e: s.error ?? '' })}</div>}
        <Row label={t('sv.version')}>
          {s.version ?? '–'}
          {s.updateAvailable && <span className="ml-2 text-xs text-warning">{t('sv.available', { v: s.updateAvailable })}</span>}
        </Row>
        {s.update?.state === 'running' && (
          <Row label={t('sv.update.label')}>
            <span className="inline-flex items-center gap-1 text-warning">
              <RefreshCw className="size-3.5 animate-spin" />
              {t('sv.update.running', { v: s.update.to })}
            </span>
          </Row>
        )}
        {s.update?.state === 'done' && (
          <Row label={t('sv.update.label')}>
            <span className="text-good">{t('sv.update.done', { v: s.update.to })}</span>
          </Row>
        )}
        {s.update?.state === 'failed' && (
          <Row label={t('sv.update.label')}>
            <span className="text-critical">{t('sv.update.failed', { e: s.update.error ?? '' })}</span>
          </Row>
        )}
        {s.updateAvailable && s.update?.state !== 'running' && (
          <div className="border-t border-line py-2 text-[13px]">
            {s.updateMethod ? (
              <Button icon={<ArrowUpCircle className="size-4" />} disabled={updating} onClick={onUpdate}>
                {t('sv.update.button', { v: s.updateAvailable })}
              </Button>
            ) : (
              <span className="text-xs text-ink-3">{t('sv.update.hint', { c: `${s.id.toUpperCase()}_UPDATE_CONTAINER`, v: `${s.id.toUpperCase()}_UPDATE_URL` })}</span>
            )}
          </div>
        )}
        <Row label={t('sv.uptime')}>{s.startTime ? fmtDuration(now - s.startTime) : '–'}</Row>
        <Row label={t('sv.dns')}>{s.dns?.ok ? fmtMs(s.dns.ms) : <span className="text-critical">{s.dns?.error ?? '–'}</span>}</Row>
        <Row label={t('sv.protection')}>{s.protection.enabled ? onOff(true) : s.protection.pausedUntil ? t('sv.pausedUntil', { t: fmtTime(s.protection.pausedUntil, true) }) : onOff(false)}</Row>
        <Row label={t('sv.features')}>
          <span className="inline-flex gap-3">
            {onOff(s.features.safebrowsing)} {onOff(s.features.parental)} {onOff(s.features.safesearch)}
          </span>
        </Row>
        <Row label={t('sv.upstreams')}>
          <div className="space-y-0.5">
            {(d?.upstream_dns ?? []).filter((u) => u && !u.startsWith('#')).map((u) => {
              const scoped = parseUpstream(u);
              return (
                <div key={u} className="truncate" title={u}>
                  {shortUpstream(scoped.upstream) || t('sv.defaultUpstreams')}
                  {scoped.domains.length > 0 && (
                    <span className="text-ink-3">
                      {t('sv.onlyFor', { d: scoped.domains[0] })}
                      {scoped.domains.length > 1 && ` +${scoped.domains.length - 1}`}
                    </span>
                  )}
                </div>
              );
            })}
            {d?.upstream_mode && <div className="text-xs text-ink-3">{t('sv.mode', { m: d.upstream_mode })}</div>}
          </div>
        </Row>
        <Row label={t('sv.cache')}>{d ? (d.cache_enabled ? `${fmtNum(Math.round((d.cache_size ?? 0) / 1024))} KB${d.cache_optimistic ? t('sv.optimistic') : ''}` : t('common.off')) : '–'}</Row>
        <Row label={t('sv.dnssec')}>{onOff(d?.dnssec_enabled)}</Row>
        <Row label={t('sv.blocking')}>{d ? `${d.blocking_mode ?? '–'} · ${d.ratelimit ? `${d.ratelimit}/s` : t('sv.noLimit')}` : '–'}</Row>
        <Row label={t('sv.counts')}>
          {[s.counts.clients, s.counts.rewrites, s.counts.blockedServices].map((v) => (v ?? '–')).join(' / ')}
        </Row>
        <Row label={t('sv.lists')}>
          <button onClick={() => setShowLists((v) => !v)} className="inline-flex items-center gap-1 hover:text-ink-2">
            {t('sv.listsSummary', { active: lists.filter((l) => l.enabled).length, rules: fmtNum(lists.reduce((a, l) => a + (l.enabled ? l.rules : 0), 0)) })}
            {stale > 0 && <span className="text-warning">{t('sv.stale', { n: stale })}</span>}
            <ChevronRight className={cx('size-3.5 transition', showLists && 'rotate-90')} />
          </button>
        </Row>
        {showLists && (
          <ul className="mt-1 space-y-1.5 rounded-xl border border-line bg-white/[0.02] p-3">
            {lists.map((l) => (
              <li key={l.url} className="flex items-center gap-2 text-xs">
                <Dot tone={!l.enabled ? 'neutral' : l.stale ? 'warning' : 'good'} />
                <span className={cx('min-w-0 flex-1 truncate', !l.enabled && 'text-ink-3')} title={l.url}>
                  {l.name}
                </span>
                <span className="tnum text-ink-3">{fmtNum(l.rules)}</span>
                <span className="w-24 text-right text-ink-3">{l.lastUpdated ? fmtAgo(Date.parse(l.lastUpdated), now) : '–'}</span>
              </li>
            ))}
            <li className="pt-1 text-xs text-ink-3">{t('sv.userRules', { n: s.filtering?.userRules ?? 0, h: s.filtering?.interval ?? '–' })}</li>
          </ul>
        )}
      </div>
    </Card>
  );
}

function SyncCard({ sync, servers }: { sync: ServersResponse['sync']; servers: ServerDetail[] }) {
  const now = useNow(15_000);
  const instances = [...(sync.origin ? [{ ...sync.origin, role: t('header.origin') }] : []), ...sync.replicas.map((r) => ({ ...r, role: t('sv.replica') }))];
  return (
    <Card className="lg:col-span-2">
      <CardHeader title={t('sv.sync')} icon={<RefreshCw className="size-4" />} subtitle={sync.configured ? undefined : t('sv.syncNotConfigured')} />
      {!sync.configured ? (
        <Empty>{t('sv.syncHowTo')}</Empty>
      ) : !sync.reachable ? (
        <div className="px-5 pb-5 text-[13px] text-critical">{t('sv.syncUnreachable', { e: sync.error ?? '' })}</div>
      ) : (
        <div className="px-5 pb-5">
          <Row label={t('sv.status')}>{sync.running ? t('sv.syncing') : t('sv.ready')}</Row>
          <Row label={t('sv.lastSync')}>{sync.lastSyncAt ? fmtAgo(sync.lastSyncAt, now) : t('sv.noSyncSeen')}</Row>
          <div className="mt-3 space-y-2">
            {instances.map((i) => {
              const ok = !i.error && (i.status === 'success' || i.status === 'info' || !i.status);
              const match = servers.find((s) => s.id === i.serverId);
              return (
                <div key={`${i.role}-${i.url}`} className="flex items-start gap-3 rounded-xl border border-line bg-white/[0.03] px-3 py-2.5">
                  <Dot tone={ok ? 'good' : 'critical'} className="mt-1.5" />
                  <div className="min-w-0 flex-1 text-[13px]">
                    <div className="flex items-center gap-2">
                      <span className="font-medium">{match?.name ?? i.host ?? i.url}</span>
                      <span className="text-[11px] text-ink-3">{i.role}</span>
                    </div>
                    <div className="truncate text-xs text-ink-3">{i.url}</div>
                    {i.error && <div className="mt-1 text-xs text-critical">{i.error}</div>}
                  </div>
                  <ShieldCheck className={cx('size-4', i.protection_enabled ? 'text-good' : 'text-ink-3')} aria-label={i.protection_enabled ? t('sv.protectionOn') : t('sv.protectionOff')} />
                </div>
              );
            })}
          </div>
        </div>
      )}
    </Card>
  );
}

function DriftCard({ areas, servers, checkedAt }: { areas: DriftArea[]; servers: ServerDetail[]; checkedAt: number }) {
  const [open, setOpen] = useState<string | null>(null);
  const name = (id: string) => servers.find((s) => s.id === id)?.name ?? id;
  const diffs = areas.filter((a) => a.status === 'differs').length;
  return (
    <Card className="lg:col-span-3">
      <CardHeader
        title={t('sv.drift')}
        icon={<GitCompare className="size-4" />}
        subtitle={t('sv.driftHint', { ago: fmtAgo(checkedAt) })}
        right={<Badge tone={diffs ? 'warning' : 'good'}>{diffs ? t('sv.driftCount', { n: diffs }) : t('sv.identical')}</Badge>}
      />
      <ul className="px-3 pb-4">
        {areas.map((a) => {
          const expandable = a.status === 'differs';
          return (
            <li key={a.key}>
              <button
                disabled={!expandable}
                onClick={() => setOpen(open === a.key ? null : a.key)}
                className="flex w-full items-center gap-3 rounded-lg px-2 py-2 text-left text-[13px] enabled:hover:bg-white/[0.04]"
              >
                <Dot tone={a.status === 'equal' ? 'good' : a.status === 'differs' ? 'warning' : 'neutral'} />
                <span className="flex-1">{t(`drift.${a.key}` as Key)}</span>
                <span className="text-xs text-ink-3">{a.status === 'equal' ? t('sv.equal') : a.status === 'differs' ? t('sv.differs') : t('sv.unknown')}</span>
                {expandable && <ChevronRight className={cx('size-4 text-ink-3 transition', open === a.key && 'rotate-90')} />}
              </button>
              {open === a.key && (
                <div className="mx-2 mb-2 space-y-2 rounded-xl border border-line bg-white/[0.02] p-3 text-xs">
                  {Object.entries(a.onlyIn).map(([id, items]) => (
                    <div key={id}>
                      <div className="mb-1 font-medium text-ink-2">{t('sv.onlyOn', { s: name(id) })}</div>
                      <ul className="space-y-0.5">
                        {items.slice(0, 30).map((i) => (
                          <li key={i}>
                            <code className="break-all text-ink-3">{i}</code>
                          </li>
                        ))}
                        {items.length > 30 && <li className="text-ink-3">{t('sv.more', { n: items.length - 30 })}</li>}
                      </ul>
                    </div>
                  ))}
                  {a.changed.length > 0 && (
                    <div>
                      <div className="mb-1 font-medium text-ink-2">{t('sv.changed')}</div>
                      <div className="text-ink-3">{a.changed.join(', ')}</div>
                    </div>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {servers.length < 2 && <Empty>{t('sv.needTwo')}</Empty>}
    </Card>
  );
}

