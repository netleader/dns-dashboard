import { Pencil, Plus, Trash2 } from 'lucide-react';
import { type FormEvent, type ReactNode, useId, useState } from 'react';
import { useToast } from '../../components/bits';
import { Badge, Button, Card, CardHeader, Empty, ErrorNote, Skeleton } from '../../components/ui';
import {
  type ActionResult,
  type AgClient,
  type AgSchedule,
  type AgWeekday,
  type BlockedServicesSettings,
  type ClientsSettings,
  sendJson,
} from '../../lib/api';
import { useApi } from '../../lib/hooks';
import { t } from '../../lib/i18n';
import type { SettingsTabProps } from '../Settings';

const PATH = 'api/settings/clients';
const DAY_MS = 86_400_000;
const MIN_MS = 60_000;
/** Display order (Monday first); AdGuard's keys are `sun` … `sat`. */
const DAYS: AgWeekday[] = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const ENGINES = ['bing', 'duckduckgo', 'ecosia', 'google', 'pixabay', 'yandex', 'youtube'] as const;

const inputCls =
  'w-full rounded-xl border border-line bg-white/[0.03] px-3 py-1.5 text-[13px] text-ink outline-none focus:border-ink-3 disabled:opacity-50';

/** Client data as edited in the form: every editable field set (AdGuard v0.107 defaults for new clients). */
type Draft = AgClient & {
  tags: string[];
  blocked_services: string[];
  upstreams: string[];
  safe_search: NonNullable<AgClient['safe_search']>;
  blocked_services_schedule: AgSchedule;
};

function draftOf(client: Partial<AgClient>): Draft {
  return {
    use_global_settings: true,
    filtering_enabled: true,
    parental_enabled: false,
    safebrowsing_enabled: false,
    use_global_blocked_services: true,
    upstreams_cache_enabled: false,
    upstreams_cache_size: 0,
    ignore_querylog: false,
    ignore_statistics: false,
    ...client,
    name: client.name ?? '',
    ids: client.ids ?? [],
    tags: client.tags ?? [],
    blocked_services: client.blocked_services ?? [],
    upstreams: client.upstreams ?? [],
    safe_search: client.safe_search ?? { enabled: false, bing: true, duckduckgo: true, ecosia: true, google: true, pixabay: true, yandex: true, youtube: true },
    blocked_services_schedule: client.blocked_services_schedule ?? { time_zone: 'Local' },
  };
}

/** The form being shown: a new client (optionally pre-filled) or an existing one identified by its name. */
interface Editing {
  original: string | null;
  draft: Draft;
}

const lines = (v: string) => v.split('\n').map((s) => s.trim()).filter(Boolean);

/** ms since midnight -> "HH:MM" for `<input type="time">` (24:00 is shown as 23:59). */
function msToTime(ms: number): string {
  const min = Math.min(Math.floor(ms / MIN_MS), 24 * 60 - 1);
  return `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
}

/** "HH:MM" -> ms since midnight, or null when the input is empty or malformed. */
function timeToMs(value: string): number | null {
  const m = /^(\d{2}):(\d{2})/.exec(value);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  return h < 24 && min < 60 ? (h * 60 + min) * MIN_MS : null;
}

type Run = (request: () => Promise<ActionResult>, success: string) => Promise<boolean>;

export function ClientsTab(_: SettingsTabProps) {
  const { data, error, reload } = useApi<ClientsSettings>(PATH);
  const toast = useToast();
  const [editing, setEditing] = useState<Editing | null>(null);

  /** Sends a write, reports the outcome as a toast and reloads the list on success. */
  const run: Run = async (request, success) => {
    try {
      const r = await request();
      const failed = r.results?.filter((x) => !x.ok) ?? [];
      if (failed.length) toast('critical', failed.map((f) => `${f.name}: ${f.error}`).join(' · '));
      else {
        const sync = r.synced ? t('settings.synced') : r.syncError ? t('settings.syncFailed', { e: r.syncError }) : '';
        toast(r.syncError ? 'critical' : 'good', success + sync);
      }
      await reload();
      return true;
    } catch (err) {
      toast('critical', err instanceof Error ? err.message : String(err));
      return false;
    }
  };

  if (error && !data) return <ErrorNote>{error}</ErrorNote>;
  return (
    <div className="space-y-5">
      {editing && data && (
        <ClientForm
          key={editing.original ?? `new:${editing.draft.ids.join(',')}`}
          editing={editing}
          supportedTags={data.supportedTags}
          run={run}
          close={() => setEditing(null)}
        />
      )}
      <PersistentSection
        clients={data?.clients}
        run={run}
        onNew={() => setEditing({ original: null, draft: draftOf({}) })}
        onEdit={(c) => setEditing({ original: c.name, draft: draftOf(c) })}
      />
      <RuntimeSection
        autoClients={data?.autoClients}
        onAdd={(ip, name) => setEditing({ original: null, draft: draftOf({ name, ids: [ip] }) })}
      />
    </div>
  );
}

function Section({ title, subtitle, right, children }: { title: string; subtitle: string; right?: ReactNode; children: ReactNode }) {
  const headingId = useId();
  return (
    <Card aria-labelledby={headingId}>
      <CardHeader title={<span id={headingId}>{title}</span>} subtitle={subtitle} right={right} />
      {children}
    </Card>
  );
}

const Loading = () => (
  <div className="space-y-2 px-5 py-3">
    <Skeleton className="h-10" />
    <Skeleton className="h-10" />
  </div>
);

function PersistentSection({
  clients,
  run,
  onNew,
  onEdit,
}: {
  clients: AgClient[] | undefined;
  run: Run;
  onNew: () => void;
  onEdit: (c: AgClient) => void;
}) {
  return (
    <Section
      title={t('pc.persistent')}
      subtitle={t('pc.persistentHint')}
      right={
        <Button variant="subtle" onClick={onNew} icon={<Plus className="size-4" />}>
          {t('pc.new')}
        </Button>
      }
    >
      {!clients ? (
        <Loading />
      ) : clients.length === 0 ? (
        <Empty>{t('pc.empty')}</Empty>
      ) : (
        <ul className="divide-y divide-line px-5 pb-2">
          {clients.map((c) => (
            <ClientRow key={c.name} client={c} run={run} onEdit={() => onEdit(c)} />
          ))}
        </ul>
      )}
    </Section>
  );
}

function ClientRow({ client, run, onEdit }: { client: AgClient; run: Run; onEdit: () => void }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  const remove = async () => {
    setBusy(true);
    const ok = await run(
      () => sendJson('DELETE', `${PATH}/${encodeURIComponent(client.name)}`),
      t('pc.toast.deleted', { name: client.name }),
    );
    setBusy(false);
    if (ok) setConfirming(false);
  };

  return (
    <li className="flex items-center gap-3 py-3">
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-medium text-ink">{client.name}</div>
        <div className="truncate text-xs text-ink-3">{client.ids.join(', ')}</div>
        {(client.tags?.length ?? 0) > 0 && (
          <div className="mt-1 flex flex-wrap gap-1">
            {client.tags!.map((tag) => (
              <Badge key={tag}>{tag}</Badge>
            ))}
          </div>
        )}
      </div>
      {confirming ? (
        <div className="flex shrink-0 gap-1.5">
          <Button variant="danger" loading={busy} onClick={() => void remove()} aria-label={t('pc.confirm', { name: client.name })}>
            {t('pc.deleteShort')}
          </Button>
          <Button variant="ghost" disabled={busy} onClick={() => setConfirming(false)}>
            {t('pc.cancel')}
          </Button>
        </div>
      ) : (
        <div className="flex shrink-0 gap-1">
          <Button variant="ghost" onClick={onEdit} aria-label={t('pc.edit', { name: client.name })} icon={<Pencil className="size-4" />} />
          <Button
            variant="ghost"
            onClick={() => setConfirming(true)}
            aria-label={t('pc.delete', { name: client.name })}
            icon={<Trash2 className="size-4" />}
          />
        </div>
      )}
    </li>
  );
}

function RuntimeSection({
  autoClients,
  onAdd,
}: {
  autoClients: ClientsSettings['autoClients'] | undefined;
  onAdd: (ip: string, name: string) => void;
}) {
  return (
    <Section title={t('pc.runtime')} subtitle={t('pc.runtimeHint')}>
      {!autoClients ? (
        <Loading />
      ) : autoClients.length === 0 ? (
        <Empty>{t('pc.noRuntime')}</Empty>
      ) : (
        <ul className="divide-y divide-line px-5 pb-2">
          {autoClients.map((a) => (
            <li key={a.ip} className="flex items-center gap-3 py-2.5">
              <div className="min-w-0 flex-1">
                <span className="text-sm text-ink">{a.ip}</span>
                {a.name && <span className="ml-2 text-xs text-ink-3">{a.name}</span>}
              </div>
              <Badge>{a.source}</Badge>
              <Button
                variant="ghost"
                onClick={() => onAdd(a.ip, a.name)}
                aria-label={t('pc.addFrom', { ip: a.ip })}
                icon={<Plus className="size-4" />}
              >
                {t('pc.add')}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

function Check({ checked, onChange, disabled, children }: { checked: boolean; onChange: (v: boolean) => void; disabled?: boolean; children: ReactNode }) {
  return (
    <label className="flex cursor-pointer items-center gap-2 text-[13px] text-ink">
      <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      {children}
    </label>
  );
}

function ClientForm({
  editing,
  supportedTags,
  run,
  close,
}: {
  editing: Editing;
  supportedTags: string[];
  run: Run;
  close: () => void;
}) {
  const nameId = useId();
  const idsId = useId();
  const upstreamsId = useId();
  const [draft, setDraft] = useState(editing.draft);
  const [idsText, setIdsText] = useState(editing.draft.ids.join('\n'));
  const [upstreamsText, setUpstreamsText] = useState(editing.draft.upstreams.join('\n'));
  const [invalid, setInvalid] = useState(false);
  const [busy, setBusy] = useState(false);
  const catalogue = useApi<BlockedServicesSettings>(draft.use_global_blocked_services ? null : 'api/settings/blocked-services');

  const set = (patch: Partial<Draft>) => setDraft((prev) => ({ ...prev, ...patch }));
  const toggleIn = (list: string[], v: string, on: boolean) => (on ? [...list.filter((x) => x !== v), v] : list.filter((x) => x !== v));
  const schedule = draft.blocked_services_schedule;
  const setDay = (d: AgWeekday, range: { start: number; end: number } | undefined) => {
    const next: AgSchedule = { ...schedule };
    if (range) next[d] = range;
    else delete next[d];
    set({ blocked_services_schedule: next });
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const name = draft.name.trim();
    const ids = lines(idsText);
    if (!name || ids.length === 0) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    const body: Draft = { ...draft, name, ids, upstreams: lines(upstreamsText) };
    setBusy(true);
    const ok = await run(
      () =>
        editing.original === null
          ? sendJson('POST', PATH, body)
          : sendJson('PUT', `${PATH}/${encodeURIComponent(editing.original)}`, body),
      t('pc.toast.saved', { name }),
    );
    setBusy(false);
    if (ok) close();
  };

  const own = !draft.use_global_settings;
  return (
    <Card>
      <CardHeader title={editing.original === null ? t('pc.formNew') : t('pc.formEdit', { name: editing.original })} />
      <form onSubmit={(e) => void submit(e)} className="space-y-4 px-5 pb-5">
        <div className="grid gap-3 md:grid-cols-2">
          <div>
            <label htmlFor={nameId} className="mb-1 block text-xs text-ink-3">
              {t('pc.name')}
            </label>
            <input id={nameId} type="text" value={draft.name} onChange={(e) => set({ name: e.target.value })} className={inputCls} />
          </div>
          <div>
            <label htmlFor={idsId} className="mb-1 block text-xs text-ink-3">
              {t('pc.ids')}
            </label>
            <textarea id={idsId} rows={3} value={idsText} onChange={(e) => setIdsText(e.target.value)} className={`${inputCls} font-mono`} />
          </div>
        </div>

        {supportedTags.length > 0 && (
          <fieldset>
            <legend className="mb-2 text-xs font-semibold tracking-wide text-ink-3 uppercase">{t('pc.tags')}</legend>
            <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3 lg:grid-cols-4">
              {supportedTags.map((tag) => (
                <Check key={tag} checked={draft.tags.includes(tag)} onChange={(on) => set({ tags: toggleIn(draft.tags, tag, on) })}>
                  {tag}
                </Check>
              ))}
            </div>
          </fieldset>
        )}

        <fieldset className="space-y-1.5">
          <Check checked={!!draft.use_global_settings} onChange={(v) => set({ use_global_settings: v })}>
            {t('pc.useGlobal')}
          </Check>
          <div className="space-y-1.5 pl-6">
            <Check checked={!!draft.filtering_enabled} disabled={!own} onChange={(v) => set({ filtering_enabled: v })}>
              {t('pc.filtering')}
            </Check>
            <Check checked={!!draft.safebrowsing_enabled} disabled={!own} onChange={(v) => set({ safebrowsing_enabled: v })}>
              {t('pc.safebrowsing')}
            </Check>
            <Check checked={!!draft.parental_enabled} disabled={!own} onChange={(v) => set({ parental_enabled: v })}>
              {t('pc.parental')}
            </Check>
            <Check
              checked={draft.safe_search.enabled}
              disabled={!own}
              onChange={(v) => set({ safe_search: { ...draft.safe_search, enabled: v } })}
            >
              {t('pc.safeSearch')}
            </Check>
            {own && draft.safe_search.enabled && (
              <div className="flex flex-wrap gap-3 pl-6">
                {ENGINES.map((engine) => (
                  <Check
                    key={engine}
                    checked={draft.safe_search[engine] ?? false}
                    onChange={(v) => set({ safe_search: { ...draft.safe_search, [engine]: v } })}
                  >
                    {engine}
                  </Check>
                ))}
              </div>
            )}
          </div>
        </fieldset>

        <fieldset className="space-y-2">
          <Check checked={!!draft.use_global_blocked_services} onChange={(v) => set({ use_global_blocked_services: v })}>
            {t('pc.useGlobalServices')}
          </Check>
          {!draft.use_global_blocked_services && (
            <div className="space-y-3 pl-6">
              {catalogue.error && <ErrorNote>{catalogue.error}</ErrorNote>}
              {!catalogue.data && !catalogue.error && <Skeleton className="h-16" />}
              {catalogue.data && (
                <div>
                  <div className="mb-1 text-xs text-ink-3">{t('pc.services')}</div>
                  <div className="grid max-h-60 grid-cols-1 gap-1 overflow-y-auto sm:grid-cols-2 lg:grid-cols-3">
                    {catalogue.data.services.map((s) => (
                      <Check
                        key={s.id}
                        checked={draft.blocked_services.includes(s.id)}
                        onChange={(on) => set({ blocked_services: toggleIn(draft.blocked_services, s.id, on) })}
                      >
                        {s.name}
                      </Check>
                    ))}
                  </div>
                </div>
              )}
              <label className="flex items-center gap-3 text-[13px] text-ink-2">
                {t('pc.timeZone')}
                <input
                  value={schedule.time_zone}
                  onChange={(e) => set({ blocked_services_schedule: { ...schedule, time_zone: e.target.value } })}
                  className={`${inputCls} max-w-56`}
                />
              </label>
              {DAYS.map((d) => {
                const range = schedule[d];
                const day = t(`bs.day.${d}`);
                return (
                  <div key={d} className="flex flex-wrap items-center gap-3 text-[13px] text-ink-2">
                    <Check checked={!!range} onChange={(on) => setDay(d, on ? { start: 0, end: DAY_MS } : undefined)}>
                      {t('pc.pause', { day })}
                    </Check>
                    {range && (
                      <>
                        <label className="flex items-center gap-2">
                          {t('pc.start')}
                          <input
                            type="time"
                            value={msToTime(range.start)}
                            onChange={(e) => {
                              const ms = timeToMs(e.target.value);
                              if (ms !== null) setDay(d, { ...range, start: ms });
                            }}
                            className={`${inputCls} w-auto`}
                          />
                        </label>
                        <label className="flex items-center gap-2">
                          {t('pc.end')}
                          <input
                            type="time"
                            value={msToTime(range.end)}
                            onChange={(e) => {
                              const ms = timeToMs(e.target.value);
                              if (ms !== null) setDay(d, { ...range, end: ms });
                            }}
                            className={`${inputCls} w-auto`}
                          />
                        </label>
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </fieldset>

        <div className="grid gap-3 md:grid-cols-2">
          <div>
            <label htmlFor={upstreamsId} className="mb-1 block text-xs text-ink-3">
              {t('pc.upstreams')}
            </label>
            <textarea
              id={upstreamsId}
              rows={3}
              value={upstreamsText}
              onChange={(e) => setUpstreamsText(e.target.value)}
              className={`${inputCls} font-mono`}
            />
          </div>
          <div className="space-y-2">
            <Check checked={!!draft.upstreams_cache_enabled} onChange={(v) => set({ upstreams_cache_enabled: v })}>
              {t('pc.cacheEnabled')}
            </Check>
            <label className="flex items-center gap-3 text-[13px] text-ink-2">
              {t('pc.cacheSize')}
              <input
                type="number"
                min={0}
                step={1}
                value={draft.upstreams_cache_size ?? 0}
                disabled={!draft.upstreams_cache_enabled}
                onChange={(e) => set({ upstreams_cache_size: Math.max(0, Math.floor(Number(e.target.value) || 0)) })}
                className={`${inputCls} max-w-40`}
              />
            </label>
            <Check checked={!!draft.ignore_querylog} onChange={(v) => set({ ignore_querylog: v })}>
              {t('pc.ignoreQuerylog')}
            </Check>
            <Check checked={!!draft.ignore_statistics} onChange={(v) => set({ ignore_statistics: v })}>
              {t('pc.ignoreStatistics')}
            </Check>
          </div>
        </div>

        {invalid && <p className="text-xs text-critical">{t('pc.invalid')}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" disabled={busy} onClick={close}>
            {t('pc.cancel')}
          </Button>
          <Button type="submit" variant="primary" loading={busy}>
            {t('settings.save')}
          </Button>
        </div>
      </form>
    </Card>
  );
}
