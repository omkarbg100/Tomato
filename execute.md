# Tomato Live — Execution Log (`execute.md`)

> Living tracker of what has been planned, executed, tested, and what remains to be executed for the **Tomato Live** backend engineering assignment.

**Stack:** Node.js (CommonJS, JS only) · Express · PostgreSQL · Prisma 6 · Redis GEO & Pub/Sub · BullMQ · Zod · JWT · bcryptjs · Swagger UI (`/docs`) · Jest + Supertest · Docker Compose

**Last updated:** 2026-12-26

---

## Status Summary

| Phase | Description | Status |
|-------|-------------|--------|
| Phase 1 | Foundation (Node/Express, Docker Compose, Prisma schema, Auth/RBAC, Error Envelope, `/docs`) | ✅ Complete |
| Phase 2 | Orders, State Machine, Idempotency-Key, Raw-Body Payment Webhook, Outbox | ✅ Complete |
| Phase 3 | Rider Location (Redis GEO + 60s offline), BullMQ Dispatch, Row Locks, 30s Offer Timeout | ✅ Complete |
| Phase 4 | Live Customer Tracking (SSE + Redis Pub/Sub) & ETA | ✅ Complete |
| Phase 5 | Grounded AI Customer Support (Tool-calling + Deterministic Fallback) & Delay Classification | ✅ Complete |
| Phase 6 | Eval Hooks (`/api/eval/actors`, `/api/riders/:id/offers`), Unit Tests, Simulator, Docker E2E | ⏳ Unit tests pass; awaiting Docker Desktop |

---

## Executed Actions

### 2026-12-26 — Environment Check
- Read full assignment brief in [README.md](./README.md) (1553 lines).
- Verified tools:
  - Node.js: `v24.13.0`
  - npm: `npm.cmd` / `npx.cmd` (PowerShell script policy blocks `npm.ps1`).
  - Docker: `29.8.0` / Docker Compose: `v5.5.1`
  - **Blocker:** Docker Desktop daemon is not running (`npipe:////./pipe/dockerDesktopLinuxEngine` not found).
  - Git: `2.54.0.windows.1`

### 2026-12-26 — Full Project Implementation (Phases 1–6)
- Project config: `package.json`, `.env.example`, `.env`, `.gitignore`, `Dockerfile`, `docker-compose.yml`
- Prisma schema & migration: `prisma/schema.prisma`, `prisma/migrations/migration_lock.toml`, `prisma/migrations/20261226000000_init/migration.sql` (includes partial unique index `one_active_assignment_per_order` and check constraints)
- Core & middleware:
  - `src/config/env.js`, `src/config/database.js`, `src/config/redis.js`
  - `src/utils/logger.js`, `src/utils/errors.js`, `src/utils/geo.js`, `src/utils/hash.js`, `src/utils/jwt.js`
  - `src/middleware/auth.middleware.js`, `src/middleware/role.middleware.js`, `src/middleware/validation.middleware.js`, `src/middleware/error.middleware.js`
- Modules:
  - Auth: `src/modules/auth/auth.service.js`, `src/modules/auth/auth.routes.js`
  - Orders & state machine: `src/modules/orders/order-state-machine.js`, `src/modules/orders/orders.service.js`, `src/modules/orders/orders.routes.js`
  - Payment webhook (raw-body HMAC-SHA256): `src/modules/payments/payments.service.js`, `src/modules/payments/payments.routes.js`
  - Rider locations (Redis GEO + 60s stale detection): `src/modules/locations/locations.service.js`, `src/modules/riders/riders.routes.js`
  - Async dispatch & BullMQ queues: `src/queues/dispatch.queue.js`, `src/modules/dispatch/dispatch.service.js`
  - Workers: `src/workers/outbox.worker.js`, `src/workers/dispatch.worker.js`, `src/workers/offer-timeout.worker.js`, `src/workers/index.js`
  - Live SSE tracking: `src/modules/tracking/tracking.service.js`
  - Grounded AI support & delay classification: `src/modules/support/support.service.js`, `src/modules/support/support.routes.js`
  - Eval hooks & restaurants: `src/modules/eval/eval.routes.js`, `src/modules/restaurants/restaurants.routes.js`
  - OpenAPI docs (`/docs` & `/docs.json`): `src/docs/openapi.js`
  - Entrypoints: `src/app.js`, `src/server.js`
  - Simulator: `simulator/simulate.js`
- Tests:
  - `tests/unit/order-state-machine.test.js`
  - `tests/unit/utils-and-webhook.test.js` (fixed ETA rounding expectation from `8` to `9` for 2.0015 km @ 15 km/h with `Math.ceil`)
  - `tests/integration/api-and-dispatch.test.js`

---

## Commands Run & Results

| Command | Result |
|---------|--------|
| `node -v` | `v24.13.0` |
| `docker --version` | `Docker version 29.8.0` |
| `docker compose version` | `Docker Compose version v5.5.1` |
| `docker info` | ❌ Failed: Docker Desktop daemon not running |
| `npm.cmd install` | ✅ Added 431 packages (exit code 0) |
| `npx.cmd prisma migrate diff --from-empty --to-schema-datamodel prisma/schema.prisma --script` | ✅ Generated `prisma/migrations/20261226000000_init/migration.sql` |
| `npx.cmd prisma generate` | ✅ Generated Prisma Client v6.19.3 |
| `npm.cmd run test:unit` | ✅ **2/2 suites, 16/16 tests passed** (1.2s) |
| `node --check src/app.js src/server.js src/workers/index.js simulator/simulate.js` | ✅ All passed |

---

## Remaining Steps (Once Docker Desktop Is Running)

- [ ] Start Docker Desktop on Windows
- [ ] Run `docker compose up --build -d` (starts `postgres`, `redis`, `api`, `worker` and runs `prisma migrate deploy`)
- [ ] Verify `http://localhost:3000/health`, `http://localhost:3000/ready`, and `http://localhost:3000/docs`
- [ ] Run integration & concurrency race tests: `npm.cmd run test:integration`
- [ ] Run load simulator: `npm.cmd run simulate`
