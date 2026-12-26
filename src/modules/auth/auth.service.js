const bcrypt = require('bcryptjs');
const { prisma } = require('../../config/database');
const { signToken } = require('../../utils/jwt');
const { errors } = require('../../utils/errors');

async function registerUser({ email, password, role, name, lat, lng, capacity }) {
  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) {
    throw errors.conflict('Email is already registered.', 'EMAIL_EXISTS');
  }

  const passwordHash = await bcrypt.hash(password, 10);

  const result = await prisma.$transaction(async (tx) => {
    const user = await tx.user.create({
      data: {
        email,
        passwordHash,
        role,
        name: name || email.split('@')[0],
      },
    });

    let actorId = user.id;

    if (role === 'customer') {
      const customer = await tx.customer.create({
        data: {
          userId: user.id,
          lat: typeof lat === 'number' ? lat : null,
          lng: typeof lng === 'number' ? lng : null,
        },
      });
      actorId = customer.id;
    } else if (role === 'restaurant') {
      const restaurant = await tx.restaurant.create({
        data: {
          userId: user.id,
          name: name || 'Restaurant',
          lat: typeof lat === 'number' ? lat : 23.2599,
          lng: typeof lng === 'number' ? lng : 77.4126,
        },
      });
      actorId = restaurant.id;
    } else if (role === 'rider') {
      const rider = await tx.rider.create({
        data: {
          userId: user.id,
          capacity: typeof capacity === 'number' ? capacity : 2,
          active: true,
        },
      });
      actorId = rider.id;
    }

    return { user, actorId };
  });

  const token = signToken({
    sub: result.user.id,
    userId: result.user.id,
    actorId: result.actorId,
    role: result.user.role,
    email: result.user.email,
  });

  return {
    token,
    user: {
      id: result.user.id,
      actor_id: result.actorId,
      email: result.user.email,
      role: result.user.role,
      name: result.user.name,
    },
  };
}

async function loginUser({ email, password }) {
  const user = await prisma.user.findUnique({
    where: { email },
    include: {
      customer: true,
      restaurant: true,
      rider: true,
    },
  });

  if (!user) {
    throw errors.unauthorized('Invalid email or password.', 'INVALID_CREDENTIALS');
  }

  const valid = await bcrypt.compare(password, user.passwordHash);
  if (!valid) {
    throw errors.unauthorized('Invalid email or password.', 'INVALID_CREDENTIALS');
  }

  let actorId = user.id;
  if (user.role === 'customer' && user.customer) actorId = user.customer.id;
  if (user.role === 'restaurant' && user.restaurant) actorId = user.restaurant.id;
  if (user.role === 'rider' && user.rider) actorId = user.rider.id;

  const token = signToken({
    sub: user.id,
    userId: user.id,
    actorId,
    role: user.role,
    email: user.email,
  });

  return {
    token,
    user: {
      id: user.id,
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
