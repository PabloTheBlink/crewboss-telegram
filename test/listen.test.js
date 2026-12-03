import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createListener, HELP } from '../src/listen.js';
import { readState, updateState } from '../src/state.js';

function fixture({ cli = () => '', telegram = () => ({ message_id: 20 }), chats = ['101'], config } = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-listen-test-'));
  const settings = { token: '000:FAKE_TOKEN', chats, cwd, config, bin: 'crewboss', statePath: path.join(cwd, '.crewboss/telegram/state.json') };
  const calls = { cli: [], api: [], tick: [], logs: [] };
  const spawn = (bin, args, options) => {
    if (args.at(-1) === 'tick') {
      calls.tick.push({ bin, args, options });
      const child = new EventEmitter(); child.unref = () => { child.unrefed = true; }; return child;
    }
    calls.cli.push({ bin, args, options });
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    queueMicrotask(() => {
      const result = cli(args);
      if (result instanceof Error) { child.stderr.emit('data', result.message); child.emit('close', 1); }
      else { child.stdout.emit('data', result); child.emit('close', 0); }
    });
    return child;
  };
  const fetch = async (url, options) => {
    const method = url.split('/').at(-1);
    const body = JSON.parse(options.body);
    calls.api.push({ method, body });
    const result = telegram(method, body);
    return result?.response || { ok: true, json: async () => ({ ok: true, result }) };
  };
  const listener = createListener({ settings, fetch, spawn, log: line => calls.logs.push(line), sleep: async () => {} });
  return { listener, settings, calls };
}
const message = (text, extra = {}) => ({ update_id: 1, message: { text, chat: { id: 101 }, from: { id: 101 }, ...extra } });
const sent = calls => calls.api.filter(call => call.method === 'sendMessage').map(call => call.body.text);

test('listener ignores unauthorized chats and users', async () => {
  const { listener, calls } = fixture();
  await listener.handle({ message: { text: 'hello', chat: { id: 202 }, from: { id: 202 } } });
  await listener.handle({ message: { text: 'hello', chat: { id: 101 }, from: { id: 202 } } });
  assert.equal(calls.cli.length, 0);
  assert.equal(calls.api.length, 0);
  assert.equal(calls.logs.length, 2);
});

test('reply to a bot message uses mapped ref and spawns detached tick with config', async () => {
  const { listener, settings, calls } = fixture({ config: '/fake/config.json' });
  await updateState(settings.statePath, state => { state.refs['101:77'] = '202:55'; state.refDuty['202:55'] = { id: 'abc12345', title: 'Check work' }; });
  await listener.handle(message('Done', { reply_to_message: { from: { is_bot: true }, message_id: 77 } }));
  assert.deepEqual(calls.cli[0].args, ['--config', '/fake/config.json', 'duty', 'say', '--ref', '202:55', 'Done']);
  assert.deepEqual(calls.tick[0].args, ['--config', '/fake/config.json', 'tick']);
  assert.equal(calls.tick[0].options.detached, true);
  assert.equal(calls.tick[0].options.stdio, 'ignore');
  assert.deepEqual(sent(calls), ['→ Check work']);
});

test('reply to a pruned bot message falls back to its Telegram copy ref', async () => {
  const { listener, settings, calls } = fixture();
  await updateState(settings.statePath, state => { state.lastDuty['101'] = 'abc12345'; });
  await listener.handle(message('Older answer', { reply_to_message: { from: { is_bot: true }, message_id: 77 } }));
  assert.deepEqual(calls.cli[0].args, ['duty', 'say', '--ref', '101:77', 'Older answer']);
  assert.deepEqual(sent(calls), ['→ duty']);
});

test('button answers callback, sends Yes, edits message, and ticks', async () => {
  const { listener, settings, calls } = fixture();
  await updateState(settings.statePath, state => { state.refs['101:77'] = '101:77'; });
  await listener.handle({ callback_query: { id: 'callback1', data: 'q:7:yes', from: { id: 101 }, message: { chat: { id: 101 }, message_id: 77, text: 'Proceed?' } } });
  assert.deepEqual(calls.api.map(call => call.method), ['answerCallbackQuery', 'editMessageText', 'sendMessage']);
  assert.deepEqual(calls.cli[0].args, ['duty', 'say', '--ref', '101:77', 'Yes']);
  assert.match(calls.api[1].body.text, /Answered: Yes/);
  assert.equal(calls.tick.length, 1);
});

test('button sends No and reports say failure without editing', async () => {
  const { listener, calls } = fixture({ cli: () => new Error('duty unavailable') });
  await listener.handle({ callback_query: { id: 'callback2', data: 'q:7:no', from: { id: 101 }, message: { chat: { id: 101 }, message_id: 77, text: 'Proceed?' } } });
  assert.deepEqual(calls.cli[0].args, ['duty', 'say', '--ref', '101:77', 'No']);
  assert.deepEqual(calls.api.map(call => call.method), ['answerCallbackQuery', 'sendMessage']);
  assert.match(sent(calls)[0], /duty unavailable/);
  assert.equal(calls.tick.length, 0);
});

test('plain text goes to the last duty and acknowledges', async () => {
  const { listener, settings, calls } = fixture();
  await updateState(settings.statePath, state => { state.lastDuty['101'] = 'abc12345'; });
  await listener.handle(message('Please continue'));
  assert.deepEqual(calls.cli[0].args, ['duty', 'say', 'abc12345', 'Please continue']);
  assert.equal(calls.tick.length, 1);
  assert.deepEqual(sent(calls), ['→ abc12345']);
});

test('plain text without a last duty shows help', async () => {
  const { listener, calls } = fixture();
  await listener.handle(message('hello'));
  assert.equal(calls.cli.length, 0);
  assert.match(sent(calls)[0], /No recent duty/);
  assert.match(sent(calls)[0], /\/new/);
});

test('/new creates a read duty and /new! creates a write duty', async () => {
  const { listener, calls } = fixture({ cli: args => JSON.stringify({ id: 'abc12345', title: args[2] }) });
  await listener.handle(message('/new Review logs'));
  await listener.handle(message('/new! Fix logs'));
  assert.deepEqual(calls.cli[0].args, ['duty', 'add', 'Review logs', '--json']);
  assert.deepEqual(calls.cli[1].args, ['duty', 'add', 'Fix logs', '--mode', 'write', '--json']);
  assert.deepEqual(sent(calls), ['Created abc12345: Review logs', 'Created abc12345: Fix logs']);
});

test('/list numbers active, waiting and paused duties and omits done duties', async () => {
  const list = [
    { id: 'a1', title: 'A', status: 'active', awaiting_reply: false },
    { id: 'b2', title: 'B', status: 'active', awaiting_reply: true },
    { id: 'c3', title: 'C', status: 'paused', awaiting_reply: false },
    { id: 'd4', title: 'D', status: 'done', awaiting_reply: false },
  ];
  const { listener, calls } = fixture({ cli: () => JSON.stringify(list) });
  await listener.handle(message('/list'));
  assert.deepEqual(calls.cli[0].args, ['duty', 'list', '--json']);
  assert.equal(sent(calls)[0], '1. A (a1) — active\n2. B (b2) — waiting for reply\n3. C (c3) — paused');
});

test('/pause resolves a list number and /resume accepts an ID', async () => {
  const { listener, calls } = fixture({ cli: args => args.includes('list') ? JSON.stringify([{ id: 'a1', title: 'A', status: 'active' }]) : '' });
  await listener.handle(message('/pause 1'));
  await listener.handle(message('/resume a1'));
  assert.deepEqual(calls.cli.map(call => call.args), [
    ['duty', 'list', '--json'], ['duty', 'pause', 'a1'], ['duty', 'resume', 'a1'],
  ]);
});

test('/pause treats an eight-digit duty ID as an ID', async () => {
  const { listener, calls } = fixture();
  await listener.handle(message('/pause 12345678'));
  assert.deepEqual(calls.cli.map(call => call.args), [['duty', 'pause', '12345678']]);
});

test('/help and /start show command help', async () => {
  const { listener, calls } = fixture();
  await listener.handle(message('/help'));
  await listener.handle(message('/start'));
  assert.deepEqual(sent(calls), [HELP, HELP]);
});

test('say failure is reported and does not spawn tick', async () => {
  const { listener, settings, calls } = fixture({ cli: () => new Error('ref not found') });
  await updateState(settings.statePath, state => { state.lastDuty['101'] = 'abc12345'; });
  await listener.handle(message('Answer'));
  assert.match(sent(calls)[0], /ref not found/);
  assert.equal(calls.tick.length, 0);
});

test('pollOnce persists offset after each update', async () => {
  const { listener, settings, calls } = fixture({ telegram: method => method === 'getUpdates' ? [message('/help'), { ...message('/help'), update_id: 3 }] : { message_id: 20 } });
  await listener.pollOnce();
  assert.equal(readState(settings.statePath).offset, 4);
  assert.deepEqual(calls.api[0].body, { offset: 0, timeout: 50, allowed_updates: ['message', 'callback_query'] });
});

test('listener backs off exponentially on polling errors and logs 401 clearly', async () => {
  const delays = [];
  const logs = [];
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-backoff-test-'));
  const settings = { token: '000:FAKE_TOKEN', chats: ['101'], cwd, bin: 'crewboss', statePath: path.join(cwd, '.crewboss/telegram/state.json') };
  let listener;
  let attempts = 0;
  const fetch = async () => {
    attempts++;
    if (attempts === 3) listener.stop();
    return { ok: false, status: attempts === 3 ? 401 : 500, json: async () => ({ ok: false, description: attempts === 3 ? 'Unauthorized' : 'Server error' }) };
  };
  listener = createListener({ settings, fetch, log: value => logs.push(value), sleep: async ms => delays.push(ms) });
  await listener.run();
  assert.deepEqual(delays, [1000, 2000]);
  assert.equal(attempts, 3);
  assert.match(logs[2], /Check the token/);
});

test('listener stops a pending long poll on shutdown', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-shutdown-test-'));
  const settings = { token: '000:FAKE_TOKEN', chats: ['101'], cwd, bin: 'crewboss', statePath: path.join(cwd, '.crewboss/telegram/state.json') };
  let began;
  const started = new Promise(resolve => { began = resolve; });
  const fetch = async (url, options) => {
    began();
    return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))));
  };
  const listener = createListener({ settings, fetch });
  const running = listener.run();
  await started;
  listener.stop();
  await running;
});
