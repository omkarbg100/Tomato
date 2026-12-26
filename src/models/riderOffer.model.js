const mongoose = require('mongoose');
const { uuid, baseOptions } = require('./options');

const riderOfferSchema = new mongoose.Schema(
  {
    _id: { type: String, default: uuid },
    orderId: { type: String, required: true },
    riderId: { type: String, required: true },
    status: {
      type: String,
      enum: ['PENDING', 'ACCEPTED', 'EXPIRED', 'INVALIDATED', 'REJECTED'],
      default: 'PENDING',
    },
    expiresAt: { type: Date, required: true },
    respondedAt: { type: Date, default: null },
  },
  { ...baseOptions, collection: 'rider_offers' }
);

riderOfferSchema.index({ riderId: 1, status: 1, expiresAt: 1 });
riderOfferSchema.index({ orderId: 1, status: 1 });
// Concurrency safety: at most ONE PENDING offer per order
riderOfferSchema.index(
  { orderId: 1 },
  {
    unique: true,
    partialFilterExpression: { status: 'PENDING' },
    name: 'one_pending_offer_per_order',
  }
);

module.exports = mongoose.model('RiderOffer', riderOfferSchema);
