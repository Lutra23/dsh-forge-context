export class NoGainMemory {
  private readonly seen = new Map<string, Set<string>>();

  /** Records a verdict; returns false when it was already remembered. */
  remember(sessionId: string, sourceHash: string): boolean {
    const set = this.seen.get(sessionId) ?? new Set<string>();
    if (set.has(sourceHash)) return false;
    set.add(sourceHash);
    while (set.size > 128) set.delete(set.values().next().value as string);
    this.seen.set(sessionId, set);
    return true;
  }

  recalls(sessionId: string, sourceHash: string): boolean {
    return this.seen.get(sessionId)?.has(sourceHash) ?? false;
  }

  /** On a successful commit the span is gone; its verdict is moot. */
  forget(sessionId: string, sourceHash: string): void {
    this.seen.get(sessionId)?.delete(sourceHash);
  }

  /** Drop all no-gain verdicts for a disposed session. */
  releaseSession(sessionId: string): void {
    this.seen.delete(sessionId);
  }
}

export function createNoGainMemory(): NoGainMemory {
  return new NoGainMemory();
}
