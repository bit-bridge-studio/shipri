import { describe, expect, it } from 'vitest';
import { encodeBase64Url } from '../src/crypto/base64url.js';
import { createHybridPqSession, HYBRID_SCHEME } from '../src/crypto/hybrid-pq-handshake.js';
import {
  SAFETY_FINGERPRINT_DOMAIN,
  SAFETY_FINGERPRINT_SYMBOLS,
  computeSafetyFingerprint,
} from '../src/crypto/safety-fingerprint.js';

async function runHandshake(roomId = 'K7M9P') {
  const creatorSession = createHybridPqSession();
  const joinerSession = createHybridPqSession();
  const creatorBundle = await creatorSession.start(true);
  await joinerSession.start(false);
  const joinerResult = await joinerSession.complete(roomId, creatorBundle);
  const creatorResult = await creatorSession.complete(
    roomId,
    joinerResult.bundle,
    joinerResult.proof,
  );
  return {
    creatorSession,
    joinerSession,
    creatorBundle,
    joinerBundle: joinerResult.bundle,
    creatorKey: new Uint8Array(creatorResult.masterKeyBytes),
    joinerKey: new Uint8Array(joinerResult.masterKeyBytes),
  };
}

describe('visual E2EE safety fingerprint (#149)', () => {
  it('defines exactly 64 unique non-empty recognition symbols', () => {
    expect(Array.isArray(SAFETY_FINGERPRINT_SYMBOLS)).toBe(true);
    expect(SAFETY_FINGERPRINT_SYMBOLS).toHaveLength(64);
    expect(Object.isFrozen(SAFETY_FINGERPRINT_SYMBOLS)).toBe(true);
    const unique = new Set(
      SAFETY_FINGERPRINT_SYMBOLS.filter(
        (item) => typeof item === 'string' && item.trim().length > 0,
      ),
    );
    expect(unique.size).toBe(64);
    expect(SAFETY_FINGERPRINT_DOMAIN).toBe('shipri-sas-fingerprint-v1');
  });

  it('derives identical frozen fingerprint on creator and joiner without leaking key material', async () => {
    const handshake = await runHandshake('K7M9P');
    try {
      const creatorFp = await computeSafetyFingerprint({
        roomId: 'K7M9P',
        creatorBundle: handshake.creatorBundle,
        joinerBundle: handshake.joinerBundle,
        masterKeyBytes: handshake.creatorKey,
      });
      const joinerFp = await computeSafetyFingerprint({
        roomId: 'K7M9P',
        creatorBundle: handshake.creatorBundle,
        joinerBundle: handshake.joinerBundle,
        masterKeyBytes: handshake.joinerKey,
      });

      expect(creatorFp).toEqual(joinerFp);
      expect(Object.isFrozen(creatorFp)).toBe(true);
      expect(Object.isFrozen(creatorFp.symbols)).toBe(true);
      expect(creatorFp.scheme).toBe(HYBRID_SCHEME);
      expect(creatorFp.symbols).toHaveLength(4);
      for (const symbol of creatorFp.symbols) {
        expect(SAFETY_FINGERPRINT_SYMBOLS).toContain(symbol);
      }
      expect(creatorFp.hexCode).toMatch(/^[0-9A-F]{4}$/);
      expect(creatorFp.display).toBe(
        `${creatorFp.symbols.join(' ')} \u00b7 ${creatorFp.hexCode}`,
      );

      const serialized = JSON.stringify(creatorFp);
      expect(serialized).not.toContain(handshake.creatorBundle.mlKemPublicKey);
      expect(serialized).not.toContain(handshake.joinerBundle.mlKemCipherText);
      expect(serialized).not.toContain(handshake.creatorBundle.ecdhPublicKeyJwk.x);
      expect(serialized).not.toContain(handshake.joinerBundle.ecdhPublicKeyJwk.x);
      expect(serialized).not.toContain(encodeBase64Url(handshake.creatorKey));
    } finally {
      handshake.creatorSession.dispose();
      handshake.joinerSession.dispose();
      handshake.creatorKey.fill(0);
      handshake.joinerKey.fill(0);
    }
  });

  it('changes fingerprint under simulated MITM substitution of keys, ciphertext, roomId, or masterKeyBytes', async () => {
    const primary = await runHandshake('K7M9P');
    const attacker = await runHandshake('K7M9P');
    try {
      const baseline = await computeSafetyFingerprint({
        roomId: 'K7M9P',
        creatorBundle: primary.creatorBundle,
        joinerBundle: primary.joinerBundle,
        masterKeyBytes: primary.creatorKey,
      });

      const swappedCreatorEcdh = await computeSafetyFingerprint({
        roomId: 'K7M9P',
        creatorBundle: {
          ...primary.creatorBundle,
          ecdhPublicKeyJwk: attacker.creatorBundle.ecdhPublicKeyJwk,
        },
        joinerBundle: primary.joinerBundle,
        masterKeyBytes: primary.creatorKey,
      });
      const swappedJoinerEcdh = await computeSafetyFingerprint({
        roomId: 'K7M9P',
        creatorBundle: primary.creatorBundle,
        joinerBundle: {
          ...primary.joinerBundle,
          ecdhPublicKeyJwk: attacker.joinerBundle.ecdhPublicKeyJwk,
        },
        masterKeyBytes: primary.creatorKey,
      });
      const swappedKemPub = await computeSafetyFingerprint({
        roomId: 'K7M9P',
        creatorBundle: {
          ...primary.creatorBundle,
          mlKemPublicKey: attacker.creatorBundle.mlKemPublicKey,
        },
        joinerBundle: primary.joinerBundle,
        masterKeyBytes: primary.creatorKey,
      });
      const swappedKemCipher = await computeSafetyFingerprint({
        roomId: 'K7M9P',
        creatorBundle: primary.creatorBundle,
        joinerBundle: {
          ...primary.joinerBundle,
          mlKemCipherText: attacker.joinerBundle.mlKemCipherText,
        },
        masterKeyBytes: primary.creatorKey,
      });
      const differentRoom = await computeSafetyFingerprint({
        roomId: 'K7M9Q',
        creatorBundle: primary.creatorBundle,
        joinerBundle: primary.joinerBundle,
        masterKeyBytes: primary.creatorKey,
      });
      const alteredMasterKey = new Uint8Array(primary.creatorKey);
      alteredMasterKey[0] ^= 0xff;
      const differentMasterKey = await computeSafetyFingerprint({
        roomId: 'K7M9P',
        creatorBundle: primary.creatorBundle,
        joinerBundle: primary.joinerBundle,
        masterKeyBytes: alteredMasterKey,
      });

      for (const variant of [
        swappedCreatorEcdh,
        swappedJoinerEcdh,
        swappedKemPub,
        swappedKemCipher,
        differentRoom,
        differentMasterKey,
      ]) {
        expect(variant.display).not.toBe(baseline.display);
      }
    } finally {
      primary.creatorSession.dispose();
      primary.joinerSession.dispose();
      attacker.creatorSession.dispose();
      attacker.joinerSession.dispose();
      primary.creatorKey.fill(0);
      primary.joinerKey.fill(0);
      attacker.creatorKey.fill(0);
      attacker.joinerKey.fill(0);
    }
  });

  it('fails closed on invalid roomId, masterKeyBytes, malformed bundles, or private JWK fields', async () => {
    const handshake = await runHandshake('K7M9P');
    try {
      await expect(
        computeSafetyFingerprint({
          roomId: 'invalid',
          creatorBundle: handshake.creatorBundle,
          joinerBundle: handshake.joinerBundle,
          masterKeyBytes: handshake.creatorKey,
        }),
      ).rejects.toThrow();

      await expect(
        computeSafetyFingerprint({
          roomId: 'K7M9P',
          creatorBundle: handshake.creatorBundle,
          joinerBundle: handshake.joinerBundle,
          masterKeyBytes: new Uint8Array(16),
        }),
      ).rejects.toThrow();

      await expect(
        computeSafetyFingerprint({
          roomId: 'K7M9P',
          creatorBundle: { ...handshake.creatorBundle, mlKemPublicKey: 'AA' },
          joinerBundle: handshake.joinerBundle,
          masterKeyBytes: handshake.creatorKey,
        }),
      ).rejects.toThrow();

      await expect(
        computeSafetyFingerprint({
          roomId: 'K7M9P',
          creatorBundle: handshake.creatorBundle,
          joinerBundle: {
            ...handshake.joinerBundle,
            ecdhPublicKeyJwk: {
              ...handshake.joinerBundle.ecdhPublicKeyJwk,
              d: 'private-secret',
            },
          },
          masterKeyBytes: handshake.creatorKey,
        }),
      ).rejects.toThrow();
    } finally {
      handshake.creatorSession.dispose();
      handshake.joinerSession.dispose();
      handshake.creatorKey.fill(0);
      handshake.joinerKey.fill(0);
    }
  });
});
