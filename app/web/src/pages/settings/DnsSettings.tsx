import { CircleCheck, FlaskConical, RotateCcw, Save, CircleX } from 'lucide-react';
import { type ReactNode, useEffect, useId, useState } from 'react';
import type { AgDnsConfig, AgUpstreamTestResult } from '../../../../server/src/adguard/types.ts';
import { useToast } from '../../components/bits';
import { Button, Card, CardHeader, ErrorNote, Skeleton, cx } from '../../components/ui';
import { type ActionResult, ApiError, postJson, putJson } from '../../lib/api';
import { useApi } from '../../lib/hooks';
import { type Key, t } from '../../lib/i18n';

type Field = keyof AgDnsConfig;
type Kind = 'lines' | 'bool' | 'int' | 'text';
type FormValue = string | boolean;
type Form = Record<Field, FormValue>;

const KINDS: Record<Field, Kind> = {
  upstream_dns: 'lines',
  upstream_mode: 'text',
  upstream_timeout: 'int',
  bootstrap_dns: 'lines',
  fallback_dns: 'lines',
  local_ptr_upstreams: 'lines',
  use_private_ptr_resolvers: 'bool',
  resolve_clients: 'bool',
  cache_size: 'int',
  cache_ttl_min: 'int',
  cache_ttl_max: 'int',
  cache_optimistic: 'bool',
  ratelimit: 'int',
  ratelimit_subnet_len_ipv4: 'int',
  ratelimit_subnet_len_ipv6: 'int',
  ratelimit_whitelist: 'lines',
  blocking_mode: 'text',
  blocking_ipv4: 'text',
  blocking_ipv6: 'text',
  blocked_response_ttl: 'int',
  edns_cs_enabled: 'bool',
  edns_cs_use_custom: 'bool',
  edns_cs_custom_ip: 'text',
  dnssec_enabled: 'bool',
  disable_ipv6: 'bool',
};
const FIELDS = Object.keys(KINDS) as Field[];
const UPSTREAM_FIELDS: Field[] = ['upstream_dns', 'bootstrap_dns', 'fallback_dns', 'local_ptr_upstreams'];
const UPSTREAM_MODES = ['load_balance', 'parallel', 'fastest_addr'] as const;
const BLOCKING_MODES = ['default', 'refused', 'nxdomain', 'null_ip', 'custom_ip'] as const;

const label = (f: Field) => t(`settings.dns.${f}` as Key);

/** Converts AdGuard's settings into editable form values (lists become one entry per line). */
function toForm(s: AgDnsConfig): Form {
  const form = {} as Form;
  for (const f of FIELDS) {
    const v = s[f];
    switch (KINDS[f]) {
      case 'lines':
        form[f] = Array.isArray(v) ? v.join('\n') : '';
        break;
      case 'bool':
        form[f] = v === true;
        break;
      default:
        form[f] = v === undefined || v === null ? '' : String(v);
    }
  }
  // AdGuard reports the default upstream mode as an empty string on some versions.
  if (form.upstream_mode === '') form.upstream_mode = 'load_balance';
  if (form.blocking_mode === '') form.blocking_mode = 'default';
  return form;
}

const lines = (v: FormValue) =>
  String(v)
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

/** Form value to the JSON value AdGuard expects; `undefined` for a number that is not a whole number. */
function toValue(f: Field, v: FormValue): unknown {
  switch (KINDS[f]) {
    case 'lines':
      return lines(v);
    case 'int':
      return /^\d+$/.test(String(v).trim()) ? Number(String(v).trim()) : undefined;
    case 'bool':
      return v === true;
    default:
      return String(v).trim();
  }
}

/** Only the changed fields (partial update); custom IPs go along when their mode is switched on. */
function buildPayload(form: Form, original: Form): { payload: Record<string, unknown> } | { error: string } {
  const payload: Record<string, unknown> = {};
  for (const f of FIELDS) {
    const value = toValue(f, form[f]);
    if (value === undefined) return { error: t('settings.dns.invalidNumber', { field: label(f) }) };
    if (JSON.stringify(value) !== JSON.stringify(toValue(f, original[f]))) payload[f] = value;
  }
  if (payload.blocking_mode === 'custom_ip') {
    payload.blocking_ipv4 = toValue('blocking_ipv4', form.blocking_ipv4);
    payload.blocking_ipv6 = toValue('blocking_ipv6', form.blocking_ipv6);
  }
  if (payload.edns_cs_use_custom === true) payload.edns_cs_custom_ip = toValue('edns_cs_custom_ip', form.edns_cs_custom_ip);
  return { payload };
}

export function DnsSettingsTab() {
  const { data, error, reload } = useApi<AgDnsConfig>('api/settings/dns');
  const [original, setOriginal] = useState<Form | null>(null);
  const [form, setForm] = useState<Form | null>(null);
  const [results, setResults] = useState<AgUpstreamTestResult | null>(null);
  const [busy, setBusy] = useState<'test' | 'save' | null>(null);
  const toast = useToast();

  useEffect(() => {
    if (!data) return;
    const next = toForm(data);
    setOriginal(next);
    setForm(next);
  }, [data]);

  if (!form || !original) {
    return error ? (
      <Card>
        <ErrorNote>{t('settings.dns.loadError', { error })}</ErrorNote>
      </Card>
    ) : (
      <Card className="p-5">
        <Skeleton className="h-40" />
      </Card>
    );
  }

  const set = (f: Field, v: FormValue) => {
    setForm((prev) => (prev ? { ...prev, [f]: v } : prev));
    // Results belong to the tested lines; editing them makes the results stale.
    if (UPSTREAM_FIELDS.includes(f)) setResults(null);
  };
  const built = buildPayload(form, original);
  const changed = 'payload' in built && Object.keys(built.payload).length > 0;

  const runTest = async () => {
    setBusy('test');
    try {
      const body = Object.fromEntries(UPSTREAM_FIELDS.map((f) => [f, lines(form[f])]));
      setResults(await postJson<AgUpstreamTestResult>('api/settings/dns/test-upstreams', body));
    } catch (err) {
      toast('critical', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const save = async () => {
    if ('error' in built) return toast('critical', built.error);
    setBusy('save');
    try {
      const r = await putJson<ActionResult>('api/settings/dns', built.payload);
      const failed = r.results?.filter((x) => !x.ok) ?? [];
      if (failed.length) toast('critical', failed.map((f) => `${f.name}: ${f.error}`).join(' · '));
      else if (r.syncError) toast('critical', t('settings.dns.syncFailed', { error: r.syncError }));
      else toast('good', r.synced ? t('settings.dns.savedSynced') : t('settings.dns.saved'));
      await reload();
    } catch (err) {
      // A failed upstream test comes back with the per-upstream results.
      const upstreams = err instanceof ApiError ? (err.data as { upstreams?: AgUpstreamTestResult } | undefined)?.upstreams : undefined;
      if (upstreams) setResults(upstreams);
      toast('critical', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const field = { form, set };
  const testFailed = results ? Object.values(results).some((v) => v !== 'OK') : false;

  return (
    <div className="space-y-5">
      <Section title={t('settings.dns.upstreams')} subtitle={t('settings.dns.upstreamsHint')}>
        <LinesInput f="upstream_dns" {...field} rows={5} />
        <div className="grid gap-4 sm:grid-cols-2">
          <SelectInput f="upstream_mode" options={UPSTREAM_MODES} optionKey="mode" {...field} />
          <NumberInput f="upstream_timeout" {...field} />
        </div>
        <div className="grid gap-4 sm:grid-cols-3">
          <LinesInput f="bootstrap_dns" {...field} />
          <LinesInput f="fallback_dns" {...field} />
          <LinesInput f="local_ptr_upstreams" {...field} />
        </div>
        <BoolInput f="use_private_ptr_resolvers" {...field} />
        <BoolInput f="resolve_clients" {...field} />
        <div>
          <Button icon={<FlaskConical className="size-4" />} loading={busy === 'test'} onClick={runTest}>
            {t('settings.dns.test')}
          </Button>
        </div>
        {results && (
          <div>
            <h3 className="mb-1 text-[13px] font-medium text-ink-2">{t('settings.dns.testResults')}</h3>
            <p className={cx('mb-2 text-xs', testFailed ? 'text-critical' : 'text-good')}>
              {testFailed ? t('settings.dns.testFailed') : t('settings.dns.testOk')}
            </p>
            <ul className="space-y-1 text-[13px]">
              {Object.entries(results).map(([upstream, result]) => (
                <li key={upstream} className="flex items-start gap-2">
                  {result === 'OK' ? (
                    <CircleCheck className="mt-0.5 size-4 shrink-0 text-good" />
                  ) : (
                    <CircleX className="mt-0.5 size-4 shrink-0 text-critical" />
                  )}
                  <code className="break-all text-ink">{upstream}</code>
                  <span className={cx('break-words', result === 'OK' ? 'text-ink-3' : 'text-critical')}>{result}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </Section>

      <Section title={t('settings.dns.cache')}>
        <div className="grid gap-4 sm:grid-cols-3">
          <NumberInput f="cache_size" {...field} />
          <NumberInput f="cache_ttl_min" {...field} />
          <NumberInput f="cache_ttl_max" {...field} />
        </div>
        <BoolInput f="cache_optimistic" {...field} />
      </Section>

      <Section title={t('settings.dns.ratelimitSection')}>
        <div className="grid gap-4 sm:grid-cols-3">
          <NumberInput f="ratelimit" {...field} />
          <NumberInput f="ratelimit_subnet_len_ipv4" {...field} />
          <NumberInput f="ratelimit_subnet_len_ipv6" {...field} />
        </div>
        <LinesInput f="ratelimit_whitelist" {...field} />
      </Section>

      <Section title={t('settings.dns.blocking')}>
        <div className="grid gap-4 sm:grid-cols-2">
          <SelectInput f="blocking_mode" options={BLOCKING_MODES} optionKey="bm" {...field} />
          <NumberInput f="blocked_response_ttl" {...field} />
        </div>
        {form.blocking_mode === 'custom_ip' && (
          <div className="grid gap-4 sm:grid-cols-2">
            <TextInput f="blocking_ipv4" {...field} />
            <TextInput f="blocking_ipv6" {...field} />
          </div>
        )}
      </Section>

      <Section title={t('settings.dns.other')}>
        <BoolInput f="edns_cs_enabled" {...field} />
        <BoolInput f="edns_cs_use_custom" {...field} />
        {form.edns_cs_use_custom === true && <TextInput f="edns_cs_custom_ip" {...field} />}
        <BoolInput f="dnssec_enabled" {...field} />
        <BoolInput f="disable_ipv6" {...field} />
      </Section>

      <div className="flex flex-wrap items-center gap-2">
        <Button variant="primary" icon={<Save className="size-4" />} loading={busy === 'save'} disabled={!changed || busy !== null} onClick={save}>
          {t('settings.dns.save')}
        </Button>
        <Button variant="ghost" icon={<RotateCcw className="size-4" />} disabled={!changed || busy !== null} onClick={() => (setForm(original), setResults(null))}>
          {t('settings.dns.reset')}
        </Button>
        {'error' in built ? (
          <span className="text-xs text-critical">{built.error}</span>
        ) : (
          !changed && <span className="text-xs text-ink-3">{t('settings.dns.noChanges')}</span>
        )}
      </div>
    </div>
  );
}

// ---- Building blocks ----------------------------------------------------------

function Section({ title, subtitle, children }: { title: string; subtitle?: string; children: ReactNode }) {
  return (
    <Card>
      <CardHeader title={title} subtitle={subtitle} />
      <div className="space-y-4 px-5 pt-2 pb-5">{children}</div>
    </Card>
  );
}

interface InputProps {
  f: Field;
  form: Form;
  set: (f: Field, v: FormValue) => void;
}

const inputClass =
  'w-full rounded-xl border border-line bg-white/[0.04] px-3 py-2 text-[13px] text-ink placeholder:text-ink-3 focus:border-white/30 focus:outline-none';

function Labeled({ id, f, children }: { id: string; f: Field; children: ReactNode }) {
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="block text-xs text-ink-3">
        {label(f)}
      </label>
      {children}
    </div>
  );
}

function LinesInput({ f, form, set, rows = 3 }: InputProps & { rows?: number }) {
  const id = useId();
  return (
    <Labeled id={id} f={f}>
      <textarea id={id} rows={rows} spellCheck={false} value={String(form[f])} onChange={(e) => set(f, e.target.value)} className={cx(inputClass, 'font-mono')} />
    </Labeled>
  );
}

function TextInput({ f, form, set }: InputProps) {
  const id = useId();
  return (
    <Labeled id={id} f={f}>
      <input id={id} type="text" spellCheck={false} value={String(form[f])} onChange={(e) => set(f, e.target.value)} className={cx(inputClass, 'font-mono')} />
    </Labeled>
  );
}

function NumberInput({ f, form, set }: InputProps) {
  const id = useId();
  return (
    <Labeled id={id} f={f}>
      <input id={id} type="number" min={0} step={1} value={String(form[f])} onChange={(e) => set(f, e.target.value)} className={inputClass} />
    </Labeled>
  );
}

function SelectInput({ f, form, set, options, optionKey }: InputProps & { options: readonly string[]; optionKey: 'mode' | 'bm' }) {
  const id = useId();
  return (
    <Labeled id={id} f={f}>
      <select id={id} value={String(form[f])} onChange={(e) => set(f, e.target.value)} className={cx(inputClass, 'appearance-none bg-card-solid')}>
        {options.map((o) => (
          <option key={o} value={o}>
            {t(`settings.dns.${optionKey}.${o}` as Key)}
          </option>
        ))}
      </select>
    </Labeled>
  );
}

function BoolInput({ f, form, set }: InputProps) {
  const id = useId();
  return (
    <div className="flex items-center gap-2">
      <input id={id} type="checkbox" checked={form[f] === true} onChange={(e) => set(f, e.target.checked)} className="size-4 accent-current" />
      <label htmlFor={id} className="text-[13px] text-ink-2">
        {label(f)}
      </label>
    </div>
  );
}
