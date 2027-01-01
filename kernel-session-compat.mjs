import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

const kernelModuleUrl = (name) =>
  pathToFileURL(join(process.env.DSH_KERNEL_ROOT, 'node_modules/@deepseek-ai', name, 'lib/index.js')).href;

/** Minimal SessionData facade for isolated test sessions (no persistence). */
function legacySessionData(header, events) {
  const list = [...events];
  const data = {
    header,
    inheritedEventCount: 0,
    get seq() { return list.length; },
    get isEmpty() { return list.length === 0; },
    eventAt(seq) { return list[seq]; },
    snapshotEvents(from = 0, to = list.length) { return list.slice(from, to); },
    readEvents(from = 0, to = list.length) { return Promise.resolve(list.slice(from, to)); },
    getState() { return undefined; },
    getStates() { return { asOfSeq: list.length - 1, states: {}, meta: {} }; },
    fork() { return Promise.reject(new Error('legacy test data has no fork')); },
    append(next) { list.push(...next); },
    flush() { return Promise.resolve(); },
    close() { return Promise.resolve(); },
    readonlyView() { return data; },
  };
  return data;
}

/**
 * Load a DSH kernel module; for `dsh-session` expose a `Session` class that
 * accepts the pre-0.3 test constructor `(id, events?, header?)`.
 */
export async function loadKernelModule(name) {
  const actual = await import(kernelModuleUrl(name));
  if (name !== 'dsh-session') return actual;
  const { Session: RealSession } = await import(kernelModuleUrl('dsh-session-store'));
  const { buildSessionHeader } = actual;
  class Session {
    constructor(id, events, header) {
      const list = events ?? [];
      const data = legacySessionData(header ?? buildSessionHeader(id), list);
      return RealSession.fromData(data, { mode: list.length > 0 ? 'restore' : 'create' });
    }
  }
  return { ...actual, Session };
}
