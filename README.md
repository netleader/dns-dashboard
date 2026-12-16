# DNS Dashboard

![Release](https://img.shields.io/github/v/release/netleader/dns-dashboard) ![Image](https://img.shields.io/badge/ghcr.io-netleader%2Fdns--dashboard-blue)

A dashboard that brings two (or more) AdGuard Home servers, plus AdGuard Home Sync, together in one place: status, statistics with its own long-term history, a merged query log, clients, a configuration comparison, and actions on all servers at once. The interface is available in English and German and follows the browser language (`?lang=de` or `?lang=en` overrides it).

It ships as a multi-arch (amd64, arm64) Docker image: `ghcr.io/netleader/dns-dashboard`.

## Pages

- **Overview** – key figures for the last 24 hours, traffic over time, top lists, server comparison, upstreams, alerts
- **Statistics** – 24 hours up to 1 year: queries and blocks, load split, response times, weekly rhythm (heatmap), filtering results, query types, response codes, protocols, hits per filter list, blocked services, upstreams, top lists with trend, plus CSV export
- **Query log** – all servers merged live, with search and filters; allow or block a domain right from an entry
- **Clients** – every known client with activity, block rate and the server it uses
- **Servers & sync** – configuration of all servers, filter lists (including outdated ones), sync status and a configuration comparison

The control in the top right pauses (30 seconds to 8 hours) or disables protection on **all servers** at once.

## Quick start

1. Copy `compose.yaml` to a directory on your Docker host and adjust the domain and the network (the example uses Traefik v3 on an external network `proxy`) and `TZ`.
2. Start it:

```bash
docker compose up -d
```

3. Open the dashboard in your browser (`https://dns-dashboard.example.com/`, or port 8099 of the container). The first-run setup asks how sign-in works, then takes you to **Configuration → Servers**, where you add your AdGuard Home servers and AdGuard Home Sync. **Whoever finishes the setup first owns the dashboard**, so complete it right after starting the container.

## Configuration

Everything is configured in the web UI on the **Configuration** page (tabs Servers, Sign-in and Advanced) and stored in `/data/config.db`. Changes apply immediately, without a restart. The only environment variable you may set is `TZ` (time zone of the container, see `compose.yaml`).

- **Servers:** URL, name, colour, login, DNS probe address and update method of each AdGuard Home server, plus the server that receives custom rules (the origin; `auto` takes it from AdGuard Home Sync).
- **AdGuard Home Sync:** URL and login of the sync API.
- **Sign-in:** see below.
- **Advanced:** poll intervals, history retention, the DNS probe, the release channel for servers without a working built-in update check, the Docker API and the log level.

### AdGuard Home Sync

The sync API listens on port 8080 by default. If `API_USERNAME`/`API_PASSWORD` are set there, enter them as the login of the sync. The time of the last sync is derived from the sync status and, if `API_METRICS_ENABLED` is on, from its Prometheus metrics.

Custom rules (**Allow** / **Block**) are written to the **origin** and a sync is triggered afterwards. Without sync, rules are written to every server.

## Security

The dashboard can pause protection and write allow and block rules on all your DNS servers, so do not expose it unprotected.

- **Reverse proxy with TLS** is the recommended setup (see `compose.yaml`). Credentials of your AdGuard servers never leave the backend.
- **Built-in sign-in:** configure it under **Configuration → Sign-in** (see below). A successful sign-in sets the `dns_dashboard_session` cookie (`HttpOnly`, `SameSite=Strict`, `Secure` over HTTPS) that lasts the configured number of days. The server stores only a hash of the session token in `/data`, so sessions survive restarts and updates; changing the username or password signs everyone out. The password is compared in constant time. All `/api/*` routes except `/api/auth/*` need a session; `/healthz` and the static frontend stay public. A valid `Authorization: Basic` header is still accepted on `/api/*` for scripts. If you already authenticate at the proxy (Traefik basicauth, forward auth), choose "reverse proxy authenticates"; the server then logs a warning at startup.
- **Single sign-on (OpenID Connect):** configure issuer, client ID, client secret and public URL under **Configuration → Sign-in**, and the sign-in page shows a "Sign in with `<name>`" button. It uses the authorization code flow with PKCE (S256), `state` and `nonce`; the ID token's signature (JWKS), `iss`, `aud`, `exp` and `nonce` are validated with [openid-client](https://github.com/panva/openid-client). A successful sign-in creates the same session cookie as the local sign-in, named after the token's `preferred_username` (or `sub`). Local sign-in and SSO can be active together; with only OIDC configured there is no password sign-in and Basic Auth is not accepted. The provider's discovery document is fetched on first use, so the dashboard starts even when the provider is down. Changing the OIDC issuer, client ID or client secret signs everyone out. Failed sign-ins return to the sign-in page with a message; details are only logged by the server.
- **Authentik setup** (other providers work the same way):
  1. *Applications → Providers → Create → OAuth2/OpenID Provider*, client type **Confidential**. Note the client ID and secret.
  2. Redirect URI: `https://<host>/api/auth/oidc/callback` with matching mode **Strict** (`<host>` is the host of the public URL).
  3. Enable the grant type `authorization_code` (the default for a confidential client).
  4. Signing key: an RS256 key, e.g. *authentik Self-signed Certificate*. Without a signing key Authentik signs with HS256, which the dashboard does not accept.
  5. Create an application for the provider. Its slug is part of the issuer: `https://<authentik>/application/o/<slug>/` (copy the *OpenID Configuration Issuer* from the provider page, including the trailing slash).
  6. Optional: bind groups or users to the application so only they can sign in, or enter allowed groups in the dashboard (add the scope that provides the `groups` claim if your provider does not include it in `profile`).
- **Brute-force throttle:** after 5 failed credential checks (sign-in or Basic header) from one client address within 15 minutes, further attempts from that address get `429` with a `Retry-After` header until the window has passed; a successful sign-in resets the counter. Behind a reverse proxy the client address is the proxy, so the limit then applies to all users together.
- **Cross-site protection:** state-changing requests with `Sec-Fetch-Site: cross-site` or `same-site` are rejected with 403.
- **`GET /healthz`** returns `{"status":"ok","version":"…"}` without authentication. It only reports that the process is alive, independent of AdGuard Home. The image uses it for its `HEALTHCHECK`.

### Sign-in in the web UI and first-run setup

Sign-in is configured under **Configuration → Sign-in**; changes apply immediately, without a restart.

- **First run:** a dashboard with an empty `/data` shows a setup page instead of the dashboard. The first visitor chooses a local account (username and a password of at least 12 characters) or "reverse proxy authenticates", and lands on Configuration → Servers. **Whoever finishes the setup first owns the dashboard**, so complete it right after starting the container. Until then every API route except `/healthz` answers `503 {"setupRequired":true}`.
- **Modes:** local account, local account + OIDC, OIDC only, or reverse proxy authenticates (no sign-in in the dashboard; the tab shows a warning). Switching to "reverse proxy" or "OIDC only" asks for an inline confirmation because it can lock you out.
- **Local account:** the password is stored only as a scrypt hash in `config.db`. Changing the username or password needs the current password and signs out all other sessions. Basic Auth for API clients keeps working against this account.
- **OIDC:** issuer (https), client ID, client secret (write-only, never shown again), public URL, button label, scopes (must contain `openid`) and allowed groups. The tab shows the redirect URI `<public URL>/api/auth/oidc/callback` with a copy button. A list of allowed groups without a real entry is rejected instead of allowing everyone.
- **Session lifetime:** 1 to 365 days (default 30) for new sign-ins.
- **Recovery:** if you are locked out, run `docker exec -it dns-dashboard node server/src/cli.ts reset-password`. It sets a new random password for the local account (creating the account `admin` if there is none, and switching mode "reverse proxy" to "local account") and prints it once. Then restart the container (`docker restart dns-dashboard`): the running dashboard only reads the new password on start, and saving settings in the UI before the restart would overwrite it.
- The `code` and `state` values of the OIDC callback are removed from the request log.

## Notes

- **DNS probe:** the dashboard regularly resolves the probe domain directly on port 53 (Configuration → Advanced). These queries appear in the query log. To hide them, add a client for the Docker host's IP in AdGuard Home and enable "Ignore in query log" and "Ignore in statistics".
- **History and data:** AdGuard Home only provides hourly values for the last 24 hours. The dashboard stores them itself in `/data/history.db`, so longer ranges fill up over time. Individual queries are kept in `/data/raw.db` (7 days by default) and can be left out of backups. Mount `/data` as a volume (the compose file uses a named volume) and back up `history.db`.

## Updating AdGuard Home from the dashboard

The "Servers & sync" page offers the update once for all servers and rolls it out for you. Updating restarts DNS on a server, so the servers are updated one after the other and each one is verified before the next one is touched. A server that is waiting for its Docker image is re-checked every 30 minutes and on "Check for updates".

- **When it is offered:** when at least one server can install a newer version and no server has to wait. A server is *ready* when the update can be installed now, *waiting* when a newer version exists but the Docker image is not published yet ("waiting for the Docker image"; the page then only says so and offers nothing), and *not included* when no update method is configured (the page shows the hint for it and updates the others). For the `docker` method the dashboard asks the registry through the Docker Engine API (`GET /distribution/<image>/json`, nothing is pulled) whether the image has a newer build than the one the container runs, every 6 hours and on "Check for updates". If that lookup fails, the server counts as ready and the run stops safely at "Image is already up to date".
- **Order:** servers that are not the origin first, the origin last, so a bad release is caught on a replica while the origin still answers DNS. Before the start every server must be online and its last DNS probe must have succeeded; otherwise the dashboard refuses to start.
- **After each server** the dashboard checks that the API answers with `running: true`, that the version changed, that protection is still enabled if it was enabled before the update and that the server answers a DNS query on port 53. The server passes after 3 successful checks in a row, 5 seconds apart. If that has not happened 3 minutes after the update was reported done, the step fails.
- **On a failure** the run stops: the remaining servers are marked skipped and are not touched, and the page shows what failed. There is no automatic downgrade. A finished run stays visible until the next one starts. The run lives in the dashboard's memory and does not survive a restart of the dashboard.

The method is chosen per server under **Configuration → Servers**: a container name selects `docker`, otherwise a webhook URL selects `webhook`, otherwise `adguard` is used when AdGuard Home supports it. A server uses only one of container name and webhook URL.

The official AdGuard Home image disables the built-in update check, so for such servers the dashboard reads the latest version from the release channel (Configuration → Advanced, every 6 hours and on "Check for updates").

### Native install (`adguard`)

When AdGuard Home reports `can_autoupdate: true`, the dashboard calls its own `POST /control/update`. Nothing to configure.

### Docker on the same host as the dashboard (`docker`)

The simple setup: the dashboard talks to the Docker Engine API and recreates the AdGuard Home container itself, with nothing else to deploy.

1. Mount the Docker socket into the dashboard.
2. The image runs as user `node`, so add the socket's group id with `group_add`. Find it with `stat -c '%g' /var/run/docker.sock`.
3. Enter the name of the AdGuard Home container as the update container of the server under **Configuration → Servers**.

```yaml
services:
  dns-dashboard:
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
    group_add:
      - "998"   # output of: stat -c '%g' /var/run/docker.sock
```

An update pulls the image the container was created from, and if there is a newer image, stops the container, recreates it from the new image and starts it, like `docker compose pull && docker compose up -d` would. The container keeps its existing settings (ports, volumes, networks, environment, labels); the old container is removed when the new one runs, and restored if the new one fails to start. Notes:

- The AdGuard container must use a moving tag such as `latest`. A pinned version (`adguard/adguardhome:v0.107.59`) yields "Image is already up to date"; an image pinned by digest cannot be updated.
- Private registries are not supported. The dashboard never updates itself.
- The Docker API is selected under Configuration → Advanced: `unix:///var/run/docker.sock` (default) or `tcp://host:port` (plain HTTP).
- On startup the log says whether the Docker API is reachable.
- After an update through the dashboard, the next `docker compose up -d` may recreate the container once more (Compose compares its own image label); this is harmless and keeps the volumes.

**Security:** access to the Docker socket is root-equivalent on that host. Anyone who controls the dashboard can start containers with full access to the host. Use sign-in and keep the dashboard off the public internet. The hardened alternative is a socket proxy such as [docker-socket-proxy](https://github.com/Tecnativa/docker-socket-proxy) that only exposes what is needed. The proxy must allow reading and creating, stopping, starting, renaming and removing containers, pulling and inspecting images, connecting networks, and the `distribution` endpoint, which the image check uses to ask the registry for the newest image digest. With `tecnativa/docker-socket-proxy` that is, for example, `CONTAINERS=1`, `IMAGES=1`, `NETWORKS=1`, `DISTRIBUTION=1`, `POST=1` and `DELETE=1`; check that proxy's documentation for what your version needs. Then do not mount the socket into the dashboard and set the Docker API to `tcp://socket-proxy:2375` under Configuration → Advanced.

### Docker on another host (`webhook`)

If the AdGuard container runs on another Docker host, the dashboard cannot reach its Docker API. Enter the webhook URL (and optionally a token) of the server under Configuration → Servers. The URL must not contain embedded credentials (`user:pass@`); the token has its own field. The dashboard sends `POST <url>` with an empty body and `Authorization: Bearer <token>`. Any endpoint answering 2xx works. The documented setup is [Watchtower](https://github.com/nicholas-fedor/watchtower) in HTTP API mode, scoped to the AdGuard container by a label. The request may take up to 10 minutes, the update counts as failed after that.

Watchtower example (`containrrr/watchtower` was archived in December 2025; `nickfedor/watchtower` is the maintained fork). Watchtower must run on the Docker host of the AdGuard container and be reachable from the dashboard:

```yaml
services:
  adguardhome:
    image: adguard/adguardhome:latest
    labels:
      - com.centurylinklabs.watchtower.enable=true   # only this container is updated
  watchtower:
    image: nickfedor/watchtower
    restart: unless-stopped
    environment:
      WATCHTOWER_HTTP_API_UPDATE: "true"
      WATCHTOWER_HTTP_API_TOKEN: /run/secrets/watchtower_token   # Watchtower reads the token from this file
      WATCHTOWER_LABEL_ENABLE: "true"
    secrets:
      - watchtower_token
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock

secrets:
  watchtower_token:
    file: ./secrets/watchtower_token
```

Then enter `http://watchtower:8080/v1/update` as the webhook URL and the same token as Watchtower's on the server under Configuration → Servers. The dashboard itself never gets access to the Docker socket.

## Updating

```bash
docker compose pull && docker compose up -d
```

Tags: `latest` (newest release), `X.Y` (newest patch of a minor version), `X.Y.Z` (exact release), `edge` (current `main`), `sha-<short>`.

## Releases

Every merge to `main` is released automatically by CI; there are no manual tags. CI looks at all commits since the last `v*` tag, picks the highest bump, creates the GitHub release `vX.Y.Z` (with generated notes) and pushes the image. Pull requests are squash-merged, so the PR title is the commit subject and must follow [Conventional Commits](https://www.conventionalcommits.org/).

| PR title / commit | Release |
|---|---|
| `feat!: …`, `fix(api)!: …`, or a body line `BREAKING CHANGE: …` | major |
| `feat: …` | minor |
| `fix: …`, `perf: …`, `revert: …`, `deps: …` | patch |
| `chore: …`, `docs: …`, `ci: …`, `test: …`, `refactor: …`, `build: …`, `style: …` | no release |
| any other title | patch |

The highest bump since the last tag wins; merge commits are ignored. Dependabot titles are prefixed (`fix(deps)`, `chore(deps-dev)`, `ci(deps)`), so runtime dependency updates release a patch and the rest do not.

Rerunning a failed `main` run reuses the release already created for that commit instead of creating another one.

Image tags: `X.Y.Z`, `X.Y` and `latest` for each release, `edge` for the current `main`, `sha-<short>` for every build.

## Upgrading to 2.0

Version 2.0 removes the configuration through environment variables; everything is set in the web UI now. Old variables are not imported: the dashboard ignores them and logs one warning naming those that are still set.

1. Update the image and remove the old variables from your `compose.yaml` (keep `TZ`, the `/data` volume and, if used, the Docker socket mount with `group_add`).
2. Open the dashboard: it shows the setup page, because the new configuration store in `/data` is empty. Run the setup again and re-enter your servers, Sync, sign-in and advanced options.
3. The history in `/data` is kept. Re-enter the servers in the same order as before (the first one becomes `dns1`, the second `dns2`, and so on) to keep their history.

## Migrating from releases before 1.0.0

Earlier releases (0.x) were a Home Assistant app configured through its options. Copy `history.db` into the new `/data` volume to keep the history, then run the setup.

## Development

```bash
cd app
npm ci
npm run mock                # simulated AdGuard Home servers and Sync
npm run dev:seed            # once: writes a config for the mock into ./.data/config.db, prints the dev password (user admin)
npm run dev                 # server on :8099 (second terminal), uses ./.data
npm run dev:web             # frontend (third terminal)
```

`DATA_DIR` and `PORT` select another data directory and port for `dev:seed` and the server. The frontend runs on http://localhost:5173 (API proxied to :8099); append `?lang=de` to check the German UI. Without `npm run dev:seed` the dashboard starts in the first-run setup. Tests and typecheck:

```bash
npm test && npm run typecheck
```

## Layout

```
Dockerfile, compose.yaml     image and example deployment
.github/                     CI (tests, multi-arch image to GHCR), Dependabot
app/server/                  Node 24 + Fastify, TypeScript (runs via type stripping, no build step)
  src/config.ts              configuration types and defaults, PORT and DATA_DIR
  src/config-store.ts        persistent configuration (config.db) and validation
  src/security.ts            Sign-in sessions, throttle, Basic Auth for API clients, cross-site protection
  src/docker.ts              Docker Engine API client, recreates a container with a newer image
  src/update.ts              starts AdGuard Home updates and follows their progress
  src/rollout.ts             update readiness, the offer, and the verified rollout to all servers
  src/poller.ts              polls AdGuard Home, Sync and DNS (port 53)
  src/db/                    SQLite history: ingest, rollups, statistics queries
  src/routes/api.ts          REST + server-sent events + actions
app/web/                     React + Vite + Tailwind + ECharts
app/dev/mock-adguard.ts      simulates two AdGuard Home servers and Sync
app/dev/seed.ts              writes a configuration for the mock (npm run dev:seed)
```
