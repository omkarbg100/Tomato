const mongoose = require('mongoose');
const env = require('./env');
const logger = require('../utils/logger');

let isConnected = false;

async function connectDatabase() {
  if (isConnected && mongoose.connection.readyState === 1) {
    return mongoose.connection;
  }

  await mongoose.connect(env.MONGODB_URI, {
    serverSelectionTimeoutMS: 10000,
  });

  // Ensure all schema indexes (including partial unique indexes) exist
  const models = require('../models');
  await Promise.all(
    Object.values(models).map((model) =>
      model.createIndexes().catch((err) => {
        logger.warn('Index sync warning', {
          model: model.modelName,
          error: err.message,
        });
      })
    )
  );

  isConnected = true;
  logger.info('Connected to MongoDB');
  return mongoose.connection;
}

async function disconnectDatabase() {
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
  isConnected = false;
}

function isDatabaseReady() {
  return mongoose.connection.readyState === 1;
}

module.exports = {
  mongoose,
  connectDatabase,
  disconnectDatabase,
  isDatabaseReady,
};
