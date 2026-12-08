import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createListener, HELP, helpText } from '../src/listen.js';
import { readState, updateState } from '../src/state.js';

function fixture({ cli = () => '', telegram = () => ({ message_id: 20 }), chats = ['101'], config, team } = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-listen-test-'));
  const settings = { token: '000:FAKE_TOKEN', chats, cwd, config, team, bin: 'crewboss', statePath: path.join(cwd, '.crewboss/telegram/state.json') };
  const calls = { cli: [], api: [], tick: [], detached: [], logs: [] };
  const spawn = (bin, args, options) => {
    if (args.at(-1) === 'tick') { calls.tick.push({ bin, args, options }); const child = new EventEmitter(); child.unref = () => {}; return child; }
    if (options.detached) { calls.detached.push({ bin, args, options }); const child = new EventEmitter(); child.unref = () => {}; return child; }
    calls.cli.push({ bin, args, options });
    const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    queueMicrotask(() => { const result = cli(args); if (result instanceof Error) { child.stderr.emit('data', result.message); child.emit('close', 1); } else { child.stdout.emit('data', result); child.emit('close', 0); } });
    return child;
  };
  const fetch = async (url, options) => { const method = url.split('/').at(-1); const body = JSON.parse(options.body); calls.api.push({ method, body }); const result = telegram(method, body); return result?.response || { ok: true, json: async () => ({ ok: true, result }) }; };
  const listener = createListener({ settings, fetch, spawn, log: line => calls.logs.push(line), sleep: async () => {} });
  return { listener, settings, calls };
}
const message = (text, extra = {}) => ({ update_id: 1, message: { text, chat: { id: 101 }, from: { id: 101 }, ...extra } });
const sent = calls => calls.api.filter(call => call.method === 'sendMessage').map(call => call.body.text);

test('listener ignores unauthorized chats and users', async () => {
  const { listener, calls } = fixture();
  await listener.handle(message('hello', { chat: { id: 202 }, from: { id: 202 } }));
  await listener.handle(message('hello', { chat: { id: 101 }, from: { id: 202 } }));
  assert.equal(calls.cli.length, 0); assert.equal(calls.api.length, 0); assert.equal(calls.logs.length, 2);
});

test('reply to a team or task message uses the stored ref with task say --ref', async () => {
  const { listener, settings, calls } = fixture({ config: '/fake/config.json' });
  await updateState(settings.statePath, state => { state.refs['101:77'] = 'task-ref'; state.refConversation['task-ref'] = { type: 'task', id: 'task-a', title: 'Review work' }; });
  await listener.handle(message('Done', { reply_to_message: { from: { is_bot: true }, message_id: 77 } }));
  assert.deepEqual(calls.cli[0].args, ['--config', '/fake/config.json', 'task', 'say', '--ref', 'task-ref', 'Done']);
  assert.deepEqual(sent(calls), ['→ Review work']); assert.equal(calls.tick.length, 0);
});

test('reply to a pruned bot message falls back to its Telegram copy ref', async () => {
  const { listener, calls } = fixture();
  await listener.handle(message('Older answer', { reply_to_message: { from: { is_bot: true }, message_id: 77 } }));
  assert.deepEqual(calls.cli[0].args, ['task', 'say', '--ref', '101:77', 'Older answer']);
  assert.deepEqual(sent(calls), ['→ conversation']);
});

test('Yes/No callback answers a referenced team question using task say --ref', async () => {
  const { listener, settings, calls } = fixture();
  await updateState(settings.statePath, state => { state.refs['101:77'] = 'team-ref'; state.refConversation['team-ref'] = { type: 'team', id: 'team-a', title: 'Platform' }; });
  await listener.handle({ callback_query: { id: 'callback1', data: 'q:7:yes', from: { id: 101 }, message: { chat: { id: 101 }, message_id: 77, text: 'Proceed?' } } });
  assert.deepEqual(calls.cli[0].args, ['task', 'say', '--ref', 'team-ref', 'Yes']);
  assert.deepEqual(calls.api.map(call => call.method), ['answerCallbackQuery', 'editMessageText', 'sendMessage']);
  assert.equal(calls.tick.length, 0);
});

test('team thread proposal buttons approve or reject the selected proposal', async () => {
  const { listener, calls } = fixture();
  await listener.handle({ callback_query: { id: 'callback2', data: 'p:19:approve', from: { id: 101 }, message: { chat: { id: 101 }, message_id: 78, text: 'Pending role proposal #19' } } });
  assert.deepEqual(calls.cli[0].args, ['proposal', 'approve', '19']);
  assert.match(calls.api[1].body.text, /Proposal #19 approved/);
  assert.deepEqual(calls.api[1].body.reply_markup, { inline_keyboard: [] });
});

test('plain text uses configured team without tick or acknowledgement', async () => {
  const { listener, calls } = fixture({ team: 'Platform' });
  await listener.handle(message('Please check open tasks'));
  assert.deepEqual(calls.cli.map(call => call.args), [['team', 'say', 'Platform', 'Please check open tasks']]);
  assert.equal(calls.tick.length, 0);
  assert.deepEqual(calls.api, [{ method: 'sendChatAction', body: { chat_id: 101, action: 'typing' } }]);
});

test('plain text resolves a single default team and shows setup help when ambiguous', async () => {
  const one = fixture({ cli: args => args[0] === 'team' && args[1] === 'list' ? JSON.stringify([{ id: 'team-a', name: 'Platform' }]) : '' });
  await one.listener.handle(message('Morning update?'));
  assert.deepEqual(one.calls.cli.map(call => call.args), [['team', 'list', '--json'], ['team', 'say', 'team-a', 'Morning update?']]);
  const none = fixture({ cli: () => JSON.stringify([]) });
  await none.listener.handle(message('hello'));
  assert.match(sent(none.calls)[0], /crewboss team add/);
  assert.match(sent(none.calls)[0], /CREWBOSS_TEAM/);
  const several = fixture({ cli: () => JSON.stringify([{ name: 'A' }, { name: 'B' }]) });
  await several.listener.handle(message('hello'));
  assert.match(sent(several.calls)[0], /Multiple teams exist/);
});

test('/team creates a team and /teams lists teams', async () => {
  const { listener, calls } = fixture({ cli: args => args[1] === 'add' ? JSON.stringify({ id: 'team-a', name: 'Platform' }) : JSON.stringify([{ id: 'team-a', name: 'Platform' }]) });
  await listener.handle(message('/team Platform Ship weekly'));
  await listener.handle(message('/teams'));
  assert.deepEqual(calls.cli.map(call => call.args), [['team', 'add', 'Platform', '--goal', 'Ship weekly', '--json'], ['team', 'list', '--json']]);
  assert.match(sent(calls)[0], /Created team Platform/);
});

test('/pause and /resume update teams; /run starts a detached task', async () => {
  const { listener, calls } = fixture();
  await listener.handle(message('/pause Platform'));
  await listener.handle(message('/resume Platform'));
  await listener.handle(message('/run review'));
  assert.deepEqual(calls.cli.map(call => call.args), [['team', 'pause', 'Platform'], ['team', 'resume', 'Platform']]);
  assert.deepEqual(calls.detached[0].args, ['task', 'run', 'review']);
  assert.match(sent(calls)[2], /Started task review/);
});

test('/recurring lists unified recurring tasks with status and next run', async () => {
  const { listener, calls } = fixture({ cli: () => JSON.stringify([{ id: 'check-a', name: 'Check queue', status: 'open', next_run: '2026-12-07T09:00:00Z' }]) });
  await listener.handle(message('/recurring'));
  assert.deepEqual(calls.cli[0].args, ['task', 'list', '--recurring', '--status', 'all', '--json']);
  assert.match(sent(calls)[0], /Check queue \(check-a\) — open; next: 2026-12-07/);
});

test('/help and /start describe teams and unified tasks', async () => {
  const configured = fixture({ team: 'Platform' });
  await configured.listener.handle(message('/help')); await configured.listener.handle(message('/start'));
  assert.match(sent(configured.calls)[0], /^Just talk to Platform/);
  for (const group of ['Teams and members:', 'Agents:', 'Tasks:', 'Memory:']) assert.match(sent(configured.calls)[0], new RegExp(group));
  assert.equal(HELP, helpText());
});

test('pollOnce persists the next Telegram update offset', async () => {
  const { listener, settings, calls } = fixture({ telegram: method => method === 'getUpdates'
    ? [message('/help'), { ...message('/help'), update_id: 3 }]
    : { message_id: 20 } });
  await listener.pollOnce();
  assert.equal(readState(settings.statePath).offset, 4);
  assert.deepEqual(calls.api[0].body, { offset: 0, timeout: 50, allowed_updates: ['message', 'callback_query'] });
});

test('listener migrates persisted state before polling starts', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-migration-startup-test-'));
  const settings = { token: '000:FAKE_TOKEN', chats: ['101'], cwd, bin: 'crewboss', statePath: path.join(cwd, '.crewboss/telegram/state.json') };
  const order = [];
  let listener;
  listener = createListener({
    settings,
    migrate: () => { order.push('migrate'); },
    fetch: async () => { order.push('poll'); listener.stop(); return { ok: true, json: async () => ({ ok: true, result: [] }) }; },
    sleep: async () => {},
  });
  await listener.run();
  assert.deepEqual(order, ['migrate', 'poll']);
});

test('listener backs off on polling errors and reports an invalid token clearly', async () => {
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

test('listener stops a pending Telegram long poll on shutdown', async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-shutdown-test-'));
  const settings = { token: '000:FAKE_TOKEN', chats: ['101'], cwd, bin: 'crewboss', statePath: path.join(cwd, '.crewboss/telegram/state.json') };
  let began;
  const started = new Promise(resolve => { began = resolve; });
  const fetch = async (_url, options) => {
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

test('question and blocked events reach only the chat that launched the run', async () => {
  const { listener, settings, calls } = fixture({ chats: ['101', '202'] });
  await listener.handleEvent(event(1, 'question'));
  await listener.handleEvent(event(2, 'blocked', 'Access denied'));
  assert.deepEqual(sent(calls), []);
  await updateState(settings.statePath, state => { state.chatRuns['42'] = '202'; });
  await listener.handleEvent(event(3, 'question'));
  await listener.handleEvent(event(4, 'blocked', 'Access denied'));
  assert.deepEqual(calls.api.map(call => call.body.chat_id), ['202', '202']);
  assert.match(sent(calls)[0], /^❓ builder@sample-repo \(run 42\)\nNeed a decision$/);
  assert.match(sent(calls)[1], /^⛔ builder@sample-repo \(run 42\)\nAccess denied$/);
  assert.equal(readState(settings.statePath).refRun['202:20'], '42');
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

test('reply to a forwarded agent message calls crewboss say while plain text goes to its team', async () => {
  const { listener, settings, calls } = fixture({ team: 'Nova' });
  await updateState(settings.statePath, state => { state.chatRuns['42'] = '101'; });
  await listener.handleEvent(event(1, 'question'));
  await listener.handle(message('Use the safe option', { reply_to_message: { from: { is_bot: true }, message_id: 20 } }));
  await listener.handle(message('Anything else today?'));
  assert.deepEqual(calls.cli.map(call => call.args), [
    ['say', '42', 'Use the safe option'],
    ['team', 'say', 'Nova', 'Anything else today?'],
  ]);
  assert.equal(calls.tick.length, 0);
  assert.deepEqual(sent(calls).slice(1), ['→ run 42']);
  assert.deepEqual(calls.api.at(-1), { method: 'sendChatAction', body: { chat_id: 101, action: 'typing' } });
});

test('say failure on a finished run is reported without a team tick', async () => {
  const { listener, settings, calls } = fixture({ cli: () => new Error('run 42 already finished (ok); nobody will read it') });
  await updateState(settings.statePath, state => { state.chatRuns['42'] = '101'; });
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

test('/members lists members and /run starts a recurring task detached', async () => {
  const { listener, calls } = fixture({ cli: () => JSON.stringify([{ id: 'm1', name: 'Rae', team_name: 'Platform' }]) });
  await listener.handle(message('/members'));
  await listener.handle(message('/run review'));
  assert.deepEqual(calls.cli[0].args, ['member', 'list', '--json']);
  assert.match(sent(calls)[0], /Rae \(m1\) — Platform/);
  assert.deepEqual(calls.detached[0].args, ['task', 'run', 'review']);
  assert.equal(calls.detached[0].options.detached, true);
  assert.match(sent(calls)[1], /Started task review/);
});

test('/memory searches JSON notes and /help lists all command groups', async () => {
  const { listener, calls } = fixture({ team: 'Nova', cli: () => JSON.stringify([{ id: 8, scope: 'global', text: 'Use small batches' }]) });
  await listener.handle(message('/memory batches'));
  await listener.handle(message('/help'));
  assert.deepEqual(calls.cli[0].args, ['memory', 'search', 'batches', '--limit', '10', '--json']);
  assert.match(sent(calls)[0], /#8 \[global\] Use small batches/);
  assert.match(sent(calls)[1], /^Just talk to Nova/);
  for (const group of ['Teams and members:', 'Agents:', 'Tasks:', 'Memory:']) assert.match(sent(calls)[1], new RegExp(group));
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
  await updateState(settings.statePath, state => { state.chatRuns['42'] = '101'; });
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
