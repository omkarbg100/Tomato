const { prisma } = require('../../config/database');
const {
  createRedisConnection,
  TRACKING_CHANNEL_PREFIX,
} = require('../../config/redis');
const { getRiderLocationSnapshot } = require('../locations/locations.service');
const { estimateEtaMinutes } = require('../../utils/geo');
const env = require('../../config/env');
const { errors } = require('../../utils/errors');

async function buildOrderSnapshot(order) {
  let rider = null;
  let etaMinutes = null;

  if (order.assignedRiderId) {
    const loc = await getRiderLocationSnapshot(order.assignedRiderId);
    if (loc) {
      rider = {
        id: order.assignedRiderId,
        lat: loc.lat,
        lng: loc.lng,
        last_seen_at: loc.last_seen_at,
        is_stale: loc.is_stale,
      };

      const targetLat =
        order.status === 'READY'
          ? order.restaurant.lat
          : order.deliveryLat ?? order.restaurant.lat;
      const targetLng =
        order.status === 'READY'
          ? order.restaurant.lng
          : order.deliveryLng ?? order.restaurant.lng;

      etaMinutes = estimateEtaMinutes({
        fromLat: loc.lat,
        fromLng: loc.lng,
        toLat: targetLat,
        toLng: targetLng,
        speedKmh:
          loc.speed && loc.speed >= 5
            ? loc.speed
            : env.ESTIMATED_RIDER_SPEED_KMH,
        bufferMinutes: env.ETA_BUFFER_MINUTES,
        isStale: loc.is_stale,
      });
    }
  }

  return {
    order_id: order.id,
    status: order.status,
    rider,
    eta_minutes: etaMinutes,
    eta_note:
      etaMinutes === null
        ? 'ETA unavailable (no fresh rider location).'
        : 'Straight-line Haversine approximation.',
  };
}

function formatSseEvent(eventName, data, id) {
  let chunk = '';
  if (id !== undefined) chunk += `id: ${id}\n`;
  chunk += `event: ${eventName}\n`;
  chunk += `data: ${JSON.stringify(data)}\n\n`;
  return chunk;
}

async function streamOrderTracking(req, res, next) {
  const orderId = req.params.id;
  const user = req.user;

  let order;
  try {
    order = await prisma.order.findUnique({
      where: { id: orderId },
      include: {
        restaurant: { select: { lat: true, lng: true } },
      },
    });
    if (!order) {
      return next(errors.notFound('Order not found.', 'ORDER_NOT_FOUND'));
    }
    if (user.role === 'customer' && order.customerId !== user.actorId) {
      return next(errors.forbidden('You can only track your own orders.'));
    }
    if (user.role === 'restaurant' && order.restaurantId !== user.actorId) {
      return next(errors.forbidden('You do not have access to track this order.'));
    }
    if (user.role === 'rider' && order.assignedRiderId !== user.actorId) {
      return next(errors.forbidden('You do not have access to track this order.'));
    }
  } catch (err) {
    return next(err);
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  let eventSeq = 1;
  let closed = false;
  const channel = `${TRACKING_CHANNEL_PREFIX}${orderId}`;
  const sub = createRedisConnection();

  const cleanup = async () => {
    if (closed) return;
    closed = true;
    clearInterval(heartbeat);
    try {
      await sub.unsubscribe(channel);
      await sub.quit();
    } catch (_) {
      sub.disconnect();
    }
  };

  // Initial snapshot immediately after connect
  try {
    const snapshot = await buildOrderSnapshot(order);
    if (!closed) {
      res.write(formatSseEvent('order.snapshot', snapshot, eventSeq++));
    }
  } catch (_) {
    if (!closed) {
      res.write(
        formatSseEvent(
          'order.snapshot',
          {
            order_id: order.id,
            status: order.status,
            rider: null,
            eta_minutes: null,
          },
          eventSeq++
        )
      );
    }
  }

  sub.on('message', (_chan, message) => {
    if (closed) return;
    try {
      const parsed = JSON.parse(message);
      res.write(
        formatSseEvent(parsed.event || 'order.update', parsed.data || {}, eventSeq++)
      );
    } catch (_) {
      // Ignore malformed pub/sub message
    }
  });

  try {
    await sub.subscribe(channel);
  } catch (_) {
    // Keep connection alive with snapshot even if subscribe transiently fails
  }

  const heartbeat = setInterval(() => {
    if (!closed) {
      res.write(': heartbeat\n\n');
    }
  }, 15000);

  req.on('close', cleanup);
  req.on('end', cleanup);
}

module.exports = {
  buildOrderSnapshot,
  formatSseEvent,
  streamOrderTracking,
};
