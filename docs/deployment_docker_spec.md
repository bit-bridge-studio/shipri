# Docker & Deployment Specification (Shipri)

This document specifies the containerized deployment architecture for Project Shipri using Docker and Docker Compose. This setup allows deploying the frontend, signaling server, and TURN infrastructure onto a VPS-oriented environment.

---

## 1. Early POC Staging Deployment

Before production infrastructure is complete, the Backend POC is deployed to a dedicated, restricted staging environment (`poc.shipri.app`) so the team can validate real HTTPS/WSS, DNS, reverse-proxy, and remote-network behavior without exposing production services or secrets.

### 1.1. Environment Identity and Scope Boundary

* **Explicit POC Staging Identity**: `poc.shipri.app` is a pre-production test environment and is not production-ready. Staging reverse-proxy responses should identify the environment via headers:
  * `X-Shipri-Environment: poc-staging`
  * `X-Robots-Tag: noindex, nofollow`
* **Included Services**: the Node.js signaling server (`shipri-server`), `GET /health`, Socket.IO signaling over WSS (`/socket.io/*`), and, once frontend prototype foundation passes `BP-6`, the diagnostic prototype (`shipri-client`).
* **Excluded Scope and Zero-Secret Rule**: no production traffic, real user files, Coturn relay container, TURN credentials, `TURN_SHARED_SECRET`, or production secrets exist in the POC staging environment. `ice:get` returns configured public STUN endpoints only.

After the frontend prototype foundation is implemented, it is deployed to the approved staging origin and used to verify Socket.IO and direct WebRTC connectivity between devices on different networks.

POC staging environment boundaries, configuration, smoke checks, and operational procedures (deploy, update, rollback, and log inspection) are defined in Subsections 1.1 through 1.7 below before the Backend POC Acceptance Gate (`BP-6`). Full production deployment remains governed by Sections 2 through 6 below.

### 1.2. Hostname, Approved Origins, and Port Matrix

| Setting | Backend POC Staging Value / Rule | Production / Deferred Comparison |
| :--- | :--- | :--- |
| Staging hostname | `poc.shipri.app` | Isolated from production `shipri.app` and `turn.shipri.app`. |
| Approved CORS `ALLOWED_ORIGINS` | `https://poc.shipri.app,http://localhost:3000,http://127.0.0.1:3000,http://localhost:5173,http://127.0.0.1:5173` (or `https://poc.shipri.app` only for staging-only access) | `https://shipri.app` and wildcard `*` are prohibited on POC staging. |
| Public host ports | `80/tcp` (ACME HTTP-01 challenge / HTTPS redirect) and `443/tcp` (HTTPS `/health`, WSS `/socket.io/*`, prototype UI) | Served via external host proxy or standalone Caddy, never both simultaneously. |
| Internal container ports | `5001/tcp` (`shipri-server` on `shipri-network`), `80/tcp` (`shipri-client` on `shipri-network` / `nginx-proxy`) | `5001/tcp` must use internal network `expose` and must not be published directly on `0.0.0.0:5001`. |
| Excluded NAT traversal ports | `3478/udp`, `3478/tcp`, `5349/tcp`, `49152-65535/udp` | Coturn TURN/TURNS ports stay closed until full backend development. |

### 1.3. Reverse-Proxy Topology (Avoiding Port 80/443 Collisions)

The staging host must use exactly one reverse-proxy owner on public ports `80/tcp` and `443/tcp`:

* **Topology A - Host External `nginx-proxy` Network (`docker-compose.prod.yml`)**: used on multi-service VPS hosts (including the active deployment target) where an existing external reverse proxy already owns `80` and `443`.
  * Staging containers attach to the internal `shipri-network` and external `nginx-proxy` Docker networks without declaring host `ports` on `80` or `443`.
  * The host reverse proxy terminates TLS for `poc.shipri.app` and forwards `/health` and `/socket.io/*` (preserving `Upgrade` and `Connection` headers for WebSockets, plus `X-Shipri-Environment: poc-staging` and `X-Robots-Tag: noindex, nofollow`) to `shipri-server:5001`, and `/` to `shipri-client:80`.
* **Topology B - Standalone Bundled Caddy (`docker-compose.yml` + `Caddyfile`)**: used on a dedicated staging host where ports `80` and `443` are unoccupied.
  * The bundled `shipri-proxy` (Caddy) service binds `80:80` and `443:443`, terminates TLS for `poc.shipri.app`, sets `X-Shipri-Environment: poc-staging` and `X-Robots-Tag: noindex, nofollow`, and proxies `/health` and `/socket.io/*` to `server:5001`.

Before deploying or changing reverse-proxy mode on a host, verify whether ports `80` and `443` are already bound:

```bash
ss -tulpn | grep -E ':(80|443)\s'
```

### 1.4. Access Restrictions and Secret Isolation

* **No Direct Backend Port Exposure**: the signaling container listens on internal port `5001` only; external clients reach it solely over TLS (`443/tcp`) through the reverse proxy.
* **Strict Origin Allowlist**: Express HTTP CORS and Socket.IO CORS enforce `ALLOWED_ORIGINS` without wildcards (`*`) and reject unapproved or production origins such as `https://shipri.app`.
* **Staging Crawler and Proxy Controls**: responses include `X-Robots-Tag: noindex, nofollow` and `X-Shipri-Environment: poc-staging`. When running closed remote tests, restrict access at the reverse-proxy layer (for example IP allowlisting or HTTP Basic Auth on non-health UI routes) without exposing production credentials.
* **Zero Secrets**: do not set `TURN_SHARED_SECRET` or commit `.env` files, private keys, or placeholder secrets in repository configs.

### 1.5. Required DNS and Server Prerequisites

Before deploying the Backend POC to staging:

1. **DNS Record**: configure an `A` (and optional `AAAA`) DNS record for `poc.shipri.app` pointing to the staging VPS public IP, and verify propagation before requesting TLS certificates:
   ```bash
   dig +short A poc.shipri.app
   ```
2. **Server Runtime**: Linux VPS with Docker Engine and Docker Compose v2 installed.
3. **Firewall**: permit inbound `22/tcp` (restricted SSH), `80/tcp`, and `443/tcp`; keep `5001/tcp` and Coturn ports (`3478`, `5349`, `49152-65535`) closed externally.
4. **Proxy Prerequisite**: confirm either the external `nginx-proxy` Docker network exists for Topology A (`docker network inspect nginx-proxy`) or host ports `80/tcp` and `443/tcp` are free for Topology B.
5. **Deployment Workspace and Runtime Env**: prepare the host deployment directory (for example `/root/containers/shipri`) with an uncommitted `.env` containing only non-secret POC staging settings (`PORT`, `ALLOWED_ORIGINS`, `STUN_URLS`).

### 1.6. Deployable POC Staging Configuration, Validation, and Smoke Checks

Both supported reverse-proxy topologies share the same secret-free signaling server runtime defaults and container health/WebSocket routing:

* **Topology A (`docker-compose.prod.yml` + `client/nginx.conf`)**: builds `shipri-server` (`expose: 5001`) and `shipri-client` (`expose: 80`, passing `VITE_SIGNALING_URL=${VITE_SIGNALING_URL:-https://poc.shipri.app}` as a Docker build arg), attaches both to `shipri-network` and external `nginx-proxy` with zero host `ports:` bindings, and leaves `TURN_SHARED_SECRET` and `coturn` omitted. On the external host `nginx-proxy` (or Nginx Proxy Manager), terminate TLS for `poc.shipri.app` with WebSockets enabled and either proxy `/health` and `/socket.io/*` to `shipri-server:5001` and `/` to `shipri-client:80`, or proxy all paths for `poc.shipri.app` to `shipri-client:80` (where `client/nginx.conf` proxies `/health`, `/ready`, and `/socket.io/` to `http://shipri-server:5001` over `shipri-network` and sets `X-Shipri-Environment: poc-staging` and `X-Robots-Tag: noindex, nofollow`).
* **Topology B (`docker-compose.yml` + `Caddyfile`)**: runs bundled `shipri-proxy` (`CADDY_SITE_ADDRESS=${CADDY_SITE_ADDRESS:-poc.shipri.app}`), `shipri-client` (passing `VITE_SIGNALING_URL=${VITE_SIGNALING_URL:-https://poc.shipri.app}` as a Docker build arg), and `shipri-server` without any TURN secrets, and isolates `coturn` behind Docker Compose profile `turn` (`profiles: ["turn"]`) so default staging runs omit TURN.

`client/Dockerfile` defaults `ARG VITE_SIGNALING_URL=https://poc.shipri.app` and exports `ENV VITE_SIGNALING_URL=$VITE_SIGNALING_URL` before `RUN npm run build`, so containerized builds target `https://poc.shipri.app` by default without baking in secrets. In addition, `client/src/signaling/socket-client.js` includes a safe non-localhost `https:` same-origin fallback (`window.location.origin`) when `VITE_SIGNALING_URL` is omitted at build time.

Validate the standalone frontend prototype clean install and staging bundle build, plus the rendered Compose configurations, before starting containers:

```bash
npm --prefix client ci && VITE_SIGNALING_URL=https://poc.shipri.app npm --prefix client run build
docker compose -f docker-compose.prod.yml config
docker compose -f docker-compose.yml config
```

Confirm both Compose outputs include `VITE_SIGNALING_URL: https://poc.shipri.app` under `client.build.args` and neither output includes `TURN_SHARED_SECRET`, host port `5001` bindings, or the default `coturn` service.

Build and start the Backend POC staging stack for the active host topology:

```bash
# Topology A (VPS with external nginx-proxy)
docker compose -f docker-compose.prod.yml up -d --build

# Topology B (standalone host with unoccupied 80/443)
docker compose -f docker-compose.yml up -d --build
```

Run the repeatable, secret-free staging smoke checks after startup (and confirm exit code `0`):

```bash
# 1. Automated HTTPS /health, CORS, and WSS Socket.IO round-trip check
#    Requires no production secrets; returns exit code 1 and [FAIL] stderr on error.
npm --prefix server run smoke:staging

# Optional overrides (for example another staging hostname or longer timeout):
SMOKE_BASE_URL=https://poc.shipri.app SMOKE_ORIGIN=https://poc.shipri.app SMOKE_TIMEOUT_MS=5000 npm --prefix server run smoke:staging

# 2. Manual curl checks for prototype UI route, HTTPS health payload, headers, and CORS enforcement
curl -fsSI https://poc.shipri.app/
curl -fsSI https://poc.shipri.app/health
curl -fsS https://poc.shipri.app/health
curl -fsSI -H "Origin: https://poc.shipri.app" https://poc.shipri.app/health
curl -fsSI -H "Origin: https://shipri.app" https://poc.shipri.app/health
```

Expected results: `npm --prefix server run smoke:staging` prints `[PASS]` with exit code `0` after confirming HTTPS `200 OK`, `Cache-Control: no-store`, JSON `{"status":"ok","roomsCount":...}`, matching `access-control-allow-origin: https://poc.shipri.app`, and a WSS WebSocket `room:create` -> `room:created` -> `room:leave` probe; `curl -fsSI https://poc.shipri.app/` returns `200 OK` with `X-Shipri-Environment: poc-staging` and `X-Robots-Tag: noindex, nofollow`; `/health` omits `access-control-allow-origin` when requested from `https://shipri.app`; failed HTTP, CORS, schema, TLS, or WSS checks exit non-zero (`1`).

After DNS and TLS are active on `poc.shipri.app`, verify end-to-end frontend prototype WebRTC and diagnostic messaging between two remote peers:

1. Open `https://poc.shipri.app` in two browsers on separate networks (for example desktop broadband and mobile cellular) and confirm both show `Signaling server connected` over WSS without CORS or mixed-content errors.
2. Click **Create Room** on Peer A and verify `waiting_for_peer`, `entryRole: creator`, `negotiationDuty: offerer`, and a canonical `ship-xxxx` room ID.
3. Enter that `ship-xxxx` room ID on Peer B and click **Join Room**, verifying `connected`, `entryRole: joiner`, and `negotiationDuty: answerer`.
4. Confirm both peers validate STUN-only `ice:credentials` (`ICE Status: ready`, `Development STUN-only`), complete SDP offer/answer and trickle ICE negotiation (`Connection State: connected`), and open `"shipri-diagnostic"` (`Channel State: open`).
5. Click **Send Ping** and submit short **Text** messages from both Peer A and Peer B, confirming RTT measurement, message receipt in both directions, and sanitized Event Log entries with zero raw SDP strings, ICE candidate details, or secrets.
6. Click **Leave Room** on Peer B (confirming Peer A remains in `waiting_for_peer` as `offerer` with closed `RTCPeerConnection` and `RTCDataChannel`), then click **Leave Room** on Peer A to return cleanly to `unaffiliated`.

When to run staging smoke checks:

1. Immediately after the initial Backend POC or frontend prototype staging deployment.
2. After every staging container image rebuild, frontend/backend code update, or `.env` configuration change.
3. After any reverse-proxy (`nginx-proxy`, `Caddyfile`, `client/nginx.conf`), TLS certificate, DNS, or firewall rule change.
4. After executing any rollback procedure and before closing the Backend POC (`BP-6`) or Frontend Prototype (`FP-4`, `FP-G1`) acceptance checks.

### 1.7. POC Staging Operations: Deploy, Update, Rollback, and Log Inspection

> **Not Production-Ready:** The Backend POC staging environment (`poc.shipri.app`) is a restricted pre-production test environment and **is not production-ready**. It omits production room authorization tokens, rate limiting, room TTL and capacity limits, dynamic TURN credentials (`coturn` / `TURN_SHARED_SECRET`), and persistent room storage. Restarting or recreating `shipri-server` clears all in-memory rooms (`activeRooms`).

Choose `<compose-file>` according to the host reverse-proxy topology from Subsection `1.3`:

* **Topology A (VPS with external `nginx-proxy`)**: `docker-compose.prod.yml`
* **Topology B (standalone host with unoccupied ports `80/443`)**: `docker-compose.yml`

#### 1.7.1. Initial Deployment

1. Confirm DNS, host port ownership, and proxy prerequisites from Subsection `1.5`:
   ```bash
   dig +short A poc.shipri.app
   ss -tulpn | grep -E ':(80|443)\s'
   # Topology A only:
   docker network inspect nginx-proxy
   ```
2. Clone the repository into the host deployment workspace (for example `/root/containers/shipri`), check out the target Backend POC revision, and record the deployed commit for rollback tracking:
   ```bash
   cd /root/containers/shipri
   git checkout <branch-or-commit>
   git rev-parse --short HEAD
   ```
3. Create an uncommitted host `.env` containing only non-secret POC staging settings (`PORT=5001`, approved `ALLOWED_ORIGINS`, and `STUN_URLS` as documented in `server/.env.example`). Do not set `TURN_SHARED_SECRET` or any production credentials.
4. Render and inspect the Compose configuration before starting containers, confirming `VITE_SIGNALING_URL: https://poc.shipri.app` is set on `client` and neither `TURN_SHARED_SECRET` nor `coturn` is present:
   ```bash
   # Topology A:
   docker compose -f docker-compose.prod.yml config

   # Topology B:
   docker compose -f docker-compose.yml config
   ```
5. Build and start the staging containers, then verify their status:
   ```bash
   # Topology A:
   docker compose -f docker-compose.prod.yml up -d --build
   docker compose -f docker-compose.prod.yml ps

   # Topology B:
   docker compose -f docker-compose.yml up -d --build
   docker compose -f docker-compose.yml ps
   ```
6. Run the staging smoke checks from Subsection `1.6` (`npm --prefix server run smoke:staging`, `curl -fsSI https://poc.shipri.app/`, plus the manual `curl` HTTPS `/health` and CORS checks) and require exit code `0`, then complete the manual two-peer remote WebRTC/diagnostic check from Subsection `1.6`.

#### 1.7.2. Routine Updates

1. Record the currently running working Git revision before making changes:
   ```bash
   cd /root/containers/shipri
   PREV_REV=$(git rev-parse --short HEAD)
   echo "Previous working revision: ${PREV_REV}"
   ```
2. Fetch and check out the updated revision (use `git pull --ff-only` when advancing a tracked branch, or `git checkout <target-commit>`), and re-validate the Compose configuration:
   ```bash
   git fetch origin
   git checkout <branch-or-commit>
   # When on a branch:
   git pull --ff-only origin <branch>
   docker compose -f <compose-file> config
   ```
3. Rebuild and recreate the containers (recreating `shipri-server` resets active in-memory rooms, so notify active remote testers beforehand):
   ```bash
   # Topology A:
   docker compose -f docker-compose.prod.yml up -d --build --remove-orphans

   # Topology B:
   docker compose -f docker-compose.yml up -d --build --remove-orphans
   ```
4. Check container state (`docker compose -f <compose-file> ps`) and run the staging smoke checks from Subsection `1.6`:
   ```bash
   npm --prefix server run smoke:staging
   curl -fsSI https://poc.shipri.app/
   curl -fsSI -H "Origin: https://poc.shipri.app" https://poc.shipri.app/health
   curl -fsSI -H "Origin: https://shipri.app" https://poc.shipri.app/health
   ```
   If any smoke check fails (returns non-zero exit code `1`), execute the rollback procedure in Subsection `1.7.3` immediately.

#### 1.7.3. Rollback Procedure (Restoring the Previous Working POC Version)

1. Confirm the previous known-working Git revision (`PREV_REV` saved before the update, or locate it with `git log --oneline -n 5`):
   ```bash
   cd /root/containers/shipri
   git log --oneline -n 5
   ```
2. Check out the previous working POC revision, restore any non-secret `.env` overrides (`PORT`, `ALLOWED_ORIGINS`, `STUN_URLS`) if they changed during the failed update, and re-validate the Compose config:
   ```bash
   git checkout "${PREV_REV}"
   docker compose -f <compose-file> config
   ```
3. Rebuild and restart the containers from the restored revision:
   ```bash
   # Topology A:
   docker compose -f docker-compose.prod.yml up -d --build --remove-orphans

   # Topology B:
   docker compose -f docker-compose.yml up -d --build --remove-orphans
   ```
4. Verify container health and re-run the staging smoke checks from Subsection `1.6` to confirm prototype UI serving, HTTPS `/health`, CORS, and WSS Socket.IO connectivity are restored (exit code `0`):
   ```bash
   docker compose -f <compose-file> ps
   npm --prefix server run smoke:staging
   curl -fsSI https://poc.shipri.app/
   curl -fsS https://poc.shipri.app/health
   ```

#### 1.7.4. Privacy-Safe Log Inspection

* **What `shipri-server` Logs in the POC**: stdout records lifecycle events only (`Signaling server listening on port <port>`, `Socket connected: <socketId>`, `Room created: <roomId>`, `Peer joined room: <roomId>`, `Room closed after <leave|disconnect>: <roomId>`, `Socket disconnected: <socketId>`). It never logs `signalData` SDP/ICE blobs, E2EE keys, URL hash fragments (`#key=...`), file metadata, or file contents.
* **Bounded Log-Inspection Commands**:
  ```bash
  # Topology A (external nginx-proxy + shipri-server + shipri-client):
  docker compose -f docker-compose.prod.yml ps
  docker compose -f docker-compose.prod.yml logs --tail=100 --timestamps server
  docker compose -f docker-compose.prod.yml logs --tail=100 --timestamps client

  # Topology B (bundled Caddy + shipri-server + shipri-client):
  docker compose -f docker-compose.yml ps
  docker compose -f docker-compose.yml logs --tail=100 --timestamps server
  docker compose -f docker-compose.yml logs --tail=100 --timestamps reverse-proxy
  ```
* **Secret and Payload Protection Rules**:
  * Never print or paste `.env` files, `printenv`, `env`, or raw `docker inspect` environment blocks into terminal recordings, issues, or support threads.
  * Never enable reverse-proxy request-body logging or WebSocket frame payload logging that could capture `signalData` SDP/ICE payloads.
  * When sharing proxy access logs for debugging HTTPS/WSS routing failures, inspect only recent bounded lines (`--tail=100`) and redact client IP addresses.

---

## 2. Production System Architecture in Docker

```mermaid
graph TD
    User([User Browser]) -->|HTTPS Port 443| Proxy[Caddy / Reverse Proxy]
    Proxy -->|Serve Static Files| ClientApp[Client Container (Nginx Static)]
    Proxy -->|WS/WSS Proxy| SignalServer[Signaling Server Container (Node.js)]
    User -->|WebRTC Traffic 3478 UDP/TCP or turn.shipri.app:443 TCP/TLS| Coturn[Coturn TURN Container]
```

### 2.1. Container Services:
1. **`reverse-proxy` (Caddy)**: Serves as the SSL-terminating entry point. Caddy is chosen over Nginx because it handles SSL certificate generation and auto-renewal (via Let's Encrypt / ZeroSSL) out-of-the-box with zero-config.
2. **`client` (Nginx/Node)**: A multi-stage build container. React app built using Vite, served by a lightweight Nginx container.
3. **`server` (Node.js)**: Runs the Socket.IO signaling process.
4. **`coturn` (Coturn)**: Runs the TURN/STUN daemon in host network mode when relay ports are exposed directly. If TURNS uses port `443`, it must bind a separate public endpoint from Caddy, such as `turn.shipri.app:443` on a separate IP.

---

## 3. Docker Compose Configuration (`docker-compose.yml`)

The standalone Compose file orchestrates `reverse-proxy`, `client`, and `server` by default (Backend POC staging mode), while gating `coturn` behind the `turn` profile for full backend NAT traversal (`docker compose --profile turn up -d`). Multi-service hosts with an existing external proxy use `docker-compose.prod.yml` instead (see Section 1.3 and 1.6):

```yaml
services:
  reverse-proxy:
    image: caddy:2.7-alpine
    container_name: shipri-proxy
    restart: unless-stopped
    environment:
      - CADDY_SITE_ADDRESS=${CADDY_SITE_ADDRESS:-poc.shipri.app}
      - SHIPRI_ENV_HEADER=${SHIPRI_ENV_HEADER:-poc-staging}
      - SHIPRI_ROBOTS_HEADER=${SHIPRI_ROBOTS_HEADER:-noindex, nofollow}
    ports:
      - "80:80"
      - "443:443"
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy_data:/data
      - caddy_config:/config
    depends_on:
      client:
        condition: service_healthy
      server:
        condition: service_healthy
    healthcheck:
      test: ["CMD-SHELL", "wget -q --spider http://127.0.0.1:2019/config/ || exit 1"]
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 10s

  client:
    build:
      context: ./client
      dockerfile: Dockerfile
      args:
        - VITE_SIGNALING_URL=${VITE_SIGNALING_URL:-https://poc.shipri.app}
    container_name: shipri-client
    restart: unless-stopped
    expose:
      - "80"
    depends_on:
      server:
        condition: service_healthy
    healthcheck:
      test: ["CMD-SHELL", "wget -q --spider http://127.0.0.1:80/ || exit 1"]
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 10s

  server:
    build:
      context: ./server
      dockerfile: Dockerfile
    container_name: shipri-server
    restart: unless-stopped
    environment:
      - PORT=${PORT:-5001}
      - NODE_ENV=${NODE_ENV:-production}
      - ALLOWED_ORIGINS=${ALLOWED_ORIGINS:-https://poc.shipri.app,http://localhost:3000,http://127.0.0.1:3000,http://localhost:5173,http://127.0.0.1:5173}
      - TRUST_PROXY=${TRUST_PROXY:-1}
      - REQUIRE_ROOM_AUTH=${REQUIRE_ROOM_AUTH:-true}
      - MAX_ROOMS=${MAX_ROOMS:-5000}
      - ROOM_IDLE_TTL_MS=${ROOM_IDLE_TTL_MS:-1800000}
      - ROOM_MAX_LIFETIME_MS=${ROOM_MAX_LIFETIME_MS:-14400000}
      - ROOM_CLEANUP_INTERVAL_MS=${ROOM_CLEANUP_INTERVAL_MS:-60000}
      - ROOM_CREATE_RATE_LIMIT_MAX=${ROOM_CREATE_RATE_LIMIT_MAX:-10}
      - ROOM_CREATE_RATE_LIMIT_WINDOW_MS=${ROOM_CREATE_RATE_LIMIT_WINDOW_MS:-60000}
      - ROOM_JOIN_RATE_LIMIT_MAX=${ROOM_JOIN_RATE_LIMIT_MAX:-10}
      - ROOM_JOIN_RATE_LIMIT_WINDOW_MS=${ROOM_JOIN_RATE_LIMIT_WINDOW_MS:-60000}
      - STUN_URLS=${STUN_URLS:-stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302}
      - TURN_URLS=${TURN_URLS:-}
      - TURN_CREDENTIAL_TTL_SECONDS=${TURN_CREDENTIAL_TTL_SECONDS:-7200}
      - REQUIRE_TURN=${REQUIRE_TURN:-false}
      - TURN_SHARED_SECRET=${TURN_SHARED_SECRET:-}
    expose:
      - "5001"
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 5001) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]
      interval: 30s
      timeout: 5s
      retries: 3
      start_period: 10s

  coturn:
    image: coturn/coturn:4.6-alpine
    container_name: shipri-turn
    restart: unless-stopped
    profiles:
      - turn
    network_mode: "host"
    command:
      - "-c"
      - "/etc/coturn/turnserver.conf"
      - "--static-auth-secret=${TURN_SHARED_SECRET:-}"
    volumes:
      - ./coturn/turnserver.conf:/etc/coturn/turnserver.conf:ro

volumes:
  caddy_data:
  caddy_config:
```

---

## 4. Container-Specific Dockerfiles

### 4.1. Client Dockerfile (`client/Dockerfile`)
Uses a multi-stage build anchored on `package-lock.json` to keep production image size under 30MB and renders `client/nginx.conf` via Nginx `envsubst` templates (`NGINX_ENVSUBST_FILTER=^SHIPRI_`) so `SHIPRI_ENV_HEADER` and `SHIPRI_ROBOTS_HEADER` match `Caddyfile`:

```dockerfile
# Stage 1: Build
FROM node:20-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
ARG VITE_SIGNALING_URL=https://poc.shipri.app
ENV VITE_SIGNALING_URL=$VITE_SIGNALING_URL
RUN npm run build

# Stage 2: Serve
FROM nginx:1.25-alpine
ENV SHIPRI_ENV_HEADER=poc-staging
ENV SHIPRI_ROBOTS_HEADER="noindex, nofollow"
ENV NGINX_ENVSUBST_FILTER=^SHIPRI_
COPY --from=build /app/dist /usr/share/nginx/html
COPY nginx.conf /etc/nginx/templates/default.conf.template
EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
```

### 4.2. Server Dockerfile (`server/Dockerfile`)
Uses `package-lock.json`, `npm ci --omit=dev`, and non-root `USER node` execution:

```dockerfile
FROM node:20-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
USER node
EXPOSE 5001
CMD ["node", "src/index.js"]
```

---

## 5. Reverse Proxy Setup (`Caddyfile` and `client/nginx.conf`)

Caddy handles TLS termination automatically for the web app, `/health`, `/ready`, and Socket.IO endpoint in standalone deployments. `Caddyfile` defaults `CADDY_SITE_ADDRESS` to `poc.shipri.app` with staging headers and parameterizes `SHIPRI_ENV_HEADER` and `SHIPRI_ROBOTS_HEADER` for production overrides (`CADDY_SITE_ADDRESS=shipri.app`, `SHIPRI_ENV_HEADER=production`, `SHIPRI_ROBOTS_HEADER=index, follow`); external `nginx-proxy` deployments (`docker-compose.prod.yml`) use `client/nginx.conf` with matching `SHIPRI_ENV_HEADER` and `SHIPRI_ROBOTS_HEADER` variables, `/health`, `/ready`, `/socket.io/` proxying, and external `404` blocking on `/metrics`:

```caddy
{$CADDY_SITE_ADDRESS:poc.shipri.app} {
    header {
        X-Shipri-Environment "{$SHIPRI_ENV_HEADER:poc-staging}"
        X-Robots-Tag "{$SHIPRI_ROBOTS_HEADER:noindex, nofollow}"
    }

    # 1. Route Socket.IO HTTP polling and WSS WebSocket traffic
    reverse_proxy /socket.io/* server:5001

    # 2. Route HTTP liveness and readiness checks
    reverse_proxy /health server:5001
    reverse_proxy /ready server:5001

    # 3. Keep operational metrics internal to the container network
    respond /metrics 404

    # 4. Route all other requests to the static SPA client
    reverse_proxy * client:80
}
```

---

## 6. Deployment Environment Configuration

Full backend production deployments (`BE-1` through `BE-7`) configure behavior strictly through runtime environment variables (`server/.env`, host secret injection, or container orchestration env vars) with zero committed secrets or hardcoded TURN credentials:

```typescript
interface FullBackendDeploymentEnv {
  // HTTP/Socket.IO listen port inside shipri-server container (default 5001).
  PORT: number;

  // Deployment environment ('production' forbids REQUIRE_ROOM_AUTH=false and unsafe overrides).
  NODE_ENV: 'development' | 'production' | 'test';

  // Strict comma-separated HTTP(S) allowlist for Express and Socket.IO CORS (no wildcards).
  ALLOWED_ORIGINS: string;

  // Proxy trust setting for IP rate limiting (false direct, 1 or subnet behind nginx-proxy/Caddy).
  TRUST_PROXY: boolean | number | string;

  // Requires roomAuthVerifier/roomAuthToken checks (true in production; false only in POC/non-prod).
  REQUIRE_ROOM_AUTH: boolean;

  // Maximum active concurrent rooms in memory before returning SERVER_BUSY (default 5000).
  MAX_ROOMS: number;

  // Idle/waiting room TTL in milliseconds (default 1800000 = 30m).
  ROOM_IDLE_TTL_MS: number;

  // Absolute room maximum lifetime in milliseconds (default 14400000 = 4h).
  ROOM_MAX_LIFETIME_MS: number;

  // Periodic room expiration sweep interval in milliseconds (default 60000 = 60s).
  ROOM_CLEANUP_INTERVAL_MS: number;

  // Per-IP room:create limit and window in milliseconds before RATE_LIMITED (default 10 per 60000ms).
  ROOM_CREATE_RATE_LIMIT_MAX: number;
  ROOM_CREATE_RATE_LIMIT_WINDOW_MS: number;

  // Per-IP room:join limit and window in milliseconds (default 10 per 60000ms).
  ROOM_JOIN_RATE_LIMIT_MAX: number;
  ROOM_JOIN_RATE_LIMIT_WINDOW_MS: number;

  // Per-IP concurrent Socket.IO connection limit, event rate limits (per 60s), and bounded map size.
  MAX_CONNECTIONS_PER_IP?: number;
  NEARBY_LIST_RATE_LIMIT_MAX?: number;
  NEARBY_VISIBILITY_RATE_LIMIT_MAX?: number;
  ICE_GET_RATE_LIMIT_MAX?: number;
  SIGNAL_FORWARD_RATE_LIMIT_MAX?: number;
  RATE_LIMIT_MAX_ENTRIES?: number;

  // Comma-separated STUN and TURN/TURNS URLs consumed by ice:get.
  STUN_URLS: string;
  TURN_URLS: string;

  // Long-term Coturn HMAC-SHA1 static-auth-secret. Required when REQUIRE_TURN=true; never logged or exposed.
  TURN_SHARED_SECRET: string;

  // Ephemeral TURN credential TTL in seconds (default 7200 = 2h).
  TURN_CREDENTIAL_TTL_SECONDS: number;

  // Fails ice:get closed with SERVER_BUSY when TURN config is invalid/missing (true in production).
  REQUIRE_TURN: boolean;

  // Public Caddy site address (e.g., shipri.app for production vs poc.shipri.app for POC staging).
  CADDY_SITE_ADDRESS: string;

  // Configurable Content-Security-Policy emitted by Caddy and client Nginx (default strict self-origin).
  SHIPRI_CSP_HEADER?: string;

  // Build-time signaling origin baked into static Vite client assets (no secrets).
  VITE_SIGNALING_URL: string;

  // Optional build-time branding and SEO/GEO controls for production domains and forks.
  VITE_SITE_URL?: string;
  VITE_SITE_NAME?: string;
  VITE_SITE_DESCRIPTION?: string;
  VITE_ALLOW_INDEXING?: boolean; // Defaults to false (noindex, nofollow; robots.txt Disallow: /)
  VITE_GOOGLE_SITE_VERIFICATION?: string;
  VITE_BING_SITE_VERIFICATION?: string;
  VITE_OG_IMAGE_URL?: string;

  // Optional build-time cookieless analytics (default 'none'; GA4 excluded).
  VITE_ANALYTICS_PROVIDER?: 'none' | 'umami' | 'plausible';
  VITE_UMAMI_SCRIPT_URL?: string;
  VITE_UMAMI_WEBSITE_ID?: string;
  VITE_PLAUSIBLE_SCRIPT_URL?: string;
  VITE_PLAUSIBLE_DOMAIN?: string;

  // Optional self-hosted Umami Compose profile secrets (required only when analytics profile is active).
  UMAMI_DB_USER?: string;
  UMAMI_DB_PASSWORD?: string;
  UMAMI_DB_NAME?: string;
  UMAMI_APP_SECRET?: string;
}
```

### 6.1. Pre-Startup Production Checklist and Privacy Boundaries

Before running `docker compose up -d` (or `docker compose --profile turn up -d`) on the production server:
1. Point your domain (e.g., `shipri.app`) to your VPS IP address (`A`/`AAAA` record). When running Coturn alongside an external `nginx-proxy` on a single-IP VPS (`docker-compose.prod.yml`), keep `TURN_TLS_LISTENING_PORT=5349` so TURNS does not conflict with `443/tcp`; when using a dedicated TURN IP/subdomain (`turn.shipri.app`), set `TURN_TLS_LISTENING_PORT=443`.
2. Inject `TURN_SHARED_SECRET` through an uncommitted host `.env` file or secret manager matching Coturn `static-auth-secret`. Never commit `.env` files, placeholder secrets, or private keys.
3. Configure `TRUST_PROXY` (`1` or explicit proxy subnet when behind Caddy or external `nginx-proxy`, `false` otherwise) and restrict `ALLOWED_ORIGINS` strictly to production `https://shipri.app` origins (no wildcards `*`).
4. Ensure firewall rules open `80/tcp` and `443/tcp` for Caddy/`nginx-proxy`, `3478` (UDP/TCP), `5349/tcp` (or `443/tcp` on a dedicated TURN IP), and the Coturn relay range `49152-65535/udp`, while keeping internal `5001/tcp` (`shipri-server`) unexposed externally.
5. For `docker-compose.prod.yml`, enable the built-in `coturn` profile by setting `COMPOSE_PROFILES=turn` (or running `docker compose -f docker-compose.prod.yml --profile turn up -d --build`) and configuring `TURN_EXTERNAL_IP`, `TURN_REALM`, `TURN_TLS_LISTENING_PORT`, and mounted certificates in `${TURN_CERTS_DIR:-./coturn/certs}`.
6. Confirm `GET /health` exposes only `{ status, roomsCount }` (`Cache-Control: no-store`), verify production TURN config via `SMOKE_BASE_URL=https://your-domain SMOKE_ORIGIN=https://your-domain SMOKE_REQUIRE_TURN=true npm --prefix server run smoke:staging` (which generates an ephemeral `authVerifier` cleanly even when `REQUIRE_ROOM_AUTH=true`), and ensure proxy/container logs never record `authToken`, `authVerifier`, `TURN_SHARED_SECRET`, TURN credentials, `#key=` URL fragments, client IPs in app logs, unnecessary `socket.id` values, or WebRTC `signalData`.

### 6.2. Operational Endpoints, Graceful Shutdown, and Rollback Verification (`BE-7`)

* **Health, Readiness, and Non-Tracking Metrics (`Cache-Control: no-store`)**:
  * `GET /health`: returns `200 OK` `{ status: "ok", roomsCount }` for container liveness probes.
  * `GET /ready`: returns `200 OK` `{ status: "ready", roomsCount, maxRooms }` when the server is accepting traffic and ICE/TURN configuration validates cleanly (`resolveIceServers().ok === true`); returns `503 Service Unavailable` `{ status: "not_ready" }` during shutdown or when required TURN settings are unavailable. `Caddyfile` proxies `/ready` to `server:5001/ready` and `client/nginx.conf` proxies `/ready` to `http://shipri-server:5001/ready`.
  * `GET /metrics`: returns purely aggregate capacity and error-code counters (`status`, `uptimeSeconds`, `activeRoomsCount`, `maxRooms`, `roomsCreatedTotal`, `roomsExpiredTotal`, `errorsByCode`) with zero user tracking, zero room/peer/socket IDs, zero client IPs, and zero secrets. Both `Caddyfile` and `client/nginx.conf` return `404` for external `/metrics` requests while keeping `shipri-server:5001/metrics` reachable inside the container network.
* **Graceful Shutdown**: `server/src/index.js` traps `SIGTERM` and `SIGINT`, logs `Signaling server shutting down (<signal>)`, marks readiness as `not_ready`, stops the room cleanup timer, disconnects active sockets, clears `activeRooms`, `socketRooms`, and `rateLimiter`, and closes the HTTP/Socket.IO server cleanly.
* **Configuration Validation & Rollback Procedure**:
  1. Validate Compose manifests before rollout:
     ```bash
     docker compose -f docker-compose.yml config -q
     docker compose -f docker-compose.yml --profile turn config -q
     docker compose -f docker-compose.yml --profile analytics config -q
     docker compose -f docker-compose.prod.yml config -q
     docker compose -f docker-compose.prod.yml --profile turn config -q
     docker compose -f docker-compose.prod.yml --profile analytics config -q
     ```
  2. Validate server syntax and automated acceptance checks before deploying:
     ```bash
     npm --prefix server run check
     npm --prefix server test
     npm --prefix client test && npm --prefix client run build
     ```
  3. Roll back a faulty release by checking out the previously known-good git tag/commit (keeping host `.env` and `coturn` secrets intact), rebuilding and restarting containers (`docker compose -f docker-compose.prod.yml up -d --build` or `docker compose --profile turn up -d --build`), and confirming `GET /health` (`200 OK`) and `GET /ready` (`200 OK`) recover. Because rooms are ephemeral and in-memory, rollback requires no database migrations.
* **Serialized CI Deploys and Build-Context Hygiene**: `.github/workflows/ci.yml` runs automatically on `pull_request` (targeting `main`) and `push` to `main` (with `cancel-in-progress: true` and read-only `contents: read` permissions), verifying `server` (`npm ci`, `npm run check`, `npm test`), `client` (`npm ci`, `npm test`, `npm run build` with `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`), and Compose validation across default, `turn`, and `analytics` profiles. `.github/workflows/deploy.yml` enables `workflow_dispatch` alongside `main` pushes, sets `concurrency` (`group: deploy-production`, `cancel-in-progress: false`) so concurrent merges queue sequentially instead of launching colliding `docker compose up -d --build` sessions, sets `script_stop: true` with `git pull --ff-only origin main` and `--remove-orphans`, and relies on `client/.dockerignore`, `server/.dockerignore`, and `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1` in `client/Dockerfile` to keep container build contexts minimal and secret-free.

### 6.3. Production Coturn, Reverse Proxy, Firewall, and Smoke-Test Runbook

1. **Direct-DNS Requirement for TURN**:
   * The TURN hostname (or shared app/TURN hostname `<your-domain>`) MUST resolve directly to `<VPS_PUBLIC_IP>` without orange-cloud HTTP proxying (for example Cloudflare proxy) because TURN requires UDP and non-HTTP ports. If the web app sits behind an HTTP proxy CDN, point TURN URLs to a separate DNS-only hostname (`turn.<your-domain>`) covered by the Coturn TLS certificate.
2. **External Provider Firewall Policy**:
   * On VPS platforms with an external hardware/cloud firewall (such as IONOS Firewall Policies), opening ports in host UFW/`iptables` alone is insufficient. Configure inbound allow rules for all sources:
     * `3478/tcp` and `3478/udp` (STUN/TURN)
     * `5349/tcp` (TURNS TLS, or `443/tcp` on a dedicated TURN IP)
     * `49152-65535/udp` (Coturn media relay port range)
   * Note that provider dashboards can update asynchronously (for example showing `Configuring` even after rules take effect). Always verify reachability from an external host (`nc -z` + a UDP STUN Binding probe) rather than relying solely on host checks.
3. **TLS Symlink and Unix Permission Handling (Nginx Proxy Manager / Let's Encrypt)**:
   * Never mount only `/etc/letsencrypt/live/<cert-lineage>` into `coturn`: `fullchain.pem` and `privkey.pem` inside `live/` are relative symlinks to `../../archive/...` that break when the parent directory is absent.
   * Because `coturn/coturn:4.6-alpine` runs as non-root UID `65534` / GID `65533`, mounting the full Nginx Proxy Manager Let's Encrypt volume root can also fail directory traversal permissions (`cert`/`key` unreadable -> TLS listener fails to start).
   * Instead, dereference (`cp -L`) `fullchain.pem` and `privkey.pem` into `${TURN_CERTS_DIR:-./coturn/certs}`, grant the Coturn process group read access to `fullchain.pem`, restrict `privkey.pem` exclusively to UID `65534` (`chmod 600` owned by `65534:65533`), and mount that directory read-only at `/etc/coturn/certs:ro`.
4. **Automated Certificate Sync Timer**:
   * Refresh dereferenced Coturn certificates automatically via a `systemd` service and timer (on boot and every 6 hours) parameterized with a configurable certificate lineage (`<cert-lineage>`, never hard-coded in repository files). Restart `shipri-turn` only when certificate bytes actually change.
5. **Reverse-Proxy, Docker DNS, and `TRUST_PROXY` Requirements**:
   * In Nginx Proxy Manager (Topology A), enable WebSocket upgrades (`allow_websocket_upgrade=true`); otherwise `/health` returns `200` while Socket.IO WebSocket handshakes fail with HTTP `400`.
   * `client/nginx.conf` proxies `/health`, `/ready`, and `/socket.io/` to the unique container name `http://shipri-server:5001` (not generic `server:5001`), preventing Docker DNS collisions with unrelated containers on the shared external `nginx-proxy` network.
   * Keep `shipri-client` persistently attached to both `shipri-network` and external `nginx-proxy` in `docker-compose.prod.yml` rather than via one-off `docker network connect` commands that are lost on container recreate.
   * Set `TRUST_PROXY=2` when traffic traverses the two-hop chain `Nginx Proxy Manager -> shipri-client -> shipri-server` (use `1` for a single proxy hop in front of `shipri-server`).
6. **Production Verification & Smoke-Test Caveat**:
   * `shipri-server` intentionally installs with `npm ci --omit=dev`, so `socket.io-client` used by `server/src/smoke-check.js` is excluded from the production server image. Never weaken the production image with dev dependencies just to run diagnostics; run the smoke CLI from a development host or a disposable Node container with `npm ci`:
     ```bash
     SMOKE_BASE_URL=https://<your-domain> \
     SMOKE_ORIGIN=https://<your-domain> \
     SMOKE_REQUIRE_TURN=true \
     npm --prefix server run smoke:staging
     ```
   * Standard host verification checklist after any deployment, firewall, or certificate change:
     ```bash
     cd /root/containers/shipri
     docker compose -f docker-compose.prod.yml config -q
     docker compose -f docker-compose.prod.yml ps
     docker logs --tail=80 shipri-turn
     curl -fsS https://<your-domain>/health
     curl -fsS https://<your-domain>/ready
     ss -tulpn | grep -E ':(3478|5349)\s'
     openssl s_client -connect 127.0.0.1:5349 -servername <your-domain> -verify_return_error -brief </dev/null
     ```
     Confirm external reachability (`nc -z -G 8 <VPS_PUBLIC_IP> 3478` / `5349` on macOS or `nc -z -w 8 ...` on Linux) and a UDP STUN Binding probe to `<VPS_PUBLIC_IP>:3478`. Expected smoke output: `[PASS] ... (health=ok, roomsCount=0, transport=websocket, roomId=ship-xxxx, stun=2, turn=3)`.
7. **Strict No-Secret Policy**:
   * Store `TURN_SHARED_SECRET` strictly in the host `.env` file (`chmod 600`) generated with `openssl rand -base64 32`. Never paste `.env` contents, `TURN_SHARED_SECRET`, TLS private keys, or `docker inspect` environment dumps into git commits, documentation, logs, or issue comments.

### 6.4. Optional Self-Hosted Umami Profile (`analytics`)

Both `docker-compose.yml` and `docker-compose.prod.yml` include optional `umami-db` (`postgres:16-alpine`) and `umami` (`ghcr.io/umami-software/umami:postgresql-latest`) services gated behind `profiles: ["analytics"]`. Default `docker compose up` starts zero analytics containers.

1. **Generate Secrets in Host `.env` (Zero Committed Passwords)**:
   ```text
   COMPOSE_PROFILES=turn,analytics
   UMAMI_DB_USER=umami
   UMAMI_DB_PASSWORD=<openssl rand -hex 24>
   UMAMI_DB_NAME=umami
   UMAMI_APP_SECRET=<openssl rand -base64 32>
   ```
   Using `COMPOSE_PROFILES=analytics` (or `turn,analytics`) lets `docker compose -f docker-compose.prod.yml up -d --build` and `.github/workflows/deploy.yml` manage the optional Umami containers automatically.
2. **Network Isolation**:
   * `umami-db` runs strictly on the internal `shipri-network` with named volume `umami_db_data`, zero host port bindings, and a `pg_isready` healthcheck.
   * `umami` waits on `umami-db` (`condition: service_healthy`), probes `http://127.0.0.1:3000/api/heartbeat`, exposes port `3000` only internally (no raw host `ports:` bindings), and attaches to `shipri-network` and `nginx-proxy` (in `docker-compose.prod.yml`).
3. **DNS, TLS, and Client Connection**:
   * Point a dedicated analytics subdomain (for example `stats.shipri.us`) at the host and configure your reverse proxy (`nginx-proxy` / Caddy) with TLS to forward HTTPS requests to `shipri-umami:3000`.
   * Sign into the Umami dashboard, rotate the default `admin` password immediately, create the site entry, and copy the website UUID.
   * Set `VITE_ANALYTICS_PROVIDER=umami`, `VITE_UMAMI_SCRIPT_URL=https://stats.shipri.us/script.js`, and `VITE_UMAMI_WEBSITE_ID=<uuid>` in `.env`, add `https://stats.shipri.us` to `script-src` in `SHIPRI_CSP_HEADER`, then rebuild `shipri-client`.
