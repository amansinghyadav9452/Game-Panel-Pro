const TelegramModerationLog = require("../models/TelegramModerationLog");
const TelegramSticker = require("../models/TelegramSticker");
const TelegramGreetingRecipient = require("../models/TelegramGreetingRecipient");
const telegramAI = require("./telegramAI");

let running = false;
let stopRequested = false;
let pollingPromise = null;
let startPromise = null;
let botInfo = null;
let startedAt = null;
let lastError = "";
let offset = 0;
let warningAt = new Map();
let warningTimers = new Set();
let consecutivePollingFailures = 0;
const unansweredTimers = new Map();
const hushUntil = new Map(); // chatId -> timestamp; expires automatically
let greetingScheduler = null;
let greetingTickRunning = false;
const adminCache = new Map();
const permissionWarningAt = new Map();
const PROFANITY_RE = /\b(fuck(?:er|ing)?|shit(?:ty)?|bitch(?:es)?|asshole|bastard|motherfucker|madarchod|bhenchod|behenchod|chutiya|gaand|gandu|bsdk|bhosdike|harami|randi|lodu|lawde|lund|mc|bc)\b/i;

const GROUP_WARNING = "⚠️ Promotion and links are not allowed to share in this group.";
const CHANNEL_WARNING = "⚠️ Promotion and links are not allowed to share in this channel.";
const LINK_RE = /(?:https?:\/\/|http:\/\/|ftp:\/\/|www\.)[^\s<>()]+|(?:t\.me|telegram\.me|telegram\.dog)\/[^\s<>()]+|\b[a-z0-9][a-z0-9.-]*\.(?:com|net|org|io|in|co|gg|me|xyz|app|dev|site|online|info|biz|link|click|top|win|bet|casino|club|live|shop|store|pro|tech)(?:\/[^\s]*)?/i;
const PROMO_RE = /\b(teen\s*patti|casino|betting|bet\s*now|gambling|stake|rummy|poker|earn\s*money|make\s*money|refer\s*&?\s*earn|referral\s*bonus|join\s*(our|my|the)\s*(channel|group|club)|subscribe\s*(to|our|my)|follow\s*(us|me|our)|paid\s*promotion|sponsored\s*(post|content)|promotion|promotional|advertisement|advertising|advert|dm\s*for\s*(promo|promotion|details)|contact\s*for\s*(promo|promotion|business)|collab(orate|oration)|giveaway|bonus\s*code|discount\s*code|investment\s*plan|crypto\s*signals|telegram\s*channel)\b/i;
// Telegram usernames are 5-32 characters, begin with a letter, and may contain
// letters, digits and underscores. Deliberately remove any visible @username.
const USERNAME_RE = /(?:^|[^A-Za-z0-9_])@[A-Za-z][A-Za-z0-9_]{4,31}\b/;

function token() {
  const value = String(process.env.TG_BOT_TOKEN || "").trim();
  if (!value) throw new Error("TG_BOT_TOKEN is not configured.");
  return value;
}

function describeError(error) {
  let root = error;
  while (root?.cause) root = root.cause;
  const code = root?.code || error?.code || "UNKNOWN";
  const message = root?.message || error?.message || "Unknown error";
  return `${message} [${code}]`;
}

async function telegram(method, payload = {}) {
  let response;
  try {
    response = await fetch(`https://api.telegram.org/bot${token()}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json", "connection": "keep-alive" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(method === "getUpdates" ? 22000 : 15000)
    });
  } catch (error) {
    const wrapped = new Error(`Telegram ${method} network request failed: ${describeError(error)}`);
    wrapped.cause = error;
    wrapped.networkError = true;
    throw wrapped;
  }

  let data;
  try {
    data = await response.json();
  } catch (error) {
    const wrapped = new Error(`Telegram ${method} returned an invalid response (HTTP ${response.status}).`);
    wrapped.cause = error;
    throw wrapped;
  }
  if (!response.ok || !data.ok) {
    const error = new Error(data.description || `Telegram API ${method} failed (HTTP ${response.status})`);
    error.telegramCode = data.error_code;
    error.retryAfter = data.parameters?.retry_after;
    throw error;
  }
  return data.result;
}
function messageOf(update) {
  return update.message || update.edited_message || update.channel_post || update.edited_channel_post;
}
function hasOwnBotMention(msg, botUsername) {
  const expectedNames = new Set(['swati']);
  if (botUsername) expectedNames.add(String(botUsername).replace(/^@/, '').toLowerCase());
  const text = String(msg.text || msg.caption || '');
  const entities = [...(msg.entities || []), ...(msg.caption_entities || [])];
  // Telegram entity offsets/lengths are UTF-16 code units, matching JS slice().
  for (const entity of entities) {
    if (entity.type !== 'mention') continue;
    const value = text.slice(entity.offset, entity.offset + entity.length).replace(/^@/, '').toLowerCase();
    if (expectedNames.has(value)) return true;
  }
  // A plain standalone “swati” also addresses the bot; exempt it from username moderation.
  if (/(?:^|[^A-Za-z0-9_])swati(?![A-Za-z0-9_])/i.test(text)) return true;
  return [...expectedNames].some(name => new RegExp(`(?:^|[^A-Za-z0-9_])@${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_])`, 'i').test(text));
}
async function getChatAdmins(chatId) {
  const key = String(chatId), cached = adminCache.get(key);
  if (cached && cached.until > Date.now()) return cached.usernames;
  try {
    const admins = await telegram('getChatAdministrators', { chat_id: chatId });
    const usernames = new Set(admins.map(a => String(a.user?.username || '').toLowerCase()).filter(Boolean));
    adminCache.set(key, { usernames, until: Date.now() + 5 * 60 * 1000 });
    return usernames;
  } catch (_) { return new Set(); }
}
async function isAdminMessage(msg) {
  if (!msg.from?.id || !['group','supergroup','channel'].includes(msg.chat.type)) return false;
  try {
    const member = await telegram('getChatMember', { chat_id: msg.chat.id, user_id: msg.from.id });
    return ['creator','administrator'].includes(member.status);
  } catch (_) { return false; }
}
async function detect(update) {
  const msg = messageOf(update);
  if (!msg) return null;
  const text = [msg.text, msg.caption].filter(Boolean).join('\n');
  const senderIsBot = Boolean(msg.from?.is_bot);
  // Human group admins are trusted and exempt from routine content moderation.
  // Other bots are NOT trusted merely because they have admin status: if Telegram
  // delivers their update, their links/promotions must pass through the same checks.
  const senderAdmin = !senderIsBot && await isAdminMessage(msg);
  if (senderAdmin) return null;
  if (PROFANITY_RE.test(text)) return 'Abusive language detected';
  const entities = [...(msg.entities || []), ...(msg.caption_entities || [])];
  // A bot mention must never exempt a message from moderation. Spam links remain moderated even when a sender tags SWATI.
  const adminUsernames = await getChatAdmins(msg.chat.id);
  const ownNames = ['swati', ...(botInfo?.username ? [String(botInfo.username).replace(/^@/, '')] : [])];
  const withoutBotMention = ownNames.reduce((value, name) => value.replace(new RegExp('(?:^|[^A-Za-z0-9_])@' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![A-Za-z0-9_])', 'ig'), ' '), text);
  const mentioned = [...withoutBotMention.matchAll(/(?:^|[^A-Za-z0-9_])@([A-Za-z][A-Za-z0-9_]{4,31})\b/g)].map(m => m[1].toLowerCase());
  const badMention = mentioned.some(name => !adminUsernames.has(name));
  const badTextMention = entities.some(e => e.type === 'text_mention' && !adminUsernames.has(String(e.user?.username || '').toLowerCase()));
  const linked = entities.some(e => ['url','text_link'].includes(e.type)) || LINK_RE.test(text);
  if (linked) return 'Link detected';
  if (badMention || badTextMention) return senderAdmin ? null : 'Telegram username detected';
  if (PROMO_RE.test(text)) return 'Promotion detected';
  return null;
}

function hasSwatiMention(msg) {
  const text = String(msg.text || msg.caption || '');
  return hasOwnBotMention(msg, botInfo?.username);
}
function isHushRequest(msg) {
  const text = String(msg.text || msg.caption || '').toLowerCase().trim()
    .replace(/@?[a-z][a-z0-9_]{4,31}/g, (value) => value === '@swati' || value === 'swati' ? '' : value);
  if (!text) return false;
  return /(?:\b(?:tum|tu|aap|please)\s+)?(?:chup\s*(?:rho|raho|reh|rehna|ho\s*jao)|shant\s*(?:rho|raho)|shaant\s*(?:rho|raho)|silent\s*(?:ho)?|mute\s*(?:ho)?|bas\s*(?:karo|kar)|mat\s*bolo|bolna\s*band\s*karo|reply\s*mat\s*do|stop\s*(?:talking|replying)|be\s*quiet|stay\s*quiet|keep\s*quiet|shut\s*up|don't\s*(?:talk|reply)|do\s*not\s*(?:talk|reply))\b/i.test(text);
}
function chatLocalParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', year: 'numeric', month: '2-digit', day: '2-digit', hourCycle: 'h23' }).formatToParts(date);
  const out = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return { hour: Number(out.hour), minute: Number(out.minute), day: `${out.year}-${out.month}-${out.day}` };
}
function randomMinute(start, end) { return start + Math.floor(Math.random() * (end - start + 1)); }
function istDateAt(day, minuteOfDay) {
  const [year, month, date] = day.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, date, 0, minuteOfDay) - 330 * 60000);
}
function shiftIstDay(day, offset) {
  const [year, month, date] = day.split('-').map(Number);
  const next = new Date(Date.UTC(year, month - 1, date + offset));
  return `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, '0')}-${String(next.getUTCDate()).padStart(2, '0')}`;
}
function pickFreshGreeting(kind, recent = []) {
  const morning = [
    'Good morninggg! ☀️ Aaj ka din tumhare favour mein ho.',
    'Uth gaye ya alarm se abhi bhi negotiations chal rahi hain? 🌼 Good morning!',
    'Subah ki hello! Chai ho ya coffee, din achha guzarna chahiye. ☕',
    'Nayi subah, naya scene. Aaj kuch achha zaroor hoga. ✨',
    'Good morning! Thodi si sunshine aur dher saari positive energy. 🌻',
    'Rise and shine! Aaj apna best version lekar aana. 💛',
    'Morninggg! Neend poori hui ya abhi bhi loading chal rahi hai? 😴',
    'Ek fresh morning tumhare naam. Have a lovely day! 🌷',
    'Suraj hazir hai, ab tumhari attendance baaki hai. Good morning! ☀️',
    'Aaj ki subah tumhare liye extra peaceful ho. Good morning. 🕊️',
    'Hello sleepyhead, duniya online ho chuki hai. 🌞',
    'Good morning ji! Aaj tension kam, smile zyada.',
    'Naya din unlock ho gaya. Make it count! 🔓',
    'Subah ka pehla salaam! Khush raho, hydrated raho. 💧',
    'Aaj ka mission: khud par thoda aur bharosa. Good morning! 🌱',
    'Morning! Aaj ka din bina unnecessary drama ke guzre. 🤞',
    'Chalo, ek aur din ko achhe se handle karte hain. Good morning! 💫',
    'Good morning! Tumhari playlist mein aaj sirf good vibes hon. 🎧',
    'Nayi roshni, nayi possibilities. Have a beautiful morning. 🌅',
    'Pehle smile, phir baaki duniya. Good morning! 😊'
  ];
  const night = [
    'Good nighttt! Aaj ke liye itna hi, ab rest mode. 🌙',
    'Raat ka reminder: kal ki fikr kal karna. Sweet dreams. ✨',
    'Phone ko bhi thoda aaram do. Good night, take care. 💗',
    'Aaj ka chapter close. Kal nayi story likhenge. Good night! 📖',
    'Sleep well! Saare pending thoughts ko kal tak pause kar do. 🌌',
    'Good night ji, sapne premium quality ke aayen. 😴',
    'Bas ab duniya ko mute karo aur neend ko unmute. 🌙',
    'Raat peaceful ho aur subah fresh. Sweet dreams! 🕊️',
    'Aaj jitna hua, kaafi hai. Ab araam karo. Good night. 💫',
    'Signing off for today. Khayal rakhna, good night! 🌃',
    'Overthinking ki night shift cancel. Ab so jao. 😌',
    'Kal ek aur chance milega. Filhaal, sweet dreams. 🌠',
    'Good night! Blanket sambhalo aur notifications bhool jao. 🛌',
    'Aankhon ko rest, dimaag ko break. Shubh raatri. 🌙',
    'Aaj ki hustle khatam. Ab recharge ka time. 🔋',
    'Stars duty par aa gaye, tum bhi rest kar lo. ✨',
    'Raat lambi nahi, bas araam zaroori hai. Good night! 💜',
    'Kal milte hain fresh mood ke saath. Sleep tight! 🌙',
    'Aaj ka stress yahin chhod do. Sweet dreams. 🌷',
    'Good night! Khud ka khayal rakhna, always. 🤍'
  ];
  const pool = kind === 'morning' ? morning : night;
  const recentSet = new Set(recent || []);
  let choices = pool.filter(line => !recentSet.has(line));
  if (!choices.length) choices = pool.filter(line => line !== recent?.[0]);
  return choices[Math.floor(Math.random() * choices.length)];
}
async function rememberGreetingChat(chat) {
  if (!chat?.id || !['private', 'group', 'supergroup'].includes(chat.type)) return;
  try {
    await TelegramGreetingRecipient.findOneAndUpdate(
      { chatId: String(chat.id) },
      { $set: { chatType: chat.type, chatTitle: chat.title || chat.first_name || '', active: true, lastSeenAt: new Date() } },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
  } catch (error) {
    console.warn(`[Telegram bot] Could not register greeting recipient ${chat.id}:`, error.message);
  }
}
async function runGreetingScheduler() {
  if (greetingTickRunning || !running || stopRequested) return;
  greetingTickRunning = true;
  try {
    const now = new Date();
    const local = chatLocalParts(now);
    const recipients = await TelegramGreetingRecipient.find({ active: true }).limit(5000).lean();
    for (const recipient of recipients) {
      const key = String(recipient.chatId);
      for (const kind of ['morning', 'night']) {
        const sentDate = kind === 'morning' ? recipient.morningSentDate : recipient.nightSentDate;
        const nextAt = kind === 'morning' ? recipient.nextMorningAt : recipient.nextNightAt;
        if (sentDate === local.day) continue;
        let scheduledAt = nextAt;
        const minuteNow = local.hour * 60 + local.minute;
        const windowStart = kind === 'morning' ? 8 * 60 : 22 * 60 + 30;
        const windowEnd = kind === 'morning' ? 8 * 60 + 59 : 23 * 60 + 59;
        if (!scheduledAt || chatLocalParts(new Date(scheduledAt)).day !== local.day || minuteNow > windowEnd) {
          const targetDay = minuteNow > windowEnd ? shiftIstDay(local.day, 1) : local.day;
          const minute = randomMinute(windowStart, windowEnd);
          scheduledAt = istDateAt(targetDay, minute);
          await TelegramGreetingRecipient.updateOne({ chatId: key }, { $set: { [kind === 'morning' ? 'nextMorningAt' : 'nextNightAt']: scheduledAt } });
        }
        if (now < new Date(scheduledAt)) continue;
        const recentField = kind === 'morning' ? 'recentMorningTexts' : 'recentNightTexts';
        const text = pickFreshGreeting(kind, recipient[recentField] || []);
        try {
          await telegram('sendMessage', { chat_id: recipient.chatId, text });
          const update = { $set: { [kind === 'morning' ? 'morningSentDate' : 'nightSentDate']: local.day }, $push: { [recentField]: { $each: [text], $slice: -20 } } };
          await TelegramGreetingRecipient.updateOne({ chatId: key }, update);
          console.log(`[Telegram bot] Sent automatic ${kind} greeting to chat=${key} at ${local.hour}:${String(local.minute).padStart(2, '0')} IST.`);
        } catch (error) {
          if (error.telegramCode === 403 || /chat not found|bot was blocked|user is deactivated/i.test(error.message)) {
            await TelegramGreetingRecipient.updateOne({ chatId: key }, { $set: { active: false } });
          }
          console.warn(`[Telegram bot] ${kind} greeting failed for ${key}:`, error.message);
        }
      }
    }
  } catch (error) {
    console.error('[Telegram bot] Greeting scheduler error:', error.message);
  } finally {
    greetingTickRunning = false;
  }
}
function startGreetingScheduler() {
  if (greetingScheduler) return;
  runGreetingScheduler().catch(() => {});
  greetingScheduler = setInterval(() => runGreetingScheduler().catch(() => {}), 30000);
  greetingScheduler.unref?.();
  console.log('[Telegram bot] Daily greeting scheduler enabled (IST: 08:00–08:59 and 22:30–23:59).');
}
function isChatHushed(chatId) {
  const key = String(chatId), until = hushUntil.get(key) || 0;
  if (until <= Date.now()) { hushUntil.delete(key); return false; }
  return true;
}

function scheduleUnanswered(msg) {
  if (!msg?.chat || !['group','supergroup','channel'].includes(msg.chat.type) || !msg.from?.id || msg.from.is_bot) return;
  const text = String(msg.text || msg.caption || '').trim();
  if (!text || !(/\?/.test(text) || /\b(kaise|kyu|kyun|kya|kab|kahan|kidhar|where|what|when|why|how|who|help|batao|btao)\b/i.test(text))) return;
  const key = `${msg.chat.id}:${msg.from.id}`;
  const old = unansweredTimers.get(key); if (old) clearTimeout(old.timer);
  const entry = { messageId: msg.message_id, msg, timer: null };
  entry.timer = setTimeout(async () => {
    unansweredTimers.delete(key);
    try { await telegramAI.generateReply(msg, botInfo?.username, { forceTrigger: true, delayedUnanswered: true }); }
    catch (error) { lastError = `Delayed AI reply: ${error.message}`; console.error('[Telegram AI] Delayed reply failed:', error.message); }
  }, 120000);
  entry.timer.unref?.(); unansweredTimers.set(key, entry);
}
function cancelAnsweredTimer(msg) {
  const repliedId = msg.reply_to_message?.message_id;
  if (!repliedId) return;
  for (const [key, entry] of unansweredTimers) if (String(entry.msg.chat.id) === String(msg.chat.id) && entry.messageId === repliedId) {
    clearTimeout(entry.timer); unansweredTimers.delete(key);
  }
}

async function saveLog(msg, reason) {
  const from = msg.from || {};
  try {
    await TelegramModerationLog.create({
      chatId: String(msg.chat.id),
      chatTitle: msg.chat.title || msg.chat.username || "",
      messageId: msg.message_id,
      userId: from.id ? String(from.id) : "",
      username: from.username || "",
      displayName: [from.first_name, from.last_name].filter(Boolean).join(" ") || msg.author_signature || (msg.sender_chat?.title || ""),
      reason,
      excerpt: String(msg.text || msg.caption || "").slice(0, 240)
    });
  } catch (error) {
    console.error("[Telegram moderation] Log save failed:", error.message);
  }
}
async function handleCommand(msg) {
  const raw = String(msg.text || '').trim();
  if (!raw.startsWith('/')) return false;
  const [head, ...args] = raw.split(/\s+/);
  const command = head.split('@')[0].slice(1).toLowerCase();
  const chatId = msg.chat.id;
  const replyUser = msg.reply_to_message?.from;
  if (['start','help'].includes(command)) {
    await telegram('sendMessage', { chat_id: chatId, text: 'Hiii! 💗 Main SWATI hoon. Mujhse normal chat karo ya /swati ke saath apna message likho. Commands: /rules, /id, /swati. Admin moderation: /warn, /mute, /unmute, /ban (reply to a member), /unban USER_ID.' , reply_to_message_id: msg.message_id });
    return true;
  }
  if (command === 'rules') {
    await telegram('sendMessage', { chat_id: chatId, text: '📌 Group rules:\n• No abusive language\n• No ads, promotions or links\n• No unsolicited usernames/mentions\n• Respect everyone', reply_to_message_id: msg.message_id }); return true;
  }
  if (command === 'id') {
    await telegram('sendMessage', { chat_id: chatId, text: `Chat ID: ${chatId}\nYour ID: ${msg.from?.id || 'unavailable'}`, reply_to_message_id: msg.message_id }); return true;
  }
  if (command === 'swati') return false;
  const stickerEmotions = ['happy','love','sad','thinking','teasing','shy','celebrate','surprised','comfort','neutral'];
  if (command === 'swatistickers') {
    const counts = await TelegramSticker.aggregate([
      { $group: { _id: { emotion: '$emotion', mediaType: { $ifNull: ['$mediaType', 'sticker'] } }, count: { $sum: 1 } } }
    ]);
    const summary = counts.length ? counts.map(x => `${x._id.emotion} (${x._id.mediaType}): ${x.count}`).join('\n') : 'Abhi library empty hai.';
    await telegram('sendMessage', { chat_id: chatId, text: `SWATI shared reaction library\n${summary}\n\nAdd sticker: reply to a sticker with /swatisticker happy\nAdd GIF: reply to a GIF with /swatigif teasing\nCategories: ${stickerEmotions.join(', ')}`, reply_to_message_id: msg.message_id });
    return true;
  }
  if (command === 'swatipack') {
    if (msg.chat.type !== 'private' && !(await isAdminMessage(msg))) {
      await telegram('sendMessage', { chat_id: chatId, text: 'Shared media library sirf group admins edit kar sakte hain.', reply_to_message_id: msg.message_id });
      return true;
    }
    const packName = String(args[0] || '').trim();
    const requestedEmotion = String(args[1] || 'neutral').toLowerCase();
    const emotion = requestedEmotion === 'sad' ? 'comfort' : requestedEmotion;
    if (!packName || !stickerEmotions.includes(emotion)) {
      await telegram('sendMessage', { chat_id: chatId, text: `Usage: /swatipack STICKER_SET_NAME [emotion]\nExample: /swatipack CuteCats happy\nCategories: ${stickerEmotions.join(', ')}`, reply_to_message_id: msg.message_id });
      return true;
    }
    try {
      const pack = await telegram('getStickerSet', { name: packName });
      const stickers = Array.isArray(pack.stickers) ? pack.stickers : [];
      if (!stickers.length) {
        await telegram('sendMessage', { chat_id: chatId, text: 'Is sticker pack mein koi sticker nahi mila.', reply_to_message_id: msg.message_id });
        return true;
      }
      const operations = stickers.filter(item => item.file_id).map(item => ({
        updateOne: {
          filter: { chatId: 'global', emotion, mediaType: 'sticker', fileId: item.file_id },
          update: { $set: { emoji: item.emoji || '', addedBy: String(msg.from?.id || '') } },
          upsert: true
        }
      }));
      if (operations.length) await TelegramSticker.bulkWrite(operations, { ordered: false });
      await telegram('sendMessage', { chat_id: chatId, text: `Imported ${operations.length} stickers from “${pack.title || packName}” into SWATI's shared ${emotion} library. 💗`, reply_to_message_id: msg.message_id });
    } catch (error) {
      console.error('[Telegram bot] Sticker pack import failed:', error.message);
      await telegram('sendMessage', { chat_id: chatId, text: `Sticker pack import nahi ho paya: ${String(error.message || 'Telegram API error').slice(0, 180)}`, reply_to_message_id: msg.message_id });
    }
    return true;
  }
  if (command === 'swatisticker' || command === 'swatigif') {
    if (msg.chat.type !== 'private' && !(await isAdminMessage(msg))) {
      await telegram('sendMessage', { chat_id: chatId, text: 'Shared media library sirf group admins edit kar sakte hain.', reply_to_message_id: msg.message_id });
      return true;
    }
    const requestedEmotion = String(args[0] || '').toLowerCase();
    const emotion = requestedEmotion === 'sad' ? 'comfort' : requestedEmotion;
    const mediaType = command === 'swatigif' ? 'animation' : 'sticker';
    const replied = msg.reply_to_message || {};
    const sticker = mediaType === 'sticker' ? replied.sticker : null;
    const animation = mediaType === 'animation' ? replied.animation : null;
    const gifDocument = mediaType === 'animation' && replied.document?.mime_type === 'image/gif' ? replied.document : null;
    const fileId = sticker?.file_id || animation?.file_id || gifDocument?.file_id;
    if (!stickerEmotions.includes(emotion) || !fileId) {
      const usage = mediaType === 'sticker'
        ? 'Kisi sticker par reply karke /swatisticker happy likho.'
        : 'Kisi Telegram GIF/animation par reply karke /swatigif teasing likho.';
      await telegram('sendMessage', { chat_id: chatId, text: `${usage}\n\nCategories: ${stickerEmotions.join(', ')}`, reply_to_message_id: msg.message_id });
      return true;
    }
    await TelegramSticker.updateOne(
      { chatId: 'global', emotion, mediaType, fileId },
      { $set: { emoji: sticker?.emoji || '', addedBy: String(msg.from?.id || '') } },
      { upsert: true }
    );
    await telegram('sendMessage', { chat_id: chatId, text: `Saved to SWATI's shared ${mediaType === 'animation' ? 'GIF' : 'sticker'} library. Ab ye groups aur personal DMs dono mein use ho sakta hai. 💗`, reply_to_message_id: msg.message_id });
    return true;
  }
  if (!['warn','mute','unmute','ban','unban'].includes(command)) return false;
  if (!(await isAdminMessage(msg))) {
    await telegram('sendMessage', { chat_id: chatId, text: 'Ye command sirf group admins use kar sakte hain.', reply_to_message_id: msg.message_id }); return true;
  }
  const targetId = command === 'unban' ? args[0] : replyUser?.id;
  if (!targetId) {
    await telegram('sendMessage', { chat_id: chatId, text: command === 'unban' ? 'Usage: /unban USER_ID' : 'Is command ko member ke message par reply karke use karo.', reply_to_message_id: msg.message_id }); return true;
  }
  if (String(targetId) === String(botInfo?.id)) {
    await telegram('sendMessage', { chat_id: chatId, text: 'Mujhe hi ban/mute karne ka plan hai? Cute try. 😌', reply_to_message_id: msg.message_id }); return true;
  }
  if (command === 'warn') {
    await telegram('sendMessage', { chat_id: chatId, text: `⚠️ ${replyUser?.first_name || 'Member'}, please follow the group rules.`, reply_to_message_id: msg.reply_to_message.message_id });
  } else if (command === 'mute') {
    await telegram('restrictChatMember', { chat_id: chatId, user_id: targetId, permissions: { can_send_messages: false, can_send_audios: false, can_send_documents: false, can_send_photos: false, can_send_videos: false, can_send_video_notes: false, can_send_voice_notes: false, can_send_polls: false, can_send_other_messages: false, can_add_web_page_previews: false }, use_independent_chat_permissions: true, until_date: Math.floor(Date.now()/1000) + 3600 });
    await telegram('sendMessage', { chat_id: chatId, text: '🔇 Member muted for 1 hour.' });
  } else if (command === 'unmute') {
    await telegram('restrictChatMember', { chat_id: chatId, user_id: targetId, permissions: { can_send_messages: true, can_send_audios: true, can_send_documents: true, can_send_photos: true, can_send_videos: true, can_send_video_notes: true, can_send_voice_notes: true, can_send_polls: true, can_send_other_messages: true, can_add_web_page_previews: true }, use_independent_chat_permissions: true });
    await telegram('sendMessage', { chat_id: chatId, text: '🔊 Member unmuted.' });
  } else if (command === 'ban') {
    await telegram('banChatMember', { chat_id: chatId, user_id: targetId });
    await telegram('sendMessage', { chat_id: chatId, text: '⛔ Member banned.' });
  } else if (command === 'unban') {
    await telegram('unbanChatMember', { chat_id: chatId, user_id: targetId, only_if_banned: true });
    await telegram('sendMessage', { chat_id: chatId, text: 'Member unbanned.' });
  }
  return true;
}
async function moderate(update) {
  const msg = messageOf(update);
  if (!msg || !msg.chat) return;
  if (botInfo && msg.from?.id === botInfo.id) return;
  const chatType = msg.chat.type;
  const isModeratedChat = ["group", "supergroup", "channel"].includes(chatType);
  const isPrivateChat = chatType === "private";
  if (!isModeratedChat && !isPrivateChat) return;
  if (msg.chat.type !== 'channel' && await handleCommand(msg)) return;

  // Persist chats that have interacted with SWATI so daily greetings survive restarts.
  await rememberGreetingChat(msg.chat);
  cancelAnsweredTimer(msg);
  const mentioned = isModeratedChat && hasSwatiMention(msg);
  const hushRequest = isModeratedChat && isHushRequest(msg);
  if (hushRequest) {
    hushUntil.set(String(msg.chat.id), Date.now() + 30 * 60 * 1000);
    await telegram('sendMessage', { chat_id: msg.chat.id, text: 'Theek haiii, 30 minute ke liye chup mode. 🤐💗', ...(chatType !== 'channel' ? { reply_to_message_id: msg.message_id } : {}) });
    return;
  }
  const reason = isModeratedChat ? await detect(update) : null;
  if (!reason) {
    const senderIsBot = Boolean(msg.from?.is_bot);
    const hushActive = isModeratedChat && isChatHushed(msg.chat.id);
    const explicitReply = isModeratedChat && mentioned;
    const eligibleGroupMessage = isModeratedChat && !hushActive;
    if (telegramAI.enabled() && !senderIsBot && (isPrivateChat || eligibleGroupMessage) && (msg.from || chatType === "channel")) {
      // In groups, the AI decides from mentions and recent conversational context.
      // Ordinary member-to-member chatter is not force-replied to.
      Promise.resolve()
        .then(() => telegramAI.generateReply(msg, botInfo?.username, { forceTrigger: explicitReply }))
        .catch(error => {
          lastError = `AI: ${error.message}`;
          console.error("[Telegram AI] Background reply failed:", error.stack || error.message);
        });
    }
    return;
  }
  try {
    await telegram("deleteMessage", { chat_id: msg.chat.id, message_id: msg.message_id });
    await saveLog(msg, reason);
    const chatKey = String(msg.chat.id);
    if ((warningAt.get(chatKey) || 0) < Date.now() - 2500) {
      warningAt.set(chatKey, Date.now());
      const warningText = reason === "Abusive language detected" ? "🚫 Abusive language is not allowed. Please keep the conversation respectful. This message was removed." : (msg.chat.type === "channel" ? CHANNEL_WARNING : GROUP_WARNING);
      const warning = await telegram("sendMessage", { chat_id: msg.chat.id, text: warningText });
      const timer = setTimeout(async () => {
        warningTimers.delete(timer);
        try { await telegram("deleteMessage", { chat_id: msg.chat.id, message_id: warning.message_id }); } catch (_) {}
      }, 9000);
      warningTimers.add(timer);
      timer.unref?.();
    }
  } catch (error) {
    lastError = error.message;
    console.error(`[Telegram moderation] Failed to delete chat=${msg.chat.id} message=${msg.message_id} reason="${reason}":`, error.message);
    // Diagnose missing Telegram permissions instead of silently leaving promotional posts in the chat.
    try {
      const botMember = botInfo?.id
        ? await telegram('getChatMember', { chat_id: msg.chat.id, user_id: botInfo.id })
        : null;
      const canDelete = botMember?.status === 'creator'
        || (botMember?.status === 'administrator' && botMember?.can_delete_messages === true);
      const permissionKey = String(msg.chat.id);
      if (!canDelete && (permissionWarningAt.get(permissionKey) || 0) < Date.now() - 30 * 60 * 1000) {
        permissionWarningAt.set(permissionKey, Date.now());
        const status = botMember?.status || 'unknown';
        const warningText = `⚠️ SWATI ne ${reason.toLowerCase()} detect kiya, lekin message delete nahi kar paayi. Bot status: ${status}. Use group/channel admin banao aur “Delete messages” permission enable karo.`;
        await telegram('sendMessage', { chat_id: msg.chat.id, text: warningText });
      } else if (canDelete) {
        console.warn(`[Telegram moderation] Bot has delete permission in chat=${msg.chat.id}; Telegram rejected deletion. Check whether the message is too old, already deleted, or sent by an admin/owner.`);
      }
    } catch (diagnosticError) {
      console.error('[Telegram moderation] Could not diagnose bot permissions:', diagnosticError.message);
    }
  }
}
async function pollLoop() {
  while (!stopRequested) {
    try {
      // Keep Telegram's long-poll timeout shorter than the HTTP request timeout.
      const updates = await telegram("getUpdates", {
        offset,
        timeout: 15,
        allowed_updates: ["message", "edited_message", "channel_post", "edited_channel_post"]
      });
      consecutivePollingFailures = 0;
      // Make update receipt visible in Render logs. This separates an idle poller
      // from one that receives Telegram updates but fails while handling them.
      if (updates.length) {
        console.log(`[Telegram bot] Received ${updates.length} update(s): ${updates.map(u => u.update_id).join(", ")}`);
      }

      // The previous allSettled() silently discarded handler errors. Log every
      // failure and expose it through the moderation status endpoint.
      await Promise.all(updates.map(async update => {
        try {
          await moderate(update);
          console.log(`[Telegram bot] Update ${update.update_id} processed.`);
        } catch (error) {
          lastError = `Update ${update.update_id}: ${describeError(error)}`;
          console.error(`[Telegram bot] Update ${update.update_id} processing failed:`, error.stack || error.message);
        }
      }));

      // Acknowledge the batch after handlers finish so an unexpected process
      // interruption does not discard updates before they are attempted.
      for (const update of updates) offset = Math.max(offset, update.update_id + 1);
    } catch (error) {
      if (stopRequested) break;
      consecutivePollingFailures += 1;
      lastError = describeError(error);
      const delay = error.retryAfter
        ? Math.max(1000, error.retryAfter * 1000)
        : Math.min(30000, 2000 * (2 ** Math.min(consecutivePollingFailures - 1, 4)));
      console.error(`[Telegram bot] Polling failed (attempt ${consecutivePollingFailures}); retrying in ${Math.ceil(delay / 1000)}s: ${lastError}`);
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
}
async function start() {
  if (running) return { running: true, username: botInfo?.username || "" };
  // Avoid competing pollers when startup and an admin start request overlap.
  if (startPromise) return startPromise;

  startPromise = (async () => {
  stopRequested = false;
  lastError = "";
  consecutivePollingFailures = 0;
  console.log("[Telegram bot] Initializing long polling...");
  botInfo = await telegram("getMe");
  console.log(`[Telegram bot] Authenticated as @${botInfo.username || "unknown"} (id=${botInfo.id}).`);
  try { await telegram('setMyCommands', { commands: [
    { command: 'start', description: 'Start chatting with SWATI' },
    { command: 'help', description: 'Show available commands' },
    { command: 'rules', description: 'Show group rules' },
    { command: 'id', description: 'Show chat and user IDs' },
    { command: 'swati', description: 'Talk to SWATI' },
    { command: 'swatistickers', description: 'View shared sticker and GIF library' },
    { command: 'swatisticker', description: 'Save a replied sticker (admin)' },
    { command: 'swatigif', description: 'Save a replied GIF (admin)' },
    { command: 'swatipack', description: 'Import a Telegram sticker pack (admin)' },
    { command: 'warn', description: 'Warn a replied-to member (admin)' },
    { command: 'mute', description: 'Mute a replied-to member (admin)' },
    { command: 'unmute', description: 'Unmute a replied-to member (admin)' },
    { command: 'ban', description: 'Ban a replied-to member (admin)' },
    { command: 'unban', description: 'Unban by user ID (admin)' }
  ] }); } catch (error) { console.warn('[Telegram bot] Command menu setup failed:', error.message); }
  // Clear any pending webhook: long polling and webhook cannot run together.
  await telegram("deleteWebhook", { drop_pending_updates: false });
  running = true;
  startedAt = new Date();
  startGreetingScheduler();
  console.log(`[Telegram bot] Long polling started at ${startedAt.toISOString()}.`);
  pollingPromise = pollLoop().catch(error => {
    lastError = describeError(error);
    console.error("[Telegram bot] Polling loop terminated unexpectedly:", error.stack || error.message);
  }).finally(() => {
    running = false;
    console.error("[Telegram bot] Polling loop stopped.");
  });
  return { running: true, username: botInfo.username };
  })();

  try {
    return await startPromise;
  } catch (error) {
    lastError = describeError(error);
    console.error("[Telegram bot] Startup failed:", error.stack || error.message);
    throw error;
  } finally {
    startPromise = null;
  }
}
async function stop() {
  stopRequested = true;
  for (const timer of warningTimers) clearTimeout(timer);
  for (const entry of unansweredTimers.values()) clearTimeout(entry.timer);
  if (greetingScheduler) clearInterval(greetingScheduler);
  greetingScheduler = null;
  unansweredTimers.clear();
  warningTimers.clear();
  permissionWarningAt.clear();
  if (pollingPromise) await Promise.race([
    pollingPromise,
    new Promise(resolve => setTimeout(resolve, 3000))
  ]);
  running = false;
  pollingPromise = null;
  startedAt = null;
  return { running: false };
}
function status() {
  return {
    configured: Boolean(process.env.TG_BOT_TOKEN),
    starting: Boolean(startPromise),
    running,
    username: botInfo?.username || "",
    startedAt,
    lastError,
    pollingFailures: consecutivePollingFailures,
    lastUpdateOffset: offset
  };
}
module.exports = { start, stop, status };
