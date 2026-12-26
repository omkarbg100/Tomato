const app = require('./app');
const env = require('./config/env');
const { connectDatabase, disconnectDatabase } = require('./config/database');
const { closeRedis } = require('./config/redis');
const { closeQueues } = require('./queues/dispatch.queue');
const logger = require('./utils/logger');

let server;

async function start() {
  await connectDatabase();
  server = app.listen(env.PORT, () => {
    logger.info('Tomato Live API listening', {
      port: env.PORT,
      env: env.NODE_ENV,
      evalEndpointsEnabled: env.ENABLE_EVAL_ENDPOINTS,
      docsUrl: `http://localhost:${env.PORT}/docs`,
    });
  });
}

async function shutdown() {
  logger.info('Shutting down API server');
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  await closeQueues();
  await closeRedis();
  await disconnectDatabase();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

start().catch((err) => {
  logger.error('Failed to start API server', { error: err.message });
  process.exit(1);
});
