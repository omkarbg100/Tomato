const { errors } = require('../utils/errors');

function validate(schema, source = 'body') {
  return (req, _res, next) => {
    const result = schema.safeParse(req[source]);
    if (!result.success) {
      return next(
        errors.badRequest('Request validation failed.', 'VALIDATION_ERROR', {
          issues: result.error.issues.map((issue) => ({
            path: issue.path.join('.'),
            message: issue.message,
          })),
        })
      );
    }
    req[source] = result.data;
    return next();
  };
}

module.exports = validate;
