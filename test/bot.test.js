import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { createBot, HELP, helpText } from '../src/bot.js';
import { readState, updateState } from '../src/state.js';

function fixture({
  chats = ['101'],
  team,
  onCall = () => [],
  onMessage = () => ({ message_id: 99 }),
  telegram = null,
  botUser = { id: 900, is_bot: true, username: 'crewboss_bot' },
} = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-bot-test-'));
  const settings = {
    token: '000:FAKE_TOKEN',
    chats,
    team,
    cwd,
    statePath: path.join(cwd, '.crewboss/telegram/state.json'),
  };
  const input = new PassThrough();
  const output = new PassThrough();
  const calls = { core: [], api: [], logs: [], outbound: [] };

  let outBuf = '';
  output.on('data', chunk => {
    outBuf += chunk.toString('utf8');
    let newline;
    while ((newline = outBuf.indexOf('\n')) !== -1) {
      const raw = outBuf.slice(0, newline).trim();
      outBuf = outBuf.slice(newline + 1);
      if (!raw) continue;
      const packet = JSON.parse(raw);
      calls.outbound.push(packet);
      if (packet.type === 'call') {
        calls.core.push(packet);
        queueMicrotask(() => {
          try {
            const result = onCall(packet.operation, packet.input);
            input.write(`${JSON.stringify({ type: 'result', id: packet.id, result })}\n`);
          } catch (error) {
            input.write(`${JSON.stringify({ type: 'result', id: packet.id, error: error.message })}\n`);
          }
        });
      } else if (packet.type === 'message') {
        calls.core.push(packet);
        queueMicrotask(() => {
          try {
            const result = onMessage(packet);
            input.write(`${JSON.stringify({ type: 'result', id: packet.id, result })}\n`);
          } catch (error) {
            input.write(`${JSON.stringify({ type: 'result', id: packet.id, error: error.message })}\n`);
          }
        });
      }
    }
  });

  let nextMsgId = 20;
  const fetch = async (url, options) => {
    const method = url.split('/').at(-1);
    const body = JSON.parse(options.body);
    calls.api.push({ method, body });
    if (telegram) {
      const custom = await telegram(method, body, options);
      if (custom !== undefined) {
        return custom?.response || { ok: true, json: async () => ({ ok: true, result: custom }) };
      }
    }
    if (method === 'getMe') {
      return { ok: true, json: async () => ({ ok: true, result: botUser }) };
    }
    if (method === 'sendMessage') {
      return { ok: true, json: async () => ({ ok: true, result: { message_id: nextMsgId++ } }) };
    }
    return { ok: true, json: async () => ({ ok: true, result: true }) };
  };

  const bot = createBot({
    settings,
    input,
    output,
    fetch,
    log: line => calls.logs.push(line),
    sleep: async () => {},
  });
  bot.protocol.start();

  return {
    bot,
    settings,
    calls,
    input,
    output,
    sendCore(packet) {
      input.write(`${JSON.stringify(packet)}\n`);
    },
    close() {
      bot.stop();
    },
  };
}

const msg = (text, extra = {}) => ({
  update_id: 1,
  message: { text, chat: { id: 101, type: 'private' }, from: { id: 101, first_name: 'Alice' }, ...extra },
});

const groupMsg = (text, extra = {}) => ({
  update_id: 1,
  message: {
    text,
    chat: { id: -100555, type: 'supergroup' },
    from: { id: 101, first_name: 'Alice' },
    ...extra,
  },
});

const sentTexts = calls => calls.api.filter(c => c.method === 'sendMessage').map(c => c.body.text);

const runEvent = (id, kind, messageText = 'Need a decision', runId = 42) => ({
  id,
  run_id: runId,
  kind,
  message: messageText,
  run_name: 'builder',
  repo: 'sample-repo',
  at: '2026-12-13T10:00:00Z',
});

// --- Outgoing send / sent / error ---

test('send delivers formatted HTML with kind markers and answers sent with last chunk ref', async () => {
  const f = fixture();
  f.sendCore({
    type: 'send',
    id: 1,
    message: {
      message_id: 7,
      owner: { kind: 'team', id: 'team-a', name: 'Platform' },
      team: { id: 'team-a', name: 'Platform' },
      task: null,
      kind: 'message',
      text: '&'.repeat(900),
      at: '2026-12-13T10:00:00Z',
    },
  });
  await f.bot.protocol.flush();

  const sendCalls = f.calls.api.filter(c => c.method === 'sendMessage');
  assert.equal(sendCalls.length, 2);
  assert.equal(sendCalls[0].body.parse_mode, 'HTML');
  assert.match(sendCalls[0].body.text, /^<b>Platform<\/b>\n&amp;/);
  // First chunk got message_id 20, last chunk got 21 -> ref is last chunk.
  assert.deepEqual(f.calls.outbound, [{ type: 'sent', id: 1, ref: '101:21' }]);
  f.close();
});

test('send attaches Yes and No inline buttons on the last chunk of a question', async () => {
  const f = fixture();
  f.sendCore({
    type: 'send',
    id: 2,
    message: {
      message_id: 12,
      owner: { kind: 'task', id: 'task-a', name: 'Deploy' },
      team: null,
      task: { id: 'task-a', title: 'Deploy <prod>' },
      kind: 'question',
      text: '&'.repeat(900),
      at: '2026-12-13T10:00:00Z',
    },
  });
  await f.bot.protocol.flush();

  const sendCalls = f.calls.api.filter(c => c.method === 'sendMessage');
  assert.equal(sendCalls.length, 2);
  assert.match(sendCalls[0].body.text, /^<b>Deploy &lt;prod&gt;<\/b> ❓\n/);
  assert.equal(sendCalls[0].body.reply_markup, undefined);
  assert.deepEqual(sendCalls[1].body.reply_markup.inline_keyboard, [[
    { text: 'Yes', callback_data: 'q:12:yes' },
    { text: 'No', callback_data: 'q:12:no' },
  ]]);
  assert.deepEqual(f.calls.outbound, [{ type: 'sent', id: 2, ref: '101:21' }]);
  f.close();
});

test('send answers error over protocol on Telegram API failure and invalid payload', async () => {
  const f = fixture({
    telegram: () => ({
      response: { ok: false, status: 500, json: async () => ({ ok: false, description: 'temporary failure' }) },
    }),
  });
  f.sendCore({
    type: 'send',
    id: 3,
    message: { message_id: 1, team: { id: 't1', name: 'Ops' }, task: null, kind: 'error', text: 'Failed' },
  });
  f.sendCore({
    type: 'send',
    id: 4,
    message: { message_id: 'bad', kind: 'unknown', text: 123 },
  });
  await f.bot.protocol.flush();

  const byId = new Map(f.calls.outbound.map(packet => [packet.id, packet]));
  assert.equal(byId.get(3).type, 'error');
  assert.match(byId.get(3).error, /temporary failure/);
  assert.deepEqual(byId.get(4), { type: 'error', id: 4, error: 'Invalid channel send request.' });
  f.close();
});

test('send deduplicates repeated message_id and resumes partial multi-chat delivery', async () => {
  let failSecond = true;
  const f = fixture({
    chats: ['101', '-100555'],
    telegram: (method, body) => {
      if (method === 'sendMessage' && body.chat_id === '-100555' && failSecond) {
        return { response: { ok: false, status: 500, json: async () => ({ ok: false, description: 'network hiccup' }) } };
      }
      return undefined;
    },
  });
  const payload = {
    message_id: 55,
    owner: { kind: 'team', id: 't1', name: 'Platform' },
    team: { id: 't1', name: 'Platform' },
    task: null,
    kind: 'message',
    text: 'Ship it',
  };

  f.sendCore({ type: 'send', id: 1, message: payload });
  await f.bot.protocol.flush();
  assert.equal(f.calls.outbound[0].type, 'error');

  failSecond = false;
  f.sendCore({ type: 'send', id: 2, message: payload });
  await f.bot.protocol.flush();
  // Chat 101 got msg 20 on attempt 1 (not re-sent); -100555 got msg 21 on attempt 2.
  assert.deepEqual(f.calls.api.map(c => c.body.chat_id), ['101', '-100555', '-100555']);
  assert.deepEqual(f.calls.outbound[1], { type: 'sent', id: 2, ref: '-100555:21' });

  // Duplicate send for already-completed message_id returns stored ref without calling Telegram.
  f.sendCore({ type: 'send', id: 3, message: payload });
  await f.bot.protocol.flush();
  assert.equal(f.calls.api.length, 3);
  assert.deepEqual(f.calls.outbound[2], { type: 'sent', id: 3, ref: '-100555:21' });
  f.close();
});

// --- Event relay rules ---

test('event relays question, blocked, and finished only to the chat that launched the run', async () => {
  const f = fixture({ chats: ['101', '202'] });
  f.sendCore({ type: 'event', event: runEvent(1, 'question') });
  f.sendCore({ type: 'event', event: runEvent(2, 'blocked', 'Access denied') });
  f.sendCore({ type: 'event', event: runEvent(3, 'finished', 'ok') });
  await f.bot.protocol.flush();
  assert.deepEqual(sentTexts(f.calls), []);

  await updateState(f.settings.statePath, state => { state.chatRuns['42'] = '202'; });
  f.sendCore({ type: 'event', event: runEvent(4, 'question') });
  f.sendCore({ type: 'event', event: runEvent(5, 'blocked', 'Access denied') });
  f.sendCore({ type: 'event', event: runEvent(6, 'finished', 'ok') });
  f.sendCore({ type: 'event', event: runEvent(7, 'note', 'just logging') });
  await f.bot.protocol.flush();

  assert.deepEqual(f.calls.api.map(c => c.body.chat_id), ['202', '202', '202']);
  assert.deepEqual(sentTexts(f.calls), [
    '❓ builder@sample-repo (run 42)\nNeed a decision',
    '⛔ builder@sample-repo (run 42)\nAccess denied',
    '✅ builder@sample-repo (run 42)\nok',
  ]);
  assert.equal(readState(f.settings.statePath).refRun['202:20'], '42');
  assert.deepEqual(f.calls.outbound, []);
  f.close();
});

test('approval request renders Yes and No buttons and callback sends approval reply', async () => {
  const f = fixture();
  await f.bot.handleEvent({ kind: 'approval_requested', approval_id: 17, ref: 'approval:17', action: 'Bash(git push)', detail: 'Publish changes', expires_at: 'later', choices: ['Yes', 'No'] });
  const prompt = f.calls.api.find(c => c.method === 'sendMessage');
  assert.deepEqual(prompt.body.reply_markup.inline_keyboard[0].map(b => b.text), ['Yes', 'No']);
  await f.bot.handleUpdate({ callback_query: { id: 'a1', data: 'a:17:no', from: { id: 101, first_name: 'Alice' }, message: { chat: { id: 101, type: 'private' }, message_id: 20, text: prompt.body.text } } });
  assert.deepEqual(f.calls.core[0], { type: 'message', id: 1, from: { id: '101', name: 'Alice' }, text: 'No', reply_to: 'approval:17', target: null });
  assert.match(f.calls.api.find(c => c.method === 'editMessageText').body.text, /Outcome: No/);
  f.close();
});

test('unknown crewboss sender identity error is shown in Telegram', async () => {
  const f = fixture({ team: 'Platform', onMessage: () => { throw new Error('Unknown sender. Add identity telegram-bot:101'); } });
  await f.bot.handleUpdate(msg('hello'));
  assert.match(sentTexts(f.calls)[0], /Add identity telegram-bot:101/);
  f.close();
});

// --- Reply routing & default-team plain text ---

test('reply to a bot message routes via message with reply_to ref', async () => {
  const f = fixture();
  await f.bot.handleUpdate(msg('Looks good', {
    reply_to_message: { from: { is_bot: true }, message_id: 77 },
  }));

  assert.deepEqual(f.calls.core, [{
    type: 'message',
    id: 1,
    text: 'Looks good',
    from: { id: '101', name: 'Alice' },
    reply_to: '101:77',
    target: null,
  }]);
  assert.deepEqual(sentTexts(f.calls), ['→ conversation']);
  f.close();
});

test('reply to a non-last chunk or secondary chat copy resolves to the canonical delivered ref', async () => {
  const f = fixture({ chats: ['101', '-100555'] });
  await f.bot.handleSend({
    message_id: 15,
    owner: { kind: 'team', id: 't1', name: 'Platform' },
    team: { id: 't1', name: 'Platform' },
    task: null,
    kind: 'message',
    text: '&'.repeat(900),
  });
  // Chunks: 101 -> [20, 21], -100555 -> [22, 23]; canonical ref is '-100555:23'.
  await f.bot.handleUpdate(msg('Replying to first chunk', {
    reply_to_message: { from: { is_bot: true }, message_id: 20 },
  }));

  assert.equal(f.calls.core[0].type, 'message');
  assert.equal(f.calls.core[0].reply_to, '-100555:23');
  assert.equal(f.calls.core[0].target, null);
  f.close();
});

test('reply to a relayed run event routes via message with numeric target run', async () => {
  const f = fixture({ team: 'Nova' });
  await updateState(f.settings.statePath, state => { state.chatRuns['42'] = '101'; });
  await f.bot.handleEvent(runEvent(1, 'question', 'Which branch?'));
  await f.bot.handleUpdate(msg('Use main', {
    reply_to_message: { from: { is_bot: true }, message_id: 20 },
  }));

  assert.deepEqual(f.calls.core, [{
    type: 'message',
    id: 1,
    text: 'Use main',
    from: { id: '101', name: 'Alice' },
    reply_to: null,
    target: { run: 42 },
  }]);
  assert.deepEqual(sentTexts(f.calls).slice(1), ['→ run 42']);
  f.close();
});

test('reply errors from core are reported back to the chat', async () => {
  const f = fixture({
    onMessage: () => { throw new Error('message ref not found: 101:999'); },
  });
  await f.bot.handleUpdate(msg('Late reply', {
    reply_to_message: { from: { is_bot: true }, message_id: 999 },
  }));
  assert.match(sentTexts(f.calls)[0], /Could not send reply: message ref not found: 101:999/);
  f.close();
});

test('Yes/No question button routes via message with reply_to and edits the prompt', async () => {
  const f = fixture();
  await f.bot.handleUpdate({
    callback_query: {
      id: 'cb-q1',
      data: 'q:7:yes',
      from: { id: 101, first_name: 'Alice' },
      message: { chat: { id: 101, type: 'private' }, message_id: 77, text: 'Proceed?' },
    },
  });

  assert.deepEqual(f.calls.core, [{
    type: 'message',
    id: 1,
    text: 'Yes',
    from: { id: '101', name: 'Alice' },
    reply_to: '101:77',
    target: null,
  }]);
  assert.deepEqual(f.calls.api.map(c => c.method), ['answerCallbackQuery', 'editMessageText', 'sendMessage']);
  assert.match(f.calls.api[1].body.text, /Answered: Yes/);
  assert.deepEqual(f.calls.api[1].body.reply_markup, { inline_keyboard: [] });
  f.close();
});

test('plain text routes to configured default team with typing action', async () => {
  const f = fixture({ team: 'Platform' });
  await f.bot.handleUpdate(msg('Check open tasks'));

  assert.deepEqual(f.calls.core, [{
    type: 'message',
    id: 1,
    text: 'Check open tasks',
    from: { id: '101', name: 'Alice' },
    reply_to: null,
    target: { team: 'Platform' },
  }]);
  assert.deepEqual(f.calls.api, [{ method: 'sendChatAction', body: { chat_id: 101, action: 'typing' } }]);
  f.close();
});

test('plain text without configured default team asks for setup without making a userless call', async () => {
  const f = fixture();
  await f.bot.handleUpdate(msg('hello'));
  assert.equal(f.calls.core.length, 0);
  assert.match(sentTexts(f.calls)[0], /CREWBOSS_TEAM/);
  f.close();
});

// --- Commands & proposal buttons via call ---

test('proposal approve and reject buttons call proposal_approve and proposal_reject with numeric id', async () => {
  const f = fixture();
  await f.bot.handleUpdate({
    callback_query: {
      id: 'cb-p1',
      data: 'p:19:approve',
      from: { id: 101, first_name: 'Alice' },
      message: { chat: { id: 101, type: 'private' }, message_id: 78, text: 'Proposal #19' },
    },
  });
  await f.bot.handleUpdate({
    callback_query: {
      id: 'cb-p2',
      data: 'p:20:reject',
      from: { id: 101, first_name: 'Alice' },
      message: { chat: { id: 101, type: 'private' }, message_id: 79, text: 'Proposal #20' },
    },
  });

  assert.deepEqual(f.calls.core, [
    { type: 'call', id: 1, operation: 'proposal_approve', input: { id: 19 }, from: { id: '101', name: 'Alice' } },
    { type: 'call', id: 2, operation: 'proposal_reject', input: { id: 20 }, from: { id: '101', name: 'Alice' } },
  ]);
  const edits = f.calls.api.filter(c => c.method === 'editMessageText');
  assert.match(edits[0].body.text, /Proposal #19 approved/);
  assert.match(edits[1].body.text, /Proposal #20 rejected/);
  f.close();
});

test('slash commands route through call with exact crewboss operation names and schemas', async () => {
  const f = fixture({
    onCall: (op, input) => {
      if (op === 'team_add') return { id: 'team-a', name: input.name };
      if (op === 'team_list') return [{ id: 'team-a', name: 'Platform', paused_at: null }];
      if (op === 'member_list') return [{ id: 'm1', name: 'Rae', team_name: 'Platform' }];
      if (op === 'team_pause' || op === 'team_resume') return { id: 'team-a' };
      if (op === 'projects_list') return [{ id: 'alpha', name: 'Alpha' }, { id: 'beta', name: 'Beta' }];
      if (op === 'task_list' && input.recurring) {
        return [{ id: 'check-a', title: 'Check queue', status: 'open', next_run: '2026-12-13T09:00:00Z' }];
      }
      if (op === 'task_list') return [{ id: 'task-a', title: 'Review', project: input.project || 'beta' }];
      if (op === 'task_add') return { id: 'task-new' };
      if (op === 'task_done') return { id: input.id, status: 'done' };
      if (op === 'task_run') return { started: true, task: input.id, pid: 1234 };
      if (op === 'runs_list') return [{ id: 88, name: 'builder', repo: 'app', status: 'ok', summary: 'All green' }];
      if (op === 'memory_search') return [{ id: 8, scope: 'global', text: 'Use small batches' }];
      return {};
    },
  });

  await f.bot.handleUpdate(msg('/team Platform Ship weekly'));
  await f.bot.handleUpdate(msg('/teams'));
  await f.bot.handleUpdate(msg('/members'));
  await f.bot.handleUpdate(msg('/pause Platform'));
  await f.bot.handleUpdate(msg('/resume Platform'));
  await f.bot.handleUpdate(msg('/projects'));
  await f.bot.handleUpdate(msg('/tasks 2'));
  await f.bot.handleUpdate(msg('/task 1 Add release notes'));
  await f.bot.handleUpdate(msg('/done 1'));
  await f.bot.handleUpdate(msg('/done 12345678'));
  await f.bot.handleUpdate(msg('/recurring'));
  await f.bot.handleUpdate(msg('/run review'));
  await f.bot.handleUpdate(msg('/runs'));
  await f.bot.handleUpdate(msg('/memory batches'));

  assert.deepEqual(
    f.calls.core.map(c => [c.operation, c.input]),
    [
      ['team_add', { name: 'Platform', goal: 'Ship weekly' }],
      ['team_list', {}],
      ['member_list', {}],
      ['team_pause', { id: 'Platform' }],
      ['team_resume', { id: 'Platform' }],
      ['projects_list', {}],
      ['task_list', { status: 'open', project: 'beta' }],
      ['task_add', { project: 'alpha', title: 'Add release notes' }],
      ['task_done', { id: 'task-a' }],
      ['task_done', { id: '12345678' }],
      ['task_list', { recurring: true, status: 'all' }],
      ['task_run', { id: 'review' }],
      ['runs_list', { limit: 20 }],
      ['memory_search', { query: 'batches', limit: 10 }],
    ],
  );

  const texts = sentTexts(f.calls);
  assert.match(texts[0], /Created team Platform \(team-a\)/);
  assert.match(texts[1], /Platform \(team-a\)/);
  assert.match(texts[2], /Rae \(m1\) — Platform/);
  assert.match(texts[3], /Paused Platform/);
  assert.match(texts[4], /Resumed Platform/);
  assert.match(texts[5], /1\. Alpha \(alpha\)/);
  assert.match(texts[6], /1\. Review \(task-a\) \[beta\]/);
  assert.match(texts[7], /Created task task-new in alpha/);
  assert.match(texts[8], /Completed task task-a/);
  assert.match(texts[9], /Completed task 12345678/);
  assert.match(texts[10], /Check queue \(check-a\) — open; next: 2026-12-13/);
  assert.match(texts[11], /Started task review/);
  assert.match(texts[12], /#88 builder@app — ok: All green/);
  assert.match(texts[13], /#8 \[global\] Use small batches/);
  f.close();
});

test('/agent calls agent_start, records chatRuns immediately, and relays subsequent events', async () => {
  const f = fixture({
    onCall: (op, input) => {
      assert.equal(op, 'agent_start');
      assert.deepEqual(input, { persona: 'builder', task: 'Build the dashboard' });
      return { run_id: 42, persona: 'builder', pid: 9001, status: 'running' };
    },
  });

  await f.bot.handleUpdate(msg('/agent builder Build the dashboard'));
  assert.equal(readState(f.settings.statePath).chatRuns['42'], '101');
  assert.match(sentTexts(f.calls)[0], /Launched builder \(run 42\)/);

  await f.bot.handleEvent(runEvent(10, 'question', 'Ship v1?'));
  await f.bot.handleEvent(runEvent(11, 'finished', 'ok'));
  assert.match(sentTexts(f.calls)[1], /^❓ builder@sample-repo \(run 42\)\nShip v1\?$/);
  assert.match(sentTexts(f.calls)[2], /^✅ builder@sample-repo \(run 42\)\nok$/);
  f.close();
});

test('/help and /start show help and long command responses split below 4096 chars', async () => {
  const f = fixture({
    team: 'Nova',
    onCall: () => [{ id: 1, scope: 'global', text: 'x'.repeat(5000) }],
  });
  await f.bot.handleUpdate(msg('/help'));
  await f.bot.handleUpdate(msg('/start'));
  await f.bot.handleUpdate(msg('/memory x'));

  const texts = sentTexts(f.calls);
  assert.match(texts[0], /^Just talk to Nova/);
  assert.equal(HELP, helpText());
  assert.equal(texts.slice(2).length, 2);
  assert.ok(texts.slice(2).every(t => t.length <= 4096));
  f.close();
});

// --- Authorization & Group chats ---

test('authorization rejects unauthorized chat or user in private and group chats', async () => {
  const f = fixture({ chats: ['101', '-100555'] });
  // Private: wrong chat/user, or allowed chat + wrong user.
  await f.bot.handleUpdate(msg('hi', { chat: { id: 202, type: 'private' }, from: { id: 202 } }));
  await f.bot.handleUpdate(msg('hi', { chat: { id: 101, type: 'private' }, from: { id: 202 } }));
  // Group: allowed group + unauthorized user; unauthorized group + allowed user.
  await f.bot.handleUpdate(groupMsg('@crewboss_bot hi', { from: { id: 202 } }));
  await f.bot.handleUpdate(groupMsg('@crewboss_bot hi', { chat: { id: -100999, type: 'supergroup' }, from: { id: 101 } }));
  // Callback from unauthorized user in allowed group.
  await f.bot.handleUpdate({
    callback_query: {
      id: 'cb-unauth',
      data: 'p:1:approve',
      from: { id: 202 },
      message: { chat: { id: -100555, type: 'supergroup' }, message_id: 10 },
    },
  });

  assert.equal(f.calls.core.length, 0);
  assert.equal(f.calls.api.length, 0);
  assert.equal(f.calls.logs.length, 5);
  f.close();
});

test('group chat handles @bot mention (stripping mention) and caches getMe across messages', async () => {
  const f = fixture({ chats: ['-100555', '101'], team: 'Platform' });
  await f.bot.handleUpdate(groupMsg('@crewboss_bot check open tasks'));
  await f.bot.handleUpdate(groupMsg('hey @CREWBOSS_BOT status please'));

  const getMeCalls = f.calls.api.filter(c => c.method === 'getMe');
  assert.equal(getMeCalls.length, 1);
  assert.deepEqual(f.calls.core.map(c => ({ text: c.text, from: c.from, target: c.target })), [
    { text: 'check open tasks', from: { id: '101', name: 'Alice' }, target: { team: 'Platform' } },
    { text: 'hey status please', from: { id: '101', name: 'Alice' }, target: { team: 'Platform' } },
  ]);
  const typingCalls = f.calls.api.filter(c => c.method === 'sendChatAction');
  assert.deepEqual(typingCalls.map(c => c.body.chat_id), [-100555, -100555]);
  f.close();
});

test('group chat handles replies to the bot and ignores replies to humans or other bots', async () => {
  const f = fixture({ chats: ['-100555', '101'], team: 'Platform' });
  // Reply to our bot (matching getMe id 900).
  await f.bot.handleUpdate(groupMsg('Ship it', {
    reply_to_message: { from: { id: 900, is_bot: true }, message_id: 44 },
  }));
  // Reply to our bot that also mentions @crewboss_bot -> mention stripped.
  await f.bot.handleUpdate(groupMsg('@crewboss_bot confirmed', {
    reply_to_message: { from: { id: 900, is_bot: true }, message_id: 45 },
  }));
  // Reply to a human without mention -> ignored silently.
  await f.bot.handleUpdate(groupMsg('I agree', {
    reply_to_message: { from: { id: 101, is_bot: false }, message_id: 46 },
  }));
  // Reply to ANOTHER bot without mention -> ignored silently.
  await f.bot.handleUpdate(groupMsg('ok', {
    reply_to_message: { from: { id: 999, is_bot: true }, message_id: 47 },
  }));

  assert.deepEqual(f.calls.core.map(c => ({ text: c.text, reply_to: c.reply_to })), [
    { text: 'Ship it', reply_to: '-100555:44' },
    { text: 'confirmed', reply_to: '-100555:45' },
  ]);
  assert.equal(f.calls.logs.length, 0);
  f.close();
});

test('group chat handles plain /cmd and /cmd@bot while ignoring /cmd@otherbot and plain chatter', async () => {
  const f = fixture({
    chats: ['-100555', '101'],
    onCall: op => op === 'team_list' ? [{ id: 't1', name: 'Platform' }] : [],
  });

  await f.bot.handleUpdate(groupMsg('/teams'));
  await f.bot.handleUpdate(groupMsg('/teams@crewboss_bot'));
  await f.bot.handleUpdate(groupMsg('@crewboss_bot /teams'));
  // Ignored silently:
  await f.bot.handleUpdate(groupMsg('/teams@other_bot'));
  await f.bot.handleUpdate(groupMsg('just normal chatter in the group'));
  await f.bot.handleUpdate(groupMsg('hey @someone_else look at this'));
  await f.bot.handleUpdate(groupMsg('@crewboss_bot'));

  assert.equal(f.calls.core.length, 3);
  assert.deepEqual(f.calls.core.map(c => c.operation), ['team_list', 'team_list', 'team_list']);
  assert.equal(sentTexts(f.calls).length, 3);
  assert.equal(f.calls.logs.length, 0);
  f.close();
});

test('group chat authorizes callbacks for allowed chat and user', async () => {
  const f = fixture({ chats: ['-100555', '101'] });
  await f.bot.handleUpdate({
    callback_query: {
      id: 'cb-g1',
      data: 'p:5:approve',
      from: { id: 101, first_name: 'Alice' },
      message: { chat: { id: -100555, type: 'supergroup' }, message_id: 30, text: 'Proposal #5' },
    },
  });

  assert.deepEqual(f.calls.core, [
    { type: 'call', id: 1, operation: 'proposal_approve', input: { id: 5 }, from: { id: '101', name: 'Alice' } },
  ]);
  f.close();
});

// --- Polling & lifecycle ---

test('pollOnce persists Telegram update offset', async () => {
  const f = fixture({
    telegram: method => method === 'getUpdates'
      ? [msg('/help', { }), { ...msg('/help'), update_id: 3 }]
      : undefined,
  });
  await f.bot.pollOnce();
  assert.equal(readState(f.settings.statePath).offset, 4);
  assert.deepEqual(f.calls.api[0].body, { offset: 0, timeout: 50, allowed_updates: ['message', 'callback_query'] });
  f.close();
});

test('run backs off on polling errors, reports 401 clearly, and stops cleanly when stdin closes', async () => {
  const delays = [];
  const logs = [];
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-backoff-test-'));
  const settings = {
    token: '000:FAKE_TOKEN',
    chats: ['101'],
    cwd,
    statePath: path.join(cwd, '.crewboss/telegram/state.json'),
  };
  const input = new PassThrough();
  const output = new PassThrough();
  let attempts = 0;
  let bot;
  const fetch = async (_url, options) => {
    attempts++;
    if (attempts === 4) {
      // Simulate parent serve closing stdin while long-poll is active.
      queueMicrotask(() => input.end());
      return new Promise((_resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      });
    }
    return {
      ok: false,
      status: attempts === 3 ? 401 : 500,
      json: async () => ({ ok: false, description: attempts === 3 ? 'Unauthorized' : 'Server error' }),
    };
  };
  bot = createBot({
    settings,
    input,
    output,
    fetch,
    log: line => logs.push(line),
    sleep: async ms => { delays.push(ms); },
  });
  await bot.run();
  assert.deepEqual(delays, [1000, 2000, 4000]);
  assert.equal(attempts, 4);
  assert.match(logs[2], /Check the token/);
});
