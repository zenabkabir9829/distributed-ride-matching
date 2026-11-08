const redis = require('../config/redis');
const { BUSY_TTL_SEC } = require('./matching');

// Runs atomically inside Redis. A busy driver must NOT be re-added to the geo
// pool, but we still record where they are so a later cancel restores them
// to their current position instead of the stale pickup position.
// assignDriver sets the busy flag BEFORE zrem, so every interleaving with
// this script ends with the driver out of the pool.
const UPDATE_LOCATION_LUA = `
local status = redis.call('GET', KEYS[2])
if status == 'busy' then
  redis.call('SET', KEYS[3], ARGV[4], 'EX', ARGV[5])
  return 0
end
redis.call('GEOADD', KEYS[1], ARGV[1], ARGV[2], ARGV[3])
return 1
`;

redis.defineCommand('updateDriverLocation', { numberOfKeys: 3, lua: UPDATE_LOCATION_LUA });

// true = added/updated in the searchable pool, false = driver is busy
async function updateDriverLocation(driverId, lat, lng) {
  const added = await redis.updateDriverLocation(
    'drivers:locations',
    `driver:${driverId}:status`,
    `driver:${driverId}:lastpos`,
    lng, lat, driverId,
    JSON.stringify({ lat, lng }),
    BUSY_TTL_SEC
  );
  return added === 1;
}

module.exports = { updateDriverLocation };