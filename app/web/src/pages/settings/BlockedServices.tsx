import { Search } from 'lucide-react';
import { useMemo, useState } from 'react';
import { useToast } from '../../components/bits';
import { Button, Card, CardHeader, Empty, ErrorNote, Skeleton } from '../../components/ui';
import { type AgSchedule, type AgWeekday, type BlockedServicesSettings, putJson } from '../../lib/api';
import { useApi } from '../../lib/hooks';
import { t, tMaybe } from '../../lib/i18n';
import type { SettingsTabProps } from '../Settings';

const DAY_MS = 86_400_000;
const MIN_MS = 60_000;
/** Display order (Monday first); AdGuard's keys are `sun` … `sat`. */
const DAYS: AgWeekday[] = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const OTHER = 'other';

interface DayState {
  enabled: boolean;
  start: number;
  end: number;
}

const inputCls =
  'rounded-xl border border-line bg-white/[0.04] px-3 py-1.5 text-[13px] text-ink placeholder:text-ink-3 focus:border-white/30 focus:outline-none disabled:opacity-50';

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

function initialDays(schedule: AgSchedule | null): Record<AgWeekday, DayState> {
  const days = {} as Record<AgWeekday, DayState>;
  for (const d of DAYS) {
    const range = schedule?.[d];
    days[d] = range ? { enabled: true, start: range.start, end: range.end } : { enabled: false, start: 0, end: DAY_MS };
  }
  return days;
}

const groupLabel = (id: string) => tMaybe(`bs.group.${id}`, id.replace(/_/g, ' '));

export function BlockedServicesTab(_: SettingsTabProps) {
  const { data, error } = useApi<BlockedServicesSettings>('api/settings/blocked-services');
  if (error) {
    return (
      <Card>
        <ErrorNote>{error}</ErrorNote>
      </Card>
    );
  }
  if (!data) {
    return (
      <Card className="space-y-2 p-5">
        <Skeleton className="h-6 w-1/3" />
        <Skeleton className="h-40" />
      </Card>
    );
  }
  return <BlockedServicesForm data={data} />;
}

function BlockedServicesForm({ data }: { data: BlockedServicesSettings }) {
  const toast = useToast();
  const [selected, setSelected] = useState(() => new Set(data.ids));
  const [search, setSearch] = useState('');
  const [timeZone, setTimeZone] = useState(data.schedule?.time_zone ?? 'Local');
  const [days, setDays] = useState(() => initialDays(data.schedule));
  const [saving, setSaving] = useState(false);

  const groups = useMemo(() => {
    const q = search.trim().toLowerCase();
    const order = [...data.groups];
    const byGroup = new Map<string, BlockedServicesSettings['services']>();
    for (const s of data.services) {
      if (q && !s.name.toLowerCase().includes(q) && !s.id.toLowerCase().includes(q)) continue;
      const g = s.group ?? OTHER;
      if (!order.includes(g)) order.push(g);
      byGroup.set(g, [...(byGroup.get(g) ?? []), s]);
    }
    return order.filter((g) => byGroup.has(g)).map((g) => ({ id: g, services: byGroup.get(g)! }));
  }, [data, search]);

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const setDay = (d: AgWeekday, patch: Partial<DayState>) => setDays((prev) => ({ ...prev, [d]: { ...prev[d], ...patch } }));

  const save = async () => {
    const schedule: AgSchedule = { time_zone: timeZone.trim() };
    for (const d of DAYS) if (days[d].enabled) schedule[d] = { start: days[d].start, end: days[d].end };
    setSaving(true);
    try {
      const r = await putJson('api/settings/blocked-services', { ids: [...selected], schedule });
      const failed = r.results?.find((x) => !x.ok);
      if (failed) toast('critical', `${failed.name}: ${failed.error}`);
      else toast('good', `${t('settings.saved')}${r.synced ? t('settings.synced') : r.syncError ? t('settings.syncFailed', { e: r.syncError }) : ''}`);
    } catch (err) {
      toast('critical', err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-5">
      <Card>
        <CardHeader
          title={t('bs.title')}
          subtitle={t('bs.subtitle', { n: selected.size, total: data.services.length })}
          right={
            <label className="relative min-w-[220px]">
              <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-ink-3" />
              <input
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={t('bs.search')}
                aria-label={t('bs.search')}
                className={`${inputCls} w-full pl-9`}
              />
            </label>
          }
        />
        <div className="space-y-4 px-5 pb-5">
          {groups.length === 0 && <Empty>{t('bs.noMatch')}</Empty>}
          {groups.map((g) => (
            <fieldset key={g.id}>
              <legend className="mb-2 text-xs font-semibold tracking-wide text-ink-3 uppercase">{groupLabel(g.id)}</legend>
              <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2 lg:grid-cols-3">
                {g.services.map((s) => (
                  <label key={s.id} className="flex cursor-pointer items-center gap-2 rounded-xl px-2 py-1.5 text-[13px] text-ink hover:bg-white/[0.05]">
                    <input type="checkbox" checked={selected.has(s.id)} onChange={() => toggle(s.id)} />
                    {s.icon && <img src={`data:image/svg+xml;base64,${s.icon}`} alt="" className="size-4 shrink-0 invert" />}
                    <span>{s.name}</span>
                  </label>
                ))}
              </div>
            </fieldset>
          ))}
        </div>
      </Card>

      <Card>
        <CardHeader title={t('bs.schedule')} subtitle={t('bs.scheduleHint')} />
        <div className="space-y-3 px-5 pb-5">
          <label className="flex items-center gap-3 text-[13px] text-ink-2">
            {t('bs.timeZone')}
            <input value={timeZone} onChange={(e) => setTimeZone(e.target.value)} className={inputCls} />
          </label>
          {DAYS.map((d) => (
            <fieldset key={d} className="flex flex-wrap items-center gap-3 text-[13px] text-ink-2">
              <legend className="float-left w-28 font-medium text-ink">{t(`bs.day.${d}`)}</legend>
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={days[d].enabled} onChange={(e) => setDay(d, { enabled: e.target.checked })} />
                {t('bs.pause')}
              </label>
              <label className="flex items-center gap-2">
                {t('bs.start')}
                <input
                  type="time"
                  value={msToTime(days[d].start)}
                  disabled={!days[d].enabled}
                  onChange={(e) => {
                    const ms = timeToMs(e.target.value);
                    if (ms !== null) setDay(d, { start: ms });
                  }}
                  className={inputCls}
                />
              </label>
              <label className="flex items-center gap-2">
                {t('bs.end')}
                <input
                  type="time"
                  value={msToTime(days[d].end)}
                  disabled={!days[d].enabled}
                  onChange={(e) => {
                    const ms = timeToMs(e.target.value);
                    if (ms !== null) setDay(d, { end: ms });
                  }}
                  className={inputCls}
                />
              </label>
            </fieldset>
          ))}
        </div>
      </Card>

      <div className="flex justify-end">
        <Button variant="primary" loading={saving} onClick={() => void save()}>
          {t('settings.save')}
        </Button>
      </div>
    </div>
  );
}
