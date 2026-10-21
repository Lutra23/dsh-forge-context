/**
 * CC05: `forge_blueprint` (§7.1) — outline / read / revise over the blueprint
 * Markdown, with the version vault §9 demands.
 *
 * The division of labour follows the module map:
 *
 *   * The ENGINE (Forge daemon) keeps the authoritative row in `pf_blueprints`
 *     and reads the file off disk (`documents.read` → full text + contentHash).
 *     This module never touches that database and never writes the file
 *     directly — revision application goes through a caller-supplied writer,
 *     so the engine's workspace rules stay intact (CC08 wires the writer).
 *   * THIS module owns parsing, the three-level view, the digest contract
 *     (§5 BlueprintDigest), and the version vault.
 *
 * ── Stable ids ──────────────────────────────────────────────────────────────
 *
 * §9: "精简后保留 workItemId 映射，不重新导入重复 Todo" and A20: "ID 保持".
 * The engine's own importer (`lib/workitems.cjs`) addresses a work item by the
 * TEXT of its table row (`| CC00 | … |`), never by row position, so a revision
 * that reorders rows is invisible to identity. This module parses the same
 * shape (id + title + dependencies + deliverable columns) and the guard
 * {@link revisionRefusals} proves the id SET survived; the probe cross-checks
 * both parsers against the same text so "compatible" is measured, not assumed.
 *
 * ── The three levels (§9) ────────────────────────────────────────────────────
 *
 *   1. executive summary — the document's own `## … 执行摘要` section when it
 *      has one, reported with its token size; never LLM-generated here.
 *   2. one work package — the table row plus its mentions, paged under a
 *      ~2000-token default budget; "不能为满足字数硬裁验收条件" is honoured by
 *      paging (a cut deliverable is a bug, a continued page is the contract).
 *   3. the full document — only with an explicit `view: 'full'`.
 *
 * ── Revision safety (§9, A19) ────────────────────────────────────────────────
 *
 * `expectedHash` is the optimistic lock: a mismatch with the CURRENT text is
 * `STALE_SNAPSHOT` and nothing is written — an external editor's changes are
 * never overwritten. The vault saves the old version (hash, reason, reference
 * mapping) BEFORE the writer runs; a writer failure keeps the original text
 * on disk (the writer's atomicity is the caller's contract) and marks the
 * saved version reverted rather than deleting the record — the attempt stays
 * auditable.
 *
 * Guarded content: deleting a work-item id, adding one, or letting a
 * deliverable text vanish are `PROTECTED_RANGE` refusals — those changes
 * belong to Forge replan, not to prose tidying (§9).
 */

import { createHash } from 'node:crypto';
import { approxTokens } from './history/read.js';
import { ForgeContextError } from './compaction/errors.js';

/** §9: the three view budgets, in tokens. Calibration, not law. */
export const SUMMARY_TOKEN_BUDGET = { min: 800, max: 1500 } as const;
export const WORK_PACKAGE_TOKEN_BUDGET = 2000;
export const DEFAULT_READ_BUDGET = 1200;

export interface BlueprintSection {
  /** `s<N>` from heading order — stable within one content hash. */
  readonly sectionId: string;
  readonly title: string;
  readonly level: number;
  readonly startLine: number;
  /** Exclusive; the next section's start, or the document end. */
  readonly endLine: number;
  readonly tokens: number;
}

export interface BlueprintWorkItem {
  readonly workItemId: string;
  readonly title: string;
  readonly dependencies: string;
  readonly deliverable: string;
  /** 1-based line of the table row; identity is the TEXT, this is a locator. */
  readonly rowLine: number;
}

export interface ParsedBlueprint {
  readonly sourceHash: string;
  readonly sections: readonly BlueprintSection[];
  readonly workItems: readonly BlueprintWorkItem[];
  readonly executiveSummary: { readonly sectionId: string; readonly text: string; readonly tokens: number } | null;
  readonly totalLines: number;
  readonly totalTokens: number;
}

const sha256 = (text: string): string => createHash('sha256').update(text.replace(/\r\n/g, '\n'), 'utf8').digest('hex');

/**
 * Parse a blueprint Markdown.
 *
 * Section ids are positional BY CONTENT HASH: `s3` means "the third heading in
 * the text whose hash is X", and every view carries the hash, so a stale id is
 * detectable rather than silently wrong. Work-item ids come from the table
 * text itself (A20: reorder-proof).
 */
export function parseBlueprint(markdown: string): ParsedBlueprint {
  const lines = String(markdown ?? '').split(/\r?\n/);
  const sourceHash = sha256(lines.join('\n'));

  const headings: { title: string; level: number; line: number }[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const match = /^(#{1,6})\s+(.*)$/.exec(lines[i] as string);
    if (match !== null) headings.push({ title: (match[2] as string).trim(), level: (match[1] as string).length, line: i });
  }

  const sections: BlueprintSection[] = headings.map((heading, index) => {
    const startLine = heading.line;
    const endLine = index + 1 < headings.length ? (headings[index + 1] as { line: number }).line : lines.length;
    const text = lines.slice(startLine, endLine).join('\n');
    return {
      sectionId: `s${index + 1}`,
      title: heading.title,
      level: heading.level,
      startLine,
      endLine,
      tokens: approxTokens(text),
    };
  });

  // Work items: the SAME header shape the engine's importer activates on
  // (lib/workitems.cjs: `| ID | 工作包 |` / `| 工作包 | 内容 |`). Anything else —
  // notably the acceptance matrix's `| ID | 场景 |` — must NOT activate, or
  // A19/A20 rows would masquerade as work packages in BOTH parsers.
  const workItems: BlueprintWorkItem[] = [];
  let active = false;
  let columns = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] as string;
    if (!line.startsWith('|')) { active = false; continue; }
    if (/^\|\s*(ID|工作包)\s*\|\s*(工作包|内容)\s*\|/i.test(line)) {
      active = true;
      columns = line.split('|').length - 2;
      continue;
    }
    if (!active) continue;
    const cells = line.split('|').slice(1, -1).map((cell) => cell.trim());
    if (cells.length < 2) continue;
    if (/^[\s:-]*$/.test(cells[0] ?? '')) continue; // separator row
    const id = cells[0] ?? '';
    if (!/^[A-Z]+\d+$/.test(id)) continue;
    workItems.push({
      workItemId: id,
      title: cells[1] ?? '',
      dependencies: cells[2] ?? '',
      deliverable: cells.slice(3).join(' | ').trim(),
      rowLine: i + 1,
    });
  }

  const summarySection = sections.find((section) => /执行摘要|executive summary/i.test(section.title));
  const executiveSummary = summarySection === undefined
    ? null
    : {
        sectionId: summarySection.sectionId,
        text: lines.slice(summarySection.startLine + 1, summarySection.endLine).join('\n').trim(),
        tokens: summarySection.tokens,
      };

  return {
    sourceHash,
    sections,
    workItems,
    executiveSummary,
    totalLines: lines.length,
    totalTokens: approxTokens(lines.join('\n')),
  };
}

// ── §5 BlueprintDigest ───────────────────────────────────────────────────────

export interface BlueprintDigest {
  readonly documentId: string;
  readonly sourceHash: string;
  /** Extracted summary text — never generated here; no model in this module. */
  readonly summaryText: string;
  /** workItemId → title, the stable index the design demands. */
  readonly workItemIndex: Readonly<Record<string, string>>;
  /** workItemId → sectionId of the table row (for `read` routing). */
  readonly refMapping: Readonly<Record<string, string>>;
  readonly generatedAt: string;
}

export function digestOf(documentId: string, markdown: string): BlueprintDigest {
  const parsed = parseBlueprint(markdown);
  const tableSection = parsed.sections.find((section) =>
    parsed.workItems.some((item) => item.rowLine > section.startLine && item.rowLine <= section.endLine));
  const refMapping: Record<string, string> = {};
  for (const item of parsed.workItems) {
    refMapping[item.workItemId] = tableSection === undefined ? '' : tableSection.sectionId;
  }
  const workItemIndex: Record<string, string> = {};
  for (const item of parsed.workItems) workItemIndex[item.workItemId] = item.title;
  return {
    documentId,
    sourceHash: parsed.sourceHash,
    summaryText: parsed.executiveSummary?.text ?? '',
    workItemIndex,
    refMapping,
    generatedAt: new Date().toISOString(),
  };
}

/** §9: a digest whose hash no longer matches is explicitly stale. */
export function digestStale(digest: BlueprintDigest, currentSourceHash: string): boolean {
  return digest.sourceHash !== currentSourceHash;
}

// ── §7.1 forge_blueprint outline ─────────────────────────────────────────────

export type Freshness = 'current' | 'stale' | 'unknown';

export interface BlueprintOutline {
  readonly documentId: string;
  readonly sourceHash: string;
  readonly freshness: Freshness;
  readonly digestSourceHash?: string;
  readonly executiveSummary: { readonly text: string; readonly tokens: number; readonly withinBudget: boolean } | null;
  readonly note?: string;
  readonly workItems: readonly { readonly workItemId: string; readonly title: string; readonly sectionId: string }[];
  readonly budgets: typeof SUMMARY_TOKEN_BUDGET & { readonly workPackage: number };
}

export function blueprintOutline(
  documentId: string,
  markdown: string,
  options: { readonly digest?: BlueprintDigest | null } = {},
): BlueprintOutline {
  const parsed = parseBlueprint(markdown);
  const freshness: Freshness = options.digest === undefined || options.digest === null
    ? 'unknown'
    : options.digest.sourceHash === parsed.sourceHash ? 'current' : 'stale';
  const tableSection = parsed.sections.find((section) =>
    parsed.workItems.some((item) => item.rowLine > section.startLine && item.rowLine <= section.endLine));
  return {
    documentId,
    sourceHash: parsed.sourceHash,
    freshness,
    ...(options.digest === undefined || options.digest === null ? {} : { digestSourceHash: options.digest.sourceHash }),
    executiveSummary: parsed.executiveSummary === null ? null : {
      text: parsed.executiveSummary.text,
      tokens: parsed.executiveSummary.tokens,
      withinBudget: parsed.executiveSummary.tokens >= SUMMARY_TOKEN_BUDGET.min
        && parsed.executiveSummary.tokens <= SUMMARY_TOKEN_BUDGET.max,
    },
    ...(parsed.executiveSummary === null ? { note: 'no executive-summary section; read sections explicitly' } : {}),
    workItems: parsed.workItems.map((item) => ({
      workItemId: item.workItemId,
      title: item.title,
      sectionId: tableSection === undefined ? '' : tableSection.sectionId,
    })),
    budgets: { ...SUMMARY_TOKEN_BUDGET, workPackage: WORK_PACKAGE_TOKEN_BUDGET },
  };
}

// ── §7.1 forge_blueprint read ────────────────────────────────────────────────

export interface BlueprintReadCursor {
  /** 0-based next line to read. */
  readonly line: number;
}

export interface BlueprintReadPage {
  readonly documentId: string;
  readonly sourceHash: string;
  readonly requested: string;
  readonly text: string;
  readonly tokens: number;
  readonly nextCursor: BlueprintReadCursor | null;
  readonly exhausted: boolean;
  readonly stopReason: 'exhausted' | 'token-budget';
  /** §9: the deliverable is never hard-cut; continuation goes via nextCursor. */
  readonly continuationHint?: string;
}

export interface BlueprintReadRequest {
  readonly workItemId?: string;
  readonly sectionId?: string;
  /** Explicit full-document read; §7.1 requires it to be deliberate. */
  readonly view?: 'full';
  readonly cursor?: BlueprintReadCursor | null;
  readonly budgetTokens?: number;
}

function pageOfLines(
  documentId: string,
  sourceHash: string,
  requested: string,
  lines: readonly string[],
  request: BlueprintReadRequest,
): BlueprintReadPage {
  const budget = request.budgetTokens ?? (request.workItemId !== undefined ? WORK_PACKAGE_TOKEN_BUDGET : DEFAULT_READ_BUDGET);
  const start = request.cursor?.line ?? 0;
  const out: string[] = [];
  let used = 0;
  let index = start;
  for (; index < lines.length; index += 1) {
    const line = lines[index] as string;
    const cost = approxTokens(line);
    if (out.length > 0 && used + cost > budget) break;
    out.push(line);
    used += cost;
  }
  const exhausted = index >= lines.length;
  return {
    documentId,
    sourceHash,
    requested,
    text: out.join('\n'),
    tokens: used,
    nextCursor: exhausted ? null : { line: index },
    exhausted,
    stopReason: exhausted ? 'exhausted' : 'token-budget',
    ...(exhausted ? {} : { continuationHint: `page ends at line ${index}; continue with nextCursor to read the rest — content is never truncated silently` }),
  };
}

/**
 * Read one selection of the blueprint, paged.
 *
 * `workItemId` routes to the table row AND every line mentioning the id
 * (mentions of other ids are excluded), so "当前工作包" carries its own
 * references; `sectionId` routes to one heading section; `view: 'full'` pages
 * the whole document. An unknown id is `INVALID_SPAN` — misrouting a read is
 * worse than refusing it.
 */
export function readBlueprint(documentId: string, markdown: string, request: BlueprintReadRequest): BlueprintReadPage {
  const parsed = parseBlueprint(markdown);
  const lines = String(markdown ?? '').split(/\r?\n/);

  if (request.workItemId !== undefined) {
    const item = parsed.workItems.find((candidate) => candidate.workItemId === request.workItemId);
    if (item === undefined) {
      throw new ForgeContextError('INVALID_SPAN', `no work item "${request.workItemId}" in this document`, {
        nextAction: 'refresh-candidates',
        detail: { documentId, knownIds: parsed.workItems.map((known) => known.workItemId) },
      });
    }
    const selected: number[] = [];
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] as string;
      if (line.includes(item.workItemId)) selected.push(i);
    }
    if (!selected.includes(item.rowLine - 1)) selected.push(item.rowLine - 1);
    selected.sort((a, b) => a - b);
    const start = request.cursor?.line ?? 0;
    const chosen = selected.filter((line) => line >= start);
    // Mentions far apart are joined with their line numbers so the reader can
    // tell "one package" from "accidental merge".
    const annotated = chosen.map((line) => ({ line, text: `${lines[line] as string}` }));
    const out: string[] = [];
    let used = 0;
    const budget = request.budgetTokens ?? WORK_PACKAGE_TOKEN_BUDGET;
    for (const entry of annotated) {
      const cost = approxTokens(entry.text);
      if (out.length > 0 && used + cost > budget) break;
      out.push(entry.text);
      used += cost;
    }
    const lastRead = out.length === 0 ? start : (annotated[out.length - 1]?.line ?? start) + 1;
    const exhausted = out.length >= annotated.length;
    return {
      documentId,
      sourceHash: parsed.sourceHash,
      requested: `workItem:${request.workItemId}`,
      text: out.join('\n'),
      tokens: used,
      nextCursor: exhausted ? null : { line: lastRead },
      exhausted,
      stopReason: exhausted ? 'exhausted' : 'token-budget',
      ...(exhausted ? {} : { continuationHint: 'more mentions follow; continue with nextCursor' }),
    };
  }

  if (request.view === 'full') {
    return pageOfLines(documentId, parsed.sourceHash, 'view:full', lines, request);
  }

  if (request.sectionId !== undefined) {
    const section = parsed.sections.find((candidate) => candidate.sectionId === request.sectionId);
    if (section === undefined) {
      throw new ForgeContextError('INVALID_SPAN', `no section "${request.sectionId}" in this document`, {
        nextAction: 'refresh-candidates',
        detail: { documentId, knownSections: parsed.sections.map((known) => known.sectionId) },
      });
    }
    const offset = request.cursor?.line ?? section.startLine;
    const slice = lines.slice(offset, section.endLine);
    const page = pageOfLines(documentId, parsed.sourceHash, `section:${request.sectionId}`, slice, {
      ...request,
      cursor: null,
    });
    // pageOfLines paged a zero-based slice; translate the cursor back.
    const consumed = page.nextCursor === null ? slice.length : page.nextCursor.line;
    return page.nextCursor === null
      ? page
      : { ...page, nextCursor: { line: offset + consumed } };
  }

  throw new ForgeContextError('INVALID_SPAN', 'read needs a workItemId, a sectionId, or an explicit view=full', {
    nextAction: 'report-to-user',
    detail: { documentId },
  });
}

// ── §7.1 forge_blueprint revise + the vault (§9) ─────────────────────────────

export interface RevisionRefusal {
  readonly check: string;
  readonly message: string;
}

/**
 * The prose-tidying boundary (§9): a revision may reorder, reword and move
 * completed process into a history section, but it may not add or remove a
 * work-item id, and every deliverable text must survive verbatim somewhere in
 * the new document (moving it is fine, weakening it is a replan matter).
 */
export function revisionRefusals(oldMarkdown: string, newMarkdown: string): readonly RevisionRefusal[] {
  const before = parseBlueprint(oldMarkdown);
  const after = parseBlueprint(newMarkdown);
  const refusals: RevisionRefusal[] = [];

  const beforeIds = new Set(before.workItems.map((item) => item.workItemId));
  const afterIds = new Set(after.workItems.map((item) => item.workItemId));
  const removed = [...beforeIds].filter((id) => !afterIds.has(id));
  const added = [...afterIds].filter((id) => !beforeIds.has(id));
  if (removed.length > 0) {
    refusals.push({
      check: 'work-item-ids-removed',
      message: `work items ${removed.join(', ')} vanished; removing work belongs to Forge replan, not prose tidying`,
    });
  }
  if (added.length > 0) {
    refusals.push({
      check: 'work-item-ids-added',
      message: `work items ${added.join(', ')} appeared; adding work belongs to Forge replan`,
    });
  }

  const newText = String(newMarkdown ?? '');
  for (const item of before.workItems) {
    if (item.deliverable.length === 0) continue;
    if (!newText.includes(item.deliverable)) {
      refusals.push({
        check: `deliverable-lost:${item.workItemId}`,
        message: `the acceptance text of ${item.workItemId} no longer appears verbatim; move it (e.g. into a history section) instead of dropping or rewording it`,
      });
    }
  }

  return refusals;
}

export interface VersionRecord {
  readonly versionId: string;
  readonly documentId: string;
  readonly hash: string;
  readonly markdown: string;
  readonly reason: string;
  readonly savedAt: string;
  readonly reverted: boolean;
}

export interface RevisionPlan {
  readonly documentId: string;
  readonly expectedHash: string;
  readonly newSourceHash: string;
  readonly newMarkdown: string;
  readonly reason: string;
  readonly refMapping: Readonly<Record<string, string>>;
  readonly refusals: readonly RevisionRefusal[];
}

export interface VaultWriter {
  /** Atomic replace of the document body. Throwing keeps the original. */
  write(documentId: string, markdown: string): Promise<void> | void;
}

/**
 * The blueprint version vault (§9): old versions survive revisions, with the
 * reason and the reference mapping; a failed write keeps the original text on
 * disk and marks the saved version reverted (the attempt stays auditable).
 */
export class BlueprintVault {
  private readonly versionsByDoc = new Map<string, VersionRecord[]>();

  /**
   * Plan a revision: optimistic-lock against the CURRENT text, then guard.
   *
   * @throws `STALE_SNAPSHOT` when `expectedHash` does not match — the external
   *   editor's changes are never overwritten (A19).
   * @throws `PROTECTED_RANGE` when the guard refuses; details carry the checks.
   */
  plan(documentId: string, currentMarkdown: string, expectedHash: string, revisedMarkdown: string, reason: string): RevisionPlan {
    const currentHash = sha256(String(currentMarkdown ?? ''));
    if (currentHash !== expectedHash) {
      throw new ForgeContextError('STALE_SNAPSHOT', 'the document changed since it was read; refusing to overwrite', {
        nextAction: 'refresh-candidates',
        detail: { documentId, expectedHash, currentHash },
      });
    }
    const refusals = revisionRefusals(String(currentMarkdown ?? ''), String(revisedMarkdown ?? ''));
    if (refusals.length > 0) {
      throw new ForgeContextError('PROTECTED_RANGE', 'the revision steps outside prose tidying; use Forge replan for scope changes', {
        nextAction: 'report-to-user',
        detail: { documentId, refusals },
      });
    }
    const digest = digestOf(documentId, String(revisedMarkdown ?? ''));
    return {
      documentId,
      expectedHash,
      newSourceHash: digest.sourceHash,
      newMarkdown: String(revisedMarkdown ?? ''),
      reason,
      refMapping: digest.refMapping,
      refusals: [],
    };
  }

  /**
   * Apply a planned revision: save the old version first, then write, then
   * commit. A writer failure marks the saved version `reverted` — §9's
   * "失败保留原文" — and rethrows so the caller sees the failure.
   */
  async commit(plan: RevisionPlan, currentMarkdown: string, writer: VaultWriter): Promise<VersionRecord> {
    // `plan` checked the hash when it was created, but the caller may have
    // waited (or an editor may have written) before commit. Re-check at the
    // write boundary: otherwise commit silently overwrites that edit.
    const currentHash = sha256(String(currentMarkdown ?? ''));
    if (currentHash !== plan.expectedHash) {
      throw new ForgeContextError('STALE_SNAPSHOT', 'the document changed between plan and commit; refusing to overwrite', {
        nextAction: 'refresh-candidates',
        detail: { documentId: plan.documentId, expectedHash: plan.expectedHash, currentHash },
      });
    }
    const saved: VersionRecord = {
      versionId: `v${(this.versionsByDoc.get(plan.documentId)?.length ?? 0) + 1}`,
      documentId: plan.documentId,
      hash: sha256(String(currentMarkdown ?? '')),
      markdown: String(currentMarkdown ?? ''),
      reason: plan.reason,
      savedAt: new Date().toISOString(),
      reverted: false,
    };
    const list = this.versionsByDoc.get(plan.documentId) ?? [];
    list.push(saved);
    this.versionsByDoc.set(plan.documentId, list);
    try {
      await writer.write(plan.documentId, plan.newMarkdown);
    } catch (error) {
      const index = list.indexOf(saved);
      if (index >= 0) list[index] = { ...saved, reverted: true };
      throw error;
    }
    return saved;
  }

  versions(documentId: string): readonly VersionRecord[] {
    return [...(this.versionsByDoc.get(documentId) ?? [])];
  }
}

export function createBlueprintVault(): BlueprintVault {
  return new BlueprintVault();
}
