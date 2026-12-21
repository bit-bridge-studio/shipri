import {
  BLOB_FALLBACK_MAX_FILE_SIZE_BYTES,
  detectBrowserPersistenceProfile,
} from './capability-limits.js';

export function sanitizeSuggestedFileName(fileName) {
  if (typeof fileName !== 'string') {
    return 'download';
  }
  const cleaned = fileName.replace(/[\u0000-\u001f\u007f/\\]/g, '_').trim();
  if (cleaned === '' || cleaned === '.' || cleaned === '..') {
    return 'download';
  }
  return cleaned;
}

function splitFileNameParts(fileName) {
  const lastDot = fileName.lastIndexOf('.');
  if (lastDot <= 0) {
    return { stem: fileName, ext: '' };
  }
  return {
    stem: fileName.slice(0, lastDot),
    ext: fileName.slice(lastDot),
  };
}

/**
 * Resolves a collision-safe filename inside a FileSystemDirectoryHandle by
 * appending " (1)", " (2)", etc. if a file with the same name already exists.
 */
export async function resolveUniqueDirectoryFileName(
  directoryHandle,
  rawFileName,
) {
  const baseName = sanitizeSuggestedFileName(rawFileName);
  if (!directoryHandle || typeof directoryHandle.getFileHandle !== 'function') {
    return baseName;
  }

  const { stem, ext } = splitFileNameParts(baseName);
  for (let attempt = 0; attempt <= 999; attempt += 1) {
    const candidate = attempt === 0 ? baseName : `${stem} (${attempt})${ext}`;
    try {
      await directoryHandle.getFileHandle(candidate, { create: false });
      // File already exists; try next suffix.
    } catch (err) {
      if (err?.name === 'NotFoundError') {
        return candidate;
      }
      return baseName;
    }
  }
  return `${stem}-${Date.now()}${ext}`;
}

/**
 * Opens a collision-safe writable file inside a user-selected directory handle.
 */
export async function openDirectorySaveTarget({
  directoryHandle,
  fileName,
} = {}) {
  if (
    !directoryHandle ||
    typeof directoryHandle.getFileHandle !== 'function'
  ) {
    return {
      ok: false,
      cancelled: false,
      code: 'PERSISTENCE_OPEN_FAILED',
    };
  }

  let writable = null;
  try {
    const savedName = await resolveUniqueDirectoryFileName(
      directoryHandle,
      fileName,
    );
    const fileHandle = await directoryHandle.getFileHandle(savedName, {
      create: true,
    });
    if (!fileHandle || typeof fileHandle.createWritable !== 'function') {
      return {
        ok: false,
        cancelled: false,
        code: 'PERSISTENCE_OPEN_FAILED',
      };
    }
    writable = await fileHandle.createWritable();
    if (!writable || typeof writable.write !== 'function') {
      return {
        ok: false,
        cancelled: false,
        code: 'PERSISTENCE_OPEN_FAILED',
      };
    }
    return {
      ok: true,
      mode: 'file-system-access',
      savedName,
      target: wrapWritableTarget(fileHandle, writable),
    };
  } catch (err) {
    if (writable && typeof writable.abort === 'function') {
      await writable.abort().catch(() => {});
    }
    if (err?.name === 'AbortError') {
      return {
        ok: false,
        cancelled: true,
        code: 'SAVE_CANCELLED',
      };
    }
    return {
      ok: false,
      cancelled: false,
      code: 'PERSISTENCE_OPEN_FAILED',
    };
  }
}

function toCopiedUint8Array(chunk) {
  if (chunk instanceof Uint8Array) {
    return new Uint8Array(chunk);
  }
  if (chunk instanceof ArrayBuffer) {
    return new Uint8Array(chunk.slice(0));
  }
  if (ArrayBuffer.isView(chunk)) {
    return new Uint8Array(
      chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength),
    );
  }
  throw new TypeError('Unsupported chunk type passed to persistence writer.');
}

function createQuotaExceededError(message) {
  const err = new Error(message);
  err.name = 'QuotaExceededError';
  return err;
}

function generateOpaqueTempName() {
  const randomBytes = new Uint8Array(8);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(randomBytes);
  } else {
    for (let i = 0; i < randomBytes.length; i += 1) {
      randomBytes[i] = Math.floor(Math.random() * 256);
    }
  }
  const hex = Array.from(randomBytes, (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
  return `shipri-dl-${Date.now()}-${hex}`;
}

function triggerBrowserDownload({ downloadUrl, fileName, windowObj }) {
  try {
    const doc = windowObj?.document;
    if (!downloadUrl || !doc || typeof doc.createElement !== 'function') {
      return false;
    }
    const anchor = doc.createElement('a');
    anchor.href = downloadUrl;
    anchor.download = sanitizeSuggestedFileName(fileName);
    anchor.rel = 'noopener';
    if (anchor.style) {
      anchor.style.display = 'none';
    }
    const body = doc.body;
    if (body && typeof body.appendChild === 'function') {
      body.appendChild(anchor);
    }
    if (typeof anchor.click === 'function') {
      anchor.click();
    }
    if (body && typeof body.removeChild === 'function') {
      body.removeChild(anchor);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Synchronously checks whether the current browser environment supports the
 * verified MVP direct-to-disk File System Access API persistence path.
 */
export function evaluatePersistenceCapability({
  windowObj = globalThis.window,
  navigatorObj = globalThis.navigator,
} = {}) {
  return detectBrowserPersistenceProfile({ windowObj, navigatorObj });
}

/**
 * Safely queries navigator.storage.estimate() in the background for capacity hints.
 * Never throws and never gates user activation.
 */
export async function queryStorageEstimate({
  navigatorObj = globalThis.navigator,
} = {}) {
  const estimateFn = navigatorObj?.storage?.estimate;
  if (typeof estimateFn !== 'function') {
    return Object.freeze({
      quotaBytes: null,
      usageBytes: null,
      availableBytes: null,
    });
  }

  try {
    const estimate = await estimateFn.call(navigatorObj.storage);
    const quotaBytes =
      typeof estimate?.quota === 'number' && Number.isFinite(estimate.quota)
        ? estimate.quota
        : null;
    const usageBytes =
      typeof estimate?.usage === 'number' && Number.isFinite(estimate.usage)
        ? estimate.usage
        : null;
    const availableBytes =
      quotaBytes !== null && usageBytes !== null
        ? Math.max(0, quotaBytes - usageBytes)
        : quotaBytes;

    return Object.freeze({
      quotaBytes,
      usageBytes,
      availableBytes,
    });
  } catch {
    return Object.freeze({
      quotaBytes: null,
      usageBytes: null,
      availableBytes: null,
    });
  }
}

function wrapWritableTarget(fileHandle, writable) {
  let closed = false;
  let aborted = false;

  return Object.freeze({
    mode: 'file-system-access',
    fileHandle,
    writable,
    isFinished: () => closed || aborted,
    getDownloadUrl: () => null,
    async write(chunk) {
      if (closed || aborted) {
        throw new Error('Persistence target is no longer writable.');
      }
      await writable.write(chunk);
    },
    async close() {
      if (closed || aborted) {
        return { downloadUrl: null, autoTriggered: false };
      }
      closed = true;
      if (typeof writable.close === 'function') {
        await writable.close();
      }
      return { downloadUrl: null, autoTriggered: false };
    },
    async abort(reason) {
      if (closed || aborted) {
        return;
      }
      aborted = true;
      if (typeof writable.abort === 'function') {
        await writable.abort(reason).catch(() => {});
      } else if (typeof writable.close === 'function') {
        await writable.close().catch(() => {});
      }
    },
    async cleanup() {},
  });
}

export function createBlobDownloadTarget({
  fileName,
  fileType = '',
  maxBytes = BLOB_FALLBACK_MAX_FILE_SIZE_BYTES,
  windowObj = globalThis.window,
} = {}) {
  let chunks = [];
  let writtenBytes = 0;
  let closed = false;
  let aborted = false;
  let downloadUrl = null;

  function revokeUrl() {
    if (downloadUrl && typeof windowObj?.URL?.revokeObjectURL === 'function') {
      try {
        windowObj.URL.revokeObjectURL(downloadUrl);
      } catch {
        // Ignore URL revocation errors during cleanup
      }
      downloadUrl = null;
    }
  }

  return Object.freeze({
    mode: 'blob-download',
    isFinished: () => closed || aborted,
    getDownloadUrl: () => downloadUrl,
    async write(chunk) {
      if (closed || aborted) {
        throw new Error('Persistence target is no longer writable.');
      }
      const copy = toCopiedUint8Array(chunk);
      if (writtenBytes + copy.byteLength > maxBytes) {
        chunks = [];
        throw createQuotaExceededError(
          'Browser memory fallback file size limit exceeded.',
        );
      }
      chunks.push(copy);
      writtenBytes += copy.byteLength;
    },
    async close() {
      if (aborted) {
        return { downloadUrl: null, autoTriggered: false };
      }
      if (closed) {
        return { downloadUrl, autoTriggered: false };
      }
      closed = true;
      const mimeType =
        typeof fileType === 'string' && fileType.trim() !== ''
          ? fileType
          : 'application/octet-stream';
      const blob = new windowObj.Blob(chunks, { type: mimeType });
      chunks = [];
      downloadUrl = windowObj.URL.createObjectURL(blob);
      const autoTriggered = triggerBrowserDownload({
        downloadUrl,
        fileName,
        windowObj,
      });
      return { downloadUrl, autoTriggered };
    },
    async abort() {
      if (aborted) {
        return;
      }
      aborted = true;
      chunks = [];
      revokeUrl();
    },
    async cleanup() {
      chunks = [];
      revokeUrl();
    },
  });
}

async function openOpfsDownloadTarget({
  fileName,
  fileType = '',
  fileSize = null,
  windowObj,
  navigatorObj,
}) {
  let rootDir = null;
  let fileHandle = null;
  let writable = null;
  const tempName = generateOpaqueTempName();

  try {
    rootDir = await navigatorObj.storage.getDirectory();
    fileHandle = await rootDir.getFileHandle(tempName, { create: true });
    writable = await fileHandle.createWritable();
    if (!writable || typeof writable.write !== 'function') {
      throw new Error('OPFS writable stream is unavailable.');
    }
  } catch {
    if (writable && typeof writable.abort === 'function') {
      await writable.abort().catch(() => {});
    }
    if (rootDir && typeof rootDir.removeEntry === 'function') {
      await rootDir.removeEntry(tempName).catch(() => {});
    }
    if (
      fileSize === null ||
      (typeof fileSize === 'number' &&
        Number.isFinite(fileSize) &&
        fileSize >= 0 &&
        fileSize <= BLOB_FALLBACK_MAX_FILE_SIZE_BYTES)
    ) {
      return {
        ok: true,
        mode: 'blob-download',
        target: createBlobDownloadTarget({
          fileName,
          fileType,
          maxBytes: BLOB_FALLBACK_MAX_FILE_SIZE_BYTES,
          windowObj,
        }),
      };
    }
    return {
      ok: false,
      cancelled: false,
      code: 'PERSISTENCE_OPEN_FAILED',
      guidance:
        'Temporary browser storage is unavailable (for example in Private Browsing). Use a normal tab or choose a file under 256 MiB.',
    };
  }

  let closed = false;
  let aborted = false;
  let cleaned = false;
  let downloadUrl = null;

  function revokeUrl() {
    if (downloadUrl && typeof windowObj?.URL?.revokeObjectURL === 'function') {
      try {
        windowObj.URL.revokeObjectURL(downloadUrl);
      } catch {
        // Ignore URL revocation errors
      }
      downloadUrl = null;
    }
  }

  async function removeTempEntry() {
    if (cleaned) {
      return;
    }
    cleaned = true;
    if (rootDir && typeof rootDir.removeEntry === 'function') {
      await rootDir.removeEntry(tempName).catch(() => {});
    }
  }

  return {
    ok: true,
    mode: 'opfs-download',
    target: Object.freeze({
      mode: 'opfs-download',
      fileHandle,
      writable,
      isFinished: () => closed || aborted,
      getDownloadUrl: () => downloadUrl,
      async write(chunk) {
        if (closed || aborted) {
          throw new Error('Persistence target is no longer writable.');
        }
        await writable.write(chunk);
      },
      async close() {
        if (aborted) {
          return { downloadUrl: null, autoTriggered: false };
        }
        if (closed) {
          return { downloadUrl, autoTriggered: false };
        }
        closed = true;
        if (typeof writable.close === 'function') {
          await writable.close();
        }
        const opfsFile = await fileHandle.getFile();
        const mimeType =
          typeof fileType === 'string' && fileType.trim() !== '' ? fileType : '';
        const downloadBlob =
          mimeType &&
          opfsFile.type !== mimeType &&
          typeof opfsFile.slice === 'function'
            ? opfsFile.slice(0, opfsFile.size, mimeType)
            : opfsFile;
        downloadUrl = windowObj.URL.createObjectURL(downloadBlob);
        const autoTriggered = triggerBrowserDownload({
          downloadUrl,
          fileName,
          windowObj,
        });
        return { downloadUrl, autoTriggered };
      },
      async abort(reason) {
        if (closed || aborted) {
          return;
        }
        aborted = true;
        if (typeof writable.abort === 'function') {
          await writable.abort(reason).catch(() => {});
        } else if (typeof writable.close === 'function') {
          await writable.close().catch(() => {});
        }
        revokeUrl();
        await removeTempEntry();
      },
      async cleanup() {
        revokeUrl();
        await removeTempEntry();
      },
    }),
  };
}

/**
 * Opens the persistence target for the active browser mode. For File System Access API
 * browsers, invokes window.showSaveFilePicker() synchronously inside the caller's stack
 * frame before awaiting any promises to preserve transient user activation.
 */
export function openSaveTargetSynchronously({
  fileName,
  fileType = '',
  fileSize = null,
  windowObj = globalThis.window,
  navigatorObj = globalThis.navigator,
} = {}) {
  const capability = evaluatePersistenceCapability({ windowObj, navigatorObj });
  if (!capability.supported) {
    return Promise.resolve({
      ok: false,
      cancelled: false,
      code: capability.reason,
      guidance: capability.guidance,
    });
  }

  if (capability.mode === 'opfs-download') {
    return openOpfsDownloadTarget({
      fileName,
      fileType,
      fileSize,
      windowObj,
      navigatorObj,
    });
  }

  if (capability.mode === 'blob-download') {
    return Promise.resolve({
      ok: true,
      mode: 'blob-download',
      target: createBlobDownloadTarget({
        fileName,
        fileType,
        maxBytes: capability.maxModeFileSizeBytes,
        windowObj,
      }),
    });
  }

  let pickerPromise;
  try {
    pickerPromise = windowObj.showSaveFilePicker({
      suggestedName: sanitizeSuggestedFileName(fileName),
    });
  } catch (err) {
    if (err?.name === 'AbortError') {
      return Promise.resolve({
        ok: false,
        cancelled: true,
        code: 'SAVE_CANCELLED',
      });
    }
    return Promise.resolve({
      ok: false,
      cancelled: false,
      code: 'PERSISTENCE_OPEN_FAILED',
    });
  }

  return Promise.resolve(pickerPromise).then(
    async (fileHandle) => {
      if (!fileHandle || typeof fileHandle.createWritable !== 'function') {
        return {
          ok: false,
          cancelled: false,
          code: 'PERSISTENCE_OPEN_FAILED',
        };
      }
      let writable = null;
      try {
        writable = await fileHandle.createWritable();
        if (!writable || typeof writable.write !== 'function') {
          return {
            ok: false,
            cancelled: false,
            code: 'PERSISTENCE_OPEN_FAILED',
          };
        }
        return {
          ok: true,
          mode: 'file-system-access',
          target: wrapWritableTarget(fileHandle, writable),
        };
      } catch (err) {
        if (writable && typeof writable.abort === 'function') {
          await writable.abort().catch(() => {});
        }
        if (err?.name === 'AbortError') {
          return {
            ok: false,
            cancelled: true,
            code: 'SAVE_CANCELLED',
          };
        }
        return {
          ok: false,
          cancelled: false,
          code: 'PERSISTENCE_OPEN_FAILED',
        };
      }
    },
    (err) => {
      if (err?.name === 'AbortError') {
        return {
          ok: false,
          cancelled: true,
          code: 'SAVE_CANCELLED',
        };
      }
      return {
        ok: false,
        cancelled: false,
        code: 'PERSISTENCE_OPEN_FAILED',
      };
    },
  );
}
