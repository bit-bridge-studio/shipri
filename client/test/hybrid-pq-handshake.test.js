import { generateFileId } from '../src/crypto/board-metadata.js';
import { generateTransferId } from '../src/crypto/control-codec.js';
import { generateMemberId } from '../src/crypto/fragment-key.js';
import { createChunkCryptoProcessor } from '../src/workers/chunk-worker-client.js';
import { expect, it } from 'vitest';
import { createHybridPqSession, sanitizeHybridCreatorBundle, sanitizeHybridJoinerBundle } from '../src/crypto/hybrid-pq-handshake.js';

async function setup() {
  const a = createHybridPqSession();
  const b = createHybridPqSession();
  const creator = await a.start(true);
  await b.start(false);
  const reply = await b.complete('K7M9P', creator);
  return { a, b, creator, reply };
}

it('agrees on a key and wipes handed-out buffers on clear/dispose', async () => {
  const { a, b, reply } = await setup();
  const result = await a.complete('K7M9P', reply.bundle, reply.proof);
  expect(result.masterKeyBytes).toEqual(reply.masterKeyBytes);
  expect(result.masterKeyBytes.some(Boolean)).toBe(true);
  a.clear();
  b.dispose();
  expect(result.masterKeyBytes).toEqual(new Uint8Array(32));
  expect(reply.masterKeyBytes).toEqual(new Uint8Array(32));
});

it('rejects noncanonical, private, off-curve and downgraded bundles', async () => {
  const { creator, reply: { bundle } } = await setup();
  for (const patch of [{ scheme: 'ecdh' }, { mlKemPublicKey: creator.mlKemPublicKey + '=' },
    { mlKemPublicKey: 'AA' }, { ecdhPublicKeyJwk: { ...creator.ecdhPublicKeyJwk, d: 'secret' } },
    { ecdhPublicKeyJwk: { ...creator.ecdhPublicKeyJwk, x: 'A'.repeat(43) } }]) {
    expect(sanitizeHybridCreatorBundle({ ...creator, ...patch })).toBeNull();
  }
  expect(sanitizeHybridJoinerBundle({ ...bundle, mlKemCipherText: 'AA' })).toBeNull();
});

it.each(['salt', 'ciphertext'])('rejects a changed %s via key confirmation', async (change) => {
  const { a, reply: { bundle, proof } } = await setup();
  if (change === 'ciphertext') {
    const ct = bundle.mlKemCipherText;
    bundle.mlKemCipherText = (ct[0] === 'A' ? 'B' : 'A') + ct.slice(1);
  }
  await expect(a.complete(change === 'salt' ? 'K7M9Q' : 'K7M9P', bundle, proof)).rejects.toThrow();
});

it.each(['clear', 'dispose'])('invalidates pending key generation and derivation on %s', async (action) => {
  const { a, b, reply } = await setup();
  const pending = a.complete('K7M9P', reply.bundle, reply.proof);
  const start = b.start(true);
  a[action]();
  b[action]();
  await expect(pending).rejects.toThrow();
  await expect(start).rejects.toThrow();
});

it('uses hybrid keys directly in the chunk worker', async () => {
  const { a, b, reply } = await setup();
  const creator = await a.complete('K7M9P', reply.bundle, reply.proof);
  const worker = createChunkCryptoProcessor();
  const direction = [generateMemberId(), generateMemberId()].sort().join('->');
  const fileId = generateFileId();
  const transferId = generateTransferId();
  try {
    const frame = await worker.encryptChunk({
      masterKeyBytes: creator.masterKeyBytes, roomId: 'K7M9P', fileId, transferId, direction,
      epoch: 1, chunkIndex: 0, plaintextBuffer: new Uint8Array([42]).buffer, isFinalChunk: true,
    });
    expect(frame.ok).toBe(true);
    const decoded = await worker.decryptChunk({
      masterKeyBytes: reply.masterKeyBytes, roomId: 'K7M9P', expectedFileId: fileId,
      expectedTransferId: transferId, expectedDirection: direction, expectedEpoch: 1,
      expectedChunkIndex: 0, frameBuffer: frame.frameBuffer,
    });
    expect(new Uint8Array(decoded.plaintextBuffer)).toEqual(new Uint8Array([42]));
  } finally {
    a.dispose();
    b.dispose();
    await worker.dispose();
  }
});
