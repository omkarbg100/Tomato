const mongoose = require('mongoose');
const { uuid, baseOptions } = require('./options');

const paymentSchema = new mongoose.Schema(
  {
    _id: { type: String, default: uuid },
    orderId: { type: String, required: true, index: true },
    amount: { type: Number, required: true, min: 0 },
    status: {
      type: String,
      enum: ['PENDING', 'SUCCEEDED', 'FAILED', 'REFUNDED'],
      default: 'PENDING',
    },
    providerReference: { type: String, default: null },
  },
  { ...baseOptions, collection: 'payments' }
);

module.exports = mongoose.model('Payment', paymentSchema);
