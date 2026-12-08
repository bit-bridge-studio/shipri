import { createHmac, randomBytes } from 'node:crypto';
import { isIP } from 'node:net';

const BASE64URL_32BYTE_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const ALLOWED_JWK_KEYS = new Set(['kty', 'crv', 'x', 'y', 'ext', 'key_ops']);

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }

  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function parseIpv4EmbeddedHextets(ipv4Text) {
  const octets = ipv4Text.split('.').map((part) => Number.parseInt(part, 10));
  if (
    octets.length !== 4 ||
    octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)
  ) {
    return null;
  }

  const high = ((octets[0] << 8) | octets[1]).toString(16).padStart(4, '0');
  const low = ((octets[2] << 8) | octets[3]).toString(16).padStart(4, '0');
  return [high, low];
}

function expandIpv6Side(side) {
  if (side === '') {
    return [];
  }

  const rawParts = side.split(':');
  const hextets = [];
  for (let index = 0; index < rawParts.length; index += 1) {
    const part = rawParts[index];
    if (part.includes('.')) {
      if (index !== rawParts.length - 1) {
        return null;
      }
      const embedded = parseIpv4EmbeddedHextets(part);
      if (!embedded) {
        return null;
      }
      hextets.push(...embedded);
      continue;
    }

    if (!/^[0-9a-fA-F]{1,4}$/.test(part)) {
      return null;
    }
    hextets.push(part.toLowerCase().padStart(4, '0'));
  }

  return hextets;
}

function expandIpv6Hextets(ip) {
  const doubleColonParts = ip.split('::');
  if (doubleColonParts.length > 2) {
    return null;
  }

  if (doubleColonParts.length === 1) {
    const expanded = expandIpv6Side(doubleColonParts[0]);
    return expanded && expanded.length === 8 ? expanded : null;
  }

  const left = expandIpv6Side(doubleColonParts[0]);
  const right = expandIpv6Side(doubleColonParts[1]);
  if (!left || !right) {
    return null;
  }

  const missingCount = 8 - (left.length + right.length);
  if (missingCount < 1) {
    return null;
  }

  return [
    ...left,
    ...Array.from({ length: missingCount }, () => '0000'),
    ...right,
  ];
}

function hextetsToIpv4(h6, h7) {
  const upper = Number.parseInt(h6, 16);
  const lower = Number.parseInt(h7, 16);
  const a = (upper >> 8) & 0xff;
  const b = upper & 0xff;
  const c = (lower >> 8) & 0xff;
  const d = lower & 0xff;
  return `${a}.${b}.${c}.${d}`;
}

/**
 * Normalizes a resolved client IP to an exact IPv4 address or canonical IPv6 `/64` prefix.
 * Returns `null` when the input is missing or not a valid IP literal.
 */
export function normalizeNetworkPrefix(rawIp) {
  if (typeof rawIp !== 'string') {
    return null;
  }

  let candidate = rawIp.trim();
  if (candidate.length === 0 || candidate === 'unknown') {
    return null;
  }

  const zoneIndex = candidate.indexOf('%');
  if (zoneIndex !== -1) {
    candidate = candidate.slice(0, zoneIndex);
  }

  if (/^::ffff:/i.test(candidate)) {
    const mappedTail = candidate.slice(7);
    if (isIP(mappedTail) === 4) {
      return mappedTail;
    }
  }

  const ipVersion = isIP(candidate);
  if (ipVersion === 4) {
    return candidate;
  }

  if (ipVersion === 6) {
    const hextets = expandIpv6Hextets(candidate);
    if (!hextets) {
      return null;
    }

    const isIpv4Mapped =
      hextets[0] === '0000' &&
      hextets[1] === '0000' &&
      hextets[2] === '0000' &&
      hextets[3] === '0000' &&
      hextets[4] === '0000' &&
      hextets[5] === 'ffff';

    if (isIpv4Mapped) {
      return hextetsToIpv4(hextets[6], hextets[7]);
    }

    return `${hextets[0]}:${hextets[1]}:${hextets[2]}:${hextets[3]}::/64`;
  }

  return null;
}

/**
 * Creates an in-memory HMAC-SHA256 network group resolver keyed by an ephemeral random salt.
 */
export function createNetworkGroupResolver({ salt } = {}) {
  const ephemeralSalt =
    Buffer.isBuffer(salt) && salt.length > 0 ? salt : randomBytes(32);

  function resolveGroupId(rawIp) {
    const normalized = normalizeNetworkPrefix(rawIp);
    if (!normalized) {
      return null;
    }

    return createHmac('sha256', ephemeralSalt)
      .update(normalized)
      .digest('base64url');
  }

  return Object.freeze({
    resolveGroupId,
  });
}

/**
 * Validates an ECDH P-256 public JWK and strips non-essential metadata fields.
 * Rejects private key material (`d`), wrong curves, malformed coordinates, or unexpected fields.
 */
export function sanitizePublicKeyJwk(value) {
  if (!isPlainObject(value)) {
    return null;
  }

  for (const key of Object.keys(value)) {
    if (!ALLOWED_JWK_KEYS.has(key)) {
      return null;
    }
  }

  if (value.kty !== 'EC' || value.crv !== 'P-256') {
    return null;
  }

  if (
    typeof value.x !== 'string' ||
    !BASE64URL_32BYTE_PATTERN.test(value.x) ||
    Buffer.from(value.x, 'base64url').length !== 32
  ) {
    return null;
  }

  if (
    typeof value.y !== 'string' ||
    !BASE64URL_32BYTE_PATTERN.test(value.y) ||
    Buffer.from(value.y, 'base64url').length !== 32
  ) {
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
    crv: 'P-256',
    x: value.x,
    y: value.y,
  };
}

/**
 * Returns the Socket.IO broadcast channel name for a computed ephemeral network groupId.
 */
export function getNearbyChannelName(groupId) {
  return `nearby:${groupId}`;
}
