# Tomato Live --- Backend Engineering Assignment

> **Implementation brief for the AI coding agent**
>
> Build a production-minded backend for food-order dispatch and live
> rider tracking. The API is the primary deliverable; a frontend is
> optional.
>
> **Language constraint:** Use **JavaScript with Node.js**, not
> TypeScript. Use `.js` files and CommonJS (`require` /
> `module.exports`) consistently unless the project already has a
> deliberate ESM setup. Do not introduce TypeScript, `.ts` files, or
> TypeScript-only tooling.

------------------------------------------------------------------------

## 1. Product overview

Tomato Live handles approximately **50,000 food orders per day in one
city**. When a restaurant marks an order as ready, the backend must find
the nearest eligible rider, offer the delivery, safely reserve rider
capacity, handle acceptance or timeout, and provide customers with live
rider location and an estimated arrival time (ETA).

The system must support:

-   Customer, restaurant, rider, and admin roles.
-   Secure authentication and authorization.
-   Order creation with idempotency.
-   A strict order state machine.
-   High-frequency rider location ingestion (one ping every five
    seconds).
-   Nearby-rider search and offline detection.
-   Asynchronous dispatch through a queue; dispatch must never run
    inside the HTTP request.
-   Atomic rider reservations and safe assignment under concurrent
    workers.
-   Thirty-second rider offers and timeout/retry behavior.
-   Live customer tracking using Server-Sent Events (SSE).
-   Signed, replay-resistant, idempotent payment webhooks.
-   AI customer support grounded in actual order data through backend
    tools.
-   Delay-reason classification for operations.
-   OpenAPI documentation at `/docs`.
-   Integration tests, deployment configuration, and a useful README.

The central correctness goals are:

1.  One order must never be assigned to two riders.
2.  A rider must never exceed their carrying capacity.
3.  A rider must not be selected if offline or stale.
4.  An expired offer must never be accepted.
5.  Duplicate HTTP requests and duplicate webhooks must not create
    duplicate effects.
6.  AI support must never invent order status, rider location, or ETA.

The assignment explicitly permits **one deployable application with
clear modules**. Build a modular monolith, not a collection of
microservices.

------------------------------------------------------------------------

## 2. Scale and workload assumptions

-   Approximate daily orders: 50,000.
-   Average order rate: about 35 orders per minute (actual traffic will
    be bursty).
-   Rider location ping interval: 5 seconds.
-   Rider offline threshold: 60 seconds without a location ping.
-   Rider offer acceptance window: 30 seconds.
-   Evaluation dispatch workload: 100 riders and 300 orders over two
    minutes.
-   Good-to-have simulator: 200 orders and 100 moving riders.
-   Rider capacity in the evaluation actor hook defaults to 2.

Design for bursts and concurrency rather than relying only on average
throughput.

------------------------------------------------------------------------

## 3. Recommended technology stack

Use the following stack unless a dependency is unavailable or an
existing repository decision requires an equivalent:

  Concern                        Technology
  ------------------------------ ---------------------------------------
  Runtime                        Node.js, JavaScript
  HTTP framework                 Express
  Database                       PostgreSQL
  Database access                Prisma Client for JavaScript
  Cache and geospatial index     Redis GEO
  Async queue and delayed jobs   BullMQ
  Authentication                 JWT
  Password hashing               bcrypt or argon2
  Request validation             Zod or Joi
  Realtime customer tracking     Server-Sent Events (SSE)
  API documentation              OpenAPI / Swagger UI
  Tests                          Jest or Vitest + Supertest
  Local infrastructure           Docker Compose
  Deployment                     Docker on a suitable hosting platform

### Architecture decisions

-   PostgreSQL is the **source of truth** for orders, payments, offers,
    reservations, assignments, and durable state.
-   Redis is an operational store for current rider coordinates,
    ephemeral availability data, queues, and event distribution. Redis
    must not be the only authority for whether an order is assigned or a
    rider has capacity.
-   BullMQ is sufficient for this assignment. Do not add Kafka unless
    there is a concrete, justified need.
-   SSE is preferred over WebSockets because rider-to-server
    communication is REST and customer tracking is primarily
    server-to-client.
-   Use a modular monolith with separate modules and a separately
    runnable worker process from the same codebase.
-   Do not add Kubernetes, microservices, or unnecessary infrastructure
    merely to make the architecture look complex.

------------------------------------------------------------------------

## 4. High-level architecture

``` text
Customer / Restaurant / Rider / Admin clients
                    |
                    v
           Express REST API
     JWT | RBAC | Validation | Errors
                    |
       +------------+-------------+
       |            |             |
       v            v             v
   Order module  Payment module  Rider/location module
       |            |             |
       +------------+-------------+
                    |
             PostgreSQL
       durable business state
                    |
              Outbox events
                    |
             Outbox publisher
                    |
               BullMQ / Redis
                    |
             Dispatch worker
                    |
      GEO search + DB reservations
                    |
         Offer / timeout / retry
                    |
          Assignment confirmation
                    |
          Tracking event publisher
                    |
            Redis Pub/Sub
                    |
              SSE gateway
                    |
              Customer client
```

AI support calls restricted backend tools that read the real order,
payment, rider-location, and delay data. The LLM must not have
unrestricted database access.

### Suggested project structure

``` text
tomato-live/
├── src/
│   ├── config/
│   │   ├── env.js
│   │   ├── database.js
│   │   └── redis.js
│   ├── modules/
│   │   ├── auth/
│   │   ├── users/
│   │   ├── orders/
│   │   ├── restaurants/
│   │   ├── riders/
│   │   ├── locations/
│   │   ├── dispatch/
│   │   ├── payments/
│   │   ├── tracking/
│   │   └── support/
│   ├── workers/
│   │   ├── dispatch.worker.js
│   │   ├── offer-timeout.worker.js
│   │   └── outbox.worker.js
│   ├── queues/
│   │   └── dispatch.queue.js
│   ├── middleware/
│   │   ├── auth.middleware.js
│   │   ├── role.middleware.js
│   │   ├── validation.middleware.js
│   │   └── error.middleware.js
│   ├── services/
│   ├── repositories/
│   ├── utils/
│   ├── docs/
│   ├── app.js
│   └── server.js
├── prisma/
│   └── schema.prisma
├── tests/
│   ├── unit/
│   ├── integration/
│   ├── dispatch/
│   ├── payments/
│   └── concurrency/
├── simulator/
│   └── simulate.js
├── Dockerfile
├── docker-compose.yml
├── .env.example
├── package.json
└── README.md
```

Keep controllers thin. Put business rules in services and database
operations in repositories where useful. Do not put all logic in route
handlers.

------------------------------------------------------------------------

## 5. Authentication, roles, and authorization (M1)

Implement four roles:

  -----------------------------------------------------------------------
  Role                                Permissions
  ----------------------------------- -----------------------------------
  `customer`                          Create orders, view their own
                                      orders, track their own orders, ask
                                      support about their own orders

  `restaurant`                        View orders belonging to that
                                      restaurant and update permitted
                                      restaurant-side states

  `rider`                             Send their own location, view their
                                      own offers, accept their own
                                      offers, update delivery states for
                                      assigned orders

  `admin`                             Operational inspection and
                                      permitted administrative actions
  -----------------------------------------------------------------------

### Requirements

-   Use JWT bearer authentication.
-   Store password hashes, never plaintext passwords.
-   Validate JWT signature and expiry.
-   Include a stable user ID and role in the token.
-   Enforce role permissions at the route or controller boundary.
-   Enforce resource ownership in the service layer as well as role
    checks.
-   A customer must not access another customer's order.
-   A restaurant must not update another restaurant's order.
-   A rider must not accept another rider's offer.
-   A rider must not update a delivery unless assigned to that order.
-   Return the same consistent error envelope for all API errors.
-   Do not trust IDs in request bodies when the authenticated principal
    provides the identity.

The evaluation actor endpoint is a special test hook. It must be
disabled unless an explicit environment flag enables it.

------------------------------------------------------------------------

## 6. Order lifecycle, state machine, and idempotency (M2)

### Order states

The core lifecycle is:

``` text
PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED
   |          |          |
   +----------+----------+----> CANCELLED (subject to cancellation rules)
```

`CANCELLED` is terminal. `DELIVERED` is terminal.

### State transition rules

-   `PLACED -> ACCEPTED`: only after successful payment and restaurant
    acceptance. Payment success alone must not silently impersonate
    restaurant acceptance; represent payment and restaurant acceptance
    clearly in the implementation.
-   `ACCEPTED -> READY`: restaurant marks food ready.
-   `READY -> PICKED_UP`: only the assigned rider can perform pickup.
-   `PICKED_UP -> DELIVERED`: only the assigned rider can complete
    delivery.
-   `PLACED -> DELIVERED`: forbidden.
-   `DELIVERED -> CANCELLED`: forbidden.
-   Cancellation must be explicitly defined and enforced. At minimum,
    permit cancellation only before pickup, with role/ownership rules
    and payment/refund state handled consistently. Do not allow
    cancellation after delivery.
-   Repeating the current state may be treated as an idempotent no-op
    where appropriate; illegal transitions must be rejected.

Implement one central transition validator/service. Never allow
arbitrary status assignment.

### Idempotent order creation

Required endpoint:

`POST /api/orders`

Require the `Idempotency-Key` header.

Persist at least:

-   Authenticated customer ID.
-   Idempotency key.
-   Canonical request payload hash.
-   Resulting order ID.
-   Stored response or enough data to reproduce the original response.
-   Creation timestamp.

Add a unique database constraint on `(customer_id, idempotency_key)`.

Behavior:

-   Same customer + same key + same payload: return the original result;
    do not create another order.
-   Same customer + same key + different payload: return `409 Conflict`.
-   Concurrent requests with the same key must still create only one
    order.

Calculate order totals on the server from trusted menu/item prices. Do
not trust a client-supplied total.

------------------------------------------------------------------------

## 7. Rider location ingestion and availability (M3)

Required endpoint:

`POST /api/riders/:id/location`

Example request:

``` json
{
  "lat": 23.2599,
  "lng": 77.4126,
  "heading": 180,
  "speed": 25
}
```

### Requirements

1.  Authenticate the rider.
2.  Ensure the path rider ID matches the authenticated rider, unless an
    authorized admin operation is explicitly supported.
3.  Validate latitude in `[-90, 90]` and longitude in `[-180, 180]`.
4.  Validate optional heading and speed.
5.  Update the rider's current position in Redis GEO.
6.  Update the rider's last-seen timestamp.
7.  Publish a location event for an active assigned order, if one
    exists.
8.  Do not write every five-second ping synchronously to PostgreSQL.
9.  Optionally persist sampled/history data asynchronously if needed.

Example Redis command:

``` redis
GEOADD riders:locations 77.4126 23.2599 rider_101
```

Nearby query example:

``` redis
GEOSEARCH riders:locations
  FROMLONLAT 77.4126 23.2599
  BYRADIUS 3 km
  ASC
  WITHDIST
  COUNT 20
```

Redis GEO argument order is **longitude, latitude**.

### Offline detection

A rider is fresh/online only when:

``` text
database_or_redis_current_time - last_seen <= 60 seconds
```

Use a periodic cleanup or availability process to remove/mark stale
riders, but always recheck the timestamp during dispatch. A cleanup job
may be delayed, so stale riders must never be selected merely because
they remain in the GEO set.

Location updates should be efficient and should not cause a database
write for every ping.

------------------------------------------------------------------------

## 8. Asynchronous dispatch engine (M4) --- critical requirement

Dispatch must run asynchronously, never inside the HTTP request that
changes an order to `READY`.

### Trigger

When a restaurant changes an order to `READY`:

1.  Authenticate and authorize the restaurant.
2.  Verify ownership of the order.
3.  Validate the state transition.
4.  Update the order in a PostgreSQL transaction.
5.  Insert a durable `ORDER_READY` outbox event in the same transaction.
6.  Return the HTTP response without waiting for rider search or
    acceptance.
7.  An outbox publisher forwards the event to BullMQ.
8.  A dispatch worker processes the job.

The transactional outbox avoids the failure where the order is committed
as READY but the process crashes before queue publication.

### Candidate selection

The dispatch worker should:

1.  Load the order and restaurant coordinates.
2.  Check that the order is still READY and not assigned.
3.  Search Redis GEO for nearby riders within a configurable radius.
4.  Sort candidates by distance.
5.  Exclude offline/stale riders.
6.  Exclude riders who are inactive or otherwise ineligible.
7.  Exclude riders without enough remaining capacity.
8.  Try candidates in nearest-first order.
9.  Recheck all eligibility against durable state inside the reservation
    transaction.

Redis GEO is a candidate-search optimization, not the source of truth
for rider capacity or assignment.

### Capacity semantics

`rider.capacity` is the maximum number of orders the rider may carry
simultaneously.

A pending offer must reserve capacity. Otherwise multiple simultaneous
offers can consume the same free capacity.

Track reservations explicitly, or use a transactionally maintained
reserved/active load counter with carefully enforced invariants. Prefer
explicit reservation records for clarity and auditability.

A rider is eligible only when:

``` text
active_deliveries + pending_offer_reservations < rider.capacity
```

The capacity check and reservation must be atomic.

### Preventing double assignment

This is the most important correctness requirement.

Do not use a non-atomic check such as:

``` js
if (rider.available) {
  rider.available = false;
  assignOrder();
}
```

Two workers can both observe the rider as available before either
updates it.

Use PostgreSQL transactions and row-level locking:

-   Lock the order row before changing its dispatch/assignment state.
-   Lock the candidate rider row before reserving capacity.
-   Recheck order status, assignment state, rider online status, and
    capacity after locks are acquired.
-   Create the pending offer and reservation atomically.
-   Use a consistent lock acquisition order everywhere to reduce
    deadlocks.
-   Use bounded retry for transient deadlock/serialization errors.
-   Enforce database unique constraints as a final line of defense.

Illustrative SQL concept:

``` sql
BEGIN;

SELECT *
FROM orders
WHERE id = $1
FOR UPDATE;

SELECT *
FROM riders
WHERE id = $2
FOR UPDATE;

-- Recheck order is READY and has no active assignment.
-- Recheck rider is fresh, eligible, and has capacity.
-- Insert pending offer.
-- Insert capacity reservation.

COMMIT;
```

Do not copy this illustrative snippet blindly: implement the equivalent
transaction using the chosen Prisma/SQL approach and verify the
generated locking behavior. If Prisma does not expose the needed locking
operation cleanly, use parameterized raw SQL inside a Prisma
transaction.

Database constraints should include:

-   At most one active assignment per order.
-   No duplicate active reservation for the same order/rider/offer.
-   Unique offer IDs.
-   Valid offer and assignment states.

### Offers and 30-second timeout

Create an offer with:

-   `offer_id`
-   `order_id`
-   `rider_id`
-   `status = PENDING`
-   `created_at`
-   `expires_at = created_at + 30 seconds`

Enqueue a BullMQ delayed timeout job. The timeout worker must still
verify the database state and expiry; delayed jobs are not guaranteed to
run at the exact deadline.

### Rider acceptance

Required endpoint:

`POST /api/riders/:id/offers/:offerId/accept`

Inside a transaction, verify:

-   Authenticated rider matches `:id`.
-   Offer belongs to that rider.
-   Offer is still `PENDING`.
-   Database current time is not later than `expires_at`.
-   Order is still READY and awaiting assignment.
-   Reservation is still valid.
-   Rider has capacity.
-   No other active assignment exists for the order.

Then atomically:

-   Mark offer ACCEPTED.
-   Convert pending reservation into active delivery load.
-   Create the assignment.
-   Mark the order's assignment state appropriately without skipping the
    order lifecycle.
-   Invalidate or expire other pending offers for that order.
-   Insert tracking/assignment outbox events.

If the offer has expired, reject it with `410 Gone` or a consistent
conflict response. The acceptance path must check expiry even if the
timeout worker has not run yet.

### Timeout and next rider

When an offer expires:

1.  Lock the relevant order and offer.
2.  Check that the offer is still pending and actually expired.
3.  If already accepted or invalidated, do nothing.
4.  Mark it EXPIRED.
5.  Release its capacity reservation.
6.  Confirm that the order remains READY and unassigned.
7.  Enqueue/continue dispatch to the next eligible rider.
8.  If no rider is available, leave the order safely unassigned and
    retry according to a bounded backoff policy.

A timeout worker must never undo an accepted assignment.

### Parallel dispatch

Multiple dispatch jobs for the same order must be safe. Use database
locking and uniqueness constraints to ensure only one valid
pending/accepted offer path can win. A duplicate queue job should be
harmless.

------------------------------------------------------------------------

## 9. Live tracking and ETA (M5)

Required endpoint:

`GET /api/orders/:id/track`

Use SSE (`text/event-stream`).

The customer must be authorized to track only their own order, except
for explicitly authorized admin access.

### Event examples

``` text
event: order.snapshot
data: {"order_id":"order_101","status":"PICKED_UP","rider":{"lat":23.2599,"lng":77.4126},"eta_minutes":8}

event: rider.location
data: {"lat":23.2599,"lng":77.4126,"eta_minutes":8}

event: order.status
data: {"status":"DELIVERED"}
```

### Flow

1.  Rider posts a location ping.
2.  Backend updates Redis GEO and last-seen.
3.  Backend publishes an event to the tracking event channel for the
    rider's active order.
4.  SSE gateway sends it to connected authorized customers.
5.  Customer receives current location, status, and ETA.

### Required SSE behavior

-   Send an initial snapshot immediately after connection.
-   Set correct SSE headers.
-   Send periodic heartbeat comments/events.
-   Support reconnects with event IDs where practical.
-   Clean up disconnected clients.
-   Avoid leaking events across customers/orders.
-   Publish status changes as well as location updates.
-   Use Redis Pub/Sub or another shared event mechanism if API instances
    can scale horizontally. An in-memory subscriber registry is
    acceptable only for a single-instance development deployment.

### ETA

Start with a simple, clearly documented approximation:

``` text
ETA minutes = remaining distance / estimated speed
```

For example, 2 km at an estimated 15 km/h is approximately 8 minutes.

Use a sensible minimum speed/fallback and a configurable buffer. Do not
divide by zero or return a nonsensical ETA when location is missing or
stale.

Haversine/straight-line distance is acceptable for an initial
implementation, but clearly label it as an approximation. A road-network
routing provider can improve accuracy later.

Do not invent ETA if the data is insufficient. Return `null` or an
explicit unavailable indicator.

------------------------------------------------------------------------

## 10. Payment webhook (M6)

Required endpoint:

`POST /api/payments/webhook`

Required secret:

``` text
PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test
```

Required request body:

``` json
{
  "id": "evt_101",
  "type": "payment.succeeded",
  "data": {
    "order_id": "order_101",
    "amount": 499
  }
}
```

Required header format:

``` text
X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256>
```

Signature input:

``` text
<t>.<raw request body>
```

Signature algorithm:

``` text
HMAC-SHA256(secret, "<t>.<raw body>")
```

### Critical raw-body requirement

Capture the raw request bytes before JSON parsing for this endpoint. Do
not parse JSON and serialize it again to calculate the signature:
whitespace and property ordering can change the bytes and invalidate
verification.

### Verification and processing

1.  Parse the timestamp and `v1` signature.
2.  Reject missing or malformed fields.
3.  Enforce a configurable timestamp tolerance to prevent replay with
    stale signed requests.
4.  Calculate HMAC-SHA256 using the exact raw body.
5.  Compare signatures with a constant-time comparison.
6.  Parse and validate the JSON body only after signature verification.
7.  Check event type.
8.  Verify the order exists and the amount matches the expected
    amount/currency representation.
9.  Insert the webhook event using a unique event ID.
10. Update payment state and record the successful payment atomically.
11. Make the order eligible for restaurant acceptance according to the
    order lifecycle.
12. Return success for a duplicate already-processed event without
    repeating side effects.

Do not accept a payment event for a different order or an incorrect
amount. A signed event can still be semantically invalid.

### Replay and idempotency

-   Unique constraint on provider event ID.
-   Store processed timestamp and event outcome.
-   A duplicate event must not create another payment or duplicate order
    transition.
-   Stale timestamp must be rejected.
-   A valid signature alone does not mean the event is new.

------------------------------------------------------------------------

## 11. AI customer support and delay classification (M7)

Required endpoint:

`POST /api/support/ask`

Example:

``` json
{
  "question": "Where is my order?"
}
```

The endpoint must answer questions such as:

-   "Where is my order?"
-   "Why is it late?"

Answers must be grounded in real order data obtained through backend
tools. Never let the model invent an order status, rider, location,
payment state, or ETA.

### Recommended tool-calling design

Expose a small set of restricted backend tools:

  -----------------------------------------------------------------------
  Tool                                Responsibility
  ----------------------------------- -----------------------------------
  `get_order_status`                  Read actual order status and
                                      relevant timestamps

  `get_rider_location`                Read latest rider location and
                                      freshness

  `calculate_order_eta`               Calculate ETA from actual location
                                      data

  `get_delay_information`             Retrieve evidence for delay
                                      classification
  -----------------------------------------------------------------------

Flow:

``` text
Customer question
       |
       v
Support API (authenticate customer and resolve order ownership)
       |
       v
LLM chooses an allowed tool
       |
       v
Backend tool reads PostgreSQL / Redis
       |
       v
Structured factual result
       |
       v
LLM writes a concise grounded answer
```

Security requirements:

-   Resolve the order from authenticated customer context or validate
    ownership explicitly.
-   Do not let the model choose arbitrary customer/order IDs without
    authorization checks.
-   Do not expose unrestricted SQL, shell, or database access to the
    LLM.
-   Validate tool arguments.
-   Treat tool results as the only source of operational facts.
-   If data is missing or stale, say so rather than guessing.
-   If no LLM provider is configured, return a safe deterministic
    response based on actual data; do not fabricate an answer.

### Delay classification

Classify delays using evidence from timestamps and system state.
Suggested labels:

-   `RESTAURANT_PREPARATION_DELAY`
-   `RIDER_UNAVAILABLE`
-   `RIDER_ASSIGNMENT_DELAY`
-   `TRAFFIC_DELAY`
-   `RIDER_LOCATION_STALE`
-   `PAYMENT_DELAY`
-   `UNKNOWN`

Start with deterministic rules. An LLM may summarize or classify
supplied evidence, but must not claim a cause unsupported by the
evidence. Return the category, supporting facts, and confidence/unknown
state where appropriate.

------------------------------------------------------------------------

## 12. Database model guidance

Use PostgreSQL with Prisma Client for JavaScript. Adjust exact field
names and normalization as needed, but preserve the business concepts.

  -----------------------------------------------------------------------
  Table                   Important fields        Purpose
  ----------------------- ----------------------- -----------------------
  `users`                 id, email,              Authentication
                          password_hash, role     

  `restaurants`           id, user_id, name, lat, Restaurant identity and
                          lng                     location

  `riders`                id, user_id, capacity,  Rider capacity and
                          active                  eligibility

  `customers`             id, user_id             Customer profile if
                                                  separated from users

  `orders`                id, customer_id,        Durable order
                          restaurant_id, status,  
                          total                   

  `order_items`           id, order_id, item_id,  Order contents and
                          quantity, unit_price    price snapshot

  `payments`              id, order_id, amount,   Payment state
                          status,                 
                          provider_reference      

  `webhook_events`        event_id, processed_at, Webhook deduplication
                          outcome                 

  `rider_offers`          id, order_id, rider_id, Offer lifecycle
                          status, expires_at      

  `rider_reservations`    id, order_id, rider_id, Capacity reservation
                          offer_id, status        

  `assignments`           id, order_id, rider_id, Confirmed delivery
                          status                  

  `idempotency_keys`      customer_id, key,       Order request
                          payload_hash, order_id  deduplication

  `outbox_events`         id, event_type,         Reliable event
                          payload, published_at   publication
  -----------------------------------------------------------------------

Current rider location should primarily live in Redis GEO with last-seen
metadata. A `rider_locations` history table is optional; if implemented,
write samples asynchronously rather than synchronously for every ping.

### Important constraints and indexes

-   Unique `(customer_id, idempotency_key)`.
-   Unique webhook event ID.
-   At most one active assignment per order.
-   Appropriate unique constraints for active offers/reservations.
-   Foreign keys for ownership and relationships.
-   Check constraints for positive totals, valid capacities, and valid
    numeric fields.
-   Index orders by customer/status/created time as appropriate.
-   Index offers by rider/status/expiry and order/status.
-   Index outbox events by publication status/creation time.

Example PostgreSQL partial unique index:

``` sql
CREATE UNIQUE INDEX one_active_assignment_per_order
ON assignments(order_id)
WHERE status = 'ACTIVE';
```

Use database constraints as well as application validation. Application
checks alone are not enough for concurrency safety.

------------------------------------------------------------------------

## 13. Exact required API contract

Do not rename or change the HTTP methods of these paths.

  ------------------------------------------------------------------------------------------
  Method                  Path                                       Purpose
  ----------------------- ------------------------------------------ -----------------------
  `POST`                  `/api/orders`                              Create an idempotent
                                                                     order

  `POST`                  `/api/orders/:id/status`                   Request a legal
                                                                     order-state transition

  `POST`                  `/api/riders/:id/location`                 Ingest rider location

  `POST`                  `/api/riders/:id/offers/:offerId/accept`   Accept a rider offer

  `GET`                   `/api/orders/:id`                          Retrieve an order

  `GET`                   `/api/orders/:id/track`                    SSE live tracking

  `POST`                  `/api/support/ask`                         Grounded AI support

  `POST`                  `/api/payments/webhook`                    Verify and process
                                                                     payment webhook

  `POST`                  `/api/eval/actors`                         Evaluation actor
                                                                     creation; gated by
                                                                     environment flag

  `GET`                   `/api/riders/:id/offers`                   Return offers for
                                                                     authenticated rider
  ------------------------------------------------------------------------------------------

### Consistent error format

All application errors should use one envelope:

``` json
{
  "error": {
    "code": "ORDER_ALREADY_ASSIGNED",
    "message": "This order has already been assigned.",
    "details": {}
  }
}
```

Suggested HTTP statuses:

-   `400` --- malformed request.
-   `401` --- authentication required or invalid.
-   `403` --- insufficient permission.
-   `404` --- resource not found.
-   `409` --- state conflict or idempotency key reused with different
    payload.
-   `410` --- offer expired.
-   `422` --- business validation failure.
-   `429` --- rate limit exceeded.
-   `500` --- unexpected internal error.

Do not leak stack traces, secrets, SQL, or internal exception details to
clients.

### Order response shape

Every order JSON response must include at least:

``` json
{
  "id": "order_101",
  "status": "READY",
  "total": 499
}
```

Additional fields are allowed, but these exact fields must exist.

------------------------------------------------------------------------

## 14. Evaluation hooks --- exact requirements

These hooks are used by automated tests. Preserve their exact paths,
methods, and response field names.

### 14.1 Actor creation

`POST /api/eval/actors`

Enable only when an environment flag is set, for example:

``` env
ENABLE_EVAL_ENDPOINTS=true
```

Request:

``` json
{
  "riders": 2,
  "restaurants": 1,
  "customers": 2,
  "near": {
    "lat": 23.2599,
    "lng": 77.4126
  },
  "rider_capacity": 2
}
```

Required response shape:

``` json
{
  "riders": [
    {
      "id": "rider_1",
      "token": "jwt_token",
      "capacity": 2
    }
  ],
  "restaurants": [
    {
      "id": "restaurant_1",
      "token": "jwt_token"
    }
  ],
  "customers": [
    {
      "id": "customer_1",
      "token": "jwt_token"
    }
  ]
}
```

The arrays must contain the requested number of actual database-backed
actors. Generate usable JWTs. Initialize rider positions around the
supplied `near.lat` / `near.lng` coordinates and set the requested
capacity. Actors must be immediately usable by subsequent tests.

Do not require a frontend or manual signup for evaluation actors.

### 14.2 Rider offers

`GET /api/riders/:id/offers`

Required response shape:

``` json
{
  "offers": [
    {
      "offer_id": "offer_101",
      "order_id": "order_101"
    }
  ]
}
```

Return the authenticated rider's offers. Ensure authorization prevents
one rider from reading another rider's offers. Include the expected
fields exactly; extra fields should be avoided unless the contract
permits them.

### 14.3 Payment webhook

-   Path: `POST /api/payments/webhook`
-   Header: `X-Signature`
-   Secret: `whsec_aiopen_r2_test`
-   Body format: exactly as specified in Section 10.
-   Signature: HMAC-SHA256 over `<timestamp>.<raw body>`.

### 14.4 Order JSON

Every order response must contain `id`, `status`, and `total`.

------------------------------------------------------------------------

## 15. Testing requirements and scenarios

Use Jest or Vitest with Supertest. Use a real PostgreSQL and Redis test
environment for integration/concurrency tests where possible; mocks
alone cannot prove transaction and lock behavior.

### Unit tests

-   State transition validator.
-   Idempotency payload hash.
-   ETA calculation and missing/stale location behavior.
-   Haversine distance helper if used.
-   Webhook signature parsing and verification.
-   Delay classification rules.
-   Role and ownership checks.

### Integration tests

-   Customer creates an order.
-   Repeated idempotency key returns the same order.
-   Same idempotency key with different payload returns conflict.
-   Invalid state transition is rejected.
-   Payment webhook with valid signature succeeds.
-   Forged signature is rejected.
-   Stale timestamp is rejected.
-   Duplicate webhook event is processed once.
-   Rider location updates Redis GEO.
-   Rider silent for 60 seconds is excluded.
-   Restaurant READY transition creates an outbox event and dispatch
    job.
-   Rider can only view and accept their own offers.
-   Customer can only track their own order.
-   SSE initial snapshot and updates are emitted.

### Critical dispatch race tests (G1)

Test at least:

1.  Two workers dispatch the same order concurrently: at most one active
    assignment.
2.  Two orders target one rider with capacity 1: at most one
    reservation/active delivery.
3.  Rider accepts after offer expiry: rejected.
4.  Timeout job runs after acceptance: accepted assignment remains
    intact.
5.  Two simultaneous acceptance requests for the same offer: only one
    succeeds.
6.  Duplicate dispatch jobs: harmless and no duplicate active
    offer/assignment.
7.  Rider becomes stale between GEO search and reservation: reservation
    is rejected.
8.  Rider capacity is consumed between GEO search and reservation:
    reservation is rejected.
9.  No eligible riders: order remains READY and unassigned; retry is
    bounded and observable.
10. Multiple pending offers cannot exceed rider capacity.

The evaluation specifically checks 100 riders and 300 orders in two
minutes with zero double assignments. Verify database invariants after
the test; do not only count successful HTTP responses.

------------------------------------------------------------------------

## 16. Simulator (G2)

Create `simulator/simulate.js` that:

-   Creates or uses 100 riders.
-   Creates 200 orders.
-   Moves riders by periodically changing GPS coordinates.
-   Sends rider location pings at realistic intervals.
-   Simulates restaurant preparation and READY events.
-   Triggers concurrent dispatch.
-   Randomly accepts some offers and lets others expire.
-   Records assignment results, latency, failed offers, stale riders,
    and capacity violations.
-   Verifies no order has more than one active assignment.
-   Verifies no rider exceeds capacity.

The simulator should be configurable and repeatable. Avoid hardcoding
assumptions that only work on one machine.

------------------------------------------------------------------------

## 17. Bonus features

Only implement bonuses after all mandatory requirements work reliably.

### Rate limiting

Suggested initial limits (tune as appropriate):

  Endpoint         Example limit
  ---------------- --------------------
  Login            5 requests/minute
  Rider location   15 requests/minute
  Order creation   10 requests/minute
  Support          10 requests/minute

Use a shared Redis-backed limiter if running multiple API instances.

### Batching two orders on one route

Allow a rider with capacity 2 to carry two compatible orders. Ensure
reservations account for both orders and capacity is never exceeded.
Start with a simple compatibility rule, such as same restaurant or
nearby drop-off locations. Do not implement batching by weakening the
one-order/one-active-assignment invariant; the model must represent a
route/batch and its constituent orders correctly.

### Surge-aware assignment

Calculate a simple demand/supply indicator from READY unassigned orders
and eligible riders. Use it to adjust incentives or assignment priority.
Keep the initial dispatch policy understandable and deterministic.

------------------------------------------------------------------------

## 18. Deployment and configuration

Use Docker Compose locally with at least:

-   `api` --- Express HTTP API and SSE endpoint.
-   `worker` --- BullMQ consumers/outbox publisher (can be separate
    processes).
-   `postgres` --- durable database.
-   `redis` --- GEO, queue, and event infrastructure.

The worker must actually run in deployment. Merely defining queue code
without a running consumer is not sufficient.

For production-like deployment:

-   Deploy API and worker as separate processes/containers from the same
    codebase.
-   Use managed PostgreSQL and Redis where appropriate.
-   Configure health/readiness endpoints.
-   Run database migrations as part of deployment.
-   Keep secrets in environment variables/secret management.
-   Configure persistent storage/backups for PostgreSQL.
-   Ensure SSE and Redis Pub/Sub work across API replicas.
-   Log structured events with order IDs, offer IDs, rider IDs, and
    correlation IDs.
-   Do not log JWTs, passwords, webhook secrets, or full sensitive
    payment data.

### `.env.example`

Include documented placeholders for at least:

``` env
NODE_ENV=development
PORT=3000

DATABASE_URL=postgresql://postgres:postgres@localhost:5432/tomato_live
REDIS_URL=redis://localhost:6379

JWT_SECRET=replace_with_a_long_random_secret
JWT_EXPIRES_IN=1d

PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test
WEBHOOK_TOLERANCE_SECONDS=300

ENABLE_EVAL_ENDPOINTS=false

DISPATCH_RADIUS_KM=3
OFFER_TIMEOUT_SECONDS=30
RIDER_OFFLINE_SECONDS=60

# Optional AI provider configuration
AI_PROVIDER=
AI_API_KEY=
AI_MODEL=
```

Do not commit real secrets. The evaluation webhook secret is specified
by the assignment and must be configured on the deployment used for
evaluation.

------------------------------------------------------------------------

## 19. OpenAPI documentation

Expose Swagger UI at:

`GET /docs`

Document:

-   Every required endpoint and method.
-   JWT bearer security.
-   Role requirements.
-   Request and response schemas.
-   Idempotency-Key behavior.
-   Error response envelope.
-   Payment webhook signature format.
-   SSE event names and payloads.
-   Evaluation endpoint and its environment flag.
-   Rider offer lifecycle and expiry behavior.

The README must explain how to run the service, worker, migrations,
tests, simulator, and docs.

------------------------------------------------------------------------

## 20. Implementation roadmap

Implement in phases. Keep the application runnable after each phase.

### Phase 1 --- Foundation

-   [ ] Create the public GitHub repository after the assignment brief
    unlocks.
-   [ ] Initialize Node.js + JavaScript + Express.
-   [ ] Configure linting/formatting if useful.
-   [ ] Configure PostgreSQL and Redis with Docker Compose.
-   [ ] Configure Prisma Client for JavaScript.
-   [ ] Create initial schema and migrations.
-   [ ] Implement JWT authentication and role middleware.
-   [ ] Implement validation and common error handling.
-   [ ] Add `/docs`.

### Phase 2 --- Orders and payments

-   [ ] Implement order creation and server-side totals.
-   [ ] Implement Idempotency-Key handling with a unique constraint.
-   [ ] Implement the legal order state machine.
-   [ ] Implement raw-body webhook signature verification.
-   [ ] Implement timestamp tolerance and constant-time comparison.
-   [ ] Implement webhook event deduplication.
-   [ ] Implement transactional outbox.

### Phase 3 --- Rider location and dispatch

-   [ ] Implement rider location ingestion.
-   [ ] Configure Redis GEO.
-   [ ] Implement last-seen/offline behavior.
-   [ ] Implement BullMQ queues and running workers.
-   [ ] Implement nearby rider selection.
-   [ ] Implement atomic capacity reservation.
-   [ ] Implement offer creation and 30-second expiry.
-   [ ] Implement safe acceptance and timeout/retry.
-   [ ] Add dispatch concurrency integration tests.

### Phase 4 --- Realtime tracking

-   [ ] Implement authorized SSE endpoint.
-   [ ] Send initial order/rider snapshot.
-   [ ] Publish location and status events.
-   [ ] Implement ETA calculation and unavailable cases.
-   [ ] Add heartbeat, reconnect, and subscriber cleanup.
-   [ ] Support shared events across API instances if deployed
    horizontally.

### Phase 5 --- AI support

-   [ ] Implement restricted backend tools.
-   [ ] Ground order status answers in actual database data.
-   [ ] Ground location and ETA answers in current data.
-   [ ] Implement delay evidence retrieval and classification.
-   [ ] Add safe fallback when the AI provider is unavailable.
-   [ ] Test that missing data never results in fabricated claims.

### Phase 6 --- Evaluation, tests, and deployment

-   [ ] Implement exact evaluation actor hook.
-   [ ] Implement exact rider offers hook.
-   [ ] Verify exact order response fields.
-   [ ] Run webhook security tests.
-   [ ] Run dispatch race tests.
-   [ ] Build the 200-order/100-rider simulator.
-   [ ] Deploy API and worker.
-   [ ] Set required environment variables.
-   [ ] Verify `/docs` on deployment.
-   [ ] Write setup, architecture, test, and deployment instructions in
    README.
-   [ ] Ensure GitHub repository is public.

------------------------------------------------------------------------

## 21. Evaluation score and engineering priority

The mandatory evaluation is 100 points, with up to 30 additional bonus
points.

  Area                                     Points
  -------------------------------------- --------
  API design and auth                          10
  State machine and idempotency                15
  Location store                               10
  Dispatch under concurrency                   20
  Realtime tracking and ETA                    15
  Payment webhook                              10
  AI support                                   10
  Engineering: tests, deployment, docs         10
  Bonus                                       +30

Prioritize correctness in this order:

1.  Dispatch concurrency and capacity safety.
2.  Order state machine and idempotency.
3.  Rider location and offline detection.
4.  Payment webhook security and deduplication.
5.  Realtime tracking and ETA.
6.  Authentication and API contract.
7.  AI support grounded in real data.
8.  Tests, deployment, docs, and simulator.
9.  Bonus features only after mandatory functionality is stable.

Every mandatory M1--M7 requirement must still be implemented. Priority
is about implementation attention, not permission to omit requirements.

------------------------------------------------------------------------

## 22. Walkthrough questions --- prepare these explanations

### Q1. How do you prevent double assignment?

Expected explanation:

"PostgreSQL is the source of truth. During dispatch, I lock the order
and candidate rider rows, recheck their eligibility inside the
transaction, reserve rider capacity, and create the offer atomically.
Database uniqueness constraints prevent multiple active assignments for
the same order. Duplicate queue jobs are safe because the transaction
rechecks the current state."

### Q2. What happens if a rider accepts after timeout?

Expected explanation:

"Every offer has a database-backed expiry timestamp. The acceptance
transaction checks the current database time against that expiry and
verifies the offer is still pending. If it has expired, acceptance is
rejected even if the delayed timeout worker has not executed yet. The
timeout worker also checks current state before releasing the
reservation and redispatching, so it cannot undo an accepted
assignment."

### Q3. How do location writes scale?

Expected explanation:

"Location ingestion updates Redis GEO and last-seen metadata rather than
synchronously writing every five-second ping to PostgreSQL. Dispatch
uses GEO to find nearby candidates and checks freshness before
reservation. Historical location data, if required, can be sampled and
persisted asynchronously."

### Other questions to prepare

-   Why use a queue instead of dispatching inside the HTTP request?
-   Why is PostgreSQL the source of truth if Redis is used for GEO?
-   What happens if the API crashes after committing READY but before
    queue publication?
-   Why is the transactional outbox useful?
-   How do you stop multiple pending offers from exceeding rider
    capacity?
-   What happens if Redis contains a rider whose database reservation is
    already full?
-   How do you handle duplicate webhook delivery?
-   Why must the webhook use the raw body?
-   How do SSE clients reconnect?
-   What happens if a rider's location is stale?
-   How do you prevent one customer from tracking another customer's
    order?
-   What happens when no eligible rider is available?

------------------------------------------------------------------------

## 23. Non-negotiable implementation rules for the AI coding agent

1.  **Use JavaScript and Node.js only.** Do not use TypeScript.
2.  Preserve all exact required API paths, HTTP methods, test-hook
    paths, field names, and webhook signature format.
3.  Do not implement dispatch synchronously inside an HTTP request.
4.  Do not use in-memory booleans as the authority for rider capacity or
    assignment.
5.  PostgreSQL is the source of truth for durable business state.
6.  Use transactions, row locks, and database constraints for
    concurrency safety.
7.  Check offer expiry during acceptance, not only in the timeout
    worker.
8.  A pending offer reserves rider capacity.
9.  Every duplicate/retried operation must be safe and idempotent where
    required.
10. Verify payment signatures using the exact raw request body.
11. Verify webhook timestamp freshness and deduplicate event IDs.
12. Never let AI support invent facts. Tool results are authoritative.
13. Enforce authentication, role authorization, and resource ownership.
14. Use consistent error responses.
15. Do not claim a feature is implemented until it exists and has been
    tested.
16. Do not silently skip a requirement. If blocked, explain the blocker
    and propose the smallest safe alternative.
17. Keep the app runnable after each implementation phase.
18. Add tests for business invariants, especially dispatch races.
19. Keep secrets out of source control.
20. Do not add unnecessary technologies or split the system into
    microservices.

------------------------------------------------------------------------

## 24. Definition of done

The project is not complete merely because the server starts.

The assignment is ready for evaluation when:

-   All required API routes exist with exact methods and paths.
-   `/docs` is accessible and describes the contract.
-   JWT roles and ownership checks work.
-   Orders use a strict state machine.
-   Order creation is idempotent under concurrent retries.
-   Payment webhooks validate raw-body HMAC signatures, timestamps,
    amounts, and duplicate events.
-   Rider pings update Redis GEO and stale riders are excluded.
-   READY orders enqueue asynchronous dispatch.
-   Multiple workers cannot double-assign an order.
-   Rider capacity is never exceeded, including pending offers.
-   Offers expire after 30 seconds and late acceptance is rejected.
-   Timeout processing safely releases reservations and retries.
-   Customers receive authorized SSE snapshots and updates.
-   ETA is based on real location data and handles missing/stale data.
-   AI support uses backend tools and never fabricates operational
    facts.
-   Delay classification is evidence-based.
-   Evaluation actor creation works when enabled.
-   Rider offers endpoint returns the exact expected shape.
-   Integration and concurrency tests pass.
-   The simulator can exercise the system.
-   API and worker are both deployed and running.
-   The GitHub repository is public.
-   README setup and deployment instructions are accurate.

**Build for correctness first, then performance, then bonus features.
The strongest submission is a reliable backend whose concurrency
guarantees can be demonstrated with tests and explained clearly during
the walkthrough.**
