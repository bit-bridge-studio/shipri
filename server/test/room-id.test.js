import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  ROOM_ID_PATTERN,
  allocateUniqueRoomId,
  generateRoomId,
  isValidRoomId,
  validateRoomCreatePayload,
  validateRoomJoinPayload,
  validateRoomRekeyPayload,
  validateSignalForwardPayload,
} from '../src/room-id.js';
import { createSignalingServer } from '../src/server.js';
import {
  closeSocketClients,
  createSocketClient,
} from './helpers/socket-client.js';

const clients = new Set();
const servers = new Set();

async function startIsolatedServer(options) {
  const server = createSignalingServer(options);
  servers.add(server);

  await new Promise((resolve, reject) => {
    server.httpServer.once('error', reject);
    server.httpServer.listen(0, '127.0.0.1', () => {
      server.httpServer.off('error', reject);
      resolve();
    });
  });

  const address = server.httpServer.address();
  return {
    ...server,
    baseUrl: `http://127.0.0.1:${address.port}`,
  };
}

function emitAndWait(socket, emitEvent, payload, responseEvent) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for ${responseEvent}`));
    }, 1_000);

    socket.once(responseEvent, (responsePayload) => {
      clearTimeout(timer);
      resolve(responsePayload);
    });
    socket.emit(emitEvent, payload);
  });
}

afterEach(async () => {
  vi.restoreAllMocks();
  closeSocketClients(...clients);
  clients.clear();

  await Promise.all([...servers].map((server) => server.close()));
  servers.clear();
});

describe('room ID generation and validation', () => {
  test('generateRoomId produces canonical five-character IDs without Math.random', () => {
    const mathRandomSpy = vi.spyOn(Math, 'random');

    for (let i = 0; i < 20; i += 1) {
      expect(generateRoomId()).toMatch(ROOM_ID_PATTERN);
    }

    expect(mathRandomSpy).not.toHaveBeenCalled();
  });

  test('generateRoomId indexes five uniform CSPRNG bytes into the alphabet', () => {
    const customRandomBytes = vi.fn(() => Buffer.from([0, 1, 31, 32, 255]));

    expect(generateRoomId(customRandomBytes)).toBe('23Z2Z');
    expect(customRandomBytes).toHaveBeenCalledWith(5);
  });

  test('allocateUniqueRoomId retries colliding and reserved IDs and returns the first unused ID', () => {
    const activeRooms = new Map([['K3CPC', {}], ['K3GXV', {}]]);
    const createId = vi
      .fn()
      .mockReturnValueOnce('READY')
      .mockReturnValueOnce('K3CPC')
      .mockReturnValueOnce('K3GXV')
      .mockReturnValueOnce('K32X3');

    expect(allocateUniqueRoomId(activeRooms, createId)).toBe('K32X3');
    expect(createId).toHaveBeenCalledTimes(4);
  });

  test('generateRoomId skips reserved room ID READY', () => {
    const customRandomBytes = vi
      .fn()
      .mockReturnValueOnce(Buffer.from([23, 12, 8, 11, 30]))
      .mockReturnValueOnce(Buffer.from([0, 1, 31, 32, 255]));

    expect(generateRoomId(customRandomBytes)).toBe('23Z2Z');
    expect(customRandomBytes).toHaveBeenCalledTimes(2);
  });

  test.each(['22222', 'K7M9P', 'ZZZZZ'])(
    'isValidRoomId returns true for canonical ID %j',
    (roomId) => {
      expect(isValidRoomId(roomId)).toBe(true);
    },
  );

  test.each([
    undefined,
    null,
    123,
    '',
    'ship-123',
    'ship-12345',
    'ship-ABCD',
    'ship-zzzz',
    'room-83a1',
    'K32X3/../../etc',
    'K32X3; DROP TABLE rooms;',
    '00000',
    '11111',
    'IIIII',
    'OOOOO',
    'k7m9p',
    'K7M9',
    'K7M9P2',
    'READY',
  ])('isValidRoomId returns false for malformed value %j', (roomId) => {
    expect(isValidRoomId(roomId)).toBe(false);
  });
});

describe('payload validation', () => {
  const publicKeyJwk = {
    kty: 'EC',
    crv: 'P-256',
    x: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    y: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  };

  test('accepts keyless ECDH room create/join/rekey payloads and rejects private JWK fields', () => {
    expect(validateRoomCreatePayload({ creatorPublicKeyJwk: publicKeyJwk }).ok).toBe(true);
    expect(validateRoomJoinPayload({ roomId: 'K7M9P', joinerPublicKeyJwk: publicKeyJwk }).ok).toBe(true);
    expect(validateRoomRekeyPayload({ roomId: 'K7M9P', creatorPublicKeyJwk: publicKeyJwk }).ok).toBe(true);
    expect(validateRoomCreatePayload({ creatorPublicKeyJwk: { ...publicKeyJwk, d: 'secret' } }).ok).toBe(false);
  });

  test('rejects legacy Nearby and validates KEM before membership', async () => {
    const server = await startIsolatedServer();
    const creator = await createSocketClient(server.baseUrl);
    const peer = await createSocketClient(server.baseUrl);
    clients.add(creator);
    clients.add(peer);
    const { roomId } = await emitAndWait(creator, 'room:create', {}, 'room:created');
    const error = (socket, event, payload) => emitAndWait(socket, event, payload, 'room:error');
    expect((await error(creator, 'nearby:visibility', { roomId, discoverable: true, creatorPublicKeyJwk: publicKeyJwk })).code).toBe('UNAUTHORIZED');
    expect((await error(peer, 'nearby:join', { roomId, joinerPublicKeyJwk: publicKeyJwk })).code).toBe('UNAUTHORIZED');
    expect((await error(peer, 'room:kem', [])).code).toBe('INVALID_PAYLOAD');
    expect((await error(peer, 'room:kem', { roomId: 'bad' })).code).toBe('INVALID_ROOM_ID');
  });

  test('limits KEM and rekey events per socket and resets the window', async () => {
    let time = 1000;
    const server = await startIsolatedServer({ roomJoinRateLimitMax: 2, now: () => time });
    const socket = await createSocketClient(server.baseUrl);
    clients.add(socket);
    const { roomId } = await emitAndWait(socket, 'room:create', { creatorPublicKeyJwk: publicKeyJwk }, 'room:created');
    const update = { roomId, creatorPublicKeyJwk: publicKeyJwk };
    await emitAndWait(socket, 'room:rekey', update, 'room:rekeyed');
    await emitAndWait(socket, 'room:rekey', update, 'room:rekeyed');
    for (const event of ['room:rekey', 'room:kem']) {
      expect((await emitAndWait(socket, event, update, 'room:error')).code).toBe('RATE_LIMITED');
    }
    time += 60001;
    await emitAndWait(socket, 'room:rekey', update, 'room:rekeyed');
  });

  test('relays ECDH public keys for code joins and accepts creator rekey after peer leaves', async () => {
    const server = await startIsolatedServer();
    const creator = await createSocketClient(server.baseUrl);
    const joiner = await createSocketClient(server.baseUrl);
    clients.add(creator);
    clients.add(joiner);
    const created = await emitAndWait(creator, 'room:create', { creatorPublicKeyJwk: publicKeyJwk }, 'room:created');
    const peerJoinedPromise = new Promise((resolve) => creator.once('peer:joined', resolve));
    const joined = await emitAndWait(joiner, 'room:join', { roomId: created.roomId, joinerPublicKeyJwk: publicKeyJwk }, 'room:joined');
    expect(joined.creatorPublicKeyJwk).toEqual(publicKeyJwk);
    expect((await peerJoinedPromise).joinerPublicKeyJwk).toEqual(publicKeyJwk);
    const offer = { roomId: created.roomId, scheme: 'hybrid-p256-mlkem768', mlKemPublicKey: Buffer.alloc(1184).toString('base64url') };
    const reply = { roomId: created.roomId, scheme: offer.scheme, mlKemCipherText: Buffer.alloc(1088).toString('base64url'), proof: Buffer.alloc(32).toString('base64url') };
    expect((await emitAndWait(joiner, 'room:kem', offer, 'room:error')).code).toBe('INVALID_PAYLOAD');
    expect((await emitAndWait(creator, 'room:kem', { ...offer, mlKemPublicKey: 'AA' }, 'room:error')).code).toBe('INVALID_PAYLOAD');
    const forwarded = new Promise(resolve => joiner.once('room:kem', resolve));
    creator.emit('room:kem', offer);
    expect(await forwarded).toEqual(offer);
    const confirmed = new Promise(resolve => creator.once('room:kem', resolve));
    joiner.emit('room:kem', reply);
    expect(await confirmed).toEqual(reply);
    expect((await emitAndWait(joiner, 'room:kem', reply, 'room:error')).code).toBe('INVALID_PAYLOAD');
    const forbidden = await emitAndWait(joiner, 'room:rekey', { roomId: created.roomId, creatorPublicKeyJwk: publicKeyJwk }, 'room:error');
    expect(forbidden.code).toBe('UNAUTHORIZED');
    const peerLeftPromise = new Promise((resolve) => creator.once('peer:left', resolve));
    joiner.emit('room:leave', { roomId: created.roomId });
    await peerLeftPromise;
    const beforeRekey = await emitAndWait(joiner, 'room:join', { roomId: created.roomId, joinerPublicKeyJwk: publicKeyJwk }, 'room:error');
    expect(beforeRekey.code).toBe('SERVER_BUSY');
    const rekeyed = await emitAndWait(creator, 'room:rekey', { roomId: created.roomId, creatorPublicKeyJwk: publicKeyJwk }, 'room:rekeyed');
    expect(rekeyed.roomId).toBe(created.roomId);
    const replacement = await emitAndWait(joiner, 'room:join', { roomId: created.roomId, joinerPublicKeyJwk: publicKeyJwk }, 'room:joined');
    expect(replacement.creatorPublicKeyJwk).toEqual(publicKeyJwk);
    const creatorLeftPromise = new Promise((resolve) => joiner.once('peer:left', resolve));
    creator.emit('room:leave', { roomId: created.roomId });
    await creatorLeftPromise;
    const promotedRekey = await emitAndWait(joiner, 'room:rekey', { roomId: created.roomId, creatorPublicKeyJwk: publicKeyJwk }, 'room:rekeyed');
    expect(promotedRekey.roomId).toBe(created.roomId);
  });
  test.each([null, undefined, 'K32X3', []])(
    'validateRoomJoinPayload rejects non-object payload %j with INVALID_PAYLOAD',
    (payload) => {
      const result = validateRoomJoinPayload(payload);
      expect(result.ok).toBe(false);
      expect(result.error.code).toBe('INVALID_PAYLOAD');
      expect(result.error.roomId).toBeUndefined();
    },
  );

  test.each([
    { room_id: 'K32X3' },
    { roomId: 'K32X3', extra: true },
  ])(
    'validateRoomJoinPayload rejects unsupported top-level fields %j with INVALID_PAYLOAD',
    (payload) => {
      const result = validateRoomJoinPayload(payload);
      expect(result.ok).toBe(false);
      expect(result.error.code).toBe('INVALID_PAYLOAD');
    },
  );

  test.each([
    {},
    { roomId: '' },
    { roomId: 123 },
    { roomId: 'ship-XYZ' },
    { roomId: 'ship-12345' },
  ])(
    'validateRoomJoinPayload rejects invalid roomId %j with INVALID_ROOM_ID and no roomId',
    (payload) => {
      const result = validateRoomJoinPayload(payload);
      expect(result.ok).toBe(false);
      expect(result.error.code).toBe('INVALID_ROOM_ID');
      expect('roomId' in result.error).toBe(false);
    },
  );

  test.each([
    null,
    undefined,
    'K32X3',
    [],
    { room_id: 'K32X3', signalData: { type: 'offer' } },
    { roomId: 'K32X3', signalData: { type: 'offer' }, extra: true },
  ])(
    'validateSignalForwardPayload rejects malformed envelope %j with INVALID_PAYLOAD',
    (payload) => {
      const result = validateSignalForwardPayload(payload);
      expect(result.ok).toBe(false);
      expect(result.error.code).toBe('INVALID_PAYLOAD');
    },
  );

  test('validateSignalForwardPayload rejects missing or non-object signalData with INVALID_PAYLOAD', () => {
    for (const payload of [
      { roomId: 'K32X3' },
      { roomId: 'K32X3', signalData: null },
      { roomId: 'K32X3', signalData: 'sdp' },
    ]) {
      const result = validateSignalForwardPayload(payload);
      expect(result.ok).toBe(false);
      expect(result.error.code).toBe('INVALID_PAYLOAD');
      expect(result.error.roomId).toBe('K32X3');
    }

    const invalidRoomAndSignal = validateSignalForwardPayload({
      roomId: 'bad-id',
      signalData: 'sdp',
    });
    expect(invalidRoomAndSignal.ok).toBe(false);
    expect(invalidRoomAndSignal.error.code).toBe('INVALID_PAYLOAD');
    expect('roomId' in invalidRoomAndSignal.error).toBe(false);
  });

  test('validateSignalForwardPayload rejects invalid roomId with INVALID_ROOM_ID', () => {
    const result = validateSignalForwardPayload({
      roomId: 'ship-ZZZZ',
      signalData: { type: 'offer' },
    });
    expect(result.ok).toBe(false);
    expect(result.error.code).toBe('INVALID_ROOM_ID');
    expect('roomId' in result.error).toBe(false);
  });
});

describe('Socket.IO room ID and payload validation integration', () => {
  test('room:create emits a canonical [23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{5} roomId', async () => {
    const server = await startIsolatedServer();
    const client = await createSocketClient(server.baseUrl);
    clients.add(client);

    const created = await emitAndWait(client, 'room:create', {}, 'room:created');
    expect(created.roomId).toMatch(ROOM_ID_PATTERN);
  });

  test.each([
    '',
    'ship-XYZ',
    'ship-12345',
    123,
    'K32X3/../../etc',
    'K32X3; DROP TABLE rooms;',
  ])(
    'room:join rejects malformed roomId %j with INVALID_ROOM_ID',
    async (roomId) => {
      const server = await startIsolatedServer();
      const client = await createSocketClient(server.baseUrl);
      clients.add(client);

      const error = await emitAndWait(
        client,
        'room:join',
        { roomId },
        'room:error',
      );
      expect(error.code).toBe('INVALID_ROOM_ID');
      expect('roomId' in error).toBe(false);
    },
  );

  test.each([null, 'K32X3', { room_id: 'K32X3' }])(
    'room:join rejects invalid payload %j with INVALID_PAYLOAD',
    async (payload) => {
      const server = await startIsolatedServer();
      const client = await createSocketClient(server.baseUrl);
      clients.add(client);

      const error = await emitAndWait(client, 'room:join', payload, 'room:error');
      expect(error.code).toBe('INVALID_PAYLOAD');
    },
  );

  test('signal:forward rejects malformed roomId and missing/non-object signalData', async () => {
    const server = await startIsolatedServer();
    const client = await createSocketClient(server.baseUrl);
    clients.add(client);

    const invalidRoomError = await emitAndWait(
      client,
      'signal:forward',
      { roomId: 'ship-ZZZZ', signalData: { type: 'offer' } },
      'room:error',
    );
    expect(invalidRoomError.code).toBe('INVALID_ROOM_ID');
    expect('roomId' in invalidRoomError).toBe(false);

    const invalidSignalError = await emitAndWait(
      client,
      'signal:forward',
      { roomId: 'K32X3', signalData: 'raw-sdp' },
      'room:error',
    );
    expect(invalidSignalError.code).toBe('INVALID_PAYLOAD');
    expect(invalidSignalError.roomId).toBe('K32X3');
  });
});
