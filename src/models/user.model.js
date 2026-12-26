const mongoose = require('mongoose');
const { uuid, baseOptions } = require('./options');

const userSchema = new mongoose.Schema(
  {
    _id: { type: String, default: uuid },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    passwordHash: { type: String, required: true },
    role: { type: String, enum: ['customer', 'restaurant', 'rider', 'admin'], required: true },
    name: { type: String, default: null },
  },
  { ...baseOptions, collection: 'users' }
);

module.exports = mongoose.model('User', userSchema);
