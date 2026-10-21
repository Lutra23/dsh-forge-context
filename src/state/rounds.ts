/**
 * Round grouping for the tail window (WP3).
 *
 * Why this exists: the tail window used to extend BACKWARDS node by node until
 * the cut before it was tool-pairing balanced. On a surface that is unpairable
 * near the front that walk ends at index 0 and protects the whole history
 * (measured 2026-10-18 on a third-party session: recent-tail = 110002 tokens =
 * full span, zero candidates, manual compaction equally dead). Extending by
 * rounds instead bounds the window by structure.
 *
 * ## What a round is
 *
 * One API exchange: a prompt, the model's reply, and the tool traffic that
 * reply produced. An agentic loop therefore produces MANY rounds under a single
 * user prompt — that is the point. "Round" here is not "conversation turn";
 * keying on user messages alone would make a 40-step tool loop a single round
 * and re-create the unbounded window this file exists to remove.
 *
 * ## What the boundary is
 *
 * A round opens at a prompt, and at every subsequent model reply:
 *
 *   - `reply`  — `assistant/message` whose `data.message.source.kind` is
 *                `'model'`. A second model reply (after tool results) opens a
 *                new round, which is what keeps tool loops bounded.
 *   - `prompt` — `user/message`, but only when the round it lands in already
 *                holds a model reply; otherwise it IS the opener.
 *   - anything else — stays in the current round.
 *
 * Deliberately NOT used: `message.id`. It is the boundary marker in Claude
 * Code's grouping, but no measured `dsh-session` event exposes a stable message
 * identity — the dumps carry `source.{kind,provider,model,callId}` only.
 * Keying on an unverified field fails silently in the worst way: every node
 * looks like a new round (window collapses to nothing) or none does (window
 * never moves).
 *
 * Also deliberately shape-agnostic: the classifier never asserts which event
 * types ARE on the surface. It reads the two shapes it was measured against and
 * lets every other type fall through into the current round, so a surface that
 * carries only message-level events (measured: `tool/call` does not enter the
 * surface; the assistant message carries the call as a block) still groups
 * correctly.
 */

import type { Session, SessionEvent } from '@deepseek-ai/dsh-session';

/** One API exchange: its surface seqs, oldest first. */
export interface Round {
  /** Surface seqs belonging to this round, in surface order. */
  readonly seqs: readonly number[];
  /** Index of the round's first node, as a position in the surface array. */
  readonly startIndex: number;
}

type RoundRole = 'prompt' | 'reply' | null;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Classify a node's role in round structure; `null` means "stays put".
 *
 * Exported because the compaction side (prompt-too-long retry) narrows summary
 * input by the SAME boundary this module uses for the tail window — two
 * independent copies of this rule would drift, and drift here means a retried
 * request that drops the wrong half of an exchange.
 */
export function classifyRoundRole(event: SessionEvent | undefined): RoundRole {
  if (event === undefined) return null;
  if (event.type === 'user/message') return 'prompt';
  if (event.type !== 'assistant/message') return null;
  const data = event.data;
  if (!isRecord(data)) return null;
  // `assistant/message` wraps the message under `data.message`; `user/message`
  // stores it directly. Accept both rather than betting on one.
  const message = isRecord(data['message']) ? data['message'] : data;
  const source = message['source'];
  if (!isRecord(source)) return null;
  // A tool-produced assistant message is the kernel replaying a tool result.
  // It belongs to the round it is in and must not split it.
  return source['kind'] === 'model' ? 'reply' : null;
}

/**
 * Group surface nodes into rounds.
 *
 * The leading group is whatever precedes the first reply — in practice the
 * system head plus the prompt. It is returned as its own round so that callers
 * counting "the last K rounds" never drop it from the index space silently.
 *
 * @param session - session to read; never mutated.
 * @param surface - surface seqs, oldest first (the caller's own node list).
 */
export function groupByRound(session: Session, surface: readonly number[]): readonly Round[] {
  const rounds: Round[] = [];
  let current: number[] = [];
  let startIndex = 0;
  let holdsReply = false;

  const flush = (nextStart: number): void => {
    if (current.length === 0) return;
    rounds.push({ seqs: current, startIndex });
    current = [];
    holdsReply = false;
    startIndex = nextStart;
  };

  for (let index = 0; index < surface.length; index += 1) {
    const seq = surface[index];
    if (seq === undefined) continue;
    const role = classifyRoundRole(session.eventAt(seq));
    // A prompt opens a round only when the current one already has a reply:
    // [user, reply] is ONE exchange, not two.
    if (role === 'prompt' && holdsReply) flush(index);
    if (role === 'reply' && holdsReply) flush(index);
    if (current.length === 0) startIndex = index;
    current.push(seq);
    if (role === 'reply') holdsReply = true;
  }
  if (current.length > 0) rounds.push({ seqs: current, startIndex });
  return rounds;
}

/**
 * Surface index at which the last `count` rounds begin.
 *
 * Returns 0 when the surface holds `count` rounds or fewer — the same answer the
 * old node-by-node walk gave, reached without walking.
 */
export function tailRoundStart(session: Session, surface: readonly number[], count: number): number {
  if (count <= 0 || surface.length === 0) return 0;
  const rounds = groupByRound(session, surface);
  if (rounds.length <= count) return 0;
  const firstKept = rounds[rounds.length - count];
  return firstKept === undefined ? 0 : firstKept.startIndex;
}
