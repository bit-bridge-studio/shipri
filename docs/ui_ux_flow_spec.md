# UI/UX Screens & Client States Specification (Shipri)

Shipri presents a two-peer room with an encrypted shared file board (`FF-0`). There are no permanent sender and receiver screens. Both connected members are equal peers who may add local files and download remote files independently.

---

## 1. Room Entry & Key Lifecycle

### Create room
The creating peer generates ephemeral ECDH P-256 and ML-KEM-768 keypairs and sends only `creatorPublicKeyJwk` through `room:create`. The waiting room displays a clean share URL (`https://shipri.app/K7M9P`) and an offline QR code. No room master key exists until a second peer joins.

### Join room
The joining peer opens the clean link or enters the five-character code. Entry trims whitespace and uppercases the code. The browser generates its own ephemeral ECDH P-256 keypair and sends only `joinerPublicKeyJwk` through `room:join`. After the hybrid ML-KEM-768 exchange, both peers derive the same 32-byte room master key locally with transcript-bound HKDF-SHA256 (`salt: SHA-256(transcript)`, `info: "shipri-hybrid-p256-mlkem768-v2"`) and enter the encrypted room without a key fragment or prompt.

* Creator and joiner labels and `offerer`/`answerer` negotiation duties are never shown as transfer roles.
* Entering or creating a room synchronizes the browser address bar to `/<CODE>` via `history.replaceState` without storing key material in the URL; leaving a room or encountering a terminal room error (`ROOM_NOT_FOUND`, `UNAUTHORIZED`, `ROOM_FULL`) resets the address bar to `/`.
* On page reload, an active `/<CODE>` path attempts automatic rejoin (retrying transient `SERVER_BUSY` responses while a remaining peer finishes `room:rekey`), whereas an expired solo waiting room surfaces the not-found alert and resets the URL to `/` to prevent reload loops.
* Leaving the room (`room:leave`), resetting the session, or encountering a terminal room error (`ROOM_NOT_FOUND`, `UNAUTHORIZED`, `ROOM_FULL`) immediately clears the room key from memory and `sessionStorage`.
* When a peer leaves, the waiting creator clears the old key, generates a fresh ephemeral keypair, and sends `room:rekey` before admitting a replacement peer.

---

## 2. Shared File Board

The main screen contains:

* room connection state (`waiting_for_peer`, `connected`, `reconnecting`), direct vs. relayed (`TURN`) indicator with relay bandwidth notice when relayed, and a compact non-blocking E2EE safety fingerprint pill (`client/src/crypto/safety-fingerprint.js`) rendered in the room header once `peerReady` is active (with an accessible toggleable verification popover explaining out-of-band comparison, clearing immediately on peer disconnect, leave, or rekey);
* clickable five-character room code copy button (`Copy room code <CODE>` with inline `Copied` feedback), copy-link, conditional native `Share` button (`navigator.share` when supported, ignoring `AbortError`), and offline browser QR controls (`client/src/ui/qr-code.js`, `client/src/ui/RoomBoardApp.jsx`, `client/src/ui/room-board-controller.js`) copying or encoding the clean `/<CODE>` URL locally on demand; when `navigator.clipboard.writeText` is unavailable or rejected, a non-destructive read-only selectable fallback bar appears instead of failing silently;
* room entry controls normalizing typed five-character codes (trimming whitespace and uppercasing while preserving pasted URLs via `normalizeJoinInputValue`) and supporting either canonical `K7M9P` room IDs or clean invite URLs without `#key=` (`parseRoomEntryInput`);
* a compact entry-screen summary footer (`entry-seo-footer`) rendered only on `/` (while `!roomId`) alongside `<noscript>` metadata, while active room sessions dynamically apply `<meta name="robots" content="noindex, nofollow">` so ephemeral `/<CODE>` rooms stay out of search indexes;
* a keyboard-accessible drag-and-drop dropzone (`tabIndex={0}`, `Enter`/`Space`) and file picker available to either peer at any time;
* cards for local files (`Shared by you`) with `Remove` action;
* cards for decrypted remote files (`Available from peer`) with `Download` action and pre-evaluated browser capability/limit status;
* independent transfer progress rows for outgoing and incoming transfers with unified binary byte units (`B`, `KiB`, `MiB`, `GiB`, `TiB` via `formatBinaryBytes` in `capability-limits.js`) and a `Clear finished` button whenever completed, cancelled, failed, or rejected rows exist.

File metadata (`fileName`, `fileSize`, `fileType`) is displayed only after local AES-GCM decryption (`shipri-board-metadata-v1`). A remote file card never implies that the file is uploaded to or stored on the backend server.

---

## 3. Add and Remove Files

When either peer drops or selects one or more local files:

1. local `File` handles stay strictly on the owner's device;
2. encrypted `FILE_ADVERTISE` messages (`base64url` nested `encryptedMetadata` wrapped in `shipri-control-v1` AEAD `ControlEnvelope`) are sent over `shipri-control`;
3. the remote peer decrypts and renders the cards without starting any file transfer.

Removing a local advertisement emits `FILE_REMOVE` and removes the card from both boards. Active transfers continue unless explicitly cancelled via `TRANSFER_CANCEL`.

---

## 4. Download Flow, Concurrency & Browser Capability Limits

### 4.1. Pre-Evaluated Capability, Limits & Cross-Browser Save Targets
1. When remote `FILE_ADVERTISE` entries arrive, the client pre-evaluates persistence capability (`detectBrowserPersistenceProfile` checking Secure Context, `showSaveFilePicker()`, OPFS `FileSystemFileHandle.prototype.createWritable` + `navigator.storage.getDirectory()`, and `Blob`/`URL.createObjectURL`) and evaluates each file's size against the `256 TiB` protocol cap (`PROTOCOL_MAX_FILE_SIZE_BYTES`), any active mode cap (`256 MiB` for `blob-download`), and, strictly for `opfs-download` mode, cached `navigator.storage.estimate().availableBytes` (`evaluateFilePersistenceEligibility`). Direct-to-disk `file-system-access` and RAM-bounded `blob-download` modes are never gated by origin storage quota.
2. Unsupported runtimes lacking both File System Access and `Blob`/`URL.createObjectURL` or non-secure HTTP contexts display explicit capability guidance on the board and reject downloads before any `DOWNLOAD_REQUEST` can be sent; Service Worker streaming and IndexedDB buffering remain explicitly disabled deferred future extensions (`DEFERRED_PERSISTENCE_EXTENSIONS`).
3. When supported, the remote board displays the active persistence hint (`Direct-to-disk saving active` with protocol file size limit for `file-system-access`, `Browser storage streaming active (OPFS)` alongside `Estimated browser storage quota` for `opfs-download`, or `Browser compatibility download active (up to 256 MiB per file)` for `blob-download`), and disables `Download` with inline `limitGuidance` on cards exceeding OPFS storage quota (`insufficientStorage`), mode limits (`exceedsModeLimit`), or protocol limits before calling `openSaveTargetSynchronously()` or emitting `DOWNLOAD_REQUEST`.
4. Clicking an eligible `Download` button invokes `window.showSaveFilePicker()` **synchronously inside the click gesture** (when in `file-system-access` mode) before any asynchronous work so transient user activation is preserved. In `opfs-download` and `blob-download` modes, the client opens an opaque OPFS temporary stream or bounded memory buffer, automatically attempts `<a download>` on completion, and keeps an explicit `Save File` anchor (`href={transfer.downloadUrl}`, `download={transfer.fileName}`) on the completed transfer row so iPadOS/iOS Safari users can tap synchronously to save even if automatic programmatic downloads are blocked by transient activation rules.
5. Cancelling a save dialog (`AbortError`) or rejecting in `requesting` state cleans up any opened target without creating an active transfer or sending `DOWNLOAD_REQUEST`.
6. Only after the save target is open does the downloader allocate a random `transferId`, emit `DOWNLOAD_REQUEST`, and wait for `DOWNLOAD_ACCEPTED` before granting initial cumulative `FLOW_CREDIT` (`2 MiB`).

### 4.2. Single-Transfer-Per-Direction Concurrency UX
The MVP permits at most **one active or paused transfer per direction** (`ownerMemberId -> downloaderMemberId`), while allowing simultaneous opposite-direction transfers:
* While an incoming transfer from the remote peer is `requesting`, `active`, `paused_by_user`, `paused_reconnecting`, or `resuming`, clicking `Queue` (formerly disabled `Download`) on additional remote files queues them for sequential download instead of blocking; when two or more eligible files are advertised, `Download All` opens `window.showDirectoryPicker({ mode: 'readwrite' })` once inside the click gesture (on supporting desktop Chromium browsers) to save every queued file into one folder with collision-safe naming (`name (1).ext`). A compact `Queued: N` bar provides `Clear Queue`. Dragging folders onto the local board dropzone recursively expands nested files via `DataTransferItem.webkitGetAsEntry()` while preserving normal file selection. Any race-condition `DOWNLOAD_REJECTED` (`reason: "BUSY"`) still surfaces non-destructive feedback without interrupting the active transfer.
* Outgoing transfers requested by the remote peer run independently in their own progress row without blocking incoming downloads.
* While any transfer is in `requesting`, `active`, or `resuming` state, `client/src/ui/transfer-guard.js` registers a `beforeunload` confirmation handler to prevent accidental tab close/reload, requests `navigator.wakeLock.request('screen')` when supported (re-acquiring on `visibilitychange` back to `visible`), and displays aggregate weighted progress in `document.title` (for example `[42%] Shipri`) without exposing filenames or room codes. Once all transfers pause, complete, fail, cancel, or the user leaves the room, listeners are removed, the wake lock is released, and the original title is restored.

### 4.3. Independent Transfer Progress Rows
Each transfer row is keyed by `transferId` and displays:
* direction (`Downloading` / `Sending`), filename, persisted/sent bytes, throughput, ETA, transfer state (`active`, `paused_by_user`, `paused_reconnecting`, `resuming`, `completed`, `cancelled`, `failed`, `rejected`), and direct/relayed path indicator;
* user-initiated `Pause` / `Resume` (`TRANSFER_PAUSE` / `TRANSFER_RESUME`, completely independent from internal receiver `FLOW_CREDIT` backpressure), plus a `Save File` link (`downloadUrl`) on completed `opfs-download` / `blob-download` transfers;
* `Cancel` (`TRANSFER_CANCEL`), affecting only that `transferId` and never removing the board advertisement;
* telemetry and control snapshots produced independently per `transferId` (`bytesTransferred`, `totalBytes`, `progressPercent`, `bytesPerSecond`, `etaSeconds`, `directionLabel`, `state`, `errorCode`, `rejectReason`) via `client/src/transfer/transfer-progress.js` and `client/src/transfer/transfer-coordinator.js`.

---

## 5. Connection, Reconnection & Failure States

* When alone (`waiting_for_peer`), the room board stays usable for adding local files/folders and displays `Waiting for another peer`. Local files and dropped folders added before the second peer completes hybrid key agreement are staged in browser memory, displayed under `Shared by you` (with `Remove`), encrypted and synced via `BOARD_SYNC` automatically once the peer connects, and cleared immediately on room leave, terminal room errors, or `peer:left` in keyless hybrid rooms. Dropping an empty folder surfaces a status message instead of failing silently.
* In legacy fragment-key rooms, when the remote peer disconnects (`peer:left`), remote file cards transition to `unavailable_reconnecting` and active/paused transfers enter `paused_reconnecting` for the 60-second grace window (`RECONNECT_BOARD_GRACE_MS = 60000`), with the room banner displaying a live countdown of remaining reconnect seconds computed from `remoteGraceEndsAt`. In keyless hybrid rooms, both peers discard the old board and transfer state when the key is invalidated. The waiting creator rotates its ephemeral key; after reconnecting, peers share files again under the new key.
* Reconnection restores the encrypted board via `PEER_HELLO` + `BOARD_SYNC` and resumes eligible transfers via `RESUME_REQUEST` / `RESUME_ACCEPTED` with cryptographic epoch rotation from the last persisted chunk.
* A failed, rejected, or cancelled transfer isolates its error state strictly to its own progress row.
* Keyboard navigation, visible focus rings, ARIA live status announcements (`role="status"` / `aria-live="polite"`), and responsive mobile/desktop layouts are required for every board and transfer action.

---

## 6. Opt-In Local-Network Room Discovery (`Nearby` UI)

* **Waiting Creator Toggle (`Visible on this network`)**: While waiting alone in an active hybrid room (`waiting_for_peer`), the room bar renders an accessible `role="switch"` toggle (`Visible on this network`) that defaults to `false`, alongside inline warning copy noting that anyone on the same network (including shared Wi-Fi or CGNAT) can join while enabled. Enabling the switch emits `nearby:visibility` with `{ roomId, discoverable: true, creatorPublicKeyJwk }`; disabling it or admitting a second peer (`peer:joined`) resets the switch to `false` automatically.
* **Entry Screen List (`Rooms on this network`)**: While on the room entry screen (`!roomId`), if discoverable rooms exist in the user's network group (`nearby:list`), `RoomBoardApp` renders a `Rooms on this network` section displaying each sanitized 5-character `roomId` and a one-click `Join` button (with zero PIN prompts, modal dialogs, or secondary creator approval prompts). When empty, the section stays hidden.
* **One-Click Hybrid Key Agreement**: Clicking `Join` generates ephemeral client keys, emits `nearby:join` with `joinerPublicKeyJwk`, completes the hybrid P-256 + ML-KEM-768 handshake automatically, and enters the encrypted shared board directly.
* **Share Link & QR Priority**: Existing `Copy Share Link` and `Show QR Code` controls remain primary in the room header for cross-network, VPN, or client-isolated Wi-Fi sessions.
