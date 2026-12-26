const { errors } = require('../../utils/errors');

const ORDER_STATUS = {
  PLACED: 'PLACED',
  ACCEPTED: 'ACCEPTED',
  READY: 'READY',
  PICKED_UP: 'PICKED_UP',
  DELIVERED: 'DELIVERED',
  CANCELLED: 'CANCELLED',
};

const ALLOWED_TRANSITIONS = {
  [ORDER_STATUS.PLACED]: new Set([ORDER_STATUS.ACCEPTED, ORDER_STATUS.CANCELLED]),
  [ORDER_STATUS.ACCEPTED]: new Set([ORDER_STATUS.READY, ORDER_STATUS.CANCELLED]),
  [ORDER_STATUS.READY]: new Set([ORDER_STATUS.PICKED_UP, ORDER_STATUS.CANCELLED]),
  [ORDER_STATUS.PICKED_UP]: new Set([ORDER_STATUS.DELIVERED]),
  [ORDER_STATUS.DELIVERED]: new Set([]),
  [ORDER_STATUS.CANCELLED]: new Set([]),
};

const TERMINAL_STATES = new Set([ORDER_STATUS.DELIVERED, ORDER_STATUS.CANCELLED]);

/**
 * Central order state machine validator.
 * Returns { idempotent: true } when repeating current state,
 * otherwise throws AppError on illegal transitions or missing authorization.
 */
function validateOrderTransition({
  currentStatus,
  nextStatus,
  role,
  paymentStatus,
  isOwner,
  isAssignedRider,
}) {
  if (!ALLOWED_TRANSITIONS[currentStatus]) {
    throw errors.conflict(
      `Unknown current order status: ${currentStatus}`,
      'INVALID_ORDER_STATE'
    );
  }

  if (!Object.values(ORDER_STATUS).includes(nextStatus)) {
    throw errors.badRequest(
      `Invalid target order status: ${nextStatus}`,
      'INVALID_ORDER_STATE'
    );
  }

  // Idempotent no-op when already in target state
  if (currentStatus === nextStatus) {
    return { idempotent: true };
  }

  if (TERMINAL_STATES.has(currentStatus)) {
    throw errors.conflict(
      `Cannot transition order from terminal state ${currentStatus} to ${nextStatus}.`,
      'ILLEGAL_STATE_TRANSITION',
      { from: currentStatus, to: nextStatus }
    );
  }

  if (!ALLOWED_TRANSITIONS[currentStatus].has(nextStatus)) {
    throw errors.conflict(
      `Illegal state transition from ${currentStatus} to ${nextStatus}.`,
      'ILLEGAL_STATE_TRANSITION',
      { from: currentStatus, to: nextStatus }
    );
  }

  // Role, ownership, and precondition checks
  if (nextStatus === ORDER_STATUS.ACCEPTED) {
    if (role !== 'restaurant' && role !== 'admin') {
      throw errors.forbidden('Only the restaurant or admin can accept an order.');
    }
    if (role === 'restaurant' && !isOwner) {
      throw errors.forbidden('Restaurant does not own this order.');
    }
    if (paymentStatus !== 'SUCCEEDED') {
      throw errors.conflict(
        'Order cannot be accepted before payment has succeeded.',
        'PAYMENT_REQUIRED',
        { payment_status: paymentStatus }
      );
    }
  } else if (nextStatus === ORDER_STATUS.READY) {
    if (role !== 'restaurant' && role !== 'admin') {
      throw errors.forbidden('Only the restaurant or admin can mark an order READY.');
    }
    if (role === 'restaurant' && !isOwner) {
      throw errors.forbidden('Restaurant does not own this order.');
    }
  } else if (nextStatus === ORDER_STATUS.PICKED_UP) {
    if (role !== 'rider' && role !== 'admin') {
      throw errors.forbidden('Only the assigned rider or admin can mark an order PICKED_UP.');
    }
    if (role === 'rider' && !isAssignedRider) {
      throw errors.forbidden('Only the assigned rider can pick up this order.');
    }
  } else if (nextStatus === ORDER_STATUS.DELIVERED) {
    if (role !== 'rider' && role !== 'admin') {
      throw errors.forbidden('Only the assigned rider or admin can mark an order DELIVERED.');
    }
    if (role === 'rider' && !isAssignedRider) {
      throw errors.forbidden('Only the assigned rider can deliver this order.');
    }
  } else if (nextStatus === ORDER_STATUS.CANCELLED) {
    if (role === 'rider') {
      throw errors.forbidden('Riders cannot cancel orders.');
    }
    if ((role === 'customer' || role === 'restaurant') && !isOwner) {
      throw errors.forbidden('You do not have permission to cancel this order.');
    }
  }

  return { idempotent: false };
}

module.exports = {
  ORDER_STATUS,
  ALLOWED_TRANSITIONS,
  TERMINAL_STATES,
  validateOrderTransition,
};
