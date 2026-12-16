import { randomBytes } from 'node:crypto';
import { sanitizePublicKeyJwk } from './nearby.js';
import {
  decodeAuthVerifier,
  isValidAuthToken,
} from './room-auth.js';

export const ROOM_ID_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
export const ROOM_ID_PATTERN = /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{5}$/;
export const RESERVED_ROOM_IDS = Object.freeze(new Set(['READY']));
export const PEER_ID_PATTERN = /^peer-[a-f0-9]{16}$/;
export const MAX_ROOM_ID_ATTEMPTS = 65_536;
export const SIGNAL_DATA_MAX_BYTES = 65_536;

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }

  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Generates a canonical five-character room identifier using Node.js CSPRNG.
 */
export function generateRoomId(randomBytesFn = randomBytes) {
  for (let attempt = 0; attempt < MAX_ROOM_ID_ATTEMPTS; attempt += 1) {
    const bytes = randomBytesFn(5);
    const candidate = Array.from(bytes, (byte) => ROOM_ID_ALPHABET[byte & 31]).join('');
    if (!RESERVED_ROOM_IDS.has(candidate)) {
      return candidate;
    }
  }

  throw new Error('Unable to generate a non-reserved room ID.');
}

/**
 * Generates an opaque peer identifier using Node.js CSPRNG.
 */
export function generatePeerId(randomBytesFn = randomBytes) {
  const bytes = randomBytesFn(8);
  return `peer-${bytes.toString('hex')}`;
}

/**
 * Checks whether a value matches the canonical five-character room ID format.
 */
export function isValidRoomId(value) {
  return (
    typeof value === 'string' &&
    ROOM_ID_PATTERN.test(value) &&
    !RESERVED_ROOM_IDS.has(value)
  );
}

/**
 * Allocates a room identifier that does not collide with active in-memory rooms.
 */
export function allocateUniqueRoomId(activeRooms, createId = generateRoomId) {
  for (let attempt = 0; attempt < MAX_ROOM_ID_ATTEMPTS; attempt += 1) {
    const candidate = createId();
    if (!RESERVED_ROOM_IDS.has(candidate) && !activeRooms.has(candidate)) {
      return candidate;
    }
  }

  throw new Error('Unable to allocate a unique room ID.');
}

/**
 * Builds a `room:error` payload, attaching `roomId` only when it is canonically valid.
 */
export function createRoomError(code, message, roomId) {
  return isValidRoomId(roomId)
    ? { roomId, code, message }
    : { code, message };
}

function validatePayloadEnvelope(payload, allowedKeys, invalidMessage) {
  if (!isPlainObject(payload)) {
    return {
      ok: false,
      error: createRoomError('INVALID_PAYLOAD', invalidMessage),
    };
  }

  const hasUnsupportedField = Object.keys(payload).some(
    (key) => !allowedKeys.includes(key),
  );
  if (hasUnsupportedField) {
    return {
      ok: false,
      error: createRoomError('INVALID_PAYLOAD', invalidMessage, payload.roomId),
    };
  }

  return { ok: true };
}

/**
 * Validates the `room:create` payload envelope and optional/required `authVerifier`.
 */
export function validateRoomCreatePayload(
  payload,
  { requireRoomAuth = false } = {},
) {
  if (!isPlainObject(payload)) {
    return {
      ok: false,
      error: createRoomError('INVALID_PAYLOAD', 'Invalid room:create payload.'),
    };
  }

  const keys = Object.keys(payload);
  const hasUnsupportedField = keys.some((key) => key !== 'authVerifier' && key !== 'creatorPublicKeyJwk');
  if (hasUnsupportedField) {
    return {
      ok: false,
      error: createRoomError('INVALID_PAYLOAD', 'Invalid room:create payload.'),
    };
  }

  if (payload.creatorPublicKeyJwk !== undefined) {
    const creatorPublicKeyJwk = sanitizePublicKeyJwk(payload.creatorPublicKeyJwk);
    if (!creatorPublicKeyJwk || payload.authVerifier !== undefined) {
      return {
        ok: false,
        error: createRoomError('INVALID_PAYLOAD', 'Invalid room:create payload.'),
      };
    }
    return { ok: true, creatorPublicKeyJwk };
  }

  if (requireRoomAuth || payload.authVerifier !== undefined) {
    const authVerifierHash = decodeAuthVerifier(payload.authVerifier);
    if (!authVerifierHash) {
      return {
        ok: false,
        error: createRoomError(
          'INVALID_PAYLOAD',
          'Invalid room:create payload.',
        ),
      };
    }

    return { ok: true, authVerifierHash };
  }

  return { ok: true };
}

function validateRoomIdEnvelope(payload, invalidMessage) {
  const envelope = validatePayloadEnvelope(
    payload,
    ['roomId'],
    invalidMessage,
  );
  if (!envelope.ok) {
    return envelope;
  }

  if (!isValidRoomId(payload.roomId)) {
    return {
      ok: false,
      error: createRoomError('INVALID_ROOM_ID', 'Invalid room ID format.'),
    };
  }

  return { ok: true, roomId: payload.roomId };
}

/**
 * Validates the `room:join` payload according to protocol error precedence.
 */
export function validateRoomJoinPayload(
  payload,
  { requireRoomAuth = false } = {},
) {
  const envelope = validatePayloadEnvelope(
    payload,
    ['roomId', 'authToken', 'joinerPublicKeyJwk'],
    'Invalid room:join payload.',
  );
  if (!envelope.ok) {
    return envelope;
  }

  let joinerPublicKeyJwk = null;
  if (payload.joinerPublicKeyJwk !== undefined) {
    joinerPublicKeyJwk = sanitizePublicKeyJwk(payload.joinerPublicKeyJwk);
    if (!joinerPublicKeyJwk || payload.authToken !== undefined) {
      return {
        ok: false,
        error: createRoomError('INVALID_PAYLOAD', 'Invalid room:join payload.', payload.roomId),
      };
    }
  } else if (requireRoomAuth || payload.authToken !== undefined) {
    if (!isValidAuthToken(payload.authToken)) {
      return {
        ok: false,
        error: createRoomError(
          'INVALID_PAYLOAD',
          'Invalid room:join payload.',
          payload.roomId,
        ),
      };
    }
  }

  if (!isValidRoomId(payload.roomId)) {
    return {
      ok: false,
      error: createRoomError('INVALID_ROOM_ID', 'Invalid room ID format.'),
    };
  }

  return {
    ok: true,
    roomId: payload.roomId,
    authToken: payload.authToken ?? null,
    joinerPublicKeyJwk,
  };
}

export function validateKemEnvelope(payload) {
  const envelope = validatePayloadEnvelope(
    payload,
    ['roomId', 'scheme', 'mlKemPublicKey', 'mlKemCipherText', 'proof'],
    'Invalid room:kem payload.',
  );
  if (!envelope.ok) return envelope;
  if (!isValidRoomId(payload.roomId)) {
    return { ok: false, error: createRoomError('INVALID_ROOM_ID', 'Invalid room ID format.') };
  }
  return { ok: true, roomId: payload.roomId };
}

/** Validates a waiting creator's fresh ephemeral public key. */
export function validateRoomRekeyPayload(payload) {
  const envelope = validatePayloadEnvelope(
    payload,
    ['roomId', 'creatorPublicKeyJwk'],
    'Invalid room:rekey payload.',
  );
  if (!envelope.ok) {
    return envelope;
  }
  const creatorPublicKeyJwk = sanitizePublicKeyJwk(payload.creatorPublicKeyJwk);
  if (!creatorPublicKeyJwk) {
    return {
      ok: false,
      error: createRoomError('INVALID_PAYLOAD', 'Invalid room:rekey payload.', payload.roomId),
    };
  }
  if (!isValidRoomId(payload.roomId)) {
    return {
      ok: false,
      error: createRoomError('INVALID_ROOM_ID', 'Invalid room ID format.'),
    };
  }
  return { ok: true, roomId: payload.roomId, creatorPublicKeyJwk };
}

/**
 * Validates the `room:leave` payload according to protocol error precedence.
 */
export function validateRoomLeavePayload(payload) {
  return validateRoomIdEnvelope(payload, 'Invalid room:leave payload.');
}

/**
 * Validates the `ice:get` payload according to protocol error precedence.
 */
export function validateIceGetPayload(payload) {
  return validateRoomIdEnvelope(payload, 'Invalid ice:get payload.');
}

/**
 * Validates the `signal:forward` payload according to protocol error precedence.
 */
export function validateSignalForwardPayload(payload) {
  const envelope = validatePayloadEnvelope(
    payload,
    ['roomId', 'signalData'],
    'Invalid signal:forward payload.',
  );
  if (!envelope.ok) {
    return envelope;
  }

  if (!isPlainObject(payload.signalData)) {
    return {
      ok: false,
      error: createRoomError(
        'INVALID_PAYLOAD',
        'Invalid signal:forward payload.',
        payload.roomId,
      ),
    };
  }

  if (!isValidRoomId(payload.roomId)) {
    return {
      ok: false,
      error: createRoomError('INVALID_ROOM_ID', 'Invalid room ID format.'),
    };
  }

  return {
    ok: true,
    roomId: payload.roomId,
    signalData: payload.signalData,
  };
}

/**
 * Validates the `nearby:visibility` payload according to protocol error precedence.
 */
export function validateNearbyVisibilityPayload(payload) {
  const envelope = validatePayloadEnvelope(
    payload,
    ['roomId', 'discoverable', 'creatorPublicKeyJwk'],
    'Invalid nearby:visibility payload.',
  );
  if (!envelope.ok) {
    return envelope;
  }

  if (typeof payload.discoverable !== 'boolean') {
    return {
      ok: false,
      error: createRoomError(
        'INVALID_PAYLOAD',
        'Invalid nearby:visibility payload.',
        payload.roomId,
      ),
    };
  }

  let creatorPublicKeyJwk = null;
  if (payload.discoverable) {
    creatorPublicKeyJwk = sanitizePublicKeyJwk(payload.creatorPublicKeyJwk);
    if (!creatorPublicKeyJwk) {
      return {
        ok: false,
        error: createRoomError(
          'INVALID_PAYLOAD',
          'Invalid nearby:visibility payload.',
          payload.roomId,
        ),
      };
    }
  } else if (payload.creatorPublicKeyJwk !== undefined) {
    return {
      ok: false,
      error: createRoomError(
        'INVALID_PAYLOAD',
        'Invalid nearby:visibility payload.',
        payload.roomId,
      ),
    };
  }

  if (!isValidRoomId(payload.roomId)) {
    return {
      ok: false,
      error: createRoomError('INVALID_ROOM_ID', 'Invalid room ID format.'),
    };
  }

  return {
    ok: true,
    roomId: payload.roomId,
    discoverable: payload.discoverable,
    creatorPublicKeyJwk,
  };
}

/**
 * Validates the optional `nearby:list` payload.
 */
export function validateNearbyListPayload(payload) {
  if (payload === undefined) {
    return { ok: true };
  }

  return validatePayloadEnvelope(payload, [], 'Invalid nearby:list payload.');
}

/**
 * Validates the `nearby:join` payload according to protocol error precedence.
 */
export function validateNearbyJoinPayload(payload) {
  const envelope = validatePayloadEnvelope(
    payload,
    ['roomId', 'joinerPublicKeyJwk'],
    'Invalid nearby:join payload.',
  );
  if (!envelope.ok) {
    return envelope;
  }

  const joinerPublicKeyJwk = sanitizePublicKeyJwk(payload.joinerPublicKeyJwk);
  if (!joinerPublicKeyJwk) {
    return {
      ok: false,
      error: createRoomError(
        'INVALID_PAYLOAD',
        'Invalid nearby:join payload.',
        payload.roomId,
      ),
    };
  }

  if (!isValidRoomId(payload.roomId)) {
    return {
      ok: false,
      error: createRoomError('INVALID_ROOM_ID', 'Invalid room ID format.'),
    };
  }

  return {
    ok: true,
    roomId: payload.roomId,
    joinerPublicKeyJwk,
  };
}
