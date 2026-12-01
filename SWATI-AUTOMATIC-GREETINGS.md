# SWATI Automatic Daily Greetings

SWATI now sends one independently randomized greeting per day to every private chat, group, or supergroup that has interacted with the bot.

- Morning: a random minute from 08:00 through 08:59 India time (`Asia/Kolkata`).
- Night: a random minute from 22:30 through 23:59 India time (`Asia/Kolkata`).
- Greetings are sent without waiting for a new message or AI response.
- Each chat has its own scheduled times.
- MongoDB stores recipients, scheduled timestamps, sent dates, and the last 20 greeting texts per period. This prevents duplicate sends after a normal Render restart and avoids recent exact-text repeats.
- A private user must have started/interacted with the bot first; Telegram does not allow bots to initiate a conversation with users who have never opened the bot.
- Chats where the bot is blocked or no longer has access are deactivated automatically after Telegram rejects a greeting.

The scheduler runs inside the existing bot process. Keep the Render service running and ensure MongoDB is connected. For multiple simultaneous bot instances, use a distributed lock/atomic claim before enabling more than one polling worker.
