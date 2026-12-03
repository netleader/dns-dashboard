import type { ComponentType } from 'react';
import { Card, Empty, cx } from '../components/ui';
import type { Overview } from '../lib/api';
import { t } from '../lib/i18n';
import { FilterListsTab } from './settings/FilterLists';
import { RulesTab } from './settings/RulesTab';
import { BlockedServicesTab } from './settings/BlockedServices';
import { AccessSettings } from './settings/Access';
import { RewritesTab } from './settings/Rewrites';
import { GeneralSettingsTab } from './settings/General';
import { DnsSettingsTab } from './settings/DnsSettings';
import { ClientsTab } from './settings/Clients';

export interface SettingsTabProps {
  o: Overview | null;
}

export interface SettingsTab {
  /** Used in the route: `#/settings?tab=<id>`. */
  id: string;
  label: string;
  component: ComponentType<SettingsTabProps>;
}

/** Tab registry: each settings area adds exactly one entry here. */
export const SETTINGS_TABS: SettingsTab[] = [
  { id: 'general', label: t('settings.general'), component: GeneralSettingsTab },
  { id: 'filters', label: t('filters.tab'), component: FilterListsTab },
  { id: 'rules', label: t('settings.rules.tab'), component: RulesTab },
  { id: 'blocked-services', label: t('bs.tab'), component: BlockedServicesTab },
  { id: 'access', label: t('settings.access.tab'), component: AccessSettings },
  { id: 'rewrites', label: t('rw.tab'), component: RewritesTab },
  { id: 'dns', label: t('settings.dns.tab'), component: DnsSettingsTab },
  { id: 'clients', label: t('pc.tab'), component: ClientsTab },
];

export function SettingsPage({ o, route, go }: { o: Overview | null; route: string; go: (r: string) => void }) {
  const requested = new URLSearchParams(route.split('?')[1] ?? '').get('tab');
  const active = SETTINGS_TABS.find((tab) => tab.id === requested) ?? SETTINGS_TABS[0];
  const Active = active?.component;

  return (
    <div className="space-y-5">
      <div role="tablist" aria-label={t('settings.tabs')} className="flex gap-1 overflow-x-auto">
        {SETTINGS_TABS.map((tab) => (
          <button
            key={tab.id}
            role="tab"
            id={`settings-tab-${tab.id}`}
            aria-selected={tab.id === active?.id}
            aria-controls="settings-panel"
            onClick={() => go(`settings?tab=${encodeURIComponent(tab.id)}`)}
            className={cx(
              'rounded-xl px-3 py-1.5 text-[13px] font-medium whitespace-nowrap transition-colors',
              tab.id === active?.id ? 'bg-white/[0.12] text-ink shadow-sm' : 'text-ink-3 hover:text-ink-2',
            )}
          >
            {tab.label}
          </button>
        ))}
      </div>
      {Active ? (
        <div role="tabpanel" id="settings-panel" aria-labelledby={`settings-tab-${active.id}`}>
          <Active o={o} />
        </div>
      ) : (
        <Card>
          <Empty>{t('settings.empty')}</Empty>
        </Card>
      )}
    </div>
  );
}
