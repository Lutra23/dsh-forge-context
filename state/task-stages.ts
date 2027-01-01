import type { Field } from './snapshot.js';
import type { ContextSnapshot, MirroredTodo } from './runtime-snapshot.js';

/** Which of §4.1's buckets a task falls into. */
export type StageClass =
  /** §4.1 当前工作内容: doing. Protected by default, never collapsed first. */
  | 'current'
  /** §4.1 已结束阶段: accepted. May become a summary block. */
  | 'finished'
  /** Not started. Neither protected as work nor collapsible as history. */
  | 'upcoming'
  /** blocked / paused / cancelled / skipped. Summarisable, status preserved. */
  | 'halted';

export interface StageItem {
  /** Stable id from the host's own label (`#7 …`), null when unparseable. */
  readonly id: number | null;
  readonly label: string;
  readonly status: string;
  readonly stage: StageClass;
  readonly focused: boolean;
  /** True only for `done`; the single source of "this may be summarised". */
  readonly collapsible: boolean;
}

export interface StageIndex {
  readonly items: readonly StageItem[];
  readonly current: StageItem | null;
  /** Statuses that must keep their reason when summarised (§4.2). */
  readonly halted: readonly StageItem[];
  /** §4.3: no explicit activation, so no stage may be claimed. */
  readonly unbound: boolean;
  /** True when the Todo mirror itself was unavailable. */
  readonly unavailableReason: string | null;
}

const DONE = 'done';
const HALTED = new Set(['blocked', 'paused', 'cancelled', 'skipped']);

function classifyStatus(status: string): StageClass {
  if (status === DONE) return 'finished';
  if (HALTED.has(status)) return 'halted';
  if (status === 'doing' || status === 'in_progress') return 'current';
  return 'upcoming';
}

/**
 * Build the stage index from a snapshot.
 *
 * @param snapshot - supplies the mirrored Todos and the focus identity.
 */
export function buildStageIndex(snapshot: ContextSnapshot): StageIndex {
  if (snapshot.todos.state !== 'known') {
    return {
      items: [],
      current: null,
      halted: [],
      // §4.3: absent Todos do not make a session unbound; missing binding does.
      unbound: !snapshot.bound,
      unavailableReason: snapshot.todos.state === 'unavailable'
        ? snapshot.todos.reason
        : 'no Todo snapshot has been published in this session',
    };
  }

  const focusTaskId = snapshot.forge.state === 'known' ? snapshot.forge.value.taskId : null;
  const items: StageItem[] = snapshot.todos.value.map((todo: MirroredTodo) => ({
    id: todo.taskId ?? null,
    label: todo.label,
    status: todo.status,
    stage: classifyStatus(todo.status),
    focused: focusTaskId !== null && todo.taskId === focusTaskId,
    collapsible: todo.status === DONE,
  }));

  return {
    items,
    current: items.find((item) => item.focused) ?? items.find((item) => item.stage === 'current') ?? null,
    halted: items.filter((item) => item.stage === 'halted'),
    unbound: !snapshot.bound,
    unavailableReason: null,
  };
}
