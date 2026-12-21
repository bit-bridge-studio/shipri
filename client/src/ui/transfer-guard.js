export const ACTIVE_TRANSFER_STATES = Object.freeze(
  new Set(['requesting', 'active', 'resuming']),
);

/**
 * Summarizes active transfers without exposing filenames or room codes.
 * @param {Array<{ state?: string, bytesTransferred?: number, totalBytes?: number, progressPercent?: number }>} [transfers]
 */
export function summarizeActiveTransfers(transfers = []) {
  const list = Array.isArray(transfers) ? transfers : [];
  let activeCount = 0;
  let totalBytesSum = 0;
  let transferredSum = 0;
  let fallbackPercentSum = 0;
  let fallbackPercentCount = 0;

  for (const transfer of list) {
    if (!transfer || !ACTIVE_TRANSFER_STATES.has(transfer.state)) {
      continue;
    }
    activeCount += 1;
    const total =
      typeof transfer.totalBytes === 'number' &&
      Number.isFinite(transfer.totalBytes) &&
      transfer.totalBytes > 0
        ? transfer.totalBytes
        : 0;
    const transferred =
      typeof transfer.bytesTransferred === 'number' &&
      Number.isFinite(transfer.bytesTransferred) &&
      transfer.bytesTransferred >= 0
        ? Math.min(transfer.bytesTransferred, total > 0 ? total : transfer.bytesTransferred)
        : 0;

    if (total > 0) {
      totalBytesSum += total;
      transferredSum += transferred;
    } else if (
      typeof transfer.progressPercent === 'number' &&
      Number.isFinite(transfer.progressPercent)
    ) {
      fallbackPercentSum += Math.min(100, Math.max(0, transfer.progressPercent));
      fallbackPercentCount += 1;
    }
  }

  if (activeCount === 0) {
    return {
      hasActiveTransfer: false,
      activeCount: 0,
      overallPercent: null,
    };
  }

  let overallPercent = null;
  if (totalBytesSum > 0) {
    overallPercent = Math.min(
      100,
      Math.max(0, Math.round((transferredSum / totalBytesSum) * 100)),
    );
  } else if (fallbackPercentCount > 0) {
    overallPercent = Math.min(
      100,
      Math.max(0, Math.round(fallbackPercentSum / fallbackPercentCount)),
    );
  }

  return {
    hasActiveTransfer: true,
    activeCount,
    overallPercent,
  };
}

/**
 * Formats document.title with active progress while omitting filenames and room codes.
 */
export function formatGuardDocumentTitle({
  baseTitle = 'Shipri',
  hasActiveTransfer = false,
  overallPercent = null,
} = {}) {
  const safeBase =
    typeof baseTitle === 'string' && baseTitle.trim() !== ''
      ? baseTitle
      : 'Shipri';
  if (!hasActiveTransfer) {
    return safeBase;
  }
  const label =
    typeof overallPercent === 'number' && Number.isFinite(overallPercent)
      ? `${Math.min(100, Math.max(0, Math.round(overallPercent)))}%`
      : '...';
  return `[${label}] ${safeBase}`;
}

/**
 * Manages active-transfer browser protections: beforeunload confirmation,
 * Screen Wake Lock acquisition/re-acquisition, and privacy-safe document.title progress.
 */
export function createTransferGuard({
  windowObj = globalThis.window,
  documentObj = globalThis.document,
  navigatorObj = globalThis.navigator,
} = {}) {
  let disposed = false;
  let active = false;
  let baseTitle =
    typeof documentObj?.title === 'string' && documentObj.title.trim() !== ''
      ? documentObj.title
      : 'Shipri';
  let wakeLockSentinel = null;
  let wakeLockRequestInFlight = false;
  let releaseSentinelListener = null;

  function handleBeforeUnload(event) {
    if (event && typeof event.preventDefault === 'function') {
      event.preventDefault();
    }
    if (event) {
      event.returnValue = '';
    }
    return '';
  }

  function detachWakeLockSentinel() {
    if (wakeLockSentinel && releaseSentinelListener) {
      if (typeof wakeLockSentinel.removeEventListener === 'function') {
        wakeLockSentinel.removeEventListener('release', releaseSentinelListener);
      }
    }
    releaseSentinelListener = null;
    wakeLockSentinel = null;
  }

  function releaseWakeLock() {
    const sentinel = wakeLockSentinel;
    detachWakeLockSentinel();
    if (sentinel && typeof sentinel.release === 'function') {
      void Promise.resolve(sentinel.release()).catch(() => {});
    }
  }

  function requestWakeLock() {
    if (
      disposed ||
      !active ||
      wakeLockSentinel ||
      wakeLockRequestInFlight ||
      typeof navigatorObj?.wakeLock?.request !== 'function'
    ) {
      return;
    }

    wakeLockRequestInFlight = true;
    let requestPromise;
    try {
      requestPromise = Promise.resolve(navigatorObj.wakeLock.request('screen'));
    } catch {
      wakeLockRequestInFlight = false;
      return;
    }

    requestPromise
      .then((sentinel) => {
        wakeLockRequestInFlight = false;
        if (!sentinel) {
          return;
        }
        if (disposed || !active) {
          if (typeof sentinel.release === 'function') {
            void Promise.resolve(sentinel.release()).catch(() => {});
          }
          return;
        }
        wakeLockSentinel = sentinel;
        const onRelease = () => {
          if (wakeLockSentinel === sentinel) {
            detachWakeLockSentinel();
          }
        };
        releaseSentinelListener = onRelease;
        if (typeof sentinel.addEventListener === 'function') {
          sentinel.addEventListener('release', onRelease);
        }
      })
      .catch(() => {
        wakeLockRequestInFlight = false;
      });
  }

  function handleVisibilityChange() {
    if (
      !disposed &&
      active &&
      documentObj?.visibilityState === 'visible' &&
      !wakeLockSentinel
    ) {
      requestWakeLock();
    }
  }

  function activate() {
    if (active) {
      return;
    }
    active = true;
    if (typeof documentObj?.title === 'string' && documentObj.title.trim() !== '') {
      baseTitle = documentObj.title;
    }
    if (typeof windowObj?.addEventListener === 'function') {
      windowObj.addEventListener('beforeunload', handleBeforeUnload);
    }
    if (typeof documentObj?.addEventListener === 'function') {
      documentObj.addEventListener('visibilitychange', handleVisibilityChange);
    }
    requestWakeLock();
  }

  function deactivate() {
    if (!active) {
      return;
    }
    active = false;
    if (typeof windowObj?.removeEventListener === 'function') {
      windowObj.removeEventListener('beforeunload', handleBeforeUnload);
    }
    if (typeof documentObj?.removeEventListener === 'function') {
      documentObj.removeEventListener('visibilitychange', handleVisibilityChange);
    }
    releaseWakeLock();
    if (documentObj && typeof documentObj.title === 'string') {
      documentObj.title = baseTitle;
    }
  }

  function update(transfers) {
    if (disposed) {
      return;
    }
    const summary = summarizeActiveTransfers(transfers);
    if (!summary.hasActiveTransfer) {
      deactivate();
      return;
    }
    activate();
    if (documentObj && typeof documentObj.title === 'string') {
      documentObj.title = formatGuardDocumentTitle({
        baseTitle,
        hasActiveTransfer: true,
        overallPercent: summary.overallPercent,
      });
    }
  }

  function dispose() {
    if (disposed) {
      return;
    }
    disposed = true;
    deactivate();
  }

  return Object.freeze({
    update,
    dispose,
  });
}
