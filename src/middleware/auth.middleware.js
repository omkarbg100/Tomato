const { verifyToken } = require('../utils/jwt');
const { errors } = require('../utils/errors');

function authMiddleware(req, _res, next) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) {
    return next(errors.unauthorized('Missing or malformed Authorization header.'));
  }

  const token = header.slice(7).trim();
  if (!token) {
    return next(errors.unauthorized('Bearer token is required.'));
  }

  try {
    const decoded = verifyToken(token);
    req.user = {
      id: decoded.sub,
      userId: decoded.userId || decoded.sub,
      role: decoded.role,
      actorId: decoded.actorId || decoded.sub,
      email: decoded.email,
    };
    return next();
  } catch (err) {
    if (err.name === 'TokenExpiredError') {
      return next(errors.unauthorized('Token has expired.', 'TOKEN_EXPIRED'));
    }
    return next(errors.unauthorized('Invalid authentication token.', 'INVALID_TOKEN'));
  }
}

module.exports = authMiddleware;
