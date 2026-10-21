// Local integration for token-optimizer 2.2.2. Context-owned presets bypass competing mutation and scheduling.
export function guardForgeContext(ctx) {
  const wrappers = new Map();
  return new Proxy(ctx, {get(target, key) {
    if (key === 'on') return (event, handler, ...options) => {
      const wrapped = (...args) => {
        const agent = args[0]?.agent;
        const preset = agent?.ctx?.get?.('agentPresets')?.composedPreset?.(agent.ctx)??agent?.ctx?.get?.('sessionProjections')?.stateOf?.(agent.session,'agentPreset')??agent?.session?.header?.agentPreset;
        const managed=agent&&typeof agent.ctx?.get?.('agentPresets')?.serviceFor?.(agent,'compaction')?.offerAuthoredSummary==='function';
        if (['agent/pre-step','agent/status','tools/execute','tools/post-execute'].includes(event)
            && (managed || !preset || ['forge','nova-forge','standard','ptc','minimal','cordis'].includes(preset))) {
          const next = args.at(-1);
          return typeof next === 'function' ? next() : undefined;
        }
        return handler(...args);
      };
      wrappers.set(handler, wrapped);
      return target.on(event, wrapped, ...options);
    };
    if (key === 'off') return (event, handler) => {const wrapped=wrappers.get(handler);wrappers.delete(handler);return target.off(event,wrapped||handler)};
    const value=Reflect.get(target,key,target);
    return typeof value==='function'?value.bind(target):value;
  }});
}
