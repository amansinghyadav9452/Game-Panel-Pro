const mongoose = require('mongoose');

const telegramStickerSchema = new mongoose.Schema({
  chatId: { type: String, required: true, index: true },
  emotion: { type: String, required: true, enum: ['happy', 'love', 'sad', 'thinking', 'teasing', 'shy', 'celebrate', 'surprised', 'comfort', 'neutral'], index: true },
  fileId: { type: String, required: true },
  emoji: { type: String, default: '' },
  addedBy: { type: String, default: '' }
}, { timestamps: true });

telegramStickerSchema.index({ chatId: 1, emotion: 1, fileId: 1 }, { unique: true });
module.exports = mongoose.models.TelegramSticker || mongoose.model('TelegramSticker', telegramStickerSchema);
