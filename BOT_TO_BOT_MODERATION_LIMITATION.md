# Bot-to-bot moderation limitation

This build applies moderation to any message from another bot **if Telegram delivers that update**. Bot senders are not treated as trusted admins. Human group administrators remain exempt from routine content moderation. SWATI's own messages remain excluded from self-moderation.

## Telegram Bot API limitation

Telegram's Bot API does not deliver messages sent by other bots to a bot. This is a platform-level restriction, not a moderation-code bug. Therefore SWATI cannot automatically detect or delete a promotional post sent by a separate Telegram bot while SWATI itself is also operating as a Bot API bot. No code patch, group privacy setting, or admin permission can override this restriction.

To remove advertisements from other bots, use Telegram's native group permissions/restrictions, remove or ban the advertising bot, or use a moderation system based on an authorized human-account client rather than the Bot API. Do not share a personal Telegram login/session string with third parties.
