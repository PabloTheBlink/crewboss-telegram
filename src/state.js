import * as fs from 'node:fs';
import path from 'node:path';

const MAX_ENTRIES = 500;
const TRACKED_MAPS = ['refs', 'refConversation', 'outgoing', 'refRun', 'chatRuns', 'pendingAgents'];

function pruneTrackedMaps(state) {
  for (const name of TRACKED_MAPS) {
    const entries = Object.entries(state[name] || {});
    if (entries.length > MAX_ENTRIES) state[name] = Object.fromEntries(entries.slice(-MAX_ENTRIES));
  }
}

export function readState(statePath, fileSystem = fs) {
  try {
    const value = JSON.parse(fileSystem.readFileSync(statePath, 'utf8'));
    return { offset: value.offset || 0, refs: value.refs || {}, refConversation: value.refConversation || {}, refRun: value.refRun || {}, outgoing: value.outgoing || {}, chatRuns: value.chatRuns || {}, pendingAgents: value.pendingAgents || {}, lastProjects: value.lastProjects || {}, lastTasks: value.lastTasks || {} };
  } catch (error) {
    if (error.code === 'ENOENT') return { offset: 0, refs: {}, refConversation: {}, refRun: {}, outgoing: {}, chatRuns: {}, pendingAgents: {}, lastProjects: {}, lastTasks: {} };
    throw error;
  }
}

export function migrateLegacyState(statePath, fileSystem = fs) {
  let value;
  try { value = JSON.parse(fileSystem.readFileSync(statePath, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  if (!Object.hasOwn(value, 'refDuty')) return false;

  const backupPath = `${statePath}.pre-0.4.bak`;
  try { fileSystem.copyFileSync(statePath, backupPath, fs.constants.COPYFILE_EXCL); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }

  const refConversation = { ...(value.refConversation || {}) };
  for (const [ref, duty] of Object.entries(value.refDuty || {})) {
    if (!duty || typeof duty !== 'object') continue;
    if (duty.home) {
      const dot = duty.dot;
      const teamId = dot && typeof dot === 'object' ? dot.id : dot;
      refConversation[ref] = { type: 'team', id: String(teamId), title: dot?.name ?? duty.title };
    } else {
      refConversation[ref] = { type: 'task', id: String(duty.id), title: duty.title };
    }
  }
  value.refConversation = refConversation;
  delete value.refDuty;

  const temp = `${statePath}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    fileSystem.writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
    fileSystem.renameSync(temp, statePath);
  } finally {
    try { fileSystem.unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return true;
}

// Channel runs in separate processes, so serialize changes to the shared state.
export async function updateState(statePath, change, { fileSystem = fs, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), now = Date.now } = {}) {
  fileSystem.mkdirSync(path.dirname(statePath), { recursive: true });
  const lockPath = `${statePath}.lock`;
  let lock;
  for (let attempt = 0; attempt < 100; attempt++) {
    try { lock = fileSystem.openSync(lockPath, 'wx', 0o600); break; }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try {
        if (now() - fileSystem.statSync(lockPath).mtimeMs > 30000) fileSystem.unlinkSync(lockPath);
      } catch (statError) { if (statError.code !== 'ENOENT') throw statError; }
      await sleep(20);
    }
  }
  if (lock === undefined) throw new Error('Telegram state is locked.');
  try {
    const state = readState(statePath, fileSystem);
    change(state);
    pruneTrackedMaps(state);
    const temp = `${statePath}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
    try {
      fileSystem.writeFileSync(temp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
      fileSystem.renameSync(temp, statePath);
    } finally {
      try { fileSystem.unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    return state;
  } finally {
    fileSystem.closeSync(lock);
    fileSystem.unlinkSync(lockPath);
  }
}
