// Needs Redis only: Mongo connection and Trip model are mocked.
jest.mock('../src/config/mongo', () => jest.fn().mockResolvedValue());
jest.mock('../src/models/Trip');

const http = require('http');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const WebSocket = require('ws');
const Trip = require('../src/models/Trip');
const app = require('../src/app');
const redis = require('../src/config/redis');
const { signToken, verifyToken } = require('../src/auth');
const { setupWebSocket, CHANNEL } = require('../src/ws/socket');

const SECRET = process.env.JWT_SECRET;
const DRIVER = 'auth-driver';
const bearer = (id, role) => ({ Authorization: `Bearer ${signToken(id, role)}` });

async function reset() {
  await redis.del(`driver:${DRIVER}:status`, `driver:${DRIVER}:lastpos`);
  await redis.zrem('drivers:locations', DRIVER);
}

beforeEach(async () => {
  jest.restoreAllMocks();
  Trip.create.mockReset();
  await reset();
});

afterAll(async () => {
  await reset();
  await redis.quit();
});

describe('tokens', () => {
  it('a signed token verifies back to the same user and role', () => {
    expect(verifyToken(signToken('u1', 'rider'))).toEqual({ userId: 'u1', role: 'rider' });
  });

  it('rejects an expired token', () => {
    const expired = jwt.sign({ role: 'rider' }, SECRET, { subject: 'u1', expiresIn: -10, algorithm: 'HS256' });
    expect(() => verifyToken(expired)).toThrow();
  });

  it('rejects a token signed with a different secret', () => {
    const forged = jwt.sign({ role: 'rider' }, 'x'.repeat(40), { subject: 'u1', algorithm: 'HS256' });
    expect(() => verifyToken(forged)).toThrow();
  });

  it('rejects an unsigned "alg: none" token', () => {
    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const none = `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ sub: 'u1', role: 'rider' })}.`;
    expect(() => verifyToken(none)).toThrow();
  });

  it('rejects a token with an unknown role', () => {
    const odd = jwt.sign({ role: 'admin' }, SECRET, { subject: 'u1', algorithm: 'HS256' });
    expect(() => verifyToken(odd)).toThrow();
  });
});

describe('protected routes need a valid token', () => {
  const routes = [
    ['post', '/driver/auth-driver/location', { lat: 26.9, lng: 75.8 }],
    ['get', '/riders/nearby-drivers', null],
    ['post', '/rides/request', { driverId: 'auth-driver' }],
    ['post', '/rides/64b7f0c2a1b2c3d4e5f60718/cancel', {}],
    ['post', '/rides/64b7f0c2a1b2c3d4e5f60718/complete', { lat: 26.9, lng: 75.8 }],
    ['get', '/pricing/surge', null],
    ['post', '/rides/demand-signal', {}],
  ];

  it.each(routes)('%s %s without a token returns 401', async (method, path, body) => {
    const req = request(app)[method](path);
    const res = await (body ? req.send(body) : req);
    expect(res.status).toBe(401);
  });

  it('a garbage token returns 401', async () => {
    const res = await request(app).get('/riders/nearby-drivers').set({ Authorization: 'Bearer not.a.token' });
    expect(res.status).toBe(401);
  });

  it('a token without the "Bearer" word returns 401', async () => {
    const res = await request(app).get('/riders/nearby-drivers').set({ Authorization: signToken('u1', 'rider') });
    expect(res.status).toBe(401);
  });

  it('/metrics stays open so Prometheus can scrape it', async () => {
    const res = await request(app).get('/metrics');
    expect(res.status).toBe(200);
  });
});

describe('roles and identity', () => {
  it('a driver token cannot request a ride (403)', async () => {
    const res = await request(app).post('/rides/request').set(bearer(DRIVER, 'driver')).send({ driverId: DRIVER });
    expect(res.status).toBe(403);
  });

  it('a rider token cannot report driver locations (403)', async () => {
    const res = await request(app)
      .post(`/driver/${DRIVER}/location`)
      .set(bearer('rider-1', 'rider'))
      .send({ lat: 26.9, lng: 75.8 });
    expect(res.status).toBe(403);
  });

  it('a driver cannot move another driver', async () => {
    const res = await request(app)
      .post(`/driver/${DRIVER}/location`)
      .set(bearer('a-different-driver', 'driver'))
      .send({ lat: 26.9, lng: 75.8 });
    expect(res.status).toBe(403);
    const [pos] = await redis.geopos('drivers:locations', DRIVER);
    expect(pos).toBeNull();
  });

  it('the rider on the trip is the one in the token, even if the body claims someone else', async () => {
    await redis.geoadd('drivers:locations', 75.7873, 26.9124, DRIVER);
    Trip.create.mockResolvedValue({ _id: 'trip-auth' });

    const res = await request(app)
      .post('/rides/request')
      .set(bearer('real-rider', 'rider'))
      .send({ driverId: DRIVER, riderId: 'victim' });

    expect(res.body.success).toBe(true);
    expect(Trip.create).toHaveBeenCalledWith(expect.objectContaining({ riderId: 'real-rider' }));
  });
});

describe('POST /auth/demo-login', () => {
  it('returns a token that verifies to the requested user and role', async () => {
    const res = await request(app).post('/auth/demo-login').send({ userId: 'riderA', role: 'rider' });
    expect(res.status).toBe(200);
    expect(verifyToken(res.body.token)).toEqual({ userId: 'riderA', role: 'rider' });
  });

  it.each([
    [{ userId: 'riderA', role: 'admin' }],
    [{ userId: '', role: 'rider' }],
    [{ userId: 'has space', role: 'rider' }],
    [{ userId: { $ne: 1 }, role: 'rider' }],
    [{}],
  ])('rejects bad input %j with 400', async (body) => {
    const res = await request(app).post('/auth/demo-login').send(body);
    expect(res.status).toBe(400);
  });

  it('is switched off when DEMO_LOGIN=off', async () => {
    process.env.DEMO_LOGIN = 'off';
    try {
      const res = await request(app).post('/auth/demo-login').send({ userId: 'riderA', role: 'rider' });
      expect(res.status).toBe(404);
    } finally {
      delete process.env.DEMO_LOGIN;
    }
  });
});

describe('WebSocket register', () => {
  let server, wss, sub, port;

  beforeEach(async () => {
    server = http.createServer();
    ({ wss, sub } = setupWebSocket(server));
    await new Promise((r) => server.listen(0, r));
    port = server.address().port;
  });

  afterEach(async () => {
    wss.close();
    await sub.quit();
    await new Promise((r) => server.close(r));
  });

  const open = async () => {
    const client = new WebSocket(`ws://localhost:${port}`);
    await new Promise((r) => client.on('open', r));
    return client;
  };

  it('a valid token registers the user from the token and receives their events', async () => {
    const client = await open();
    client.send(JSON.stringify({ type: 'register', token: signToken('u1', 'rider') }));
    await new Promise((r) => setTimeout(r, 100));

    const got = new Promise((resolve) => client.on('message', (m) => resolve(JSON.parse(m))));
    await redis.publish(CHANNEL, JSON.stringify({ origin: 'other', userId: 'u1', data: { type: 'ping' } }));

    expect(await got).toEqual({ type: 'ping' });
    client.close();
  });

  it('a bad token closes the socket with code 4401', async () => {
    const client = await open();
    const closed = new Promise((resolve) => client.on('close', (code) => resolve(code)));
    client.send(JSON.stringify({ type: 'register', token: 'nope' }));
    expect(await closed).toBe(4401);
  });

  it('claiming a userId without a token does not work', async () => {
    const client = await open();
    const closed = new Promise((resolve) => client.on('close', (code) => resolve(code)));
    client.send(JSON.stringify({ type: 'register', userId: 'victim' }));
    expect(await closed).toBe(4401);
  });
});