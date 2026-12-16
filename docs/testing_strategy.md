# Testing Strategy & Quality Assurance Specification (Shipri)

WebRTC applications present unique testing challenges due to their dependency on real-time network states, NAT configurations, browser sandbox security, and hardware-accelerated APIs. This document defines the testing strategy for Shipri.

---

## 1. Testing Pyramid for Shipri

Our testing strategy is split into three layers:

```mermaid
graph TD
    e2e[1. End-to-End Browser Testing - Playwright] --> integration[2. Integration Testing - Socket & WebRTC mock]
    integration --> unit[3. Unit Testing - Crypto, Utils & Room Logic]
```

### 1.1. Unit Testing (Fast, Isolated)
* **Scope**: Math helpers, cryptographic encodings, encrypted board reducers, transfer identity, chunk framing, chunk index calculations, and signaling room limits logic.
* **Tools**: Vitest is the active test runner for both the Backend POC (`server/`) and the Frontend Prototype (`client/`). Tests run once with `vitest run`; watch mode is not part of the committed `test` scripts.
* **Key Targets**:
  * Verify AES-GCM encryption and decryption outputs match standard vectors.
  * Verify the incrementing 12-byte IV generator outputs the correct binary array.
  * Verify file slice indexing (making sure offset boundaries do not miss bytes at the end of the file).

### 1.2. Active Backend POC Test Foundation
The backend test foundation is installed in `server/`:

* Use Node.js `^20.19.0 || ^22.12.0 || >=24.0.0`, matching the supported runtime intersection of Vitest and its Vite dependency.
* Run a clean install with `cd server && npm ci`.
* Run the complete backend suite with `cd server && npm test`.
* Vitest discovers the JavaScript test files under `server/test/` without a separate configuration file.
* `server/test/helpers/socket-client.js` creates isolated `socket.io-client` connections with reconnection disabled and closes them with `socket.disconnect()` during cleanup.
* `server/src/server.js` exposes `createSignalingServer()`, separating Express, HTTP, and Socket.IO construction and cleanup (`close()`) from the listening process entry point in `server/src/index.js`.
* `server/src/config.js` validates `PORT`, `ALLOWED_ORIGINS`, and `STUN_URLS` with local development defaults, and `server/test/config.test.js` covers defaults, parsing, invalid startup failure cases, HTTP and Socket.IO CORS enforcement for local and `poc.shipri.app` origins, secret-free POC staging Compose files (`docker-compose.prod.yml` and `docker-compose.yml`), and reverse-proxy routing/header checks in `Caddyfile` and `client/nginx.conf`.
* `server/test/health.test.js` verifies `GET /health` status (`200`), `Cache-Control: no-store`, active room count reflection, and absence of room IDs, socket IDs, ICE config, or secret leakage.
* `server/src/room-id.js` and `server/test/room-id.test.js` cover CSPRNG room ID generation (`crypto.randomBytes(2)`), canonical `ship-[a-f0-9]{4}` validation, and `room:join`/`signal:forward` payload error handling.
* `server/test/room-create.test.js` covers CSPRNG peer ID generation, `room:create` payload validation, canonical `room:created` (`offerer`) responses, Socket.IO room joining, active-room uniqueness, `INVALID_PAYLOAD` validation, and `UNAUTHORIZED` duplicate membership rejection.
* `server/test/room-join.test.js` covers second-peer `room:join` (`answerer`), `peer:joined` notifications, replacement joins after disconnect from either peer position, `ROOM_NOT_FOUND`, `ROOM_FULL`, `UNAUTHORIZED` duplicate membership rejection, and error precedence.
* `server/test/room-leave.test.js` covers `validateRoomLeavePayload`, explicit either-peer `room:leave`, `peer:left` (`reason: "leave"`), replacement joins after leave, repeated and unauthorized leave errors, error precedence, and immediate empty-room deletion.
* `server/test/room-disconnect.test.js` covers either-peer disconnect notifications (`reason: "disconnect"`), Socket.IO room removal, chained replacement joins with the remaining peer as next `offerer`, unaffiliated disconnects, immediate empty-room cleanup, reverse socket-to-room index consistency across valid and rejected transitions, and O(1) disconnect lookup without scanning unrelated active rooms.
* `server/test/signal-forward.test.js` covers bidirectional `signal:forward`/`signal:receive` relay, replacement-peer relay, opaque `signalData` pass-through without inspection, logging, or mutation, unauthorized sender rejection (`UNAUTHORIZED`), missing-peer errors (`PEER_UNAVAILABLE`), unknown/deleted room handling, and error precedence.
* `server/test/ice-get.test.js` covers `validateIceGetPayload`, `resolveDevelopmentIceServers`, development-only STUN `ice:credentials` responses, absence of TURN credentials/secrets, `UNAUTHORIZED` and `SERVER_BUSY` handling, and error precedence.
* `server/src/smoke-check.js` (`npm run smoke:staging`) and `server/test/smoke-check.test.js` cover secret-free staging smoke check config validation, HTTPS/WSS enforcement, `/health` status/headers/CORS/payload verification, WebSocket `room:create` -> `room:created` -> `room:leave` cleanup, and non-zero CLI failure behavior.
* Integration tests start isolated signaling server instances on an operating-system-assigned port (`127.0.0.1:0`), verify HTTP `/health` and Socket.IO connectivity, and close both client and server resources after each test.

The active frontend prototype test foundation is installed in `client/` and documented in Subsection `1.3`.

### 1.3. Frontend Prototype Test Contract (Part 2 Foundation vs. Part 3 Expansion)

The frontend prototype test foundation is installed in `client/` and follows the frozen POC contract in `frontend_prototype_plan.md` Section `4`, distinguishing isolated unit mocking from live Backend POC integration:

* **Active `client/` Vitest Setup**:
  * `client/package.json` declares `engines.node: "^20.19.0 || ^22.12.0 || >=24.0.0"`, matching the supported runtime intersection of Vite (`^5.3.1`) and Vitest (`^3.2.4`).
  * Run a clean install with `cd client && npm ci`.
  * Run the frontend unit suite once (`vitest run`) with `cd client && npm test`; Vitest discovers test files under `client/test/` without a separate configuration file.
  * Verify the Vite production bundle with `cd client && npm run build`.
  * `client/test/helpers/mock-socket.js` exports `createMockSocket` and `createMockSocketFactory` to simulate Socket.IO connection lifecycle (`connect`, `disconnect`, `connect_error`), inbound server events, outbound emits, and listener cleanup without a live backend.
  * `client/test/foundation.test.js` verifies the Socket.IO mock helpers and baseline `App` shell rendering (`react-dom/server` `renderToStaticMarkup`) in Vitest without a browser.
  * `client/src/signaling/socket-client.js` isolates `VITE_SIGNALING_URL` validation and safe non-localhost `https:` same-origin fallback (`resolveSignalingUrl`), secret-redacting event normalization (`sanitizeTextValue`, `sanitizeEventPayloadSummary`, `normalizeSignalingEvent`), and Socket.IO lifecycle/subscription/cleanup management (`createSignalingClient`) outside React rendering (`client/src/App.jsx`).
  * `client/test/socket-client.test.js` covers signaling URL resolution and validation, event normalization and redaction of SDP/ICE/TURN/fragment/token/file-metadata fields without console logging, connection/subscription/outbound-action/error/disposal lifecycles, and side-effect-free `App` rendering without direct `socket.io-client` imports.
  * `client/src/prototype/diagnostic-state.js` provides diagnostic shell state helpers (`createInitialPrototypeState`, `sanitizeLogEntry`, `appendSanitizedLogEntry`, `clearEventLog`, `applyConnectionStatus`, `applyRoomCreated`, `applyRoomJoined`, `applyPeerJoined`, `applyPeerLeft`, `applyLocalRoomLeave`, `applyIceRequestStarted`, `applyIceCredentials`, `applyRoomError`, `applyWebRtcState`, `applyDiagnosticChannelState`, `clearLastError`, `shouldClearDraftRoomInput`, `recoverErrorState`, `resetRoomMembership`, `applySignalingServerEvent`, `bindSignalingClient`, and `createRoomLifecycleActions`), reusing the redaction helpers from `client/src/signaling/socket-client.js` for the diagnostic status grid (`connectionStatus`, `roomId`, `peerState`, `entryRole`, `negotiationDuty`, `lastError`), `iceDiagnostics` summary state, optional `webrtc` signaling state, optional `diagnosticChannel` state, and chronological `eventLog` rendered in `client/src/App.jsx`.
  * `client/src/prototype/ice-diagnostics.js` provides development ICE configuration helpers (`createInitialIceDiagnosticsState`, `summarizeIceServers`, and `validateIceCredentialsPayload`) that validate Backend POC STUN-only `ice:credentials` payloads, reject malformed, mismatched, TURN, or credential-bearing payloads with `INVALID_ICE_CREDENTIALS`, and expose redacted server-entry/endpoint counts and schemes without leaking URLs or secrets.
  * `client/src/prototype/webrtc-harness.js` exports `ICE_GATHERING_STALL_TIMEOUT_MS` (`5000`), `createInitialWebRtcState`, and `createWebRtcHarness` to coordinate equal-peer `RTCPeerConnection` signaling (immediate SDP forwarding after `setLocalDescription()`, bidirectional trickle ICE, early remote candidate queuing and ordered flush after `setRemoteDescription()`, 5-second non-blocking ICE gathering stall diagnostics, `"shipri-diagnostic"` `RTCDataChannel` hooks with cleanup and `onmessage` clearing on teardown, `peer:left` teardown and generation invalidation, replacement-peer negotiation, and strict `peerId`/generation filtering of stale events).
  * `client/src/prototype/diagnostic-channel.js` exports `DIAGNOSTIC_CHANNEL_LABEL`, `MAX_DIAGNOSTIC_TEXT_LENGTH`, `createInitialDiagnosticChannelState`, `validateDiagnosticText`, and `createDiagnosticChannelController` to manage bidirectional `ping`/`pong` RTT measurement and sanitized short `text` exchange over the `"shipri-diagnostic"` `RTCDataChannel` from either equal peer with channel detachment, error isolation, and generation-safe cleanup.
  * `client/test/helpers/mock-webrtc.js` exports `createMockDataChannel`, `createMockPeerConnection`, and `createMockPeerConnectionFactory` to simulate deferred SDP offers/answers/descriptions, trickle ICE candidate events, `InvalidStateError` rejection when adding candidates before `remoteDescription`, data channel states, and close cleanup without browser WebRTC engines.
  * `client/src/prototype/room-errors.js` defines stable POC error descriptors (`POC_ROOM_ERROR_DESCRIPTORS`), client diagnostic validation descriptors including `INVALID_ICE_CREDENTIALS`, code-based resolution with `UNKNOWN_ERROR` fallback (`resolveRoomErrorDescriptor`), and malformed/validation scenario presets (`MALFORMED_TEST_SCENARIOS`, `runValidationScenario`) dispatched via `emitRaw` with secret redaction.
  * `client/test/diagnostic-shell.test.js` covers default diagnostic state initialization, side-effect-free `App` rendering (`renderToStaticMarkup`) for status fields, empty log state, and `Clear Log`, chronological oldest-to-newest append ordering, clearing the log without dropping connection/room/peer/error state, signaling status/event stream binding, and redaction of SDP, ICE candidate, TURN secret, URL `#key=` fragment, auth token, and private file-transfer fields.
  * `client/test/room-lifecycle.test.js` covers first-peer room creation (`creator` / `offerer`), second-peer joining (`joiner` / `answerer`), `peer:joined`, either-peer explicit `room:leave` resets, `peer:left` (`reason: "leave" | "disconnect"`) transitions keeping the remaining peer in `waiting_for_peer` with `offerer` promotion for replacement peers, socket `disconnect` room reset preserving sanitized `eventLog`, clean `bindSignalingClient` teardown, and `App` static markup rendering for `Create Room`, `Join Room`, `Leave Room`, `Entry Role` (entry history only), and `Negotiation Duty` (signaling-only) without file-transfer role labels.
  * `client/test/room-errors.test.js` covers `resolveRoomErrorDescriptor` for all 7 stable POC `room:error` codes (`ROOM_NOT_FOUND`, `ROOM_FULL`, `INVALID_ROOM_ID`, `INVALID_PAYLOAD`, `UNAUTHORIZED`, `PEER_UNAVAILABLE`, `SERVER_BUSY`), `CONNECT_ERROR`, and `UNKNOWN_ERROR` fallback (branching strictly on `code` rather than `message`), `MALFORMED_TEST_SCENARIOS` and `runValidationScenario` dispatch via `emitRaw` without crashing or leaking secrets, `peer:left` / socket `disconnect` / `connect_error` handling, selective error recovery (`clearLastError`, `recoverErrorState`, `shouldClearDraftRoomInput`) preserving active room membership and sanitized `eventLog`, and `App` static markup rendering for structured `Last Error` diagnostics, `Clear Error`, disconnect notices, and `Validation & Error Scenarios` controls.
  * `client/test/ice-diagnostics.test.js` covers `summarizeIceServers` and `validateIceCredentialsPayload` for valid Backend POC STUN-only `ice:credentials` payloads, rejection of malformed, mismatched-room, invalid-URI/port/scheme, TURN, and credential/secret-bearing payloads with `INVALID_ICE_CREDENTIALS` and zero secret leakage, `requestIce` and `bindSignalingClient` lifecycle transitions (`idle`, `loading`, `ready`, `invalid`, `error`) plus `room:leave` / socket `disconnect` resets, server failure handling (`SERVER_BUSY`, `UNAUTHORIZED`, `ROOM_NOT_FOUND`) with selective recovery, and `App` static markup rendering for the `ICE Configuration Diagnostics` panel and `Request ICE Config` controls.
  * `client/test/webrtc-harness.test.js` covers baseline 6-key compatibility when `webrtc` is omitted, full offerer/answerer handshake with immediate SDP forwarding before ICE completion and bidirectional trickle ICE, early remote candidate queuing and ordered flush after `setRemoteDescription()`, delayed ICE gathering surfacing `stalledGathering` at `5000ms` without delaying SDP delivery and continuing late candidate trickling, `peer:left` mid-negotiation teardown (closing `RTCPeerConnection`, clearing timers, aborting unresolved async operations), stale `peerId`/generation filtering, promoted-joiner replacement negotiation, pending offer buffering until `ice:credentials` arrives, `room:leave` / socket `disconnect` resets, and `App` static markup rendering for the `WebRTC Signaling Harness` panel without instantiating `RTCPeerConnection`.
  * `client/test/diagnostic-channel.test.js` covers two-peer `"shipri-diagnostic"` channel creation and acceptance via `createWebRtcHarness`, bidirectional `ping`/`pong` RTT measurement and short `text` exchange initiated by either `offerer` or `answerer` without Socket.IO emission, `validateDiagnosticText` whitespace/length validation and secret redaction, error isolation for closed channels, malformed inbound frames, throwing `send()` calls, and channel `error` events, `channel.onmessage` cleanup and late-message suppression across detach, channel replacement, `peer:left`, `room:leave`, `disconnect`, and `dispose`, `diagnostic-state.js` compatibility, and `App` static markup rendering for the `Diagnostic Data Channel` panel.
  * `client/test/staging-prototype.test.js` covers `resolveSignalingUrl` and `createSignalingClient` non-localhost `https:` same-origin fallback (`locationOrigin` / `fallbackOrigin` / `window.location.origin`), localhost/non-HTTPS guardrails and explicit `VITE_SIGNALING_URL` override, `client/Dockerfile` (`ARG VITE_SIGNALING_URL=https://poc.shipri.app` and `ENV VITE_SIGNALING_URL=$VITE_SIGNALING_URL` before `RUN npm run build`), secret-free `docker-compose.prod.yml` and `docker-compose.yml` `VITE_SIGNALING_URL` build-arg configuration without host `5001` bindings or default `coturn`, and a full two-remote-peer staging prototype integration flow (`https://poc.shipri.app`, `room:create`, `room:join`, STUN-only `ice:credentials`, offer/answer + trickle ICE, `"shipri-diagnostic"` bidirectional `ping`/`pong` + short `text`, `App` markup rendering, sanitized `eventLog` verification without leaked SDP/ICE/secrets, and clean `room:leave` teardown).
  * `client/test/prototype-foundation-gate.test.js` covers the integrated `FP-G1` prototype foundation acceptance matrix standalone inside `client/` without importing `server/` modules: canonical `ship-[a-f0-9]{4}` room create, second-peer join, third-peer rejection (`ROOM_FULL`), creator and joiner explicit `room:leave` and unexpected `disconnect` with remaining-peer `offerer` promotion, replacement-peer join (`Peer C` / `Peer D`) with incremented negotiation generations and stale `peerId`/generation filtering, all `7` stable `room:error` codes (`ROOM_NOT_FOUND`, `ROOM_FULL`, `INVALID_ROOM_ID`, `INVALID_PAYLOAD`, `UNAUTHORIZED`, `PEER_UNAVAILABLE`, `SERVER_BUSY`), `UNKNOWN_ERROR` fallback, `MALFORMED_TEST_SCENARIOS` presets, `INVALID_ICE_CREDENTIALS`, selective error recovery preserving active room state and sanitized logs, STUN-only `ice:credentials` validation, early trickle ICE candidate queuing and ordered flush after `setRemoteDescription()`, `5000ms` non-blocking gathering bound, bidirectional `"shipri-diagnostic"` `ping`/`pong` and short `text` exchange initiated by both `offerer` and `answerer`, and zero leaked SDP strings, ICE candidates, TURN secrets, `#key=` fragments, tokens, or file metadata across UI markup and sanitized logs.
* **Mocking Boundary (`Unit vs. Live POC`)**: `client/` unit tests (`FP-1` onward) isolate UI rendering, event-log sanitization, state transitions, and WebRTC/Socket.IO wrappers behind deterministic Socket.IO (`client/test/helpers/mock-socket.js`) and `RTCPeerConnection` mocks without requiring a live backend. Conversely, prototype harness verification (`FP-2` through `FP-G1`) runs locally and on `https://poc.shipri.app` against the real Backend POC without mocks.
* **Part 2 POC Foundation Test Coverage (`FP-1` to `FP-G1`)**:
  * Consumed Socket.IO lifecycle (`connect`, `disconnect`, `connect_error`) and sanitization of logged events, room IDs, ICE summaries, and errors (never logging raw SDP blobs, credentials, or secrets).
  * Equal-peer room controls and state transitions (`unaffiliated`, `waiting_for_peer`, `connected`), `creator`/`joiner` entry roles vs. signaling-only `offerer`/`answerer` duty, `peer:joined`, `peer:left` (`reason: "leave" | "disconnect"`), replacement-peer `offerer` promotion, and local WebRTC teardown on leave or disconnect.
  * Stable `room:error` code handling and precedence scenarios (`INVALID_PAYLOAD`, `INVALID_ROOM_ID`, `ROOM_NOT_FOUND`, `UNAUTHORIZED`, `ROOM_FULL`, `PEER_UNAVAILABLE`, `SERVER_BUSY`) preserving valid membership state on rejected requests.
  * Development STUN-only `ice:get` / `ice:credentials` validation, bidirectional SDP offer/answer and trickle ICE forwarding (`signal:forward` / `signal:receive`), `"shipri-diagnostic"` `RTCDataChannel` setup, and bidirectional `ping` / `pong` / short `text` messages initiated by either peer.
* **Deferred Scope Beyond Part 2 Foundation**:
  * **Part 3 Prototype Expansion (`FP-5` to `FP-6`)**: tests room authorization tokens, dynamic TURN credentials, candidate-pair summaries without credential leakage, and selectable `iceTransportPolicy: "all" | "relay"` forced-TURN diagnostics.
  * **Part 4 Final Product (`frontend_development_plan.md`)**: covers E2EE key derivation, encrypted shared file board state, bounded-memory chunking, disk persistence, and Playwright E2E transfer checks (Section `3`).

---

## 2. Integration Testing (Signaling Protocol)

We must test that the Signaling Server correctly handles its documented room states and errors without spinning up full browsers. Timeout, rate-limit, and production authorization scenarios are added with the production backend and are not Backend POC requirements.

* **Approach**: Use real `socket.io-client` connections against an in-process test server when possible. Socket mocks may be used only for narrow unit tests.
* **Contract Source**: `signaling_protocol_spec.md` defines the canonical Socket.IO event and payload schemas. Backend POC tests must assert the documented POC contract rather than implementation-private room state.
* **Backend POC Contract Test Scenarios**:
  * **Event Payload Shapes**: Verify `room:create`, `room:created`, `room:join`, `room:joined`, `peer:joined`, `room:leave`, `peer:left`, `signal:forward`, `signal:receive`, `ice:get`, `ice:credentials`, and `room:error` use the documented payload schemas.
  * **Canonical Naming**: Verify room identifiers appear only as `roomId` in Socket.IO payloads; `room_id` is rejected or absent from all successful responses.
  * **Single Membership**: Verify one socket cannot create or join a second Shipri room while it has an active room membership.
  * **Lifecycle Transitions**: Verify no-room to one-peer creation, one-peer to two-peer join, two-peer to one-peer leave or disconnect, replacement-peer join, and one-peer to deleted-room cleanup.
  * **Room Capacity**: Create a room as Peer A, join with Peer B, and reject Peer C with `ROOM_FULL`.
  * **Peer Disconnect**: Disconnect either connected peer, emit `peer:left` with `reason: "disconnect"` to the remaining peer, keep the remaining peer in the room, and delete the room only after it becomes empty.
  * **Explicit Leave**: Emit `room:leave`, notify the remaining peer with `peer:left` and `reason: "leave"`, and remove an empty room after the final peer leaves.
  * **Negotiation Duties After Leave**: Verify the remaining peer becomes the next offerer and a replacement peer joins as answerer, regardless of which original peer left.
  * **Stable Error Matrix**: Verify each client event returns the documented first matching `INVALID_PAYLOAD`, `INVALID_ROOM_ID`, `ROOM_NOT_FOUND`, `UNAUTHORIZED`, `ROOM_FULL`, `PEER_UNAVAILABLE`, or `SERVER_BUSY` error.
  * **Error Atomicity**: Verify `room:error` is emitted only to the requesting socket and failed operations do not change room or socket membership.
  * **Repeated Leave**: Verify a repeated leave returns `UNAUTHORIZED` while another peer keeps the room active, or `ROOM_NOT_FOUND` after the final peer's first leave deletes the room.
  * **Signaling Relay**: Relay opaque `signalData` bidirectionally through `signal:forward` and `signal:receive` only between active room members without inspecting or mutating the payload.
  * **Development ICE**: Emit `ice:get` with `roomId` from an active room member and receive `ice:credentials` with documented STUN-only `iceServers`; verify the POC response contains no TURN URLs, `username`, `credential`, `credentialType`, `TURN_SHARED_SECRET`, or production secret material.
  * **Sanitization**: Emit `room:join` with malicious payloads (for example SQL injection strings or path traversals as room IDs) and verify the server rejects the input with a stable `room:error` code.
  * **POC Boundaries**: Verify POC tests do not require deferred production behavior such as access tokens, TTL cleanup, rate limits, dynamic TURN credentials, Redis, or persistent storage.

---

## 3. End-to-End (E2E) Testing (The Core QA Pillar)

To verify actual WebRTC P2P transmission, we automate interactions between two distinct Playwright browser contexts against live local signaling, Vite client hosting, and ephemeral STUN/TURN infrastructure. The approved `@playwright/test` devDependency and `"test:e2e": "playwright test"` script are configured in `client/package.json`.

* **Local Setup & Execution**:
  * Install client dependencies (`cd client && npm ci`) and download the Chromium browser binary (`npx --prefix client playwright install chromium`).
  * Run the Chromium peer-room E2E suite with `npm --prefix client run test:e2e`.
  * Playwright specs use the `client/e2e/*.e2e.js` naming convention configured in `client/playwright.config.js` (`testDir: './e2e'`, `testMatch: /.*\.e2e\.js$/`) so `npm --prefix client test` (`vitest run`) continues running unit/integration tests independently.
* **Isolated Harness & Zero-Fixture Stubs (`FF-8` / `[58]`, `[59]`)**:
  * `client/e2e/helpers/peer-room-harness.js` spins up an ephemeral RFC 5389/5766 local UDP STUN and HMAC-SHA1 TURN relay server (`client/e2e/helpers/local-turn-server.js` with a per-run CSPRNG secret), a production-configured `createSignalingServer` instance with HTTP/Socket.IO zero-knowledge audit listeners, a per-run Vite server (dev or compiled bundle preview), isolated Playwright browser contexts, and `dropActiveRoomPeerTransport` for loopback network-drop simulation.
  * `client/e2e/helpers/deterministic-files.js` synthesizes virtual files directly in memory (`createDeterministicBytes`, `attachInputFile`, `dropVirtualFile`, `computeSha256Hex`, `computeStreamingDigestHex`) without committing private fixtures.
  * `client/e2e/helpers/persistence-stub.js` installs isolated per-context stubs for `window.showSaveFilePicker()`, `navigator.clipboard`, `navigator.storage.estimate()`, and optional `missing-picker` / `insecure-context` capability states.
  * `client/e2e/setup-smoke.e2e.js` verifies two isolated Chromium contexts exchanging deterministic files through the persistence stub.
  * `client/e2e/shared-board-and-transfers.e2e.js` covers both equal peers advertising files, `#key=` fragment stripping, save-dialog cancellation, click downloads with byte-for-byte SHA-256 verification, board removal, simultaneous opposite-direction transfers, independent pause/resume, and isolated transfer cancellation.
  * `client/e2e/resilience-turn-and-privacy.e2e.js` covers signaling/auth/capacity errors (`INVALID_ROOM_ID`, `ROOM_NOT_FOUND`, `UNAUTHORIZED`, `ROOM_FULL`), unsupported-browser blocking before `DOWNLOAD_REQUEST`, mid-transfer network interruption with offline board convergence and epoch-rotating resume, forced TURN (`iceTransportPolicy: "relay"`), and HTTP/Socket.IO backend zero-knowledge auditing.
  * `client/e2e/nearby-and-lan-telemetry.e2e.js` verifies opt-in Nearby default-hidden state, `Visible on this network` toggle, one-click keyless join via `Rooms on this network`, auto-hide once occupied, `Local LAN P2P` path badge rendering on `host` <-> `host` loopback connections, matching visual safety fingerprints, SHA-256 E2EE transfer integrity, and `>= 64 MiB` `high_throughput` transfers staying within the `<= 16 MiB` buffer ceiling and `< 32 MiB` heap delta via `installBufferTelemetry`.
* **Documented Browser Limitations**:
  * Chromium supports the verified `window.showSaveFilePicker()` direct-to-disk MVP path tested with `--use-fake-ui-for-media-stream`, `--use-fake-device-for-media-stream`, and `--disable-features=WebRtcHideLocalIpsWithMdns`.
  * Firefox and WebKit lack `window.showSaveFilePicker()` and therefore only validate unsupported-browser guidance and blocked `DOWNLOAD_REQUEST` behavior until Service Worker or IndexedDB fallbacks are separately approved.

### 3.1. E2E Test Flow Diagram

```mermaid
sequenceDiagram
    participant TestRunner as Playwright Test Runner
    participant BrowserA as Peer A
    participant BrowserB as Peer B

    Note over TestRunner: 1. Launch Browser A & Browser B
    TestRunner->>BrowserA: Open shipri.app
    Note over BrowserA: 2. Generate 50MB virtual file in RAM
    TestRunner->>BrowserA: Add virtual file to shared board
    BrowserA-->>TestRunner: Read generated Room URL from input box
    TestRunner->>BrowserB: Open Room URL (with E2EE hash key)
    TestRunner->>BrowserB: Click remote file and choose save target
    Note over BrowserA: Streams requested encrypted chunks
    Note over BrowserB: Receives chunks and saves to disk
    BrowserB-->>TestRunner: Transfer Completed Event
    Note over TestRunner: 5. Compare SHA-256 of downloaded file<br/>with original file. Verify they match.
```

### 3.2. Playwright Configuration Reference (`client/playwright.config.js`)
For WebRTC testing, `client/playwright.config.js` configures single-worker isolated execution and launches Chromium with flags that preserve local ICE candidates and suppress media prompts:
```javascript
import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  testMatch: /.*\.e2e\.js$/,
  fullyParallel: false,
  workers: 1,
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        launchOptions: {
          args: [
            '--use-fake-ui-for-media-stream',
            '--use-fake-device-for-media-stream',
            '--disable-features=WebRtcHideLocalIpsWithMdns',
          ],
        },
      },
    },
  ],
});
```

---

## 4. Network Emulation & NAT Traversal Testing

To ensure the application performs well on poor networks and successfully falls back to TURN when direct P2P is blocked:

### 4.1. Simulating Symmetric NAT (Force TURN)
During development and CI, we must prove that the TURN server is functional and that the client gracefully falls back to it.
* **Test Method**: In Playwright (`client/e2e/resilience-turn-and-privacy.e2e.js`) and unit harness tests (`client/test/nat-turn-diagnostics.test.js`), direct STUN/host paths are bypassed via `iceTransportPolicy: "relay"`.
* **Implementation**: The E2E harness starts `client/e2e/helpers/local-turn-server.js` with per-run ephemeral HMAC-SHA1 credentials and wraps `RTCPeerConnection` with `iceTransportPolicy: "relay"` (`forceTurnRelay: true`), forcing 100% of WebRTC traffic through the TURN server.
* **Verification**: Verify that bidirectional transfers complete with byte-for-byte SHA-256 matches, TURN allocations/relayed bytes advance (`relayedBytesOut > 0`, `relayedBytesIn > 0`), and the client UI displays the `TURN Relay` indicator (`aria-label="TURN relay active"`).

### 4.2. Network Interruption & Resumption (Robustness Test)
* **Test Method** (`client/e2e/resilience-turn-and-privacy.e2e.js` and `client/test/reconnection-and-resume.test.js`):
  1. Start an active multi-chunk encrypted file transfer with slow persistence writes.
  2. Mid-stream, drop peer connectivity (`context.setOffline(true)` plus loopback Socket.IO transport close).
  3. Verify active/paused transfers enter `Paused (reconnecting)` while local and remote board mutations happen offline.
  4. Restore connectivity (`context.setOffline(false)`) so signaling auto-rejoins with preserved room keys.
  5. **Verification**: Verify that the encrypted board converges, transfers rotate to the next cryptographic epoch (`RESUME_REQUEST` / `RESUME_ACCEPTED`), and the completed file matches its original SHA-256 chain byte-for-byte.

---

## 5. Prototype NAT & Forced-TURN Diagnostic Coverage (`FP-5` and `FP-6`)

* **Unit & Harness Verification (`client/test/nat-turn-diagnostics.test.js`)**:
  * Exercises selectable `iceTransportPolicy` modes (`"all"` and `"relay"`) across both `offerer` and `answerer` peer connections.
  * Verifies `extractCandidateType` (`host`, `srflx`, `prflx`, `relay`) and `inspectSelectedPathFromStats` (`direct` vs `relay`, `RELAY_BANDWIDTH_WARNING`) never store, display, or log IP addresses, ports, TURN `username`/`credential` strings, or `TURN_SHARED_SECRET`.
  * Confirms bidirectional `"shipri-diagnostic"` `ping`/`pong` and `text` exchanges succeed in both direct (`"all"`) and forced-TURN (`"relay"`) modes.
* **Prototype Full-Backend Acceptance Suite (`client/test/prototype-backend-acceptance.test.js`)**:
  * Verifies HKDF `shipri-room-auth-v1` room authorization (`authVerifier` / `authToken`), unauthorized join and third-peer `ROOM_FULL` precedence, non-member signaling/ICE/leave isolation, `RATE_LIMITED` and `SERVER_BUSY` handling, leave/disconnect replacement and TTL expiry cleanup, direct and forced-TURN bidirectional diagnostic exchanges, zero secret leakage, and disk-to-manifest completeness of `PROTOTYPE_ONLY_MODULES`.

---

## 6. Full Backend Acceptance Gate Coverage (`BE-7`)

* **Integrated Backend Gate Suite (`server/test/backend-acceptance-gate.test.js`)**:
  * Validates `GET /health`, `GET /ready` (`200` healthy vs `503` when `REQUIRE_TURN=true` lacks valid configuration or during shutdown), and privacy-safe aggregate `GET /metrics` (`activeRoomsCount`, `maxRooms`, `roomsCreatedTotal`, `roomsExpiredTotal`, `errorsByCode`) asserting zero user tracking, room IDs, socket IDs, client IPs, tokens, or secrets.
  * Exercises end-to-end authorized signaling (`REQUIRE_ROOM_AUTH=true`), `TRUST_PROXY` per-IP rate limiting (`RATE_LIMITED`), `MAX_ROOMS` capacity (`SERVER_BUSY`), HMAC-SHA1 TURN credential generation and expiry verification (`verifyTurnCredential`), idle TTL expiration cleanup, idempotent graceful `close()` teardown, `SIGTERM`/`SIGINT` wiring in `server/src/index.js`, and secret-free deployment config invariants.

---

## 7. Final Frontend Frozen Architecture Test Contracts (`FF-0`)

All Part 4 implementation tickets (`FF-1` through `FF-8`) MUST include unit and/or browser tests proving compliance with the contracts frozen in `security_e2ee_spec.md`, `p2p_data_protocol_spec.md`, and `ui_ux_flow_spec.md`:

1. **Key & Room Authorization Separation**: verify `#key=` generation, `window.history.replaceState` stripping, tab-scoped `sessionStorage` reload recovery and wipe on `room:leave`/reset/terminal error, and HKDF domain separation across `shipri-room-auth-v1`, `shipri-board-metadata-v1`, `shipri-control-v1`, and per-transfer-epoch `shipri-file-chunks-v1`.
2. **Canonical Control & Metadata Codecs**: verify unpadded `base64url` `FILE_ADVERTISE` (`encryptedMetadata: { iv, ciphertext }`) and authenticated `ControlEnvelope` AEAD round-trips, AAD tampering rejection, and fail-closed schema validation.
3. **Epoch-Safe 52-Byte Binary Framing**: verify deterministic 52-byte header encoding/decoding as AES-GCM AAD, unique `(roomId, transferId, direction, epoch)` keys across simultaneous transfers with identical `chunkIndex` values, epoch increment before resume chunk reuse, and fail-closed rejection on header/tag/direction/epoch tampering.
4. **Cumulative `FLOW_CREDIT` & Cross-Channel Safety**: verify `FLOW_CREDIT.maxPlaintextOffsetExclusive` limits (`2 MiB` initial/in-flight window, `512 KiB` grant step, `4 MiB` max queued bytes), independent `bufferedAmount` (`1 MiB` high / `256 KiB` low) backpressure, monotonic `sequence` enforcement ignoring duplicate/stale/reordered credits, independent `TRANSFER_PAUSE`/`TRANSFER_RESUME`, safe handling of out-of-order `shipri-control` vs. `shipri-binary` arrivals, and deterministic `DOWNLOAD_REJECTED` (`reason: "BUSY"`) on second same-direction download requests.
5. **Execution & Worker Boundaries**: verify main-thread `RTCPeerConnection` and tested main-thread `RTCDataChannel` compatibility path, zero-copy transferable `ArrayBuffer` handoffs (`byteLength === 0` after transfer), and generation-scoped disposal rejecting late events from replaced connections.
6. **Persistence & Backend Exclusion**: verify synchronous `showSaveFilePicker()` invocation preserving user activation, pre-evaluated capability/storage checks, unsupported-browser messaging without sending `DOWNLOAD_REQUEST`, and zero board state, filenames, sizes, requests, keys, or chunks ever emitted over Socket.IO or logged.

---

## 8. Final Frontend Release Gate Evidence (`FF-8`)

* **Compiled Production Bundle Gate (`client/e2e/release-gate.e2e.js`)**:
  * Verifies the compiled Vite bundle excludes legacy prototype symbols (`Diagnostic Prototype Shell`, `Sender Mode`, `Receiver Mode`) and bundles `chunk-crypto.worker-*.js` cleanly without unresolved `../crypto/` relative imports after switching `client/src/workers/chunk-worker-client.js` to static `new Worker(...)`.
  * Passes bidirectional shared-board sync and SHA-256 verified file transfers on the compiled bundle in both Direct P2P (`Direct P2P`) and forced-TURN (`iceTransportPolicy: "relay"`, `TURN Relay` badge, verified local TURN relay byte counters) modes.
  * Verifies accessibility landmarks (`main`, `role="status"`, `aria-live="polite"`, labeled controls), `Enter` keyboard file picking on the dropzone, `Escape` closing `#room-qr-panel` with focus restoration to the QR toggle button (`aria-controls="room-qr-panel"`), and zero horizontal overflow across `1280x800`, `768x1024`, and `375x667` viewports.
  * Streams a `64 MiB` (`1024`-chunk) virtual file through the compiled Dedicated Worker with O(1)-stub digest verification, confirming `throughputMBps > 0.5`, bounded Chromium `JSHeapUsedSize` growth (`< 32 MiB` delta on both peers, `< 50%` of payload), bounded Worker in-flight buffers (`peakWorkerInFlightBytes <= 4 MiB` across `>= 1024` crypto requests per peer) and `RTCDataChannel` queued bytes (`peakChannelBufferedBytes <= 4 MiB`), pre-request blocking for insufficient storage (`storageQuotaBytes`), and complete `sessionStorage` room-key wipe on `Leave Room`.
  * Confirms `/health`, `/ready`, `/metrics`, HTTP requests, Socket.IO events, and console/page error collectors observe zero room `#key=` fragments, filenames, file sizes, hashes, or board/transfer protocol messages.
