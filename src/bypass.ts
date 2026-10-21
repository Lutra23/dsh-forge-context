/** Competing optimizers must not mutate contexts owned by the guarded compressor. */
/** The five features §10 governs. */
export type OptimizerFeature =
  | 'compaction-driver'
  | 'layered-compact'
  | 'text2img'
  | 'file-diff'
  | 'output-ladder';

export const OPTIMIZER_FEATURES: readonly OptimizerFeature[] = [
  'compaction-driver', 'layered-compact', 'text2img', 'file-diff', 'output-ladder',
];

export type BypassDecision = 'bypass' | 'observe' | 'inherit';

export interface BypassInput {
  /** The preset the session actually runs; null when it cannot be told. */
  readonly preset: string | null;
  /** Whether the session is bound to a Forge project (§4.3-grade binding). */
  readonly sessionBound: boolean; // Compatibility field; binding is no longer required.
  readonly contextOwned?: boolean;
  readonly feature: OptimizerFeature;
}

export interface BypassVerdict {
  readonly decision: BypassDecision;
  readonly reason: string;
}

/**
 * One feature's verdict for one session.
 *
 * Every verdict carries its reason: governance that cannot explain itself is
 * indistinguishable from an outage when someone asks "why did my optimiser
 * stop working" (A24's "其他模式正常" is only provable per-decision).
 */
export function bypassDecision(input: BypassInput): BypassVerdict {
  if (input.preset === null || input.contextOwned || ['forge','nova-forge','standard','ptc','minimal','cordis'].includes(input.preset)) {
    return { decision: 'bypass', reason: `受保护上下文或身份待确认，旁路 ${input.feature}；无需绑定工程。` };
  }
  return { decision: 'inherit', reason: `预设 ${input.preset} 尚未由受保护压缩器接管，保留其原有行为。` };
}

/** Convenience: all five verdicts for one session (panel/report shape). */
export function bypassMatrix(preset: string | null, sessionBound: boolean): Readonly<Record<OptimizerFeature, BypassVerdict>> {
  const out = {} as Record<OptimizerFeature, BypassVerdict>;
  for (const feature of OPTIMIZER_FEATURES) {
    out[feature] = bypassDecision({ preset, sessionBound, feature });
  }
  return out;
}
