const express = require('express');
const { z } = require('zod');
const authMiddleware = require('../middleware/auth.middleware');
const requireRoles = require('../middleware/role.middleware');
const validate = require('../middleware/validation.middleware');
const ordersService = require('../modules/orders/orders.service');
const trackingService = require('../modules/tracking/tracking.service');

const router = express.Router();

const createOrderSchema = z.object({
  restaurant_id: z.string().min(1),
  items: z
    .array(
      z.object({
        item_id: z.string().min(1),
        quantity: z.number().int().min(1).max(50),
      })
    )
    .min(1),
  delivery_lat: z.number().min(-90).max(90).optional(),
  delivery_lng: z.number().min(-180).max(180).optional(),
  notes: z.string().max(500).optional(),
});

const statusUpdateSchema = z.object({
  status: z.enum([
    'PLACED',
    'ACCEPTED',
    'READY',
    'PICKED_UP',
    'DELIVERED',
    'CANCELLED',
  ]),
});

router.post(
  '/',
  authMiddleware,
  requireRoles('customer'),
  validate(createOrderSchema),
  async (req, res, next) => {
    try {
      const idempotencyKey = req.headers['idempotency-key'];
      const result = await ordersService.createOrder({
        user: req.user,
        idempotencyKey,
        body: req.body,
      });
      if (result.replayed) {
        res.setHeader('X-Idempotent-Replay', 'true');
      }
      return res.status(result.statusCode).json(result.body);
    } catch (err) {
      return next(err);
    }
  }
);

router.get('/:id/track', authMiddleware, trackingService.streamOrderTracking);

router.get('/:id', authMiddleware, async (req, res, next) => {
  try {
    const order = await ordersService.getOrderById({
      orderId: req.params.id,
      user: req.user,
    });
    return res.status(200).json(order);
  } catch (err) {
    return next(err);
  }
});

router.post(
  '/:id/status',
  authMiddleware,
  validate(statusUpdateSchema),
  async (req, res, next) => {
    try {
      const order = await ordersService.transitionOrderStatus({
        orderId: req.params.id,
        nextStatus: req.body.status,
        user: req.user,
      });
      return res.status(200).json(order);
    } catch (err) {
      return next(err);
    }
  }
);

module.exports = router;
