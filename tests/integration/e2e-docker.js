/**
 * End-to-end verification script against the running Docker stack:
 *   API: http://localhost:3000
 *   MongoDB: mongodb://127.0.0.1:27017/tomato_live
 *   Redis: redis://127.0.0.1:6379
 */
const assert = require('assert');
const crypto = require('crypto');
const mongoose = require('mongoose');
const { Rider, RiderOffer, Assignment } = require('../../src/models');
const { getRedis, REDIS_GEO_KEY, RIDER_LAST_SEEN_KEY, closeRedis } = require('../../src/config/redis');

const API_URL = process.env.API_URL || 'http://localhost:3000';
const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27017/tomato_live';
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';

function signWebhook(bodyString, ts = Math.floor(Date.now() / 1000)) {
  const sig = crypto
    .createHmac('sha256', WEBHOOK_SECRET)
    .update(`${ts}.${bodyString}`)
    .digest('hex');
  return `t=${ts},v1=${sig}`;
}

async function req(path, opts = {}) {
  const res = await fetch(`${API_URL}${path}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (_) {}
  return { status: res.status, json, text };
}

async function run() {
  await mongoose.connect(MONGODB_URI);
  const redis = getRedis();

  // 1. Health, Ready, Docs
  const health = await req('/health');
  assert.strictEqual(health.status, 200, 'health should be 200');
  const ready = await req('/ready');
  assert.strictEqual(ready.status, 200, 'ready should be 200');
  const docs = await fetch(`${API_URL}/docs`);
  assert.strictEqual(docs.status, 200, 'docs should be 200');
  console.log('PASS: /health, /ready, /docs');

  // 2. Create eval actors
  const actorsRes = await req('/api/eval/actors', {
    method: 'POST',
    body: JSON.stringify({
      riders: 1,
      restaurants: 1,
      customers: 1,
      near: { lat: 25.1234, lng: 79.1234 },
      rider_capacity: 1,
    }),
  });
  assert.strictEqual(actorsRes.status, 201);
  const rider = actorsRes.json.riders[0];
  const restaurant = actorsRes.json.restaurants[0];
  const customer = actorsRes.json.customers[0];

  const menuRes = await req(`/api/restaurants/${restaurant.id}/menu`);
  const itemId = menuRes.json.items[0].id;
  const itemPrice = menuRes.json.items[0].price;

  // 3. Idempotency replay + 409 conflict
  const key = `e2e-idem-${Date.now()}`;
  const o1 = await req('/api/orders', {
    method: 'POST',
    headers: { Authorization: `Bearer ${customer.token}`, 'Idempotency-Key': key },
    body: JSON.stringify({ restaurant_id: restaurant.id, items: [{ item_id: itemId, quantity: 1 }] }),
  });
  assert.strictEqual(o1.status, 201);
  assert.strictEqual(o1.json.total, itemPrice);

  const o2 = await req('/api/orders', {
    method: 'POST',
    headers: { Authorization: `Bearer ${customer.token}`, 'Idempotency-Key': key },
    body: JSON.stringify({ restaurant_id: restaurant.id, items: [{ item_id: itemId, quantity: 1 }] }),
  });
  assert.strictEqual(o2.status, 201);
  assert.strictEqual(o2.json.id, o1.json.id);

  const o3 = await req('/api/orders', {
    method: 'POST',
    headers: { Authorization: `Bearer ${customer.token}`, 'Idempotency-Key': key },
    body: JSON.stringify({ restaurant_id: restaurant.id, items: [{ item_id: itemId, quantity: 2 }] }),
  });
  assert.strictEqual(o3.status, 409);
  console.log('PASS: Idempotent order creation (replay + 409 conflict)');

  // 4. Webhook security: forged, stale, amount mismatch, valid, duplicate
  const eventId = `e2e_evt_${Date.now()}`;
  const body = JSON.stringify({
    id: eventId,
    type: 'payment.succeeded',
    data: { order_id: o1.json.id, amount: o1.json.total },
  });
  const forged = await req('/api/payments/webhook', {
    method: 'POST',
    headers: { 'X-Signature': `t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}` },
    body,
  });
  assert.strictEqual(forged.status, 401);

  const stale = await req('/api/payments/webhook', {
    method: 'POST',
    headers: { 'X-Signature': signWebhook(body, Math.floor(Date.now() / 1000) - 999) },
    body,
  });
  assert.strictEqual(stale.status, 401);

  const badAmtBody = JSON.stringify({
    id: `e2e_badamt_${Date.now()}`,
    type: 'payment.succeeded',
    data: { order_id: o1.json.id, amount: o1.json.total + 1 },
  });
  const badAmt = await req('/api/payments/webhook', {
    method: 'POST',
    headers: { 'X-Signature': signWebhook(badAmtBody) },
    body: badAmtBody,
  });
  assert.strictEqual(badAmt.status, 422);

  const ok1 = await req('/api/payments/webhook', {
    method: 'POST',
    headers: { 'X-Signature': signWebhook(body) },
    body,
  });
  assert.strictEqual(ok1.status, 200);
  assert.strictEqual(ok1.json.duplicate, false);

  const ok2 = await req('/api/payments/webhook', {
    method: 'POST',
    headers: { 'X-Signature': signWebhook(body) },
    body,
  });
  assert.strictEqual(ok2.status, 200);
  assert.strictEqual(ok2.json.duplicate, true);
  console.log('PASS: Payment webhook (forged 401, stale 401, mismatch 422, dedup)');

  // 5. State machine + async dispatch via Docker worker
  await redis.geoadd(REDIS_GEO_KEY, 79.1234, 25.1234, rider.id);
  await redis.hset(RIDER_LAST_SEEN_KEY, rider.id, String(Date.now()));

  const illegal = await req(`/api/orders/${o1.json.id}/status`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${restaurant.token}` },
    body: JSON.stringify({ status: 'DELIVERED' }),
  });
  assert.strictEqual(illegal.status, 409);

  const acc = await req(`/api/orders/${o1.json.id}/status`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${restaurant.token}` },
    body: JSON.stringify({ status: 'ACCEPTED' }),
  });
  assert.strictEqual(acc.status, 200);

  const rdy = await req(`/api/orders/${o1.json.id}/status`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${restaurant.token}` },
    body: JSON.stringify({ status: 'READY' }),
  });
  assert.strictEqual(rdy.status, 200);

  // Wait up to 5s for worker to create offer
  let offer = null;
  for (let i = 0; i < 20; i++) {
    const offersRes = await req(`/api/riders/${rider.id}/offers`, {
      headers: { Authorization: `Bearer ${rider.token}` },
    });
    if (offersRes.json && offersRes.json.offers.length > 0) {
      offer = offersRes.json.offers[0];
      assert.deepStrictEqual(Object.keys(offer).sort(), ['offer_id', 'order_id']);
      break;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.ok(offer, 'Expected worker to create an offer');

  // Double-accept race: exactly one 200 and one 409
  const [a1, a2] = await Promise.all([
    req(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rider.token}` },
    }),
    req(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${rider.token}` },
    }),
  ]);
  assert.deepStrictEqual([a1.status, a2.status].sort(), [200, 409]);
  console.log('PASS: Async worker dispatch + double-accept race [200, 409]');

  // 6. Grounded AI support
  const sup = await req('/api/support/ask', {
    method: 'POST',
    headers: { Authorization: `Bearer ${customer.token}` },
    body: JSON.stringify({ question: 'Where is my order?', order_id: o1.json.id }),
  });
  assert.strictEqual(sup.status, 200);
  assert.strictEqual(sup.json.grounded, true);
  assert.strictEqual(sup.json.order_id, o1.json.id);
  console.log('PASS: Grounded AI support');

  // 7. Expired offer returns 410 Gone
  const fakeOffer = await RiderOffer.create({
    orderId: `exp_order_${Date.now()}`,
    riderId: rider.id,
    status: 'PENDING',
    expiresAt: new Date(Date.now() - 10000),
  });
  const expRes = await req(`/api/riders/${rider.id}/offers/${fakeOffer._id}/accept`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${rider.token}` },
  });
  assert.strictEqual(expRes.status, 410);
  await RiderOffer.deleteOne({ _id: fakeOffer._id });
  console.log('PASS: Expired offer acceptance returns 410 Gone');

  // 8. Global DB invariants check
  const dupAssignments = await Assignment.aggregate([
    { $match: { status: 'ACTIVE' } },
    { $group: { _id: '$orderId', cnt: { $sum: 1 } } },
    { $match: { cnt: { $gt: 1 } } },
  ]);
  assert.strictEqual(dupAssignments.length, 0, 'Zero double assignments allowed');

  const overCapRiders = await Rider.find({
    $expr: { $gt: ['$reservedLoad', '$capacity'] },
  }).lean();
  assert.strictEqual(overCapRiders.length, 0, 'Zero riders may exceed capacity');
  console.log('PASS: Global DB invariants (0 double assignments, 0 capacity violations)');

  await closeRedis();
  await mongoose.disconnect();
  console.log('\nALL DOCKER E2E CHECKS PASSED');
}

run().catch(async (err) => {
  console.error('E2E FAILED:', err);
  await closeRedis().catch(() => {});
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
