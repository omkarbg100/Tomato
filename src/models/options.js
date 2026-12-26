const crypto = require('crypto');

const uuid = () => crypto.randomUUID();

const baseOptions = {
  timestamps: true,
  versionKey: false,
  toJSON: {
    virtuals: true,
    transform: (_doc, ret) => {
      ret.id = ret._id;
      return ret;
    },
  },
};

module.exports = {
  uuid,
  baseOptions,
};
