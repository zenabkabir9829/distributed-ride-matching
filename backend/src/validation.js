// Shared input validation. Every public endpoint goes through these so bad input
// becomes a 400 instead of a Redis error, a 503, or a junk key in Redis.

// Redis GEO only accepts latitudes inside this range.
const MAX_LAT = 85.05112878;
const MAX_LNG = 180;

// IDs end up inside Redis keys and log lines, so keep them boring and bounded.
const ID_PATTERN = /^[A-Za-z0-9_.:@-]{1,128}$/;

function isValidId(value) {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

// Accepts a number or a non-empty numeric string. Rejects null, '', booleans and
// arrays, which Number() would otherwise quietly turn into 0 or 5.
function toNumber(value) {
  if (typeof value === 'number') return value;
  if (typeof value === 'string' && value.trim() !== '') return Number(value);
  return NaN;
}

// Returns { lat, lng } as numbers, or null if either one is missing/invalid.
// 0 is a perfectly valid coordinate.
function parseCoords(lat, lng) {
  const latN = toNumber(lat);
  const lngN = toNumber(lng);
  if (!Number.isFinite(latN) || !Number.isFinite(lngN)) return null;
  if (Math.abs(latN) > MAX_LAT || Math.abs(lngN) > MAX_LNG) return null;
  return { lat: latN, lng: lngN };
}

// Search radius in km: positive and bounded so one request can't scan the world.
function parseRadiusKm(value, fallback = 5, max = 100) {
  if (value === undefined) return fallback;
  const n = toNumber(value);
  if (!Number.isFinite(n) || n <= 0 || n > max) return null;
  return n;
}

module.exports = { MAX_LAT, MAX_LNG, ID_PATTERN, isValidId, toNumber, parseCoords, parseRadiusKm };