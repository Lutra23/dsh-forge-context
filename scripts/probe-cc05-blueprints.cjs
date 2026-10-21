// CC05 probe: forge_blueprint reading, revision, and the version vault.
//
// Acceptance rows owned by this work package:
//
//   A19  concurrent edit — a revision planned against a stale expectedHash is
//        refused (STALE_SNAPSHOT) and the external editor's text is never
//        overwritten; the vault keeps the old version queryable; a failed
//        write keeps the original text and marks the attempt reverted.
//   A20  restructure — work-item ids survive reordering (content addressing,
//        cross-checked against the ENGINE's own parser, not just ours), a
//        digest built from the old text reports stale against the new one,
//        and no re-import happens (pure functions; and the guard refuses id
//        add/remove, which is what "不重复导入或重置 Todo" rests on).
//
// The engine parser is required directly from the forge repo (lib/workitems.cjs)
// so "both parsers agree" is a measurement, not an assumption.
//
//   node scripts/run-probe.mjs cc05-blueprints
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { seamDir } = require('./lib/kernel.cjs');

const OUT = path.join(__dirname, 'out');
const PKG_ROOT = require('./lib/probe-copy.cjs').createProbeCopy(path.join(__dirname, '..'));
const ENGINE_WORKITEMS = 'C:/Users/szou5/Desktop/code/work/dsh-project-forge/lib/workitems.cjs';
const report = { generatedAt: new Date().toISOString(), steps: [], cases: {} };

function record(step, fn) {
  try {
    const value = fn();
    report.steps.push({ step, ok: true, note: value === undefined ? undefined : String(value).slice(0, 300) });
    return { ok: true, value };
  } catch (err) {
    report.steps.push({ step, ok: false, error: String((err && err.message) || err).slice(0, 400) });
    return { ok: false, error: err };
  }
}

function ensureShim(pkg) {
  const dir = path.join(PKG_ROOT, 'node_modules', '@deepseek-ai', pkg);
  const url = pathToFileURL(seamDir(pkg) + '/lib/index.js').href;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: `@deepseek-ai/${pkg}`, version: '0.0.0-probe-shim', type: 'module', main: 'index.js',
  }, null, 2));
  fs.writeFileSync(path.join(dir, 'index.js'),
    `export * from ${JSON.stringify(url)};\nexport { default } from ${JSON.stringify(url)};\n`);
}

/** A blueprint-shaped fixture: summary section, prose with CC01 mentions, the
 *  work-package table, and an acceptance matrix whose `| ID | 场景 |` header
 *  must NOT activate a work-item parser. */
function makeBlueprint() {
  const summary = [
    '让文档跟随真实进度分层：第一级给执行摘要，第二级给当前工作包，第三级按需读全文。',
    '工作包的身份是表格文本本身，不是位置；重排不改变身份，验收条件必须原样存活。',
    '修订走乐观锁：先核对哈希，保存旧版，再原子替换正文；失败保留原文。',
  ].join('\n');
  const prose = [
    '范围：本次交付分层读取与版本管理。CC01 的事务在压缩章节展开，这里只引用。',
    '模块职责：解析器无状态，读取不触发改动，修订经守门后才落盘。',
    '执行摘要预算由 outline 报告，读取预算由分页保证，验收条件永不硬截断。',
  ].join('\n');
  return [
    '# 合成施工图：probe-cc05',
    '',
    '日期：2026-10-08',
    '',
    '## 1. 执行摘要',
    '',
    summary,
    '',
    '## 2. 范围与职责',
    '',
    prose,
    '',
    '## 12. 文件布局与工作包',
    '',
    '| ID | 工作包 | 依赖 | 产物及完成条件 |',
    '| --- | --- | --- | --- |',
    '| CC00 | 锁定宿主接口与上游来源 | 无 | 能力/作用域/构建清单与探针通过；定下唯一提交路径 |',
    '| CC01 | 实现可恢复单块压缩事务 | CC00 | 精确范围、工具配对、取消、幂等、flush；A01–A05/A17 通过 |',
    '| CC02 | 实现 Forge/Memo 状态适配和保护 | CC00 | 快照契约、capability、阶段索引；A06–A10/A18/A23 通过 |',
    '| CC05 | 实现施工图分层读取与精简版本 | CC02 | forge_blueprint、版本库、稳定 ID、摘要失效；A19–A20 通过 |',
    '',
    '## 13. 验收矩阵',
    '',
    '| ID | 场景 | 必须观察到的结果 |',
    '| --- | --- | --- |',
    '| A19 | 文档精简与外部同时编辑 | expectedHash 冲突拒绝，不覆盖他人修改，旧版可查 |',
    '| A20 | 文档改版、重排、摘要陈旧 | ID 保持、stale 明确，不重复导入或重置 Todo |',
    '',
  ].join('\n');
}

/** A20's restructure: the work-package table rows are reordered AND CC00/CC01
 *  move into a trailing history section; a fresh prose section is inserted. */
function makeRestructured() {
  return [
    '# 合成施工图：probe-cc05（v2 重排版）',
    '',
    '## 1. 执行摘要',
    '',
    '文档改为按状态分区：进行中的工作包在前，已完成阶段移入历史。',
    '',
    '## 2. 范围与职责',
    '',
    '范围不变。解析器无状态，修订经守门后才落盘。',
    '',
    '## 12. 文件布局与工作包',
    '',
    '| ID | 工作包 | 依赖 | 产物及完成条件 |',
    '| --- | --- | --- | --- |',
    '| CC05 | 实现施工图分层读取与精简版本 | CC02 | forge_blueprint、版本库、稳定 ID、摘要失效；A19–A20 通过 |',
    '| CC02 | 实现 Forge/Memo 状态适配和保护 | CC00 | 快照契约、capability、阶段索引；A06–A10/A18/A23 通过 |',
    '',
    '## 13. 验收矩阵',
    '',
    '| ID | 场景 | 必须观察到的结果 |',
    '| --- | --- | --- |',
    '| A19 | 文档精简与外部同时编辑 | expectedHash 冲突拒绝，不覆盖他人修改，旧版可查 |',
    '| A20 | 文档改版、重排、摘要陈旧 | ID 保持、stale 明确，不重复导入或重置 Todo |',
    '',
    '## 14. 历史工作包',
    '',
    '以下阶段已验收，过程记录移入本节；表格行保持原样以维持身份与验收可追溯。',
    '',
    '| ID | 工作包 | 依赖 | 产物及完成条件 |',
    '| --- | --- | --- | --- |',
    '| CC00 | 锁定宿主接口与上游来源 | 无 | 能力/作用域/构建清单与探针通过；定下唯一提交路径 |',
    '| CC01 | 实现可恢复单块压缩事务 | CC00 | 精确范围、工具配对、取消、幂等、flush；A01–A05/A17 通过 |',
    '',
  ].join('\n');
}

(async () => {
  for (const pkg of ['dsh-compaction', 'dsh-compaction-basic']) ensureShim(pkg);
  const mod = await import(pathToFileURL(path.join(PKG_ROOT, 'dist', 'index.js')).href);
  report.exports = Object.keys(mod).sort();

  const { workItems: engineWorkItems } = require(ENGINE_WORKITEMS);
  const DOC = 'doc-probe-cc05';

  // ── baseline: outline ─────────────────────────────────────────────────────
  const md = makeBlueprint();
  const outline = record('outline: baseline', () => mod.blueprintOutline(DOC, md)).value;
  report.cases.outline = {
    freshnessNoDigest: outline.freshness,
    summaryTokens: outline.executiveSummary && outline.executiveSummary.tokens,
    workItems: outline.workItems.map((w) => w.workItemId),
    budgets: outline.budgets,
  };
  if (outline.freshness !== 'unknown') throw new Error('freshness without a digest must be unknown');
  if (outline.workItems.map((w) => w.workItemId).join(',') !== 'CC00,CC01,CC02,CC05') {
    throw new Error(`work items wrong or polluted by the acceptance matrix: ${JSON.stringify(outline.workItems)}`);
  }
  if (outline.executiveSummary === null) throw new Error('fixture summary section not found');

  // ── read: routing and paging ──────────────────────────────────────────────
  {
    const row = record('read: workItem CC01', () => mod.readBlueprint(DOC, md, { workItemId: 'CC01' })).value;
    if (!row.text.includes('| CC01 | 实现可恢复单块压缩事务 |')) throw new Error('workItem read misses its table row');
    if (!row.text.includes('CC01 的事务在压缩章节展开')) throw new Error('workItem read misses prose mentions');
    if (!row.exhausted && row.nextCursor === null) throw new Error('inconsistent paging state');

    // Small budget: page until exhausted; the reassembled text must contain the
    // FULL deliverable — §9's "不能为满足字数硬裁验收条件".
    let cursor = null, joined = '', pages = 0;
    do {
      const page = mod.readBlueprint(DOC, md, { workItemId: 'CC01', budgetTokens: 40, cursor });
      joined += page.text + '\n';
      cursor = page.nextCursor;
      pages += 1;
      if (pages > 50) throw new Error('paging did not terminate');
    } while (cursor !== null);
    if (!joined.includes('A01–A05/A17 通过')) throw new Error('paged read lost part of the deliverable text');
    report.cases.read = { cc01Pages: pages, cc01TokensFirst: row.tokens, deliverableSurvivedPaging: true };

    const summarySectionId = mod.parseBlueprint(md).sections.find((s) => /执行摘要|executive summary/i.test(s.title))?.sectionId ?? 's2';
    const section = record('read: section summary', () => mod.readBlueprint(DOC, md, { sectionId: summarySectionId })).value;
    if (!section.text.includes('让文档跟随真实进度分层')) throw new Error('section read returned the wrong section');

    const full = record('read: view=full page1', () => mod.readBlueprint(DOC, md, { view: 'full', budgetTokens: 60 })).value;
    if (full.exhausted) throw new Error('full-document read exhausted in one small-budget page');
    if (!full.continuationHint) throw new Error('full read page missing the continuation hint');

    const bad = record('read: unknown id refuses', () => {
      try { mod.readBlueprint(DOC, md, { workItemId: 'CC99' }); return { code: null }; }
      catch (err) { return { code: err.code }; }
    }).value;
    if (bad.code !== 'INVALID_SPAN') throw new Error(`unknown id not refused: ${JSON.stringify(bad)}`);
    report.cases.read.unknownId = bad.code;
  }

  // ── A19: expectedHash conflict, vault, failed write ───────────────────────
  {
    const vault = mod.createBlueprintVault();
    const hashBefore = mod.parseBlueprint(md).sourceHash;
    const externallyEdited = `${md}\n<!-- an external editor appended this after the reader saw hashBefore -->\n`;
    const revised = makeRestructured();

    const conflict = record('a19: stale expectedHash refused', () => {
      try { vault.plan(DOC, externallyEdited, hashBefore, revised, 'tidy prose'); return { code: null }; }
      catch (err) {
        return { code: err.code, expected: err.detail && err.detail.expectedHash, current: err.detail && err.detail.currentHash };
      }
    }).value;
    if (conflict.code !== 'STALE_SNAPSHOT') throw new Error(`conflict not refused: ${JSON.stringify(conflict)}`);
    if (conflict.expected === conflict.current) throw new Error('refusal detail does not distinguish the hashes');

    // Clean commit: old version saved and queryable.
    const writes = [];
    const writer = { write: async (docId, text) => { writes.push({ docId, text }); } };
    const plan = record('a19: plan clean revision', () => vault.plan(DOC, md, hashBefore, revised, 'move finished stages into history')).value;
    const saved = await record('a19: commit', () => vault.commit(plan, md, writer)).value;
    const versions = vault.versions(DOC);
    if (writes.length !== 1 || writes[0].text !== revised) throw new Error('writer did not receive exactly the revised text');
    if (versions.length !== 1 || versions[0].hash !== hashBefore || versions[0].reverted) throw new Error('old version not saved cleanly');
    if (saved.versionId !== 'v1' || !saved.reason.includes('history')) throw new Error('version record malformed');

    // Failed write: original kept, attempt marked reverted.
    const vault2 = mod.createBlueprintVault();
    const plan2 = vault2.plan(DOC, md, hashBefore, revised, 'second attempt');
    let writeThrew = false;
    try {
      await vault2.commit(plan2, md, { write: async () => { throw new Error('disk full'); } });
    } catch { writeThrew = true; }
    const versions2 = vault2.versions(DOC);
    if (!writeThrew) throw new Error('writer failure was swallowed');
    if (versions2.length !== 1 || !versions2[0].reverted) throw new Error('failed attempt not marked reverted');

    report.cases.a19 = {
      conflict: { code: conflict.code, hashesDiffer: conflict.expected !== conflict.current },
      cleanCommit: { versions: versions.length, savedHash: saved.hash, reason: saved.reason },
      failedWrite: { threw: writeThrew, reverted: versions2[0] && versions2[0].reverted },
    };
  }

  // ── A20: ids survive restructure, digest goes stale, parsers agree ────────
  {
    const reordered = makeRestructured();
    const beforeIds = mod.parseBlueprint(md).workItems.map((w) => w.workItemId).sort();
    const afterIds = mod.parseBlueprint(reordered).workItems.map((w) => w.workItemId).sort();
    if (beforeIds.join(',') !== afterIds.join(',')) {
      throw new Error(`ids did not survive restructure: ${beforeIds} -> ${afterIds}`);
    }

    const digestOld = mod.digestOf(DOC, md);
    const fresh = mod.blueprintOutline(DOC, reordered, { digest: digestOld });
    if (fresh.freshness !== 'stale') throw new Error(`digest should be stale after restructure, got ${fresh.freshness}`);
    if (!mod.digestStale(digestOld, mod.parseBlueprint(reordered).sourceHash)) throw new Error('digestStale disagrees with outline');

    // Cross-parser: the ENGINE's importer sees the same id set on both texts.
    for (const [name, text] of [['original', md], ['restructured', reordered]]) {
      const engineIds = [...engineWorkItems(text).keys()].sort();
      const ours = mod.parseBlueprint(text).workItems.map((w) => w.workItemId).sort();
      if (engineIds.join(',') !== ours.join(',')) {
        throw new Error(`parser disagreement on ${name}: engine=[${engineIds}] ours=[${ours}]`);
      }
    }

    // Guard negatives: removing, adding, or rewording acceptance are refusals.
    const removeOne = reordered.replace('| CC01 | 实现可恢复单块压缩事务 | CC00 | 精确范围、工具配对、取消、幂等、flush；A01–A05/A17 通过 |\n', '');
    const guardRemove = record('a20: guard refuses id removal', () => {
      try { mod.createBlueprintVault().plan(DOC, md, mod.parseBlueprint(md).sourceHash, removeOne, 'drop CC01'); return { code: null }; }
      catch (err) { return { code: err.code, checks: (err.detail && err.detail.refusals || []).map((r) => r.check) }; }
    }).value;
    if (guardRemove.code !== 'PROTECTED_RANGE' || !guardRemove.checks.includes('work-item-ids-removed')) {
      throw new Error(`id removal not guarded: ${JSON.stringify(guardRemove)}`);
    }

    const reworded = makeRestructured().replace('A19–A20 通过 |', 'A19–A20 全数达标 |');
    const guardReword = record('a20: guard refuses deliverable rewording', () => {
      try { mod.createBlueprintVault().plan(DOC, md, mod.parseBlueprint(md).sourceHash, reworded, 'reword acceptance'); return { code: null }; }
      catch (err) { return { code: err.code, checks: (err.detail && err.detail.refusals || []).map((r) => r.check) }; }
    }).value;
    if (guardReword.code !== 'PROTECTED_RANGE' || !guardReword.checks.some((c) => String(c).startsWith('deliverable-lost'))) {
      throw new Error(`deliverable rewording not guarded: ${JSON.stringify(guardReword)}`);
    }

    const withNew = makeRestructured().replace(
      '| CC05 | 实现施工图分层读取与精简版本 | CC02 | forge_blueprint、版本库、稳定 ID、摘要失效；A19–A20 通过 |',
      '| CC05 | 实现施工图分层读取与精简版本 | CC02 | forge_blueprint、版本库、稳定 ID、摘要失效；A19–A20 通过 |\n| CC99 | 未经 replan 的新增 | 无 | 越权新增 |',
    );
    const guardAdd = record('a20: guard refuses id addition', () => {
      try { mod.createBlueprintVault().plan(DOC, md, mod.parseBlueprint(md).sourceHash, withNew, 'add CC99'); return { code: null }; }
      catch (err) { return { code: err.code, checks: (err.detail && err.detail.refusals || []).map((r) => r.check) }; }
    }).value;
    if (guardAdd.code !== 'PROTECTED_RANGE' || !guardAdd.checks.includes('work-item-ids-added')) {
      throw new Error(`id addition not guarded: ${JSON.stringify(guardAdd)}`);
    }

    report.cases.a20 = {
      idsPreserved: true,
      freshnessAfterRestructure: fresh.freshness,
      engineParserAgrees: true,
      guards: { removed: guardRemove.checks, reworded: guardReword.checks, added: guardAdd.checks },
    };
  }

  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'probe-cc05-blueprints.json'), JSON.stringify(report, null, 2));
  const failed = report.steps.filter((s) => !s.ok);
  console.log('── CC05 forge_blueprint probe ──');
  console.log(`steps    : ${report.steps.length - failed.length}/${report.steps.length} ok`);
  for (const [name, value] of Object.entries(report.cases)) console.log(`${name.padEnd(16)}: ${JSON.stringify(value).slice(0, 220)}`);
  console.log(`report → scripts/out/probe-cc05-blueprints.json`);
  if (failed.length > 0) process.exit(1);
})().catch((err) => {
  try {
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(path.join(OUT, 'probe-cc05-blueprints.json'), JSON.stringify(report, null, 2));
  } catch { /* the exit code stays the signal */ }
  console.error(`probe failed: ${err && err.stack ? err.stack.split('\n').slice(0, 6).join('\n') : err}`);
  process.exit(1);
});
