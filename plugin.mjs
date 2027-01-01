import {ForgeCompactionEngine as Base} from './dist/engine.mjs';
import {attachLiveFold,resolveLiveFoldOptions,getSharedPanelService} from './dist/index.mjs';
import {createUserMessage} from '@deepseek-ai/dsh-llm';
export * from './dist/index.mjs';
const owned=new Set(['liveFold','stageNote','enabled','mode','minBellyTokens','maxFoldsPerIdle','logPath','traceBudgetTokens','completedTurns','diaryHold']);
export class ForgeCompactionEngine extends Base {
 manualState(session){return getSharedPanelService().automaticOf(session.id);}
 constructor(ctx,config){
  const native=Object.fromEntries(Object.entries(config??{}).filter(([k])=>!owned.has(k)));
  super(ctx,{...native,auto:false});
  ctx.on('session/disposed',s=>{if(s?.id)getSharedPanelService().releaseSession?.(s.id);});
  attachLiveFold(ctx,()=>resolveLiveFoldOptions(config),{sessions:{flush:s=>ctx.sessions.flush(s)},isModelTidyActive:s=>getSharedPanelService().automaticOf(s.id).active(),noteRuntime:{stream:opts=>{
    const llm=ctx.get('llm');if(!llm)throw new Error('stage-note runtime unavailable');
    return llm.stream({...opts,messages:opts.messages.map(m=>createUserMessage({content:[{type:'text',text:m.content}],source:{kind:'dsh-forge-stage-note'}}))});
  }}});
 }
}
export default ForgeCompactionEngine;
