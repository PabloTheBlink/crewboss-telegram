import { spawn as nodeSpawn } from 'node:child_process';
import { setTimeout as delayFor } from 'node:timers/promises';
import { loadSettings } from './settings.js';
import { readState, updateState } from './state.js';
import { telegram } from './telegram.js';
import { runCrewboss, tickDetached } from './crewboss.js';

export const HELP = 'Commands:\n/new <goal> — create a read duty\n/new! <goal> — create a write duty\n/list — list active, paused and waiting duties\n/pause <number or id>\n/resume <number or id>\n/help — show this help\nReply to a duty message, or send plain text to the last duty.';

export function createListener({
  settings = loadSettings(), fetch = globalThis.fetch, spawn = nodeSpawn,
  read = readState, update = updateState, log = console.error,
  sleep = (ms, signal) => delayFor(ms, undefined, { signal }),
} = {}) {
  let stopped = false;
  let pollController;
  let backoffController;
  const api = (method, body, signal) => telegram(method, body, { token: settings.token, fetch, signal });
  const cli = args => runCrewboss(settings, args, spawn);
  const send = (chat, text) => api('sendMessage', { chat_id: chat, text });
  const authorized = (chat, user) => settings.chats.includes(String(chat)) && settings.chats.includes(String(user));
  const duties = async () => {
    const parsed = JSON.parse(await cli(['duty', 'list', '--json']));
    if (!Array.isArray(parsed)) throw new Error('crewboss duty list did not return an array.');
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
  const say = async (chat, targetArgs, text, label) => {
    try { await cli(['duty', 'say', ...targetArgs, text]); }
    catch (error) { await send(chat, `Could not send reply: ${error.message}`); return; }
    tickDetached(settings, spawn);
    await send(chat, `→ ${label || targetArgs.at(-1)}`);
  };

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
      const choice = match[1] === 'yes' ? 'Yes' : 'No';
      try {
        await cli(['duty', 'say', '--ref', ref, choice]);
      } catch (error) { await send(chat, `Could not send reply: ${error.message}`); return; }
      tickDetached(settings, spawn);
      try {
        await api('editMessageText', {
          chat_id: chat, message_id: callback.message.message_id,
          text: `${callback.message.text || ''}\n\nAnswered: ${choice}`,
        });
      } catch (error) { log(`Telegram edit after reply: ${error.message}`); }
      await send(chat, `→ ${state.refDuty[ref]?.title || 'duty'}`);
      return;
    }
    const message = updateItem.message;
    if (!message?.text) return;
    const chat = message.chat?.id;
    if (!authorized(chat, message.from?.id)) { log(`Telegram: ignored unauthorized message from ${message.from?.id} in ${chat}.`); return; }
    const text = message.text.trim();
    if (!text) return;
    const command = /^\/(new!?|list|pause|resume|help|start)(?:@\w+)?(?:\s+([\s\S]*))?$/i.exec(text);
    if (command) {
      const action = command[1].toLowerCase();
      const argument = command[2]?.trim();
      try {
        if (action === 'help' || action === 'start') await send(chat, HELP);
        else if (action === 'new' || action === 'new!') {
          if (!argument) throw new Error(`Usage: /${action} <goal>`);
          const args = ['duty', 'add', argument];
          if (action === 'new!') args.push('--mode', 'write');
          args.push('--json');
          const duty = JSON.parse(await cli(args));
          await send(chat, `Created ${duty.id}: ${duty.title}`);
        } else if (action === 'list') {
          const list = await duties();
          await send(chat, list.length ? list.map((duty, index) =>
            `${index + 1}. ${duty.title} (${duty.id}) — ${duty.awaiting_reply ? 'waiting for reply' : duty.status}`).join('\n') : 'No active, paused or waiting duties.');
        } else {
          const id = await targetDuty(argument);
          await cli(['duty', action, id]);
          await send(chat, `${action === 'pause' ? 'Paused' : 'Resumed'} ${id}.`);
        }
      } catch (error) { await send(chat, `Could not complete command: ${error.message}`); }
      return;
    }
    const state = read(settings.statePath);
    if (message.reply_to_message?.from?.is_bot && message.reply_to_message.message_id) {
      const copyRef = `${chat}:${message.reply_to_message.message_id}`;
      const ref = state.refs[copyRef] || copyRef;
      await say(chat, ['--ref', ref], text, state.refDuty[ref]?.title || 'duty');
    } else {
      const id = state.lastDuty[String(chat)];
      if (!id) { await send(chat, `No recent duty for this chat.\n\n${HELP}`); return; }
      await say(chat, [id], text, state.refDuty[Object.keys(state.refDuty).find(ref => state.refDuty[ref].id === id)]?.title || id);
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
  return { handle, pollOnce, run, stop: () => { stopped = true; pollController?.abort(); backoffController?.abort(); } };
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  try {
    const listener = createListener();
    process.once('SIGTERM', () => listener.stop());
    process.once('SIGINT', () => listener.stop());
    await listener.run();
  } catch (error) {
    console.error(`Telegram listener: ${error.message}`);
    process.exitCode = 1;
  }
}
