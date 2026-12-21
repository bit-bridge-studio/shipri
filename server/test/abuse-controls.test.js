import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, test } from 'vitest';
import { createSafeLogger } from '../src/logger.js';
import {
  createRoomCreateRateLimiter,
  createRoomJoinRateLimiter,
  resolveClientIp,
} from '../src/rate-limit.js';
import { deriveRoomAuthFromMasterSecret } from '../src/room-auth.js';
import {
  closeSocketClients,
  createSocketClient,
} from './helpers/socket-client.js';
import {
  closeIsolatedServers,
  startIsolatedServer,
} from './helpers/test-server.js';

const clients = new Set();
const servers = new Set();

function waitForEvent(socket, eventName, timeoutMs = 1_500) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for ${eventName}`));
    }, timeoutMs);

    socket.once(eventName, (payload) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

afterEach(async () => {
  closeSocketClients(...clients);
  clients.clear();

  await closeIsolatedServers(servers);
});

describe('resolveClientIp and TRUST_PROXY boundaries', () => {
  test('ignores spoofed X-Forwarded-For when trustProxy is false', () => {
    const fakeSocket = {
      handshake: {
        address: '::ffff:198.51.100.10',
        headers: { 'x-forwarded-for': '203.0.113.5, 198.51.100.99' },
      },
    };

    expect(resolveClientIp(fakeSocket, false)).toBe('198.51.100.10');
    expect(resolveClientIp(fakeSocket, 0)).toBe('198.51.100.10');
  });

  test('resolves rightmost untrusted client IP for numeric hop trustProxy preventing header spoofing', () => {
    const fakeSocket = {
      handshake: {
        address: '::ffff:127.0.0.1',
        headers: {
          'x-forwarded-for': '203.0.113.1, 198.51.100.42',
        },
      },
    };

    // With 1 trusted reverse proxy hop, the proxy appended 198.51.100.42; attacker cannot spoof 203.0.113.1
    expect(resolveClientIp(fakeSocket, 1)).toBe('198.51.100.42');
    expect(resolveClientIp(fakeSocket, 2)).toBe('203.0.113.1');
  });

  test('honors loopback trustProxy only when immediate peer is loopback', () => {
    const viaLoopback = {
      handshake: {
        address: '::ffff:127.0.0.1',
        headers: { 'x-forwarded-for': '203.0.113.77' },
      },
    };
    const directPublic = {
      handshake: {
        address: '198.51.100.25',
        headers: { 'x-forwarded-for': '203.0.113.77' },
      },
    };

    expect(resolveClientIp(viaLoopback, 'loopback')).toBe('203.0.113.77');
    expect(resolveClientIp(directPublic, 'loopback')).toBe('198.51.100.25');
  });

  test('tracks sliding window rate-limit buckets and purges expired entries cleanly', () => {
    let nowMs = 1_700_000_000_000;
    const limiter = createRoomCreateRateLimiter({
      maxAttempts: 2,
      windowMs: 10_000,
      now: () => nowMs,
    });

    expect(limiter.consume('198.51.100.1').allowed).toBe(true);
    expect(limiter.consume('198.51.100.1').allowed).toBe(true);
    expect(limiter.consume('198.51.100.1').allowed).toBe(false);
    expect(limiter.consume('198.51.100.2').allowed).toBe(true);

    nowMs += 10_500;
    expect(limiter.purgeExpired()).toBe(2);
    expect(limiter.size()).toBe(0);
    expect(limiter.consume('198.51.100.1').allowed).toBe(true);
  });

  test('throttles repeated missing-room probes before the normal per-IP quota and expires cleanly', () => {
    let nowMs = 1_700_000_000_000;
    const limiter = createRoomJoinRateLimiter({ maxAttempts: 10, windowMs: 60_000, now: () => nowMs });
    for (let i = 0; i < 3; i += 1) {
      expect(limiter.consume('198.51.100.1').allowed).toBe(true);
      limiter.recordNotFound('198.51.100.1');
    }
    expect(limiter.consume('198.51.100.1')).toMatchObject({ allowed: false, remaining: 0, resetAt: nowMs + 60_000 });
    expect(limiter.consume('198.51.100.1').remaining).toBe(0);
    limiter.recordSuccess('198.51.100.1');
    expect(limiter.consume('198.51.100.1').remaining).toBe(6);
    limiter.recordNotFound('198.51.100.3');
    expect(limiter.size()).toBe(2);
    expect(limiter.consume('198.51.100.2').allowed).toBe(true);
    nowMs += 60_001;
    limiter.purgeExpired();
    expect(limiter.size()).toBe(0);
    expect(limiter.consume('198.51.100.1').allowed).toBe(true);
    limiter.clear();
    expect(limiter.size()).toBe(0);
  });
});

describe('abuse controls, capacity limits, CORS, and safe operational logging', () => {
  test('limits room:join before lookup and ignores spoofed forwarded IPs by default', async () => {
    let currentTime = 1_700_000_000_000;
    const server = await startIsolatedServer({
      roomJoinRateLimitMax: 2,
      roomJoinRateLimitWindowMs: 60_000,
      trustProxy: false,
      now: () => currentTime,
    }, servers);
    const client = await createSocketClient(server.baseUrl, {
      extraHeaders: { 'x-forwarded-for': '203.0.113.10' },
    });
    clients.add(client);
    for (let i = 0; i < 2; i += 1) {
      const error = waitForEvent(client, 'room:error');
      client.emit('room:join', { roomId: 'K7M9P' });
      expect((await error).code).toBe('ROOM_NOT_FOUND');
    }
    const spoofedClient = await createSocketClient(server.baseUrl, {
      extraHeaders: { 'x-forwarded-for': '198.51.100.99' },
    });
    clients.add(spoofedClient);
    const blocked = waitForEvent(spoofedClient, 'room:error');
    spoofedClient.emit('room:join', { invalid: true });
    expect((await blocked).code).toBe('RATE_LIMITED');
    expect(server.roomJoinRateLimiter.size()).toBe(1);
    currentTime += 60_001;
    server.sweepExpiredRooms();
    expect(server.roomJoinRateLimiter.size()).toBe(0);
    await server.close();
    expect(server.roomJoinRateLimiter.size()).toBe(0);
  });

  test('separates join budgets by trusted forwarded IP without logging addresses', async () => {
    const messages = [];
    const server = await startIsolatedServer({
      roomJoinRateLimitMax: 1,
      trustProxy: 1,
      logger: createSafeLogger({ sink: (message) => messages.push(message) }),
    }, servers);
    const fromA = await createSocketClient(server.baseUrl, {
      extraHeaders: { 'x-forwarded-for': '198.51.100.20' },
    });
    const fromB = await createSocketClient(server.baseUrl, {
      extraHeaders: { 'x-forwarded-for': '198.51.100.21' },
    });
    clients.add(fromA);
    clients.add(fromB);

    const join = async (socket) => {
      const error = waitForEvent(socket, 'room:error');
      socket.emit('room:join', { roomId: 'K7M9P' });
      return (await error).code;
    };
    expect(await join(fromA)).toBe('ROOM_NOT_FOUND');
    expect(await join(fromA)).toBe('RATE_LIMITED');
    expect(await join(fromB)).toBe('ROOM_NOT_FOUND');
    expect(messages.join('\n')).not.toContain('198.51.100.20');
    expect(messages.join('\n')).not.toContain('198.51.100.21');
  });

  test('enforces per-IP room:create rate limiting, TRUST_PROXY behavior, and RATE_LIMITED precedence', async () => {
    let currentTime = 1_700_000_000_000;
    const server = await startIsolatedServer(
      {
        requireRoomAuth: true,
        trustProxy: false,
        roomCreateRateLimitMax: 2,
        roomCreateRateLimitWindowMs: 10_000,
        now: () => currentTime,
      },
      servers,
    );

    const client1 = await createSocketClient(server.baseUrl, {
      extraHeaders: { 'x-forwarded-for': '203.0.113.10' },
    });
    const client2 = await createSocketClient(server.baseUrl, {
      extraHeaders: { 'x-forwarded-for': '203.0.113.11' },
    });
    const client3 = await createSocketClient(server.baseUrl, {
      extraHeaders: { 'x-forwarded-for': '203.0.113.12' },
    });
    clients.add(client1);
    clients.add(client2);
    clients.add(client3);

    const auth1 = deriveRoomAuthFromMasterSecret(randomBytes(32));
    const auth2 = deriveRoomAuthFromMasterSecret(randomBytes(32));

    // Attempts 1 and 2 succeed (same direct 127.0.0.1 IP because trustProxy=false ignores X-Forwarded-For)
    const created1 = waitForEvent(client1, 'room:created');
    client1.emit('room:create', { authVerifier: auth1.authVerifier });
    await created1;

    const created2 = waitForEvent(client2, 'room:created');
    client2.emit('room:create', { authVerifier: auth2.authVerifier });
    await created2;

    // Attempt 3 fails with RATE_LIMITED even when payload is malformed (precedence #1)
    const rateLimited = waitForEvent(client3, 'room:error');
    client3.emit('room:create', { invalidExtra: true });
    expect(await rateLimited).toMatchObject({
      code: 'RATE_LIMITED',
    });

    // Advancing past window restores quota
    currentTime += 10_500;
    const auth3 = deriveRoomAuthFromMasterSecret(randomBytes(32));
    const created3 = waitForEvent(client3, 'room:created');
    client3.emit('room:create', { authVerifier: auth3.authVerifier });
    const room3 = await created3;
    expect(room3.roomId).toMatch(/^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{5}$/);
  });

  test('isolates per-IP room:create budgets when trustProxy is configured', async () => {
    const server = await startIsolatedServer(
      {
        trustProxy: 1,
        roomCreateRateLimitMax: 1,
        roomCreateRateLimitWindowMs: 60_000,
      },
      servers,
    );

    const peerFromIpA1 = await createSocketClient(server.baseUrl, {
      extraHeaders: { 'x-forwarded-for': '198.51.100.20' },
    });
    const peerFromIpA2 = await createSocketClient(server.baseUrl, {
      extraHeaders: { 'x-forwarded-for': '198.51.100.20' },
    });
    const peerFromIpB = await createSocketClient(server.baseUrl, {
      extraHeaders: { 'x-forwarded-for': '198.51.100.21' },
    });
    clients.add(peerFromIpA1);
    clients.add(peerFromIpA2);
    clients.add(peerFromIpB);

    const createdA = waitForEvent(peerFromIpA1, 'room:created');
    peerFromIpA1.emit('room:create', {});
    await createdA;

    const blockedA = waitForEvent(peerFromIpA2, 'room:error');
    peerFromIpA2.emit('room:create', {});
    expect(await blockedA).toMatchObject({ code: 'RATE_LIMITED' });

    const createdB = waitForEvent(peerFromIpB, 'room:created');
    peerFromIpB.emit('room:create', {});
    expect((await createdB).roomId).toMatch(/^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{5}$/);
  });

  test('enforces MAX_ROOMS capacity cap with SERVER_BUSY and recovers after expiry purge', async () => {
    let currentTime = 1_700_000_000_000;
    const server = await startIsolatedServer(
      {
        maxRooms: 2,
        roomIdleTtlMs: 5_000,
        roomMaxLifetimeMs: 10_000,
        roomCreateRateLimitMax: 20,
        now: () => currentTime,
      },
      servers,
    );

    const c1 = await createSocketClient(server.baseUrl);
    const c2 = await createSocketClient(server.baseUrl);
    const c3 = await createSocketClient(server.baseUrl);
    clients.add(c1);
    clients.add(c2);
    clients.add(c3);

    const r1 = waitForEvent(c1, 'room:created');
    c1.emit('room:create', {});
    await r1;

    const r2 = waitForEvent(c2, 'room:created');
    c2.emit('room:create', {});
    await r2;

    const busyError = waitForEvent(c3, 'room:error');
    c3.emit('room:create', {});
    expect(await busyError).toMatchObject({
      code: 'SERVER_BUSY',
    });

    // Advance clock past idle TTL: next room:create purges expired rooms and succeeds
    currentTime += 6_000;
    const r3 = waitForEvent(c3, 'room:created');
    c3.emit('room:create', {});
    expect((await r3).roomId).toMatch(/^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{5}$/);
    expect(server.activeRooms.size).toBe(1);
  });

  test('emits operational logs without socket IDs, IPs, auth tokens, TURN secrets, SDP, or file metadata', async () => {
    const logLines = [];
    const logger = createSafeLogger({
      sink: (line) => logLines.push(line),
    });

    const server = await startIsolatedServer(
      {
        requireRoomAuth: true,
        allowedOrigins: ['https://shipri.app'],
        turnSharedSecret: 'top_secret_turn_hmac_key_do_not_log',
        logger,
      },
      servers,
    );

    const creator = await createSocketClient(server.baseUrl, {
      extraHeaders: { Origin: 'https://shipri.app' },
    });
    const joiner = await createSocketClient(server.baseUrl, {
      extraHeaders: { Origin: 'https://shipri.app' },
    });
    const intruder = await createSocketClient(server.baseUrl, {
      extraHeaders: { Origin: 'https://shipri.app' },
    });
    clients.add(creator);
    clients.add(joiner);
    clients.add(intruder);

    const { authToken, authVerifier } = deriveRoomAuthFromMasterSecret(
      randomBytes(32),
    );
    const createdPromise = waitForEvent(creator, 'room:created');
    creator.emit('room:create', { authVerifier });
    const created = await createdPromise;

    const badJoinError = waitForEvent(intruder, 'room:error');
    intruder.emit('room:join', {
      roomId: created.roomId,
      authToken: 'secret_wrong_token_9999',
    });
    await badJoinError;

    const joinedPromise = waitForEvent(joiner, 'room:joined');
    joiner.emit('room:join', { roomId: created.roomId, authToken });
    await joinedPromise;

    const signalReceived = waitForEvent(joiner, 'signal:receive');
    creator.emit('signal:forward', {
      roomId: created.roomId,
      signalData: {
        type: 'offer',
        sdp: 'v=0\r\na=fingerprint:sha-256 SECRET_SDP_FINGERPRINT',
      },
    });
    await signalReceived;

    const peerLeftPromise = waitForEvent(creator, 'peer:left');
    joiner.emit('room:leave', { roomId: created.roomId });
    await peerLeftPromise;

    creator.emit('room:leave', { roomId: created.roomId });
    await new Promise((resolve) => setTimeout(resolve, 60));

    const combinedLogs = logLines.join('\n');
    expect(combinedLogs).toContain(`Room created: ${created.roomId}`);
    expect(combinedLogs).toContain(`Peer joined room: ${created.roomId}`);
    expect(combinedLogs).toContain(`Room closed after leave: ${created.roomId}`);

    expect(combinedLogs).not.toContain(creator.id);
    expect(combinedLogs).not.toContain(joiner.id);
    expect(combinedLogs).not.toContain(intruder.id);
    expect(combinedLogs).not.toContain('127.0.0.1');
    expect(combinedLogs).not.toContain(authToken);
    expect(combinedLogs).not.toContain(authVerifier);
    expect(combinedLogs).not.toContain('secret_wrong_token_9999');
    expect(combinedLogs).not.toContain('top_secret_turn_hmac_key_do_not_log');
    expect(combinedLogs).not.toContain('SECRET_SDP_FINGERPRINT');
    expect(combinedLogs).not.toContain('#key=');
  });

  test('normalizes IPv6 addresses to /64 prefixes and bounds rate-limiter map size (#172)', () => {
    let nowMs = 1_700_000_000_000;
    const limiter = createRoomCreateRateLimiter({
      maxAttempts: 2,
      windowMs: 60_000,
      maxEntries: 2,
      now: () => nowMs,
    });

    // Two distinct hosts in the same IPv6 /64 share one bucket
    expect(limiter.consume('2001:db8:abcd:1234::1').allowed).toBe(true);
    expect(limiter.consume('2001:db8:abcd:1234::ffff').allowed).toBe(true);
    expect(limiter.consume('2001:db8:abcd:1234::99').allowed).toBe(false);
    expect(limiter.size()).toBe(1);

    // Bounded capacity evicts oldest bucket rather than growing unbounded
    expect(limiter.consume('198.51.100.1').allowed).toBe(true);
    expect(limiter.size()).toBe(2);
    expect(limiter.consume('198.51.100.2').allowed).toBe(true);
    expect(limiter.size()).toBe(2);

    const joinLimiter = createRoomJoinRateLimiter({
      maxAttempts: 5,
      windowMs: 60_000,
      maxEntries: 2,
      now: () => nowMs,
    });
    joinLimiter.recordNotFound('2001:db8:1:2::1');
    joinLimiter.recordNotFound('2001:db8:1:2::2');
    joinLimiter.recordNotFound('2001:db8:1:2::3');
    expect(joinLimiter.consume('2001:db8:1:2::4').allowed).toBe(false);
    joinLimiter.recordNotFound('198.51.100.10');
    joinLimiter.recordNotFound('198.51.100.11');
    expect(joinLimiter.size()).toBe(2);
  });

  test('enforces MAX_CONNECTIONS_PER_IP and frees slots cleanly on disconnect (#172)', async () => {
    const server = await startIsolatedServer(
      { maxConnectionsPerIp: 2 },
      servers,
    );
    const s1 = await createSocketClient(server.baseUrl);
    const s2 = await createSocketClient(server.baseUrl);
    clients.add(s1);
    clients.add(s2);

    await expect(createSocketClient(server.baseUrl)).rejects.toThrow('RATE_LIMITED');

    const serverSocket = server.io.sockets.sockets.get(s1.id);
    const serverDisconnected = new Promise((resolve) => {
      if (!serverSocket || !serverSocket.connected) {
        resolve();
        return;
      }
      serverSocket.once('disconnect', () => setImmediate(resolve));
    });
    s1.disconnect();
    clients.delete(s1);
    await serverDisconnected;

    const s3 = await createSocketClient(server.baseUrl);
    clients.add(s3);
    expect(s3.connected).toBe(true);
  });

  test('rate-limits nearby:list, nearby:visibility, ice:get, signal:forward, and key events across reconnects (#172)', async () => {
    const server = await startIsolatedServer(
      {
        roomJoinRateLimitMax: 2,
        nearbyListRateLimitMax: 1,
        nearbyVisibilityRateLimitMax: 1,
        iceGetRateLimitMax: 1,
        signalForwardRateLimitMax: 1,
      },
      servers,
    );
    const creator = await createSocketClient(server.baseUrl);
    clients.add(creator);

    const keyPair = await crypto.subtle.generateKey(
      { name: 'ECDH', namedCurve: 'P-256' },
      true,
      ['deriveBits'],
    );
    const jwk = await crypto.subtle.exportKey('jwk', keyPair.publicKey);
    const creatorPublicKeyJwk = { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y };

    const createdPromise = waitForEvent(creator, 'room:created');
    creator.emit('room:create', { creatorPublicKeyJwk });
    const created = await createdPromise;

    // nearby:list limit
    const firstList = waitForEvent(creator, 'nearby:list');
    creator.emit('nearby:list', {});
    await firstList;
    const blockedList = waitForEvent(creator, 'room:error');
    creator.emit('nearby:list', {});
    expect((await blockedList).code).toBe('RATE_LIMITED');

    // nearby:visibility limit
    const firstVis = waitForEvent(creator, 'nearby:visibility');
    creator.emit('nearby:visibility', {
      roomId: created.roomId,
      discoverable: true,
      creatorPublicKeyJwk,
    });
    await firstVis;
    const blockedVis = waitForEvent(creator, 'room:error');
    creator.emit('nearby:visibility', {
      roomId: created.roomId,
      discoverable: false,
    });
    expect((await blockedVis).code).toBe('RATE_LIMITED');

    // ice:get limit
    const firstIce = waitForEvent(creator, 'ice:credentials');
    creator.emit('ice:get', { roomId: created.roomId });
    await firstIce;
    const blockedIce = waitForEvent(creator, 'room:error');
    creator.emit('ice:get', { roomId: created.roomId });
    expect((await blockedIce).code).toBe('RATE_LIMITED');

    // signal:forward limit
    const firstSig = waitForEvent(creator, 'room:error');
    creator.emit('signal:forward', {
      roomId: created.roomId,
      signalData: { type: 'offer', sdp: 'v=0' },
    });
    expect((await firstSig).code).toBe('PEER_UNAVAILABLE');
    const blockedSig = waitForEvent(creator, 'room:error');
    creator.emit('signal:forward', {
      roomId: created.roomId,
      signalData: { type: 'offer', sdp: 'v=0' },
    });
    expect((await blockedSig).code).toBe('RATE_LIMITED');

    // keyEventRateLimiter persists across reconnects
    for (let i = 0; i < 2; i += 1) {
      const rekeyed = waitForEvent(creator, 'room:rekeyed');
      creator.emit('room:rekey', {
        roomId: created.roomId,
        creatorPublicKeyJwk,
      });
      await rekeyed;
    }
    const reconnected = await createSocketClient(server.baseUrl);
    clients.add(reconnected);
    const blockedKey = waitForEvent(reconnected, 'room:error');
    reconnected.emit('room:rekey', {
      roomId: created.roomId,
      creatorPublicKeyJwk,
    });
    expect((await blockedKey).code).toBe('RATE_LIMITED');
  });

  test('returns SERVER_BUSY on nearby:join when room creatorPublicKeyJwk is missing during rekey (#172)', async () => {
    const server = await startIsolatedServer({}, servers);
    const creator = await createSocketClient(server.baseUrl);
    const joiner = await createSocketClient(server.baseUrl);
    clients.add(creator);
    clients.add(joiner);

    const keyPair = await crypto.subtle.generateKey(
      { name: 'ECDH', namedCurve: 'P-256' },
      true,
      ['deriveBits'],
    );
    const jwk = await crypto.subtle.exportKey('jwk', keyPair.publicKey);
    const pubJwk = { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y };

    const createdPromise = waitForEvent(creator, 'room:created');
    creator.emit('room:create', { creatorPublicKeyJwk: pubJwk });
    const created = await createdPromise;

    const visPromise = waitForEvent(creator, 'nearby:visibility');
    creator.emit('nearby:visibility', {
      roomId: created.roomId,
      discoverable: true,
      creatorPublicKeyJwk: pubJwk,
    });
    await visPromise;

    // Simulate transient rekey state where creatorPublicKeyJwk was cleared
    server.activeRooms.get(created.roomId).creatorPublicKeyJwk = null;

    const busyError = waitForEvent(joiner, 'room:error');
    joiner.emit('nearby:join', {
      roomId: created.roomId,
      joinerPublicKeyJwk: pubJwk,
    });
    expect((await busyError).code).toBe('SERVER_BUSY');
  });
});
