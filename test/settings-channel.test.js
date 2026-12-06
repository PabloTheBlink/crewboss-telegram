import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { parseEnv, loadSettings } from '../src/settings.js';
import { migrateLegacyState, readState, updateState } from '../src/state.js';
import { escapeHtml, formatChunks, formatTeamSummary, sendChannel, main } from '../src/channel.js';

const directory = () => fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-mod-test-'));
const settings = cwd => ({ token: '000:FAKE_TOKEN', chats: ['101'], cwd, statePath: path.join(cwd, '.crewboss/telegram/state.json') });
const request = (overrides = {}) => ({ op: 'send', args: { task: { id: 'task-a', title: 'Review <work>' }, team: null, kind: 'message', text: 'A & B', message_id: 7, ...overrides } });

test('legacy Telegram refDuty entries migrate to team and task conversations with a backup', () => {
  const statePath = `${settings(directory()).statePath}`;
  const legacy = {
    offset: 838462735,
    refs: { '101:6': '101:6', '101:8': '101:8' },
    refDuty: {
      '101:6': { id: 'home-duty-a', title: 'Main duty', dot: 'team-a', home: true },
      '101:8': { id: 'duty-b', title: 'Review work', dot: 'team-b', home: false },
    },
    refRun: { '101:121': '129' },
    outgoing: { '1': { '101': [6] } },
    chatRuns: {}, pendingAgents: {}, lastProjects: {}, lastTasks: {},
  };
  const original = `${JSON.stringify(legacy, null, 2)}\n`;
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, original);

  assert.equal(migrateLegacyState(statePath), true);
  assert.deepEqual(readState(statePath).refConversation, {
    '101:6': { type: 'team', id: 'team-a', title: 'Main duty' },
    '101:8': { type: 'task', id: 'duty-b', title: 'Review work' },
  });
  assert.equal(fs.readFileSync(`${statePath}.pre-0.4.bak`, 'utf8'), original);
  assert.equal(JSON.parse(fs.readFileSync(statePath, 'utf8')).refDuty, undefined);
  assert.equal(readState(statePath).offset, legacy.offset);
  assert.deepEqual(readState(statePath).refs, legacy.refs);
});

test('legacy home Telegram entries migrate object dots using their id and name', () => {
  const statePath = settings(directory()).statePath;
  const legacy = {
    refDuty: {
      '101:6': { id: '432709aa', title: 'X', dot: { id: 'f7b9e6c4', name: 'Devetty' }, home: true },
      '101:7': { id: '432709aa', title: 'Y', dot: { id: 'a1b2c3d4' }, home: true },
    },
  };
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify(legacy));

  assert.equal(migrateLegacyState(statePath), true);
  const migrated = readState(statePath).refConversation;
  assert.equal(migrated['101:6'].id, 'f7b9e6c4');
  assert.notEqual(migrated['101:6'].id, '[object Object]');
  assert.equal(migrated['101:6'].title, 'Devetty');
  assert.equal(migrated['101:7'].id, 'a1b2c3d4');
  assert.equal(migrated['101:7'].title, 'Y');
});

test('legacy Telegram state migration is idempotent and leaves modern state untouched', () => {
  const statePath = settings(directory()).statePath;
  const modern = { offset: 42, refs: {}, refConversation: { ref: { type: 'team', id: 'team-a', title: 'Main' } } };
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, `${JSON.stringify(modern, null, 2)}\n`);

  assert.equal(migrateLegacyState(statePath), false);
  assert.equal(fs.existsSync(`${statePath}.pre-0.4.bak`), false);
  assert.equal(fs.readFileSync(statePath, 'utf8'), `${JSON.stringify(modern, null, 2)}\n`);

  const legacy = { offset: 42, refDuty: { ref: { id: 'duty-a', title: 'Work', dot: 'team-a', home: false } } };
  fs.writeFileSync(statePath, JSON.stringify(legacy));
  assert.equal(migrateLegacyState(statePath), true);
  const migrated = fs.readFileSync(statePath, 'utf8');
  assert.equal(migrateLegacyState(statePath), false);
  assert.equal(fs.readFileSync(statePath, 'utf8'), migrated);
  assert.equal(readState(statePath).refConversation.ref.id, 'duty-a');
});

test('state saving keeps only the newest 500 tracked entries', async () => {
  const cwd = directory();
  const statePath = settings(cwd).statePath;
  await updateState(statePath, state => {
    for (let index = 0; index < 501; index++) {
      state.refs[`copy-${index}`] = `ref-${index}`;
      state.refConversation[`ref-${index}`] = { id: `task-${index}` };
      state.outgoing[`message-${index}`] = { '101': [index] };
    }
  });
  const state = readState(statePath);
  for (const [map, first, last] of [[state.refs, 'copy-1', 'copy-500'], [state.refConversation, 'ref-1', 'ref-500'], [state.outgoing, 'message-1', 'message-500']]) {
    assert.equal(Object.keys(map).length, 500);
    assert.equal(Object.hasOwn(map, first), true);
    assert.equal(Object.hasOwn(map, last), true);
    assert.equal(Object.hasOwn(map, first.replace(/1$/, '0')), false);
  }
});

test('state prunes agent references and launched runs to 500 entries', async () => {
  const statePath = settings(directory()).statePath;
  await updateState(statePath, state => {
    for (let index = 0; index < 501; index++) {
      state.refRun[`101:${index}`] = String(index);
      state.chatRuns[index] = '101';
      state.pendingAgents[index] = { chat: '101', persona: 'builder', task: `Task ${index}` };
    }
  });
  const state = readState(statePath);
  for (const map of [state.refRun, state.chatRuns, state.pendingAgents]) {
    assert.equal(Object.keys(map).length, 500);
    const prefix = map === state.refRun ? '101:' : '';
    assert.equal(Object.hasOwn(map, `${prefix}0`), false);
    assert.equal(Object.hasOwn(map, `${prefix}500`), true);
  }
});

test('parseEnv reads quotes, comments, and bare values', () => {
  assert.deepEqual(parseEnv('# note\nTELEGRAM_BOT_TOKEN="000:FAKE_TOKEN"\nTELEGRAM_CHAT_ID=101, 202 # note\nexport CREWBOSS_BIN=./bin/crewboss\n'), {
    TELEGRAM_BOT_TOKEN: '000:FAKE_TOKEN', TELEGRAM_CHAT_ID: '101, 202', CREWBOSS_BIN: './bin/crewboss',
  });
});

test('loadSettings uses workspace .env and lets environment override each key', () => {
  const cwd = directory();
  fs.writeFileSync(path.join(cwd, '.env'), 'TELEGRAM_BOT_TOKEN="000:FAKE_TOKEN"\nTELEGRAM_CHAT_ID=101,202\nCREWBOSS_BIN=./local\nCREWBOSS_TEAM=Nova\n');
  const fromEnvFile = loadSettings({ cwd, env: {} });
  assert.equal(fromEnvFile.team, 'Nova');
  const value = loadSettings({ cwd, env: { TELEGRAM_CHAT_ID: '303', CREWBOSS_TEAM: 'team99' } });
  assert.equal(value.token, '000:FAKE_TOKEN');
  assert.deepEqual(value.chats, ['303']);
  assert.equal(value.bin, './local');
  assert.equal(value.team, 'team99');
});

test('loadSettings reports a missing token clearly', () => {
  assert.throws(() => loadSettings({ cwd: directory(), env: { TELEGRAM_CHAT_ID: '101' } }), /TELEGRAM_BOT_TOKEN is required/);
});

test('channel formats and escapes HTML with kind markers', () => {
  assert.equal(escapeHtml(`<>&"'`), '&lt;&gt;&amp;&quot;&#39;');
  assert.deepEqual(formatChunks(request({ kind: 'question', text: '<yes>' }).args), ['<b>Review &lt;work&gt;</b> ❓\n&lt;yes&gt;']);
  assert.match(formatChunks(request({ kind: 'error' }).args)[0], /⚠️/);
});

test('channel splits messages within the 4096-character HTML limit', () => {
  const chunks = formatChunks(request({ text: '&'.repeat(900) }).args);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every(chunk => chunk.length <= 4096));
  assert.equal(chunks.map(chunk => chunk.split('\n').slice(1).join('\n')).join(''), '&amp;'.repeat(900));
  assert.ok(formatChunks(request({ text: '😀'.repeat(3000) }).args).every(chunk => chunk.length <= 4096));
});

test('channel formats team and task headers with HTML escaping and question markers', () => {
  assert.deepEqual(formatChunks(request({ team: { id: 'team-a', name: 'Platform' }, task: null, kind: 'message', text: 'Hi there' }).args), ['<b>Platform</b>\nHi there']);
  assert.deepEqual(formatChunks(request({ kind: 'question', text: 'Ship <it>?' }).args), ['<b>Review &lt;work&gt;</b> ❓\nShip &lt;it&gt;?']);
  assert.deepEqual(formatChunks(request({ task: null, team: null, kind: 'message', text: 'Plain' }).args), ['<b>crewboss</b>\nPlain']);
});

test('channel question message keeps Yes and No Telegram actions', async () => {
  const cwd = directory();
  let body;
  await sendChannel(request({ kind: 'question', text: 'Proceed?' }), {
    settings: settings(cwd),
    fetch: async (_url, options) => {
      body = JSON.parse(options.body);
      return { ok: true, json: async () => ({ ok: true, result: { message_id: 33 } }) };
    },
  });
  assert.deepEqual(body.reply_markup.inline_keyboard, [[
    { text: 'Yes', callback_data: 'q:7:yes' },
    { text: 'No', callback_data: 'q:7:no' },
  ]]);
});

test("team header includes goal, metric, today's work, pending questions and proposal actions", () => {
  const summary = formatTeamSummary({ goal: 'Ship safely', watches: [{ metric: true, last_output: '8', previous_output: '6' }], members: [{ name: 'Rae', lead: true, last_run: { started_at: new Date().toISOString(), summary: 'Reviewed release' } }], tasks: [{ title: 'Deploy', waiting_question: { text: 'Proceed?' } }], proposals: [{ id: 19, status: 'pending', member_name: 'Rae', text: 'Add review step' }] });
  assert.match(summary.text, /Goal: Ship safely/);
  assert.match(summary.text, /Metric: 8 \(previous: 6\)/);
  assert.match(summary.text, /Rae \(lead\): Reviewed release/);
  assert.match(summary.text, /Pending questions:\n• Deploy: Proceed\?/);
  assert.deepEqual(summary.proposals.map(proposal => proposal.id), [19]);
});

test('channel adds team header and proposal controls, returns first ref, and records owner metadata', async () => {
  const cwd = directory();
  const value = { ...settings(cwd), chats: ['101', '202'] };
  const calls = [];
  let nextId = 50;
  const fetch = async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    return { ok: true, json: async () => ({ ok: true, result: { message_id: nextId++ } }) };
  };
  const team = { id: 'team-a', name: 'Platform' };
  const view = { goal: 'Ship safely', watches: [{ metric: true, last_output: '8', previous_output: '6' }], members: [], tasks: [], proposals: [{ id: 19, status: 'pending', member_name: 'Rae', text: 'Add review step' }] };
  const spawn = (_bin, args) => {
    const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    queueMicrotask(() => { child.stdout.emit('data', JSON.stringify(view)); child.emit('close', 0); });
    return child;
  };
  assert.deepEqual(await sendChannel(request({ team, task: null, text: 'A & B' }), { settings: value, fetch, spawn }), { ref: '101:50' });
  assert.deepEqual(calls.map(call => call.body.chat_id), ['101', '202']);
  assert.match(calls[0].body.text, /^<b>Platform<\/b>\nGoal: Ship safely\nMetric: 8 \(previous: 6\)/);
  assert.match(calls[0].body.text, /A &amp; B$/);
  assert.deepEqual(calls[0].body.reply_markup.inline_keyboard, [[
    { text: 'Approve #19', callback_data: 'p:19:approve' },
    { text: 'Reject #19', callback_data: 'p:19:reject' },
  ]]);
  const state = readState(value.statePath);
  assert.equal(state.refs['202:51'], '101:50');
  assert.deepEqual(state.refConversation['101:50'], { type: 'team', id: 'team-a', title: 'Platform' });
});

test('channel emits error JSON and nonzero exit on Telegram API failure', async () => {
  const cwd = directory();
  let output = '';
  let code = 0;
  await main({
    input: Readable.from([JSON.stringify(request())]), output: { write: value => { output += value; } },
    errorOutput: { write: () => {} }, exitCode: value => { code = value; }, settings: settings(cwd),
    fetch: async () => ({ ok: false, status: 500, json: async () => ({ ok: false, description: 'temporary failure' }) }),
  });
  assert.equal(code, 1);
  assert.match(JSON.parse(output).error, /temporary failure/);
});

test('channel retry resumes after a partial multi-chat delivery', async () => {
  const cwd = directory();
  const value = { ...settings(cwd), chats: ['101', '202'] };
  const calls = [];
  let fail = true;
  const fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    calls.push(body.chat_id);
    if (body.chat_id === '202' && fail) return { ok: false, status: 500, json: async () => ({ ok: false, description: 'temporary failure' }) };
    return { ok: true, json: async () => ({ ok: true, result: { message_id: body.chat_id === '101' ? 50 : 51 } }) };
  };
  await assert.rejects(sendChannel(request(), { settings: value, fetch }), /temporary failure/);
  fail = false;
  assert.deepEqual(await sendChannel(request(), { settings: value, fetch }), { ref: '101:50' });
  assert.deepEqual(calls, ['101', '202', '202']);
  assert.equal(readState(value.statePath).refs['202:51'], '101:50');
});
