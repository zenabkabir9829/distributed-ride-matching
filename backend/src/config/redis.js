const Redis = require('ioredis');
require('dotenv').config();

const redisOptions = {
  maxRetriesPerRequest: 2,   // fail a command after 2 retries instead of hanging forever
  retryStrategy(times) {
    return Math.min(times * 200, 2000); // backoff between reconnect attempts
  },
};

const redis = process.env.REDIS_URL
  ? new Redis(process.env.REDIS_URL, redisOptions)
  : new Redis({ host: 'localhost', port: 6379, ...redisOptions });

// Without a listener ioredis dumps a stack trace for every failed reconnect.
redis.on('error', (err) => console.error('Redis error:', err.message));

module.exports = redis;