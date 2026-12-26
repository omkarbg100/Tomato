const bcrypt = require('bcryptjs');
const { User, Customer, Restaurant, Rider } = require('../../models');
const { signToken } = require('../../utils/jwt');
const { errors } = require('../../utils/errors');

async function registerUser({ email, password, role, name, lat, lng, capacity }) {
  const normalizedEmail = email.toLowerCase().trim();
  const existing = await User.findOne({ email: normalizedEmail }).lean();
  if (existing) {
    throw errors.conflict('Email is already registered.', 'EMAIL_EXISTS');
  }

  const passwordHash = await bcrypt.hash(password, 10);

  const user = await User.create({
    email: normalizedEmail,
    passwordHash,
    role,
    name: name || normalizedEmail.split('@')[0],
  });

  let actorId = user._id;

  if (role === 'customer') {
    const customer = await Customer.create({
      userId: user._id,
      lat: typeof lat === 'number' ? lat : null,
      lng: typeof lng === 'number' ? lng : null,
    });
    actorId = customer._id;
  } else if (role === 'restaurant') {
    const restaurant = await Restaurant.create({
      userId: user._id,
      name: name || 'Restaurant',
      lat: typeof lat === 'number' ? lat : 23.2599,
      lng: typeof lng === 'number' ? lng : 77.4126,
    });
    actorId = restaurant._id;
  } else if (role === 'rider') {
    const rider = await Rider.create({
      userId: user._id,
      capacity: typeof capacity === 'number' ? capacity : 2,
      reservedLoad: 0,
      active: true,
    });
    actorId = rider._id;
  }

  const token = signToken({
    sub: user._id,
    userId: user._id,
    actorId,
    role: user.role,
    email: user.email,
  });

  return {
    token,
    user: {
      id: user._id,
      actor_id: actorId,
      email: user.email,
      role: user.role,
      name: user.name,
    },
  };
}

async function loginUser({ email, password }) {
  const normalizedEmail = email.toLowerCase().trim();
  const user = await User.findOne({ email: normalizedEmail }).lean();
  if (!user) {
    throw errors.unauthorized('Invalid email or password.', 'INVALID_CREDENTIALS');
  }

  const valid = await bcrypt.compare(password, user.passwordHash);
  if (!valid) {
    throw errors.unauthorized('Invalid email or password.', 'INVALID_CREDENTIALS');
  }

  let actorId = user._id;
  if (user.role === 'customer') {
    const c = await Customer.findOne({ userId: user._id }).lean();
    if (c) actorId = c._id;
  } else if (user.role === 'restaurant') {
    const r = await Restaurant.findOne({ userId: user._id }).lean();
    if (r) actorId = r._id;
  } else if (user.role === 'rider') {
    const r = await Rider.findOne({ userId: user._id }).lean();
    if (r) actorId = r._id;
  }

  const token = signToken({
    sub: user._id,
    userId: user._id,
    actorId,
    role: user.role,
    email: user.email,
  });

  return {
    token,
    user: {
      id: user._id,
      actor_id: actorId,
      email: user.email,
      role: user.role,
      name: user.name,
    },
  };
}

module.exports = {
  registerUser,
  loginUser,
};
