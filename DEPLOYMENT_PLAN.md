# OpenAlgo deployment plan: GitHub fork, Contabo VPS backend, Cloudflare Pages frontend

Status: plan only. Nothing below has been executed yet.
Prepared: 2026-12-09

## 1. What was found

| Item | Current state |
| --- | --- |
| Local repo | `/Users/indrajit/antigravity-projects/open-algo`, branch `main`, clean, at `924aafc9`. Origin is `marketcalls/openalgo` (upstream). It is a **partial clone** (`--filter=blob:none`). |
| GitHub target | `stockmaniacs/openalgo` does **not exist yet**. `gh` is logged in as `stockmaniacs`. |
| VPS `contabo-vps` | `109.199.117.113`, Ubuntu 24.04, 4 vCPU, 7.8 GB RAM (about 3 GB free), 101 GB disk free. Passwordless sudo works. nginx + certbot already serve about 20 sites as `<name>-api.stockmaniacs.net`. Docker, PM2, Postgres, MySQL, Redis also running. Ports 5000, 8765 and 5555 are free. `cloudflared` is not installed. |
| VPS egress | `curl ifconfig.me` answers with an **IPv6** address (`2a02:c207:2317:6916::1`), not the IPv4 one. Matters for the broker static IP rule (see Risks). |
| Cloudflare | `wrangler` logged in. Zone `stockmaniacs.net` is on Cloudflare; existing API subdomains are DNS-only A records to the VPS. No Pages project named `openalgo` exists in the account yet. |
| Frontend | React 19 + Vite. Calls the backend with **relative paths** (`/api/...`, `/auth/...`, `/socket.io`, plus many Flask routes). `VITE_API_URL` exists but only covers part of the client. |
| Auth model | Flask signed session cookie, `SameSite=Lax`, CSRF tokens, Socket.IO bound to the session. Market data WebSocket URL is served by the backend (`websocket_url` from `.env`) and authenticates with the API key. |

## 2. The core design problem, and the decision

OpenAlgo is built as **one origin**: Flask serves the React app, the APIs, Socket.IO and the broker callbacks from the same host. If the frontend is served from `openalgo.pages.dev` and the API from `openalgo-api.stockmaniacs.net`, those are **different sites**. The browser would then refuse to send the `SameSite=Lax` session cookie on API calls, CSRF referer checks would fail, and Socket.IO would not authenticate. Relaxing to `SameSite=None` plus credentialed CORS weakens security on a platform that places real orders, and the frontend would still need code changes for every relative URL.

**Decision: keep a single origin, with Cloudflare Pages in front.**

- `openalgo.pages.dev` is the only address the browser ever sees.
- Pages serves the built static assets (`/assets/*` JS and CSS bundles, images) from Cloudflare's edge.
- A Pages Function (catch-all `functions/[[path]].ts`) proxies every other request (APIs, `/auth`, `/socket.io` including the WebSocket upgrade, broker callbacks, SPA HTML) to the backend origin on the VPS.
- The browser sees one origin, so cookies, CSRF and Socket.IO work unchanged, and **no OpenAlgo source code has to change**. That keeps the fork trivially syncable with upstream.

```
Browser
  |  https://openalgo.pages.dev
  v
Cloudflare Pages
  |-- /assets/*, static files  -> served from edge (frontend/dist)
  |-- everything else           -> Pages Function proxy
                                     | https://openalgo-api.stockmaniacs.net
                                     | + secret header X-Origin-Auth
                                     v
                     Contabo VPS: nginx (443, certbot TLS, checks secret header)
                        |-- /            -> gunicorn eventlet -w 1 (unix socket)  Flask + Socket.IO
                        |-- /ws/         -> 127.0.0.1:8765 websocket proxy (market data)
                        gunicorn -> broker APIs (egress from the VPS static IP)
                        ZeroMQ bus 127.0.0.1:5555 (internal only)
```

Market data WebSocket: `WEBSOCKET_URL = wss://openalgo.pages.dev/ws` (through the Function) is the first choice. If the Function's WebSocket passthrough proves unreliable under load, fall back to `wss://openalgo-api.stockmaniacs.net/ws` directly; that socket authenticates with the API key, not the cookie, so a direct connection is acceptable.

## 3. Other decisions

| Decision | Choice | Why |
| --- | --- | --- |
| GitHub repo | **Fork** `marketcalls/openalgo` to `stockmaniacs/openalgo` (`gh repo fork`), not a fresh repo | The local clone is partial (blobs missing), so pushing its full history to a brand-new repo can fail. A fork already holds every object, keeps the upstream link, and allows `gh repo sync`. |
| Remotes | `origin` -> `stockmaniacs/openalgo`, `upstream` -> `marketcalls/openalgo` | Standard fork workflow. |
| Deployment-only files | New folder `deploy/` in the fork (Pages Function, `_routes.json`, nginx site, systemd unit, scripts). | Keeps upstream files untouched so upstream syncs never conflict. |
| Backend install | Manual setup that mirrors `install/install.sh`, **not** running `install.sh` itself | `install.sh` installs packages, writes its own nginx config and runs certbot assuming a dedicated box. This VPS hosts about 20 other sites; a manual setup touches only OpenAlgo's own files. |
| Worker | gunicorn `--worker-class eventlet -w 1` (the project default) | Required single worker; eventlet is the supported default. |
| Backend hostname | `openalgo-api.stockmaniacs.net`, DNS-only A record -> `109.199.117.113`, certbot TLS | Same pattern as every other site on this VPS. |
| Frontend build | Built locally (`npm ci && npm run build`) and deployed with `wrangler pages deploy` | Simple and reproducible. Git-connected Pages builds can be added later. |
| Origin lock-down | nginx refuses requests without the shared secret header the Function adds | Without it, anyone could bypass Cloudflare and hit the backend directly, and spoof forwarded-IP headers. |

## 4. Phases

Each phase ends with a checkpoint. Do not start the next phase until the checkpoint passes.

### Phase 0: decisions needed from you

1. Confirm the fork approach (`stockmaniacs/openalgo` as a fork of `marketcalls/openalgo`), public visibility (forks of public repos are public).
2. Confirm backend hostname `openalgo-api.stockmaniacs.net`.
3. Which broker will be used (sets `BROKER_API_KEY`, `BROKER_API_SECRET`, `REDIRECT_URL`, `VALID_BROKERS`). You enter the keys yourself on the VPS or through Broker Configuration; they are never typed by Claude or committed.
4. Whether the broker's static IP registration should be IPv4 `109.199.117.113` (recommended, see Risks).

### Phase 1: GitHub

```bash
cd /Users/indrajit/antigravity-projects/open-algo
gh repo fork marketcalls/openalgo --clone=false --default-branch-only
git remote rename origin upstream
git remote add origin https://github.com/stockmaniacs/openalgo.git
git fetch origin
git push -u origin main      # fast-forward or no-op: the fork already has this history
```

Then:

- Decide on GitHub Actions in the fork. Upstream CI includes a `commit-dist` job that pushes built assets back to `main`. Either disable Actions on the fork (Settings, Actions) or keep them and accept the bot commits.
- Add `deploy/` (Phase 3 and 4 files) on a branch, open a PR inside the fork, merge.
- Confirm `.env`, `db/`, `keys/`, `log/` stay ignored (they are, per `.gitignore`). Run `git status --ignored` before every push.

Checkpoint: `https://github.com/stockmaniacs/openalgo` shows the fork, `main` matches `upstream/main`.

### Phase 2: backend on the VPS

```bash
ssh contabo-vps
sudo apt-get update && sudo apt-get install -y git build-essential
curl -LsSf https://astral.sh/uv/install.sh | sh     # if uv is not present
git clone https://github.com/stockmaniacs/openalgo.git ~/openalgo
cd ~/openalgo
uv sync
cp .sample.env .env && chmod 600 .env
```

`.env` changes (everything else stays at the sample default; placeholder `APP_KEY`, `API_KEY_PEPPER` and `FERNET_SALT` are replaced automatically on first start):

| Key | Value |
| --- | --- |
| `HOST_SERVER` | `https://openalgo.pages.dev` |
| `REDIRECT_URL` | `https://openalgo.pages.dev/<broker>/callback` |
| `VALID_BROKERS` | your broker (or keep the list) |
| `BROKER_API_KEY`, `BROKER_API_SECRET` | entered by you |
| `FLASK_HOST_IP` | `127.0.0.1` |
| `WEBSOCKET_HOST` | `127.0.0.1` |
| `WEBSOCKET_URL` | `wss://openalgo.pages.dev/ws` |
| `ZMQ_HOST`, `ZMQ_PORT` | `127.0.0.1`, `5555` (never exposed) |
| `TRUST_PROXY_HEADERS` | `TRUE` (safe only because nginx is the only way in, and it checks the secret) |
| `CORS_ENABLED` | `FALSE` (same origin, not needed) |
| `CSP_CONNECT_SRC` | `'self' wss://openalgo.pages.dev` (add the direct backend wss URL only if the fallback is used) |

systemd unit `deploy/vps/openalgo.service` (installed to `/etc/systemd/system/`):

- `User=indrajit`, `WorkingDirectory=/home/indrajit/openalgo`
- `ExecStart=/home/indrajit/openalgo/.venv/bin/gunicorn --worker-class eventlet -w 1 --bind unix:/home/indrajit/openalgo/openalgo.sock --timeout 300 app:app`
- `Restart=always`, `LimitNOFILE=65536`
- The websocket proxy is started by the app as a child process under gunicorn (no separate unit).

```bash
sudo systemctl daemon-reload && sudo systemctl enable --now openalgo
journalctl -u openalgo -f
```

Checkpoint: `curl --unix-socket ~/openalgo/openalgo.sock http://localhost/` returns the React HTML; `ss -ltn` shows 8765 and 5555 on `127.0.0.1` only; memory use is checked with `systemctl status openalgo`.

### Phase 3: DNS, nginx, TLS on the VPS

1. Cloudflare DNS: A record `openalgo-api` -> `109.199.117.113`, DNS only (grey cloud), matching the other API sites.
2. nginx site `deploy/vps/nginx-openalgo-api.conf` -> `/etc/nginx/sites-available/openalgo-api`, symlinked into `sites-enabled`:
   - `server_name openalgo-api.stockmaniacs.net;`
   - Refuse with 403 unless `$http_x_origin_auth` equals the shared secret (stored only on the VPS and in the Pages secret).
   - `proxy_set_header Host $http_x_forwarded_host;` so Flask sees `openalgo.pages.dev` and the CSRF referer check matches.
   - Set `CF-Connecting-IP` and `X-Real-IP` from the client IP the Function forwards, and drop any client-supplied copy.
   - `/` and `/socket.io/` -> `unix:/home/indrajit/openalgo/openalgo.sock`, with WebSocket upgrade headers and long read timeouts.
   - `/ws/` -> `http://127.0.0.1:8765/` with upgrade headers.
   - Model the location blocks on the ones in `install/install.sh` (`/ws/`, `/socket.io/`, `/`).
3. `sudo nginx -t && sudo systemctl reload nginx`
4. `sudo certbot --nginx -d openalgo-api.stockmaniacs.net`

Checkpoint: `curl -I https://openalgo-api.stockmaniacs.net/` answers 403 without the header and 200 with it. Every other site on the VPS still answers (`sudo nginx -t` clean, spot-check two of them).

### Phase 4: Cloudflare Pages

Files in `deploy/cloudflare-pages/`:

- `functions/[[path]].ts`: for each request, copies method, headers and body to `BACKEND_ORIGIN + path + query`, adds `X-Origin-Auth: ORIGIN_SECRET`, `X-Forwarded-Host: openalgo.pages.dev`, `X-Forwarded-Proto: https` and the client IP from `CF-Connecting-IP`; passes `Upgrade: websocket` requests straight through; returns the backend response unchanged (`redirect: "manual"` so broker and login redirects reach the browser as-is; `Set-Cookie` passes through untouched).
- `_routes.json`: `include: ["/*"]`, `exclude: ["/assets/*", "/favicon.ico", "/*.png", "/*.svg", "/*.webmanifest", "/robots.txt"]` so static files never invoke the Function.
- `build.sh`: `cd frontend && npm ci && npm run build`, then copy `frontend/dist/*` plus `functions/` and `_routes.json` into `deploy/cloudflare-pages/out/`.

```bash
wrangler pages project create openalgo --production-branch main
wrangler pages secret put BACKEND_ORIGIN --project-name openalgo    # https://openalgo-api.stockmaniacs.net
wrangler pages secret put ORIGIN_SECRET  --project-name openalgo    # same value as nginx
bash deploy/cloudflare-pages/build.sh
wrangler pages deploy deploy/cloudflare-pages/out --project-name openalgo --branch main
```

Checkpoint: `https://openalgo.pages.dev` loads; `/assets/*` responses carry `cf-cache-status`; the setup and login pages work; DevTools shows the session cookie set for `openalgo.pages.dev` and Socket.IO connected over `wss://openalgo.pages.dev/socket.io/`.

### Phase 5: first run and broker

1. Open `https://openalgo.pages.dev/setup`, create the admin account (you, in the browser).
2. Register the broker app's redirect URL as `https://openalgo.pages.dev/<broker>/callback` in the broker's developer console.
3. Register the VPS static IP with the broker (SEBI rule for Live orders).
4. Log in to the broker, generate an API key at `/apikey`.
5. Start in **Sandbox** mode (analyzer on) and place test orders there first.

Checkpoint: funds, positions and quotes load; `/websocket/test` streams ticks; `/websocket/order` receives order updates; a Sandbox order fills.

### Phase 6: verification

- Login, logout, a second device logging in, broker callback, CSRF-protected forms.
- `/trading` chart streams; `/python` strategy starts and logs.
- `log/errors.jsonl` on the VPS is clean.
- `curl` from outside to `:5000`, `:8765`, `:5555` on the VPS IP all fail (not exposed).
- A direct request to `openalgo-api.stockmaniacs.net` without the secret is refused.
- Restart test: `sudo systemctl restart openalgo` and the app comes back.

### Phase 7: operations

- **Upstream updates:** `gh repo sync stockmaniacs/openalgo`, then on the VPS `git pull && uv sync && cd upgrade && uv run migrate_all.py && sudo systemctl restart openalgo`, then rebuild and redeploy Pages. Script it as `deploy/update.sh`.
- **Backups:** add `~/openalgo/db/` and `~/openalgo/.env` to the existing `~/vps_backup.sh`. The `.env` holds the keys that decrypt the databases; losing it makes stored secrets unreadable.
- **Logs:** `journalctl -u openalgo`, `~/openalgo/log/errors.jsonl`.
- **Broker token rollover:** Indian broker tokens expire around 03:00 IST; log in daily.

## 5. Risks and open questions

| Risk | Impact | Mitigation |
| --- | --- | --- |
| `openalgo.pages.dev` may already be taken by another Cloudflare account | Pages would assign a suffixed name like `openalgo-xyz.pages.dev` | Check at `wrangler pages project create`. If taken, use the suffixed name or a custom domain such as `openalgo.stockmaniacs.net`, and update `HOST_SERVER`, `REDIRECT_URL`, `WEBSOCKET_URL`, CSP. |
| VPS egress defaults to **IPv6** | Broker sees an IPv6 source, not the whitelisted IPv4, and rejects Live orders | Prefer IPv4 for outbound (`precedence ::ffff:0:0/96 100` in `/etc/gai.conf`), confirm with `curl -4/-6 ifconfig.me`, or register the IPv6 address too if the broker allows it. Check this before going Live. |
| Pages Functions limits (request count on the free plan, WebSocket duration) | Socket.IO or market data sockets drop | Socket.IO reconnects automatically. Watch for drops; if needed, move market data to the direct `wss://openalgo-api...` fallback or upgrade the Workers plan. |
| Shared VPS: about 3 GB RAM free | OpenAlgo plus master contract downloads and strategies can use 1 to 2 GB | Monitor after first broker login. Add swap if needed. |
| nginx reload affects about 20 other sites | A bad config takes them all down | Always `sudo nginx -t` before reload. |
| Upstream CI in the fork | Bot commits to `main`, Actions minutes used | Disable Actions on the fork unless wanted. |
| Upstream licence is AGPL-3.0 | A publicly reachable modified version must offer its source | The public fork satisfies this. |

## 6. Rollback

- Pages: `wrangler pages deployment list --project-name openalgo` and roll back in the dashboard, or delete the project.
- VPS: `sudo systemctl disable --now openalgo`, remove the nginx site symlink, `sudo nginx -t && sudo systemctl reload nginx`, remove the DNS record. No other site is touched.
- GitHub: the fork can be deleted; the local repo keeps `upstream`.

## 7. Execution order summary

1. Phase 0 answers.
2. Fork and remotes (Phase 1).
3. Backend service on the VPS (Phase 2).
4. DNS, nginx, TLS with the secret check (Phase 3).
5. Pages Function and deploy (Phase 4).
6. Admin account, broker, static IP, Sandbox test (Phase 5).
7. Verification (Phase 6), then Live.
8. Update and backup scripts (Phase 7).

## 8. Status as built (2026-12-09)

- Fork: stockmaniacs/openalgo, deployment files on branch `deploy/contabo-cloudflare`.
- Backend: `~/openalgo` on contabo-vps, systemd unit `openalgo`, socket at `/run/openalgo/openalgo.sock` (not in the home directory, so nginx can reach it without opening the home directory).
- nginx site `openalgo-api.stockmaniacs.net` with a Let's Encrypt certificate; 403 without the secret header.
- DNS record is proxied by Cloudflare (orange cloud); this works as long as the zone's SSL mode is Full or stricter.
- Pages project `openalgo` deployed with `wrangler pages deploy out` run from `deploy/cloudflare-pages` (wrangler reads `functions/` from the folder it runs in).
- Broker-neutral: `.env` keeps `REDIRECT_URL = .../<broker>/callback` and no broker keys; the broker is chosen at login and keys are saved in the app's Broker Configuration.
- Not done: outbound IPv4 preference on the VPS (needed before Live orders with a static IP).
