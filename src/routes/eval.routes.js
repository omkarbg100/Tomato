const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { z } = require('zod');
const env = require('../config/env');
const { prisma } = require('../config/database');
const {
  getRedis,
  REDIS_GEO_KEY,
  RIDER_LAST_SEEN_KEY,
} = require('../config/redis');
const { signToken } = require('../utils/jwt');
const validate = require('../middleware/validation.middleware');
const { errors } = require('../utils/errors');

const router = express.Router();

const actorsSchema = z.object({
  riders: z.number().int().min(0).max(500).default(0),
  restaurants: z.number().int().min(0).max(100).default(0),
  customers: z.number().int().min(0).max(500).default(0),
  near: z
    .object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
    })
    .default({ lat: 23.2599, lng: 77.4126 }),
  rider_capacity: z.number().int().min(1).max(20).default(2),
});

router.post('/actors', validate(actorsSchema), async (req, res, next) => {
  if (!env.ENABLE_EVAL_ENDPOINTS) {
    return next(
      errors.forbidden(
        'Evaluation endpoints are disabled. Set ENABLE_EVAL_ENDPOINTS=true to enable.',
        'EVAL_DISABLED'
      )
    );
  }

  try {
    const {
      riders: riderCount,
      restaurants: restaurantCount,
      customers: customerCount,
      near,
      rider_capacity: riderCapacity,
    } = req.body;

    const batchId = crypto.randomBytes(4).toString('hex');
    const passwordHash = await bcrypt.hash('eval_pass_123', 4);
    const redis = getRedis();
    const nowMs = Date.now();

    const riders = [];
    const restaurants = [];
    const customers = [];

    for (let i = 1; i <= riderCount; i++) {
      const jitterLat = ((i % 10) - 5) * 0.0005;
      const jitterLng = (Math.floor(i / 10) % 10) * 0.0005;
      const lat = near.lat + jitterLat;
      const lng = near.lng + jitterLng;

      const created = await prisma.$transaction(async (tx) => {
        const user = await tx.user.create({
          data: {
            email: `eval_rider_${batchId}_${i}@tomato.local`,
            passwordHash,
            role: 'rider',
            name: `Eval Rider ${i}`,
          },
        });
        const rider = await tx.rider.create({
          data: {
            userId: user.id,
            capacity: riderCapacity,
            active: true,
            lastSeenAt: new Date(nowMs),
          },
        });
        return { user, rider };
      });

      await redis
        .pipeline()
        .geoadd(REDIS_GEO_KEY, lng, lat, created.rider.id)
        .hset(RIDER_LAST_SEEN_KEY, created.rider.id, String(nowMs))
        .exec();

      const token = signToken({
        sub: created.user.id,
        userId: created.user.id,
        actorId: created.rider.id,
        role: 'rider',
        email: created.user.email,
      });

      riders.push({
        id: created.rider.id,
        token,
        capacity: created.rider.capacity,
      });
    }

    for (let i = 1; i <= restaurantCount; i++) {
      const created = await prisma.$transaction(async (tx) => {
        const user = await tx.user.create({
          data: {
            email: `eval_restaurant_${batchId}_${i}@tomato.local`,
            passwordHash,
            role: 'restaurant',
            name: `Eval Restaurant ${i}`,
          },
        });
        const restaurant = await tx.restaurant.create({
          data: {
            userId: user.id,
            name: `Eval Restaurant ${i}`,
            lat: near.lat,
            lng: near.lng,
          },
        });
        await tx.menuItem.create({
          data: {
            restaurantId: restaurant.id,
            name: 'Standard Meal',
            price: 499,
            available: true,
          },
        });
        return { user, restaurant };
      });

      const token = signToken({
        sub: created.user.id,
        userId: created.user.id,
        actorId: created.restaurant.id,
        role: 'restaurant',
        email: created.user.email,
      });

      restaurants.push({
        id: created.restaurant.id,
        token,
      });
    }

    for (let i = 1; i <= customerCount; i++) {
      const created = await prisma.$transaction(async (tx) => {
        const user = await tx.user.create({
          data: {
            email: `eval_customer_${batchId}_${i}@tomato.local`,
            passwordHash,
            role: 'customer',
            name: `Eval Customer ${i}`,
          },
        });
        const customer = await tx.customer.create({
          data: {
            userId: user.id,
            lat: near.lat + 0.01,
            lng: near.lng + 0.01,
          },
        });
        return { user, customer };
      });

      const token = signToken({
        sub: created.user.id,
        userId: created.user.id,
        actorId: created.customer.id,
        role: 'customer',
        email: created.user.email,
      });

      customers.push({
        id: created.customer.id,
        token,
      });
    }

    return res.status(201).json({
      riders,
      restaurants,
      customers,
    });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
