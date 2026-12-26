const request = require('supertest');
const crypto = require('crypto');
const app = require('../../src/app');
const env = require('../../src/config/env');
const { prisma, disconnectDatabase } = require('../../src/config/database');
const {
  getRedis,
  RIDER_LAST_SEEN_KEY,
  REDIS_GEO_KEY,
  closeRedis,
} = require('../../src/config/redis');
const {
  dispatchOrder,
  expireOfferAndRedispatch,
} = require('../../src/modules/dispatch/dispatch.service');
const { publishOutboxBatch } = require('../../src/workers/outbox.worker');
const { closeQueues } = require('../../src/queues/dispatch.queue');

function signWebhook(bodyString, timestamp = Math.floor(Date.now() / 1000)) {
  const sig = crypto
    .createHmac('sha256', env.PAYMENT_WEBHOOK_SECRET)
    .update(`${timestamp}.${bodyString}`)
    .digest('hex');
  return `t=${timestamp},v1=${sig}`;
}

async function createTestActors({ riders = 2, restaurants = 1, customers = 2, capacity = 1 } = {}) {
  const res = await request(app)
    .post('/api/eval/actors')
    .send({
      riders,
      restaurants,
      customers,
      near: { lat: 23.2599, lng: 77.4126 },
      rider_capacity: capacity,
    });
  expect(res.status).toBe(201);
  return res.body;
}

async function getFirstMenuItem(restaurantId) {
  const res = await request(app).get(`/api/restaurants/${restaurantId}/menu`);
  expect(res.status).toBe(200);
  return res.body.items[0];
}

async function createPaidReadyOrder({ customer, restaurant, itemId, idempotencyKey }) {
  const orderRes = await request(app)
    .post('/api/orders')
    .set('Authorization', `Bearer ${customer.token}`)
    .set('Idempotency-Key', idempotencyKey)
    .send({
      restaurant_id: restaurant.id,
      items: [{ item_id: itemId, quantity: 1 }],
      delivery_lat: 23.27,
      delivery_lng: 77.42,
    });
  expect(orderRes.status).toBe(201);
  const order = orderRes.body;

  const webhookBody = JSON.stringify({
    id: `evt_${crypto.randomBytes(6).toString('hex')}`,
    type: 'payment.succeeded',
    data: { order_id: order.id, amount: order.total },
  });
  const payRes = await request(app)
    .post('/api/payments/webhook')
    .set('Content-Type', 'application/json')
    .set('X-Signature', signWebhook(webhookBody))
    .send(webhookBody);
  expect(payRes.status).toBe(200);

  const acceptRes = await request(app)
    .post(`/api/orders/${order.id}/status`)
    .set('Authorization', `Bearer ${restaurant.token}`)
    .send({ status: 'ACCEPTED' });
  expect(acceptRes.status).toBe(200);

  const readyRes = await request(app)
    .post(`/api/orders/${order.id}/status`)
    .set('Authorization', `Bearer ${restaurant.token}`)
    .send({ status: 'READY' });
  expect(readyRes.status).toBe(200);

  return readyRes.body;
}

afterAll(async () => {
  await closeQueues();
  await closeRedis();
  await disconnectDatabase();
});

describe('API, Idempotency, Webhook & Dispatch Integration', () => {
  test('idempotent order creation replays same order and rejects changed payload with 409', async () => {
    const actors = await createTestActors({ riders: 1, restaurants: 1, customers: 1 });
    const item = await getFirstMenuItem(actors.restaurants[0].id);
    const key = `idem-${Date.now()}`;

    const r1 = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${actors.customers[0].token}`)
      .set('Idempotency-Key', key)
      .send({
        restaurant_id: actors.restaurants[0].id,
        items: [{ item_id: item.id, quantity: 1 }],
      });
    expect(r1.status).toBe(201);
    expect(r1.body.id).toBeDefined();
    expect(r1.body.status).toBe('PLACED');
    expect(r1.body.total).toBe(item.price);

    const r2 = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${actors.customers[0].token}`)
      .set('Idempotency-Key', key)
      .send({
        restaurant_id: actors.restaurants[0].id,
        items: [{ item_id: item.id, quantity: 1 }],
      });
    expect(r2.status).toBe(201);
    expect(r2.body.id).toBe(r1.body.id);

    const r3 = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${actors.customers[0].token}`)
      .set('Idempotency-Key', key)
      .send({
        restaurant_id: actors.restaurants[0].id,
        items: [{ item_id: item.id, quantity: 2 }],
      });
    expect(r3.status).toBe(409);
  });

  test('payment webhook rejects forged signature, stale timestamp, and deduplicates events', async () => {
    const actors = await createTestActors({ riders: 1, restaurants: 1, customers: 1 });
    const item = await getFirstMenuItem(actors.restaurants[0].id);
    const orderRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${actors.customers[0].token}`)
      .set('Idempotency-Key', `wh-${Date.now()}`)
      .send({
        restaurant_id: actors.restaurants[0].id,
        items: [{ item_id: item.id, quantity: 1 }],
      });
    const order = orderRes.body;

    const eventId = `evt_dedup_${Date.now()}`;
    const body = JSON.stringify({
      id: eventId,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total },
    });

    // Forged signature
    const forged = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', `t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}`)
      .send(body);
    expect(forged.status).toBe(401);

    // Stale timestamp
    const stale = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhook(body, Math.floor(Date.now() / 1000) - 999))
      .send(body);
    expect(stale.status).toBe(401);

    // Valid event
    const ok1 = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhook(body))
      .send(body);
    expect(ok1.status).toBe(200);
    expect(ok1.body.duplicate).toBe(false);

    // Duplicate event
    const ok2 = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhook(body))
      .send(body);
    expect(ok2.status).toBe(200);
    expect(ok2.body.duplicate).toBe(true);
  });

  test('concurrent dispatch, capacity=1 safety, double-accept race, and timeout-after-accept', async () => {
    const actors = await createTestActors({
      riders: 1,
      restaurants: 1,
      customers: 2,
      capacity: 1,
    });
    const rider = actors.riders[0];
    const restaurant = actors.restaurants[0];
    const item = await getFirstMenuItem(restaurant.id);

    // Isolate this rider's GEO vicinity slightly far from any previous test riders
    const redis = getRedis();
    const isolatedLat = 24.1;
    const isolatedLng = 78.1;
    await prisma.restaurant.update({
      where: { id: restaurant.id },
      data: { lat: isolatedLat, lng: isolatedLng },
    });
    await redis.geoadd(REDIS_GEO_KEY, isolatedLng, isolatedLat, rider.id);
    await redis.hset(RIDER_LAST_SEEN_KEY, rider.id, String(Date.now()));

    const orderA = await createPaidReadyOrder({
      customer: actors.customers[0],
      restaurant,
      itemId: item.id,
      idempotencyKey: `race-a-${Date.now()}`,
    });
    const orderB = await createPaidReadyOrder({
      customer: actors.customers[1],
      restaurant,
      itemId: item.id,
      idempotencyKey: `race-b-${Date.now()}`,
    });

    // Trigger concurrent dispatch for BOTH orders targeting the single capacity=1 rider
    await Promise.all([
      dispatchOrder(orderA.id),
      dispatchOrder(orderA.id),
      dispatchOrder(orderB.id),
    ]);

    const offersRes = await request(app)
      .get(`/api/riders/${rider.id}/offers`)
      .set('Authorization', `Bearer ${rider.token}`);
    expect(offersRes.status).toBe(200);
    expect(offersRes.body.offers).toHaveLength(1);
    const offer = offersRes.body.offers[0];
    expect(Object.keys(offer).sort()).toEqual(['offer_id', 'order_id']);

    // Two simultaneous accepts on the same offer: exactly one succeeds
    const [acc1, acc2] = await Promise.all([
      request(app)
        .post(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`)
        .set('Authorization', `Bearer ${rider.token}`),
      request(app)
        .post(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`)
        .set('Authorization', `Bearer ${rider.token}`),
    ]);
    const statuses = [acc1.status, acc2.status].sort();
    expect(statuses).toEqual([200, 409]);

    // Timeout job running after acceptance must NOT undo assignment
    const timeoutRes = await expireOfferAndRedispatch(offer.offer_id);
    expect(timeoutRes.status).toMatch(/ALREADY_ACCEPTED|NOOP/);

    const activeAssignments = await prisma.assignment.findMany({
      where: { orderId: offer.order_id, status: 'ACTIVE' },
    });
    expect(activeAssignments).toHaveLength(1);

    // Grounded AI support reports real order status
    const supportOwner =
      offer.order_id === orderA.id ? actors.customers[0] : actors.customers[1];
    const supportRes = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${supportOwner.token}`)
      .send({ question: 'Where is my order?', order_id: offer.order_id });
    expect(supportRes.status).toBe(200);
    expect(supportRes.body.order_id).toBe(offer.order_id);
    expect(supportRes.body.status).toBe('READY');
    expect(supportRes.body.grounded).toBe(true);
  });

  test('expired offer acceptance returns 410 Gone', async () => {
    const actors = await createTestActors({
      riders: 1,
      restaurants: 1,
      customers: 1,
      capacity: 1,
    });
    const rider = actors.riders[0];
    const restaurant = actors.restaurants[0];
    const item = await getFirstMenuItem(restaurant.id);

    const redis = getRedis();
    await prisma.restaurant.update({
      where: { id: restaurant.id },
      data: { lat: 24.5, lng: 78.5 },
    });
    await redis.geoadd(REDIS_GEO_KEY, 78.5, 24.5, rider.id);
    await redis.hset(RIDER_LAST_SEEN_KEY, rider.id, String(Date.now()));

    const order = await createPaidReadyOrder({
      customer: actors.customers[0],
      restaurant,
      itemId: item.id,
      idempotencyKey: `exp-${Date.now()}`,
    });

    await dispatchOrder(order.id);
    const offer = await prisma.riderOffer.findFirst({ where: { orderId: order.id } });
    expect(offer).toBeTruthy();

    // Force DB expiry in the past
    await prisma.$executeRaw`
      UPDATE rider_offers SET expires_at = NOW() - INTERVAL '10 seconds' WHERE id = ${offer.id}
    `;

    const acceptRes = await request(app)
      .post(`/api/riders/${rider.id}/offers/${offer.id}/accept`)
      .set('Authorization', `Bearer ${rider.token}`);
    expect(acceptRes.status).toBe(410);
  });
});
