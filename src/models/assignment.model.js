const mongoose = require('mongoose');
const { uuid, baseOptions } = require('./options');

const assignmentSchema = new mongoose.Schema(
  {
    _id: { type: String, default: uuid },
    orderId: { type: String, required: true },
    riderId: { type: String, required: true },
    status: {
      type: String,
      enum: ['ACTIVE', 'COMPLETED', 'CANCELLED'],
      default: 'ACTIVE',
    },
    assignedAt: { type: Date, default: Date.now },
    completedAt: { type: Date, default: null },
  },
  { ...baseOptions, collection: 'assignments' }
);

assignmentSchema.index({ riderId: 1, status: 1 });
// Concurrency safety: at most ONE ACTIVE assignment per order
assignmentSchema.index(
  { orderId: 1 },
  {
    unique: true,
    partialFilterExpression: { status: 'ACTIVE' },
    name: 'one_active_assignment_per_order',
  }
);

module.exports = mongoose.model('Assignment', assignmentSchema);
