const User = require('./user.model');
const Customer = require('./customer.model');
const Restaurant = require('./restaurant.model');
const MenuItem = require('./menuItem.model');
const Rider = require('./rider.model');
const Order = require('./order.model');
const Payment = require('./payment.model');
const WebhookEvent = require('./webhookEvent.model');
const RiderOffer = require('./riderOffer.model');
const RiderReservation = require('./riderReservation.model');
const Assignment = require('./assignment.model');
const IdempotencyKey = require('./idempotencyKey.model');
const OutboxEvent = require('./outboxEvent.model');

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
