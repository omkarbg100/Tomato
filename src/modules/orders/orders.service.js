const { prisma } = require('../../config/database');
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
    id: order.id,
    customer_id: order.customerId,
    restaurant_id: order.restaurantId,
    status: order.status,
    total: order.total,
    payment_status: order.paymentStatus,
    assigned_rider_id: order.assignedRiderId || null,
    delivery_lat: order.deliveryLat,
    delivery_lng: order.deliveryLng,
    notes: order.notes,
    items: order.items
      ? order.items.map((item) => ({
          item_id: item.itemId,
          name: item.itemName,
          quantity: item.quantity,
          unit_price: item.unitPrice,
        }))
      : [],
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

  // Fast-path idempotency check
  const existingKey = await prisma.idempotencyKey.findUnique({
    where: {
      customerId_key: {
        customerId,
        key,
      },
    },
  });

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

  try {
    const result = await prisma.$transaction(async (tx) => {
      const restaurant = await tx.restaurant.findUnique({
        where: { id: body.restaurant_id },
      });
      if (!restaurant) {
        throw errors.notFound('Restaurant not found.', 'RESTAURANT_NOT_FOUND');
      }

      const menuItemIds = body.items.map((item) => item.item_id);
      const menuItems = await tx.menuItem.findMany({
        where: {
          id: { in: menuItemIds },
          restaurantId: restaurant.id,
          available: true,
        },
      });
      const menuMap = new Map(menuItems.map((m) => [m.id, m]));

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
          itemId: menuItem.id,
          quantity: reqItem.quantity,
          unitPrice: menuItem.price,
          itemName: menuItem.name,
        });
      }

      const order = await tx.order.create({
        data: {
          customerId,
          restaurantId: restaurant.id,
          status: ORDER_STATUS.PLACED,
          total,
          paymentStatus: 'PENDING',
          deliveryLat: body.delivery_lat ?? null,
          deliveryLng: body.delivery_lng ?? null,
          notes: body.notes ?? null,
          items: {
            create: orderItemsData,
          },
          payments: {
            create: {
              amount: total,
              status: 'PENDING',
            },
          },
        },
        include: { items: true },
      });

      const responseBody = serializeOrder(order);

      await tx.idempotencyKey.create({
        data: {
          customerId,
          key,
          payloadHash,
          orderId: order.id,
          responseBody,
          statusCode: 201,
        },
      });

      return { statusCode: 201, body: responseBody, replayed: false };
    });

    return result;
  } catch (err) {
    // Handle concurrent duplicate Idempotency-Key insert (Prisma unique violation P2002)
    if (err && err.code === 'P2002') {
      const winner = await prisma.idempotencyKey.findUnique({
        where: {
          customerId_key: {
            customerId,
            key,
          },
        },
      });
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
}

async function getOrderById({ orderId, user }) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      items: true,
      restaurant: {
        select: { id: true, name: true, lat: true, lng: true },
      },
    },
  });

  if (!order) {
    throw errors.notFound('Order not found.', 'ORDER_NOT_FOUND');
  }

  // Ownership / RBAC checks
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

async function transitionOrderStatus({ orderId, nextStatus, user }) {
  const txResult = await prisma.$transaction(async (tx) => {
    // Lock the order row so concurrent transitions serialize safely
    const lockedRows = await tx.$queryRaw`
      SELECT id, customer_id, restaurant_id, status, total, payment_status, assigned_rider_id
      FROM orders
      WHERE id = ${orderId}
      FOR UPDATE
    `;

    if (!lockedRows || lockedRows.length === 0) {
      throw errors.notFound('Order not found.', 'ORDER_NOT_FOUND');
    }

    const row = lockedRows[0];
    const isOwner =
      (user.role === 'customer' && row.customer_id === user.actorId) ||
      (user.role === 'restaurant' && row.restaurant_id === user.actorId);
    const isAssignedRider =
      user.role === 'rider' && row.assigned_rider_id === user.actorId;

    const validation = validateOrderTransition({
      currentStatus: row.status,
      nextStatus,
      role: user.role,
      paymentStatus: row.payment_status,
      isOwner,
      isAssignedRider,
    });

    if (validation.idempotent) {
      const existingOrder = await tx.order.findUnique({
        where: { id: orderId },
        include: { items: true },
      });
      return { order: existingOrder, changed: false };
    }

    const now = new Date();
    const updateData = { status: nextStatus };

    if (nextStatus === ORDER_STATUS.ACCEPTED) updateData.acceptedAt = now;
    if (nextStatus === ORDER_STATUS.READY) updateData.readyAt = now;
    if (nextStatus === ORDER_STATUS.PICKED_UP) updateData.pickedUpAt = now;
    if (nextStatus === ORDER_STATUS.DELIVERED) updateData.deliveredAt = now;
    if (nextStatus === ORDER_STATUS.CANCELLED) updateData.cancelledAt = now;

    const updatedOrder = await tx.order.update({
      where: { id: orderId },
      data: updateData,
      include: { items: true },
    });

    // When READY, write durable ORDER_READY outbox event in same transaction.
    // Dispatch NEVER runs inside the HTTP request.
    if (nextStatus === ORDER_STATUS.READY) {
      await tx.outboxEvent.create({
        data: {
          eventType: 'ORDER_READY',
          payload: {
            order_id: orderId,
            restaurant_id: row.restaurant_id,
            ready_at: now.toISOString(),
          },
        },
      });
    }

    // Complete assignment & release active reservation when delivered
    if (nextStatus === ORDER_STATUS.DELIVERED && row.assigned_rider_id) {
      await tx.assignment.updateMany({
        where: { orderId, status: 'ACTIVE' },
        data: { status: 'COMPLETED', completedAt: now },
      });
      await tx.riderReservation.updateMany({
        where: { orderId, status: { in: ['PENDING', 'ACTIVE'] } },
        data: { status: 'RELEASED', releasedAt: now },
      });
    }

    // Cancel pending offers, reservations, and assignments on cancellation
    if (nextStatus === ORDER_STATUS.CANCELLED) {
      await tx.riderOffer.updateMany({
        where: { orderId, status: 'PENDING' },
        data: { status: 'INVALIDATED', respondedAt: now },
      });
      await tx.riderReservation.updateMany({
        where: { orderId, status: { in: ['PENDING', 'ACTIVE'] } },
        data: { status: 'RELEASED', releasedAt: now },
      });
      await tx.assignment.updateMany({
        where: { orderId, status: 'ACTIVE' },
        data: { status: 'CANCELLED', completedAt: now },
      });
      if (row.payment_status === 'SUCCEEDED') {
        await tx.order.update({
          where: { id: orderId },
          data: { paymentStatus: 'REFUNDED' },
        });
        await tx.payment.updateMany({
          where: { orderId, status: 'SUCCEEDED' },
          data: { status: 'REFUNDED' },
        });
        updatedOrder.paymentStatus = 'REFUNDED';
      }
    }

    // Always emit a tracking outbox event for status updates
    await tx.outboxEvent.create({
      data: {
        eventType: 'ORDER_STATUS_CHANGED',
        payload: {
          order_id: orderId,
          status: nextStatus,
          assigned_rider_id: row.assigned_rider_id,
          updated_at: now.toISOString(),
        },
      },
    });

    return { order: updatedOrder, changed: true };
  });

  // Best-effort immediate Redis Pub/Sub publish + active-order cleanup
  if (txResult.changed) {
    try {
      const redis = getRedis();
      await redis.publish(
        `${TRACKING_CHANNEL_PREFIX}${orderId}`,
        JSON.stringify({
          event: 'order.status',
          data: {
            order_id: orderId,
            status: txResult.order.status,
            updated_at: new Date().toISOString(),
          },
        })
      );
      if (
        (nextStatus === ORDER_STATUS.DELIVERED ||
          nextStatus === ORDER_STATUS.CANCELLED) &&
        txResult.order.assignedRiderId
      ) {
        await redis.srem(
          `${RIDER_ACTIVE_ORDER_PREFIX}${txResult.order.assignedRiderId}`,
          orderId
        );
      }
    } catch (_) {
      // Outbox event guarantees eventual delivery even if immediate publish fails
    }
  }

  return serializeOrder(txResult.order);
}

module.exports = {
  serializeOrder,
  createOrder,
  getOrderById,
  transitionOrderStatus,
};
