import * as fs from 'node:fs';
import path from 'node:path';

const MAX_ENTRIES = 500;
const TRACKED_MAPS = ['outgoing', 'refRun', 'chatRuns'];
const queues = new Map();

function pruneTrackedMaps(state) {
  for (const name of TRACKED_MAPS) {
    const entries = Object.entries(state[name] || {});
    if (entries.length > MAX_ENTRIES) state[name] = Object.fromEntries(entries.slice(-MAX_ENTRIES));
  }
}

export function readState(statePath, fileSystem = fs) {
  try {
    const value = JSON.parse(fileSystem.readFileSync(statePath, 'utf8'));
    return {
      offset: value.offset || 0,
      outgoing: value.outgoing || {},
      refRun: value.refRun || {},
      chatRuns: value.chatRuns || {},
      lastProjects: value.lastProjects || {},
      lastTasks: value.lastTasks || {},
    };
  } catch (error) {
    if (error.code === 'ENOENT') {
      return { offset: 0, outgoing: {}, refRun: {}, chatRuns: {}, lastProjects: {}, lastTasks: {} };
    }
    throw error;
  }
}

export function updateState(statePath, change, { fileSystem = fs } = {}) {
  const previous = queues.get(statePath) || Promise.resolve();
  const next = previous.catch(() => {}).then(() => {
    fileSystem.mkdirSync(path.dirname(statePath), { recursive: true });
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
  });
  queues.set(statePath, next);
  next.finally(() => { if (queues.get(statePath) === next) queues.delete(statePath); });
  return next;
}
