import { spawn as nodeSpawn } from 'node:child_process';
import { setTimeout as delayFor } from 'node:timers/promises';
import { loadSettings } from './settings.js';
import { readState, updateState } from './state.js';
import { telegram } from './telegram.js';
import { cliArgs, runCrewboss, runDetached, tickDetached } from './crewboss.js';

export function helpText(dotName) {
  return `Just talk to ${dotName || 'your dot'} — send plain text and it answers directly.\n\n` +
    'Responsibilities:\n' +
    '/list — list responsibilities\n' +
    '/new <goal> — create a read responsibility\n' +
    '/new! <goal> — create a write responsibility\n' +
    '/pause <number or id>\n' +
    '/resume <number or id>\n' +
    'Agents:\n' +
    '/agent <persona> <task> — launch an agent\n' +
    '/runs — recent run events\n' +
    'Tasks:\n' +
    '/projects — list projects\n' +
    '/tasks [number or project] — list open tasks\n' +
    '/task <number or project> <title> — add a task\n' +
    '/done <number or id> — complete a task\n' +
    'Routines:\n' +
    '/routines — list routines and last status\n' +
    '/run <routine> — start a routine\n' +
    'Memory:\n' +
    '/memory <query> — search notes\n' +
    '/help — show this help\n' +
    'Reply to a responsibility or agent message to answer it directly.';
}

export const HELP = helpText();

export function splitMessage(value, limit = 4096) {
  const chunks = [];
  let chunk = '';
  for (const character of String(value)) {
    if (chunk.length + character.length > limit) { chunks.push(chunk); chunk = ''; }
    chunk += character;
  }
  if (chunk || !chunks.length) chunks.push(chunk);
  return chunks;
}

function parseArray(value, label) {
  const result = JSON.parse(value);
  if (!Array.isArray(result)) throw new Error(`crewboss ${label} did not return an array.`);
  return result;
}

export function createListener({
  settings = loadSettings(), fetch = globalThis.fetch, spawn = nodeSpawn,
  read = readState, update = updateState, log = console.error, now = Date.now,
  sleep = (ms, signal) => delayFor(ms, undefined, { signal }),
} = {}) {
  let stopped = false;
  let pollController;
  let backoffController;
  let eventChild;
  let eventBackoffController;
  let lastEventId;
  let launchSequence = 0;
  const api = (method, body, signal) => telegram(method, body, { token: settings.token, fetch, signal });
  const cli = args => runCrewboss(settings, args, spawn);
  const send = async (chat, value) => {
    let result;
    for (const text of splitMessage(value)) result = await api('sendMessage', { chat_id: chat, text });
    return result;
  };
  const sendTyping = async chat => {
    try { await api('sendChatAction', { chat_id: chat, action: 'typing' }); }
    catch (error) { log(`Telegram typing action: ${error.message}`); }
  };
  const authorized = (chat, user) => settings.chats.includes(String(chat)) && settings.chats.includes(String(user));
  const resolveDefaultDot = async () => {
    if (settings.dot) return { ok: true, ref: settings.dot, label: settings.dot };
    const list = parseArray(await cli(['dot', 'list', '--json']), 'dot list');
    if (list.length === 1) {
      const dot = list[0];
      const ref = dot?.id || dot?.name;
      const label = dot?.name || dot?.id;
      if (!ref) throw new Error('crewboss dot list returned an invalid dot.');
      return { ok: true, ref: String(ref), label: String(label) };
    }
    if (list.length === 0) {
      return {
        ok: false,
        reason: 'No dot exists yet. Create one with `crewboss dot add <name>`, or set CREWBOSS_DOT=<name or id> in your environment or workspace .env.',
      };
    }
    const names = list.map(dot => dot?.name || dot?.id).filter(Boolean).join(', ');
    return {
      ok: false,
      reason: `Multiple dots exist (${names}). Set CREWBOSS_DOT=<name or id> in your environment or workspace .env to choose the default dot.`,
    };
  };
  const requireDot = async () => {
    const dot = await resolveDefaultDot();
    if (!dot.ok) throw new Error(dot.reason);
    return dot;
  };
  const duties = async () => {
    const dot = await requireDot();
    const parsed = parseArray(await cli(['duty', 'list', '--dot', dot.ref, '--json']), 'duty list');
    return parsed.filter(duty => duty.status === 'active' || duty.status === 'paused' || duty.awaiting_reply);
  };
  const targetDuty = async value => {
    if (!value) throw new Error('Give a duty number or ID. Use /list to see duties.');
    if (/^[0-9a-f]{8}$/i.test(value)) return value;
    if (!/^\d+$/.test(value)) return value;
    const list = await duties();
    const duty = list[Number(value) - 1];
    if (!duty) throw new Error(`No duty numbered ${value}. Use /list.`);
    return duty.id;
  };
  const say = async (chat, targetArgs, text, { label, home = false } = {}) => {
    try { await cli(['duty', 'say', ...targetArgs, text]); }
    catch (error) { await send(chat, `Could not send reply: ${error.message}`); return; }
    if (home) { await sendTyping(chat); return; }
    tickDetached(settings, spawn);
    await send(chat, `→ ${label || targetArgs.at(-1)}`);
  };
  const sayRun = async (chat, runId, text) => {
    try { await cli(['say', String(runId), text]); }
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
      if (!Number.isInteger(result.message_id)) throw new Error('Telegram sendMessage returned no message ID.');
      await update(settings.statePath, state => {
        state.refRun[`${chat}:${result.message_id}`] = String(event.run_id);
      });
    }
  };

  async function handleEvent(event) {
    if (!event || !Number.isInteger(event.id) || !Number.isInteger(event.run_id)) return;
    await routeEvent(event);
    lastEventId = Math.max(lastEventId || 0, event.id);
  }

  async function routeEvent(event) {
    if (event.kind === 'started') {
      const label = `${event.run_name || ''}${event.repo ? `@${event.repo}` : ''}`;
      const candidate = Object.entries(read(settings.statePath).pendingAgents).find(([, pending]) =>
        event.message === `${label}: ${pending.task}`);
      if (!candidate) return;
      const [key, pending] = candidate;
      await update(settings.statePath, state => {
        delete state.pendingAgents[key];
        state.chatRuns[event.run_id] = pending.chat;
      });
      await sendRunEvent(pending.chat, event, '▶️');
      return;
    }
    if (event.kind === 'question' || event.kind === 'blocked') {
      for (const chat of settings.chats) await sendRunEvent(chat, event, event.kind === 'question' ? '❓' : '⛔');
      return;
    }
    if (event.kind === 'finished') {
      const chat = read(settings.statePath).chatRuns[String(event.run_id)];
      if (chat) await sendRunEvent(chat, event, '✅');
    }
  }

  async function watchEvents() {
    let delay = 1000;
    while (!stopped) {
      let child;
      try {
        const args = ['events', '--follow', '--all-sessions', '--json'];
        if (lastEventId !== undefined) args.push('--since', String(lastEventId));
        child = spawn(settings.bin, cliArgs(settings, args), { cwd: settings.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
        eventChild = child;
        let buffer = '';
        let processing = Promise.resolve();
        let failed = false;
        const line = value => {
          if (!value.trim() || failed) return;
          processing = processing.then(async () => {
            if (failed) return;
            let event;
            try { event = JSON.parse(value); await handleEvent(event); }
            catch (error) {
              failed = true;
              if (lastEventId === undefined && Number.isInteger(event?.id)) lastEventId = event.id - 1;
              log(`Telegram events: ${error.message}`);
              child.kill();
            }
          });
        };
        child.stdout.on('data', chunk => {
          buffer += chunk.toString();
          let index;
          while ((index = buffer.indexOf('\n')) >= 0) {
            line(buffer.slice(0, index));
            buffer = buffer.slice(index + 1);
          }
        });
        child.stderr.on('data', chunk => log(`Telegram events: ${String(chunk).trim()}`));
        await new Promise(resolve => {
          child.once('error', error => { log(`Telegram events: ${error.message}`); resolve(); });
          child.once('close', resolve);
        });
        if (buffer.trim()) line(buffer);
        await processing;
      } catch (error) { log(`Telegram events: ${error.message}`); }
      finally { if (eventChild === child) eventChild = undefined; }
      if (stopped) break;
      eventBackoffController = new AbortController();
      try { await sleep(delay, eventBackoffController.signal); }
      catch (error) { if (!stopped || error.name !== 'AbortError') throw error; }
      finally { eventBackoffController = undefined; }
      delay = Math.min(delay * 2, 60000);
    }
  }

  async function handle(updateItem) {
    const callback = updateItem.callback_query;
    if (callback) {
      const chat = callback.message?.chat?.id;
      if (!authorized(chat, callback.from?.id)) { log(`Telegram: ignored unauthorized callback from ${callback.from?.id} in ${chat}.`); return; }
      const match = /^q:\d+:(yes|no)$/.exec(callback.data || '');
      if (!match || !callback.message?.message_id) return;
      await api('answerCallbackQuery', { callback_query_id: callback.id });
      const copyRef = `${chat}:${callback.message.message_id}`;
      const state = read(settings.statePath);
      const ref = state.refs[copyRef] || copyRef;
      const info = state.refDuty[ref];
      const home = Boolean(info?.home);
      const choice = match[1] === 'yes' ? 'Yes' : 'No';
      try {
        await cli(['duty', 'say', '--ref', ref, choice]);
      } catch (error) { await send(chat, `Could not send reply: ${error.message}`); return; }
      if (!home) tickDetached(settings, spawn);
      try {
        await api('editMessageText', {
          chat_id: chat, message_id: callback.message.message_id,
          text: `${callback.message.text || ''}\n\nAnswered: ${choice}`,
        });
      } catch (error) { log(`Telegram edit after reply: ${error.message}`); }
      if (home) await sendTyping(chat);
      else await send(chat, `→ ${info?.title || 'duty'}`);
      return;
    }
    const message = updateItem.message;
    if (!message?.text) return;
    const chat = message.chat?.id;
    if (!authorized(chat, message.from?.id)) { log(`Telegram: ignored unauthorized message from ${message.from?.id} in ${chat}.`); return; }
    const text = message.text.trim();
    if (!text) return;
    const command = /^\/(new!?|list|pause|resume|agent|runs|projects|tasks|task|done|routines|run|memory|help|start)(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(text);
    if (command) {
      const action = command[1].toLowerCase();
      const argument = command[2]?.trim();
      try {
        if (action === 'help' || action === 'start') {
          let label = settings.dot;
          if (!label) {
            try {
              const dot = await resolveDefaultDot();
              if (dot.ok) label = dot.label;
            } catch { /* fall back to generic help when dot list fails */ }
          }
          await send(chat, helpText(label));
        } else if (action === 'new' || action === 'new!') {
          if (!argument) throw new Error(`Usage: /${action} <goal>`);
          const dot = await requireDot();
          const args = ['duty', 'add', argument, '--dot', dot.ref];
          if (action === 'new!') args.push('--mode', 'write');
          args.push('--json');
          const duty = JSON.parse(await cli(args));
          await send(chat, `Created ${duty.id}: ${duty.title}`);
        } else if (action === 'list') {
          const list = await duties();
          await send(chat, list.length ? list.map((duty, index) =>
            `${index + 1}. ${duty.title} (${duty.id}) — ${duty.awaiting_reply ? 'waiting for reply' : duty.status}`).join('\n') : 'No active, paused or waiting responsibilities.');
        } else if (action === 'pause' || action === 'resume') {
          const id = await targetDuty(argument);
          await cli(['duty', action, id]);
          await send(chat, `${action === 'pause' ? 'Paused' : 'Resumed'} ${id}.`);
        } else if (action === 'agent') {
          const match = /^(\S+)\s+([\s\S]+)$/.exec(argument || '');
          if (!match) throw new Error('Usage: /agent <persona> <task>');
          const [, persona, task] = match;
          const normalized = task.replace(/\s*\n\s*/g, ' ').trim();
          const brief = normalized.length > 200 ? `${normalized.slice(0, 200)}…` : normalized;
          const key = `${now()}-${++launchSequence}`;
          await update(settings.statePath, state => { state.pendingAgents[key] = { chat: String(chat), persona, task: brief }; });
          try { runDetached(settings, ['agent', persona, task], spawn, log); }
          catch (error) {
            await update(settings.statePath, state => { delete state.pendingAgents[key]; });
            throw error;
          }
          await send(chat, `Launched ${persona}. The run ID will arrive with its started event.`);
        } else if (action === 'runs') {
          const output = await cli(['events', '--limit', '100', '--all-sessions', '--json']);
          const runs = new Map();
          for (const line of output.split('\n').filter(Boolean)) {
            const event = JSON.parse(line);
            if (!['started', 'finished'].includes(event.kind)) continue;
            const item = runs.get(event.run_id) || { id: event.run_id, name: event.run_name, repo: event.repo, status: 'running' };
            if (event.kind === 'finished') item.status = event.message;
            runs.set(event.run_id, item);
          }
          await send(chat, runs.size ? `Recent runs (inferred from the last 100 events):\n${[...runs.values()].reverse().map(run => `#${run.id} ${run.name || 'run'}${run.repo ? `@${run.repo}` : ''} — ${run.status}`).join('\n')}` : 'No recent run events (last 100 events).');
        } else if (action === 'projects') {
          const projects = parseArray(await cli(['task', 'projects', '--json']), 'task projects');
          await update(settings.statePath, state => { state.lastProjects[String(chat)] = projects.slice(0, 500).map(project => String(project.id)); });
          await send(chat, projects.length ? projects.slice(0, 500).map((project, index) => `${index + 1}. ${project.name} (${project.id})`).join('\n') : 'No projects.');
        } else if (action === 'tasks') {
          const args = ['task', 'list', '--status', 'open'];
          if (argument) args.push('--project', projectId(chat, argument));
          args.push('--json');
          const tasks = parseArray(await cli(args), 'task list');
          await update(settings.statePath, state => { state.lastTasks[String(chat)] = tasks.slice(0, 500).map(task => String(task.id)); });
          await send(chat, tasks.length ? tasks.slice(0, 500).map((task, index) => `${index + 1}. ${task.title} (${task.id}) [${task.project}]`).join('\n') : 'No open tasks.');
        } else if (action === 'task') {
          const match = /^(\S+)\s+([\s\S]+)$/.exec(argument || '');
          if (!match) throw new Error('Usage: /task <number or project> <title>');
          const project = projectId(chat, match[1]);
          const result = JSON.parse(await cli(['task', 'add', project, match[2], '--json']));
          await send(chat, `Created task ${result.id} in ${project}.`);
        } else if (action === 'done') {
          if (!argument || /\s/.test(argument)) throw new Error('Usage: /done <number or id>');
          let id = argument;
          if (/^\d+$/.test(argument) && argument.length !== 8) {
            id = read(settings.statePath).lastTasks[String(chat)]?.[Number(argument) - 1];
            if (!id) throw new Error(`No task numbered ${argument}. Use /tasks.`);
          }
          await cli(['task', 'done', id, '--json']);
          await send(chat, `Completed task ${id}.`);
        } else if (action === 'routines') {
          await send(chat, await cli(['routines', 'list']) || 'No routines.');
        } else if (action === 'run') {
          if (!argument) throw new Error('Usage: /run <routine>');
          runDetached(settings, ['routines', 'run', argument], spawn, log);
          await send(chat, `Started routine ${argument}.`);
        } else if (action === 'memory') {
          if (!argument) throw new Error('Usage: /memory <query>');
          const notes = parseArray(await cli(['memory', 'search', argument, '--limit', '10', '--json']), 'memory search');
          await send(chat, notes.length ? notes.map(note => `#${note.id} [${note.scope}] ${note.text}`).join('\n') : 'No matching memory.');
        }
      } catch (error) { await send(chat, `Could not complete command: ${error.message}`); }
      return;
    }
    const state = read(settings.statePath);
    if (message.reply_to_message?.from?.is_bot && message.reply_to_message.message_id) {
      const copyRef = `${chat}:${message.reply_to_message.message_id}`;
      if (state.refRun[copyRef]) { await sayRun(chat, state.refRun[copyRef], text); return; }
      const ref = state.refs[copyRef] || copyRef;
      const info = state.refDuty[ref];
      await say(chat, ['--ref', ref], text, { label: info?.title || 'duty', home: Boolean(info?.home) });
    } else {
      let dot;
      try { dot = await resolveDefaultDot(); }
      catch (error) { await send(chat, `Could not resolve default dot: ${error.message}`); return; }
      if (!dot.ok) { await send(chat, dot.reason); return; }
      try { await cli(['dot', 'say', dot.ref, text]); }
      catch (error) { await send(chat, `Could not send message: ${error.message}`); return; }
      await sendTyping(chat);
    }
  }

  async function pollOnce() {
    const offset = read(settings.statePath).offset;
    pollController = new AbortController();
    let updates;
    try { updates = await api('getUpdates', { offset, timeout: 50, allowed_updates: ['message', 'callback_query'] }, pollController.signal); }
    finally { pollController = undefined; }
    if (stopped) return;
    for (const item of updates) {
      try { await handle(item); }
      catch (error) { log(`Telegram update ${item.update_id}: ${error.message}`); }
      await update(settings.statePath, state => { state.offset = Math.max(state.offset, item.update_id + 1); });
    }
  }

  async function run() {
    let delay = 1000;
    while (!stopped) {
      try { await pollOnce(); delay = 1000; }
      catch (error) {
        if (stopped && error.name === 'AbortError') break;
        if (error.status === 401 || error.status === 409)
          log(`Telegram listener: ${error.message}. Check the token or stop the other bot poller.`);
        else log(`Telegram listener: ${error.message}`);
        if (!stopped) {
          backoffController = new AbortController();
          try { await sleep(delay, backoffController.signal); }
          catch (sleepError) { if (!stopped || sleepError.name !== 'AbortError') throw sleepError; }
          finally { backoffController = undefined; }
        }
        delay = Math.min(delay * 2, 60000);
      }
    }
  }
  const stop = () => { stopped = true; pollController?.abort(); backoffController?.abort(); eventBackoffController?.abort(); eventChild?.kill(); };
  async function runService() {
    const watcher = watchEvents();
    try { await run(); }
    finally { stop(); await watcher; }
  }
  return { handle, handleEvent, pollOnce, run, runService, watchEvents, stop };
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  try {
    const listener = createListener();
    process.once('SIGTERM', () => listener.stop());
    process.once('SIGINT', () => listener.stop());
    await listener.runService();
  } catch (error) {
    console.error(`Telegram listener: ${error.message}`);
    process.exitCode = 1;
  }
}
