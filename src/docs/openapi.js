const openApiSpec = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Live API',
    version: '1.0.0',
    description:
      'Production-minded backend for food-order dispatch, atomic rider reservations, live SSE tracking, signed payment webhooks, and grounded AI support.',
  },
  servers: [{ url: 'http://localhost:3000', description: 'Local server' }],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
      },
    },
    schemas: {
      ErrorEnvelope: {
        type: 'object',
        properties: {
          error: {
            type: 'object',
            properties: {
              code: { type: 'string', example: 'ORDER_ALREADY_ASSIGNED' },
              message: { type: 'string' },
              details: { type: 'object' },
            },
          },
        },
      },
      Order: {
        type: 'object',
        required: ['id', 'status', 'total'],
        properties: {
          id: { type: 'string' },
          status: {
            type: 'string',
            enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
          },
          total: { type: 'integer' },
          payment_status: {
            type: 'string',
            enum: ['PENDING', 'SUCCEEDED', 'FAILED', 'REFUNDED'],
          },
          assigned_rider_id: { type: 'string', nullable: true },
        },
      },
    },
  },
  paths: {
    '/health': {
      get: {
        summary: 'Liveness check',
        responses: { 200: { description: 'Service is alive' } },
      },
    },
    '/ready': {
      get: {
        summary: 'Readiness check (PostgreSQL + Redis)',
        responses: { 200: { description: 'Ready' }, 503: { description: 'Not ready' } },
      },
    },
    '/api/auth/register': {
      post: {
        summary: 'Register a new user (customer, restaurant, rider, admin)',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password', 'role'],
                properties: {
                  email: { type: 'string' },
                  password: { type: 'string' },
                  role: { type: 'string', enum: ['customer', 'restaurant', 'rider', 'admin'] },
                  name: { type: 'string' },
                  lat: { type: 'number' },
                  lng: { type: 'number' },
                  capacity: { type: 'integer' },
                },
              },
            },
          },
        },
        responses: { 201: { description: 'Created user and JWT' } },
      },
    },
    '/api/auth/login': {
      post: {
        summary: 'Authenticate and receive a JWT',
        responses: { 200: { description: 'JWT issued' }, 401: { description: 'Invalid credentials' } },
      },
    },
    '/api/orders': {
      post: {
        summary: 'Create an idempotent order (requires Idempotency-Key header)',
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'Idempotency-Key',
            in: 'header',
            required: true,
            schema: { type: 'string' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['restaurant_id', 'items'],
                properties: {
                  restaurant_id: { type: 'string' },
                  items: {
                    type: 'array',
                    items: {
                      type: 'object',
                      required: ['item_id', 'quantity'],
                      properties: {
                        item_id: { type: 'string' },
                        quantity: { type: 'integer' },
                      },
                    },
                  },
                  delivery_lat: { type: 'number' },
                  delivery_lng: { type: 'number' },
                  notes: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          201: { description: 'Order created (or replayed)' },
          409: { description: 'Idempotency-Key reused with different payload' },
        },
      },
    },
    '/api/orders/{id}': {
      get: {
        summary: 'Retrieve an order by ID',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          200: { description: 'Order JSON including id, status, total' },
          403: { description: 'Forbidden' },
          404: { description: 'Not found' },
        },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        summary: 'Request a legal order-state transition',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['status'],
                properties: {
                  status: {
                    type: 'string',
                    enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
                  },
                },
              },
            },
          },
        },
        responses: {
          200: { description: 'Order updated (READY writes ORDER_READY outbox event)' },
          409: { description: 'Illegal state transition or payment required' },
        },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        summary: 'Live customer tracking via Server-Sent Events (SSE)',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          200: {
            description:
              'SSE stream emitting order.snapshot, rider.location, order.status, and heartbeats',
          },
        },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        summary: 'Ingest rider GPS ping into Redis GEO',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['lat', 'lng'],
                properties: {
                  lat: { type: 'number', example: 23.2599 },
                  lng: { type: 'number', example: 77.4126 },
                  heading: { type: 'number', example: 180 },
                  speed: { type: 'number', example: 25 },
                },
              },
            },
          },
        },
        responses: { 200: { description: 'Location ingested' } },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        summary: 'Return pending offers for the authenticated rider',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          200: {
            description: 'Offers list { offers: [{ offer_id, order_id }] }',
          },
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        summary: 'Atomically accept a pending rider offer',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'offerId', in: 'path', required: true, schema: { type: 'string' } },
        ],
        responses: {
          200: { description: 'Offer accepted and assignment created' },
          409: { description: 'Order already assigned or offer not pending' },
          410: { description: 'Offer expired' },
        },
      },
    },
    '/api/payments/webhook': {
      post: {
        summary: 'Signed, replay-resistant, idempotent payment webhook',
        description:
          'Requires X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256> over "<t>.<raw request body>".',
        parameters: [
          {
            name: 'X-Signature',
            in: 'header',
            required: true,
            schema: { type: 'string' },
          },
        ],
        responses: {
          200: { description: 'Webhook processed (or deduplicated)' },
          401: { description: 'Invalid signature or stale timestamp' },
          422: { description: 'Amount mismatch' },
        },
      },
    },
    '/api/support/ask': {
      post: {
        summary: 'Grounded AI customer support using restricted backend tools',
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['question'],
                properties: {
                  question: { type: 'string', example: 'Where is my order?' },
                  order_id: { type: 'string' },
                },
              },
            },
          },
        },
        responses: { 200: { description: 'Grounded response with delay classification' } },
      },
    },
    '/api/eval/actors': {
      post: {
        summary: 'Create evaluation actors (gated by ENABLE_EVAL_ENDPOINTS=true)',
        responses: {
          201: { description: 'Created riders, restaurants, and customers with JWTs' },
          403: { description: 'Disabled' },
        },
      },
    },
  },
};

module.exports = openApiSpec;
