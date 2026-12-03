import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createListener, HELP, helpText } from '../src/listen.js';
import { readState, updateState } from '../src/state.js';

function fixture({ cli = () => '', telegram = () => ({ message_id: 20 }), chats = ['101'], config, dot } = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-listen-test-'));
  const settings = { token: '000:FAKE_TOKEN', chats, cwd, config, dot, bin: 'crewboss', statePath: path.join(cwd, '.crewboss/telegram/state.json') };
  const calls = { cli: [], api: [], tick: [], detached: [], logs: [] };
  const spawn = (bin, args, options) => {
    if (args.at(-1) === 'tick') {
      calls.tick.push({ bin, args, options });
      const child = new EventEmitter(); child.unref = () => { child.unrefed = true; }; return child;
    }
    if (options.detached) {
      calls.detached.push({ bin, args, options });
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

test('reply to a responsibility message uses mapped ref and spawns detached tick with config', async () => {
  const { listener, settings, calls } = fixture({ config: '/fake/config.json' });
  await updateState(settings.statePath, state => {
    state.refs['101:77'] = '202:55';
    state.refDuty['202:55'] = { id: 'abc12345', title: 'Check work', dot: { id: 'dot1', name: 'Nova' }, home: false };
  });
  await listener.handle(message('Done', { reply_to_message: { from: { is_bot: true }, message_id: 77 } }));
  assert.deepEqual(calls.cli[0].args, ['--config', '/fake/config.json', 'duty', 'say', '--ref', '202:55', 'Done']);
  assert.deepEqual(calls.tick[0].args, ['--config', '/fake/config.json', 'tick']);
  assert.equal(calls.tick[0].options.detached, true);
  assert.equal(calls.tick[0].options.stdio, 'ignore');
  assert.deepEqual(sent(calls), ['→ Check work']);
});

test('reply to a dot home message uses duty say --ref without extra tick and shows typing', async () => {
  const { listener, settings, calls } = fixture();
  await updateState(settings.statePath, state => {
    state.refs['101:88'] = '101:88';
    state.refDuty['101:88'] = { id: 'home1234', title: 'Nova', dot: { id: 'dot1', name: 'Nova' }, home: true };
  });
  await listener.handle(message('Sounds good', { reply_to_message: { from: { is_bot: true }, message_id: 88 } }));
  assert.deepEqual(calls.cli[0].args, ['duty', 'say', '--ref', '101:88', 'Sounds good']);
  assert.equal(calls.tick.length, 0);
  assert.deepEqual(calls.api, [{ method: 'sendChatAction', body: { chat_id: 101, action: 'typing' } }]);
  assert.deepEqual(sent(calls), []);
});

test('reply to a pruned bot message falls back to its Telegram copy ref', async () => {
  const { listener, calls } = fixture();
  await listener.handle(message('Older answer', { reply_to_message: { from: { is_bot: true }, message_id: 77 } }));
  assert.deepEqual(calls.cli[0].args, ['duty', 'say', '--ref', '101:77', 'Older answer']);
  assert.equal(calls.tick.length, 1);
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

test('button on a dot home question answers without extra tick and shows typing', async () => {
  const { listener, settings, calls } = fixture();
  await updateState(settings.statePath, state => {
    state.refs['101:77'] = '101:77';
    state.refDuty['101:77'] = { id: 'home1234', title: 'Nova', dot: { id: 'dot1', name: 'Nova' }, home: true };
  });
  await listener.handle({ callback_query: { id: 'callback1', data: 'q:7:yes', from: { id: 101 }, message: { chat: { id: 101 }, message_id: 77, text: 'Proceed?' } } });
  assert.deepEqual(calls.api.map(call => call.method), ['answerCallbackQuery', 'editMessageText', 'sendChatAction']);
  assert.deepEqual(calls.api[2].body, { chat_id: 101, action: 'typing' });
  assert.deepEqual(calls.cli[0].args, ['duty', 'say', '--ref', '101:77', 'Yes']);
  assert.equal(calls.tick.length, 0);
});

test('button sends No and reports say failure without editing', async () => {
  const { listener, calls } = fixture({ cli: () => new Error('duty unavailable') });
  await listener.handle({ callback_query: { id: 'callback2', data: 'q:7:no', from: { id: 101 }, message: { chat: { id: 101 }, message_id: 77, text: 'Proceed?' } } });
  assert.deepEqual(calls.cli[0].args, ['duty', 'say', '--ref', '101:77', 'No']);
  assert.deepEqual(calls.api.map(call => call.method), ['answerCallbackQuery', 'sendMessage']);
  assert.match(sent(calls)[0], /duty unavailable/);
  assert.equal(calls.tick.length, 0);
});

test('plain text uses CREWBOSS_DOT without tick, ack, or dot list and shows typing', async () => {
  const { listener, calls } = fixture({ dot: 'Nova' });
  await listener.handle(message('Please check open PRs'));
  assert.deepEqual(calls.cli.map(call => call.args), [['dot', 'say', 'Nova', 'Please check open PRs']]);
  assert.equal(calls.tick.length, 0);
  assert.deepEqual(calls.api, [{ method: 'sendChatAction', body: { chat_id: 101, action: 'typing' } }]);
  assert.deepEqual(sent(calls), []);
});

test('plain text resolves a single dot from dot list --json when CREWBOSS_DOT is unset', async () => {
  const { listener, calls } = fixture({
    cli: args => args[0] === 'dot' && args[1] === 'list' ? JSON.stringify([{ id: 'dot1', name: 'Nova' }]) : '',
  });
  await listener.handle(message('Morning update?'));
  assert.deepEqual(calls.cli.map(call => call.args), [
    ['dot', 'list', '--json'],
    ['dot', 'say', 'dot1', 'Morning update?'],
  ]);
  assert.equal(calls.tick.length, 0);
  assert.deepEqual(calls.api, [{ method: 'sendChatAction', body: { chat_id: 101, action: 'typing' } }]);
});

test('plain text shows setup help when no dots or several dots exist', async () => {
  const none = fixture({ cli: () => JSON.stringify([]) });
  await none.listener.handle(message('hello'));
  assert.deepEqual(none.calls.cli.map(call => call.args), [['dot', 'list', '--json']]);
  assert.equal(none.calls.tick.length, 0);
  assert.match(sent(none.calls)[0], /crewboss dot add/);
  assert.match(sent(none.calls)[0], /CREWBOSS_DOT/);

  const several = fixture({ cli: () => JSON.stringify([{ id: 'd1', name: 'Nova' }, { id: 'd2', name: 'Atlas' }]) });
  await several.listener.handle(message('hello'));
  assert.deepEqual(several.calls.cli.map(call => call.args), [['dot', 'list', '--json']]);
  assert.equal(several.calls.tick.length, 0);
  assert.match(sent(several.calls)[0], /Nova, Atlas/);
  assert.match(sent(several.calls)[0], /CREWBOSS_DOT/);
});

test('/new creates a read responsibility and /new! creates a write responsibility with --dot', async () => {
  const { listener, calls } = fixture({ dot: 'Nova', cli: args => JSON.stringify({ id: 'abc12345', title: args[2] }) });
  await listener.handle(message('/new Review logs'));
  await listener.handle(message('/new! Fix logs'));
  assert.deepEqual(calls.cli[0].args, ['duty', 'add', 'Review logs', '--dot', 'Nova', '--json']);
  assert.deepEqual(calls.cli[1].args, ['duty', 'add', 'Fix logs', '--dot', 'Nova', '--mode', 'write', '--json']);
  assert.deepEqual(sent(calls), ['Created abc12345: Review logs', 'Created abc12345: Fix logs']);
});

test('/list uses --dot and numbers active, waiting and paused responsibilities', async () => {
  const list = [
    { id: 'a1', title: 'A', status: 'active', awaiting_reply: false },
    { id: 'b2', title: 'B', status: 'active', awaiting_reply: true },
    { id: 'c3', title: 'C', status: 'paused', awaiting_reply: false },
    { id: 'd4', title: 'D', status: 'done', awaiting_reply: false },
  ];
  const { listener, calls } = fixture({ dot: 'Nova', cli: () => JSON.stringify(list) });
  await listener.handle(message('/list'));
  assert.deepEqual(calls.cli[0].args, ['duty', 'list', '--dot', 'Nova', '--json']);
  assert.equal(sent(calls)[0], '1. A (a1) — active\n2. B (b2) — waiting for reply\n3. C (c3) — paused');
});

test('/pause resolves a list number and /resume accepts an ID', async () => {
  const { listener, calls } = fixture({ dot: 'Nova', cli: args => args.includes('list') ? JSON.stringify([{ id: 'a1', title: 'A', status: 'active' }]) : '' });
  await listener.handle(message('/pause 1'));
  await listener.handle(message('/resume a1'));
  assert.deepEqual(calls.cli.map(call => call.args), [
    ['duty', 'list', '--dot', 'Nova', '--json'], ['duty', 'pause', 'a1'], ['duty', 'resume', 'a1'],
  ]);
});

test('/pause treats an eight-digit duty ID as an ID', async () => {
  const { listener, calls } = fixture();
  await listener.handle(message('/pause 12345678'));
  assert.deepEqual(calls.cli.map(call => call.args), [['duty', 'pause', '12345678']]);
});

test('/help and /start lead with talking to the default dot', async () => {
  const configured = fixture({ dot: 'Nova' });
  await configured.listener.handle(message('/help'));
  await configured.listener.handle(message('/start'));
  assert.deepEqual(sent(configured.calls), [helpText('Nova'), helpText('Nova')]);
  assert.match(sent(configured.calls)[0], /^Just talk to Nova/);

  const discovered = fixture({ cli: () => JSON.stringify([{ id: 'd1', name: 'Aria' }]) });
  await discovered.listener.handle(message('/help'));
  assert.match(sent(discovered.calls)[0], /^Just talk to Aria/);

  const fallback = fixture({ cli: () => JSON.stringify([]) });
  await fallback.listener.handle(message('/help'));
  assert.deepEqual(sent(fallback.calls), [HELP]);
});

test('say failure is reported and does not spawn tick or typing', async () => {
  const { listener, calls } = fixture({ dot: 'Nova', cli: () => new Error('dot not found') });
  await listener.handle(message('Hello'));
  assert.match(sent(calls)[0], /dot not found/);
  assert.equal(calls.tick.length, 0);
  assert.equal(calls.api.some(call => call.method === 'sendChatAction'), false);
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

const event = (id, kind, messageText = 'Need a decision', runId = 42) => ({
  id, run_id: runId, kind, message: messageText, run_name: 'builder', repo: 'sample-repo', at: '2026-12-03T10:00:00Z',
});

test('question and blocked events reach only configured chats with run labels and references', async () => {
  const { listener, settings, calls } = fixture({ chats: ['101', '202'] });
  await listener.handleEvent(event(1, 'question'));
  await listener.handleEvent(event(2, 'blocked', 'Access denied'));
  assert.deepEqual(calls.api.map(call => call.body.chat_id), ['101', '202', '101', '202']);
  assert.match(sent(calls)[0], /^❓ builder@sample-repo \(run 42\)\nNeed a decision$/);
  assert.match(sent(calls)[2], /^⛔ builder@sample-repo \(run 42\)\nAccess denied$/);
  const state = readState(settings.statePath);
  assert.equal(state.refRun['101:20'], '42');
  assert.equal(state.refRun['202:20'], '42');
  assert.equal(calls.api.some(call => call.body.chat_id === '303'), false);
});

test('unauthorized chat commands never call crewboss or send a response', async () => {
  const { listener, calls } = fixture();
  await listener.handle({ message: { text: '/agent builder Do work', chat: { id: 202 }, from: { id: 202 } } });
  await listener.handle({ message: { text: '/done task-a', chat: { id: 101 }, from: { id: 202 } } });
  assert.equal(calls.cli.length, 0);
  assert.equal(calls.detached.length, 0);
  assert.equal(calls.api.length, 0);
});

test('finished events only reach the chat that launched the run and other kinds are ignored', async () => {
  const { listener, settings, calls } = fixture({ chats: ['101', '202'] });
  await listener.handleEvent(event(1, 'note'));
  await listener.handleEvent(event(2, 'finished', 'ok', 41));
  assert.deepEqual(sent(calls), []);
  await updateState(settings.statePath, state => { state.chatRuns['42'] = '101'; });
  await listener.handleEvent(event(3, 'finished', 'ok'));
  assert.deepEqual(calls.api.map(call => call.body.chat_id), ['101']);
  assert.match(sent(calls)[0], /^✅ builder@sample-repo \(run 42\)\nok$/);
});

test('reply to a forwarded agent message calls crewboss say while plain text still goes to the dot', async () => {
  const { listener, calls } = fixture({ dot: 'Nova' });
  await listener.handleEvent(event(1, 'question'));
  await listener.handle(message('Use the safe option', { reply_to_message: { from: { is_bot: true }, message_id: 20 } }));
  await listener.handle(message('Anything else today?'));
  assert.deepEqual(calls.cli.map(call => call.args), [
    ['say', '42', 'Use the safe option'],
    ['dot', 'say', 'Nova', 'Anything else today?'],
  ]);
  assert.equal(calls.tick.length, 0);
  assert.deepEqual(sent(calls).slice(1), ['→ run 42']);
  assert.deepEqual(calls.api.at(-1), { method: 'sendChatAction', body: { chat_id: 101, action: 'typing' } });
});

test('say failure on a finished run is reported without a duty tick', async () => {
  const { listener, calls } = fixture({ cli: () => new Error('run 42 already finished (ok); nobody will read it') });
  await listener.handleEvent(event(1, 'question'));
  await listener.handle(message('Too late', { reply_to_message: { from: { is_bot: true }, message_id: 20 } }));
  assert.match(sent(calls)[1], /already finished/);
  assert.equal(calls.tick.length, 0);
});

test('/agent starts detached and records its run from the started event', async () => {
  const { listener, settings, calls } = fixture();
  await listener.handle(message('/agent builder Build the dashboard'));
  assert.deepEqual(calls.detached[0].args, ['agent', 'builder', 'Build the dashboard']);
  assert.equal(calls.detached[0].options.detached, true);
  assert.equal(calls.detached[0].options.stdio, 'ignore');
  assert.match(sent(calls)[0], /run ID will arrive/);
  assert.equal(Object.keys(readState(settings.statePath).pendingAgents).length, 1);
  await listener.handleEvent(event(10, 'started', 'builder@sample-repo: Build the dashboard'));
  assert.equal(readState(settings.statePath).chatRuns['42'], '101');
  assert.equal(Object.keys(readState(settings.statePath).pendingAgents).length, 0);
  assert.match(sent(calls)[1], /run 42/);
  await listener.handleEvent(event(11, 'finished', 'ok'));
  assert.match(sent(calls)[2], /^✅ builder@sample-repo \(run 42\)\nok$/);
});

test('/agent matches a started run when its recorded persona name differs from the command', async () => {
  const { listener, settings } = fixture();
  await listener.handle(message('/agent worker Check backlog'));
  await listener.handleEvent({ ...event(11, 'started', 'reviewer@sample-repo: Check backlog'), run_name: 'reviewer' });
  assert.equal(readState(settings.statePath).chatRuns['42'], '101');
});

test('/runs summarizes recent started and finished events from the CLI', async () => {
  const output = [event(1, 'started', 'builder@sample-repo: Build'), event(2, 'finished', 'ok')].map(JSON.stringify).join('\n');
  const { listener, calls } = fixture({ cli: () => output });
  await listener.handle(message('/runs'));
  assert.deepEqual(calls.cli[0].args, ['events', '--limit', '100', '--all-sessions', '--json']);
  assert.match(sent(calls)[0], /Recent runs \(inferred from the last 100 events\):\n#42 builder@sample-repo — ok/);
});

test('/projects and /tasks number project and open task listings', async () => {
  const { listener, settings, calls } = fixture({ cli: args => {
    if (args[1] === 'projects') return JSON.stringify([{ id: 'alpha', name: 'Alpha' }, { id: 'beta', name: 'Beta' }]);
    return JSON.stringify([{ id: 'task-a', title: 'Review', project: 'beta' }, { id: 'task-b', title: 'Ship', project: 'beta' }]);
  } });
  await listener.handle(message('/projects'));
  await listener.handle(message('/tasks 2'));
  assert.deepEqual(calls.cli.map(call => call.args), [
    ['task', 'projects', '--json'], ['task', 'list', '--status', 'open', '--project', 'beta', '--json'],
  ]);
  assert.deepEqual(readState(settings.statePath).lastProjects['101'], ['alpha', 'beta']);
  assert.deepEqual(readState(settings.statePath).lastTasks['101'], ['task-a', 'task-b']);
  assert.match(sent(calls)[1], /^1\. Review \(task-a\)/);
});

test('/task adds by project number and /done resolves last task number or ID', async () => {
  const { listener, calls } = fixture({ cli: args => {
    if (args[1] === 'projects') return JSON.stringify([{ id: 'alpha', name: 'Alpha' }]);
    if (args[1] === 'list') return JSON.stringify([{ id: 'task-a', title: 'Review', project: 'alpha' }]);
    if (args[1] === 'add') return JSON.stringify({ id: 'task-new' });
    return JSON.stringify({ id: args[2], status: 'done' });
  } });
  await listener.handle(message('/projects'));
  await listener.handle(message('/task 1 Add release notes'));
  await listener.handle(message('/tasks alpha'));
  await listener.handle(message('/done 1'));
  await listener.handle(message('/done task-new'));
  assert.deepEqual(calls.cli.map(call => call.args), [
    ['task', 'projects', '--json'], ['task', 'add', 'alpha', 'Add release notes', '--json'],
    ['task', 'list', '--status', 'open', '--project', 'alpha', '--json'],
    ['task', 'done', 'task-a', '--json'], ['task', 'done', 'task-new', '--json'],
  ]);
});

test('/done accepts an all-digit eight-character task ID', async () => {
  const { listener, calls } = fixture({ cli: () => JSON.stringify({ id: '12345678', status: 'done' }) });
  await listener.handle(message('/done 12345678'));
  assert.deepEqual(calls.cli[0].args, ['task', 'done', '12345678', '--json']);
});

test('/routines lists last status and /run starts detached', async () => {
  const { listener, calls } = fixture({ cli: () => 'review on daily 2026-12-03 ok' });
  await listener.handle(message('/routines'));
  await listener.handle(message('/run review'));
  assert.deepEqual(calls.cli[0].args, ['routines', 'list']);
  assert.equal(sent(calls)[0], 'review on daily 2026-12-03 ok');
  assert.deepEqual(calls.detached[0].args, ['routines', 'run', 'review']);
  assert.equal(calls.detached[0].options.detached, true);
  assert.match(sent(calls)[1], /Started routine review/);
});

test('/memory searches JSON notes and /help lists all command groups', async () => {
  const { listener, calls } = fixture({ dot: 'Nova', cli: () => JSON.stringify([{ id: 8, scope: 'global', text: 'Use small batches' }]) });
  await listener.handle(message('/memory batches'));
  await listener.handle(message('/help'));
  assert.deepEqual(calls.cli[0].args, ['memory', 'search', 'batches', '--limit', '10', '--json']);
  assert.match(sent(calls)[0], /#8 \[global\] Use small batches/);
  assert.match(sent(calls)[1], /^Just talk to Nova/);
  for (const group of ['Responsibilities:', 'Agents:', 'Tasks:', 'Routines:', 'Memory:']) assert.match(sent(calls)[1], new RegExp(group));
});

test('long command responses split below Telegram limit', async () => {
  const { listener, calls } = fixture({ cli: () => JSON.stringify([{ id: 1, scope: 'global', text: 'x'.repeat(5000) }]) });
  await listener.handle(message('/memory x'));
  assert.equal(sent(calls).length, 2);
  assert.ok(sent(calls).every(text => text.length <= 4096));
  assert.equal(sent(calls).join('').length, '#1 [global] '.length + 5000);
});

test('events child parses JSON lines and restarts with backoff and since ID', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-events-test-'));
  const settings = { token: '000:FAKE_TOKEN', chats: ['101'], cwd, bin: 'crewboss', config: '/fake/config.json', statePath: path.join(cwd, '.crewboss/telegram/state.json') };
  const children = [];
  const calls = [];
  const delays = [];
  let secondReady;
  const second = new Promise(resolve => { secondReady = resolve; });
  const spawn = (bin, args, options) => {
    calls.push({ bin, args, options });
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    child.kill = () => queueMicrotask(() => child.emit('close', 0));
    children.push(child);
    if (children.length === 2) secondReady();
    return child;
  };
  const sentMessages = [];
  const fetch = async (url, options) => {
    sentMessages.push(JSON.parse(options.body));
    return { ok: true, json: async () => ({ ok: true, result: { message_id: 50 } }) };
  };
  const listener = createListener({ settings, spawn, fetch, sleep: async ms => { delays.push(ms); } });
  const watching = listener.watchEvents();
  children[0].stdout.emit('data', JSON.stringify(event(7, 'question')).slice(0, 20));
  children[0].stdout.emit('data', JSON.stringify(event(7, 'question')).slice(20) + '\n');
  children[0].emit('close', 0);
  await second;
  listener.stop();
  await watching;
  assert.deepEqual(calls.map(call => call.args), [
    ['--config', '/fake/config.json', 'events', '--follow', '--all-sessions', '--json'],
    ['--config', '/fake/config.json', 'events', '--follow', '--all-sessions', '--json', '--since', '7'],
  ]);
  assert.deepEqual(delays, [1000]);
  assert.equal(sentMessages.length, 1);
  assert.match(sentMessages[0].text, /^❓ builder@sample-repo/);
});
