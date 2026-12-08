import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import RoomBoardApp from '../src/ui/RoomBoardApp.jsx';
import { createSignalingClient } from '../src/signaling/socket-client.js';
import {
  createPeerConnectionManager,
  inspectSelectedPath,
} from '../src/webrtc/peer-connection.js';
import { createMockSocketFactory } from './helpers/mock-socket.js';

function createStatsReport(entries) {
  return new Map(entries);
}

describe('Local LAN P2P path indicator & candidate-pair classification (#139)', () => {
  it('classifies nominated WebRTC getStats() candidate pairs into local_lan, direct, relay, or unknown without leaking candidate IPs', () => {
    const hostHostReport = createStatsReport([
      [
        'pair-1',
        {
          type: 'candidate-pair',
          selected: true,
          nominated: true,
          state: 'succeeded',
          localCandidateId: 'loc-host',
          remoteCandidateId: 'rem-host',
        },
      ],
      [
        'loc-host',
        {
          id: 'loc-host',
          type: 'local-candidate',
          candidateType: 'host',
          ip: '192.168.1.42',
          address: '192.168.1.42',
          port: 51234,
        },
      ],
      [
        'rem-host',
        {
          id: 'rem-host',
          type: 'remote-candidate',
          candidateType: 'HOST',
          ip: '192.168.1.88',
          address: '192.168.1.88',
          port: 52345,
        },
      ],
    ]);

    const hostHostResult = inspectSelectedPath(hostHostReport);
    expect(hostHostResult).toEqual({ mode: 'local_lan', relayed: false });
    expect(JSON.stringify(hostHostResult)).not.toContain('192.168.1.');

    // transport.selectedCandidatePairId fallback when candidate-pair.selected is omitted
    const transportSelectedReport = createStatsReport([
      [
        'transport-0',
        {
          id: 'transport-0',
          type: 'transport',
          selectedCandidatePairId: 'pair-transport',
        },
      ],
      [
        'pair-transport',
        {
          id: 'pair-transport',
          type: 'candidate-pair',
          state: 'in-progress',
          localCandidateId: 'loc-host-2',
          remoteCandidateId: 'rem-host-2',
        },
      ],
      [
        'loc-host-2',
        { id: 'loc-host-2', type: 'local-candidate', candidateType: 'host' },
      ],
      [
        'rem-host-2',
        { id: 'rem-host-2', type: 'remote-candidate', candidateType: 'host' },
      ],
    ]);
    expect(inspectSelectedPath(transportSelectedReport)).toEqual({
      mode: 'local_lan',
      relayed: false,
    });

    // srflx <-> host -> direct
    const srflxHostReport = createStatsReport([
      [
        'pair-srflx',
        {
          type: 'candidate-pair',
          nominated: true,
          state: 'succeeded',
          localCandidateId: 'loc-srflx',
          remoteCandidateId: 'rem-host',
        },
      ],
      [
        'loc-srflx',
        { id: 'loc-srflx', type: 'local-candidate', candidateType: 'srflx' },
      ],
      [
        'rem-host',
        { id: 'rem-host', type: 'remote-candidate', candidateType: 'host' },
      ],
    ]);
    expect(inspectSelectedPath(srflxHostReport)).toEqual({
      mode: 'direct',
      relayed: false,
    });

    // prflx <-> srflx -> direct
    const prflxSrflxReport = createStatsReport([
      [
        'pair-prflx',
        {
          type: 'candidate-pair',
          selected: true,
          localCandidateId: 'loc-prflx',
          remoteCandidateId: 'rem-srflx',
        },
      ],
      [
        'loc-prflx',
        { id: 'loc-prflx', type: 'local-candidate', candidateType: 'prflx' },
      ],
      [
        'rem-srflx',
        { id: 'rem-srflx', type: 'remote-candidate', candidateType: 'srflx' },
      ],
    ]);
    expect(inspectSelectedPath(prflxSrflxReport)).toEqual({
      mode: 'direct',
      relayed: false,
    });

    // relay <-> host and host <-> relay -> relay
    const relayHostReport = createStatsReport([
      [
        'pair-relay-1',
        {
          type: 'candidate-pair',
          selected: true,
          localCandidateId: 'loc-relay',
          remoteCandidateId: 'rem-host',
        },
      ],
      [
        'loc-relay',
        { id: 'loc-relay', type: 'local-candidate', candidateType: 'relay' },
      ],
      [
        'rem-host',
        { id: 'rem-host', type: 'remote-candidate', candidateType: 'host' },
      ],
    ]);
    expect(inspectSelectedPath(relayHostReport)).toEqual({
      mode: 'relay',
      relayed: true,
    });

    const hostRelayReport = createStatsReport([
      [
        'pair-relay-2',
        {
          type: 'candidate-pair',
          selected: true,
          localCandidateId: 'loc-host',
          remoteCandidateId: 'rem-relay',
        },
      ],
      [
        'loc-host',
        { id: 'loc-host', type: 'local-candidate', candidateType: 'host' },
      ],
      [
        'rem-relay',
        { id: 'rem-relay', type: 'remote-candidate', candidateType: 'relay' },
      ],
    ]);
    expect(inspectSelectedPath(hostRelayReport)).toEqual({
      mode: 'relay',
      relayed: true,
    });

    // Missing, null, or incomplete stats fallbacks
    expect(inspectSelectedPath(null)).toEqual({
      mode: 'unknown',
      relayed: false,
    });
    expect(inspectSelectedPath(new Map())).toEqual({
      mode: 'unknown',
      relayed: false,
    });
    expect(
      inspectSelectedPath(
        createStatsReport([
          [
            'pair-missing-cands',
            {
              type: 'candidate-pair',
              selected: true,
              localCandidateId: 'missing-1',
              remoteCandidateId: 'missing-2',
            },
          ],
        ]),
      ),
    ).toEqual({
      mode: 'unknown',
      relayed: false,
    });
  });

  it('renders Local LAN P2P, Direct P2P, and TURN Relay path badges in RoomBoardApp accurately', () => {
    const lanHtml = renderToStaticMarkup(
      React.createElement(RoomBoardApp, {
        initialState: {
          connectionStatus: 'connected',
          roomId: 'ship-88aa',
          peerState: 'connected',
          peerReady: true,
          selectedPath: { mode: 'local_lan', relayed: false },
          statusAnnouncement: 'Encrypted Local LAN P2P connection ready.',
        },
      }),
    );
    expect(lanHtml).toContain('Local LAN P2P');
    expect(lanHtml).toContain('lan-pill');
    expect(lanHtml).not.toContain('TURN Relay');
    expect(lanHtml).not.toContain('Direct P2P');

    const directHtml = renderToStaticMarkup(
      React.createElement(RoomBoardApp, {
        initialState: {
          connectionStatus: 'connected',
          roomId: 'ship-88aa',
          peerState: 'connected',
          peerReady: true,
          selectedPath: { mode: 'direct', relayed: false },
          statusAnnouncement: 'Encrypted peer connection ready.',
        },
      }),
    );
    expect(directHtml).toContain('Direct P2P');
    expect(directHtml).not.toContain('Local LAN P2P');

    const relayHtml = renderToStaticMarkup(
      React.createElement(RoomBoardApp, {
        initialState: {
          connectionStatus: 'connected',
          roomId: 'ship-88aa',
          peerState: 'connected',
          peerReady: true,
          selectedPath: { mode: 'relay', relayed: true },
          statusAnnouncement:
            'Connected via TURN relay. Throughput may be capped by relay limits.',
        },
      }),
    );
    expect(relayHtml).toContain('TURN Relay (throughput may be capped)');
    expect(relayHtml).not.toContain('Local LAN P2P');
  });

  it('updates selectedPath cleanly across ICE state changes from direct to local_lan to relay', async () => {
    const baseFactory = createMockSocketFactory({ idPrefix: 'lan-test' });
    const signalingClient = createSignalingClient({
      url: 'https://signal.example.test',
      ioFactory: baseFactory,
    });
    signalingClient.connect();

    const iceStatsSequence = [
      createStatsReport([
        [
          'p1',
          {
            type: 'candidate-pair',
            selected: true,
            localCandidateId: 'l1',
            remoteCandidateId: 'r1',
          },
        ],
        ['l1', { id: 'l1', type: 'local-candidate', candidateType: 'srflx' }],
        ['r1', { id: 'r1', type: 'remote-candidate', candidateType: 'host' }],
      ]),
      createStatsReport([
        [
          'p2',
          {
            type: 'candidate-pair',
            selected: true,
            localCandidateId: 'l2',
            remoteCandidateId: 'r2',
          },
        ],
        [
          'l2',
          {
            id: 'l2',
            type: 'local-candidate',
            candidateType: 'host',
            ip: '192.168.10.5',
          },
        ],
        [
          'r2',
          {
            id: 'r2',
            type: 'remote-candidate',
            candidateType: 'host',
            ip: '192.168.10.6',
          },
        ],
      ]),
      createStatsReport([
        [
          'p3',
          {
            type: 'candidate-pair',
            selected: true,
            localCandidateId: 'l3',
            remoteCandidateId: 'r3',
          },
        ],
        ['l3', { id: 'l3', type: 'local-candidate', candidateType: 'relay' }],
        ['r3', { id: 'r3', type: 'remote-candidate', candidateType: 'host' }],
      ]),
    ];

    let statsCall = 0;
    const fakePc = {
      signalingState: 'stable',
      iceGatheringState: 'complete',
      iceConnectionState: 'new',
      connectionState: 'new',
      onicecandidate: null,
      onicegatheringstatechange: null,
      oniceconnectionstatechange: null,
      onconnectionstatechange: null,
      onsignalingstatechange: null,
      ondatachannel: null,
      createDataChannel(label) {
        return {
          label,
          readyState: 'connecting',
          close() {},
          send() {},
        };
      },
      async createOffer() {
        return { type: 'offer', sdp: 'v=0\r\n' };
      },
      async setLocalDescription(desc) {
        this.localDescription = desc;
      },
      async getStats() {
        return iceStatsSequence[Math.min(statsCall++, iceStatsSequence.length - 1)];
      },
      close() {},
    };

    const states = [];
    const manager = createPeerConnectionManager({
      signalingClient,
      peerConnectionFactory: () => fakePc,
      onStateChange: (snapshot) => states.push(snapshot),
    });

    const socket = baseFactory.lastSocket;
    socket.simulateConnect();
    const originalEmit = socket.emit.bind(socket);
    socket.emit = (event, payload) => {
      originalEmit(event, payload);
      if (event === 'room:create') {
        queueMicrotask(() => {
          socket.simulateServerEvent('room:created', {
            roomId: 'ship-11aa',
            peerId: 'peer-a',
            negotiationDuty: 'offerer',
          });
        });
      } else if (event === 'ice:get') {
        queueMicrotask(() => {
          socket.simulateServerEvent('ice:credentials', {
            roomId: payload.roomId,
            iceServers: [{ urls: ['stun:stun.example.test:3478'] }],
          });
        });
      }
      return socket;
    };

    signalingClient.createRoom();
    await new Promise((r) => setTimeout(r, 10));
    socket.simulateServerEvent('peer:joined', {
      roomId: 'ship-11aa',
      peerId: 'peer-b',
    });
    await new Promise((r) => setTimeout(r, 20));

    // Transition 1: direct (srflx <-> host)
    fakePc.iceConnectionState = 'connected';
    fakePc.oniceconnectionstatechange?.();
    await new Promise((r) => setTimeout(r, 10));
    expect(manager.getState().selectedPath).toEqual({
      mode: 'direct',
      relayed: false,
    });

    // Transition 2: local_lan (host <-> host)
    fakePc.connectionState = 'connected';
    fakePc.onconnectionstatechange?.();
    await new Promise((r) => setTimeout(r, 10));
    expect(manager.getState().selectedPath).toEqual({
      mode: 'local_lan',
      relayed: false,
    });
    expect(JSON.stringify(manager.getState())).not.toContain('192.168.10.');

    // Transition 3: relay (relay <-> host)
    fakePc.iceConnectionState = 'completed';
    fakePc.oniceconnectionstatechange?.();
    await new Promise((r) => setTimeout(r, 10));
    expect(manager.getState().selectedPath).toEqual({
      mode: 'relay',
      relayed: true,
    });

    manager.dispose();
    signalingClient.dispose();
  });
});
