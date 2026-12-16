import { BarChart3, LayoutDashboard, ListTree, Server, Settings, SlidersHorizontal, Users } from 'lucide-react';
import { ToastProvider } from './components/bits';
import { ProtectionControl, ServerPill, SignOutButton, SyncBadge } from './components/Header';
import { Skeleton, cx } from './components/ui';
import { useHashRoute, useOverview, useSession } from './lib/hooks';
import { t } from './lib/i18n';
import { ClientsPage } from './pages/Clients';
import { ConfigurationPage } from './pages/Configuration';
import { OverviewPage } from './pages/Overview';
import { QueryLogPage } from './pages/QueryLog';
import { ServersPage } from './pages/Servers';
import { SettingsPage } from './pages/Settings';
import { SetupPage } from './pages/Setup';
import { SessionLoading, SignInPage } from './pages/SignIn';
import { StatisticsPage } from './pages/Statistics';

const NAV = [
  { id: 'overview', label: t('nav.overview'), icon: LayoutDashboard },
  { id: 'stats', label: t('nav.stats'), icon: BarChart3 },
  { id: 'log', label: t('nav.log'), icon: ListTree },
  { id: 'clients', label: t('nav.clients'), icon: Users },
  { id: 'servers', label: t('nav.servers'), icon: Server },
  { id: 'settings', label: t('nav.settings'), icon: Settings },
  { id: 'configuration', label: t('nav.configuration'), icon: SlidersHorizontal },
];

/** Waits for the session answer, then shows either the sign-in page or the dashboard. */
export function App() {
  const { session, setupRequired, reload, signedIn, signedOut } = useSession();
  if (setupRequired) return <SetupPage onDone={reload} />;
  if (!session) return <SessionLoading />;
  if (session.authRequired && !session.authenticated) return <SignInPage methods={session.methods} onSignedIn={signedIn} />;
  return <Dashboard onSignedOut={session.authRequired ? signedOut : undefined} />;
}

function Dashboard({ onSignedOut }: { onSignedOut?: () => void }) {
  const { data: overview, live } = useOverview();
  const [route, go] = useHashRoute();
  const page = NAV.some((n) => n.id === route.split('?')[0]) ? route.split('?')[0] : 'overview';

  return (
    <ToastProvider>
      <div className="mx-auto max-w-[1520px] px-4 pt-4 pb-10 sm:px-6">
        <header className="relative z-30 mb-5 flex flex-wrap items-center gap-x-4 gap-y-3">
          <div className="flex items-center gap-2.5 pr-2">
            <img src="./favicon.svg" alt="" className="size-8" />
            <div className="leading-tight">
              <div className="text-[15px] font-semibold">{t('app.title')}</div>
              <div className="flex items-center gap-1.5 text-[11px] text-ink-3">
                <span className={cx('size-1.5 rounded-full', live ? 'bg-good' : 'bg-ink-3')} />
                {live ? t('app.live') : t('app.connecting')}
                {overview?.version && (
                  <span className="tnum" title={overview.version}>
                    · {overview.version.startsWith('v') ? overview.version : `v${overview.version}`}
                  </span>
                )}
              </div>
            </div>
          </div>
          <div className="flex flex-1 flex-wrap items-center justify-end gap-2">
            {overview ? (
              <>
                {overview.servers.map((s) => (
                  <ServerPill key={s.id} s={s} />
                ))}
                <SyncBadge o={overview} onClick={() => go('servers')} />
                <ProtectionControl o={overview} />
              </>
            ) : (
              <Skeleton className="h-9 w-80" />
            )}
            {onSignedOut && <SignOutButton onSignedOut={onSignedOut} />}
          </div>
        </header>

        <nav className="-mx-1 mb-6 flex gap-1 overflow-x-auto overflow-y-hidden px-1 shadow-[inset_0_-1px_0_0_var(--color-line)]">
          {NAV.map(({ id, label, icon: Icon }) => (
            <a
              key={id}
              href={`#/${id}`}
              aria-current={page === id ? 'page' : undefined}
              className={cx(
                'flex items-center gap-2 border-b-2 px-3 py-2.5 text-[13px] font-medium whitespace-nowrap transition-colors',
                page === id ? 'border-ink text-ink' : 'border-transparent text-ink-3 hover:text-ink-2',
              )}
            >
              <Icon className="size-4" />
              {label}
            </a>
          ))}
        </nav>

        <main>
          {page === 'overview' && <OverviewPage o={overview} go={go} />}
          {page === 'stats' && <StatisticsPage o={overview} />}
          {page === 'log' && <QueryLogPage o={overview} />}
          {page === 'clients' && <ClientsPage o={overview} />}
          {page === 'servers' && <ServersPage o={overview} />}
          {page === 'configuration' && <ConfigurationPage o={overview} route={route} go={go} />}
          {page === 'settings' && <SettingsPage o={overview} route={route} go={go} />}
        </main>
      </div>
    </ToastProvider>
  );
}
