const { Queue } = require('bullmq');
const { getBullMQConnection } = require('../config/redis');
const env = require('../config/env');

const DISPATCH_QUEUE_NAME = 'order-dispatch';
const OFFER_TIMEOUT_QUEUE_NAME = 'offer-timeout';

let dispatchQueue = null;
let offerTimeoutQueue = null;

function getDispatchQueue() {
  if (!dispatchQueue) {
    dispatchQueue = new Queue(DISPATCH_QUEUE_NAME, {
      connection: getBullMQConnection(),
      defaultJobOptions: {
        removeOnComplete: 500,
        removeOnFail: 1000,
      },
    });
  }
  return dispatchQueue;
}

function getOfferTimeoutQueue() {
  if (!offerTimeoutQueue) {
    offerTimeoutQueue = new Queue(OFFER_TIMEOUT_QUEUE_NAME, {
      connection: getBullMQConnection(),
      defaultJobOptions: {
        removeOnComplete: 500,
        removeOnFail: 1000,
      },
    });
  }
  return offerTimeoutQueue;
}

async function enqueueDispatchJob({ orderId, delayMs = 0, attempt = 0 }) {
  const queue = getDispatchQueue();
  return queue.add(
    'dispatch-order',
    { orderId, attempt },
    {
      delay: Math.max(0, delayMs),
      jobId: `dispatch-${orderId}-${attempt}-${Date.now()}`,
    }
  );
}

async function enqueueOfferTimeoutJob({
  offerId,
  orderId,
  delayMs = env.OFFER_TIMEOUT_SECONDS * 1000,
}) {
  const queue = getOfferTimeoutQueue();
  return queue.add(
    'expire-offer',
    { offerId, orderId },
    {
      delay: Math.max(0, delayMs),
      jobId: `timeout-${offerId}`,
    }
  );
}

async function closeQueues() {
  const tasks = [];
  if (dispatchQueue) {
    tasks.push(dispatchQueue.close().catch(() => {}));
    dispatchQueue = null;
  }
  if (offerTimeoutQueue) {
    tasks.push(offerTimeoutQueue.close().catch(() => {}));
    offerTimeoutQueue = null;
  }
  await Promise.all(tasks);
}

module.exports = {
  DISPATCH_QUEUE_NAME,
  OFFER_TIMEOUT_QUEUE_NAME,
  getDispatchQueue,
  getOfferTimeoutQueue,
  enqueueDispatchJob,
  enqueueOfferTimeoutJob,
  closeQueues,
};
