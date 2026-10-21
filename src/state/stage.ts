/**
 * CC02: the stage index (§4.1 阶段识别, §4.3) and evidence validity (A18).
 *
 * §4.1 sorts content into four kinds. This module supplies the classification
 * the compressor needs to treat them differently — and, more importantly, the
 * guards that stop a compaction from quietly upgrading a status.
 *
 * The rules that matter:
 *
 *   * **A06**: five Todos with only the first in progress must not become "all
 *     done" because the compression was convenient. `finished` is therefore
 *     derived from exactly one status string, never from position, recency, or
 *     an agent's prose.
 *   * **§4.2**: blocked, paused, cancelled and skipped are NOT accepted. They
 *     may be summarised, but their status, reason and open items must survive.
 *     So they get their own class and are never collapsible to a bare summary.
 *   * **A07**: a stage keeps its stable id. The index carries the Todo `seq`
 *     parsed out of the host's own label rather than a fresh ordinal, so a
 *     summary can be tied back to the same task afterwards.
 *   * **A18**: a passed acceptance whose artifact hash has since changed stays
 *     in history but stops being valid for the current revision. The design is
 *     explicit that a hash comparison cannot judge semantic impact, so an
 *     expired reference is reported as needing re-verification, never as a
 *     silent pass and never as an automatic failure.
 *
 * Dependencies are deliberately reported as `unavailable` rather than empty:
 * the in-session Todo mirror carries only `#seq title [status]`, and pretending
 * it also carries the dependency graph would invent a fact.
 */

import type { Field } from './snapshot.js';
import type { ContextSnapshot, MirroredTodo } from './snapshot.js';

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

/**
 * The invariant A06 protects, as an executable check.
 *
 * Reports ids that newly read as accepted WITHOUT being in `expectedAdvance`.
 * The two halves matter separately: "newly done" is an observation, while
 * "not expected" is the judgement. A07's legitimate advance passes the id it
 * intends to accept, so it gets an empty result; a compaction that quietly
 * flips five Todos gets all five back.
 *
 * @param expectedAdvance - ids this operation is authorised to accept.
 */
export function falselyCompleted(
  before: StageIndex,
  after: StageIndex,
  expectedAdvance: readonly (number | null)[] = [],
): readonly (number | null)[] {
  const wasDone = new Set(before.items.filter((item) => item.status === DONE).map((item) => item.id));
  return after.items
    .filter((item) => item.status === DONE && !wasDone.has(item.id) && !expectedAdvance.includes(item.id))
    .map((item) => item.id);
}

/** §4.2: a halted stage may be summarised only if its status and reason survive. */
export function haltedPreserved(before: StageIndex, after: StageIndex): boolean {
  for (const item of before.halted) {
    const now = after.items.find((candidate) => candidate.id === item.id);
    if (now === undefined) return false;
    if (now.status !== item.status) return false;
    if (now.label !== item.label) return false;
  }
  return true;
}

/** One accepted piece of evidence, as recorded on a task. */
export interface EvidenceRef {
  readonly taskId: number | null;
  readonly kind: string;
  /** Absolute path when the evidence is a file, per the Forge evidence contract. */
  readonly path?: string;
  /** Hash recorded at acceptance time. */
  readonly contentHash?: string;
}

export type EvidenceValidity =
  /** Re-read and unchanged: still valid for the current revision. */
  | 'current'
  /** Re-read and different: history stands, current validity does not. */
  | 'expired'
  /** Never hashed at acceptance, so nothing can be compared. */
  | 'unhashed'
  /** Could not be read now (moved, deleted, out of scope). */
  | 'unreadable';

export interface EvidenceAssessment {
  readonly ref: EvidenceRef;
  readonly validity: EvidenceValidity;
  readonly detail: string;
}

/**
 * Assess whether accepted evidence still describes the current artifacts.
 *
 * A18 asks for exactly this and nothing stronger: "历史可追溯，当前有效性过期，
 * 不据旧摘要自动通过". So an expired reference is never reported as a failure —
 * the acceptance did happen — and never as still-passing. The design also
 * refuses to claim a hash comparison can judge semantic impact (§5), which is
 * why the detail says "re-verify" rather than "broken".
 *
 * @param refs - accepted evidence references.
 * @param readHash - reads the current artefact hash, or null when unreadable.
 */
export function assessEvidence(
  refs: readonly EvidenceRef[],
  readHash: (path: string) => string | null,
): readonly EvidenceAssessment[] {
  return refs.map((ref) => {
    if (ref.path === undefined) {
      return { ref, validity: 'unhashed', detail: 'reference carries no path to re-read' };
    }
    if (ref.contentHash === undefined) {
      return { ref, validity: 'unhashed', detail: 'accepted without a content hash; nothing to compare' };
    }
    const now = readHash(ref.path);
    if (now === null) {
      return { ref, validity: 'unreadable', detail: 'artefact cannot be read now' };
    }
    if (now === ref.contentHash) {
      return { ref, validity: 'current', detail: 'artefact unchanged since acceptance' };
    }
    return {
      ref,
      validity: 'expired',
      detail: 'artefact changed since acceptance; the acceptance stands as history but must be re-verified',
    };
  });
}

/** §5: dependency graph lives in the engine, not in the in-session mirror. */
export function dependencies(snapshot: ContextSnapshot): Field<readonly number[]> {
  if (snapshot.forge.state === 'unavailable') return snapshot.forge;
  return { state: 'unavailable', reason: 'the in-session Todo mirror does not carry dependencies; read them from the live task snapshot' };
}
