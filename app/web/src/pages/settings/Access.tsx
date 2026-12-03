import { TriangleAlert } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { useToast } from '../../components/bits';
import { Button, Card, CardHeader, ErrorNote, Skeleton } from '../../components/ui';
import { type AccessLists, type ActionResult, putJson } from '../../lib/api';
import { useApi } from '../../lib/hooks';
import { type Key, t } from '../../lib/i18n';

type ListKey = keyof AccessLists;

const FIELDS: Array<{ key: ListKey; label: Key; hint: Key }> = [
  { key: 'allowed_clients', label: 'settings.access.allowed', hint: 'settings.access.allowedHint' },
  { key: 'disallowed_clients', label: 'settings.access.disallowed', hint: 'settings.access.disallowedHint' },
  { key: 'blocked_hosts', label: 'settings.access.blocked', hint: 'settings.access.blockedHint' },
];

/** One entry per line; blank lines and surrounding whitespace are dropped. */
const toList = (text: string) =>
  text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

const toText = (lists: AccessLists): Record<ListKey, string> => ({
  allowed_clients: lists.allowed_clients.join('\n'),
  disallowed_clients: lists.disallowed_clients.join('\n'),
  blocked_hosts: lists.blocked_hosts.join('\n'),
});

export function AccessSettings() {
  const { data, error, reload } = useApi<AccessLists>('api/settings/access');
  const [text, setText] = useState<Record<ListKey, string> | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [saving, setSaving] = useState(false);
  const toast = useToast();
  const id = useId();

  useEffect(() => {
    if (data) setText(toText(data));
  }, [data]);

  if (!text) {
    return <Card>{error ? <ErrorNote>{error}</ErrorNote> : <Skeleton className="m-5 h-40" />}</Card>;
  }

  const allowlist = toList(text.allowed_clients).length > 0;
  const blocked = allowlist && !confirmed;

  const save = async () => {
    setSaving(true);
    try {
      const body = {
        allowed_clients: toList(text.allowed_clients),
        disallowed_clients: toList(text.disallowed_clients),
        blocked_hosts: toList(text.blocked_hosts),
        ...(allowlist ? { confirmAllowlist: true } : {}),
      };
      const r = await putJson<ActionResult>('api/settings/access', body);
      const failed = r.results?.filter((x) => !x.ok) ?? [];
      if (failed.length) toast('critical', failed.map((f) => `${f.name}: ${f.error}`).join(' · '));
      else if (r.syncError) toast('critical', r.syncError);
      else toast('good', t('settings.access.saved'));
      await reload();
    } catch (err) {
      toast('critical', err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card>
      <CardHeader title={t('settings.access.title')} subtitle={t('settings.access.subtitle')} />
      <div className="space-y-4 px-5 pt-2 pb-5">
        {FIELDS.map((f) => (
          <div key={f.key} className="space-y-1">
            <label htmlFor={`${id}-${f.key}`} className="block text-[13px] font-medium text-ink">
              {t(f.label)}
            </label>
            <p id={`${id}-${f.key}-hint`} className="text-xs text-ink-3">
              {t(f.hint)}
            </p>
            <textarea
              id={`${id}-${f.key}`}
              aria-describedby={`${id}-${f.key}-hint`}
              rows={5}
              spellCheck={false}
              value={text[f.key]}
              onChange={(e) => {
                const value = e.target.value;
                setText((prev) => (prev ? { ...prev, [f.key]: value } : prev));
                if (f.key === 'allowed_clients' && !toList(value).length) setConfirmed(false);
              }}
              className="w-full rounded-xl border border-line bg-white/[0.03] px-3 py-2 font-mono text-[13px] text-ink outline-none focus:border-ink-3"
            />
          </div>
        ))}
        {allowlist && (
          <div className="space-y-2 rounded-xl border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-ink">
            <p role="alert" className="flex items-start gap-2">
              <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warning" />
              {t('settings.access.warning')}
            </p>
            <label className="flex items-center gap-2 text-[13px]">
              <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
              {t('settings.access.confirm')}
            </label>
          </div>
        )}
        <div className="flex justify-end">
          <Button variant="primary" loading={saving} disabled={blocked} onClick={save}>
            {t('settings.access.save')}
          </Button>
        </div>
      </div>
    </Card>
  );
}
