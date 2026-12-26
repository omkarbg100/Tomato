const { validateOrderTransition } = require('../../src/modules/orders/order-state-machine');

describe('Order state machine', () => {
  test('allows PLACED -> ACCEPTED when restaurant owns order and payment succeeded', () => {
    const res = validateOrderTransition({
      currentStatus: 'PLACED',
      nextStatus: 'ACCEPTED',
      role: 'restaurant',
      paymentStatus: 'SUCCEEDED',
      isOwner: true,
      isAssignedRider: false,
    });
    expect(res.idempotent).toBe(false);
  });

  test('rejects PLACED -> ACCEPTED before payment succeeds', () => {
    expect(() =>
      validateOrderTransition({
        currentStatus: 'PLACED',
        nextStatus: 'ACCEPTED',
        role: 'restaurant',
        paymentStatus: 'PENDING',
        isOwner: true,
        isAssignedRider: false,
      })
    ).toThrow(/payment/i);
  });

  test('rejects illegal jump PLACED -> DELIVERED', () => {
    expect(() =>
      validateOrderTransition({
        currentStatus: 'PLACED',
        nextStatus: 'DELIVERED',
        role: 'admin',
        paymentStatus: 'SUCCEEDED',
        isOwner: true,
        isAssignedRider: true,
      })
    ).toThrow(/illegal/i);
  });

  test('rejects DELIVERED -> CANCELLED', () => {
    expect(() =>
      validateOrderTransition({
        currentStatus: 'DELIVERED',
        nextStatus: 'CANCELLED',
        role: 'admin',
        paymentStatus: 'SUCCEEDED',
        isOwner: true,
        isAssignedRider: false,
      })
    ).toThrow(/terminal/i);
  });

  test('treats repeating current state as idempotent no-op', () => {
    const res = validateOrderTransition({
      currentStatus: 'READY',
      nextStatus: 'READY',
      role: 'restaurant',
      paymentStatus: 'SUCCEEDED',
      isOwner: true,
      isAssignedRider: false,
    });
    expect(res.idempotent).toBe(true);
  });

  test('rejects pickup by unassigned rider', () => {
    expect(() =>
      validateOrderTransition({
        currentStatus: 'READY',
        nextStatus: 'PICKED_UP',
        role: 'rider',
        paymentStatus: 'SUCCEEDED',
        isOwner: false,
        isAssignedRider: false,
      })
    ).toThrow(/assigned rider/i);
  });
});
