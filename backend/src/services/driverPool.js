const redis = require('../config/redis');
const { updateDriverLocation } = require('./location');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// One retry rides out a Redis blip without making a real outage much slower.
async function withRetry(fn, attempts = 2, delayMs = 150) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (i < attempts - 1) await sleep(delayMs);
    }
  }
  throw lastErr;
}

// Cancelled trip: free the driver and put them back at their last known position.
async function releaseAfterCancel(driverId) {
  await withRetry(async () => {
    await redis.del(`driver:${driverId}:status`);
    const lastPosRaw = await redis.get(`driver:${driverId}:lastpos`);
    if (lastPosRaw) {
      const { lat, lng } = JSON.parse(lastPosRaw);
      await redis.geoadd('drivers:locations', lng, lat, driverId);
    }
  });
}

// Completed trip: free the driver first (so the location script sees them as
// available), then put them in the pool at the drop-off point.
async function releaseAfterComplete(driverId, lat, lng) {
  await withRetry(async () => {
    await redis.del(`driver:${driverId}:status`, `driver:${driverId}:lastpos`);
    await updateDriverLocation(driverId, lat, lng);
  });
}

module.exports = { releaseAfterCancel, releaseAfterComplete };