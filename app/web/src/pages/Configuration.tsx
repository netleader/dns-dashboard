import { Card, Empty, cx } from '../components/ui';
import type { Overview } from '../lib/api';
import { t } from '../lib/i18n';
import { AdvancedConfig } from './ConfigurationAdvanced';
import { ServersTab } from './configuration/ServersTab';
import { SignInTab } from './configuration/SignInTab';

/** Tabs of the configuration page; the forms follow in later tickets. */
const CONFIG_TABS = [
  { id: 'servers', label: t('config.tab.servers') },
  { id: 'signin', label: t('config.tab.signin') },
  { id: 'advanced', label: t('config.tab.advanced') },
];

export function ConfigurationPage({ o, route, go }: { o?: Overview | null; route: string; go: (r: string) => void }) {
  const requested = new URLSearchParams(route.split('?')[1] ?? '').get('tab');
  const active = CONFIG_TABS.find((tab) => tab.id === requested) ?? CONFIG_TABS[0];

  return (
    <div className="space-y-5">
      <div role="tablist" aria-label={t('config.tabs')} className="flex gap-1 overflow-x-auto">
        {CONFIG_TABS.map((tab) => (
          <button
            key={tab.id}
            role="tab"
            id={`config-tab-${tab.id}`}
            aria-selected={tab.id === active.id}
            aria-controls="config-panel"
            onClick={() => go(`configuration?tab=${encodeURIComponent(tab.id)}`)}
            className={cx(
              'rounded-xl px-3 py-1.5 text-[13px] font-medium whitespace-nowrap transition-colors',
              tab.id === active.id ? 'bg-white/[0.12] text-ink shadow-sm' : 'text-ink-3 hover:text-ink-2',
            )}
          >
            {tab.label}
          </button>
        ))}
      </div>
      <div role="tabpanel" id="config-panel" aria-labelledby={`config-tab-${active.id}`}>
        {active.id === 'servers' ? (
          <ServersTab o={o} />
        ) : active.id === 'signin' ? (
          <SignInTab />
        ) : (
          <Card>
            {active.id === 'advanced' ? <AdvancedConfig /> : <Empty>{t('config.placeholder')}</Empty>}
          </Card>
        )}
      </div>
    </div>
  );
}
