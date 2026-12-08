import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  ROOM_ID_ALPHABET,
  ROOM_ID_LENGTH,
  ROOM_ID_PATTERN,
  allocateUniqueRoomId,
  generateRoomId,
  isValidRoomId,
  validateRoomJoinPayload,
  validateSignalForwardPayload,
} from '../src/room-id.js';
import { createSignalingServer } from '../src/server.js';
import {
  closeSocketClients,
  createSocketClient,
} from './helpers/socket-client.js';

const clients = new Set();
const servers = new Set();

async function startIsolatedServer() {
  const server = createSignalingServer();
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
  test('ROOM_ID_ALPHABET has 32 unambiguous uppercase characters without 0, O, 1, or I', () => {
    expect(ROOM_ID_ALPHABET).toBe('23456789ABCDEFGHJKLMNPQRSTUVWXYZ');
    expect(ROOM_ID_ALPHABET).toHaveLength(32);
    expect(ROOM_ID_LENGTH).toBe(5);
    expect(new Set(ROOM_ID_ALPHABET).size).toBe(32);
    expect(ROOM_ID_ALPHABET).not.toMatch(/[0O1I]/);
  });

  test('generateRoomId produces canonical 5-character uppercase IDs without Math.random', () => {
    const mathRandomSpy = vi.spyOn(Math, 'random');

    for (let i = 0; i < 20; i += 1) {
      expect(generateRoomId()).toMatch(ROOM_ID_PATTERN);
    }

    expect(mathRandomSpy).not.toHaveBeenCalled();
  });

  test('generateRoomId requests 5 bytes from injected CSPRNG and maps 5-bit indices without modulo bias', () => {
    const customRandomBytes = vi.fn(() => Buffer.from([0, 31, 32, 63, 10]));

    expect(generateRoomId(customRandomBytes)).toBe('2Z2ZC');
    expect(customRandomBytes).toHaveBeenCalledWith(5);
  });

  test('allocateUniqueRoomId retries colliding IDs and returns the first unused ID', () => {
    const activeRooms = new Map([['AAAAA', {}], ['BBBBB', {}]]);
    const createId = vi
      .fn()
      .mockReturnValueOnce('AAAAA')
      .mockReturnValueOnce('BBBBB')
      .mockReturnValueOnce('K7M9P');

    expect(allocateUniqueRoomId(activeRooms, createId)).toBe('K7M9P');
    expect(createId).toHaveBeenCalledTimes(3);
  });

  test.each(['22222', 'K7M9P', 'ZZZZZ', 'A2B3C'])(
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
    'K7M9',
    'K7M9PQ',
    'k7m9p',
    '0AAAA',
    'OAAAA',
    '1AAAA',
    'IAAAA',
    'ship-83a1',
    'K7M9P/../../etc',
    'K7M9P; DROP TABLE rooms;',
  ])('isValidRoomId returns false for malformed value %j', (roomId) => {
    expect(isValidRoomId(roomId)).toBe(false);
  });
});

describe('payload validation', () => {
  test.each([null, undefined, 'K7M9P', []])(
    'validateRoomJoinPayload rejects non-object payload %j with INVALID_PAYLOAD',
    (payload) => {
      const result = validateRoomJoinPayload(payload);
      expect(result.ok).toBe(false);
      expect(result.error.code).toBe('INVALID_PAYLOAD');
      expect(result.error.roomId).toBeUndefined();
    },
  );

  test.each([
    { room_id: 'K7M9P' },
    { roomId: 'K7M9P', extra: true },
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
    { roomId: 'ship-83a1' },
    { roomId: 'K7M9' },
    { roomId: 'k7m9p' },
    { roomId: '0AAAA' },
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
    'K7M9P',
    [],
    { room_id: 'K7M9P', signalData: { type: 'offer' } },
    { roomId: 'K7M9P', signalData: { type: 'offer' }, extra: true },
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
      { roomId: 'K7M9P' },
      { roomId: 'K7M9P', signalData: null },
      { roomId: 'K7M9P', signalData: 'sdp' },
    ]) {
      const result = validateSignalForwardPayload(payload);
      expect(result.ok).toBe(false);
      expect(result.error.code).toBe('INVALID_PAYLOAD');
      expect(result.error.roomId).toBe('K7M9P');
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
      roomId: '0OOOO',
      signalData: { type: 'offer' },
    });
    expect(result.ok).toBe(false);
    expect(result.error.code).toBe('INVALID_ROOM_ID');
    expect('roomId' in result.error).toBe(false);
  });
});

describe('Socket.IO room ID and payload validation integration', () => {
  test('room:create emits a canonical 5-character uppercase roomId', async () => {
    const server = await startIsolatedServer();
    const client = await createSocketClient(server.baseUrl);
    clients.add(client);

    const created = await emitAndWait(client, 'room:create', {}, 'room:created');
    expect(created.roomId).toMatch(ROOM_ID_PATTERN);
  });

  test.each([
    '',
    'ship-83a1',
    'K7M9',
    'K7M9PQ',
    'k7m9p',
    '0AAAA',
    123,
    'K7M9P/../../etc',
    'K7M9P; DROP TABLE rooms;',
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

  test.each([null, 'K7M9P', { room_id: 'K7M9P' }])(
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
      { roomId: '0OOOO', signalData: { type: 'offer' } },
      'room:error',
    );
    expect(invalidRoomError.code).toBe('INVALID_ROOM_ID');
    expect('roomId' in invalidRoomError).toBe(false);

    const invalidSignalError = await emitAndWait(
      client,
      'signal:forward',
      { roomId: 'K7M9P', signalData: 'raw-sdp' },
      'room:error',
    );
    expect(invalidSignalError.code).toBe('INVALID_PAYLOAD');
    expect(invalidSignalError.roomId).toBe('K7M9P');
  });
});
