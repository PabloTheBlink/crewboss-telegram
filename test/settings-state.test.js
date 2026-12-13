import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import path from 'node:path';
import { parseEnv, loadSettings } from '../src/settings.js';
import { readState, updateState } from '../src/state.js';
import {
  escapeHtml,
  formatAuthor,
  formatChunks,
  isGroupChat,
  stripBotMention,
} from '../src/format.js';

const tempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-mod-test-'));

test('parseEnv reads quotes, comments, and bare values', () => {
  assert.deepEqual(parseEnv('# note\nTELEGRAM_BOT_TOKEN="000:FAKE_TOKEN"\nTELEGRAM_CHAT_ID=-100123, 101 # note\nexport CREWBOSS_TEAM=Platform\n'), {
    TELEGRAM_BOT_TOKEN: '000:FAKE_TOKEN',
    TELEGRAM_CHAT_ID: '-100123, 101',
    CREWBOSS_TEAM: 'Platform',
  });
});

test('loadSettings accepts private and negative group chat IDs and lets env override .env', () => {
  const cwd = tempDir();
  fs.writeFileSync(path.join(cwd, '.env'), 'TELEGRAM_BOT_TOKEN="000:FAKE_TOKEN"\nTELEGRAM_CHAT_ID=-100555,101,101\nCREWBOSS_TEAM=Nova\n');
  const fromFile = loadSettings({ cwd, env: {} });
  assert.equal(fromFile.token, '000:FAKE_TOKEN');
  assert.deepEqual(fromFile.chats, ['-100555', '101']);
  assert.equal(fromFile.team, 'Nova');

  const overridden = loadSettings({
    cwd,
    env: { TELEGRAM_CHAT_ID: '-100999, 202', CREWBOSS_TEAM: 'team99', CREWBOSS_CHANNEL: 'telegram-bot' },
  });
  assert.deepEqual(overridden.chats, ['-100999', '202']);
  assert.equal(overridden.team, 'team99');
  assert.equal(overridden.channel, 'telegram-bot');
});

test('loadSettings reports missing token and invalid chat IDs', () => {
  assert.throws(() => loadSettings({ cwd: tempDir(), env: { TELEGRAM_CHAT_ID: '101' } }), /TELEGRAM_BOT_TOKEN is required/);
  assert.throws(() => loadSettings({ cwd: tempDir(), env: { TELEGRAM_BOT_TOKEN: '000:FAKE', TELEGRAM_CHAT_ID: 'abc' } }), /numeric chat IDs/);
  assert.throws(() => loadSettings({ cwd: tempDir(), env: { TELEGRAM_BOT_TOKEN: '000:FAKE' } }), /numeric chat IDs/);
});

test('state persistence saves offset, listings, and prunes tracked maps to 500 entries', async () => {
  const statePath = path.join(tempDir(), '.crewboss/telegram/state.json');
  assert.deepEqual(readState(statePath), {
    offset: 0, outgoing: {}, refRun: {}, chatRuns: {}, lastProjects: {}, lastTasks: {},
  });

  await updateState(statePath, state => {
    state.offset = 42;
    state.lastProjects['101'] = ['alpha', 'beta'];
    state.lastTasks['101'] = ['task-a'];
    for (let index = 0; index < 501; index++) {
      state.outgoing[`msg-${index}`] = { chats: { '101': [index] }, ref: `101:${index}` };
      state.refRun[`101:${index}`] = String(index);
      state.chatRuns[String(index)] = '101';
    }
  });

  const saved = readState(statePath);
  assert.equal(saved.offset, 42);
  assert.deepEqual(saved.lastProjects['101'], ['alpha', 'beta']);
  assert.deepEqual(saved.lastTasks['101'], ['task-a']);
  for (const [map, dropped, kept] of [
    [saved.outgoing, 'msg-0', 'msg-500'],
    [saved.refRun, '101:0', '101:500'],
    [saved.chatRuns, '0', '500'],
  ]) {
    assert.equal(Object.keys(map).length, 500);
    assert.equal(Object.hasOwn(map, dropped), false);
    assert.equal(Object.hasOwn(map, kept), true);
  }
  // Legacy keys are not stored.
  const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(raw.refs, undefined);
  assert.equal(raw.refConversation, undefined);
  assert.equal(raw.pendingAgents, undefined);
});

test('state persistence serializes concurrent updates atomically without losing writes', async () => {
  const statePath = path.join(tempDir(), '.crewboss/telegram/state.json');
  await Promise.all([
    updateState(statePath, state => { state.offset = 10; }),
    updateState(statePath, state => { state.chatRuns['7'] = '101'; }),
    updateState(statePath, state => { state.refRun['101:8'] = '7'; }),
  ]);
  const saved = readState(statePath);
  assert.equal(saved.offset, 10);
  assert.equal(saved.chatRuns['7'], '101');
  assert.equal(saved.refRun['101:8'], '7');
});

test('format helpers escape HTML, split within 4096 chars, format authors, and strip bot mentions', () => {
  assert.equal(escapeHtml(`<>&"'`), '&lt;&gt;&amp;&quot;&#39;');
  assert.deepEqual(
    formatChunks({ team: { id: 't1', name: 'Platform' }, task: null, kind: 'message', text: 'A & B' }),
    ['<b>Platform</b>\nA &amp; B'],
  );
  assert.deepEqual(
    formatChunks({ task: { id: 'k1', title: 'Review <work>' }, team: null, kind: 'question', text: '<yes>' }),
    ['<b>Review &lt;work&gt;</b> ❓\n&lt;yes&gt;'],
  );
  assert.match(formatChunks({ owner: { kind: 'member', id: 'm1', name: 'Rae' }, kind: 'error', text: 'Oops' })[0], /^<b>Rae<\/b> ⚠️\nOops$/);

  const longChunks = formatChunks({ team: { id: 't1', name: 'Platform' }, kind: 'message', text: '&'.repeat(900) });
  assert.ok(longChunks.length > 1);
  assert.ok(longChunks.every(chunk => chunk.length <= 4096));
  assert.equal(longChunks.map(chunk => chunk.split('\n').slice(1).join('\n')).join(''), '&amp;'.repeat(900));

  assert.equal(formatAuthor({ id: 101, first_name: 'Alice', last_name: 'Smith' }), 'Alice Smith');
  assert.equal(formatAuthor({ id: 101, username: 'alice' }), '@alice');
  assert.equal(formatAuthor({ id: 101 }), 'telegram:101');
  assert.equal(formatAuthor({ first_name: 'A\nB\tC' }), 'A B C');

  assert.equal(isGroupChat({ id: -100123, type: 'supergroup' }), true);
  assert.equal(isGroupChat({ id: -100123 }), true);
  assert.equal(isGroupChat({ id: 101, type: 'private' }), false);
  assert.equal(isGroupChat({ id: 101 }), false);

  assert.deepEqual(stripBotMention('@mybot check tasks', 'mybot'), { mentioned: true, text: 'check tasks' });
  assert.deepEqual(stripBotMention('hey @MyBot check tasks', 'mybot'), { mentioned: true, text: 'hey check tasks' });
  assert.deepEqual(stripBotMention('@mybot', 'mybot'), { mentioned: true, text: '' });
  assert.deepEqual(stripBotMention('hello @mybot_other', 'mybot'), { mentioned: false, text: 'hello @mybot_other' });
  assert.deepEqual(stripBotMention('user@mybot.com', 'mybot'), { mentioned: false, text: 'user@mybot.com' });
  assert.deepEqual(stripBotMention('/teams@mybot', 'mybot'), { mentioned: false, text: '/teams@mybot' });
});
