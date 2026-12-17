import { Server as SocketIOServer, type ServerOptions, type Socket } from 'socket.io';
import type { Server as HttpServer } from 'node:http';
import { z } from 'zod';
import { config } from './index.js';
import { logger } from './logger.js';
import { toCorsOrigin } from './corsOrigins.js';

let io: SocketIOServer | null = null;

const MATCH_ROOM_PREFIX = 'match:';

/** Match ids are Prisma uuids. */
const matchIdSchema = z.uuid();

export type SubscriptionAck =
  | { ok: true }
  | { ok: false; code: 'INVALID_MATCH_ID' | 'TOO_MANY_SUBSCRIPTIONS' | 'RATE_LIMITED' };

type Ack = (response: SubscriptionAck) => void;

export interface SocketLimits {
  /** Most connections this instance accepts at once. */
  maxConnections: number;
  /** Most `match:` rooms one socket can join. */
  maxMatchSubscriptions: number;
  /** Events one socket may send per window; extra events are dropped. */
  eventsPerWindow: number;
  eventWindowMs: number;
}

/**
 * Split the optional ack callback (always the last argument) from the payload.
 * A client that sends only a callback leaves no payload.
 */
function splitAck(args: unknown[]): { payload: unknown; ack: Ack | undefined } {
  const last = args.at(-1);
  if (typeof last === 'function') {
    return { payload: args.length > 1 ? args[0] : undefined, ack: last as Ack };
  }
  return { payload: args[0], ack: undefined };
}

function countMatchRooms(socket: Socket): number {
  let count = 0;
  for (const room of socket.rooms) {
    if (room.startsWith(MATCH_ROOM_PREFIX)) count += 1;
  }
  return count;
}

/**
 * Initialize the Socket.io server.
 * Attaches to the existing Express HTTP server.
 *
 * @param server - The Node.js HTTP server instance
 * @param overrides - Limit overrides; production uses the defaults
 */
export function initializeSocket(
  server: HttpServer,
  overrides: Partial<SocketLimits> = {},
): SocketIOServer {
  const limits: SocketLimits = {
    maxConnections: config.SOCKET_MAX_CONNECTIONS,
    maxMatchSubscriptions: 50,
    eventsPerWindow: 20,
    eventWindowMs: 10_000,
    ...overrides,
  };
  const allowedOrigins = config.CORS_ORIGINS;

  const options: Partial<ServerOptions> = {
    cors: {
      // Any origin unless CORS_ORIGINS lists some (shared with the HTTP API)
      origin: toCorsOrigin(allowedOrigins),
      methods: ['GET', 'POST'],
    },
    path: '/api/v1/realtime', // Custom path to avoid conflicts
    // Clients only send short event names and match ids; 10 KB is plenty.
    // Bigger packets close the connection.
    maxHttpBufferSize: 1e4,
    // Socket.io's defaults, set explicitly
    pingTimeout: 20_000,
    pingInterval: 25_000,
    // Runs on the Engine.IO handshake only. A refusal answers the handshake
    // (403 for polling, 400 for a WebSocket upgrade) and creates no Engine.IO
    // client, so refused connections hold nothing and never count. The
    // connection cap here is the fast path; the hard cap is below.
    allowRequest: (req, callback) => {
      // CORS headers alone do not stop WebSocket upgrades, so refuse the
      // handshake itself. Clients without an Origin header are not browsers
      // and are let through, as with the HTTP API.
      const origin = req.headers.origin;
      if (allowedOrigins.length > 0 && origin !== undefined && !allowedOrigins.includes(origin)) {
        callback(null, false);
        return;
      }

      // Global connection cap. `instance` exists by the time a client connects.
      const clientsCount = instance.engine.clientsCount;
      if (clientsCount >= limits.maxConnections) {
        logger.warn(
          { clientsCount, maxConnections: limits.maxConnections },
          'Realtime connection refused: server full',
        );
        callback('SERVER_FULL', false);
        return;
      }

      callback(null, true);
    },
  };

  const instance = new SocketIOServer(server, options);
  io = instance;

  // Hard cap. allowRequest above is only a fast path: Engine.IO counts a
  // client after an await, so handshakes pipelined in one TCP chunk can all
  // pass it. Here the count already includes this client and is exact.
  // `close(true)` discards the transport, so the slot is freed at once
  // instead of waiting for the next poll.
  instance.engine.on(
    'connection',
    (rawSocket: { id: string; close: (discard?: boolean) => void }) => {
      const clientsCount = instance.engine.clientsCount;
      if (clientsCount > limits.maxConnections) {
        logger.warn(
          { clientsCount, maxConnections: limits.maxConnections, engineId: rawSocket.id },
          'Realtime connection closed: server full',
        );
        rawSocket.close(true);
      }
    },
  );

  instance.on('connection', (socket) => {
    logger.debug({ socketId: socket.id }, 'Client connected to realtime layer');

    // Per-socket fixed-window event limiter. Extra events are dropped.
    let windowStart = Date.now();
    let eventsInWindow = 0;
    socket.use(([event, ...args], next) => {
      const now = Date.now();
      if (now - windowStart >= limits.eventWindowMs) {
        windowStart = now;
        eventsInWindow = 0;
      }
      eventsInWindow += 1;
      if (eventsInWindow > limits.eventsPerWindow) {
        if (eventsInWindow === limits.eventsPerWindow + 1) {
          logger.debug({ socketId: socket.id, event }, 'Client rate limited on realtime layer');
        }
        splitAck(args).ack?.({ ok: false, code: 'RATE_LIMITED' });
        return;
      }
      next();
    });

    // Allow clients to subscribe to specific match updates
    socket.on('subscribe:match', (...args: unknown[]) => {
      const { payload, ack } = splitAck(args);
      const parsed = matchIdSchema.safeParse(payload);
      if (!parsed.success) {
        // Never log the payload itself: it may be large.
        logger.debug({ socketId: socket.id }, 'Client sent an invalid match id');
        ack?.({ ok: false, code: 'INVALID_MATCH_ID' });
        return;
      }

      // Stored ids and broadcast rooms use lowercase uuids.
      const matchId = parsed.data.toLowerCase();
      const room = `${MATCH_ROOM_PREFIX}${matchId}`;
      if (!socket.rooms.has(room) && countMatchRooms(socket) >= limits.maxMatchSubscriptions) {
        logger.debug({ socketId: socket.id, matchId }, 'Client hit the match subscription cap');
        ack?.({ ok: false, code: 'TOO_MANY_SUBSCRIPTIONS' });
        return;
      }

      void socket.join(room);
      logger.debug({ socketId: socket.id, matchId }, 'Client subscribed to match');
      ack?.({ ok: true });
    });

    socket.on('unsubscribe:match', (...args: unknown[]) => {
      const { payload, ack } = splitAck(args);
      const parsed = matchIdSchema.safeParse(payload);
      if (!parsed.success) {
        logger.debug({ socketId: socket.id }, 'Client sent an invalid match id');
        ack?.({ ok: false, code: 'INVALID_MATCH_ID' });
        return;
      }

      const matchId = parsed.data.toLowerCase();
      void socket.leave(`${MATCH_ROOM_PREFIX}${matchId}`);
      logger.debug({ socketId: socket.id, matchId }, 'Client unsubscribed from match');
      ack?.({ ok: true });
    });

    // Global live matches room
    socket.on('subscribe:live-matches', (...args: unknown[]) => {
      void socket.join('live-matches');
      logger.debug({ socketId: socket.id }, 'Client subscribed to global live matches');
      splitAck(args).ack?.({ ok: true });
    });

    socket.on('unsubscribe:live-matches', (...args: unknown[]) => {
      void socket.leave('live-matches');
      logger.debug({ socketId: socket.id }, 'Client unsubscribed from global live matches');
      splitAck(args).ack?.({ ok: true });
    });

    socket.on('disconnect', () => {
      logger.debug({ socketId: socket.id }, 'Client disconnected from realtime layer');
    });
  });

  logger.info('🔌 Socket.io real-time push layer initialized');
  return instance;
}

/**
 * Get the initialized Socket.io instance.
 * Throws an error if called before initialization.
 */
export function getSocketIO(): SocketIOServer {
  if (!io) {
    throw new Error('Socket.io has not been initialized. Call initializeSocket first.');
  }
  return io;
}
