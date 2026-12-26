const express = require('express');
const { z } = require('zod');
const authMiddleware = require('../middleware/auth.middleware');
const validate = require('../middleware/validation.middleware');
const locationsService = require('../modules/locations/locations.service');
const dispatchService = require('../modules/dispatch/dispatch.service');

const router = express.Router();

const locationSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  heading: z.number().min(0).max(360).optional(),
  speed: z.number().min(0).max(200).optional(),
});

router.post(
  '/:id/location',
  authMiddleware,
  validate(locationSchema),
  async (req, res, next) => {
    try {
      const result = await locationsService.updateRiderLocation({
        riderId: req.params.id,
        lat: req.body.lat,
        lng: req.body.lng,
        heading: req.body.heading,
        speed: req.body.speed,
        user: req.user,
      });
      return res.status(200).json(result);
    } catch (err) {
      return next(err);
    }
  }
);

router.get('/:id/offers', authMiddleware, async (req, res, next) => {
  try {
    const result = await dispatchService.getRiderOffers({
      riderId: req.params.id,
      user: req.user,
    });
    return res.status(200).json(result);
  } catch (err) {
    return next(err);
  }
});

router.post(
  '/:id/offers/:offerId/accept',
  authMiddleware,
  async (req, res, next) => {
    try {
      const result = await dispatchService.acceptOffer({
        riderId: req.params.id,
        offerId: req.params.offerId,
        user: req.user,
      });
      return res.status(200).json(result);
    } catch (err) {
      return next(err);
    }
  }
);

module.exports = router;
