import { useEffect, useState } from 'react';
import { Button, ErrorNote, cx } from '../components/ui';
import { ApiError, getJson, sendJson } from '../lib/api';
import { type Key, t } from '../lib/i18n';

type Option =
  | 'pollInterval'
  | 'querylogPollInterval'
  | 'historyRawDays'
  | 'historyHourlyDays'
  | 'dnsProbeDomain'
  | 'dnsProbeInterval'
  | 'updateCheckUrl'
  | 'dockerHost'
  | 'logLevel';

interface Field {
  option: Option;
  kind: 'number' | 'text' | 'level';
}

const FIELDS: Field[] = [
  { option: 'pollInterval', kind: 'number' },
  { option: 'querylogPollInterval', kind: 'number' },
  { option: 'historyRawDays', kind: 'number' },
  { option: 'historyHourlyDays', kind: 'number' },
  { option: 'dnsProbeDomain', kind: 'text' },
  { option: 'dnsProbeInterval', kind: 'number' },
  { option: 'updateCheckUrl', kind: 'text' },
  { option: 'dockerHost', kind: 'text' },
  { option: 'logLevel', kind: 'level' },
];

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'];

/** `GET api/config`, as far as this tab needs it: an option that is not stored is absent. */
interface ConfigResponse {
  defaults: Record<Option, string | number>;
  [key: string]: unknown;
}

/** An empty string stands for "not set": the default applies. */
type Form = Record<Option, string>;

const inputClass =
  'w-full rounded-xl border border-line bg-white/[0.04] px-3 py-2 text-[13px] text-ink placeholder:text-ink-3 focus:border-white/30 focus:outline-none aria-[invalid=true]:border-critical';

const formOf = (cfg: ConfigResponse): Form =>
  Object.fromEntries(FIELDS.map(({ option }) => [option, cfg[option] === undefined || cfg[option] === null ? '' : String(cfg[option])])) as Form;

/** Numbers go out as JSON numbers; anything else is sent as typed so the server can reject it at its field. */
const valueOf = (kind: Field['kind'], v: string): string | number => (kind === 'number' && /^-?\d+(\.\d+)?$/.test(v.trim()) ? Number(v) : v.trim());

export function AdvancedConfig() {
  const [config, setConfig] = useState<ConfigResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    const ctl = new AbortController();
    getJson<ConfigResponse>('api/config', ctl.signal).then(setConfig, (err: unknown) => {
      if (!ctl.signal.aborted) setLoadError(err instanceof Error ? err.message : String(err));
    });
    return () => ctl.abort();
  }, []);

  if (loadError) return <ErrorNote>{t('config.adv.loadFailed', { error: loadError })}</ErrorNote>;
  if (!config) return <p className="px-5 py-6 text-sm text-ink-3">{t('common.loading')}</p>;
  return <AdvancedForm config={config} onSaved={setConfig} />;
}

function AdvancedForm({ config, onSaved }: { config: ConfigResponse; onSaved: (c: ConfigResponse) => void }) {
  const initial = formOf(config);
  const [form, setForm] = useState<Form>(initial);
  const [errors, setErrors] = useState<Partial<Record<Option | '', string>>>({});
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [dockerTest, setDockerTest] = useState<{ ok: boolean; text: string } | 'running' | null>(null);

  const changed = FIELDS.filter(({ option }) => form[option] !== initial[option]);

  const set = (option: Option, value: string) => {
    setForm((f) => ({ ...f, [option]: value }));
    setErrors((e) => ({ ...e, [option]: undefined }));
    setSaved(false);
    if (option === 'dockerHost') setDockerTest(null);
  };

  const save = async () => {
    setSaving(true);
    setSaved(false);
    setErrors({});
    const body = Object.fromEntries(changed.map(({ option, kind }) => [option, form[option] === '' ? null : valueOf(kind, form[option])]));
    try {
      const next = await sendJson<ConfigResponse>('PATCH', 'api/config', body);
      onSaved(next);
      setSaved(true);
    } catch (err) {
      const list = err instanceof ApiError && err.status === 400 ? (err.data as { errors?: Array<{ path: string; message: string }> } | undefined)?.errors : undefined;
      if (Array.isArray(list)) {
        const next: Partial<Record<Option | '', string>> = {};
        for (const { path, message } of list) next[FIELDS.some((f) => f.option === path) ? (path as Option) : ''] = message;
        setErrors(next);
      } else {
        setErrors({ '': t('config.adv.failed', { error: err instanceof Error ? err.message : String(err) }) });
      }
    } finally {
      setSaving(false);
    }
  };

  const testDocker = async () => {
    setDockerTest('running');
    const dockerHost = form.dockerHost || String(config.defaults.dockerHost);
    try {
      const res = await sendJson<{ ok: boolean; error?: string }>('POST', 'api/config/test', { kind: 'docker', dockerHost });
      setDockerTest({ ok: res.ok, text: res.ok ? t('config.adv.dockerHost.ok') : t('config.adv.dockerHost.error', { error: res.error ?? '' }) });
    } catch (err) {
      setDockerTest({ ok: false, text: t('config.adv.dockerHost.error', { error: err instanceof Error ? err.message : String(err) }) });
    }
  };

  return (
    <form
      className="space-y-4 p-5"
      onSubmit={(e) => {
        e.preventDefault();
        if (changed.length > 0 && !saving) void save();
      }}
    >
      <p className="text-xs text-ink-3">{t('config.adv.intro')}</p>
      {errors[''] && <ErrorNote>{errors['']}</ErrorNote>}
      {FIELDS.map(({ option, kind }) => {
        const id = `adv-${option}`;
        const def = String(config.defaults[option]);
        const isSet = form[option] !== '';
        const error = errors[option];
        const common = {
          id,
          'aria-labelledby': `${id}-legend`,
          'aria-describedby': `${id}-hint${error ? ` ${id}-error` : ''}`,
          'aria-invalid': error ? true : undefined,
          className: cx(inputClass, kind === 'text' && 'font-mono'),
        };
        return (
          <fieldset key={option} className="space-y-1.5">
            <legend id={`${id}-legend`} className="flex items-center gap-2 text-[13px] font-medium text-ink">
              {t(`config.adv.${option}.label` as Key)}
              {!isSet && <span className="rounded-md bg-white/[0.08] px-1.5 py-0.5 text-[11px] font-normal text-ink-3">{t('config.adv.default')}</span>}
            </legend>
            <div className="flex items-center gap-2">
              {kind === 'level' ? (
                <select {...common} value={form[option] || def} onChange={(e) => set(option, e.target.value)} className={cx(common.className, 'appearance-none bg-card-solid')}>
                  {LOG_LEVELS.map((l) => (
                    <option key={l} value={l}>
                      {l}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  {...common}
                  type={kind === 'number' ? 'number' : 'text'}
                  step={kind === 'number' ? 1 : undefined}
                  spellCheck={false}
                  value={form[option]}
                  placeholder={def}
                  onChange={(e) => set(option, e.target.value)}
                />
              )}
              {option === 'dockerHost' && (
                <Button type="button" loading={dockerTest === 'running'} onClick={() => void testDocker()}>
                  {t('config.adv.dockerHost.test')}
                </Button>
              )}
              <Button type="button" variant="ghost" disabled={!isSet} onClick={() => set(option, '')}>
                {t('config.adv.reset')}
              </Button>
            </div>
            <p id={`${id}-hint`} className="text-xs text-ink-3">
              {t(`config.adv.${option}.hint` as Key)} {t('config.adv.defaultIs', { value: def })}
            </p>
            {error && (
              <p id={`${id}-error`} className="text-xs text-critical">
                {error}
              </p>
            )}
            {option === 'dockerHost' && dockerTest && dockerTest !== 'running' && (
              <p role="status" className={cx('text-xs', dockerTest.ok ? 'text-good' : 'text-critical')}>
                {dockerTest.text}
              </p>
            )}
          </fieldset>
        );
      })}
      <div className="flex items-center gap-3">
        <Button type="submit" variant="primary" loading={saving} disabled={changed.length === 0}>
          {saving ? t('config.adv.saving') : t('config.adv.save')}
        </Button>
        {saved && <span className="text-xs text-good">{t('config.adv.saved')}</span>}
      </div>
    </form>
  );
}
