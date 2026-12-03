import { type FormEvent, useState } from 'react';
import { useToast } from '../../components/bits';
import { Button, Card, CardHeader, Empty, ErrorNote, Skeleton } from '../../components/ui';
import { type ActionResult, type Rewrite, sendJson } from '../../lib/api';
import { useApi } from '../../lib/hooks';
import { t } from '../../lib/i18n';

const PATH = 'api/settings/rewrites';
const key = (r: Rewrite) => `${r.domain}\u0000${r.answer}`;
const inputClass =
  'w-full rounded-xl border border-line bg-white/[0.04] px-3 py-1.5 text-[13px] text-ink placeholder:text-ink-3 focus:border-white/30 focus:outline-none';

type RowMode = { key: string; kind: 'edit' | 'delete' } | null;

export function RewritesTab() {
  const { data, error, loading, reload } = useApi<Rewrite[]>(PATH);
  const toast = useToast();
  const [draft, setDraft] = useState<Rewrite>({ domain: '', answer: '' });
  const [edit, setEdit] = useState<Rewrite>({ domain: '', answer: '' });
  const [mode, setMode] = useState<RowMode>(null);
  const [busy, setBusy] = useState<string | null>(null);

  /** Sends a write, reports the outcome and reloads the list; returns whether the origin accepted it. */
  const write = async (id: string, method: string, body: unknown, success: string) => {
    setBusy(id);
    try {
      const res = await sendJson<ActionResult>(method, PATH, body);
      const failed = (res.results ?? []).filter((r) => !r.ok).map((r) => r.name);
      if (failed.length) toast('critical', t('rw.partial', { servers: failed.join(', ') }));
      else if (res.syncError) toast('critical', t('rw.syncFailed', { error: res.syncError }));
      else toast('good', success);
      await reload();
      return true;
    } catch (err) {
      toast('critical', err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setBusy(null);
    }
  };

  const add = async (e: FormEvent) => {
    e.preventDefault();
    const entry = { domain: draft.domain.trim(), answer: draft.answer.trim() };
    if (await write('add', 'POST', entry, t('rw.added'))) setDraft({ domain: '', answer: '' });
  };

  const save = async (target: Rewrite) => {
    const update = { domain: edit.domain.trim(), answer: edit.answer.trim() };
    if (await write(key(target), 'PUT', { target, update }, t('rw.updated'))) setMode(null);
  };

  const remove = async (entry: Rewrite) => {
    if (await write(key(entry), 'DELETE', entry, t('rw.deleted'))) setMode(null);
  };

  const rows = data ?? [];

  return (
    <Card>
      <CardHeader title={t('rw.tab')} subtitle={t('rw.hint')} />
      <form onSubmit={add} className="flex flex-wrap items-center gap-2 px-5 pb-4">
        <input
          aria-label={t('rw.domain')}
          placeholder={t('rw.domainPlaceholder')}
          value={draft.domain}
          onChange={(e) => setDraft({ ...draft, domain: e.target.value })}
          className={`${inputClass} min-w-48 flex-1`}
        />
        <input
          aria-label={t('rw.answer')}
          placeholder={t('rw.answerPlaceholder')}
          value={draft.answer}
          onChange={(e) => setDraft({ ...draft, answer: e.target.value })}
          className={`${inputClass} min-w-40 flex-1`}
        />
        <Button type="submit" variant="primary" loading={busy === 'add'} disabled={!draft.domain.trim() || !draft.answer.trim()}>
          {t('rw.add')}
        </Button>
      </form>
      {error && <ErrorNote>{error}</ErrorNote>}
      {loading && !data ? (
        <div className="space-y-2 px-5 pb-5">
          <Skeleton className="h-8" />
          <Skeleton className="h-8" />
        </div>
      ) : data && !rows.length ? (
        <Empty>{t('rw.empty')}</Empty>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-[13px]">
            <thead>
              <tr className="border-b border-line text-left text-xs text-ink-3">
                <th className="px-5 py-2.5 font-medium">{t('rw.domain')}</th>
                <th className="px-2 py-2.5 font-medium">{t('rw.answer')}</th>
                <th className="px-5 py-2.5 text-right font-medium">{t('rw.actions')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const k = key(r);
                const rowMode = mode?.key === k ? mode.kind : null;
                return (
                  <tr key={k} className="border-b border-line/60 last:border-0">
                    {rowMode === 'edit' ? (
                      <>
                        <td className="px-5 py-2">
                          <input
                            aria-label={t('rw.domain')}
                            value={edit.domain}
                            onChange={(e) => setEdit({ ...edit, domain: e.target.value })}
                            className={inputClass}
                          />
                        </td>
                        <td className="px-2 py-2">
                          <input
                            aria-label={t('rw.answer')}
                            value={edit.answer}
                            onChange={(e) => setEdit({ ...edit, answer: e.target.value })}
                            className={inputClass}
                          />
                        </td>
                      </>
                    ) : (
                      <>
                        <td className="px-5 py-2 font-mono break-all text-ink">{r.domain}</td>
                        <td className="px-2 py-2 font-mono break-all text-ink-2">{r.answer}</td>
                      </>
                    )}
                    <td className="px-5 py-2">
                      <div className="flex justify-end gap-1.5 whitespace-nowrap">
                        {rowMode === 'edit' ? (
                          <>
                            <Button
                              variant="primary"
                              loading={busy === k}
                              disabled={!edit.domain.trim() || !edit.answer.trim()}
                              onClick={() => void save(r)}
                            >
                              {t('rw.save')}
                            </Button>
                            <Button variant="ghost" onClick={() => setMode(null)}>
                              {t('rw.cancel')}
                            </Button>
                          </>
                        ) : rowMode === 'delete' ? (
                          <>
                            <Button variant="danger" loading={busy === k} onClick={() => void remove(r)}>
                              {t('rw.confirmDelete')}
                            </Button>
                            <Button variant="ghost" onClick={() => setMode(null)}>
                              {t('rw.cancel')}
                            </Button>
                          </>
                        ) : (
                          <>
                            <Button
                              variant="ghost"
                              onClick={() => {
                                setEdit({ ...r });
                                setMode({ key: k, kind: 'edit' });
                              }}
                            >
                              {t('rw.edit')}
                            </Button>
                            <Button variant="ghost" onClick={() => setMode({ key: k, kind: 'delete' })}>
                              {t('rw.delete')}
                            </Button>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}
