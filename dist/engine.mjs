// kernel/engine.ts
import { BasicCompactionEngine } from "@deepseek-ai/dsh-compaction-basic";

// state/rounds.ts
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function classifyRoundRole(event) {
  if (event === void 0) return null;
  if (event.type === "user/message") return "prompt";
  if (event.type !== "assistant/message") return null;
  const data = event.data;
  if (!isRecord(data)) return null;
  const message = isRecord(data["message"]) ? data["message"] : data;
  const source = message["source"];
  if (!isRecord(source)) return null;
  return source["kind"] === "model" ? "reply" : null;
}

// kernel/ptl-retry.ts
var PTL_MAX_ATTEMPTS = 3;
var PTL_DROP_ROUNDS_PER_ATTEMPT = 1;
var PTL_MARKERS = [
  "prompt too long",
  "prompt is too long",
  "context length exceeded",
  "context_length_exceeded",
  "maximum context length",
  "exceed context limit",
  "exceeds the context window",
  "request too large for model",
  "input length and max_tokens"
];
function isPromptTooLongError(error) {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  if (message.length === 0) return false;
  const lower = message.toLowerCase();
  return PTL_MARKERS.some((marker) => lower.includes(marker));
}
function isRecord2(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
var EVENT_PROPERTIES = ["events", "nodes", "messages"];
function narrowEvents(events, count) {
  if (events.length === 0) return null;
  for (const event of events) {
    if (!isRecord2(event) || typeof event["type"] !== "string") return null;
  }
  const boundaries = [];
  let holdsReply = false;
  for (let index = 0; index < events.length; index += 1) {
    const role = classifyRoundRole(events[index]);
    if ((role === "prompt" || role === "reply") && holdsReply) boundaries.push(index);
    if (role === "reply") holdsReply = true;
  }
  const cut = boundaries[count - 1];
  if (cut === void 0 || cut <= 0) return null;
  return events.slice(cut);
}
function dropOldestRounds(input, count) {
  if (count <= 0) return null;
  if (Array.isArray(input)) {
    const narrowed = narrowEvents(input, count);
    return narrowed;
  }
  if (isRecord2(input)) {
    for (const key of EVENT_PROPERTIES) {
      const value = input[key];
      if (!Array.isArray(value)) continue;
      const narrowed = narrowEvents(value, count);
      if (narrowed === null) continue;
      return { ...input, [key]: narrowed };
    }
  }
  return null;
}
async function summarizeWithPtlRetry(invoke, input, options = {}) {
  const maxAttempts = options.maxAttempts ?? PTL_MAX_ATTEMPTS;
  const dropPerAttempt = options.dropPerAttempt ?? PTL_DROP_ROUNDS_PER_ATTEMPT;
  let current = input;
  let attempts = 0;
  while (true) {
    attempts += 1;
    try {
      const value = await invoke(current);
      return { ok: true, value, attempts };
    } catch (error) {
      if (!isPromptTooLongError(error)) throw error;
      if (attempts >= maxAttempts) {
        return { ok: false, reason: "budget", attempts };
      }
      const narrowed = dropOldestRounds(current, dropPerAttempt);
      if (narrowed === null) {
        return { ok: false, reason: "unrecognized-input", attempts };
      }
      current = narrowed;
    }
  }
}

// kernel/errors.ts
var ForgeContextError = class extends Error {
  code;
  nextAction;
  detail;
  constructor(code, message, init) {
    super(message, init.cause === void 0 ? void 0 : { cause: init.cause });
    this.name = "ForgeContextError";
    this.code = code;
    this.nextAction = init.nextAction;
    this.detail = init.detail ?? {};
  }
};

// kernel/engine.ts
var ForgeCompactionEngine = class extends BasicCompactionEngine {
  static inject = ["llm", "tokenMeter", "sessions", "sessionProjections"];
  pending = /* @__PURE__ */ new WeakMap();
  offerAuthoredSummary(session, value) {
    if (this.manual.has(session) || this.pending.has(session)) throw new ForgeContextError("ENGINE_UNAVAILABLE", "Session already has a pending summary", { nextAction: "report-to-user" });
    this.pending.set(session, value);
    return () => {
      if (this.pending.get(session) === value) this.pending.delete(session);
    };
  }
  manualState(_session) {
    return void 0;
  }
  manual = /* @__PURE__ */ new WeakSet();
  hasAuthoredSummary(session) {
    return this.pending.has(session);
  }
  async compactNow(agent, signal, sourceCommandId) {
    signal.throwIfAborted();
    const session = agent?.session;
    if (!session || this.manual.has(session) || this.pending.has(session) || typeof agent.runMaintenance !== "function") throw new ForgeContextError("ENGINE_UNAVAILABLE", "\u624B\u52A8\u538B\u7F29\u9700\u8981\u7A7A\u95F2\u7EF4\u62A4\u7A97\u53E3", { nextAction: "report-to-user" });
    const reserve = (fn) => agent.runMaintenance(async (s) => {
      if (this.pending.has(session) || this.manual.has(session)) throw new ForgeContextError("ENGINE_UNAVAILABLE", "\u4F1A\u8BDD\u5DF2\u88AB\u5176\u4ED6\u538B\u7F29\u5360\u7528", { nextAction: "wait-for-idle" });
      const state = this.manualState(session);
      this.manual.add(session);
      try {
        state?.pause("\u6B63\u5728\u6267\u884C\u7528\u6237\u8BF7\u6C42\u7684\u539F\u751F\u624B\u52A8\u538B\u7F29\u3002");
        return await fn(s);
      } finally {
        this.manual.delete(session);
        state?.manualFinished();
      }
    });
    return super.compactNow(new Proxy(agent, { get(target, key) {
      if (key === "runMaintenance") return reserve;
      const v = Reflect.get(target, key, target);
      return typeof v === "function" ? v.bind(target) : v;
    } }), signal, sourceCommandId);
  }
  async compactIfNeeded(_agent, _trigger, signal) {
    signal?.throwIfAborted();
    return null;
  }
  async summarize(_input, agent, signal) {
    signal?.throwIfAborted();
    const value = this.pending.get(agent.session);
    if (!value && this.manual.has(agent.session)) {
      const outcome = await summarizeWithPtlRetry((narrowed) => super.summarize(narrowed, agent, signal), _input);
      if (outcome.ok) return outcome.value;
      throw new ForgeContextError("BUDGET_EXCEEDED", "\u539F\u751F\u6458\u8981\u8D85\u8FC7\u6A21\u578B\u7A97\u53E3\uFF0C\u65E0\u6CD5\u7EE7\u7EED\u6309\u5B8C\u6574\u56DE\u5408\u7F29\u7A84", { nextAction: "narrow-range" });
    }
    if (!value) throw new ForgeContextError("ENGINE_UNAVAILABLE", "No reviewed summary", { nextAction: "report-to-user" });
    this.pending.delete(agent.session);
    return value;
  }
};
export {
  ForgeCompactionEngine
};
