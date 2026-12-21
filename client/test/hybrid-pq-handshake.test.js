import { generateFileId } from '../src/crypto/board-metadata.js';
import { generateTransferId } from '../src/crypto/control-codec.js';
import { generateMemberId } from '../src/crypto/fragment-key.js';
import { createChunkCryptoProcessor } from '../src/workers/chunk-worker-client.js';
import { encodeBase64Url } from '../src/crypto/base64url.js';
import { expect, it, vi } from 'vitest';
import {
  computeHybridTranscriptHash,
  createHybridPqSession,
  sanitizeHybridCreatorBundle,
  sanitizeHybridJoinerBundle,
} from '../src/crypto/hybrid-pq-handshake.js';

async function setup(roomId = 'K7M9P') {
  const a = createHybridPqSession();
  const b = createHybridPqSession();
  const creator = await a.start(true);
  await b.start(false);
  const reply = await b.complete(roomId, creator);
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

it('rejects both one-byte boundaries of each ML-KEM field', async () => {
  const { creator, reply, a, b } = await setup();
  for (const delta of [-1, 1]) {
    const mlKemPublicKey = encodeBase64Url(new Uint8Array(1184 + delta));
    const mlKemCipherText = encodeBase64Url(new Uint8Array(1088 + delta));
    expect(sanitizeHybridCreatorBundle({ ...creator, mlKemPublicKey })).toBeNull();
    expect(sanitizeHybridJoinerBundle({ ...reply.bundle, mlKemCipherText })).toBeNull();
  }
  a.dispose();
  b.dispose();
});

it('binds identical hybrid key material to different room salts', async () => {
  const subtle = globalThis.crypto.subtle;
  const pair = () => subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const creatorPair = await pair();
  const joinerPair = await pair();
  const generate = vi.spyOn(subtle, 'generateKey');
  const random = vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation(bytes => bytes.fill(7));
  try {
    const results = [];
    for (const roomId of ['K7M9P', 'K7M9Q']) {
      generate.mockResolvedValueOnce(creatorPair).mockResolvedValueOnce(joinerPair);
      const { a, b, creator, reply } = await setup(roomId);
      const result = await a.complete(roomId, reply.bundle, reply.proof);
      expect(result.masterKeyBytes).toEqual(reply.masterKeyBytes);
      results.push({ creator, joiner: reply.bundle, key: result.masterKeyBytes.slice() });
      a.dispose();
      b.dispose();
    }
    expect(results[0].creator).toEqual(results[1].creator);
    expect(results[0].joiner).toEqual(results[1].joiner);
    expect(results[0].key).not.toEqual(results[1].key);
  } finally {
    generate.mockRestore();
    random.mockRestore();
  }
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

it('binds full transcript into SHA-256 digest and HKDF outputs even when shared secrets are unchanged (#173)', async () => {
  const { a, b, creator, reply } = await setup('K7M9P');
  const { a: a2, b: b2, creator: otherCreator, reply: otherReply } = await setup('K7M9P');
  try {
    const base = await computeHybridTranscriptHash({
      roomId: 'K7M9P',
      creatorBundle: creator,
      joinerBundle: reply.bundle,
    });
    expect(base).toBeInstanceOf(Uint8Array);
    expect(base.byteLength).toBe(32);

    const mutatedRoom = await computeHybridTranscriptHash({
      roomId: 'K7M9Q',
      creatorBundle: creator,
      joinerBundle: reply.bundle,
    });
    const mutatedCreatorEcdh = await computeHybridTranscriptHash({
      roomId: 'K7M9P',
      creatorBundle: { ...creator, ecdhPublicKeyJwk: otherCreator.ecdhPublicKeyJwk },
      joinerBundle: reply.bundle,
    });
    const mutatedJoinerEcdh = await computeHybridTranscriptHash({
      roomId: 'K7M9P',
      creatorBundle: creator,
      joinerBundle: { ...reply.bundle, ecdhPublicKeyJwk: otherReply.bundle.ecdhPublicKeyJwk },
    });
    const mutatedKemPk = await computeHybridTranscriptHash({
      roomId: 'K7M9P',
      creatorBundle: { ...creator, mlKemPublicKey: otherCreator.mlKemPublicKey },
      joinerBundle: reply.bundle,
    });
    const mutatedKemCt = await computeHybridTranscriptHash({
      roomId: 'K7M9P',
      creatorBundle: creator,
      joinerBundle: { ...reply.bundle, mlKemCipherText: otherReply.bundle.mlKemCipherText },
    });

    for (const digest of [
      mutatedRoom,
      mutatedCreatorEcdh,
      mutatedJoinerEcdh,
      mutatedKemPk,
      mutatedKemCt,
    ]) {
      expect(digest).not.toEqual(base);
    }

    // Hold ECDH shared secret and ML-KEM randomness constant to prove HKDF binds public keys directly
    const subtle = globalThis.crypto.subtle;
    const origDeriveBits = subtle.deriveBits.bind(subtle);
    const deriveSpy = vi.spyOn(subtle, 'deriveBits').mockImplementation((alg, key, len) => {
      if (alg?.name === 'ECDH') {
        return Promise.resolve(new Uint8Array(32).fill(0x42).buffer);
      }
      return origDeriveBits(alg, key, len);
    });
    const encapRandom = vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation(bytes => bytes.fill(3));
    try {
      const s1a = createHybridPqSession();
      const s1b = createHybridPqSession();
      const c1 = await s1a.start(true);
      await s1b.start(false);
      const r1 = await s1b.complete('K7M9P', c1);

      const s2a = createHybridPqSession();
      const s2b = createHybridPqSession();
      const c2 = await s2a.start(true);
      await s2b.start(false);
      const r2 = await s2b.complete('K7M9P', c2);

      // Identical ML-KEM keys/ciphertext and ECDH secret, yet different public ECDH keys
      // MUST produce different confirmation proofs and master keys via transcript-bound HKDF.
      expect(c1.mlKemPublicKey).toBe(c2.mlKemPublicKey);
      expect(r1.bundle.mlKemCipherText).toBe(r2.bundle.mlKemCipherText);
      expect(c1.ecdhPublicKeyJwk).not.toEqual(c2.ecdhPublicKeyJwk);
      expect(r1.proof).not.toBe(r2.proof);
      expect(r1.masterKeyBytes).not.toEqual(r2.masterKeyBytes);

      await expect(s1a.complete('K7M9P', r2.bundle, r2.proof)).rejects.toThrow(
        'Hybrid key confirmation failed',
      );
      s1a.dispose();
      s1b.dispose();
      s2a.dispose();
      s2b.dispose();
    } finally {
      deriveSpy.mockRestore();
      encapRandom.mockRestore();
    }
  } finally {
    a.dispose();
    b.dispose();
    a2.dispose();
    b2.dispose();
  }
});
