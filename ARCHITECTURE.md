# Tomato Live — System Architecture

## 1. High-Level Architecture

Tomato Live is a **modular monolith** built with Node.js (CommonJS) and Express. It runs as two separate processes from the same codebase:

- **API Server (`src/server.js`):** REST endpoints, RBAC/JWT auth, raw-body payment webhooks, OpenAPI `/docs`, and live SSE tracking streams.
- **Background Worker (`src/workers/index.js`):** Outbox poller, BullMQ dispatch consumer, BullMQ 30-second offer-timeout consumer, and stale-rider cleanup.

```mermaid
flowchart TD
  Client["Customer / Restaurant / Rider / Admin"] --> API["Express API (src/app.js)"]
  API -->|"Durable state & outbox"| Mongo[("MongoDB 7 (Source of Truth)")]
  API -->|"GEO, last_seen, Pub/Sub"| Redis[("Redis 7")]
  Mongo -->|"outbox_events (ORDER_READY)"| Outbox["Outbox Worker (outbox.worker.js)"]
  Outbox -->|"enqueue"| DispatchQ["BullMQ: order-dispatch"]
  DispatchQ --> DispatchW["Dispatch Worker (dispatch.worker.js)"]
  DispatchW -->|"GEOSEARCH + HMGET"| Redis
  DispatchW -->|"Atomic reserve + offer"| Mongo
  DispatchW -->|"30s delayed job"| TimeoutQ["BullMQ: offer-timeout"]
  TimeoutQ --> TimeoutW["Offer Timeout Worker (offer-timeout.worker.js)"]
  TimeoutW -->|"Expire & redispatch"| Mongo
  Redis -->|"Pub/Sub tracking:order:<id>"| SSE["SSE Gateway (tracking.service.js)"]
  SSE --> Client
```

---

## 2. Data Model

### MongoDB Collections (`src/models/`)

| Collection | Model File | Purpose & Key Constraints |
|---|---|---|
| `users` | `user.model.js` | Auth credentials (`email` unique, `passwordHash`, `role`). |
| `customers` | `customer.model.js` | Customer profile linked 1:1 to `users` (`userId` unique). |
| `restaurants` | `restaurant.model.js` | Restaurant profile and coordinates (`lat`, `lng`). |
| `menu_items` | `menuItem.model.js` | Authoritative item prices used for server-side order totals. |
| `riders` | `rider.model.js` | Rider `capacity`, atomic `reservedLoad`, `active`, `lastSeenAt`. |
| `orders` | `order.model.js` | Order lifecycle (`PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED` / `CANCELLED`), `paymentStatus`, `assignedRiderId`, timestamps. |
| `payments` | `payment.model.js` | Payment state (`PENDING`, `SUCCEEDED`, `FAILED`, `REFUNDED`). |
| `webhook_events` | `webhookEvent.model.js` | Webhook deduplication (`eventId` unique). |
| `rider_offers` | `riderOffer.model.js` | 30s rider offers (`expiresAt`). Partial unique index **`one_pending_offer_per_order`** (`status = 'PENDING'`). |
| `rider_reservations` | `riderReservation.model.js` | Explicit capacity hold (`PENDING` / `ACTIVE` / `RELEASED`) per offer (`offerId` unique). |
| `assignments` | `assignment.model.js` | Confirmed delivery assignments. Partial unique index **`one_active_assignment_per_order`** (`status = 'ACTIVE'`). |
| `idempotency_keys` | `idempotencyKey.model.js` | Order deduplication (`(customerId, key)` unique + `payloadHash`). |
| `outbox_events` | `outboxEvent.model.js` | Reliable event buffer (`ORDER_READY`, `ORDER_ASSIGNED`, `ORDER_STATUS_CHANGED`). |

### Redis Data Structures (`src/config/redis.js`)

| Key / Channel | Type | Purpose |
|---|---|---|
| `riders:locations` | GEO Sorted Set | Live rider coordinates (`GEOADD lng lat riderId`, `GEOSEARCH BYRADIUS 3 km ASC`). |
| `riders:last_seen` | Hash | `riderId -> unix_ms` for 60-second online/offline detection. |
| `rider:meta:<riderId>` | Hash | Latest `lat`, `lng`, `heading`, `speed`, `updated_at` (with TTL). |
| `rider:active_order:<riderId>` | Set | Active order IDs for fanning out live rider GPS pings. |
| `tracking:order:<orderId>` | Pub/Sub | Real-time `rider.location`, `order.status`, and `order.assigned` events for SSE. |
| BullMQ `order-dispatch`, `offer-timeout` | Queues | Async dispatch jobs and 30-second delayed offer-expiry jobs. |

---

## 3. Concurrency & Correctness Guarantees

1. **No double assignment:**
   - Partial unique index `one_pending_offer_per_order` prevents concurrent workers from creating two `PENDING` offers for the same order.
   - Partial unique index `one_active_assignment_per_order` on `assignments` guarantees at most one `ACTIVE` assignment per order.
   - `acceptOffer()` uses an atomic `findOneAndUpdate` on `RiderOffer` (`status: 'PENDING'`, `expiresAt >= now`) so two simultaneous accept requests cannot both win (`[200, 409]`).
2. **Rider capacity never exceeded:**
   - `tryReserveCandidate()` reserves capacity atomically via `Rider.findOneAndUpdate({ _id: riderId, active: true, $expr: { $lt: ['$reservedLoad', '$capacity'] } }, { $inc: { reservedLoad: 1 } })`.
   - If creating the offer fails due to a race, `reservedLoad` is rolled back immediately.
3. **Expired offers cannot be accepted:**
   - `acceptOffer()` checks `expiresAt >= now` directly in the atomic query and returns `410 Gone` if expired — even if the delayed timeout worker has not fired yet.
4. **Timeout worker cannot undo accepted offers:**
   - `expireOfferAndRedispatch()` only updates offers still matching `{ _id: offerId, status: 'PENDING', expiresAt: { $lt: now } }`.
5. **Reliable async dispatch (Outbox):**
   - Marking an order `READY` persists an `ORDER_READY` outbox event instead of dispatching inside the HTTP request. `outbox.worker.js` polls and enqueues to BullMQ, retrying safely if Redis is temporarily unreachable.

---

## 4. Key Trade-Offs

- **MongoDB (Mongoose) vs. PostgreSQL:** MongoDB was chosen for flexible document modeling and rapid iteration, while preserving strict concurrency invariants via atomic conditional updates (`$expr: { $lt: ['$reservedLoad', '$capacity'] }`) and partial unique indexes (`one_pending_offer_per_order`, `one_active_assignment_per_order`) that work on single-node Docker MongoDB without requiring a multi-node replica set.
- **Modular Monolith vs. Microservices:** Single codebase deployed as `api` and `worker` containers keeps shared models/validation consistent without distributed RPC overhead.
- **SSE vs. WebSockets:** Rider pings are standard REST `POST` calls and customer tracking is server-to-client, making SSE (`text/event-stream`) + Redis Pub/Sub simpler, proxy-friendly, and horizontally scalable.
- **BullMQ vs. Kafka:** BullMQ over Redis handles both work queues and 30-second delayed timeout jobs with minimal operational footprint.
- **Haversine ETA vs. Road Routing API:** Straight-line Haversine distance (`speedKmh` fallback 15 km/h + configurable buffer) avoids external API latency/keys and returns `null` when rider location is missing or stale.
- **Grounded AI Support with Deterministic Fallback:** Support reads real order, location, ETA, and delay data exclusively through 4 restricted backend tools (`get_order_status`, `get_rider_location`, `calculate_order_eta`, `get_delay_information`) and falls back to deterministic evidence-based responses when no external LLM key is configured.
