const express = require('express');
const { z } = require('zod');
const authMiddleware = require('../middleware/auth.middleware');
const validate = require('../middleware/validation.middleware');
const supportService = require('../modules/support/support.service');

const router = express.Router();

const askSchema = z.object({
  question: z.string().min(1).max(1000),
  order_id: z.string().min(1).optional(),
});

router.post('/ask', authMiddleware, validate(askSchema), async (req, res, next) => {
  try {
    const result = await supportService.answerSupportQuestion({
      question: req.body.question,
      orderId: req.body.order_id,
      user: req.user,
    });
    return res.status(200).json(result);
  } catch (err) {
    return next(err);
  }
});

module.exports = router;
