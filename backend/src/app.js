const express = require('express');
const cors = require('cors');
const mongoose = require('mongoose');
const Trip = require('./models/Trip');
const redis = require('./config/redis');
const connectMongo = require('./config/mongo');
const { assignDriver } = require('./services/matching');
const { updateDriverLocation } = require('./services/location');
const { sendToUser } = require('./ws/socket');
const { trackRiderDemand, getSurgeMultiplier } = require('./services/pricing');
const { register, httpRequestDuration } = require('./metrics');
const ACTIVE_STATUSES = ['assigned', 'ongoing'];

// Called when the atomic update matched nothing: either no such trip, or it's
// already finished. Tell the caller which.
async function respondNotActive(tripId, res) {
  const existing = await Trip.findById(tripId);
  if (!existing) return res.status(404).json({ error: 'Trip not found' });
  return res.status(400).json({ error: `Trip already ${existing.status}` });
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
    httpRequestDuration.labels(req.method, req.path, res.statusCode).observe(duration);
  });
  next();
});
app.get('/metrics', async (req, res) => {
  res.set('Content-Type', register.contentType);
  res.end(await register.metrics());
});
connectMongo();
app.post('/rides/:tripId/cancel', async (req, res) => {
  try {
    const { tripId } = req.params;
    const { cancelledBy } = req.body; // 'rider' or 'driver'

    if (!mongoose.isValidObjectId(tripId)) return res.status(404).json({ error: 'Trip not found' });

    // Atomic check-and-set: only an ACTIVE trip can be cancelled, and if cancel and
    // complete race, exactly one of them wins.
    const trip = await Trip.findOneAndUpdate(
      { _id: tripId, status: { $in: ACTIVE_STATUSES } },
      { status: 'cancelled' },
      { new: true }
    );
    if (!trip) return respondNotActive(tripId, res);

    // Free the driver back into the pool at their last known location
    await redis.del(`driver:${trip.driverId}:status`);

    const lastPosRaw = await redis.get(`driver:${trip.driverId}:lastpos`);
    if (lastPosRaw) {
      const { lat, lng } = JSON.parse(lastPosRaw);
      await redis.geoadd('drivers:locations', lng, lat, trip.driverId);
    }

    // Notify both sides
    sendToUser(trip.riderId, { type: 'ride_cancelled', tripId, cancelledBy });
    sendToUser(trip.driverId, { type: 'ride_cancelled', tripId, cancelledBy });

    res.json({ success: true, tripId, status: 'cancelled' });
  } catch (err) {
    console.error('Error in rides/cancel:', err.message);
    res.status(503).json({ error: 'Service temporarily unavailable' });
  }
});
app.get('/pricing/surge', async (req, res) => {
  try {
    const { lat, lng } = req.query;
    const multiplier = await getSurgeMultiplier(parseFloat(lat), parseFloat(lng));
    res.json({ surgeMultiplier: multiplier });
  } catch (err) {
    console.error('Redis error in pricing/surge:', err.message);
    res.status(503).json({ error: 'Service temporarily unavailable' });
  }
});

app.post('/rides/demand-signal', async (req, res) => {
  try {
    const { riderId } = req.body;
    await trackRiderDemand(riderId);
    res.json({ status: 'tracked' });
  } catch (err) {
    console.error('Redis error in demand-signal:', err.message);
    res.status(503).json({ error: 'Service temporarily unavailable' });
  }
});

app.post('/driver/:id/location', async (req, res) => {
  try {
    const { id } = req.params;
    const { lat, lng, riderId } = req.body;

    const latN = Number(lat);
    const lngN = Number(lng);
    if (!Number.isFinite(latN) || !Number.isFinite(lngN) ||
        Math.abs(latN) > 85.05112878 || Math.abs(lngN) > 180) {
      return res.status(400).json({ error: 'lat/lng must be valid coordinates' });
    }

    const available = await updateDriverLocation(id, latN, lngN);

    if (riderId) {
      sendToUser(riderId, { type: 'driver_location', driverId: id, lat: latN, lng: lngN });
    }

    res.json({ status: 'updated', id, lat: latN, lng: lngN, available });
  } catch (err) {
    console.error('Redis error in location update:', err.message);
    res.status(503).json({ error: 'Service temporarily unavailable' });
  }
});

app.get('/riders/nearby-drivers', async (req, res) => {
  try {
    const { lat, lng, radiusKm = 5 } = req.query;
    const results = await redis.geosearch(
      'drivers:locations', 'FROMLONLAT', lng, lat,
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

app.post('/rides/request', async (req, res) => {
  try {
    const { driverId, riderId, riderLat, riderLng } = req.body;
    const result = await assignDriver(driverId, riderId, riderLat, riderLng);
    res.json(result);
  } catch (err) {
    console.error('Error in rides/request:', err.message);
    res.status(503).json({ error: 'Service temporarily unavailable' });
  }
});

app.post('/rides/:tripId/complete', async (req, res) => {
  try {
    const { tripId } = req.params;
    const latN = Number(req.body.lat);
    const lngN = Number(req.body.lng);

    if (!mongoose.isValidObjectId(tripId)) return res.status(404).json({ error: 'Trip not found' });
    if (!Number.isFinite(latN) || !Number.isFinite(lngN) ||
        Math.abs(latN) > 85.05112878 || Math.abs(lngN) > 180) {
      return res.status(400).json({ error: 'lat/lng must be valid coordinates' });
    }

    // Atomic check-and-set: a cancelled or already-completed trip can't be completed.
    const trip = await Trip.findOneAndUpdate(
      { _id: tripId, status: { $in: ACTIVE_STATUSES } },
      { status: 'completed', endLocation: { lat: latN, lng: lngN } },
      { new: true }
    );
    if (!trip) return respondNotActive(tripId, res);

    // Free the driver first (so the location script sees them as available), then
    // put them in the pool at the drop-off point.
    await redis.del(`driver:${trip.driverId}:status`, `driver:${trip.driverId}:lastpos`);
    await updateDriverLocation(trip.driverId, latN, lngN);

    res.json({ success: true, tripId, status: 'completed' });
  } catch (err) {
    console.error('Error in rides/complete:', err.message);
    res.status(503).json({ error: 'Service temporarily unavailable' });
  }
});

module.exports = app;