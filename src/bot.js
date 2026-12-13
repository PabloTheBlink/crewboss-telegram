import { setTimeout as delayFor } from 'node:timers/promises';
import { loadSettings } from './settings.js';
import { readState, updateState } from './state.js';
import { telegram } from './telegram.js';
import { createProtocol } from './protocol.js';
import {
  formatAuthor,
  formatChunks,
  HELP,
  helpText,
  isGroupChat,
  splitMessage,
  stripBotMention,
} from './format.js';

export { HELP, helpText };

const COMMAND_RE = /^\/(team|teams|members|pause|resume|agent|runs|projects|tasks|recurring|task|done|run|memory|help|start)(?:@([A-Za-z0-9_]+))?(?:\s+([\s\S]*))?$/i;

function expectArray(value, label) {
  if (!Array.isArray(value)) throw new Error(`crewboss ${label} did not return an array.`);
  return value;
}

function resolveOutgoingRef(state, copyRef) {
  const split = copyRef.indexOf(':');
  if (split === -1) return copyRef;
  const chat = copyRef.slice(0, split);
  const messageId = Number(copyRef.slice(split + 1));
  if (!Number.isInteger(messageId)) return copyRef;
  for (const entry of Object.values(state.outgoing || {})) {
    if (entry?.ref && entry?.chats?.[chat]?.includes(messageId)) return entry.ref;
  }
  return copyRef;
}

function isReplyToBot(message, botInfo) {
  const replied = message.reply_to_message;
  if (!replied?.from?.is_bot || !replied.message_id) return false;
  if (botInfo?.id != null && replied.from.id != null) return replied.from.id === botInfo.id;
  return true;
}

export function createBot({
  settings = loadSettings(),
  protocol = null,
  input = process.stdin,
  output = process.stdout,
  fetch = globalThis.fetch,
  read = readState,
  update = updateState,
  log = console.error,
  sleep = (ms, signal) => delayFor(ms, undefined, { signal }),
  timers = globalThis,
  timeoutMs = 30_000,
} = {}) {
  let stopped = false;
  let pollController;
  let backoffController;
  let botInfo = null;
  let botInfoPromise = null;

  const api = (method, body, signal) => telegram(method, body, { token: settings.token, fetch, signal });
  const send = async (chat, value) => {
    let result;
    for (const text of splitMessage(value)) result = await api('sendMessage', { chat_id: chat, text });
    return result;
  };
  const sendTyping = async chat => {
    try { await api('sendChatAction', { chat_id: chat, action: 'typing' }); }
    catch (error) { log(`Telegram typing action: ${error.message}`); }
  };
  const authorized = (chat, user) =>
    settings.chats.includes(String(chat)) && settings.chats.includes(String(user));

  const getBotInfo = async () => {
    if (botInfo) return botInfo;
    if (!botInfoPromise) {
      botInfoPromise = api('getMe', {})
        .then(me => {
          botInfo = { id: me?.id ?? null, username: me?.username || null };
          return botInfo;
        })
        .catch(error => {
          botInfoPromise = null;
          throw error;
        });
    }
    return botInfoPromise;
  };

  const proto = protocol || createProtocol({
    input,
    output,
    timeoutMs,
    timers,
    log,
  });

  const resolveDefaultTeam = async () => {
    if (settings.team) return { ok: true, ref: settings.team, label: settings.team };
    return {
      ok: false,
      reason: 'Set CREWBOSS_TEAM=<name or id> in your environment or workspace .env to choose the default team.',
    };
  };

  const sender = user => ({ id: String(user?.id ?? ''), name: formatAuthor(user) });
  const sayRef = async (chat, ref, text, from) => {
    try { await proto.message({ text, from, reply_to: ref, target: null }); }
    catch (error) { await send(chat, `Could not send reply: ${error.message}`); return; }
    await send(chat, '→ conversation');
  };

  const sayRun = async (chat, runId, text, from) => {
    try { await proto.message({ text, from, reply_to: null, target: { run: runId } }); }
    catch (error) { await send(chat, `Could not send reply to run ${runId}: ${error.message}`); return; }
    await send(chat, `→ run ${runId}`);
  };

  const projectId = (chat, value) => {
    if (!value) throw new Error('Give a project number or ID. Use /projects.');
    if (!/^\d+$/.test(value)) return value;
    const id = read(settings.statePath).lastProjects[String(chat)]?.[Number(value) - 1];
    if (!id) throw new Error(`No project numbered ${value}. Use /projects.`);
    return id;
  };

  const sendRunEvent = async (chat, event, marker) => {
    const label = `${event.run_name || 'run'}${event.repo ? `@${event.repo}` : ''}`;
    const text = `${marker} ${label} (run ${event.run_id})\n${event.message || ''}`;
    for (const chunk of splitMessage(text)) {
      const result = await api('sendMessage', { chat_id: chat, text: chunk });
      if (!Number.isInteger(result?.message_id)) throw new Error('Telegram sendMessage returned no message ID.');
      await update(settings.statePath, state => {
        state.refRun[`${chat}:${result.message_id}`] = String(event.run_id);
      });
    }
  };

  async function handleSend(message) {
    if (!message || typeof message !== 'object') throw new Error('Invalid channel send request.');
    const { team = null, task = null, owner = null, kind, text, message_id: messageId } = message;
    if ((team !== null && (!team.id || !team.name)) ||
        (task !== null && (!task.id || !task.title)) ||
        !['message', 'question', 'error'].includes(kind) ||
        typeof text !== 'string' ||
        !Number.isInteger(messageId)) {
      throw new Error('Invalid channel send request.');
    }
    const key = String(messageId);
    const existing = read(settings.statePath).outgoing[key];
    if (existing?.ref) return existing.ref;

    const chunks = formatChunks({ team, task, owner, kind, text });
    const delivered = existing?.chats || {};
    let lastRef = null;

    for (const chat of settings.chats) {
      for (let index = 0; index < chunks.length; index++) {
        if (delivered[chat]?.[index]) {
          lastRef = `${chat}:${delivered[chat][index]}`;
          continue;
        }
        const body = { chat_id: chat, text: chunks[index], parse_mode: 'HTML' };
        if (index === chunks.length - 1 && kind === 'question') {
          body.reply_markup = {
            inline_keyboard: [[
              { text: 'Yes', callback_data: `q:${messageId}:yes` },
              { text: 'No', callback_data: `q:${messageId}:no` },
            ]],
          };
        }
        const result = await api('sendMessage', body);
        if (!Number.isInteger(result?.message_id)) throw new Error('Telegram sendMessage returned no message ID.');
        lastRef = `${chat}:${result.message_id}`;
        await update(settings.statePath, state => {
          state.outgoing[key] ||= { chats: {} };
          state.outgoing[key].chats ||= {};
          state.outgoing[key].chats[chat] ||= [];
          state.outgoing[key].chats[chat][index] = result.message_id;
        });
      }
    }

    await update(settings.statePath, state => {
      state.outgoing[key] ||= { chats: {} };
      state.outgoing[key].ref = lastRef;
    });
    return lastRef;
  }

  async function handleEvent(event) {
    if (event?.kind === 'approval_requested') {
      const text = `⚠️ Approval requested\n${event.action || ''}\n${event.detail || ''}${event.expires_at ? `\nExpires: ${event.expires_at}` : ''}`;
      for (const chat of settings.chats) await api('sendMessage', { chat_id: chat, text, reply_markup: { inline_keyboard: [[
        { text: 'Yes', callback_data: `a:${event.approval_id}:yes` },
        { text: 'No', callback_data: `a:${event.approval_id}:no` },
      ]] } });
      return;
    }
    if (!event || !Number.isInteger(event.run_id)) return;
    if (!['question', 'blocked', 'finished'].includes(event.kind)) return;
    const chat = read(settings.statePath).chatRuns[String(event.run_id)];
    if (!chat) return;
    const marker = event.kind === 'question' ? '❓' : event.kind === 'blocked' ? '⛔' : '✅';
    await sendRunEvent(chat, event, marker);
  }

  async function handleCommand(chat, action, argument, from) {
    const call = (operation, input) => proto.call(operation, input, from);
    try {
      if (action === 'help' || action === 'start') {
        await send(chat, helpText(settings.team));
      } else if (action === 'team') {
        const match = /^(\S+)\s+([\s\S]+)$/.exec(argument || '');
        if (!match) throw new Error('Usage: /team <name> <goal>');
        const result = await call('team_add', { name: match[1], goal: match[2] });
        await send(chat, `Created team ${result.name} (${result.id}).`);
      } else if (action === 'teams') {
        const teams = expectArray(await call('team_list', {}), 'team_list');
        await send(chat, teams.length
          ? teams.map(team => `${team.name} (${team.id})${team.paused_at ? ' — paused' : ''}`).join('\n')
          : 'No teams.');
      } else if (action === 'members') {
        const members = expectArray(await call('member_list', {}), 'member_list');
        await send(chat, members.length
          ? members.map(member => `${member.name} (${member.id})${member.team_name ? ` — ${member.team_name}` : ''}`).join('\n')
          : 'No members.');
      } else if (action === 'pause' || action === 'resume') {
        if (!argument) throw new Error(`Usage: /${action} <team>`);
        await call(action === 'pause' ? 'team_pause' : 'team_resume', { id: argument });
        await send(chat, `${action === 'pause' ? 'Paused' : 'Resumed'} ${argument}.`);
      } else if (action === 'agent') {
        const match = /^(\S+)\s+([\s\S]+)$/.exec(argument || '');
        if (!match) throw new Error('Usage: /agent <persona> <task>');
        const [, persona, task] = match;
        const result = await call('agent_start', { persona, task });
        if (Number.isInteger(result?.run_id)) {
          await update(settings.statePath, state => {
            state.chatRuns[String(result.run_id)] = String(chat);
          });
          await send(chat, `Launched ${result.persona || persona} (run ${result.run_id}).`);
        } else {
          await send(chat, `Launched ${persona}.`);
        }
      } else if (action === 'runs') {
        const runs = expectArray(await call('runs_list', { limit: 20 }), 'runs_list');
        await send(chat, runs.length
          ? `Recent runs:\n${runs.map(run => `#${run.id} ${run.name || 'run'}${run.repo ? `@${run.repo}` : ''} — ${run.status}${run.summary ? `: ${String(run.summary).replace(/\s+/g, ' ').slice(0, 100)}` : ''}`).join('\n')}`
          : 'No recent runs.');
      } else if (action === 'projects') {
        const projects = expectArray(await call('projects_list', {}), 'projects_list');
        await update(settings.statePath, state => {
          state.lastProjects[String(chat)] = projects.slice(0, 500).map(project => String(project.id));
        });
        await send(chat, projects.length
          ? projects.slice(0, 500).map((project, index) => `${index + 1}. ${project.name} (${project.id})`).join('\n')
          : 'No projects.');
      } else if (action === 'tasks') {
        const inputArg = { status: 'open' };
        if (argument) inputArg.project = projectId(chat, argument);
        const tasks = expectArray(await call('task_list', inputArg), 'task_list');
        await update(settings.statePath, state => {
          state.lastTasks[String(chat)] = tasks.slice(0, 500).map(task => String(task.id));
        });
        await send(chat, tasks.length
          ? tasks.slice(0, 500).map((task, index) => `${index + 1}. ${task.title} (${task.id}) [${task.project}]`).join('\n')
          : 'No open tasks.');
      } else if (action === 'recurring') {
        const tasks = expectArray(await call('task_list', { recurring: true, status: 'all' }), 'task_list');
        await send(chat, tasks.length
          ? tasks.map(task => `${task.name || task.title} (${task.id}) — ${task.awaiting_reply ? 'waiting for reply' : task.status}${task.next_run ? `; next: ${task.next_run}` : ''}`).join('\n')
          : 'No recurring tasks.');
      } else if (action === 'task') {
        const match = /^(\S+)\s+([\s\S]+)$/.exec(argument || '');
        if (!match) throw new Error('Usage: /task <number or project> <title>');
        const project = projectId(chat, match[1]);
        const result = await call('task_add', { project, title: match[2] });
        await send(chat, `Created task ${result.id} in ${project}.`);
      } else if (action === 'done') {
        if (!argument || /\s/.test(argument)) throw new Error('Usage: /done <number or id>');
        let id = argument;
        if (/^\d+$/.test(argument) && argument.length !== 8) {
          id = read(settings.statePath).lastTasks[String(chat)]?.[Number(argument) - 1];
          if (!id) throw new Error(`No task numbered ${argument}. Use /tasks.`);
        }
        await call('task_done', { id });
        await send(chat, `Completed task ${id}.`);
      } else if (action === 'run') {
        if (!argument) throw new Error('Usage: /run <task>');
        await call('task_run', { id: argument });
        await send(chat, `Started task ${argument}.`);
      } else if (action === 'memory') {
        if (!argument) throw new Error('Usage: /memory <query>');
        const notes = expectArray(await call('memory_search', { query: argument, limit: 10 }), 'memory_search');
        await send(chat, notes.length
          ? notes.map(note => `#${note.id} [${note.scope}] ${note.text}`).join('\n')
          : 'No matching memory.');
      }
    } catch (error) {
      await send(chat, `Could not complete command: ${error.message}`);
    }
  }

  async function handleUpdate(updateItem) {
    const callback = updateItem.callback_query;
    if (callback) {
      const chat = callback.message?.chat?.id;
      if (!authorized(chat, callback.from?.id)) {
        log(`Telegram: ignored unauthorized callback from ${callback.from?.id} in ${chat}.`);
        return;
      }
      const proposalMatch = /^p:(\d+):(approve|reject)$/.exec(callback.data || '');
      const questionMatch = /^q:\d+:(yes|no)$/.exec(callback.data || '');
      const approvalMatch = /^a:(\d+):(yes|no)$/.exec(callback.data || '');
      if ((!proposalMatch && !questionMatch && !approvalMatch) || !callback.message?.message_id) return;
      await api('answerCallbackQuery', { callback_query_id: callback.id });
      if (approvalMatch) {
        const [, id, decision] = approvalMatch;
        const choice = decision === 'yes' ? 'Yes' : 'No';
        try { await proto.message({ text: choice, from: sender(callback.from), reply_to: `approval:${id}` }); }
        catch (error) { await send(chat, error.message); return; }
        try { await api('editMessageText', { chat_id: chat, message_id: callback.message.message_id, text: `${callback.message.text || ''}\n\nOutcome: ${choice}`, reply_markup: { inline_keyboard: [] } }); }
        catch (error) { log(`Telegram edit after approval: ${error.message}`); }
        return;
      }
      if (proposalMatch) {
        const [, id, decision] = proposalMatch;
        try {
          await proto.call(decision === 'approve' ? 'proposal_approve' : 'proposal_reject', { id: Number(id) }, sender(callback.from));
        } catch (error) {
          await send(chat, `Could not ${decision} proposal ${id}: ${error.message}`);
          return;
        }
        const statusWord = decision === 'approve' ? 'approved' : 'rejected';
        try {
          await api('editMessageText', {
            chat_id: chat,
            message_id: callback.message.message_id,
            text: `${callback.message.text || ''}\n\nProposal #${id} ${statusWord}.`,
            reply_markup: { inline_keyboard: [] },
          });
        } catch (error) { log(`Telegram edit after proposal decision: ${error.message}`); }
        return;
      }
      const copyRef = `${chat}:${callback.message.message_id}`;
      const state = read(settings.statePath);
      const ref = resolveOutgoingRef(state, copyRef);
      const choice = questionMatch[1] === 'yes' ? 'Yes' : 'No';
      try {
        await proto.message({ text: choice, from: sender(callback.from), reply_to: ref, target: null });
      } catch (error) {
        await send(chat, `Could not send reply: ${error.message}`);
        return;
      }
      try {
        await api('editMessageText', {
          chat_id: chat,
          message_id: callback.message.message_id,
          text: `${callback.message.text || ''}\n\nAnswered: ${choice}`,
          reply_markup: { inline_keyboard: [] },
        });
      } catch (error) { log(`Telegram edit after reply: ${error.message}`); }
      await send(chat, '→ conversation');
      return;
    }

    const message = updateItem.message;
    if (!message?.text) return;
    const chat = message.chat?.id;
    if (!authorized(chat, message.from?.id)) {
      log(`Telegram: ignored unauthorized message from ${message.from?.id} in ${chat}.`);
      return;
    }
    const rawText = message.text.trim();
    if (!rawText) return;

    const group = isGroupChat(message.chat);
    const info = group ? await getBotInfo() : null;
    const replyToBot = isReplyToBot(message, info);

    let text = rawText;
    let mentioned = false;
    if (group) {
      const stripped = stripBotMention(rawText, info?.username);
      mentioned = stripped.mentioned;
      text = stripped.text;
    }

    const command = COMMAND_RE.exec(text);
    if (command) {
      const targetBot = command[2];
      if (group && targetBot) {
        if (!info?.username || targetBot.toLowerCase() !== info.username.toLowerCase()) return;
      }
      await handleCommand(chat, command[1].toLowerCase(), command[3]?.trim(), sender(message.from));
      return;
    }

    if (group) {
      if (!mentioned && !replyToBot) return;
      if (!text) return;
    }

    const from = sender(message.from);
    if (replyToBot) {
      const copyRef = `${chat}:${message.reply_to_message.message_id}`;
      const state = read(settings.statePath);
      if (state.refRun[copyRef]) {
        await sayRun(chat, Number(state.refRun[copyRef]), text, from);
        return;
      }
      const ref = resolveOutgoingRef(state, copyRef);
      await sayRef(chat, ref, text, from);
      return;
    }

    let team;
    try { team = await resolveDefaultTeam(); }
    catch (error) { await send(chat, `Could not resolve default team: ${error.message}`); return; }
    if (!team.ok) { await send(chat, team.reason); return; }
    try { await proto.message({ text, from, reply_to: null, target: { team: team.ref } }); }
    catch (error) { await send(chat, `Could not send message: ${error.message}`); return; }
    await sendTyping(chat);
  }

  async function pollOnce() {
    const offset = read(settings.statePath).offset;
    pollController = new AbortController();
    let updates;
    try {
      updates = await api('getUpdates', { offset, timeout: 50, allowed_updates: ['message', 'callback_query'] }, pollController.signal);
    } finally {
      pollController = undefined;
    }
    if (stopped) return;
    for (const item of updates) {
      try { await handleUpdate(item); }
      catch (error) { log(`Telegram update ${item.update_id}: ${error.message}`); }
      await update(settings.statePath, state => { state.offset = Math.max(state.offset, item.update_id + 1); });
    }
  }

  const stop = () => {
    if (stopped) return;
    stopped = true;
    pollController?.abort();
    backoffController?.abort();
    proto.close();
  };

  proto.setHandlers?.({ onSend: handleSend, onEvent: handleEvent, onClose: stop });

  async function run() {
    proto.start?.();
    let delay = 1000;
    while (!stopped) {
      try { await pollOnce(); delay = 1000; }
      catch (error) {
        if (stopped && error.name === 'AbortError') break;
        if (error.status === 401 || error.status === 409) {
          log(`Telegram bot: ${error.message}. Check the token or stop the other bot poller.`);
        } else {
          log(`Telegram bot: ${error.message}`);
        }
        if (!stopped) {
          backoffController = new AbortController();
          try { await sleep(delay, backoffController.signal); }
          catch (sleepError) { if (!stopped || sleepError.name !== 'AbortError') throw sleepError; }
          finally { backoffController = undefined; }
        }
        delay = Math.min(delay * 2, 60000);
      }
    }
    stop();
  }

  return { handleSend, handleEvent, handleUpdate, pollOnce, run, stop, protocol: proto };
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  try {
    const bot = createBot();
    process.once('SIGTERM', () => bot.stop());
    process.once('SIGINT', () => bot.stop());
    await bot.run();
  } catch (error) {
    console.error(`Telegram bot: ${error.message}`);
    process.exitCode = 1;
  }
}
