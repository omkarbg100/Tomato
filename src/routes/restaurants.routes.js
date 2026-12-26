const express = require('express');
const { Restaurant, MenuItem } = require('../models');
const { errors } = require('../utils/errors');

const router = express.Router();

router.get('/', async (_req, res, next) => {
  try {
    const restaurants = await Restaurant.find().lean();
    const items = await MenuItem.find({ available: true }).lean();
    const byRest = new Map();
    for (const item of items) {
      if (!byRest.has(item.restaurantId)) byRest.set(item.restaurantId, []);
      byRest.get(item.restaurantId).push({
        id: item._id,
        name: item.name,
        price: item.price,
      });
    }
    return res.status(200).json({
      restaurants: restaurants.map((r) => ({
        id: r._id,
        name: r.name,
        lat: r.lat,
        lng: r.lng,
        menuItems: byRest.get(r._id) || [],
      })),
    });
  } catch (err) {
    return next(err);
  }
});

router.get('/:id/menu', async (req, res, next) => {
  try {
    const restaurant = await Restaurant.findById(req.params.id).lean();
    if (!restaurant) {
      return next(errors.notFound('Restaurant not found.', 'RESTAURANT_NOT_FOUND'));
    }
    const items = await MenuItem.find({
      restaurantId: restaurant._id,
      available: true,
    }).lean();
    return res.status(200).json({
      restaurant_id: restaurant._id,
      items: items.map((i) => ({ id: i._id, name: i.name, price: i.price })),
    });
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
