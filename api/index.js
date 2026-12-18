'use strict';

const { createAdapter } = require('@socket.io/redis-adapter');
const { createClient } = require('redis');
const { createTongitsServer } = require('../src/server');

const redisUrl = process.env.REDIS_URL;
const environment = process.env.VERCEL_ENV || process.env.NODE_ENV || 'development';
if (!redisUrl) {
  throw new Error('REDIS_URL is required for Vercel multiplayer deployments.');
}

const redisClient = createClient({ url: redisUrl });
const pubClient = redisClient.duplicate();
const subClient = redisClient.duplicate();
for (const client of [redisClient, pubClient, subClient]) {
  client.on('error', (err) => console.error('[redis]', err));
}

let redisReady;
function initializeRedis(io) {
  if (!redisReady) {
    redisReady = Promise.all([
      redisClient.connect(),
      pubClient.connect(),
      subClient.connect(),
    ]).then(() => {
      io.adapter(createAdapter(pubClient, subClient, { key: `tongits:${environment}:socket.io` }));
    }).catch((err) => {
      redisReady = null;
      throw err;
    });
  }
  return redisReady;
}

const instance = createTongitsServer({
  redisClient,
  initializeRedis,
  statePrefix: `tongits:${environment}`,
  socketPath: '/api/index/socket.io',
  websocketOnly: true,
});

module.exports = instance.server;
