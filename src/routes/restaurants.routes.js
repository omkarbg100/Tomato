const express = require('express');
const { prisma } = require('../config/database');
const { errors } = require('../utils/errors');

const router = express.Router();

router.get('/', async (_req, res, next) => {
  try {
    const restaurants = await prisma.restaurant.findMany({
      include: {
        menuItems: {
          where: { available: true },
          select: { id: true, name: true, price: true },
        },
      },
    });
    return res.status(200).json({ restaurants });
  } catch (err) {
    return next(err);
  }
});

router.get('/:id/menu', async (req, res, next) => {
  try {
    const restaurant = await prisma.restaurant.findUnique({
      where: { id: req.params.id },
      include: {
        menuItems: {
          where: { available: true },
          select: { id: true, name: true, price: true },
        },
      },
    });
    if (!restaurant) {
      return next(errors.notFound('Restaurant not found.', 'RESTAURANT_NOT_FOUND'));
    }
    return res.status(200).json({
      restaurant_id: restaurant.id,
      items: restaurant.menuItems,
    });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
