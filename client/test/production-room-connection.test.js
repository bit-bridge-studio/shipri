import { testRoomId } from './helpers/room-id.js';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { encryptBinaryChunkFrame, decryptBinaryChunkFrame } from '../src/crypto/binary-framing.js';
import { generateFileId } from '../src/crypto/board-metadata.js';
import {
  encryptControlMessage,
  formatTransferDirection,
  generateTransferId,
} from '../src/crypto/control-codec.js';
import { createSignalingClient } from '../src/signaling/socket-client.js';
import {
  PRODUCTION_BINARY_CHANNEL_LABEL,
  PRODUCTION_CONTROL_CHANNEL_LABEL,
} from '../src/webrtc/peer-connection.js';
import { createProductionRoomConnection } from '../src/webrtc/room-connection.js';
import { createMockSocketFactory } from './helpers/mock-socket.js';
import { createMockPeerConnectionFactory } from './helpers/mock-webrtc.js';

function sha256Base64Url(value) {
  return createHash('sha256').update(value, 'utf8').digest('base64url');
}

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
    size: () => map.size,
  };
}

function linkReliableChannels(chA, chB) {
  const pendingToB = [];
  const pendingToA = [];
  const origSendA = chA.send.bind(chA);
  const origSendB = chB.send.bind(chB);

  chA.send = (data) => {
    origSendA(data);
    if (chB.readyState === 'open') {
      chB.simulateMessage(data);
    } else {
      pendingToB.push(data);
    }
  };
  chB.send = (data) => {
    origSendB(data);
    if (chA.readyState === 'open') {
      chA.simulateMessage(data);
    } else {
      pendingToA.push(data);
    }
  };

  return {
    openBoth: () => {
      chA.simulateOpen();
      chB.simulateOpen();
      while (pendingToB.length > 0) {
        chB.simulateMessage(pendingToB.shift());
      }
      while (pendingToA.length > 0) {
        chA.simulateMessage(pendingToA.shift());
      }
    },
  };
}

async function relayKem(creator, joiner, beforeReply) {
  for (const [from, to] of [[creator, joiner], [joiner, creator]]) {
    const findMessage = () => from.emittedEvents.find(entry => entry.event === 'room:kem' && !entry.delivered);
    await expect.poll(findMessage).toBeDefined();
    const message = findMessage();
    if (from === joiner) await beforeReply?.();
    message.delivered = true;
    to.simulateServerEvent('room:kem', message.args[0]);
    await flushAll();
  }
}

async function flushAll(rounds = 32) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
  await new Promise((resolve) => setTimeout(resolve, 15));
}

function createFullAuthSignalingHarness() {
  const baseFactory = createMockSocketFactory({ idPrefix: 'room-conn' });
  const rooms = new Map();
  let roomSeq = 0x5200;
  let peerSeq = 1;

  return function ioFactory(url, options) {
    const socket = baseFactory(url, options);
    const origEmit = socket.emit.bind(socket);

    socket.emit = (event, ...args) => {
      origEmit(event, ...args);
      const payload = args[0];

      if (event === 'room:create') {
        const roomId = testRoomId(roomSeq++);
        const peerId = `peer-${peerSeq++}`;
        rooms.set(roomId, {
          authVerifier: payload.authVerifier,
          peers: [{ socket, peerId }],
        });
        queueMicrotask(() => {
          socket.simulateServerEvent('room:created', {
            roomId,
            peerId,
            negotiationDuty: 'offerer',
          });
        });
      }

      if (event === 'room:join') {
        const room = rooms.get(payload?.roomId);
        if (!room || sha256Base64Url(payload.authToken) !== room.authVerifier) {
          queueMicrotask(() => {
            socket.simulateServerEvent('room:error', {
              roomId: payload?.roomId,
              code: 'UNAUTHORIZED',
              message: 'Invalid room token.',
            });
          });
          return socket;
        }
        const peerId = `peer-${peerSeq++}`;
        const existing = room.peers[0];
        room.peers.push({ socket, peerId });
        queueMicrotask(() => {
          socket.simulateServerEvent('room:joined', {
            roomId: payload.roomId,
            peerId,
            negotiationDuty: 'answerer',
          });
          existing?.socket.simulateServerEvent('peer:joined', {
            roomId: payload.roomId,
            peerId,
          });
        });
      }

      if (event === 'ice:get') {
        queueMicrotask(() => {
          socket.simulateServerEvent('ice:credentials', {
            roomId: payload.roomId,
            iceServers: [
              { urls: ['stun:stun.shipri.test:3478'] },
              {
                urls: ['turns:turn.shipri.test:443?transport=tcp'],
                username: '1999999999:peer',
                credential: 'ephemeral_turn_cred_secret_value',
              },
            ],
          });
        });
      }

      if (event === 'signal:forward') {
        const room = rooms.get(payload?.roomId);
        const sender = room?.peers.find((p) => p.socket === socket);
        const target = room?.peers.find((p) => p.socket !== socket);
        if (sender && target) {
          queueMicrotask(() => {
            target.socket.simulateServerEvent('signal:receive', {
              roomId: payload.roomId,
              peerId: sender.peerId,
              signalData: payload.signalData,
            });
          });
        }
      }

      if (event === 'room:leave') {
        const room = rooms.get(payload?.roomId);
        if (room) {
          const idx = room.peers.findIndex((p) => p.socket === socket);
          if (idx !== -1) {
            const [removed] = room.peers.splice(idx, 1);
            if (room.peers.length === 0) {
              rooms.delete(payload.roomId);
            } else {
              queueMicrotask(() => {
                room.peers[0].socket.simulateServerEvent('peer:left', {
                  roomId: payload.roomId,
                  peerId: removed.peerId,
                  reason: 'leave',
                });
              });
            }
          }
        }
      }

      return socket;
    };

    return socket;
  };
}

describe('production equal-peer WebRTC connection (ticket [48])', () => {
  it('fails closed when signaling substitutes a malformed ECDH public key', async () => {
    const ioFactory = createMockSocketFactory();
    const client = createSignalingClient({ url: 'https://shipri.app', ioFactory });
    const errors = [];
    const conn = createProductionRoomConnection({
      signalingClient: client,
      peerConnectionFactory: createMockPeerConnectionFactory(),
      storage: createMemoryStorage(),
      locationObj: { origin: 'https://shipri.app', pathname: '/', hash: '' },
      onError: (error) => errors.push(error),
    });
    client.connect();
    await conn.joinRoom('K7M9P');
    const socket = ioFactory.lastSocket;
    socket.simulateServerEvent('room:joined', {
      roomId: 'K7M9P', peerId: 'peer-b', negotiationDuty: 'answerer',
      creatorPublicKeyJwk: { kty: 'EC', crv: 'P-256', x: 'bad', y: 'bad', d: 'secret' },
    });
    await flushAll();
    expect(errors.some((error) => error.code === 'INVALID_KEY')).toBe(true);
    expect(conn.getMasterKeyBytes()).toBeNull();
    expect(socket.emittedEvents.some((entry) => entry.event === 'room:leave')).toBe(true);
    conn.dispose();
    client.dispose();
  });

  it.each(['leaveRoom', 'dispose'])('cancels rekey silently on %s', async (action) => {
    const ioFactory = createMockSocketFactory();
    const client = createSignalingClient({ url: 'https://shipri.app', ioFactory });
    const errors = [];
    const conn = createProductionRoomConnection({
      signalingClient: client, peerConnectionFactory: createMockPeerConnectionFactory(),
      locationObj: { origin: 'https://shipri.app', pathname: '/', hash: '' },
      onError: error => errors.push(error),
    });
    client.connect();
    await conn.createRoom();
    const socket = ioFactory.lastSocket;
    socket.simulateServerEvent('room:created', { roomId: 'K7M9P', peerId: 'peer-a', negotiationDuty: 'offerer' });
    socket.simulateServerEvent('peer:left', { roomId: 'K7M9P', peerId: 'peer-b', reason: 'leave' });
    conn[action]();
    await flushAll();
    expect(errors.some(error => error.code === 'INVALID_KEY')).toBe(false);
    expect(socket.emittedEvents.some(entry => entry.event === 'room:rekey')).toBe(false);
    conn.dispose();
    client.dispose();
  });

  it('derives a shared key from public JWKs for a clean code link and rekeys after peer loss', async () => {
    const ioFactory = createMockSocketFactory();
    const clientA = createSignalingClient({ url: 'https://shipri.app', ioFactory });
    const clientB = createSignalingClient({ url: 'https://shipri.app', ioFactory });
    const received = [];
    const connA = createProductionRoomConnection({
      onControlMessage: message => received.push(message.type),
      signalingClient: clientA,
      peerConnectionFactory: createMockPeerConnectionFactory(),
      storage: createMemoryStorage(),
      locationObj: { origin: 'https://shipri.app', pathname: '/', hash: '' },
    });
    const connB = createProductionRoomConnection({
      signalingClient: clientB,
      peerConnectionFactory: createMockPeerConnectionFactory(),
      storage: createMemoryStorage(),
      locationObj: { origin: 'https://shipri.app', pathname: '/', hash: '' },
    });
    clientA.connect();
    await connA.createRoom();
    const socketA = ioFactory.calls[0].socket;
    const creatorPublicKeyJwk = socketA.emittedEvents.find((entry) => entry.event === 'room:create').args[0].creatorPublicKeyJwk;
    expect(creatorPublicKeyJwk.d).toBeUndefined();
    socketA.simulateServerEvent('room:created', { roomId: 'K7M9P', peerId: 'peer-a', negotiationDuty: 'offerer' });
    expect(connA.getShareUrl()).toBe('https://shipri.app/room/K7M9P');

    clientB.connect();
    await connB.joinRoom('K7M9P');
    const socketB = ioFactory.calls[1].socket;
    const joinerPublicKeyJwk = socketB.emittedEvents.find((entry) => entry.event === 'room:join').args[0].joinerPublicKeyJwk;
    socketB.simulateServerEvent('room:joined', { roomId: 'K7M9P', peerId: 'peer-b', negotiationDuty: 'answerer', creatorPublicKeyJwk });
    socketA.simulateServerEvent('peer:joined', { roomId: 'K7M9P', peerId: 'peer-b', joinerPublicKeyJwk });
    socketA.simulateServerEvent('ice:credentials', {
      roomId: 'K7M9P', iceServers: [{ urls: ['stun:stun.shipri.test:3478'] }],
    });
    await relayKem(socketA, socketB, async () => {
      const channel = connA.getPeerManager().getChannel(PRODUCTION_CONTROL_CHANNEL_LABEL);
      const memberId = connB.getState().memberId;
      for (const message of [
        { type: 'PEER_HELLO', payload: { memberId, protocolVersion: 1 } },
        { type: 'BOARD_SYNC', payload: { files: [] } },
      ]) {
        const envelope = await encryptControlMessage({
          masterKeyBytes: connB.getMasterKeyBytes(), roomId: 'K7M9P', senderMemberId: memberId, message,
        });
        channel.simulateMessage(JSON.stringify(envelope));
      }
    });
    await expect.poll(() => received).toEqual(['PEER_HELLO', 'BOARD_SYNC']);
    await expect.poll(() => connA.getMasterKeyBytes()).toEqual(connB.getMasterKeyBytes());
    expect(connA.getMasterKeyBytes()).toHaveLength(32);
    const initialFingerprint = connA.getState().safetyFingerprint;
    expect(initialFingerprint).toEqual(connB.getState().safetyFingerprint);
    expect(initialFingerprint.scheme).toBe('hybrid-p256-mlkem768');
    expect(initialFingerprint.symbols).toHaveLength(4);
    expect(initialFingerprint.hexCode).toMatch(/^[0-9A-F]{4}$/);
    const fileId = generateFileId();
    const transferId = generateTransferId();
    const direction = formatTransferDirection(connA.getState().memberId, connB.getState().memberId);
    const encrypted = await encryptBinaryChunkFrame({
      masterKeyBytes: connA.getMasterKeyBytes(),
      roomId: 'K7M9P', transferId, fileId, direction, epoch: 1, chunkIndex: 0,
      plaintext: new Uint8Array([10, 20, 30]), isFinalChunk: true,
    });
    const decrypted = await decryptBinaryChunkFrame({
      masterKeyBytes: connB.getMasterKeyBytes(),
      roomId: 'K7M9P', expectedTransferId: transferId, expectedFileId: fileId,
      expectedDirection: direction, expectedEpoch: 1, expectedChunkIndex: 0,
      frameBuffer: encrypted,
    });
    expect(decrypted.ok).toBe(true);
    expect(Array.from(new Uint8Array(decrypted.plaintext))).toEqual([10, 20, 30]);

    const oldKey = connA.getMasterKeyBytes();
    socketA.simulateServerEvent('peer:left', { roomId: 'K7M9P', peerId: 'peer-b', reason: 'leave' });
    await flushAll();
    expect(connA.getMasterKeyBytes()).toBeNull();
    expect(connA.getState().safetyFingerprint).toBeNull();
    const rekeyPayload = socketA.emittedEvents.find((entry) => entry.event === 'room:rekey')?.args[0];
    expect(rekeyPayload.creatorPublicKeyJwk.d).toBeUndefined();

    const clientC = createSignalingClient({ url: 'https://shipri.app', ioFactory });
    const connC = createProductionRoomConnection({
      signalingClient: clientC,
      peerConnectionFactory: createMockPeerConnectionFactory(),
      storage: createMemoryStorage(),
      locationObj: { origin: 'https://shipri.app', pathname: '/', hash: '' },
    });
    clientC.connect();
    await connC.joinRoom('K7M9P');
    const socketC = ioFactory.calls[2].socket;
    const replacementJwk = socketC.emittedEvents.find((entry) => entry.event === 'room:join').args[0].joinerPublicKeyJwk;
    socketC.simulateServerEvent('room:joined', { roomId: 'K7M9P', peerId: 'peer-c', negotiationDuty: 'answerer', creatorPublicKeyJwk: rekeyPayload.creatorPublicKeyJwk });
    socketA.simulateServerEvent('peer:joined', { roomId: 'K7M9P', peerId: 'peer-c', joinerPublicKeyJwk: replacementJwk });
    await relayKem(socketA, socketC);
    await expect.poll(() => connA.getMasterKeyBytes()).toEqual(connC.getMasterKeyBytes());
    expect(connA.getMasterKeyBytes()).not.toEqual(oldKey);
    expect(connA.getState().safetyFingerprint).toEqual(connC.getState().safetyFingerprint);
    expect(connA.getState().safetyFingerprint.display).not.toBe(initialFingerprint.display);
    connC.leaveRoom();
    expect(connC.getState().safetyFingerprint).toBeNull();
    connC.dispose();
    clientC.dispose();
    connA.dispose();
    connB.dispose();
    expect(connB.getState().safetyFingerprint).toBeNull();
    clientA.dispose();
    clientB.dispose();
  });

  it('completes authorized room create/join, mutually authenticates channels, allows either peer to initiate control and binary traffic, and keeps secrets redacted', async () => {
    const ioFactory = createFullAuthSignalingHarness();
    const clientA = createSignalingClient({ url: 'https://shipri.app', ioFactory });
    const clientB = createSignalingClient({ url: 'https://shipri.app', ioFactory });
    const pcFactoryA = createMockPeerConnectionFactory();
    const pcFactoryB = createMockPeerConnectionFactory();

    const locA = { origin: 'https://shipri.app', pathname: '/', search: '', hash: '' };
    const storageA = createMemoryStorage();
    const statesA = [];
    const controlMsgsA = [];
    const controlMsgsB = [];
    const binaryFramesB = [];
    const errorsB = [];

    const connA = createProductionRoomConnection({
      legacyAuth: true,
      signalingClient: clientA,
      peerConnectionFactory: pcFactoryA,
      storage: storageA,
      locationObj: locA,
      historyObj: { replaceState: () => {} },
      iceTransportPolicy: 'relay',
      onStateChange: (s) => statesA.push(s),
      onControlMessage: (msg, sender) => controlMsgsA.push({ msg, sender }),
    });

    clientA.connect();
    await connA.createRoom({ origin: 'https://shipri.app' });
    await flushAll();

    const shareUrl = connA.getShareUrl();
    expect(shareUrl).toMatch(/^https:\/\/shipri\.app\/room\/[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{5}#key=[A-Za-z0-9_-]{43}$/);
    const parsedShare = new URL(shareUrl);
    const roomId = connA.getState().roomId;
    expect(storageA.size()).toBe(1);

    // Joiner opens shared URL with #key=
    const locB = {
      origin: parsedShare.origin,
      pathname: parsedShare.pathname,
      search: '',
      hash: parsedShare.hash,
    };
    const storageB = createMemoryStorage();

    const connB = createProductionRoomConnection({
      legacyAuth: true,
      signalingClient: clientB,
      peerConnectionFactory: pcFactoryB,
      storage: storageB,
      locationObj: locB,
      historyObj: { replaceState: () => { locB.hash = ''; } },
      iceTransportPolicy: 'relay',
      onControlMessage: (msg, sender) => controlMsgsB.push({ msg, sender }),
      onBinaryFrame: (frame) => binaryFramesB.push(frame),
      onError: (err) => errorsB.push(err),
    });

    clientB.connect();
    await connB.joinRoom(roomId);
    await flushAll();

    // Fragment stripped on joiner
    expect(locB.hash).toBe('');

    const pcA = connA.getPeerManager().getPeerConnection();
    const pcB = connB.getPeerManager().getPeerConnection();
    const ctrlA = connA.getPeerManager().getChannel(PRODUCTION_CONTROL_CHANNEL_LABEL);
    const binA = connA.getPeerManager().getChannel(PRODUCTION_BINARY_CHANNEL_LABEL);
    const ctrlB = pcB.simulateRemoteDataChannel(PRODUCTION_CONTROL_CHANNEL_LABEL);
    const binB = pcB.simulateRemoteDataChannel(PRODUCTION_BINARY_CHANNEL_LABEL);

    const ctrlLink = linkReliableChannels(ctrlA, ctrlB);
    const binLink = linkReliableChannels(binA, binB);

    ctrlLink.openBoth();
    binLink.openBoth();
    pcA.simulateIceConnectionStateChange('connected');
    pcA.simulateConnectionStateChange('connected');
    await flushAll();

    // Mutual PEER_HELLO completes, making peerReady true on both sides
    await expect.poll(() => connA.getState().peerReady).toBe(true);
    await expect.poll(() => connB.getState().peerReady).toBe(true);
    expect(connA.getState().remoteMemberId).toBe(connB.getState().memberId);
    expect(connB.getState().remoteMemberId).toBe(connA.getState().memberId);
    expect(connA.getState().selectedPath).toEqual({ mode: 'relay', relayed: true });

    // EITHER peer can initiate authenticated control messages (B -> A AND A -> B)
    const fileId = generateFileId();
    const transferId = generateTransferId();
    const direction = formatTransferDirection(
      connA.getState().memberId,
      connB.getState().memberId,
    );

    await connB.sendControlMessage({
      type: 'DOWNLOAD_REQUEST',
      payload: { transferId, fileId, direction, initialEpoch: 1 },
    });
    await connA.sendControlMessage({
      type: 'TRANSFER_PAUSE',
      payload: { transferId, direction, epoch: 1 },
    });
    await flushAll();

    expect(controlMsgsA.some((entry) => entry.msg.type === 'DOWNLOAD_REQUEST')).toBe(true);
    expect(controlMsgsB.some((entry) => entry.msg.type === 'TRANSFER_PAUSE')).toBe(true);

    // Binary chunk encrypted frame over shipri-binary
    const activeKeyA = connA.getMasterKeyBytes();
    const frameBuf = await encryptBinaryChunkFrame({
      masterKeyBytes: activeKeyA,
      roomId,
      transferId,
      fileId,
      direction,
      epoch: 1,
      chunkIndex: 0,
      plaintext: new Uint8Array([10, 20, 30]),
      isFinalChunk: true,
    });
    expect(connA.sendBinaryFrame(frameBuf)).toBe(true);
    await flushAll();
    expect(binaryFramesB).toHaveLength(1);
    const decoded = await decryptBinaryChunkFrame({
      masterKeyBytes: connB.getMasterKeyBytes(),
      roomId,
      expectedTransferId: transferId,
      expectedFileId: fileId,
      expectedDirection: direction,
      expectedEpoch: 1,
      expectedChunkIndex: 0,
      frameBuffer: binaryFramesB[0],
    });
    expect(decoded.ok).toBe(true);
    expect(Array.from(new Uint8Array(decoded.plaintext))).toEqual([10, 20, 30]);

    // Forged/tampered control payload fails closed without disturbing session
    ctrlB.simulateMessage(JSON.stringify({ v: 1, senderMemberId: connA.getState().memberId, iv: 'AAAAAAAAAAAAAAAA', ciphertext: 'AAAAAAAAAAAAAAAAAAAAAAAA' }));
    await flushAll();
    expect(errorsB.some((e) => e.code === 'DECRYPTION_FAILED')).toBe(true);

    // State snapshots contain zero key/token/credential/SDP exposure
    const serializedStates = JSON.stringify(statesA);
    expect(serializedStates).not.toContain(parsedShare.hash.slice(5));
    expect(serializedStates).not.toContain('ephemeral_turn_cred_secret_value');

    // Leave clears keys and connection
    connA.leaveRoom();
    expect(connA.getShareUrl()).toBeNull();
    expect(connA.getMasterKeyBytes()).toBeNull();
    expect(storageA.size()).toBe(0);

    connA.dispose();
    connB.dispose();
    clientA.dispose();
    clientB.dispose();
  });
});
