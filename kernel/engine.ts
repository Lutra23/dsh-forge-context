import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic';
import type { Session } from '@deepseek-ai/dsh-session';
import {summarizeWithPtlRetry} from './ptl-retry.js';
import { ForgeContextError } from './errors.js';

export interface AuthoredSummary {
  readonly summary: readonly unknown[];
  readonly provider: string;
  readonly model: string;
  readonly maxTokens: number;
  readonly usage: unknown;
  readonly rawOutput: readonly { readonly type: 'text'; readonly text: string }[];
}

export class ForgeCompactionEngine extends BasicCompactionEngine {
  static override inject = ['llm', 'tokenMeter', 'sessions', 'sessionProjections'] as const;
  private readonly pending = new WeakMap<Session, AuthoredSummary>();
  offerAuthoredSummary(session: Session, value: AuthoredSummary) {
    if (this.manual.has(session)||this.pending.has(session)) throw new ForgeContextError('ENGINE_UNAVAILABLE','Session already has a pending summary',{nextAction:'report-to-user'});
    this.pending.set(session,value);
    return () => { if (this.pending.get(session) === value) this.pending.delete(session); };
  }
  protected manualState(_session:Session):{pause(reason:string):void;manualFinished():void}|undefined{return undefined;}
  private readonly manual=new WeakSet<Session>();
  hasAuthoredSummary(session:Session){return this.pending.has(session);}
  override async compactNow(agent:any,signal:AbortSignal,sourceCommandId?:string){
    signal.throwIfAborted();const session=agent?.session;
    if(!session||this.manual.has(session)||this.pending.has(session)||typeof agent.runMaintenance!=='function')throw new ForgeContextError('ENGINE_UNAVAILABLE','手动压缩需要空闲维护窗口',{nextAction:'report-to-user'});
    const reserve=(fn:(s:AbortSignal)=>Promise<unknown>)=>agent.runMaintenance(async(s:AbortSignal)=>{if(this.pending.has(session)||this.manual.has(session))throw new ForgeContextError('ENGINE_UNAVAILABLE','会话已被其他压缩占用',{nextAction:'wait-for-idle'});const state=this.manualState(session);this.manual.add(session);try{state?.pause('正在执行用户请求的原生手动压缩。');return await fn(s);}finally{this.manual.delete(session);state?.manualFinished();}});
    return super.compactNow(new Proxy(agent,{get(target,key){if(key==='runMaintenance')return reserve;const v=Reflect.get(target,key,target);return typeof v==='function'?v.bind(target):v;}}),signal,sourceCommandId);
  }
  override async compactIfNeeded(_agent?:unknown,_trigger?:unknown,signal?:AbortSignal): Promise<null> {signal?.throwIfAborted();return null;}
  protected override async summarize(_input: unknown, agent: {session:Session}, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const value=this.pending.get(agent.session);
    if(!value&&this.manual.has(agent.session)){
      const outcome=await summarizeWithPtlRetry(narrowed=>super.summarize(narrowed,agent,signal),_input);
      if(outcome.ok)return outcome.value;
      throw new ForgeContextError('BUDGET_EXCEEDED','原生摘要超过模型窗口，无法继续按完整回合缩窄',{nextAction:'narrow-range'});
    }
    if (!value) throw new ForgeContextError('ENGINE_UNAVAILABLE','No reviewed summary',{nextAction:'report-to-user'});
    this.pending.delete(agent.session);
    return value;
  }
}
