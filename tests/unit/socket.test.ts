import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import request from 'supertest';
import { afterEach, expect, it, vi } from 'vitest';
import { logger } from '../../src/config/logger.js';
import { initializeSocket } from '../../src/config/socket.js';

const settings: { NODE_ENV: string; CORS_ORIGINS?: string } = vi.hoisted(() => ({
  NODE_ENV: 'production',
  CORS_ORIGINS: 'https://one.test, https://two.test',
}));
vi.mock('../../src/config/index.js', () => ({ config: settings }));
vi.mock('../../src/config/logger.js', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

afterEach(() => vi.useRealTimers());

function connect() {
  const io = initializeSocket(createServer());
  const rooms = new Set(['self']);
  const socket = Object.assign(new EventEmitter(), {
    id: 'self',
    rooms,
    handshake: { address: '127.0.0.1' },
    join: (room: string) => rooms.add(room),
    leave: (room: string) => rooms.delete(room),
  });
  io.sockets.listeners('connection')[0]?.(socket as never);
  return socket;
}

it('rejects invalid match payloads and tolerates missing acknowledgements', () => {
  const socket = connect();
  const ack = vi.fn();
  for (const id of [{}, null, 2, 'bad', 'x'.repeat(5000)]) {
    socket.emit('subscribe:match', id, ack);
    socket.emit('unsubscribe:match', id);
  }
  socket.emit('subscribe:match', ack);
  expect(socket.rooms.size).toBe(1);
  expect(ack).toHaveBeenCalledTimes(6);
  expect(ack).toHaveBeenCalledWith({ ok: false, code: 'INVALID_MATCH_ID' });
});

it('limits distinct match rooms independently of the global subscription', () => {
  vi.useFakeTimers();
  const socket = connect();
  socket.emit('subscribe:live-matches');
  const ids = Array.from({ length: 51 }, () => randomUUID());
  for (const id of ids.slice(0, 50)) {
    vi.advanceTimersByTime(1000);
    socket.emit('subscribe:match', id);
  }
  const ack = vi.fn();
  socket.emit('subscribe:match', ids[0], ack);
  expect(ack).toHaveBeenLastCalledWith({ ok: true });
  socket.emit('subscribe:match', ids[50], ack);
  expect(ack).toHaveBeenLastCalledWith({ ok: false, code: 'TOO_MANY_SUBSCRIPTIONS' });
  expect(socket.rooms.size).toBe(52);
  socket.emit('unsubscribe:match', ids[0]);
  socket.emit('unsubscribe:live-matches');
  socket.emit('subscribe:match', ids[50]);
  expect(socket.rooms.has('match:' + String(ids[50]))).toBe(true);
  expect(socket.rooms.size).toBe(51);
});

it('shares an event budget across subscriptions', () => {
  const socket = connect();
  for (let i = 0; i < 20; i++) socket.emit('subscribe:live-matches');
  const ack = vi.fn();
  socket.emit('subscribe:match', randomUUID(), ack);
  expect(ack).toHaveBeenCalledWith({ ok: false, code: 'RATE_LIMITED' });
});

it('keeps the public default and warns once in production', async () => {
  const origins = settings.CORS_ORIGINS;
  settings.CORS_ORIGINS = undefined;
  const server = createServer();
  const io = initializeSocket(server);
  try {
    expect(logger.warn).toHaveBeenCalledOnce();
    const response = await request(server)
      .get('/api/v1/realtime/?EIO=4&transport=polling')
      .set('Origin', 'https://outside.test')
      .expect(200);
    expect(response.text).toContain('"maxPayload":10000');
  } finally {
    settings.CORS_ORIGINS = origins;
    await io.close();
  }
});

it('checks origins on the engine handshake', async () => {
  const server = createServer();
  const io = initializeSocket(server);
  const path = '/api/v1/realtime/?EIO=4&transport=polling';
  try {
    await request(server).get(path).set('Origin', 'https://outside.test').expect(403);
    await request(server).get(path).set('Origin', 'https://two.test').expect(200);
  } finally {
    await io.close();
  }
});
