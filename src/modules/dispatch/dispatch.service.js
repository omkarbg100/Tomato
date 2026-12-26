const env = require('../../config/env');
const { prisma } = require('../../config/database');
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

const MAX_TX_RETRIES = 3;

function isRetryableDbError(err) {
  const code = err && err.code;
  const message = String((err && err.message) || '');
  return (
    code === 'P2034' ||
    code === '40P01' ||
    code === '40001' ||
    message.includes('deadlock detected') ||
    message.includes('could not serialize access')
  );
}

/**
 * Attempt to dispatch a single READY, unassigned order to the nearest eligible rider.
 * Uses consistent lock order (orders -> riders) and explicit rider_reservations.
 */
async function dispatchOrder(orderId, attempt = 0) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      restaurant: { select: { id: true, lat: true, lng: true } },
    },
  });

  if (!order) {
    return { status: 'NOT_FOUND', orderId };
  }
  if (order.status !== 'READY' || order.assignedRiderId) {
    return { status: 'SKIPPED', orderId, orderStatus: order.status };
  }

  // Skip if there is already a valid non-expired PENDING offer for this order
  const existingPendingOffer = await prisma.riderOffer.findFirst({
    where: {
      orderId,
      status: 'PENDING',
      expiresAt: { gt: new Date() },
    },
  });
  if (existingPendingOffer) {
    return {
      status: 'OFFER_ALREADY_PENDING',
      orderId,
      offerId: existingPendingOffer.id,
      riderId: existingPendingOffer.riderId,
    };
  }

  // Exclude riders who already got an expired/rejected offer for this order
  const priorOffers = await prisma.riderOffer.findMany({
    where: {
      orderId,
      status: { in: ['EXPIRED', 'REJECTED', 'INVALIDATED'] },
    },
    select: { riderId: true },
  });
  const excludeRiderIds = priorOffers.map((o) => o.riderId);

  const candidates = await findNearbyFreshRiders({
    lat: order.restaurant.lat,
    lng: order.restaurant.lng,
    radiusKm: env.DISPATCH_RADIUS_KM,
    count: 50,
    excludeRiderIds,
  });

  for (const candidate of candidates) {
    // Re-check freshness right before opening the DB transaction
    const stillFresh = await isRiderFresh(candidate.riderId);
    if (!stillFresh) {
      continue;
    }

    const reservationResult = await tryReserveCandidate({
      orderId,
      riderId: candidate.riderId,
    });

    if (reservationResult.status === 'ORDER_ALREADY_HANDLED') {
      return reservationResult;
    }

    if (reservationResult.status === 'OFFER_CREATED') {
      await enqueueOfferTimeoutJob({
        offerId: reservationResult.offer.id,
        orderId,
        delayMs: env.OFFER_TIMEOUT_SECONDS * 1000,
      });

      logger.info('Dispatch offer created', {
        orderId,
        riderId: candidate.riderId,
        offerId: reservationResult.offer.id,
        distanceKm: candidate.distanceKm,
      });

      return {
        status: 'OFFER_CREATED',
        orderId,
        riderId: candidate.riderId,
        offerId: reservationResult.offer.id,
        expiresAt: reservationResult.offer.expiresAt,
      };
    }
  }

  // No eligible rider found right now: record attempt and schedule bounded retry
  const nextAttempt = attempt + 1;
  await prisma.order.update({
    where: { id: orderId },
    data: {
      dispatchAttempts: { increment: 1 },
      lastDispatchError: 'NO_ELIGIBLE_RIDER',
    },
  });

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
 * Atomic reservation transaction with consistent lock ordering:
 * 1. Lock order row FOR UPDATE
 * 2. Lock candidate rider row FOR UPDATE
 * 3. Recheck order status, active assignments, existing pending offer
 * 4. Recheck rider active + (active_deliveries + pending_reservations < capacity)
 * 5. Insert rider_offer + rider_reservation atomically
 */
async function tryReserveCandidate({ orderId, riderId }) {
  for (let retry = 0; retry < MAX_TX_RETRIES; retry++) {
    try {
      return await prisma.$transaction(async (tx) => {
        // 1. Lock ORDER row first
        const orderRows = await tx.$queryRaw`
          SELECT id, status, assigned_rider_id
          FROM orders
          WHERE id = ${orderId}
          FOR UPDATE
        `;
        if (!orderRows || orderRows.length === 0) {
          return { status: 'ORDER_ALREADY_HANDLED', reason: 'ORDER_NOT_FOUND' };
        }
        const orderRow = orderRows[0];
        if (orderRow.status !== 'READY' || orderRow.assigned_rider_id) {
          return { status: 'ORDER_ALREADY_HANDLED', reason: 'ORDER_NOT_DISPATCHABLE' };
        }

        // Check active assignment
        const activeAssignments = await tx.$queryRaw`
          SELECT id FROM assignments
          WHERE order_id = ${orderId} AND status = 'ACTIVE'
          LIMIT 1
        `;
        if (activeAssignments.length > 0) {
          return { status: 'ORDER_ALREADY_HANDLED', reason: 'ALREADY_ASSIGNED' };
        }

        // Check existing unexpired pending offer
        const existingPending = await tx.$queryRaw`
          SELECT id FROM rider_offers
          WHERE order_id = ${orderId} AND status = 'PENDING' AND expires_at > NOW()
          LIMIT 1
        `;
        if (existingPending.length > 0) {
          return { status: 'ORDER_ALREADY_HANDLED', reason: 'OFFER_ALREADY_PENDING' };
        }

        // 2. Lock RIDER row second (consistent order everywhere)
        const riderRows = await tx.$queryRaw`
          SELECT id, capacity, active
          FROM riders
          WHERE id = ${riderId}
          FOR UPDATE
        `;
        if (!riderRows || riderRows.length === 0 || !riderRows[0].active) {
          return { status: 'CANDIDATE_SKIPPED', reason: 'RIDER_INACTIVE' };
        }
        const riderRow = riderRows[0];

        // Count active deliveries + pending offer reservations (excluding expired)
        const loadRows = await tx.$queryRaw`
          SELECT COUNT(*)::int AS reserved_count
          FROM rider_reservations rr
          LEFT JOIN rider_offers ro ON ro.id = rr.offer_id
          WHERE rr.rider_id = ${riderId}
            AND (
              rr.status = 'ACTIVE'
              OR (rr.status = 'PENDING' AND ro.status = 'PENDING' AND ro.expires_at > NOW())
            )
        `;
        const currentLoad = loadRows[0] ? Number(loadRows[0].reserved_count) : 0;

        if (currentLoad >= Number(riderRow.capacity)) {
          return { status: 'CANDIDATE_SKIPPED', reason: 'RIDER_AT_CAPACITY' };
        }

        // Compute expires_at using DB clock for consistency
        const clockRows = await tx.$queryRaw`
          SELECT NOW() + (${env.OFFER_TIMEOUT_SECONDS} * INTERVAL '1 second') AS expires_at
        `;
        const expiresAt = new Date(clockRows[0].expires_at);

        const offer = await tx.riderOffer.create({
          data: {
            orderId,
            riderId,
            status: 'PENDING',
            expiresAt,
          },
        });

        await tx.riderReservation.create({
          data: {
            orderId,
            riderId,
            offerId: offer.id,
            status: 'PENDING',
          },
        });

        return { status: 'OFFER_CREATED', offer };
      });
    } catch (err) {
      if (isRetryableDbError(err) && retry < MAX_TX_RETRIES - 1) {
        continue;
      }
      if (err && err.code === 'P2002') {
        return { status: 'CANDIDATE_SKIPPED', reason: 'UNIQUE_CONFLICT' };
      }
      throw err;
    }
  }

  return { status: 'CANDIDATE_SKIPPED', reason: 'RETRY_EXHAUSTED' };
}

/**
 * Accept a rider offer atomically.
 * Checks offer expiry against DB NOW() even if timeout worker hasn't run yet.
 */
async function acceptOffer({ riderId, offerId, user }) {
  if (user.role === 'rider' && user.actorId !== riderId) {
    throw errors.forbidden('Riders can only accept their own offers.');
  }
  if (user.role !== 'rider' && user.role !== 'admin') {
    throw errors.forbidden('Only riders or admins can accept offers.');
  }

  const offerLookup = await prisma.riderOffer.findUnique({
    where: { id: offerId },
    select: { id: true, orderId: true, riderId: true },
  });

  if (!offerLookup) {
    throw errors.notFound('Offer not found.', 'OFFER_NOT_FOUND');
  }
  if (offerLookup.riderId !== riderId) {
    throw errors.forbidden('This offer does not belong to the specified rider.');
  }

  let txResult;
  try {
    txResult = await prisma.$transaction(async (tx) => {
      // Lock order first, then rider, matching dispatch lock order
      const orderRows = await tx.$queryRaw`
        SELECT id, status, assigned_rider_id
        FROM orders
        WHERE id = ${offerLookup.orderId}
        FOR UPDATE
      `;
      if (!orderRows || orderRows.length === 0) {
        throw errors.notFound('Order not found.', 'ORDER_NOT_FOUND');
      }
      const orderRow = orderRows[0];

      const riderRows = await tx.$queryRaw`
        SELECT id, capacity, active
        FROM riders
        WHERE id = ${riderId}
        FOR UPDATE
      `;
      if (!riderRows || riderRows.length === 0 || !riderRows[0].active) {
        throw errors.conflict('Rider is not active.', 'RIDER_INACTIVE');
      }
      const riderRow = riderRows[0];

      const offerRows = await tx.$queryRaw`
        SELECT id, order_id, rider_id, status, expires_at, (NOW() <= expires_at) AS is_valid_time
        FROM rider_offers
        WHERE id = ${offerId}
        FOR UPDATE
      `;
      const offerRow = offerRows[0];

      if (offerRow.status !== 'PENDING') {
        if (offerRow.status === 'EXPIRED') {
          throw errors.gone('This offer has expired.', 'OFFER_EXPIRED');
        }
        throw errors.conflict(
          `Offer cannot be accepted because its status is ${offerRow.status}.`,
          'OFFER_NOT_PENDING'
        );
      }

      if (!offerRow.is_valid_time) {
        // Mark expired immediately and release reservation
        await tx.riderOffer.update({
          where: { id: offerId },
          data: { status: 'EXPIRED', respondedAt: new Date() },
        });
        await tx.riderReservation.updateMany({
          where: { offerId, status: 'PENDING' },
          data: { status: 'RELEASED', releasedAt: new Date() },
        });
        throw errors.gone('This offer has expired.', 'OFFER_EXPIRED');
      }

      if (orderRow.status !== 'READY') {
        throw errors.conflict(
          `Order is no longer READY (current status: ${orderRow.status}).`,
          'ORDER_NOT_READY'
        );
      }

      if (orderRow.assigned_rider_id) {
        throw errors.conflict(
          'This order has already been assigned.',
          'ORDER_ALREADY_ASSIGNED'
        );
      }

      // Verify reservation exists and belongs to this offer
      const reservation = await tx.riderReservation.findUnique({
        where: { offerId },
      });
      if (!reservation || reservation.status !== 'PENDING') {
        throw errors.conflict(
          'Capacity reservation for this offer is no longer valid.',
          'RESERVATION_INVALID'
        );
      }

      // Verify active + other valid pending load does not exceed capacity
      const otherLoadRows = await tx.$queryRaw`
        SELECT COUNT(*)::int AS cnt
        FROM rider_reservations rr
        LEFT JOIN rider_offers ro ON ro.id = rr.offer_id
        WHERE rr.rider_id = ${riderId}
          AND rr.offer_id <> ${offerId}
          AND (
            rr.status = 'ACTIVE'
            OR (rr.status = 'PENDING' AND ro.status = 'PENDING' AND ro.expires_at > NOW())
          )
      `;
      const otherLoad = otherLoadRows[0] ? Number(otherLoadRows[0].cnt) : 0;
      if (otherLoad >= Number(riderRow.capacity)) {
        throw errors.conflict(
          'Rider capacity would be exceeded.',
          'RIDER_CAPACITY_EXCEEDED'
        );
      }

      const now = new Date();

      await tx.riderOffer.update({
        where: { id: offerId },
        data: { status: 'ACCEPTED', respondedAt: now },
      });

      await tx.riderReservation.update({
        where: { offerId },
        data: { status: 'ACTIVE' },
      });

      const assignment = await tx.assignment.create({
        data: {
          orderId: offerLookup.orderId,
          riderId,
          status: 'ACTIVE',
          assignedAt: now,
        },
      });

      await tx.order.update({
        where: { id: offerLookup.orderId },
        data: { assignedRiderId: riderId },
      });

      // Invalidate any other pending offers and release their reservations
      const competingOffers = await tx.riderOffer.findMany({
        where: {
          orderId: offerLookup.orderId,
          id: { not: offerId },
          status: 'PENDING',
        },
        select: { id: true },
      });
      if (competingOffers.length > 0) {
        const competingIds = competingOffers.map((o) => o.id);
        await tx.riderOffer.updateMany({
          where: { id: { in: competingIds } },
          data: { status: 'INVALIDATED', respondedAt: now },
        });
        await tx.riderReservation.updateMany({
          where: { offerId: { in: competingIds }, status: 'PENDING' },
          data: { status: 'RELEASED', releasedAt: now },
        });
      }

      await tx.outboxEvent.create({
        data: {
          eventType: 'ORDER_ASSIGNED',
          payload: {
            order_id: offerLookup.orderId,
            rider_id: riderId,
            assignment_id: assignment.id,
            offer_id: offerId,
            assigned_at: now.toISOString(),
          },
        },
      });

      return {
        assignment_id: assignment.id,
        offer_id: offerId,
        order_id: offerLookup.orderId,
        rider_id: riderId,
        status: 'ACCEPTED',
      };
    });
  } catch (err) {
    // Final DB constraint safety net (partial unique index on assignments)
    if (err && err.code === 'P2002') {
      throw errors.conflict(
        'This order has already been assigned.',
        'ORDER_ALREADY_ASSIGNED'
      );
    }
    throw err;
  }

  // Track active order in Redis for live location fan-out
  try {
    const redis = getRedis();
    await redis.sadd(`${RIDER_ACTIVE_ORDER_PREFIX}${riderId}`, offerLookup.orderId);
    await redis.publish(
      `${TRACKING_CHANNEL_PREFIX}${offerLookup.orderId}`,
      JSON.stringify({
        event: 'order.status',
        data: {
          order_id: offerLookup.orderId,
          status: 'READY',
          rider_id: riderId,
          assigned: true,
        },
      })
    );
  } catch (_) {
    // Non-fatal; DB is source of truth
  }

  return txResult;
}

/**
 * Expire a pending offer if past its DB deadline, release its reservation, and redispatch.
 * Never undoes an accepted assignment.
 */
async function expireOfferAndRedispatch(offerId) {
  const offerLookup = await prisma.riderOffer.findUnique({
    where: { id: offerId },
    select: { id: true, orderId: true, riderId: true, status: true },
  });

  if (!offerLookup || offerLookup.status !== 'PENDING') {
    return { status: 'NOOP', offerId };
  }

  const txResult = await prisma.$transaction(async (tx) => {
    const orderRows = await tx.$queryRaw`
      SELECT id, status, assigned_rider_id
      FROM orders
      WHERE id = ${offerLookup.orderId}
      FOR UPDATE
    `;
    const offerRows = await tx.$queryRaw`
      SELECT id, status, (NOW() > expires_at) AS is_expired
      FROM rider_offers
      WHERE id = ${offerId}
      FOR UPDATE
    `;

    if (!offerRows || offerRows.length === 0) {
      return { shouldRedispatch: false, status: 'OFFER_NOT_FOUND' };
    }
    const offerRow = offerRows[0];
    if (offerRow.status !== 'PENDING') {
      return { shouldRedispatch: false, status: `ALREADY_${offerRow.status}` };
    }
    if (!offerRow.is_expired) {
      return { shouldRedispatch: false, status: 'NOT_YET_EXPIRED' };
    }

    const now = new Date();
    await tx.riderOffer.update({
      where: { id: offerId },
      data: { status: 'EXPIRED', respondedAt: now },
    });
    await tx.riderReservation.updateMany({
      where: { offerId, status: 'PENDING' },
      data: { status: 'RELEASED', releasedAt: now },
    });

    const orderRow = orderRows[0];
    const shouldRedispatch =
      orderRow && orderRow.status === 'READY' && !orderRow.assigned_rider_id;

    return {
      shouldRedispatch,
      orderId: offerLookup.orderId,
      status: 'EXPIRED',
    };
  });

  if (txResult.shouldRedispatch) {
    await enqueueDispatchJob({ orderId: txResult.orderId, attempt: 0 });
  }

  return txResult;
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

  const offers = await prisma.riderOffer.findMany({
    where: {
      riderId,
      status: 'PENDING',
      expiresAt: { gt: new Date() },
    },
    orderBy: { createdAt: 'desc' },
    select: {
      id: true,
      orderId: true,
    },
  });

  return {
    offers: offers.map((o) => ({
      offer_id: o.id,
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
