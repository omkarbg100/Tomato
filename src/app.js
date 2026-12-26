const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const swaggerUi = require('swagger-ui-express');
const { isDatabaseReady } = require('./config/database');
const { getRedis } = require('./config/redis');
const openApiSpec = require('./docs/openapi');
const authRoutes = require('./routes/auth.routes');
const ordersRoutes = require('./routes/orders.routes');
const ridersRoutes = require('./routes/riders.routes');
const restaurantsRoutes = require('./routes/restaurants.routes');
const paymentsRoutes = require('./routes/payments.routes');
const supportRoutes = require('./routes/support.routes');
const evalRoutes = require('./routes/eval.routes');
const { notFoundHandler, errorHandler } = require('./middleware/error.middleware');

const app = express();

app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors());

// CRITICAL: capture raw bytes for payment webhook BEFORE JSON parsing
app.use(
  '/api/payments/webhook',
  express.raw({ type: 'application/json', limit: '1mb' }),
  (req, _res, next) => {
    if (Buffer.isBuffer(req.body)) {
      req.rawBody = req.body;
    }
    next();
  }
);

app.use(express.json({ limit: '1mb' }));

// Health & readiness probes
app.get('/health', (_req, res) => {
  return res.status(200).json({
    status: 'ok',
    service: 'tomato-live',
    timestamp: new Date().toISOString(),
  });
});

app.get('/ready', async (_req, res) => {
  try {
    if (!isDatabaseReady()) {
      return res.status(503).json({ status: 'not_ready', error: 'MongoDB not connected' });
    }
    const redis = getRedis();
    await redis.ping();
    return res.status(200).json({ status: 'ready' });
  } catch (err) {
    return res.status(503).json({
      status: 'not_ready',
      error: err.message,
    });
  }
});

// OpenAPI docs
app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec));
app.get('/docs.json', (_req, res) => res.json(openApiSpec));

// API routes
app.use('/api/auth', authRoutes);
app.use('/api/orders', ordersRoutes);
app.use('/api/riders', ridersRoutes);
app.use('/api/restaurants', restaurantsRoutes);
app.use('/api/payments', paymentsRoutes);
app.use('/api/support', supportRoutes);
app.use('/api/eval', evalRoutes);

app.use(notFoundHandler);
app.use(errorHandler);

module.exports = app;
