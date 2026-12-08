# NAT Traversal & ICE Strategy Specification (Shipri)

WebRTC establishes direct peer-to-peer connections. However, in the real world, firewalls, routers, and Network Address Translators (NAT) block direct incoming connections. This document specifies the infrastructure and configuration needed to achieve a 95%+ connection success rate using STUN and TURN servers.

---

## 1. Network Topologies & Connection Paths

When establishing a connection, the ICE (Interactive Connectivity Establishment) framework gathers three types of candidate addresses:

1. **Host Candidates**: Local network IP addresses (e.g., `192.168.1.50`). Used if both peers are in the same local area network (LAN).
2. **Server Reflexive (srflx) Candidates**: The peer's public IP and port mapped by their router (discovered via a STUN server). Used for direct P2P connections across the internet (works for Cone NATs).
3. **Relay Candidates**: The IP of a relay server (TURN server) that forwards traffic when direct P2P is impossible (typically when both peers are behind Symmetric NAT, which is standard in 4G/5G mobile carriers and corporate firewalls).

```mermaid
graph TD
    HostA[Sender Peer] <-->|1. Direct LAN - Host Candidate| HostB[Receiver Peer]
    HostA <-->|2. NAT Mapping - STUN srflx Candidate| HostB
    HostA <-->|3. Firewalled Fallback - TURN Relay Candidate| Turn[TURN Server] <--> HostB
```

---

## 2. Infrastructure Setup: STUN vs. TURN

### 2.1. STUN Configuration (Public & Free)
STUN servers are stateless and consume virtually zero bandwidth since they only return the requester's public IP/port. We will use public Google STUN servers:
* `stun:stun.l.google.com:19302`
* `stun:stun1.l.google.com:19302`

The Backend POC uses only these public STUN servers. It does not return TURN URLs, TURN usernames, TURN credentials, or any shared TURN secret.

### 2.2. TURN Configuration (Self-Hosted via Coturn)
Since Shipri transfers large files, commercial TURN services can quickly become expensive. We will self-host **Coturn** (the industry-standard open-source TURN server) on a cloud instance with a high bandwidth quota.

#### Critical Firewall Bypass (Port 443 / TLS)
Many corporate and public Wi-Fi networks block UDP traffic entirely and restrict TCP to standard web ports (80/443).
* **Strategy**: Run Coturn on port **443** using TCP and TLS (TURNS). To firewalls, this traffic looks identical to secure HTTPS traffic, allowing files to be transferred even in highly restricted corporate environments.
* **Port ownership rule**: `shipri.app:443` is reserved for Caddy HTTPS/WSS. Coturn TURNS on `443` must use a separate endpoint such as `turn.shipri.app:443` on a separate public IP, or another explicitly documented topology that avoids binding Caddy and Coturn to the same `IP:443`.

---

## 3. Environment-Driven ICE & Dynamic TURN Authentication Contract

Dynamic TURN authentication is a full-backend production extension (`BE-4`), while the Backend POC (`REQUIRE_TURN=false` with unset `TURN_URLS`/`TURN_SHARED_SECRET`) returns STUN-only `iceServers` as defined in `signaling_protocol_spec.md` Section `3.5`.

To prevent unauthorized parties from using the Coturn instance as an open relay, production implements time-limited TURN REST credentials compatible with Coturn `use-auth-secret` and driven entirely by validated runtime environment variables.

### 3.1. Environment Configuration Contract

```typescript
// Validated environment configuration consumed by the signaling ICE provider.
interface IceRuntimeConfig {
  // Required comma-separated STUN endpoints (e.g., "stun:stun.l.google.com:19302,stun:stun1.l.google.com:19302").
  stunUrls: string[];

  // Full-backend comma-separated TURN/TURNS endpoints (e.g., turn:turn.shipri.app:3478?transport=udp,...).
  turnUrls: string[];

  // Shared HMAC-SHA1 secret matching Coturn static-auth-secret. Never serialized to clients or logged.
  turnSharedSecret?: string;

  // Ephemeral credential validity window in seconds (default 7200 = 2 hours; bounded 60..86400).
  turnCredentialTtlSeconds: number;

  // False in POC STUN-only mode; true in full backend so missing/invalid TURN config fails closed.
  requireTurn: boolean;
}
```

### 3.2. On-Demand Credential Derivation and Failure Handling

1. **Authorized Membership Required**: Only an active member of a non-expired room (`room:create` or `room:join` completed; `socketRooms` matches `roomId`) may invoke `ice:get`. Non-members receive `UNAUTHORIZED`; invalid room format receives `INVALID_ROOM_ID`; absent or expired rooms receive `ROOM_NOT_FOUND`.
2. **Ephemeral Username and HMAC-SHA1 Credential**: When `turnUrls.length > 0` and `turnSharedSecret` is configured:
   * `expiryEpoch = Math.floor(Date.now() / 1000) + turnCredentialTtlSeconds`
   * `opaqueTag = crypto.randomBytes(8).toString('hex')` (avoids exposing raw internal `socketId` or IP)
   * `username = "${expiryEpoch}:${opaqueTag}"`
   * `credential = crypto.createHmac('sha1', turnSharedSecret).update(username).digest('base64')`
3. **Fail-Closed Production Error Handling**: If `REQUIRE_TURN=true` and `TURN_URLS` is empty or `TURN_SHARED_SECRET` is missing/empty (or if no valid STUN/TURN entries exist in POC mode), the server emits `room:error` with `code: 'SERVER_BUSY'` and a generic message, without leaking environment values, secrets, or stack traces.

### 3.3. Production `ice:get` / `ice:credentials` TypeScript & JSON Contract

```typescript
interface IceGetPayload {
  roomId: RoomId;
}

interface IceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

interface IceCredentialsPayload {
  roomId: RoomId;
  iceServers: IceServer[];
}
```

Client request (`ice:get`):
```json
{
  "roomId": "ship-83a1"
}
```

Full backend server response (`ice:credentials`):
```json
{
  "roomId": "ship-83a1",
  "iceServers": [
    {
      "urls": [
        "stun:stun.l.google.com:19302",
        "stun:stun1.l.google.com:19302"
      ]
    },
    {
      "urls": [
        "turn:turn.shipri.app:3478?transport=udp",
        "turn:turn.shipri.app:3478?transport=tcp",
        "turns:turn.shipri.app:443?transport=tcp"
      ],
      "username": "1785239200:9f4c12a8e31b70d4",
      "credential": "computed_hmac_sha1_signature_base64"
    }
  ]
}
```

---

## 4. Hardened Coturn Configuration (`coturn/turnserver.conf`)

The production Coturn blueprint in `coturn/turnserver.conf` omits all secrets and host-specific IPs (injected at runtime via `docker-compose.yml --profile turn` or `docker-compose.prod.yml --profile turn`), enforces explicit relay port bounds (`49152-65535`), relies on Coturn 4.6 default loopback denial plus explicit `denied-peer-ip` SSRF blocks (`no-multicast-peers`, `no-cli`, RFC1918/loopback/IPv6 ranges), and disables legacy TLS protocols:

```ini
# Listening Ports (3478 UDP/TCP standard STUN/TURN; 5349 TCP/TLS default for shared-IP hosts, override to 443 on dedicated TURN IP)
listening-port=3478
tls-listening-port=5349

# Dynamic Relay Port Range
min-port=49152
max-port=65535

# Time-Limited REST API Authentication (secret injected via runtime --static-auth-secret)
use-auth-secret
lt-cred-mech
realm=turn.shipri.app
fingerprint
stale-nonce=600

# Security Hardening: Disable Admin CLI, Multicast, Loopback (denied by default in Coturn 4.6 unless allow-loopback-peers is set), and Internal SSRF Targets
no-cli
no-multicast-peers
denied-peer-ip=0.0.0.0-0.255.255.255
denied-peer-ip=10.0.0.0-10.255.255.255
denied-peer-ip=100.64.0.0-100.127.255.255
denied-peer-ip=127.0.0.0-127.255.255.255
denied-peer-ip=169.254.0.0-169.254.255.255
denied-peer-ip=172.16.0.0-172.31.255.255
denied-peer-ip=192.0.0.0-192.0.0.255
denied-peer-ip=192.168.0.0-192.168.255.255
denied-peer-ip=::1
denied-peer-ip=fc00::-fdff:ffff:ffff:ffff:ffff:ffff:ffff:ffff
denied-peer-ip=fe80::-febf:ffff:ffff:ffff:ffff:ffff:ffff:ffff

# Modern TLS Only (overridable via runtime --cert / --pkey flags)
cert=/etc/coturn/certs/fullchain.pem
pkey=/etc/coturn/certs/privkey.pem
no-sslv3
no-tlsv1
no-tlsv1_1

# Logging & Performance limits
total-quota=1200
user-quota=2
syslog
```

`total-quota` and `user-quota` must be sized for the deployment budget. Avoid unlimited quotas on public deployments unless there is an external bandwidth limiter. `TURN_LISTENING_IP`, `TURN_EXTERNAL_IP`, `TURN_TLS_CERT_PATH`, `TURN_TLS_KEY_PATH`, and `TURN_SHARED_SECRET` are supplied exclusively via host environment configuration so TURNS never collides with the HTTPS reverse proxy on `:443`.

Runtime notes verified on Coturn 4.6:
* `TURN_EXTERNAL_IP` MUST be the VPS public IPv4 address, never a Docker bridge IP, and the TURN hostname MUST resolve via direct DNS (not orange-cloud HTTP proxy).
* `use-auth-secret` together with `lt-cred-mech` emits an expected Coturn startup notice stating that REST shared-secret auth overrides static credentials.
* Loopback peers are denied by default unless `allow-loopback-peers` is enabled (in Coturn 4.6, `no-loopback-peers` is invalid and omitted in favor of default denial + explicit `denied-peer-ip=127.0.0.0-127.255.255.255` and `denied-peer-ip=::1`).

---

## 5. ICE Connection Optimization Rules for Clients

1. **Trickle ICE and Immediate SDP Forwarding**: Clients must forward SDP offers and answers via `signal:forward` immediately after `setLocalDescription()` succeeds without waiting for ICE candidate gathering (`iceGatheringState === "complete"`) to finish. Both peers trickle local candidates via `signal:forward` as `icecandidate` events produce them.
2. **Early Remote Candidate Queuing**: Inbound ICE candidates that arrive before the matching `setRemoteDescription()` resolves must be queued in arrival order and applied via `addIceCandidate()` immediately after `setRemoteDescription()` succeeds.
3. **Five-Second ICE Candidate Gathering Bound**: Sometimes ICE gathering stalls while probing disconnected or unresponsive network interfaces. Clients enforce a **5-second (`5000ms`)** diagnostic bound on ICE candidate gathering: exceeding 5 seconds surfaces a stalled-gathering diagnostic notice in the UI without delaying an otherwise valid initial SDP offer or answer, and late candidates produced afterward continue trickling while the active negotiation generation remains open.
4. **Generation-Scoped ICE Session Cleanup**: Each negotiation session binds inbound and outbound ICE candidates to the active remote `peerId` and monotonic negotiation generation. On `peer:left`, `room:leave`, or socket `disconnect`, clients close the active `RTCPeerConnection` and `RTCDataChannel`, clear gathering timers, invalidate the previous generation, and ignore late candidates from replaced sessions.
5. **WebRTC Peer Connection Options**:
   ```javascript
   const peerConnection = new RTCPeerConnection({
     iceServers: receivedIceServers,
     iceTransportPolicy: "all" // Allows fallback to TURN when relaying is needed
   });
   ```
6. **Bandwidth Warning**: If the selected ICE candidate is a `relay` candidate, notify the user in the UI: *"Direct P2P connection could not be established. Relaying via secure server (speed may be reduced)."*
7. **Prototype Transport Policy and Candidate-Pair Diagnostics (`FP-5`)**: Implemented in `client/src/prototype/webrtc-harness.js` and `client/src/App.jsx`. The prototype provides selectable `iceTransportPolicy` modes (`"all"` for direct-preferred and `"relay"` for forced-TURN verification), summarizes gathered candidate types (`host`, `srflx`, `prflx`, `relay`) via `extractCandidateType`, inspects `RTCPeerConnection.getStats()` via `inspectSelectedPathFromStats` to report whether the selected active candidate pair is `direct` or `relay`, renders `RELAY_BANDWIDTH_WARNING` when relayed, and surfaces `SERVER_BUSY` or ICE/TURN connectivity errors cleanly without ever logging `TURN_SHARED_SECRET`, raw TURN credentials, or candidate IP details.

---

## 6. Operational Procedures: Secret Rotation and TLS Certificate Renewal

### 6.1. Endpoint Isolation (`shipri.app:443` vs Dedicated `turn.shipri.app:443` or Shared-IP `5349`)

* **Dedicated TURN IP (`443`)**: Bind Caddy (`shipri-proxy`) or external `nginx-proxy` exclusively to the web host IP for `shipri.app:443` (HTTPS/WSS), and bind Coturn (`shipri-turn`) via `TURN_LISTENING_IP` and `TURN_EXTERNAL_IP` on a separate public IP for `turn.shipri.app:443` (`TURN_TLS_LISTENING_PORT=443`) plus `3478` (UDP/TCP) and relay range `49152-65535/udp`.
* **Single-IP / Shared `nginx-proxy` VPS (`5349`)**: When `docker-compose.prod.yml` shares a single public IP with `nginx-proxy` listening on `:443`, `coturn` defaults `TURN_TLS_LISTENING_PORT` to `5349` (standard TURNS port) so TURNS TCP/TLS operates cleanly without binding conflict on `:443`, alongside `3478` (UDP/TCP) and `49152-65535/udp`.
* Before starting `--profile turn`, confirm no listener already occupies `${TURN_LISTENING_IP}:${TURN_TLS_LISTENING_PORT}` or `:${TURN_LISTENING_PORT:-3478}` (`ss -tulpn | grep -E ':(443|5349|3478)\s'`).

### 6.2. Shared Secret Rotation (`TURN_SHARED_SECRET`)

1. Generate a new 256-bit high-entropy secret on the deployment host without printing it to shared logs (`openssl rand -base64 32`).
2. Update `TURN_SHARED_SECRET` in the host's uncommitted `.env` / secret manager.
3. For zero-disruption cutover during active sessions, Coturn supports supplying multiple `--static-auth-secret` values temporarily during the overlap window (`TURN_CREDENTIAL_TTL_SECONDS`, default 2 hours): add the new secret to Coturn first, restart `shipri-server` so new `ice:get` responses sign with the new secret, wait for `TURN_CREDENTIAL_TTL_SECONDS` to elapse so old credentials expire naturally, and then remove the previous secret from Coturn.
4. For immediate emergency revocation, rotate `TURN_SHARED_SECRET` and recreate both `shipri-turn` and `shipri-server` together (`docker compose --profile turn up -d --force-recreate coturn server`). Existing credentials signed with the revoked secret fail immediately.
5. Verify forced-relay connectivity via the prototype (`iceTransportPolicy: "relay"`) and confirm expired/old credentials are rejected.

### 6.3. TLS Certificate Renewal (`<your-domain>` / `turn.shipri.app`)

1. Renew TLS certificates via Certbot (`DNS-01` challenge when port `80` is owned by Caddy/Nginx Proxy Manager on another endpoint, or via Nginx Proxy Manager auto-renewal).
2. Dereference renewed `fullchain.pem` and `privkey.pem` (`cp -L`, never mounting `live/<cert-lineage>` relative symlinks or exposing non-traversable parent volume roots to Coturn UID `65534` / GID `65533`) into `${TURN_CERTS_DIR}` (mounted read-only at `/etc/coturn/certs:ro` inside `shipri-turn`), keeping `privkey.pem` readable only by UID `65534` (`chmod 600`) and `fullchain.pem` readable by GID `65533`.
3. Run a parameterized host sync script + `systemd` timer (on boot and every 6 hours, or Certbot `--deploy-hook`) that restarts `shipri-turn` (`docker compose -f <compose-file> --profile turn restart coturn`) only when the certificate bytes change, without dropping `shipri-server` rooms.
4. Confirm TLS 1.2+ handshake (`openssl s_client -connect 127.0.0.1:${TURN_TLS_LISTENING_PORT:-5349} -servername <your-domain> -verify_return_error -brief </dev/null`) and verify forced-relay connectivity succeeds.
