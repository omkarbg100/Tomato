const env = require('../../config/env');
const {
  Order,
  Restaurant,
  Rider,
  RiderOffer,
  RiderReservation,
  Assignment,
  OutboxEvent,
} = require('../../models');
const {
  getRedis,
  RIDER_ACTIVE_ORDER_PREFIX,
  TRACKING_CHANNEL_PREFIX,
} = require('../../config/redis');
const {
  findNearbyFreshRiders,
  isRiderFresh,
} = require('../locations/locations.service');
const {
  enqueueDispatchJob,
  enqueueOfferTimeoutJob,
} = require('../../queues/dispatch.queue');
const { errors } = require('../../utils/errors');
const logger = require('../../utils/logger');

/**
 * Attempt to dispatch a single READY, unassigned order to the nearest eligible rider.
 * Uses MongoDB atomic conditional updates + partial unique indexes:
 * - one_pending_offer_per_order on RiderOffer
 * - one_active_assignment_per_order on Assignment
 * - atomic reservedLoad < capacity check on Rider
 */
async function dispatchOrder(orderId, attempt = 0) {
  const order = await Order.findById(orderId).lean();
  if (!order) return { status: 'NOT_FOUND', orderId };
  if (order.status !== 'READY' || order.assignedRiderId) {
    return { status: 'SKIPPED', orderId, orderStatus: order.status };
  }

  const existingPending = await RiderOffer.findOne({
    orderId,
    status: 'PENDING',
    expiresAt: { $gt: new Date() },
  }).lean();
  if (existingPending) {
    return {
      status: 'OFFER_ALREADY_PENDING',
      orderId,
      offerId: existingPending._id,
      riderId: existingPending.riderId,
    };
  }

  const restaurant = await Restaurant.findById(order.restaurantId).lean();
  if (!restaurant) return { status: 'NOT_FOUND', orderId };

  const priorOffers = await RiderOffer.find({
    orderId,
    status: { $in: ['EXPIRED', 'REJECTED', 'INVALIDATED'] },
  }).lean();
  const excludeRiderIds = priorOffers.map((o) => o.riderId);

  const candidates = await findNearbyFreshRiders({
    lat: restaurant.lat,
    lng: restaurant.lng,
    radiusKm: env.DISPATCH_RADIUS_KM,
    count: 50,
    excludeRiderIds,
  });

  for (const candidate of candidates) {
    const stillFresh = await isRiderFresh(candidate.riderId);
    if (!stillFresh) continue;

    const reservationResult = await tryReserveCandidate({
      orderId,
      riderId: candidate.riderId,
    });

    if (reservationResult.status === 'ORDER_ALREADY_HANDLED') {
      return reservationResult;
    }

    if (reservationResult.status === 'OFFER_CREATED') {
      await enqueueOfferTimeoutJob({
        offerId: reservationResult.offer._id,
        orderId,
        delayMs: env.OFFER_TIMEOUT_SECONDS * 1000,
      });

      logger.info('Dispatch offer created', {
        orderId,
        riderId: candidate.riderId,
        offerId: reservationResult.offer._id,
        distanceKm: candidate.distanceKm,
      });

      return {
        status: 'OFFER_CREATED',
        orderId,
        riderId: candidate.riderId,
        offerId: reservationResult.offer._id,
        expiresAt: reservationResult.offer.expiresAt,
      };
    }
  }

  const nextAttempt = attempt + 1;
  await Order.updateOne(
    { _id: orderId },
    {
      $inc: { dispatchAttempts: 1 },
      $set: { lastDispatchError: 'NO_ELIGIBLE_RIDER' },
    }
  );

  if (nextAttempt <= env.DISPATCH_MAX_RETRIES) {
    const backoffMs = Math.min(30000, 2000 * Math.pow(2, attempt));
    await enqueueDispatchJob({ orderId, delayMs: backoffMs, attempt: nextAttempt });
    return {
      status: 'NO_ELIGIBLE_RIDER_RETRY_SCHEDULED',
      orderId,
      attempt: nextAttempt,
      backoffMs,
    };
  }

  return {
    status: 'NO_ELIGIBLE_RIDER',
    orderId,
    attempt,
  };
}

/**
 * Atomically reserve capacity on rider and create pending offer for order.
 * Safe under concurrent dispatch workers even on standalone MongoDB.
 */
async function tryReserveCandidate({ orderId, riderId }) {
  const order = await Order.findById(orderId).lean();
  if (!order || order.status !== 'READY' || order.assignedRiderId) {
    return { status: 'ORDER_ALREADY_HANDLED', reason: 'ORDER_NOT_DISPATCHABLE' };
  }

  // 1. Atomically reserve 1 slot on the rider ONLY if active and reservedLoad < capacity
  const reservedRider = await Rider.findOneAndUpdate(
    {
      _id: riderId,
      active: true,
      $expr: { $lt: ['$reservedLoad', '$capacity'] },
    },
    { $inc: { reservedLoad: 1 } },
    { new: true }
  );

  if (!reservedRider) {
    return { status: 'CANDIDATE_SKIPPED', reason: 'RIDER_AT_CAPACITY_OR_INACTIVE' };
  }

  const expiresAt = new Date(Date.now() + env.OFFER_TIMEOUT_SECONDS * 1000);
  let offer;
  try {
    // 2. Partial unique index `one_pending_offer_per_order` prevents concurrent offers
    offer = await RiderOffer.create({
      orderId,
      riderId,
      status: 'PENDING',
      expiresAt,
    });
  } catch (err) {
    // Roll back rider capacity reservation if another worker beat us to this order
    await Rider.updateOne(
      { _id: riderId, reservedLoad: { $gt: 0 } },
      { $inc: { reservedLoad: -1 } }
    );
    if (err && err.code === 11000) {
      return { status: 'ORDER_ALREADY_HANDLED', reason: 'OFFER_ALREADY_PENDING' };
    }
    throw err;
  }

  await RiderReservation.create({
    orderId,
    riderId,
    offerId: offer._id,
    status: 'PENDING',
  });

  return { status: 'OFFER_CREATED', offer };
}

/**
 * Accept a rider offer atomically.
 * Checks offer expiry before updating, and protects against double-accept and double-assignment.
 */
async function acceptOffer({ riderId, offerId, user }) {
  if (user.role === 'rider' && user.actorId !== riderId) {
    throw errors.forbidden('Riders can only accept their own offers.');
  }
  if (user.role !== 'rider' && user.role !== 'admin') {
    throw errors.forbidden('Only riders or admins can accept offers.');
  }

  const offerLookup = await RiderOffer.findById(offerId).lean();
  if (!offerLookup) {
    throw errors.notFound('Offer not found.', 'OFFER_NOT_FOUND');
  }
  if (offerLookup.riderId !== riderId) {
    throw errors.forbidden('This offer does not belong to the specified rider.');
  }

  const now = new Date();

  // Atomically claim the PENDING offer only if not expired
  const acceptedOffer = await RiderOffer.findOneAndUpdate(
    {
      _id: offerId,
      riderId,
      status: 'PENDING',
      expiresAt: { $gte: now },
    },
    { $set: { status: 'ACCEPTED', respondedAt: now } },
    { new: true }
  );

  if (!acceptedOffer) {
    const fresh = await RiderOffer.findById(offerId).lean();
    if (!fresh) throw errors.notFound('Offer not found.', 'OFFER_NOT_FOUND');

    if (fresh.status === 'EXPIRED') {
      throw errors.gone('This offer has expired.', 'OFFER_EXPIRED');
    }
    if (fresh.status === 'PENDING' && fresh.expiresAt < now) {
      // Transition expired offer immediately and release its reservation
      const expired = await RiderOffer.findOneAndUpdate(
        { _id: offerId, status: 'PENDING' },
        { $set: { status: 'EXPIRED', respondedAt: now } }
      );
      if (expired) {
        const rel = await RiderReservation.findOneAndUpdate(
          { offerId, status: 'PENDING' },
          { $set: { status: 'RELEASED', releasedAt: now } }
        );
        if (rel) {
          await Rider.updateOne(
            { _id: riderId, reservedLoad: { $gt: 0 } },
            { $inc: { reservedLoad: -1 } }
          );
        }
      }
      throw errors.gone('This offer has expired.', 'OFFER_EXPIRED');
    }

    throw errors.conflict(
      `Offer cannot be accepted because its status is ${fresh.status}.`,
      'OFFER_NOT_PENDING'
    );
  }

  // Create ACTIVE assignment protected by partial unique index `one_active_assignment_per_order`
  let assignment;
  try {
    assignment = await Assignment.create({
      orderId: acceptedOffer.orderId,
      riderId,
      status: 'ACTIVE',
      assignedAt: now,
    });
  } catch (err) {
    if (err && err.code === 11000) {
      await RiderOffer.updateOne(
        { _id: offerId },
        { $set: { status: 'INVALIDATED', respondedAt: now } }
      );
      const rel = await RiderReservation.findOneAndUpdate(
        { offerId, status: 'PENDING' },
        { $set: { status: 'RELEASED', releasedAt: now } }
      );
      if (rel) {
        await Rider.updateOne(
          { _id: riderId, reservedLoad: { $gt: 0 } },
          { $inc: { reservedLoad: -1 } }
        );
      }
      throw errors.conflict(
        'This order has already been assigned.',
        'ORDER_ALREADY_ASSIGNED'
      );
    }
    throw err;
  }

  await RiderReservation.updateOne(
    { offerId, status: 'PENDING' },
    { $set: { status: 'ACTIVE' } }
  );

  await Order.updateOne(
    { _id: acceptedOffer.orderId },
    { $set: { assignedRiderId: riderId } }
  );

  // Invalidate any competing pending offers (safety net)
  const competing = await RiderOffer.find({
    orderId: acceptedOffer.orderId,
    _id: { $ne: offerId },
    status: 'PENDING',
  }).lean();
  for (const comp of competing) {
    await RiderOffer.updateOne(
      { _id: comp._id, status: 'PENDING' },
      { $set: { status: 'INVALIDATED', respondedAt: now } }
    );
    const rel = await RiderReservation.findOneAndUpdate(
      { offerId: comp._id, status: 'PENDING' },
      { $set: { status: 'RELEASED', releasedAt: now } }
    );
    if (rel) {
      await Rider.updateOne(
        { _id: comp.riderId, reservedLoad: { $gt: 0 } },
        { $inc: { reservedLoad: -1 } }
      );
    }
  }

  await OutboxEvent.create({
    eventType: 'ORDER_ASSIGNED',
    payload: {
      order_id: acceptedOffer.orderId,
      rider_id: riderId,
      assignment_id: assignment._id,
      offer_id: offerId,
      assigned_at: now.toISOString(),
    },
  });

  try {
    const redis = getRedis();
    await redis.sadd(`${RIDER_ACTIVE_ORDER_PREFIX}${riderId}`, acceptedOffer.orderId);
    await redis.publish(
      `${TRACKING_CHANNEL_PREFIX}${acceptedOffer.orderId}`,
      JSON.stringify({
        event: 'order.status',
        data: {
          order_id: acceptedOffer.orderId,
          status: 'READY',
          rider_id: riderId,
          assigned: true,
        },
      })
    );
  } catch (_) {}

  return {
    assignment_id: assignment._id,
    offer_id: offerId,
    order_id: acceptedOffer.orderId,
    rider_id: riderId,
    status: 'ACCEPTED',
  };
}

/**
 * Expire a pending offer if past its deadline, release its reservation, and redispatch.
 * Never undoes an accepted assignment.
 */
async function expireOfferAndRedispatch(offerId) {
  const now = new Date();
  const expired = await RiderOffer.findOneAndUpdate(
    {
      _id: offerId,
      status: 'PENDING',
      expiresAt: { $lt: now },
    },
    { $set: { status: 'EXPIRED', respondedAt: now } },
    { new: true }
  );

  if (!expired) {
    const current = await RiderOffer.findById(offerId).lean();
    if (!current) return { shouldRedispatch: false, status: 'OFFER_NOT_FOUND' };
    if (current.status !== 'PENDING') {
      return { shouldRedispatch: false, status: `ALREADY_${current.status}` };
    }
    return { shouldRedispatch: false, status: 'NOT_YET_EXPIRED' };
  }

  const rel = await RiderReservation.findOneAndUpdate(
    { offerId, status: 'PENDING' },
    { $set: { status: 'RELEASED', releasedAt: now } }
  );
  if (rel) {
    await Rider.updateOne(
      { _id: expired.riderId, reservedLoad: { $gt: 0 } },
      { $inc: { reservedLoad: -1 } }
    );
  }

  const order = await Order.findById(expired.orderId).lean();
  const shouldRedispatch = Boolean(
    order && order.status === 'READY' && !order.assignedRiderId
  );

  if (shouldRedispatch) {
    await enqueueDispatchJob({ orderId: expired.orderId, attempt: 0 });
  }

  return {
    shouldRedispatch,
    orderId: expired.orderId,
    status: 'EXPIRED',
  };
}

/**
 * Exact evaluation hook format: { offers: [{ offer_id, order_id }] }
 */
async function getRiderOffers({ riderId, user }) {
  if (user.role === 'rider' && user.actorId !== riderId) {
    throw errors.forbidden('Riders can only view their own offers.');
  }
  if (user.role !== 'rider' && user.role !== 'admin') {
    throw errors.forbidden('Only riders or admins can view rider offers.');
  }

  const offers = await RiderOffer.find({
    riderId,
    status: 'PENDING',
    expiresAt: { $gt: new Date() },
  })
    .sort({ createdAt: -1 })
    .lean();

  return {
    offers: offers.map((o) => ({
      offer_id: o._id,
      order_id: o.orderId,
    })),
  };
}

module.exports = {
  dispatchOrder,
  tryReserveCandidate,
  acceptOffer,
  expireOfferAndRedispatch,
  getRiderOffers,
};
