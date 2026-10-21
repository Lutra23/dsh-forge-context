/**
 * CC02: the Forge adapter — capability handshake, read-only snapshot, and a
 * degradation path that never lies about why it has no data.
 *
 * A23 is the acceptance case that shapes this file: "Forge 离线、旧 daemon、
 * 作用域错误 → 清晰降级，不误判无绑定，不启动竞争服务". Three separate
 * requirements, each with a specific way to get it wrong:
 *
 *   * **清晰降级** — every failure returns {@link Field} `unavailable` carrying
 *     a reason. Returning `absent` would say "there is no project", which is a
 *     different and false claim (blueprint §5).
 *   * **不误判无绑定** — an offline engine says nothing about whether this
 *     session is bound. The in-band `forge/task-boundary` event already in the
 *     session log remains the binding evidence, so this adapter is a supplement,
 *     never the source of truth for "bound".
 *   * **不启动竞争服务** — this adapter only ever READS a manifest and POSTs to
 *     it. It never spawns the engine. A second owner of the SQLite database is
 *     the failure the design is most explicit about avoiding.
 *
 * Discovery follows the profile convention rather than a hard-coded path: the
 * desktop profile links `@dsh-external/dsh-project-forge` into
 * `node_modules/@dsh-external/`, and the engine writes its manifest — origin,
 * per-boot key, protocol version — to `<package>/data/engine.json`. The key is a
 * credential and is only ever sent to that origin.
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { absent, known, unavailable } from './snapshot.js';
import type { Field } from './snapshot.js';

/** The engine manifest as written by the daemon. */
export interface EngineManifest {
  readonly origin: string;
  readonly key: string;
  readonly pid: number;
  readonly protocolVersion: number;
  readonly pluginVersion: string;
  readonly engineInstanceId: string;
}

/** Capabilities this plugin needs before it will trust an engine. */
export interface EngineCapabilities {
  readonly protocolVersion?: number;
  readonly taskPolicy?: number;
  readonly flowLock?: number;
  readonly contextSnapshot?: number;
  readonly [key: string]: unknown;
}

export interface ForgeAdapterOptions {
  /** Highest priority: an explicit data directory. */
  readonly dataDir?: string;
  /** Injected for tests; defaults to `globalThis.fetch`. */
  readonly fetchImpl?: typeof fetch;
  /** Per-request timeout. A hung engine must not hang a compaction. */
  readonly timeoutMs?: number;
}

const PROTOCOL_VERSION = 2;

/**
 * Candidate directories that may hold `engine.json`, most specific first.
 *
 * `PF_DATA_DIR` is the engine's own override, so honouring it keeps the two in
 * step when someone relocates the data. `DSH_PROFILE_DIR` is the harness's own
 * fact about where this profile lives.
 */
export function candidateDataDirs(options: ForgeAdapterOptions = {}): readonly string[] {
  const out: string[] = [];
  if (options.dataDir !== undefined) out.push(path.resolve(options.dataDir));
  const envData = process.env['PF_DATA_DIR'];
  if (typeof envData === 'string' && envData.length > 0) out.push(path.resolve(envData));
  const profile = process.env['DSH_PROFILE_DIR'];
  if (typeof profile === 'string' && profile.length > 0) {
    out.push(path.join(path.resolve(profile), 'node_modules', '@dsh-external', 'dsh-project-forge', 'data'));
  }
  return out;
}

/** Read and shape-check the manifest without trusting its contents. */
export function readManifest(dataDir: string): Field<EngineManifest> {
  const file = path.join(dataDir, 'engine.json');
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    const code = (error as { code?: string }).code;
    // No manifest means "no engine is running here" — a fact, not a failure.
    if (code === 'ENOENT') return absent();
    return unavailable(`engine.json unreadable (${String(code ?? error)})`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return unavailable('engine.json is not valid JSON');
  }
  if (typeof parsed !== 'object' || parsed === null) return unavailable('engine.json is not an object');
  const record = parsed as Record<string, unknown>;
  const { origin, key, pid, protocolVersion, pluginVersion, engineInstanceId } = record;
  if (typeof origin !== 'string' || typeof key !== 'string') return unavailable('engine.json lacks origin/key');
  return known({
    origin,
    key,
    pid: typeof pid === 'number' ? pid : -1,
    protocolVersion: typeof protocolVersion === 'number' ? protocolVersion : -1,
    pluginVersion: typeof pluginVersion === 'string' ? pluginVersion : 'unknown',
    engineInstanceId: typeof engineInstanceId === 'string' ? engineInstanceId : 'unknown',
  });
}

/** One `revision` reply, reduced to what a caller needs to decide. */
export interface Handshake {
  readonly manifest: EngineManifest;
  readonly capabilities: EngineCapabilities;
  readonly projectRevision: string;
}

/**
 * Probe the engine and confirm it is the protocol and capability level this
 * plugin was written against.
 *
 * A discovered manifest is not proof the daemon still answers: the socket may
 * be gone while the file lingers. So the reply decides, not the manifest.
 */
export async function handshake(options: ForgeAdapterOptions = {}): Promise<Field<Handshake>> {
  let lastReason = 'no forge data directory is known';
  for (const dir of candidateDataDirs(options)) {
    const manifestField = readManifest(dir);
    if (manifestField.state === 'absent') continue;
    if (manifestField.state === 'unavailable') { lastReason = manifestField.reason; continue; }
    const manifest = manifestField.value;
    if (manifest.protocolVersion !== PROTOCOL_VERSION) {
      lastReason = `engine speaks protocol ${manifest.protocolVersion}, this plugin requires ${PROTOCOL_VERSION}`;
      continue;
    }
    const doFetch = options.fetchImpl ?? globalThis.fetch;
    try {
      const reply = await doFetch(`${manifest.origin}/rpc`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forge-Key': manifest.key },
        body: JSON.stringify({ method: 'revision' }),
        signal: AbortSignal.timeout(options.timeoutMs ?? 1500),
      });
      if (!reply.ok) { lastReason = `engine answered HTTP ${reply.status}`; continue; }
      const body = await reply.json() as { ok?: boolean; result?: { capabilities?: EngineCapabilities; revision?: unknown } };
      if (body.ok !== true) { lastReason = 'engine refused the revision probe'; continue; }
      const capabilities = body.result?.capabilities ?? {};
      // `taskPolicy`/`flowLock` are what the existing client gates on; requiring
      // them keeps this adapter's notion of "usable engine" identical to the
      // tool path's, instead of inventing a second compatibility bar.
      if (capabilities.taskPolicy !== 1) { lastReason = 'engine lacks taskPolicy=1'; continue; }
      return known({
        manifest,
        capabilities,
        projectRevision: typeof body.result?.revision === 'string' ? body.result.revision : '',
      });
    } catch (error) {
      lastReason = `engine unreachable (${error instanceof Error ? error.message : String(error)})`;
    }
  }
  return unavailable(lastReason);
}

/**
 * Whether the engine offers the read-only context snapshot this plugin prefers.
 *
 * Absence is NOT an error: the design says an older service degrades rather
 * than being rejected. The in-session `forge/task-boundary` remains the binding
 * source either way, so a missing capability only costs the extra authority
 * (criteria, evidence, dependencies) that the live snapshot would add.
 */
export function supportsContextSnapshot(handshakeResult: Handshake): boolean {
  return handshakeResult.capabilities.contextSnapshot === 1;
}

/** The authoritative extras a live engine can add over the in-band boundary. */
export interface ForgeLiveState {
  readonly projectId: Field<string>;
  readonly projectEventRevision: Field<number>;
  readonly bindingRevision: Field<number>;
  readonly focusTaskId: Field<number>;
  readonly criteria: Field<string>;
  /** Accepted evidence for the focused task, as the engine records it. */
  readonly evidence: Field<readonly unknown[]>;
  /** Declared dependencies of the focused task, from the engine (not the mirror). */
  readonly dependencies: Field<readonly number[]>;
  readonly runStatus: Field<string>;
}

/**
 * Ask the engine for the session's bound task state.
 *
 * Read-only. `task.sync` is a GET-shaped call already used by the host's own
 * bridge, so using it adds no new mutation surface — and it never touches the
 * database directly, which is what keeps this from becoming a second owner.
 */
export async function readForgeLiveState(
  handshakeResult: Handshake,
  sessionId: string,
  options: ForgeAdapterOptions = {},
): Promise<Field<ForgeLiveState>> {
  const doFetch = options.fetchImpl ?? globalThis.fetch;
  try {
    const reply = await doFetch(`${handshakeResult.manifest.origin}/rpc`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forge-Key': handshakeResult.manifest.key },
      body: JSON.stringify({ method: 'task.sync', sessionId }),
      signal: AbortSignal.timeout(options.timeoutMs ?? 1500),
    });
    if (!reply.ok) return unavailable(`task.sync answered HTTP ${reply.status}`);
    const body = await reply.json() as { ok?: boolean; error?: string; result?: Record<string, unknown> };
    if (body.ok !== true) {
      // A scope refusal is a real answer: the session is bound to a project this
      // caller may not read. Reporting that as "no project" would be the exact
      // misdiagnosis A23 names.
      return unavailable(`task.sync refused: ${body.error ?? 'unknown'}`);
    }
    const result = body.result ?? {};
    const focus = (typeof result['focus'] === 'object' && result['focus'] !== null
      ? result['focus'] : {}) as Record<string, unknown>;
    const run = (typeof result['run'] === 'object' && result['run'] !== null
      ? result['run'] : {}) as Record<string, unknown>;
    const todos = Array.isArray(result['todos']) ? result['todos'] as Record<string, unknown>[] : [];
    const focusTaskId = typeof focus['task_id'] === 'number' ? focus['task_id'] : null;
    const focused = focusTaskId === null ? undefined : todos.find((t) => t['id'] === focusTaskId);

    return known({
      projectId: typeof result['projectId'] === 'string' ? known(result['projectId']) : absent<string>(),
      projectEventRevision: typeof result['eventRevision'] === 'number' ? known(result['eventRevision']) : absent<number>(),
      bindingRevision: typeof result['bindingRevision'] === 'number' ? known(result['bindingRevision']) : absent<number>(),
      focusTaskId: focusTaskId === null ? absent<number>() : known(focusTaskId),
      criteria: focused !== undefined && typeof focused['criteria'] === 'string' ? known(focused['criteria']) : absent<string>(),
      evidence: Array.isArray(focused?.['evidence']) ? known(focused['evidence'] as readonly unknown[]) : absent<readonly unknown[]>(),
      dependencies: (() => {
        const raw = focused?.['dependencies'];
        if (!Array.isArray(raw)) return absent<readonly number[]>();
        const ids = raw.filter((value): value is number => typeof value === 'number');
        return ids.length === raw.length ? known(ids) : unavailable<readonly number[]>('dependency list contained non-numeric entries');
      })(),
      runStatus: typeof run['status'] === 'string' ? known(run['status']) : absent<string>(),
    });
  } catch (error) {
    return unavailable(`task.sync unreachable (${error instanceof Error ? error.message : String(error)})`);
  }
}
