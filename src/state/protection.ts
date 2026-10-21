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

import { pairingForRange } from '../compaction/tool-pairing-local.js';
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session';
import type { ContextSnapshot } from './snapshot.js';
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
  'forge-progress',
  'forge-task-context',
  'forge-context-notice',
  'forge-context-auto',
  'forge-context-request',
  'tool-jobs',
  'subagent-settled',
  'agent-message',
  'plugin',
]);

/**
 * Injected prose that really is instruction. Stays protected, but labelled
 * `instruction` instead of `unknown-source` so the report says why.
 */
const INSTRUCTION_SOURCE_KINDS = new Set(['agent-instructions', 'skill-catalog']);

export function classify(event: SessionEvent): ProtectionReason | null {
  const data = event.data;

  if (event.type === 'system/message') return 'instruction';
  if (event.type === 'developer/message') return 'instruction';

  if (event.type !== 'user/message' || !isRecord(data)) return null;
  const source = isRecord(data['source']) ? data['source'] : null;
  const kind = source === null ? undefined : source['kind'];

  if (kind === 'memo-recall') return 'memo-snapshot';
  // A retired snapshot is the one thing Memo has explicitly withdrawn, so it is
  // compactable. This is the only place that reads `retired` as permission.
  if (kind === 'memo-recall-retired') return null;
  if (kind === 'forge-context-retired') return null;
  if (kind === 'user') return null;            // handled separately (latest only)
  if (kind === 'compact-checkpoint') return null;
  if (typeof kind === 'string' && (ORDINARY_SOURCE_KINDS.has(kind) || DERIVED_SOURCE_KINDS.has(kind))) return null;
  if (typeof kind === 'string' && INSTRUCTION_SOURCE_KINDS.has(kind)) return 'instruction';
  return 'unknown-source';
}

/**
 * Compute the hard protection set for the current surface.
 *
 * @param session - read-only; the surface supplies membership and tool pairing.
 * @param snapshot - supplies the user-admission boundary from the same moment.
 * @throws never — an unevaluable pairing guard makes the tail larger, not broken.
 */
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
    if (reason !== null) add(seq, reason);
  }

  // The tail window: the last N surface nodes, extended outward until the cut
  // before it is tool-pairing balanced. Without the extension a compaction could
  // keep half a tool exchange and drop the other half.
  //
  // The guard THROWS when a result has no preceding open call. That is not a
  // reason to skip protection — it means the surface is not pairable at all, so
  // the conservative reading is to protect from that point outward.
  const requested = options.tailMessageNodes ?? 8;
  const rounds = options.tailRounds ?? 2;
  // WP3: the round start is a FLOOR for the walk, not another candidate start.
  // A round boundary lands on a model reply or a prompt, never mid-exchange, so
  // it is a clean cut by construction; letting the walk stop there turns the
  // old "crawl to index 0 and protect everything" failure into "protect the
  // last K rounds and keep the rest compactable".
  const roundStart = tailRoundStart(session, nodes, rounds);
  let windowStart = Math.max(0, nodes.length - requested);
  let foundBalanced = false;
  for (let i = windowStart; i >= roundStart; i -= 1) {
    const maybeStart = nodes[i];
    if (maybeStart === undefined) break;
    let balanced: boolean;
    let unpairable = false;
    // 2026-10-20: read the cut from the local fold, not the kernel guard. The
    // kernel's balance cache answers from stale positions after a same-length
    // surface reorder — silently, without throwing — so `catch` never fires and
    // `balanced` can be a wrong `true`, which shrinks the protected tail and
    // lets a candidate swallow an open exchange. Same owner as admission.ts.
    const cut = pairingForRange(session, nodes, [maybeStart]);
    if (cut.fault !== undefined) {
      // A cut that cannot be resolved means no earlier cut can be trusted
      // either; protect from here outward (§4.2) instead of crawling to 0.
      balanced = false;
      unpairable = true;
    } else {
      balanced = cut.before;
    }
    windowStart = i;
    if (balanced) { foundBalanced = true; break; }
    if (unpairable) break;
  }
  const tailWindow = nodes.slice(windowStart);
  for (const seq of tailWindow) add(seq, 'recent-tail');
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
