const { Order, Restaurant, RiderOffer } = require('../../models');
const { getRiderLocationSnapshot } = require('../locations/locations.service');
const { estimateEtaMinutes } = require('../../utils/geo');
const env = require('../../config/env');
const logger = require('../../utils/logger');

const DELAY_CATEGORY = {
  RESTAURANT_PREPARATION_DELAY: 'RESTAURANT_PREPARATION_DELAY',
  RIDER_UNAVAILABLE: 'RIDER_UNAVAILABLE',
  RIDER_ASSIGNMENT_DELAY: 'RIDER_ASSIGNMENT_DELAY',
  TRAFFIC_DELAY: 'TRAFFIC_DELAY',
  RIDER_LOCATION_STALE: 'RIDER_LOCATION_STALE',
  PAYMENT_DELAY: 'PAYMENT_DELAY',
  UNKNOWN: 'UNKNOWN',
};

function classifyDelay({ order, riderLocation, offers = [], now = new Date() }) {
  const facts = [];
  const nowMs = now.getTime();

  if (order.status === 'DELIVERED') {
    return {
      category: DELAY_CATEGORY.UNKNOWN,
      confidence: 'high',
      facts: ['Order is already delivered.'],
      delayed: false,
    };
  }
  if (order.status === 'CANCELLED') {
    return {
      category: DELAY_CATEGORY.UNKNOWN,
      confidence: 'high',
      facts: ['Order has been cancelled.'],
      delayed: false,
    };
  }

  if (order.status === 'PLACED' && order.paymentStatus !== 'SUCCEEDED') {
    const minutesWaiting = Math.round((nowMs - new Date(order.createdAt).getTime()) / 60000);
    if (minutesWaiting >= 2) {
      facts.push(`Payment status is ${order.paymentStatus} after ${minutesWaiting} minute(s).`);
      return {
        category: DELAY_CATEGORY.PAYMENT_DELAY,
        confidence: 'high',
        facts,
        delayed: true,
      };
    }
  }

  if (order.status === 'ACCEPTED' && order.acceptedAt) {
    const prepMinutes = Math.round((nowMs - new Date(order.acceptedAt).getTime()) / 60000);
    if (prepMinutes >= 15) {
      facts.push(`Order has been in ACCEPTED (preparing) state for ${prepMinutes} minute(s).`);
      return {
        category: DELAY_CATEGORY.RESTAURANT_PREPARATION_DELAY,
        confidence: 'high',
        facts,
        delayed: true,
      };
    }
  }

  if (order.status === 'READY' && !order.assignedRiderId) {
    const expiredOffers = offers.filter((o) => o.status === 'EXPIRED').length;
    const readyMinutes = order.readyAt
      ? Math.round((nowMs - new Date(order.readyAt).getTime()) / 60000)
      : 0;

    if (order.lastDispatchError === 'NO_ELIGIBLE_RIDER') {
      facts.push(
        `No eligible rider found during dispatch (${order.dispatchAttempts} attempt(s)).`
      );
      return {
        category: DELAY_CATEGORY.RIDER_UNAVAILABLE,
        confidence: 'high',
        facts,
        delayed: true,
      };
    }

    if (expiredOffers > 0 || readyMinutes >= 2) {
      facts.push(
        `Order has been READY for ${readyMinutes} minute(s) with no assigned rider (${expiredOffers} expired offer(s)).`
      );
      return {
        category: DELAY_CATEGORY.RIDER_ASSIGNMENT_DELAY,
        confidence: 'medium',
        facts,
        delayed: true,
      };
    }
  }

  if (order.assignedRiderId && riderLocation && riderLocation.is_stale) {
    facts.push(
      `Assigned rider location was last updated ${riderLocation.age_seconds} second(s) ago (stale threshold: ${env.RIDER_OFFLINE_SECONDS}s).`
    );
    return {
      category: DELAY_CATEGORY.RIDER_LOCATION_STALE,
      confidence: 'high',
      facts,
      delayed: true,
    };
  }

  if (
    order.status === 'PICKED_UP' &&
    riderLocation &&
    !riderLocation.is_stale &&
    riderLocation.speed !== null &&
    riderLocation.speed > 0 &&
    riderLocation.speed < 8
  ) {
    facts.push(`Rider speed is currently ${riderLocation.speed} km/h after pickup.`);
    return {
      category: DELAY_CATEGORY.TRAFFIC_DELAY,
      confidence: 'medium',
      facts,
      delayed: true,
    };
  }

  facts.push(`Order is currently ${order.status} with no strong delay indicator in recorded evidence.`);
  return {
    category: DELAY_CATEGORY.UNKNOWN,
    confidence: 'low',
    facts,
    delayed: false,
  };
}

async function getOrderStatusTool(orderId) {
  const order = await Order.findById(orderId).lean();
  if (!order) return null;
  const restaurant = await Restaurant.findById(order.restaurantId).lean();
  return { ...order, id: order._id, restaurant: restaurant || { lat: null, lng: null } };
}

async function getRiderLocationTool(riderId) {
  if (!riderId) return null;
  return getRiderLocationSnapshot(riderId);
}

async function calculateOrderEtaTool(order, riderLocation) {
  if (!order || !riderLocation || riderLocation.is_stale) {
    return {
      eta_minutes: null,
      reason: riderLocation
        ? 'Rider location is stale.'
        : 'No rider location is currently available.',
    };
  }

  const targetLat =
    order.status === 'READY'
      ? order.restaurant.lat
      : order.deliveryLat ?? order.restaurant.lat;
  const targetLng =
    order.status === 'READY'
      ? order.restaurant.lng
      : order.deliveryLng ?? order.restaurant.lng;

  const etaMinutes = estimateEtaMinutes({
    fromLat: riderLocation.lat,
    fromLng: riderLocation.lng,
    toLat: targetLat,
    toLng: targetLng,
    speedKmh:
      riderLocation.speed && riderLocation.speed >= 5
        ? riderLocation.speed
        : env.ESTIMATED_RIDER_SPEED_KMH,
    bufferMinutes: env.ETA_BUFFER_MINUTES,
    isStale: false,
  });

  return {
    eta_minutes: etaMinutes,
    method: 'straight_line_haversine_approximation',
  };
}

async function getDelayInformationTool(order) {
  const offers = await RiderOffer.find({ orderId: order.id }).lean();
  const riderLocation = await getRiderLocationTool(order.assignedRiderId);
  return classifyDelay({ order, riderLocation, offers });
}

const GROQ_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'get_order_status',
      description: 'Read actual order status, payment status, and timestamps for the customer order.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_rider_location',
      description: 'Read latest rider GPS coordinates and freshness/staleness.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'calculate_order_eta',
      description: 'Calculate ETA in minutes from actual rider location data.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_delay_information',
      description: 'Retrieve evidence-based delay classification and supporting facts.',
      parameters: { type: 'object', properties: {} },
    },
  },
];

async function askGroqWithTools({ question, order, riderLocation, etaInfo, delayInfo }) {
  const toolResults = {
    get_order_status: {
      order_id: order.id,
      status: order.status,
      payment_status: order.paymentStatus,
      assigned_rider_id: order.assignedRiderId || null,
      created_at: order.createdAt,
      accepted_at: order.acceptedAt,
      ready_at: order.readyAt,
      picked_up_at: order.pickedUpAt,
      delivered_at: order.deliveredAt,
    },
    get_rider_location: riderLocation || { available: false, reason: 'No rider location available.' },
    calculate_order_eta: etaInfo,
    get_delay_information: delayInfo,
  };

  const messages = [
    {
      role: 'system',
      content:
        'You are Tomato Live customer support. Answer concisely using ONLY facts returned by the provided tools. Never invent order status, rider location, or ETA. If data is missing or stale, say so clearly.',
    },
    { role: 'user', content: question },
  ];

  const calledTools = new Set();

  for (let round = 0; round < 3; round++) {
    const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.AI_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: env.AI_MODEL || 'openai/gpt-oss-20b',
        messages,
        ...(round < 2 ? { tools: GROQ_TOOLS, tool_choice: 'auto' } : {}),
        temperature: 0.1,
        max_tokens: 1024,
      }),
    });

    if (!response.ok) {
      const errBody = await response.text().catch(() => '');
      throw new Error(`Groq API returned HTTP ${response.status}: ${errBody.slice(0, 200)}`);
    }

    const data = await response.json();
    const choice = data.choices && data.choices[0] && data.choices[0].message;
    if (!choice) {
      throw new Error('Empty response from Groq API');
    }

    if (choice.tool_calls && choice.tool_calls.length > 0) {
      messages.push({
        role: 'assistant',
        content: choice.content || null,
        tool_calls: choice.tool_calls,
      });
      for (const tc of choice.tool_calls) {
        const name = tc.function && tc.function.name;
        const result = toolResults[name] || { error: `Unknown tool: ${name}` };
        if (toolResults[name]) calledTools.add(name);
        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: JSON.stringify(result),
        });
      }
      continue;
    }

    if (choice.content && choice.content.trim()) {
      return {
        answer: choice.content.trim(),
        sources: calledTools.size > 0 ? [...calledTools] : Object.keys(toolResults),
      };
    }
  }

  throw new Error('Groq did not produce a final answer');
}

function buildDeterministicAnswer({ question, order, riderLocation, etaInfo, delayInfo }) {
  const lowerQ = String(question || '').toLowerCase();
  const askingWhyLate =
    lowerQ.includes('late') || lowerQ.includes('delay') || lowerQ.includes('why');

  if (askingWhyLate) {
    let answer = `Order ${order.id} is currently ${order.status}. Delay classification: ${delayInfo.category}. ${delayInfo.facts.join(' ')}`;
    if (etaInfo.eta_minutes !== null) {
      answer += ` Estimated arrival time is approximately ${etaInfo.eta_minutes} minute(s).`;
    } else {
      answer += ` ETA is currently unavailable (${etaInfo.reason}).`;
    }
    return answer;
  }

  let answer = `Order ${order.id} is currently ${order.status}. Payment status: ${order.paymentStatus}.`;
  if (order.assignedRiderId) {
    if (riderLocation && !riderLocation.is_stale) {
      answer += ` Your rider is assigned and last seen ${riderLocation.age_seconds}s ago at (${riderLocation.lat.toFixed(4)}, ${riderLocation.lng.toFixed(4)}).`;
      if (etaInfo.eta_minutes !== null) {
        answer += ` Estimated arrival time: ~${etaInfo.eta_minutes} minute(s) (straight-line approximation).`;
      }
    } else {
      answer += ' Your rider is assigned, but live location is currently missing or stale.';
    }
  } else if (order.status === 'READY') {
    answer += ' No rider has been assigned yet; dispatch is in progress.';
  }
  return answer;
}

async function answerSupportQuestion({ question, orderId, user }) {
  let resolvedOrderId = orderId;
  if (!resolvedOrderId) {
    const query = user.role === 'customer' ? { customerId: user.actorId } : {};
    const latest = await Order.findOne(query).sort({ createdAt: -1 }).lean();
    if (!latest) {
      return {
        answer: 'I could not find any order associated with your account.',
        order_id: null,
        status: null,
        eta_minutes: null,
        delay: { category: DELAY_CATEGORY.UNKNOWN, facts: [] },
        sources: [],
      };
    }
    resolvedOrderId = latest._id;
  }

  const ownership = await Order.findById(resolvedOrderId).lean();
  if (!ownership) {
    return {
      answer: 'I could not find that order.',
      order_id: resolvedOrderId,
      status: null,
      eta_minutes: null,
      delay: { category: DELAY_CATEGORY.UNKNOWN, facts: [] },
      sources: [],
    };
  }
  if (user.role === 'customer' && ownership.customerId !== user.actorId) {
    return {
      answer: 'You do not have permission to access information about that order.',
      order_id: resolvedOrderId,
      status: null,
      eta_minutes: null,
      delay: { category: DELAY_CATEGORY.UNKNOWN, facts: [] },
      sources: [],
    };
  }

  const order = await getOrderStatusTool(resolvedOrderId);
  const riderLocation = await getRiderLocationTool(order.assignedRiderId);
  const etaInfo = await calculateOrderEtaTool(order, riderLocation);
  const delayInfo = await getDelayInformationTool(order);

  const defaultSources = [
    'get_order_status',
    'get_rider_location',
    'calculate_order_eta',
    'get_delay_information',
  ];

  let answer;
  let sources = defaultSources;
  let provider = 'deterministic_fallback';

  if (env.AI_PROVIDER === 'groq' && env.AI_API_KEY) {
    try {
      const groqResult = await askGroqWithTools({
        question,
        order,
        riderLocation,
        etaInfo,
        delayInfo,
      });
      answer = groqResult.answer;
      sources = groqResult.sources;
      provider = 'groq';
    } catch (err) {
      logger.warn('Groq support call failed; using deterministic fallback', {
        orderId: order.id,
        error: err.message,
      });
      answer = buildDeterministicAnswer({
        question,
        order,
        riderLocation,
        etaInfo,
        delayInfo,
      });
    }
  } else {
    answer = buildDeterministicAnswer({
      question,
      order,
      riderLocation,
      etaInfo,
      delayInfo,
    });
  }

  return {
    answer,
    order_id: order.id,
    status: order.status,
    payment_status: order.paymentStatus,
    rider_location: riderLocation,
    eta_minutes: etaInfo.eta_minutes,
    delay: delayInfo,
    sources,
    grounded: true,
    provider,
  };
}

module.exports = {
  DELAY_CATEGORY,
  classifyDelay,
  askGroqWithTools,
  answerSupportQuestion,
  getOrderStatusTool,
  getRiderLocationTool,
  calculateOrderEtaTool,
  getDelayInformationTool,
};
