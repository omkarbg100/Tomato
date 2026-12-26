const mongoose = require('mongoose');
const { uuid, baseOptions } = require('./options');

const customerSchema = new mongoose.Schema(
  {
    _id: { type: String, default: uuid },
    userId: { type: String, required: true, unique: true },
    lat: { type: Number, default: null },
    lng: { type: Number, default: null },
  },
  { ...baseOptions, collection: 'customers' }
);

module.exports = mongoose.model('Customer', customerSchema);
