const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
const Trip = require('./models/Trip');
const redis = require('./config/redis');
const connectMongo = require('./config/mongo');
const { assignDriver, BUSY_TTL_SEC } = require('./services/matching');
const { updateDriverLocation } = require('./services/location');
const { releaseAfterCancel, releaseAfterComplete } = require('./services/driverPool');
const { sendToUser } = require('./ws/socket');
const { trackRiderDemand, getSurgeMultiplier } = require('./services/pricing');
const { register, httpRequestDuration } = require('./metrics');
const { isValidId, parseCoords, parseRadiusKm } = require('./validation');
const { requireAuth, signToken, ROLES, ID_PATTERN } = require('./auth');
const ACTIVE_STATUSES = ['assigned', 'ongoing'];

// Called when the atomic update matched nothing: no such trip, the caller is not
// allowed to touch it, or it's already finished. Tell the caller which.
// allowedFields = which trip fields may hold the caller's id (e.g. ['driverId']).
async function respondNotActive(tripId, userId, allowedFields, res) {
  const existing = await Trip.findById(tripId);
  if (!existing) return res.status(404).json({ error: 'Trip not found' });
  if (!allowedFields.some((field) => existing[field] === userId)) {
    return res.status(403).json({ error: 'Not your trip' });
  }
  return res.status(400).json({ error: `Trip already ${existing.status}` });
}

// A notification must never turn a finished operation into an error response.
function notify(userId, message) {
  try {
    sendToUser(userId, message);
  } catch (err) {
    console.error(`Notify ${userId} failed:`, err.message);
  }
}

const app = express();
app.use(cors());
app.use(express.json());
app.use((req, res, next) => {
  console.log(`[PORT ${process.env.PORT || 4000}] ${req.method} ${req.path}`);
  next();
});
app.use((req, res, next) => {
  const start = process.hrtime();
  res.on('finish', () => {
    const [sec, nano] = process.hrtime(start);
    const duration = sec + nano / 1e9;
    // Label by the route PATTERN ("/rides/:tripId/cancel"), not the raw URL.
    // Raw paths create a new time series per trip id and per random 404 probe,
    // which grows Prometheus (and this process) without bound.
    const route = req.route ? `${req.baseUrl || ''}${req.route.path}` : 'unmatched';
    httpRequestDuration.labels(req.method, route, res.statusCode).observe(duration);
  });
  next();
});
app.get('/metrics', async (req, res) => {
  res.set('Content-Type', register.contentType);
  res.end(await register.metrics());
});

// Connection retries with backoff inside connectMongo; this catch only fires if
// it gives up (tests), so a failed connect can never become an unhandled rejection.
connectMongo().catch((err) => console.error('MongoDB connection failed:', err.message));

// DEMO LOGIN: there is no user database, so this hands a token to anyone who asks for
// one. It stands in for a real login (password / OTP / OAuth) so the rest of the
// system can be protected and tested. Set DEMO_LOGIN=off to disable it.
app.post('/auth/demo-login', (req, res) => {
  if (process.env.DEMO_LOGIN === 'off') return res.status(404).json({ error: 'Not found' });
  const { userId, role } = req.body || {};
  if (typeof userId !== 'string' || !ID_PATTERN.test(userId) || !ROLES.includes(role)) {
    return res.status(400).json({ error: 'userId (letters, digits, _ or -) and role (rider or driver) are required' });
  }
  res.json({ token: signToken(userId, role), userId, role, expiresIn: '1h' });
});

app.post('/rides/:tripId/cancel', requireAuth(), async (req, res) => {
  try {
    const { tripId } = req.params;
    const { userId, role: cancelledBy } = req.user; // who cancels comes from the token, not the body

    if (!mongoose.isObjectIdOrHexString(tripId)) return res.status(404).json({ error: 'Trip not found' });

    // Atomic check-and-set: only an ACTIVE trip can be cancelled, only by its own
    // rider or driver, and if cancel and complete race, exactly one of them wins.
    const trip = await Trip.findOneAndUpdate(
      { _id: tripId, status: { $in: ACTIVE_STATUSES }, $or: [{ driverId: userId }, { riderId: userId }] },
      { status: 'cancelled' },
      { returnDocument: 'after' }
    );
    if (!trip) return respondNotActive(tripId, userId, ['driverId', 'riderId'], res);

    // The trip IS cancelled now. If freeing the driver fails, say so but don't
    // report an error: the client would retry and just get "already cancelled",
    // while the busy flag's TTL is what ultimately frees the driver.
    let driverReleased = true;
    try {
      await releaseAfterCancel(trip.driverId);
    } catch (err) {
      driverReleased = false;
      console.error(
        `Trip ${tripId} cancelled but driver ${trip.driverId} was not released ` +
        `(busy flag expires within ${BUSY_TTL_SEC / 60} min):`, err.message
      );
    }

    // Notify both sides
    notify(trip.riderId, { type: 'ride_cancelled', tripId, cancelledBy });
    notify(trip.driverId, { type: 'ride_cancelled', tripId, cancelledBy });

    res.json({ success: true, tripId, status: 'cancelled', driverReleased });
  } catch (err) {
    console.error('Error in rides/cancel:', err.message);
    res.status(503).json({ error: 'Service temporarily unavailable' });
  }
});
app.get('/pricing/surge', requireAuth(), async (req, res) => {
  try {
    const coords = parseCoords(req.query.lat, req.query.lng);
    if (!coords) return res.status(400).json({ error: 'lat/lng must be valid coordinates' });

    const multiplier = await getSurgeMultiplier(coords.lat, coords.lng);
    res.json({ surgeMultiplier: multiplier });
  } catch (err) {
    console.error('Redis error in pricing/surge:', err.message);
    res.status(503).json({ error: 'Service temporarily unavailable' });
  }
});

app.post('/rides/demand-signal', requireAuth('rider'), async (req, res) => {
  try {
    await trackRiderDemand(req.user.userId);
    res.json({ status: 'tracked' });
  } catch (err) {
    console.error('Redis error in demand-signal:', err.message);
    res.status(503).json({ error: 'Service temporarily unavailable' });
  }
});

app.post('/driver/:id/location', requireAuth('driver'), async (req, res) => {
  try {
    const { id } = req.params;
    const body = req.body || {};
    const { riderId } = body;

    // A driver may only report their own location.
    if (req.user.userId !== id) return res.status(403).json({ error: 'You can only update your own location' });
    const coords = parseCoords(body.lat, body.lng);
    if (!coords) return res.status(400).json({ error: 'lat/lng must be valid coordinates' });
    if (riderId !== undefined && !isValidId(riderId)) {
      return res.status(400).json({ error: 'invalid riderId' });
    }

    const available = await updateDriverLocation(id, coords.lat, coords.lng);

    if (riderId) {
      notify(riderId, { type: 'driver_location', driverId: id, lat: coords.lat, lng: coords.lng });
    }

    res.json({ status: 'updated', id, lat: coords.lat, lng: coords.lng, available });
  } catch (err) {
    console.error('Redis error in location update:', err.message);
    res.status(503).json({ error: 'Service temporarily unavailable' });
  }
});

app.get('/riders/nearby-drivers', requireAuth(), async (req, res) => {
  try {
    const coords = parseCoords(req.query.lat, req.query.lng);
    if (!coords) return res.status(400).json({ error: 'lat/lng must be valid coordinates' });
    const radiusKm = parseRadiusKm(req.query.radiusKm);
    if (radiusKm === null) return res.status(400).json({ error: 'radiusKm must be a number between 0 and 100' });

    const results = await redis.geosearch(
      'drivers:locations', 'FROMLONLAT', coords.lng, coords.lat,
      'BYRADIUS', radiusKm, 'km', 'ASC',
      'WITHCOORD'
    );

    const drivers = results.map(([id, [dLng, dLat]]) => ({
      id,
      lat: parseFloat(dLat),
      lng: parseFloat(dLng),
    }));

    res.json({ drivers });
  } catch (err) {
    console.error('Redis error in nearby-drivers:', err.message);
    res.status(503).json({ error: 'Service temporarily unavailable' });
  }
});

app.post('/rides/request', requireAuth('rider'), async (req, res) => {
  try {
    const { driverId, riderLat, riderLng } = req.body || {};
    const riderId = req.user.userId; // the rider is whoever the token says, never the body

    if (!isValidId(driverId)) {
      return res.status(400).json({ error: 'driverId is required' });
    }
    // Rider position is optional (it only feeds the ETA), but if it's there it must be real.
    let rider = null;
    if (riderLat !== undefined || riderLng !== undefined) {
      rider = parseCoords(riderLat, riderLng);
      if (!rider) return res.status(400).json({ error: 'riderLat/riderLng must be valid coordinates' });
    }

    const result = await assignDriver(driverId, riderId, rider && rider.lat, rider && rider.lng);
    // An infrastructure failure is a 503, not a 200 with success:false: load
    // balancers, monitoring and clients all key off the status code.
    res.status(result.infra ? 503 : 200).json(result);
  } catch (err) {
    console.error('Error in rides/request:', err.message);
    res.status(503).json({ error: 'Service temporarily unavailable' });
  }
});

app.post('/rides/:tripId/complete', requireAuth('driver'), async (req, res) => {
  try {
    const { tripId } = req.params;
    const { userId } = req.user;

    if (!mongoose.isObjectIdOrHexString(tripId)) return res.status(404).json({ error: 'Trip not found' });
    const coords = parseCoords(req.body && req.body.lat, req.body && req.body.lng);
    if (!coords) return res.status(400).json({ error: 'lat/lng must be valid coordinates' });

    // Atomic check-and-set: only the trip's own driver can complete it, and a
    // cancelled or already-completed trip can't be completed.
    const trip = await Trip.findOneAndUpdate(
      { _id: tripId, driverId: userId, status: { $in: ACTIVE_STATUSES } },
      { status: 'completed', endLocation: { lat: coords.lat, lng: coords.lng } },
      { returnDocument: 'after' }
    );
    if (!trip) return respondNotActive(tripId, userId, ['driverId'], res);

    // Same reasoning as cancel: the trip is completed, so report that.
    let driverReleased = true;
    try {
      await releaseAfterComplete(trip.driverId, coords.lat, coords.lng);
    } catch (err) {
      driverReleased = false;
      console.error(
        `Trip ${tripId} completed but driver ${trip.driverId} was not released ` +
        `(busy flag expires within ${BUSY_TTL_SEC / 60} min):`, err.message
      );
    }

    res.json({ success: true, tripId, status: 'completed', driverReleased });
  } catch (err) {
    console.error('Error in rides/complete:', err.message);
    res.status(503).json({ error: 'Service temporarily unavailable' });
  }
});

app.use((req, res) => res.status(404).json({ error: 'Not found' }));

// Malformed JSON bodies, oversized bodies, etc. Without this Express answers
// with an HTML error page.
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  const status = err.status || err.statusCode || 500;
  if (status >= 500) {
    console.error('Unhandled error:', err.message);
    return res.status(500).json({ error: 'Internal server error' });
  }
  res.status(status).json({ error: 'Invalid request' });
});

module.exports = app;