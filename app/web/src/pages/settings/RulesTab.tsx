import { RotateCcw, Save } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useToast } from '../../components/bits';
import { Badge, Button, Card, CardHeader, ErrorNote, Skeleton } from '../../components/ui';
import { putJson } from '../../lib/api';
import { useApi } from '../../lib/hooks';
import { t } from '../../lib/i18n';

/** Settings tab "Custom rules": edits the origin's user rules as one text block (one rule per line). */
export function RulesTab() {
  const { data, error } = useApi<{ rules: string[] }>('api/settings/rules');
  const toast = useToast();
  const [loaded, setLoaded] = useState<string | null>(null);
  const [value, setValue] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!data) return;
    const text = data.rules.join('\n');
    setLoaded(text);
    setValue(text);
  }, [data]);

  const dirty = loaded !== null && value !== loaded;

  async function save() {
    const sent = value;
    setSaving(true);
    try {
      const r = await putJson('api/settings/rules', { rules: sent === '' ? [] : sent.split('\n') });
      const failed = r.results?.find((x) => !x.ok);
      if (failed) toast('critical', `${failed.name}: ${failed.error}`);
      else {
        toast(
          'good',
          `${t('settings.rules.saved')}${r.synced ? t('settings.rules.synced') : r.syncError ? t('settings.rules.syncFailed', { e: r.syncError }) : ''}`,
        );
      }
      setLoaded(sent);
    } catch (err) {
      toast('critical', err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  }

  const lines = value === '' ? 0 : value.split('\n').length;

  return (
    <Card>
      <CardHeader
        title={t('settings.rules.title')}
        subtitle={t('settings.rules.hint')}
        right={
          <>
            {dirty && <Badge tone="warning">{t('settings.rules.unsaved')}</Badge>}
            <Button variant="ghost" icon={<RotateCcw className="size-4" />} disabled={!dirty || saving} onClick={() => loaded !== null && setValue(loaded)}>
              {t('settings.rules.reset')}
            </Button>
            <Button variant="primary" icon={<Save className="size-4" />} loading={saving} disabled={!dirty} onClick={() => void save()}>
              {t('settings.rules.save')}
            </Button>
          </>
        }
      />
      {error && <ErrorNote>{error}</ErrorNote>}
      <div className="px-5 pb-5">
        {loaded === null ? (
          !error && <Skeleton className="h-80 w-full" />
        ) : (
          <>
            <textarea
              aria-label={t('settings.rules.label')}
              value={value}
              onChange={(e) => setValue(e.target.value)}
              spellCheck={false}
              wrap="off"
              className="h-[28rem] w-full resize-y rounded-xl border border-line bg-white/[0.03] p-3 font-mono text-[12.5px] leading-relaxed text-ink outline-none focus:border-white/30"
            />
            <p className="mt-1.5 text-xs text-ink-3">{t('settings.rules.count', { n: lines })}</p>
          </>
        )}
      </div>
    </Card>
  );
}
