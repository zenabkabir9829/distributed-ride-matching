const WebSocket = require('ws');
const crypto = require('crypto');
const redis = require('../config/redis');
const { verifyToken } = require('../auth');

const CHANNEL = 'ws:events';
const INSTANCE_ID = crypto.randomUUID(); // identifies this process so we skip our own broadcasts

const MAX_PAYLOAD_BYTES = 16 * 1024; // register/ping frames are tiny; the ws default is 100 MiB
const HEARTBEAT_MS = 30000;

let clients = new Map(); // userId -> ws connection (only users connected to THIS instance)

function deliverLocal(userId, data) {
  const ws = clients.get(userId);
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(data));
    return true;
  }
  return false;
}

function setupWebSocket(server) {
  const wss = new WebSocket.Server({ server, maxPayload: MAX_PAYLOAD_BYTES });

  // Drop connections that stopped answering pings (closed laptop, dead mobile
  // network). The ping also keeps idle sockets alive through proxies that cut
  // quiet connections.
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, HEARTBEAT_MS);
  heartbeat.unref();
  wss.on('close', () => clearInterval(heartbeat));

  wss.on('connection', (ws) => {
    // A socket that never proves who it is gets closed after 10 seconds.
    const authTimer = setTimeout(() => {
      if (!ws.userId) ws.close(4401, 'Unauthorized');
    }, 10000);
    authTimer.unref();

    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });

    // ws emits 'error' for malformed or oversized frames. With no listener,
    // Node throws it as an uncaught exception, so one bad client could crash
    // the whole server.
    ws.on('error', (err) => console.error('WebSocket client error:', err.message));

    ws.on('message', (msg) => {
      let data;
      try {
        data = JSON.parse(msg);
      } catch {
        return; // ignore malformed frames instead of crashing the process
      }
      if (data && data.type === 'register') {
        // The user id comes from the verified token, never from what the client claims.
        let user;
        try {
          user = verifyToken(data.token);
        } catch {
          ws.close(4401, 'Unauthorized');
          return;
        }
        ws.userId = user.userId;
        clients.set(user.userId, ws);
        console.log(`Registered: ${user.userId}`);
      }
    });
    ws.on('close', () => {
      clearTimeout(authTimer);
      for (const [id, sock] of clients.entries()) {
        if (sock === ws) clients.delete(id);
      }
    });
  });

  // Subscribe to events published by OTHER instances. A subscribed ioredis
  // connection can't run normal commands, so it needs its own connection.
  const sub = redis.duplicate();
  sub.on('error', (err) => console.error('Redis subscriber error:', err.message));
  sub.subscribe(CHANNEL).catch((err) => console.error('Subscribe failed:', err.message));
  sub.on('message', (channel, raw) => {
    if (channel !== CHANNEL) return;
    try {
      const { origin, userId, data } = JSON.parse(raw);
      if (origin === INSTANCE_ID) return; // already delivered locally by the sender
      deliverLocal(userId, data);
    } catch (err) {
      console.error('Bad pub/sub message:', err.message);
    }
  });

  return { wss, clients, sub };
}

// Delivers locally if the user is connected here, and always broadcasts so the
// instance that actually holds the socket (if it's another one) can deliver.
function sendToUser(userId, data) {
  const delivered = deliverLocal(userId, data);
  redis
    .publish(CHANNEL, JSON.stringify({ origin: INSTANCE_ID, userId, data }))
    .catch((err) => console.error('Pub/sub publish failed:', err.message));
  return delivered;
}

module.exports = { setupWebSocket, sendToUser, CHANNEL };