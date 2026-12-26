const { AppError } = require('../utils/errors');
const logger = require('../utils/logger');

function notFoundHandler(req, res) {
  return res.status(404).json({
    error: {
      code: 'ROUTE_NOT_FOUND',
      message: `Route ${req.method} ${req.originalUrl} not found.`,
      details: {},
    },
  });
}

function errorHandler(err, req, res, _next) {
  if (err instanceof AppError) {
    return res.status(err.statusCode).json({
      error: {
        code: err.code,
        message: err.message,
        details: err.details || {},
      },
    });
  }

  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({
      error: {
        code: 'INVALID_JSON',
        message: 'Malformed JSON request body.',
        details: {},
      },
    });
  }

  logger.error('Unhandled API error', {
    method: req.method,
    path: req.originalUrl,
    error: err && err.message,
    stack: process.env.NODE_ENV !== 'production' ? err && err.stack : undefined,
  });

  return res.status(500).json({
    error: {
      code: 'INTERNAL_ERROR',
      message: 'An unexpected internal error occurred.',
      details: {},
    },
  });
}

module.exports = {
  notFoundHandler,
  errorHandler,
};
