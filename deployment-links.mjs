import {lstat,realpath,symlink,rename,unlink} from 'node:fs/promises';
import {resolve,dirname,join} from 'node:path';
import {randomUUID} from 'node:crypto';
/** Caller must quiesce consumers and persist matching manifest/lock separately. Never removes a target directory. */
export async function switchLinks(paths,from,to){
 const source=await realpath(from),dest=await realpath(to);
 if(source===dest||!(await lstat(dest)).isDirectory())throw Error('Invalid link targets');
 const rows=[];
 for(const p of paths){const link=join(await realpath(dirname(resolve(p))),resolve(p).split(/[\\/]/).at(-1));
  if(rows.some(r=>r.link.toLowerCase()===link.toLowerCase())||!(await lstat(link)).isSymbolicLink()||await realpath(link)!==source)throw Error(`Unexpected registration: ${link}`);
  const id=randomUUID();rows.push({link,old:link+'.previous-'+id,next:link+'.staged-'+id,staged:false,saved:false,installed:false});}
 if(rows.length!==2)throw Error('Expected exactly two consumer links');
 const check=async(p,target)=>{if(!(await lstat(p)).isSymbolicLink()||await realpath(p)!==target)throw Error(`Registration changed: ${p}`);};
 try{
  for(const r of rows){await symlink(dest,r.next,'junction');r.staged=true;await check(r.next,dest);}
  for(const r of rows){await check(r.link,source);await rename(r.link,r.old);r.saved=true;await rename(r.next,r.link);r.staged=false;r.installed=true;}
  for(const r of rows)await check(r.link,dest);
 }catch(error){const errors=[error];for(const r of [...rows].reverse()){try{if(r.installed){await check(r.link,dest);await unlink(r.link);}if(r.saved)await rename(r.old,r.link);if(r.staged){await check(r.next,dest);await unlink(r.next);}}catch(e){errors.push(e);}}if(errors.length>1)throw new AggregateError(errors,'Link rollback incomplete; inspect named paths');throw error;}
 for(const r of rows){await check(r.old,source);await unlink(r.old);}
 return rows.map(r=>r.link);
}
