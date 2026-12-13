export const escapeHtml = text =>
  String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

export function formatHeader({ task = null, team = null, owner = null } = {}) {
  if (team?.name) return team.name;
  if (task?.title) return task.title;
  if (owner?.name) return owner.name;
  return 'crewboss';
}

export function formatChunks({ task = null, team = null, owner = null, kind, text }, limit = 4096) {
  const title = escapeHtml(formatHeader({ task, team, owner }));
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

export function splitMessage(value, limit = 4096) {
  const chunks = [];
  let chunk = '';
  for (const character of String(value)) {
    if (chunk.length + character.length > limit) { chunks.push(chunk); chunk = ''; }
    chunk += character;
  }
  if (chunk || !chunks.length) chunks.push(chunk);
  return chunks;
}

export function formatAuthor(from) {
  const fullName = [from?.first_name, from?.last_name].filter(Boolean).join(' ').trim();
  const raw = fullName
    || (from?.username ? `@${from.username}` : '')
    || (from?.id !== undefined && from?.id !== null ? `telegram:${from.id}` : 'telegram');
  const cleaned = raw.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/gu, ' ').trim();
  return (cleaned || 'telegram').slice(0, 80);
}

export function isGroupChat(chat) {
  if (chat?.type === 'group' || chat?.type === 'supergroup') return true;
  if (chat?.type === 'private') return false;
  return Number(chat?.id) < 0;
}

export function stripBotMention(text, username) {
  const source = String(text);
  if (!username) return { mentioned: false, text: source.trim() };
  const escaped = username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`(?<![A-Za-z0-9_])@${escaped}(?![A-Za-z0-9_])`, 'gi');
  if (!pattern.test(source)) return { mentioned: false, text: source.trim() };
  const stripped = source
    .replace(pattern, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/^[ \t]+|[ \t]+$/gm, '')
    .trim();
  return { mentioned: true, text: stripped };
}

export function helpText(teamName) {
  return `Just talk to ${teamName || 'your team'} — send plain text (or @mention in a group) and it answers directly.\n\n` +
    'Teams and members:\n' +
    '/teams — list teams\n' +
    '/team <name> <goal> — create a team\n' +
    '/members — list members\n' +
    '/pause <team>\n' +
    '/resume <team>\n' +
    'Agents:\n' +
    '/agent <persona> <task> — launch an agent\n' +
    '/runs — recent runs\n' +
    'Tasks:\n' +
    '/projects — list projects\n' +
    '/tasks [number or project] — list open tasks\n' +
    '/recurring — list recurring tasks and their status\n' +
    '/task <number or project> <title> — add a task\n' +
    '/done <number or id> — complete a task\n' +
    '/run <task> — start a task\n' +
    'Memory:\n' +
    '/memory <query> — search notes\n' +
    '/help — show this help\n' +
    'Reply to a team, task, or agent message to answer it directly.';
}

export const HELP = helpText();
