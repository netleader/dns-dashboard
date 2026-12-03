import { Plus, Trash2 } from 'lucide-react';
import { type FormEvent, useId, useState } from 'react';
import { useToast } from '../../components/bits';
import { Button, Card, CardHeader, Empty, ErrorNote, Skeleton, cx } from '../../components/ui';
import { type ActionResult, type FilterListItem, type FilterListsResponse, sendJson } from '../../lib/api';
import { fmtAgo, fmtNum } from '../../lib/format';
import { useApi } from '../../lib/hooks';
import { t } from '../../lib/i18n';

const PATH = 'api/settings/filters';

/** Same rule as the server: an http(s) URL or an absolute file path. */
function isFilterUrl(url: string) {
  if (url.startsWith('/')) return !url.startsWith('//');
  try {
    const u = new URL(url);
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.hostname !== '';
  } catch {
    return false;
  }
}

type Run = (request: () => Promise<ActionResult>, success: string) => Promise<boolean>;

export function FilterListsTab() {
  const { data, error, reload } = useApi<FilterListsResponse>(PATH);
  const toast = useToast();

  /** Sends a write, reports the outcome as a toast and reloads the lists on success. */
  const run: Run = async (request, success) => {
    try {
      const r = await request();
      const failed = r.results?.filter((x) => !x.ok) ?? [];
      if (failed.length) toast('critical', failed.map((f) => `${f.name}: ${f.error}`).join(' · '));
      else {
        const sync = r.synced ? t('filters.toast.synced') : r.syncError ? t('filters.toast.syncFailed', { e: r.syncError }) : '';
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
    <div className="grid gap-5 xl:grid-cols-2">
      <ListSection whitelist={false} items={data?.blocklists} run={run} />
      <ListSection whitelist items={data?.allowlists} run={run} />
    </div>
  );
}

function ListSection({ whitelist, items, run }: { whitelist: boolean; items: FilterListItem[] | undefined; run: Run }) {
  const headingId = useId();
  return (
    <Card aria-labelledby={headingId}>
      <CardHeader
        title={<span id={headingId}>{t(whitelist ? 'filters.allow' : 'filters.block')}</span>}
        subtitle={t(whitelist ? 'filters.allowHint' : 'filters.blockHint')}
      />
      {!items ? (
        <div className="space-y-2 px-5 py-3">
          <Skeleton className="h-10" />
          <Skeleton className="h-10" />
        </div>
      ) : items.length === 0 ? (
        <Empty>{t('filters.empty')}</Empty>
      ) : (
        <ul className="divide-y divide-line px-5">
          {items.map((item) => (
            <ListRow key={item.url} item={item} whitelist={whitelist} run={run} />
          ))}
        </ul>
      )}
      <AddForm whitelist={whitelist} run={run} />
    </Card>
  );
}

function ListRow({ item, whitelist, run }: { item: FilterListItem; whitelist: boolean; run: Run }) {
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);

  const toggle = async () => {
    setBusy(true);
    const enabled = !item.enabled;
    await run(
      () => sendJson('PATCH', PATH, { url: item.url, whitelist, data: { name: item.name, url: item.url, enabled } }),
      t(enabled ? 'filters.toast.enabled' : 'filters.toast.disabled', { name: item.name }),
    );
    setBusy(false);
  };

  const remove = async () => {
    setBusy(true);
    const ok = await run(() => sendJson('DELETE', PATH, { url: item.url, whitelist }), t('filters.toast.removed', { name: item.name }));
    setBusy(false);
    if (ok) setConfirming(false);
  };

  const updated = item.lastUpdated ? Date.parse(item.lastUpdated) : NaN;
  return (
    <li className="flex items-center gap-3 py-3">
      <button
        type="button"
        role="switch"
        aria-checked={item.enabled}
        aria-label={t('filters.toggle', { name: item.name })}
        disabled={busy}
        onClick={() => void toggle()}
        className={cx(
          'relative h-5 w-9 shrink-0 rounded-full transition-colors disabled:opacity-50',
          item.enabled ? 'bg-good' : 'bg-white/[0.12]',
        )}
      >
        <span className={cx('absolute top-0.5 size-4 rounded-full bg-white transition-all', item.enabled ? 'left-[18px]' : 'left-0.5')} />
      </button>
      <div className="min-w-0 flex-1">
        <div className={cx('truncate text-sm font-medium', item.enabled ? 'text-ink' : 'text-ink-3')}>{item.name}</div>
        <div className="truncate text-xs text-ink-3" title={item.url}>
          {item.url}
        </div>
        <div className="text-[11px] text-ink-3">
          {t('filters.rules', { n: fmtNum(item.rulesCount) })} ·{' '}
          {Number.isFinite(updated) ? t('filters.updated', { ago: fmtAgo(updated) }) : t('filters.neverUpdated')}
        </div>
      </div>
      {confirming ? (
        <div className="flex shrink-0 gap-1.5">
          <Button variant="danger" loading={busy} onClick={() => void remove()} aria-label={t('filters.confirm', { name: item.name })}>
            {t('filters.removeShort')}
          </Button>
          <Button variant="ghost" disabled={busy} onClick={() => setConfirming(false)}>
            {t('filters.cancel')}
          </Button>
        </div>
      ) : (
        <Button
          variant="ghost"
          disabled={busy}
          onClick={() => setConfirming(true)}
          aria-label={t('filters.remove', { name: item.name })}
          icon={<Trash2 className="size-4" />}
        />
      )}
    </li>
  );
}

function AddForm({ whitelist, run }: { whitelist: boolean; run: Run }) {
  const nameId = useId();
  const urlId = useId();
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [invalid, setInvalid] = useState(false);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const n = name.trim();
    const u = url.trim();
    if (!n || !isFilterUrl(u)) {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    setBusy(true);
    const ok = await run(() => sendJson('POST', PATH, { name: n, url: u, whitelist }), t('filters.toast.added', { name: n }));
    setBusy(false);
    if (ok) {
      setName('');
      setUrl('');
    }
  };

  const input = 'w-full rounded-xl border border-line bg-white/[0.03] px-3 py-1.5 text-[13px] text-ink outline-none focus:border-ink-3';
  return (
    <form onSubmit={(e) => void submit(e)} className="border-t border-line px-5 py-4">
      <div className="flex flex-wrap items-end gap-2">
        <div className="min-w-32 flex-1">
          <label htmlFor={nameId} className="mb-1 block text-xs text-ink-3">
            {t('filters.name')}
          </label>
          <input id={nameId} type="text" value={name} onChange={(e) => setName(e.target.value)} className={input} />
        </div>
        <div className="min-w-48 flex-[2]">
          <label htmlFor={urlId} className="mb-1 block text-xs text-ink-3">
            {t('filters.url')}
          </label>
          <input
            id={urlId}
            type="text"
            value={url}
            placeholder={t('filters.urlPlaceholder')}
            onChange={(e) => setUrl(e.target.value)}
            className={input}
          />
        </div>
        <Button type="submit" variant="primary" loading={busy} icon={<Plus className="size-4" />}>
          {t('filters.add')}
        </Button>
      </div>
      {invalid && <p className="mt-2 text-xs text-critical">{t('filters.invalid')}</p>}
    </form>
  );
}
