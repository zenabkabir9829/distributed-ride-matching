// Runs before any test file loads application code.
//
// 1. Signing secret: tests never depend on your real .env.
// 2. Databases: tests wipe and rewrite keys, and dotenv would otherwise load
//    backend/.env, which usually points at your real MongoDB/Redis. Pin tests to
//    local throwaway instances instead. dotenv never overrides a variable that is
//    already set, so setting them here (even to an empty string) wins over .env.
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'test-only-secret-at-least-32-characters-long';
delete process.env.DEMO_LOGIN;
process.env.MONGO_URI = process.env.TEST_MONGO_URI || 'mongodb://127.0.0.1:27017/ridematching_test';
process.env.REDIS_URL = process.env.TEST_REDIS_URL || ''; // '' -> localhost:6379