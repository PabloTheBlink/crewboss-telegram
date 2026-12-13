import { StringDecoder } from 'node:string_decoder';

const DEFAULT_TIMEOUT_MS = 30_000;
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validId = id => typeof id === 'number' && Number.isFinite(id);

export function createProtocol({
  input = process.stdin,
  output = process.stdout,
  onSend = null,
  onEvent = null,
  onClose = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  timers = globalThis,
  log = console.error,
} = {}) {
  const pending = new Map();
  const inFlight = new Set();
  const decoder = new StringDecoder('utf8');
  let handlers = { onSend, onEvent, onClose };
  let nextId = 1;
  let buffer = '';
  let started = false;
  let inputEnded = false;
  let closed = false;

  const rejectPending = reason => {
    for (const wait of pending.values()) {
      timers.clearTimeout(wait.timer);
      wait.reject(new Error(reason));
    }
    pending.clear();
  };

  const write = value => {
    if (closed || !output || output.writable === false) {
      throw new Error('Channel protocol is closed.');
    }
    output.write(`${JSON.stringify(value)}\n`);
  };

  const safeWrite = value => {
    try { write(value); }
    catch (error) { log(`Telegram protocol write: ${error.message}`); }
  };

  const track = promise => {
    inFlight.add(promise);
    promise.finally(() => { inFlight.delete(promise); });
    return promise;
  };

  const request = payload => new Promise((resolve, reject) => {
    if (closed || inputEnded) {
      reject(new Error('Channel protocol is closed.'));
      return;
    }
    const id = nextId++;
    const timer = timers.setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Channel ${payload.type} timed out.`));
    }, timeoutMs);
    timer?.unref?.();
    pending.set(id, { resolve, reject, timer });
    try {
      write({ ...payload, id });
    } catch (error) {
      timers.clearTimeout(timer);
      pending.delete(id);
      reject(error);
    }
  });

  const handleLine = raw => {
    let value;
    try { value = JSON.parse(raw); }
    catch {
      log(`Telegram protocol: malformed JSON: ${raw.slice(0, 200)}`);
      return;
    }
    if (!isObject(value)) {
      log('Telegram protocol: message must be a JSON object.');
      return;
    }
    if (value.type === 'result') {
      const wait = pending.get(value.id);
      if (!wait) {
        log(`Telegram protocol: unknown result id ${value.id}.`);
        return;
      }
      pending.delete(value.id);
      timers.clearTimeout(wait.timer);
      if (Object.hasOwn(value, 'error') && value.error !== null && value.error !== undefined) {
        const message = typeof value.error === 'string' && value.error.trim()
          ? value.error
          : 'crewboss request failed';
        wait.reject(new Error(message));
      } else {
        wait.resolve(value.result);
      }
      return;
    }
    if (value.type === 'send') {
      if (!validId(value.id)) {
        log('Telegram protocol: send request missing numeric id.');
        return;
      }
      track((async () => {
        try {
          if (!handlers.onSend) throw new Error('send handler not configured');
          const ref = await handlers.onSend(value.message);
          if (!closed) safeWrite({ type: 'sent', id: value.id, ref: ref ?? null });
        } catch (error) {
          const message = error?.message || String(error) || 'send failed';
          if (!closed) safeWrite({ type: 'error', id: value.id, error: message });
        }
      })());
      return;
    }
    if (value.type === 'event') {
      if (!handlers.onEvent) return;
      track(Promise.resolve()
        .then(() => handlers.onEvent(value.event))
        .catch(error => { log(`Telegram event: ${error.message}`); }));
      return;
    }
    log(`Telegram protocol: unknown message type ${String(value.type)}.`);
  };

  const onData = chunk => {
    buffer += typeof chunk === 'string' ? chunk : decoder.write(chunk);
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const raw = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (raw) handleLine(raw);
    }
  };

  const onEnd = () => {
    if (inputEnded || closed) return;
    inputEnded = true;
    buffer += decoder.end();
    const raw = buffer.trim();
    buffer = '';
    if (raw) handleLine(raw);
    rejectPending('Channel protocol closed.');
    Promise.allSettled([...inFlight]).then(() => close());
  };

  const onInputClose = () => {
    if (inputEnded) return;
    close();
  };

  const onError = error => {
    log(`Telegram protocol stream: ${error.message}`);
    close();
  };

  function start() {
    if (started || closed) return;
    started = true;
    input.on('data', onData);
    input.on('end', onEnd);
    input.on('close', onInputClose);
    input.on('error', onError);
    output?.on?.('error', onError);
    input.resume?.();
  }

  function close() {
    if (closed) return;
    closed = true;
    if (started) {
      input.off?.('data', onData);
      input.off?.('end', onEnd);
      input.off?.('close', onInputClose);
      input.off?.('error', onError);
      output?.off?.('error', onError);
      input.pause?.();
    }
    rejectPending('Channel protocol closed.');
    handlers.onClose?.();
  }

  const call = (operation, inputArg = {}, from) => request({ type: 'call', operation, input: inputArg, from });
  const message = ({ text, from, reply_to = null, target = null }) =>
    request({ type: 'message', from, text, reply_to, target });
  const setHandlers = next => { handlers = { ...handlers, ...next }; };
  const flush = () => Promise.allSettled([...inFlight]);

  return { start, close, call, message, setHandlers, flush };
}
