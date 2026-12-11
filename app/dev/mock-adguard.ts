// Simulates two AdGuard Home instances (+ a tiny UDP DNS responder each) and AdGuard Home Sync
// so the dashboard can be developed without the real servers. Run: npm run mock
import { createSocket } from 'node:dgram';
import { type IncomingMessage, type ServerResponse, createServer } from 'node:http';

const HOUR = 3600_000;
/** Version of the mock release channel; the mock servers start one version behind. */
const LATEST_RELEASE = 'v0.107.66';

const CLIENTS = [
  ['192.168.1.20', 'MacBook-Pro'],
  ['192.168.1.21', 'iPhone'],
  ['192.168.1.22', 'iPad'],
  ['192.168.1.23', 'Apple-TV'],
  ['192.168.1.24', 'HomePod-Kitchen'],
  ['192.168.1.30', 'Sonos-Living-Room'],
  ['192.168.1.31', 'Fire-TV'],
  ['192.168.1.40', 'Shelly-Plug-1'],
  ['192.168.1.41', 'Shelly-Plug-2'],
  ['192.168.1.50', 'Printer'],
  ['192.168.1.60', 'NAS'],
  ['192.168.1.61', 'Windows-PC'],
  ['192.168.1.70', 'Pixel'],
  ['192.168.1.10', 'home-server'],
] as const;

const DOMAINS: Array<[string, number]> = [
  ['www.google.com', 30], ['gateway.icloud.com', 25], ['api.apple-cloudkit.com', 18], ['time.apple.com', 10],
  ['www.youtube.com', 14], ['i.ytimg.com', 12], ['spotify.com', 8], ['api.spotify.com', 9], ['github.com', 7],
  ['api.github.com', 6], ['www.netflix.com', 6], ['nflxvideo.net', 9], ['sonos.com', 5], ['shelly.cloud', 4],
  ['home-assistant.io', 4], ['cloudflare-dns.com', 3], ['www.wikipedia.org', 3], ['heise.de', 4], ['tagesschau.de', 4],
  ['ntp.org', 3], ['amazon.de', 5], ['device-metrics-us.amazon.com', 4], ['mqtt.eclipseprojects.io', 2],
];
const BLOCKED: Array<[string, number]> = [
  ['doubleclick.net', 12], ['googleads.g.doubleclick.net', 9], ['app-measurement.com', 8], ['graph.facebook.com', 5],
  ['browser.events.data.microsoft.com', 6], ['ads.youtube.com', 4], ['metrics.icloud.com', 7], ['sentry.io', 3],
  ['analytics.tiktok.com', 2], ['telemetry.sonos.com', 4], ['device-metrics-us-2.amazon.com', 3],
];
const UPSTREAMS = ['https://dns.cloudflare.com/dns-query', 'https://dns.quad9.net/dns-query', 'tls://dns.google'];
const QTYPES: Array<[string, number]> = [['A', 50], ['AAAA', 30], ['HTTPS', 14], ['PTR', 4], ['TXT', 1], ['SRV', 1]];

const pick = <T>(items: Array<[T, number]>): T => {
  const total = items.reduce((a, [, w]) => a + w, 0);
  let r = Math.random() * total;
  for (const [v, w] of items) if ((r -= w) <= 0) return v;
  return items[0][0];
};
const rand = (a: number, b: number) => a + Math.random() * (b - a);

interface Entry {
  ts: number;
  time: string;
  client: string;
  domain: string;
  qtype: string;
  reason: string;
  cached: boolean;
  upstream: string;
  elapsed: number;
  listId?: number;
}

const iso = (ts: number) => {
  const s = new Date(ts).toISOString();
  return `${s.slice(0, 23)}${String(Math.floor(Math.random() * 1e6)).padStart(6, '0')}Z`;
};

const FILTERS = [
  { id: 1, name: 'AdGuard DNS filter', url: 'https://adguardteam.github.io/HostlistsRegistry/assets/filter_1.txt', rules_count: 61234 },
  { id: 2, name: 'OISD Big', url: 'https://big.oisd.nl', rules_count: 251190 },
  { id: 3, name: 'HaGeZi Pro', url: 'https://raw.githubusercontent.com/hagezi/dns-blocklists/main/adblock/pro.txt', rules_count: 189022 },
];

interface MockFilter {
  id: number;
  name: string;
  url: string;
  enabled: boolean;
  rules_count: number;
  last_updated?: string;
}

/** Small fake service catalogue for `blocked_services/all` (generic placeholder icon). */
const SERVICE_ICON = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7"/></svg>').toString('base64');
const SERVICES: Array<[id: string, name: string, group: string]> = [
  ['discord', 'Discord', 'messenger'],
  ['telegram', 'Telegram', 'messenger'],
  ['whatsapp', 'WhatsApp', 'messenger'],
  ['facebook', 'Facebook', 'social_network'],
  ['instagram', 'Instagram', 'social_network'],
  ['reddit', 'Reddit', 'social_network'],
  ['tiktok', 'TikTok', 'social_network'],
  ['netflix', 'Netflix', 'streaming'],
  ['twitch', 'Twitch', 'streaming'],
  ['youtube', 'YouTube', 'streaming'],
  ['epic_games', 'Epic Games', 'gaming'],
  ['roblox', 'Roblox', 'gaming'],
  ['steam', 'Steam', 'gaming'],
  ['amazon', 'Amazon', 'shopping'],
  ['ebay', 'eBay', 'shopping'],
];
const SERVICE_GROUPS = [...new Set(SERVICES.map(([, , g]) => g))].sort();

/** DNS settings as GET /control/dns_info reports them; changed by POST /control/dns_config. */
function initialDnsConfig() {
  return {
    upstream_dns: [...UPSTREAMS],
    upstream_mode: 'load_balance',
    upstream_timeout: 10,
    bootstrap_dns: ['192.0.2.10', '192.0.2.11'],
    fallback_dns: [] as string[],
    local_ptr_upstreams: ['192.0.2.1'],
    use_private_ptr_resolvers: true,
    resolve_clients: true,
    cache_size: 4194304,
    cache_ttl_min: 0,
    cache_ttl_max: 0,
    cache_optimistic: true,
    ratelimit: 20,
    ratelimit_subnet_len_ipv4: 24,
    ratelimit_subnet_len_ipv6: 56,
    ratelimit_whitelist: [] as string[],
    blocking_mode: 'default',
    blocking_ipv4: '',
    blocking_ipv6: '',
    blocked_response_ttl: 10,
    edns_cs_enabled: false,
    edns_cs_use_custom: false,
    edns_cs_custom_ip: '',
    dnssec_enabled: true,
    disable_ipv6: false,
  };
}

/** Like AdGuard's test_upstream_dns: every upstream maps to "OK" or an error. Upstreams containing "fail" fail. */
function testUpstreams(body: Record<string, unknown>) {
  const result: Record<string, string> = {};
  for (const key of ['upstream_dns', 'fallback_dns', 'private_upstream']) {
    for (const line of Array.isArray(body[key]) ? (body[key] as string[]) : []) {
      const upstream = line.trim();
      if (!upstream || upstream.startsWith('#')) continue;
      result[upstream] = upstream.includes('fail') ? `couldn't communicate with upstream: dial ${upstream}: i/o timeout` : 'OK';
    }
  }
  return result;
}

class MockAdGuard {
  entries: Entry[] = [];
  protectionEnabled = true;
  pausedUntil = 0;
  userRules = ['||tracker.example^', '@@||s.youtube.com^$important', '! Eigene Regeln'];
  blockedServices: { ids: string[]; schedule: Record<string, unknown> } = {
    ids: ['tiktok'],
    schedule: { time_zone: 'Local', sat: { start: 9 * HOUR, end: 12 * HOUR } },
  };
  access = { allowed_clients: [] as string[], disallowed_clients: [] as string[], blocked_hosts: ['version.bind', 'id.server', 'hostname.bind'] };
  rewrites: Array<{ domain: string; answer: string }> = [
    { domain: 'server.home.arpa', answer: '192.168.1.10' },
    { domain: 'nas.home.arpa', answer: '192.168.1.60' },
  ];
  // General settings (in-memory, editable via the settings endpoints).
  general = {
    safebrowsing: true,
    parental: false,
    safesearch: { enabled: false, bing: true, duckduckgo: true, ecosia: true, google: true, pixabay: true, yandex: true, youtube: true },
    filtering: { enabled: true, interval: 24 },
    querylog: { enabled: true, interval: 7 * 24 * HOUR, anonymize_client_ip: false, ignored: [] as string[] },
    stats: { enabled: true, interval: 24 * HOUR, ignored: [] as string[] },
  };
  dnsConfig = initialDnsConfig();
  started = Date.now() - rand(2, 9) * 24 * HOUR;
  filters: MockFilter[] = FILTERS.map((f) => ({ ...f, enabled: true, last_updated: new Date(Date.now() - rand(1, 5) * HOUR).toISOString() }));
  whitelistFilters: MockFilter[] = [];
  nextFilterId = 100;
  /** Persistent clients (AdGuard v0.107 shape), editable via clients/add|update|delete. */
  clients: MockClient[] = [
    mockClient({ name: 'Kids-iPad', ids: ['192.168.1.22'], tags: ['user_child'], use_global_settings: false, parental_enabled: true, safebrowsing_enabled: true }),
    mockClient({ name: 'Living-Room-TV', ids: ['192.168.1.23', '192.168.1.31'], tags: ['device_tv'] }),
  ];

  readonly share: number;
  version: string;
  /** Like AdGuard's Docker image: the built-in update check is off and the server cannot update itself. */
  readonly dockerLike: boolean;

  /** Reports another version after a few seconds, like a finished update and restart. */
  scheduleVersion(version: string, delayMs = 6000) {
    setTimeout(() => {
      this.version = version;
      this.started = Date.now();
    }, delayMs);
  }

  constructor(share: number, version: string, dockerLike = false) {
    this.share = share;
    this.version = version;
    this.dockerLike = dockerLike;
    const now = Date.now();
    for (let t = now - 24 * HOUR; t < now; t += 1000) this.generate(t, 1);
    setInterval(() => this.generate(Date.now(), 1), 1000);
  }

  /** Queries per second follow a day/night curve. */
  generate(ts: number, seconds: number) {
    const hour = new Date(ts).getHours();
    const rate = this.share * (0.15 + 0.85 * Math.max(0, Math.sin(((hour - 5) / 24) * Math.PI * 2 - Math.PI / 4) + 0.6));
    const n = Math.floor(rate * seconds + Math.random());
    const batch: Entry[] = [];
    for (let i = 0; i < n; i++) {
      const t = ts + Math.random() * 1000 * seconds;
      const paused = !this.protectionEnabled || this.pausedUntil > t;
      const isBlocked = !paused && Math.random() < 0.17;
      const cached = !isBlocked && Math.random() < 0.55;
      const special = Math.random();
      const reason = isBlocked
        ? special < 0.03 ? 'FilteredSafeBrowsing' : special < 0.06 ? 'FilteredBlockedService' : 'FilteredBlackList'
        : special < 0.02 ? 'NotFilteredAllowList' : special < 0.03 ? 'Rewrite' : 'NotFilteredNotFound';
      batch.push({
        ts: t,
        time: iso(t),
        client: CLIENTS[Math.floor(Math.random() ** 1.6 * CLIENTS.length)][0],
        domain: isBlocked ? pick(BLOCKED) : pick(DOMAINS),
        qtype: pick(QTYPES),
        reason,
        cached,
        upstream: isBlocked || cached ? '' : UPSTREAMS[Math.floor(Math.random() ** 2 * UPSTREAMS.length)],
        elapsed: isBlocked || cached ? rand(0.05, 0.4) : rand(8, 45),
        listId: reason === 'FilteredBlackList' ? 1 + Math.floor(Math.random() * 3) : reason === 'NotFilteredAllowList' ? 0 : undefined,
      });
    }
    // Batches arrive in time order, so sorting the batch keeps the whole list sorted.
    this.entries.push(...batch.sort((a, b) => a.ts - b.ts));
    const cutoff = Date.now() - 24 * HOUR;
    if (this.entries.length && this.entries[0].ts < cutoff) this.entries = this.entries.filter((e) => e.ts >= cutoff);
  }

  stats() {
    const now = Date.now();
    const hourNow = Math.floor(now / HOUR) * HOUR;
    const buckets = Array.from({ length: 24 }, () => ({ q: 0, b: 0, sb: 0 }));
    const top = (f: (e: Entry) => string | undefined) => {
      const m = new Map<string, number>();
      for (const e of this.entries) {
        const k = f(e);
        if (k) m.set(k, (m.get(k) ?? 0) + 1);
      }
      return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, 100).map(([k, v]) => ({ [k]: v }));
    };
    let blocked = 0;
    let sb = 0;
    let elapsed = 0;
    for (const e of this.entries) {
      const i = 23 - Math.floor((hourNow - Math.floor(e.ts / HOUR) * HOUR) / HOUR);
      if (i < 0 || i > 23) continue;
      buckets[i].q++;
      elapsed += e.elapsed;
      if (e.reason === 'FilteredBlackList' || e.reason === 'FilteredBlockedService') {
        buckets[i].b++;
        blocked++;
      }
      if (e.reason === 'FilteredSafeBrowsing') {
        buckets[i].sb++;
        sb++;
      }
    }
    const upstreamCounts = top((e) => e.upstream || undefined);
    return {
      time_units: 'hours',
      num_dns_queries: this.entries.length,
      num_blocked_filtering: blocked,
      num_replaced_safebrowsing: sb,
      num_replaced_safesearch: 0,
      num_replaced_parental: 0,
      avg_processing_time: elapsed / Math.max(1, this.entries.length) / 1000,
      top_queried_domains: top((e) => e.domain),
      top_clients: top((e) => e.client),
      top_blocked_domains: top((e) => (e.reason.startsWith('Filtered') ? e.domain : undefined)),
      top_upstreams_responses: upstreamCounts,
      top_upstreams_avg_time: upstreamCounts.map((o) => {
        const k = Object.keys(o)[0];
        const xs = this.entries.filter((e) => e.upstream === k);
        return { [k]: xs.reduce((a, e) => a + e.elapsed, 0) / xs.length / 1000 };
      }),
      dns_queries: buckets.map((b) => b.q),
      blocked_filtering: buckets.map((b) => b.b),
      replaced_safebrowsing: buckets.map((b) => b.sb),
      replaced_parental: buckets.map(() => 0),
    };
  }

  querylog(q: URLSearchParams) {
    const limit = Number(q.get('limit') ?? 100);
    const older = q.get('older_than');
    const olderTs = older ? Date.parse(older) : Infinity;
    const search = q.get('search');
    const status = q.get('response_status');
    const out: Entry[] = [];
    for (let i = this.entries.length - 1; i >= 0 && out.length < limit; i--) {
      const e = this.entries[i];
      if (e.ts >= olderTs) continue;
      if (search && !e.domain.includes(search) && !e.client.includes(search)) continue;
      if (status === 'blocked' && !e.reason.startsWith('Filtered')) continue;
      if (status === 'processed' && e.reason.startsWith('Filtered')) continue;
      if (status === 'whitelisted' && e.reason !== 'NotFilteredAllowList') continue;
      if (status === 'rewritten' && e.reason !== 'Rewrite') continue;
      if (status === 'blocked_safebrowsing' && e.reason !== 'FilteredSafeBrowsing') continue;
      out.push(e);
    }
    const names = new Map<string, string>(CLIENTS.map(([ip, n]) => [ip, n]));
    return {
      oldest: out.at(-1)?.time ?? '',
      data: out.map((e) => ({
        time: e.time,
        client: e.client,
        client_info: { name: names.get(e.client) ?? '', whois: {}, disallowed: false },
        client_proto: Math.random() < 0.1 ? 'doh' : '',
        question: { class: 'IN', name: e.domain, type: e.qtype },
        reason: e.reason,
        status: e.reason === 'FilteredBlackList' && e.qtype === 'HTTPS' ? 'NXDOMAIN' : 'NOERROR',
        cached: e.cached,
        upstream: e.upstream,
        elapsedMs: e.elapsed.toFixed(3),
        answer_dnssec: e.domain.endsWith('.de'),
        answer: e.reason.startsWith('Filtered') ? [{ type: e.qtype, value: '0.0.0.0', ttl: 10 }] : [{ type: e.qtype, value: '93.184.215.14', ttl: 300 }],
        rules: e.listId !== undefined ? [{ filter_list_id: e.listId, text: e.listId === 0 ? '@@||s.youtube.com^$important' : `||${e.domain}^` }] : [],
        service_name: e.reason === 'FilteredBlockedService' ? 'tiktok' : undefined,
      })),
    };
  }

  handle(req: IncomingMessage, url: URL, body: Record<string, unknown>) {
    const now = Date.now();
    if (this.pausedUntil && this.pausedUntil < now) {
      this.pausedUntil = 0;
      this.protectionEnabled = true;
    }
    const lists = (whitelist: unknown) => (whitelist === true ? this.whitelistFilters : this.filters);
    switch (`${req.method} ${url.pathname}`) {
      case 'GET /control/status':
        return {
          dns_addresses: ['192.168.1.x'],
          dns_port: 53,
          http_port: 80,
          protection_enabled: this.protectionEnabled,
          protection_disabled_duration: this.pausedUntil ? this.pausedUntil - now : 0,
          running: true,
          version: this.version,
          language: 'de',
          start_time: this.started,
        };
      case 'GET /control/stats':
        return this.stats();
      case 'GET /control/querylog':
        return this.querylog(url.searchParams);
      case 'GET /control/filtering/status':
        return {
          ...this.general.filtering,
          filters: this.filters,
          whitelist_filters: this.whitelistFilters,
          user_rules: this.userRules,
        };
      case 'GET /control/clients':
        return {
          clients: this.clients,
          auto_clients: CLIENTS.map(([ip, name]) => ({ ip, name, source: 'rDNS', whois_info: {} })),
          supported_tags: SUPPORTED_TAGS,
        };
      case 'POST /control/clients/add': {
        const data = body as MockClient;
        if (this.clients.some((c) => c.name === data.name)) return new MockError(`client with name "${data.name}" already exists`);
        this.clients.push(mockClient(data));
        return 'OK';
      }
      case 'POST /control/clients/update': {
        const idx = this.clients.findIndex((c) => c.name === body.name);
        if (idx < 0) return new MockError('client not found');
        const data = body.data as MockClient;
        if (data.name !== body.name && this.clients.some((c) => c.name === data.name)) {
          return new MockError(`client with name "${data.name}" already exists`);
        }
        this.clients[idx] = mockClient(data);
        return 'OK';
      }
      case 'POST /control/clients/delete': {
        const idx = this.clients.findIndex((c) => c.name === body.name);
        if (idx < 0) return new MockError('client not found');
        this.clients.splice(idx, 1);
        return 'OK';
      }
      case 'GET /control/dns_info':
        return { ...structuredClone(this.dnsConfig), protection_enabled: this.protectionEnabled, cache_enabled: this.dnsConfig.cache_size > 0 };
      case 'POST /control/dns_config':
        // Partial update like AdGuard: only the given fields change.
        Object.assign(this.dnsConfig, structuredClone(body));
        return 'OK';
      case 'POST /control/test_upstream_dns':
        return testUpstreams(body);
      case 'POST /control/version.json':
        if (this.dockerLike) return { disabled: true };
        return { disabled: false, new_version: this.version === LATEST_RELEASE ? '' : LATEST_RELEASE, can_autoupdate: true };
      case 'POST /control/update':
        // Native install: downloads the new binary and restarts; the new version shows up a few seconds later.
        this.scheduleVersion(LATEST_RELEASE);
        return 'OK';
      case 'GET /control/safebrowsing/status':
        return { enabled: this.general.safebrowsing };
      case 'GET /control/parental/status':
        return { enabled: this.general.parental };
      case 'GET /control/safesearch/status':
        return this.general.safesearch;
      case 'GET /control/querylog/config':
        return this.general.querylog;
      case 'GET /control/stats/config':
        return this.general.stats;
      case 'POST /control/safebrowsing/enable':
      case 'POST /control/safebrowsing/disable':
        this.general.safebrowsing = url.pathname.endsWith('/enable');
        return 'OK';
      case 'POST /control/parental/enable':
      case 'POST /control/parental/disable':
        this.general.parental = url.pathname.endsWith('/enable');
        return 'OK';
      case 'PUT /control/safesearch/settings':
        this.general.safesearch = { ...this.general.safesearch, ...body };
        return 'OK';
      case 'POST /control/filtering/config':
        this.general.filtering = { enabled: !!body.enabled, interval: Number(body.interval) };
        return 'OK';
      case 'PUT /control/querylog/config/update':
        this.general.querylog = { ...this.general.querylog, ...body };
        return 'OK';
      case 'PUT /control/stats/config/update':
        this.general.stats = { ...this.general.stats, ...body };
        return 'OK';
      case 'GET /control/rewrite/list':
        return this.rewrites.map((r) => ({ ...r, enabled: true }));
      case 'POST /control/rewrite/add': {
        const entry = { domain: String(body.domain ?? ''), answer: String(body.answer ?? '') };
        if (this.rewrites.some((r) => r.domain === entry.domain && r.answer === entry.answer)) return undefined;
        this.rewrites.push(entry);
        return 'OK';
      }
      case 'POST /control/rewrite/delete': {
        const before = this.rewrites.length;
        this.rewrites = this.rewrites.filter((r) => !(r.domain === body.domain && r.answer === body.answer));
        return this.rewrites.length < before ? 'OK' : undefined;
      }
      case 'PUT /control/rewrite/update': {
        const target = (body.target ?? {}) as Record<string, unknown>;
        const update = (body.update ?? {}) as Record<string, unknown>;
        const i = this.rewrites.findIndex((r) => r.domain === target.domain && r.answer === target.answer);
        if (i < 0) return undefined;
        this.rewrites[i] = { domain: String(update.domain ?? ''), answer: String(update.answer ?? '') };
        return 'OK';
      }
      case 'GET /control/blocked_services/all':
        return {
          blocked_services: SERVICES.map(([id, name, group_id]) => ({ id, name, group_id, icon_svg: SERVICE_ICON, rules: [`||${id}.example^`] })),
          groups: SERVICE_GROUPS.map((id) => ({ id })),
        };
      case 'GET /control/blocked_services/get':
        return this.blockedServices;
      case 'PUT /control/blocked_services/update':
        this.blockedServices = {
          ids: (body.ids as string[]) ?? [],
          schedule: (body.schedule as Record<string, unknown>) ?? { time_zone: 'Local' },
        };
        return 'OK';
      case 'GET /control/access/list':
        return this.access;
      case 'POST /control/access/set':
        this.access = {
          allowed_clients: (body.allowed_clients as string[]) ?? [],
          disallowed_clients: (body.disallowed_clients as string[]) ?? [],
          blocked_hosts: (body.blocked_hosts as string[]) ?? [],
        };
        return 'OK';
      case 'GET /control/filtering/check_host': {
        const name = url.searchParams.get('name') ?? '';
        const hit = BLOCKED.find(([d]) => name.endsWith(d));
        return hit ? { reason: 'FilteredBlackList', rules: [{ filter_list_id: 1, text: `||${hit[0]}^` }] } : { reason: 'NotFilteredNotFound', rules: [] };
      }
      case 'POST /control/protection':
        this.protectionEnabled = !!body.enabled;
        this.pausedUntil = !body.enabled && body.duration ? now + Number(body.duration) : 0;
        return 'OK';
      case 'POST /control/cache_clear':
        return 'OK';
      case 'POST /control/filtering/refresh':
        for (const f of lists(body.whitelist)) if (f.enabled) f.last_updated = new Date(now).toISOString();
        return { updated: lists(body.whitelist).filter((f) => f.enabled).length };
      case 'POST /control/filtering/add_url': {
        const list = lists(body.whitelist);
        if (list.some((f) => f.url === body.url)) return new MockError('filter URL already added');
        list.push({ id: this.nextFilterId++, name: String(body.name), url: String(body.url), enabled: true, rules_count: Math.floor(rand(100, 50000)), last_updated: new Date(now).toISOString() });
        return 'OK';
      }
      case 'POST /control/filtering/remove_url': {
        const list = lists(body.whitelist);
        const idx = list.findIndex((f) => f.url === body.url);
        if (idx < 0) return new MockError('filter URL not found');
        list.splice(idx, 1);
        return 'OK';
      }
      case 'POST /control/filtering/set_url': {
        const f = lists(body.whitelist).find((x) => x.url === body.url);
        if (!f) return new MockError('filter URL not found');
        const data = body.data as { name: string; url: string; enabled: boolean };
        Object.assign(f, { name: data.name, url: data.url, enabled: data.enabled });
        return 'OK';
      }
      case 'POST /control/filtering/set_rules':
        this.userRules = (body.rules as string[]) ?? [];
        return 'OK';
      default:
        return undefined;
    }
  }
}

const SUPPORTED_TAGS = [
  'device_audio', 'device_camera', 'device_gameconsole', 'device_laptop', 'device_nas', 'device_other', 'device_pc',
  'device_phone', 'device_printer', 'device_securityalarm', 'device_tablet', 'device_tv', 'os_android', 'os_ios',
  'os_linux', 'os_macos', 'os_other', 'os_windows', 'user_admin', 'user_child', 'user_regular',
];

type MockClient = Record<string, unknown> & { name: string; ids: string[] };

/** A persistent client with AdGuard's defaults for every field that is not given. */
function mockClient(data: MockClient): MockClient {
  return {
    tags: [],
    use_global_settings: true,
    filtering_enabled: true,
    parental_enabled: false,
    safebrowsing_enabled: false,
    safe_search: { enabled: false, bing: true, duckduckgo: true, ecosia: true, google: true, pixabay: true, yandex: true, youtube: true },
    use_global_blocked_services: true,
    blocked_services: [],
    blocked_services_schedule: { time_zone: 'Local' },
    upstreams: [],
    upstreams_cache_enabled: false,
    upstreams_cache_size: 0,
    ignore_querylog: false,
    ignore_statistics: false,
    ...data,
  };
}

/** A 400 answer with a plain-text message, like AdGuard's validation errors. */
class MockError {
  readonly message: string;
  constructor(message: string) {
    this.message = message;
  }
}

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => (data += c));
    req.on('end', () => resolve(data ? JSON.parse(data) : {}));
  });
}

function send(res: ServerResponse, value: unknown) {
  if (value === undefined) {
    res.writeHead(404).end('not found');
  } else if (value instanceof MockError) {
    res.writeHead(400, { 'Content-Type': 'text/plain' }).end(value.message);
  } else if (typeof value === 'string') {
    res.writeHead(200, { 'Content-Type': 'text/plain' }).end(value);
  } else {
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
  }
}

function serve(mock: MockAdGuard, port: number) {
  createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://localhost:${port}`);
    const body = await readBody(req);
    // Some latency like a real Pi.
    setTimeout(() => send(res, mock.handle(req, url, body)), rand(5, 40));
  }).listen(port);
}

/** Answers every A query with 93.184.215.14 after a few ms. */
function serveDns(port: number, delay: [number, number]) {
  const sock = createSocket('udp4');
  sock.on('message', (msg, rinfo) => {
    let off = 12;
    while (msg[off] !== 0) off += msg[off] + 1;
    const question = msg.subarray(12, off + 5);
    const header = Buffer.from([msg[0], msg[1], 0x81, 0x80, 0, 1, 0, 1, 0, 0, 0, 0]);
    const answer = Buffer.from([0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 1, 0x2c, 0, 4, 93, 184, 215, 14]);
    setTimeout(() => sock.send(Buffer.concat([header, question, answer]), rinfo.port, rinfo.address), rand(...delay));
  });
  sock.bind(port, '127.0.0.1');
}

const dns1 = new MockAdGuard(0.9, 'v0.107.65');
const dns2 = new MockAdGuard(0.5, 'v0.107.65', true);
serve(dns1, 3101);
serve(dns2, 3102);
serveDns(5301, [6, 18]);
serveDns(5302, [2, 6]);

// Release channel (UPDATE_CHECK_URL) and the update webhook of the Docker-like server (DNS2_UPDATE_URL).
createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  await readBody(req);
  if (req.method === 'GET' && url.pathname === '/release/version.json') {
    return send(res, { version: LATEST_RELEASE, announcement: `AdGuard Home ${LATEST_RELEASE} is out`, announcement_url: 'https://example.com/release' });
  }
  if (req.method === 'POST' && url.pathname === '/v1/update') {
    // Like Watchtower: answers after the update finished.
    setTimeout(() => {
      dns2.version = LATEST_RELEASE;
      dns2.started = Date.now();
      send(res, { updated: 1 });
    }, 6000);
    return;
  }
  send(res, undefined);
}).listen(3190);

let syncCount = 0;
let syncRunning = false;
const runSync = () => {
  syncRunning = true;
  setTimeout(() => {
    dns2.userRules = [...dns1.userRules];
    dns2.filters = structuredClone(dns1.filters);
    dns2.whitelistFilters = structuredClone(dns1.whitelistFilters);
    dns2.blockedServices = structuredClone(dns1.blockedServices);
    dns2.access = structuredClone(dns1.access);
    dns2.rewrites = dns1.rewrites.map((r) => ({ ...r }));
    dns2.general = structuredClone(dns1.general);
    dns2.dnsConfig = structuredClone(dns1.dnsConfig);
    syncCount++;
    syncRunning = false;
  }, 1500);
};
setInterval(runSync, 5 * 60_000);
createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  await readBody(req);
  if (req.method === 'POST' && url.pathname === '/api/v1/sync') {
    runSync();
    return send(res, 'OK');
  }
  if (url.pathname === '/api/v1/status') {
    return send(res, {
      syncRunning,
      origin: { host: '127.0.0.1:3101', url: 'http://127.0.0.1:3101', status: 'success', protection_enabled: dns1.protectionEnabled },
      replicas: [{ host: '127.0.0.1:3102', url: 'http://127.0.0.1:3102', status: 'success', protection_enabled: dns2.protectionEnabled }],
    });
  }
  if (url.pathname === '/metrics') {
    return send(res, `# TYPE adguard_home_sync_sync_count_total counter\nadguard_home_sync_sync_count_total{result="success"} ${syncCount}\n`);
  }
  send(res, undefined);
}).listen(3180);

console.log('Mock AdGuard Home: DNS1 http://127.0.0.1:3101 (dns :5301), DNS2 http://127.0.0.1:3102 (dns :5302), Sync http://127.0.0.1:3180, release channel/webhook http://127.0.0.1:3190');
