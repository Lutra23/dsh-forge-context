import type {Session} from '@deepseek-ai/dsh-session';
import {classify,isSupersededMemo} from './state/protection.js';
import {readContextSnapshot} from './state/runtime-snapshot.js';
import {ForgeContextError} from './kernel/errors.js';

export function sessionPins(session:Session){
 const store=new PinStore();const saved=session.snapshotEvents().findLast(e=>e.type==='todo/write'&&(e.data as any).forgeContextPins);
 if(saved)store.restore((saved.data as any).forgeContextPins);return store;
}
export function protectedSource(session:Session,seq:number){const e=session.eventAt(seq);if(!e)return 'unknown-source';const reason=classify(e);return reason==='memo-snapshot'&&isSupersededMemo(session,e)?null:reason;}
export function assertUnpinned(session:Session,seqs:readonly number[]){
 for(const seq of seqs){const reason=protectedSource(session,seq);if(reason)throw new ForgeContextError('PROTECTED_RANGE',`Protected source #${seq}: ${reason}`,{nextAction:'narrow-range'});}
 const latest=readContextSnapshot(session).userAdmissionSeq;
 if(latest.state==='known'&&seqs.includes(latest.value))throw new ForgeContextError('PROTECTED_RANGE','Selected range contains latest user input',{nextAction:'narrow-range'});
 const pinned=new Set(sessionPins(session).seqs());if(seqs.some(s=>pinned.has(s)))throw new ForgeContextError('PROTECTED_RANGE','Selected range contains a user pin',{nextAction:'narrow-range'});
}
export function changePin(session:Session,seq:number,purpose:string|null,revision?:number){
 const events=session.snapshotEvents();if(events.findLast(e=>e.type==='compaction/start'||e.type==='compaction/end')?.type==='compaction/start')throw new Error('压缩事务进行中');
 if(purpose!==null&&(!session.surface.nodes.includes(seq)||!purpose.trim()||purpose.length>1000))throw new Error('固定项需要可见节点及 1–1000 字符的原因');
 const store=sessionPins(session);const result=purpose===null?store.unpin(seq,revision):store.pin(seq,purpose,revision);
 const {forgeEvent:_,...previous}=events.findLast(e=>e.type==='todo/write')?.data as any??{todos:[]};
 session.append('todo/write',{...previous,forgeContextPins:result});return {...result,pinnedSeqs:store.seqs()};
}
export interface PinEntry {
  readonly seq: number;
  readonly purpose: string;
  readonly pinnedAt: number;
}

export interface PinResult {
  readonly pinned: readonly PinEntry[];
  readonly revision: number;
}

/**
 * §7.1 `pin`/`unpin`: user-pinned content becomes part of the hard protection
 * set via `ProtectionOptions.pinnedSeqs` (reason `'user-pinned'`).
 *
 * Unpinning can only ever remove a USER pin: hard protections exist because
 * the records say so, and this store is not a path around them. The revision
 * is the optimistic lock §7.1's `expectedRevision` checks.
 */
export class PinStore {
  private readonly entries = new Map<number, PinEntry>();
  private rev = 0;
  restore(result: PinResult): void {
    this.entries.clear();
    for (const entry of result.pinned) if (Number.isInteger(entry.seq) && typeof entry.purpose === 'string') this.entries.set(entry.seq, entry);
    this.rev = result.revision;
  }

  get revision(): number {
    return this.rev;
  }

  list(): readonly PinEntry[] {
    return [...this.entries.values()].sort((a, b) => a.seq - b.seq);
  }

  seqs(): readonly number[] {
    return this.list().map((entry) => entry.seq);
  }

  purposes(): ReadonlyMap<number, string> {
    return new Map([...this.entries.entries()].map(([seq, entry]) => [seq, entry.purpose] as const));
  }

  pin(seq: number, purpose: string, expectedRevision?: number): PinResult {
    this.checkRevision(expectedRevision);
    this.entries.set(seq, { seq, purpose, pinnedAt: Date.now() });
    this.rev += 1;
    return { pinned: this.list(), revision: this.rev };
  }

  /** Idempotent: unpinning something not pinned leaves the store unchanged. */
  unpin(seq: number, expectedRevision?: number): PinResult {
    this.checkRevision(expectedRevision);
    if (this.entries.delete(seq)) this.rev += 1;
    return { pinned: this.list(), revision: this.rev };
  }

  private checkRevision(expected: number | undefined): void {
    if (expected !== undefined && expected !== this.rev) {
      throw new ForgeContextError('OPERATION_CONFLICT', 'the pin store moved since it was read', {
        nextAction: 'report-to-user',
        detail: { expectedRevision: expected, currentRevision: this.rev },
      });
    }
  }
}

export function createPinStore(): PinStore {
  return new PinStore();
}
