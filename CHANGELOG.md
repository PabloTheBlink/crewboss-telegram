# Changelog

## 1.0.0

- Migrate to the crewboss 0.5 long-running channel protocol (`channels: ["bot"]` over stdin/stdout newline-delimited JSON); remove the old one-shot `channel.js` plugin, `listen` service, and CLI shell-outs (`src/crewboss.js`).
- Run Telegram long-polling and crewboss `send`/`event`/`call`/`message` handling in a single process (`src/bot.js`) with a dedicated request/response protocol module (`src/protocol.js`).
- Route replies via `reply_to` refs (with `ref` set to the last chunk `<chat>:<message_id>`), plain text via `target: { team }`, run replies via `target: { run }`, and all slash commands and proposal buttons via `call`.
- Simplify `.crewboss/telegram/state.json` to keep only Telegram state (offset, delivery deduplication, chat-launched runs, run-event mappings, and numbered listings) and drop legacy `refDuty`/`refConversation`/`refs` maps.
- Add group and supergroup chat support: allow negative chat IDs in `TELEGRAM_CHAT_ID`, require both chat and sender user to be authorized, fetch bot identity once via `getMe`, and respond only to `@<bot>` mentions (stripping the mention), replies to the bot's messages, and `/cmd` or `/cmd@<bot>` commands while silently ignoring other chatter.

## 0.4.1

- Send channel messages with only their team or task heading and stored text; keep Yes/No actions for questions.

## 0.4.0

- Port the listener and channel plugin to crewboss 0.4 teams, members, unified tasks, and the new channel payload.
- Route plain text to the configured/default team, support creating/listing/pausing/resuming teams, and reply to team or task messages by reference.
- Add compact team activity headers with goals, metrics, today's member work, pending questions, and approve/reject controls for role proposals.
- Replace routine commands with task runs and update the mod manifest and setup guide for crewboss 0.4.

## 0.3.0

- Make Telegram a conversation with your default dot: plain text calls `crewboss dot say` without spawning `tick`, shows Telegram's typing indicator, and skips the acknowledgement message.
- Resolve the default dot from `CREWBOSS_DOT` (environment or workspace `.env`) or automatically when exactly one dot exists, with short setup help when none or several exist.
- Format outgoing messages with the dot name (and ` · <responsibility title>` for responsibilities) and avoid extra `tick` spawns when replying to the dot's own messages.
- Scope `/list`, `/new`, and `/new!` to the default dot (`--dot`), update `/help` to lead with talking to the dot, and remove the last-duty plain-text fallback while keeping state pruning.

## 0.2.0

- Forward agent questions and blocked events to allowed chats, route replies to `crewboss say`, and report completion of chat-launched runs.
- Add background agent and routine launches, recent runs, project and task management, memory search, and grouped help commands.
- Persist run routing and numbered listings, and split long Telegram responses.

## 0.1.0

- Add Telegram channel delivery with HTML escaping, message splitting, question buttons, and reply references.
- Add a Telegram listener for duty replies, Yes/No answers, and chat commands.
- Persist polling offset and duty routing state atomically in the crewboss workspace.
- Add offline tests for settings, delivery, routing, commands, and polling failures.
# 2.0.0

- Adopt the CrewBoss 1.0 channel protocol: send Telegram identity on every message and call; CrewBoss resolves authors and permissions.
- Render approval requests with Yes/No buttons and relay answers to CrewBoss.
- Remove the userless startup/default-team listing call.
