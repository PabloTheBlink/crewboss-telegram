import * as fs from 'node:fs';
import path from 'node:path';

export function parseEnv(source) {
  const values = {};
  for (const line of source.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z_0-9]*)\s*=\s*(.*?)\s*$/);
    if (!match) continue;
    let value = match[2];
    if ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, '').trim();
    values[match[1]] = value;
  }
  return values;
}

export function loadSettings({ env = process.env, cwd = process.cwd(), fileSystem = fs } = {}) {
  let local = {};
  try { local = parseEnv(fileSystem.readFileSync(path.join(cwd, '.env'), 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const get = key => env[key] !== undefined ? env[key] : local[key];
  const token = get('TELEGRAM_BOT_TOKEN')?.trim();
  const chats = get('TELEGRAM_CHAT_ID')?.split(',').map(value => value.trim()).filter(Boolean);
  if (!token) throw new Error('TELEGRAM_BOT_TOKEN is required (environment or workspace .env).');
  if (!chats?.length || chats.some(id => !/^-?\d+$/.test(id)))
    throw new Error('TELEGRAM_CHAT_ID must contain one or more numeric chat IDs.');
  return {
    token,
    chats: [...new Set(chats)],
    bin: get('CREWBOSS_BIN') || 'crewboss',
    config: get('CREWBOSS_CONFIG') || undefined,
    team: get('CREWBOSS_TEAM')?.trim() || undefined,
    cwd,
    statePath: path.join(cwd, '.crewboss', 'telegram', 'state.json'),
  };
}
