// Subset of the AdGuard Home /control API (openapi/openapi.yaml) used by the dashboard.

export interface AgStatus {
  dns_addresses: string[];
  dns_port: number;
  http_port: number;
  protection_enabled: boolean;
  protection_disabled_duration?: number;
  running: boolean;
  version: string;
  language?: string;
  dhcp_available?: boolean;
  start_time?: number;
}

/** Top lists come as arrays of single-key objects: [{ "example.com": 12 }, …]. */
export type AgTopArray = Array<Record<string, number>>;

export interface AgStats {
  time_units: 'hours' | 'days';
  num_dns_queries: number;
  num_blocked_filtering: number;
  num_replaced_safebrowsing: number;
  num_replaced_safesearch: number;
  num_replaced_parental: number;
  avg_processing_time: number;
  top_queried_domains: AgTopArray;
  top_clients: AgTopArray;
  top_blocked_domains: AgTopArray;
  top_upstreams_responses?: AgTopArray;
  top_upstreams_avg_time?: AgTopArray;
  dns_queries: number[];
  blocked_filtering: number[];
  replaced_safebrowsing: number[];
  replaced_parental: number[];
}

export interface AgDnsAnswer {
  type: string;
  value: string;
  ttl: number;
}

export interface AgQueryLogItem {
  answer?: AgDnsAnswer[] | null;
  original_answer?: AgDnsAnswer[] | null;
  cached?: boolean;
  upstream?: string;
  answer_dnssec?: boolean;
  client: string;
  client_id?: string;
  client_info?: { name?: string; disallowed?: boolean; whois?: Record<string, string> };
  client_proto?: string;
  elapsedMs?: string;
  question: { class?: string; name: string; unicode_name?: string; type: string };
  rules?: Array<{ filter_list_id: number; text: string }>;
  reason: string;
  service_name?: string;
  status?: string;
  time: string;
}

export interface AgQueryLog {
  oldest: string;
  data: AgQueryLogItem[];
}

export interface AgFilter {
  enabled: boolean;
  id: number;
  name: string;
  url: string;
  rules_count: number;
  last_updated?: string;
}

export interface AgFilterStatus {
  enabled: boolean;
  interval: number;
  filters: AgFilter[] | null;
  whitelist_filters: AgFilter[] | null;
  user_rules: string[] | null;
}

/** Body of POST /control/filtering/add_url. */
export interface AgFilterAdd {
  name: string;
  url: string;
  whitelist: boolean;
}

/** Body of POST /control/filtering/remove_url. */
export interface AgFilterRemove {
  url: string;
  whitelist: boolean;
}

/** Body of POST /control/filtering/set_url: `url` identifies the list, `data` is its full new state. */
export interface AgFilterSet {
  url: string;
  whitelist: boolean;
  data: { name: string; url: string; enabled: boolean };
}

export interface AgClient {
  name: string;
  ids: string[];
  tags?: string[] | null;
  use_global_settings?: boolean;
  filtering_enabled?: boolean;
  parental_enabled?: boolean;
  safebrowsing_enabled?: boolean;
  use_global_blocked_services?: boolean;
  blocked_services?: string[] | null;
  upstreams?: string[] | null;
  ignore_querylog?: boolean;
  ignore_statistics?: boolean;
  safe_search?: AgSafeSearch;
  blocked_services_schedule?: AgSchedule;
  upstreams_cache_enabled?: boolean;
  upstreams_cache_size?: number;
}

/** Body of POST /control/clients/update: `name` identifies the client, `data` is its full new state. */
export interface AgClientUpdate {
  name: string;
  data: AgClient;
}

export interface AgAutoClient {
  ip: string;
  name: string;
  source: string;
}

export interface AgClients {
  clients: AgClient[] | null;
  auto_clients: AgAutoClient[] | null;
  supported_tags?: string[];
}

export interface AgDnsInfo {
  upstream_dns: string[];
  bootstrap_dns?: string[];
  fallback_dns?: string[];
  upstream_mode?: string;
  protection_enabled: boolean;
  protection_disabled_until?: string | null;
  blocking_mode?: string;
  ratelimit?: number;
  cache_enabled?: boolean;
  cache_size?: number;
  cache_optimistic?: boolean;
  dnssec_enabled?: boolean;
  edns_cs_enabled?: boolean;
  disable_ipv6?: boolean;
}

/** Writable DNS settings of POST /control/dns_config (all optional: AdGuard accepts partial updates). */
export interface AgDnsConfig {
  upstream_dns?: string[];
  upstream_mode?: 'load_balance' | 'parallel' | 'fastest_addr';
  upstream_timeout?: number;
  bootstrap_dns?: string[];
  fallback_dns?: string[];
  local_ptr_upstreams?: string[];
  use_private_ptr_resolvers?: boolean;
  resolve_clients?: boolean;
  cache_size?: number;
  cache_ttl_min?: number;
  cache_ttl_max?: number;
  cache_optimistic?: boolean;
  ratelimit?: number;
  ratelimit_subnet_len_ipv4?: number;
  ratelimit_subnet_len_ipv6?: number;
  ratelimit_whitelist?: string[];
  blocking_mode?: 'default' | 'refused' | 'nxdomain' | 'null_ip' | 'custom_ip';
  blocking_ipv4?: string;
  blocking_ipv6?: string;
  blocked_response_ttl?: number;
  edns_cs_enabled?: boolean;
  edns_cs_use_custom?: boolean;
  edns_cs_custom_ip?: string;
  dnssec_enabled?: boolean;
  disable_ipv6?: boolean;
}

/** Body of POST /control/test_upstream_dns. */
export interface AgUpstreamTestRequest {
  upstream_dns: string[];
  bootstrap_dns: string[];
  fallback_dns: string[];
  private_upstream: string[];
}

/** Answer of POST /control/test_upstream_dns: upstream address to "OK" or an error message. */
export type AgUpstreamTestResult = Record<string, string>;

export interface AgVersionInfo {
  disabled: boolean;
  new_version?: string;
  announcement?: string;
  announcement_url?: string;
  can_autoupdate?: boolean;
}

export interface AgRewrite {
  domain: string;
  answer: string;
  enabled?: boolean;
}

export interface AgBlockedServices {
  ids: string[];
  schedule?: unknown;
}

/** One entry of `GET /control/blocked_services/all`. */
export interface AgBlockedService {
  id: string;
  name: string;
  icon_svg: string;
  group_id?: string;
  rules?: string[];
}

export interface AgBlockedServicesAll {
  blocked_services: AgBlockedService[] | null;
  groups?: Array<{ id: string }> | null;
}

/** Pause window of one weekday in ms since midnight. */
export interface AgDayRange {
  start: number;
  end: number;
}

export type AgWeekday = 'sun' | 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat';

/** Weekly schedule during which blocked services are not blocked. */
export type AgSchedule = { time_zone: string } & Partial<Record<AgWeekday, AgDayRange>>;

export interface AgAccessList {
  allowed_clients: string[] | null;
  disallowed_clients: string[] | null;
  blocked_hosts: string[] | null;
}

export interface AgCheckHost {
  reason: string;
  rules?: Array<{ filter_list_id: number; text: string }>;
  service_name?: string;
}

export interface AgSafeSearch {
  enabled: boolean;
  bing: boolean;
  duckduckgo: boolean;
  ecosia: boolean;
  google: boolean;
  pixabay: boolean;
  yandex: boolean;
  youtube: boolean;
}

/** GET /control/querylog/config; `interval` in milliseconds. */
export interface AgQuerylogConfig {
  enabled: boolean;
  interval: number;
  anonymize_client_ip: boolean;
  ignored: string[] | null;
}

/** GET /control/stats/config; `interval` in milliseconds. */
export interface AgStatsConfig {
  enabled: boolean;
  interval: number;
  ignored: string[] | null;
}
