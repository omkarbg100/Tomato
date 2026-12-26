const crypto = require('crypto');
const mongoose = require('mongoose');

const uuid = () => crypto.randomUUID();

const baseOptions = {
  timestamps: true,
  versionKey: false,
  toJSON: {
    virtuals: true,
    transform: (_doc, ret) => {
      ret.id = ret._id;
      return ret;
    },
  },
};

const userSchema = new mongoose.Schema(
  {
    _id: { type: String, default: uuid },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    passwordHash: { type: String, required: true },
    role: { type: String, enum: ['customer', 'restaurant', 'rider', 'admin'], required: true },
    name: { type: String, default: null },
  },
  { ...baseOptions, collection: 'users' }
);

const customerSchema = new mongoose.Schema(
  {
    _id: { type: String, default: uuid },
    userId: { type: String, required: true, unique: true },
    lat: { type: Number, default: null },
    lng: { type: Number, default: null },
  },
  { ...baseOptions, collection: 'customers' }
);

const restaurantSchema = new mongoose.Schema(
  {
    _id: { type: String, default: uuid },
    userId: { type: String, required: true, unique: true },
    name: { type: String, required: true },
    lat: { type: Number, required: true },
    lng: { type: Number, required: true },
  },
  { ...baseOptions, collection: 'restaurants' }
);

const menuItemSchema = new mongoose.Schema(
  {
    _id: { type: String, default: uuid },
    restaurantId: { type: String, required: true, index: true },
    name: { type: String, required: true },
    price: { type: Number, required: true, min: 0 },
    available: { type: Boolean, default: true },
  },
  { ...baseOptions, collection: 'menu_items' }
);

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

const User = mongoose.model('User', userSchema);
const Customer = mongoose.model('Customer', customerSchema);
const Restaurant = mongoose.model('Restaurant', restaurantSchema);
const MenuItem = mongoose.model('MenuItem', menuItemSchema);
const Rider = mongoose.model('Rider', riderSchema);
const Order = mongoose.model('Order', orderSchema);
const Payment = mongoose.model('Payment', paymentSchema);
const WebhookEvent = mongoose.model('WebhookEvent', webhookEventSchema);
const RiderOffer = mongoose.model('RiderOffer', riderOfferSchema);
const RiderReservation = mongoose.model('RiderReservation', riderReservationSchema);
const Assignment = mongoose.model('Assignment', assignmentSchema);
const IdempotencyKey = mongoose.model('IdempotencyKey', idempotencyKeySchema);
const OutboxEvent = mongoose.model('OutboxEvent', outboxEventSchema);

module.exports = {
  User,
  Customer,
  Restaurant,
  MenuItem,
  Rider,
  Order,
  Payment,
  WebhookEvent,
  RiderOffer,
  RiderReservation,
  Assignment,
  IdempotencyKey,
  OutboxEvent,
};
