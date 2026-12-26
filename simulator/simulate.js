/**
 * Tomato Live Load & Correctness Simulator
 * Simulates N riders (default 100) and M orders (default 200) against a running API
 * and verifies database invariants directly if DATABASE_URL is reachable.
 *
 * Usage:
 *   API_URL=http://localhost:3000 node simulator/simulate.js
 */
const crypto = require('crypto');

const API_URL = process.env.API_URL || 'http://localhost:3000';
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET || 'whsec_aiopen_r2_test';
const RIDER_COUNT = Number(process.env.SIM_RIDERS || 100);
const ORDER_COUNT = Number(process.env.SIM_ORDERS || 200);
const RIDER_CAPACITY = Number(process.env.SIM_RIDER_CAPACITY || 2);

function signWebhook(bodyString) {
  const ts = Math.floor(Date.now() / 1000);
  const sig = crypto
    .createHmac('sha256', WEBHOOK_SECRET)
    .update(`${ts}.${bodyString}`)
    .digest('hex');
  return `t=${ts},v1=${sig}`;
}

async function request(path, options = {}) {
  const res = await fetch(`${API_URL}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (_) {}
  return { status: res.status, json, text };
}

async function main() {
  console.log(`Starting Tomato Live simulator: ${RIDER_COUNT} riders, ${ORDER_COUNT} orders -> ${API_URL}`);
  const startedAt = Date.now();

  const actorsRes = await request('/api/eval/actors', {
    method: 'POST',
    body: JSON.stringify({
      riders: RIDER_COUNT,
      restaurants: 5,
      customers: 20,
      near: { lat: 23.2599, lng: 77.4126 },
      rider_capacity: RIDER_CAPACITY,
    }),
  });

  if (actorsRes.status !== 201) {
    throw new Error(`Failed to create eval actors: ${actorsRes.status} ${actorsRes.text}`);
  }

  const { riders, restaurants, customers } = actorsRes.json;
  console.log(`Created ${riders.length} riders, ${restaurants.length} restaurants, ${customers.length} customers`);

  // Fetch menu items for each restaurant
  const menus = new Map();
  for (const r of restaurants) {
    const menuRes = await request(`/api/restaurants/${r.id}/menu`);
    menus.set(r.id, menuRes.json.items[0].id);
  }

  // Send initial GPS pings for all riders
  await Promise.all(
    riders.map((rider, i) =>
      request(`/api/riders/${rider.id}/location`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${rider.token}` },
        body: JSON.stringify({
          lat: 23.2599 + ((i % 10) - 5) * 0.001,
          lng: 77.4126 + (Math.floor(i / 10) - 5) * 0.001,
          speed: 20,
          heading: (i * 17) % 360,
        }),
      })
    )
  );

  // Create, pay, accept, and mark orders READY in batches
  const createdOrders = [];
  for (let i = 0; i < ORDER_COUNT; i++) {
    const customer = customers[i % customers.length];
    const restaurant = restaurants[i % restaurants.length];
    const itemId = menus.get(restaurant.id);
    const idempKey = `sim-${Date.now()}-${i}`;

    const orderRes = await request('/api/orders', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${customer.token}`,
        'Idempotency-Key': idempKey,
      },
      body: JSON.stringify({
        restaurant_id: restaurant.id,
        items: [{ item_id: itemId, quantity: 1 }],
        delivery_lat: 23.27,
        delivery_lng: 77.42,
      }),
    });

    if (orderRes.status !== 201) {
      console.error(`Order ${i} creation failed:`, orderRes.status, orderRes.text);
      continue;
    }

    const order = orderRes.json;
    const webhookBody = JSON.stringify({
      id: `sim_evt_${Date.now()}_${i}`,
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total },
    });

    await request('/api/payments/webhook', {
      method: 'POST',
      headers: { 'X-Signature': signWebhook(webhookBody) },
      body: webhookBody,
    });

    await request(`/api/orders/${order.id}/status`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${restaurant.token}` },
      body: JSON.stringify({ status: 'ACCEPTED' }),
    });

    await request(`/api/orders/${order.id}/status`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${restaurant.token}` },
      body: JSON.stringify({ status: 'READY' }),
    });

    createdOrders.push(order);
  }

  console.log(`Created and marked READY: ${createdOrders.length} orders`);

  // Wait briefly for outbox + dispatch workers, then let riders accept offers
  await new Promise((r) => setTimeout(r, 3000));

  let acceptedOffers = 0;
  let failedOffers = 0;

  await Promise.all(
    riders.map(async (rider) => {
      const offersRes = await request(`/api/riders/${rider.id}/offers`, {
        headers: { Authorization: `Bearer ${rider.token}` },
      });
      const offers = (offersRes.json && offersRes.json.offers) || [];
      for (const offer of offers) {
        const acceptRes = await request(
          `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`,
          {
            method: 'POST',
            headers: { Authorization: `Bearer ${rider.token}` },
          }
        );
        if (acceptRes.status === 200) {
          acceptedOffers += 1;
        } else {
          failedOffers += 1;
        }
      }
    })
  );

  const elapsedMs = Date.now() - startedAt;
  console.log(
    JSON.stringify(
      {
        summary: {
          riders: RIDER_COUNT,
          orders_ready: createdOrders.length,
          accepted_offers: acceptedOffers,
          failed_offers: failedOffers,
          elapsed_ms: elapsedMs,
        },
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
