const { connectDatabase, disconnectDatabase } = require('../config/database');
const { closeRedis } = require('../config/redis');
const { closeQueues } = require('../queues/dispatch.queue');
const { startOutboxWorker, stopOutboxWorker } = require('./outbox.worker');
const { startDispatchWorker } = require('./dispatch.worker');
const { startOfferTimeoutWorker } = require('./offer-timeout.worker');
const { removeStaleRiders } = require('../modules/locations/locations.service');
const logger = require('../utils/logger');

let staleCleanupTimer = null;
let dispatchWorker = null;
let timeoutWorker = null;

async function start() {
  await connectDatabase();
  startOutboxWorker();
  dispatchWorker = startDispatchWorker({ concurrency: 10 });
  timeoutWorker = startOfferTimeoutWorker({ concurrency: 10 });

  staleCleanupTimer = setInterval(() => {
    removeStaleRiders()
      .then((count) => {
        if (count > 0) {
          logger.info('Removed stale riders from GEO set', { count });
        }
      })
      .catch((err) => {
        logger.error('Stale rider cleanup failed', { error: err.message });
      });
  }, 15000);

  logger.info('Tomato Live worker process running');
}

async function shutdown() {
  logger.info('Shutting down worker process');
  stopOutboxWorker();
  if (staleCleanupTimer) clearInterval(staleCleanupTimer);
  if (dispatchWorker) await dispatchWorker.close();
  if (timeoutWorker) await timeoutWorker.close();
  await closeQueues();
  await closeRedis();
  await disconnectDatabase();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

start().catch((err) => {
  logger.error('Worker startup failed', { error: err.message });
  process.exit(1);
});
