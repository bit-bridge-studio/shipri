import { expect, test } from '@playwright/test';
import { generateMasterKey } from '../src/crypto/fragment-key.js';
import { dropVirtualFile } from './helpers/deterministic-files.js';
import { startPeerRoomHarness } from './helpers/peer-room-harness.js';
import { getStubClipboardText } from './helpers/persistence-stub.js';

async function connectPair(harness) {
  const { peerA, peerB, clientUrl } = harness;
  await Promise.all([
    peerA.page.goto(clientUrl),
    peerB.page.goto(clientUrl),
  ]);
  await expect(peerA.page.getByRole('button', { name: 'Create Room' })).toBeEnabled();
  await expect(peerB.page.getByRole('button', { name: 'Create Room' })).toBeEnabled();

  await peerA.page.getByRole('button', { name: 'Create Room' }).click();
  await expect(peerA.page.getByRole('button', { name: 'Copy Share Link' })).toBeVisible();
  await peerA.page.getByRole('button', { name: 'Copy Share Link' }).click();

  const shareUrl = await getStubClipboardText(peerA.page);
  await peerB.page.goto(shareUrl);

  await expect(peerA.page.getByText('Encrypted peer session ready')).toBeVisible();
  await expect(peerB.page.getByText('Encrypted peer session ready')).toBeVisible();
  return shareUrl;
}

test.describe('Resilience, forced TURN, errors, and backend privacy E2E (ticket [59])', () => {
  test('surfaces signaling/auth/capacity errors and enforces unsupported-browser limits before DOWNLOAD_REQUEST', async ({
    browser,
  }) => {
    const harness = await startPeerRoomHarness({ browser });
    try {
      const { peerA, peerB, clientUrl } = harness;
      await peerB.page.goto(clientUrl);
      await expect(peerB.page.getByRole('button', { name: 'Join Room' })).toBeVisible();

      // 1. Invalid room ID input
      await peerB.page.getByLabel('Room ID or invite link').fill('invalid-input');
      await peerB.page.getByRole('button', { name: 'Join Room' }).click();
      await expect(peerB.page.getByRole('alert')).toContainText('Invalid room identifier');
      await peerB.page.getByRole('button', { name: 'Dismiss' }).click();

      // 2. Non-existent room -> ROOM_NOT_FOUND
      await peerB.page.goto(`${clientUrl}/K3ZZZ`);
      await expect(peerB.page.getByRole('alert')).toContainText('Room not found or expired');
      await peerB.page.getByRole('button', { name: 'Dismiss' }).click();

      // 3. A legacy key-bearing link is rejected by the clean ECDH entry flow.
      await peerA.page.goto(clientUrl);
      await peerA.page.getByRole('button', { name: 'Create Room' }).click();
      await expect(peerA.page.getByRole('button', { name: 'Copy Share Link' })).toBeVisible();
      await peerA.page.getByRole('button', { name: 'Copy Share Link' }).click();
      const validShareUrl = await getStubClipboardText(peerA.page);
      const realRoomId = new URL(validShareUrl).pathname.split('/').pop();
      const wrongKey = generateMasterKey().masterKeyBase64Url;

      await peerB.page.goto(`${clientUrl}/${realRoomId}#key=${wrongKey}`);
      await expect(peerB.page.getByRole('alert')).toContainText('Invalid encryption key');

      // 4. Truly unsupported browser context (no showSaveFilePicker and no URL.createObjectURL) sees guidance & blocks downloads
      const unsupportedPeer = await harness.createPeerContext(browser, {
        unsupportedMode: 'no-persistence',
      });
      await unsupportedPeer.page.goto(validShareUrl);
      await expect(peerA.page.getByText('Encrypted peer session ready')).toBeVisible();
      await expect(
        unsupportedPeer.page.getByText('Direct file saving unavailable:'),
      ).toBeVisible();
      await expect(
        unsupportedPeer.page.getByText('window.showSaveFilePicker()'),
      ).toBeVisible();

      const sharedFile = await dropVirtualFile(peerA.page, {
        name: 'unsupported-check.txt',
        sizeBytes: 128,
        seed: 77,
      });
      const blockedBtn = unsupportedPeer.page.getByRole('button', {
        name: 'Download unsupported-check.txt',
      });
      await expect(blockedBtn).toBeDisabled();
      await expect(
        unsupportedPeer.page.getByText('No transfers started yet.'),
      ).toBeVisible();

      // 5. Third peer joining full room sees ROOM_FULL without disrupting active session
      const peerC = await harness.createPeerContext(browser);
      await peerC.page.goto(validShareUrl);
      await expect(peerC.page.getByRole('alert')).toContainText('Room is already full');
      await expect(peerA.page.getByText('Encrypted peer session ready')).toBeVisible();

      // 6. Browser without showSaveFilePicker or OPFS (blob-only compatibility mode, e.g. iPadOS Safari)
      // completes download and exposes a valid Save File blob: link with exact bytes
      await peerC.context.close();
      await unsupportedPeer.context.close();

      const blobOnlyPeer = await harness.createPeerContext(browser, {
        unsupportedMode: 'blob-only',
      });
      await blobOnlyPeer.page.goto(validShareUrl);
      await expect(blobOnlyPeer.page.getByText('Encrypted peer session ready')).toBeVisible();
      await expect(
        blobOnlyPeer.page.getByText('Browser compatibility download active'),
      ).toBeVisible();

      // A replacement peer derives a fresh room key, so the owner advertises the file again.
      await dropVirtualFile(peerA.page, {
        name: 'unsupported-check.txt',
        sizeBytes: 128,
        seed: 77,
      });

      const blobDownloadBtn = blobOnlyPeer.page.getByRole('button', {
        name: 'Download unsupported-check.txt',
      });
      await expect(blobDownloadBtn).toBeEnabled();
      await blobDownloadBtn.click();

      const saveLink = blobOnlyPeer.page.getByRole('link', {
        name: 'Save unsupported-check.txt',
      });
      await expect(saveLink).toBeVisible();
      await expect(saveLink).toHaveAttribute('download', 'unsupported-check.txt');
      const href = await saveLink.getAttribute('href');
      expect(href).toMatch(/^blob:/);

      const downloadedBytes = await blobOnlyPeer.page.evaluate(async (blobUrl) => {
        const res = await fetch(blobUrl);
        return Array.from(new Uint8Array(await res.arrayBuffer()));
      }, href);
      expect(Buffer.from(downloadedBytes)).toEqual(Buffer.from(sharedFile.bytes));

      expect(peerA.pageErrors).toEqual([]);
      expect(unsupportedPeer.pageErrors).toEqual([]);
      expect(peerC.pageErrors).toEqual([]);
      expect(blobOnlyPeer.pageErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('rotates the room key after a peer drop and supports a fresh encrypted transfer', async ({
    browser,
  }) => {
    const harness = await startPeerRoomHarness({
      browser,
      peerBOptions: { writeDelayMs: 45 },
    });
    try {
      const { peerA, peerB } = harness;
      await connectPair(harness);

      await dropVirtualFile(peerA.page, {
        name: 'resumable.bin',
        sizeBytes: 24 * 65_536 + 111,
        seed: 901,
      });
      await dropVirtualFile(peerA.page, {
        name: 'ephemeral-offline.txt',
        sizeBytes: 64,
        seed: 902,
      });

      await expect(
        peerB.page.getByRole('button', { name: 'Download resumable.bin' }),
      ).toBeEnabled();
      await expect(
        peerB.page.getByRole('button', { name: 'Download ephemeral-offline.txt' }),
      ).toBeEnabled();

      await peerB.page.getByRole('button', { name: 'Download resumable.bin' }).click();

      // Wait until at least 3 chunks are persisted before interrupting connectivity
      await expect
        .poll(
          async () =>
            peerB.page.evaluate(() => window.__shipriE2E?.savedFiles?.[0]?.chunkCount ?? 0),
          { timeout: 15_000 },
        )
        .toBeGreaterThanOrEqual(3);

      const chunksBeforeDrop = await peerB.page.evaluate(
        () => window.__shipriE2E?.savedFiles?.[0]?.chunkCount ?? 0,
      );
      expect(chunksBeforeDrop).toBeLessThan(22);

      // Simulate offline drop on Peer B and drop its loopback Engine.IO transport
      await peerB.context.setOffline(true);
      expect(harness.dropActiveRoomPeerTransport({ peerIndex: 1 })).toBe(true);

      // The old key and transfer state are discarded before a replacement key is derived.
      await expect(peerA.page.getByText('No transfers started yet.')).toBeVisible();
      await expect(peerA.page.getByText('No local files shared yet.')).toBeVisible();

      await peerB.context.setOffline(false);
      await expect(peerA.page.getByText('Encrypted peer session ready')).toBeVisible();
      await expect(peerB.page.getByText('Encrypted peer session ready')).toBeVisible();

      const freshFile = await dropVirtualFile(peerA.page, {
        name: 'after-rekey.bin',
        sizeBytes: 65_536 + 111,
        seed: 903,
      });
      const freshDownload = peerB.page.getByRole('button', { name: 'Download after-rekey.bin' });
      await expect(freshDownload).toBeEnabled();
      await freshDownload.click();
      await expect(
        peerB.page.locator('li.transfer-row', { hasText: 'after-rekey.bin' }).locator('.transfer-state-label'),
      ).toHaveText('Completed');

      const saved = await peerB.getSavedFiles();
      const latest = saved.at(-1);
      expect(latest.closed).toBe(true);
      expect(latest.aborted).toBe(false);
      expect(latest.bytesWritten).toBe(freshFile.sizeBytes);
      expect(latest.sha256ChainHex).toBe(freshFile.streamDigestHex);
      expect(Buffer.compare(latest.bytes, freshFile.bytes)).toBe(0);

      expect(peerA.pageErrors).toEqual([]);
      expect(peerB.pageErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('completes forced-TURN (iceTransportPolicy=relay) bidirectional transfers with zero leaked metadata or keys on backend', async ({
    browser,
  }) => {
    const harness = await startPeerRoomHarness({
      browser,
      requireTurn: true,
      peerAOptions: { forceTurnRelay: true },
      peerBOptions: { forceTurnRelay: true },
    });
    try {
      const { peerA, peerB, turnServer, backendAudit } = harness;
      const shareUrl = await connectPair(harness);
      expect(new URL(shareUrl).hash).toBe('');

      await expect(peerA.page.getByLabel('TURN relay active')).toBeVisible();
      await expect(peerB.page.getByLabel('TURN relay active')).toBeVisible();

      const fileFromA = await dropVirtualFile(peerA.page, {
        name: 'secret-relay-a.bin',
        sizeBytes: 256 * 1024 + 41,
        seed: 511,
      });
      const fileFromB = await dropVirtualFile(peerB.page, {
        name: 'secret-relay-b.bin',
        sizeBytes: 192 * 1024 + 17,
        seed: 512,
      });

      await expect(
        peerB.page.getByRole('button', { name: 'Download secret-relay-a.bin' }),
      ).toBeEnabled();
      await expect(
        peerA.page.getByRole('button', { name: 'Download secret-relay-b.bin' }),
      ).toBeEnabled();

      await Promise.all([
        peerB.page.getByRole('button', { name: 'Download secret-relay-a.bin' }).click(),
        peerA.page.getByRole('button', { name: 'Download secret-relay-b.bin' }).click(),
      ]);

      await expect(
        peerB.page.locator('li.transfer-row', { hasText: 'secret-relay-a.bin' }).locator('.transfer-state-label'),
      ).toHaveText('Completed');
      await expect(
        peerA.page.locator('li.transfer-row', { hasText: 'secret-relay-b.bin' }).locator('.transfer-state-label'),
      ).toHaveText('Completed');

      const savedOnB = await peerB.getSavedFiles();
      const savedOnA = await peerA.getSavedFiles();
      expect(savedOnB[0].sha256ChainHex).toBe(fileFromA.streamDigestHex);
      expect(Buffer.compare(savedOnB[0].bytes, fileFromA.bytes)).toBe(0);
      expect(savedOnA[0].sha256ChainHex).toBe(fileFromB.streamDigestHex);
      expect(Buffer.compare(savedOnA[0].bytes, fileFromB.bytes)).toBe(0);

      const turnStats = turnServer.getStats();
      expect(turnStats.allocationsCreated).toBeGreaterThanOrEqual(2);
      expect(turnStats.relayedBytesOut).toBeGreaterThan(0);
      expect(turnStats.relayedBytesIn).toBeGreaterThan(0);

      backendAudit.assertZeroLeakage({
        forbiddenStrings: [
          'secret-relay-a.bin',
          'secret-relay-b.bin',
          fileFromA.sha256Hex,
          fileFromB.sha256Hex,
          String(fileFromA.sizeBytes),
          String(fileFromB.sizeBytes),
        ],
      });

      expect(peerA.pageErrors).toEqual([]);
      expect(peerB.pageErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('syncs clean /<CODE> address bar, resets solo waiting rooms on reload, and auto-rejoins active two-peer rooms after reload', async ({
    browser,
  }) => {
    const harness = await startPeerRoomHarness({ browser });
    try {
      const { peerA, peerB, clientUrl } = harness;
      await Promise.all([
        peerA.page.goto(clientUrl),
        peerB.page.goto(clientUrl),
      ]);

      // Solo waiting room updates host URL to /<CODE> and resets to / on reload
      await peerA.page.getByRole('button', { name: 'Create Room' }).click();
      await expect(peerA.page.locator('.board-room-id')).toBeVisible();
      const expiredRoomId = (await peerA.page.locator('.board-room-id').innerText()).trim();
      await expect(peerA.page).toHaveURL(`${clientUrl}/${expiredRoomId}`);

      await peerA.page.reload();
      await expect(peerA.page.getByRole('alert')).toContainText('Room not found or expired');
      await expect(peerA.page).toHaveURL(`${clientUrl}/`);
      await peerA.page.getByRole('button', { name: 'Dismiss' }).click();

      // Active two-peer room syncs /<CODE>, auto-rejoins after peer reload + rekey, and resets on leave
      await peerA.page.getByRole('button', { name: 'Create Room' }).click();
      await expect(peerA.page.locator('.board-room-id')).toBeVisible();
      const activeRoomId = (await peerA.page.locator('.board-room-id').innerText()).trim();
      await expect(peerA.page).toHaveURL(`${clientUrl}/${activeRoomId}`);

      await peerB.page.getByLabel('Room ID or invite link').fill(activeRoomId);
      await peerB.page.getByRole('button', { name: 'Join Room' }).click();
      await expect(peerB.page).toHaveURL(`${clientUrl}/${activeRoomId}`);
      await expect(peerA.page.getByText('Encrypted peer session ready')).toBeVisible();
      await expect(peerB.page.getByText('Encrypted peer session ready')).toBeVisible();

      const initialFingerprint = (await peerA.page.locator('.safety-pill').innerText()).trim();

      await peerB.page.reload();
      await expect(peerA.page.getByText('Encrypted peer session ready')).toBeVisible();
      await expect(peerB.page.getByText('Encrypted peer session ready')).toBeVisible();
      await expect(peerB.page).toHaveURL(`${clientUrl}/${activeRoomId}`);

      const renewedFingerprintA = (await peerA.page.locator('.safety-pill').innerText()).trim();
      const renewedFingerprintB = (await peerB.page.locator('.safety-pill').innerText()).trim();
      expect(renewedFingerprintA).toBe(renewedFingerprintB);
      expect(renewedFingerprintA).not.toBe(initialFingerprint);

      const postReloadFile = await dropVirtualFile(peerA.page, {
        name: 'after-reload.bin',
        sizeBytes: 64 * 1024 + 19,
        seed: 777,
      });
      await expect(
        peerB.page.getByRole('button', { name: 'Download after-reload.bin' }),
      ).toBeEnabled();
      await peerB.page.getByRole('button', { name: 'Download after-reload.bin' }).click();
      await expect(
        peerB.page.locator('li.transfer-row', { hasText: 'after-reload.bin' }).locator('.transfer-state-label'),
      ).toHaveText('Completed');
      const saved = await peerB.getSavedFiles();
      expect(saved).toHaveLength(1);
      expect(Buffer.compare(saved[0].bytes, postReloadFile.bytes)).toBe(0);

      await peerB.page.getByRole('button', { name: 'Leave Room' }).click();
      await expect(peerB.page).toHaveURL(`${clientUrl}/`);
      await peerA.page.getByRole('button', { name: 'Leave Room' }).click();
      await expect(peerA.page).toHaveURL(`${clientUrl}/`);

      expect(peerA.pageErrors).toEqual([]);
      expect(peerB.pageErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  });
});
