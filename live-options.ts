import {readFileSync,statSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import type {NoteRoute,StageNoteOptions} from './sidecar-note.js';

const DEFAULT_CONFIG_PATH=join(homedir(),'.dsh','forge-context-livefold.config.json');
interface ConfigCacheEntry{readonly mtimeMs:number;readonly size:number;readonly value:Record<string,unknown>}
const configCache=new Map<string,ConfigCacheEntry>();

/**
 * Parse one JSON object with a stat-keyed cache. A changed file is re-read on
 * the next call; failed stat/read/parse evicts the previous snapshot.
 */
export function readCachedConfigFile(path:string=process.env.DSH_FORGE_LIVE_FOLD_CONFIG??DEFAULT_CONFIG_PATH):Record<string,unknown>|undefined{
 let stat:ReturnType<typeof statSync>;
 try{stat=statSync(path);}catch{configCache.delete(path);return undefined;}
 const cached=configCache.get(path);
 if(cached!==undefined&&cached.mtimeMs===stat.mtimeMs&&cached.size===stat.size)return cached.value;
 let parsed:unknown;
 try{parsed=JSON.parse(readFileSync(path,'utf8'));}catch{configCache.delete(path);return undefined;}
 if(parsed===null||typeof parsed!=='object'||Array.isArray(parsed)){configCache.delete(path);return undefined;}
 const value=parsed as Record<string,unknown>;
 configCache.set(path,{mtimeMs:stat.mtimeMs,size:stat.size,value});
 return value;
}

const record=(v:unknown):Record<string,unknown>=>v!==null&&typeof v==='object'&&!Array.isArray(v)?v as Record<string,unknown>:{};
const unwrap=(v:unknown)=>{const r=record(v);return r.liveFold!==null&&typeof r.liveFold==='object'?record(r.liveFold):r;};
export interface LiveOptions {enabled:boolean;mode:'commit'|'shadow';completedTurns:boolean;minBellyTokens:number;maxFoldsPerIdle:number;logPath:string;diaryHold:boolean;stageNote:StageNoteOptions & {route?:NoteRoute}}
export function resolveLiveFoldOptions(config?:unknown,path=process.env.DSH_FORGE_LIVE_FOLD_CONFIG??DEFAULT_CONFIG_PATH):LiveOptions{
 const override=path?unwrap(readCachedConfigFile(path)):{};
 const opts={...unwrap(config),...override},n=record(opts.stageNote),route=record(n.route),fallback=record(n.fallbackRoute);
 const positive=(v:unknown,fallback:number)=>typeof v==='number'&&Number.isFinite(v)&&v>0?v:fallback;
 const integer=(v:unknown,fallback:number,max:number)=>typeof v==='number'&&Number.isSafeInteger(v)&&v>0&&v<=max?v:fallback;
 const toRoute=(r:Record<string,unknown>)=>typeof r.provider==='string'&&r.provider.trim()&&typeof r.model==='string'&&r.model.trim()?{provider:r.provider.trim(),model:r.model.trim()}:undefined;
 const primaryRoute=toRoute(route),fallbackRoute=toRoute(fallback);
 return {enabled:opts.enabled===true,mode:opts.mode==='commit'?'commit':'shadow',completedTurns:opts.completedTurns===true,minBellyTokens:positive(opts.minBellyTokens,4000),maxFoldsPerIdle:positive(opts.maxFoldsPerIdle,3),logPath:typeof opts.logPath==='string'&&opts.logPath?opts.logPath:join(homedir(),'.dsh','forge-context-livefold.jsonl'),diaryHold:opts.diaryHold!==false,stageNote:{enabled:n.enabled===true,timeoutMs:integer(n.timeoutMs,5000,120000),maxInputChars:integer(n.maxInputChars,200000,1000000),maxOutputTokens:integer(n.maxOutputTokens,4096,32768),maxNoteChars:integer(n.maxNoteChars,1600,16000),...(typeof n.reasoningEffort==='string'&&n.reasoningEffort.trim()?{reasoningEffort:n.reasoningEffort.trim()}:{}),...(typeof n.diary==='boolean'?{diary:n.diary}:{}),...(primaryRoute?{route:primaryRoute}:{}),...(fallbackRoute?{fallbackRoute}:{})}};
}
