const {
  Order,
  Restaurant,
  MenuItem,
  Payment,
  IdempotencyKey,
  OutboxEvent,
  RiderOffer,
  RiderReservation,
  Assignment,
  Rider,
} = require('../../models');
const {
  getRedis,
  RIDER_ACTIVE_ORDER_PREFIX,
  TRACKING_CHANNEL_PREFIX,
} = require('../../config/redis');
const { hashCanonicalPayload } = require('../../utils/hash');
const { errors } = require('../../utils/errors');
const { validateOrderTransition, ORDER_STATUS } = require('./order-state-machine');

function serializeOrder(order) {
  return {
    id: order._id || order.id,
    customer_id: order.customerId,
    restaurant_id: order.restaurantId,
    status: order.status,
    total: order.total,
    payment_status: order.paymentStatus,
    assigned_rider_id: order.assignedRiderId || null,
    delivery_lat: order.deliveryLat,
    delivery_lng: order.deliveryLng,
    notes: order.notes,
    items: (order.items || []).map((item) => ({
      item_id: item.itemId,
      name: item.name,
      quantity: item.quantity,
      unit_price: item.unitPrice,
    })),
    accepted_at: order.acceptedAt,
    ready_at: order.readyAt,
    picked_up_at: order.pickedUpAt,
    delivered_at: order.deliveredAt,
    cancelled_at: order.cancelledAt,
    created_at: order.createdAt,
    updated_at: order.updatedAt,
  };
}

async function createOrder({ user, idempotencyKey, body }) {
  if (!idempotencyKey || !idempotencyKey.trim()) {
    throw errors.badRequest(
      'Idempotency-Key header is required.',
      'IDEMPOTENCY_KEY_REQUIRED'
    );
  }

  const key = idempotencyKey.trim();
  const customerId = user.actorId;
  const payloadHash = hashCanonicalPayload({
    restaurant_id: body.restaurant_id,
    items: body.items,
    delivery_lat: body.delivery_lat ?? null,
    delivery_lng: body.delivery_lng ?? null,
    notes: body.notes ?? null,
  });

  const existingKey = await IdempotencyKey.findOne({ customerId, key }).lean();
  if (existingKey) {
    if (existingKey.payloadHash !== payloadHash) {
      throw errors.conflict(
        'Idempotency-Key was already used with a different request payload.',
        'IDEMPOTENCY_CONFLICT'
      );
    }
    return {
      statusCode: existingKey.statusCode,
      body: existingKey.responseBody,
      replayed: true,
    };
  }

  const restaurant = await Restaurant.findById(body.restaurant_id).lean();
  if (!restaurant) {
    throw errors.notFound('Restaurant not found.', 'RESTAURANT_NOT_FOUND');
  }

  const menuItemIds = body.items.map((item) => item.item_id);
  const menuItems = await MenuItem.find({
    _id: { $in: menuItemIds },
    restaurantId: restaurant._id,
    available: true,
  }).lean();
  const menuMap = new Map(menuItems.map((m) => [m._id, m]));

  let total = 0;
  const orderItemsData = [];
  for (const reqItem of body.items) {
    const menuItem = menuMap.get(reqItem.item_id);
    if (!menuItem) {
      throw errors.unprocessable(
        `Menu item '${reqItem.item_id}' is not available at this restaurant.`,
        'INVALID_MENU_ITEM',
        { item_id: reqItem.item_id }
      );
    }
    total += menuItem.price * reqItem.quantity;
    orderItemsData.push({
      itemId: menuItem._id,
      name: menuItem.name,
      quantity: reqItem.quantity,
      unitPrice: menuItem.price,
    });
  }

  const order = await Order.create({
    customerId,
    restaurantId: restaurant._id,
    status: ORDER_STATUS.PLACED,
    total,
    paymentStatus: 'PENDING',
    items: orderItemsData,
    deliveryLat: body.delivery_lat ?? null,
    deliveryLng: body.delivery_lng ?? null,
    notes: body.notes ?? null,
  });

  await Payment.create({
    orderId: order._id,
    amount: total,
    status: 'PENDING',
  });

  const responseBody = serializeOrder(order);

  try {
    await IdempotencyKey.create({
      customerId,
      key,
      payloadHash,
      orderId: order._id,
      responseBody,
      statusCode: 201,
    });
  } catch (err) {
    // Concurrent duplicate key race: clean up losing order and return winner
    if (err && err.code === 11000) {
      await Order.deleteOne({ _id: order._id });
      await Payment.deleteMany({ orderId: order._id });
      const winner = await IdempotencyKey.findOne({ customerId, key }).lean();
      if (winner) {
        if (winner.payloadHash !== payloadHash) {
          throw errors.conflict(
            'Idempotency-Key was already used with a different request payload.',
            'IDEMPOTENCY_CONFLICT'
          );
        }
        return {
          statusCode: winner.statusCode,
          body: winner.responseBody,
          replayed: true,
        };
      }
    }
    throw err;
  }

  return { statusCode: 201, body: responseBody, replayed: false };
}

async function getOrderById({ orderId, user }) {
  const order = await Order.findById(orderId).lean();
  if (!order) {
    throw errors.notFound('Order not found.', 'ORDER_NOT_FOUND');
  }

  if (user.role === 'customer' && order.customerId !== user.actorId) {
    throw errors.forbidden('You do not have access to this order.');
  }
  if (user.role === 'restaurant' && order.restaurantId !== user.actorId) {
    throw errors.forbidden('You do not have access to this order.');
  }
  if (user.role === 'rider' && order.assignedRiderId !== user.actorId) {
    throw errors.forbidden('You do not have access to this order.');
  }

  return serializeOrder(order);
}

async function releaseOrderReservations(orderId, now) {
  const reservations = await RiderReservation.find({
    orderId,
    status: { $in: ['PENDING', 'ACTIVE'] },
  }).lean();

  for (const res of reservations) {
    const updated = await RiderReservation.findOneAndUpdate(
      { _id: res._id, status: { $in: ['PENDING', 'ACTIVE'] } },
      { $set: { status: 'RELEASED', releasedAt: now } }
    );
    if (updated) {
      await Rider.updateOne(
        { _id: res.riderId, reservedLoad: { $gt: 0 } },
        { $inc: { reservedLoad: -1 } }
      );
    }
  }
}

async function transitionOrderStatus({ orderId, nextStatus, user }) {
  const current = await Order.findById(orderId).lean();
  if (!current) {
    throw errors.notFound('Order not found.', 'ORDER_NOT_FOUND');
  }

  const isOwner =
    (user.role === 'customer' && current.customerId === user.actorId) ||
    (user.role === 'restaurant' && current.restaurantId === user.actorId);
  const isAssignedRider =
    user.role === 'rider' && current.assignedRiderId === user.actorId;

  const validation = validateOrderTransition({
    currentStatus: current.status,
    nextStatus,
    role: user.role,
    paymentStatus: current.paymentStatus,
    isOwner,
    isAssignedRider,
  });

  if (validation.idempotent) {
    return serializeOrder(current);
  }

  const now = new Date();
  const setFields = { status: nextStatus };
  if (nextStatus === ORDER_STATUS.ACCEPTED) setFields.acceptedAt = now;
  if (nextStatus === ORDER_STATUS.READY) setFields.readyAt = now;
  if (nextStatus === ORDER_STATUS.PICKED_UP) setFields.pickedUpAt = now;
  if (nextStatus === ORDER_STATUS.DELIVERED) setFields.deliveredAt = now;
  if (nextStatus === ORDER_STATUS.CANCELLED) {
    setFields.cancelledAt = now;
    if (current.paymentStatus === 'SUCCEEDED') {
      setFields.paymentStatus = 'REFUNDED';
    }
  }

  // Atomic conditional update ensures concurrent transitions don't clobber each other
  const updated = await Order.findOneAndUpdate(
    { _id: orderId, status: current.status },
    { $set: setFields },
    { new: true }
  ).lean();

  if (!updated) {
    throw errors.conflict(
      'Order status changed concurrently; please retry.',
      'CONCURRENT_STATE_CHANGE'
    );
  }

  if (nextStatus === ORDER_STATUS.READY) {
    await OutboxEvent.create({
      eventType: 'ORDER_READY',
      payload: {
        order_id: orderId,
        restaurant_id: current.restaurantId,
        ready_at: now.toISOString(),
      },
    });
  }

  if (nextStatus === ORDER_STATUS.DELIVERED) {
    await Assignment.updateMany(
      { orderId, status: 'ACTIVE' },
      { $set: { status: 'COMPLETED', completedAt: now } }
    );
    await releaseOrderReservations(orderId, now);
  }

  if (nextStatus === ORDER_STATUS.CANCELLED) {
    await RiderOffer.updateMany(
      { orderId, status: 'PENDING' },
      { $set: { status: 'INVALIDATED', respondedAt: now } }
    );
    await releaseOrderReservations(orderId, now);
    await Assignment.updateMany(
      { orderId, status: 'ACTIVE' },
      { $set: { status: 'CANCELLED', completedAt: now } }
    );
    if (current.paymentStatus === 'SUCCEEDED') {
      await Payment.updateMany(
        { orderId, status: 'SUCCEEDED' },
        { $set: { status: 'REFUNDED' } }
      );
    }
  }

  await OutboxEvent.create({
    eventType: 'ORDER_STATUS_CHANGED',
    payload: {
      order_id: orderId,
      status: nextStatus,
      assigned_rider_id: updated.assignedRiderId || null,
      updated_at: now.toISOString(),
    },
  });

  try {
    const redis = getRedis();
    await redis.publish(
      `${TRACKING_CHANNEL_PREFIX}${orderId}`,
      JSON.stringify({
        event: 'order.status',
        data: {
          order_id: orderId,
          status: updated.status,
          updated_at: now.toISOString(),
        },
      })
    );
    if (
      (nextStatus === ORDER_STATUS.DELIVERED ||
        nextStatus === ORDER_STATUS.CANCELLED) &&
      updated.assignedRiderId
    ) {
      await redis.srem(
        `${RIDER_ACTIVE_ORDER_PREFIX}${updated.assignedRiderId}`,
        orderId
      );
    }
  } catch (_) {
    // Outbox guarantees eventual delivery
  }

  return serializeOrder(updated);
}

module.exports = {
  serializeOrder,
  createOrder,
  getOrderById,
  transitionOrderStatus,
};
