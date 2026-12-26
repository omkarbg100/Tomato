const mongoose = require('mongoose');
const { uuid, baseOptions } = require('./options');

const idempotencyKeySchema = new mongoose.Schema(
  {
    _id: { type: String, default: uuid },
    customerId: { type: String, required: true },
    key: { type: String, required: true },
    payloadHash: { type: String, required: true },
    orderId: { type: String, required: true },
    responseBody: { type: mongoose.Schema.Types.Mixed, required: true },
    statusCode: { type: Number, default: 201 },
  },
  { ...baseOptions, collection: 'idempotency_keys' }
);

idempotencyKeySchema.index({ customerId: 1, key: 1 }, { unique: true });

module.exports = mongoose.model('IdempotencyKey', idempotencyKeySchema);
