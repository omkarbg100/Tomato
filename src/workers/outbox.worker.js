const { prisma } = require('../config/database');
const { enqueueDispatchJob } = require('../queues/dispatch.queue');
const { getRedis, TRACKING_CHANNEL_PREFIX } = require('../config/redis');
const env = require('../config/env');
const logger = require('../utils/logger');

let timer = null;
let isPolling = false;

async function publishOutboxBatch(batchSize = 50) {
  if (isPolling) return 0;
  isPolling = true;
  let publishedCount = 0;

  try {
    const events = await prisma.outboxEvent.findMany({
      where: { publishedAt: null },
      orderBy: { createdAt: 'asc' },
      take: batchSize,
    });

    for (const evt of events) {
      try {
        if (evt.eventType === 'ORDER_READY') {
          await enqueueDispatchJob({
            orderId: evt.payload.order_id,
            attempt: 0,
          });
        } else if (
          evt.eventType === 'ORDER_STATUS_CHANGED' ||
          evt.eventType === 'ORDER_ASSIGNED'
        ) {
          const redis = getRedis();
          await redis.publish(
            `${TRACKING_CHANNEL_PREFIX}${evt.payload.order_id}`,
            JSON.stringify({
              event:
                evt.eventType === 'ORDER_ASSIGNED'
                  ? 'order.assigned'
                  : 'order.status',
              data: evt.payload,
            })
          );
        }

        await prisma.outboxEvent.update({
          where: { id: evt.id },
          data: { publishedAt: new Date(), attempts: { increment: 1 } },
        });
        publishedCount += 1;
      } catch (err) {
        logger.error('Failed to publish outbox event', {
          outboxId: evt.id,
          eventType: evt.eventType,
          error: err.message,
        });
        await prisma.outboxEvent.update({
          where: { id: evt.id },
          data: {
            attempts: { increment: 1 },
            lastError: err.message,
          },
        });
      }
    }
  } finally {
    isPolling = false;
  }

  return publishedCount;
}

function startOutboxWorker() {
  if (timer) return;
  timer = setInterval(() => {
    publishOutboxBatch().catch((err) => {
      logger.error('Outbox poll cycle error', { error: err.message });
    });
  }, env.OUTBOX_POLL_INTERVAL_MS);
  logger.info('Outbox worker started', {
    intervalMs: env.OUTBOX_POLL_INTERVAL_MS,
  });
}

function stopOutboxWorker() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
}

module.exports = {
  publishOutboxBatch,
  startOutboxWorker,
  stopOutboxWorker,
};
