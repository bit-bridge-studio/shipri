# Shipri

Privacy-first peer-to-peer file transfer for the web.

Shipri is being built around a small signaling surface and direct WebRTC data channels. File contents and metadata stay between peers; the backend coordinates room membership and connection setup without becoming a storage service.

> **Status:** active development. The protocol, security model, deployment topology, and implementation roadmap are documented; the product is not presented as production-ready yet.

## Product goals

- Direct browser-to-browser file transfer
- End-to-end encryption with keys kept out of the signaling backend
- Bounded-memory chunking and backpressure for large files
- STUN/TURN fallback for real-world network conditions
- A self-hostable deployment with Docker, Caddy, and Coturn
- A simple two-person room model with explicit file requests

## Architecture

```mermaid
flowchart LR
    A[Peer A browser] <-->|Encrypted WebRTC data channel| B[Peer B browser]
    A -->|Room and signaling events| S[Socket.IO signaling server]
    B -->|Room and signaling events| S
    A -.->|Fallback relay| T[Coturn]
    B -.->|Fallback relay| T
```

The signaling service never receives file contents, plaintext file metadata, the shared file board, or transfer progress.

## Current stack

- React and Vite
- WebRTC / RTCDataChannel
- Socket.IO and Express
- Web Crypto API
- Caddy and Coturn
- Docker Compose

## Repository map

- `client/` - browser client and current product prototype
- `server/` - room and WebRTC signaling service
- `coturn/` - TURN configuration
- `docs/` - protocols, security model, UX flows, testing strategy, deployment design, and implementation tickets
- `docker-compose.yml` - local stack
- `docker-compose.prod.yml` - production-oriented services

Start with the [documentation index](docs/README.md) for the canonical design decisions and implementation roadmap.

## Local development

### Client

```bash
cd client
npm install
npm run dev
```

### Signaling server

```bash
cd server
npm install
npm run dev
```

Environment templates are available in `client/.env.example` and `server/.env.example`.

## Self-Hosting, Branding, SEO & GEO

By default, builds keep crawler indexing disabled (`VITE_ALLOW_INDEXING=false` and `SHIPRI_ROBOTS_HEADER="noindex, nofollow"`) so local setups, staging instances, and private forks are never indexed unintentionally. There are zero hardcoded production domains in the client build.

To configure branding and search/AI discovery (SEO & GEO) for a public deployment or fork, set the optional `VITE_*` build arguments in your root `.env` (or `client/.env`) before rebuilding:

- `VITE_SITE_URL` - Canonical HTTP(S) origin (for example `https://shipri.us`) used for `<link rel="canonical">`, Open Graph URLs, `sitemap.xml`, and `llms.txt`
- `VITE_SITE_NAME` / `VITE_SITE_DESCRIPTION` - Brand name and summary for `<title>`, Open Graph/Twitter cards, `manifest.webmanifest`, and Schema.org JSON-LD (`WebApplication` + `FAQPage`)
- `VITE_ALLOW_INDEXING` - Set to `true` (and set `SHIPRI_ROBOTS_HEADER="index, follow"` on the proxy) to emit `robots.txt` allowing `/` while keeping `/health`, `/ready`, `/metrics`, and `/socket.io/` disallowed (active room tabs still enforce `noindex, nofollow` dynamically)
- `VITE_GOOGLE_SITE_VERIFICATION` / `VITE_BING_SITE_VERIFICATION` - Optional static verification `<meta>` tokens (zero third-party scripts or cookies)
- `VITE_OG_IMAGE_URL` - Optional override URL for social preview images (defaults to `${VITE_SITE_URL}/og-image.svg` when `VITE_SITE_URL` is configured)

### Optional Cookieless Analytics

Telemetry is **disabled by default** (`VITE_ANALYTICS_PROVIDER=none`), injecting zero analytics scripts and sending zero network requests out of the box. Google Analytics (GA4) and cookie-based trackers are intentionally excluded to preserve Shipri's privacy-first architecture.

Operators who want aggregate visitor counts without cookies or consent banners can opt in via build-time environment variables:

- `VITE_ANALYTICS_PROVIDER` - `none` (default), `umami`, or `plausible`
- `VITE_UMAMI_SCRIPT_URL` / `VITE_UMAMI_WEBSITE_ID` - HTTPS (or localhost HTTP) script URL and UUID website ID for Umami; automatic tracking is disabled (`data-auto-track="false"`) and routed through `sanitizeAnalyticsPath`
- `VITE_PLAUSIBLE_SCRIPT_URL` / `VITE_PLAUSIBLE_DOMAIN` - Manual Plausible script URL (`script.manual.js`) and hostname

Every tracked route passes through `sanitizeAnalyticsPath`, mapping `/<CODE>` room routes to `/room` and stripping `#hash` fragments and `?query` parameters. Filenames, file sizes, hashes, safety fingerprints, room codes, and keys are never reported.

Self-hosted operators can run Umami inside the same Compose stack using the optional `analytics` profile (`COMPOSE_PROFILES=analytics` or `docker compose -f docker-compose.prod.yml --profile analytics up -d`) with `UMAMI_DB_PASSWORD` and `UMAMI_APP_SECRET` defined in `.env`. Expose `shipri-umami:3000` behind TLS on a dedicated subdomain (for example `stats.shipri.us`) and connect the client via `VITE_ANALYTICS_PROVIDER=umami`. See [the Docker deployment spec](docs/deployment_docker_spec.md) for the full runbook.

## Security

Shipri's security model is documented before implementation so that cryptographic and privacy boundaries are explicit. See:

- [E2EE specification](docs/security_e2ee_spec.md)
- [Open-source security audit](docs/security_audit_open_source.md)
- [P2P data protocol](docs/p2p_data_protocol_spec.md)
- [NAT traversal strategy](docs/nat_traversal_strategy.md)

Shipri also maintains a zero third-party asset policy by default: typography renders using the local `system-ui` stack (no Google Fonts or external CDN requests), invite QR codes render offline in the browser, and optional analytics remain disabled unless explicitly enabled.

## License

Apache License 2.0. See [LICENSE](LICENSE).
