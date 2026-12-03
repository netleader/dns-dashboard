import { ChevronDown, Save, ShieldCheck } from 'lucide-react';
import { type ReactNode, useEffect, useId, useState } from 'react';
import { useToast } from '../../components/bits';
import { Button, Card, CardHeader, ErrorNote, Skeleton, cx } from '../../components/ui';
import { type ActionResult, type GeneralPatch, type GeneralSettings, putJson } from '../../lib/api';
import { useApi } from '../../lib/hooks';
import { t } from '../../lib/i18n';

const HOUR = 3600_000;
const PATH = 'api/settings/general';

/** Brand names are not translated. */
const ENGINES: Array<[Exclude<keyof GeneralSettings['safesearch'], 'enabled'>, string]> = [
  ['bing', 'Bing'],
  ['duckduckgo', 'DuckDuckGo'],
  ['ecosia', 'Ecosia'],
  ['google', 'Google'],
  ['pixabay', 'Pixabay'],
  ['yandex', 'Yandex'],
  ['youtube', 'YouTube'],
];
/** Filter list update interval in hours. */
const FILTERING_INTERVALS = [0, 1, 12, 24, 72, 168];
/** Retention in milliseconds. */
const QUERYLOG_INTERVALS = [6, 24, 7 * 24, 30 * 24, 90 * 24].map((h) => h * HOUR);
const STATS_INTERVALS = [24, 7 * 24, 30 * 24, 90 * 24].map((h) => h * HOUR);
const SECTIONS = ['safesearch', 'filtering', 'querylog', 'stats'] as const;

function hoursLabel(h: number) {
  if (h === 0) return t('gen.never');
  if (h === 1) return t('gen.hour');
  if (h === 24) return t('gen.day');
  if (h % 24 === 0) return t('gen.days', { n: h / 24 });
  return t('gen.hours', { n: h });
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Only the fields that differ from the loaded settings. */
function changes(base: GeneralSettings, draft: GeneralSettings): GeneralPatch {
  const patch: Record<string, unknown> = {};
  if (draft.safebrowsing !== base.safebrowsing) patch.safebrowsing = draft.safebrowsing;
  if (draft.parental !== base.parental) patch.parental = draft.parental;
  for (const key of SECTIONS) {
    const before = base[key] as unknown as Record<string, unknown>;
    const changed = Object.entries(draft[key]).filter(([k, v]) => !same(v, before[k]));
    if (changed.length) patch[key] = Object.fromEntries(changed);
  }
  return patch as GeneralPatch;
}

export function GeneralSettingsTab() {
  const { data, error, reload } = useApi<GeneralSettings>(PATH);
  const [draft, setDraft] = useState<GeneralSettings | null>(null);
  const [busy, setBusy] = useState(false);
  const toast = useToast();

  useEffect(() => setDraft(data), [data]);

  if (error && !data) return <ErrorNote>{error}</ErrorNote>;
  if (!data || !draft)
    return (
      <div className="grid gap-5 lg:grid-cols-2">
        <Skeleton className="h-64 rounded-xl" />
        <Skeleton className="h-64 rounded-xl" />
      </div>
    );

  const patch = changes(data, draft);
  const dirty = Object.keys(patch).length > 0;
  const set = <K extends keyof GeneralSettings>(key: K, value: GeneralSettings[K]) => setDraft({ ...draft, [key]: value });
  const setIn = <K extends (typeof SECTIONS)[number]>(key: K, value: Partial<GeneralSettings[K]>) =>
    setDraft({ ...draft, [key]: { ...draft[key], ...value } });

  const save = async () => {
    setBusy(true);
    try {
      const r = await putJson<ActionResult>(PATH, patch);
      const failed = r.results?.filter((x) => !x.ok) ?? [];
      if (failed.length) toast('critical', failed.map((f) => `${f.name}: ${f.error}`).join(' · '));
      else toast('good', t('gen.saved') + (r.synced ? t('gen.synced') : r.syncError ? t('gen.syncFailed', { e: r.syncError }) : ''));
      await reload();
    } catch (err) {
      toast('critical', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-xs text-ink-3">{t('gen.target')}</p>
        <div className="flex gap-2">
          <Button variant="ghost" disabled={!dirty || busy} onClick={() => setDraft(data)}>
            {t('gen.reset')}
          </Button>
          <Button variant="primary" icon={<Save className="size-4" />} loading={busy} disabled={!dirty} onClick={() => void save()}>
            {t('gen.save')}
          </Button>
        </div>
      </div>

      <div className="grid gap-5 lg:grid-cols-2">
        <Card>
          <CardHeader title={t('gen.protection')} subtitle={t('gen.protectionSub')} icon={<ShieldCheck className="size-4" />} />
          <div className="divide-y divide-line pb-2">
            <Switch label={t('gen.safebrowsing')} hint={t('gen.safebrowsingHint')} checked={draft.safebrowsing} onChange={(v) => set('safebrowsing', v)} />
            <Switch label={t('gen.parental')} hint={t('gen.parentalHint')} checked={draft.parental} onChange={(v) => set('parental', v)} />
            <Switch label={t('gen.safesearch')} hint={t('gen.safesearchHint')} checked={draft.safesearch.enabled} onChange={(v) => setIn('safesearch', { enabled: v })} />
            <div className="px-5 py-3">
              <div className="mb-2 text-xs text-ink-3">{t('gen.safesearchEngines')}</div>
              <div className={cx('grid grid-cols-2 gap-x-6 sm:grid-cols-3', !draft.safesearch.enabled && 'opacity-60')}>
                {ENGINES.map(([key, name]) => (
                  <Switch key={key} compact label={name} checked={draft.safesearch[key]} onChange={(v) => setIn('safesearch', { [key]: v })} />
                ))}
              </div>
            </div>
          </div>
        </Card>

        <div className="space-y-5">
          <Card>
            <CardHeader title={t('gen.filtering')} />
            <div className="divide-y divide-line pb-2">
              <Switch label={t('gen.filteringEnabled')} checked={draft.filtering.enabled} onChange={(v) => setIn('filtering', { enabled: v })} />
              <IntervalSelect
                label={t('gen.filteringInterval')}
                value={draft.filtering.interval}
                options={FILTERING_INTERVALS.map((h) => ({ value: h, label: hoursLabel(h) }))}
                onChange={(v) => setIn('filtering', { interval: v })}
              />
            </div>
          </Card>

          <Card>
            <CardHeader title={t('gen.querylog')} />
            <div className="divide-y divide-line pb-2">
              <Switch label={t('gen.querylogEnabled')} checked={draft.querylog.enabled} onChange={(v) => setIn('querylog', { enabled: v })} />
              <IntervalSelect
                label={t('gen.querylogInterval')}
                value={draft.querylog.interval}
                options={QUERYLOG_INTERVALS.map((ms) => ({ value: ms, label: hoursLabel(ms / HOUR) }))}
                onChange={(v) => setIn('querylog', { interval: v })}
              />
              <Switch
                label={t('gen.anonymize')}
                hint={t('gen.anonymizeHint')}
                checked={draft.querylog.anonymize_client_ip}
                onChange={(v) => setIn('querylog', { anonymize_client_ip: v })}
              />
            </div>
          </Card>

          <Card>
            <CardHeader title={t('gen.stats')} />
            <div className="divide-y divide-line pb-2">
              <Switch label={t('gen.statsEnabled')} checked={draft.stats.enabled} onChange={(v) => setIn('stats', { enabled: v })} />
              <IntervalSelect
                label={t('gen.statsInterval')}
                value={draft.stats.interval}
                options={STATS_INTERVALS.map((ms) => ({ value: ms, label: hoursLabel(ms / HOUR) }))}
                onChange={(v) => setIn('stats', { interval: v })}
              />
            </div>
          </Card>
        </div>
      </div>
    </div>
  );
}

function Switch({ label, hint, checked, onChange, compact }: { label: ReactNode; hint?: ReactNode; checked: boolean; onChange: (v: boolean) => void; compact?: boolean }) {
  const id = useId();
  return (
    <div className={cx('flex items-center justify-between gap-4', compact ? 'py-1.5' : 'px-5 py-3')}>
      <div className="min-w-0">
        <div id={id} className="text-[13px] font-medium text-ink">
          {label}
        </div>
        {hint && <div className="mt-0.5 text-xs text-ink-3">{hint}</div>}
      </div>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-labelledby={id}
        onClick={() => onChange(!checked)}
        className={cx(
          'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border border-line transition-colors',
          checked ? 'bg-good/80' : 'bg-white/[0.08]',
        )}
      >
        <span className={cx('inline-block size-3.5 rounded-full bg-white shadow transition-transform', checked ? 'translate-x-[18px]' : 'translate-x-[2px]')} />
      </button>
    </div>
  );
}

function IntervalSelect({ label, value, options, onChange }: { label: string; value: number; options: Array<{ value: number; label: string }>; onChange: (v: number) => void }) {
  // Keep a value AdGuard reports outside the known choices selectable instead of silently replacing it.
  const all = options.some((o) => o.value === value) ? options : [...options, { value, label: String(value) }];
  return (
    <div className="flex items-center justify-between gap-4 px-5 py-3">
      <span className="text-[13px] font-medium text-ink">{label}</span>
      <label className="relative shrink-0">
        <select
          value={value}
          onChange={(e) => onChange(Number(e.target.value))}
          className="appearance-none rounded-xl border border-line bg-card-solid py-1.5 pr-9 pl-3 text-[13px] text-ink focus:border-white/30 focus:outline-none"
          aria-label={label}
        >
          {all.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
        <ChevronDown className="pointer-events-none absolute top-1/2 right-3 size-4 -translate-y-1/2 text-ink-3" />
      </label>
    </div>
  );
}
