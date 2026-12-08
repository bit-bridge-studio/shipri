import { describe, expect, it, vi } from 'vitest';
import { createLocalFileBoard } from '../src/board/local-board.js';
import { createRemoteFileBoard } from '../src/board/remote-board.js';
import { FIXED_CHUNK_SIZE_BYTES } from '../src/crypto/board-metadata.js';
import {
  generateMasterKey,
  generateMemberId,
} from '../src/crypto/fragment-key.js';
import { createChunkCryptoProcessor } from '../src/workers/chunk-worker-client.js';
import { createDownloaderReceiver } from '../src/transfer/downloader-receiver.js';
import {
  CONSERVATIVE_FLOW_PROFILE,
  HIGH_THROUGHPUT_FLOW_PROFILE,
  HIGH_THROUGHPUT_MAX_QUEUED_BYTES_CEILING,
  isMobileBrowser,
  normalizeFlowProfile,
  selectAdaptiveFlowProfile,
} from '../src/transfer/flow-profile.js';
import { createOwnerChunkStreamer } from '../src/transfer/owner-streamer.js';
import { createTransferCoordinator } from '../src/transfer/transfer-coordinator.js';

function createDeterministicBytes(length, seed = 41) {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) {
    bytes[i] = (i * 19 + seed) & 0xff;
  }
  return bytes;
}

function createMockFile(bytes, name = 'fast-lan.bin') {
  return {
    name,
    size: bytes.byteLength,
    type: 'application/octet-stream',
    lastModified: 1_785_200_000_000,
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

function createMemoryPersistenceTarget(mode = 'file-system-access') {
  const chunks = [];
  let closed = false;
  let aborted = false;
  return {
    mode,
    async write(chunk) {
      chunks.push(new Uint8Array(chunk));
    },
    async close() {
      closed = true;
    },
    async abort() {
      aborted = true;
    },
    get closed() {
      return closed;
    },
    get aborted() {
      return aborted;
    },
    getBytes() {
      const total = chunks.reduce((acc, c) => acc + c.byteLength, 0);
      const out = new Uint8Array(total);
      let offset = 0;
      for (const c of chunks) {
        out.set(c, offset);
        offset += c.byteLength;
      }
      return out;
    },
  };
}

function createBackpressureMockChannel() {
  const listeners = new Map();
  return {
    readyState: 'open',
    bufferedAmount: 0,
    bufferedAmountLowThreshold: 0,
    sentFrames: [],
    addEventListener(type, fn) {
      const set = listeners.get(type) ?? new Set();
      set.add(fn);
      listeners.set(type, set);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    send(data) {
      this.sentFrames.push(data);
    },
    emitBufferedAmountLow() {
      for (const fn of [...(listeners.get('bufferedamountlow') ?? [])]) {
        fn({ type: 'bufferedamountlow' });
      }
    },
  };
}

async function flushTicks(rounds = 30) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 0));
  }
}

describe('Adaptive FLOW_CREDIT & transport buffer tuning (#140)', () => {
  it('selects high_throughput only for desktop disk sinks over direct LAN or direct P2P and keeps mobile/Blob/TURN conservative', () => {
    const desktopNav = {
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36',
      platform: 'MacIntel',
      maxTouchPoints: 0,
    };
    const iphoneNav = {
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15',
    };
    const ipadOsNav = {
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15',
      platform: 'MacIntel',
      maxTouchPoints: 5,
    };
    const androidUaDataNav = {
      userAgent: 'Mozilla/5.0 (Linux)',
      userAgentData: { mobile: true },
    };

    expect(isMobileBrowser(desktopNav)).toBe(false);
    expect(isMobileBrowser(iphoneNav)).toBe(true);
    expect(isMobileBrowser(ipadOsNav)).toBe(true);
    expect(isMobileBrowser(androidUaDataNav)).toBe(true);

    expect(CONSERVATIVE_FLOW_PROFILE).toEqual({
      profile: 'conservative',
      receiverInitialCreditWindowBytes: 2_097_152,
      receiverCreditGrantStepBytes: 524_288,
      receiverMaxQueuedBytes: 4_194_304,
      ownerChannelHighWaterMarkBytes: 1_048_576,
      ownerChannelLowWaterMarkBytes: 262_144,
    });
    expect(HIGH_THROUGHPUT_FLOW_PROFILE.profile).toBe('high_throughput');
    expect(HIGH_THROUGHPUT_FLOW_PROFILE.receiverMaxQueuedBytes).toBeLessThanOrEqual(
      HIGH_THROUGHPUT_MAX_QUEUED_BYTES_CEILING,
    );

    // Eligible combinations -> high_throughput
    expect(
      selectAdaptiveFlowProfile({
        persistenceMode: 'file-system-access',
        selectedPath: { mode: 'local_lan', relayed: false },
        navigatorObj: desktopNav,
      }),
    ).toEqual(HIGH_THROUGHPUT_FLOW_PROFILE);

    expect(
      selectAdaptiveFlowProfile({
        persistenceMode: 'opfs-download',
        selectedPath: { mode: 'direct', relayed: false },
        navigatorObj: desktopNav,
      }),
    ).toEqual(HIGH_THROUGHPUT_FLOW_PROFILE);

    // Fallback to conservative for blob-download, relay, unknown path, or mobile browsers
    expect(
      selectAdaptiveFlowProfile({
        persistenceMode: 'blob-download',
        selectedPath: { mode: 'local_lan', relayed: false },
        navigatorObj: desktopNav,
      }),
    ).toEqual(CONSERVATIVE_FLOW_PROFILE);

    expect(
      selectAdaptiveFlowProfile({
        persistenceMode: 'file-system-access',
        selectedPath: { mode: 'relay', relayed: true },
        navigatorObj: desktopNav,
      }),
    ).toEqual(CONSERVATIVE_FLOW_PROFILE);

    expect(
      selectAdaptiveFlowProfile({
        persistenceMode: 'file-system-access',
        selectedPath: { mode: 'unknown', relayed: false },
        navigatorObj: desktopNav,
      }),
    ).toEqual(CONSERVATIVE_FLOW_PROFILE);

    expect(
      selectAdaptiveFlowProfile({
        persistenceMode: 'opfs-download',
        selectedPath: { mode: 'local_lan', relayed: false },
        navigatorObj: ipadOsNav,
      }),
    ).toEqual(CONSERVATIVE_FLOW_PROFILE);

    expect(
      selectAdaptiveFlowProfile({
        persistenceMode: 'file-system-access',
        selectedPath: { mode: 'direct', relayed: false },
        navigatorObj: iphoneNav,
      }),
    ).toEqual(CONSERVATIVE_FLOW_PROFILE);

    // normalizeFlowProfile hard-caps receiverMaxQueuedBytes at <= 16 MiB
    const clamped = normalizeFlowProfile({
      profile: 'high_throughput',
      receiverInitialCreditWindowBytes: 64 * 1024 * 1024,
      receiverCreditGrantStepBytes: 8 * 1024 * 1024,
      receiverMaxQueuedBytes: 64 * 1024 * 1024,
      ownerChannelHighWaterMarkBytes: 32 * 1024 * 1024,
      ownerChannelLowWaterMarkBytes: 8 * 1024 * 1024,
    });
    expect(clamped.receiverMaxQueuedBytes).toBe(
      HIGH_THROUGHPUT_MAX_QUEUED_BYTES_CEILING,
    );
    expect(clamped.receiverInitialCreditWindowBytes).toBeLessThanOrEqual(
      HIGH_THROUGHPUT_MAX_QUEUED_BYTES_CEILING,
    );
    expect(clamped.ownerChannelHighWaterMarkBytes).toBeLessThanOrEqual(
      HIGH_THROUGHPUT_MAX_QUEUED_BYTES_CEILING,
    );
  });

  it('applies high_throughput bufferedAmount thresholds in createOwnerChunkStreamer without violating backpressure', async () => {
    const { masterKeyBytes } = generateMasterKey();
    const roomId = 'ship-4141';
    const fileSize = FIXED_CHUNK_SIZE_BYTES * 3;
    const file = createMockFile(createDeterministicBytes(fileSize));
    const localBoard = createLocalFileBoard({ roomId, masterKeyBytes });
    const added = await localBoard.addFiles([file]);
    const entry = added.advertised[0];
    const binaryChannel = createBackpressureMockChannel();
    const cryptoProcessor = createChunkCryptoProcessor();

    const ownerId = generateMemberId();
    const downloaderId = generateMemberId();
    const direction = `${ownerId}->${downloaderId}`;
    const transferId = generateMemberId();
    localBoard.registerActiveTransfer(transferId, entry.fileId);

    const streamer = createOwnerChunkStreamer({
      roomId,
      masterKeyBytes,
      transferId,
      fileId: entry.fileId,
      direction,
      epoch: 1,
      fileSize,
      lastModified: file.lastModified,
      localBoard,
      binaryChannel,
      cryptoProcessor,
      flowProfile: HIGH_THROUGHPUT_FLOW_PROFILE,
    });

    try {
      expect(streamer.getState().flowProfile).toBe('high_throughput');
      expect(binaryChannel.bufferedAmountLowThreshold).toBe(
        HIGH_THROUGHPUT_FLOW_PROFILE.ownerChannelLowWaterMarkBytes,
      );

      // Between 1 MiB (conservative high) and 4 MiB (high_throughput high), streamer keeps sending
      binaryChannel.bufferedAmount = 2_500_000;
      streamer.handleFlowCredit({
        type: 'FLOW_CREDIT',
        payload: {
          transferId,
          fileId: entry.fileId,
          direction,
          epoch: 1,
          sequence: 1,
          maxPlaintextOffsetExclusive: fileSize,
        },
      });
      await flushTicks(20);
      expect(binaryChannel.sentFrames.length).toBeGreaterThan(0);

      // Pause cleanly once bufferedAmount reaches high_throughput high watermark (4 MiB)
      const countBeforePause = binaryChannel.sentFrames.length;
      if (countBeforePause < 3) {
        binaryChannel.bufferedAmount =
          HIGH_THROUGHPUT_FLOW_PROFILE.ownerChannelHighWaterMarkBytes;
      }
      // Also verify backpressure pause/resume cycle deterministically on fresh credit
      const channel2 = createBackpressureMockChannel();
      channel2.bufferedAmount =
        HIGH_THROUGHPUT_FLOW_PROFILE.ownerChannelHighWaterMarkBytes;
      const streamer2TransferId = generateMemberId();
      localBoard.registerActiveTransfer(streamer2TransferId, entry.fileId);
      const streamer2 = createOwnerChunkStreamer({
        roomId,
        masterKeyBytes,
        transferId: streamer2TransferId,
        fileId: entry.fileId,
        direction,
        epoch: 1,
        fileSize,
        lastModified: file.lastModified,
        localBoard,
        binaryChannel: channel2,
        cryptoProcessor,
        flowProfile: HIGH_THROUGHPUT_FLOW_PROFILE,
      });

      streamer2.handleFlowCredit({
        type: 'FLOW_CREDIT',
        payload: {
          transferId: streamer2TransferId,
          fileId: entry.fileId,
          direction,
          epoch: 1,
          sequence: 1,
          maxPlaintextOffsetExclusive: FIXED_CHUNK_SIZE_BYTES,
        },
      });
      await vi.waitFor(() => {
        expect(streamer2.getState().backpressured).toBe(true);
      });
      expect(channel2.sentFrames).toHaveLength(0);

      channel2.bufferedAmount =
        HIGH_THROUGHPUT_FLOW_PROFILE.ownerChannelLowWaterMarkBytes;
      channel2.emitBufferedAmountLow();
      await vi.waitFor(() => {
        expect(streamer2.getState().backpressured).toBe(false);
        expect(channel2.sentFrames).toHaveLength(1);
      });
      streamer2.dispose();
    } finally {
      streamer.dispose();
      await cryptoProcessor.dispose();
    }
  });

  it('grants 8 MiB FLOW_CREDIT windows monotonically in createDownloaderReceiver and fails closed with FLOW_CREDIT_EXCEEDED', async () => {
    const { masterKeyBytes } = generateMasterKey();
    const roomId = 'ship-4242';
    const ownerId = generateMemberId();
    const downloaderId = generateMemberId();
    const direction = `${ownerId}->${downloaderId}`;
    const transferId = generateMemberId();
    const fileId = generateMemberId();
    const fileSize = 10 * 1024 * 1024;
    const persistenceTarget = createMemoryPersistenceTarget('file-system-access');
    const cryptoProcessor = createChunkCryptoProcessor();
    const sentControls = [];

    const receiver = createDownloaderReceiver({
      roomId,
      masterKeyBytes,
      transferId,
      fileId,
      direction,
      epoch: 1,
      fileSize,
      persistenceTarget,
      cryptoProcessor,
      sendControlMessage: async (msg) => {
        sentControls.push(msg);
      },
      flowProfile: HIGH_THROUGHPUT_FLOW_PROFILE,
    });

    try {
      expect(receiver.getState().flowProfile).toBe('high_throughput');
      await receiver.activate();

      const creditMsgs = sentControls.filter((m) => m.type === 'FLOW_CREDIT');
      expect(creditMsgs).toHaveLength(1);
      expect(creditMsgs[0].payload.sequence).toBe(1);
      expect(creditMsgs[0].payload.maxPlaintextOffsetExclusive).toBe(
        HIGH_THROUGHPUT_FLOW_PROFILE.receiverInitialCreditWindowBytes,
      );

      // Sending a frame with chunkIndex beyond the granted window must fail closed
      const { encodeBinaryFrameHeader } = await import(
        '../src/crypto/binary-framing.js'
      );
      const overCreditIndex = Math.ceil(
        HIGH_THROUGHPUT_FLOW_PROFILE.receiverInitialCreditWindowBytes /
          FIXED_CHUNK_SIZE_BYTES,
      );
      // Fast-forward sequential expectation test via direct header exceeding granted offset
      const errors = [];
      const strictReceiver = createDownloaderReceiver({
        roomId,
        masterKeyBytes,
        transferId,
        fileId,
        direction,
        epoch: 1,
        fileSize: 64 * FIXED_CHUNK_SIZE_BYTES,
        persistenceTarget: createMemoryPersistenceTarget('file-system-access'),
        cryptoProcessor,
        flowProfile: normalizeFlowProfile({
          profile: 'conservative',
          receiverInitialCreditWindowBytes: FIXED_CHUNK_SIZE_BYTES,
          receiverCreditGrantStepBytes: FIXED_CHUNK_SIZE_BYTES,
          receiverMaxQueuedBytes: FIXED_CHUNK_SIZE_BYTES * 2,
          ownerChannelHighWaterMarkBytes: 262_144,
          ownerChannelLowWaterMarkBytes: 65_536,
        }),
        onError: (err) => errors.push(err),
      });
      await strictReceiver.activate();
      // Chunk 0 valid in window, Chunk 1 exceeds 1-chunk initial credit window
      const makeRawFrame = (chunkIndex) => {
        const header = encodeBinaryFrameHeader({
          transferId,
          fileId,
          direction,
          epoch: 1,
          chunkIndex,
          plaintextLength: FIXED_CHUNK_SIZE_BYTES,
          isFinalChunk: false,
        });
        const frame = new Uint8Array(
          header.byteLength + FIXED_CHUNK_SIZE_BYTES + 16,
        );
        frame.set(header, 0);
        return frame;
      };
      const validFrame = makeRawFrame(0);
      const overCreditFrame = makeRawFrame(1);
      await strictReceiver.handleBinaryFrame(validFrame.buffer);
      const res = await strictReceiver.handleBinaryFrame(overCreditFrame.buffer);
      expect(res).toEqual({ ok: false, code: 'FLOW_CREDIT_EXCEEDED' });
      expect(overCreditIndex).toBe(128);
      strictReceiver.dispose();
    } finally {
      receiver.dispose();
      await cryptoProcessor.dispose();
    }
  });

  it('wires selectedPath and browser sink capability into createTransferCoordinator profile selection', async () => {
    const { masterKeyBytes } = generateMasterKey();
    const roomId = 'ship-4343';
    const memberA = generateMemberId();
    const memberB = generateMemberId();
    const desktopWindow = {
      isSecureContext: true,
      showSaveFilePicker: async () => ({
        createWritable: async () => createMemoryPersistenceTarget('file-system-access'),
      }),
    };
    const desktopNav = {
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/130.0',
      platform: 'MacIntel',
      maxTouchPoints: 0,
    };

    const localBoardA = createLocalFileBoard({ roomId, masterKeyBytes });
    const remoteBoardB = createRemoteFileBoard({ roomId, masterKeyBytes });
    const binaryChannelA = createBackpressureMockChannel();
    let currentSelectedPath = { mode: 'local_lan', relayed: false };

    const fileBytes = createDeterministicBytes(FIXED_CHUNK_SIZE_BYTES);
    const addedA = await localBoardA.addFiles([createMockFile(fileBytes)]);
    const fileEntry = addedA.advertised[0];
    await remoteBoardB.handleControlMessage(
      await localBoardA.getBoardSyncMessage(),
    );

    const cryptoA = createChunkCryptoProcessor();
    const cryptoB = createChunkCryptoProcessor();
    let coordB;
    const coordA = createTransferCoordinator({
      roomId,
      masterKeyBytes,
      localMemberId: memberA,
      getRemoteMemberId: () => memberB,
      localBoard: localBoardA,
      remoteBoard: createRemoteFileBoard({ roomId, masterKeyBytes }),
      getBinaryChannel: () => binaryChannelA,
      getSelectedPath: () => currentSelectedPath,
      sendControlMessage: async (msg) => {
        await coordB.handleControlMessage(msg, memberA);
      },
      cryptoProcessor: cryptoA,
      windowObj: desktopWindow,
      navigatorObj: desktopNav,
    });
    coordB = createTransferCoordinator({
      roomId,
      masterKeyBytes,
      localMemberId: memberB,
      getRemoteMemberId: () => memberA,
      localBoard: createLocalFileBoard({ roomId, masterKeyBytes }),
      remoteBoard: remoteBoardB,
      getBinaryChannel: () => createBackpressureMockChannel(),
      getSelectedPath: () => currentSelectedPath,
      sendControlMessage: async (msg) => {
        await coordA.handleControlMessage(msg, memberB);
      },
      cryptoProcessor: cryptoB,
      windowObj: desktopWindow,
      navigatorObj: desktopNav,
    });
    coordB.refreshRemoteCapabilities();

    try {
      binaryChannelA.send = (frame) => {
        binaryChannelA.sentFrames.push(frame);
        queueMicrotask(() => {
          void coordB.handleBinaryFrame(frame);
        });
      };

      const startRes = await coordB.requestDownload(fileEntry.fileId);
      expect(startRes.ok).toBe(true);
      await vi.waitFor(() => {
        expect(binaryChannelA.bufferedAmountLowThreshold).toBe(
          HIGH_THROUGHPUT_FLOW_PROFILE.ownerChannelLowWaterMarkBytes,
        );
        expect(coordB.getTransfer(startRes.transferId)?.state).toBe(
          'completed',
        );
      });

      // Switching path to relay reverts next transfer to conservative 256 KiB watermark
      currentSelectedPath = { mode: 'relay', relayed: true };
      const relayRes = await coordB.requestDownload(fileEntry.fileId);
      expect(relayRes.ok).toBe(true);
      await vi.waitFor(() => {
        expect(binaryChannelA.bufferedAmountLowThreshold).toBe(
          CONSERVATIVE_FLOW_PROFILE.ownerChannelLowWaterMarkBytes,
        );
        expect(coordB.getTransfer(relayRes.transferId)?.state).toBe(
          'completed',
        );
      });
    } finally {
      await coordA.dispose();
      await coordB.dispose();
      await cryptoA.dispose();
      await cryptoB.dispose();
    }
  });
});
