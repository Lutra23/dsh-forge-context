/**
 * Unified T1/T2 synthesis with optional background enrichment.
 *
 * The deterministic stage is always the first result. A model note (T1) or a
 * model draft (T2) is an optional enrichment layer: it may be prewarmed in the
 * background, reused when settled, and abandoned without waiting when it is
 * not. This is what keeps a slow provider from blocking a mechanical fold.
 *
 * Cache identity is (session, tier, operationId, exact seqs, surface snapshot,
 * route). A surface change therefore cannot serve a stale prepared request;
 * callers still revalidate immediately before the write.
 */

import { createHash } from 'node:crypto';
import type { Session } from '@deepseek-ai/dsh-session';
import { prepare, rebasePrepared, type PrepareOptions, type PreparedCompaction } from './prepare.js';
import { selectSpan } from './candidates.js';
import { surfaceHashOf } from './state/snapshot.js';
import { admitVerdict } from './kernel/admission.js';
import type { DiaryVerdict } from './diary-verdict.js';
import { estimateGain, type GainEstimate } from './gain.js';
import {
  draftWithModelDetailed,
  type T2DraftDetailed,
  type T2DraftOptions,
} from './t2-draft.js';
import { buildT2Transcript } from './transcript.js';
import type { NoteRoute, NoteRuntime } from './sidecar-note.js';
import { render, type Review, type Stage } from './stages.js';
import type { SpanFacts } from './facts.js';
import {
  diagnosticOf,
  makeDiagnostic,
  reasonDiagnostic,
  routeOf,
  type DiagnosticTrailEntry,
  type SynthesisDiagnostic,
  type SynthesisRoute,
} from './synthesis-diagnostics.js';

export interface SynthesizeReviewOutcome {
  readonly review?: Review;
  readonly diagnostic?: SynthesisDiagnostic;
}

export type SynthesizeReviewer = (
  facts: SpanFacts,
  signal?: AbortSignal,
  transcript?: string,
) => Promise<Review | SynthesizeReviewOutcome>;

export interface SynthesizeModel {
  readonly runtime: NoteRuntime;
  readonly options: T2DraftOptions;
}

export interface SynthesizeRequest {
  readonly hint?: string;
  readonly operationId: string;
  readonly tier: 'T1' | 'T2';
  /** Omitted means selectSpan(session, tier), captured in the warm key. */
  readonly seqs?: readonly number[];
  readonly count: PrepareOptions['count'];
  /** T1 stage-note enrichment. Ignored for T2. */
  readonly review?: SynthesizeReviewer;
  /** T2 model-draft enrichment. Ignored for T1. */
  readonly model?: SynthesizeModel;
  /** Inherited or span openIssues explicitly retired in T2 compaction. */
  readonly supersededOpenIssues?: readonly string[];
  /**
   * Hard upper bound on foreground enrichment wait. Default 0: do not wait at
   * all. The deterministic result is returned and the warm task keeps running.
   */
  readonly waitMs?: number;
  /** When false, a non-waiting consume will not start a new warm task. */
  readonly background?: boolean;
  /** Background task deadline. Defaults to the model timeout, then 60s. */
  readonly timeoutMs?: number;
  /**
   * Reuse an already-ready warm result when the original span is still a
   * contiguous, admitted slice; only the tail after the span may have grown.
   * Default false keeps the original strict surface-hash behaviour.
   */
  readonly allowTailAppend?: boolean;
}

export interface SynthesizeResult {
  readonly prepared: PreparedCompaction;
  readonly tier: 'T1' | 'T2';
  readonly seqs: readonly number[];
  readonly gain: GainEstimate;
  readonly route?: SynthesisRoute;
  /** Optional semantic diary judgement emitted by the T1/T2 model surface. */
  readonly diaryVerdict?: DiaryVerdict;
  readonly diagnostics: readonly SynthesisDiagnostic[];
  /** True when a model note/draft changed the prepared request. */
  readonly enriched: boolean;
  /** True when the result came from a settled warm entry. */
  readonly warm: boolean;
}

export type SynthesisHandleState = 'pending' | 'ready' | 'failed' | 'rejected' | 'skipped' | 'miss';

export interface SynthesisHandle {
  readonly key: string;
  readonly tier: 'T1' | 'T2';
  readonly state: SynthesisHandleState;
  readonly ageMs: number;
  readonly diagnostics: readonly SynthesisDiagnostic[];
  readonly result?: SynthesizeResult;
}

interface WarmOutcome {
  readonly result?: SynthesizeResult;
  readonly diagnostics: readonly SynthesisDiagnostic[];
}

interface CacheEntry {
  readonly key: string;
  /** Surface-independent identity used for safe tail-append reuse. */
  readonly identity: string;
  readonly sessionId: string;
  readonly tier: 'T1' | 'T2';
  readonly createdAt: number;
  readonly controller: AbortController;
  promise: Promise<WarmOutcome>;
  settled: boolean;
  outcome?: WarmOutcome;
  cancelRequested: boolean;
  timer?: ReturnType<typeof setTimeout>;
}

export interface SynthesizerDeps {
  readonly prepare?: typeof prepare;
  readonly draft?: typeof draftWithModelDetailed;
  readonly maxEntries?: number;
  readonly maxInflight?: number;
  readonly now?: () => number;
}

const DEFAULT_MAX_ENTRIES = 64;
const DEFAULT_MAX_INFLIGHT = 8;
const MAX_RECENT_DIAGNOSTICS = 128;
const DEFAULT_WARM_TIMEOUT_MS = 60_000;

const isReviewOutcome = (value: Review | SynthesizeReviewOutcome): value is SynthesizeReviewOutcome =>
  typeof value === 'object' && value !== null && ('review' in value || 'diagnostic' in value);

const clipBudgetText = (raw: string, maxChars: number): string => {
  if (raw.length <= maxChars) return raw;
  if (maxChars <= 80) return raw.slice(0, Math.max(0, maxChars));
  const keep = maxChars - 20;
  const head = Math.floor(keep * 0.6);
  return `${raw.slice(0, head)}\n…（预算裁剪）…\n${raw.slice(-(keep - head))}`;
};

const clampWait = (value: number | undefined): number => {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.min(Math.floor(value), 2_147_483_647);
};

export class Synthesizer {
  private readonly prepareImpl: typeof prepare;
  private readonly draftImpl: typeof draftWithModelDetailed;
  private readonly maxEntries: number;
  private readonly maxInflight: number;
  private readonly now: () => number;
  private readonly cache = new WeakMap<Session, Map<string, CacheEntry>>();
  private readonly recent: DiagnosticTrailEntry[] = [];
  private inflight = 0;

  constructor(deps: SynthesizerDeps = {}) {
    this.prepareImpl = deps.prepare ?? prepare;
    this.draftImpl = deps.draft ?? draftWithModelDetailed;
    this.maxEntries = Math.max(1, Math.floor(deps.maxEntries ?? DEFAULT_MAX_ENTRIES));
    this.maxInflight = Math.max(1, Math.floor(deps.maxInflight ?? DEFAULT_MAX_INFLIGHT));
    this.now = deps.now ?? Date.now;
  }

  private seqsOf(session: Session, request: SynthesizeRequest): number[] {
    return [...(request.seqs ?? selectSpan(session, request.tier))];
  }

  private routeOf(request: SynthesizeRequest): SynthesisRoute | undefined {
    if (request.tier === 'T1') return undefined;
    const options = request.model?.options;
    if (options === undefined) return undefined;
    return routeOf({ provider: options.provider, model: options.model });
  }

  private enrichmentKind(request: SynthesizeRequest): string {
    if (request.tier === 'T1') return request.review === undefined ? 'mechanical' : 'review';
    if (request.model === undefined || !request.model.options.enabled
      || request.model.options.provider === '' || request.model.options.model === '') return 'mechanical';
    return `draft:${request.model.options.provider}/${request.model.options.model}`;
  }

  private hasEnrichment(request: SynthesizeRequest): boolean {
    return this.enrichmentKind(request) !== 'mechanical';
  }

  private identityOf(session: Session, request: SynthesizeRequest, seqs: readonly number[]): string {
    return JSON.stringify([
      session.id,
      request.tier,
      request.operationId,
      seqs,
      this.enrichmentKind(request),request.hint,request.supersededOpenIssues??null,
    ]);
  }

  private keyOf(session: Session, request: SynthesizeRequest, seqs: readonly number[]): string {
    return createHash('sha256')
      .update(this.identityOf(session, request, seqs))
      .update('\u0000')
      .update(surfaceHashOf(session))
      .digest('hex');
  }

  /**
   * Read-only reuse of a settled warm result. Strict mode still requires the
   * exact surface snapshot; `allowTailAppend` only accepts a result when the
   * original span remains an admitted contiguous slice on the current surface.
   */
  private reusable(session: Session, request: SynthesizeRequest, seqs: readonly number[], allowTailAppend: boolean): SynthesizeResult | undefined {
    const map = this.cache.get(session);
    if (map === undefined) return undefined;
    const identity = this.identityOf(session, request, seqs);
    const currentSurface = surfaceHashOf(session);
    for (const entry of map.values()) {
      if (entry.identity !== identity || !entry.settled) continue;
      const result = entry.outcome?.result;
      if (result === undefined) continue;
      if (!allowTailAppend) {
        if (result.prepared.request.candidate.snapshotId !== currentSurface) continue;
        return result;
      }
      const rebased = rebasePrepared(session, result.prepared, request.count);
      if (rebased === null) continue;
      const admitted = admitVerdict(session, {
        ...rebased.request.candidate,
        snapshotId: currentSurface,
      });
      if (admitted.ok) {
        if (rebased === result.prepared) return result;
        return {
          ...result,
          prepared: rebased,
          seqs: [...rebased.request.candidate.sourceSeqs],
          gain: estimateGain(rebased.sourceTokens, rebased.request.summaryText),
        };
      }
    }
    return undefined;
  }

  /** Zero-wait, read-only inspection of a settled result (strict unless allowTailAppend). */
  peek(session: Session, request: SynthesizeRequest): SynthesizeResult | undefined {
    return this.reusable(session, request, this.seqsOf(session, request), request.allowTailAppend === true);
  }

  private mapOf(session: Session): Map<string, CacheEntry> {
    let map = this.cache.get(session);
    if (map === undefined) {
      map = new Map();
      this.cache.set(session, map);
    }
    return map;
  }

  private entryOf(session: Session, key: string): CacheEntry | undefined {
    return this.cache.get(session)?.get(key);
  }

  private rememberDiagnostics(
    sessionId: string,
    tier: 'T1' | 'T2',
    key: string,
    diagnostics: readonly SynthesisDiagnostic[],
  ): void {
    for (const diagnostic of diagnostics) {
      this.recent.push(Object.freeze({
        at: new Date(this.now()).toISOString(),
        sessionId,
        tier,
        key,
        diagnostic,
      }));
    }
    while (this.recent.length > MAX_RECENT_DIAGNOSTICS) this.recent.shift();
  }

  private trim(map: Map<string, CacheEntry>): void {
    if (map.size <= this.maxEntries) return;
    for (const [key, entry] of map) {
      if (!entry.settled) continue;
      map.delete(key);
      if (map.size <= this.maxEntries) return;
    }
  }

  private resultOf(
    prepared: PreparedCompaction,
    request: SynthesizeRequest,
    enriched: boolean,
    warm: boolean,
    diagnostics: readonly SynthesisDiagnostic[],
    diaryVerdict?: DiaryVerdict,
  ): SynthesizeResult {
    return {
      prepared,
      tier: request.tier,
      seqs: [...prepared.request.candidate.sourceSeqs],
      gain: estimateGain(prepared.sourceTokens, prepared.request.summaryText),
      ...(this.routeOf(request) === undefined ? {} : { route: this.routeOf(request)! }),
      ...(diaryVerdict === undefined ? {} : { diaryVerdict }),
      diagnostics: [...diagnostics],
      enriched,
      warm,
    };
  }

  private async deterministic(
    session: Session,
    request: SynthesizeRequest,
    seqs: readonly number[],
    signal?: AbortSignal,
  ): Promise<PreparedCompaction> {
    return this.prepareImpl(session, {
      operationId: request.operationId,
      tier: request.tier,
      seqs,
      count: request.count,
      ...(request.supersededOpenIssues?.length ? { supersededOpenIssues: request.supersededOpenIssues } : {}),
    }, signal);
  }

  private async enrich(
    session: Session,
    base: PreparedCompaction,
    request: SynthesizeRequest,
    seqs: readonly number[],
    signal?: AbortSignal,
  ): Promise<{ readonly result: SynthesizeResult; readonly enriched: boolean }> {
    const diagnostics: SynthesisDiagnostic[] = [];
    const route = this.routeOf(request);
    let diaryVerdict: DiaryVerdict | undefined;
    try {
      if (request.tier === 'T1' && request.review !== undefined) {
        const prepared = await this.prepareImpl(session, {
          operationId: request.operationId,
          tier: 'T1',
          seqs,
          count: request.count,
          review: async (facts, transcript) => {
            const value = await request.review!(facts, signal, transcript);
            if (isReviewOutcome(value)) {
              if (value.diagnostic !== undefined) diagnostics.push(value.diagnostic);
              diaryVerdict = value.diaryVerdict;
              return {
                ...(value.review ?? {}),
                ...(value.diaryVerdict === undefined ? {} : { diaryVerdict: value.diaryVerdict }),
              };
            }
            return value;
          },
        }, signal);
        const enriched = prepared.request.summaryText !== base.request.summaryText;
        return {
          result: this.resultOf(prepared, request, enriched, false, diagnostics, diaryVerdict),
          enriched,
        };
      }

      if (request.tier === 'T2' && request.model !== undefined
        && request.model.options.enabled && request.model.runtime !== undefined) {
        const parents=(base.request.metadata?.v2 as Stage | undefined)?.notes??[];
        const parentNotes=parents.slice(0,-1).filter(note=>!base.request.summaryText.includes(note));
        const focus=request.hint;
        const terminal=base.request.summaryText;
        const baseTextInput=JSON.stringify({focus,terminal,parentNotes});
        const budget=Math.min(request.model.options.maxInputChars,120_000);
        const buildTranscript=(limit:number)=>typeof (session as Partial<Session>).eventAt==='function'
          ? buildT2Transcript(session,seqs,Math.max(0,Math.min(limit,120_000))).text
          : '';
        const withTranscript=(transcript:string)=>JSON.stringify({
          focus,terminal,...(transcript?{transcript}:{}),parentNotes,
        });
        let transcript=buildTranscript(budget-baseTextInput.length-64);
        let textInput=withTranscript(transcript);
        for(let attempt=0;attempt<2&&textInput.length>budget&&transcript.length>0;attempt+=1){
          const available=Math.max(0,budget-baseTextInput.length-64);
          const ratio=available/Math.max(1,textInput.length-baseTextInput.length);
          const nextLimit=Math.max(0,Math.floor(transcript.length*ratio)-16);
          if(nextLimit>=transcript.length)break;
          transcript=buildTranscript(nextLimit);
          textInput=withTranscript(transcript);
        }
        if(textInput.length>budget)textInput=baseTextInput;
        if(textInput.length>budget){
          const fixed=JSON.stringify({focus,terminal:'',parentNotes});
          const room=budget-fixed.length;
          if(room>32){
            const clipped=clipBudgetText(terminal,Math.max(0,room-8));
            const candidate=JSON.stringify({focus,terminal:clipped,parentNotes});
            if(candidate.length<=budget)textInput=candidate;
          }
        }
        let trimmedParentNotes=parentNotes;
        while(textInput.length>budget&&trimmedParentNotes.length>0){
          trimmedParentNotes=trimmedParentNotes.slice(1);
          textInput=JSON.stringify({focus,terminal,parentNotes:trimmedParentNotes});
        }
        if(textInput.length>budget){
          let trimmedTerminal=terminal;
          let trimmedFocus=focus;
          while(textInput.length>budget&&(trimmedTerminal.length>0||trimmedFocus.length>0)){
            const overflow=textInput.length-budget;
            if(trimmedTerminal.length>0)trimmedTerminal=trimmedTerminal.slice(0,Math.max(0,trimmedTerminal.length-overflow-8));
            else trimmedFocus=trimmedFocus.slice(0,Math.max(0,trimmedFocus.length-overflow-8));
            textInput=JSON.stringify({focus:trimmedFocus,terminal:trimmedTerminal,parentNotes:trimmedParentNotes});
          }
        }
        if(textInput.length>budget)textInput=budget>=2?'{}':'0';
        const draft: T2DraftDetailed = await this.draftImpl(
          request.model.runtime, request.model.options, {sessionId:session.id,text:textInput,signal},
        );
        if (draft.diagnostic !== undefined) diagnostics.push(draft.diagnostic);
        if (draft.text === undefined) {
          return { result: this.resultOf(base, request, false, false, diagnostics), enriched: false };
        }
        diaryVerdict = draft.diaryVerdict;
        const baseline = base.request.metadata?.['v2'] as Stage | undefined;
        if (baseline === undefined) {
          diagnostics.push(makeDiagnostic('WARMUP_FAILED', 'draft', route));
          return { result: this.resultOf(base, request, false, false, diagnostics), enriched: false };
        }
        const stage: Stage = {
          ...baseline,
          notes: [draft.text],
        };
        const text = render(stage);
        const priced = estimateGain(base.sourceTokens, text);
        if (!priced.passes) {
          diagnostics.push(makeDiagnostic('NO_GAIN', 'draft', route));
          return { result: this.resultOf(base, request, false, false, diagnostics), enriched: false };
        }
        const prepared: PreparedCompaction = {
          ...base,
          request: {
            ...base.request,
            provider: request.model.options.provider,
            model: request.model.options.model,
            summaryText: text,
            summary: [{ type: 'text', text }],
            metadata: { ...base.request.metadata, v2: stage },
          },
        };
        const currentSurface=surfaceHashOf(session);
        if (currentSurface !== base.request.candidate.snapshotId) {
          if(request.allowTailAppend===true){
            const rebased=rebasePrepared(session,prepared,request.count);
            if(rebased!==null){
              const admitted=admitVerdict(session,{...rebased.request.candidate,snapshotId:currentSurface});
              if(admitted.ok&&estimateGain(rebased.sourceTokens,rebased.request.summaryText).passes){
                return { result: this.resultOf(rebased, request, true, false, diagnostics, diaryVerdict), enriched: true };
              }
            }
          }
          diagnostics.push(makeDiagnostic('STALE_SNAPSHOT', 'draft', route));
          return { result: this.resultOf(base, request, false, false, diagnostics), enriched: false };
        }
        return { result: this.resultOf(prepared, request, true, false, diagnostics, diaryVerdict), enriched: true };
      }
    } catch (error) {
      diagnostics.push(signal?.aborted === true
        ? makeDiagnostic('CANCELLED', 'warmup', route)
        : diagnosticOf(error, 'warmup', route));
    }
    return { result: this.resultOf(base, request, false, false, diagnostics), enriched: false };
  }

  private startEntry(
    session: Session,
    request: SynthesizeRequest,
    seqs: readonly number[],
    seed?: PreparedCompaction,
    parentSignal?: AbortSignal,
  ): CacheEntry | null {
    const map = this.mapOf(session);
    const key = this.keyOf(session, request, seqs);
    const existing = map.get(key);
    if (existing !== undefined) return existing;
    if (this.inflight >= this.maxInflight) return null;
    this.trim(map);
    if (map.size >= this.maxEntries) {
      const victim = [...map].find(([, entry]) => entry.settled);
      if (victim !== undefined) map.delete(victim[0]);
      else return null;
    }

    const controller = new AbortController();
    let cancelled = false;
    let timedOut = false;
    const onParentAbort = (): void => {
      cancelled = true;
      controller.abort(parentSignal?.reason);
    };
    if (parentSignal !== undefined) {
      if (parentSignal.aborted) onParentAbort();
      else parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
    const timeoutMs = Number.isFinite(request.timeoutMs) && (request.timeoutMs ?? 0) > 0
      ? Math.min(request.timeoutMs!, 2_147_483_647)
      : Math.min(request.model?.options.timeoutMs ?? DEFAULT_WARM_TIMEOUT_MS, 2_147_483_647);
    const entry: CacheEntry = {
      key,
      identity: this.identityOf(session, request, seqs),
      sessionId: session.id,
      tier: request.tier,
      createdAt: this.now(),
      controller,
      promise: Promise.resolve({ diagnostics: [] }),
      settled: false,
      cancelRequested: false,
    };
    entry.timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error('warm synthesis timeout'));
    }, timeoutMs);
    this.inflight += 1;

    const task = (async (): Promise<WarmOutcome> => {
      try {
        const base = seed ?? await this.deterministic(session, request, seqs, controller.signal);
        controller.signal.throwIfAborted();
        const enriched = await this.enrich(session, base, request, seqs, controller.signal);
        controller.signal.throwIfAborted();
        return { result: enriched.result, diagnostics: enriched.result.diagnostics };
      } catch (error) {
        const diagnostics: SynthesisDiagnostic[] = [];
        if (timedOut) diagnostics.push(makeDiagnostic('TIMEOUT', 'warmup', this.routeOf(request)));
        else if (cancelled || entry.cancelRequested || controller.signal.aborted || parentSignal?.aborted === true) {
          diagnostics.push(makeDiagnostic('CANCELLED', 'warmup', this.routeOf(request)));
        } else {
          diagnostics.push(diagnosticOf(error, 'warmup', this.routeOf(request)));
        }
        return { diagnostics };
      }
    })();

    entry.promise = task.then(
      (outcome) => {
        entry.settled = true;
        entry.outcome = outcome;
        this.inflight = Math.max(0, this.inflight - 1);
        if (entry.timer !== undefined) clearTimeout(entry.timer);
        if (parentSignal !== undefined) parentSignal.removeEventListener('abort', onParentAbort);
        this.rememberDiagnostics(session.id, request.tier, key, outcome.diagnostics);
        this.trim(map);
        return outcome;
      },
      (error: unknown) => {
        const diagnostics = [diagnosticOf(error, 'warmup', this.routeOf(request))];
        const outcome: WarmOutcome = { diagnostics };
        entry.settled = true;
        entry.outcome = outcome;
        this.inflight = Math.max(0, this.inflight - 1);
        if (entry.timer !== undefined) clearTimeout(entry.timer);
        if (parentSignal !== undefined) parentSignal.removeEventListener('abort', onParentAbort);
        this.rememberDiagnostics(session.id, request.tier, key, diagnostics);
        this.trim(map);
        return outcome;
      },
    );
    map.set(key, entry);
    return entry;
  }

  /** Start (or join) a bounded background synthesis. Never waits. */
  prewarm(session: Session, request: SynthesizeRequest, signal?: AbortSignal): SynthesisHandle {
    const seqs = this.seqsOf(session, request);
    const key = this.keyOf(session, request, seqs);
    const existing = this.entryOf(session, key);
    if (existing !== undefined) {
      if (!existing.settled) {
        return { key, tier: request.tier, state: 'pending', ageMs: Math.max(0, this.now() - existing.createdAt), diagnostics: [] };
      }
      if (existing.outcome?.result !== undefined) {
        return { key, tier: request.tier, state: 'ready', ageMs: Math.max(0, this.now() - existing.createdAt), diagnostics: existing.outcome.diagnostics, result: existing.outcome.result };
      }
      // A failed/cancelled entry is a retained diagnostic, not a permanent
      // tombstone: an explicit new prewarm may retry the same key.
      this.cache.get(session)?.delete(key);
    }
    if (!this.hasEnrichment(request) || request.background === false) {
      return { key, tier: request.tier, state: 'skipped', ageMs: 0, diagnostics: [] };
    }
    const entry = this.startEntry(session, request, seqs, undefined, signal);
    if (entry === null) {
      const diagnostic = makeDiagnostic('WARMUP_LIMIT', 'warmup', this.routeOf(request));
      this.rememberDiagnostics(session.id, request.tier, key, [diagnostic]);
      return { key, tier: request.tier, state: 'rejected', ageMs: 0, diagnostics: [diagnostic] };
    }
    return { key, tier: request.tier, state: entry.settled ? 'ready' : 'pending', ageMs: 0, diagnostics: [] };
  }

  /** Zero-wait poll. A pending entry is reported as pending, never awaited. */
  take(session: Session, request: SynthesizeRequest): SynthesisHandle {
    const seqs = this.seqsOf(session, request);
    const key = this.keyOf(session, request, seqs);
    const entry = this.entryOf(session, key);
    if (entry === undefined) {
      return { key, tier: request.tier, state: 'miss', ageMs: 0, diagnostics: [] };
    }
    const ageMs = Math.max(0, this.now() - entry.createdAt);
    if (!entry.settled) {
      return { key, tier: request.tier, state: 'pending', ageMs, diagnostics: [] };
    }
    if (entry.outcome?.result !== undefined) {
      return { key, tier: request.tier, state: 'ready', ageMs, diagnostics: entry.outcome.diagnostics, result: entry.outcome.result };
    }
    return { key, tier: request.tier, state: 'failed', ageMs, diagnostics: entry.outcome?.diagnostics ?? [] };
  }

  private waitFor(
    entry: CacheEntry,
    waitMs: number,
    signal?: AbortSignal,
  ): Promise<{ readonly state: 'ready' | 'timeout' | 'cancelled'; readonly outcome?: WarmOutcome }> {
    if (entry.settled) return Promise.resolve({ state: 'ready', outcome: entry.outcome });
    if (signal?.aborted === true) return Promise.resolve({ state: 'cancelled' });
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value: { readonly state: 'ready' | 'timeout' | 'cancelled'; readonly outcome?: WarmOutcome }): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(value);
      };
      const timer = setTimeout(() => finish({ state: 'timeout' }), waitMs);
      const onAbort = (): void => finish({ state: 'cancelled' });
      signal?.addEventListener('abort', onAbort, { once: true });
      entry.promise.then(
        (outcome) => finish({ state: 'ready', outcome }),
        () => finish({ state: 'ready' }),
      );
    });
  }

  /**
   * Unified synthesis. The deterministic result is awaited (it is local work);
   * only optional enrichment is subject to `waitMs`, hard-bounded and zero by
   * default. Cancellation wins; diagnostics never carry upstream text.
   */
  async synthesize(
    session: Session,
    request: SynthesizeRequest,
    signal?: AbortSignal,
  ): Promise<SynthesizeResult> {
    signal?.throwIfAborted();
    const seqs = this.seqsOf(session, request);
    const key = this.keyOf(session, request, seqs);
    const existing = this.entryOf(session, key);
    if (existing !== undefined && existing.settled && existing.outcome?.result !== undefined) {
      return { ...existing.outcome.result, warm: true };
    }

    const allowTailAppend = request.allowTailAppend === true;
    const reused = allowTailAppend ? this.reusable(session, request, seqs, true) : undefined;
    if (reused !== undefined) return { ...reused, warm: true };

    const base = await this.deterministic(session, request, seqs, signal);
    signal?.throwIfAborted();
    if (!this.hasEnrichment(request)) return this.resultOf(base, request, false, false, []);

    const waitMs = clampWait(request.waitMs);
    if (waitMs === 0 && request.background === false) {
      return this.resultOf(base, request, false, false, []);
    }

    let pending: CacheEntry | undefined;
    if (allowTailAppend) {
      // Deterministic preparation yielded; the prewarm may have settled meanwhile.
      const ready = this.reusable(session, request, seqs, true);
      if (ready !== undefined) return { ...ready, warm: true };
      const identity = this.identityOf(session, request, seqs);
      pending = [...(this.cache.get(session)?.values() ?? [])]
        .find(candidate => !candidate.settled && candidate.identity === identity);
    }
    const entry = pending ?? existing ?? this.startEntry(session, request, seqs, base, signal);
    if (entry === null) {
      return this.resultOf(base, request, false, false, [
        makeDiagnostic('WARMUP_LIMIT', 'warmup', this.routeOf(request)),
      ]);
    }

    if (waitMs > 0) {
      const waited = await this.waitFor(entry, waitMs, signal);
      if (waited.state === 'cancelled') {
        signal?.throwIfAborted();
        throw new Error('synthesis cancelled');
      }
      if (waited.state === 'ready') {
        const ready = allowTailAppend ? this.reusable(session, request, seqs, true) : waited.outcome?.result;
        if (ready !== undefined) return { ...ready, warm: true };
        const diagnostics = [...(waited.outcome?.diagnostics ?? [])];
        diagnostics.push(makeDiagnostic('WARMUP_FAILED', 'consume', this.routeOf(request)));
        return this.resultOf(base, request, false, false, diagnostics);
      }
      return this.resultOf(base, request, false, false, [
        makeDiagnostic('WARMUP_PENDING', 'consume', this.routeOf(request)),
      ]);
    }

    if (entry.settled) {
      const ready = allowTailAppend ? this.reusable(session, request, seqs, true) : entry.outcome?.result;
      if (ready !== undefined) return { ...ready, warm: true };
    }
    const diagnostics = entry.settled ? [...(entry.outcome?.diagnostics ?? [])] : [];
    diagnostics.push(makeDiagnostic('WARMUP_PENDING', 'consume', this.routeOf(request)));
    return this.resultOf(base, request, false, false, diagnostics);
  }

  /** Abort one key or every in-flight entry for the session. */
  cancel(session: Session, key?: string): number {
    const map = this.cache.get(session);
    if (map === undefined) return 0;
    let cancelled = 0;
    for (const [entryKey, entry] of [...map]) {
      if (key !== undefined && key !== entryKey) continue;
      entry.cancelRequested = true;
      entry.controller.abort(new Error('synthesis cancelled'));
      // Keep the entry until its task settles so `take` can report CANCELLED.
      // releaseSession() removes the map afterwards.
      cancelled += 1;
    }
    return cancelled;
  }

  releaseSession(session: Session): void {
    this.cancel(session);
    this.cache.delete(session);
  }

  /** Recently observed safe diagnostics, newest last. */
  diagnostics(sessionId?: string): readonly DiagnosticTrailEntry[] {
    return this.recent
      .filter((entry) => sessionId === undefined || entry.sessionId === sessionId)
      .map((entry) => ({ ...entry, diagnostic: { ...entry.diagnostic } }));
  }
}

export const sharedSynthesizer = new Synthesizer();

export function synthesize(
  session: Session,
  request: SynthesizeRequest,
  signal?: AbortSignal,
): Promise<SynthesizeResult> {
  return sharedSynthesizer.synthesize(session, request, signal);
}

export function prewarmSynthesize(
  session: Session,
  request: SynthesizeRequest,
  signal?: AbortSignal,
): SynthesisHandle {
  return sharedSynthesizer.prewarm(session, request, signal);
}

export function takeSynthesize(session: Session, request: SynthesizeRequest): SynthesisHandle {
  return sharedSynthesizer.take(session, request);
}

/** Zero-wait read-only inspection of a settled result; strict unless allowTailAppend. */
export function peekSynthesize(session: Session, request: SynthesizeRequest): SynthesizeResult | undefined {
  return sharedSynthesizer.peek(session, request);
}

export function cancelSynthesize(session: Session, key?: string): number {
  return sharedSynthesizer.cancel(session, key);
}

export function releaseSynthesisSession(session: Session): void {
  sharedSynthesizer.releaseSession(session);
}

export function synthesisDiagnostics(sessionId?: string): readonly DiagnosticTrailEntry[] {
  return sharedSynthesizer.diagnostics(sessionId);
}

/** Compatibility helper: convert a failed handle to a diagnostic list. */
export function failedDiagnostics(handle: SynthesisHandle): readonly SynthesisDiagnostic[] {
  return handle.state === 'failed' || handle.state === 'rejected' ? handle.diagnostics : [];
}

/** Re-export the reason mapper for callers that already know a fallback reason. */
export function synthesizeFallbackDiagnostic(
  reason: string,
  phase: 'review' | 'draft' | 'warmup' | 'consume',
  route?: NoteRoute,
): SynthesisDiagnostic {
  return reasonDiagnostic(reason, phase, route);
}
