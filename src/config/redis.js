const Redis = require('ioredis');
const env = require('./env');
const logger = require('../utils/logger');

const REDIS_GEO_KEY = 'riders:locations';
const RIDER_LAST_SEEN_KEY = 'riders:last_seen';
const RIDER_ACTIVE_ORDER_PREFIX = 'rider:active_order:';
const TRACKING_CHANNEL_PREFIX = 'tracking:order:';

let redisClient = null;
let subscriberClient = null;

function createRedisConnection(options = {}) {
  const client = new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    ...options,
  });

  client.on('error', (err) => {
    logger.error('Redis connection error', { error: err.message });
  });

  return client;
}

function getRedis() {
  if (!redisClient) {
    redisClient = createRedisConnection();
  }
  return redisClient;
}

function getRedisSubscriber() {
  if (!subscriberClient) {
    subscriberClient = createRedisConnection();
  }
  return subscriberClient;
}

function getBullMQConnection() {
  const url = new URL(env.REDIS_URL);
  return {
    host: url.hostname,
    port: Number(url.port || 6379),
    password: url.password ? decodeURIComponent(url.password) : undefined,
    db: url.pathname && url.pathname.length > 1 ? Number(url.pathname.slice(1)) : 0,
    maxRetriesPerRequest: null,
  };
}

async function closeRedis() {
  const tasks = [];
  if (redisClient) {
    tasks.push(redisClient.quit().catch(() => redisClient.disconnect()));
    redisClient = null;
  }
  if (subscriberClient) {
    tasks.push(subscriberClient.quit().catch(() => subscriberClient.disconnect()));
    subscriberClient = null;
  }
  await Promise.all(tasks);
}

module.exports = {
  REDIS_GEO_KEY,
  RIDER_LAST_SEEN_KEY,
  RIDER_ACTIVE_ORDER_PREFIX,
  TRACKING_CHANNEL_PREFIX,
  createRedisConnection,
  getRedis,
  getRedisSubscriber,
  getBullMQConnection,
  closeRedis,
};
