class AppError extends Error {
  constructor(statusCode, code, message, details = {}) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    this.isOperational = true;
    Error.captureStackTrace(this, this.constructor);
  }
}

const errors = {
  badRequest: (message, code = 'BAD_REQUEST', details = {}) =>
    new AppError(400, code, message, details),
  unauthorized: (message = 'Authentication required.', code = 'UNAUTHORIZED', details = {}) =>
    new AppError(401, code, message, details),
  forbidden: (message = 'Insufficient permissions.', code = 'FORBIDDEN', details = {}) =>
    new AppError(403, code, message, details),
  notFound: (message = 'Resource not found.', code = 'NOT_FOUND', details = {}) =>
    new AppError(404, code, message, details),
  conflict: (message, code = 'CONFLICT', details = {}) =>
    new AppError(409, code, message, details),
  gone: (message, code = 'OFFER_EXPIRED', details = {}) =>
    new AppError(410, code, message, details),
  unprocessable: (message, code = 'VALIDATION_ERROR', details = {}) =>
    new AppError(422, code, message, details),
  internal: (message = 'An unexpected internal error occurred.') =>
    new AppError(500, 'INTERNAL_ERROR', message, {}),
};

module.exports = {
  AppError,
  errors,
};
