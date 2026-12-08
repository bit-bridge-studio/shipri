import { randomBytes, webcrypto } from 'node:crypto';
import { afterEach, describe, expect, test } from 'vitest';
import { createSafeLogger } from '../src/logger.js';
import {
  createNetworkGroupResolver,
  normalizeNetworkPrefix,
  sanitizePublicKeyJwk,
} from '../src/nearby.js';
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

function waitForMatchingEvent(
  socket,
  eventName,
  predicate,
  timeoutMs = 1_500,
) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(eventName, handleEvent);
      reject(new Error(`Timed out waiting for matching ${eventName}`));
    }, timeoutMs);

    function handleEvent(payload) {
      if (!predicate(payload)) {
        return;
      }

      clearTimeout(timer);
      socket.off(eventName, handleEvent);
      resolve(payload);
    }

    socket.on(eventName, handleEvent);
  });
}

function expectNoEvent(socket, eventName, timeoutMs = 150) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(eventName, handleEvent);
      resolve();
    }, timeoutMs);

    function handleEvent(payload) {
      clearTimeout(timer);
      socket.off(eventName, handleEvent);
      reject(
        new Error(
          `Unexpected ${eventName} event received: ${JSON.stringify(payload)}`,
        ),
      );
    }

    socket.on(eventName, handleEvent);
  });
}

async function generateTestEcdhPublicJwk() {
  const keyPair = await webcrypto.subtle.generateKey(
    { name: 'ECDH', namedCurve: 'P-256' },
    true,
    ['deriveBits'],
  );
  return webcrypto.subtle.exportKey('jwk', keyPair.publicKey);
}

function makeFakeP256Jwk(seedByte = 0x11) {
  const x = Buffer.alloc(32, seedByte).toString('base64url');
  const y = Buffer.alloc(32, seedByte + 1).toString('base64url');
  return {
    kty: 'EC',
    crv: 'P-256',
    x,
    y,
  };
}

afterEach(async () => {
  closeSocketClients(...clients);
  clients.clear();

  await closeIsolatedServers(servers);
});

describe('normalizeNetworkPrefix, createNetworkGroupResolver, and sanitizePublicKeyJwk', () => {
  test('normalizes IPv4, IPv4-mapped IPv6, and IPv6 /64 prefixes consistently', () => {
    expect(normalizeNetworkPrefix(' 198.51.100.10 ')).toBe('198.51.100.10');
    expect(normalizeNetworkPrefix('::ffff:198.51.100.10')).toBe('198.51.100.10');
    expect(normalizeNetworkPrefix('::FFFF:198.51.100.10')).toBe('198.51.100.10');
    expect(normalizeNetworkPrefix('::ffff:c633:640a')).toBe('198.51.100.10');

    expect(normalizeNetworkPrefix('2001:db8:85a3:0:1111::1')).toBe(
      '2001:0db8:85a3:0000::/64',
    );
    expect(normalizeNetworkPrefix('2001:0db8:85a3:0000:ffff::abcd%en0')).toBe(
      '2001:0db8:85a3:0000::/64',
    );
    expect(normalizeNetworkPrefix('2001:db8:85a3:1:1111::1')).toBe(
      '2001:0db8:85a3:0001::/64',
    );

    expect(normalizeNetworkPrefix('unknown')).toBeNull();
    expect(normalizeNetworkPrefix('')).toBeNull();
    expect(normalizeNetworkPrefix('not-an-ip')).toBeNull();
  });

  test('computes deterministic base64url HMAC-SHA256 groupIds per resolver salt', () => {
    const resolverA = createNetworkGroupResolver();
    const resolverB = createNetworkGroupResolver();

    const g1 = resolverA.resolveGroupId('2001:db8:85a3:0:1111::1');
    const g2 = resolverA.resolveGroupId('2001:0db8:85a3:0000:9999::2');
    const gDifferentSubnet = resolverA.resolveGroupId('2001:db8:85a3:1:1111::1');
    const gOtherSalt = resolverB.resolveGroupId('2001:db8:85a3:0:1111::1');

    expect(g1).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(g2).toBe(g1);
    expect(gDifferentSubnet).not.toBe(g1);
    expect(gOtherSalt).not.toBe(g1);
    expect(resolverA.resolveGroupId('unknown')).toBeNull();
  });

  test('sanitizes valid ECDH P-256 public JWKs and rejects malformed or private JWKs', async () => {
    const exported = await generateTestEcdhPublicJwk();
    const clean = sanitizePublicKeyJwk(exported);
    expect(clean).toEqual({
      kty: 'EC',
      crv: 'P-256',
      x: exported.x,
      y: exported.y,
    });

    const minimal = makeFakeP256Jwk(0x22);
    expect(sanitizePublicKeyJwk(minimal)).toEqual(minimal);

    // Rejects private key field `d`
    expect(
      sanitizePublicKeyJwk({
        ...minimal,
        d: Buffer.alloc(32, 0x99).toString('base64url'),
      }),
    ).toBeNull();
    // Rejects wrong curve / key type / lengths / extra properties
    expect(sanitizePublicKeyJwk({ ...minimal, crv: 'P-384' })).toBeNull();
    expect(sanitizePublicKeyJwk({ ...minimal, kty: 'OKP' })).toBeNull();
    expect(sanitizePublicKeyJwk({ ...minimal, x: 'short' })).toBeNull();
    expect(
      sanitizePublicKeyJwk({ ...minimal, unexpected: 'value' }),
    ).toBeNull();
    expect(sanitizePublicKeyJwk(null)).toBeNull();
  });
});

describe('Nearby local-network room discovery signaling (#136)', () => {
  test('defaults rooms to hidden, toggles visibility, broadcasts to same IPv4 or IPv6 /64 group, and isolates other groups', async () => {
    const logs = [];
    const logger = createSafeLogger({ sink: (msg) => logs.push(msg) });
    const server = await startIsolatedServer(
      {
        requireRoomAuth: true,
        trustProxy: 1,
        logger,
      },
      servers,
    );

    const creator = await createSocketClient(server.baseUrl, {
      extraHeaders: { 'x-forwarded-for': '203.0.113.10' },
    });
    const sameRouterPeer = await createSocketClient(server.baseUrl, {
      extraHeaders: { 'x-forwarded-for': '203.0.113.10' },
    });
    const otherRouterPeer = await createSocketClient(server.baseUrl, {
      extraHeaders: { 'x-forwarded-for': '203.0.113.99' },
    });
    const ipv6Creator = await createSocketClient(server.baseUrl, {
      extraHeaders: { 'x-forwarded-for': '2001:db8:abcd:0001::10' },
    });
    const ipv6SameSlash64Peer = await createSocketClient(server.baseUrl, {
      extraHeaders: { 'x-forwarded-for': '2001:db8:abcd:0001:5555::20' },
    });
    const ipv6OtherSlash64Peer = await createSocketClient(server.baseUrl, {
      extraHeaders: { 'x-forwarded-for': '2001:db8:abcd:0002::10' },
    });

    for (const c of [
      creator,
      sameRouterPeer,
      otherRouterPeer,
      ipv6Creator,
      ipv6SameSlash64Peer,
      ipv6OtherSlash64Peer,
    ]) {
      clients.add(c);
    }

    const auth = deriveRoomAuthFromMasterSecret(randomBytes(32));
    const createdPromise = waitForEvent(creator, 'room:created');
    creator.emit('room:create', { authVerifier: auth.authVerifier });
    const { roomId } = await createdPromise;

    // Default hidden on nearby:list
    const initialListPromise = waitForEvent(sameRouterPeer, 'nearby:list');
    sameRouterPeer.emit('nearby:list');
    expect(await initialListPromise).toEqual({ rooms: [] });

    const creatorJwk = await generateTestEcdhPublicJwk();
    const visibilityAckPromise = waitForEvent(creator, 'nearby:visibility');
    const sameGroupBroadcastPromise = waitForMatchingEvent(
      sameRouterPeer,
      'nearby:list',
      (payload) => payload.rooms.length === 1,
    );
    const noOtherBroadcast = expectNoEvent(otherRouterPeer, 'nearby:list');

    creator.emit('nearby:visibility', {
      roomId,
      discoverable: true,
      creatorPublicKeyJwk: creatorJwk,
    });

    expect(await visibilityAckPromise).toEqual({
      roomId,
      discoverable: true,
    });

    const broadcast = await sameGroupBroadcastPromise;
    expect(broadcast.rooms).toHaveLength(1);
    expect(broadcast.rooms[0]).toMatchObject({
      roomId,
      creatorPublicKeyJwk: {
        kty: 'EC',
        crv: 'P-256',
        x: creatorJwk.x,
        y: creatorJwk.y,
      },
    });
    expect(typeof broadcast.rooms[0].createdAt).toBe('number');
    expect(typeof broadcast.rooms[0].expiresAt).toBe('number');

    await noOtherBroadcast;

    const otherListPromise = waitForEvent(otherRouterPeer, 'nearby:list');
    otherRouterPeer.emit('nearby:list');
    expect(await otherListPromise).toEqual({ rooms: [] });

    // IPv6 /64 matching works across different host suffixes in same /64 and isolates different /64
    const v6Auth = deriveRoomAuthFromMasterSecret(randomBytes(32));
    const v6CreatedPromise = waitForEvent(ipv6Creator, 'room:created');
    ipv6Creator.emit('room:create', { authVerifier: v6Auth.authVerifier });
    const { roomId: v6RoomId } = await v6CreatedPromise;

    const v6Jwk = makeFakeP256Jwk(0x33);
    const v6BroadcastPromise = waitForMatchingEvent(
      ipv6SameSlash64Peer,
      'nearby:list',
      (payload) => payload.rooms.some((r) => r.roomId === v6RoomId),
    );
    const noV6OtherBroadcast = expectNoEvent(
      ipv6OtherSlash64Peer,
      'nearby:list',
    );
    ipv6Creator.emit('nearby:visibility', {
      roomId: v6RoomId,
      discoverable: true,
      creatorPublicKeyJwk: v6Jwk,
    });
    expect((await v6BroadcastPromise).rooms[0].roomId).toBe(v6RoomId);
    await noV6OtherBroadcast;

    // Turning visibility off clears from same-group list
    const hideAckPromise = waitForEvent(creator, 'nearby:visibility');
    const hideBroadcastPromise = waitForMatchingEvent(
      sameRouterPeer,
      'nearby:list',
      (payload) => payload.rooms.length === 0,
    );
    creator.emit('nearby:visibility', {
      roomId,
      discoverable: false,
    });
    expect(await hideAckPromise).toEqual({
      roomId,
      discoverable: false,
    });
    expect(await hideBroadcastPromise).toEqual({ rooms: [] });

    // Safe operational logger must never emit client IPs, groupId, or JWK material
    const logText = logs.join('\n');
    expect(logText).not.toContain('203.0.113.10');
    expect(logText).not.toContain('2001:db8:abcd');
    expect(logText).not.toContain(creatorJwk.x);
    expect(logText).not.toContain(v6Jwk.x);
  });

  test('ignores spoofed X-Forwarded-For when TRUST_PROXY is false', async () => {
    const server = await startIsolatedServer(
      {
        requireRoomAuth: true,
        trustProxy: false,
      },
      servers,
    );

    const peer1 = await createSocketClient(server.baseUrl, {
      extraHeaders: { 'x-forwarded-for': '203.0.113.1' },
    });
    const peer2 = await createSocketClient(server.baseUrl, {
      extraHeaders: { 'x-forwarded-for': '198.51.100.77' },
    });
    clients.add(peer1);
    clients.add(peer2);

    const auth = deriveRoomAuthFromMasterSecret(randomBytes(32));
    const createdPromise = waitForEvent(peer1, 'room:created');
    peer1.emit('room:create', { authVerifier: auth.authVerifier });
    const { roomId } = await createdPromise;

    const listBroadcastPromise = waitForMatchingEvent(
      peer2,
      'nearby:list',
      (payload) => payload.rooms.length === 1,
    );
    peer1.emit('nearby:visibility', {
      roomId,
      discoverable: true,
      creatorPublicKeyJwk: makeFakeP256Jwk(0x41),
    });

    // Both clients connect from direct 127.0.0.1 when trustProxy=false
    expect((await listBroadcastPromise).rooms[0].roomId).toBe(roomId);
  });

  test('executes one-click nearby:join, exchanges ephemeral JWKs, hides room, rejects 3rd peer and cross-group joiners', async () => {
    const server = await startIsolatedServer(
      {
        requireRoomAuth: true,
        trustProxy: 1,
      },
      servers,
    );

    const creator = await createSocketClient(server.baseUrl, {
      extraHeaders: { 'x-forwarded-for': '198.51.100.50' },
    });
    const sameNetworkJoiner = await createSocketClient(server.baseUrl, {
      extraHeaders: { 'x-forwarded-for': '198.51.100.50' },
    });
    const thirdSameNetworkPeer = await createSocketClient(server.baseUrl, {
      extraHeaders: { 'x-forwarded-for': '198.51.100.50' },
    });
    const outsiderPeer = await createSocketClient(server.baseUrl, {
      extraHeaders: { 'x-forwarded-for': '203.0.113.88' },
    });
    clients.add(creator);
    clients.add(sameNetworkJoiner);
    clients.add(thirdSameNetworkPeer);
    clients.add(outsiderPeer);

    const auth = deriveRoomAuthFromMasterSecret(randomBytes(32));
    const createdPromise = waitForEvent(creator, 'room:created');
    creator.emit('room:create', { authVerifier: auth.authVerifier });
    const { roomId } = await createdPromise;

    const creatorJwk = await generateTestEcdhPublicJwk();
    const joinerJwk = await generateTestEcdhPublicJwk();

    const visiblePromise = waitForMatchingEvent(
      sameNetworkJoiner,
      'nearby:list',
      (payload) => payload.rooms.length === 1,
    );
    creator.emit('nearby:visibility', {
      roomId,
      discoverable: true,
      creatorPublicKeyJwk: creatorJwk,
    });
    await visiblePromise;

    // Cross-group socket gets UNAUTHORIZED
    const outsiderErrorPromise = waitForEvent(outsiderPeer, 'room:error');
    outsiderPeer.emit('nearby:join', {
      roomId,
      joinerPublicKeyJwk: joinerJwk,
    });
    expect(await outsiderErrorPromise).toMatchObject({
      roomId,
      code: 'UNAUTHORIZED',
    });

    // Non-creator cannot toggle visibility
    const nonMemberVisibilityError = waitForEvent(
      sameNetworkJoiner,
      'room:error',
    );
    sameNetworkJoiner.emit('nearby:visibility', {
      roomId,
      discoverable: false,
    });
    expect(await nonMemberVisibilityError).toMatchObject({
      roomId,
      code: 'UNAUTHORIZED',
    });

    // Same-network joiner performs one-click nearby:join without authToken
    const joinedPromise = waitForEvent(sameNetworkJoiner, 'room:joined');
    const creatorPeerJoinedPromise = waitForEvent(creator, 'peer:joined');
    const creatorHiddenPromise = waitForEvent(creator, 'nearby:visibility');
    const observerClearedPromise = waitForMatchingEvent(
      thirdSameNetworkPeer,
      'nearby:list',
      (payload) => payload.rooms.length === 0,
    );

    sameNetworkJoiner.emit('nearby:join', {
      roomId,
      joinerPublicKeyJwk: joinerJwk,
    });

    const joined = await joinedPromise;
    expect(joined).toMatchObject({
      roomId,
      negotiationDuty: 'answerer',
      creatorPublicKeyJwk: {
        kty: 'EC',
        crv: 'P-256',
        x: creatorJwk.x,
        y: creatorJwk.y,
      },
    });
    expect(joined.peerId).toMatch(/^peer-[a-f0-9]{16}$/);

    expect(await creatorPeerJoinedPromise).toEqual({
      roomId,
      peerId: joined.peerId,
      joinerPublicKeyJwk: {
        kty: 'EC',
        crv: 'P-256',
        x: joinerJwk.x,
        y: joinerJwk.y,
      },
    });
    expect(await creatorHiddenPromise).toEqual({
      roomId,
      discoverable: false,
    });
    expect(await observerClearedPromise).toEqual({ rooms: [] });

    // Third peer in same group receives ROOM_FULL; creator cannot re-enable visibility while full
    const thirdErrorPromise = waitForEvent(thirdSameNetworkPeer, 'room:error');
    thirdSameNetworkPeer.emit('nearby:join', {
      roomId,
      joinerPublicKeyJwk: makeFakeP256Jwk(0x55),
    });
    expect(await thirdErrorPromise).toMatchObject({
      roomId,
      code: 'ROOM_FULL',
    });

    const fullVisibilityError = waitForEvent(creator, 'room:error');
    creator.emit('nearby:visibility', {
      roomId,
      discoverable: true,
      creatorPublicKeyJwk: creatorJwk,
    });
    expect(await fullVisibilityError).toMatchObject({
      roomId,
      code: 'ROOM_FULL',
    });
  });

  test('hides discoverable rooms when creator leaves, disconnects, expires by TTL, or peer 2 joins via share link', async () => {
    let nowMs = 1_700_000_000_000;
    const server = await startIsolatedServer(
      {
        requireRoomAuth: true,
        trustProxy: 1,
        roomIdleTtlMs: 5_000,
        roomMaxLifetimeMs: 10_000,
        now: () => nowMs,
      },
      servers,
    );

    const observer = await createSocketClient(server.baseUrl, {
      extraHeaders: { 'x-forwarded-for': '192.0.2.10' },
    });
    const c1 = await createSocketClient(server.baseUrl, {
      extraHeaders: { 'x-forwarded-for': '192.0.2.10' },
    });
    const c2 = await createSocketClient(server.baseUrl, {
      extraHeaders: { 'x-forwarded-for': '192.0.2.10' },
    });
    const c3 = await createSocketClient(server.baseUrl, {
      extraHeaders: { 'x-forwarded-for': '192.0.2.10' },
    });
    const linkJoiner = await createSocketClient(server.baseUrl, {
      extraHeaders: { 'x-forwarded-for': '192.0.2.10' },
    });
    clients.add(observer);
    clients.add(c1);
    clients.add(c2);
    clients.add(c3);
    clients.add(linkJoiner);

    // 1. Creator leaves -> broadcast removal
    const auth1 = deriveRoomAuthFromMasterSecret(randomBytes(32));
    c1.emit('room:create', { authVerifier: auth1.authVerifier });
    const { roomId: r1 } = await waitForEvent(c1, 'room:created');
    const waitShow1 = waitForMatchingEvent(
      observer,
      'nearby:list',
      (p) => p.rooms.some((r) => r.roomId === r1),
    );
    c1.emit('nearby:visibility', {
      roomId: r1,
      discoverable: true,
      creatorPublicKeyJwk: makeFakeP256Jwk(0x61),
    });
    await waitShow1;

    const waitHide1 = waitForMatchingEvent(
      observer,
      'nearby:list',
      (p) => p.rooms.length === 0,
    );
    c1.emit('room:leave', { roomId: r1 });
    await waitHide1;

    // 2. Creator disconnects -> broadcast removal
    const auth2 = deriveRoomAuthFromMasterSecret(randomBytes(32));
    c2.emit('room:create', { authVerifier: auth2.authVerifier });
    const { roomId: r2 } = await waitForEvent(c2, 'room:created');
    const waitShow2 = waitForMatchingEvent(
      observer,
      'nearby:list',
      (p) => p.rooms.some((r) => r.roomId === r2),
    );
    c2.emit('nearby:visibility', {
      roomId: r2,
      discoverable: true,
      creatorPublicKeyJwk: makeFakeP256Jwk(0x62),
    });
    await waitShow2;

    const waitHide2 = waitForMatchingEvent(
      observer,
      'nearby:list',
      (p) => p.rooms.length === 0,
    );
    c2.disconnect();
    await waitHide2;

    // 3. Regular room:join hides discoverable room automatically
    const auth3 = deriveRoomAuthFromMasterSecret(randomBytes(32));
    c3.emit('room:create', { authVerifier: auth3.authVerifier });
    const { roomId: r3 } = await waitForEvent(c3, 'room:created');
    const waitShow3 = waitForMatchingEvent(
      observer,
      'nearby:list',
      (p) => p.rooms.some((r) => r.roomId === r3),
    );
    c3.emit('nearby:visibility', {
      roomId: r3,
      discoverable: true,
      creatorPublicKeyJwk: makeFakeP256Jwk(0x63),
    });
    await waitShow3;

    const waitHide3 = waitForMatchingEvent(
      observer,
      'nearby:list',
      (p) => p.rooms.length === 0,
    );
    const c3VisOff = waitForEvent(c3, 'nearby:visibility');
    linkJoiner.emit('room:join', {
      roomId: r3,
      authToken: auth3.authToken,
    });
    await waitForEvent(linkJoiner, 'room:joined');
    expect(await c3VisOff).toEqual({ roomId: r3, discoverable: false });
    await waitHide3;

    // 4. TTL expiry sweeps and removes room from nearby list
    const auth4 = deriveRoomAuthFromMasterSecret(randomBytes(32));
    c1.emit('room:create', { authVerifier: auth4.authVerifier });
    const { roomId: r4 } = await waitForEvent(c1, 'room:created');
    const waitShow4 = waitForMatchingEvent(
      observer,
      'nearby:list',
      (p) => p.rooms.some((r) => r.roomId === r4),
    );
    c1.emit('nearby:visibility', {
      roomId: r4,
      discoverable: true,
      creatorPublicKeyJwk: makeFakeP256Jwk(0x64),
    });
    await waitShow4;

    nowMs += 6_000;
    const waitHide4 = waitForMatchingEvent(
      observer,
      'nearby:list',
      (p) => p.rooms.length === 0,
    );
    server.sweepExpiredRooms();
    await waitHide4;
  });

  test('enforces per-group discoverable room cap, per-IP nearby:join rate limit, and payload validation', async () => {
    let nowMs = 1_700_000_000_000;
    const server = await startIsolatedServer(
      {
        requireRoomAuth: true,
        trustProxy: 1,
        nearbyMaxRoomsPerGroup: 2,
        nearbyJoinRateLimitMax: 2,
        nearbyJoinRateLimitWindowMs: 10_000,
        now: () => nowMs,
      },
      servers,
    );

    const creatorA1 = await createSocketClient(server.baseUrl, {
      extraHeaders: { 'x-forwarded-for': '198.51.100.1' },
    });
    const creatorA2 = await createSocketClient(server.baseUrl, {
      extraHeaders: { 'x-forwarded-for': '198.51.100.1' },
    });
    const creatorA3 = await createSocketClient(server.baseUrl, {
      extraHeaders: { 'x-forwarded-for': '198.51.100.1' },
    });
    const creatorB1 = await createSocketClient(server.baseUrl, {
      extraHeaders: { 'x-forwarded-for': '203.0.113.5' },
    });
    const joinAttacker = await createSocketClient(server.baseUrl, {
      extraHeaders: { 'x-forwarded-for': '198.51.100.1' },
    });

    for (const c of [
      creatorA1,
      creatorA2,
      creatorA3,
      creatorB1,
      joinAttacker,
    ]) {
      clients.add(c);
    }

    const createRoomFor = async (socket) => {
      const auth = deriveRoomAuthFromMasterSecret(randomBytes(32));
      const p = waitForEvent(socket, 'room:created');
      socket.emit('room:create', { authVerifier: auth.authVerifier });
      return (await p).roomId;
    };

    const rA1 = await createRoomFor(creatorA1);
    const rA2 = await createRoomFor(creatorA2);
    const rA3 = await createRoomFor(creatorA3);
    const rB1 = await createRoomFor(creatorB1);

    // Payload validation errors
    const invalidVis = waitForEvent(creatorA1, 'room:error');
    creatorA1.emit('nearby:visibility', {
      roomId: rA1,
      discoverable: true,
      creatorPublicKeyJwk: { ...makeFakeP256Jwk(0x70), d: 'secret' },
    });
    expect(await invalidVis).toMatchObject({
      roomId: rA1,
      code: 'INVALID_PAYLOAD',
    });

    const invalidList = waitForEvent(joinAttacker, 'room:error');
    joinAttacker.emit('nearby:list', { extra: true });
    expect(await invalidList).toMatchObject({ code: 'INVALID_PAYLOAD' });

    const invalidRoomIdVis = waitForEvent(creatorA1, 'room:error');
    creatorA1.emit('nearby:visibility', {
      roomId: 'bad-id',
      discoverable: false,
    });
    expect(await invalidRoomIdVis).toMatchObject({ code: 'INVALID_ROOM_ID' });

    // Enable 2 rooms in Group A (hits cap = 2)
    const ack1 = waitForEvent(creatorA1, 'nearby:visibility');
    creatorA1.emit('nearby:visibility', {
      roomId: rA1,
      discoverable: true,
      creatorPublicKeyJwk: makeFakeP256Jwk(0x71),
    });
    await ack1;

    const ack2 = waitForEvent(creatorA2, 'nearby:visibility');
    creatorA2.emit('nearby:visibility', {
      roomId: rA2,
      discoverable: true,
      creatorPublicKeyJwk: makeFakeP256Jwk(0x72),
    });
    await ack2;

    // 3rd room in Group A rejected with SERVER_BUSY
    const capError = waitForEvent(creatorA3, 'room:error');
    creatorA3.emit('nearby:visibility', {
      roomId: rA3,
      discoverable: true,
      creatorPublicKeyJwk: makeFakeP256Jwk(0x73),
    });
    expect(await capError).toMatchObject({
      roomId: rA3,
      code: 'SERVER_BUSY',
    });

    // Separate Group B still succeeds
    const ackB1 = waitForEvent(creatorB1, 'nearby:visibility');
    creatorB1.emit('nearby:visibility', {
      roomId: rB1,
      discoverable: true,
      creatorPublicKeyJwk: makeFakeP256Jwk(0x74),
    });
    expect(await ackB1).toEqual({ roomId: rB1, discoverable: true });

    // Per-IP nearby:join rate limit (max = 2 within 10s)
    const attempt1Err = waitForEvent(joinAttacker, 'room:error');
    joinAttacker.emit('nearby:join', {
      roomId: 'ship-ffff',
      joinerPublicKeyJwk: makeFakeP256Jwk(0x75),
    });
    expect(await attempt1Err).toMatchObject({ code: 'ROOM_NOT_FOUND' });

    const attempt2Err = waitForEvent(joinAttacker, 'room:error');
    joinAttacker.emit('nearby:join', {
      roomId: 'bad-id',
      joinerPublicKeyJwk: makeFakeP256Jwk(0x75),
    });
    expect(await attempt2Err).toMatchObject({ code: 'INVALID_ROOM_ID' });

    // 3rd attempt hits RATE_LIMITED before payload checks
    const attempt3Err = waitForEvent(joinAttacker, 'room:error');
    joinAttacker.emit('nearby:join', { invalid: true });
    expect(await attempt3Err).toMatchObject({ code: 'RATE_LIMITED' });

    // Advancing clock restores quota and allows valid nearby:join
    nowMs += 10_500;
    const joinedAfterReset = waitForEvent(joinAttacker, 'room:joined');
    joinAttacker.emit('nearby:join', {
      roomId: rA1,
      joinerPublicKeyJwk: makeFakeP256Jwk(0x76),
    });
    expect(await joinedAfterReset).toMatchObject({ roomId: rA1 });
  });
});
