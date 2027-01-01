/**
 * Diary verdict: the single semantic judgement shared by the T1 stage note and
 * the T2 draft model.
 *
 * Both model paths are advisory only. A missing, malformed or ambiguous tail
 * block is `undefined` and callers must treat it as `worthy: false`; a diary
 * question may never block a compaction, a build or a test run.
 */

export interface DiaryVerdict {
  readonly worthy: boolean;
  readonly kind: 'dev' | 'life';
  readonly reason: string;
}

/** Prompt lines appended to both model-authored note/draft surfaces. */
export const DIARY_VERDICT_PROMPT_LINES: readonly string[] = [
  '【日记检视】正文写完后另起一行输出日记检视尾块，格式必须为：',
  '【日记检视】worthy: yes|no | kind: dev|life | reason: <一句具体理由，≤40字>',
  'worthy 只有在本阶段确实产生值得日后回看的工程或生活增量时才写 yes；日常寒暄、重复验证、机械流水写 no。kind 二选一，reason 必须具体且不超过 40 字。',
];

const MARKER = /(?:^|\r?\n)[ \t]*【日记检视】[ \t]*/g;
const WORTHY = /(?:^|[\s|｜,，;；])worthy\s*[:：]\s*(yes|no|true|false|是|否)(?=$|[\s|｜,，;；])/i;
const KIND = /(?:^|[\s|｜,，;；])kind\s*[:：]\s*(dev|life)(?=$|[\s|｜,，;；])/i;
const REASON = /(?:^|[\s|｜,，;；])reason\s*[:：]\s*([^\r\n|｜]+)/i;

const trimQuote = (value: string): string =>
  value.replace(/^[\s"'“”‘’「」『』]+|[\s"'“”‘’「」『』]+$/g, '').trim();

function readFields(section: string): DiaryVerdict | undefined {
  const worthyRaw = WORTHY.exec(section)?.[1]?.toLowerCase();
  const kindRaw = KIND.exec(section)?.[1]?.toLowerCase();
  const reason = trimQuote(REASON.exec(section)?.[1] ?? '');
  if (worthyRaw === undefined || kindRaw === undefined || reason === '') return undefined;
  const worthy = worthyRaw === 'yes' || worthyRaw === 'true' || worthyRaw === '是';
  if (!worthy && worthyRaw !== 'no' && worthyRaw !== 'false' && worthyRaw !== '否') return undefined;
  if (kindRaw !== 'dev' && kindRaw !== 'life') return undefined;
  return Object.freeze({ worthy, kind: kindRaw, reason });
}

/**
 * Split an optional trailing `【日记检视】` block from model output.
 *
 * The whole tail from the first marker is removed from `bodyText`; the last
 * marker supplies the verdict (a model that echoes the prompt earlier cannot
 * hide the real verdict written at the very end). Missing/invalid fields yield
 * `diaryVerdict: undefined` rather than an exception.
 */
export function parseDiaryVerdictSection(raw: string): {
  readonly bodyText: string;
  readonly diaryVerdict?: DiaryVerdict;
} {
  if (typeof raw !== 'string') return { bodyText: '' };
  const normalized = raw.replace(/\r\n?/g, '\n');
  MARKER.lastIndex = 0;
  const markers: RegExpExecArray[] = [];
  for (let match = MARKER.exec(normalized); match !== null; match = MARKER.exec(normalized)) {
    markers.push(match);
  }
  if (markers.length === 0) return { bodyText: normalized.trim() };
  const first = markers[0] as RegExpExecArray;
  const last = markers[markers.length - 1] as RegExpExecArray;
  const bodyText = normalized.slice(0, first.index).trim();
  const section = normalized.slice(last.index + last[0].length);
  const diaryVerdict = readFields(section);
  return { bodyText, ...(diaryVerdict === undefined ? {} : { diaryVerdict }) };
}

/** Format the cross-plugin reminder text; the message envelope is the caller's job. */
export function formatDiaryNudgeText(verdict: DiaryVerdict, tier: 'T1' | 'T2'): string {
  const reason = verdict.reason.replace(/\s+/g, ' ').trim().slice(0, 40);
  const kind = verdict.kind === 'dev' ? '工程' : '生活';
  const targetLibrary = verdict.kind === 'dev' ? '溟月的开发' : '溟月';
  const scope = tier === 'T1' ? '本阶段' : '本次上下文整理';
  return [
    '<system-reminder>',
    `【日记检视·${tier}】压缩模型判定${scope}值得记一条${kind}日记（kind: ${verdict.kind}；理由：${reason}）。`,
    '原始上下文已为您暂留至本回合结束前，不会中途抽换；可放心先 dailynote_read 核对旧档，再调用 dailynote_write 以 create 或 update 续写。',
    `目标库：${targetLibrary}（${verdict.kind}）。`,
    '若核对后确实没有新增量，可直接忽略本提醒；不要为凑数写入，也不要因此阻塞压缩、构建或验收。',
    '</system-reminder>',
  ].join('\n');
}
