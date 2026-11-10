const mongoose = require('mongoose');

const tripSchema = new mongoose.Schema({
  driverId: { type: String, required: true },
  riderId: { type: String, required: true },
  status: { type: String, enum: ['assigned', 'ongoing', 'completed', 'cancelled'], default: 'assigned' },
  startLocation: { lat: Number, lng: Number },
  endLocation: { lat: Number, lng: Number },
}, { timestamps: true });

// Database-level guarantee, independent of Redis locks/TTLs: a driver or a rider
// can have at most ONE active trip. Partial unique indexes only constrain
// documents whose status is active, so history (completed/cancelled) is unlimited.
// Needs MongoDB 6.0+ for $in in partialFilterExpression (you run mongo:7 / Atlas).
const ACTIVE = { status: { $in: ['assigned', 'ongoing'] } };
tripSchema.index({ driverId: 1 }, { unique: true, partialFilterExpression: ACTIVE });
tripSchema.index({ riderId: 1 }, { unique: true, partialFilterExpression: ACTIVE });

module.exports = mongoose.model('Trip', tripSchema);