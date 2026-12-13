# crewboss-telegram

Talk to crewboss teams, tasks, and agents from allowed Telegram private chats and groups. Plain text in a private chat (or mentioning the bot in a group) goes to the configured default team; replies to bot messages go back to the referenced team, task, or run.

## CrewBoss identity and permissions

Map each Telegram user who should use this channel to a crewboss user. The channel name is `<mod>-<channel>`; for this mod it is `telegram-bot`:

```sh
crewboss user identity-add <user> telegram-bot:<telegram user id>
```

The configured Telegram chat and user allow-list remains the first filter. CrewBoss identities and their crewboss roles are the permission system for channel messages and commands; an unmapped sender sees the identity-add instruction returned by crewboss.

Requires crewboss 0.5 and Node.js 22.13 or newer. This mod has no dependencies.

## Set up the bot

1. In Telegram, open **@BotFather**, run `/newbot`, and save the bot token privately.
2. Send your new bot a message in a private chat.
3. Before enabling the channel, read `message.chat.id` (and `message.from.id`) from Telegram's `getUpdates` response.
4. Put the token, allowed chat IDs, and optional default team in the crewboss workspace environment or `.env`:

   ```dotenv
   TELEGRAM_BOT_TOKEN=your-bot-token
   TELEGRAM_CHAT_ID=123456789
   CREWBOSS_TEAM=Platform
   ```

`TELEGRAM_CHAT_ID` accepts comma-separated numeric IDs, including private chat IDs (positive) and group/supergroup chat IDs (negative). Only messages and button callbacks where **both** the chat ID and the sender's user ID are in `TELEGRAM_CHAT_ID` are processed. `CREWBOSS_TEAM` accepts a team name or ID; if unset, the bot selects the only team when exactly one exists and asks you to choose when there are none or several. Environment values take precedence over `.env`.

Keep `.env` private. The bot token can control the bot. Unauthorized chat and user IDs are logged to stderr without their message text.

## Group chats

1. Add your bot to the Telegram group or supergroup.
2. **Privacy mode:** Telegram enables Group Privacy by default (`@BotFather` → `/setprivacy`). You do **not** need to disable privacy mode — with it enabled, Telegram still delivers `@<bot>` mentions, replies to the bot's messages, and `/` commands.
3. **Allowed IDs:** Add **both** the group's negative chat ID and the user ID of every allowed participant to `TELEGRAM_CHAT_ID`:

   ```dotenv
   TELEGRAM_CHAT_ID=-1001234567890,123456789
   ```

In a group chat, the bot reads its username once via `getMe` and only handles messages that:

- mention `@<bot username>` (the mention is stripped before routing),
- reply directly to one of the bot's messages, or
- are slash commands addressed to the bot (`/cmd` or `/cmd@<bot username>`).

All other group chatter — including replies to humans or commands addressed to another bot (`/cmd@otherbot`) — is ignored silently.

## Which chats receive what

- **Team and task messages (`send`):** Delivered to every chat ID configured in `TELEGRAM_CHAT_ID` (private chats and groups alike). Because each user ID in `TELEGRAM_CHAT_ID` is also a private chat ID, every allowed user should start a private chat with the bot so Telegram permits delivery.
- **Run events (`question`, `blocked`, `finished`):** Relayed only to the specific chat that launched the run with `/agent`.
- **Command outputs and reply acknowledgements:** Sent back to the chat where the command or reply originated.

## Install and enable

From the crewboss workspace:

```sh
crewboss mod add github:OWNER/crewboss-telegram
```

Activate the `bot` channel in `crewboss.json` under `mods.telegram` (keep your other required settings; no top-level `channel` key and no `services` entry):

```json
{
  "mods": {
    "telegram": {
      "channels": ["bot"]
    }
  }
}
```

`crewboss serve` supervises the `telegram-bot` channel process automatically over stdin/stdout (no extra install step beyond crewboss's own setup).

The channel runs as a single process that long-polls Telegram while handling outgoing messages and run events from `crewboss serve`. Message delivery references are stored by crewboss itself; Telegram-specific state (update offset, delivery deduplication, chat-launched runs, run-event reply mappings, and per-chat numbered project/task listings) is saved atomically at `.crewboss/telegram/state.json` (pruned to 500 entries).

## Chat commands

| Command | Action |
| --- | --- |
| `/teams` | List teams. |
| `/team <name> <goal>` | Create a team. |
| `/members` | List members. |
| `/pause <team>` / `/resume <team>` | Pause or resume automatic team work. |
| `/agent <persona> <task>` | Launch an agent in the background. |
| `/runs` | List recent runs. |
| `/projects` | List projects. |
| `/tasks [number or project]` | List open tasks, optionally for a project. |
| `/recurring` | List recurring tasks and their status. |
| `/task <number or project> <title>` | Add a task. |
| `/done <number or id>` | Complete a task. |
| `/run <task>` | Start a recurring task in the background. |
| `/memory <query>` | Search memory notes and show the top 10 results. |
| `/help` or `/start` | Show this help. |

Reply directly to a team or task message to send a message by reference. Reply to an agent question or blocked event to answer that run. Question messages include **Yes** and **No** buttons, and role proposal buttons support **Approve** and **Reject**. Long responses are split below Telegram's 4096-character limit.

## Development

```sh
npm test
```

Tests use injected streams, fake Telegram responses, and fake timers. They make no network or real crewboss calls.
