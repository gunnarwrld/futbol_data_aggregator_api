import { Server as SocketIOServer } from 'socket.io';
import type { IncomingMessage, Server as HttpServer } from 'node:http';
import { z } from 'zod';
import { config } from './index.js';
import { logger } from './logger.js';

let io: SocketIOServer | null = null;

/**
 * The client address under the same hop rule that Express applies to `req.ip`.
 * Without it, every client behind a reverse proxy would share one connection limit.
 */
function clientAddress(req: IncomingMessage, peer: string): string {
  const hops = config.TRUST_PROXY_HOPS;
  const header = req.headers['x-forwarded-for'];
  if (hops === 0 || !header) return peer;
  const forwarded = String(header)
    .split(',')
    .map((address) => address.trim());
  return forwarded.at(-hops) ?? forwarded[0] ?? peer;
}

/**
 * Initialize the Socket.io server.
 * Attaches to the existing Express HTTP server.
 *
 * @param server - The Node.js HTTP server instance
 */
export function initializeSocket(server: HttpServer): SocketIOServer {
  const origins = config.CORS_ORIGINS?.split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
  if (!origins?.length && config.NODE_ENV === 'production') {
    logger.warn('Socket.io accepts all origins. Set CORS_ORIGINS to restrict access.');
  }
  io = new SocketIOServer(server, {
    maxHttpBufferSize: 10_000,
    pingInterval: 25_000,
    pingTimeout: 20_000,
    allowRequest: (req, done) => {
      const origin = req.headers.origin;
      done(null, !origins?.length || origin === undefined || origins.includes(origin));
    },
    cors: {
      origin: origins?.length ? origins : '*',
      methods: ['GET', 'POST'],
    },
    path: '/api/v1/realtime', // Custom path to avoid conflicts
  });

  const connections = new Map<string, number>();
  io.use((socket, next) => {
    const address = clientAddress(socket.request, socket.handshake.address);
    const count = connections.get(address) ?? 0;
    if (count >= 100 || socket.nsp.sockets.size >= 5000) {
      next(new Error('TOO_MANY_CONNECTIONS'));
      return;
    }
    connections.set(address, count + 1);
    socket.conn.once('close', () => {
      const remaining = (connections.get(address) ?? 1) - 1;
      if (remaining) connections.set(address, remaining);
      else connections.delete(address);
    });
    next();
  });

  const matchId = z.uuid();
  io.on('connection', (socket) => {
    logger.debug({ socketId: socket.id }, 'Client connected to realtime layer');

    let windowStart = Date.now();
    let events = 0;
    for (const action of ['subscribe', 'unsubscribe']) {
      for (const target of ['match', 'live-matches']) {
        socket.on(`${action}:${target}`, (...args: unknown[]) => {
          const ack = args.at(-1);
          function reply(code?: string): void {
            if (typeof ack === 'function')
              (ack as (result: unknown) => void)(code ? { ok: false, code } : { ok: true });
          }
          const now = Date.now();
          if (now - windowStart >= 10_000) {
            windowStart = now;
            events = 0;
          }
          if (++events > 20) {
            reply('RATE_LIMITED');
            return;
          }

          let room = 'live-matches';
          if (target === 'match') {
            const id = matchId.safeParse(args[0]);
            if (!id.success) {
              reply('INVALID_MATCH_ID');
              return;
            }
            room = `match:${id.data}`;
            // Exclude the socket's own room and the optional global feed.
            const count = socket.rooms.size - 1 - Number(socket.rooms.has('live-matches'));
            if (action === 'subscribe' && !socket.rooms.has(room) && count >= 50) {
              reply('TOO_MANY_SUBSCRIPTIONS');
              return;
            }
          }
          if (action === 'subscribe') void socket.join(room);
          else void socket.leave(room);
          reply();
        });
      }
    }

    socket.on('disconnect', () => {
      logger.debug({ socketId: socket.id }, 'Client disconnected from realtime layer');
    });
  });

  logger.info('🔌 Socket.io real-time push layer initialized');
  return io;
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
