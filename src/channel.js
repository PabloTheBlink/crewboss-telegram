import { loadSettings } from './settings.js';
import { telegram } from './telegram.js';
import { readState, updateState } from './state.js';
import { runCrewboss } from './crewboss.js';

export const escapeHtml = text => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

export function formatHeader({ task, team }) {
  if (team?.name) return team.name;
  if (task?.title) return task.title;
  return 'crewboss';
}

export function formatChunks({ task = null, team = null, kind, text }, limit = 4096) {
  const title = escapeHtml(formatHeader({ task, team }));
  const marker = kind === 'question' ? ' ❓' : kind === 'error' ? ' ⚠️' : '';
  const heading = `<b>${title}</b>${marker}\n`;
  const headingLength = heading.length;
  if (headingLength >= limit) throw new Error('Message title is too long for Telegram.');
  const chunks = [];
  let part = '';
  let length = headingLength;
  for (const character of String(text)) {
    const escaped = escapeHtml(character);
    const size = escaped.length;
    if (headingLength + size > limit) throw new Error('Message title leaves no room for message text.');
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

export function formatTeamSummary(view) {
  const lines = [`Goal: ${view.goal || 'none'}`];
  const metric = view.watches?.find(watch => watch.metric);
  if (metric) lines.push(`Metric: ${metric.last_output ?? 'none'} (previous: ${metric.previous_output ?? 'none'})`);
  lines.push('Members:');
  for (const member of view.members || []) {
    const run = member.last_run;
    const activityAt = run?.ended_at || run?.started_at;
    const today = activityAt && new Date(activityAt).toDateString() === new Date().toDateString();
    lines.push(`• ${member.name}${member.lead ? ' (lead)' : ''}: ${today ? (run.summary || run.status) : 'no work today'}`);
  }
  const questions = (view.tasks || []).filter(task => task.waiting_question);
  if (questions.length) {
    lines.push('Pending questions:');
    for (const task of questions) lines.push(`• ${task.title}: ${task.waiting_question.text}`);
  }
  const proposals = (view.proposals || []).filter(proposal => proposal.status === 'pending');
  if (proposals.length) {
    lines.push('Pending role proposals:');
    for (const proposal of proposals) lines.push(`• #${proposal.id} ${proposal.member_name || proposal.member_id}: ${proposal.text}`);
  }
  return { text: lines.join('\n'), proposals };
}

export async function sendChannel(request, { settings = loadSettings(), fetch = globalThis.fetch, read = readState, update = updateState, spawn } = {}) {
  const { team = null, task = null, kind, text, message_id: messageId } = request?.args || {};
  if (request?.op !== 'send' ||
      (team !== null && (!team.id || !team.name)) || (task !== null && (!task.id || !task.title)) ||
      !['message', 'question', 'error'].includes(kind) || typeof text !== 'string' || !Number.isInteger(messageId))
    throw new Error('Invalid channel send request.');
  let teamSummary = null;
  if (team) {
    const view = JSON.parse(await runCrewboss(settings, ['team', 'show', team.id, '--json'], spawn ? (bin, args, options) => spawn(bin, args, options) : undefined));
    teamSummary = formatTeamSummary(view);
  }
  const heading = formatChunks({ team, task, kind, text: teamSummary ? `${teamSummary.text}\n\n${text}` : text });
  const chunks = heading;
  const key = String(messageId);
  const delivered = read(settings.statePath).outgoing[key] || {};
  let ref = delivered[settings.chats[0]]?.[0] ? `${settings.chats[0]}:${delivered[settings.chats[0]][0]}` : undefined;
  for (const chat of settings.chats) {
    for (let index = 0; index < chunks.length; index++) {
      if (delivered[chat]?.[index]) continue;
      const body = { chat_id: chat, text: chunks[index], parse_mode: 'HTML' };
      if (index === 0 && (teamSummary?.proposals.length || kind === 'question')) body.reply_markup = {
        inline_keyboard: [
          ...(teamSummary?.proposals.map(proposal => [
            { text: `Approve #${proposal.id}`, callback_data: `p:${proposal.id}:approve` },
            { text: `Reject #${proposal.id}`, callback_data: `p:${proposal.id}:reject` },
          ]) || []),
          ...(kind === 'question' ? [[
            { text: 'Yes', callback_data: `q:${request.args.message_id}:yes` },
            { text: 'No', callback_data: `q:${request.args.message_id}:no` },
          ]] : []),
        ],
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
        state.refConversation[ref] = team ? { type: 'team', id: team.id, title: team.name }
          : task ? { type: 'task', id: task.id, title: task.title } : { type: 'team', id: null, title: 'team' };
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
