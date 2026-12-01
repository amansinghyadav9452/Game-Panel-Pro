const mongoose = require('mongoose');

const telegramStickerSchema = new mongoose.Schema({
  // `global` entries are the shared SWATI library and can be reused in every DM/group.
  chatId: { type: String, required: true, default: 'global', index: true },
  emotion: { type: String, required: true, enum: ['happy', 'love', 'sad', 'thinking', 'teasing', 'shy', 'celebrate', 'surprised', 'comfort', 'neutral'], index: true },
  // Telegram file_id for a sticker or an animation (GIF). Existing documents
  // without mediaType are treated as stickers by the sender for compatibility.
  mediaType: { type: String, enum: ['sticker', 'animation'], default: 'sticker', index: true },
  fileId: { type: String, required: true },
  emoji: { type: String, default: '' },
  addedBy: { type: String, default: '' }
}, { timestamps: true });

telegramStickerSchema.index({ chatId: 1, emotion: 1, mediaType: 1, fileId: 1 }, { unique: true });
module.exports = mongoose.models.TelegramSticker || mongoose.model('TelegramSticker', telegramStickerSchema);
