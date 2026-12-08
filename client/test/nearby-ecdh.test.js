import { describe, expect, it } from 'vitest';
import { FIXED_CHUNK_SIZE_BYTES, generateFileId } from '../src/crypto/board-metadata.js';
import { generateTransferId } from '../src/crypto/control-codec.js';
import {
  createFragmentKeyLifecycle,
  generateMemberId,
} from '../src/crypto/fragment-key.js';
import {
  NEARBY_ECDH_CURVE,
  NEARBY_ECDH_HKDF_INFO,
  NEARBY_MASTER_KEY_BYTES,
  createNearbyEcdhSession,
  deriveNearbyMasterKey,
  generateNearbyEcdhKeyPair,
  importNearbyPublicKey,
  sanitizeNearbyPublicKeyJwk,
  validateNearbyPublicKeyJwk,
} from '../src/crypto/nearby-ecdh.js';
import { encodeBase64Url } from '../src/crypto/base64url.js';
import { createChunkCryptoProcessor } from '../src/workers/chunk-worker-client.js';

function createDeterministicBytes(length, seed = 23) {
  const bytes = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) {
    bytes[index] = (index * 29 + seed) & 0xff;
  }
  return bytes;
}

describe('Nearby ephemeral ECDH P-256 + HKDF-SHA256 key agreement (#137)', () => {
  it('generates non-extractable ephemeral ECDH P-256 keypairs and sanitized public JWKs', async () => {
    const keyPair = await generateNearbyEcdhKeyPair();

    expect(keyPair.privateKey.type).toBe('private');
    expect(keyPair.privateKey.extractable).toBe(false);
    expect(keyPair.privateKey.algorithm).toMatchObject({
      name: 'ECDH',
      namedCurve: NEARBY_ECDH_CURVE,
    });
    expect(Object.keys(keyPair.publicKeyJwk).sort()).toEqual([
      'crv',
      'kty',
      'x',
      'y',
    ]);
    expect(keyPair.publicKeyJwk.kty).toBe('EC');
    expect(keyPair.publicKeyJwk.crv).toBe('P-256');

    await expect(
      generateNearbyEcdhKeyPair({ subtle: null }),
    ).rejects.toThrow(/Web Crypto SubtleCrypto is unavailable/i);
  });

  it('validates peer public JWKs strictly and rejects private keys, wrong curves, extra fields, and off-curve points', async () => {
    const { publicKeyJwk } = await generateNearbyEcdhKeyPair();

    expect(
      sanitizeNearbyPublicKeyJwk({
        ...publicKeyJwk,
        ext: true,
        key_ops: [],
      }),
    ).toEqual(publicKeyJwk);

    // Rejects private `d` field
    expect(
      sanitizeNearbyPublicKeyJwk({
        ...publicKeyJwk,
        d: encodeBase64Url(new Uint8Array(32).fill(7)),
      }),
    ).toBeNull();

    // Rejects invalid key type, curve, length, extra fields, and primitives
    expect(sanitizeNearbyPublicKeyJwk({ ...publicKeyJwk, kty: 'OKP' })).toBeNull();
    expect(sanitizeNearbyPublicKeyJwk({ ...publicKeyJwk, crv: 'P-384' })).toBeNull();
    expect(sanitizeNearbyPublicKeyJwk({ ...publicKeyJwk, x: 'bad' })).toBeNull();
    expect(
      sanitizeNearbyPublicKeyJwk({ ...publicKeyJwk, unexpected: true }),
    ).toBeNull();
    expect(sanitizeNearbyPublicKeyJwk(null)).toBeNull();
    expect(() =>
      validateNearbyPublicKeyJwk({ ...publicKeyJwk, crv: 'P-384' }),
    ).toThrow(TypeError);

    // Fails closed on off-curve / invalid point coordinates even if base64url is 32 bytes
    const offCurveJwk = {
      kty: 'EC',
      crv: 'P-256',
      x: encodeBase64Url(new Uint8Array(32).fill(0xff)),
      y: encodeBase64Url(new Uint8Array(32).fill(0xfe)),
    };
    await expect(importNearbyPublicKey(offCurveJwk)).rejects.toThrow();
  });

  it('derives identical 32-byte master keys matching reference HKDF-SHA256 and varies across roomIds', async () => {
    const creatorPair = await generateNearbyEcdhKeyPair();
    const joinerPair = await generateNearbyEcdhKeyPair();
    const roomIdA = 'ship-a1b2';
    const roomIdB = 'ship-c3d4';

    const creatorDerived = await deriveNearbyMasterKey({
      privateKey: creatorPair.privateKey,
      peerPublicKeyJwk: joinerPair.publicKeyJwk,
      roomId: roomIdA,
    });
    const joinerDerived = await deriveNearbyMasterKey({
      privateKey: joinerPair.privateKey,
      peerPublicKeyJwk: creatorPair.publicKeyJwk,
      roomId: roomIdA,
    });
    const otherRoomDerived = await deriveNearbyMasterKey({
      privateKey: creatorPair.privateKey,
      peerPublicKeyJwk: joinerPair.publicKeyJwk,
      roomId: roomIdB,
    });

    expect(creatorDerived.masterKeyBytes).toBeInstanceOf(Uint8Array);
    expect(creatorDerived.masterKeyBytes.byteLength).toBe(NEARBY_MASTER_KEY_BYTES);
    expect(creatorDerived.masterKeyBytes).toEqual(joinerDerived.masterKeyBytes);
    expect(creatorDerived.masterKeyBase64Url).toBe(joinerDerived.masterKeyBase64Url);
    expect(otherRoomDerived.masterKeyBytes).not.toEqual(
      creatorDerived.masterKeyBytes,
    );

    // Compare byte-for-byte against an independent reference HKDF calculation
    const subtle = globalThis.crypto.subtle;
    const importedJoinerPub = await subtle.importKey(
      'jwk',
      joinerPair.publicKeyJwk,
      { name: 'ECDH', namedCurve: 'P-256' },
      true,
      [],
    );
    const rawBits = await subtle.deriveBits(
      { name: 'ECDH', public: importedJoinerPub },
      creatorPair.privateKey,
      256,
    );
    const hkdfKey = await subtle.importKey('raw', rawBits, 'HKDF', false, [
      'deriveBits',
    ]);
    const encoder = new TextEncoder();
    const referenceBits = await subtle.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: encoder.encode(roomIdA),
        info: encoder.encode(NEARBY_ECDH_HKDF_INFO),
      },
      hkdfKey,
      256,
    );
    expect(creatorDerived.masterKeyBytes).toEqual(new Uint8Array(referenceBits));

    // Rejects malformed roomId or non-private keys
    await expect(
      deriveNearbyMasterKey({
        privateKey: creatorPair.privateKey,
        peerPublicKeyJwk: joinerPair.publicKeyJwk,
        roomId: 'invalid-room',
      }),
    ).rejects.toThrow(TypeError);

    await expect(
      deriveNearbyMasterKey({
        privateKey: creatorPair.publicKey,
        peerPublicKeyJwk: joinerPair.publicKeyJwk,
        roomId: roomIdA,
      }),
    ).rejects.toThrow(TypeError);
  });

  it('manages single-use session lifecycle and zeroes ephemeral key material on clear or dispose', async () => {
    const creatorSession = createNearbyEcdhSession();
    const joinerSession = createNearbyEcdhSession();

    const { publicKeyJwk: creatorPub } = await creatorSession.start();
    const { publicKeyJwk: joinerPub } = await joinerSession.start();

    expect(creatorSession.hasActiveKeyPair()).toBe(true);
    expect(creatorSession.getPublicKeyJwk()).toEqual(creatorPub);

    const roomId = 'ship-90ef';
    const creatorKey = await creatorSession.complete({
      roomId,
      peerPublicKeyJwk: joinerPub,
    });
    const joinerKey = await joinerSession.complete({
      roomId,
      peerPublicKeyJwk: creatorPub,
    });

    expect(creatorKey.masterKeyBytes).toEqual(joinerKey.masterKeyBytes);
    expect(creatorSession.hasActiveKeyPair()).toBe(false);
    expect(creatorSession.getPublicKeyJwk()).toBeNull();

    // Ephemeral keypair is discarded once complete() resolves
    await expect(
      creatorSession.complete({
        roomId,
        peerPublicKeyJwk: joinerPub,
      }),
    ).rejects.toThrow(/No active Nearby ECDH keypair/i);

    // clear() zeroes retained masterKeyBytes buffers
    creatorSession.clear();
    expect(creatorKey.masterKeyBytes.every((byte) => byte === 0)).toBe(true);

    // dispose() zeroes buffers and blocks further operations
    joinerSession.dispose();
    expect(joinerKey.masterKeyBytes.every((byte) => byte === 0)).toBe(true);
    await expect(joinerSession.start()).rejects.toThrow(/disposed/i);
  });

  it('interoperates end-to-end with chunk encryption worker and fragment key lifecycle', async () => {
    const creatorSession = createNearbyEcdhSession();
    const joinerSession = createNearbyEcdhSession();
    const roomId = 'ship-4f2c';

    const { publicKeyJwk: creatorPub } = await creatorSession.start();
    const { publicKeyJwk: joinerPub } = await joinerSession.start();

    const creatorMaterial = await creatorSession.complete({
      roomId,
      peerPublicKeyJwk: joinerPub,
    });
    const joinerMaterial = await joinerSession.complete({
      roomId,
      peerPublicKeyJwk: creatorPub,
    });

    // Integrates into existing fragment/session key lifecycle
    const storageMap = new Map();
    const mockStorage = {
      getItem: (key) => (storageMap.has(key) ? storageMap.get(key) : null),
      setItem: (key, value) => storageMap.set(key, String(value)),
      removeItem: (key) => storageMap.delete(key),
    };
    const lifecycle = createFragmentKeyLifecycle({ storage: mockStorage });
    const bound = lifecycle.createForRoom(roomId, {
      masterKeyBytes: creatorMaterial.masterKeyBytes,
    });
    expect(bound.ok).toBe(true);
    expect(bound.masterKeyBytes).toEqual(joinerMaterial.masterKeyBytes);

    // Encrypt via owner worker with creator's derived key and decrypt via peer worker with joiner's derived key
    const ownerProcessor = createChunkCryptoProcessor();
    const downloaderProcessor = createChunkCryptoProcessor();
    const wrongKeyProcessor = createChunkCryptoProcessor();
    try {
      const ownerId = generateMemberId();
      const downloaderId = generateMemberId();
      const direction =
        ownerId < downloaderId
          ? `${ownerId}->${downloaderId}`
          : `${downloaderId}->${ownerId}`;
      const transferId = generateTransferId();
      const fileId = generateFileId();
      const plaintext = createDeterministicBytes(FIXED_CHUNK_SIZE_BYTES, 91);

      const encrypted = await ownerProcessor.encryptChunk({
        masterKeyBytes: creatorMaterial.masterKeyBytes,
        roomId,
        transferId,
        fileId,
        direction,
        epoch: 1,
        chunkIndex: 0,
        plaintextBuffer: plaintext.buffer.slice(0),
        isFinalChunk: true,
      });
      expect(encrypted.ok).toBe(true);

      const frameCopyForWrongKey = encrypted.frameBuffer.slice(0);
      const decrypted = await downloaderProcessor.decryptChunk({
        masterKeyBytes: joinerMaterial.masterKeyBytes,
        roomId,
        expectedTransferId: transferId,
        expectedFileId: fileId,
        expectedDirection: direction,
        expectedEpoch: 1,
        expectedChunkIndex: 0,
        frameBuffer: encrypted.frameBuffer,
      });
      expect(decrypted.ok).toBe(true);
      expect(new Uint8Array(decrypted.plaintextBuffer)).toEqual(plaintext);

      // Fail-closed rejection when a separate worker tries decrypting with a different key
      const wrongKeyAttempt = await wrongKeyProcessor.decryptChunk({
        masterKeyBytes: new Uint8Array(32).fill(0xaa),
        roomId,
        expectedTransferId: transferId,
        expectedFileId: fileId,
        expectedDirection: direction,
        expectedEpoch: 1,
        expectedChunkIndex: 0,
        frameBuffer: frameCopyForWrongKey,
      });
      expect(wrongKeyAttempt.ok).toBe(false);
    } finally {
      await ownerProcessor.dispose();
      await downloaderProcessor.dispose();
      await wrongKeyProcessor.dispose();
      lifecycle.reset();
      creatorSession.dispose();
      joinerSession.dispose();
    }
  });
});
