const express = require('express');
const paymentsService = require('../modules/payments/payments.service');

const router = express.Router();

// Note: express.raw({ type: 'application/json' }) is mounted specifically on this route in app.js
router.post('/webhook', async (req, res, next) => {
  try {
    const rawBody = req.rawBody || (Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0));
    const signatureHeader = req.headers['x-signature'];
    const result = await paymentsService.processPaymentWebhook({
      rawBody,
      signatureHeader,
    });
    return res.status(200).json(result);
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
