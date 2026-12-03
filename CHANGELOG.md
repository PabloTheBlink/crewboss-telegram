# Changelog

## 0.2.0

- Forward agent questions and blocked events to allowed chats, route replies to `crewboss say`, and report completion of chat-launched runs.
- Add background agent and routine launches, recent runs, project and task management, memory search, and grouped help commands.
- Persist run routing and numbered listings, and split long Telegram responses.

## 0.1.0

- Add Telegram channel delivery with HTML escaping, message splitting, question buttons, and reply references.
- Add a Telegram listener for duty replies, Yes/No answers, and chat commands.
- Persist polling offset and duty routing state atomically in the crewboss workspace.
- Add offline tests for settings, delivery, routing, commands, and polling failures.
