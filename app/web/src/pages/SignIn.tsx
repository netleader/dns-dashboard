import { Eye, EyeOff, TriangleAlert } from 'lucide-react';
import { type FormEvent, useEffect, useRef, useState } from 'react';
import { Button, Card, cx } from '../components/ui';
import { ApiError, signIn } from '../lib/api';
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

export function SignInPage({ onSignedIn }: { onSignedIn: (username: string) => void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const userRef = useRef<HTMLInputElement>(null);
  const passRef = useRef<HTMLInputElement>(null);

  useEffect(() => userRef.current?.focus(), []);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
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

          {error && (
            <div role="alert" className="flex items-start gap-2 rounded-xl border border-critical/40 bg-critical/10 px-3 py-2 text-[13px] text-ink">
              <TriangleAlert className="mt-0.5 size-4 shrink-0 text-critical" />
              <span>{error}</span>
            </div>
          )}

          <Button type="submit" variant="primary" loading={busy} className="w-full py-2.5 text-sm">
            {busy ? t('signin.submitting') : t('signin.submit')}
          </Button>
        </form>
      </Card>
    </main>
  );
}
