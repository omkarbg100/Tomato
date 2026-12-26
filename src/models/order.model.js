const mongoose = require('mongoose');
const { uuid, baseOptions } = require('./options');

const orderItemSubSchema = new mongoose.Schema(
  {
    itemId: { type: String, required: true },
    name: { type: String, required: true },
    quantity: { type: Number, required: true, min: 1 },
    unitPrice: { type: Number, required: true, min: 0 },
  },
  { _id: false }
);

const orderSchema = new mongoose.Schema(
  {
    _id: { type: String, default: uuid },
    customerId: { type: String, required: true },
    restaurantId: { type: String, required: true },
    status: {
      type: String,
      enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
      default: 'PLACED',
    },
    total: { type: Number, required: true, min: 0 },
    paymentStatus: {
      type: String,
      enum: ['PENDING', 'SUCCEEDED', 'FAILED', 'REFUNDED'],
      default: 'PENDING',
    },
    items: { type: [orderItemSubSchema], default: [] },
    deliveryLat: { type: Number, default: null },
    deliveryLng: { type: Number, default: null },
    notes: { type: String, default: null },
    acceptedAt: { type: Date, default: null },
    readyAt: { type: Date, default: null },
    pickedUpAt: { type: Date, default: null },
    deliveredAt: { type: Date, default: null },
    cancelledAt: { type: Date, default: null },
    dispatchAttempts: { type: Number, default: 0 },
    lastDispatchError: { type: String, default: null },
    assignedRiderId: { type: String, default: null },
  },
  { ...baseOptions, collection: 'orders' }
);

orderSchema.index({ customerId: 1, createdAt: -1 });
orderSchema.index({ restaurantId: 1, status: 1 });
orderSchema.index({ status: 1, assignedRiderId: 1 });

module.exports = mongoose.model('Order', orderSchema);
