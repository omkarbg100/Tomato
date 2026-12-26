const mongoose = require('mongoose');
const { uuid, baseOptions } = require('./options');

const menuItemSchema = new mongoose.Schema(
  {
    _id: { type: String, default: uuid },
    restaurantId: { type: String, required: true, index: true },
    name: { type: String, required: true },
    price: { type: Number, required: true, min: 0 },
    available: { type: Boolean, default: true },
  },
  { ...baseOptions, collection: 'menu_items' }
);

module.exports = mongoose.model('MenuItem', menuItemSchema);
