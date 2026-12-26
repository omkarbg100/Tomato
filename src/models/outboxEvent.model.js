const mongoose = require('mongoose');
const { uuid, baseOptions } = require('./options');

const outboxEventSchema = new mongoose.Schema(
  {
    _id: { type: String, default: uuid },
    eventType: { type: String, required: true },
    payload: { type: mongoose.Schema.Types.Mixed, required: true },
    attempts: { type: Number, default: 0 },
    lastError: { type: String, default: null },
    publishedAt: { type: Date, default: null },
  },
  { ...baseOptions, collection: 'outbox_events' }
);

outboxEventSchema.index({ publishedAt: 1, createdAt: 1 });

module.exports = mongoose.model('OutboxEvent', outboxEventSchema);
