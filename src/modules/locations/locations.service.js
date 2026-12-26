const env = require('../../config/env');
const {
  getRedis,
  REDIS_GEO_KEY,
  RIDER_LAST_SEEN_KEY,
  RIDER_ACTIVE_ORDER_PREFIX,
  TRACKING_CHANNEL_PREFIX,
} = require('../../config/redis');
const { estimateEtaMinutes } = require('../../utils/geo');
const { Order, Restaurant } = require('../../models');
const { errors } = require('../../utils/errors');

const RIDER_META_PREFIX = 'rider:meta:';

async function updateRiderLocation({ riderId, lat, lng, heading, speed, user }) {
  if (user.role === 'rider' && user.actorId !== riderId) {
    throw errors.forbidden('Riders can only update their own location.');
  }
  if (user.role !== 'rider' && user.role !== 'admin') {
    throw errors.forbidden('Only riders or admins can update rider locations.');
  }

  const redis = getRedis();
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  // Redis GEOADD argument order is: longitude, latitude, member
  const pipeline = redis.pipeline();
  pipeline.geoadd(REDIS_GEO_KEY, lng, lat, riderId);
  pipeline.hset(RIDER_LAST_SEEN_KEY, riderId, String(nowMs));
  pipeline.hset(`${RIDER_META_PREFIX}${riderId}`, {
    lat: String(lat),
    lng: String(lng),
    heading: heading !== undefined && heading !== null ? String(heading) : '',
    speed: speed !== undefined && speed !== null ? String(speed) : '',
    updated_at: nowIso,
  });
  pipeline.expire(`${RIDER_META_PREFIX}${riderId}`, env.RIDER_OFFLINE_SECONDS * 10);
  await pipeline.exec();

  const activeOrderIds = await redis.smembers(`${RIDER_ACTIVE_ORDER_PREFIX}${riderId}`);
  if (activeOrderIds && activeOrderIds.length > 0) {
    const orders = await Order.find({
      _id: { $in: activeOrderIds },
      status: { $in: ['READY', 'PICKED_UP'] },
    }).lean();

    const restaurantIds = [...new Set(orders.map((o) => o.restaurantId))];
    const restaurants = await Restaurant.find({ _id: { $in: restaurantIds } }).lean();
    const restMap = new Map(restaurants.map((r) => [r._id, r]));

    for (const order of orders) {
      const rest = restMap.get(order.restaurantId);
      const targetLat =
        order.status === 'READY' && rest
          ? rest.lat
          : order.deliveryLat ?? (rest ? rest.lat : null);
      const targetLng =
        order.status === 'READY' && rest
          ? rest.lng
          : order.deliveryLng ?? (rest ? rest.lng : null);

      const etaMinutes = estimateEtaMinutes({
        fromLat: lat,
        fromLng: lng,
        toLat: targetLat,
        toLng: targetLng,
        speedKmh:
          typeof speed === 'number' && speed >= 5
            ? speed
            : env.ESTIMATED_RIDER_SPEED_KMH,
        bufferMinutes: env.ETA_BUFFER_MINUTES,
        isStale: false,
      });

      await redis.publish(
        `${TRACKING_CHANNEL_PREFIX}${order._id}`,
        JSON.stringify({
          event: 'rider.location',
          data: {
            order_id: order._id,
            rider_id: riderId,
            lat,
            lng,
            heading: heading ?? null,
            speed: speed ?? null,
            eta_minutes: etaMinutes,
            updated_at: nowIso,
          },
        })
      );
    }
  }

  return {
    rider_id: riderId,
    lat,
    lng,
    heading: heading ?? null,
    speed: speed ?? null,
    last_seen_at: nowIso,
  };
}

async function getRiderLocationSnapshot(riderId) {
  const redis = getRedis();
  const [lastSeenRaw, posResult, meta] = await Promise.all([
    redis.hget(RIDER_LAST_SEEN_KEY, riderId),
    redis.geopos(REDIS_GEO_KEY, riderId),
    redis.hgetall(`${RIDER_META_PREFIX}${riderId}`),
  ]);

  if (!lastSeenRaw) return null;

  const lastSeenMs = Number.parseInt(lastSeenRaw, 10);
  if (!Number.isFinite(lastSeenMs)) return null;

  const ageSeconds = (Date.now() - lastSeenMs) / 1000;
  const isStale = ageSeconds > env.RIDER_OFFLINE_SECONDS;

  let lat = null;
  let lng = null;
  if (posResult && posResult[0] && posResult[0].length === 2) {
    lng = Number.parseFloat(posResult[0][0]);
    lat = Number.parseFloat(posResult[0][1]);
  } else if (meta && meta.lat && meta.lng) {
    lat = Number.parseFloat(meta.lat);
    lng = Number.parseFloat(meta.lng);
  }

  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;

  return {
    rider_id: riderId,
    lat,
    lng,
    heading: meta && meta.heading !== '' ? Number.parseFloat(meta.heading) : null,
    speed: meta && meta.speed !== '' ? Number.parseFloat(meta.speed) : null,
    last_seen_at: new Date(lastSeenMs).toISOString(),
    age_seconds: Math.round(ageSeconds),
    is_stale: isStale,
  };
}

async function isRiderFresh(riderId, maxOfflineSeconds = env.RIDER_OFFLINE_SECONDS) {
  const redis = getRedis();
  const lastSeenRaw = await redis.hget(RIDER_LAST_SEEN_KEY, riderId);
  if (!lastSeenRaw) return false;
  const lastSeenMs = Number.parseInt(lastSeenRaw, 10);
  if (!Number.isFinite(lastSeenMs)) return false;
  return Date.now() - lastSeenMs <= maxOfflineSeconds * 1000;
}

async function findNearbyFreshRiders({
  lat,
  lng,
  radiusKm = env.DISPATCH_RADIUS_KM,
  count = 50,
  excludeRiderIds = [],
}) {
  const redis = getRedis();
  const raw = await redis.geosearch(
    REDIS_GEO_KEY,
    'FROMLONLAT',
    lng,
    lat,
    'BYRADIUS',
    radiusKm,
    'km',
    'ASC',
    'WITHDIST',
    'COUNT',
    count
  );

  if (!raw || raw.length === 0) return [];

  const excluded = new Set(excludeRiderIds);
  const candidates = raw
    .map(([riderId, distStr]) => ({
      riderId,
      distanceKm: Number.parseFloat(distStr),
    }))
    .filter((c) => !excluded.has(c.riderId));

  if (candidates.length === 0) return [];

  const lastSeenValues = await redis.hmget(
    RIDER_LAST_SEEN_KEY,
    ...candidates.map((c) => c.riderId)
  );
  const nowMs = Date.now();
  const maxAgeMs = env.RIDER_OFFLINE_SECONDS * 1000;

  return candidates.filter((_c, idx) => {
    const rawTs = lastSeenValues[idx];
    if (!rawTs) return false;
    const ts = Number.parseInt(rawTs, 10);
    return Number.isFinite(ts) && nowMs - ts <= maxAgeMs;
  });
}

async function removeStaleRiders() {
  const redis = getRedis();
  const allLastSeen = await redis.hgetall(RIDER_LAST_SEEN_KEY);
  const nowMs = Date.now();
  const maxAgeMs = env.RIDER_OFFLINE_SECONDS * 1000;
  const staleIds = [];

  for (const [riderId, tsRaw] of Object.entries(allLastSeen)) {
    const ts = Number.parseInt(tsRaw, 10);
    if (!Number.isFinite(ts) || nowMs - ts > maxAgeMs) {
      staleIds.push(riderId);
    }
  }

  if (staleIds.length > 0) {
    const pipeline = redis.pipeline();
    pipeline.zrem(REDIS_GEO_KEY, ...staleIds);
    pipeline.hdel(RIDER_LAST_SEEN_KEY, ...staleIds);
    await pipeline.exec();
  }

  return staleIds.length;
}

module.exports = {
  updateRiderLocation,
  getRiderLocationSnapshot,
  isRiderFresh,
  findNearbyFreshRiders,
  removeStaleRiders,
};
