// Read-only diagnostics. Prints only preset identities and context-tool results.
process.env.DSH_ASAR_DSH='D:/DSH/DSH Desktop/resources/app';
const {readSessionLog}=require('../scripts/lib/session-log.cjs');
(async()=>{
 const s=await readSessionLog(process.argv[2]);
 console.log(JSON.stringify({decode:s.decode,headerPreset:s.header?.agentPreset,eventCount:s.events.length}));
 for(const e of s.events)if(e.type==='agent-preset/selected')console.log(JSON.stringify({type:e.type,seq:e.seq,data:e.data}));
 const calls=s.events.filter(e=>e.type==='tool/call'&&e.data.name==='forge_context').slice(-8);
 for(const call of calls){const result=s.events.find(e=>e.type==='tool/result'&&(e.data.message?.toolCallId===call.data.callId||e.data.message?.source?.callId===call.data.callId));
  console.log(JSON.stringify({seq:call.seq,action:call.data.arguments?.action,result:call.data.arguments?.action==='status'?result?.data.message?.content:result?.data.message?.isError?result.data.message.content:null}));
 }
})().catch(e=>{console.error(e);process.exitCode=1});
