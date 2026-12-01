const mongoose = require('mongoose');

const schema = new mongoose.Schema({
  chatId: { type: String, required: true, unique: true, index: true },
  chatType: { type: String, enum: ['private', 'group', 'supergroup'], required: true },
  chatTitle: { type: String, default: '' },
  active: { type: Boolean, default: true, index: true },
  lastSeenAt: { type: Date, default: Date.now },
  nextMorningAt: { type: Date, default: null },
  nextNightAt: { type: Date, default: null },
  morningSentDate: { type: String, default: '' },
  nightSentDate: { type: String, default: '' },
  recentMorningTexts: { type: [String], default: [] },
  recentNightTexts: { type: [String], default: [] }
}, { timestamps: true, versionKey: false });

module.exports = mongoose.models.TelegramGreetingRecipient || mongoose.model('TelegramGreetingRecipient', schema);
