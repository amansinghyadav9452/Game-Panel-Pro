# SWATI automatic sticker and GIF intelligence

SWATI automatically decides whether to send a sticker/GIF after generating a normal conversational reply. No command is required to trigger media. The decision is made from the conversation context and intended reply using an internal emotion label from the same AI response. If the model omits the label, the local emotion rules are used as a fallback.

- Automatic in private DMs whenever SWATI replies.
- Automatic in groups whenever the existing group trigger rules cause SWATI to reply (mention/reply/context trigger); it does not interrupt every unrelated group message.
- Uses the shared global library and compatible chat-scoped legacy records.
- Chooses a matching sticker or GIF at random from the matching emotion pool.
- Sends text only for neutral, factual, technical, serious, or otherwise unsuitable moments.
- Per-chat cooldown: `TG_AI_STICKER_COOLDOWN_MS` (default 45 seconds).
- Admin commands are only for managing/importing the media library, not for making SWATI send a reaction.

Supported emotion labels: `happy`, `love`, `comfort`, `celebrate`, `surprised`, `shy`, `teasing`, `thinking`, `neutral`. `sad` is normalized to `comfort`.

## Library management

Admins can populate the shared library using `/swatisticker`, `/swatigif`, and `/swatipack`. These are optional library-management commands. Once media is stored, SWATI uses it automatically without anyone issuing a sticker command.

Telegram `file_id` values are stored in MongoDB and reused by the same bot in groups and private chats.
