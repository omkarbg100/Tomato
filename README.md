# Tomato Live — Food-Order Dispatch & Live Rider Tracking Backend

Production-minded Node.js (CommonJS) backend for food-order dispatch, atomic rider capacity reservations, 30-second offer lifecycles, live SSE tracking, signed payment webhooks, and grounded AI customer support.

See [ARCHITECTURE.md](./ARCHITECTURE.md) for system diagrams, data models, concurrency guarantees, and trade-offs.

---

## Tech Stack

- **Runtime & HTTP:** Node.js (JavaScript / CommonJS), Express, Helmet, CORS, Zod
- **Database:** MongoDB 7 (Mongoose)
- **Cache, GEO, Queues & Pub/Sub:** Redis 7 (`GEOADD` / `GEOSEARCH`, Pub/Sub, BullMQ)
- **Auth:** JWT (`jsonwebtoken`) + `bcryptjs`
- **Docs & Testing:** Swagger UI (`/docs`), Jest, Node E2E runner, Load Simulator
- **Local Infra:** Docker & Docker Compose

---

## Quick Start (Docker Compose)

```bash
# 1. Copy environment template
cp .env.example .env

# 2. Build and start MongoDB, Redis, API, and Worker
docker compose up --build -d

# 3. Verify health, readiness, and Swagger UI
curl http://localhost:3000/health
curl http://localhost:3000/ready
# Open http://localhost:3000/docs in your browser
```

### Running Without Docker (Local Node)

Ensure MongoDB (`localhost:27017`) and Redis (`localhost:6379`) are running, then:

```bash
npm install
npm start          # Starts API server on PORT (default 3000)
npm run worker     # Starts Outbox, Dispatch, and Offer-Timeout workers
```

---

## Environment Configuration (`.env.example`)

| Variable | Default / Example | Description |
|---|---|---|
| `NODE_ENV` | `development` | Runtime environment |
| `PORT` | `3000` | HTTP server port |
| `MONGODB_URI` | `mongodb://localhost:27017/tomato_live` | MongoDB connection string |
| `REDIS_URL` | `redis://localhost:6379` | Redis connection string |
| `JWT_SECRET` | `replace_with_a_long_random_secret` | Secret for signing/verifying JWTs |
| `JWT_EXPIRES_IN` | `1d` | JWT expiration |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` | HMAC-SHA256 secret for `/api/payments/webhook` |
| `WEBHOOK_TOLERANCE_SECONDS` | `300` | Max age in seconds for webhook replay window |
| `ENABLE_EVAL_ENDPOINTS` | `true` | Enables `POST /api/eval/actors` when `true` |
| `DISPATCH_RADIUS_KM` | `3` | Redis GEO search radius |
| `OFFER_TIMEOUT_SECONDS` | `30` | Rider offer expiry window |
| `RIDER_OFFLINE_SECONDS` | `60` | Threshold after which a silent rider is excluded |
| `DISPATCH_MAX_RETRIES` | `5` | Max retries when no eligible rider is available |
| `OUTBOX_POLL_INTERVAL_MS` | `500` | Outbox polling interval |
| `ESTIMATED_RIDER_SPEED_KMH` | `15` | Fallback speed for Haversine ETA |
| `AI_PROVIDER` / `AI_API_KEY` / `AI_MODEL` | *(optional)* | Optional LLM provider; falls back to deterministic grounded replies |

---

## Test Logins & Creating Actors

### Option 1: Evaluation Actor Hook (Fastest)

With `ENABLE_EVAL_ENDPOINTS=true`, create ready-to-use DB-backed actors and JWTs in one call:

```bash
curl -X POST http://localhost:3000/api/eval/actors \
  -H "Content-Type: application/json" \
  -d '{"riders":2,"restaurants":1,"customers":2,"near":{"lat":23.2599,"lng":77.4126},"rider_capacity":2}'
```

### Option 2: Standard Registration & Login

Register any role (`customer`, `restaurant`, `rider`, `admin`) via `POST /api/auth/register` and log in via `POST /api/auth/login`:

```bash
curl -X POST http://localhost:3000/api/auth/register \
  -H "Content-Type: application/json" \
  -d '{"email":"customer1@example.com","password":"password123","role":"customer","name":"Test Customer"}'
```

---

## Required API Endpoints

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/api/orders` | Create idempotent order (`Idempotency-Key` required, server-side totals) |
| `GET` | `/api/orders/:id` | Retrieve order (`id`, `status`, `total`, items, timestamps) |
| `POST` | `/api/orders/:id/status` | State machine transition (`READY` writes `ORDER_READY` outbox event) |
| `GET` | `/api/orders/:id/track` | Authorized SSE stream (`order.snapshot`, `rider.location`, `order.status`) |
| `POST` | `/api/riders/:id/location` | Ingest rider GPS ping into Redis GEO + Pub/Sub |
| `GET` | `/api/riders/:id/offers` | Return active pending offers (`{ offers: [{ offer_id, order_id }] }`) |
| `POST` | `/api/riders/:id/offers/:offerId/accept` | Atomically accept offer, reserve/assign, reject expired with `410` |
| `POST` | `/api/payments/webhook` | Raw-body HMAC-SHA256 verification, replay check, deduplication |
| `POST` | `/api/support/ask` | Grounded AI support using restricted backend tools + delay classifier |
| `POST` | `/api/eval/actors` | Evaluation actor creation (gated by `ENABLE_EVAL_ENDPOINTS=true`) |
| `GET` | `/docs` | Interactive OpenAPI / Swagger UI documentation |

---

## Tests & Simulator

```bash
# Unit tests (state machine, canonical hash, Haversine/ETA, HMAC, delay classifier)
npm run test:unit

# End-to-end & concurrency tests against running Docker stack
npm run test:e2e

# Load simulator (default: 100 riders, 200 orders; configurable via SIM_RIDERS / SIM_ORDERS)
SIM_RIDERS=10 SIM_ORDERS=20 node simulator/simulate.js
```

---

## Feature Status

| Area | Status | Notes |
|---|---|---|
| M1: Auth, JWT & RBAC | ✅ Done | 4 roles (`customer`, `restaurant`, `rider`, `admin`), ownership checks, unified error envelope |
| M2: Order State Machine & Idempotency | ✅ Done | Strict transitions, `Idempotency-Key` + payload hash + `409` conflict, server-side totals |
| M3: Rider Location Store & Offline Detection | ✅ Done | Redis GEO (`riders:locations`), 60s `riders:last_seen`, periodic stale cleanup |
| M4: Async Dispatch & Concurrency Safety | ✅ Done | Outbox + BullMQ workers, atomic capacity check, 30s timeout, `410` expired accept |
| M5: Live Tracking (SSE) & ETA | ✅ Done | Initial snapshot, Redis Pub/Sub live updates, Haversine ETA, heartbeats |
| M6: Payment Webhook | ✅ Done | Raw-body `X-Signature` HMAC-SHA256, timestamp tolerance, `webhook_events` deduplication |
| M7: Grounded AI Support & Delay Classifier | ✅ Done | 4 restricted tools (`get_order_status`, `get_rider_location`, `calculate_order_eta`, `get_delay_information`) + deterministic fallback |
| Eval Hooks & OpenAPI `/docs` | ✅ Done | `/api/eval/actors`, `/api/riders/:id/offers`, Swagger UI at `/docs` |
| Simulator & Docker Stack | ✅ Done | `simulator/simulate.js`, `docker-compose.yml` (`mongo`, `redis`, `api`, `worker`) |

---

## AI Usage Log

- **Tools Used:** AI coding assistant (Antigravity) during initial scaffolding, MongoDB/Mongoose migration, route/model refactoring, test authoring, and documentation.
- **Human Verification:** All endpoints, Docker container health (`/health`, `/ready`, `/docs`), unit tests (`16/16`), Docker E2E concurrency/webhook/idempotency tests, and simulator runs (`20/20` orders) were executed and verified locally.
