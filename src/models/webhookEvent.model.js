const mongoose = require('mongoose');
const { uuid, baseOptions } = require('./options');

const webhookEventSchema = new mongoose.Schema(
  {
    _id: { type: String, default: uuid },
    eventId: { type: String, required: true, unique: true },
    eventType: { type: String, required: true },
    orderId: { type: String, default: null },
    outcome: { type: String, required: true },
    processedAt: { type: Date, default: Date.now },
  },
  { ...baseOptions, collection: 'webhook_events' }
);

module.exports = mongoose.model('WebhookEvent', webhookEventSchema);
