import {
  decryptControlMessage,
  encryptControlMessage,
} from '../crypto/control-codec.js';
import { createFragmentKeyLifecycle } from '../crypto/fragment-key.js';
import { sanitizeNearbyPublicKeyJwk } from '../crypto/nearby-ecdh.js';
import { createHybridPqSession } from '../crypto/hybrid-pq-handshake.js';
import {
  buildRoomShareUrl,
  createRoomAuthorizationSession,
} from '../crypto/room-auth.js';
import { sanitizeTextValue } from '../signaling/socket-client.js';
import {
  PRODUCTION_BINARY_CHANNEL_LABEL,
  PRODUCTION_CONTROL_CHANNEL_LABEL,
  createPeerConnectionManager,
} from './peer-connection.js';

const CANONICAL_ROOM_ID_PATTERN = /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{5}$/;

function sanitizeNearbyRoomsList(rawRooms) {
  if (!Array.isArray(rawRooms)) {
    return [];
  }
  const seen = new Set();
  const sanitized = [];
  for (const entry of rawRooms) {
    const roomId = typeof entry?.roomId === 'string' ? entry.roomId : '';
    if (!CANONICAL_ROOM_ID_PATTERN.test(roomId) || seen.has(roomId)) {
      continue;
    }
    seen.add(roomId);
    sanitized.push(
      Object.freeze({
        roomId,
        createdAt: typeof entry?.createdAt === 'number' && Number.isFinite(entry.createdAt)
          ? entry.createdAt
          : null,
        expiresAt: typeof entry?.expiresAt === 'number' && Number.isFinite(entry.expiresAt)
          ? entry.expiresAt
          : null,
      }),
    );
  }
  return sanitized;
}

function resolveOrigin(locationObj, explicitOrigin) {
  if (typeof explicitOrigin === 'string' && explicitOrigin.trim() !== '') {
    return explicitOrigin.trim();
  }
  if (typeof locationObj?.origin === 'string' && locationObj.origin !== 'null') {
    return locationObj.origin;
  }
  return 'http://localhost:5173';
}

/**
 * High-level equal-peer production room connection composing URL-fragment keys,
 * HKDF room authorization, generation-scoped WebRTC channels, and encrypted
 * shipri-control-v1 messaging with zero prototype UI/log dependencies.
 */
export function createProductionRoomConnection(options = {}) {
  if (!options || !options.signalingClient) {
    throw new TypeError(
      'Expected options.signalingClient to create production room connection.',
    );
  }

  const {
    signalingClient,
    peerConnectionFactory,
    storage = globalThis.window?.sessionStorage,
    locationObj = globalThis.window?.location,
    historyObj = globalThis.window?.history,
    iceTransportPolicy = 'all',
    iceGatheringTimeoutMs,
    onStateChange,
    onControlMessage,
    onBinaryFrame,
    onPeerReady,
    onPeerLeft,
    onError,
    legacyAuth = false,
  } = options;

  let disposed = false;
  let shareUrl = null;
  let shareOrigin = resolveOrigin(locationObj, options.origin);
  let remoteMemberId = null;
  let observedPeerGeneration = 0;
  let helloSentForGeneration = -1;
  let peerReadyNotified = false;
  let lastError = null;
  let controlSendChain = Promise.resolve();

  const keyLifecycle = createFragmentKeyLifecycle({
    storage: legacyAuth ? storage : null,
    memoryOnly: !legacyAuth,
    locationObj,
    historyObj,
  });
  const handshake = createHybridPqSession();
  let pendingPeer = null;
  let handshakeTimer;
  let safetyFingerprint = null;
  let nearbyDiscoverable = false;
  let nearbyRooms = [];

  function resetHandshake() {
    clearTimeout(handshakeTimer);
    pendingPeer = null;
    safetyFingerprint = null;
    handshake.clear();
  }

  function failHandshake() {
    leaveRoom();
    forwardError({ code: 'INVALID_KEY', message: 'Room key agreement failed.' });
  }

  function beginExchange(roomId, jwk, creator) {
    if (legacyAuth || disposed || !handshake.getBundle()) return;
    const ecdhPublicKeyJwk = sanitizeNearbyPublicKeyJwk(jwk);
    if (!ecdhPublicKeyJwk || pendingPeer || authSession.getState().roomId !== roomId) {
      failHandshake();
      return;
    }
    pendingPeer = { roomId, ecdhPublicKeyJwk, creator, earlyControls: [] };
    safetyFingerprint = null;
    handshakeTimer = setTimeout(failHandshake, 15000);
    if (creator) {
      const { scheme, mlKemPublicKey } = handshake.getBundle();
      signalingClient.emitRaw('room:kem', { roomId, scheme, mlKemPublicKey });
    }
  }

  async function completeExchange(payload) {
    const peer = pendingPeer;
    if (!peer || disposed || peer.roomId !== payload?.roomId) return;
    const { roomId, scheme, mlKemPublicKey, mlKemCipherText, proof } = payload;
    try {
      const result = await handshake.complete(roomId, {
        scheme, ecdhPublicKeyJwk: peer.ecdhPublicKeyJwk,
        ...(peer.creator ? { mlKemCipherText } : { mlKemPublicKey }),
      }, proof);
      if (disposed || peer !== pendingPeer) return;
      const bound = keyLifecycle.createForRoom(roomId, { masterKeyBytes: result.masterKeyBytes });
      clearTimeout(handshakeTimer);
      handshake.clear();
      if (!bound.ok) return failHandshake();
      safetyFingerprint = result.safetyFingerprint ?? null;
      if (!peer.creator) {
        signalingClient.emitRaw('room:kem', {
          roomId, scheme, mlKemCipherText: result.bundle.mlKemCipherText, proof: result.proof,
        });
      }
      sendHelloIfReady();
      // Keep queueing during decryption so live messages cannot overtake the backlog.
      while (peer.earlyControls.length) {
        await handleInboundControlData(peer.earlyControls.shift());
        if (pendingPeer !== peer) return;
      }
      pendingPeer = null;
      emitState();
    } catch {
      if (peer === pendingPeer && !disposed) failHandshake();
    }
  }

  function buildSanitizedState() {
    const peerStateSnapshot = peerManager.getState();
    const authSnapshot = authSession.getState();
    const activeSession = keyLifecycle.getActiveSession();
    const controlState =
      peerStateSnapshot.channelStates[PRODUCTION_CONTROL_CHANNEL_LABEL] ??
      'closed';
    const binaryState =
      peerStateSnapshot.channelStates[PRODUCTION_BINARY_CHANNEL_LABEL] ??
      'closed';
    const peerReady = Boolean(
      !disposed &&
        activeSession &&
        remoteMemberId &&
        controlState === 'open' &&
        binaryState === 'open',
    );
    const activeRoomId = peerStateSnapshot.roomId ?? authSnapshot.roomId;
    const canToggleNearbyVisibility = Boolean(
      !legacyAuth &&
        !disposed &&
        activeRoomId &&
        peerStateSnapshot.peerState === 'waiting_for_peer' &&
        peerStateSnapshot.negotiationDuty === 'offerer' &&
        handshake.getBundle()?.ecdhPublicKeyJwk,
    );
    const visibleNearbyRooms =
      legacyAuth || disposed
        ? []
        : nearbyRooms.filter((entry) => entry.roomId !== activeRoomId);

    return {
      disposed,
      connectionStatus: peerStateSnapshot.connectionStatus,
      authStatus: authSnapshot.status,
      roomId: activeRoomId,
      peerState: peerStateSnapshot.peerState,
      negotiationDuty: peerStateSnapshot.negotiationDuty,
      generation: peerStateSnapshot.generation,
      iceTransportPolicy: peerStateSnapshot.iceTransportPolicy,
      selectedPath: peerStateSnapshot.selectedPath,
      controlChannelState: controlState,
      binaryChannelState: binaryState,
      memberId: activeSession?.memberId ?? null,
      remoteMemberId,
      peerReady,
      safetyFingerprint: activeSession ? safetyFingerprint : null,
      canToggleNearbyVisibility,
      nearbyDiscoverable: Boolean(canToggleNearbyVisibility && nearbyDiscoverable),
      nearbyRooms: Object.freeze(visibleNearbyRooms),
      hasShareUrl: Boolean(shareUrl),
      lastError: lastError ? { ...lastError } : null,
    };
  }

  function emitState() {
    const snapshot = buildSanitizedState();
    if (
      snapshot.peerReady &&
      !peerReadyNotified &&
      typeof onPeerReady === 'function'
    ) {
      peerReadyNotified = true;
      onPeerReady({
        roomId: snapshot.roomId,
        memberId: snapshot.memberId,
        remoteMemberId: snapshot.remoteMemberId,
      });
    } else if (!snapshot.peerReady) {
      peerReadyNotified = false;
    }

    if (typeof onStateChange === 'function') {
      onStateChange(snapshot);
    }
  }

  function forwardError(err) {
    const safeError = {
      code:
        typeof err?.code === 'string'
          ? sanitizeTextValue(err.code, { maxLength: 64 })
          : 'UNKNOWN_ERROR',
      message:
        sanitizeTextValue(err?.message, { maxLength: 160 }) ||
        'Connection error.',
    };
    lastError = safeError;
    keyLifecycle.handleTerminalRoomError(safeError.code);
    if (!keyLifecycle.getActiveSession()) {
      safetyFingerprint = null;
    }
    if (typeof onError === 'function') {
      onError({ ...safeError });
    }
    emitState();
  }

  const authSession = createRoomAuthorizationSession({
    signalingClient,
    onStateChange: () => emitState(),
    onAuthError: (err) => forwardError(err),
  });

  function sendEncryptedControlInternal(message) {
    const session = keyLifecycle.getActiveSession();
    const channel = peerManager.getChannel(PRODUCTION_CONTROL_CHANNEL_LABEL);
    if (
      disposed ||
      !session ||
      !channel ||
      channel.readyState !== 'open'
    ) {
      return Promise.reject(
        new Error('Control channel or active room key is unavailable.'),
      );
    }
    const genAtSend = peerManager.getState().generation;
    controlSendChain = controlSendChain.then(async () => {
      const currentChannel = peerManager.getChannel(
        PRODUCTION_CONTROL_CHANNEL_LABEL,
      );
      if (
        disposed ||
        peerManager.getState().generation !== genAtSend ||
        !currentChannel ||
        currentChannel.readyState !== 'open'
      ) {
        throw new Error('Control channel closed before send completed.');
      }
      const envelope = await encryptControlMessage({
        masterKeyBytes: session.masterKeyBytes,
        roomId: session.roomId,
        senderMemberId: session.memberId,
        message,
      });
      currentChannel.send(JSON.stringify(envelope));
    });
    return controlSendChain;
  }

  async function handleInboundControlData(rawData) {
    const session = keyLifecycle.getActiveSession();
    const genAtReceive = peerManager.getState().generation;
    const roomAtReceive = session?.roomId ?? null;
    if (disposed || !session || typeof rawData !== 'string') {
      return;
    }

    let envelope;
    try {
      envelope = JSON.parse(rawData);
    } catch {
      forwardError({
        code: 'INVALID_CONTROL_MESSAGE',
        message: 'Received malformed control payload.',
      });
      return;
    }

    const result = await decryptControlMessage({
      masterKeyBytes: session.masterKeyBytes,
      roomId: roomAtReceive,
      expectedSenderMemberId: remoteMemberId ?? undefined,
      envelope,
    });

    if (
      disposed ||
      peerManager.getState().generation !== genAtReceive ||
      keyLifecycle.getActiveSession() !== session
    ) {
      return;
    }

    if (!result.ok) {
      forwardError({
        code: result.code,
        message: 'Control message verification failed.',
      });
      return;
    }

    if (result.senderMemberId === session.memberId) {
      forwardError({
        code: 'SENDER_MISMATCH',
        message: 'Control message sender matches local member identity.',
      });
      return;
    }

    if (result.message.type === 'PEER_HELLO') {
      const peerMember = result.message.payload.memberId;
      if (peerMember !== result.senderMemberId) {
        forwardError({
          code: 'SENDER_MISMATCH',
          message: 'PEER_HELLO memberId does not match authenticated sender.',
        });
        return;
      }
      remoteMemberId = peerMember;
      emitState();
    }

    if (typeof onControlMessage === 'function') {
      onControlMessage(result.message, result.senderMemberId);
    }
  }

  function sendHelloIfReady() {
    if (peerManager.getChannel(PRODUCTION_CONTROL_CHANNEL_LABEL)?.readyState !== 'open') return;
    const session = keyLifecycle.getActiveSession();
    const gen = peerManager.getState().generation;
    if (session && helloSentForGeneration !== gen) {
      helloSentForGeneration = gen;
      void sendEncryptedControlInternal({
        type: 'PEER_HELLO',
        payload: {
          memberId: session.memberId,
          protocolVersion: 1,
        },
      }).catch(() => {});
    }
  }

  const peerManager = createPeerConnectionManager({
    signalingClient,
    peerConnectionFactory,
    iceTransportPolicy,
    iceGatheringTimeoutMs,
    onStateChange: (peerSnapshot) => {
      if (peerSnapshot.generation !== observedPeerGeneration) {
        observedPeerGeneration = peerSnapshot.generation;
        remoteMemberId = null;
        peerReadyNotified = false;
      }
      emitState();
    },
    onChannelOpen: (label) => {
      if (disposed) {
        return;
      }
      if (label === PRODUCTION_CONTROL_CHANNEL_LABEL) {
        sendHelloIfReady();
      }
      emitState();
    },
    onChannelClose: () => emitState(),
    onChannelMessage: (label, data) => {
      if (disposed) {
        return;
      }
      if (label === PRODUCTION_CONTROL_CHANNEL_LABEL) {
        // WebRTC can open before the creator has verified the KEM reply.
        if (pendingPeer) {
          if (typeof data !== 'string' || data.length > 65536 || pendingPeer.earlyControls.length >= 8) {
            failHandshake();
            return;
          }
          pendingPeer.earlyControls.push(data);
          return;
        }
        void handleInboundControlData(data);
        return;
      }
      if (label === PRODUCTION_BINARY_CHANNEL_LABEL) {
        if (!keyLifecycle.getActiveSession()) {
          return;
        }
        if (typeof onBinaryFrame === 'function') {
          onBinaryFrame(data);
        }
      }
    },
    onError: (err) => forwardError(err),
  });

  const unsubscribers = [
    signalingClient.subscribeStatus((status) => {
      if (legacyAuth || disposed) {
        return;
      }
      if (status?.status === 'connected') {
        signalingClient.emitRaw('nearby:list', {});
        return;
      }
      if (status?.status === 'disconnected') {
        resetHandshake();
        keyLifecycle.wipeForLeave();
        shareUrl = null;
        nearbyDiscoverable = false;
        nearbyRooms = [];
        emitState();
      }
    }),
    signalingClient.subscribeServerEvent('nearby:list', (payload) => {
      if (legacyAuth || disposed) {
        return;
      }
      nearbyRooms = sanitizeNearbyRoomsList(payload?.rooms);
      emitState();
    }),
    signalingClient.subscribeServerEvent('nearby:visibility', (payload) => {
      if (legacyAuth || disposed) {
        return;
      }
      const currentRoomId =
        peerManager.getState().roomId ?? authSession.getState().roomId;
      if (
        payload?.roomId === currentRoomId &&
        typeof payload?.discoverable === 'boolean'
      ) {
        nearbyDiscoverable = payload.discoverable;
        emitState();
      }
    }),
    signalingClient.subscribeServerEvent('room:created', (payload) => {
      if (disposed || typeof payload?.roomId !== 'string') {
        return;
      }
      if (!legacyAuth) {
        nearbyDiscoverable = false;
        shareUrl = buildRoomShareUrl({ origin: shareOrigin, roomId: payload.roomId });
        remoteMemberId = null;
        peerReadyNotified = false;
        emitState();
        return;
      }
      const bound = keyLifecycle.bindCreatedRoom(payload.roomId);
      if (!bound.ok) {
        forwardError(bound);
        return;
      }
      shareUrl = buildRoomShareUrl({
        origin: shareOrigin,
        roomId: bound.roomId,
        masterKeyBase64Url: bound.masterKeyBase64Url,
      });
      remoteMemberId = null;
      peerReadyNotified = false;
      emitState();
    }),

    signalingClient.subscribeServerEvent('room:joined', (payload) => {
      nearbyDiscoverable = false;
      beginExchange(payload?.roomId, payload?.creatorPublicKeyJwk, false);
    }),
    signalingClient.subscribeServerEvent('peer:joined', (payload) => {
      nearbyDiscoverable = false;
      beginExchange(payload?.roomId, payload?.joinerPublicKeyJwk, true);
    }),
    signalingClient.subscribeServerEvent('room:kem', completeExchange),

    signalingClient.subscribeServerEvent('peer:left', (payload) => {
      if (disposed) {
        return;
      }
      remoteMemberId = null;
      peerReadyNotified = false;
      nearbyDiscoverable = false;
      if (!legacyAuth) {
        resetHandshake();
        keyLifecycle.wipeForLeave();
        const roomId = payload?.roomId;
        if (typeof roomId === 'string' && authSession.getState().roomId === roomId) {
          void handshake.start(true).then(({ ecdhPublicKeyJwk: publicKeyJwk }) => {
            if (!disposed && authSession.getState().roomId === roomId) {
              signalingClient.emitRaw('room:rekey', { roomId, creatorPublicKeyJwk: publicKeyJwk });
              emitState();
            }
          }).catch(() => {
            if (!disposed && authSession.getState().roomId === roomId) {
              forwardError({ code: 'INVALID_KEY', message: 'Room rekey failed.' });
            }
          });
        }
      }
      emitState();
      if (typeof onPeerLeft === 'function') {
        onPeerLeft({
          roomId: payload?.roomId ?? null,
          reason: payload?.reason === 'disconnect' ? 'disconnect' : 'leave',
        });
      }
    }),
  ];

  async function createRoom({ origin } = {}) {
    if (disposed) {
      throw new Error('Room connection has been disposed.');
    }
    shareOrigin = resolveOrigin(locationObj, origin ?? options.origin);
    shareUrl = null;
    remoteMemberId = null;
    lastError = null;
    if (!legacyAuth) {
      nearbyDiscoverable = false;
      resetHandshake();
      keyLifecycle.wipeForLeave();
      const { ecdhPublicKeyJwk: publicKeyJwk } = await handshake.start(true);
      signalingClient.emitRaw('room:create', { creatorPublicKeyJwk: publicKeyJwk });
      emitState();
      return { status: 'creating' };
    }
    const prepared = keyLifecycle.prepareCreation();
    await authSession.createAuthorizedRoom(prepared.masterKeyBytes);
    // Zero temporary returned copy after auth verifier derivation
    prepared.masterKeyBytes.fill(0);
    emitState();
    return { status: 'creating' };
  }

  async function joinRoom(targetRoomId) {
    if (disposed) {
      throw new Error('Room connection has been disposed.');
    }
    shareUrl = null;
    remoteMemberId = null;
    lastError = null;
    if (!legacyAuth) {
      nearbyDiscoverable = false;
      resetHandshake();
      keyLifecycle.wipeForLeave();
      const { ecdhPublicKeyJwk: publicKeyJwk } = await handshake.start(false);
      signalingClient.emitRaw('room:join', { roomId: targetRoomId, joinerPublicKeyJwk: publicKeyJwk });
      emitState();
      return { ok: true, roomId: targetRoomId };
    }
    const resolved = keyLifecycle.resolveForRoom(targetRoomId);
    if (!resolved.ok) {
      forwardError(resolved);
      return resolved;
    }
    await authSession.joinAuthorizedRoom(targetRoomId, resolved.masterKeyBytes);
    emitState();
    return { ok: true, roomId: targetRoomId };
  }

  async function joinNearbyRoom(targetRoomId) {
    if (disposed || legacyAuth) {
      return { ok: false, code: 'UNAVAILABLE' };
    }
    shareUrl = null;
    remoteMemberId = null;
    lastError = null;
    nearbyDiscoverable = false;
    resetHandshake();
    keyLifecycle.wipeForLeave();
    const { ecdhPublicKeyJwk: publicKeyJwk } = await handshake.start(false);
    signalingClient.emitRaw('nearby:join', {
      roomId: targetRoomId,
      joinerPublicKeyJwk: publicKeyJwk,
    });
    emitState();
    return { ok: true, roomId: targetRoomId };
  }

  function setNearbyVisibility(discoverable) {
    if (disposed || legacyAuth) {
      return { ok: false, code: 'UNAVAILABLE' };
    }
    const peerSnapshot = peerManager.getState();
    const activeRoomId = peerSnapshot.roomId ?? authSession.getState().roomId;
    if (
      !activeRoomId ||
      peerSnapshot.peerState !== 'waiting_for_peer' ||
      peerSnapshot.negotiationDuty !== 'offerer'
    ) {
      return { ok: false, code: 'UNAUTHORIZED' };
    }
    const nextDiscoverable = Boolean(discoverable);
    if (nextDiscoverable) {
      const creatorPublicKeyJwk = handshake.getBundle()?.ecdhPublicKeyJwk ?? null;
      if (!creatorPublicKeyJwk) {
        return { ok: false, code: 'SERVER_BUSY' };
      }
      signalingClient.emitRaw('nearby:visibility', {
        roomId: activeRoomId,
        discoverable: true,
        creatorPublicKeyJwk,
      });
    } else {
      signalingClient.emitRaw('nearby:visibility', {
        roomId: activeRoomId,
        discoverable: false,
      });
    }
    return { ok: true, roomId: activeRoomId, discoverable: nextDiscoverable };
  }

  function refreshNearbyRooms() {
    if (disposed || legacyAuth) {
      return false;
    }
    signalingClient.emitRaw('nearby:list', {});
    return true;
  }

  function sendControlMessage(message) {
    return sendEncryptedControlInternal(message);
  }

  function sendBinaryFrame(frameBuffer) {
    const channel = peerManager.getChannel(PRODUCTION_BINARY_CHANNEL_LABEL);
    if (
      disposed ||
      !channel ||
      channel.readyState !== 'open' ||
      (!(frameBuffer instanceof ArrayBuffer) && !ArrayBuffer.isView(frameBuffer))
    ) {
      return false;
    }
    channel.send(frameBuffer);
    return true;
  }

  function leaveRoom() {
    shareUrl = null;
    remoteMemberId = null;
    peerReadyNotified = false;
    nearbyDiscoverable = false;
    resetHandshake();
    keyLifecycle.wipeForLeave();
    authSession.leaveAuthorizedRoom();
    peerManager.leaveRoom();
    emitState();
  }

  function dispose() {
    if (disposed) {
      return;
    }
    disposed = true;
    shareUrl = null;
    remoteMemberId = null;
    peerReadyNotified = false;
    nearbyDiscoverable = false;
    nearbyRooms = [];
    while (unsubscribers.length > 0) {
      const unsub = unsubscribers.pop();
      unsub();
    }
    peerManager.dispose();
    authSession.dispose();
    resetHandshake();
    handshake.dispose();
    keyLifecycle.wipeForLeave();
  }

  function reconnect() {
    if (disposed) {
      return false;
    }
    remoteMemberId = null;
    peerReadyNotified = false;
    const ok = peerManager.reconnect();
    emitState();
    return ok;
  }

  if (
    !legacyAuth &&
    !disposed &&
    signalingClient.getStatus?.().status === 'connected'
  ) {
    signalingClient.emitRaw('nearby:list', {});
  }

  return Object.freeze({
    createRoom,
    joinRoom,
    joinNearbyRoom,
    setNearbyVisibility,
    refreshNearbyRooms,
    leaveRoom,
    reconnect,
    setIceTransportPolicy: (policy) => peerManager.setIceTransportPolicy(policy),
    sendControlMessage,
    sendBinaryFrame,
    getState: buildSanitizedState,
    getShareUrl: () => shareUrl,
    getPublicKeyJwk: () => handshake.getBundle()?.ecdhPublicKeyJwk ?? null,
    getMasterKeyBytes: () => {
      const bytes = keyLifecycle.getActiveSession()?.masterKeyBytes;
      return bytes instanceof Uint8Array ? new Uint8Array(bytes) : null;
    },
    getPeerManager: () => peerManager,
    dispose,
  });
}
