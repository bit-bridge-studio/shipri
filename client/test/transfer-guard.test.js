import { describe, expect, it, vi } from 'vitest';
import {
  ACTIVE_TRANSFER_STATES,
  createTransferGuard,
  formatGuardDocumentTitle,
  summarizeActiveTransfers,
} from '../src/ui/transfer-guard.js';

function createMockEventTarget() {
  const listeners = new Map();
  return {
    addEventListener(eventName, handler) {
      const list = listeners.get(eventName) ?? [];
      list.push(handler);
      listeners.set(eventName, list);
    },
    removeEventListener(eventName, handler) {
      const list = listeners.get(eventName) ?? [];
      const idx = list.indexOf(handler);
      if (idx >= 0) {
        list.splice(idx, 1);
      }
      listeners.set(eventName, list);
    },
    listenerCount(eventName) {
      return (listeners.get(eventName) ?? []).length;
    },
    dispatch(eventName, event = {}) {
      const list = [...(listeners.get(eventName) ?? [])];
      for (const handler of list) {
        handler(event);
      }
    },
  };
}

function createMockSentinel() {
  const target = createMockEventTarget();
  let released = false;
  return {
    ...target,
    get released() {
      return released;
    },
    release: vi.fn(async () => {
      if (!released) {
        released = true;
        target.dispatch('release');
      }
    }),
  };
}

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
}

describe('Active transfer guard (beforeunload, Screen Wake Lock, tab title) (#175)', () => {
  it('treats only requesting, active, and resuming transfers as active and computes weighted progress', () => {
    expect(Array.from(ACTIVE_TRANSFER_STATES).sort()).toEqual([
      'active',
      'requesting',
      'resuming',
    ]);

    expect(
      summarizeActiveTransfers([
        { state: 'paused_by_user', bytesTransferred: 50, totalBytes: 100 },
        { state: 'paused_reconnecting', bytesTransferred: 50, totalBytes: 100 },
        { state: 'completed', bytesTransferred: 100, totalBytes: 100 },
        { state: 'cancelled', bytesTransferred: 20, totalBytes: 100 },
        { state: 'failed', bytesTransferred: 10, totalBytes: 100 },
        { state: 'rejected', bytesTransferred: 0, totalBytes: 100 },
      ]),
    ).toEqual({ hasActiveTransfer: false, activeCount: 0, overallPercent: null });

    expect(
      summarizeActiveTransfers([
        {
          state: 'active',
          fileName: 'secret-tax-return.pdf',
          bytesTransferred: 200,
          totalBytes: 400,
        },
        {
          state: 'resuming',
          fileName: 'private-video.mp4',
          bytesTransferred: 100,
          totalBytes: 600,
        },
        {
          state: 'completed',
          bytesTransferred: 1000,
          totalBytes: 1000,
        },
      ]),
    ).toEqual({ hasActiveTransfer: true, activeCount: 2, overallPercent: 30 });

    const title = formatGuardDocumentTitle({
      baseTitle: 'Shipri - End-to-End Encrypted P2P File Sharing',
      hasActiveTransfer: true,
      overallPercent: 42,
    });
    expect(title).toBe('[42%] Shipri - End-to-End Encrypted P2P File Sharing');
    expect(title).not.toContain('secret');
    expect(
      formatGuardDocumentTitle({
        baseTitle: 'Shipri',
        hasActiveTransfer: true,
        overallPercent: null,
      }),
    ).toBe('[...] Shipri');
    expect(
      formatGuardDocumentTitle({
        baseTitle: 'Shipri',
        hasActiveTransfer: false,
        overallPercent: 42,
      }),
    ).toBe('Shipri');
  });

  it('registers beforeunload, manages Wake Lock across visibilitychange, updates title without leaking filenames, and cleans up', async () => {
    const windowObj = createMockEventTarget();
    const documentObj = {
      ...createMockEventTarget(),
      title: 'Shipri',
      visibilityState: 'visible',
    };
    const sentinels = [];
    const requestMock = vi.fn(async () => {
      const sentinel = createMockSentinel();
      sentinels.push(sentinel);
      return sentinel;
    });
    const navigatorObj = {
      wakeLock: { request: requestMock },
    };

    const guard = createTransferGuard({ windowObj, documentObj, navigatorObj });

    // Inactive state registers no listeners and touches no wake lock
    guard.update([{ state: 'completed', bytesTransferred: 100, totalBytes: 100 }]);
    expect(windowObj.listenerCount('beforeunload')).toBe(0);
    expect(documentObj.listenerCount('visibilitychange')).toBe(0);
    expect(requestMock).not.toHaveBeenCalled();
    expect(documentObj.title).toBe('Shipri');

    // Active transfer enables guard, wake lock, and sanitized tab-title progress
    guard.update([
      {
        state: 'active',
        fileName: 'CONFIDENTIAL_FILE_XYZ.zip',
        bytesTransferred: 42,
        totalBytes: 100,
      },
    ]);
    await flushMicrotasks();

    expect(windowObj.listenerCount('beforeunload')).toBe(1);
    expect(documentObj.listenerCount('visibilitychange')).toBe(1);
    expect(requestMock).toHaveBeenCalledTimes(1);
    expect(requestMock).toHaveBeenCalledWith('screen');
    expect(documentObj.title).toBe('[42%] Shipri');
    expect(documentObj.title).not.toContain('CONFIDENTIAL');

    const beforeUnloadEvent = { preventDefault: vi.fn(), returnValue: undefined };
    windowObj.dispatch('beforeunload', beforeUnloadEvent);
    expect(beforeUnloadEvent.preventDefault).toHaveBeenCalledTimes(1);
    expect(beforeUnloadEvent.returnValue).toBe('');

    // Simulate OS releasing wake lock when tab hides, then returning visible -> re-acquire
    await sentinels[0].release();
    documentObj.visibilityState = 'visible';
    documentObj.dispatch('visibilitychange');
    await flushMicrotasks();
    expect(requestMock).toHaveBeenCalledTimes(2);

    // Pausing all transfers releases lock, removes listeners, and restores title
    guard.update([
      { state: 'paused_by_user', bytesTransferred: 42, totalBytes: 100 },
    ]);
    await flushMicrotasks();
    expect(windowObj.listenerCount('beforeunload')).toBe(0);
    expect(documentObj.listenerCount('visibilitychange')).toBe(0);
    expect(sentinels[1].release).toHaveBeenCalledTimes(1);
    expect(documentObj.title).toBe('Shipri');

    guard.dispose();
  });

  it('releases a late-resolving wake lock sentinel if deactivated or disposed while pending', async () => {
    const windowObj = createMockEventTarget();
    const documentObj = {
      ...createMockEventTarget(),
      title: 'Shipri',
      visibilityState: 'visible',
    };
    let resolveWakeLock;
    const lateSentinel = createMockSentinel();
    const navigatorObj = {
      wakeLock: {
        request: vi.fn(
          () =>
            new Promise((resolve) => {
              resolveWakeLock = resolve;
            }),
        ),
      },
    };

    const guard = createTransferGuard({ windowObj, documentObj, navigatorObj });
    guard.update([{ state: 'requesting', bytesTransferred: 0, totalBytes: 500 }]);
    guard.dispose();
    resolveWakeLock(lateSentinel);
    await flushMicrotasks();

    expect(lateSentinel.release).toHaveBeenCalledTimes(1);
    expect(windowObj.listenerCount('beforeunload')).toBe(0);
    expect(documentObj.title).toBe('Shipri');
  });

  it('degrades gracefully when navigator.wakeLock is missing or rejects', async () => {
    const windowObj = createMockEventTarget();
    const documentObj = {
      ...createMockEventTarget(),
      title: 'Shipri',
      visibilityState: 'visible',
    };
    const rejectingNav = {
      wakeLock: {
        request: vi.fn(async () => {
          throw new Error('Low battery mode');
        }),
      },
    };

    const guard = createTransferGuard({
      windowObj,
      documentObj,
      navigatorObj: rejectingNav,
    });
    expect(() =>
      guard.update([{ state: 'active', bytesTransferred: 25, totalBytes: 100 }]),
    ).not.toThrow();
    await flushMicrotasks();
    expect(windowObj.listenerCount('beforeunload')).toBe(1);
    expect(documentObj.title).toBe('[25%] Shipri');
    guard.dispose();
    expect(documentObj.title).toBe('Shipri');
  });
});
