import { createServer } from 'node:http';
import cors from 'cors';
import express from 'express';
import { Server } from 'socket.io';
import { getTurnSharedSecret, resolveServerConfig } from './config.js';
import { resolveIceServers } from './ice-service.js';
import { createSafeLogger } from './logger.js';
import {
  createNetworkGroupResolver,
  getNearbyChannelName,
} from './nearby.js';
import {
  createRoomCreateRateLimiter,
  createRoomJoinRateLimiter,
  normalizeRateLimitKey,
  resolveClientIp,
} from './rate-limit.js';
import { verifyAuthToken } from './room-auth.js';
import {
  SIGNAL_DATA_MAX_BYTES,
  allocateUniqueRoomId,
  createRoomError,
  generatePeerId,
  validateIceGetPayload,
  validateKemEnvelope,
  validateNearbyJoinPayload,
  validateNearbyListPayload,
  validateNearbyVisibilityPayload,
  validateRoomCreatePayload,
  validateRoomJoinPayload,
  validateRoomRekeyPayload,
  validateRoomLeavePayload,
  validateSignalForwardPayload,
} from './room-id.js';
import { createRoomStore } from './room-store.js';

function removePeerFromRoom(
  io,
  roomStore,
  logger,
  broadcastNearbyList,
  room,
  peerIndex,
  socket,
  reason,
) {
  const previousNearbyGroupId = room.discoverable ? room.nearbyGroupId : null;
  const { removedPeer, remainingPeer, roomDeleted } = roomStore.removePeer(
    room,
    peerIndex,
  );
  socket.leave(room.roomId);

  if (!roomDeleted && room.ecdhMode) {
    room.creatorPublicKeyJwk = null;
    room.kemPhase = null;
  }

  if (roomDeleted) {
    if (previousNearbyGroupId) {
      broadcastNearbyList(previousNearbyGroupId);
    }
    logger.roomClosed(room.roomId, reason);
    return;
  }

  io.to(remainingPeer.socketId).emit('peer:left', {
    roomId: room.roomId,
    peerId: removedPeer.peerId,
    reason,
  });
}

export function createSignalingServer(options = {}) {
  const config = resolveServerConfig(options);
  const now =
    typeof options?.now === 'function' ? options.now : () => Date.now();
  const logger = options?.logger ?? createSafeLogger();

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);
  app.use((_req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('X-Frame-Options', 'DENY');
    res.set('Referrer-Policy', 'no-referrer');
    res.set(
      'Content-Security-Policy',
      "default-src 'none'; frame-ancestors 'none'",
    );
    next();
  });
  app.use(
    cors({
      origin: config.allowedOrigins,
      methods: ['GET', 'POST'],
    }),
  );

  const httpServer = createServer(app);
  const io = new Server(httpServer, {
    maxHttpBufferSize: SIGNAL_DATA_MAX_BYTES,
    cors: {
      origin: config.allowedOrigins,
      methods: ['GET', 'POST'],
    },
  });

  const roomStore = createRoomStore({
    now,
    roomIdleTtlMs: config.roomIdleTtlMs,
    roomMaxLifetimeMs: config.roomMaxLifetimeMs,
  });
  const rateLimiter = createRoomCreateRateLimiter({
    maxAttempts: config.roomCreateRateLimitMax,
    windowMs: config.roomCreateRateLimitWindowMs,
    maxEntries: config.rateLimitMaxEntries,
    now,
  });
  const nearbyJoinRateLimiter = createRoomCreateRateLimiter({
    maxAttempts: config.nearbyJoinRateLimitMax,
    windowMs: config.nearbyJoinRateLimitWindowMs,
    maxEntries: config.rateLimitMaxEntries,
    now,
  });
  const roomJoinRateLimiter = createRoomJoinRateLimiter({
    maxAttempts: config.roomJoinRateLimitMax,
    windowMs: config.roomJoinRateLimitWindowMs,
    maxEntries: config.rateLimitMaxEntries,
    now,
  });
  const keyEventRateLimiter = createRoomCreateRateLimiter({
    maxAttempts: config.roomJoinRateLimitMax,
    windowMs: config.roomJoinRateLimitWindowMs,
    maxEntries: config.rateLimitMaxEntries,
    now,
  });
  const nearbyListRateLimiter = createRoomCreateRateLimiter({
    maxAttempts: config.nearbyListRateLimitMax,
    windowMs: 60_000,
    maxEntries: config.rateLimitMaxEntries,
    now,
  });
  const nearbyVisibilityRateLimiter = createRoomCreateRateLimiter({
    maxAttempts: config.nearbyVisibilityRateLimitMax,
    windowMs: 60_000,
    maxEntries: config.rateLimitMaxEntries,
    now,
  });
  const iceGetRateLimiter = createRoomCreateRateLimiter({
    maxAttempts: config.iceGetRateLimitMax,
    windowMs: 60_000,
    maxEntries: config.rateLimitMaxEntries,
    now,
  });
  const signalForwardRateLimiter = createRoomCreateRateLimiter({
    maxAttempts: config.signalForwardRateLimitMax,
    windowMs: 60_000,
    maxEntries: config.rateLimitMaxEntries,
    now,
  });
  const connectionsByIp = new Map();
  const networkGroupResolver = createNetworkGroupResolver({
    salt: options?.nearbySalt,
  });
  const { activeRooms, socketRooms } = roomStore;
  const startedAt = now();
  let isShuttingDown = false;
  let closePromise = null;
  let roomsCreatedTotal = 0;
  let roomsExpiredTotal = 0;
  const errorsByCode = Object.create(null);

  function recordErrorMetric(code) {
    const safeCode =
      typeof code === 'string' && /^[A-Z0-9_]{1,64}$/.test(code)
        ? code
        : 'UNKNOWN_ERROR';
    errorsByCode[safeCode] = (errorsByCode[safeCode] ?? 0) + 1;
  }

  function emitRoomError(socket, error) {
    recordErrorMetric(error.code);
    logger.roomError(error.code, error.roomId);
    socket.emit('room:error', error);
  }

  function broadcastNearbyList(groupId) {
    if (!groupId) {
      return;
    }

    io.to(getNearbyChannelName(groupId)).emit('nearby:list', {
      rooms: roomStore.listDiscoverableRoomsByGroup(groupId),
    });
  }

  function notifyExpiredRoom(expiredRoom) {
    if (!expiredRoom) {
      return;
    }

    roomsExpiredTotal += 1;
    recordErrorMetric('ROOM_NOT_FOUND');

    const expiryError = createRoomError(
      'ROOM_NOT_FOUND',
      'Room does not exist or has expired.',
      expiredRoom.roomId,
    );

    for (const peer of expiredRoom.peers) {
      const peerSocket = io.sockets.sockets.get(peer.socketId);
      if (peerSocket) {
        peerSocket.leave(expiredRoom.roomId);
        peerSocket.emit('room:error', expiryError);
      }
    }

    if (expiredRoom.discoverable && expiredRoom.nearbyGroupId) {
      broadcastNearbyList(expiredRoom.nearbyGroupId);
    }

    logger.roomExpired(expiredRoom.roomId);
  }

  function sweepExpiredRooms() {
    const expiredRooms = roomStore.purgeExpiredRooms();
    for (const expiredRoom of expiredRooms) {
      notifyExpiredRoom(expiredRoom);
    }
    rateLimiter.purgeExpired();
    nearbyJoinRateLimiter.purgeExpired();
    roomJoinRateLimiter.purgeExpired();
    keyEventRateLimiter.purgeExpired();
    nearbyListRateLimiter.purgeExpired();
    nearbyVisibilityRateLimiter.purgeExpired();
    iceGetRateLimiter.purgeExpired();
    signalForwardRateLimiter.purgeExpired();
    return expiredRooms.length;
  }

  function resolveActiveRoom(roomId) {
    const { room, expiredRoom } = roomStore.getActiveRoom(roomId);
    if (expiredRoom) {
      notifyExpiredRoom(expiredRoom);
    }
    return room;
  }

  function hasLiveSocketMembership(socketId) {
    const membership = roomStore.findSocketMembership(socketId);
    if (!membership) {
      return false;
    }

    if (roomStore.isRoomExpired(membership.room)) {
      const expiredRoom = roomStore.expireRoom(membership.room.roomId);
      notifyExpiredRoom(expiredRoom);
      return false;
    }

    return true;
  }

  const cleanupTimer = setInterval(
    sweepExpiredRooms,
    config.roomCleanupIntervalMs,
  );
  if (typeof cleanupTimer.unref === 'function') {
    cleanupTimer.unref();
  }

  function getReadinessStatus() {
    if (isShuttingDown) {
      return {
        ready: false,
        status: 'not_ready',
      };
    }

    const iceCheck = resolveIceServers({
      stunUrls: config.stunUrls,
      turnUrls: config.turnUrls,
      turnSharedSecret: getTurnSharedSecret(config),
      turnCredentialTtlSeconds: config.turnCredentialTtlSeconds,
      requireTurn: config.requireTurn,
      now,
    });
    if (!iceCheck.ok) {
      return {
        ready: false,
        status: 'not_ready',
      };
    }

    return {
      ready: true,
      status: 'ready',
      roomsCount: roomStore.size(),
      maxRooms: config.maxRooms,
    };
  }

  function getOperationalMetrics() {
    const elapsedMs = Math.max(0, now() - startedAt);
    return {
      status: isShuttingDown ? 'shutting_down' : 'ok',
      uptimeSeconds: Math.floor(elapsedMs / 1000),
      activeRoomsCount: roomStore.size(),
      maxRooms: config.maxRooms,
      roomsCreatedTotal,
      roomsExpiredTotal,
      errorsByCode: { ...errorsByCode },
    };
  }

  app.get('/health', (_req, res) => {
    sweepExpiredRooms();
    res.set('Cache-Control', 'no-store');
    res.status(200).json({
      status: 'ok',
      roomsCount: roomStore.size(),
    });
  });

  app.get('/ready', (_req, res) => {
    sweepExpiredRooms();
    res.set('Cache-Control', 'no-store');
    const readiness = getReadinessStatus();
    if (!readiness.ready) {
      res.status(503).json({ status: 'not_ready' });
      return;
    }
    res.status(200).json({
      status: readiness.status,
      roomsCount: readiness.roomsCount,
      maxRooms: readiness.maxRooms,
    });
  });

  app.get('/metrics', (_req, res) => {
    sweepExpiredRooms();
    res.set('Cache-Control', 'no-store');
    res.status(200).json(getOperationalMetrics());
  });

  io.use((socket, next) => {
    const ipKey = normalizeRateLimitKey(
      resolveClientIp(socket, config.trustProxy),
    );
    if ((connectionsByIp.get(ipKey) ?? 0) >= config.maxConnectionsPerIp) {
      recordErrorMetric('RATE_LIMITED');
      return next(new Error('RATE_LIMITED'));
    }
    return next();
  });

  io.on('connection', (socket) => {
    const socketClientIp = resolveClientIp(socket, config.trustProxy);
    const socketClientIpKey = normalizeRateLimitKey(socketClientIp);
    const currentIpConnections = connectionsByIp.get(socketClientIpKey) ?? 0;
    if (currentIpConnections >= config.maxConnectionsPerIp) {
      emitRoomError(
        socket,
        createRoomError(
          'RATE_LIMITED',
          'Too many concurrent connections from this IP.',
        ),
      );
      socket.disconnect(true);
      return;
    }
    connectionsByIp.set(socketClientIpKey, currentIpConnections + 1);

    const socketNearbyGroupId =
      networkGroupResolver.resolveGroupId(socketClientIp);
    if (socketNearbyGroupId) {
      socket.join(getNearbyChannelName(socketNearbyGroupId));
    }

    // 1. First peer creates room
    socket.on('room:create', (payload) => {
      const clientIp = resolveClientIp(socket, config.trustProxy);
      const rateLimit = rateLimiter.consume(clientIp);
      if (!rateLimit.allowed) {
        emitRoomError(
          socket,
          createRoomError(
            'RATE_LIMITED',
            'Too many room creation attempts. Try again later.',
          ),
        );
        return;
      }

      const validation = validateRoomCreatePayload(payload, {
        requireRoomAuth: config.requireRoomAuth,
      });
      if (!validation.ok) {
        emitRoomError(socket, validation.error);
        return;
      }

      if (hasLiveSocketMembership(socket.id)) {
        emitRoomError(
          socket,
          createRoomError(
            'UNAUTHORIZED',
            'Socket already belongs to an active room.',
          ),
        );
        return;
      }

      sweepExpiredRooms();
      if (roomStore.size() >= config.maxRooms) {
        emitRoomError(
          socket,
          createRoomError(
            'SERVER_BUSY',
            'Server capacity reached. Try again later.',
          ),
        );
        return;
      }

      let roomId;
      try {
        roomId = allocateUniqueRoomId(activeRooms);
      } catch {
        emitRoomError(
          socket,
          createRoomError(
            'SERVER_BUSY',
            'Server capacity reached. Try again later.',
          ),
        );
        return;
      }

      const peerId = generatePeerId();

      roomStore.createRoom({
        roomId,
        peerId,
        socketId: socket.id,
        authVerifierHash: validation.authVerifierHash ?? null,
        creatorPublicKeyJwk: validation.creatorPublicKeyJwk ?? null,
      });
      roomsCreatedTotal += 1;
      socket.join(roomId);

      logger.roomCreated(roomId);
      socket.emit('room:created', {
        roomId,
        peerId,
        negotiationDuty: 'offerer',
      });
    });

    // 2. Second peer joins room
    socket.on('room:join', (payload) => {
      const rateLimit = roomJoinRateLimiter.consume(socketClientIp);
      if (!rateLimit.allowed) {
        emitRoomError(socket, createRoomError(
          'RATE_LIMITED',
          'Too many room join attempts. Try again later.',
        ));
        return;
      }

      const validation = validateRoomJoinPayload(payload, {
        requireRoomAuth: config.requireRoomAuth,
      });
      if (!validation.ok) {
        emitRoomError(socket, validation.error);
        return;
      }

      const { roomId, authToken, joinerPublicKeyJwk } = validation;
      const room = resolveActiveRoom(roomId);

      if (!room) {
        roomJoinRateLimiter.recordNotFound(socketClientIp);
        emitRoomError(
          socket,
          createRoomError(
            'ROOM_NOT_FOUND',
            'Room does not exist or has expired.',
            roomId,
          ),
        );
        return;
      }

      if (hasLiveSocketMembership(socket.id)) {
        emitRoomError(
          socket,
          createRoomError(
            'UNAUTHORIZED',
            'Socket already belongs to an active room.',
            roomId,
          ),
        );
        return;
      }

      if (room.ecdhMode !== Boolean(joinerPublicKeyJwk)) {
        emitRoomError(socket, createRoomError('INVALID_PAYLOAD', 'Invalid room:join payload.', roomId));
        return;
      }

      if (
        room.authVerifierHash !== null &&
        !verifyAuthToken(authToken, room.authVerifierHash)
      ) {
        emitRoomError(
          socket,
          createRoomError(
            'UNAUTHORIZED',
            'Invalid room authorization token.',
            roomId,
          ),
        );
        return;
      }

      if (room.peers.length >= 2) {
        emitRoomError(
          socket,
          createRoomError(
            'ROOM_FULL',
            'This room is already occupied.',
            roomId,
          ),
        );
        return;
      }

      if (room.ecdhMode && !room.creatorPublicKeyJwk) {
        emitRoomError(socket, createRoomError('SERVER_BUSY', 'Room key is being refreshed.', roomId));
        return;
      }

      const creatorPublicKeyJwk = room.creatorPublicKeyJwk ? { ...room.creatorPublicKeyJwk } : null;
      const existingPeer = room.peers[0];
      const peerId = generatePeerId();
      const previousNearbyGroupId = room.discoverable
        ? roomStore.clearRoomDiscoverable(room, { preserveLastGroup: true })
        : null;

      roomStore.addPeer(room, {
        peerId,
        socketId: socket.id,
      });
      roomJoinRateLimiter.recordSuccess(socketClientIp);
      socket.join(roomId);

      logger.peerJoined(roomId);
      socket.emit('room:joined', {
        roomId,
        peerId,
        negotiationDuty: 'answerer',
        ...(creatorPublicKeyJwk ? { creatorPublicKeyJwk } : {}),
      });

      io.to(existingPeer.socketId).emit('peer:joined', {
        roomId,
        peerId,
        ...(joinerPublicKeyJwk ? { joinerPublicKeyJwk: { ...joinerPublicKeyJwk } } : {}),
      });

      if (previousNearbyGroupId) {
        io.to(existingPeer.socketId).emit('nearby:visibility', {
          roomId,
          discoverable: false,
        });
        broadcastNearbyList(previousNearbyGroupId);
      }
    });

    // Per-IP budget shared by both key-exchange events so reconnects cannot reset it.
    function allowKeyEvent() {
      if (keyEventRateLimiter.consume(socketClientIp).allowed) return true;
      emitRoomError(socket, createRoomError('RATE_LIMITED', 'Too many room key events.'));
      return false;
    }

    // Relay a single offer and response, scoped to this membership pair.
    socket.on('room:kem', (payload) => {
      if (!allowKeyEvent()) return;
      const validation = validateKemEnvelope(payload);
      if (!validation.ok) {
        emitRoomError(socket, validation.error);
        return;
      }
      const { roomId } = validation;
      const room = resolveActiveRoom(roomId);
      const index = room?.peers?.findIndex(peer => peer.socketId === socket.id);
      if (!room?.ecdhMode || room.peers.length !== 2 || index < 0) {
        emitRoomError(socket, createRoomError('UNAUTHORIZED', 'Invalid handshake membership.'));
        return;
      }
      const canonical = (value, length) => typeof value === 'string' &&
        value.length === Math.ceil(length * 4 / 3) &&
        Buffer.from(value, 'base64url').toString('base64url') === value;
      const valid = index === 0
        ? !room.kemPhase && Object.keys(payload).length === 3 && canonical(payload.mlKemPublicKey, 1184)
        : room.kemPhase === 'offered' && Object.keys(payload).length === 4 &&
          canonical(payload.mlKemCipherText, 1088) && canonical(payload.proof, 32);
      if (!valid || payload.scheme !== 'hybrid-p256-mlkem768') {
        emitRoomError(socket, createRoomError('INVALID_PAYLOAD', 'Invalid room:kem payload.', roomId));
        return;
      }
      roomStore.touchRoom(room);
      room.kemPhase = index === 0 ? 'offered' : 'answered';
      io.to(room.peers[1 - index].socketId).emit('room:kem', payload);
    });

    socket.on('room:rekey', (payload) => {
      if (!allowKeyEvent()) return;
      const validation = validateRoomRekeyPayload(payload);
      if (!validation.ok) {
        emitRoomError(socket, validation.error);
        return;
      }
      const room = resolveActiveRoom(validation.roomId);
      if (!room) {
        emitRoomError(socket, createRoomError('ROOM_NOT_FOUND', 'Room does not exist or has expired.', validation.roomId));
        return;
      }
      if (!room.ecdhMode || room.peers.length !== 1 || room.peers[0].socketId !== socket.id) {
        emitRoomError(socket, createRoomError('UNAUTHORIZED', 'Only the waiting creator can rekey this room.', validation.roomId));
        return;
      }
      room.creatorPublicKeyJwk = validation.creatorPublicKeyJwk;
      roomStore.touchRoom(room);
      socket.emit('room:rekeyed', { roomId: validation.roomId });
      if (room.discoverable && room.nearbyGroupId) {
        broadcastNearbyList(room.nearbyGroupId);
      }
    });

    // 2b. Nearby discovery list for the caller's ephemeral network group
    socket.on('nearby:list', (payload) => {
      if (!nearbyListRateLimiter.consume(socketClientIp).allowed) {
        emitRoomError(
          socket,
          createRoomError(
            'RATE_LIMITED',
            'Too many Nearby list requests. Try again later.',
          ),
        );
        return;
      }
      const validation = validateNearbyListPayload(payload);
      if (!validation.ok) {
        emitRoomError(socket, validation.error);
        return;
      }

      sweepExpiredRooms();
      socket.emit('nearby:list', {
        rooms: socketNearbyGroupId
          ? roomStore.listDiscoverableRoomsByGroup(socketNearbyGroupId)
          : [],
      });
    });

    // 2c. Opt-in toggle for Nearby local-network room visibility
    socket.on('nearby:visibility', (payload) => {
      if (!nearbyVisibilityRateLimiter.consume(socketClientIp).allowed) {
        emitRoomError(
          socket,
          createRoomError(
            'RATE_LIMITED',
            'Too many Nearby visibility changes. Try again later.',
          ),
        );
        return;
      }
      const validation = validateNearbyVisibilityPayload(payload);
      if (!validation.ok) {
        emitRoomError(socket, validation.error);
        return;
      }

      const { roomId, discoverable, creatorPublicKeyJwk } = validation;
      const room = resolveActiveRoom(roomId);
      if (!room) {
        emitRoomError(
          socket,
          createRoomError(
            'ROOM_NOT_FOUND',
            'Room does not exist or has expired.',
            roomId,
          ),
        );
        return;
      }

      if (!room.ecdhMode) {
        emitRoomError(socket, createRoomError('UNAUTHORIZED', 'Nearby requires a hybrid room.', roomId));
        return;
      }
      const isCreatorMember =
        socketRooms.get(socket.id) === roomId &&
        room.peers[0]?.socketId === socket.id;
      if (!isCreatorMember) {
        emitRoomError(
          socket,
          createRoomError(
            'UNAUTHORIZED',
            'Only the room creator can change Nearby visibility.',
            roomId,
          ),
        );
        return;
      }

      if (discoverable) {
        if (room.peers.length >= 2) {
          emitRoomError(
            socket,
            createRoomError(
              'ROOM_FULL',
              'This room is already occupied.',
              roomId,
            ),
          );
          return;
        }

        if (!socketNearbyGroupId) {
          emitRoomError(
            socket,
            createRoomError(
              'UNAUTHORIZED',
              'Client network group cannot be resolved for Nearby discovery.',
              roomId,
            ),
          );
          return;
        }

        sweepExpiredRooms();
        if (
          !room.discoverable &&
          roomStore.countDiscoverableRoomsByGroup(socketNearbyGroupId) >=
            config.nearbyMaxRoomsPerGroup
        ) {
          emitRoomError(
            socket,
            createRoomError(
              'SERVER_BUSY',
              'Maximum discoverable rooms reached for this network group.',
              roomId,
            ),
          );
          return;
        }

        roomStore.setRoomDiscoverable(room, {
          discoverable: true,
          groupId: socketNearbyGroupId,
          creatorPublicKeyJwk,
        });
        roomStore.touchRoom(room);
        socket.emit('nearby:visibility', {
          roomId,
          discoverable: true,
        });
        broadcastNearbyList(socketNearbyGroupId);
        return;
      }

      const previousNearbyGroupId = roomStore.clearRoomDiscoverable(room);
      roomStore.touchRoom(room);
      socket.emit('nearby:visibility', {
        roomId,
        discoverable: false,
      });
      if (previousNearbyGroupId) {
        broadcastNearbyList(previousNearbyGroupId);
      }
    });

    // 2d. One-click Nearby join within the same ephemeral network group
    socket.on('nearby:join', (payload) => {
      const rateLimit = nearbyJoinRateLimiter.consume(socketClientIp);
      if (!rateLimit.allowed) {
        emitRoomError(
          socket,
          createRoomError(
            'RATE_LIMITED',
            'Too many Nearby join attempts. Try again later.',
          ),
        );
        return;
      }

      const validation = validateNearbyJoinPayload(payload);
      if (!validation.ok) {
        emitRoomError(socket, validation.error);
        return;
      }

      const { roomId, joinerPublicKeyJwk } = validation;
      const room = resolveActiveRoom(roomId);
      if (!room) {
        emitRoomError(
          socket,
          createRoomError(
            'ROOM_NOT_FOUND',
            'Room does not exist or has expired.',
            roomId,
          ),
        );
        return;
      }

      if (hasLiveSocketMembership(socket.id)) {
        emitRoomError(
          socket,
          createRoomError(
            'UNAUTHORIZED',
            'Socket already belongs to an active room.',
            roomId,
          ),
        );
        return;
      }

      if (!room.ecdhMode) {
        emitRoomError(socket, createRoomError('UNAUTHORIZED', 'Nearby requires a hybrid room.', roomId));
        return;
      }
      const matchesActiveGroup =
        room.discoverable &&
        Boolean(socketNearbyGroupId) &&
        room.nearbyGroupId === socketNearbyGroupId;

      if (matchesActiveGroup) {
        if (room.peers.length >= 2) {
          emitRoomError(
            socket,
            createRoomError(
              'ROOM_FULL',
              'This room is already occupied.',
              roomId,
            ),
          );
          return;
        }
      } else if (
        room.peers.length >= 2 &&
        Boolean(socketNearbyGroupId) &&
        room.lastNearbyGroupId === socketNearbyGroupId
      ) {
        emitRoomError(
          socket,
          createRoomError(
            'ROOM_FULL',
            'This room is already occupied.',
            roomId,
          ),
        );
        return;
      } else {
        emitRoomError(
          socket,
          createRoomError(
            'UNAUTHORIZED',
            'Room is not available for Nearby joining from this network.',
            roomId,
          ),
        );
        return;
      }

      if (!room.creatorPublicKeyJwk) {
        emitRoomError(
          socket,
          createRoomError('SERVER_BUSY', 'Room key is being refreshed.', roomId),
        );
        return;
      }

      const existingPeer = room.peers[0];
      const creatorPublicKeyJwk = { ...room.creatorPublicKeyJwk };
      const previousNearbyGroupId = roomStore.clearRoomDiscoverable(room, {
        preserveLastGroup: true,
      });
      const peerId = generatePeerId();

      roomStore.addPeer(room, {
        peerId,
        socketId: socket.id,
      });
      socket.join(roomId);

      logger.peerJoined(roomId);
      socket.emit('room:joined', {
        roomId,
        peerId,
        negotiationDuty: 'answerer',
        creatorPublicKeyJwk,
      });

      io.to(existingPeer.socketId).emit('peer:joined', {
        roomId,
        peerId,
        joinerPublicKeyJwk,
      });
      io.to(existingPeer.socketId).emit('nearby:visibility', {
        roomId,
        discoverable: false,
      });

      if (previousNearbyGroupId) {
        broadcastNearbyList(previousNearbyGroupId);
      }
    });

    // 3. Either peer explicitly leaves room
    socket.on('room:leave', (payload) => {
      const validation = validateRoomLeavePayload(payload);
      if (!validation.ok) {
        emitRoomError(socket, validation.error);
        return;
      }

      const { roomId } = validation;
      const room = resolveActiveRoom(roomId);
      if (!room) {
        emitRoomError(
          socket,
          createRoomError(
            'ROOM_NOT_FOUND',
            'Room does not exist or has expired.',
            roomId,
          ),
        );
        return;
      }

      const indexedRoomId = socketRooms.get(socket.id);
      const peerIndex =
        indexedRoomId === roomId
          ? room.peers.findIndex((peer) => peer.socketId === socket.id)
          : -1;
      if (peerIndex === -1) {
        emitRoomError(
          socket,
          createRoomError(
            'UNAUTHORIZED',
            'Socket is not a member of this room.',
            roomId,
          ),
        );
        return;
      }

      removePeerFromRoom(
        io,
        roomStore,
        logger,
        broadcastNearbyList,
        room,
        peerIndex,
        socket,
        'leave',
      );
    });

    // 4. Forward WebRTC signaling candidates/SDP
    socket.on('signal:forward', (payload) => {
      if (!signalForwardRateLimiter.consume(socketClientIp).allowed) {
        emitRoomError(
          socket,
          createRoomError(
            'RATE_LIMITED',
            'Too many signaling messages. Try again later.',
          ),
        );
        return;
      }
      const validation = validateSignalForwardPayload(payload);
      if (!validation.ok) {
        emitRoomError(socket, validation.error);
        return;
      }

      const { roomId, signalData } = validation;
      const room = resolveActiveRoom(roomId);
      if (!room) {
        emitRoomError(
          socket,
          createRoomError(
            'ROOM_NOT_FOUND',
            'Room does not exist or has expired.',
            roomId,
          ),
        );
        return;
      }

      const senderPeer =
        socketRooms.get(socket.id) === roomId
          ? room.peers.find((peer) => peer.socketId === socket.id)
          : null;
      if (!senderPeer) {
        emitRoomError(
          socket,
          createRoomError(
            'UNAUTHORIZED',
            'Socket is not a member of this room.',
            roomId,
          ),
        );
        return;
      }

      const targetPeer = room.peers.find((peer) => peer.socketId !== socket.id);
      if (!targetPeer) {
        emitRoomError(
          socket,
          createRoomError(
            'PEER_UNAVAILABLE',
            'No second peer is connected to this room.',
            roomId,
          ),
        );
        return;
      }

      roomStore.touchRoom(room);
      io.to(targetPeer.socketId).emit('signal:receive', {
        roomId,
        peerId: senderPeer.peerId,
        signalData,
      });
    });

    // 5. Return development-only STUN configuration for active members
    socket.on('ice:get', (payload) => {
      if (!iceGetRateLimiter.consume(socketClientIp).allowed) {
        emitRoomError(
          socket,
          createRoomError(
            'RATE_LIMITED',
            'Too many ICE credential requests. Try again later.',
          ),
        );
        return;
      }
      const validation = validateIceGetPayload(payload);
      if (!validation.ok) {
        emitRoomError(socket, validation.error);
        return;
      }

      const { roomId } = validation;
      const room = resolveActiveRoom(roomId);
      if (!room) {
        emitRoomError(
          socket,
          createRoomError(
            'ROOM_NOT_FOUND',
            'Room does not exist or has expired.',
            roomId,
          ),
        );
        return;
      }

      const isActiveMember =
        socketRooms.get(socket.id) === roomId &&
        room.peers.some((peer) => peer.socketId === socket.id);
      if (!isActiveMember) {
        emitRoomError(
          socket,
          createRoomError(
            'UNAUTHORIZED',
            'Socket is not a member of this room.',
            roomId,
          ),
        );
        return;
      }

      const iceConfig = resolveIceServers({
        stunUrls: config.stunUrls,
        turnUrls: config.turnUrls,
        turnSharedSecret: getTurnSharedSecret(config),
        turnCredentialTtlSeconds: config.turnCredentialTtlSeconds,
        requireTurn: config.requireTurn,
        now,
      });
      if (!iceConfig.ok) {
        emitRoomError(
          socket,
          createRoomError(
            'SERVER_BUSY',
            'ICE configuration is unavailable.',
            roomId,
          ),
        );
        return;
      }

      roomStore.touchRoom(room);
      socket.emit('ice:credentials', {
        roomId,
        iceServers: iceConfig.iceServers,
      });
    });

    // 6. Handle disconnection
    socket.on('disconnect', () => {
      const nextCount = (connectionsByIp.get(socketClientIpKey) ?? 1) - 1;
      if (nextCount <= 0) {
        connectionsByIp.delete(socketClientIpKey);
      } else {
        connectionsByIp.set(socketClientIpKey, nextCount);
      }

      const membership = roomStore.findSocketMembership(socket.id);
      if (!membership) {
        return;
      }

      if (roomStore.isRoomExpired(membership.room)) {
        const expiredRoom = roomStore.expireRoom(membership.room.roomId);
        notifyExpiredRoom(expiredRoom);
        return;
      }

      removePeerFromRoom(
        io,
        roomStore,
        logger,
        broadcastNearbyList,
        membership.room,
        membership.peerIndex,
        socket,
        'disconnect',
      );
    });
  });

  function close() {
    if (closePromise) {
      return closePromise;
    }

    isShuttingDown = true;
    clearInterval(cleanupTimer);

    function clearLimiters() {
      rateLimiter.clear();
      nearbyJoinRateLimiter.clear();
      roomJoinRateLimiter.clear();
      keyEventRateLimiter.clear();
      nearbyListRateLimiter.clear();
      nearbyVisibilityRateLimiter.clear();
      iceGetRateLimiter.clear();
      signalForwardRateLimiter.clear();
      connectionsByIp.clear();
    }

    closePromise = new Promise((resolve, reject) => {
      if (!httpServer.listening) {
        io.disconnectSockets(true);
        roomStore.clear();
        clearLimiters();
        resolve();
        return;
      }

      io.disconnectSockets(true);
      io.close((error) => {
        roomStore.clear();
        clearLimiters();
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    });

    return closePromise;
  }

  return {
    app,
    httpServer,
    io,
    config,
    roomStore,
    rateLimiter,
    roomJoinRateLimiter,
    activeRooms,
    socketRooms,
    sweepExpiredRooms,
    getReadinessStatus,
    getOperationalMetrics,
    close,
  };
}
