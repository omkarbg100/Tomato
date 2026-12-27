# Tomato Live — Execution Log (`execute.md`)

> Living tracker of what has been planned, executed, tested, and what remains for **Tomato Live**.

**Stack (current):** Node.js (CommonJS, JS only) · Express · **MongoDB 7 (Mongoose)** · Redis 7 (GEO, Pub/Sub, BullMQ) · Zod · JWT · bcryptjs · Swagger UI (`/docs`) · Jest + Node E2E · Docker Compose

**Last updated:** 2026-12-26

---

## Status Summary

| Phase | Description | Status |
|-------|-------------|--------|
| Phase 1 | Foundation (Express, Docker Compose, MongoDB/Mongoose models, Auth/RBAC, `/docs`) | ✅ Complete |
| Phase 2 | Orders, State Machine, Idempotency-Key, Raw-Body Payment Webhook, Outbox | ✅ Complete |
| Phase 3 | Rider Location (Redis GEO + 60s offline), BullMQ Dispatch, Atomic Reservations, 30s Timeout | ✅ Complete |
| Phase 4 | Live Customer Tracking (SSE + Redis Pub/Sub) & ETA | ✅ Complete |
| Phase 5 | Grounded AI Customer Support (Tools + Deterministic Fallback) & Delay Classification | ✅ Complete |
| Phase 6 | Routes folder refactor (`src/routes/`), MongoDB migration, Docker E2E, Simulator, `README.md` & `ARCHITECTURE.md` | ✅ Complete |

---

## Executed Actions

### 2026-12-26 — Initial Build (Prisma/PostgreSQL) & Refactor
- Built full modular monolith matching [README.md](./README.md).
- Moved all Express route files into `src/routes/`.
- Passed 16/16 unit tests.

### 2026-12-26 — Migration to MongoDB (Mongoose) & Live Docker Testing
- Replaced `prisma` / `@prisma/client` with `mongoose` and removed `prisma/`.
- Added `src/models/index.js` with all 13 collections and partial unique indexes:
  - `one_pending_offer_per_order` on `rider_offers`
  - `one_active_assignment_per_order` on `assignments`
  - unique `(customerId, key)` on `idempotency_keys`
  - unique `eventId` on `webhook_events`
- Updated `src/config/env.js`, `src/config/database.js`, `src/app.js`, `Dockerfile`, `docker-compose.yml` (`mongo:7`), `.env`, `.env.example`.
- Migrated all services (`auth`, `orders`, `payments`, `locations`, `dispatch`, `tracking`, `support`), `outbox.worker.js`, and routes (`eval`, `restaurants`) to Mongoose with atomic conditional updates (`reservedLoad < capacity`).
- Added `tests/integration/e2e-docker.js` (note: Jest 29 VM realm conflicts with MongoDB Node driver v7 client metadata check under Node 24, so E2E runs directly in Node against the live Docker stack).
- Verified live Docker stack (`tomato-live-mongo`, `tomato-live-redis`, `tomato-live-api`, `tomato-live-worker`).

---

## Commands Run & Results

| Command | Result |
|---------|--------|
| `npm.cmd install mongoose; npm.cmd uninstall prisma @prisma/client` | ✅ Installed Mongoose, removed Prisma |
| `docker compose up --build -d` | ✅ `mongo`, `redis`, `api`, `worker` all **Healthy** |
| `GET http://localhost:3000/health` | ✅ `200 OK` (`status: ok`) |
| `GET http://localhost:3000/ready` | ✅ `200 OK` (`status: ready`) |
| `GET http://localhost:3000/docs` | ✅ `200 OK` |
| `npm.cmd run test:unit` | ✅ **2/2 suites, 16/16 tests passed** |
| `SIM_RIDERS=10 SIM_ORDERS=20 node simulator/simulate.js` | ✅ **20/20 orders accepted, 0 failed** (4.6s) |
| `node tests/integration/e2e-docker.js` | ✅ **All Docker E2E checks passed** (idempotency replay/409, webhook 401/401/422/dedup, async dispatch, double-accept `[200, 409]`, grounded support, expired `410`, 0 double assignments, 0 capacity violations) |

---

## How to Run Locally

```powershell
# Start stack
docker compose up --build -d

# Run unit tests
npm.cmd run test:unit

# Run live Docker E2E tests
npm.cmd run test:e2e

# Run load simulator
npm.cmd run simulate
```
