import { loadSettings } from './settings.js';
import { telegram } from './telegram.js';
import { readState, updateState } from './state.js';

export const escapeHtml = text => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

export const isDotHome = ({ duty, dot }) => Boolean(dot?.name && duty?.title === dot.name);

export function formatHeader({ duty, dot }) {
  if (dot?.name) return isDotHome({ duty, dot }) ? dot.name : `${dot.name} · ${duty.title}`;
  return duty.title;
}

export function formatChunks({ duty, dot = null, kind, text }, limit = 4096) {
  const title = escapeHtml(formatHeader({ duty, dot }));
  const marker = kind === 'question' ? ' ❓' : kind === 'error' ? ' ⚠️' : '';
  const heading = `<b>${title}</b>${marker}\n`;
  const headingLength = heading.length;
  if (headingLength >= limit) throw new Error('Duty title is too long for Telegram.');
  const chunks = [];
  let part = '';
  let length = headingLength;
  for (const character of String(text)) {
    const escaped = escapeHtml(character);
    const size = escaped.length;
    if (headingLength + size > limit) throw new Error('Duty title leaves no room for message text.');
    if (length + size > limit) {
      chunks.push(heading + part);
      part = '';
      length = headingLength;
    }
    part += escaped;
    length += size;
  }
  chunks.push(heading + part);
  return chunks;
}

export async function sendChannel(request, { settings = loadSettings(), fetch = globalThis.fetch, read = readState, update = updateState } = {}) {
  const dot = request?.args?.dot;
  if (request?.op !== 'send' || !request.args?.duty?.id || !request.args?.duty?.title ||
      (dot !== undefined && dot !== null && (!dot.id || !dot.name)) ||
      !['message', 'question', 'error'].includes(request.args.kind) || typeof request.args.text !== 'string' ||
      !Number.isInteger(request.args.message_id))
    throw new Error('Invalid channel send request.');
  const chunks = formatChunks(request.args);
  const key = String(request.args.message_id);
  const delivered = read(settings.statePath).outgoing[key] || {};
  let ref = delivered[settings.chats[0]]?.[0] ? `${settings.chats[0]}:${delivered[settings.chats[0]][0]}` : undefined;
  for (const chat of settings.chats) {
    for (let index = 0; index < chunks.length; index++) {
      if (delivered[chat]?.[index]) continue;
      const body = { chat_id: chat, text: chunks[index], parse_mode: 'HTML' };
      if (request.args.kind === 'question' && index === 0) body.reply_markup = {
        inline_keyboard: [[
          { text: 'Yes', callback_data: `q:${request.args.message_id}:yes` },
          { text: 'No', callback_data: `q:${request.args.message_id}:no` },
        ]],
      };
      const result = await telegram('sendMessage', body, { token: settings.token, fetch });
      if (!Number.isInteger(result.message_id)) throw new Error('Telegram sendMessage returned no message ID.');
      ref ||= `${chat}:${result.message_id}`;
      const copy = `${chat}:${result.message_id}`;
      await update(settings.statePath, state => {
        state.outgoing[key] ||= {};
        state.outgoing[key][chat] ||= [];
        state.outgoing[key][chat][index] = result.message_id;
        state.refs[copy] = ref;
        state.refDuty[ref] = {
          id: request.args.duty.id,
          title: request.args.duty.title,
          ...(dot ? { dot: { id: dot.id, name: dot.name }, home: isDotHome(request.args) } : {}),
        };
      });
    }
  }
  return { ref };
}

export async function main({ input = process.stdin, output = process.stdout, errorOutput = process.stderr, exitCode = code => { process.exitCode = code; }, ...deps } = {}) {
  try {
    let source = '';
    for await (const chunk of input) source += chunk;
    const result = await sendChannel(JSON.parse(source), deps);
    output.write(JSON.stringify({ result }) + '\n');
  } catch (error) {
    output.write(JSON.stringify({ error: error.message }) + '\n');
    errorOutput.write(`Telegram channel: ${error.message}\n`);
    exitCode(1);
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) await main();
