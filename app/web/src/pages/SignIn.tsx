import { Eye, EyeOff, KeyRound, TriangleAlert } from 'lucide-react';
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { Button, Card, cx } from '../components/ui';
import { ApiError, type AuthMethods, OIDC_START_PATH, signIn } from '../lib/api';
import { t } from '../lib/i18n';

const INPUT =
  'w-full rounded-xl border border-line bg-white/[0.04] px-3 py-2.5 text-sm text-ink placeholder:text-ink-3 focus:border-white/30 focus:outline-none';

/** Neutral state while the session request is pending: a small centred logo, no dashboard skeleton. */
export function SessionLoading() {
  return (
    <div className="flex min-h-dvh items-center justify-center" role="status" aria-label={t('signin.loading')}>
      <img src="./favicon.svg" alt="" className="size-10 animate-pulse" />
    </div>
  );
}

const AUTH_ERROR_PARAM = 'auth_error';

const OIDC_ERRORS = {
  state: 'signin.oidcError.state',
  denied: 'signin.oidcError.denied',
  forbidden: 'signin.oidcError.forbidden',
  failed: 'signin.oidcError.failed',
} as const;

/** The message for `?auth_error=<code>` (set by the OIDC callback), or null; unknown codes get the generic one. */
function authErrorFromUrl(): string | null {
  const code = new URLSearchParams(window.location.search).get(AUTH_ERROR_PARAM);
  if (code === null) return null;
  return t(Object.hasOwn(OIDC_ERRORS, code) ? OIDC_ERRORS[code as keyof typeof OIDC_ERRORS] : OIDC_ERRORS.failed);
}

/** Removes `auth_error` from the page URL without a reload, keeping other parameters and the hash. */
function clearAuthErrorFromUrl(): void {
  const url = new URL(window.location.href);
  if (!url.searchParams.has(AUTH_ERROR_PARAM)) return;
  url.searchParams.delete(AUTH_ERROR_PARAM);
  window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
}

function ErrorAlert({ message }: { message: string }) {
  return (
    <div role="alert" className="flex items-start gap-2 rounded-xl border border-critical/40 bg-critical/10 px-3 py-2 text-[13px] text-ink">
      <TriangleAlert className="mt-0.5 size-4 shrink-0 text-critical" />
      <span>{message}</span>
    </div>
  );
}

export function SignInPage({ methods, onSignedIn }: { methods: AuthMethods; onSignedIn: (username: string) => void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ssoError, setSsoError] = useState<string | null>(authErrorFromUrl);
  const userRef = useRef<HTMLInputElement>(null);
  const passRef = useRef<HTMLInputElement>(null);
  const sso = methods.oidc;

  useEffect(() => {
    // The SSO button is the primary action when offered; otherwise start in the username field.
    if (!sso) userRef.current?.focus();
  }, [sso]);
  useEffect(clearAuthErrorFromUrl, []);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    setSsoError(null);
    try {
      const r = await signIn(username, password);
      onSignedIn(r.username);
    } catch (err) {
      const status = err instanceof ApiError ? err.status : undefined;
      setError(status === 401 ? t('signin.invalid') : status === 429 ? t('signin.tooMany') : t('signin.failed'));
      setPassword('');
      setBusy(false);
      passRef.current?.focus();
    }
  };

  return (
    <main className="flex min-h-dvh items-center justify-center px-4 py-10">
      <Card className="w-full max-w-sm p-6 shadow-2xl shadow-black/40 sm:p-8">
        <div className="mb-6 flex flex-col items-center gap-3 text-center">
          <img src="./favicon.svg" alt="" className="size-14" />
          <div>
            <h1 className="text-xl font-semibold text-ink">{t('app.title')}</h1>
            <p className="mt-1 text-sm text-ink-3">{t('signin.subtitle')}</p>
          </div>
        </div>

        {ssoError && (
          <div className="mb-4">
            <ErrorAlert message={ssoError} />
          </div>
        )}

        {sso && (
          <a
            href={OIDC_START_PATH}
            className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-ink px-3 py-2.5 text-sm font-medium text-page transition hover:bg-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white/60"
          >
            <KeyRound className="size-4" aria-hidden="true" />
            {t('signin.sso', { name: sso.name })}
          </a>
        )}

        {sso && methods.password && (
          <div className="my-5 flex items-center gap-3 text-xs text-ink-3">
            <span className="h-px flex-1 bg-line" aria-hidden="true" />
            <span>{t('signin.or')}</span>
            <span className="h-px flex-1 bg-line" aria-hidden="true" />
          </div>
        )}

        {methods.password && (
          <form onSubmit={submit} className="space-y-4">
            <div>
              <label htmlFor="signin-username" className="mb-1.5 block text-[13px] font-medium text-ink-2">
                {t('signin.username')}
              </label>
              <input
                id="signin-username"
                ref={userRef}
                type="text"
                name="username"
                autoComplete="username"
                autoCapitalize="none"
                spellCheck={false}
                required
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                className={INPUT}
              />
            </div>
            <div>
              <label htmlFor="signin-password" className="mb-1.5 block text-[13px] font-medium text-ink-2">
                {t('signin.password')}
              </label>
              <div className="relative">
                <input
                  id="signin-password"
                  ref={passRef}
                  type={show ? 'text' : 'password'}
                  name="password"
                  autoComplete="current-password"
                  required
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className={cx(INPUT, 'pr-11')}
                />
                <button
                  type="button"
                  onClick={() => setShow((v) => !v)}
                  aria-label={show ? t('signin.hide') : t('signin.show')}
                  aria-pressed={show}
                  className="absolute inset-y-0 right-0 flex w-11 items-center justify-center rounded-r-xl text-ink-3 transition-colors hover:text-ink focus-visible:text-ink focus-visible:outline-none"
                >
                  {show ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                </button>
              </div>
            </div>

            {error && <ErrorAlert message={error} />}

            <Button type="submit" variant={sso ? 'subtle' : 'primary'} loading={busy} className="w-full py-2.5 text-sm">
              {busy ? t('signin.submitting') : t('signin.submit')}
            </Button>
          </form>
        )}
      </Card>
    </main>
  );
}
