// Needs Redis only: Mongo connection and Trip model are mocked.
jest.mock('../src/config/mongo', () => jest.fn().mockResolvedValue());
jest.mock('../src/models/Trip');

const request = require('supertest');
const Trip = require('../src/models/Trip');
const app = require('../src/app');
const redis = require('../src/config/redis');
const { assignDriver } = require('../src/services/matching');
const { signToken } = require('../src/auth');

const DRIVER = 'location-driver';
const asDriver = { Authorization: `Bearer ${signToken(DRIVER, 'driver')}` };
const asRider = { Authorization: `Bearer ${signToken('rider-1', 'rider')}` };

async function reset() {
  await redis.del(`driver:${DRIVER}:status`, `driver:${DRIVER}:lastpos`);
  await redis.zrem('drivers:locations', DRIVER);
}

beforeEach(async () => {
  Trip.create.mockReset();
  await reset();
});

afterAll(async () => {
  await reset();
  await redis.quit();
});

describe('POST /driver/:id/location', () => {
  it('adds an available driver to the geo pool', async () => {
    const res = await request(app).post(`/driver/${DRIVER}/location`).set(asDriver).send({ lat: 26.91, lng: 75.78 });

    expect(res.status).toBe(200);
    expect(res.body.available).toBe(true);
    const [pos] = await redis.geopos('drivers:locations', DRIVER);
    expect(pos).not.toBeNull();
  });

  it('does NOT re-add a busy driver to the pool, but records their latest position', async () => {
    await redis.set(`driver:${DRIVER}:status`, 'busy', 'EX', 60);

    const res = await request(app).post(`/driver/${DRIVER}/location`).set(asDriver).send({ lat: 26.95, lng: 75.8 });

    expect(res.status).toBe(200);
    expect(res.body.available).toBe(false);
    const [pos] = await redis.geopos('drivers:locations', DRIVER);
    expect(pos).toBeNull();
    expect(JSON.parse(await redis.get(`driver:${DRIVER}:lastpos`))).toEqual({ lat: 26.95, lng: 75.8 });
    expect(await redis.ttl(`driver:${DRIVER}:lastpos`)).toBeGreaterThan(0);
  });

  it('keeps a driver out of the pool after assignment even while they keep reporting location', async () => {
    await request(app).post(`/driver/${DRIVER}/location`).set(asDriver).send({ lat: 26.91, lng: 75.78 });
    Trip.create.mockResolvedValue({ _id: 'trip-loc' });

    const assigned = await assignDriver(DRIVER, 'rider-1', 26.91, 75.78);
    expect(assigned.success).toBe(true);

    await request(app).post(`/driver/${DRIVER}/location`).set(asDriver).send({ lat: 26.92, lng: 75.79 });

    const nearby = await request(app).get('/riders/nearby-drivers').set(asRider).query({ lat: 26.91, lng: 75.78, radiusKm: 10 });
    expect(nearby.body.drivers.some((d) => d.id === DRIVER)).toBe(false);
  });

  it('puts the driver back at their latest position on cancel', async () => {
    await request(app).post(`/driver/${DRIVER}/location`).set(asDriver).send({ lat: 26.91, lng: 75.78 });
    const TRIP_ID = '64b7f0c2a1b2c3d4e5f60718';
    Trip.create.mockResolvedValue({ _id: TRIP_ID });
    await assignDriver(DRIVER, 'rider-1', 26.91, 75.78);

    await request(app).post(`/driver/${DRIVER}/location`).set(asDriver).send({ lat: 26.95, lng: 75.8 }); // moved during trip

    Trip.findOneAndUpdate.mockResolvedValue({ _id: TRIP_ID, driverId: DRIVER, riderId: 'rider-1', status: 'cancelled' });
    const res = await request(app).post(`/rides/${TRIP_ID}/cancel`).set(asRider).send({ cancelledBy: 'rider' });

    expect(res.status).toBe(200);
    const [[lng, lat]] = await redis.geopos('drivers:locations', DRIVER);
    expect(parseFloat(lat)).toBeCloseTo(26.95, 3);
    expect(parseFloat(lng)).toBeCloseTo(75.8, 3);
  });

  it.each([
    [{}],
    [{ lat: 'abc', lng: 75.78 }],
    [{ lat: 91, lng: 75.78 }],
    [{ lat: 26.91, lng: 181 }],
  ])('rejects invalid coordinates %j with 400', async (body) => {
    const res = await request(app).post(`/driver/${DRIVER}/location`).set(asDriver).send(body);
    expect(res.status).toBe(400);
    const [pos] = await redis.geopos('drivers:locations', DRIVER);
    expect(pos).toBeNull();
  });
});