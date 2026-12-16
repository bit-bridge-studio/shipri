import { expect, test } from '@playwright/test';
import {
  computeSha256Hex,
  dropVirtualFile,
} from './helpers/deterministic-files.js';
import { startPeerRoomHarness } from './helpers/peer-room-harness.js';

async function readJsHeapUsedBytes(cdpSession) {
  const { metrics } = await cdpSession.send('Performance.getMetrics');
  return metrics.find((entry) => entry.name === 'JSHeapUsedSize')?.value ?? 0;
}

async function installBufferTelemetry(context) {
  await context.addInitScript(() => {
    const telemetry = {
      workerRequestsCount: 0,
      inFlightWorkerBytes: 0,
      peakWorkerInFlightBytes: 0,
      peakChannelBufferedBytes: 0,
      maxBinaryLowWaterMarkBytes: 0,
    };

    Object.defineProperty(window, '__shipriBufferTelemetry', {
      configurable: true,
      writable: false,
      value: telemetry,
    });

    const NativeWorker = window.Worker;
    if (typeof NativeWorker === 'function') {
      const TrackedWorker = function Worker(scriptURL, options) {
        const instance = new NativeWorker(scriptURL, options);
        const origPostMessage = instance.postMessage.bind(instance);
        const inFlightById = new Map();

        instance.addEventListener('message', (event) => {
          const id = event?.data?.id;
          if (id !== undefined && inFlightById.has(id)) {
            const bytes = inFlightById.get(id);
            inFlightById.delete(id);
            telemetry.inFlightWorkerBytes = Math.max(
              0,
              telemetry.inFlightWorkerBytes - bytes,
            );
          }
        });

        instance.postMessage = (message, transfer) => {
          const action = message?.action;
          if (action === 'ENCRYPT_CHUNK' || action === 'DECRYPT_CHUNK') {
            telemetry.workerRequestsCount += 1;
            let reqBytes = 0;
            const buf =
              message?.payload?.plaintextBuffer ?? message?.payload?.frameBuffer;
            if (buf && typeof buf.byteLength === 'number') {
              reqBytes = buf.byteLength;
            } else if (Array.isArray(transfer)) {
              for (const item of transfer) {
                if (item && typeof item.byteLength === 'number') {
                  reqBytes += item.byteLength;
                }
              }
            }
            if (message?.id !== undefined && reqBytes > 0) {
              inFlightById.set(message.id, reqBytes);
              telemetry.inFlightWorkerBytes += reqBytes;
              if (
                telemetry.inFlightWorkerBytes > telemetry.peakWorkerInFlightBytes
              ) {
                telemetry.peakWorkerInFlightBytes =
                  telemetry.inFlightWorkerBytes;
              }
            }
          }
          return origPostMessage(message, transfer);
        };

        return instance;
      };
      TrackedWorker.prototype = NativeWorker.prototype;
      window.Worker = TrackedWorker;
    }

    if (
      typeof window.RTCDataChannel === 'function' &&
      typeof window.RTCDataChannel.prototype?.send === 'function'
    ) {
      const origSend = window.RTCDataChannel.prototype.send;
      window.RTCDataChannel.prototype.send = function trackedSend(data) {
        if (this.label === 'shipri-binary') {
          const lowWater = Number(this.bufferedAmountLowThreshold) || 0;
          if (lowWater > telemetry.maxBinaryLowWaterMarkBytes) {
            telemetry.maxBinaryLowWaterMarkBytes = lowWater;
          }
        }
        const result = origSend.call(this, data);
        const buffered = Number(this.bufferedAmount) || 0;
        if (buffered > telemetry.peakChannelBufferedBytes) {
          telemetry.peakChannelBufferedBytes = buffered;
        }
        return result;
      };
    }
  });
}

async function connectViaNearby(peerA, peerB, clientUrl, observer = null) {
  const pages = [peerA.page, peerB.page];
  if (observer) {
    pages.push(observer.page);
  }
  await Promise.all(pages.map((page) => page.goto(clientUrl)));

  for (const page of pages) {
    await expect(page.getByRole('button', { name: 'Create Room' })).toBeEnabled();
  }

  await peerA.page.getByRole('button', { name: 'Create Room' }).click();
  await expect(peerA.page.locator('.board-room-id')).toBeVisible();
  const roomId = (await peerA.page.locator('.board-room-id').innerText()).trim();
  expect(roomId).toMatch(/^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{5}$/);

  const visibilitySwitch = peerA.page.getByRole('switch', {
    name: 'Visible on this network',
  });
  await expect(visibilitySwitch).toBeVisible();
  await expect(visibilitySwitch).toHaveAttribute('aria-checked', 'false');

  // Hidden by default from other browsers on the same network
  await expect(peerB.page.getByText('Rooms on this network')).toHaveCount(0);
  if (observer) {
    await expect(observer.page.getByText('Rooms on this network')).toHaveCount(0);
  }

  await visibilitySwitch.click();
  await expect(visibilitySwitch).toHaveAttribute('aria-checked', 'true');

  const joinBtnB = peerB.page.getByRole('button', {
    name: `Join nearby room ${roomId}`,
  });
  await expect(peerB.page.getByText('Rooms on this network')).toBeVisible();
  await expect(joinBtnB).toBeVisible();

  if (observer) {
    await expect(observer.page.getByText('Rooms on this network')).toBeVisible();
    await expect(
      observer.page.getByRole('button', { name: `Join nearby room ${roomId}` }),
    ).toBeVisible();
  }

  // One-click keyless Nearby join (zero #key=, zero PIN/modal prompts)
  await joinBtnB.click();

  await expect(peerA.page.getByText('Encrypted peer session ready')).toBeVisible();
  await expect(peerB.page.getByText('Encrypted peer session ready')).toBeVisible();
  await expect(visibilitySwitch).toHaveCount(0);
  await expect(peerB.page).not.toHaveURL(/#key=/);

  if (observer) {
    await expect(
      observer.page.getByRole('button', { name: `Join nearby room ${roomId}` }),
    ).toHaveCount(0);
    await expect(observer.page.getByText('Rooms on this network')).toHaveCount(0);
  }

  return roomId;
}

test.describe('Nearby discovery, Local LAN P2P, and high-throughput telemetry (#141)', () => {
  test('supports opt-in Nearby discovery, one-click keyless join, auto-hide, Local LAN P2P badge, matching safety fingerprint, and E2EE SHA-256 transfer', async ({
    browser,
  }) => {
    const harness = await startPeerRoomHarness({
      browser,
      peerAOptions: { forceHostOnlyLan: true },
      peerBOptions: { forceHostOnlyLan: true },
    });
    const observer = await harness.createPeerContext(browser);
    try {
      const { peerA, peerB, clientUrl, backendAudit } = harness;
      await connectViaNearby(peerA, peerB, clientUrl, observer);

      // Local loopback / host <-> host candidate pair surfaces Local LAN P2P badge
      await expect(peerA.page.locator('.lan-pill')).toBeVisible();
      await expect(peerB.page.locator('.lan-pill')).toBeVisible();
      await expect(peerA.page.locator('.lan-pill')).toHaveText('Local LAN P2P');
      await expect(peerB.page.locator('.lan-pill')).toHaveText('Local LAN P2P');

      // Visual safety fingerprint matches across both browsers and stays non-blocking
      const safetyA = peerA.page.locator('.safety-pill');
      const safetyB = peerB.page.locator('.safety-pill');
      await expect(safetyA).toBeVisible();
      await expect(safetyB).toBeVisible();
      const fingerprintA = (await safetyA.innerText()).trim();
      const fingerprintB = (await safetyB.innerText()).trim();
      expect(fingerprintA).toBe(fingerprintB);
      expect(fingerprintA.length).toBeGreaterThan(6);

      const file = await dropVirtualFile(peerA.page, {
        name: 'nearby-e2ee-payload.bin',
        sizeBytes: 512 * 1024,
        seed: 414,
      });

      const downloadBtn = peerB.page.getByRole('button', {
        name: 'Download nearby-e2ee-payload.bin',
      });
      await expect(downloadBtn).toBeEnabled();
      await downloadBtn.click();

      await expect(
        peerB.page.locator('li.transfer-row', { hasText: 'nearby-e2ee-payload.bin' })
          .locator('.transfer-state-label'),
      ).toHaveText('Completed');

      const saved = await peerB.getSavedFiles();
      expect(saved).toHaveLength(1);
      expect(saved[0].bytesWritten).toBe(file.sizeBytes);
      expect(saved[0].bytes).not.toBeNull();
      expect(computeSha256Hex(saved[0].bytes)).toBe(file.sha256Hex);
      expect(saved[0].sha256ChainHex).toBe(file.streamDigestHex);

      backendAudit.assertZeroLeakage({
        forbiddenStrings: [
          'nearby-e2ee-payload.bin',
          file.sha256Hex,
          String(file.sizeBytes),
        ],
      });

      for (const peer of [peerA, peerB, observer]) {
        expect(peer.consoleErrors).toEqual([]);
        expect(peer.pageErrors).toEqual([]);
      }
    } finally {
      await harness.close();
    }
  });

  test('transfers 64 MiB over Local LAN P2P high_throughput profile within 16 MiB buffer and 32 MiB heap telemetry bounds', async ({
    browser,
  }) => {
    test.setTimeout(90_000);
    const harness = await startPeerRoomHarness({
      browser,
      serveBuiltBundle: true,
      peerAOptions: { forceHostOnlyLan: true },
      peerBOptions: { retainBytes: false, forceHostOnlyLan: true },
    });
    try {
      const { peerA, peerB, clientUrl } = harness;
      await installBufferTelemetry(peerA.context);
      await installBufferTelemetry(peerB.context);

      await connectViaNearby(peerA, peerB, clientUrl);
      await expect(peerA.page.locator('.lan-pill')).toBeVisible();
      await expect(peerB.page.locator('.lan-pill')).toBeVisible();

      const cdpA = await peerA.context.newCDPSession(peerA.page);
      const cdpB = await peerB.context.newCDPSession(peerB.page);
      await cdpA.send('Performance.enable');
      await cdpB.send('Performance.enable');

      const totalBytes = 64 * 1024 * 1024;
      const bigFile = await dropVirtualFile(peerA.page, {
        name: 'nearby-high-throughput-64mb.bin',
        sizeBytes: totalBytes,
        seed: 919,
      });

      await expect(
        peerB.page.getByRole('button', {
          name: 'Download nearby-high-throughput-64mb.bin',
        }),
      ).toBeEnabled();

      await cdpA.send('HeapProfiler.collectGarbage').catch(() => {});
      await cdpB.send('HeapProfiler.collectGarbage').catch(() => {});

      const baselineHeapA = await readJsHeapUsedBytes(cdpA);
      const baselineHeapB = await readJsHeapUsedBytes(cdpB);
      let peakHeapA = baselineHeapA;
      let peakHeapB = baselineHeapB;

      await peerB.page
        .getByRole('button', { name: 'Download nearby-high-throughput-64mb.bin' })
        .click();

      await expect
        .poll(
          async () => {
            peakHeapA = Math.max(peakHeapA, await readJsHeapUsedBytes(cdpA));
            peakHeapB = Math.max(peakHeapB, await readJsHeapUsedBytes(cdpB));
            const savedEntry = await peerB.page.evaluate(
              () => window.__shipriE2E?.savedFiles?.[0] ?? null,
            );
            return Boolean(savedEntry?.closed);
          },
          { timeout: 45_000, intervals: [100] },
        )
        .toBe(true);

      const postHeapA = Math.max(peakHeapA, await readJsHeapUsedBytes(cdpA));
      const postHeapB = Math.max(peakHeapB, await readJsHeapUsedBytes(cdpB));

      await expect(
        peerB.page
          .locator('li.transfer-row', {
            hasText: 'nearby-high-throughput-64mb.bin',
          })
          .locator('.transfer-state-label'),
      ).toHaveText('Completed');

      const saved = await peerB.getSavedFiles();
      expect(saved).toHaveLength(1);
      expect(saved[0].bytesWritten).toBe(totalBytes);
      expect(saved[0].sha256ChainHex).toBe(bigFile.streamDigestHex);

      const telemetryA = await peerA.page.evaluate(
        () => window.__shipriBufferTelemetry,
      );
      const telemetryB = await peerB.page.evaluate(
        () => window.__shipriBufferTelemetry,
      );
      const ceilingBytes = 16 * 1024 * 1024;
      expect(telemetryA.maxBinaryLowWaterMarkBytes).toBe(1024 * 1024);
      expect(telemetryA.workerRequestsCount).toBeGreaterThanOrEqual(1024);
      expect(telemetryB.workerRequestsCount).toBeGreaterThanOrEqual(1024);
      expect(telemetryA.peakWorkerInFlightBytes).toBeGreaterThan(0);
      expect(telemetryA.peakWorkerInFlightBytes).toBeLessThanOrEqual(
        ceilingBytes,
      );
      expect(telemetryB.peakWorkerInFlightBytes).toBeGreaterThan(0);
      expect(telemetryB.peakWorkerInFlightBytes).toBeLessThanOrEqual(
        ceilingBytes,
      );
      expect(telemetryA.peakChannelBufferedBytes).toBeLessThanOrEqual(
        ceilingBytes,
      );
      expect(telemetryB.peakChannelBufferedBytes).toBeLessThanOrEqual(
        ceilingBytes,
      );

      expect(postHeapA - baselineHeapA).toBeLessThan(32 * 1024 * 1024);
      expect(postHeapB - baselineHeapB).toBeLessThan(32 * 1024 * 1024);

      for (const peer of [peerA, peerB]) {
        expect(await peer.page.evaluate(() => sessionStorage.length)).toBe(0);
        expect(peer.consoleErrors).toEqual([]);
        expect(peer.pageErrors).toEqual([]);
      }
    } finally {
      await harness.close();
    }
  });
});
