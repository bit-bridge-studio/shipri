import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import { encodeBase64Url, decodeBase64Url } from './base64url.js';
import { generateNearbyEcdhKeyPair, importNearbyPublicKey, sanitizeNearbyPublicKeyJwk } from './nearby-ecdh.js';
import { computeSafetyFingerprint } from './safety-fingerprint.js';

export const HYBRID_SCHEME = 'hybrid-p256-mlkem768';
const encoder = new TextEncoder();
const info = 'shipri-hybrid-p256-mlkem768-v2';

function coordinate(value) {
  return BigInt('0x' + Array.from(decodeBase64Url(value), byte => byte.toString(16).padStart(2, '0')).join(''));
}

function sanitize(bundle, field, size) {
  if (bundle?.scheme !== HYBRID_SCHEME || Object.keys(bundle).length !== 3 ||
      typeof bundle[field] !== 'string' || bundle[field].length !== Math.ceil(size * 4 / 3)) return null;
  const jwk = sanitizeNearbyPublicKeyJwk(bundle.ecdhPublicKeyJwk);
  if (!jwk) return null;
  try {
    if (decodeBase64Url(bundle[field]).length !== size) return null;
    // Validate the public point synchronously before accepting a wire bundle.
    const p = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
    const b = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;
    const x = coordinate(jwk.x);
    const y = coordinate(jwk.y);
    if (x >= p || y >= p || (y * y - x ** 3n + 3n * x - b) % p !== 0n) return null;
    return { scheme: HYBRID_SCHEME, ecdhPublicKeyJwk: jwk, [field]: bundle[field] };
  } catch {
    return null;
  }
}

export const sanitizeHybridCreatorBundle = value => sanitize(value, 'mlKemPublicKey', 1184);
export const sanitizeHybridJoinerBundle = value => sanitize(value, 'mlKemCipherText', 1088);

export async function computeHybridTranscriptHash({
  roomId,
  creatorBundle,
  joinerBundle,
  subtle = globalThis.crypto?.subtle,
} = {}) {
  const creator = sanitizeHybridCreatorBundle(creatorBundle);
  const joiner = sanitizeHybridJoinerBundle(joinerBundle);
  if (
    !subtle ||
    typeof subtle.digest !== 'function' ||
    !creator ||
    !joiner ||
    typeof roomId !== 'string' ||
    !/^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{5}$/.test(roomId)
  ) {
    throw new Error('Invalid hybrid handshake transcript');
  }
  const transcriptBytes = encoder.encode(
    `${HYBRID_SCHEME}\n${roomId}\n${creator.ecdhPublicKeyJwk.x}.${creator.ecdhPublicKeyJwk.y}\n${joiner.ecdhPublicKeyJwk.x}.${joiner.ecdhPublicKeyJwk.y}\n${creator.mlKemPublicKey}\n${joiner.mlKemCipherText}\n`,
  );
  const digest = await subtle.digest('SHA-256', transcriptBytes);
  return new Uint8Array(digest);
}

export function createHybridPqSession() {
  let sessionGeneration = 0;
  let disposed = false;
  let active;
  let retained = new Set();

  function clear() {
    sessionGeneration++;
    active = null;
    for (const bytes of retained) bytes.fill(0);
    retained = new Set();
  }

  function check(generation) {
    if (disposed || generation !== sessionGeneration) throw new Error('Expired hybrid handshake');
  }

  async function start(creator) {
    clear();
    const generation = sessionGeneration;
    check(generation);
    const pair = await generateNearbyEcdhKeyPair();
    check(generation);
    const kem = creator ? ml_kem768.keygen() : null;
    if (kem) retained.add(kem.secretKey);
    const bundle = { scheme: HYBRID_SCHEME, ecdhPublicKeyJwk: pair.publicKeyJwk };
    if (kem) bundle.mlKemPublicKey = encodeBase64Url(kem.publicKey);
    active = { pair, kem, bundle };
    return bundle;
  }

  async function complete(roomId, remote, proof) {
    if (!active) throw new Error('Missing hybrid handshake');
    const { pair, kem, bundle } = active;
    active = null;
    const generation = sessionGeneration;
    const secrets = retained;
    const track = bytes => {
      secrets.add(bytes);
      check(generation);
      return bytes;
    };
    let result;
    try {
      const peer = kem ? sanitizeHybridJoinerBundle(remote) : sanitizeHybridCreatorBundle(remote);
      if (!peer || !/^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{5}$/.test(roomId)) {
        throw new Error('Invalid hybrid handshake');
      }
      const subtle = globalThis.crypto.subtle;
      const publicKey = await importNearbyPublicKey(peer.ecdhPublicKeyJwk);
      check(generation);
      const ecdh = track(new Uint8Array(await subtle.deriveBits({ name: 'ECDH', public: publicKey }, pair.privateKey, 256)));
      let shared;
      if (kem) {
        shared = track(ml_kem768.decapsulate(decodeBase64Url(peer.mlKemCipherText), kem.secretKey));
        kem.secretKey.fill(0);
      } else {
        const encapsulated = ml_kem768.encapsulate(decodeBase64Url(peer.mlKemPublicKey));
        shared = track(encapsulated.sharedSecret);
        bundle.mlKemCipherText = encodeBase64Url(encapsulated.cipherText);
      }
      const ikm = track(new Uint8Array(64));
      ikm.set(ecdh);
      ikm.set(shared, 32);
      ecdh.fill(0);
      shared.fill(0);
      const key = await subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
      ikm.fill(0);
      check(generation);
      const creatorBundle = kem ? bundle : peer;
      const joinerBundle = kem ? peer : bundle;
      const transcriptHash = track(
        await computeHybridTranscriptHash({
          roomId,
          creatorBundle,
          joinerBundle,
          subtle,
        }),
      );
      const derive = label => subtle.deriveBits({
        name: 'HKDF', hash: 'SHA-256', salt: transcriptHash, info: encoder.encode(label),
      }, key, 256);
      // ML-KEM implicitly rejects corrupt ciphertexts by returning a different secret.
      const confirmation = track(new Uint8Array(await derive(info + '-joiner-confirmation')));
      if (kem) {
        const received = decodeBase64Url(proof);
        let diff = received.length ^ confirmation.length;
        for (let i = 0; i < confirmation.length; i++) diff |= confirmation[i] ^ received[i];
        if (diff) throw new Error('Hybrid key confirmation failed');
      }
      const masterKeyBytes = track(new Uint8Array(await derive(info)));
      const safetyFingerprint = await computeSafetyFingerprint({
        roomId,
        creatorBundle,
        joinerBundle,
        masterKeyBytes,
        subtle,
      });
      check(generation);
      result = {
        masterKeyBytes,
        bundle,
        proof: encodeBase64Url(confirmation),
        safetyFingerprint,
      };
      return result;
    } finally {
      for (const bytes of secrets) {
        if (bytes !== result?.masterKeyBytes) {
          bytes.fill(0);
          secrets.delete(bytes);
        }
      }
    }
  }

  return {
    start, complete, clear,
    getBundle: () => active?.bundle,
    dispose() { disposed = true; clear(); },
  };
}
