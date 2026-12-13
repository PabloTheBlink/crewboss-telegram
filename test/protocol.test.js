import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { PassThrough, Readable } from 'node:stream';
import { createProtocol } from '../src/protocol.js';

function createStreams() {
  const input = new PassThrough();
  const output = new PassThrough();
  const written = [];
  let buffer = '';
  output.on('data', chunk => {
    buffer += chunk.toString('utf8');
    let index;
    while ((index = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (line) written.push(JSON.parse(line));
    }
  });
  return { input, output, written };
}

test('manifest declares only the bot channel and no services', () => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../crewboss-mod.json', import.meta.url), 'utf8'));
  assert.equal(manifest.name, 'telegram');
  assert.equal(manifest.services, undefined);
  assert.deepEqual(manifest.channels.map(c => ({ name: c.name, command: c.command })), [
    { name: 'bot', command: ['node', './src/bot.js'] },
  ]);
});

test('protocol correlates out-of-order call and message results by numeric id', async () => {
  const { input, output, written } = createStreams();
  const protocol = createProtocol({ input, output, log: () => {} });
  protocol.start();

  const from = { id: '101', name: 'Alice' };
  const p1 = protocol.call('team_list', {}, from);
  const p2 = protocol.message({ text: 'Hello', from, reply_to: null, target: { team: 'Platform' } });

  assert.equal(written.length, 2);
  assert.deepEqual(written[0], { type: 'call', id: 1, operation: 'team_list', input: {}, from });
  assert.deepEqual(written[1], {
    type: 'message', id: 2, from, text: 'Hello', reply_to: null, target: { team: 'Platform' },
  });

  // Respond out of order.
  input.write(`${JSON.stringify({ type: 'result', id: 2, result: { message_id: 99 } })}\n`);
  input.write(`${JSON.stringify({ type: 'result', id: 1, result: [{ id: 't1', name: 'Platform' }] })}\n`);

  assert.deepEqual(await p2, { message_id: 99 });
  assert.deepEqual(await p1, [{ id: 't1', name: 'Platform' }]);
  protocol.close();
});

test('protocol rejects call or message when core returns an error result', async () => {
  const { input, output } = createStreams();
  const protocol = createProtocol({ input, output, log: () => {} });
  protocol.start();

  const pending = protocol.message({ text: 'Hi', from: { id: '101', name: 'Alice' }, reply_to: '101:999', target: null });
  input.write(`${JSON.stringify({ type: 'result', id: 1, error: 'message ref not found: 101:999' })}\n`);

  await assert.rejects(pending, /message ref not found: 101:999/);
  protocol.close();
});

test('protocol times out unanswered requests using injected timers and ignores late results', async () => {
  const { input, output } = createStreams();
  const scheduled = [];
  const cleared = [];
  const logs = [];
  const timers = {
    setTimeout(fn, ms) {
      const handle = { id: scheduled.length + 1, fn, ms, unref() {} };
      scheduled.push(handle);
      return handle;
    },
    clearTimeout(handle) { cleared.push(handle); },
  };
  const protocol = createProtocol({ input, output, timeoutMs: 5000, timers, log: msg => logs.push(msg) });
  protocol.start();

  const pending = protocol.call('team_list', {});
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0].ms, 5000);
  scheduled[0].fn();

  await assert.rejects(pending, /timed out/);
  // Late response after timeout is logged and ignored.
  input.write(`${JSON.stringify({ type: 'result', id: 1, result: [] })}\n`);
  assert.equal(cleared.length, 0);
  assert.match(logs[0], /unknown result id 1/);
  protocol.close();
});

test('protocol dispatches send requests and writes sent or error responses', async () => {
  const { input, output, written } = createStreams();
  const received = [];
  const protocol = createProtocol({
    input,
    output,
    log: () => {},
    onSend: async message => {
      received.push(message);
      if (message.message_id === 2) throw new Error('Telegram 500');
      return '101:55';
    },
  });
  protocol.start();

  input.write(`${JSON.stringify({ type: 'send', id: 10, message: { message_id: 1, kind: 'message', text: 'ok' } })}\n`);
  input.write(`${JSON.stringify({ type: 'send', id: 11, message: { message_id: 2, kind: 'message', text: 'fail' } })}\n`);
  await protocol.flush();

  assert.equal(received.length, 2);
  assert.deepEqual(written, [
    { type: 'sent', id: 10, ref: '101:55' },
    { type: 'error', id: 11, error: 'Telegram 500' },
  ]);
  protocol.close();
});

test('protocol dispatches event notifications without writing a response', async () => {
  const { input, output, written } = createStreams();
  const events = [];
  const protocol = createProtocol({
    input,
    output,
    log: () => {},
    onEvent: async event => { events.push(event); },
  });
  protocol.start();

  input.write(`${JSON.stringify({ type: 'event', event: { id: 3, run_id: 42, kind: 'question', message: 'Proceed?' } })}\n`);
  await protocol.flush();

  assert.deepEqual(events, [{ id: 3, run_id: 42, kind: 'question', message: 'Proceed?' }]);
  assert.deepEqual(written, []);
  protocol.close();
});

test('protocol handles chunked multi-byte UTF-8 lines and malformed JSON without crashing', async () => {
  const { input, output, written } = createStreams();
  const logs = [];
  const protocol = createProtocol({
    input,
    output,
    log: msg => logs.push(msg),
    onSend: async message => `101:${message.text.length}`,
  });
  protocol.start();

  const line = Buffer.from(`not-json\n${JSON.stringify({ type: 'send', id: 7, message: { text: '🚀 ok' } })}\n`, 'utf8');
  // Split right in the middle of the 4-byte emoji UTF-8 sequence.
  const emojiStart = line.indexOf(Buffer.from('🚀', 'utf8'));
  input.write(line.subarray(0, emojiStart + 2));
  input.write(line.subarray(emojiStart + 2));
  await protocol.flush();

  assert.match(logs[0], /malformed JSON/);
  assert.deepEqual(written, [{ type: 'sent', id: 7, ref: `101:${'🚀 ok'.length}` }]);
  protocol.close();
});

test('protocol rejects pending requests on close and waits for in-flight send before closing on EOF', async () => {
  const written = [];
  const output = { write(chunk) { written.push(JSON.parse(chunk)); } };
  let closed = false;
  const input = Readable.from([`${JSON.stringify({ type: 'send', id: 1, message: { message_id: 5 } })}\n`]);
  let resolveSend;
  const sendStarted = new Promise(resolve => {
    const protocol = createProtocol({
      input,
      output,
      log: () => {},
      onSend: () => {
        resolve();
        return new Promise(done => { resolveSend = done; });
      },
      onClose: () => { closed = true; },
    });
    protocol.start();
  });

  await sendStarted;
  // Let Readable EOF fire while send is still in flight.
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closed, false);
  resolveSend('101:88');
  await new Promise(resolve => setImmediate(resolve));

  assert.deepEqual(written, [{ type: 'sent', id: 1, ref: '101:88' }]);
  assert.equal(closed, true);

  // Explicit close rejects pending outgoing requests.
  const s = createStreams();
  const p2 = createProtocol({ input: s.input, output: s.output, log: () => {} });
  p2.start();
  const req = p2.call('team_list', {});
  p2.close();
  await assert.rejects(req, /protocol closed/i);
});
