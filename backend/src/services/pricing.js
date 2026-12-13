const redis = require('../config/redis');

const DEMAND_SET_KEY = 'demand:active-riders';

// Call this when a rider requests a ride (before matching)
async function trackRiderDemand(riderId) {
  await redis.sadd(DEMAND_SET_KEY, riderId);
  // Set overall set to expire cleanup after 60s of no new activity
  // (simple approach: also track per-rider TTL key, remove from set via a sweep)
  await redis.setex(`demand:rider:${riderId}`, 60, '1');
}

// Counts riders whose 60s TTL key is still alive and sweeps the rest out of the
// set. One pipelined round trip instead of one EXISTS per rider.
async function countActiveDemand() {
  const riderIds = await redis.smembers(DEMAND_SET_KEY);
  if (riderIds.length === 0) return 0;

  const results = await redis
    .pipeline(riderIds.map((id) => ['exists', `demand:rider:${id}`]))
    .exec();

  let active = 0;
  const stale = [];
  results.forEach(([err, exists], i) => {
    if (err) throw err;
    if (exists) active++;
    else stale.push(riderIds[i]);
  });

  if (stale.length > 0) await redis.srem(DEMAND_SET_KEY, ...stale);
  return active;
}

async function getSurgeMultiplier(lat, lng, radiusKm = 5) {
  const nearbyDrivers = await redis.geosearch(
    'drivers:locations', 'FROMLONLAT', lng, lat,
    'BYRADIUS', radiusKm, 'km'
  );
  const availableDrivers = nearbyDrivers.length;

  const activeDemand = await countActiveDemand();

  if (availableDrivers === 0) return 2.5;

  const ratio = activeDemand / availableDrivers;

  if (ratio >= 3) return 2.0;
  if (ratio >= 2) return 1.5;
  if (ratio >= 1) return 1.2;
  return 1.0;
}

module.exports = { trackRiderDemand, getSurgeMultiplier };