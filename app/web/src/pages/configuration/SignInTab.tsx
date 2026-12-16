import { Check, Copy, Save, TriangleAlert } from 'lucide-react';
import { type ReactNode, useEffect, useId, useState } from 'react';
import { useToast } from '../../components/bits';
import { Button, Card, CardHeader, ErrorNote, Skeleton, cx } from '../../components/ui';
import { ApiError, type SignInConfig, fieldErrors, postJson, sendJson } from '../../lib/api';
import { useApi } from '../../lib/hooks';
import { type Key, t } from '../../lib/i18n';

type Mode = SignInConfig['authMode'];

const MODES: Mode[] = ['local', 'local+oidc', 'oidc', 'none'];
const MIN_PASSWORD = 12;
const CALLBACK_PATH = '/api/auth/oidc/callback';
const INPUT =
  'w-full rounded-xl border border-line bg-white/[0.04] px-3 py-2 text-sm text-ink placeholder:text-ink-3 focus:border-white/30 focus:outline-none';

const usesLocal = (m: Mode) => m === 'local' || m === 'local+oidc';
const usesOidc = (m: Mode) => m === 'oidc' || m === 'local+oidc';
const words = (v: string) => v.split(/[\s,]+/).filter(Boolean);
const lines = (v: string) => v.split(/[\n,]+/).map((x) => x.trim()).filter(Boolean);

interface Draft {
  mode: Mode;
  sessionDays: string;
  issuer: string;
  clientId: string;
  clientSecret: string;
  publicUrl: string;
  name: string;
  scopes: string;
  groups: string;
  username: string;
  currentPassword: string;
  newPassword: string;
}

function draftFrom(c: SignInConfig): Draft {
  return {
    mode: c.authMode,
    sessionDays: String(c.sessionDays ?? 30),
    issuer: c.oidc?.issuer ?? '',
    clientId: c.oidc?.clientId ?? '',
    clientSecret: '',
    publicUrl: c.oidc?.publicUrl ?? '',
    name: c.oidc?.name ?? 'SSO',
    scopes: (c.oidc?.scopes ?? ['openid', 'profile', 'email']).join(' '),
    groups: (c.oidc?.allowedGroups ?? []).join('\n'),
    username: c.auth?.username ?? '',
    currentPassword: '',
    newPassword: '',
  };
}

function Field({ label, hint, children }: { label: string; hint?: string; children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className="mb-1.5 block text-[13px] font-medium text-ink-2">
        {label}
      </label>
      {children(id)}
      {hint && <p className="mt-1 text-xs text-ink-3">{hint}</p>}
    </div>
  );
}

function Alert({ children }: { children: ReactNode }) {
  return (
    <div role="alert" className="flex items-start gap-2 rounded-xl border border-warning/40 bg-warning/10 px-3 py-2 text-[13px] text-ink">
      <TriangleAlert className="mt-0.5 size-4 shrink-0 text-warning" />
      <span>{children}</span>
    </div>
  );
}

/** Whether saving the change can lock the user out, so it needs an inline confirmation. */
function needsConfirmation(from: Mode, to: Mode): '' | 'none' | 'oidc' {
  if (to === from) return '';
  if (to === 'none') return 'none';
  if (to === 'oidc') return 'oidc';
  return '';
}

function messageOf(err: unknown): string {
  const fields = fieldErrors(err);
  if (fields.length > 0) return fields.map((f) => (f.path ? `${f.path}: ${f.message}` : f.message)).join(' · ');
  return err instanceof Error ? err.message : String(err);
}

/** Configuration -> Sign-in: sign-in mode, local account, OpenID Connect and the session lifetime. */
export function SignInTab() {
  const { data, error, reload } = useApi<SignInConfig>('api/config');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const toast = useToast();

  useEffect(() => {
    if (data) setDraft(draftFrom(data));
  }, [data]);

  if (error && !data) return <ErrorNote>{error}</ErrorNote>;
  if (!data || !draft) {
    return (
      <div role="status" aria-label={t('sic.loading')}>
        <Skeleton className="h-64 rounded-xl" />
      </div>
    );
  }

  const set = (patch: Partial<Draft>) => {
    setDraft({ ...draft, ...patch });
    setConfirming(false);
    setProblem(null);
  };
  const hasAccount = data.auth !== undefined;
  const confirmKind = needsConfirmation(data.authMode, draft.mode);
  const redirectBase = (draft.publicUrl.trim() || window.location.origin).replace(/\/+$/, '');
  const redirectUri = `${redirectBase}${CALLBACK_PATH}`;

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(redirectUri);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      toast('critical', redirectUri);
    }
  };

  const request = () => {
    const days = Number(draft.sessionDays);
    const body: Record<string, unknown> = { authMode: draft.mode, sessionDays: Number.isFinite(days) && draft.sessionDays.trim() !== '' ? days : draft.sessionDays };
    if (usesOidc(draft.mode)) {
      body.oidc = {
        issuer: draft.issuer.trim(),
        clientId: draft.clientId.trim(),
        // The stored secret is write-only: it is only sent when a new one was typed.
        ...(draft.clientSecret !== '' ? { clientSecret: draft.clientSecret } : {}),
        publicUrl: draft.publicUrl.trim(),
        name: draft.name.trim() || 'SSO',
        scopes: words(draft.scopes),
        allowedGroups: lines(draft.groups).length > 0 ? lines(draft.groups) : null,
      };
    }
    return body;
  };

  const send = async () => {
    setBusy(true);
    setProblem(null);
    try {
      // Without a local account yet, the first one is created before the mode that needs it is saved.
      if (usesLocal(draft.mode) && !hasAccount) {
        if (draft.username.trim() === '' || draft.newPassword.length < MIN_PASSWORD) {
          setProblem(t('sic.accountNeeded'));
          return;
        }
        await postJson('api/config/account', { username: draft.username.trim(), newPassword: draft.newPassword });
      }
      await sendJson('PATCH', 'api/config', request());
      toast('good', t('sic.saved'));
      setConfirming(false);
      await reload();
    } catch (err) {
      setProblem(messageOf(err));
    } finally {
      setBusy(false);
    }
  };

  const save = () => {
    if (confirmKind !== '' && !confirming) {
      setConfirming(true);
      return;
    }
    void send();
  };

  const changeAccount = async () => {
    setBusy(true);
    setProblem(null);
    try {
      const body: Record<string, unknown> = { currentPassword: draft.currentPassword };
      if (draft.username.trim() !== data.auth?.username) body.username = draft.username.trim();
      if (draft.newPassword !== '') body.newPassword = draft.newPassword;
      await postJson('api/config/account', body);
      toast('good', t('sic.accountSaved'));
      await reload();
    } catch (err) {
      setProblem(err instanceof ApiError && err.status === 401 ? t('signin.invalid') : messageOf(err));
    } finally {
      setBusy(false);
    }
  };

  const accountDirty = hasAccount && (draft.username.trim() !== data.auth?.username || draft.newPassword !== '');

  return (
    <div className="space-y-5">
      <Card>
        <CardHeader title={t('sic.mode')} />
        <div className="space-y-3 px-5 pb-4">
          <div role="radiogroup" aria-label={t('sic.mode')} className="grid gap-2 sm:grid-cols-2">
            {MODES.map((m) => (
              <label
                key={m}
                className={cx(
                  'flex cursor-pointer items-center gap-3 rounded-xl border px-3 py-2.5 text-sm text-ink',
                  draft.mode === m ? 'border-white/30 bg-white/[0.06]' : 'border-line',
                )}
              >
                <input type="radio" name="sic-mode" checked={draft.mode === m} onChange={() => set({ mode: m })} />
                {t(`sic.mode.${m}` as Key)}
              </label>
            ))}
          </div>
          {draft.mode === 'none' && <Alert>{t('sic.noneWarning')}</Alert>}
          <div className="max-w-xs">
            <Field label={t('sic.sessionDays')} hint={t('sic.sessionDaysHint')}>
              {(id) => (
                <input
                  id={id}
                  type="number"
                  min={1}
                  max={365}
                  step={1}
                  value={draft.sessionDays}
                  onChange={(e) => set({ sessionDays: e.target.value })}
                  className={INPUT}
                />
              )}
            </Field>
          </div>
        </div>
      </Card>

      {usesLocal(draft.mode) && (
        <Card>
          <CardHeader title={t('sic.account')} subtitle={hasAccount ? t('sic.accountHint') : t('sic.accountFirst')} />
          <div className="grid gap-4 px-5 pb-4 sm:grid-cols-2">
            <Field label={t('sic.username')}>
              {(id) => (
                <input
                  id={id}
                  type="text"
                  autoComplete="username"
                  autoCapitalize="none"
                  spellCheck={false}
                  value={draft.username}
                  onChange={(e) => set({ username: e.target.value })}
                  className={INPUT}
                />
              )}
            </Field>
            {hasAccount && (
              <Field label={t('sic.currentPassword')}>
                {(id) => (
                  <input
                    id={id}
                    type="password"
                    autoComplete="current-password"
                    value={draft.currentPassword}
                    onChange={(e) => set({ currentPassword: e.target.value })}
                    className={INPUT}
                  />
                )}
              </Field>
            )}
            <Field label={t('sic.newPassword')} hint={t('sic.newPasswordHint')}>
              {(id) => (
                <input
                  id={id}
                  type="password"
                  autoComplete="new-password"
                  value={draft.newPassword}
                  onChange={(e) => set({ newPassword: e.target.value })}
                  className={INPUT}
                />
              )}
            </Field>
            {hasAccount && (
              <div className="flex items-end">
                <Button disabled={busy || !accountDirty || draft.currentPassword === ''} onClick={() => void changeAccount()}>
                  {t('sic.accountSave')}
                </Button>
              </div>
            )}
          </div>
        </Card>
      )}

      {usesOidc(draft.mode) && (
        <Card>
          <CardHeader title={t('sic.oidc')} />
          <div className="grid gap-4 px-5 pb-4 sm:grid-cols-2">
            <Field label={t('sic.oidc.issuer')}>
              {(id) => <input id={id} type="url" spellCheck={false} value={draft.issuer} onChange={(e) => set({ issuer: e.target.value })} className={INPUT} />}
            </Field>
            <Field label={t('sic.oidc.clientId')}>
              {(id) => <input id={id} type="text" spellCheck={false} value={draft.clientId} onChange={(e) => set({ clientId: e.target.value })} className={INPUT} />}
            </Field>
            <Field label={t('sic.oidc.clientSecret')} hint={data.oidc?.clientSecretSet ? t('sic.oidc.clientSecretSet') : t('sic.oidc.clientSecretMissing')}>
              {(id) => (
                <input
                  id={id}
                  type="password"
                  autoComplete="off"
                  value={draft.clientSecret}
                  onChange={(e) => set({ clientSecret: e.target.value })}
                  className={INPUT}
                />
              )}
            </Field>
            <Field label={t('sic.oidc.publicUrl')}>
              {(id) => (
                <input id={id} type="url" spellCheck={false} value={draft.publicUrl} onChange={(e) => set({ publicUrl: e.target.value })} className={INPUT} />
              )}
            </Field>
            <Field label={t('sic.oidc.name')}>
              {(id) => <input id={id} type="text" value={draft.name} onChange={(e) => set({ name: e.target.value })} className={INPUT} />}
            </Field>
            <Field label={t('sic.oidc.scopes')}>
              {(id) => <input id={id} type="text" spellCheck={false} value={draft.scopes} onChange={(e) => set({ scopes: e.target.value })} className={INPUT} />}
            </Field>
            <div className="sm:col-span-2">
              <Field label={t('sic.oidc.groups')}>
                {(id) => <textarea id={id} rows={3} spellCheck={false} value={draft.groups} onChange={(e) => set({ groups: e.target.value })} className={INPUT} />}
              </Field>
            </div>
            <div className="sm:col-span-2">
              <Field label={t('sic.oidc.redirect')} hint={t('sic.oidc.redirectHint')}>
                {(id) => (
                  <div className="flex gap-2">
                    <input id={id} type="text" readOnly value={redirectUri} className={cx(INPUT, 'font-mono')} onFocus={(e) => e.currentTarget.select()} />
                    <Button onClick={() => void copy()} icon={copied ? <Check className="size-4" /> : <Copy className="size-4" />}>
                      {copied ? t('sic.copied') : t('sic.copy')}
                    </Button>
                  </div>
                )}
              </Field>
            </div>
          </div>
        </Card>
      )}

      {confirming && confirmKind !== '' && (
        <div role="alert" className="space-y-3 rounded-xl border border-critical/40 bg-critical/10 px-4 py-3 text-[13px] text-ink">
          <p>{confirmKind === 'none' ? t('sic.confirm.none') : t('sic.confirm.oidc')}</p>
          <div className="flex gap-2">
            <Button variant="danger" loading={busy} onClick={() => void send()}>
              {t('sic.confirm.button')}
            </Button>
            <Button variant="ghost" onClick={() => setConfirming(false)}>
              {t('sic.confirm.cancel')}
            </Button>
          </div>
        </div>
      )}

      {problem && <ErrorNote>{problem}</ErrorNote>}

      <div className="flex justify-end">
        <Button variant="primary" icon={<Save className="size-4" />} loading={busy && !confirming} disabled={busy} onClick={save}>
          {t('sic.save')}
        </Button>
      </div>
    </div>
  );
}
