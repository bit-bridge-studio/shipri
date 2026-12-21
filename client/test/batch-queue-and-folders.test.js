import { describe, expect, it, vi } from 'vitest';
import { extractFilesFromDataTransfer } from '../src/board/folder-drop.js';
import {
  openDirectorySaveTarget,
  resolveUniqueDirectoryFileName,
  sanitizeSuggestedFileName,
} from '../src/persistence/file-persistence.js';
import { createSignalingClient } from '../src/signaling/socket-client.js';
import { createRoomBoardController } from '../src/ui/room-board-controller.js';
import { createChunkCryptoProcessor } from '../src/workers/chunk-worker-client.js';
import { createMockSocketFactory } from './helpers/mock-socket.js';
import { createMockPeerConnectionFactory } from './helpers/mock-webrtc.js';

function createFakeFile(name, size = 12) {
  const bytes = new Uint8Array(size).fill(0x41);
  return {
    name,
    size: bytes.byteLength,
    type: 'application/octet-stream',
    lastModified: 1_785_300_000_000,
    slice(start = 0, end = bytes.byteLength) {
      const sub = bytes.slice(start, end);
      return {
        async arrayBuffer() {
          return sub.buffer.slice(sub.byteOffset, sub.byteOffset + sub.byteLength);
        },
      };
    },
  };
}

function createMockDirectoryHandle(existingNames = []) {
  const files = new Map();
  for (const name of existingNames) {
    files.set(name, { chunks: [], closed: true, aborted: false });
  }
  return {
    files,
    async getFileHandle(name, { create = false } = {}) {
      if (!files.has(name)) {
        if (!create) {
          const err = new Error('Not found');
          err.name = 'NotFoundError';
          throw err;
        }
        files.set(name, { chunks: [], closed: false, aborted: false });
      }
      const record = files.get(name);
      return {
        name,
        async createWritable() {
          return {
            async write(chunk) {
              record.chunks.push(new Uint8Array(chunk));
            },
            async close() {
              record.closed = true;
            },
            async abort() {
              record.aborted = true;
            },
          };
        },
      };
    },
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
  const flush = (ch, queue) => {
    if (ch.readyState === 'open') {
      while (queue.length > 0) {
        ch.simulateMessage(queue.shift());
      }
    }
  };
  chA.addEventListener('open', () => flush(chA, pendingToA));
  chB.addEventListener('open', () => flush(chB, pendingToB));
}

function attachPeerRelay(sockA, sockB) {
  const peers = [
    { socket: sockA, other: sockB, peerId: 'pA' },
    { socket: sockB, other: sockA, peerId: 'pB' },
  ];
  for (const { socket, other, peerId } of peers) {
    const origEmit = socket.emit.bind(socket);
    socket.emit = (event, ...args) => {
      origEmit(event, ...args);
      const payload = args[0];
      if (event === 'ice:get') {
        queueMicrotask(() => {
          socket.simulateServerEvent('ice:credentials', {
            roomId: payload.roomId,
            iceServers: [{ urls: ['stun:stun.shipri.test:3478'] }],
          });
        });
      }
      if (event === 'signal:forward') {
        queueMicrotask(() => {
          other.simulateServerEvent('signal:receive', {
            roomId: payload.roomId,
            peerId,
            signalData: payload.signalData,
          });
        });
      }
    };
  }
}

describe('Batch transfer queue, Download All, and folder drag-and-drop (#176)', () => {
  it('recursively expands nested folders across multi-batch readEntries and falls back to dataTransfer.files', async () => {
    const f1 = createFakeFile('root.txt');
    const f2 = createFakeFile('nested-a.bin');
    const f3 = createFakeFile('nested-b.bin');

    const nestedDir = {
      isFile: false,
      isDirectory: true,
      createReader() {
        let step = 0;
        return {
          readEntries(cb) {
            if (step === 0) {
              step += 1;
              cb([{ isFile: true, isDirectory: false, file: (ok) => ok(f2) }]);
            } else if (step === 1) {
              step += 1;
              cb([{ isFile: true, isDirectory: false, file: (ok) => ok(f3) }]);
            } else {
              cb([]);
            }
          },
        };
      },
    };

    const rootDir = {
      isFile: false,
      isDirectory: true,
      createReader() {
        let done = false;
        return {
          readEntries(cb) {
            if (!done) {
              done = true;
              cb([
                { isFile: true, isDirectory: false, file: (ok) => ok(f1) },
                nestedDir,
              ]);
            } else {
              cb([]);
            }
          },
        };
      },
    };

    const expanded = await extractFilesFromDataTransfer({
      items: [{ webkitGetAsEntry: () => rootDir }],
      files: [],
    });
    expect(expanded.map((f) => f.name)).toEqual([
      'root.txt',
      'nested-a.bin',
      'nested-b.bin',
    ]);

    const fallback = await extractFilesFromDataTransfer({
      files: [f1, f2],
    });
    expect(fallback.map((f) => f.name)).toEqual(['root.txt', 'nested-a.bin']);
  });

  it('sanitizes filenames and resolves collision-safe unique names in a directory handle', async () => {
    expect(sanitizeSuggestedFileName('.')).toBe('download');
    expect(sanitizeSuggestedFileName('..')).toBe('download');
    expect(sanitizeSuggestedFileName('../evil.txt')).toBe('.._evil.txt');

    const dir = createMockDirectoryHandle(['report.pdf', 'report (1).pdf']);
    expect(await resolveUniqueDirectoryFileName(dir, 'report.pdf')).toBe(
      'report (2).pdf',
    );
    expect(await resolveUniqueDirectoryFileName(dir, 'fresh.txt')).toBe(
      'fresh.txt',
    );

    const openRes = await openDirectorySaveTarget({
      directoryHandle: dir,
      fileName: 'report.pdf',
    });
    expect(openRes.ok).toBe(true);
    expect(openRes.savedName).toBe('report (2).pdf');
    await openRes.target.write(new Uint8Array([1, 2, 3]));
    await openRes.target.close();
    expect(dir.files.get('report (2).pdf').closed).toBe(true);
  });

  it('queues Download All through a single showDirectoryPicker call and streams files sequentially', async () => {
    const ioFactory = createMockSocketFactory();
    const pcFactory = createMockPeerConnectionFactory();
    const dirHandle = createMockDirectoryHandle();
    const showDirectoryPicker = vi.fn(async () => dirHandle);
    const noopStorage = {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    };

    const cryptoA = createChunkCryptoProcessor();
    const cryptoB = createChunkCryptoProcessor();
    const ctrlA = createRoomBoardController({
      signalingClient: createSignalingClient({
        url: 'https://shipri.example',
        ioFactory,
      }),
      peerConnectionFactory: pcFactory,
      storage: noopStorage,
      locationObj: { origin: 'https://shipri.example', pathname: '/', hash: '' },
      historyObj: { replaceState: () => {} },
      windowObj: { isSecureContext: true },
      navigatorObj: {},
      cryptoProcessor: cryptoA,
      autoConnect: true,
    });
    const ctrlB = createRoomBoardController({
      signalingClient: createSignalingClient({
        url: 'https://shipri.example',
        ioFactory,
      }),
      peerConnectionFactory: pcFactory,
      storage: noopStorage,
      locationObj: { origin: 'https://shipri.example', pathname: '/', hash: '' },
      historyObj: { replaceState: () => {} },
      windowObj: {
        isSecureContext: true,
        showSaveFilePicker: async () => {
          throw new Error('Should not call individual file picker during Download All');
        },
        showDirectoryPicker,
      },
      navigatorObj: {},
      cryptoProcessor: cryptoB,
      autoConnect: true,
    });

    try {
      const sockA = ioFactory.calls[0].socket;
      const sockB = ioFactory.calls[1].socket;
      attachPeerRelay(sockA, sockB);
      sockA.simulateConnect();
      sockB.simulateConnect();

      await ctrlA.createRoom();
      const created = sockA.emittedEvents.find((e) => e.event === 'room:create');
      sockA.simulateServerEvent('room:created', {
        roomId: 'K7M9P',
        peerId: 'pA',
        negotiationDuty: 'offerer',
      });
      await ctrlB.joinRoom('K7M9P');
      const joined = sockB.emittedEvents.find((e) => e.event === 'room:join');
      sockB.simulateServerEvent('room:joined', {
        roomId: 'K7M9P',
        peerId: 'pB',
        negotiationDuty: 'answerer',
        creatorPublicKeyJwk: created.args[0].creatorPublicKeyJwk,
      });
      sockA.simulateServerEvent('peer:joined', {
        roomId: 'K7M9P',
        peerId: 'pB',
        joinerPublicKeyJwk: joined.args[0].joinerPublicKeyJwk,
      });
      await vi.waitFor(() => {
        expect(sockA.emittedEvents.some((e) => e.event === 'room:kem')).toBe(true);
      });
      const kemOffer = sockA.emittedEvents.find((e) => e.event === 'room:kem');
      sockB.simulateServerEvent('room:kem', kemOffer.args[0]);
      await vi.waitFor(() => {
        expect(sockB.emittedEvents.some((e) => e.event === 'room:kem')).toBe(true);
      });
      const kemReply = sockB.emittedEvents.find((e) => e.event === 'room:kem');
      sockA.simulateServerEvent('room:kem', kemReply.args[0]);

      await vi.waitFor(() => {
        expect(pcFactory.instances.length).toBeGreaterThanOrEqual(2);
      });
      const pcA = pcFactory.instances[0];
      const pcB = pcFactory.instances[1];
      await vi.waitFor(() => {
        expect(
          pcA.createdDataChannels.some((c) => c.label === 'shipri-control'),
        ).toBe(true);
        expect(
          pcA.createdDataChannels.some((c) => c.label === 'shipri-binary'),
        ).toBe(true);
      });
      const ctrlChA = pcA.createdDataChannels.find((c) => c.label === 'shipri-control');
      const binChA = pcA.createdDataChannels.find((c) => c.label === 'shipri-binary');
      const ctrlChB = pcB.simulateRemoteDataChannel('shipri-control');
      const binChB = pcB.simulateRemoteDataChannel('shipri-binary');
      linkReliableChannels(ctrlChA, ctrlChB);
      linkReliableChannels(binChA, binChB);
      ctrlChA.simulateOpen();
      binChA.simulateOpen();
      ctrlChB.simulateOpen();
      binChB.simulateOpen();
      pcA.simulateIceConnectionStateChange('connected');
      pcA.simulateConnectionStateChange('connected');
      pcB.simulateIceConnectionStateChange('connected');
      pcB.simulateConnectionStateChange('connected');

      await vi.waitFor(() => {
        expect(ctrlA.getState().peerReady).toBe(true);
        expect(ctrlB.getState().peerReady).toBe(true);
      });

      await ctrlA.addLocalFiles([
        createFakeFile('batch-1.bin', 64),
        createFakeFile('batch-2.bin', 96),
      ]);

      await vi.waitFor(() => {
        expect(ctrlB.getState().remoteFiles).toHaveLength(2);
      });

      const res = await ctrlB.downloadAllRemoteFiles();
      expect(res.ok).toBe(true);
      expect(showDirectoryPicker).toHaveBeenCalledTimes(1);

      await vi.waitFor(
        () => {
          const completed = ctrlB
            .getState()
            .transfers.filter((t) => t.state === 'completed');
          expect(completed).toHaveLength(2);
        },
        { timeout: 5_000 },
      );

      expect(dirHandle.files.has('batch-1.bin')).toBe(true);
      expect(dirHandle.files.has('batch-2.bin')).toBe(true);
      expect(dirHandle.files.get('batch-1.bin').closed).toBe(true);
      expect(dirHandle.files.get('batch-2.bin').closed).toBe(true);
      expect(ctrlB.getState().downloadQueueCount).toBe(0);
    } finally {
      ctrlA.dispose();
      ctrlB.dispose();
      await cryptoA.dispose();
      await cryptoB.dispose();
    }
  });

  it('expands FileSystemDirectoryHandle via getAsFileSystemHandle and ignores empty-folder stubs (#185)', async () => {
    const f1 = createFakeFile('modern-root.txt', 10);
    const f2 = createFakeFile('modern-nested.bin', 20);
    const nestedDirHandle = {
      kind: 'directory',
      async *values() {
        yield { kind: 'file', getFile: async () => f2 };
      },
    };
    const rootDirHandle = {
      kind: 'directory',
      async *values() {
        yield { kind: 'file', getFile: async () => f1 };
        yield nestedDirHandle;
      },
    };

    const expanded = await extractFilesFromDataTransfer({
      items: [
        {
          kind: 'file',
          getAsFileSystemHandle: async () => rootDirHandle,
        },
      ],
      files: [createFakeFile('folder-stub', 0)],
    });
    expect(expanded.map((f) => f.name)).toEqual([
      'modern-root.txt',
      'modern-nested.bin',
    ]);

    const emptyDirHandle = {
      kind: 'directory',
      async *values() {},
    };
    const emptyExpanded = await extractFilesFromDataTransfer({
      items: [
        {
          kind: 'file',
          getAsFileSystemHandle: async () => emptyDirHandle,
        },
      ],
      files: [createFakeFile('empty-folder-stub', 0)],
    });
    expect(emptyExpanded).toEqual([]);

    // Synthetic/non-FS items where getAsFileSystemHandle resolves null fall back to getAsFile()
    const directFallback = await extractFilesFromDataTransfer({
      items: [
        {
          kind: 'file',
          getAsFileSystemHandle: async () => null,
          webkitGetAsEntry: () => null,
          getAsFile: () => f1,
        },
      ],
      files: [],
    });
    expect(directFallback.map((f) => f.name)).toEqual(['modern-root.txt']);
  });

  it('stages files added while waiting_for_peer, supports removal, syncs on peer join, and clears on leave (#185)', async () => {
    const ioFactory = createMockSocketFactory();
    const pcFactory = createMockPeerConnectionFactory();
    const noopStorage = {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    };
    const cryptoA = createChunkCryptoProcessor();
    const cryptoB = createChunkCryptoProcessor();

    const ctrlA = createRoomBoardController({
      signalingClient: createSignalingClient({
        url: 'https://shipri.example',
        ioFactory,
      }),
      peerConnectionFactory: pcFactory,
      storage: noopStorage,
      locationObj: { origin: 'https://shipri.example', pathname: '/', hash: '' },
      historyObj: { replaceState: () => {} },
      windowObj: { isSecureContext: true },
      navigatorObj: {},
      cryptoProcessor: cryptoA,
      autoConnect: true,
    });
    const ctrlB = createRoomBoardController({
      signalingClient: createSignalingClient({
        url: 'https://shipri.example',
        ioFactory,
      }),
      peerConnectionFactory: pcFactory,
      storage: noopStorage,
      locationObj: { origin: 'https://shipri.example', pathname: '/', hash: '' },
      historyObj: { replaceState: () => {} },
      windowObj: { isSecureContext: true },
      navigatorObj: {},
      cryptoProcessor: cryptoB,
      autoConnect: true,
    });

    try {
      const sockA = ioFactory.calls[0].socket;
      const sockB = ioFactory.calls[1].socket;
      attachPeerRelay(sockA, sockB);
      sockA.simulateConnect();
      sockB.simulateConnect();

      await ctrlA.createRoom();
      const created = sockA.emittedEvents.find((e) => e.event === 'room:create');
      sockA.simulateServerEvent('room:created', {
        roomId: 'K7M9P',
        peerId: 'pA',
        negotiationDuty: 'offerer',
      });
      await vi.waitFor(() => {
        expect(ctrlA.getState().peerState).toBe('waiting_for_peer');
      });

      // Stage two files before peer B joins, then remove one while still waiting
      const stageRes = await ctrlA.addLocalFiles([
        createFakeFile('staged-keep.txt', 32),
        createFakeFile('staged-drop.txt', 16),
      ]);
      expect(stageRes.advertised).toHaveLength(2);
      expect(ctrlA.getState().localFiles.map((f) => f.fileName)).toEqual([
        'staged-keep.txt',
        'staged-drop.txt',
      ]);
      expect(ctrlA.getState().statusAnnouncement).toContain('Staged 2 file(s)');

      const dropId = ctrlA
        .getState()
        .localFiles.find((f) => f.fileName === 'staged-drop.txt').fileId;
      expect(await ctrlA.removeLocalFile(dropId)).toBe(true);
      expect(ctrlA.getState().localFiles.map((f) => f.fileName)).toEqual([
        'staged-keep.txt',
      ]);

      // Empty drop reports explicit status
      ctrlA.reportEmptyDrop();
      expect(ctrlA.getState().statusAnnouncement).toContain('No shareable files');

      // Peer B joins -> hybrid handshake -> staged-keep.txt auto-syncs via BOARD_SYNC
      await ctrlB.joinRoom('K7M9P');
      const joined = sockB.emittedEvents.find((e) => e.event === 'room:join');
      sockB.simulateServerEvent('room:joined', {
        roomId: 'K7M9P',
        peerId: 'pB',
        negotiationDuty: 'answerer',
        creatorPublicKeyJwk: created.args[0].creatorPublicKeyJwk,
      });
      sockA.simulateServerEvent('peer:joined', {
        roomId: 'K7M9P',
        peerId: 'pB',
        joinerPublicKeyJwk: joined.args[0].joinerPublicKeyJwk,
      });
      await vi.waitFor(() => {
        expect(sockA.emittedEvents.some((e) => e.event === 'room:kem')).toBe(true);
      });
      const kemOffer = sockA.emittedEvents.find((e) => e.event === 'room:kem');
      sockB.simulateServerEvent('room:kem', kemOffer.args[0]);
      await vi.waitFor(() => {
        expect(sockB.emittedEvents.some((e) => e.event === 'room:kem')).toBe(true);
      });
      const kemReply = sockB.emittedEvents.find((e) => e.event === 'room:kem');
      sockA.simulateServerEvent('room:kem', kemReply.args[0]);

      await vi.waitFor(() => {
        expect(pcFactory.instances.length).toBeGreaterThanOrEqual(2);
      });
      const pcA = pcFactory.instances[0];
      const pcB = pcFactory.instances[1];
      await vi.waitFor(() => {
        expect(
          pcA.createdDataChannels.some((c) => c.label === 'shipri-control'),
        ).toBe(true);
      });
      const ctrlChA = pcA.createdDataChannels.find((c) => c.label === 'shipri-control');
      const binChA = pcA.createdDataChannels.find((c) => c.label === 'shipri-binary');
      const ctrlChB = pcB.simulateRemoteDataChannel('shipri-control');
      const binChB = pcB.simulateRemoteDataChannel('shipri-binary');
      linkReliableChannels(ctrlChA, ctrlChB);
      linkReliableChannels(binChA, binChB);
      ctrlChA.simulateOpen();
      binChA.simulateOpen();
      ctrlChB.simulateOpen();
      binChB.simulateOpen();
      pcA.simulateIceConnectionStateChange('connected');
      pcA.simulateConnectionStateChange('connected');
      pcB.simulateIceConnectionStateChange('connected');
      pcB.simulateConnectionStateChange('connected');

      await vi.waitFor(() => {
        expect(ctrlB.getState().remoteFiles.map((f) => f.fileName)).toEqual([
          'staged-keep.txt',
        ]);
      });

      // Leaving clears any staged files in a new waiting room
      ctrlA.leaveRoom();
      await ctrlA.createRoom();
      sockA.simulateServerEvent('room:created', {
        roomId: 'P8M4N',
        peerId: 'pA2',
        negotiationDuty: 'offerer',
      });
      await ctrlA.addLocalFiles([createFakeFile('ephemeral.txt', 8)]);
      expect(ctrlA.getState().localFiles).toHaveLength(1);
      ctrlA.leaveRoom();
      expect(ctrlA.getState().localFiles).toEqual([]);
    } finally {
      ctrlA.dispose();
      ctrlB.dispose();
      await cryptoA.dispose();
      await cryptoB.dispose();
    }
  });
});
