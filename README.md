# crewboss-telegram

Talk to crewboss teams and tasks from an allowed Telegram chat. Plain text goes to the configured default team; replies to bot messages go back to the referenced team or task. Team messages include a compact activity header with the goal, metric, today's member work, pending questions, and role proposals with approve/reject buttons.

Requires crewboss 0.4 and Node.js 22.13 or newer. This mod has no dependencies.

## Set up the bot

1. In Telegram, open **@BotFather**, run `/newbot`, and save the bot token privately.
2. Send your new bot a message.
3. Before starting the listener, read `message.chat.id` from Telegram's `getUpdates` response.
4. Put the token, allowed chat ID, and optional default team in the crewboss workspace environment or `.env`:

   ```dotenv
   TELEGRAM_BOT_TOKEN=your-bot-token
   TELEGRAM_CHAT_ID=123456789
   CREWBOSS_TEAM=Platform
   ```

`TELEGRAM_CHAT_ID` accepts comma-separated private chat IDs. Only messages whose chat and sender are both in that list are processed; group chats are not supported. `CREWBOSS_TEAM` accepts a team name or ID. If it is unset, the listener selects the only team when exactly one exists and asks you to choose when there are none or several. Environment values take precedence over `.env`. `CREWBOSS_BIN` optionally selects the crewboss executable; the default is `crewboss`. When crewboss sets `CREWBOSS_CONFIG`, every CLI call receives `--config` with that path.

Keep `.env` private. The bot token can control the bot. The listener logs rejected chat and user IDs, without their message text.

## Install and enable

From the crewboss workspace:

```sh
crewboss mod add github:OWNER/crewboss-telegram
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

Then install the mod services:

```sh
crewboss install
```

The channel plugin is called for outgoing team or task messages. The listener long-polls Telegram and follows crewboss events; crewboss restarts it if it fails. Its offset, message references, recent task and project listings, chat-launched runs, and partial deliveries are saved atomically at `.crewboss/telegram/state.json` in the workspace. The state file keeps the 500 newest references, deliveries, and run mappings; task and project number listings keep at most 500 entries per chat.

## Chat commands

| Command | Action |
| --- | --- |
| `/teams` | List teams. |
| `/team <name> <goal>` | Create a team. |
| `/members` | List members. |
| `/pause <team>` / `/resume <team>` | Pause or resume automatic team work. |
| `/agent <persona> <task>` | Launch an agent in the background. |
| `/runs` | Summarize recent run events. |
| `/projects` | List projects. |
| `/tasks [number or project]` | List open tasks, optionally for a project. |
| `/recurring` | List recurring tasks and their status. |
| `/task <number or project> <title>` | Add a task. |
| `/done <number or id>` | Complete a task. |
| `/run <task>` | Start a task in the background. |
| `/memory <query>` | Search memory notes and show the top 10 results. |
| `/help` or `/start` | Show this help. |

Reply directly to a team or task message to send a message by reference. Reply to an agent question or blocked event to answer that run. Team role proposals include **Approve** and **Reject** buttons. Question messages include **Yes** and **No** buttons. The listener starts event following at the latest event and resumes from the last processed event after a restart. Long responses are split below Telegram's 4096-character limit.

## Development

```sh
npm test
```

Tests use fake Telegram responses and fake crewboss processes. They make no network or real crewboss calls.
