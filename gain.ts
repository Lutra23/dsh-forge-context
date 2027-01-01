import {approxTokens} from './history/read.js';
export const MIN_GAIN_RATIO=0.15, MIN_GAIN_TOKENS=256;
export function estimateGain(spanTokens:number,text:string,prunableTokens=0){
 const summaryTokens=approxTokens(text),reclaimed=spanTokens-summaryTokens,ratio=spanTokens>0?reclaimed/spanTokens:0;
 const valueVerdict=ratio>=0.6?'good':ratio>=0.35?'marginal':'poor';
 return {tokenSource:'plugin-text-estimate' as const,meaning:'同口径可见正文估算，不代表宿主实测或语义完整。',spanTokens,summaryTokens,reclaimed,ratio,passes:reclaimed>MIN_GAIN_TOKENS&&ratio>=MIN_GAIN_RATIO,valueVerdict,...(prunableTokens>0?{prunableTokens,prunableAvailable:true}:{}),...(valueVerdict==='good'?{}:{costNote:`摘要占原范围的 ${((1-ratio)*100).toFixed(0)}%。`})};
}
export type GainEstimate=ReturnType<typeof estimateGain>;
export function describeGainShortfall(gain:GainEstimate){
 const budget=Math.min(gain.spanTokens-MIN_GAIN_TOKENS-1,Math.floor(gain.spanTokens*(1-MIN_GAIN_RATIO)));
 return `摘要 ${gain.summaryTokens} tokens，原范围 ${gain.spanTokens}，净回收 ${gain.reclaimed}。${budget<0?'所选范围太小。':`通过收益门需要摘要不超过 ${budget} tokens。`}`;
}
