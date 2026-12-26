const mongoose = require('mongoose');
const { uuid, baseOptions } = require('./options');

const riderSchema = new mongoose.Schema(
  {
    _id: { type: String, default: uuid },
    userId: { type: String, required: true, unique: true },
    capacity: { type: Number, default: 2, min: 1 },
    reservedLoad: { type: Number, default: 0, min: 0 },
    active: { type: Boolean, default: true },
    lastSeenAt: { type: Date, default: null },
  },
  { ...baseOptions, collection: 'riders' }
);

module.exports = mongoose.model('Rider', riderSchema);
