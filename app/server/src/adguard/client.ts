import type { ServerConfig } from '../config.ts';
import { HttpError, basicAuth, request } from '../http.ts';
import type {
  AgAccessList,
  AgBlockedServices,
  AgBlockedServicesAll,
  AgCheckHost,
  AgClient,
  AgClientUpdate,
  AgClients,
  AgDnsConfig,
  AgDnsInfo,
  AgFilterAdd,
  AgFilterRemove,
  AgFilterSet,
  AgFilterStatus,
  AgQueryLog,
  AgQuerylogConfig,
  AgRewrite,
  AgSchedule,
  AgSafeSearch,
  AgStats,
  AgStatsConfig,
  AgStatus,
  AgUpstreamTestRequest,
  AgUpstreamTestResult,
  AgVersionInfo,
} from './types.ts';

export interface QueryLogParams {
  limit?: number;
  olderThan?: string;
  search?: string;
  responseStatus?: string;
}

const DAY_MS = 24 * 3600 * 1000;

export class AdGuardClient {
  private readonly base: string;
  private readonly auth: Record<string, string>;
  /** Older AdGuard versions reject /stats?recent=… */
  private supportsRecent = true;
  private supportsBlockedServicesGet = true;

  readonly cfg: ServerConfig;

  constructor(cfg: ServerConfig) {
    this.cfg = cfg;
    this.base = `${cfg.url}/control`;
    this.auth = basicAuth(cfg.username, cfg.password);
  }

  private call<T>(path: string, init: { method?: string; body?: unknown; timeoutMs?: number } = {}) {
    return request<T>(`${this.base}${path}`, { ...init, headers: this.auth });
  }

  status() {
    return this.call<AgStatus>('/status');
  }

  /** Statistics for the last 24 hours (hourly buckets) when supported. */
  async stats(): Promise<AgStats> {
    if (this.supportsRecent) {
      try {
        return await this.call<AgStats>(`/stats?recent=${DAY_MS}`);
      } catch (err) {
        if (!(err instanceof HttpError && err.status === 400)) throw err;
        const fallback = await this.call<AgStats>('/stats');
        this.supportsRecent = false;
        return fallback;
      }
    }
    return this.call<AgStats>('/stats');
  }

  querylog(p: QueryLogParams = {}) {
    const q = new URLSearchParams();
    q.set('limit', String(p.limit ?? 100));
    if (p.olderThan) q.set('older_than', p.olderThan);
    if (p.search) q.set('search', p.search);
    if (p.responseStatus && p.responseStatus !== 'all') q.set('response_status', p.responseStatus);
    return this.call<AgQueryLog>(`/querylog?${q}`, { timeoutMs: 15000 });
  }

  filteringStatus() {
    return this.call<AgFilterStatus>('/filtering/status');
  }

  clients() {
    return this.call<AgClients>('/clients');
  }

  dnsInfo() {
    return this.call<AgDnsInfo>('/dns_info');
  }

  version(recheck = false) {
    return this.call<AgVersionInfo>('/version.json', { method: 'POST', body: { recheck_now: recheck }, timeoutMs: 20000 });
  }

  /** Starts AdGuard Home's self-update (native installs): downloads the new binary and restarts. */
  beginUpdate() {
    return this.call<string>('/update', { method: 'POST', timeoutMs: 30000 });
  }

  safebrowsing() {
    return this.call<{ enabled: boolean }>('/safebrowsing/status');
  }

  parental() {
    return this.call<{ enabled: boolean }>('/parental/status');
  }

  safesearch() {
    return this.call<{ enabled: boolean } & Record<string, boolean>>('/safesearch/status');
  }

  querylogConfig() {
    return this.call<AgQuerylogConfig>('/querylog/config');
  }

  statsConfig() {
    return this.call<AgStatsConfig>('/stats/config');
  }

  rewrites() {
    return this.call<AgRewrite[] | null>('/rewrite/list');
  }

  addRewrite(entry: AgRewrite) {
    return this.call<string>('/rewrite/add', { method: 'POST', body: { domain: entry.domain, answer: entry.answer } });
  }

  deleteRewrite(entry: AgRewrite) {
    return this.call<string>('/rewrite/delete', { method: 'POST', body: { domain: entry.domain, answer: entry.answer } });
  }

  updateRewrite(target: AgRewrite, update: AgRewrite) {
    return this.call<string>('/rewrite/update', {
      method: 'PUT',
      body: { target: { domain: target.domain, answer: target.answer }, update: { domain: update.domain, answer: update.answer } },
    });
  }

  private async blockedServicesGet(): Promise<AgBlockedServices> {
    const res = await this.call<{ ids?: string[] | null; schedule?: unknown } | null>('/blocked_services/get');
    return { ids: res?.ids ?? [], schedule: res?.schedule };
  }

  private async blockedServicesList(): Promise<AgBlockedServices> {
    return { ids: (await this.call<string[] | null>('/blocked_services/list')) ?? [] };
  }

  async blockedServices(): Promise<AgBlockedServices> {
    const isMissing = (err: unknown) => err instanceof HttpError && (err.status === 404 || err.status === 405);
    if (this.supportsBlockedServicesGet) {
      try {
        return await this.blockedServicesGet();
      } catch (err) {
        if (!isMissing(err)) throw err;
        // Only switch to the legacy /list endpoint (removed in AdGuard Home v1.0.0) if it actually succeeds,
        // so a transient 404 during startup/restart cannot permanently poison the client.
        const fallback = await this.blockedServicesList();
        this.supportsBlockedServicesGet = false;
        return fallback;
      }
    }
    try {
      return await this.blockedServicesList();
    } catch (err) {
      if (!isMissing(err)) throw err;
      const modern = await this.blockedServicesGet();
      this.supportsBlockedServicesGet = true;
      return modern;
    }
  }

  /** Catalogue of all services AdGuard Home can block. */
  blockedServicesAll() {
    return this.call<AgBlockedServicesAll>('/blocked_services/all');
  }

  updateBlockedServices(ids: string[], schedule: AgSchedule) {
    return this.call<string>('/blocked_services/update', { method: 'PUT', body: { ids, schedule } });
  }

  accessList() {
    return this.call<AgAccessList>('/access/list');
  }

  setAccessList(lists: AgAccessList) {
    return this.call<string>('/access/set', { method: 'POST', body: lists });
  }

  checkHost(name: string) {
    return this.call<AgCheckHost>(`/filtering/check_host?name=${encodeURIComponent(name)}`);
  }

  setProtection(enabled: boolean, durationMs?: number) {
    return this.call<string>('/protection', {
      method: 'POST',
      body: enabled || !durationMs ? { enabled } : { enabled, duration: durationMs },
    });
  }

  clearCache() {
    return this.call<string>('/cache_clear', { method: 'POST' });
  }

  async refreshFilters() {
    await this.call<unknown>('/filtering/refresh', { method: 'POST', body: { whitelist: false }, timeoutMs: 60000 });
    await this.call<unknown>('/filtering/refresh', { method: 'POST', body: { whitelist: true }, timeoutMs: 60000 });
  }

  setUserRules(rules: string[]) {
    return this.call<string>('/filtering/set_rules', { method: 'POST', body: { rules } });
  }

  addFilterUrl(body: AgFilterAdd) {
    return this.call<string>('/filtering/add_url', { method: 'POST', body, timeoutMs: 60000 });
  }

  removeFilterUrl(body: AgFilterRemove) {
    return this.call<string>('/filtering/remove_url', { method: 'POST', body });
  }

  setFilterUrl(body: AgFilterSet) {
    return this.call<string>('/filtering/set_url', { method: 'POST', body, timeoutMs: 60000 });
  }

  setSafebrowsing(enabled: boolean) {
    return this.call<string>(`/safebrowsing/${enabled ? 'enable' : 'disable'}`, { method: 'POST' });
  }

  setParental(enabled: boolean) {
    return this.call<string>(`/parental/${enabled ? 'enable' : 'disable'}`, { method: 'POST' });
  }

  /** Expects the complete settings object (global flag plus every engine). */
  setSafesearch(settings: AgSafeSearch) {
    return this.call<string>('/safesearch/settings', { method: 'PUT', body: settings });
  }

  /** `interval`: filter update interval in hours. */
  setFilteringConfig(config: { enabled: boolean; interval: number }) {
    return this.call<string>('/filtering/config', { method: 'POST', body: { enabled: config.enabled, interval: config.interval } });
  }

  /** Expects the complete config object. */
  setQuerylogConfig(config: AgQuerylogConfig) {
    return this.call<string>('/querylog/config/update', { method: 'PUT', body: config });
  }

  /** Expects the complete config object. */
  setStatsConfig(config: AgStatsConfig) {
    return this.call<string>('/stats/config/update', { method: 'PUT', body: config });
  }

  /** Partial update: only the given fields change. */
  setDnsConfig(body: AgDnsConfig) {
    return this.call<string>('/dns_config', { method: 'POST', body });
  }

  /** Upstream tests can take a while (AdGuard queries every upstream). */
  testUpstreamDns(body: AgUpstreamTestRequest) {
    return this.call<AgUpstreamTestResult>('/test_upstream_dns', { method: 'POST', body, timeoutMs: 30000 });
  }

  addClient(body: AgClient) {
    return this.call<string>('/clients/add', { method: 'POST', body });
  }

  updateClient(body: AgClientUpdate) {
    return this.call<string>('/clients/update', { method: 'POST', body });
  }

  deleteClient(name: string) {
    return this.call<string>('/clients/delete', { method: 'POST', body: { name } });
  }
}
