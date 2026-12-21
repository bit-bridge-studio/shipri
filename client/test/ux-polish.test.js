import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { createRemoteFileBoard } from '../src/board/remote-board.js';
import {
  evaluateFilePersistenceEligibility,
  formatBinaryBytes,
} from '../src/persistence/capability-limits.js';
import { createSignalingClient } from '../src/signaling/socket-client.js';
import { createTransferProgressTracker } from '../src/transfer/transfer-progress.js';
import RoomBoardApp from '../src/ui/RoomBoardApp.jsx';
import {
  createInitialRoomBoardUiState,
  createRoomBoardController,
  normalizeJoinInputValue,
} from '../src/ui/room-board-controller.js';
import { createMockSocketFactory } from './helpers/mock-socket.js';
import { createMockPeerConnectionFactory } from './helpers/mock-webrtc.js';

function createMemoryStorage() {
  const store = new Map();
  return {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
}

function createControllerForRoomTests({ navigatorObj = {}, clipboardObj } = {}) {
  const ioFactory = createMockSocketFactory({ idPrefix: 'ux-polish' });
  const signalingClient = createSignalingClient({
    url: 'https://shipri.app',
    ioFactory,
  });
  const loc = { origin: 'https://shipri.app', pathname: '/', search: '', hash: '' };
  const historyObj = { replaceState: vi.fn() };
  const effectiveNavigator = clipboardObj
    ? { ...navigatorObj, clipboard: clipboardObj }
    : navigatorObj;
  const controller = createRoomBoardController({
    signalingClient,
    peerConnectionFactory: createMockPeerConnectionFactory(),
    storage: createMemoryStorage(),
    locationObj: loc,
    historyObj,
    navigatorObj: effectiveNavigator,
    autoConnect: false,
  });
  signalingClient.connect();
  ioFactory.lastSocket.simulateConnect();
  return { controller, signalingClient, ioFactory };
}

describe('Room sharing UX polish, binary units, finished clearing, and reconnect countdown (#177)', () => {
  it('formats binary byte units consistently across RoomBoardApp and capability-limits', () => {
    expect(formatBinaryBytes(0)).toBe('0 B');
    expect(formatBinaryBytes(512)).toBe('512 B');
    expect(formatBinaryBytes(1024)).toBe('1.0 KiB');
    expect(formatBinaryBytes(1024 * 1024)).toBe('1.0 MiB');
    expect(formatBinaryBytes(10 * 1024 ** 3)).toBe('10.00 GiB');
    expect(formatBinaryBytes(256 * 1024 ** 4)).toBe('256 TiB');
    expect(formatBinaryBytes(-5)).toBe('0 B');

    const overQuota = evaluateFilePersistenceEligibility({
      fileSize: 2 * 1024 * 1024,
      capability: {
        supported: true,
        mode: 'opfs-download',
        maxProtocolFileSizeBytes: 256 * 1024 ** 4,
        maxModeFileSizeBytes: 256 * 1024 ** 4,
      },
      storageEstimate: { availableBytes: 1024 * 1024 },
    });
    expect(overQuota.eligible).toBe(false);
    expect(overQuota.guidance).toContain('1.0 MiB (1048576 bytes)');

    const markup = renderToStaticMarkup(
      React.createElement(RoomBoardApp, {
        initialState: createInitialRoomBoardUiState({
          connectionStatus: 'connected',
          roomId: 'K7M9P',
          peerReady: true,
          capability: {
            supported: true,
            mode: 'opfs-download',
            reason: null,
            guidance: null,
            maxProtocolFileSizeBytes: 256 * 1024 ** 4,
          },
          storageEstimate: { availableBytes: 1024 * 1024 },
          localFiles: [
            {
              fileId: 'aaaaaaaaaaaaaaaaaaaaaa',
              fileName: 'archive.bin',
              fileSize: 2 * 1024 * 1024,
              fileType: 'application/octet-stream',
            },
          ],
        }),
      }),
    );
    expect(markup).toContain('Estimated browser storage quota: 1.0 MiB.');
    expect(markup).toContain('2.0 MiB');
    expect(markup).not.toContain('2.0 MB');
  });

  it('normalizes typed 5-char room codes while preserving pasted URLs', () => {
    expect(normalizeJoinInputValue(' k7m 9p ')).toBe('K7M9P');
    expect(normalizeJoinInputValue('https://shipri.app/k7m9p')).toBe(
      'https://shipri.app/k7m9p',
    );
    expect(normalizeJoinInputValue('shipri.app/K7M9P')).toBe('shipri.app/K7M9P');
  });

  it('supports clickable room code copy and surfaces non-silent fallback when clipboard fails', async () => {
    const writeText = vi.fn(async () => {});
    const { controller, signalingClient, ioFactory } = createControllerForRoomTests({
      clipboardObj: { writeText },
    });
    try {
      await controller.createRoom();
      ioFactory.lastSocket.simulateServerEvent('room:created', {
        roomId: 'K7M9P',
        peerId: 'p1',
        negotiationDuty: 'offerer',
      });

      expect(await controller.copyRoomCode()).toBe(true);
      expect(writeText).toHaveBeenCalledWith('K7M9P');
      expect(controller.getState().codeCopyFeedback).toBe('Copied');
      expect(controller.getState().copyFallback).toBeNull();

      const markupWithCodeCopied = renderToStaticMarkup(
        React.createElement(RoomBoardApp, { initialState: controller.getState() }),
      );
      expect(markupWithCodeCopied).toContain('aria-label="Copy room code K7M9P"');
      expect(markupWithCodeCopied).toContain('<strong class="board-room-id">K7M9P</strong>');
      expect(markupWithCodeCopied).toContain('Copied');

      // Clipboard unavailable -> manual fallback for share link
      expect(await controller.copyShareLink({})).toBe(false);
      expect(controller.getState().copyFallback).toEqual({
        label: 'Share link',
        value: 'https://shipri.app/K7M9P',
      });

      // Clipboard rejected -> manual fallback for room code
      expect(
        await controller.copyRoomCode({
          writeText: async () => {
            throw new Error('Denied');
          },
        }),
      ).toBe(false);
      expect(controller.getState().copyFallback).toEqual({
        label: 'Room code',
        value: 'K7M9P',
      });

      const fallbackMarkup = renderToStaticMarkup(
        React.createElement(RoomBoardApp, { initialState: controller.getState() }),
      );
      expect(fallbackMarkup).toContain('Manual copy fallback');
      expect(fallbackMarkup).toContain('value="K7M9P"');

      controller.dismissCopyFallback();
      expect(controller.getState().copyFallback).toBeNull();
    } finally {
      controller.dispose();
      signalingClient.dispose();
    }
  });

  it('exposes native Share button when navigator.share exists and ignores AbortError', async () => {
    const share = vi.fn(async () => {});
    const { controller, signalingClient, ioFactory } = createControllerForRoomTests({
      navigatorObj: { share },
    });
    try {
      await controller.createRoom();
      ioFactory.lastSocket.simulateServerEvent('room:created', {
        roomId: 'K7M9P',
        peerId: 'p1',
        negotiationDuty: 'offerer',
      });

      expect(controller.getState().canNativeShare).toBe(true);
      const markup = renderToStaticMarkup(
        React.createElement(RoomBoardApp, { initialState: controller.getState() }),
      );
      expect(markup).toContain('>Share<');

      expect(await controller.shareRoomLink()).toBe(true);
      expect(share).toHaveBeenCalledWith({
        title: 'Shipri',
        text: 'Join my encrypted Shipri room (K7M9P)',
        url: 'https://shipri.app/K7M9P',
      });

      const abortErr = new Error('User cancelled');
      abortErr.name = 'AbortError';
      share.mockRejectedValueOnce(abortErr);
      expect(await controller.shareRoomLink()).toBe(false);
      expect(controller.getState().copyFallback).toBeNull();

      const noShareMarkup = renderToStaticMarkup(
        React.createElement(RoomBoardApp, {
          initialState: createInitialRoomBoardUiState({
            connectionStatus: 'connected',
            roomId: 'K7M9P',
            hasShareUrl: true,
            canNativeShare: false,
          }),
        }),
      );
      expect(noShareMarkup).not.toContain('>Share<');
    } finally {
      controller.dispose();
      signalingClient.dispose();
    }
  });

  it('clears only finished transfer rows and renders Clear finished conditionally', () => {
    const tracker = createTransferProgressTracker({ nowFn: () => 1_000 });
    tracker.registerTransfer({
      transferId: 't-active',
      fileId: 'f1',
      fileName: 'active.bin',
      totalBytes: 100,
      role: 'downloader',
      direction: 'a->b',
      state: 'active',
    });
    tracker.registerTransfer({
      transferId: 't-done',
      fileId: 'f2',
      fileName: 'done.bin',
      totalBytes: 100,
      role: 'downloader',
      direction: 'a->b',
      state: 'completed',
    });
    tracker.registerTransfer({
      transferId: 't-cancelled',
      fileId: 'f3',
      fileName: 'cancelled.bin',
      totalBytes: 100,
      role: 'owner',
      direction: 'b->a',
      state: 'cancelled',
    });
    tracker.registerTransfer({
      transferId: 't-failed',
      fileId: 'f4',
      fileName: 'failed.bin',
      totalBytes: 100,
      role: 'owner',
      direction: 'b->a',
      state: 'failed',
    });
    tracker.registerTransfer({
      transferId: 't-rejected',
      fileId: 'f5',
      fileName: 'rejected.bin',
      totalBytes: 100,
      role: 'downloader',
      direction: 'a->b',
      state: 'rejected',
    });

    const removed = tracker.clearFinishedTransfers();
    expect(removed.map((t) => t.transferId)).toEqual([
      't-done',
      't-cancelled',
      't-failed',
      't-rejected',
    ]);
    expect(tracker.getAllTransfers().map((t) => t.transferId)).toEqual(['t-active']);

    const onlyActiveMarkup = renderToStaticMarkup(
      React.createElement(RoomBoardApp, {
        initialState: createInitialRoomBoardUiState({
          connectionStatus: 'connected',
          roomId: 'K7M9P',
          transfers: tracker.getAllTransfers(),
        }),
      }),
    );
    expect(onlyActiveMarkup).not.toContain('Clear finished');

    const withFinishedMarkup = renderToStaticMarkup(
      React.createElement(RoomBoardApp, {
        initialState: createInitialRoomBoardUiState({
          connectionStatus: 'connected',
          roomId: 'K7M9P',
          transfers: removed,
        }),
      }),
    );
    expect(withFinishedMarkup).toContain('Clear finished');
    tracker.dispose();
  });

  it('tracks remote graceEndsAt and renders live reconnect countdown seconds', () => {
    const nowMs = 100_000;
    const keyBytes = new Uint8Array(32).fill(7);
    const board = createRemoteFileBoard({
      roomId: 'K7M9P',
      masterKeyBytes: keyBytes,
      graceWindowMs: 60_000,
      nowFn: () => nowMs,
      setTimeoutFn: () => 1,
      clearTimeoutFn: () => {},
    });

    try {
      expect(board.getGraceEndsAt()).toBeNull();
      board.handlePeerDisconnected();
      expect(board.getSyncState()).toBe('peer_disconnected_grace');
      expect(board.getGraceEndsAt()).toBe(160_000);

      const countdownMarkup = renderToStaticMarkup(
        React.createElement(RoomBoardApp, {
          initialState: createInitialRoomBoardUiState({
            connectionStatus: 'connected',
            peerState: 'connected',
            roomId: 'K7M9P',
            remoteSyncState: 'peer_disconnected_grace',
            remoteGraceEndsAt: Date.now() + 42_000,
          }),
        }),
      );
      expect(countdownMarkup).toMatch(/Peer disconnected \(4[12]s reconnect window\)/);

      board.clear();
      expect(board.getGraceEndsAt()).toBeNull();
    } finally {
      board.dispose();
      keyBytes.fill(0);
    }
  });
});
