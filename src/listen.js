import { spawn as nodeSpawn } from 'node:child_process';
import { setTimeout as delayFor } from 'node:timers/promises';
import { loadSettings } from './settings.js';
import { migrateLegacyState, readState, updateState } from './state.js';
import { telegram } from './telegram.js';
import { cliArgs, runCrewboss, runDetached } from './crewboss.js';

export function helpText(teamName) {
  return `Just talk to ${teamName || 'your team'} — send plain text and it answers directly.\n\n` +
    'Teams and members:\n' +
    '/teams — list teams\n' +
    '/team <name> <goal> — create a team\n' +
    '/members — list members\n' +
    '/pause <team>\n' +
    '/resume <team>\n' +
    'Agents:\n' +
    '/agent <persona> <task> — launch an agent\n' +
    '/runs — recent run events\n' +
    'Tasks:\n' +
    '/projects — list projects\n' +
    '/tasks [number or project] — list open tasks\n' +
    '/recurring — list recurring tasks and their status\n' +
    '/task <number or project> <title> — add a task\n' +
    '/done <number or id> — complete a task\n' +
    '/run <task> — start a task\n' +
    'Memory:\n' +
    '/memory <query> — search notes\n' +
    '/help — show this help\n' +
    'Reply to a team, task, or agent message to answer it directly.';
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
  read = readState, update = updateState, migrate = migrateLegacyState, log = console.error, now = Date.now,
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
  const resolveDefaultTeam = async () => {
    if (settings.team) return { ok: true, ref: settings.team, label: settings.team };
    const list = parseArray(await cli(['team', 'list', '--json']), 'team list');
    if (list.length === 1) {
      const team = list[0];
      const ref = team?.id || team?.name;
      const label = team?.name || team?.id;
      if (!ref) throw new Error('crewboss team list returned an invalid team.');
      return { ok: true, ref: String(ref), label: String(label) };
    }
    if (list.length === 0) {
      return {
        ok: false,
        reason: 'No team exists yet. Create one with `crewboss team add <name>`, or set CREWBOSS_TEAM=<name or id> in your environment or workspace .env.',
      };
    }
    const names = list.map(team => team?.name || team?.id).filter(Boolean).join(', ');
    return {
      ok: false,
      reason: `Multiple teams exist (${names}). Set CREWBOSS_TEAM=<name or id> in your environment or workspace .env to choose the default team.`,
    };
  };
  const say = async (chat, ref, text, info = {}) => {
    try { await cli(['task', 'say', '--ref', ref, text]); }
    catch (error) { await send(chat, `Could not send reply: ${error.message}`); return; }
    await send(chat, `→ ${info.title || info.type || 'conversation'}`);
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
      // Questions go to whoever launched the run: only runs started from Telegram are relayed here;
      // runs started by another session or by the team reach their own launcher.
      const chat = read(settings.statePath).chatRuns[String(event.run_id)];
      if (chat) await sendRunEvent(chat, event, event.kind === 'question' ? '❓' : '⛔');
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
      const proposalMatch = /^p:(\d+):(approve|reject)$/.exec(callback.data || '');
      const questionMatch = /^q:\d+:(yes|no)$/.exec(callback.data || '');
      if ((!proposalMatch && !questionMatch) || !callback.message?.message_id) return;
      await api('answerCallbackQuery', { callback_query_id: callback.id });
      if (proposalMatch) {
        const [, id, decision] = proposalMatch;
        try { await cli(['proposal', decision, id]); }
        catch (error) { await send(chat, `Could not ${decision} proposal ${id}: ${error.message}`); return; }
          try { await api('editMessageText', { chat_id: chat, message_id: callback.message.message_id, text: `${callback.message.text || ''}\n\nProposal #${id} ${decision}d.`, reply_markup: { inline_keyboard: [] } }); }
        catch (error) { log(`Telegram edit after proposal decision: ${error.message}`); }
        return;
      }
      const copyRef = `${chat}:${callback.message.message_id}`;
      const state = read(settings.statePath);
      const ref = state.refs[copyRef] || copyRef;
      const info = state.refConversation[ref];
      const choice = questionMatch[1] === 'yes' ? 'Yes' : 'No';
      try {
        await cli(['task', 'say', '--ref', ref, choice]);
      } catch (error) { await send(chat, `Could not send reply: ${error.message}`); return; }
      try {
        await api('editMessageText', {
          chat_id: chat, message_id: callback.message.message_id,
          text: `${callback.message.text || ''}\n\nAnswered: ${choice}`,
          reply_markup: { inline_keyboard: [] },
        });
      } catch (error) { log(`Telegram edit after reply: ${error.message}`); }
      await send(chat, `→ ${info?.title || 'conversation'}`);
      return;
    }
    const message = updateItem.message;
    if (!message?.text) return;
    const chat = message.chat?.id;
    if (!authorized(chat, message.from?.id)) { log(`Telegram: ignored unauthorized message from ${message.from?.id} in ${chat}.`); return; }
    const text = message.text.trim();
    if (!text) return;
    const command = /^\/(team|teams|members|pause|resume|agent|runs|projects|tasks|recurring|task|done|run|memory|help|start)(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(text);
    if (command) {
      const action = command[1].toLowerCase();
      const argument = command[2]?.trim();
      try {
        if (action === 'help' || action === 'start') {
          let label = settings.team;
          if (!label) {
            try {
              const team = await resolveDefaultTeam();
              if (team.ok) label = team.label;
            } catch { /* fall back to generic help when team list fails */ }
          }
          await send(chat, helpText(label));
        } else if (action === 'team') {
          const match = /^(\S+)\s+([\s\S]+)$/.exec(argument || '');
          if (!match) throw new Error('Usage: /team <name> <goal>');
          const result = JSON.parse(await cli(['team', 'add', match[1], '--goal', match[2], '--json']));
          await send(chat, `Created team ${result.name} (${result.id}).`);
        } else if (action === 'teams') {
          const teams = parseArray(await cli(['team', 'list', '--json']), 'team list');
          await send(chat, teams.length ? teams.map(team => `${team.name} (${team.id})${team.paused_at ? ' — paused' : ''}`).join('\n') : 'No teams.');
        } else if (action === 'members') {
          const members = parseArray(await cli(['member', 'list', '--json']), 'member list');
          await send(chat, members.length ? members.map(member => `${member.name} (${member.id})${member.team_name ? ` — ${member.team_name}` : ''}`).join('\n') : 'No members.');
        } else if (action === 'pause' || action === 'resume') {
          if (!argument) throw new Error(`Usage: /${action} <team>`);
          await cli(['team', action, argument]);
          await send(chat, `${action === 'pause' ? 'Paused' : 'Resumed'} ${argument}.`);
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
        } else if (action === 'recurring') {
          const tasks = parseArray(await cli(['task', 'list', '--recurring', '--status', 'all', '--json']), 'task list');
          await send(chat, tasks.length ? tasks.map(task => `${task.name || task.title} (${task.id}) — ${task.awaiting_reply ? 'waiting for reply' : task.status}${task.next_run ? `; next: ${task.next_run}` : ''}`).join('\n') : 'No recurring tasks.');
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
        } else if (action === 'run') {
          if (!argument) throw new Error('Usage: /run <task>');
          runDetached(settings, ['task', 'run', argument], spawn, log);
          await send(chat, `Started task ${argument}.`);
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
      const info = state.refConversation[ref];
      await say(chat, ref, text, info);
    } else {
      let team;
      try { team = await resolveDefaultTeam(); }
      catch (error) { await send(chat, `Could not resolve default team: ${error.message}`); return; }
      if (!team.ok) { await send(chat, team.reason); return; }
      try { await cli(['team', 'say', team.ref, text]); }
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
    migrate(settings.statePath);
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
