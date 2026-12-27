const { hashCanonicalPayload } = require('../../src/utils/hash');
const { haversineDistanceKm, estimateEtaMinutes } = require('../../src/utils/geo');
const {
  computeSignature,
  verifyWebhookSignature,
} = require('../../src/modules/payments/payments.service');
const { classifyDelay, askGroqWithTools } = require('../../src/modules/support/support.service');

describe('Canonical payload hashing', () => {
  test('produces identical hash regardless of object key order', () => {
    const h1 = hashCanonicalPayload({ b: 2, a: 1, nested: { y: 2, x: 1 } });
    const h2 = hashCanonicalPayload({ nested: { x: 1, y: 2 }, a: 1, b: 2 });
    expect(h1).toBe(h2);
  });

  test('produces different hash for different payloads', () => {
    const h1 = hashCanonicalPayload({ item_id: 'a', quantity: 1 });
    const h2 = hashCanonicalPayload({ item_id: 'a', quantity: 2 });
    expect(h1).not.toBe(h2);
  });
});

describe('Geo and ETA helpers', () => {
  test('computes reasonable Haversine distance', () => {
    const d = haversineDistanceKm(23.2599, 77.4126, 23.2779, 77.4126);
    expect(d).toBeGreaterThan(1.9);
    expect(d).toBeLessThan(2.1);
  });

  test('returns null ETA when rider is stale or coords missing', () => {
    expect(
      estimateEtaMinutes({
        fromLat: 23.25,
        fromLng: 77.41,
        toLat: 23.27,
        toLng: 77.42,
        isStale: true,
      })
    ).toBeNull();

    expect(
      estimateEtaMinutes({
        fromLat: null,
        fromLng: 77.41,
        toLat: 23.27,
        toLng: 77.42,
      })
    ).toBeNull();
  });

  test('computes positive ETA for fresh rider', () => {
    const eta = estimateEtaMinutes({
      fromLat: 23.2599,
      fromLng: 77.4126,
      toLat: 23.2779,
      toLng: 77.4126,
      speedKmh: 15,
      bufferMinutes: 0,
    });
    expect(eta).toBe(9);
  });
});

describe('Payment webhook HMAC verification', () => {
  const secret = 'whsec_aiopen_r2_test';
  const rawBody = Buffer.from('{"id":"evt_1","type":"payment.succeeded","data":{"order_id":"o1","amount":499}}');

  test('accepts valid fresh signature', () => {
    const ts = Math.floor(Date.now() / 1000);
    const sig = computeSignature(secret, ts, rawBody);
    const res = verifyWebhookSignature({
      rawBody,
      signatureHeader: `t=${ts},v1=${sig}`,
      secret,
      nowUnixSeconds: ts + 5,
    });
    expect(res.valid).toBe(true);
  });

  test('rejects forged signature', () => {
    const ts = Math.floor(Date.now() / 1000);
    const res = verifyWebhookSignature({
      rawBody,
      signatureHeader: `t=${ts},v1=${'a'.repeat(64)}`,
      secret,
      nowUnixSeconds: ts,
    });
    expect(res.valid).toBe(false);
    expect(res.reason).toBe('INVALID_SIGNATURE');
  });

  test('rejects stale timestamp', () => {
    const ts = Math.floor(Date.now() / 1000) - 600;
    const sig = computeSignature(secret, ts, rawBody);
    const res = verifyWebhookSignature({
      rawBody,
      signatureHeader: `t=${ts},v1=${sig}`,
      secret,
      toleranceSeconds: 300,
    });
    expect(res.valid).toBe(false);
    expect(res.reason).toBe('STALE_TIMESTAMP');
  });
});

describe('Delay classifier', () => {
  test('classifies RIDER_UNAVAILABLE when dispatch recorded NO_ELIGIBLE_RIDER', () => {
    const result = classifyDelay({
      order: {
        status: 'READY',
        assignedRiderId: null,
        lastDispatchError: 'NO_ELIGIBLE_RIDER',
        dispatchAttempts: 3,
      },
      riderLocation: null,
      offers: [],
    });
    expect(result.category).toBe('RIDER_UNAVAILABLE');
    expect(result.delayed).toBe(true);
  });

  test('classifies RIDER_LOCATION_STALE when rider location is stale', () => {
    const result = classifyDelay({
      order: { status: 'PICKED_UP', assignedRiderId: 'r1' },
      riderLocation: { is_stale: true, age_seconds: 120 },
      offers: [],
    });
    expect(result.category).toBe('RIDER_LOCATION_STALE');
  });
});

describe('Groq AI support tool-calling', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  test('executes Groq tool-calling loop using backend tool facts', async () => {
    let callCount = 0;
    global.fetch = jest.fn(async () => {
      callCount += 1;
      if (callCount === 1) {
        return {
          ok: true,
          json: async () => ({
            choices: [
              {
                message: {
                  role: 'assistant',
                  tool_calls: [
                    {
                      id: 'tc_1',
                      type: 'function',
                      function: { name: 'get_order_status', arguments: '{}' },
                    },
                  ],
                },
              },
            ],
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          choices: [
            {
              message: {
                role: 'assistant',
                content: 'Order o_1 is READY and waiting for rider pickup.',
              },
            },
          ],
        }),
      };
    });

    const result = await askGroqWithTools({
      question: 'Where is my order?',
      order: { id: 'o_1', status: 'READY', paymentStatus: 'SUCCEEDED' },
      riderLocation: null,
      etaInfo: { eta_minutes: null, reason: 'No rider location is currently available.' },
      delayInfo: { category: 'UNKNOWN', facts: [] },
    });

    expect(callCount).toBe(2);
    expect(result.answer).toContain('Order o_1 is READY');
    expect(result.sources).toEqual(['get_order_status']);
  });
});
