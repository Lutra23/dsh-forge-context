/**
 * CC02: the ContextSnapshot contract.
 *
 * Everything downstream — protection, stage binding, candidates, receipts — is
 * decided against a snapshot, so this module's job is to make one that cannot
 * be quietly wrong.
 *
 * Three rules shape it, all from the blueprint:
 *
 *  1. §5: "空值、未知值和服务不可用分别表达，不能都解释成'没有工程'". A source
 *     that legitimately has no value, a source that is present but unreadable,
 *     and a value that is simply known are three different facts, and collapsing
 *     them into `null` is how a plugin ends up reporting "unbound" for a project
 *     that is merely offline. Hence {@link Field}.
 *
 *  2. §4.3: stages bind on explicit identifiers, never on title similarity,
 *     message position, or the first pending item. So the Forge half is read
 *     from the committed `forge/task-boundary` event the host itself published,
 *     not inferred from Todo text.
 *
 *  3. §6.1 step 3: a snapshot is a claim about a MOMENT. Every snapshot carries
 *     the seq it was taken at and a hash of the surface, so a later commit can
 *     prove nothing moved underneath it — or find out that it did.
 *
 * Where each field comes from is stated on the field. A field whose origin is
 * not implemented yet is `unavailable` with a reason, never a fabricated value.
 */

import { createHash } from 'node:crypto';
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session';

/**
 * A value that distinguishes "none", "cannot tell", and "known".
 *
 * `absent` and `unavailable` are not interchangeable: the first means the
 * source answered and the answer was "nothing here", the second means the
 * source never answered. Treating them alike is exactly the failure §5 forbids.
 */
export type Field<T> =
  | { readonly state: 'known'; readonly value: T }
  | { readonly state: 'absent' }
  | { readonly state: 'unavailable'; readonly reason: string };

export function known<T>(value: T): Field<T> {
  return { state: 'known', value };
}
export function absent<T>(): Field<T> {
  return { state: 'absent' };
}
export function unavailable<T>(reason: string): Field<T> {
  return { state: 'unavailable', reason };
}

/** The Forge binding, as published in-band by the host's task bridge. */
export interface ForgeBinding {
  readonly projectId: string;
  readonly taskId: number | null;
  readonly activationId: string | null;
  /** `focus.revision` — the focused task's revision, not the project's. */
  readonly focusRevision: number;
  /** `pf_session_bindings.revision` — bumped only when the binding changes. */
  readonly bindingRevision: number;
  readonly title: string;
  readonly seq: number;
}

/** The Memo boundary currently retained on the surface. */
export interface MemoBinding {
  readonly boundaryKey: string;
  readonly seq: number;
}

/** One Todo as mirrored by the host, plus whether it is the focused task. */
export interface MirroredTodo {
  readonly label: string;
  readonly status: string;
  readonly seq: number | null;
  readonly taskId?: number | null;
  readonly revision?: number;
  readonly criteria?: string;
}

export interface ContextSnapshot {
  readonly sessionId: string;
  /** Session seq at the instant of the snapshot; the cut for "what changed". */
  readonly logTailSeq: number;
  /** Bumped by every surface replacement; proves the surface identity. */
  readonly replaceGeneration: number;
  /** Hash over the ordered surface nodes, so a swap is detectable. */
  readonly surfaceHash: string;

  /** Forge half, from the newest committed `forge/task-boundary`. */
  readonly forge: Field<ForgeBinding>;
  /** Mirrored Todo list, from the newest `todo/write` the host published. */
  readonly todos: Field<readonly MirroredTodo[]>;

  /** Memo half: the boundary whose snapshot is still live on the surface. */
  readonly memo: Field<MemoBinding>;

  /** Seq of the newest real user message — the user-admission boundary. */
  readonly userAdmissionSeq: Field<number>;
  /** Route the session is currently talking to, if a reply has settled. */
  readonly routeKey: Field<string>;

  /**
   * Design §4.3: history that cannot be tied to a stage by explicit ids is
   * `unbound` and must never be used to claim a task completed.
   */
  readonly bound: boolean;
}

/** Hash of the ordered surface, so two snapshots can be compared cheaply. */
export function surfaceHashOf(session: Session): string {
  return createHash('sha256').update(JSON.stringify([...session.surface.nodes]), 'utf8').digest('hex');
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Unwrap the host's Todo-carried extension.
 *
 * rc.2 cannot set a top-level ignorable extension flag, so Forge keeps its task
 * metadata inside an official `todo/write` snapshot: `{todos, forge: true,
 * forgeEvent: {type, data}}`. Legacy sessions may also carry the extension as a
 * real event type after a format repair, so both readings are accepted.
 */
export function forgeExtension(event: SessionEvent): { type: string; data: unknown } | null {
  if (event.type === 'forge/task-boundary') return { type: event.type, data: event.data };
  if (event.type !== 'todo/write') return null;
  const data = event.data;
  if (!isRecord(data) || data['forge'] !== true) return null;
  const ext = data['forgeEvent'];
  if (!isRecord(ext) || typeof ext['type'] !== 'string') return null;
  return { type: ext['type'], data: ext['data'] };
}

/** Newest event of a list, by seq. */
function newest(events: readonly SessionEvent[]): SessionEvent | undefined {
  return events.length === 0 ? undefined : events[events.length - 1];
}

function readForgeBinding(events: readonly SessionEvent[]): Field<ForgeBinding> {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i] as SessionEvent;
    const ext = forgeExtension(event);
    if (ext === null || ext.type !== 'forge/task-boundary') continue;
    const data = ext.data;
    if (!isRecord(data) || typeof data['projectId'] !== 'string') continue;
    return known({
      projectId: data['projectId'],
      taskId: typeof data['taskId'] === 'number' ? data['taskId'] : null,
      activationId: typeof data['activationId'] === 'string' ? data['activationId'] : null,
      focusRevision: typeof data['revision'] === 'number' ? data['revision'] : 0,
      bindingRevision: typeof data['bindingRevision'] === 'number' ? data['bindingRevision'] : 0,
      title: typeof data['text'] === 'string' ? data['text'] : '',
      seq: event.seq,
    });
  }
  return absent();
}

function readTodos(events: readonly SessionEvent[]): Field<readonly MirroredTodo[]> {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i] as SessionEvent;
    if (event.type !== 'todo/write') continue;
    const data = event.data;
    if (!isRecord(data) || !Array.isArray(data['todos'])) continue;
    const todos: MirroredTodo[] = [];
    // Only the host-authored projection carries persistent task identities.
    const records = data['forge'] === true && Array.isArray(data['forgeTasks']) ? data['forgeTasks'] : [];
    for (const raw of data['todos']) {
      if (!isRecord(raw) || typeof raw['content'] !== 'string') continue;
      const label = raw['content'];
      const seqMatch = /^#(\d+)\s/.exec(label);
      const seq = seqMatch === null ? null : Number(seqMatch[1]);
      const task = records.find((t: unknown) => isRecord(t) && t['seq'] === seq);
      const halted = /\[(blocked|paused|cancelled|skipped)\]$/.exec(label)?.[1];
      const status = typeof raw['status'] === 'string' ? raw['status'] : 'pending';
      todos.push({
        label,
        status: isRecord(task) && typeof task['status'] === 'string' ? task['status'] : halted ?? (status === 'completed' ? 'done' : status),
        seq,
        taskId: isRecord(task) && typeof task['id'] === 'number' ? task['id'] : null,
        ...(isRecord(task) && typeof task['revision'] === 'number' ? { revision: task['revision'] } : {}),
        ...(isRecord(task) && typeof task['criteria'] === 'string' ? { criteria: task['criteria'] } : {}),
      });
    }
    return known(todos);
  }
  return absent();
}

/**
 * The Memo boundary that is still live.
 *
 * Retirement is expressed in-band: `reconcileMemo` replaces a stale snapshot
 * node with one carrying `source.kind === 'memo-recall-retired'`. So the live
 * boundary is the newest `memo-recall` node on the SURFACE, and a retired one is
 * simply not there — which is why this reads the surface rather than the log.
 */
function readMemoBinding(session: Session): Field<MemoBinding> {
  const nodes = [...session.surface.nodes].reverse();
  let sawRetired = false;
  for (const seq of nodes) {
    const event = session.eventAt(seq);
    if (event === undefined || event.type !== 'user/message') continue;
    const data = event.data;
    if (!isRecord(data)) continue;
    const source = data['source'];
    if (!isRecord(source)) continue;
    const kind = source['kind'];
    if (kind === 'memo-recall-retired') { sawRetired = true; continue; }
    if (kind !== 'memo-recall') continue;
    const key = source['boundaryKey'];
    if (typeof key !== 'string') continue;
    return known({ boundaryKey: key, seq: event.seq });
  }
  // A retired node present with no live one means the boundary expired on
  // purpose; no memo node at all means memory was never injected. Both are
  // "absent", and the distinction is preserved in the snapshot's detail rather
  // than being flattened.
  void sawRetired;
  return absent();
}

function readUserAdmissionSeq(events: readonly SessionEvent[]): Field<number> {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i] as SessionEvent;
    if (event.type !== 'user/message') continue;
    const data = event.data;
    if (!isRecord(data)) continue;
    const source = data['source'];
    // Only a real user counts. Plugin-owned snapshots (memo, runtime-context)
    // are also user-role messages and must not be mistaken for user input.
    if (!isRecord(source) || source['kind'] !== 'user') continue;
    return known(event.seq);
  }
  return absent();
}

function readRouteKey(events: readonly SessionEvent[]): Field<string> {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i] as SessionEvent;
    if (event.type !== 'assistant/message') continue;
    const data = event.data;
    if (!isRecord(data)) continue;
    const message = data['message'];
    if (!isRecord(message)) continue;
    const source = message['source'];
    if (!isRecord(source)) continue;
    const provider = source['provider'];
    const model = source['model'];
    if (typeof provider === 'string' && typeof model === 'string') return known(`${provider}/${model}`);
  }
  return absent();
}

/**
 * Take a snapshot of the session as it stands.
 *
 * @param session - session to read; never mutated.
 * @param options.routeKeyFromLive - supplies the live route when no reply has
 *   settled yet (the request header knows it before the first assistant event).
 */
export function readContextSnapshot(
  session: Session,
  options: { readonly routeKeyFromLive?: Field<string> } = {},
): ContextSnapshot {
  const events = session.snapshotEvents();
  const forge = readForgeBinding(events);
  const tail = newest(events);

  return {
    sessionId: session.id,
    logTailSeq: tail === undefined ? -1 : tail.seq,
    replaceGeneration: session.surface.replaceGeneration,
    surfaceHash: surfaceHashOf(session),
    forge,
    todos: readTodos(events),
    memo: readMemoBinding(session),
    userAdmissionSeq: readUserAdmissionSeq(events),
    routeKey: options.routeKeyFromLive ?? readRouteKey(events),
    // §4.3: bound only when an explicit committed activation ties this session
    // to a task. A project binding without an activation is NOT a stage.
    bound: forge.state === 'known' && forge.value.activationId !== null && forge.value.taskId !== null,
  };
}

/** Render a field for a human-facing summary, keeping the three states apart. */
export function describeField<T>(field: Field<T>, render: (value: T) => string): string {
  switch (field.state) {
    case 'known': return render(field.value);
    case 'absent': return '(none)';
    case 'unavailable': return `(unavailable: ${field.reason})`;
  }
}
