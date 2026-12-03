# crewboss-telegram

Talk to your crewboss dot from Telegram. Send plain text to converse directly with your assistant; responsibility updates and agent questions arrive in the same allowed chat, and replies, Yes/No answers, and chat commands go back to crewboss.

Requires crewboss with dots and mod services, and Node.js 22.13 or newer. This mod has no dependencies.

## Talk to your dot

Just send a plain text message in the allowed Telegram chat. The listener sends it to your default dot with `crewboss dot say <dot> "<text>"` and shows Telegram's typing indicator while the dot prepares its reply.

The default dot is chosen in order:

1. `CREWBOSS_DOT` from the environment or workspace `.env` (dot name or ID).
2. If `CREWBOSS_DOT` is unset and `crewboss dot list --json` returns a single dot, that dot is used automatically.
3. If no dot or multiple dots exist, plain text replies with short help explaining how to create one or set `CREWBOSS_DOT`.

Outgoing messages from the dot display its name as the header; messages from one of its responsibilities display `<dot> · <responsibility title>`. Standalone duties without a dot keep their duty title.

Reply directly to a message to answer that exact thread:

- **Dot message:** calls `crewboss duty say --ref <ref>` and shows the typing indicator (crewboss starts the dot's turn immediately).
- **Responsibility or standalone duty message:** calls `crewboss duty say --ref <ref>` and spawns a detached `crewboss tick` so it responds right away. Use **Yes** or **No** on question buttons to send that choice.
- **Forwarded agent question or blocked event:** calls `crewboss say <run id> "<answer>"`.

## Set up the bot

1. In Telegram, open **@BotFather**, run `/newbot`, and save the bot token privately.
2. Send your new bot a message.
3. Before starting the listener, call Telegram's `getUpdates` endpoint and read `message.chat.id` from the response. For example, with the token in an environment variable:

   ```sh
   curl "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getUpdates"
   ```

4. Put the token, allowed chat ID, and optional default dot in the crewboss workspace environment, or in a workspace `.env` file:

   ```dotenv
   TELEGRAM_BOT_TOKEN=your-bot-token
   TELEGRAM_CHAT_ID=123456789
   CREWBOSS_DOT=Nova
   ```

`TELEGRAM_CHAT_ID` accepts a comma-separated list of private chat IDs. Only messages whose chat and sender are both in that list are processed; group chats are not supported. `CREWBOSS_DOT` is optional when your workspace has a single dot and accepts either a dot name or ID. Environment values take precedence over `.env` values. `CREWBOSS_BIN` optionally selects a crewboss executable; the default is `crewboss` on `PATH`. When crewboss sets `CREWBOSS_CONFIG`, every CLI call receives `--config` with that path.

Keep `.env` private. The bot token can control the bot. This repository ignores `.env` and `.crewboss/`; ensure the workspace also ignores them. The listener logs rejected chat and user IDs, without their message text.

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

Then install the scheduled services and duty timer:

```sh
crewboss routines install
```

The channel is called once per outgoing dot or duty message. The listener long-polls Telegram and follows crewboss events; crewboss restarts it if it fails. Its offset, message references, recent task and project listings, chat-launched runs, and partial deliveries are saved atomically at `.crewboss/telegram/state.json` in the workspace.

The state file keeps only the 500 most recent entries in each reference, outgoing delivery, and chat-launched run map. Task and project number listings keep at most 500 entries per chat. Replies to older duty messages whose reference has been pruned fall back to duty reference handling; older agent messages without a stored reference cannot be routed by reply.

## Chat commands

Plain text always talks to your default dot. Commands are also available for managing responsibilities, agents, tasks, routines, and memory:

| Command | Action |
| --- | --- |
| `/list` | Show numbered active, waiting, and paused responsibilities for the default dot. |
| `/new <goal>` | Create a read responsibility for the default dot. |
| `/new! <goal>` | Create a write responsibility for the default dot. |
| `/pause <number or id>` | Pause a responsibility or duty. |
| `/resume <number or id>` | Resume a responsibility or duty. |
| `/agent <persona> <task>` | Launch an agent in the background. Its run ID arrives with the started event. |
| `/runs` | Summarize recent started and finished events. Running status is inferred from the last 100 events. |
| `/projects` | List numbered projects. |
| `/tasks [number or project]` | List open tasks, optionally for a project. |
| `/task <number or project> <title>` | Add a task. Project numbers refer to the last `/projects` listing. |
| `/done <number or id>` | Complete a task. Numbers refer to the last `/tasks` listing. |
| `/routines` | List routines with their last status. |
| `/run <routine>` | Start a routine in the background. |
| `/memory <query>` | Search memory notes and show the top 10 results. |
| `/help` or `/start` | Show dot conversation info and commands by group. |

When an agent sends `crewboss notify --kind question|blocked`, the listener forwards the event to every allowed chat with the run name, repository, and run ID. Reply directly to that Telegram message to send `crewboss say <run id> "<answer>"`. crewboss reports when a run has already finished and can no longer read the answer. Runs launched with `/agent` also send a started message with the run ID and a finished message to the launching chat. The event follower starts at the latest event when the listener starts; after a child restart it resumes from the last event it processed. Long command output is split into Telegram messages under its 4096-character limit.

## Development

```sh
npm test
```

Tests use fake Telegram responses and fake crewboss processes. They make no network or real crewboss calls.
