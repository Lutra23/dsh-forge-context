/**
 * Forge 五入口的工具名契约。
 *
 * 2026-11 拆分后 forge 插件发布五个工具名：
 *   - `project_forge`：工程/任务管理 + Memory/Help/Version（仍带 `command`）
 *   - `forge_read`   ：ReadCode/Outline/FindSymbol/References/Trace/SearchHistory/GetNodeDiff
 *   - `forge_edit`   ：EditCode/ResolveEdit/CreateFile/RemoveFile/MoveFile/MoveCode/CopyCode/Rollback
 *   - `forge_eval`   ：EvalSymbol（唯一命令，参数里没有 `command`）
 *   - `forge_query`  ：ForgeQuery（只读 AST 聚合探针，唯一命令，参数里没有 `command`）
 *
 * 本包不能 import 另一个插件的实现，所以这里是一张字面量表；但**只允许在这一处**
 * 枚举工具名，其余模块一律调用 `isForgeTool` / `forgeCommandOf`。这样以后再改名
 * 只需改一张表，而不是在 11 个文件里找 `=== 'project_forge'`。
 *
 * 退役触发器：若 forge 侧发布机器可读的工具名/命令枚举（例如写进 manifest），
 * 用那份枚举替换这里的常量；测试会把每个名字钉住，静默改名会变红。
 */

export const FORGE_TOOL_NAMES = Object.freeze([
  'project_forge',
  'forge_read',
  'forge_edit',
  'forge_eval',
  'forge_query',
] as const);

// Display literal query targets only; never evaluate or reproduce the script.
export function forgeQueryTarget(code: unknown): string {
  if (typeof code !== 'string') return '';
  const targets = new Set<string>();
  for (const hit of code.matchAll(/\bq\.(read|outline|files|search|refs|symbols)\s*\(\s*(?:\{\s*(?:name|glob)\s*:\s*)?(['"])([^'"\r\n]+)\2\s*(?=[,})])/g)) targets.add(`${hit[1]}:${hit[3]}`);
  const label = [...targets].join(', ').replace(/\s+/g, ' ');
  return label.length > 80 ? label.slice(0,79)+'…' : label;
}

export type ForgeToolName = (typeof FORGE_TOOL_NAMES)[number];

const FORGE_TOOL_SET: ReadonlySet<string> = new Set(FORGE_TOOL_NAMES);

/** 是否为 forge 五入口之一。非字符串一律 false（工具名缺失时不要猜）。 */
export function isForgeTool(name: unknown): boolean {
  return typeof name === 'string' && FORGE_TOOL_SET.has(name);
}

/**
 * 取 forge 调用的规范子命令名。
 * `forge_eval` / `forge_query` 没有 `command` 参数，唯一命令分别为 EvalSymbol / ForgeQuery；其余入口读 `args.command`。
 * 拿不到命令时返回空串（交给调用方按“未知”处理，绝不默认成写）。
 */
export function forgeCommandOf(name: unknown, args: Record<string, unknown>): string {
  if (name === 'forge_eval') return 'EvalSymbol';
  if (name === 'forge_query') return 'ForgeQuery';
  const command = args['command'];
  return typeof command === 'string' ? command : '';
}
