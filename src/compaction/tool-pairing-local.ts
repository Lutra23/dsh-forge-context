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

/** Why a fold could not produce a clean verdict. */
export type PairingFault =
  /** The seq has no event, or the event's own seq disagrees with the surface. */
  | { readonly kind: 'missing-event'; readonly seq: number; readonly detail: string }
  /** A result arrived with no open call before it. */
  | { readonly kind: 'orphan-result'; readonly seq: number };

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

  // Prefix fold. A negative count means the surface already carries a result
  // whose call is gone; clamp at 0 and remember the first such seq instead of
  // aborting — otherwise one old defect would veto every future compaction.
  let open = 0;
  let prefixFault: PairingFault | undefined;
  for (let i = 0; i < startIndex; i += 1) {
    const seq = surfaceNodes[i] as number;
    const resolved = resolve(session, seq);
    if ('kind' in resolved) {
      if (prefixFault === undefined) prefixFault = resolved;
      continue;
    }
    open += eventDelta(resolved);
    if (open < 0) {
      if (prefixFault === undefined) prefixFault = { kind: 'orphan-result', seq };
      open = 0;
    }
  }

  // Open calls crossing the leading cut: shadowing here would orphan their
  // results later, so the span must be refused. Not a fault — a normal refusal.
  if (open !== 0) {
    return { before: false, after: false, openInsideRange: 0, ...(prefixFault === undefined ? {} : { prefixFault }) };
  }

  // Range fold. Any defect here is inside the span we are about to shadow.
  let rangeOpen = 0;
  for (let index = 0; index < rangeSeqs.length; index += 1) {
    const seq = rangeSeqs[index] as number;
    const resolved = resolve(session, seq);
    if ('kind' in resolved) {
      return {
        before: true,
        after: false,
        openInsideRange: rangeOpen,
        fault: resolved,
        ...(prefixFault === undefined ? {} : { prefixFault }),
      };
    }
    rangeOpen += eventDelta(resolved);
    if (rangeOpen < 0) {
      // The range opens on a result whose call sits above it: that is a cut
      // splitting a live pair, and the leading cut is what must be refused.
      if (index === 0) {
        return { before: false, after: false, openInsideRange: 0, ...(prefixFault === undefined ? {} : { prefixFault }) };
      }
      return {
        before: true,
        after: false,
        openInsideRange: 0,
        fault: { kind: 'orphan-result', seq },
        ...(prefixFault === undefined ? {} : { prefixFault }),
      };
    }
  }

  return {
    before: true,
    after: rangeOpen === 0,
    openInsideRange: rangeOpen,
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
  return fault.kind === 'orphan-result'
    ? `orphan tool result at seq ${fault.seq} (no open call before it)`
    : `seq ${fault.seq} cannot be resolved: ${fault.detail}`;
}
