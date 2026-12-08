import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, test } from 'vitest';
import { createSafeLogger } from '../src/logger.js';
import { createRoomJoinRateLimiter } from '../src/rate-limit.js';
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

describe('createRoomJoinRateLimiter', () => {
  test('enforces per-IP attempts, window expiry, failed-probe cooldown, success reset, purge, and clear', () => {
    let nowMs = 1_700_000_000_000;
    const limiter = createRoomJoinRateLimiter({
      maxAttempts: 4,
      windowMs: 10_000,
      failedProbeThreshold: 2,
      failedProbeCooldownMs: 30_000,
      now: () => nowMs,
    });

    // Normal per-IP budget within window
    expect(limiter.consume('198.51.100.1')).toMatchObject({
      allowed: true,
      remaining: 3,
      cooldownActive: false,
    });
    expect(limiter.consume('198.51.100.1')).toMatchObject({
      allowed: true,
      remaining: 2,
      cooldownActive: false,
    });
    // Independent IP has fresh budget
    expect(limiter.consume('198.51.100.2')).toMatchObject({
      allowed: true,
      remaining: 3,
    });

    // Two failed ROOM_NOT_FOUND probes trigger temporary 30s cooldown
    expect(limiter.recordNotFound('198.51.100.1')).toMatchObject({
      notFoundCount: 1,
      cooldownTriggered: false,
    });
    expect(limiter.recordNotFound('198.51.100.1')).toMatchObject({
      notFoundCount: 2,
      cooldownTriggered: true,
      cooldownUntil: nowMs + 30_000,
    });

    // Subsequent consume rejects with cooldown even after 10s attempt window expires
    nowMs += 15_000;
    expect(limiter.consume('198.51.100.1')).toMatchObject({
      allowed: false,
      reason: 'cooldown',
      cooldownActive: true,
    });

    // Purge cleans up expired IP 2 bucket, retains IP 1 bucket still in cooldown
    expect(limiter.purgeExpired()).toBe(1);
    expect(limiter.size()).toBe(1);

    // After 30s cooldown ends, attempts work again
    nowMs += 20_000;
    expect(limiter.consume('198.51.100.1')).toMatchObject({
      allowed: true,
      cooldownActive: false,
    });

    // recordSuccess resets consecutive failed probe streak without resetting total attempt budget
    expect(limiter.recordNotFound('198.51.100.1').notFoundCount).toBe(1);
    limiter.recordSuccess('198.51.100.1');
    expect(limiter.recordNotFound('198.51.100.1').notFoundCount).toBe(1);

    // Exhausting maxAttempts rejects with rate_limit
    expect(limiter.consume('198.51.100.1').allowed).toBe(true);
    expect(limiter.consume('198.51.100.1').allowed).toBe(true);
    expect(limiter.consume('198.51.100.1').allowed).toBe(true);
    expect(limiter.consume('198.51.100.1')).toMatchObject({
      allowed: false,
      reason: 'rate_limit',
    });

    limiter.clear();
    expect(limiter.size()).toBe(0);
  });
});

describe('Socket.IO room:join rate limiting and brute-force throttling (#147)', () => {
  test('enforces per-IP room:join rate limiting before room validation, honors TRUST_PROXY, and logs no client IPs', async () => {
    let nowMs = 1_700_000_000_000;
    const logs = [];
    const logger = createSafeLogger({ sink: (msg) => logs.push(msg) });
    const server = await startIsolatedServer(
      {
        requireRoomAuth: true,
        trustProxy: 1,
        roomJoinRateLimitMax: 2,
        roomJoinRateLimitWindowMs: 10_000,
        roomJoinFailedProbeMax: 10,
        roomJoinFailedProbeCooldownMs: 60_000,
        logger,
        now: () => nowMs,
      },
      servers,
    );

    const creator = await createSocketClient(server.baseUrl, {
      extraHeaders: { 'x-forwarded-for': '198.51.100.1' },
    });
    const probeA = await createSocketClient(server.baseUrl, {
      extraHeaders: { 'x-forwarded-for': '203.0.113.10' },
    });
    const probeB = await createSocketClient(server.baseUrl, {
      extraHeaders: { 'x-forwarded-for': '203.0.113.11' },
    });
    clients.add(creator);
    clients.add(probeA);
    clients.add(probeB);

    const auth = deriveRoomAuthFromMasterSecret(randomBytes(32));
    const createdPromise = waitForEvent(creator, 'room:created');
    creator.emit('room:create', { authVerifier: auth.authVerifier });
    const { roomId } = await createdPromise;
    const missingRoomId = roomId === 'K2222' ? 'K2223' : 'K2222';

    // Attempts 1 & 2 from 203.0.113.10 consume join quota
    const err1 = waitForEvent(probeA, 'room:error');
    probeA.emit('room:join', {
      roomId: missingRoomId,
      authToken: auth.authToken,
    });
    expect(await err1).toMatchObject({ code: 'ROOM_NOT_FOUND', roomId: missingRoomId });

    const err2 = waitForEvent(probeA, 'room:error');
    probeA.emit('room:join', {
      roomId: missingRoomId,
      authToken: auth.authToken,
    });
    expect(await err2).toMatchObject({ code: 'ROOM_NOT_FOUND', roomId: missingRoomId });

    // Attempt 3 fails with RATE_LIMITED even when payload is malformed (oracle prevention + precedence #1)
    const err3 = waitForEvent(probeA, 'room:error');
    probeA.emit('room:join', { bad: true });
    expect(await err3).toMatchObject({ code: 'RATE_LIMITED' });
    expect((await err3).roomId).toBeUndefined();

    // Separate forwarded IP 203.0.113.11 has independent quota and joins cleanly
    const joinedPromise = waitForEvent(probeB, 'room:joined');
    probeB.emit('room:join', { roomId, authToken: auth.authToken });
    expect(await joinedPromise).toMatchObject({ roomId });

    // Advancing past window + sweeping purges expired buckets and restores quota for 203.0.113.10
    nowMs += 10_500;
    server.sweepExpiredRooms();
    const afterExpiry = waitForEvent(probeA, 'room:error');
    probeA.emit('room:join', {
      roomId: missingRoomId,
      authToken: auth.authToken,
    });
    expect(await afterExpiry).toMatchObject({ code: 'ROOM_NOT_FOUND' });

    expect(server.roomJoinRateLimiter.size()).toBeGreaterThan(0);
    await server.close();
    expect(server.roomJoinRateLimiter.size()).toBe(0);

    const logText = logs.join('\n');
    expect(logText).not.toContain('203.0.113.10');
    expect(logText).not.toContain('203.0.113.11');
    expect(logText).not.toContain('198.51.100.1');
  });

  test('triggers temporary cooldown after repeated ROOM_NOT_FOUND probes and honors TRUST_PROXY=false', async () => {
    let nowMs = 1_700_000_000_000;
    const server = await startIsolatedServer(
      {
        requireRoomAuth: true,
        trustProxy: false,
        roomJoinRateLimitMax: 20,
        roomJoinRateLimitWindowMs: 10_000,
        roomJoinFailedProbeMax: 2,
        roomJoinFailedProbeCooldownMs: 30_000,
        now: () => nowMs,
      },
      servers,
    );

    const creator = await createSocketClient(server.baseUrl, {
      extraHeaders: { 'x-forwarded-for': '198.51.100.1' },
    });
    const scanner1 = await createSocketClient(server.baseUrl, {
      extraHeaders: { 'x-forwarded-for': '203.0.113.50' },
    });
    const scanner2 = await createSocketClient(server.baseUrl, {
      extraHeaders: { 'x-forwarded-for': '203.0.113.51' },
    });
    clients.add(creator);
    clients.add(scanner1);
    clients.add(scanner2);

    const auth = deriveRoomAuthFromMasterSecret(randomBytes(32));
    const createdPromise = waitForEvent(creator, 'room:created');
    creator.emit('room:create', { authVerifier: auth.authVerifier });
    const { roomId } = await createdPromise;
    const missingRoomId = roomId === 'K2222' ? 'K2223' : 'K2222';

    // Two failed probes across spoofed headers share 127.0.0.1 when trustProxy=false
    const p1 = waitForEvent(scanner1, 'room:error');
    scanner1.emit('room:join', { roomId: missingRoomId, authToken: auth.authToken });
    expect((await p1).code).toBe('ROOM_NOT_FOUND');

    const p2 = waitForEvent(scanner2, 'room:error');
    scanner2.emit('room:join', { roomId: missingRoomId, authToken: auth.authToken });
    expect((await p2).code).toBe('ROOM_NOT_FOUND');

    // Attempt 3 is blocked by cooldown even for valid active roomId and despite maxAttempts=20
    const blocked = waitForEvent(scanner2, 'room:error');
    scanner2.emit('room:join', { roomId, authToken: auth.authToken });
    expect(await blocked).toMatchObject({ code: 'RATE_LIMITED' });

    // Cooldown remains active past normal 10s window
    nowMs += 15_000;
    const stillBlocked = waitForEvent(scanner1, 'room:error');
    scanner1.emit('room:join', { roomId, authToken: auth.authToken });
    expect(await stillBlocked).toMatchObject({ code: 'RATE_LIMITED' });

    // Advancing past 30s cooldown restores join access
    nowMs += 20_000;
    const joinedAfterCooldown = waitForEvent(scanner2, 'room:joined');
    scanner2.emit('room:join', { roomId, authToken: auth.authToken });
    expect(await joinedAfterCooldown).toMatchObject({ roomId });
  });
});
