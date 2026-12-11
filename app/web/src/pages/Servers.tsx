import { ArrowUpCircle, Check, CheckCircle2, ChevronRight, Clock, Eraser, GitCompare, ListFilter, Loader2, RefreshCw, ShieldCheck, TriangleAlert, X, XCircle } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useToast } from '../components/bits';
import { serverTone } from '../components/Header';
import { Badge, Button, Card, CardHeader, Dot, Empty, ErrorNote, Skeleton, cx } from '../components/ui';
import {
  type ActionResult,
  type DriftArea,
  type Overview,
  type RolloutState,
  type RolloutStep,
  type ServerDetail,
  type ServersResponse,
  postJson,
} from '../lib/api';
import { fmtAgo, fmtDuration, fmtMs, fmtNum, fmtTime, shortUpstream } from '../lib/format';
import { useApi, useNow } from '../lib/hooks';
import { type Key, t } from '../lib/i18n';

type PanelView = 'offer' | 'waiting' | 'run';

/** What the update panel shows: a running or just finished rollout, a version that waits for an image, or the offer. */
function panelView(o: Overview, servers: ServerDetail[]): PanelView | null {
  const { rollout, rolloutOffer: offer } = o;
  if (rollout?.state === 'running') return 'run';
  if (servers.some((s) => s.readiness === 'waiting')) return 'waiting';
  if (offer && (!rollout || offer.target !== rollout.target)) return 'offer';
  return rollout ? 'run' : null;
}

export function ServersPage({ o }: { o: Overview | null }) {
  const { data, error, reload } = useApi<ServersResponse>('api/servers', 15_000);
  const [confirm, setConfirm] = useState(false);
  if (error) return <ErrorNote>{error}</ErrorNote>;
  if (!data || !o)
    return (
      <div className="grid gap-5 lg:grid-cols-2">
        <Skeleton className="h-96 rounded-xl" />
        <Skeleton className="h-96 rounded-xl" />
      </div>
    );
  // The overview (live via SSE) carries the freshest update state.
  const servers = data.servers.map((s) => {
    const live = o.servers.find((x) => x.id === s.id);
    return live ? { ...s, updateAvailable: live.updateAvailable, updateMethod: live.updateMethod, readiness: live.readiness } : s;
  });
  const view = panelView(o, servers);
  return (
    <div className="space-y-5">
      <Actions onDone={reload} sync={data.sync} showCheck={!view} />
      {view && <UpdatePanel view={view} o={o} servers={servers} onUpdateAll={() => setConfirm(true)} onDone={reload} />}
      <div className="grid gap-5 lg:grid-cols-2">
        {servers.map((s) => (
          <ServerCard key={s.id} s={s} />
        ))}
      </div>
      {confirm && o.rolloutOffer && (
        <RolloutDialog offer={o.rolloutOffer} servers={servers} total={servers.length} onClose={() => setConfirm(false)} onDone={reload} />
      )}
      <div className="grid gap-5 lg:grid-cols-5">
        <SyncCard sync={data.sync} servers={data.servers} />
        <DriftCard areas={data.drift.areas} servers={data.servers} checkedAt={data.drift.checkedAt} />
      </div>
    </div>
  );
}

function CheckUpdatesButton({ onDone, variant }: { onDone: () => void; variant?: 'ghost' | 'subtle' }) {
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const run = async () => {
    setBusy(true);
    try {
      const r = await postJson<ActionResult>('api/actions/update-check');
      const failed = r.results?.filter((x) => !x.ok) ?? [];
      if (failed.length) toast('critical', failed.map((f) => `${f.name}: ${f.error}`).join(' · '));
      else toast('good', t('sv.toast.updateCheck'));
      onDone();
    } catch (err) {
      toast('critical', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Button variant={variant} icon={<RefreshCw className="size-4" />} loading={busy} onClick={() => void run()}>
      {t('sv.checkUpdates')}
    </Button>
  );
}

function Actions({ onDone, sync, showCheck }: { onDone: () => void; sync: ServersResponse['sync']; showCheck: boolean }) {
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
      {showCheck && <CheckUpdatesButton onDone={onDone} variant="subtle" />}
      {sync.configured && (
        <Button icon={<RefreshCw className="size-4" />} loading={busy === 'sync' || sync.running} onClick={() => run('sync', 'api/actions/sync', t('sv.toast.sync'))}>
          {t('sv.syncNow')}
        </Button>
      )}
    </div>
  );
}

const METHODS = new Set(['adguard', 'docker', 'webhook']);
const methodLabel = (m: string | null | undefined) => (m && METHODS.has(m) ? t(`sv.ro.method.${m}` as Key) : (m ?? ''));

function ServerName({ name, color, isOrigin, dim }: { name: string; color?: string; isOrigin?: boolean; dim?: boolean }) {
  return (
    <span className={cx('flex min-w-0 items-center gap-2 font-medium', dim && 'text-ink-2')}>
      <span className={cx('size-3 shrink-0 rounded-[4px]', dim && 'opacity-50')} style={{ background: color ?? '#737373' }} />
      <span>{name}</span>
      {isOrigin && <span className="rounded-md bg-white/[0.07] px-1.5 py-px text-[10px] font-semibold tracking-wide text-ink-2 uppercase">{t('header.origin')}</span>}
    </span>
  );
}

type Tone = 'ok' | 'bad' | 'run' | 'idle';

function Idx({ n, tone }: { n?: number; tone: Tone }) {
  return (
    <span
      className={cx(
        'tnum inline-flex size-[22px] shrink-0 items-center justify-center rounded-full border text-[11px] font-semibold',
        tone === 'ok' && 'border-transparent bg-good/15 text-good',
        tone === 'bad' && 'border-transparent bg-critical/15 text-critical',
        tone === 'run' && 'border-warning text-warning',
        tone === 'idle' && 'border-line text-ink-2',
      )}
    >
      {tone === 'ok' ? <Check className="size-3" /> : tone === 'bad' ? <X className="size-3" /> : n}
    </span>
  );
}

function UpdateRow({ children }: { children: React.ReactNode }) {
  return <li className="flex flex-wrap items-center gap-3 border-t border-line py-2.5 text-[13px]">{children}</li>;
}

function Unmanaged({ s }: { s: ServerDetail }) {
  return (
    <UpdateRow>
      <ServerName name={s.name} color={s.color} isOrigin={s.isOrigin} dim />
      <span className="min-w-0 flex-1 text-xs text-ink-3">{t('sv.update.hint', { c: `${s.id.toUpperCase()}_UPDATE_CONTAINER`, v: `${s.id.toUpperCase()}_UPDATE_URL` })}</span>
    </UpdateRow>
  );
}

function UpdatePanel({ view, o, servers, onUpdateAll, onDone }: { view: PanelView; o: Overview; servers: ServerDetail[]; onUpdateAll: () => void; onDone: () => void }) {
  const byId = (id: string) => servers.find((s) => s.id === id);
  const offer = o.rolloutOffer;
  const rollout = o.rollout;
  const check = <CheckUpdatesButton onDone={onDone} variant="ghost" />;

  if (view === 'offer' && offer) {
    const included = offer.servers.map(byId).filter((s): s is ServerDetail => !!s);
    const excluded = offer.excluded.map(byId).filter((s): s is ServerDetail => !!s);
    return (
      <Card>
        <CardHeader
          icon={<ArrowUpCircle className="size-4 text-warning" />}
          title={t('sv.ro.offerTitle', { v: offer.target })}
          subtitle={t(included.length === 1 ? 'sv.ro.offerTextOne' : 'sv.ro.offerTextMany', { v: offer.target, n: included.length })}
          right={check}
        />
        <div className="px-5 pb-4">
          <ul>
            {included.map((s, i) => (
              <UpdateRow key={s.id}>
                <Idx n={i + 1} tone="idle" />
                <ServerName name={s.name} color={s.color} isOrigin={s.isOrigin} />
                <span className="tnum whitespace-nowrap text-ink-2">
                  {s.version ?? '–'}
                  <span className="px-1 text-ink-3">→</span>
                  {offer.target}
                </span>
                <span className="flex-1" />
                <span className="text-xs whitespace-nowrap text-ink-3">{methodLabel(s.updateMethod)}</span>
              </UpdateRow>
            ))}
            {excluded.map((s) => (
              <Unmanaged key={s.id} s={s} />
            ))}
          </ul>
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-3.5">
            <small className="text-xs text-ink-3">{t('sv.ro.originLast')}</small>
            <Button variant="primary" icon={<ArrowUpCircle className="size-4" />} onClick={onUpdateAll}>
              {t('sv.update.all')}
            </Button>
          </div>
        </div>
      </Card>
    );
  }

  if (view === 'waiting') {
    const waiting = servers.filter((s) => s.readiness === 'waiting');
    const version = waiting[0]?.updateAvailable ?? '';
    const rows = servers.filter((s) => s.readiness === 'ready' || s.readiness === 'waiting' || s.readiness === 'unmanaged');
    return (
      <Card>
        <CardHeader
          icon={<Clock className="size-4" />}
          title={t('sv.ro.waitingTitle', { v: version })}
          subtitle={t('sv.ro.waitingText', { v: version, names: waiting.map((s) => s.name).join(', ') })}
          right={check}
        />
        <ul className="px-5 pb-4">
          {rows.map((s) =>
            s.readiness === 'unmanaged' ? (
              <Unmanaged key={s.id} s={s} />
            ) : (
              <UpdateRow key={s.id}>
                <ServerName name={s.name} color={s.color} isOrigin={s.isOrigin} />
                <span className="tnum whitespace-nowrap text-ink-2">{s.version ?? '–'}</span>
                <span className="flex-1" />
                {s.readiness === 'waiting' ? (
                  <span className="inline-flex items-center gap-1.5 text-xs whitespace-nowrap text-warning">
                    <Clock className="size-3.5" />
                    {t('sv.ro.waitingImage')}
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1.5 text-xs whitespace-nowrap text-good">
                    <Check className="size-3.5" />
                    {t('sv.ro.ready')}
                  </span>
                )}
              </UpdateRow>
            ),
          )}
        </ul>
      </Card>
    );
  }

  if (!rollout) return null;
  return <RolloutCard rollout={rollout} servers={servers} check={check} retry={offer ? onUpdateAll : undefined} />;
}

function RolloutCard({ rollout, servers, check, retry }: { rollout: RolloutState; servers: ServerDetail[]; check: React.ReactNode; retry?: () => void }) {
  const { steps } = rollout;
  const running = rollout.state === 'running';
  const activeAt = steps.findIndex((s) => s.state === 'updating' || s.state === 'verifying');
  const current = activeAt >= 0 ? activeAt + 1 : Math.min(steps.length, steps.filter((s) => s.state === 'done').length + 1);
  const finished = rollout.finishedAt;
  const header =
    rollout.state === 'running'
      ? { icon: <Loader2 className="size-4 animate-spin text-warning" />, title: t('sv.ro.runningTitle', { v: rollout.target }), text: t('sv.ro.runningText', { i: current, n: steps.length }) }
      : rollout.state === 'failed'
        ? { icon: <TriangleAlert className="size-4 text-critical" />, title: t('sv.ro.failedTitle', { v: rollout.target }), text: rollout.error ?? '' }
        : {
            icon: <Check className="size-4 text-good" />,
            title: t('sv.ro.doneTitle', { v: rollout.target }),
            text: finished ? t('sv.ro.doneText', { t: fmtTime(finished), d: fmtDuration(finished - rollout.startedAt) }) : '',
          };
  return (
    <Card>
      <CardHeader icon={header.icon} title={header.title} subtitle={header.text || undefined} right={running ? undefined : check} />
      <div className="px-5 pb-4">
        <ul>
          {steps.map((step, i) => (
            <StepRow key={step.server} step={step} index={i + 1} server={servers.find((s) => s.id === step.server)} target={rollout.target} />
          ))}
        </ul>
        {rollout.state === 'failed' && <div className="mt-1 rounded-lg bg-critical/12 px-3 py-2 text-[12.5px]">{t('sv.ro.failedNote')}</div>}
        {rollout.state === 'failed' && retry && (
          <div className="mt-3 flex justify-end">
            <Button variant="primary" icon={<ArrowUpCircle className="size-4" />} onClick={retry}>
              {t('sv.update.all')}
            </Button>
          </div>
        )}
      </div>
    </Card>
  );
}

const STEP_TONE: Record<RolloutStep['state'], Tone> = { pending: 'idle', updating: 'run', verifying: 'run', done: 'ok', failed: 'bad', skipped: 'idle' };
const STATE_TEXT: Record<Tone, string> = { ok: 'text-good', bad: 'text-critical', run: 'text-warning', idle: 'text-ink-3' };

function StepRow({ step, index, server, target }: { step: RolloutStep; index: number; server?: ServerDetail; target: string }) {
  const tone = STEP_TONE[step.state];
  const busy = step.state === 'updating' || step.state === 'verifying';
  const label =
    step.state === 'verifying' ? t('sv.ro.state.verifying', { n: step.passes ?? 0 }) : t(`sv.ro.state.${step.state}` as Key);
  const checks: Array<[Key, boolean | null]> | null = step.checks
    ? [
        ['sv.ro.check.api', step.checks.api],
        ['sv.ro.check.version', step.checks.version],
        ['sv.ro.check.protection', step.checks.protection],
        ['sv.ro.check.dns', step.checks.dns],
      ]
    : null;
  return (
    <UpdateRow>
      <Idx n={index} tone={tone} />
      <ServerName name={step.name} color={server?.color} isOrigin={server?.isOrigin} dim={step.state === 'skipped'} />
      <span className="tnum whitespace-nowrap text-ink-2">
        {step.from}
        <span className="px-1 text-ink-3">→</span>
        {step.state === 'skipped' ? target : (step.to ?? target)}
      </span>
      <span className="flex-1" />
      <span className={cx('inline-flex items-center gap-1.5 text-xs whitespace-nowrap', STATE_TEXT[tone])}>
        {busy && <Loader2 className="size-3.5 animate-spin" />}
        {label}
      </span>
      {checks && (
        <div className="flex basis-full flex-wrap gap-1.5 pl-[34px]">
          {checks.map(([key, value]) => (
            <CheckChip key={key} name={t(key)} value={value} spinning={step.state === 'verifying'} />
          ))}
        </div>
      )}
    </UpdateRow>
  );
}

function CheckChip({ name, value, spinning }: { name: string; value: boolean | null; spinning: boolean }) {
  const result = value === true ? 'passed' : value === false ? 'failed' : 'pending';
  const text = `${name}: ${t(`sv.ro.check.${result}` as Key)}`;
  return (
    <span
      role="img"
      aria-label={text}
      title={text}
      className={cx(
        'inline-flex items-center gap-1.5 rounded-full border py-0.5 pr-2.5 pl-2 text-[11.5px]',
        value === false ? 'border-critical/45 text-ink' : 'border-line text-ink-2',
        value === null && 'text-ink-3',
      )}
    >
      {value === true ? (
        <Check className="size-3 text-good" />
      ) : value === false ? (
        <X className="size-3 text-critical" />
      ) : spinning ? (
        <Loader2 className="size-3 animate-spin text-warning" />
      ) : (
        <Clock className="size-3 text-ink-3" />
      )}
      {name}
    </span>
  );
}

function RolloutDialog({ offer, servers, total, onClose, onDone }: { offer: NonNullable<Overview['rolloutOffer']>; servers: ServerDetail[]; total: number; onClose: () => void; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const confirmUpdate = async () => {
    setBusy(true);
    try {
      await postJson('api/actions/update-all');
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

  const included = offer.servers.map((id) => servers.find((s) => s.id === id)).filter((s): s is ServerDetail => !!s);
  const origin = included.find((s) => s.isOrigin);
  const others = included.filter((s) => !s.isOrigin).map((s) => s.name).join(', ');
  const order = origin
    ? others
      ? t('sv.ro.dlg.order', { first: others, origin: origin.name })
      : t('sv.ro.dlg.orderOnly', { origin: origin.name })
    : t('sv.ro.dlg.orderNoOrigin', { first: others });
  const points = [order, total > 1 ? t('sv.ro.dlg.other') : t('sv.ro.dlg.single'), t('sv.ro.dlg.checks'), t('sv.ro.dlg.stop')];
  const title = t('sv.ro.dlg.title', { v: offer.target });
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <button aria-label={t('common.close')} tabIndex={-1} disabled={busy} className="absolute inset-0 bg-black/60" onClick={onClose} />
      <div ref={dialog} role="dialog" aria-modal="true" aria-label={title} className="relative w-full max-w-md space-y-3 rounded-xl border border-line bg-page p-5">
        <h3 className="text-[15px] font-semibold">{title}</h3>
        <ul className="grid gap-2 text-[13px] text-ink-2">
          {points.map((p) => (
            <li key={p} className="flex gap-2.5">
              <span className="mt-[7px] size-1.5 shrink-0 rounded-full bg-ink-3" />
              <span>{p}</span>
            </li>
          ))}
        </ul>
        <div className="flex justify-end gap-2 pt-1">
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

function ServerCard({ s }: { s: ServerDetail }) {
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

