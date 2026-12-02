# Changelog

## 0.1.4

- Fix bogus downgrade update indicator (e.g. `v1.0.1 → v1.0.0`) after upgrading AdGuard Home: compare versions semantically instead of checking inequality, and immediately re-check `/control/version.json` when a server's running version changes

## 0.1.3

- Blocked services no longer stay stuck on "unknown" after an AdGuard Home 1.0.0 restart (the client no longer latches onto the removed `/blocked_services/list` fallback on a transient 404 and normalizes `ids: null`)
- Invalid numeric environment options (e.g. POLL_INTERVAL=abc) stop the start with a clear error instead of running with NaN

## 0.1.2

- Documentation, changelog and app description in English
- The average label in the upstream list follows the interface language ("avg" in English)

## 0.1.1

- English and German interface; the language follows the Home Assistant user's language (English by default)
- Neutral gray design in the style of Home Assistant instead of the blue glass look; allowed traffic is gray, only blocked traffic is coloured
- Protection menu and toasts have an opaque background and stay above the content
- Top-list bars no longer overflow their cards
- The chevron in the query log's status select has proper spacing

## 0.1.0

- First release: overview, statistics, query log, clients, servers & sync
- Own history (SQLite) for statistics beyond AdGuard Home's retention
- Actions: pause protection, clear cache, update filters, start sync, allow/block domains
