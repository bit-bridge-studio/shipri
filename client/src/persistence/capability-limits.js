import { FIXED_CHUNK_SIZE_BYTES } from '../crypto/board-metadata.js';

export const PROTOCOL_MAX_CHUNKS = 0x100000000;
export const PROTOCOL_MAX_FILE_SIZE_BYTES =
  PROTOCOL_MAX_CHUNKS * FIXED_CHUNK_SIZE_BYTES;
export const BLOB_FALLBACK_MAX_FILE_SIZE_BYTES = 256 * 1024 * 1024;

export const DEFERRED_PERSISTENCE_EXTENSIONS = Object.freeze({
  serviceWorkerStreaming: Object.freeze({
    enabled: false,
    status: 'deferred_future_extension',
    reason: 'Requires separate browser-support approval before implementation.',
  }),
  indexedDbBuffering: Object.freeze({
    enabled: false,
    status: 'deferred_future_extension',
    reason:
      'Size-limited fallback requires separate browser-support approval.',
  }),
});

const UNSUPPORTED_GUIDANCE = Object.freeze({
  INSECURE_CONTEXT:
    'Direct file saving requires a secure HTTPS context (or localhost) with the File System Access API. Service Worker and IndexedDB fallbacks are not enabled.',
  MISSING_FILE_SYSTEM_ACCESS_API:
    'This browser does not support window.showSaveFilePicker() for direct-to-disk streaming. Use desktop Chromium (Chrome, Edge, Brave, Opera) over HTTPS or localhost; Service Worker and IndexedDB fallbacks are not enabled.',
});

export function formatBinaryBytes(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) {
    return '0 B';
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 ** 2) {
    return `${(bytes / 1024).toFixed(1)} KiB`;
  }
  if (bytes < 1024 ** 3) {
    return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  }
  if (bytes < 1024 ** 4) {
    return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
  }
  const tb = bytes / 1024 ** 4;
  return `${Number.isInteger(tb) ? tb : tb.toFixed(2)} TiB`;
}

function formatLimitBytes(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) {
    return '0 bytes';
  }
  if (bytes >= 1024) {
    return `${formatBinaryBytes(bytes)} (${bytes} bytes)`;
  }
  return `${bytes} bytes`;
}

function hasBrowserBlobDownloadSupport(windowObj) {
  return Boolean(
    typeof windowObj?.Blob === 'function' &&
      typeof windowObj?.URL?.createObjectURL === 'function' &&
      typeof windowObj?.URL?.revokeObjectURL === 'function' &&
      typeof windowObj?.document?.createElement === 'function',
  );
}

function hasOpfsWritableSupport(windowObj, navigatorObj) {
  return Boolean(
    typeof navigatorObj?.storage?.getDirectory === 'function' &&
      typeof windowObj?.FileSystemFileHandle?.prototype?.createWritable ===
        'function',
  );
}

/**
 * Feature-detects browser persistence capability in priority order:
 * File System Access API (`file-system-access`), OPFS streaming + download
 * (`opfs-download`), or bounded Blob download (`blob-download`).
 */
export function detectBrowserPersistenceProfile({
  windowObj = globalThis.window,
  navigatorObj = globalThis.navigator,
} = {}) {
  const isSecureContext = Boolean(windowObj?.isSecureContext);
  if (!isSecureContext) {
    return Object.freeze({
      supported: false,
      mode: 'unsupported',
      reason: 'INSECURE_CONTEXT',
      guidance: UNSUPPORTED_GUIDANCE.INSECURE_CONTEXT,
      maxProtocolFileSizeBytes: PROTOCOL_MAX_FILE_SIZE_BYTES,
      maxModeFileSizeBytes: 0,
      deferredExtensions: DEFERRED_PERSISTENCE_EXTENSIONS,
    });
  }

  const hasSaveFilePicker = typeof windowObj?.showSaveFilePicker === 'function';
  if (hasSaveFilePicker) {
    return Object.freeze({
      supported: true,
      mode: 'file-system-access',
      reason: null,
      guidance: null,
      maxProtocolFileSizeBytes: PROTOCOL_MAX_FILE_SIZE_BYTES,
      maxModeFileSizeBytes: PROTOCOL_MAX_FILE_SIZE_BYTES,
      deferredExtensions: DEFERRED_PERSISTENCE_EXTENSIONS,
    });
  }

  if (hasBrowserBlobDownloadSupport(windowObj)) {
    if (hasOpfsWritableSupport(windowObj, navigatorObj)) {
      return Object.freeze({
        supported: true,
        mode: 'opfs-download',
        reason: null,
        guidance: null,
        maxProtocolFileSizeBytes: PROTOCOL_MAX_FILE_SIZE_BYTES,
        maxModeFileSizeBytes: PROTOCOL_MAX_FILE_SIZE_BYTES,
        deferredExtensions: DEFERRED_PERSISTENCE_EXTENSIONS,
      });
    }
    return Object.freeze({
      supported: true,
      mode: 'blob-download',
      reason: null,
      guidance: null,
      maxProtocolFileSizeBytes: PROTOCOL_MAX_FILE_SIZE_BYTES,
      maxModeFileSizeBytes: BLOB_FALLBACK_MAX_FILE_SIZE_BYTES,
      deferredExtensions: DEFERRED_PERSISTENCE_EXTENSIONS,
    });
  }

  return Object.freeze({
    supported: false,
    mode: 'unsupported',
    reason: 'MISSING_FILE_SYSTEM_ACCESS_API',
    guidance: UNSUPPORTED_GUIDANCE.MISSING_FILE_SYSTEM_ACCESS_API,
    maxProtocolFileSizeBytes: PROTOCOL_MAX_FILE_SIZE_BYTES,
    maxModeFileSizeBytes: 0,
    deferredExtensions: DEFERRED_PERSISTENCE_EXTENSIONS,
  });
}

/**
 * Evaluates whether a remote file size can be persisted under the current
 * browser capability, mode cap, protocol 256 TiB limit, and estimated local storage.
 */
export function evaluateFilePersistenceEligibility({
  fileSize,
  capability,
  storageEstimate,
} = {}) {
  const effectiveCapability =
    capability ?? detectBrowserPersistenceProfile();
  const modeMaxBytes =
    typeof effectiveCapability.maxModeFileSizeBytes === 'number' &&
    Number.isFinite(effectiveCapability.maxModeFileSizeBytes) &&
    effectiveCapability.maxModeFileSizeBytes >= 0
      ? effectiveCapability.maxModeFileSizeBytes
      : effectiveCapability.mode === 'blob-download'
        ? BLOB_FALLBACK_MAX_FILE_SIZE_BYTES
        : PROTOCOL_MAX_FILE_SIZE_BYTES;
  const availableBytes =
    typeof storageEstimate?.availableBytes === 'number' &&
    Number.isFinite(storageEstimate.availableBytes) &&
    storageEstimate.availableBytes >= 0
      ? storageEstimate.availableBytes
      : null;
  const enforcesOriginQuota = effectiveCapability.mode === 'opfs-download';
  const effectiveAvailableBytes = enforcesOriginQuota ? availableBytes : null;
  const modeBoundedMax = Math.min(PROTOCOL_MAX_FILE_SIZE_BYTES, modeMaxBytes);
  const effectiveMaxBytes =
    effectiveAvailableBytes !== null
      ? Math.min(modeBoundedMax, effectiveAvailableBytes)
      : modeBoundedMax;

  if (!effectiveCapability.supported) {
    return Object.freeze({
      eligible: false,
      reason: effectiveCapability.reason,
      guidance: effectiveCapability.guidance,
      insufficientStorage: false,
      exceedsProtocolLimit: false,
      exceedsModeLimit: false,
      maxBytes: 0,
    });
  }

  if (
    typeof fileSize !== 'number' ||
    !Number.isSafeInteger(fileSize) ||
    fileSize < 0 ||
    fileSize > PROTOCOL_MAX_FILE_SIZE_BYTES
  ) {
    return Object.freeze({
      eligible: false,
      reason: 'LIMIT_EXCEEDED',
      guidance: `File exceeds the protocol 256 TiB chunked transfer limit (${formatLimitBytes(PROTOCOL_MAX_FILE_SIZE_BYTES)}).`,
      insufficientStorage: false,
      exceedsProtocolLimit: true,
      exceedsModeLimit: false,
      maxBytes: PROTOCOL_MAX_FILE_SIZE_BYTES,
    });
  }

  if (fileSize > modeMaxBytes) {
    return Object.freeze({
      eligible: false,
      reason: 'LIMIT_EXCEEDED',
      guidance: `File exceeds the ${formatLimitBytes(modeMaxBytes)} browser memory fallback limit. Use desktop Chromium or a browser with OPFS streaming for larger files.`,
      insufficientStorage: false,
      exceedsProtocolLimit: false,
      exceedsModeLimit: true,
      maxBytes: effectiveMaxBytes,
    });
  }

  if (effectiveAvailableBytes !== null && fileSize > effectiveAvailableBytes) {
    return Object.freeze({
      eligible: false,
      reason: 'LIMIT_EXCEEDED',
      guidance: `File exceeds estimated browser storage quota (${formatLimitBytes(effectiveAvailableBytes)}). Free browser storage or use desktop Chromium direct-to-disk saving for larger files.`,
      insufficientStorage: true,
      exceedsProtocolLimit: false,
      exceedsModeLimit: false,
      maxBytes: effectiveMaxBytes,
    });
  }

  return Object.freeze({
    eligible: true,
    reason: null,
    guidance: null,
    insufficientStorage: false,
    exceedsProtocolLimit: false,
    exceedsModeLimit: false,
    maxBytes: effectiveMaxBytes,
  });
}
