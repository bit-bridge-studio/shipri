import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { createSignalingClient } from '../src/signaling/socket-client.js';
import RoomBoardApp from '../src/ui/RoomBoardApp.jsx';
import {
  createInitialRoomBoardUiState,
  createRoomBoardController,
} from '../src/ui/room-board-controller.js';
import {
  PRODUCTION_BINARY_CHANNEL_LABEL,
  PRODUCTION_CONTROL_CHANNEL_LABEL,
} from '../src/webrtc/peer-connection.js';
import { createMockSocketFactory } from './helpers/mock-socket.js';
import { createMockPeerConnectionFactory } from './helpers/mock-webrtc.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const CLIENT_SRC_DIR = path.resolve(__dirname, '../src');

async function flushAll(rounds = 32) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
  await new Promise((resolve) => setTimeout(resolve, 15));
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

async function relayKem(creator, joiner) {
  for (const [from, to] of [
    [creator, joiner],
    [joiner, creator],
  ]) {
    const findMessage = () =>
      from.emittedEvents.find((entry) => entry.event === 'room:kem' && !entry.delivered);
    await vi.waitFor(() => {
      expect(findMessage()).toBeDefined();
    });
    const message = findMessage();
    message.delivered = true;
    to.simulateServerEvent('room:kem', message.args[0]);
    await flushAll();
  }
}

function wireSignalRelay(socketA, socketB, roomId) {
  for (const [from, to, fromPeerId] of [
    [socketA, socketB, 'peer-a'],
    [socketB, socketA, 'peer-b'],
  ]) {
    const origEmit = from.emit.bind(from);
    from.emit = (event, ...args) => {
      origEmit(event, ...args);
      if (event === 'ice:get') {
        queueMicrotask(() => {
          from.simulateServerEvent('ice:credentials', {
            roomId,
            iceServers: [{ urls: ['stun:stun.shipri.test:3478'] }],
          });
        });
      }
      if (event === 'signal:forward') {
        const signalData = args[0]?.signalData;
        queueMicrotask(() => {
          to.simulateServerEvent('signal:receive', {
            roomId,
            peerId: fromPeerId,
            signalData,
          });
        });
      }
      return from;
    };
  }
}

describe('Nearby room discovery visibility toggle and one-click UI (#138)', () => {
  it('manages waiting creator Nearby visibility toggle, clears on peer join, and exposes rekeyed toggle on peer loss', async () => {
    const ioFactory = createMockSocketFactory({ idPrefix: 'nearby-vis' });
    const logEntries = [];
    const clientA = createSignalingClient({
      url: 'https://shipri.app',
      ioFactory,
      onLog: (entry) => logEntries.push(entry),
    });
    const controllerA = createRoomBoardController({
      signalingClient: clientA,
      peerConnectionFactory: createMockPeerConnectionFactory(),
      locationObj: { origin: 'https://shipri.app', pathname: '/', hash: '' },
      navigatorObj: { userAgent: 'Chrome/140' },
    });

    clientA.connect();
    const socketA = ioFactory.lastSocket;
    expect(
      socketA.emittedEvents.some((entry) => entry.event === 'nearby:list'),
    ).toBe(true);
    expect(controllerA.getState().canToggleNearbyVisibility).toBe(false);
    expect(controllerA.getState().nearbyDiscoverable).toBe(false);

    await controllerA.createRoom();
    const createPayload = socketA.emittedEvents.find(
      (entry) => entry.event === 'room:create',
    ).args[0];
    socketA.simulateServerEvent('room:created', {
      roomId: 'K7M9P',
      peerId: 'peer-a',
      negotiationDuty: 'offerer',
    });

    expect(controllerA.getState().canToggleNearbyVisibility).toBe(true);
    expect(controllerA.getState().nearbyDiscoverable).toBe(false);

    const enableRes = controllerA.setNearbyVisibility(true);
    expect(enableRes).toEqual({ ok: true, roomId: 'K7M9P', discoverable: true });
    const visEnableEmit = socketA.emittedEvents.find(
      (entry) => entry.event === 'nearby:visibility' && entry.args[0]?.discoverable === true,
    );
    expect(visEnableEmit).toBeDefined();
    expect(visEnableEmit.args[0]).toEqual({
      roomId: 'K7M9P',
      discoverable: true,
      creatorPublicKeyJwk: createPayload.creatorPublicKeyJwk,
    });
    expect(visEnableEmit.args[0].creatorPublicKeyJwk.d).toBeUndefined();

    socketA.simulateServerEvent('nearby:visibility', {
      roomId: 'K7M9P',
      discoverable: true,
    });
    expect(controllerA.getState().nearbyDiscoverable).toBe(true);

    const disableRes = controllerA.setNearbyVisibility(false);
    expect(disableRes).toEqual({ ok: true, roomId: 'K7M9P', discoverable: false });
    const visDisableEmit = socketA.emittedEvents.find(
      (entry) => entry.event === 'nearby:visibility' && entry.args[0]?.discoverable === false,
    );
    expect(visDisableEmit.args[0]).toEqual({
      roomId: 'K7M9P',
      discoverable: false,
    });

    socketA.simulateServerEvent('nearby:visibility', {
      roomId: 'K7M9P',
      discoverable: false,
    });
    expect(controllerA.getState().nearbyDiscoverable).toBe(false);

    // Re-enable before a peer joins and confirm peer:joined resets toggle cleanly
    controllerA.setNearbyVisibility(true);
    socketA.simulateServerEvent('nearby:visibility', {
      roomId: 'K7M9P',
      discoverable: true,
    });
    expect(controllerA.getState().nearbyDiscoverable).toBe(true);

    socketA.simulateServerEvent('peer:joined', {
      roomId: 'K7M9P',
      peerId: 'peer-b',
      joinerPublicKeyJwk: createPayload.creatorPublicKeyJwk,
    });
    expect(controllerA.getState().nearbyDiscoverable).toBe(false);
    expect(controllerA.getState().canToggleNearbyVisibility).toBe(false);
    expect(controllerA.setNearbyVisibility(true).ok).toBe(false);

    // Logs must never leak public JWK coordinates or key material
    const logJson = JSON.stringify(logEntries);
    expect(logJson).not.toContain(createPayload.creatorPublicKeyJwk.x);
    expect(logJson).not.toContain('creatorPublicKeyJwk');

    controllerA.dispose();
    clientA.dispose();
  });

  it('lists sanitized Nearby rooms, joins in one click with hybrid PQ encryption, and handles join errors', async () => {
    const ioFactory = createMockSocketFactory({ idPrefix: 'nearby-join' });
    const logEntries = [];
    const clientA = createSignalingClient({ url: 'https://shipri.app', ioFactory });
    const clientB = createSignalingClient({
      url: 'https://shipri.app',
      ioFactory,
      onLog: (entry) => logEntries.push(entry),
    });

    const controllerA = createRoomBoardController({
      signalingClient: clientA,
      peerConnectionFactory: createMockPeerConnectionFactory(),
      locationObj: { origin: 'https://shipri.app', pathname: '/', hash: '' },
      navigatorObj: { userAgent: 'Chrome/140' },
    });
    const controllerB = createRoomBoardController({
      signalingClient: clientB,
      peerConnectionFactory: createMockPeerConnectionFactory(),
      locationObj: { origin: 'https://shipri.app', pathname: '/', hash: '' },
      navigatorObj: { userAgent: 'Chrome/140' },
    });

    clientA.connect();
    await controllerA.createRoom();
    const socketA = ioFactory.calls[0].socket;
    const creatorPublicKeyJwk = socketA.emittedEvents.find(
      (entry) => entry.event === 'room:create',
    ).args[0].creatorPublicKeyJwk;
    socketA.simulateServerEvent('room:created', {
      roomId: 'K7M9P',
      peerId: 'peer-a',
      negotiationDuty: 'offerer',
    });

    clientB.connect();
    const socketB = ioFactory.calls[1].socket;
    wireSignalRelay(socketA, socketB, 'K7M9P');

    // Server broadcasts nearby:list containing valid + malformed entries and public JWKs
    socketB.simulateServerEvent('nearby:list', {
      rooms: [
        {
          roomId: 'K7M9P',
          createdAt: 1000,
          expiresAt: 2000,
          creatorPublicKeyJwk,
        },
        {
          roomId: 'invalid-01',
          createdAt: 1001,
          expiresAt: 2001,
          creatorPublicKeyJwk,
        },
      ],
    });

    expect(controllerB.getState().nearbyRooms).toEqual([
      { roomId: 'K7M9P', createdAt: 1000, expiresAt: 2000 },
    ]);
    expect(JSON.stringify(controllerB.getState().nearbyRooms)).not.toContain(
      creatorPublicKeyJwk.x,
    );

    // Invalid room code rejection
    const badJoin = await controllerB.joinNearbyRoom('bad-1');
    expect(badJoin.ok).toBe(false);
    expect(badJoin.code).toBe('INVALID_ROOM_ID');
    expect(controllerB.getState().errorBanner?.title).toBe('Invalid room identifier');

    // Valid one-click Nearby join (no PIN, no approval modal)
    const joinRes = await controllerB.joinNearbyRoom('k7m9p');
    expect(joinRes).toEqual({ ok: true, roomId: 'K7M9P' });
    const nearbyJoinEmit = socketB.emittedEvents.find(
      (entry) => entry.event === 'nearby:join',
    );
    expect(nearbyJoinEmit).toBeDefined();
    expect(nearbyJoinEmit.args[0].roomId).toBe('K7M9P');
    expect(nearbyJoinEmit.args[0].joinerPublicKeyJwk).toBeDefined();

    socketB.simulateServerEvent('room:joined', {
      roomId: 'K7M9P',
      peerId: 'peer-b',
      negotiationDuty: 'answerer',
      creatorPublicKeyJwk,
    });
    socketA.simulateServerEvent('peer:joined', {
      roomId: 'K7M9P',
      peerId: 'peer-b',
      joinerPublicKeyJwk: nearbyJoinEmit.args[0].joinerPublicKeyJwk,
    });

    const pmA = controllerA.getConnection().getPeerManager();
    const pmB = controllerB.getConnection().getPeerManager();
    await vi.waitFor(() => {
      expect(pmA.getPeerConnection()).not.toBeNull();
      expect(pmB.getPeerConnection()).not.toBeNull();
    });

    const ctrlA = pmA.getChannel(PRODUCTION_CONTROL_CHANNEL_LABEL);
    const binA = pmA.getChannel(PRODUCTION_BINARY_CHANNEL_LABEL);
    const pcB = pmB.getPeerConnection();
    const ctrlB = pcB.simulateRemoteDataChannel(PRODUCTION_CONTROL_CHANNEL_LABEL);
    const binB = pcB.simulateRemoteDataChannel(PRODUCTION_BINARY_CHANNEL_LABEL);
    linkReliableChannels(ctrlA, ctrlB).openBoth();
    linkReliableChannels(binA, binB).openBoth();

    await relayKem(socketA, socketB);

    await vi.waitFor(() => {
      expect(controllerA.getState().peerReady).toBe(true);
      expect(controllerB.getState().peerReady).toBe(true);
    });
    expect(controllerA.getConnection().getMasterKeyBytes()).toEqual(
      controllerB.getConnection().getMasterKeyBytes(),
    );
    expect(controllerA.getState().safetyFingerprint).toEqual(
      controllerB.getState().safetyFingerprint,
    );

    const logJsonB = JSON.stringify(logEntries);
    expect(logJsonB).not.toContain(creatorPublicKeyJwk.x);
    expect(logJsonB).not.toContain(nearbyJoinEmit.args[0].joinerPublicKeyJwk.x);
    expect(logJsonB).not.toContain('joinerPublicKeyJwk');

    // Surface server rejection clearly if Nearby join returns an error
    socketB.simulateServerEvent('room:error', {
      roomId: 'K7M9P',
      code: 'ROOM_FULL',
      message: 'This room is already occupied.',
    });
    expect(controllerB.getState().errorBanner?.title).toBe('Room is already full');

    controllerA.dispose();
    controllerB.dispose();
    clientA.dispose();
    clientB.dispose();
  });

  it('renders accessible Nearby visibility switch and one-click Nearby room list in RoomBoardApp', () => {
    const emptyEntryMarkup = renderToStaticMarkup(
      React.createElement(RoomBoardApp, {
        initialState: createInitialRoomBoardUiState({
          connectionStatus: 'connected',
          nearbyRooms: [],
        }),
      }),
    );
    expect(emptyEntryMarkup).not.toContain('Rooms on this network');

    const populatedEntryMarkup = renderToStaticMarkup(
      React.createElement(RoomBoardApp, {
        initialState: createInitialRoomBoardUiState({
          connectionStatus: 'connected',
          nearbyRooms: [
            { roomId: 'K7M9P', createdAt: 1000, expiresAt: 2000 },
            { roomId: 'R8N2Q', createdAt: 1500, expiresAt: 2500 },
          ],
        }),
      }),
    );
    expect(populatedEntryMarkup).toContain('Rooms on this network');
    expect(populatedEntryMarkup).toContain('K7M9P');
    expect(populatedEntryMarkup).toContain('R8N2Q');
    expect(populatedEntryMarkup).toContain('aria-label="Join nearby room K7M9P"');
    expect(populatedEntryMarkup).toContain('aria-label="Join nearby room R8N2Q"');
    expect(populatedEntryMarkup).not.toContain('Enter PIN');
    expect(populatedEntryMarkup).not.toContain('role="dialog"');

    const waitingRoomMarkup = renderToStaticMarkup(
      React.createElement(RoomBoardApp, {
        initialState: createInitialRoomBoardUiState({
          connectionStatus: 'connected',
          peerState: 'waiting_for_peer',
          roomId: 'K7M9P',
          hasShareUrl: true,
          canToggleNearbyVisibility: true,
          nearbyDiscoverable: false,
        }),
      }),
    );
    expect(waitingRoomMarkup).toContain('Copy Share Link');
    expect(waitingRoomMarkup).toContain('Show QR Code');
    expect(waitingRoomMarkup).toContain('Visible on this network');
    expect(waitingRoomMarkup).toContain('role="switch"');
    expect(waitingRoomMarkup).toContain('aria-checked="false"');
    expect(waitingRoomMarkup).toContain('shared Wi-Fi or CGNAT');

    const discoverableWaitingMarkup = renderToStaticMarkup(
      React.createElement(RoomBoardApp, {
        initialState: createInitialRoomBoardUiState({
          connectionStatus: 'connected',
          peerState: 'waiting_for_peer',
          roomId: 'K7M9P',
          hasShareUrl: true,
          canToggleNearbyVisibility: true,
          nearbyDiscoverable: true,
        }),
      }),
    );
    expect(discoverableWaitingMarkup).toContain('aria-checked="true"');

    const css = fs.readFileSync(path.join(CLIENT_SRC_DIR, 'index.css'), 'utf8');
    expect(css).toContain('.nearby-visibility-row');
    expect(css).toContain('.nearby-toggle-btn');
    expect(css).toContain('.nearby-room-list');
  });
});
