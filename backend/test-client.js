// Connects to the WebSocket server as a user and prints every event it receives.
// Usage: node test-client.js [userId] [rider|driver]   (needs DEMO_LOGIN enabled)
const axios = require('axios');
const WebSocket = require('ws');

const BASE_URL = process.env.BASE_URL || 'http://localhost:4000';
const userId = process.argv[2] || 'riderA';
const role = process.argv[3] || 'rider';

async function main() {
  const { data } = await axios.post(`${BASE_URL}/auth/demo-login`, { userId, role });
  const ws = new WebSocket(BASE_URL.replace(/^http/, 'ws'));

  ws.on('open', () => {
    console.log(`Connected as ${userId} (${role})`);
    ws.send(JSON.stringify({ type: 'register', token: data.token }));
  });

  ws.on('message', (msg) => {
    console.log('Received:', msg.toString());
  });

  ws.on('close', (code, reason) => {
    console.log(`Closed: ${code} ${reason}`);
    process.exit(code === 4401 ? 1 : 0);
  });
}

main().catch((err) => {
  console.error('Could not start:', err.response?.data || err.message);
  process.exit(1);
});