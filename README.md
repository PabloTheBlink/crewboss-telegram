# crewboss-telegram

Talk to your always-on crewboss duties from your phone. Duty messages arrive in an allowed Telegram chat; replies, Yes/No answers, and chat commands go back to crewboss.

Requires crewboss with mod services and Node.js 22.13 or newer. This mod has no dependencies.

## Set up the bot

1. In Telegram, open **@BotFather**, run `/newbot`, and save the bot token privately.
2. Send your new bot a message.
3. Before starting the listener, call Telegram's `getUpdates` endpoint and read `message.chat.id` from the response. For example, with the token in an environment variable:

   ```sh
   curl "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getUpdates"
   ```

4. Put the token and allowed chat ID in the crewboss workspace environment, or in a workspace `.env` file:

   ```dotenv
   TELEGRAM_BOT_TOKEN=your-bot-token
   TELEGRAM_CHAT_ID=123456789
   ```

`TELEGRAM_CHAT_ID` accepts a comma-separated list of private chat IDs. Only messages whose chat and sender are both in that list are processed; group chats are not supported. Environment values take precedence over `.env` values. `CREWBOSS_BIN` optionally selects a crewboss executable; the default is `crewboss` on `PATH`. When crewboss sets `CREWBOSS_CONFIG`, every CLI call receives `--config` with that path.

Keep `.env` private. The bot token can control the bot. This repository ignores `.env` and `.crewboss/`; ensure the workspace also ignores them. The listener logs rejected chat and user IDs, without their message text.

## Install and enable

From the crewboss workspace:

```sh
crewboss mod add github:PabloTheBlink/crewboss-telegram
```

Add these keys to the existing `crewboss.json` (keep its other required settings):

```json
{
  "channel": {
    "command": ["node", ".crewboss/mods/telegram/src/channel.js"]
  },
  "mods": {
    "telegram": { "services": ["listen"] }
  }
}
```

Then install the scheduled services and duty timer:

```sh
crewboss routines install
```

The channel is called once per outgoing duty message. The listener long-polls Telegram and is restarted by crewboss if it fails. Its offset, last duty per chat, message references, and partial deliveries are saved atomically at `.crewboss/telegram/state.json` in the workspace.

The state file keeps only the 500 most recent message references, reference duties, and outgoing delivery records in each map. Replies to older messages whose reference has been pruned fall back to the normal no-target handling.

## Chat commands

| Command | Action |
| --- | --- |
| `/new <goal>` | Create a read duty. |
| `/new! <goal>` | Create a write duty. |
| `/list` | Show numbered active, waiting and paused duties. |
| `/pause <number or id>` | Pause a duty. |
| `/resume <number or id>` | Resume a duty. |
| `/help` or `/start` | Show help. |

Reply directly to a duty's Telegram message to answer that duty. Use **Yes** or **No** on a question's buttons to send that choice. Ordinary text goes to the last duty that sent a message to the chat. Each successful answer starts a detached `crewboss tick`, so the duty can respond without waiting for the scheduled timer. The listener briefly acknowledges the answer in Telegram.

## Development

```sh
npm test
```

Tests use fake Telegram responses and fake crewboss processes. They make no network or real crewboss calls.
