import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
export interface SummaryEvidenceRef {
  readonly taskId?:number; readonly path?:string; readonly contentHash?:string;
  readonly validity:'current'|'expired'|'unhashed'|'unreadable'|'declared'; readonly detail?:string;
  readonly verification?:{readonly method:'sha256';readonly checkedAt:string;readonly size:number;readonly mtimeMs:number;readonly actualHash:string};
}

/** File-byte verification only: never promotes a file into proof of task completion. */
export function verifyEvidenceRefs(refs: readonly SummaryEvidenceRef[], root?: string, signal?: AbortSignal): SummaryEvidenceRef[] {
  return inspectFiles(refs, root, signal, false);
}

/** Explicit read-only fingerprint request. No shell, SQL, file content or history writes. */
export function fingerprintEvidence(paths: readonly string[], root?: string, signal?: AbortSignal): SummaryEvidenceRef[] {
  if (!Array.isArray(paths) || paths.length < 1 || paths.length > 64 || paths.some(p => typeof p !== 'string' || !p.trim() || p.length > 4096 || p.includes('\0')))
    throw Object.assign(new Error('paths 需要 1–64 个有效文件路径。'), {code:'INVALID_REQUEST'});
  return inspectFiles(paths.map(path => ({path, validity:'declared' as const})), root, signal, true);
}

function inspectFiles(refs: readonly SummaryEvidenceRef[], root: string | undefined, signal: AbortSignal | undefined, fingerprint: boolean): SummaryEvidenceRef[] {
  let scope: string | undefined;
  try { if (root && path.isAbsolute(root)) scope = fs.realpathSync(root); } catch { /* report unavailable per ref */ }
  let remaining = 32 * 1024 * 1024, files = 0;
  const inside = (file: string) => { const relative = path.relative(scope!, file); return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative); };
  return refs.map(ref => {
    signal?.throwIfAborted();
    const {verification: _old, ...base} = ref;
    const declared = (detail: string): SummaryEvidenceRef => ({...base, validity:'declared', detail});
    if (!ref.path || (!fingerprint && (!ref.contentHash || !/^[a-f0-9]{64}$/i.test(ref.contentHash)))) return declared('未提供可核验的文件路径与 SHA-256；保留为声明。可用 forge_context evidence 取得当前指纹。');
    if (!scope) return declared('宿主未提供可用工作目录，未执行文件核验。');
    let fd: number | undefined;
    try {
      const resolved = path.resolve(scope, ref.path);
      if (!inside(resolved)) return declared('路径超出本会话工作目录，未读取。');
      const real = fs.realpathSync(resolved);
      if (!inside(real)) return declared('链接目标超出本会话工作目录，未读取。');
      const before = fs.statSync(real);
      if (!before.isFile()) return {...base,validity:'unreadable',detail:'证据路径不是普通文件。'};
      if (before.size > 8*1024*1024 || before.size > remaining || files >= 64) return declared('本次核验预算不足（单文件 8 MiB / 总计 32 MiB / 64 文件），未读取。');
      fd = fs.openSync(real, 'r');
      const opened = fs.fstatSync(fd);
      if (fs.realpathSync(resolved)!==real || opened.ino!==before.ino || opened.size!==before.size || opened.mtimeMs!==before.mtimeMs) return {...base,validity:'expired',detail:'核验前文件发生变化，请重新计算哈希。'};
      const hash = createHash('sha256'), buffer = Buffer.alloc(Math.min(65536, Math.max(1,opened.size)));
      let read = 0;
      for (;;) {
        signal?.throwIfAborted();
        const count = fs.readSync(fd,buffer,0,Math.min(buffer.length,opened.size-read+1),null);
        if (!count) break;
        read += count;
        if (read > opened.size) return {...base,validity:'expired',detail:'核验时文件大小发生变化。'};
        hash.update(buffer.subarray(0,count));
      }
      files++;remaining-=read;
      const after=fs.fstatSync(fd),actualHash=hash.digest('hex');
      const named = fs.statSync(real);
      if (read!==opened.size || after.size!==opened.size || after.mtimeMs!==opened.mtimeMs || after.ctimeMs!==opened.ctimeMs || fs.realpathSync(resolved)!==real || named.ino!==opened.ino || named.dev!==opened.dev || named.size!==after.size || named.mtimeMs!==after.mtimeMs || named.ctimeMs!==after.ctimeMs) return {...base,validity:'expired',detail:'核验时文件发生变化，请重新核对。'};
      const matches = fingerprint || actualHash===ref.contentHash?.toLowerCase();
      return {...base,...(fingerprint?{contentHash:actualHash}:{}),validity:matches?'current':'expired',
        detail:fingerprint?'宿主取得当前文件 SHA-256；可放入 evidenceRefs，提交时会再次核对。不代表测试或验收通过。':matches?'宿主核对文件字节 SHA-256 一致；不代表测试或验收通过。':'文件 SHA-256 与提交值不一致。',
        verification:{method:'sha256',checkedAt:new Date().toISOString(),size:after.size,mtimeMs:after.mtimeMs,actualHash}};
    } catch (error) {
      if (signal?.aborted) throw error;
      return {...base,validity:'unreadable',detail:'宿主无法读取该证据文件。'};
    } finally { if (fd!==undefined) fs.closeSync(fd); }
  });
}
