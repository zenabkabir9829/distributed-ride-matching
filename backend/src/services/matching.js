const redis = require('../config/redis');
const Redlock = require('redlock').default;
const Trip = require('../models/Trip');
const { rideRequestCounter, lockContentionCounter } = require('../metrics');
const { sendToUser } = require('../ws/socket');
const { parseCoords } = require('../validation');

const redlock = new Redlock([redis], {
  retryCount: 3,
  retryDelay: 200,
});

// An expected "no" (driver taken, driver offline). Anything else thrown inside
// assignDriver is treated as an infrastructure failure and never shown to callers.
class AssignmentRejected extends Error {}

function calculateETA(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const dLat = (lat2 - lat1) * (Math.PI / 180);
  const dLng = (lng2 - lng1) * (Math.PI / 180);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * (Math.PI / 180)) *
      Math.cos(lat2 * (Math.PI / 180)) *
      Math.sin(dLng / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  const distanceKm = R * c;

  const avgSpeedKmh = 25;
  const etaMinutes = Math.ceil((distanceKm / avgSpeedKmh) * 60);

  return { distanceKm: parseFloat(distanceKm.toFixed(2)), etaMinutes };
}

// Busy flag expires on its own so a crashed instance can never strand a driver forever.
// Complete/cancel delete it explicitly; this is only the safety net.
const BUSY_TTL_SEC = 30 * 60;

// Redlock reports "someone else holds the lock" and "Redis is unreachable" with
// the same ExecutionError. The per-attempt votes tell them apart: a held lock
// shows up as ResourceLockedError, a dead Redis as a connection error.
async function isLockContention(err) {
  if (!err || err.name !== 'ExecutionError' || !Array.isArray(err.attempts) || err.attempts.length === 0) {
    return false;
  }
  try {
    const lastAttempt = await err.attempts[err.attempts.length - 1];
    const errors = [...lastAttempt.votesAgainst.values()];
    return errors.length > 0 && errors.every((e) => e && e.name === 'ResourceLockedError');
  } catch {
    return false;
  }
}

async function assignDriver(driverId, riderId, riderLat, riderLng) {
  const lockKey = `lock:driver:${driverId}`;
  let lock;
  try {
    lock = await redlock.acquire([lockKey], 5000);
  } catch (err) {
    if (await isLockContention(err)) {
      // Another request is still assigning this driver: a lost race, not an outage.
      lockContentionCounter.inc();
      rideRequestCounter.labels('failed').inc();
      return { success: false, reason: 'Driver already assigned' };
    }
    console.error('Redlock/Redis unavailable:', err.message);
    rideRequestCounter.labels('infra_error').inc();
    return { success: false, reason: 'Service temporarily unavailable', infra: true };
  }

  // Track what we've changed so a failure part-way through can be undone.
  let claimed = false;      // busy flag + lastpos written
  let removedFromGeo = false;
  let trip = null;
  let driverLat = null;
  let driverLng = null;

  try {
    const status = await redis.get(`driver:${driverId}:status`);
    if (status === 'busy') {
      lockContentionCounter.inc();
      throw new AssignmentRejected('Driver already assigned');
    }

    // A driver who isn't in the geo pool is offline, unknown, or already matched.
    // Matching them would create a trip for someone who can't accept it.
    const [driverPos] = await redis.geopos('drivers:locations', driverId);
    if (!driverPos) throw new AssignmentRejected('Driver not available');
    [driverLng, driverLat] = driverPos.map(parseFloat);

    // 0 is a valid coordinate, so check for presence, not truthiness.
    const rider = parseCoords(riderLat, riderLng);
    const eta = rider ? calculateETA(rider.lat, rider.lng, driverLat, driverLng) : null;

    // Order matters: do the step most likely to fail (Mongo) BEFORE removing the
    // driver from the pool, so the common failure leaves nothing to undo.
    await redis.set(`driver:${driverId}:status`, 'busy', 'EX', BUSY_TTL_SEC);
    claimed = true;

    await redis.set(
      `driver:${driverId}:lastpos`,
      JSON.stringify({ lat: driverLat, lng: driverLng }),
      'EX', BUSY_TTL_SEC
    );

    trip = await Trip.create({ driverId, riderId, status: 'assigned' });

    await redis.zrem('drivers:locations', driverId);
    removedFromGeo = true;

    sendToUser(driverId, { type: 'new_ride_request', riderId, tripId: trip._id });

    rideRequestCounter.labels('success').inc();
    return { success: true, driverId, riderId, tripId: trip._id, eta };
  } catch (err) {
    // E11000 = the unique "one active trip" index fired. This is NOT an infra
    // failure, and we must not run the normal rollback: for a driver conflict the
    // busy flag is correct and must stay; for a rider conflict the driver was
    // never really taken, so only our busy flag needs clearing.
    if (err && err.code === 11000) {
      if (err.keyPattern && err.keyPattern.riderId) {
        await redis.del(`driver:${driverId}:status`, `driver:${driverId}:lastpos`).catch(() => {});
        rideRequestCounter.labels('failed').inc();
        return { success: false, reason: 'Rider already has an active trip' };
      }
      // The driver really is on another trip, so keep them out of search results too.
      await redis.zrem('drivers:locations', driverId).catch(() => {});
      lockContentionCounter.inc();
      rideRequestCounter.labels('failed').inc();
      return { success: false, reason: 'Driver already assigned' };
    }
    if (err instanceof AssignmentRejected) {
      rideRequestCounter.labels('failed').inc();
      return { success: false, reason: err.message };
    }

    // Anything else is unexpected (Redis/Mongo down, bug). Undo what we did and
    // keep the internal error message out of the response.
    console.error('assignDriver failed:', err.message);
    if (claimed) {
      await rollbackAssignment({ driverId, trip, removedFromGeo, driverLat, driverLng });
    }
    rideRequestCounter.labels('infra_error').inc();
    return { success: false, reason: 'Service temporarily unavailable', infra: true };
  } finally {
    if (lock) await lock.release().catch(() => {});
  }
}

// Compensating actions: best-effort undo of a half-finished assignment.
// Each step is isolated so one failing (e.g. Redis down) doesn't skip the rest.
async function rollbackAssignment({ driverId, trip, removedFromGeo, driverLat, driverLng }) {
  const attempt = async (label, fn) => {
    try { await fn(); } catch (e) { console.error(`Rollback step "${label}" failed:`, e.message); }
  };

  if (trip) {
    await attempt('cancel trip', () => Trip.findByIdAndUpdate(trip._id, { status: 'cancelled' }));
  }
  if (removedFromGeo && driverLat !== null && driverLng !== null) {
    await attempt('restore geo', () => redis.geoadd('drivers:locations', driverLng, driverLat, driverId));
  }
  await attempt('clear busy', () => redis.del(`driver:${driverId}:status`));
}

module.exports = { assignDriver, calculateETA, BUSY_TTL_SEC };