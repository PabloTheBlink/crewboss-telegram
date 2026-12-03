import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { parseEnv, loadSettings } from '../src/settings.js';
import { readState } from '../src/state.js';
import { updateState } from '../src/state.js';
import { escapeHtml, formatChunks, sendChannel, main } from '../src/channel.js';

const directory = () => fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-mod-test-'));
const settings = cwd => ({ token: '000:FAKE_TOKEN', chats: ['101'], cwd, statePath: path.join(cwd, '.crewboss/telegram/state.json') });
const request = (overrides = {}) => ({ op: 'send', args: { duty: { id: 'abc12345', title: 'Review <work>' }, kind: 'message', text: 'A & B', message_id: 7, ...overrides } });

test('state saving keeps only the newest 500 tracked entries', async () => {
  const cwd = directory();
  const statePath = settings(cwd).statePath;
  await updateState(statePath, state => {
    for (let index = 0; index < 501; index++) {
      state.refs[`copy-${index}`] = `ref-${index}`;
      state.refDuty[`ref-${index}`] = { id: `duty-${index}` };
      state.outgoing[`message-${index}`] = { '101': [index] };
    }
  });
  const state = readState(statePath);
  for (const [map, first, last] of [[state.refs, 'copy-1', 'copy-500'], [state.refDuty, 'ref-1', 'ref-500'], [state.outgoing, 'message-1', 'message-500']]) {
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
  fs.writeFileSync(path.join(cwd, '.env'), 'TELEGRAM_BOT_TOKEN="000:FAKE_TOKEN"\nTELEGRAM_CHAT_ID=101,202\nCREWBOSS_BIN=./local\nCREWBOSS_DOT=Nova\n');
  const fromEnvFile = loadSettings({ cwd, env: {} });
  assert.equal(fromEnvFile.dot, 'Nova');
  const value = loadSettings({ cwd, env: { TELEGRAM_CHAT_ID: '303', CREWBOSS_DOT: 'dot99' } });
  assert.equal(value.token, '000:FAKE_TOKEN');
  assert.deepEqual(value.chats, ['303']);
  assert.equal(value.bin, './local');
  assert.equal(value.dot, 'dot99');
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

test('channel formats headers for dot home messages, dot responsibilities, and standalone duties', () => {
  const dot = { id: 'dot1', name: 'Nova' };
  assert.deepEqual(
    formatChunks(request({ duty: { id: 'home1', title: 'Nova' }, dot, kind: 'message', text: 'Hi there' }).args),
    ['<b>Nova</b>\nHi there'],
  );
  assert.deepEqual(
    formatChunks(request({ duty: { id: 'home1', title: 'Nova' }, dot, kind: 'question', text: 'Ship it?' }).args),
    ['<b>Nova</b> ❓\nShip it?'],
  );
  assert.deepEqual(
    formatChunks(request({ duty: { id: 'resp1', title: 'Watch <PRs>' }, dot, kind: 'message', text: '2 open' }).args),
    ['<b>Nova · Watch &lt;PRs&gt;</b>\n2 open'],
  );
  assert.deepEqual(
    formatChunks(request({ dot: null, kind: 'message', text: 'Plain' }).args),
    ['<b>Review &lt;work&gt;</b>\nPlain'],
  );
});

test('channel sends a question keyboard, returns first ref, and records copies and dot metadata', async () => {
  const cwd = directory();
  const value = { ...settings(cwd), chats: ['101', '202'] };
  const calls = [];
  let nextId = 50;
  const fetch = async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    return { ok: true, json: async () => ({ ok: true, result: { message_id: nextId++ } }) };
  };
  const dot = { id: 'dot1', name: 'Nova' };
  assert.deepEqual(await sendChannel(request({ kind: 'question', text: 'Proceed?', dot }), { settings: value, fetch }), { ref: '101:50' });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].body.text, '<b>Nova · Review &lt;work&gt;</b> ❓\nProceed?');
  assert.deepEqual(calls[0].body.reply_markup.inline_keyboard[0].map(button => button.text), ['Yes', 'No']);
  assert.equal(calls[0].body.parse_mode, 'HTML');
  assert.deepEqual(
    await sendChannel(request({ duty: { id: 'home1', title: 'Nova' }, dot, kind: 'message', text: 'Ready', message_id: 8 }), { settings: value, fetch }),
    { ref: '101:52' },
  );
  const state = readState(value.statePath);
  assert.equal(state.refs['202:51'], '101:50');
  assert.deepEqual(state.refDuty['101:50'], { id: 'abc12345', title: 'Review <work>', dot, home: false });
  assert.deepEqual(state.refDuty['101:52'], { id: 'home1', title: 'Nova', dot, home: true });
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
