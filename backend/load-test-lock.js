// Fires many simultaneous ride requests at ONE driver and checks that exactly
// one wins. Usage: node load-test-lock.js
// Env: BASE_URL (default http://localhost:4000), RIDERS (default 20), DRIVER_ID.
// Needs DEMO_LOGIN enabled on the server: it logs in as the driver and as each rider.
const axios = require('axios');

const BASE_URL = process.env.BASE_URL || 'http://localhost:4000';
const DRIVER_ID = process.env.DRIVER_ID || 'load-test-driver';
const RIDER_COUNT = Number(process.env.RIDERS || 20);

// Never throw on non-2xx: a 503 is a result we want to count, not a crash.
const http = axios.create({ baseURL: BASE_URL, validateStatus: () => true });

async function login(userId, role) {
  const res = await http.post('/auth/demo-login', { userId, role });
  if (res.status !== 200) throw new Error(`Demo login failed for ${userId} (HTTP ${res.status}): ${JSON.stringify(res.data)}`);
  return { Authorization: `Bearer ${res.data.token}` };
}

async function testConcurrentLock() {
  // Put the driver in the pool so every run starts from "available".
  const driverAuth = await login(DRIVER_ID, 'driver');
  const reset = await http.post(`/driver/${DRIVER_ID}/location`, { lat: 26.9124, lng: 75.7873 }, { headers: driverAuth });
  if (reset.status !== 200) throw new Error(`Could not place driver (HTTP ${reset.status}): ${JSON.stringify(reset.data)}`);

  const riders = Array.from({ length: RIDER_COUNT }, (_, i) => `load-rider-${Date.now()}-${i}`);
  // The rider id comes from the token, so each rider needs their own login.
  const riderAuth = Object.fromEntries(await Promise.all(riders.map(async (id) => [id, await login(id, 'rider')])));

  const results = await Promise.all(
    riders.map((riderId) =>
      http
        .post('/rides/request', { driverId: DRIVER_ID, riderLat: 26.91, riderLng: 75.78 }, { headers: riderAuth[riderId] })
        .then((res) => ({ riderId, status: res.status, ...res.data }))
        .catch((err) => ({ riderId, status: 0, error: err.message }))
    )
  );

  const winners = results.filter((r) => r.success);
  // A correct rejection is a normal 200 {success:false, reason:"Driver already assigned"}.
  // Network errors, 4xx and 5xx are NOT "blocked correctly": they are problems.
  const blocked = results.filter((r) => !r.success && r.status === 200 && r.reason === 'Driver already assigned');
  const other = results.filter((r) => !winners.includes(r) && !blocked.includes(r));

  console.log(`Total requests:      ${results.length}`);
  console.log(`Successful matches:  ${winners.length}   (expected 1)`);
  console.log(`Blocked (correctly): ${blocked.length}   (expected ${results.length - 1})`);
  console.log(`Other / errors:      ${other.length}   (expected 0)`);
  if (winners[0]) console.log('Winner:', winners[0]);
  if (other.length) console.log('First unexpected result:', other[0]);
  if (winners.length === 0 && other.length === 0) {
    console.log('Nobody won: the driver is probably still busy from an earlier run. Cancel that trip or wait for the busy flag to expire.');
  }

  // Cancel the winning trip so the script can be run again straight away.
  if (winners[0]) await http.post(`/rides/${winners[0].tripId}/cancel`, {}, { headers: riderAuth[winners[0].riderId] });

  const ok = winners.length === 1 && other.length === 0;
  console.log(ok ? 'PASS' : 'FAIL');
  process.exit(ok ? 0 : 1);
}

testConcurrentLock().catch((err) => {
  console.error('Load test could not run:', err.message);
  process.exit(1);
});