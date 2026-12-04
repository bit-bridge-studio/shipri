import { describe, expect, it, vi } from 'vitest';
import { createLocalFileBoard } from '../src/board/local-board.js';
import { createRemoteFileBoard } from '../src/board/remote-board.js';
import {
  generateMasterKey,
  generateMemberId,
} from '../src/crypto/fragment-key.js';
import { BLOB_FALLBACK_MAX_FILE_SIZE_BYTES } from '../src/persistence/capability-limits.js';
import {
  createBlobDownloadTarget,
  openSaveTargetSynchronously,
} from '../src/persistence/file-persistence.js';
import { CHUNK_SIZE_BYTES } from '../src/transfer/owner-streamer.js';
import { createTransferCoordinator } from '../src/transfer/transfer-coordinator.js';

const ROOM_ID = 'ship-9e4b';

function concatUint8Arrays(chunks) {
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function createDeterministicBytes(length, seed = 17) {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) {
    bytes[i] = (i * 29 + seed) & 0xff;
  }
  return bytes;
}

function createMockReadableFile({
  name,
  bytes,
  type = 'application/octet-stream',
  lastModified = 1_785_500_000_000,
} = {}) {
  return {
    name,
    size: bytes.byteLength,
    type,
    lastModified,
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

function createFakeBlobWindow({
  withOpfsClass = false,
} = {}) {
  let urlCounter = 0;
  const createdObjects = new Map();
  const revokedUrls = [];
  const clickedLinks = [];

  class FakeBlob {
    constructor(parts = [], options = {}) {
      const normalized = parts.map((p) =>
        p instanceof Uint8Array ? new Uint8Array(p) : new Uint8Array(p),
      );
      this.bytes = concatUint8Arrays(normalized);
      this.size = this.bytes.byteLength;
      this.type = options.type || '';
    }
    slice(start = 0, end = this.size, contentType = '') {
      return new FakeBlob([this.bytes.slice(start, end)], { type: contentType });
    }
  }

  class FakeFileSystemFileHandle {
    async createWritable() {
      return {};
    }
  }

  const windowObj = {
    isSecureContext: true,
    Blob: FakeBlob,
    URL: {
      createObjectURL: vi.fn((blob) => {
        urlCounter += 1;
        const url = `blob:https://shipri.example/${urlCounter}`;
        createdObjects.set(url, blob);
        return url;
      }),
      revokeObjectURL: vi.fn((url) => {
        revokedUrls.push(url);
      }),
    },
    document: {
      body: {
        appended: [],
        appendChild(el) {
          this.appended.push(el);
        },
        removeChild(el) {
          const idx = this.appended.indexOf(el);
          if (idx !== -1) {
            this.appended.splice(idx, 1);
          }
        },
      },
      createElement: vi.fn((tag) => {
        const anchor = {
          tagName: tag.toUpperCase(),
          href: '',
          download: '',
          rel: '',
          style: {},
          clicked: false,
          click() {
            this.clicked = true;
            clickedLinks.push({
              href: this.href,
              download: this.download,
              rel: this.rel,
            });
          },
        };
        return anchor;
      }),
    },
  };

  if (withOpfsClass) {
    windowObj.FileSystemFileHandle = FakeFileSystemFileHandle;
  }

  return { windowObj, createdObjects, revokedUrls, clickedLinks };
}

function createFakeOpfsNavigator() {
  const entries = new Map();
  const removedNames = [];
  const rootDir = {
    getFileHandle: vi.fn(async (name) => {
      let fileBytes = entries.get(name)?.bytes ?? new Uint8Array(0);
      const chunks = [];
      let closed = false;
      let aborted = false;
      const record = {
        name,
        bytes: fileBytes,
        get closed() {
          return closed;
        },
        get aborted() {
          return aborted;
        },
      };
      entries.set(name, record);

      return {
        name,
        async createWritable() {
          return {
            async write(chunk) {
              chunks.push(new Uint8Array(chunk));
            },
            async close() {
              closed = true;
              fileBytes = concatUint8Arrays(chunks);
              record.bytes = fileBytes;
            },
            async abort() {
              aborted = true;
              chunks.length = 0;
            },
          };
        },
        async getFile() {
          const snapshot = new Uint8Array(record.bytes);
          return {
            name,
            size: snapshot.byteLength,
            type: '',
            bytes: snapshot,
            slice(start = 0, end = snapshot.byteLength, contentType = '') {
              const sub = snapshot.slice(start, end);
              return {
                size: sub.byteLength,
                type: contentType,
                bytes: sub,
              };
            },
          };
        },
      };
    }),
    removeEntry: vi.fn(async (name) => {
      removedNames.push(name);
      entries.delete(name);
    }),
  };

  const navigatorObj = {
    storage: {
      getDirectory: vi.fn(async () => rootDir),
    },
  };

  return { navigatorObj, rootDir, entries, removedNames };
}

describe('Cross-browser fallback persistence targets (blob-download & opfs-download)', () => {
  it('writes chunks into blob-download target, triggers sanitized <a download>, enforces QuotaExceededError, and revokes Object URL', async () => {
    const { windowObj, createdObjects, revokedUrls, clickedLinks } =
      createFakeBlobWindow();

    const openResult = await openSaveTargetSynchronously({
      fileName: '../secret\\report.txt',
      fileType: 'text/plain',
      fileSize: 10,
      windowObj,
      navigatorObj: {},
    });

    expect(openResult.ok).toBe(true);
    expect(openResult.mode).toBe('blob-download');
    const { target } = openResult;

    const firstChunk = new Uint8Array([72, 101, 108, 108, 111]); // "Hello"
    await target.write(firstChunk);
    firstChunk.fill(0); // Mutating caller buffer must not corrupt stored chunk
    await target.write(new Uint8Array([32, 87, 111, 114, 108, 100])); // " World"

    const closeResult = await target.close();
    expect(closeResult.autoTriggered).toBe(true);
    expect(closeResult.downloadUrl).toMatch(/^blob:https:\/\/shipri\.example\//);
    expect(target.getDownloadUrl()).toBe(closeResult.downloadUrl);

    const savedBlob = createdObjects.get(closeResult.downloadUrl);
    expect(savedBlob.type).toBe('text/plain');
    expect(new TextDecoder().decode(savedBlob.bytes)).toBe('Hello World');
    expect(clickedLinks).toEqual([
      {
        href: closeResult.downloadUrl,
        download: '.._secret_report.txt',
        rel: 'noopener',
      },
    ]);

    await target.cleanup();
    await target.cleanup(); // Idempotent
    expect(revokedUrls).toEqual([closeResult.downloadUrl]);

    // Enforce maxBytes QuotaExceededError on blob-download
    const cappedWindow = createFakeBlobWindow().windowObj;
    const cappedTarget = createBlobDownloadTarget({
      fileName: 'capped.bin',
      fileType: 'application/octet-stream',
      maxBytes: 4,
      windowObj: cappedWindow,
    });
    await cappedTarget.write(new Uint8Array([1, 2, 3]));
    await expect(cappedTarget.write(new Uint8Array([4, 5]))).rejects.toMatchObject({
      name: 'QuotaExceededError',
    });
    await cappedTarget.abort();
    expect(cappedTarget.isFinished()).toBe(true);
    expect(cappedTarget.getDownloadUrl()).toBeNull();
  });

  it('streams chunks to opaque OPFS temp file, creates Object URL on close, and cleans up temp entry on abort/cleanup', async () => {
    const { windowObj, createdObjects, revokedUrls, clickedLinks } =
      createFakeBlobWindow({ withOpfsClass: true });
    const { navigatorObj, entries, removedNames } = createFakeOpfsNavigator();

    const sensitiveName = 'confidential-tax-return-2026.pdf';
    const openResult = await openSaveTargetSynchronously({
      fileName: sensitiveName,
      fileType: 'application/pdf',
      fileSize: 6,
      windowObj,
      navigatorObj,
    });

    expect(openResult.ok).toBe(true);
    expect(openResult.mode).toBe('opfs-download');
    const { target } = openResult;

    const storedKeys = Array.from(entries.keys());
    expect(storedKeys).toHaveLength(1);
    const tempKey = storedKeys[0];
    expect(tempKey).toMatch(/^shipri-dl-/);
    expect(tempKey).not.toContain('confidential');
    expect(tempKey).not.toContain('tax');

    await target.write(new Uint8Array([1, 2, 3]));
    await target.write(new Uint8Array([4, 5, 6]));

    const closeResult = await target.close();
    expect(closeResult.autoTriggered).toBe(true);
    expect(closeResult.downloadUrl).toMatch(/^blob:https:\/\/shipri\.example\//);
    expect(clickedLinks).toEqual([
      {
        href: closeResult.downloadUrl,
        download: sensitiveName,
        rel: 'noopener',
      },
    ]);
    const savedObj = createdObjects.get(closeResult.downloadUrl);
    expect(savedObj.type).toBe('application/pdf');
    expect(Array.from(savedObj.bytes)).toEqual([1, 2, 3, 4, 5, 6]);

    await target.cleanup();
    expect(revokedUrls).toEqual([closeResult.downloadUrl]);
    expect(removedNames).toEqual([tempKey]);
    expect(entries.size).toBe(0);

    // Abort deletes temporary OPFS file immediately
    const opfs2 = createFakeOpfsNavigator();
    const abortedOpen = await openSaveTargetSynchronously({
      fileName: 'cancel-me.bin',
      fileType: 'application/octet-stream',
      fileSize: 4,
      windowObj,
      navigatorObj: opfs2.navigatorObj,
    });
    const tempKey2 = Array.from(opfs2.entries.keys())[0];
    await abortedOpen.target.write(new Uint8Array([9, 8]));
    await abortedOpen.target.abort();
    expect(opfs2.removedNames).toEqual([tempKey2]);
    expect(opfs2.entries.size).toBe(0);
  });

  it('falls back from Private Browsing OPFS failure to blob-download <= 256 MiB and fails clearly > 256 MiB', async () => {
    const { windowObj } = createFakeBlobWindow({ withOpfsClass: true });
    const privateNavigator = {
      storage: {
        getDirectory: vi.fn(async () => {
          const err = new Error('OPFS disabled in Private Browsing');
          err.name = 'SecurityError';
          throw err;
        }),
      },
    };

    const smallFallback = await openSaveTargetSynchronously({
      fileName: 'small.bin',
      fileType: 'application/octet-stream',
      fileSize: 1024,
      windowObj,
      navigatorObj: privateNavigator,
    });
    expect(smallFallback.ok).toBe(true);
    expect(smallFallback.mode).toBe('blob-download');
    await smallFallback.target.abort();

    const oversizedFallback = await openSaveTargetSynchronously({
      fileName: 'huge.iso',
      fileType: 'application/octet-stream',
      fileSize: BLOB_FALLBACK_MAX_FILE_SIZE_BYTES + 1,
      windowObj,
      navigatorObj: privateNavigator,
    });
    expect(oversizedFallback.ok).toBe(false);
    expect(oversizedFallback.code).toBe('PERSISTENCE_OPEN_FAILED');
    expect(oversizedFallback.guidance).toContain('Private Browsing');
  });

  it('completes multi-chunk and zero-byte E2EE transfers over blob-download and opfs-download with cleanup on dispose', async () => {
    const { masterKeyBytes } = generateMasterKey();
    const ownerMemberId = generateMemberId();
    const downloaderMemberId = generateMemberId();

    const ownerLocalBoard = createLocalFileBoard({ roomId: ROOM_ID, masterKeyBytes });
    const downloaderRemoteBoard = createRemoteFileBoard({ roomId: ROOM_ID, masterKeyBytes });

    const multiChunkBytes = createDeterministicBytes(CHUNK_SIZE_BYTES * 2 + 513, 41);
    const emptyBytes = new Uint8Array(0);
    const added = await ownerLocalBoard.addFiles([
      createMockReadableFile({
        name: 'safari-multi.bin',
        bytes: multiChunkBytes,
        type: 'application/octet-stream',
      }),
      createMockReadableFile({
        name: 'safari-empty.txt',
        bytes: emptyBytes,
        type: 'text/plain',
      }),
    ]);
    for (const msg of added.messages) {
      await downloaderRemoteBoard.handleControlMessage(msg);
    }

    const blobWin = createFakeBlobWindow({ withOpfsClass: false });
    let ownerCoord;
    let downloaderCoord;

    const ownerChannel = {
      readyState: 'open',
      bufferedAmount: 0,
      bufferedAmountLowThreshold: 0,
      addEventListener() {},
      removeEventListener() {},
      send(frame) {
        downloaderCoord.handleBinaryFrame(frame);
      },
    };
    const downloaderChannel = {
      readyState: 'open',
      bufferedAmount: 0,
      bufferedAmountLowThreshold: 0,
      addEventListener() {},
      removeEventListener() {},
      send(frame) {
        ownerCoord.handleBinaryFrame(frame);
      },
    };

    const deliver = (targetGetter, senderId) => async (msg) => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      await targetGetter().handleControlMessage(msg, senderId);
    };

    ownerCoord = createTransferCoordinator({
      roomId: ROOM_ID,
      masterKeyBytes,
      localMemberId: ownerMemberId,
      getRemoteMemberId: () => downloaderMemberId,
      localBoard: ownerLocalBoard,
      remoteBoard: null,
      getBinaryChannel: () => ownerChannel,
      sendControlMessage: deliver(() => downloaderCoord, ownerMemberId),
      windowObj: { isSecureContext: true },
      navigatorObj: {},
    });

    downloaderCoord = createTransferCoordinator({
      roomId: ROOM_ID,
      masterKeyBytes,
      localMemberId: downloaderMemberId,
      getRemoteMemberId: () => ownerMemberId,
      localBoard: null,
      remoteBoard: downloaderRemoteBoard,
      getBinaryChannel: () => downloaderChannel,
      sendControlMessage: deliver(() => ownerCoord, downloaderMemberId),
      windowObj: blobWin.windowObj,
      navigatorObj: {},
    });

    await downloaderCoord.refreshRemoteCapabilities(downloaderRemoteBoard.getEntries());
    const [multiEntry, emptyEntry] = downloaderRemoteBoard.getEntries();

    const multiReq = await downloaderCoord.requestDownload(multiEntry.fileId);
    expect(multiReq.ok).toBe(true);
    await vi.waitFor(() => {
      expect(downloaderCoord.getTransfer(multiReq.transferId)?.state).toBe('completed');
    });

    const completedMulti = downloaderCoord.getTransfer(multiReq.transferId);
    expect(completedMulti.persistenceMode).toBe('blob-download');
    expect(completedMulti.downloadUrl).toMatch(/^blob:https:\/\/shipri\.example\//);
    const savedMultiBlob = blobWin.createdObjects.get(completedMulti.downloadUrl);
    expect(savedMultiBlob.bytes).toEqual(multiChunkBytes);

    const emptyReq = await downloaderCoord.requestDownload(emptyEntry.fileId);
    expect(emptyReq.ok).toBe(true);
    await vi.waitFor(() => {
      expect(downloaderCoord.getTransfer(emptyReq.transferId)?.state).toBe('completed');
    });
    const completedEmpty = downloaderCoord.getTransfer(emptyReq.transferId);
    expect(completedEmpty.downloadUrl).toMatch(/^blob:https:\/\/shipri\.example\//);
    expect(blobWin.createdObjects.get(completedEmpty.downloadUrl).size).toBe(0);

    downloaderCoord.dispose();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(blobWin.revokedUrls).toEqual([
      completedMulti.downloadUrl,
      completedEmpty.downloadUrl,
    ]);

    // Also verify opfs-download end-to-end through createTransferCoordinator
    const opfsWin = createFakeBlobWindow({ withOpfsClass: true });
    const opfsNav = createFakeOpfsNavigator();
    let opfsCoord;
    const opfsOwnerChannel = {
      readyState: 'open',
      bufferedAmount: 0,
      bufferedAmountLowThreshold: 0,
      addEventListener() {},
      removeEventListener() {},
      send(frame) {
        opfsCoord.handleBinaryFrame(frame);
      },
    };
    const opfsOwnerCoord = createTransferCoordinator({
      roomId: ROOM_ID,
      masterKeyBytes,
      localMemberId: ownerMemberId,
      getRemoteMemberId: () => downloaderMemberId,
      localBoard: ownerLocalBoard,
      remoteBoard: null,
      getBinaryChannel: () => opfsOwnerChannel,
      sendControlMessage: deliver(() => opfsCoord, ownerMemberId),
      windowObj: { isSecureContext: true },
      navigatorObj: {},
    });
    opfsCoord = createTransferCoordinator({
      roomId: ROOM_ID,
      masterKeyBytes,
      localMemberId: downloaderMemberId,
      getRemoteMemberId: () => ownerMemberId,
      localBoard: null,
      remoteBoard: downloaderRemoteBoard,
      getBinaryChannel: () => downloaderChannel,
      sendControlMessage: deliver(() => opfsOwnerCoord, downloaderMemberId),
      windowObj: opfsWin.windowObj,
      navigatorObj: opfsNav.navigatorObj,
    });
    await opfsCoord.refreshRemoteCapabilities(downloaderRemoteBoard.getEntries());
    const opfsReq = await opfsCoord.requestDownload(multiEntry.fileId);
    expect(opfsReq.ok).toBe(true);
    await vi.waitFor(() => {
      expect(opfsCoord.getTransfer(opfsReq.transferId)?.state).toBe('completed');
    });
    const opfsTransfer = opfsCoord.getTransfer(opfsReq.transferId);
    expect(opfsTransfer.persistenceMode).toBe('opfs-download');
    expect(opfsWin.createdObjects.get(opfsTransfer.downloadUrl).bytes).toEqual(
      multiChunkBytes,
    );
    opfsCoord.dispose();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(opfsWin.revokedUrls).toEqual([opfsTransfer.downloadUrl]);
    expect(opfsNav.entries.size).toBe(0);
    opfsOwnerCoord.dispose();

    ownerCoord.dispose();
    ownerLocalBoard.dispose();
    downloaderRemoteBoard.dispose();
  });
});
