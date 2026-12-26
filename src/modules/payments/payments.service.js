const crypto = require('crypto');
const env = require('../../config/env');
const { prisma } = require('../../config/database');
const { errors } = require('../../utils/errors');

function parseSignatureHeader(header) {
  if (!header || typeof header !== 'string') {
    return null;
  }

  const parts = header.split(',').map((p) => p.trim());
  let timestamp = null;
  let signature = null;

  for (const part of parts) {
    const eqIndex = part.indexOf('=');
    if (eqIndex === -1) continue;
    const key = part.slice(0, eqIndex).trim();
    const value = part.slice(eqIndex + 1).trim();
    if (key === 't') timestamp = value;
    if (key === 'v1') signature = value;
  }

  if (!timestamp || !signature || !/^\d+$/.test(timestamp) || !/^[a-fA-F0-9]+$/.test(signature)) {
    return null;
  }

  return {
    timestamp: Number.parseInt(timestamp, 10),
    signature: signature.toLowerCase(),
  };
}

function computeSignature(secret, timestamp, rawBodyBuffer) {
  const payload = Buffer.concat([
    Buffer.from(`${timestamp}.`, 'utf8'),
    Buffer.isBuffer(rawBodyBuffer) ? rawBodyBuffer : Buffer.from(String(rawBodyBuffer), 'utf8'),
  ]);
  return crypto.createHmac('sha256', secret).update(payload).digest('hex');
}

function verifyWebhookSignature({
  rawBody,
  signatureHeader,
  secret = env.PAYMENT_WEBHOOK_SECRET,
  toleranceSeconds = env.WEBHOOK_TOLERANCE_SECONDS,
  nowUnixSeconds = Math.floor(Date.now() / 1000),
}) {
  const parsed = parseSignatureHeader(signatureHeader);
  if (!parsed) {
    return { valid: false, reason: 'MALFORMED_SIGNATURE_HEADER' };
  }

  const ageSeconds = Math.abs(nowUnixSeconds - parsed.timestamp);
  if (ageSeconds > toleranceSeconds) {
    return { valid: false, reason: 'STALE_TIMESTAMP' };
  }

  const expectedHex = computeSignature(secret, parsed.timestamp, rawBody);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  const providedBuf = Buffer.from(parsed.signature, 'hex');

  if (expectedBuf.length !== providedBuf.length) {
    return { valid: false, reason: 'INVALID_SIGNATURE' };
  }

  const match = crypto.timingSafeEqual(expectedBuf, providedBuf);
  if (!match) {
    return { valid: false, reason: 'INVALID_SIGNATURE' };
  }

  return { valid: true, timestamp: parsed.timestamp };
}

async function processPaymentWebhook({ rawBody, signatureHeader }) {
  if (!rawBody || rawBody.length === 0) {
    throw errors.badRequest('Empty webhook payload.', 'EMPTY_WEBHOOK_BODY');
  }

  const verification = verifyWebhookSignature({
    rawBody,
    signatureHeader,
  });

  if (!verification.valid) {
    throw errors.unauthorized(
      `Webhook signature verification failed: ${verification.reason}`,
      verification.reason
    );
  }

  let event;
  try {
    event = JSON.parse(rawBody.toString('utf8'));
  } catch (_) {
    throw errors.badRequest('Webhook body is not valid JSON.', 'INVALID_JSON');
  }

  if (
    !event ||
    typeof event.id !== 'string' ||
    !event.id.trim() ||
    typeof event.type !== 'string' ||
    !event.data ||
    typeof event.data.order_id !== 'string' ||
    typeof event.data.amount !== 'number'
  ) {
    throw errors.badRequest(
      'Webhook event must include id, type, data.order_id, and numeric data.amount.',
      'INVALID_WEBHOOK_EVENT'
    );
  }

  const eventId = event.id.trim();
  const orderId = event.data.order_id;
  const amount = event.data.amount;

  try {
    return await prisma.$transaction(async (tx) => {
      // Check deduplication first
      const existingEvent = await tx.webhookEvent.findUnique({
        where: { eventId },
      });
      if (existingEvent) {
        return {
          received: true,
          duplicate: true,
          event_id: eventId,
          outcome: existingEvent.outcome,
        };
      }

      if (event.type !== 'payment.succeeded') {
        await tx.webhookEvent.create({
          data: {
            eventId,
            eventType: event.type,
            orderId,
            outcome: 'IGNORED_EVENT_TYPE',
          },
        });
        return {
          received: true,
          duplicate: false,
          event_id: eventId,
          outcome: 'IGNORED_EVENT_TYPE',
        };
      }

      const lockedOrders = await tx.$queryRaw`
        SELECT id, total, status, payment_status
        FROM orders
        WHERE id = ${orderId}
        FOR UPDATE
      `;

      if (!lockedOrders || lockedOrders.length === 0) {
        throw errors.notFound('Order referenced by webhook not found.', 'ORDER_NOT_FOUND');
      }

      const order = lockedOrders[0];
      if (Number(order.total) !== Number(amount)) {
        throw errors.unprocessable(
          'Payment amount does not match order total.',
          'AMOUNT_MISMATCH',
          { expected: order.total, received: amount }
        );
      }

      await tx.webhookEvent.create({
        data: {
          eventId,
          eventType: event.type,
          orderId,
          outcome: 'PROCESSED',
        },
      });

      const existingPayment = await tx.payment.findFirst({
        where: { orderId },
        orderBy: { createdAt: 'desc' },
      });

      if (existingPayment) {
        await tx.payment.update({
          where: { id: existingPayment.id },
          data: {
            status: 'SUCCEEDED',
            providerReference: eventId,
          },
        });
      } else {
        await tx.payment.create({
          data: {
            orderId,
            amount,
            status: 'SUCCEEDED',
            providerReference: eventId,
          },
        });
      }

      await tx.order.update({
        where: { id: orderId },
        data: { paymentStatus: 'SUCCEEDED' },
      });

      return {
        received: true,
        duplicate: false,
        event_id: eventId,
        order_id: orderId,
        outcome: 'PROCESSED',
      };
    });
  } catch (err) {
    // Handle concurrent duplicate webhook delivery cleanly
    if (err && err.code === 'P2002') {
      const winner = await prisma.webhookEvent.findUnique({ where: { eventId } });
      if (winner) {
        return {
          received: true,
          duplicate: true,
          event_id: eventId,
          outcome: winner.outcome,
        };
      }
    }
    throw err;
  }
}

module.exports = {
  parseSignatureHeader,
  computeSignature,
  verifyWebhookSignature,
  processPaymentWebhook,
};
