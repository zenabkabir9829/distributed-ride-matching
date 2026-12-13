// Needs Redis only: Mongo connection and Trip model are mocked.
jest.mock('../src/config/mongo', () => jest.fn().mockResolvedValue());
jest.mock('../src/models/Trip');

const request = require('supertest');
const Trip = require('../src/models/Trip');
const app = require('../src/app');
const redis = require('../src/config/redis');
const { assignDriver } = require('../src/services/matching');
const { signToken } = require('../src/auth');

const DRIVER = 'trips-driver';
const TRIP_ID = '64b7f0c2a1b2c3d4e5f60718';
const RIDER = 'trips-rider';
const bearer = (id, role) => ({ Authorization: `Bearer ${signToken(id, role)}` });
const asDriver = bearer(DRIVER, 'driver');
const asRider = bearer(RIDER, 'rider');

async function reset() {
  await redis.del(`driver:${DRIVER}:status`, `driver:${DRIVER}:lastpos`);
  await redis.zrem('drivers:locations', DRIVER);
}

beforeEach(async () => {
  jest.restoreAllMocks();
  Trip.create.mockReset();
  Trip.findById.mockReset();
  Trip.findOneAndUpdate.mockReset();
  await reset();
  await redis.geoadd('drivers:locations', 75.7873, 26.9124, DRIVER);
});

afterAll(async () => {
  await reset();
  await redis.quit();
});

describe('unique "one active trip" index conflicts in assignDriver', () => {
  it('driver conflict: fails cleanly and KEEPS the existing busy flag', async () => {
    Trip.create.mockRejectedValue(Object.assign(new Error('E11000'), { code: 11000, keyPattern: { driverId: 1 } }));

    const res = await assignDriver(DRIVER, 'rider-1', 26.91, 75.78);

    expect(res).toEqual({ success: false, reason: 'Driver already assigned' });
    expect(await redis.get(`driver:${DRIVER}:status`)).toBe('busy'); // must NOT be cleared
  });

  it('rider conflict: fails cleanly, clears our busy flag, driver stays in the pool', async () => {
    Trip.create.mockRejectedValue(Object.assign(new Error('E11000'), { code: 11000, keyPattern: { riderId: 1 } }));

    const res = await assignDriver(DRIVER, 'rider-1', 26.91, 75.78);

    expect(res).toEqual({ success: false, reason: 'Rider already has an active trip' });
    expect(await redis.get(`driver:${DRIVER}:status`)).toBeNull();
    const [pos] = await redis.geopos('drivers:locations', DRIVER);
    expect(pos).not.toBeNull();
  });
});

describe('POST /rides/:tripId/cancel', () => {
  it('returns 404 for a malformed trip id (not 503)', async () => {
    const res = await request(app).post('/rides/not-an-id/cancel').set(asRider).send({});
    expect(res.status).toBe(404);
    expect(Trip.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('uses an atomic update restricted to active trips', async () => {
    Trip.findOneAndUpdate.mockResolvedValue({ _id: TRIP_ID, driverId: DRIVER, riderId: 'r', status: 'cancelled' });

    const res = await request(app).post(`/rides/${TRIP_ID}/cancel`).set(asRider).send({});

    expect(res.status).toBe(200);
    expect(Trip.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: TRIP_ID, status: { $in: ['assigned', 'ongoing'] }, $or: [{ driverId: RIDER }, { riderId: RIDER }] },
      { status: 'cancelled' },
      { returnDocument: 'after' }
    );
  });

  it('returns 400 "already completed" and touches no Redis state when the trip is not active', async () => {
    Trip.findOneAndUpdate.mockResolvedValue(null);
    Trip.findById.mockResolvedValue({ _id: TRIP_ID, driverId: DRIVER, riderId: RIDER, status: 'completed' });
    await redis.set(`driver:${DRIVER}:status`, 'busy', 'EX', 60); // driver is on a DIFFERENT trip now

    const res = await request(app).post(`/rides/${TRIP_ID}/cancel`).set(asRider).send({});

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Trip already completed');
    expect(await redis.get(`driver:${DRIVER}:status`)).toBe('busy'); // untouched
  });

  it('returns 404 when the trip does not exist', async () => {
    Trip.findOneAndUpdate.mockResolvedValue(null);
    Trip.findById.mockResolvedValue(null);
    const res = await request(app).post(`/rides/${TRIP_ID}/cancel`).set(asRider).send({});
    expect(res.status).toBe(404);
  });
});

describe('POST /rides/:tripId/complete', () => {
  it('completes an active trip, frees the driver and places them at the drop-off', async () => {
    await redis.zrem('drivers:locations', DRIVER);
    await redis.set(`driver:${DRIVER}:status`, 'busy', 'EX', 60);
    Trip.findOneAndUpdate.mockResolvedValue({ _id: TRIP_ID, driverId: DRIVER, riderId: 'r', status: 'completed' });

    const res = await request(app).post(`/rides/${TRIP_ID}/complete`).set(asDriver).send({ lat: 26.95, lng: 75.8 });

    expect(res.status).toBe(200);
    expect(Trip.findOneAndUpdate).toHaveBeenCalledWith(
      { _id: TRIP_ID, driverId: DRIVER, status: { $in: ['assigned', 'ongoing'] } },
      { status: 'completed', endLocation: { lat: 26.95, lng: 75.8 } },
      { returnDocument: 'after' }
    );
    expect(await redis.get(`driver:${DRIVER}:status`)).toBeNull();
    const [[lng, lat]] = await redis.geopos('drivers:locations', DRIVER);
    expect(parseFloat(lat)).toBeCloseTo(26.95, 3);
    expect(parseFloat(lng)).toBeCloseTo(75.8, 3);
  });

  it('refuses to complete a cancelled trip and does NOT free or move the driver', async () => {
    await redis.zrem('drivers:locations', DRIVER);
    await redis.set(`driver:${DRIVER}:status`, 'busy', 'EX', 60); // busy on a newer trip
    Trip.findOneAndUpdate.mockResolvedValue(null);
    Trip.findById.mockResolvedValue({ _id: TRIP_ID, driverId: DRIVER, riderId: RIDER, status: 'cancelled' });

    const res = await request(app).post(`/rides/${TRIP_ID}/complete`).set(asDriver).send({ lat: 26.95, lng: 75.8 });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe('Trip already cancelled');
    expect(await redis.get(`driver:${DRIVER}:status`)).toBe('busy');
    const [pos] = await redis.geopos('drivers:locations', DRIVER);
    expect(pos).toBeNull(); // not re-added to the pool
  });

  it.each([[{}], [{ lat: 'x', lng: 1 }], [{ lat: 200, lng: 1 }]])('rejects invalid coordinates %j with 400', async (body) => {
    const res = await request(app).post(`/rides/${TRIP_ID}/complete`).set(asDriver).send(body);
    expect(res.status).toBe(400);
    expect(Trip.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('returns 404 for a malformed trip id', async () => {
    const res = await request(app).post('/rides/nope/complete').set(asDriver).send({ lat: 1, lng: 1 });
    expect(res.status).toBe(404);
  });
});

describe('ownership: only people on the trip can touch it', () => {
  it('cancel: a stranger gets 403 and no Redis state changes', async () => {
    Trip.findOneAndUpdate.mockResolvedValue(null);
    Trip.findById.mockResolvedValue({ _id: TRIP_ID, driverId: DRIVER, riderId: 'someone-else', status: 'assigned' });
    await redis.set(`driver:${DRIVER}:status`, 'busy', 'EX', 60);

    const res = await request(app).post(`/rides/${TRIP_ID}/cancel`).set(asRider).send({});

    expect(res.status).toBe(403);
    expect(res.body.error).toBe('Not your trip');
    expect(await redis.get(`driver:${DRIVER}:status`)).toBe('busy');
  });

  it('cancel: who cancelled comes from the token role, not the request body', async () => {
    Trip.findOneAndUpdate.mockResolvedValue({ _id: TRIP_ID, driverId: DRIVER, riderId: RIDER, status: 'cancelled' });
    const sub = redis.duplicate();
    await sub.subscribe('ws:events');
    const seen = new Promise((resolve) => sub.on('message', (_c, raw) => resolve(JSON.parse(raw))));

    await request(app).post(`/rides/${TRIP_ID}/cancel`).set(asRider).send({ cancelledBy: 'driver' });

    expect((await seen).data.cancelledBy).toBe('rider');
    await sub.quit();
  });

  it('complete: a rider token is refused (403) before any database call', async () => {
    const res = await request(app).post(`/rides/${TRIP_ID}/complete`).set(asRider).send({ lat: 26.9, lng: 75.8 });
    expect(res.status).toBe(403);
    expect(Trip.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('complete: a different driver gets 403 "Not your trip"', async () => {
    Trip.findOneAndUpdate.mockResolvedValue(null);
    Trip.findById.mockResolvedValue({ _id: TRIP_ID, driverId: DRIVER, riderId: RIDER, status: 'assigned' });

    const res = await request(app)
      .post(`/rides/${TRIP_ID}/complete`)
      .set(bearer('some-other-driver', 'driver'))
      .send({ lat: 26.9, lng: 75.8 });

    expect(res.status).toBe(403);
    expect(res.body.error).toBe('Not your trip');
  });
});