import { decodeBase64Url, encodeBase64Url } from './base64url.js';

export const NEARBY_ECDH_CURVE = 'P-256';
export const NEARBY_ECDH_HKDF_INFO = 'shipri-nearby-ecdh-v1';
export const NEARBY_MASTER_KEY_BYTES = 32;

const CANONICAL_ROOM_ID_PATTERN = /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{5}$/;
const ALLOWED_JWK_KEYS = new Set(['kty', 'crv', 'x', 'y', 'ext', 'key_ops']);

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }

  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function assertSubtleCrypto(subtle) {
  if (
    !subtle ||
    typeof subtle.generateKey !== 'function' ||
    typeof subtle.exportKey !== 'function' ||
    typeof subtle.importKey !== 'function' ||
    typeof subtle.deriveBits !== 'function'
  ) {
    throw new Error(
      'Web Crypto SubtleCrypto is unavailable in this browser context.',
    );
  }
}

function isValidCoordinate(value) {
  if (typeof value !== 'string' || value.length !== 43) {
    return false;
  }

  try {
    return decodeBase64Url(value).byteLength === 32;
  } catch {
    return false;
  }
}

/**
 * Validates an ECDH P-256 public JWK and returns a clean `{ kty, crv, x, y }` copy.
 * Rejects private key material (`d`), unsupported curves, malformed coordinates, or extra keys.
 * @param {unknown} value
 */
export function sanitizeNearbyPublicKeyJwk(value) {
  if (!isPlainObject(value)) {
    return null;
  }

  for (const key of Object.keys(value)) {
    if (!ALLOWED_JWK_KEYS.has(key)) {
      return null;
    }
  }

  if (value.kty !== 'EC' || value.crv !== NEARBY_ECDH_CURVE) {
    return null;
  }

  if (!isValidCoordinate(value.x) || !isValidCoordinate(value.y)) {
    return null;
  }

  if (value.ext !== undefined && typeof value.ext !== 'boolean') {
    return null;
  }

  if (value.key_ops !== undefined) {
    if (
      !Array.isArray(value.key_ops) ||
      value.key_ops.length > 4 ||
      value.key_ops.some((entry) => typeof entry !== 'string')
    ) {
      return null;
    }
  }

  return {
    kty: 'EC',
    crv: NEARBY_ECDH_CURVE,
    x: value.x,
    y: value.y,
  };
}

/**
 * Validates and returns a clean ECDH P-256 public JWK or throws `TypeError`.
 * @param {unknown} value
 */
export function validateNearbyPublicKeyJwk(value) {
  const sanitized = sanitizeNearbyPublicKeyJwk(value);
  if (!sanitized) {
    throw new TypeError('Invalid ECDH P-256 public JWK.');
  }
  return sanitized;
}

/**
 * Generates an ephemeral Web Crypto ECDH P-256 keypair whose private key is non-extractable
 * and exports a minimal public JWK safe to share across Nearby signaling.
 */
export async function generateNearbyEcdhKeyPair({
  subtle = globalThis.crypto?.subtle,
} = {}) {
  assertSubtleCrypto(subtle);

  const keyPair = await subtle.generateKey(
    { name: 'ECDH', namedCurve: NEARBY_ECDH_CURVE },
    false,
    ['deriveBits'],
  );

  const exportedJwk = await subtle.exportKey('jwk', keyPair.publicKey);
  const publicKeyJwk = validateNearbyPublicKeyJwk(exportedJwk);

  return {
    privateKey: keyPair.privateKey,
    publicKey: keyPair.publicKey,
    publicKeyJwk,
  };
}

/**
 * Imports and cryptographically verifies a peer ECDH P-256 public JWK via Web Crypto.
 * @param {unknown} jwk
 */
export async function importNearbyPublicKey(
  jwk,
  { subtle = globalThis.crypto?.subtle } = {},
) {
  assertSubtleCrypto(subtle);
  const cleanJwk = validateNearbyPublicKeyJwk(jwk);

  return subtle.importKey(
    'jwk',
    cleanJwk,
    { name: 'ECDH', namedCurve: NEARBY_ECDH_CURVE },
    true,
    [],
  );
}

/**
 * Derives the 32-byte E2EE master key for a Nearby join using ECDH P-256 + HKDF-SHA256
 * bound strictly to UTF-8 `roomId` as salt and `shipri-nearby-ecdh-v1` as info.
 */
export async function deriveNearbyMasterKey({
  privateKey,
  peerPublicKeyJwk,
  roomId,
  subtle = globalThis.crypto?.subtle,
} = {}) {
  assertSubtleCrypto(subtle);

  if (typeof roomId !== 'string' || !CANONICAL_ROOM_ID_PATTERN.test(roomId)) {
    throw new TypeError('Expected a canonical five-character roomId.');
  }

  if (
    !privateKey ||
    privateKey.type !== 'private' ||
    privateKey.algorithm?.name !== 'ECDH'
  ) {
    throw new TypeError('Expected a valid ECDH private CryptoKey.');
  }

  const peerPublicKey = await importNearbyPublicKey(peerPublicKeyJwk, {
    subtle,
  });

  const sharedSecretBuffer = await subtle.deriveBits(
    { name: 'ECDH', public: peerPublicKey },
    privateKey,
    256,
  );

  const sharedSecretBytes = new Uint8Array(sharedSecretBuffer);
  const encoder = new TextEncoder();

  try {
    const baseKey = await subtle.importKey(
      'raw',
      sharedSecretBytes,
      'HKDF',
      false,
      ['deriveBits'],
    );

    const derivedBits = await subtle.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: encoder.encode(roomId),
        info: encoder.encode(NEARBY_ECDH_HKDF_INFO),
      },
      baseKey,
      NEARBY_MASTER_KEY_BYTES * 8,
    );

    const masterKeyBytes = new Uint8Array(derivedBits);
    return {
      masterKeyBytes,
      masterKeyBase64Url: encodeBase64Url(masterKeyBytes),
    };
  } finally {
    sharedSecretBytes.fill(0);
  }
}

/**
 * Manages single-use ephemeral ECDH P-256 pairing state in memory and zeroes
 * retained key material on room leave, peer disconnect, or dispose.
 */
export function createNearbyEcdhSession({
  subtle = globalThis.crypto?.subtle,
} = {}) {
  let activeKeyPair = null;
  let disposed = false;
  let sessionGeneration = 0;
  const retainedBuffers = [];

  function wipeRetainedBuffers() {
    while (retainedBuffers.length > 0) {
      const buffer = retainedBuffers.pop();
      if (buffer instanceof Uint8Array) {
        buffer.fill(0);
      }
    }
  }

  function clear() {
    sessionGeneration += 1;
    activeKeyPair = null;
    wipeRetainedBuffers();
  }

  function dispose() {
    if (disposed) {
      return;
    }
    disposed = true;
    clear();
  }

  async function start() {
    if (disposed) {
      throw new Error('Nearby ECDH session has been disposed.');
    }

    clear();
    const opGeneration = sessionGeneration;
    const generated = await generateNearbyEcdhKeyPair({ subtle });
    if (disposed || opGeneration !== sessionGeneration) {
      throw new Error(
        'Nearby ECDH session was cleared before key generation completed.',
      );
    }

    activeKeyPair = generated;
    return {
      publicKeyJwk: { ...activeKeyPair.publicKeyJwk },
    };
  }

  function getPublicKeyJwk() {
    if (disposed || !activeKeyPair) {
      return null;
    }
    return { ...activeKeyPair.publicKeyJwk };
  }

  function hasActiveKeyPair() {
    return !disposed && activeKeyPair !== null;
  }

  async function complete({ roomId, peerPublicKeyJwk }) {
    if (disposed) {
      throw new Error('Nearby ECDH session has been disposed.');
    }

    if (!activeKeyPair) {
      throw new Error('No active Nearby ECDH keypair available for derivation.');
    }

    const opGeneration = sessionGeneration;
    const { privateKey } = activeKeyPair;
    activeKeyPair = null;

    const { masterKeyBytes, masterKeyBase64Url } = await deriveNearbyMasterKey({
      privateKey,
      peerPublicKeyJwk,
      roomId,
      subtle,
    });

    if (disposed || opGeneration !== sessionGeneration) {
      masterKeyBytes.fill(0);
      throw new Error(
        'Nearby ECDH session was cleared before key derivation completed.',
      );
    }

    retainedBuffers.push(masterKeyBytes);
    return {
      masterKeyBytes,
      masterKeyBase64Url,
    };
  }

  return Object.freeze({
    start,
    getPublicKeyJwk,
    hasActiveKeyPair,
    complete,
    clear,
    dispose,
  });
}
