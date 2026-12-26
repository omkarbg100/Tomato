const { Worker } = require('bullmq');
const { getBullMQConnection } = require('../config/redis');
const { DISPATCH_QUEUE_NAME } = require('../queues/dispatch.queue');
const { dispatchOrder } = require('../modules/dispatch/dispatch.service');
const logger = require('../utils/logger');

function startDispatchWorker({ concurrency = 10 } = {}) {
  const worker = new Worker(
    DISPATCH_QUEUE_NAME,
    async (job) => {
      const { orderId, attempt = 0 } = job.data;
      const result = await dispatchOrder(orderId, attempt);
      logger.info('Dispatch job processed', {
        jobId: job.id,
        orderId,
        resultStatus: result.status,
      });
      return result;
    },
    {
      connection: getBullMQConnection(),
      concurrency,
    }
  );

  worker.on('failed', (job, err) => {
    logger.error('Dispatch job failed', {
      jobId: job && job.id,
      error: err.message,
    });
  });

  logger.info('Dispatch worker started', { concurrency });
  return worker;
}

module.exports = {
  startDispatchWorker,
};
