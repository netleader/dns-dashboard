import { TriangleAlert } from 'lucide-react';
import { type FormEvent, useState } from 'react';
import { Button, Card, cx } from '../components/ui';
import { ApiError, fieldErrors, postJson } from '../lib/api';
import { t } from '../lib/i18n';

const INPUT =
  'w-full rounded-xl border border-line bg-white/[0.04] px-3 py-2.5 text-sm text-ink placeholder:text-ink-3 focus:border-white/30 focus:outline-none';
const MIN_PASSWORD = 12;

type Mode = 'local' | 'none';

function Notice({ children }: { children: string }) {
  return (
    <div role="alert" className="flex items-start gap-2 rounded-xl border border-critical/40 bg-critical/10 px-3 py-2 text-[13px] text-ink">
      <TriangleAlert className="mt-0.5 size-4 shrink-0 text-critical" />
      <span>{children}</span>
    </div>
  );
}

/** First-run setup: the first visitor decides how sign-in works. Shown while the server answers 503 `setupRequired`. */
export function SetupPage({ onDone }: { onDone: () => void }) {
  const [mode, setMode] = useState<Mode>('local');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [repeat, setRepeat] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const problem = (): string | null => {
    if (mode !== 'local') return null;
    if (username.trim() === '') return t('setup.noUsername');
    if (password.length < MIN_PASSWORD) return t('setup.tooShort');
    if (password !== repeat) return t('setup.mismatch');
    return null;
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const invalid = problem();
    if (invalid) {
      setError(invalid);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await postJson('api/setup', mode === 'local' ? { mode, username: username.trim(), password } : { mode });
      // The new dashboard starts at Configuration -> Servers.
      window.location.hash = '/configuration?tab=servers';
      onDone();
    } catch (err) {
      const status = err instanceof ApiError ? err.status : undefined;
      const details = fieldErrors(err).map((f) => f.message).join(' ');
      setError(status === 409 ? t('setup.taken') : t('setup.failed', { e: details || (err instanceof Error ? err.message : String(err)) }));
      setBusy(false);
    }
  };

  const option = (value: Mode, label: string, hint: string) => (
    <label
      className={cx(
        'flex cursor-pointer items-start gap-3 rounded-xl border px-3 py-2.5',
        mode === value ? 'border-white/30 bg-white/[0.06]' : 'border-line',
      )}
    >
      <input
        type="radio"
        name="setup-mode"
        checked={mode === value}
        onChange={() => setMode(value)}
        aria-labelledby={`setup-mode-${value}`}
        aria-describedby={`setup-mode-${value}-hint`}
        className="mt-1"
      />
      <span>
        <span id={`setup-mode-${value}`} className="block text-sm font-medium text-ink">
          {label}
        </span>
        <span id={`setup-mode-${value}-hint`} className="block text-xs text-ink-3">
          {hint}
        </span>
      </span>
    </label>
  );

  return (
    <main className="flex min-h-dvh items-center justify-center px-4 py-10">
      <Card className="w-full max-w-md p-6 shadow-2xl shadow-black/40 sm:p-8">
        <div className="mb-6 flex flex-col items-center gap-3 text-center">
          <img src="./favicon.svg" alt="" className="size-14" />
          <div>
            <h1 className="text-xl font-semibold text-ink">{t('setup.title')}</h1>
            <p className="mt-1 text-sm text-ink-3">{t('setup.intro')}</p>
          </div>
        </div>
        <p className="mb-5 rounded-xl border border-line bg-white/[0.04] px-3 py-2 text-[13px] text-ink-2">{t('setup.owner')}</p>

        <form onSubmit={submit} className="space-y-4">
          <div className="space-y-2" role="radiogroup" aria-label={t('setup.mode')}>
            {option('local', t('setup.mode.local'), t('setup.mode.localHint'))}
            {option('none', t('setup.mode.none'), t('setup.mode.noneHint'))}
          </div>

          {mode === 'local' ? (
            <>
              <div>
                <label htmlFor="setup-username" className="mb-1.5 block text-[13px] font-medium text-ink-2">
                  {t('setup.username')}
                </label>
                <input
                  id="setup-username"
                  type="text"
                  autoComplete="username"
                  autoCapitalize="none"
                  spellCheck={false}
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  className={INPUT}
                />
              </div>
              <div>
                <label htmlFor="setup-password" className="mb-1.5 block text-[13px] font-medium text-ink-2">
                  {t('setup.password')}
                </label>
                <input
                  id="setup-password"
                  type="password"
                  autoComplete="new-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  className={INPUT}
                />
                <p className="mt-1 text-xs text-ink-3">{t('setup.passwordHint')}</p>
              </div>
              <div>
                <label htmlFor="setup-repeat" className="mb-1.5 block text-[13px] font-medium text-ink-2">
                  {t('setup.repeat')}
                </label>
                <input
                  id="setup-repeat"
                  type="password"
                  autoComplete="new-password"
                  value={repeat}
                  onChange={(e) => setRepeat(e.target.value)}
                  className={INPUT}
                />
              </div>
            </>
          ) : (
            <Notice>{t('setup.noneWarning')}</Notice>
          )}

          {error && <Notice>{error}</Notice>}

          <Button type="submit" variant="primary" loading={busy} className="w-full py-2.5 text-sm">
            {busy ? t('setup.submitting') : t('setup.submit')}
          </Button>
        </form>
      </Card>
    </main>
  );
}
