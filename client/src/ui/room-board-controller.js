import { createLocalFileBoard } from '../board/local-board.js';
import { createRemoteFileBoard } from '../board/remote-board.js';
import {
  FIXED_CHUNK_SIZE_BYTES,
  generateFileId,
  validatePlaintextFileMetadata,
} from '../crypto/board-metadata.js';
import { encodeBase64Url } from '../crypto/base64url.js';
import { isValidMemberId } from '../crypto/control-codec.js';
import {
  SESSION_STORAGE_PREFIX,
  decodeMasterKey,
  generateMemberId,
} from '../crypto/fragment-key.js';
import { buildRoomShareUrl } from '../crypto/room-auth.js';
import {
  PROTOCOL_MAX_FILE_SIZE_BYTES,
  evaluateFilePersistenceEligibility,
} from '../persistence/capability-limits.js';
import {
  evaluatePersistenceCapability,
  openSaveTargetSynchronously,
} from '../persistence/file-persistence.js';
import {
  createSignalingClient,
  sanitizeTextValue,
} from '../signaling/socket-client.js';
import { createTransferCoordinator } from '../transfer/transfer-coordinator.js';
import { createProductionRoomConnection } from '../webrtc/room-connection.js';
import { createReconnectSupervisor } from '../webrtc/reconnect-supervisor.js';
import {
  PRODUCTION_BINARY_CHANNEL_LABEL,
  PRODUCTION_CONTROL_CHANNEL_LABEL,
} from '../webrtc/peer-connection.js';
import { buildQrSvgPath, encodeQrMatrix } from './qr-code.js';

const CANONICAL_ROOM_ID_PATTERN = /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{5}$/;
const RESERVED_ROOM_IDS = new Set(['READY']);
const PATH_ROOM_PATTERN = /^\/([23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{5})\/?$/i;
const MAX_AUTO_JOIN_BUSY_RETRIES = 3;
const DEFAULT_AUTO_JOIN_BUSY_RETRY_MS = 250;

const ERROR_COPY = Object.freeze({
  ROOM_NOT_FOUND: {
    title: 'Room not found or expired',
    message: 'Ask the other peer for a fresh invite link or create a new room.',
  },
  ROOM_FULL: {
    title: 'Room is already full',
    message: 'This room already has two active peers.',
  },
  UNAUTHORIZED: {
    title: 'Room access denied',
    message: 'Check the room code or ask the creator for a fresh link.',
  },
  MISSING_KEY: {
    title: 'Missing encryption key',
    message: 'Leave the room and join again to establish a fresh key.',
  },
  INVALID_KEY: {
    title: 'Invalid encryption key',
    message: 'Use a fresh room link without a key fragment.',
  },
  INVALID_ROOM_ID: {
    title: 'Invalid room identifier',
    message: 'Enter a valid five-character room code or paste the full invite URL.',
  },
  RATE_LIMITED: {
    title: 'Too many requests',
    message: 'Wait a few seconds before trying again.',
  },
  SERVER_BUSY: {
    title: 'Relay capacity unavailable',
    message: 'TURN relay credentials are temporarily busy; retry shortly.',
  },
  MISSING_FILE_SYSTEM_ACCESS_API: {
    title: 'Browser saving API unavailable',
    message:
      'This browser does not support window.showSaveFilePicker() for direct-to-disk streaming.',
  },
  INSECURE_CONTEXT: {
    title: 'Secure context required',
    message: 'Direct file saving requires HTTPS (or localhost).',
  },
  DIRECTION_BUSY: {
    title: 'Download already in progress',
    message:
      'Finish or cancel the current incoming download before starting another.',
  },
  UNAVAILABLE: {
    title: 'File currently unavailable',
    message: 'Wait for the peer to reconnect or select an available file.',
  },
  LIMIT_EXCEEDED: {
    title: 'Insufficient storage space',
    message: 'Free up local disk space or choose a smaller file.',
  },
  FILE_UNREADABLE: {
    title: 'Local file unreadable',
    message: 'Re-add the file from disk if it was moved, renamed, or modified.',
  },
  QUOTA_EXCEEDED: {
    title: 'Disk quota exceeded',
    message: 'Saving stopped because available local disk quota ran out.',
  },
  PERSISTENCE_OPEN_FAILED: {
    title: 'Could not open local download target',
    message:
      'Browser temporary storage is unavailable. Retry in a normal browser window or choose a smaller file.',
  },
  PERSISTENCE_FAILED: {
    title: 'Failed writing file to disk',
    message: 'Retry choosing a writable save location.',
  },
  AUTH_FAILED: {
    title: 'Encrypted chunk authentication failed',
    message: 'Transfer aborted because encrypted chunk verification failed.',
  },
  FLOW_CREDIT_EXCEEDED: {
    title: 'Flow-control limit exceeded',
    message: 'Transfer aborted because peer exceeded the granted receive credit.',
  },
});

const GUIDANCE_OVERRIDE_CODES = new Set([
  'LIMIT_EXCEEDED',
  'MISSING_FILE_SYSTEM_ACCESS_API',
  'INSECURE_CONTEXT',
  'PERSISTENCE_OPEN_FAILED',
]);

export function formatErrorCopy(errorObj) {
  const code =
    typeof errorObj?.code === 'string' ? errorObj.code : 'UNKNOWN_ERROR';
  const known = ERROR_COPY[code];
  if (known) {
    const customGuidance =
      GUIDANCE_OVERRIDE_CODES.has(code) &&
      typeof errorObj?.guidance === 'string' &&
      errorObj.guidance.trim() !== ''
        ? sanitizeTextValue(errorObj.guidance, { maxLength: 240 })
        : null;
    return Object.freeze({
      code,
      title: known.title,
      message: customGuidance || known.message,
    });
  }
  return Object.freeze({
    code,
    title: 'Transfer or room error',
    message:
      sanitizeTextValue(errorObj?.message, { maxLength: 160 }) ||
      'An unexpected error occurred.',
  });
}

/**
 * Parses either a canonical room ID (K7M9P) or a full share link
 * containing /K7M9P or /K7M9P#key=... without leaking key material to logs.
 */
export function parseRoomEntryInput(rawInput, locationObj) {
  const trimmed = typeof rawInput === 'string' ? rawInput.trim() : '';
  if (!trimmed) {
    return {
      ok: false,
      code: 'INVALID_ROOM_ID',
      message: ERROR_COPY.INVALID_ROOM_ID.message,
    };
  }

  const normalized = trimmed.toUpperCase();
  if (CANONICAL_ROOM_ID_PATTERN.test(normalized)) {
    if (RESERVED_ROOM_IDS.has(normalized)) {
      return {
        ok: false,
        code: 'INVALID_ROOM_ID',
        message: ERROR_COPY.INVALID_ROOM_ID.message,
      };
    }
    return { ok: true, roomId: normalized, masterKeyBase64Url: null };
  }

  try {
    const base =
      typeof locationObj?.origin === 'string' && locationObj.origin !== 'null'
        ? locationObj.origin
        : 'https://shipri.app';
    const parsed = new URL(trimmed, base);
    const match = PATH_ROOM_PATTERN.exec(parsed.pathname);
    const parsedRoomId = match ? match[1].toUpperCase() : null;
    if (!parsedRoomId || RESERVED_ROOM_IDS.has(parsedRoomId)) {
      return {
        ok: false,
        code: 'INVALID_ROOM_ID',
        message: ERROR_COPY.INVALID_ROOM_ID.message,
      };
    }

    let masterKeyBase64Url = null;
    if (parsed.hash && parsed.hash.startsWith('#key=')) {
      const candidateKey = parsed.hash.slice('#key='.length);
      decodeMasterKey(candidateKey);
      masterKeyBase64Url = candidateKey;
    }

    return {
      ok: true,
      roomId: parsedRoomId,
      masterKeyBase64Url,
    };
  } catch {
    return {
      ok: false,
      code: trimmed.includes('#key=') ? 'INVALID_KEY' : 'INVALID_ROOM_ID',
      message: trimmed.includes('#key=')
        ? ERROR_COPY.INVALID_KEY.message
        : ERROR_COPY.INVALID_ROOM_ID.message,
    };
  }
}

function isReadableFileLike(file) {
  return (
    file !== null &&
    typeof file === 'object' &&
    typeof file.name === 'string' &&
    typeof file.size === 'number' &&
    Number.isSafeInteger(file.size) &&
    file.size >= 0 &&
    typeof file.slice === 'function'
  );
}

function buildPendingDuplicateKey(file) {
  const lastMod = Number.isFinite(file.lastModified) ? file.lastModified : 0;
  return `${file.name}\0${file.size}\0${lastMod}`;
}

function toPendingPublicEntry(record) {
  return Object.freeze({
    fileId: record.fileId,
    fileName: record.metadata.fileName,
    fileSize: record.metadata.fileSize,
    fileType: record.metadata.fileType,
    chunkSize: record.metadata.chunkSize,
    totalChunks: record.metadata.totalChunks,
    availability: 'available',
  });
}

export function normalizeJoinInputValue(rawValue) {
  if (typeof rawValue !== 'string') {
    return '';
  }
  if (rawValue.includes('/') || rawValue.includes(':')) {
    return rawValue;
  }
  return rawValue.replace(/\s+/g, '').toUpperCase();
}

export function createInitialRoomBoardUiState(overrides = {}) {
  return {
    connectionStatus: 'disconnected',
    peerState: 'unaffiliated',
    roomId: null,
    peerReady: false,
    safetyFingerprint: null,
    canToggleNearbyVisibility: false,
    nearbyDiscoverable: false,
    nearbyRooms: [],
    remoteSyncState: 'empty',
    remoteGraceEndsAt: null,
    hasShareUrl: Boolean(overrides.hasShareUrl ?? overrides.shareUrl),
    canNativeShare: false,
    qrVisible: false,
    qrPayload: null,
    copyFeedback: null,
    codeCopyFeedback: null,
    copyFallback: null,
    selectedPath: null,
    capability: Object.freeze({
      supported: true,
      mode: 'file-system-access',
      reason: null,
      guidance: null,
      maxProtocolFileSizeBytes: PROTOCOL_MAX_FILE_SIZE_BYTES,
    }),
    storageEstimate: Object.freeze({
      quotaBytes: null,
      usageBytes: null,
      availableBytes: null,
    }),
    localFiles: [],
    remoteFiles: [],
    transfers: [],
    hasActiveIncomingDownload: false,
    queuedFileIds: [],
    downloadQueueCount: 0,
    errorBanner: null,
    statusAnnouncement: 'Connecting to signaling server.',
    ...overrides,
  };
}

const INCOMING_BUSY_STATES = new Set([
  'preparing_persistence',
  'requesting',
  'active',
  'paused_by_user',
  'paused_reconnecting',
  'resuming',
]);

/**
 * Production equal-peer controller orchestrating room entry, fragment-key
 * lifecycle, local/remote encrypted file boards, and simultaneous transfers.
 */
export function createRoomBoardController({
  signalingClient: providedSignalingClient,
  peerConnectionFactory,
  storage = globalThis.window?.sessionStorage,
  locationObj = globalThis.window?.location,
  historyObj = globalThis.window?.history,
  windowObj = globalThis.window,
  navigatorObj = globalThis.navigator,
  cryptoProcessor,
  nowFn = Date.now,
  origin,
  iceTransportPolicy = 'all',
  autoConnect = !providedSignalingClient,
  legacyAuth = false,
  autoJoinBusyRetryMs = DEFAULT_AUTO_JOIN_BUSY_RETRY_MS,
} = {}) {
  let disposed = false;
  const signalingClient = providedSignalingClient ?? createSignalingClient();
  const ownsSignalingClient = !providedSignalingClient;

  let localBoard = null;
  let remoteBoard = null;
  let transferCoordinator = null;
  let pendingLocalFiles = [];
  let pendingFlushPromise = null;
  let activeBoardKeyBytes = null;
  let boundRoomId = null;
  let lastSignalingStatus = signalingClient.getStatus?.().status ?? 'disconnected';
  let autoJoinAttempted = false;
  let lastSyncedPath = null;
  let pendingAutoJoinRoomId = null;
  let autoJoinBusyRetries = 0;
  let autoJoinRetryTimer = null;
  let qrVisible = false;
  let copyFeedback = null;
  let copyTimer = null;
  let codeCopyFeedback = null;
  let codeCopyTimer = null;
  let copyFallback = null;
  let errorBanner = null;
  let statusAnnouncement = 'Connecting to signaling server.';
  let downloadQueue = [];
  let activeBatchDirectoryHandle = null;
  let drainingQueue = false;
  let activeDrainRequestId = 0;

  const listeners = new Set();

  function evaluateCapabilitiesSnapshot() {
    if (transferCoordinator) {
      return transferCoordinator.getCapabilities();
    }
    return {
      capability: evaluatePersistenceCapability({ windowObj, navigatorObj }),
      storageEstimate: Object.freeze({
        quotaBytes: null,
        usageBytes: null,
        availableBytes: null,
      }),
    };
  }

  function clearAutoJoinRetry() {
    if (autoJoinRetryTimer !== null) {
      clearTimeout(autoJoinRetryTimer);
      autoJoinRetryTimer = null;
    }
    pendingAutoJoinRoomId = null;
    autoJoinBusyRetries = 0;
  }

  function syncAddressBarPath(nextPath) {
    if (disposed || typeof nextPath !== 'string' || !nextPath.startsWith('/')) {
      return;
    }
    if (
      legacyAuth &&
      nextPath !== '/' &&
      typeof locationObj?.hash === 'string' &&
      locationObj.hash.startsWith('#key=')
    ) {
      return;
    }
    const matchesInitialLocation =
      lastSyncedPath === null &&
      locationObj?.pathname === nextPath &&
      !locationObj?.hash &&
      !locationObj?.search;
    if (lastSyncedPath === nextPath || matchesInitialLocation) {
      lastSyncedPath = nextPath;
      return;
    }
    lastSyncedPath = nextPath;
    if (typeof historyObj?.replaceState === 'function') {
      try {
        historyObj.replaceState(null, '', nextPath);
      } catch {
        // Ignore history restriction errors in sandboxed frames.
      }
    }
  }

  function resolveInitialRoomIdFromLocation() {
    if (typeof locationObj?.pathname !== 'string') {
      return null;
    }
    const match = PATH_ROOM_PATTERN.exec(locationObj.pathname);
    const candidate = match ? match[1].toUpperCase() : null;
    return candidate && !RESERVED_ROOM_IDS.has(candidate) ? candidate : null;
  }

  function computeStatusAnnouncement(connState) {
    if (connState.connectionStatus === 'error') {
      return 'Signaling connection error. Attempting recovery.';
    }
    if (!connState.roomId) {
      if (reconnectSupervisor.getState().state === 'reconnecting') {
        return 'Connection interrupted. Waiting to rejoin room.';
      }
      return connState.connectionStatus === 'connected'
        ? 'Connected to signaling. Create or join a room to share files.'
        : 'Connecting to signaling server.';
    }
    if (connState.peerState === 'waiting_for_peer') {
      return 'Waiting for another peer to join the room.';
    }
    if (connState.selectedPath?.relayed || connState.selectedPath?.isRelay) {
      return connState.peerReady
        ? 'Connected via TURN relay. Throughput may be capped by relay limits.'
        : 'TURN relay active. Waiting for encrypted channels.';
    }
    if (connState.peerReady && connState.selectedPath?.mode === 'local_lan') {
      return 'Encrypted Local LAN P2P connection ready.';
    }
    if (connState.peerReady) {
      return 'Encrypted peer connection ready.';
    }
    return `Peer connection state: ${connState.peerState}.`;
  }

  function resolveShareUrl() {
    const connUrl = roomConnection.getShareUrl();
    if (connUrl) {
      return connUrl;
    }
    const connState = roomConnection.getState();
    const masterKeyBytes = roomConnection.getMasterKeyBytes();
    const resolvedOrigin =
      typeof origin === 'string' && origin.trim() !== ''
        ? origin.trim()
        : typeof locationObj?.origin === 'string' && locationObj.origin !== 'null'
          ? locationObj.origin
          : 'http://localhost:5173';
    if (!connState.roomId || (legacyAuth && !(masterKeyBytes instanceof Uint8Array))) {
      return null;
    }
    try {
      return buildRoomShareUrl({
        origin: resolvedOrigin,
        roomId: connState.roomId,
        ...(legacyAuth ? { masterKeyBase64Url: encodeBase64Url(masterKeyBytes) } : {}),
      });
    } catch {
      return null;
    }
  }

  function buildUiState() {
    const connState = roomConnection.getState();
    const capabilitiesSnapshot = evaluateCapabilitiesSnapshot();
    const capability = capabilitiesSnapshot.capability;
    const storageEstimate = capabilitiesSnapshot.storageEstimate;
    const localFiles = localBoard
      ? localBoard.getPublicEntries()
      : pendingLocalFiles.map((record) => toPendingPublicEntry(record));
    const rawRemoteFiles = remoteBoard ? remoteBoard.getEntries() : [];
    const remoteFiles = rawRemoteFiles.map((entry) => {
      const preEval = transferCoordinator?.getPreEvaluatedEntry?.(entry.fileId);
      const eligibility = preEval
        ? {
            eligible: preEval.canDownload,
            insufficientStorage: preEval.insufficientStorage,
            exceedsProtocolLimit: preEval.exceedsProtocolLimit,
            exceedsModeLimit: preEval.exceedsModeLimit,
            guidance: preEval.limitGuidance,
          }
        : evaluateFilePersistenceEligibility({
            fileSize: entry.fileSize,
            capability,
            storageEstimate,
          });
      return Object.freeze({
        ...entry,
        canDownload: Boolean(
          eligibility.eligible && entry.availability === 'available',
        ),
        insufficientStorage: eligibility.insufficientStorage,
        exceedsProtocolLimit: eligibility.exceedsProtocolLimit,
        exceedsModeLimit: Boolean(eligibility.exceedsModeLimit),
        limitGuidance:
          eligibility.insufficientStorage ||
          eligibility.exceedsProtocolLimit ||
          eligibility.exceedsModeLimit
            ? eligibility.guidance
            : null,
      });
    });
    const transfers = transferCoordinator ? transferCoordinator.getTransfers() : [];
    const hasActiveIncomingDownload = transfers.some(
      (t) => t.role === 'downloader' && INCOMING_BUSY_STATES.has(t.state),
    );
    const effectiveRoomId =
      connState.roomId ??
      (reconnectSupervisor.getState().state === 'reconnecting' ? boundRoomId : null);
    const activeShareUrl = effectiveRoomId ? resolveShareUrl() : null;
    let qrPayload = null;
    if (effectiveRoomId && qrVisible && activeShareUrl) {
      try {
        const encoded = encodeQrMatrix(activeShareUrl);
        const quietZone = 4;
        const totalSize = encoded.size + quietZone * 2;
        qrPayload = Object.freeze({
          viewBox: `0 0 ${totalSize} ${totalSize}`,
          path: buildQrSvgPath(encoded.matrix, quietZone),
        });
      } catch {
        qrPayload = null;
      }
    }

    return {
      connectionStatus: connState.connectionStatus,
      peerState: connState.peerState,
      roomId: effectiveRoomId,
      peerReady: connState.peerReady,
      safetyFingerprint: connState.peerReady
        ? (connState.safetyFingerprint ?? null)
        : null,
      canToggleNearbyVisibility: Boolean(connState.canToggleNearbyVisibility),
      nearbyDiscoverable: Boolean(connState.nearbyDiscoverable),
      nearbyRooms: Array.isArray(connState.nearbyRooms) ? connState.nearbyRooms : [],
      remoteSyncState: remoteBoard ? remoteBoard.getSyncState() : 'empty',
      remoteGraceEndsAt: remoteBoard ? remoteBoard.getGraceEndsAt() : null,
      hasShareUrl: Boolean(activeShareUrl),
      canNativeShare: typeof navigatorObj?.share === 'function',
      qrVisible: Boolean(effectiveRoomId && qrVisible),
      qrPayload,
      copyFeedback,
      codeCopyFeedback,
      copyFallback,
      selectedPath: connState.selectedPath,
      capability,
      storageEstimate,
      localFiles,
      remoteFiles,
      transfers,
      hasActiveIncomingDownload,
      queuedFileIds: downloadQueue.map((item) => item.fileId),
      downloadQueueCount: downloadQueue.length,
      errorBanner,
      statusAnnouncement,
    };
  }

  function notifyListeners() {
    if (disposed) {
      return;
    }
    const snapshot = buildUiState();
    for (const listener of [...listeners]) {
      listener(snapshot);
    }
  }

  function abortQueuedTarget(item) {
    if (
      item?.preopenedTarget &&
      typeof item.preopenedTarget.abort === 'function'
    ) {
      void Promise.resolve(item.preopenedTarget.abort()).catch(() => {});
    }
  }

  function clearDownloadQueue({ notify = true } = {}) {
    activeDrainRequestId += 1;
    drainingQueue = false;
    const hadItems = downloadQueue.length > 0 || activeBatchDirectoryHandle !== null;
    while (downloadQueue.length > 0) {
      abortQueuedTarget(downloadQueue.shift());
    }
    activeBatchDirectoryHandle = null;
    if (hadItems && notify && !disposed) {
      notifyListeners();
    }
  }

  function cancelQueuedDownload(fileId) {
    const idx = downloadQueue.findIndex((item) => item.fileId === fileId);
    if (idx < 0) {
      return false;
    }
    const [removed] = downloadQueue.splice(idx, 1);
    abortQueuedTarget(removed);
    if (downloadQueue.length === 0) {
      const transfers = transferCoordinator ? transferCoordinator.getTransfers() : [];
      const busy = transfers.some(
        (t) => t.role === 'downloader' && INCOMING_BUSY_STATES.has(t.state),
      );
      if (!busy) {
        activeBatchDirectoryHandle = null;
      }
    }
    notifyListeners();
    return true;
  }

  function drainDownloadQueue() {
    if (disposed || drainingQueue || !transferCoordinator) {
      return;
    }
    const transfers = transferCoordinator.getTransfers();
    const busy = transfers.some(
      (t) => t.role === 'downloader' && INCOMING_BUSY_STATES.has(t.state),
    );
    if (downloadQueue.length === 0) {
      if (!busy) {
        activeBatchDirectoryHandle = null;
      }
      return;
    }
    if (busy || !roomConnection.getState().peerReady) {
      return;
    }

    const requestId = activeDrainRequestId + 1;
    activeDrainRequestId = requestId;
    drainingQueue = true;
    let dispatchedAsync = false;
    try {
      while (downloadQueue.length > 0 && !disposed) {
        const nextItem = downloadQueue.shift();
        const entry = remoteBoard?.getEntry?.(nextItem.fileId) ?? null;
        if (!entry || entry.availability !== 'available') {
          abortQueuedTarget(nextItem);
          continue;
        }
        const requestOptions = {
          ...(nextItem.preopenedTarget
            ? { preopenedTarget: nextItem.preopenedTarget }
            : {}),
          ...(nextItem.directoryHandle
            ? { directoryHandle: nextItem.directoryHandle }
            : {}),
        };
        dispatchedAsync = true;
        const reqPromise = transferCoordinator.requestDownload(
          nextItem.fileId,
          requestOptions,
        );
        void reqPromise.then(
          (res) => {
            if (activeDrainRequestId === requestId) {
              drainingQueue = false;
            }
            if (!res?.ok && !res?.cancelled) {
              errorBanner = formatErrorCopy(res);
            } else if (res?.ok) {
              statusAnnouncement = 'Download requested.';
            }
            notifyListeners();
            if (!res?.ok && !disposed) {
              drainDownloadQueue();
            }
          },
          () => {
            if (activeDrainRequestId === requestId) {
              drainingQueue = false;
            }
            if (!disposed) {
              notifyListeners();
              drainDownloadQueue();
            }
          },
        );
        break;
      }
    } finally {
      if (!dispatchedAsync && activeDrainRequestId === requestId) {
        drainingQueue = false;
      }
    }
  }

  function teardownBoards() {
    boundRoomId = null;
    clearDownloadQueue({ notify: false });
    if (activeBoardKeyBytes instanceof Uint8Array) {
      activeBoardKeyBytes.fill(0);
      activeBoardKeyBytes = null;
    }
    if (transferCoordinator) {
      transferCoordinator.dispose();
      transferCoordinator = null;
    }
    if (remoteBoard) {
      remoteBoard.dispose();
      remoteBoard = null;
    }
    if (localBoard) {
      localBoard.dispose();
      localBoard = null;
    }
  }

  function ensureBoardsInitialized(connState) {
    const masterKeyBytes = roomConnection.getMasterKeyBytes();
    const roomId = connState.roomId;
    const localMemberId = connState.memberId;

    if (
      disposed ||
      !roomId ||
      !(masterKeyBytes instanceof Uint8Array) ||
      !isValidMemberId(localMemberId)
    ) {
      if (masterKeyBytes instanceof Uint8Array) {
        masterKeyBytes.fill(0);
      }
      if (!legacyAuth && boundRoomId && !(masterKeyBytes instanceof Uint8Array)) {
        teardownBoards();
      }
      if (
        !roomId &&
        (localBoard || remoteBoard || transferCoordinator) &&
        reconnectSupervisor.getState().state !== 'reconnecting'
      ) {
        teardownBoards();
      }
      return;
    }

    if (boundRoomId === roomId && localBoard && remoteBoard && transferCoordinator) {
      masterKeyBytes.fill(0);
      return;
    }

    teardownBoards();
    const stagedFiles = pendingLocalFiles.map((record) => record.file);
    pendingLocalFiles = [];
    boundRoomId = roomId;
    activeBoardKeyBytes = new Uint8Array(masterKeyBytes);
    masterKeyBytes.fill(0);

    localBoard = createLocalFileBoard({
      roomId,
      masterKeyBytes: activeBoardKeyBytes,
      publishControlMessage: async (msg) => {
        if (roomConnection.getState().peerReady) {
          await roomConnection.sendControlMessage(msg);
        }
      },
      onChange: () => {
        notifyListeners();
        drainDownloadQueue();
      },
    });
    if (stagedFiles.length > 0) {
      const targetBoard = localBoard;
      pendingFlushPromise = targetBoard
        .addFiles(stagedFiles)
        .catch(() => {})
        .finally(() => {
          if (localBoard === targetBoard) {
            pendingFlushPromise = null;
          }
        });
    }

    remoteBoard = createRemoteFileBoard({
      roomId,
      masterKeyBytes: activeBoardKeyBytes,
      nowFn,
      onChange: (entries) => {
        if (transferCoordinator) {
          void transferCoordinator.refreshRemoteCapabilities(entries);
        }
        notifyListeners();
      },
      onError: (err) => {
        errorBanner = formatErrorCopy(err);
        notifyListeners();
      },
    });

    transferCoordinator = createTransferCoordinator({
      roomId,
      masterKeyBytes: activeBoardKeyBytes,
      localMemberId,
      getRemoteMemberId: () => roomConnection.getState().remoteMemberId,
      localBoard,
      remoteBoard,
      getBinaryChannel: () =>
        roomConnection.getPeerManager().getChannel(PRODUCTION_BINARY_CHANNEL_LABEL),
      getSelectedPath: () => roomConnection.getState().selectedPath,
      sendControlMessage: async (msg) => {
        await roomConnection.sendControlMessage(msg);
      },
      cryptoProcessor,
      windowObj,
      navigatorObj,
      nowFn,
      onChange: () => {
        notifyListeners();
        drainDownloadQueue();
      },
      onError: (err) => {
        errorBanner = formatErrorCopy(err);
        notifyListeners();
      },
    });
  }

  const roomConnection = createProductionRoomConnection({
    signalingClient,
    peerConnectionFactory,
    storage,
    locationObj,
    historyObj,
    origin,
    iceTransportPolicy,
    legacyAuth,
    onStateChange: (connState) => {
      const prevStatus = lastSignalingStatus;
      lastSignalingStatus = connState.connectionStatus;
      if (
        boundRoomId &&
        !connState.roomId &&
        (connState.connectionStatus === 'disconnected' ||
          connState.connectionStatus === 'error') &&
        reconnectSupervisor.getState().state !== 'exhausted'
      ) {
        if (reconnectSupervisor.getState().state !== 'reconnecting') {
          if (remoteBoard) {
            remoteBoard.handlePeerDisconnected();
          }
          if (transferCoordinator) {
            transferCoordinator.handlePeerDisconnected();
          }
          reconnectSupervisor.notifyTransportFailure('SIGNALING_DISCONNECTED');
        }
      } else if (
        boundRoomId &&
        !connState.roomId &&
        prevStatus !== 'connected' &&
        connState.connectionStatus === 'connected' &&
        reconnectSupervisor.getState().state === 'reconnecting'
      ) {
        reconnectSupervisor.triggerReconnectAttempt();
      }

      if (connState.roomId) {
        clearAutoJoinRetry();
        syncAddressBarPath(`/${connState.roomId}`);
      }

      ensureBoardsInitialized(connState);
      statusAnnouncement = computeStatusAnnouncement(connState);

      if (
        !autoJoinAttempted &&
        !connState.roomId &&
        connState.connectionStatus === 'connected'
      ) {
        attemptInitialAutoJoin();
      }
      notifyListeners();
    },
    onPeerReady: async () => {
      reconnectSupervisor.notifyPeerReady();
      if (pendingFlushPromise) {
        await pendingFlushPromise;
      }
      if (disposed || !localBoard) {
        return;
      }
      try {
        const syncMsg = await localBoard.getBoardSyncMessage();
        if (!disposed && roomConnection.getState().peerReady) {
          await roomConnection.sendControlMessage(syncMsg);
        }
        if (!disposed && transferCoordinator && roomConnection.getState().peerReady) {
          await transferCoordinator.handlePeerReconnected();
        }
      } catch {
        // Ignore transient send errors while channel settles
      }
    },
    onPeerLeft: () => {
      if (!legacyAuth) {
        pendingLocalFiles = [];
        pendingFlushPromise = null;
        teardownBoards();
      }
      if (remoteBoard) {
        remoteBoard.handlePeerDisconnected();
      }
      if (transferCoordinator) {
        transferCoordinator.handlePeerDisconnected();
      }
      reconnectSupervisor.notifyPeerLeft();
      statusAnnouncement =
        legacyAuth
          ? 'Peer disconnected. Shared files preserved for 60s reconnect window.'
          : 'Peer disconnected. Reconnect with a new key and share files again.';
      notifyListeners();
    },
    onControlMessage: (message, senderMemberId) => {
      if (disposed) {
        return;
      }
      if (
        message.type === 'PEER_HELLO' ||
        message.type === 'BOARD_SYNC' ||
        message.type === 'FILE_ADVERTISE' ||
        message.type === 'FILE_REMOVE'
      ) {
        void remoteBoard?.handleControlMessage(message);
        return;
      }
      void transferCoordinator?.handleControlMessage(message, senderMemberId);
    },
    onBinaryFrame: (frameBuffer) => {
      if (disposed || !transferCoordinator) {
        return;
      }
      transferCoordinator.handleBinaryFrame(frameBuffer);
    },
    onError: (err) => {
      if (
        err?.code === 'SERVER_BUSY' &&
        pendingAutoJoinRoomId &&
        (!err.roomId || err.roomId === pendingAutoJoinRoomId) &&
        !roomConnection.getState().roomId &&
        autoJoinBusyRetries < MAX_AUTO_JOIN_BUSY_RETRIES
      ) {
        const targetRoomId = pendingAutoJoinRoomId;
        autoJoinBusyRetries += 1;
        statusAnnouncement = 'Room key is refreshing. Retrying join...';
        if (autoJoinRetryTimer !== null) {
          clearTimeout(autoJoinRetryTimer);
        }
        autoJoinRetryTimer = setTimeout(() => {
          autoJoinRetryTimer = null;
          if (
            disposed ||
            roomConnection.getState().roomId ||
            pendingAutoJoinRoomId !== targetRoomId
          ) {
            return;
          }
          void joinRoom(targetRoomId, { fromAutoJoin: true });
        }, autoJoinBusyRetryMs);
        if (typeof autoJoinRetryTimer.unref === 'function') {
          autoJoinRetryTimer.unref();
        }
        notifyListeners();
        return;
      }

      clearAutoJoinRetry();
      errorBanner = formatErrorCopy(err);
      if (
        err?.code === 'ROOM_NOT_FOUND' ||
        err?.code === 'UNAUTHORIZED' ||
        err?.code === 'ROOM_FULL' ||
        err?.code === 'INVALID_ROOM_ID' ||
        (err?.code === 'SERVER_BUSY' && !roomConnection.getState().roomId)
      ) {
        reconnectSupervisor.notifyIntentionalLeave();
        pendingLocalFiles = [];
        pendingFlushPromise = null;
        teardownBoards();
        syncAddressBarPath('/');
      } else if (
        err?.code === 'ICE_CONNECTION_FAILED' ||
        err?.code === 'PEER_CONNECTION_FAILED'
      ) {
        reconnectSupervisor.notifyTransportFailure(err.code);
      }
      notifyListeners();
    },
  });

  const reconnectSupervisor = createReconnectSupervisor({
    roomConnection,
    signalingClient,
    onStateChange: () => notifyListeners(),
    onExhausted: ({ reason }) => {
      if (!roomConnection.getState().roomId) {
        teardownBoards();
      }
      statusAnnouncement =
        reason === 'GRACE_WINDOW_EXPIRED'
          ? 'Reconnect grace window expired.'
          : 'Reconnection attempts exhausted.';
      notifyListeners();
    },
  });

  function attemptInitialAutoJoin() {
    const pathRoomId = resolveInitialRoomIdFromLocation();
    if (!pathRoomId) {
      return;
    }
    autoJoinAttempted = true;
    pendingAutoJoinRoomId = pathRoomId;
    autoJoinBusyRetries = 0;
    void joinRoom(`${locationObj.pathname}${locationObj.hash ?? ''}`, {
      fromAutoJoin: true,
    });
  }

  if (autoConnect) {
    signalingClient.connect();
  }

  const initialConn = roomConnection.getState();
  statusAnnouncement = computeStatusAnnouncement(initialConn);
  if (initialConn.connectionStatus === 'connected') {
    attemptInitialAutoJoin();
  }

  async function createRoom() {
    if (disposed) {
      return { ok: false, code: 'DISPOSED' };
    }
    clearAutoJoinRetry();
    errorBanner = null;
    qrVisible = false;
    await roomConnection.createRoom({ origin });
    notifyListeners();
    return { ok: true };
  }

  async function joinRoom(rawInput, { fromAutoJoin = false } = {}) {
    if (disposed) {
      return { ok: false, code: 'DISPOSED' };
    }
    if (!fromAutoJoin) {
      clearAutoJoinRetry();
    }
    errorBanner = null;
    qrVisible = false;

    const parsed = parseRoomEntryInput(rawInput, locationObj);
    if (!parsed.ok) {
      if (fromAutoJoin) {
        clearAutoJoinRetry();
        syncAddressBarPath('/');
      }
      errorBanner = formatErrorCopy(parsed);
      notifyListeners();
      return parsed;
    }

    if (!legacyAuth && parsed.masterKeyBase64Url) {
      if (fromAutoJoin) {
        clearAutoJoinRetry();
        syncAddressBarPath('/');
      }
      const legacyLinkError = { ok: false, code: 'INVALID_KEY' };
      errorBanner = formatErrorCopy(legacyLinkError);
      notifyListeners();
      return legacyLinkError;
    }

    if (
      legacyAuth && parsed.masterKeyBase64Url &&
      storage &&
      typeof storage.setItem === 'function'
    ) {
      storage.setItem(
        `${SESSION_STORAGE_PREFIX}${parsed.roomId}`,
        JSON.stringify({
          masterKeyBase64Url: parsed.masterKeyBase64Url,
          memberId: generateMemberId(),
        }),
      );
    }

    let result;
    try {
      result = await roomConnection.joinRoom(parsed.roomId);
    } catch (error) {
      if (
        disposed ||
        error?.message === 'Expired hybrid handshake' ||
        error?.message === 'Room connection has been disposed.'
      ) {
        return { ok: false, code: 'CANCELLED' };
      }
      throw error;
    }
    if (result?.ok === false) {
      errorBanner = formatErrorCopy(result);
    }
    notifyListeners();
    return result;
  }

  async function joinNearbyRoom(rawRoomId) {
    if (disposed) {
      return { ok: false, code: 'DISPOSED' };
    }
    clearAutoJoinRetry();
    errorBanner = null;
    qrVisible = false;

    const normalized = typeof rawRoomId === 'string' ? rawRoomId.trim().toUpperCase() : '';
    if (!CANONICAL_ROOM_ID_PATTERN.test(normalized) || RESERVED_ROOM_IDS.has(normalized)) {
      const invalidError = {
        ok: false,
        code: 'INVALID_ROOM_ID',
        message: ERROR_COPY.INVALID_ROOM_ID.message,
      };
      errorBanner = formatErrorCopy(invalidError);
      notifyListeners();
      return invalidError;
    }

    const result = await roomConnection.joinNearbyRoom(normalized);
    if (result?.ok === false) {
      errorBanner = formatErrorCopy(result);
    }
    notifyListeners();
    return result;
  }

  function setNearbyVisibility(discoverable) {
    if (disposed) {
      return { ok: false, code: 'DISPOSED' };
    }
    errorBanner = null;
    const result = roomConnection.setNearbyVisibility(discoverable);
    if (result?.ok === false) {
      errorBanner = formatErrorCopy(result);
    }
    notifyListeners();
    return result;
  }

  function refreshNearbyRooms() {
    if (disposed) {
      return false;
    }
    return roomConnection.refreshNearbyRooms();
  }

  function leaveRoom() {
    if (disposed) {
      return;
    }
    clearAutoJoinRetry();
    clearDownloadQueue({ notify: false });
    qrVisible = false;
    copyFeedback = null;
    codeCopyFeedback = null;
    copyFallback = null;
    if (copyTimer) {
      clearTimeout(copyTimer);
      copyTimer = null;
    }
    if (codeCopyTimer) {
      clearTimeout(codeCopyTimer);
      codeCopyTimer = null;
    }
    errorBanner = null;
    reconnectSupervisor.notifyIntentionalLeave();
    pendingLocalFiles = [];
    pendingFlushPromise = null;
    teardownBoards();
    roomConnection.leaveRoom();
    syncAddressBarPath('/');
    statusAnnouncement = 'Left room and wiped encryption keys from session.';
    notifyListeners();
  }

  async function copyShareLink(clipboardObj = navigatorObj?.clipboard) {
    const shareUrl = resolveShareUrl();
    if (!shareUrl) {
      return false;
    }
    if (typeof clipboardObj?.writeText !== 'function') {
      copyFallback = { label: 'Share link', value: shareUrl };
      statusAnnouncement = 'Clipboard unavailable. Copy the share link manually.';
      notifyListeners();
      return false;
    }
    try {
      await clipboardObj.writeText(shareUrl);
      copyFallback = null;
      copyFeedback = 'Share link copied';
      statusAnnouncement = 'Room share link copied to clipboard.';
      if (copyTimer) {
        clearTimeout(copyTimer);
      }
      copyTimer = setTimeout(() => {
        copyFeedback = null;
        notifyListeners();
      }, 2500);
      notifyListeners();
      return true;
    } catch {
      copyFallback = { label: 'Share link', value: shareUrl };
      statusAnnouncement = 'Clipboard unavailable. Copy the share link manually.';
      notifyListeners();
      return false;
    }
  }

  async function copyRoomCode(clipboardObj = navigatorObj?.clipboard) {
    const activeRoomId =
      roomConnection.getState().roomId ??
      (reconnectSupervisor.getState().state === 'reconnecting' ? boundRoomId : null);
    if (!activeRoomId) {
      return false;
    }
    if (typeof clipboardObj?.writeText !== 'function') {
      copyFallback = { label: 'Room code', value: activeRoomId };
      statusAnnouncement = 'Clipboard unavailable. Copy the room code manually.';
      notifyListeners();
      return false;
    }
    try {
      await clipboardObj.writeText(activeRoomId);
      copyFallback = null;
      codeCopyFeedback = 'Copied';
      statusAnnouncement = 'Room code copied to clipboard.';
      if (codeCopyTimer) {
        clearTimeout(codeCopyTimer);
      }
      codeCopyTimer = setTimeout(() => {
        codeCopyFeedback = null;
        notifyListeners();
      }, 2500);
      notifyListeners();
      return true;
    } catch {
      copyFallback = { label: 'Room code', value: activeRoomId };
      statusAnnouncement = 'Clipboard unavailable. Copy the room code manually.';
      notifyListeners();
      return false;
    }
  }

  async function shareRoomLink(navObj = navigatorObj) {
    const shareUrl = resolveShareUrl();
    const activeRoomId =
      roomConnection.getState().roomId ??
      (reconnectSupervisor.getState().state === 'reconnecting' ? boundRoomId : null);
    if (!shareUrl || typeof navObj?.share !== 'function') {
      return false;
    }
    try {
      await navObj.share({
        title: 'Shipri',
        text: activeRoomId
          ? `Join my encrypted Shipri room (${activeRoomId})`
          : 'Join my encrypted Shipri room',
        url: shareUrl,
      });
      statusAnnouncement = 'Opened native share sheet.';
      notifyListeners();
      return true;
    } catch (error) {
      if (error?.name === 'AbortError') {
        return false;
      }
      await copyShareLink();
      return false;
    }
  }

  function dismissCopyFallback() {
    copyFallback = null;
    notifyListeners();
  }

  function clearFinishedTransfers() {
    if (disposed || !transferCoordinator) {
      return 0;
    }
    const removed = transferCoordinator.clearFinishedTransfers();
    if (removed > 0) {
      statusAnnouncement = 'Cleared finished transfers.';
      notifyListeners();
    }
    return removed;
  }

  function toggleQrCode(nextValue) {
    qrVisible =
      typeof nextValue === 'boolean' ? nextValue : !qrVisible;
    notifyListeners();
    return qrVisible;
  }

  async function addLocalFiles(fileList) {
    if (disposed) {
      return { advertised: [], duplicates: [], rejected: [], messages: [] };
    }
    if (!localBoard) {
      const activeRoomId =
        roomConnection.getState().roomId ??
        (reconnectSupervisor.getState().state === 'reconnecting' ? boundRoomId : null);
      if (!activeRoomId) {
        return { advertised: [], duplicates: [], rejected: [], messages: [] };
      }

      const files = fileList ? Array.from(fileList) : [];
      const advertised = [];
      const duplicates = [];
      const rejected = [];

      for (const file of files) {
        if (!isReadableFileLike(file)) {
          rejected.push({
            fileName: typeof file?.name === 'string' ? file.name : null,
            reason: 'INVALID_FILE',
          });
          continue;
        }
        const dupKey = buildPendingDuplicateKey(file);
        const existing = pendingLocalFiles.find((r) => r.duplicateKey === dupKey);
        if (existing) {
          duplicates.push({
            fileName: existing.metadata.fileName,
            existingFileId: existing.fileId,
            reason: 'DUPLICATE_FILE',
          });
          continue;
        }
        const validated = validatePlaintextFileMetadata({
          fileName: file.name,
          fileSize: file.size,
          fileType: typeof file.type === 'string' ? file.type : '',
          chunkSize: FIXED_CHUNK_SIZE_BYTES,
          totalChunks:
            file.size === 0 ? 0 : Math.ceil(file.size / FIXED_CHUNK_SIZE_BYTES),
        });
        if (!validated.ok) {
          rejected.push({
            fileName: file.name,
            reason: validated.code,
          });
          continue;
        }
        const record = {
          fileId: generateFileId(),
          metadata: validated.metadata,
          file,
          duplicateKey: dupKey,
        };
        pendingLocalFiles.push(record);
        advertised.push(toPendingPublicEntry(record));
      }

      if (rejected.length > 0) {
        errorBanner = formatErrorCopy({
          code: 'FILE_UNREADABLE',
          message: `Skipped ${rejected.length} unreadable or invalid file(s).`,
        });
      } else if (advertised.length > 0) {
        statusAnnouncement = `Staged ${advertised.length} file(s). They will be shared once a peer connects.`;
      }
      notifyListeners();
      return { advertised, duplicates, rejected, messages: [] };
    }

    const result = await localBoard.addFiles(fileList);
    if (result.rejected.length > 0) {
      errorBanner = formatErrorCopy({
        code: 'FILE_UNREADABLE',
        message: `Skipped ${result.rejected.length} unreadable or invalid file(s).`,
      });
    } else if (result.advertised.length > 0) {
      statusAnnouncement = `Shared ${result.advertised.length} file(s) with peer.`;
    }
    notifyListeners();
    return result;
  }

  async function removeLocalFile(fileId) {
    if (disposed) {
      return false;
    }
    if (!localBoard) {
      const idx = pendingLocalFiles.findIndex((record) => record.fileId === fileId);
      if (idx < 0) {
        return false;
      }
      pendingLocalFiles.splice(idx, 1);
      statusAnnouncement = 'Removed file from board.';
      notifyListeners();
      return true;
    }
    const removed = await localBoard.removeFile(fileId);
    if (removed) {
      statusAnnouncement = 'Removed file advertisement from board.';
      notifyListeners();
    }
    return removed;
  }

  function reportEmptyDrop() {
    if (disposed) {
      return;
    }
    statusAnnouncement = 'No shareable files found in the dropped item.';
    notifyListeners();
  }

  /**
   * Preserves transient user gesture by calling coordinator.requestDownload(fileId)
   * synchronously before awaiting any async continuation.
   */
  function downloadRemoteFile(fileId) {
    if (disposed) {
      return Promise.resolve({ ok: false, code: 'UNAVAILABLE' });
    }
    if (!transferCoordinator) {
      const cap = evaluateCapabilitiesSnapshot().capability;
      if (!cap.supported) {
        const result = {
          ok: false,
          code: cap.reason,
          guidance: cap.guidance,
        };
        errorBanner = formatErrorCopy(result);
        notifyListeners();
        return Promise.resolve(result);
      }
      return Promise.resolve({ ok: false, code: 'UNAVAILABLE' });
    }

    if (downloadQueue.some((item) => item.fileId === fileId)) {
      return Promise.resolve({ ok: true, queued: true });
    }

    const transfers = transferCoordinator.getTransfers();
    const hasBusyIncoming =
      drainingQueue ||
      transfers.some(
        (t) => t.role === 'downloader' && INCOMING_BUSY_STATES.has(t.state),
      );
    if (!hasBusyIncoming) {
      const reqPromise = transferCoordinator.requestDownload(
        fileId,
        activeBatchDirectoryHandle
          ? { directoryHandle: activeBatchDirectoryHandle }
          : undefined,
      );
      return reqPromise.then((res) => {
        if (!res?.ok && !res?.cancelled) {
          errorBanner = formatErrorCopy(res);
        } else if (res?.ok) {
          statusAnnouncement = 'Download requested.';
        }
        notifyListeners();
        return res;
      });
    }

    const entry = remoteBoard?.getEntry?.(fileId) ?? null;
    if (!entry || entry.availability !== 'available') {
      return Promise.resolve({ ok: false, code: 'UNAVAILABLE' });
    }

    const { capability } = evaluateCapabilitiesSnapshot();
    if (!capability.supported) {
      const result = {
        ok: false,
        code: capability.reason,
        guidance: capability.guidance,
      };
      errorBanner = formatErrorCopy(result);
      notifyListeners();
      return Promise.resolve(result);
    }

    if (activeBatchDirectoryHandle) {
      downloadQueue.push({
        fileId: entry.fileId,
        fileName: entry.fileName,
        directoryHandle: activeBatchDirectoryHandle,
      });
      statusAnnouncement = `Queued ${entry.fileName} for download.`;
      notifyListeners();
      return Promise.resolve({ ok: true, queued: true });
    }

    if (capability.mode === 'file-system-access') {
      const openPromise = openSaveTargetSynchronously({
        fileName: entry.fileName,
        fileType: entry.fileType,
        fileSize: entry.fileSize,
        windowObj,
        navigatorObj,
      });
      return openPromise.then((openResult) => {
        if (!openResult.ok) {
          if (!openResult.cancelled) {
            errorBanner = formatErrorCopy(openResult);
            notifyListeners();
          }
          return {
            ok: false,
            ...(openResult.cancelled ? { cancelled: true } : {}),
            code: openResult.code,
            ...(openResult.guidance ? { guidance: openResult.guidance } : {}),
          };
        }
        if (disposed || !transferCoordinator) {
          abortQueuedTarget({ preopenedTarget: openResult.target });
          return { ok: false, code: 'DISPOSED' };
        }
        if (!downloadQueue.some((item) => item.fileId === entry.fileId)) {
          downloadQueue.push({
            fileId: entry.fileId,
            fileName: entry.fileName,
            preopenedTarget: openResult.target,
          });
          statusAnnouncement = `Queued ${entry.fileName} for download.`;
        } else {
          abortQueuedTarget({ preopenedTarget: openResult.target });
        }
        notifyListeners();
        drainDownloadQueue();
        return { ok: true, queued: true };
      });
    }

    downloadQueue.push({
      fileId: entry.fileId,
      fileName: entry.fileName,
    });
    statusAnnouncement = `Queued ${entry.fileName} for download.`;
    notifyListeners();
    return Promise.resolve({ ok: true, queued: true });
  }

  /**
   * Queues all eligible remote files for sequential download. In browsers with
   * showDirectoryPicker(), opens the folder picker synchronously inside the click gesture.
   */
  function downloadAllRemoteFiles() {
    if (disposed || !transferCoordinator) {
      return Promise.resolve({ ok: false, code: 'UNAVAILABLE' });
    }
    const snapshot = buildUiState();
    const activeIncomingIds = new Set(
      snapshot.transfers
        .filter((t) => t.role === 'downloader' && INCOMING_BUSY_STATES.has(t.state))
        .map((t) => t.fileId),
    );
    const queuedSet = new Set(downloadQueue.map((item) => item.fileId));
    const eligible = snapshot.remoteFiles.filter(
      (file) =>
        file.availability === 'available' &&
        !file.insufficientStorage &&
        !file.exceedsProtocolLimit &&
        !file.exceedsModeLimit &&
        !activeIncomingIds.has(file.fileId) &&
        !queuedSet.has(file.fileId),
    );
    if (eligible.length === 0) {
      return Promise.resolve({ ok: false, code: 'UNAVAILABLE' });
    }

    const { capability } = evaluateCapabilitiesSnapshot();
    if (!capability.supported) {
      const result = {
        ok: false,
        code: capability.reason,
        guidance: capability.guidance,
      };
      errorBanner = formatErrorCopy(result);
      notifyListeners();
      return Promise.resolve(result);
    }

    if (
      capability.mode === 'file-system-access' &&
      typeof windowObj?.showDirectoryPicker === 'function'
    ) {
      let dirPromise;
      try {
        dirPromise = windowObj.showDirectoryPicker({ mode: 'readwrite' });
      } catch (err) {
        if (err?.name === 'AbortError') {
          return Promise.resolve({
            ok: false,
            cancelled: true,
            code: 'SAVE_CANCELLED',
          });
        }
        errorBanner = formatErrorCopy({ code: 'PERSISTENCE_OPEN_FAILED' });
        notifyListeners();
        return Promise.resolve({
          ok: false,
          code: 'PERSISTENCE_OPEN_FAILED',
        });
      }

      return Promise.resolve(dirPromise).then(
        (dirHandle) => {
          if (disposed || !transferCoordinator || !dirHandle) {
            return { ok: false, code: 'PERSISTENCE_OPEN_FAILED' };
          }
          activeBatchDirectoryHandle = dirHandle;
          const currentQueued = new Set(downloadQueue.map((item) => item.fileId));
          for (const file of eligible) {
            if (!currentQueued.has(file.fileId)) {
              downloadQueue.push({
                fileId: file.fileId,
                fileName: file.fileName,
                directoryHandle: dirHandle,
              });
              currentQueued.add(file.fileId);
            }
          }
          statusAnnouncement = `Queued ${eligible.length} file(s) for download.`;
          notifyListeners();
          drainDownloadQueue();
          return { ok: true, queuedCount: eligible.length };
        },
        (err) => {
          if (err?.name === 'AbortError') {
            return {
              ok: false,
              cancelled: true,
              code: 'SAVE_CANCELLED',
            };
          }
          errorBanner = formatErrorCopy({ code: 'PERSISTENCE_OPEN_FAILED' });
          notifyListeners();
          return { ok: false, code: 'PERSISTENCE_OPEN_FAILED' };
        },
      );
    }

    if (
      capability.mode === 'opfs-download' ||
      capability.mode === 'blob-download'
    ) {
      for (const file of eligible) {
        downloadQueue.push({
          fileId: file.fileId,
          fileName: file.fileName,
        });
      }
      statusAnnouncement = `Queued ${eligible.length} file(s) for download.`;
      notifyListeners();
      drainDownloadQueue();
      return Promise.resolve({ ok: true, queuedCount: eligible.length });
    }

    return downloadRemoteFile(eligible[0].fileId);
  }

  function pauseTransfer(transferId) {
    return transferCoordinator?.pauseTransfer(transferId) ?? false;
  }

  function resumeTransfer(transferId) {
    return transferCoordinator?.resumeTransfer(transferId) ?? Promise.resolve(false);
  }

  function cancelTransfer(transferId) {
    return transferCoordinator?.cancelTransfer(transferId) ?? Promise.resolve(false);
  }

  function dismissError() {
    errorBanner = null;
    notifyListeners();
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') {
      return () => {};
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function dispose() {
    if (disposed) {
      return;
    }
    disposed = true;
    clearAutoJoinRetry();
    if (copyTimer) {
      clearTimeout(copyTimer);
      copyTimer = null;
    }
    if (codeCopyTimer) {
      clearTimeout(codeCopyTimer);
      codeCopyTimer = null;
    }
    listeners.clear();
    pendingLocalFiles = [];
    pendingFlushPromise = null;
    reconnectSupervisor.dispose();
    teardownBoards();
    roomConnection.dispose();
    if (ownsSignalingClient) {
      signalingClient.dispose();
    }
  }

  return Object.freeze({
    createRoom,
    joinRoom,
    joinNearbyRoom,
    setNearbyVisibility,
    refreshNearbyRooms,
    leaveRoom,
    copyShareLink,
    copyRoomCode,
    shareRoomLink,
    dismissCopyFallback,
    toggleQrCode,
    addLocalFiles,
    removeLocalFile,
    reportEmptyDrop,
    downloadRemoteFile,
    downloadAllRemoteFiles,
    cancelQueuedDownload,
    clearDownloadQueue,
    clearFinishedTransfers,
    pauseTransfer,
    resumeTransfer,
    cancelTransfer,
    dismissError,
    getState: buildUiState,
    getConnection: () => roomConnection,
    getControlChannel: () =>
      roomConnection.getPeerManager().getChannel(PRODUCTION_CONTROL_CHANNEL_LABEL),
    subscribe,
    dispose,
  });
}
