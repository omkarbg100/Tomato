const mongoose = require('mongoose');
const { uuid, baseOptions } = require('./options');

const restaurantSchema = new mongoose.Schema(
  {
    _id: { type: String, default: uuid },
    userId: { type: String, required: true, unique: true },
    name: { type: String, required: true },
    lat: { type: Number, required: true },
    lng: { type: Number, required: true },
  },
  { ...baseOptions, collection: 'restaurants' }
);

module.exports = mongoose.model('Restaurant', restaurantSchema);
