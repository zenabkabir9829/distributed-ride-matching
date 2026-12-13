const http = require('http');
const mongoose = require('mongoose');
const app = require('./app');
const redis = require('./config/redis');
const { setupWebSocket } = require('./ws/socket');

const server = http.createServer(app);
const { wss, sub } = setupWebSocket(server);

const PORT = process.env.PORT || 4000;
server.listen(PORT, () => console.log(`Server running on ${PORT}`));

// Render/Docker send SIGTERM on every deploy. Stop taking new work, close the
// sockets and connections cleanly, and exit instead of being killed mid-request.
let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received, shutting down`);

  const force = setTimeout(() => process.exit(1), 10000);
  force.unref();

  try {
    for (const ws of wss.clients) {
      ws.close(1001, 'server shutting down');
      setTimeout(() => ws.terminate(), 2000).unref(); // clients that never answer the close frame
    }
    await new Promise((resolve) => server.close(resolve));
    await Promise.allSettled([sub.quit(), redis.quit(), mongoose.connection.close()]);
    process.exit(0);
  } catch (err) {
    console.error('Error during shutdown:', err.message);
    process.exit(1);
  }
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));