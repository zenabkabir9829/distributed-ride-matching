const mongoose = require('mongoose');
require('dotenv').config();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Connects with exponential backoff instead of throwing. Before this, a Mongo
// hiccup at boot (Atlas cold start, a bad DNS lookup) became an unhandled
// rejection and killed the whole process. Once connected, mongoose reconnects
// on its own.
async function connectMongo() {
  const uri = process.env.MONGO_URI || 'mongodb://localhost:27018/ridematching';
  // Tests should fail fast; a running service should keep trying.
  const maxAttempts = process.env.NODE_ENV === 'test' ? 1 : Infinity;

  let delay = 1000;
  for (let attempt = 1; ; attempt++) {
    try {
      await mongoose.connect(uri, {
        serverSelectionTimeoutMS: 5000,
        // Driver 7.6+ loads Node's `os` with a dynamic import(), which Jest's sandbox
        // blocks: the handshake then goes out without driver info and the server
        // rejects it ("Missing required sub-document 'driver'"). Handing it `os`
        // directly avoids the import and changes nothing in production.
        runtimeAdapters: { os: require('os') },
      });
      console.log('MongoDB connected');
      return;
    } catch (err) {
      if (attempt >= maxAttempts) throw err;
      console.error(`MongoDB connection failed (${err.message}); retrying in ${delay} ms`);
      await sleep(delay);
      delay = Math.min(delay * 2, 15000);
    }
  }
}

module.exports = connectMongo;