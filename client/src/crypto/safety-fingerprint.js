import {
  HYBRID_SCHEME,
  sanitizeHybridCreatorBundle,
  sanitizeHybridJoinerBundle,
} from './hybrid-pq-handshake.js';

export const SAFETY_FINGERPRINT_DOMAIN = 'shipri-sas-fingerprint-v1';

const CANONICAL_ROOM_ID_PATTERN = /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{5}$/;
const encoder = new TextEncoder();

// 64 distinct recognizable symbols (6 bits per symbol, 24 bits across 4 symbols).
export const SAFETY_FINGERPRINT_SYMBOLS = Object.freeze([
  '🦊', '🌊', '⚡', '🔑', '🌙', '🔥', '🌲', '🐙',
  '🦁', '🌻', '🍄', '🚀', '⚓', '💎', '🔔', '🧭',
  '🦉', '🐳', '🍀', '❄️', '🌋', '🦋', '🐢', '🐝',
  '🍎', '🍋', '🍉', '🍇', '🌵', '🌈', '⭐', '☀️',
  '🎸', '🎺', '🎨', '🧩', '🎲', '🎯', '🏆', '🛡️',
  '🔭', '🔬', '⚙️', '🧲', '💡', '📷', '📚', '✉️',
  '🚲', '⛵', '🚂', '✈️', '🏔️', '🏝️', '🏰', '🌉',
  '🐼', '🐸', '🐧', '🐬', '🦄', '🦀', '🐚', '🪶',
]);

/**
 * Computes a deterministic 40-bit visual E2EE safety fingerprint (4 symbols +
 * 4 uppercase hex chars) from the hybrid PQ handshake transcript and derived
 * master key so two peers can verify session integrity without interception.
 */
export async function computeSafetyFingerprint({
  roomId,
  creatorBundle,
  joinerBundle,
  masterKeyBytes,
  subtle = globalThis.crypto?.subtle,
} = {}) {
  if (!subtle || typeof subtle.digest !== 'function') {
    throw new TypeError('Web Crypto subtle.digest is required for safety fingerprint.');
  }
  if (typeof roomId !== 'string' || !CANONICAL_ROOM_ID_PATTERN.test(roomId)) {
    throw new TypeError('Expected a canonical five-character roomId.');
  }
  if (!(masterKeyBytes instanceof Uint8Array) || masterKeyBytes.byteLength !== 32) {
    throw new TypeError('Expected a 32-byte Uint8Array masterKeyBytes.');
  }

  const creator = sanitizeHybridCreatorBundle(creatorBundle);
  if (!creator) {
    throw new TypeError('Expected a valid hybrid creator key bundle.');
  }
  const joiner = sanitizeHybridJoinerBundle(joinerBundle);
  if (!joiner) {
    throw new TypeError('Expected a valid hybrid joiner key bundle.');
  }

  const sortedCoords = [
    `${creator.ecdhPublicKeyJwk.x}.${creator.ecdhPublicKeyJwk.y}`,
    `${joiner.ecdhPublicKeyJwk.x}.${joiner.ecdhPublicKeyJwk.y}`,
  ].sort();

  const headerBytes = encoder.encode(
    `${SAFETY_FINGERPRINT_DOMAIN}\n${HYBRID_SCHEME}\n${roomId}\n${sortedCoords[0]}\n${sortedCoords[1]}\n${creator.mlKemPublicKey}\n${joiner.mlKemCipherText}\n`,
  );

  const input = new Uint8Array(headerBytes.byteLength + masterKeyBytes.byteLength);
  input.set(headerBytes, 0);
  input.set(masterKeyBytes, headerBytes.byteLength);

  let digestBytes = null;
  try {
    digestBytes = new Uint8Array(await subtle.digest('SHA-256', input));
    const bits24 = (digestBytes[0] << 16) | (digestBytes[1] << 8) | digestBytes[2];
    const symbols = Object.freeze([
      SAFETY_FINGERPRINT_SYMBOLS[(bits24 >>> 18) & 0x3f],
      SAFETY_FINGERPRINT_SYMBOLS[(bits24 >>> 12) & 0x3f],
      SAFETY_FINGERPRINT_SYMBOLS[(bits24 >>> 6) & 0x3f],
      SAFETY_FINGERPRINT_SYMBOLS[bits24 & 0x3f],
    ]);
    const hexCode = (
      digestBytes[3].toString(16).padStart(2, '0') +
      digestBytes[4].toString(16).padStart(2, '0')
    ).toUpperCase();
    return Object.freeze({
      symbols,
      hexCode,
      display: `${symbols.join(' ')} \u00b7 ${hexCode}`,
      scheme: HYBRID_SCHEME,
    });
  } finally {
    input.fill(0);
    digestBytes?.fill(0);
  }
}
