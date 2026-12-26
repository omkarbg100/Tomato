const mongoose = require('mongoose');
const { uuid, baseOptions } = require('./options');

const riderReservationSchema = new mongoose.Schema(
  {
    _id: { type: String, default: uuid },
    orderId: { type: String, required: true },
    riderId: { type: String, required: true },
    offerId: { type: String, required: true, unique: true },
    status: {
      type: String,
      enum: ['PENDING', 'ACTIVE', 'RELEASED'],
      default: 'PENDING',
    },
    releasedAt: { type: Date, default: null },
  },
  { ...baseOptions, collection: 'rider_reservations' }
);

riderReservationSchema.index({ riderId: 1, status: 1 });
riderReservationSchema.index({ orderId: 1, status: 1 });

module.exports = mongoose.model('RiderReservation', riderReservationSchema);
