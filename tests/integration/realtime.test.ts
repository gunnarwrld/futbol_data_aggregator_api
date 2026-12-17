import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { connect as connectTcp, type Socket as TcpSocket } from 'node:net';
import type { AddressInfo } from 'node:net';
import type { Server as SocketIOServer } from 'socket.io';
import {
  io as connect,
  type ManagerOptions,
  type Socket,
  type SocketOptions,
} from 'socket.io-client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initializeSocket } from '../../src/config/socket.js';

type InitializeSocket = typeof initializeSocket;

const PATH = '/api/v1/realtime';

let io: SocketIOServer | undefined;
let baseUrl = '';
const clients: Socket[] = [];
const tcpSockets: TcpSocket[] = [];

/** Attach Socket.io to a fresh HTTP server on a random port. */
async function startServer(
  init: InitializeSocket = initializeSocket,
  limits?: Parameters<InitializeSocket>[1],
): Promise<SocketIOServer> {
  const httpServer = createServer();
  const server = init(httpServer, limits);
  io = server;
  await new Promise<void>((resolve) => {
    httpServer.listen(0, '127.0.0.1', resolve);
  });
  const { port } = httpServer.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${String(port)}`;
  return server;
}

/**
 * `initializeSocket` from a fresh module graph, so `src/config/index.ts`
 * parses the stubbed env. Stubs are restored in `afterEach`.
 */
async function importInitializeSocketWithEnv(
  env: Record<string, string>,
): Promise<InitializeSocket> {
  for (const [name, value] of Object.entries(env)) {
    vi.stubEnv(name, value);
  }
  vi.resetModules();
  const fresh = await import('../../src/config/socket.js');
  return fresh.initializeSocket;
}

function openClient(options: Partial<ManagerOptions & SocketOptions> = {}): Socket {
  const client = connect(baseUrl, {
    path: PATH,
    transports: ['websocket'],
    reconnection: false,
    forceNew: true,
    ...options,
  });
  clients.push(client);
  return client;
}

/** Resolve on `connect`, reject with the `connect_error`. */
function waitForConnect(client: Socket): Promise<void> {
  return new Promise((resolve, reject) => {
    client.once('connect', () => {
      resolve();
    });
    client.once('connect_error', reject);
  });
}

async function connectClient(
  options: Partial<ManagerOptions & SocketOptions> = {},
): Promise<Socket> {
  const client = openClient(options);
  await waitForConnect(client);
  return client;
}

function emitWithAck(client: Socket, event: string, ...args: unknown[]): Promise<unknown> {
  return client.timeout(2_000).emitWithAck(event, ...args) as Promise<unknown>;
}

async function memberIds(server: SocketIOServer, room: string): Promise<string[]> {
  const sockets = await server.in(room).fetchSockets();
  return sockets.map((socket) => socket.id);
}

function matchRooms(server: SocketIOServer): string[] {
  return [...server.of('/').adapter.rooms.keys()].filter((room) => room.startsWith('match:'));
}

afterEach(async () => {
  for (const client of clients.splice(0)) {
    client.disconnect();
  }
  for (const tcp of tcpSockets.splice(0)) {
    tcp.destroy();
  }
  try {
    await io?.close();
  } finally {
    io = undefined;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  }
});

/** Freeze `Date.now()` at the returned clock; move it with `clock.set`. */
function freezeClock(start = 1_700_000_000_000): { set: (ms: number) => void } {
  let now = start;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  return {
    set: (ms) => {
      now = ms;
    },
  };
}

describe('subscribe:match', () => {
  it('joins the match room for a valid uuid and acks ok', async () => {
    const server = await startServer();
    const client = await connectClient();
    const matchId = randomUUID();

    await expect(emitWithAck(client, 'subscribe:match', matchId)).resolves.toEqual({ ok: true });
    expect(await memberIds(server, `match:${matchId}`)).toEqual([client.id]);
  });

  it('still joins when the client sends no ack callback', async () => {
    const server = await startServer();
    const client = await connectClient();
    const matchId = randomUUID();

    client.emit('subscribe:match', matchId);

    await vi.waitFor(async () => {
      expect(await memberIds(server, `match:${matchId}`)).toEqual([client.id]);
    });
  });

  it.each([
    ['a non-uuid string', 'not-a-uuid'],
    ['a number', 12345],
    ['an object', { matchId: randomUUID() }],
    ['an array', [randomUUID()]],
    ['null', null],
    ['an oversized string', 'a'.repeat(5_000)],
  ])('refuses %s with INVALID_MATCH_ID and creates no room', async (_label, payload) => {
    const server = await startServer();
    const client = await connectClient();

    await expect(emitWithAck(client, 'subscribe:match', payload)).resolves.toEqual({
      ok: false,
      code: 'INVALID_MATCH_ID',
    });
    expect(matchRooms(server)).toEqual([]);
  });

  it('refuses a call whose only argument is the ack callback', async () => {
    const server = await startServer();
    const client = await connectClient();

    await expect(emitWithAck(client, 'subscribe:match')).resolves.toEqual({
      ok: false,
      code: 'INVALID_MATCH_ID',
    });
    expect(matchRooms(server)).toEqual([]);
  });

  it('ignores an invalid payload sent without an ack callback', async () => {
    const server = await startServer();
    const client = await connectClient();

    client.emit('subscribe:match', { evil: true });
    // Acked events on one socket are handled in order, so this one runs after.
    await expect(emitWithAck(client, 'subscribe:live-matches')).resolves.toEqual({ ok: true });

    expect(matchRooms(server)).toEqual([]);
  });

  it('refuses the 51st match room with TOO_MANY_SUBSCRIPTIONS', async () => {
    // Lift the event limiter so 50+ events fit in one window.
    const server = await startServer(initializeSocket, { eventsPerWindow: 1_000 });
    const client = await connectClient();
    const matchIds = Array.from({ length: 50 }, () => randomUUID());

    for (const matchId of matchIds) {
      await expect(emitWithAck(client, 'subscribe:match', matchId)).resolves.toEqual({ ok: true });
    }
    // The global room and a repeated match room do not count toward the cap.
    await expect(emitWithAck(client, 'subscribe:live-matches')).resolves.toEqual({ ok: true });
    await expect(emitWithAck(client, 'subscribe:match', matchIds[0])).resolves.toEqual({
      ok: true,
    });

    const extraId = randomUUID();
    await expect(emitWithAck(client, 'subscribe:match', extraId)).resolves.toEqual({
      ok: false,
      code: 'TOO_MANY_SUBSCRIPTIONS',
    });
    expect(await memberIds(server, `match:${extraId}`)).toEqual([]);
    expect(matchRooms(server)).toHaveLength(50);

    // Leaving a room frees a slot.
    await expect(emitWithAck(client, 'unsubscribe:match', matchIds[0])).resolves.toEqual({
      ok: true,
    });
    await expect(emitWithAck(client, 'subscribe:match', extraId)).resolves.toEqual({ ok: true });
    expect(await memberIds(server, `match:${extraId}`)).toEqual([client.id]);
  });

  it('disconnects a client whose packet exceeds maxHttpBufferSize, without a room', async () => {
    const server = await startServer();
    const client = await connectClient();
    const disconnected = new Promise<string>((resolve) => {
      client.once('disconnect', resolve);
    });

    client.emit('subscribe:match', 'a'.repeat(20_000));

    await expect(disconnected).resolves.toMatch(/^transport (close|error)$/);
    expect(matchRooms(server)).toEqual([]);
  });
});

describe('unsubscribe:match', () => {
  it('leaves the match room for a valid uuid and acks ok', async () => {
    const server = await startServer();
    const client = await connectClient();
    const matchId = randomUUID();

    await emitWithAck(client, 'subscribe:match', matchId);
    await expect(emitWithAck(client, 'unsubscribe:match', matchId)).resolves.toEqual({ ok: true });
    expect(await memberIds(server, `match:${matchId}`)).toEqual([]);
  });

  it('treats match ids case-insensitively, using the lowercase room', async () => {
    const server = await startServer();
    const client = await connectClient();
    const matchId = randomUUID();
    const upper = matchId.toUpperCase();

    await expect(emitWithAck(client, 'subscribe:match', upper)).resolves.toEqual({ ok: true });
    expect(await memberIds(server, `match:${matchId}`)).toEqual([client.id]);
    expect(matchRooms(server)).toEqual([`match:${matchId}`]);

    await expect(emitWithAck(client, 'unsubscribe:match', matchId)).resolves.toEqual({ ok: true });
    expect(await memberIds(server, `match:${matchId}`)).toEqual([]);

    await emitWithAck(client, 'subscribe:match', matchId);
    await expect(emitWithAck(client, 'unsubscribe:match', upper)).resolves.toEqual({ ok: true });
    expect(matchRooms(server)).toEqual([]);
  });

  it('refuses a non-uuid with INVALID_MATCH_ID', async () => {
    await startServer();
    const client = await connectClient();

    await expect(emitWithAck(client, 'unsubscribe:match', 42)).resolves.toEqual({
      ok: false,
      code: 'INVALID_MATCH_ID',
    });
  });
});

describe('live-matches room', () => {
  it('joins and leaves the global room', async () => {
    const server = await startServer();
    const client = await connectClient();

    await expect(emitWithAck(client, 'subscribe:live-matches')).resolves.toEqual({ ok: true });
    expect(await memberIds(server, 'live-matches')).toEqual([client.id]);

    await expect(emitWithAck(client, 'unsubscribe:live-matches')).resolves.toEqual({ ok: true });
    expect(await memberIds(server, 'live-matches')).toEqual([]);
  });
});

describe('per-socket event limiter', () => {
  it('drops the 21st event in 10 s and acks RATE_LIMITED', async () => {
    freezeClock();
    const server = await startServer();
    const client = await connectClient();

    for (let i = 0; i < 20; i += 1) {
      await expect(emitWithAck(client, 'subscribe:live-matches')).resolves.toEqual({ ok: true });
    }

    const matchId = randomUUID();
    await expect(emitWithAck(client, 'subscribe:match', matchId)).resolves.toEqual({
      ok: false,
      code: 'RATE_LIMITED',
    });
    expect(await memberIds(server, `match:${matchId}`)).toEqual([]);
  });

  it('opens a new window exactly eventWindowMs after the window started', async () => {
    const start = 1_700_000_000_000;
    const clock = freezeClock(start);
    const server = await startServer(initializeSocket, {
      eventsPerWindow: 2,
      eventWindowMs: 10_000,
    });
    // The window starts when the socket connects.
    const client = await connectClient();
    const limited = { ok: false, code: 'RATE_LIMITED' };

    await expect(emitWithAck(client, 'subscribe:live-matches')).resolves.toEqual({ ok: true });
    await expect(emitWithAck(client, 'subscribe:live-matches')).resolves.toEqual({ ok: true });
    await expect(emitWithAck(client, 'subscribe:live-matches')).resolves.toEqual(limited);

    clock.set(start + 9_999);
    await expect(emitWithAck(client, 'subscribe:live-matches')).resolves.toEqual(limited);

    clock.set(start + 10_000);
    const matchId = randomUUID();
    await expect(emitWithAck(client, 'subscribe:match', matchId)).resolves.toEqual({ ok: true });
    expect(await memberIds(server, `match:${matchId}`)).toEqual([client.id]);
    await expect(emitWithAck(client, 'subscribe:live-matches')).resolves.toEqual({ ok: true });
    await expect(emitWithAck(client, 'subscribe:live-matches')).resolves.toEqual(limited);
  });

  it('keeps a separate budget per socket', async () => {
    freezeClock();
    await startServer(initializeSocket, { eventsPerWindow: 1 });
    const first = await connectClient();
    const second = await connectClient();

    await expect(emitWithAck(first, 'subscribe:live-matches')).resolves.toEqual({ ok: true });
    await expect(emitWithAck(first, 'subscribe:live-matches')).resolves.toEqual({
      ok: false,
      code: 'RATE_LIMITED',
    });
    await expect(emitWithAck(second, 'subscribe:live-matches')).resolves.toEqual({ ok: true });
  });
});

describe('connection cap (SOCKET_MAX_CONNECTIONS)', () => {
  it('refuses the WebSocket handshake over the cap and frees the slot on disconnect', async () => {
    const init = await importInitializeSocketWithEnv({ SOCKET_MAX_CONNECTIONS: '1' });
    const server = await startServer(init);

    const first = await connectClient();
    // A refused WebSocket upgrade is an HTTP 400 whose body is SERVER_FULL.
    const refused = await connectClient().catch((err: unknown) => err);
    expect(refused).toMatchObject({ message: 'websocket error', type: 'TransportError' });
    expect((refused as { description: { message: string } }).description.message).toBe(
      'Unexpected server response: 400',
    );
    expect(server.engine.clientsCount).toBe(1);

    first.disconnect();
    await vi.waitFor(() => {
      expect(server.engine.clientsCount).toBe(0);
    });

    await expect(connectClient()).resolves.toBeDefined();
  });

  it('refuses the polling handshake over the cap with 403', async () => {
    await startServer(initializeSocket, { maxConnections: 1 });
    await connectClient();

    const refused = await connectClient({ transports: ['polling'] }).catch((err: unknown) => err);
    expect(refused).toMatchObject({
      message: 'xhr poll error',
      type: 'TransportError',
      description: 403,
    });
  });

  it('admits exactly maxConnections of many simultaneous clients', async () => {
    const server = await startServer(initializeSocket, { maxConnections: 3 });

    const results = await Promise.allSettled(Array.from({ length: 5 }, () => connectClient()));

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(3);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(2);
    expect(server.engine.clientsCount).toBe(3);
  });

  it('closes Engine.IO sockets over the cap when pipelined handshakes race past allowRequest', async () => {
    const server = await startServer(initializeSocket, { maxConnections: 1 });
    const engineSockets: { readyState: string }[] = [];
    server.engine.on('connection', (raw: { readyState: string }) => engineSockets.push(raw));

    // Engine.IO runs allowRequest, then awaits generateId, then counts the
    // client. Hold every generateId until all handshakes are waiting in it, so
    // all of them pass allowRequest before any is counted, however the bytes
    // below arrive.
    const handshakes = 3;
    let releaseIds = (): void => undefined;
    const allPending = new Promise<void>((resolve) => {
      releaseIds = resolve;
    });
    let pendingIds = 0;
    server.engine.generateId = async () => {
      pendingIds += 1;
      if (pendingIds === handshakes) releaseIds();
      await allPending;
      return randomUUID();
    };

    // Pipelined in one write, as an attacker would send them.
    const port = Number(new URL(baseUrl).port);
    const request =
      `GET ${PATH}/?EIO=4&transport=polling HTTP/1.1\r\n` +
      `Host: 127.0.0.1:${String(port)}\r\n` +
      'Connection: keep-alive\r\n\r\n';
    const tcp = connectTcp(port, '127.0.0.1');
    tcpSockets.push(tcp);
    let received = '';
    await new Promise<void>((resolve, reject) => {
      tcp.on('data', (chunk: Buffer) => {
        received += chunk.toString();
        if (received.split('HTTP/1.1 ').length - 1 >= handshakes) resolve();
      });
      tcp.on('error', reject);
      tcp.on('close', () => {
        resolve();
      });
      tcp.once('connect', () => tcp.write(request.repeat(handshakes)));
    });

    // All three passed allowRequest; the hard cap closed the two extra ones.
    expect(engineSockets).toHaveLength(handshakes);
    expect(server.engine.clientsCount).toBe(1);
    expect(engineSockets.map((raw) => raw.readyState)).toEqual(['open', 'closed', 'closed']);
  });

  it('keeps no Engine.IO client for a refused handshake', async () => {
    const server = await startServer(initializeSocket, { maxConnections: 1 });
    const engineConnections: unknown[] = [];
    const engineErrors: { code: number; context: { message?: string } }[] = [];
    server.engine.on('connection', (conn: unknown) => engineConnections.push(conn));
    server.engine.on('connection_error', (err: { code: number; context: { message?: string } }) =>
      engineErrors.push(err),
    );
    await connectClient();

    // A raw handshake: no client library that could close anything itself.
    const response = await fetch(`${baseUrl}${PATH}/?EIO=4&transport=polling`);
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ code: 4, message: 'SERVER_FULL' });

    expect(server.engine.clientsCount).toBe(1);
    expect(engineConnections).toHaveLength(1);
    expect(engineErrors).toMatchObject([{ code: 4, context: { message: 'SERVER_FULL' } }]);
  });
});

describe('origin allowlist', () => {
  const allowed = 'https://allowed.example';

  describe('with CORS_ORIGINS set', () => {
    it.each(['websocket', 'polling'] as const)(
      'refuses a disallowed origin over %s',
      async (transport) => {
        const init = await importInitializeSocketWithEnv({ CORS_ORIGINS: allowed });
        const server = await startServer(init);

        await expect(
          connectClient({
            transports: [transport],
            extraHeaders: { origin: 'https://evil.example' },
          }),
        ).rejects.toThrow();
        expect(server.engine.clientsCount).toBe(0);
      },
    );

    it.each(['websocket', 'polling'] as const)(
      'accepts a listed origin over %s',
      async (transport) => {
        const init = await importInitializeSocketWithEnv({ CORS_ORIGINS: allowed });
        await startServer(init);

        await expect(
          connectClient({ transports: [transport], extraHeaders: { origin: allowed } }),
        ).resolves.toBeDefined();
      },
    );

    it('accepts a client that sends no Origin header (not a browser)', async () => {
      const init = await importInitializeSocketWithEnv({ CORS_ORIGINS: allowed });
      await startServer(init);

      await expect(connectClient()).resolves.toBeDefined();
    });

    it('answers the polling handshake with the listed origin only', async () => {
      const init = await importInitializeSocketWithEnv({ CORS_ORIGINS: allowed });
      await startServer(init);
      const handshake = `${baseUrl}${PATH}/?EIO=4&transport=polling`;

      const listed = await fetch(handshake, { headers: { origin: allowed } });
      expect(listed.status).toBe(200);
      expect(listed.headers.get('access-control-allow-origin')).toBe(allowed);
      await listed.text();

      const other = await fetch(handshake, { headers: { origin: 'https://evil.example' } });
      expect(other.status).toBe(403);
      expect(other.headers.get('access-control-allow-origin')).toBeNull();
      await other.text();
    });
  });

  it('accepts any origin when CORS_ORIGINS is empty', async () => {
    const init = await importInitializeSocketWithEnv({ CORS_ORIGINS: '' });
    await startServer(init);

    await expect(
      connectClient({ extraHeaders: { origin: 'https://anything.example' } }),
    ).resolves.toBeDefined();
  });
});
