/**
 * Local tool-pairing balance over the CURRENT surface order, folded fresh from
 * the event log — no cache, no generation assumption.
 *
 * Why this exists (2026-10-20 field failure: "compaction has never once
 * succeeded"): the official guards fold the whole surface through
 * `balanceCacheBySession`, whose `extendCache` treats `seqs.slice(processed)` as
 * a pure tail append. Compaction itself REPLACES the surface, and for a
 * same-length reorder `balanceCache` returns the cached state untouched, so
 * `indexBySeq` keeps pointing at the OLD positions. The guards then answer from
 * a stale mapping: sometimes throwing, sometimes silently returning the
 * opposite boolean. One damaged historical surface vetoed every candidate
 * forever, because every query re-walked into the same defect.
 *
 * The fold itself was never the problem — the CACHE was. So we keep the kernel's
 * semantics (a cut is balanced when no unanswered tool call crosses it) and drop
 * the cache: events are read through `session.eventAt` in current surface order,
 * so a reorder is handled correctly by construction.
 *
 * One deliberate divergence, from the field report's second request: a defect
 * in the PREFIX is recorded (`prefixFault`) and clamped, instead of aborting the
 * query. A pre-existing orphan far above the candidate must not make the rest of
 * the session permanently un-compactable. A defect INSIDE the candidate range is
 * still a hard fault, because that is the span we are about to shadow.
 */

import type { Session, SessionEvent } from '@deepseek-ai/dsh-session';

/** Kernel-identical delta: how one surface event moves the open-call count. */
export function eventDelta(event: SessionEvent): number {
  switch (event.type) {
    case 'assistant/message': {
      const content = (event as { data?: { message?: { content?: readonly { type?: string }[] } } })
        .data?.message?.content;
      if (!Array.isArray(content)) return 0;
      return content.filter((block) => block?.type === 'tool-call').length;
    }
    case 'tool/result':
      return -1;
    default:
      return 0;
  }
}

/** Tool-call ids carried by one assistant message, in content order. */
function callsOf(event: SessionEvent): readonly string[] {
  const content = (event as { data?: { message?: { content?: readonly { type?: string; id?: string }[] } } })
    .data?.message?.content;
  if (!Array.isArray(content)) return [];
  const ids: string[] = [];
  for (const block of content) {
    if (block?.type !== 'tool-call') continue;
    ids.push(typeof block.id === 'string' ? block.id : '');
  }
  return ids;
}

/**
 * The call a tool result answers.
 *
 * Real tool results carry the identity twice — `message.toolCallId` and
 * `message.source.callId` — and both must agree. Accepting only the first
 * silently loses every result that names its call solely through `source`,
 * while trusting one and ignoring the other lets a half-rewritten event pair
 * with the wrong call. `id` is '' when the log predates ids.
 */
function resultIdentityOf(event: SessionEvent): { id: string; conflict: number | null } {
  const message = (event as { data?: { message?: Record<string, unknown> } }).data?.message;
  const direct = message?.['toolCallId'];
  const source = message?.['source'];
  const nested = typeof source === 'object' && source !== null
    ? (source as Record<string, unknown>)['callId']
    : undefined;
  const ids = [direct, nested].filter((value): value is string => typeof value === 'string' && value.length > 0);
  if (ids.length === 0) return { id: '', conflict: null };
  const first = ids[0] as string;
  if (ids.some((id) => id !== first)) return { id: first, conflict: (event as { seq?: number }).seq ?? -1 };
  return { id: first, conflict: null };
}

/** Why a fold could not produce a clean verdict. */
export type PairingFault =
  /** The seq has no event, or the event's own seq disagrees with the surface. */
  | { readonly kind: 'missing-event'; readonly seq: number; readonly detail: string }
  /** A result arrived with no open call before it. */
  | { readonly kind: 'orphan-result'; readonly seq: number }
  /** Two live calls claim one id: one result would silently answer both. */
  | { readonly kind: 'duplicate-call-id'; readonly seq: number; readonly detail: string }
  /** The result names two different calls; the log cannot be trusted here. */
  | { readonly kind: 'conflicting-result-id'; readonly seq: number; readonly detail: string };

export interface PairingVerdict {
  /** Is the cut immediately BEFORE the range free of open calls? */
  readonly before: boolean;
  /** Is the cut immediately AFTER the range free of open calls? */
  readonly after: boolean;
  /** Open calls left unanswered inside the range (0 is healthy). */
  readonly openInsideRange: number;
  /** A defect inside the range: the span cannot be shadowed. */
  readonly fault?: PairingFault;
  /** A defect above the range, clamped to 0 so it does not veto everything. */
  readonly prefixFault?: PairingFault;
}

/** Resolve one surface seq, or say precisely why it cannot be resolved. */
function resolve(session: Session, seq: number): SessionEvent | PairingFault {
  const event: SessionEvent | undefined = session.eventAt(seq);
  if (event === undefined) {
    return { kind: 'missing-event', seq, detail: `surface seq ${seq} has no session event` };
  }
  const own = (event as { seq?: number }).seq;
  if (own !== seq) {
    return {
      kind: 'missing-event',
      seq,
      detail: `surface seq ${seq} resolves to an event whose seq is ${String(own)}`,
    };
  }
  return event;
}

/**
 * Fold `surfaceNodes` up to the range, then the range itself.
 *
 * `surfaceNodes` must be the CURRENT surface order; that is what makes this
 * immune to the reorder bug. When the range cannot be located in it, the first
 * range seq is reported as missing rather than silently mis-folded.
 */
export function pairingForRange(
  session: Session,
  surfaceNodes: readonly number[],
  rangeSeqs: readonly number[],
): PairingVerdict {
  if (rangeSeqs.length === 0) return { before: true, after: true, openInsideRange: 0 };

  const first = rangeSeqs[0] as number;
  const startIndex = surfaceNodes.indexOf(first);
  if (startIndex < 0) {
    return {
      before: false,
      after: false,
      openInsideRange: 0,
      fault: { kind: 'missing-event', seq: first, detail: `surface seq ${first} is not on the current surface` },
    };
  }

  // Prefix fold. Pairing is by toolCallId, not by count: counting alone treats
  // "call A, result B" as balanced and lets a half-pair be shadowed, which
  // silently drops B's body. Id-less logs still fall back to the kernel's
  // count semantics so old sessions stay compactable.
  const pending = new Map<string, number>();
  const seenCallIds = new Set<string>();
  let prefixFault: PairingFault | undefined;

  const notePrefixFault = (fault: PairingFault): void => {
    if (prefixFault === undefined) prefixFault = fault;
  };

  /** Record one call; returns a fault when its id is not a unique identity. */
  const openCall = (id: string, seq: number, index: number): PairingFault | null => {
    if (id.length === 0) {
      // Legacy logs predate ids. They stay foldable by count, but an anonymous
      // call can only ever be answered by an anonymous result.
      pending.set(`#anon-${seq}-${index}`, seq);
      return null;
    }
    if (seenCallIds.has(id)) {
      return { kind: 'duplicate-call-id', seq, detail: `tool-call id "${id}" is used by more than one call` };
    }
    seenCallIds.add(id);
    pending.set(id, seq);
    return null;
  };

  const openCalls = (event: SessionEvent, seq: number): PairingFault | null => {
    const ids = callsOf(event);
    for (let index = 0; index < ids.length; index += 1) {
      const fault = openCall(ids[index] as string, seq, index);
      if (fault !== null) return fault;
    }
    return null;
  };

  const closeResult = (event: SessionEvent): PairingFault | null => {
    const identity = resultIdentityOf(event);
    const seq = (event as { seq?: number }).seq ?? -1;
    if (identity.conflict !== null) {
      return {
        kind: 'conflicting-result-id',
        seq,
        detail: 'result carries a toolCallId and a source.callId that disagree',
      };
    }
    if (identity.id.length > 0) {
      if (!pending.has(identity.id)) return { kind: 'orphan-result', seq };
      pending.delete(identity.id);
      return null;
    }
    // Anonymous result: only an anonymous call may answer it. Letting it close
    // an identified call would pair a mixed log by arrival order.
    for (const key of pending.keys()) {
      if (!key.startsWith('#anon-')) continue;
      pending.delete(key);
      return null;
    }
    return { kind: 'orphan-result', seq };
  };

  for (let i = 0; i < startIndex; i += 1) {
    const seq = surfaceNodes[i] as number;
    const resolved = resolve(session, seq);
    if ('kind' in resolved) {
      notePrefixFault(resolved);
      continue;
    }
    if (resolved.type === 'tool/result') {
      // A result with no matching call is a defect, but above the range it is
      // clamped rather than vetoing every future compaction.
      const closed = closeResult(resolved);
      if (closed !== null) notePrefixFault(closed);
    } else {
      const opened = openCalls(resolved, seq);
      if (opened !== null) notePrefixFault(opened);
    }
  }

  // Open calls crossing the leading cut: shadowing here would orphan their
  // results later, so the span must be refused. Not a fault — a normal refusal.
  if (pending.size !== 0) {
    return { before: false, after: false, openInsideRange: 0, ...(prefixFault === undefined ? {} : { prefixFault }) };
  }

  // Range fold. Any defect here is inside the span we are about to shadow.
  for (let index = 0; index < rangeSeqs.length; index += 1) {
    const seq = rangeSeqs[index] as number;
    const resolved = resolve(session, seq);
    if ('kind' in resolved) {
      return {
        before: true,
        after: false,
        openInsideRange: pending.size,
        fault: resolved,
        ...(prefixFault === undefined ? {} : { prefixFault }),
      };
    }
    if (resolved.type === 'tool/result') {
      const closed = closeResult(resolved);
      if (closed !== null) {
        // Either an orphan, a conflicting identity or an id that matches no
        // open call. All mean this span would shadow a result whose call
        // survives above, so the range is refused with the specific cause.
        if (index === 0) {
          return { before: false, after: false, openInsideRange: 0, ...(prefixFault === undefined ? {} : { prefixFault }) };
        }
        return {
          before: true,
          after: false,
          openInsideRange: 0,
          fault: closed,
          ...(prefixFault === undefined ? {} : { prefixFault }),
        };
      }
    } else {
      const opened = openCalls(resolved, seq);
      if (opened !== null) {
        return {
          before: true,
          after: false,
          openInsideRange: pending.size,
          fault: opened,
          ...(prefixFault === undefined ? {} : { prefixFault }),
        };
      }
    }
  }

  return {
    before: true,
    after: pending.size === 0,
    openInsideRange: pending.size,
    ...(prefixFault === undefined ? {} : { prefixFault }),
  };
}

/**
 * Human-readable one-liner for a fault, used in refusal text.
 * Kept short on purpose: it lands in a tool result the model reads.
 *
 * The wording keeps the 0.0.5 vocabulary on purpose: `verify-dist.cjs` asserts
 * these strings so the two distinct causes cannot silently collapse into one
 * message again (that collapse sent a debugger chasing a phantom bug).
 */
export function describeFault(fault: PairingFault): string {
  switch (fault.kind) {
    case 'orphan-result':
      return `orphan tool result at seq ${fault.seq} (no open call before it)`;
    case 'duplicate-call-id':
      return `duplicate tool-call id at seq ${fault.seq}: ${fault.detail}`;
    case 'conflicting-result-id':
      return `tool result at seq ${fault.seq} names two different calls: ${fault.detail}`;
    default:
      return `seq ${fault.seq} cannot be resolved: ${fault.detail}`;
  }
}
