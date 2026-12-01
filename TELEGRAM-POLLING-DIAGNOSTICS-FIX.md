# Telegram polling diagnostics fix

This build improves SWATI bot polling diagnostics and startup safety.

## Changes
- Logs successful bot authentication and long-polling startup (never logs the bot token).
- Logs each received Telegram update ID and successful processing.
- Catches and logs individual update-handler failures instead of silently discarding them through `Promise.allSettled()`.
- Exposes `starting`, `pollingFailures`, and `lastUpdateOffset` in the authenticated Telegram moderation status response.
- Prevents overlapping `/start` requests and automatic startup from creating multiple pollers in the same Node process.
- Logs unexpected polling-loop termination.

## Render verification after deployment
1. Confirm `TG_BOT_TOKEN` is set and `TG_BOT_AUTOSTART` is not set to `false`.
2. Confirm only one running Render service/instance is polling with this bot token. Telegram allows only one active `getUpdates` poller per bot token.
3. In Render logs, look for `Authenticated as @...` and `Long polling started`.
4. Send `/start` to the bot. Logs should show `Received ... update(s)` and `Update ... processed`.
5. If there is no received-update log, inspect Telegram `getWebhookInfo` and check for another active poller/webhook. If an update is received but processing fails, the exact exception is now logged and appears in the moderation status `lastError`.

The code cannot repair missing Render environment variables, a revoked token, or another deployment using the same token. Those are deployment configuration issues and will be visible through the startup/polling errors.
