/**
 * CC02: the hard protection set (blueprint §4.2).
 *
 * A protection set answers one question — "which surface nodes may this
 * compaction NOT shadow?" — and it must answer it defensively, because getting
 * it wrong deletes something the agent still needs.
 *
 * Two properties matter more than the individual rules:
 *
 *  * **Every entry carries its reason.** A bare seq list cannot be reviewed, and
 *    a user asking "why is this still here?" deserves an answer better than
 *    "the plugin said so".
 *  * **Unknown means protected.** §4.2 says unknown sources are protected first
 *    and classified later. So the default for a node this module cannot place
 *    is protection, not exposure — the failure mode of over-protecting is a
 *    missed compaction, while the failure mode of under-protecting is data loss.
 *
 * The tail rule is not a fresh implementation: §4.2's "向外扩展到完整工具调用
 * 边界" is exactly what `toolPairingBalancedBefore` decides, so the same guard
 * CC01's admission uses is reused here rather than approximated.
 */

import { pairingForRange } from '../kernel/tool-pairing-local.js';
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session';
import type { ContextSnapshot } from './runtime-snapshot.js';
import { tailRoundStart } from './rounds.js';

export type ProtectionReason =
  /** §4.2: the most recent real user input, attachments included. */
  | 'latest-user-input'
  /** §4.2: system / developer / project / skill instructions currently in force. */
  | 'instruction'
  /** §4.2: a plugin-injected snapshot whose semantics we do not own. */
  | 'unknown-source'
  /** §4.2: the live Memo boundary snapshot; retirement is Memo's call. */
  | 'memo-snapshot'
  /** §4.2: the first version protects the last 8 visible message nodes. */
  | 'recent-tail'
  /** §4.2: tool calls and results that are not yet a complete pair. */
  | 'open-tool-exchange'
  /** No cut in the surface is tool-pairing balanced, so nothing before the tail is safely compactable. */
  | 'unpairable-surface'
  /** CC01 §10.5, measured: index 0 holds the system prompt and cannot be replaced. */
  | 'system-head'
  /** §4.2: pinned by the user (CC04 supplies pins; the reason exists here). */
  | 'user-pinned';

export interface ProtectionEntry {
  readonly seq: number;
  readonly reasons: readonly ProtectionReason[];
}

export interface ProtectionSet {
  readonly entries: readonly ProtectionEntry[];
  readonly seqs: ReadonlySet<number>;
  /** The window actually applied, after expansion to tool boundaries. */
  readonly tailWindow: readonly number[];
}

export interface ProtectionOptions {
  /** §4.2 fixes 8 for the first version. */
  readonly tailMessageNodes?: number;
  /**
   * WP3: how many trailing API rounds anchor the window, used as the furthest
   * point the backward walk may reach. Defaults to 2.
   */
  readonly tailRounds?: number;
  /** Seqs the user pinned; supplied by CC04 once pinning exists. */
  readonly pinnedSeqs?: readonly number[];
  /**
   * BC-03: seqs that MAY lose the `recent-tail` reason — and only that reason.
   *
   * The caller must fill this from a belly that already passed the BC-04
   * four-check validation (on surface, ordered, pairing-balanced, no protected
   * node). Passing a hand-picked list here would be a silent downgrade of the
   * tail guard, which is why this is an explicit, exact-seq opt-in rather than
   * a boolean.
   */
  readonly recentTailException?: readonly number[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Source kinds this plugin understands well enough to leave unprotected.
 *
 * Measured 2026-10-20 over 246 session logs (13,416 user-role messages): the
 * derived kinds below were the bulk of what used to fall through to
 * `unknown-source` and be locked out of compaction permanently, even though
 * every one of them is re-injected on later turns.
 */
const ORDINARY_SOURCE_KINDS = new Set(['model', 'tool']);

const DERIVED_SOURCE_KINDS = new Set([
  'runtime-context',
  'time-context',
  'model-selection',
  'memo-recall-pulse',
  // memo-recall 0.4.14 通道 C 的过程纪律提醒：角色是 user、内容是本轮临时
  // 提醒，每拍重新生成，与 pulse 同属「重注入型派生上下文」——必须可折叠，
  // 否则 160 字符/条 × 每 5 沉默步 × 每边界 3 条会被永久钉在表面。
  'memo-recall-progress',
  'forge-progress',
  'forge-task-context',
  'forge-context-notice',
  'forge-context-auto',
  'forge-context-request',
  'tool-jobs',
  'subagent-settled',
  'agent-message',
  // forge-crew 控制面注入的专员回传（[CREW:CONTRACT]/[CREW:DONE]/[CREW:ASK] 等），
  // 与 subagent-settled/agent-message 同属阶段内过程通知，阶段闭合后必须可折叠。
  'forge-crew',
  // @jochenyang/dsh-rewind-plugin 注入的空内容撤回标记，属派生控制节点而非用户约束。
  'dsh-rewind',
  // 自主长程目标续跑（<goal_round>）与结案通知（<goal_complete>），属内核派生调度提醒。
  'goal',
  'tool-goal',
  'plugin',
]);

/**
 * Injected prose that really is instruction. Stays protected, but labelled
 * `instruction` instead of `unknown-source` so the report says why.
 */
const INSTRUCTION_SOURCE_KINDS = new Set(['agent-instructions', 'skill-catalog', 'forge-parent-binding']);

export const RETIRED_PLACEHOLDER_KINDS: ReadonlySet<string> = new Set([
  'memo-recall-retired',
  'forge-context-retired',
  'forge-task-context-retired',
]);

export function classify(event: SessionEvent): ProtectionReason | null {
  const data = event.data;

  if (event.type === 'system/message') return 'instruction';
  if (event.type === 'developer/message') {
    const message = isRecord(data) && isRecord(data['message']) ? data['message'] : null;
    const devSource = message !== null && isRecord(message['source']) ? message['source'] : null;
    if (devSource?.['kind'] === 'tool-registry') return null;
    return 'instruction';
  }

  if (event.type !== 'user/message' || !isRecord(data)) return null;
  const source = isRecord(data['source']) ? data['source'] : null;
  const kind = source === null ? undefined : source['kind'];

  if (kind === 'memo-recall') return 'memo-snapshot';
  // Retired plugin placeholders (`memo-recall-retired`, `forge-context-retired`,
  // `forge-task-context-retired`) are 1-for-1 withdrawals of derived snapshots
  // and stay compactable; sharing RETIRED_PLACEHOLDER_KINDS keeps protection
  // and held-span retirement rebasing on one single source of truth.
  if (typeof kind === 'string' && RETIRED_PLACEHOLDER_KINDS.has(kind)) return null;
  if (kind === 'user') return null;            // handled separately (latest only)
  if (kind === 'compact-checkpoint') return null;
  if (typeof kind === 'string' && (ORDINARY_SOURCE_KINDS.has(kind) || DERIVED_SOURCE_KINDS.has(kind))) return null;
  if (typeof kind === 'string' && INSTRUCTION_SOURCE_KINDS.has(kind)) return 'instruction';
  return 'unknown-source';
}

/**
 * Is this `memo-recall` snapshot already superseded — either because its STAGE
 * closed, or because its USER boundary moved past the injected snapshot?
 *
 * `LiveFold.onStep` (`agent/pre-step`) runs ~6ms BEFORE Memo's
 * `reconcileMemo` retirement listener, so the live snapshot of the stage that
 * just closed is still on the surface and still classified `memo-snapshot` —
 * which trips `protected-node-inside` and drops the fold mark of the very stage
 * that just closed. `classify` must stay a pure one-argument classifier, so the
 * staleness question is asked here, where the log is available.
 *
 * Stage-scoped snapshots (`forge:` / `todo:`) keep their original closure
 * rules. A `user:<ownId>` snapshot is injected BEFORE the real user message it
 * belongs to, so that immediately following `user/message` is its own anchor,
 * not a newer turn: only a later real user message with a DIFFERENT identity,
 * or a newer `memo-recall` / `memo-recall-retired`, retires it. A snapshot with
 * no `boundaryKey` has no identity against which staleness can be proven and
 * therefore stays protected.
 *
 * @param session - read-only; the append-only log answers "did the boundary move".
 * @param event - the candidate snapshot event.
 * @param closedTodoKey - the mark's Todo key (`todo:…,forge:…@<batchSeq>`),
 *   when the caller already knows which stage closed.
 * @returns true only when the snapshot provably belongs to a moved boundary.
 */
export function isSupersededMemo(
  session: Session,
  event: SessionEvent,
  closedTodoKey?: string,
): boolean {
  if (event.type !== 'user/message' || !isRecord(event.data)) return false;
  const data = event.data;
  const source = isRecord(data['source']) ? data['source'] : null;
  if (source === null || source['kind'] !== 'memo-recall') return false;

  const boundaryKey = source['boundaryKey'];
  if (typeof boundaryKey !== 'string' || boundaryKey.length === 0) return false;

  // User-scoped snapshots are inserted before their own user message. The
  // identity comparison is what keeps that anchor from retiring the snapshot it
  // belongs to; only a later DIFFERENT user turn or a newer memo event can.
  if (boundaryKey.startsWith('user:')) {
    const ownId = boundaryKey.slice('user:'.length);
    if (ownId.length === 0) return false;
    for (const later of session.snapshotEvents()) {
      if (later.seq <= event.seq) continue;
      if (later.type !== 'user/message' || !isRecord(later.data)) continue;
      const laterSource = isRecord(later.data['source']) ? later.data['source'] : null;
      const laterKind = laterSource === null ? undefined : laterSource['kind'];
      // A newer snapshot supersedes this one even before its own user message
      // arrives; Memo's own retirement is a direct withdrawal.
      if (laterKind === 'memo-recall' || laterKind === 'memo-recall-retired') return true;
      if (laterKind !== 'user') continue;
      const rawId = later.data['id'];
      const laterId = rawId ? String(rawId) : `seq:${later.seq}`;
      if (laterId !== ownId) return true;
    }
    return false;
  }

  // A snapshot with no identity, or with a boundary family this module does not
  // own, stays protected.
  if (!boundaryKey.startsWith('forge:') && !boundaryKey.startsWith('todo:')) return false;

  // 1) The caller's mark names the stage that just closed.
  if (typeof closedTodoKey === 'string' && closedTodoKey.length > 0) {
    const head = (closedTodoKey.split('@')[0] ?? '').trim();
    const tokens = head.split(',').map((item) => item.trim()).filter(Boolean);
    if (tokens.includes(boundaryKey)) return true;
    if (boundaryKey.startsWith('forge:')) {
      // `forge:<projectId>:<taskId>:<activationId>` versus the mark's
      // task-level `forge:<taskId>`: the task id is the common handle.
      const parts = boundaryKey.split(':');
      const taskPart = parts[2];
      if (parts.length >= 3 && taskPart !== undefined && taskPart.length > 0
        && tokens.includes(`forge:${taskPart}`)) return true;
    }
    if (boundaryKey.startsWith('todo:') && tokens.some((token) => token.startsWith('todo:'))) return true;
  }

  // 2) The log itself moved past that boundary after the snapshot was injected.
  for (const later of session.snapshotEvents()) {
    if (later.seq <= event.seq) continue;
    if (later.type === 'user/message' && isRecord(later.data)) {
      const laterSource = isRecord(later.data['source']) ? later.data['source'] : null;
      const laterKind = laterSource === null ? undefined : laterSource['kind'];
      // A newer real user turn, a newer snapshot, or Memo's own retirement.
      if (laterKind === 'user' || laterKind === 'memo-recall' || laterKind === 'memo-recall-retired') return true;
    }
    if (boundaryKey.startsWith('forge:')) {
      // Forge publishes its boundary either as a real event type or wrapped in
      // the official `todo/write` snapshot (`forge: true, forgeEvent: {…}`).
      const wrapper = isRecord(later.data) ? later.data : null;
      const forgeEvent = wrapper !== null && isRecord(wrapper['forgeEvent']) ? wrapper['forgeEvent'] : null;
      const isForgeBoundary = later.type === 'forge/task-boundary'
        || (later.type === 'todo/write' && wrapper !== null && wrapper['forge'] === true
            && forgeEvent !== null && forgeEvent['type'] === 'forge/task-boundary');
      if (!isForgeBoundary) continue;
      const forgeEventData = later.type === 'forge/task-boundary'
        ? wrapper
        : (forgeEvent !== null && isRecord(forgeEvent['data']) ? forgeEvent['data'] : null);
      // A cleared task (`forge-clear:<seq>`) or a new activation produced a
      // different key; the old snapshot can never be that boundary again.
      const nextKey = forgeEventData !== null && Boolean(forgeEventData['activationId']) && Boolean(forgeEventData['taskId'])
        ? `forge:${String(forgeEventData['projectId'] ?? '')}:${String(forgeEventData['taskId'])}:${String(forgeEventData['activationId'])}`
        : `forge-clear:${String(later.seq)}`;
      if (nextKey !== boundaryKey) return true;
      continue;
    }
    if (boundaryKey.startsWith('todo:')) {
      // The official Todo projection resets at `turn/start`, and any later
      // non-Forge Todo write advances the Todo boundary.
      if (later.type === 'turn/start') return true;
      if (later.type === 'todo/write' && (!isRecord(later.data) || later.data['forge'] !== true)) return true;
    }
  }
  return false;
}

/**
 * Compatibility alias for callers that only knew the stage-scoped predicate.
 * The underlying rule is now the superset above, so stage callers keep their
 * exact `forge:`/`todo:` behaviour.
 */
export const isSupersededStageMemo = isSupersededMemo;

/**
 * Compute the hard protection set for the current surface.
 *
 * @param session - read-only; the surface supplies membership and tool pairing.
 * @param snapshot - supplies the user-admission boundary from the same moment.
 * @throws never — an unevaluable pairing guard makes the tail larger, not broken.
 */
/**
 * The protected tail window: the last N surface nodes, extended outward until
 * the cut before it is tool-pairing balanced.
 *
 * Exported because the belly path must answer the SAME question the model path
 * asks. Re-deriving it there would let the two disagree — which is how the
 * `tailException` field ended up a constant (review #11).
 */
export function tailWindowOf(
  session: Session,
  nodes: readonly number[],
  options: ProtectionOptions = {},
): { readonly windowStart: number; readonly tailWindow: readonly number[]; readonly foundBalanced: boolean } {
  const requested = options.tailMessageNodes ?? 8;
  const rounds = options.tailRounds ?? 2;
  const roundStart = tailRoundStart(session, nodes, rounds);
  let windowStart = Math.max(0, nodes.length - requested);
  let foundBalanced = false;
  for (let i = windowStart; i >= roundStart; i -= 1) {
    const maybeStart = nodes[i];
    if (maybeStart === undefined) break;
    const cut = pairingForRange(session, nodes, [maybeStart]);
    const unpairable = cut.fault !== undefined;
    windowStart = i;
    if (!unpairable && cut.before) { foundBalanced = true; break; }
    if (unpairable) break;
  }
  return { windowStart, tailWindow: nodes.slice(windowStart), foundBalanced };
}

export function computeProtection(
  session: Session,
  snapshot: ContextSnapshot,
  options: ProtectionOptions = {},
): ProtectionSet {
  const reasons = new Map<number, ProtectionReason[]>();
  const add = (seq: number, reason: ProtectionReason): void => {
    const list = reasons.get(seq);
    if (list === undefined) reasons.set(seq, [reason]);
    else if (!list.includes(reason)) list.push(reason);
  };

  const nodes = [...session.surface.nodes];

  // The system head is unreplaceable by the kernel's own rule (CC01 §10.5), so
  // it is protected regardless of what else is decided here.
  const head = nodes[0];
  if (head !== undefined && session.eventAt(head)?.type === 'system/message') add(head, 'system-head');

  // The latest real user input, by the snapshot's own boundary rather than by
  // "last user/message on the surface" — plugin snapshots are user-role too.
  if (snapshot.userAdmissionSeq.state === 'known') add(snapshot.userAdmissionSeq.value, 'latest-user-input');

  // Instructions and foreign injections, classified per node.
  for (const seq of nodes) {
    const event = session.eventAt(seq);
    if (event === undefined) continue;
    const reason = classify(event);
    // `agent/pre-step` runs before Memo's retirement listener, so the snapshot
    // of a stage that just closed, or of a user turn whose boundary has moved,
    // still classifies as `memo-snapshot` here. A provably superseded snapshot
    // folds with its boundary; every other reading of `memo-snapshot`
    // (no boundaryKey, still-current `user:`/stage boundary) stays protected.
    if (reason === 'memo-snapshot' && isSupersededMemo(session, event)) continue;
    if (reason !== null) add(seq, reason);
  }

  // The tail window: the last N surface nodes, extended outward until the cut
  // before it is tool-pairing balanced. Without the extension a compaction could
  // keep half a tool exchange and drop the other half.
  //
  // The guard THROWS when a result has no preceding open call. That is not a
  // reason to skip protection — it means the surface is not pairable at all, so
  // the conservative reading is to protect from that point outward.
  const { windowStart, tailWindow, foundBalanced } = tailWindowOf(session, nodes, options);
  // BC-03: a belly that already passed the four staleness checks may sit in the
  // recent tail and still be foldable — it is exactly the closed, paired middle
  // of the turn. The exemption is per-seq and only removes `recent-tail`; every
  // other reason (instruction / memo / pinned / open exchange) still applies.
  const recentTailException = new Set(options.recentTailException ?? []);
  for (const seq of tailWindow) {
    if (recentTailException.has(seq)) continue;
    add(seq, 'recent-tail');
  }
  // No balanced cut was found. That is only a real diagnosable stall when the
  // walk ran out of surface (round floor at 0); stopping at a round boundary is
  // the WP3 success case, because that boundary is a clean cut by construction.
  const hitFloor = windowStart > 0;
  if (!foundBalanced && !hitFloor) for (const seq of tailWindow) add(seq, 'unpairable-surface');

  // An exchange still in flight at the tail cannot be split off. Same local
  // fold as above: the kernel guard's cache is the reason this file used to
  // read a stale cut here.
  const tailNode = nodes[nodes.length - 1];
  if (tailNode !== undefined) {
    const tailCut = pairingForRange(session, nodes, [tailNode]);
    const closed = tailCut.fault === undefined && tailCut.after;
    if (!closed) for (const seq of tailWindow) add(seq, 'open-tool-exchange');
  }

  for (const seq of options.pinnedSeqs ?? []) add(seq, 'user-pinned');

  const entries: ProtectionEntry[] = [...reasons.entries()]
    .map(([seq, list]) => ({ seq, reasons: [...list] }))
    .sort((a, b) => a.seq - b.seq);

  return { entries, seqs: new Set(entries.map((entry) => entry.seq)), tailWindow };
}

/** Whether a proposed span would shadow anything protected. */
export function spansProtected(protection: ProtectionSet, span: readonly number[]): readonly number[] {
  return span.filter((seq) => protection.seqs.has(seq));
}

/**
 * §4.2: an unlogged new user input revokes a not-yet-committed proposal.
 *
 * Compared on the bound boundary rather than on a seq, because a proposal made
 * before the input is stale in every field that depends on what the user asked
 * for — the design treats this the same way it treats a mid-course requirement
 * change (§4.3, A09).
 */
export function staleAgainstUserInput(before: ContextSnapshot, after: ContextSnapshot): boolean {
  return before.userAdmissionSeq.state !== after.userAdmissionSeq.state
    || (before.userAdmissionSeq.state === 'known' && after.userAdmissionSeq.state === 'known'
        && before.userAdmissionSeq.value !== after.userAdmissionSeq.value);
}

/** §6.1: a proposal also dies when the surface was replaced underneath it. */
export function staleAgainstSurface(before: ContextSnapshot, after: ContextSnapshot): boolean {
  return before.surfaceHash !== after.surfaceHash
    || before.replaceGeneration !== after.replaceGeneration;
}
