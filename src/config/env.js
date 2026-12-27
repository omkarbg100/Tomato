require('dotenv').config();

function parsePositiveInt(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parsePositiveFloat(value, fallback) {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

const env = {
  NODE_ENV: process.env.NODE_ENV || 'development',
  PORT: parsePositiveInt(process.env.PORT, 3000),
  MONGODB_URI:
    process.env.MONGODB_URI || 'mongodb://localhost:27017/tomato_live',
  REDIS_URL: process.env.REDIS_URL || 'redis://localhost:6379',
  JWT_SECRET:
    process.env.JWT_SECRET || 'dev_jwt_secret_change_me_in_production_123456',
  JWT_EXPIRES_IN: process.env.JWT_EXPIRES_IN || '1d',
  PAYMENT_WEBHOOK_SECRET:
    process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test',
  WEBHOOK_TOLERANCE_SECONDS: parsePositiveInt(
    process.env.WEBHOOK_TOLERANCE_SECONDS,
    300
  ),
  ENABLE_EVAL_ENDPOINTS:
    String(process.env.ENABLE_EVAL_ENDPOINTS).toLowerCase() === 'true',
  DISPATCH_RADIUS_KM: parsePositiveFloat(process.env.DISPATCH_RADIUS_KM, 3),
  OFFER_TIMEOUT_SECONDS: parsePositiveInt(process.env.OFFER_TIMEOUT_SECONDS, 30),
  RIDER_OFFLINE_SECONDS: parsePositiveInt(process.env.RIDER_OFFLINE_SECONDS, 60),
  DISPATCH_MAX_RETRIES: parsePositiveInt(process.env.DISPATCH_MAX_RETRIES, 5),
  OUTBOX_POLL_INTERVAL_MS: parsePositiveInt(
    process.env.OUTBOX_POLL_INTERVAL_MS,
    500
  ),
  ESTIMATED_RIDER_SPEED_KMH: parsePositiveFloat(
    process.env.ESTIMATED_RIDER_SPEED_KMH,
    15
  ),
  ETA_BUFFER_MINUTES: parsePositiveFloat(process.env.ETA_BUFFER_MINUTES, 2),
  AI_PROVIDER: (process.env.AI_PROVIDER || '').toLowerCase(),
  AI_API_KEY: process.env.AI_API_KEY || '',
  AI_MODEL: process.env.AI_MODEL || 'llama-3.3-70b-versatile',
};

module.exports = env;
