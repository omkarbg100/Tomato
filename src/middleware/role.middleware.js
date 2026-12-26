const { errors } = require('../utils/errors');

function requireRoles(...allowedRoles) {
  return (req, _res, next) => {
    if (!req.user) {
      return next(errors.unauthorized());
    }
    if (!allowedRoles.includes(req.user.role)) {
      return next(
        errors.forbidden(
          `Role '${req.user.role}' is not permitted to perform this action.`
        )
      );
    }
    return next();
  };
}

module.exports = requireRoles;
