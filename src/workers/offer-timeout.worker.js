const { Worker } = require('bullmq');
const { getBullMQConnection } = require('../config/redis');
const { OFFER_TIMEOUT_QUEUE_NAME } = require('../queues/dispatch.queue');
const { expireOfferAndRedispatch } = require('../modules/dispatch/dispatch.service');
const logger = require('../utils/logger');

function startOfferTimeoutWorker({ concurrency = 10 } = {}) {
  const worker = new Worker(
    OFFER_TIMEOUT_QUEUE_NAME,
    async (job) => {
      const { offerId } = job.data;
      const result = await expireOfferAndRedispatch(offerId);
      logger.info('Offer timeout job processed', {
        jobId: job.id,
        offerId,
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
    logger.error('Offer timeout job failed', {
      jobId: job && job.id,
      error: err.message,
    });
  });

  logger.info('Offer timeout worker started', { concurrency });
  return worker;
}

module.exports = {
  startOfferTimeoutWorker,
};
