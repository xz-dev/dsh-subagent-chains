// Model fallback chains — ported verbatim from Pi's
// ~/.pi/agent/workflows/with-model-fallback.js (CHAINS is the single source
// of truth). Selectors keep the Pi form `openai-api-extension/<id>:<thinking>`;
// resolution strips the provider prefix to the DSH `gateway` provider and maps
// the suffix to `reasoningEffort`.
export const CHAINS = Object.freeze({
  // 思考/规划/评审层：保留未被明确取消的既有备选
  "oracle":             ["openai-api-extension/gpt-6-astra:max", "openai-api-extension/kimi-k3:max", "openai-api-extension/glm-5.3:max"],
  "plan":               ["openai-api-extension/gpt-6-astra:max", "openai-api-extension/kimi-k3:max", "openai-api-extension/glm-5.3:max"],
  "reviewer":           ["openai-api-extension/gpt-6-sol:max", "openai-api-extension/glm-5.3:max", "openai-api-extension/kimi-k3:max"],
  "reviewer-final":     ["openai-api-extension/glm-5.3:max", "openai-api-extension/gpt-6-sol:xhigh", "openai-api-extension/kimi-k3:max"],
  "worker-pro-backend": ["openai-api-extension/glm-5.3:max", "openai-api-extension/gpt-6-sol:xhigh", "openai-api-extension/kimi-k3:max"],

  // 干活层
  "worker":             ["openai-api-extension/devin/devin/swe-2:max", "openai-api-extension/xl/gemini-3.8-flash-high:high", "openai-api-extension/glm-5.3:medium", "openai-api-extension/kimi-k3:medium", "openai-api-extension/grok-4.7:max"],
  "worker-auto":        ["openai-api-extension/glm-5.3:max", "openai-api-extension/kimi-k3:max", "openai-api-extension/grok-4.7:medium"],
  "tester":             ["openai-api-extension/grok-4.7:medium", "openai-api-extension/kimi-coding/kimi-k2.8-code:max"],
  "code-merge-reviewer":["openai-api-extension/xl/gemini-3.8-flash-high:medium", "openai-api-extension/kimi-coding/kimi-k2.8-code:low"],

  // 前端层：用户明确锁定 Kimi K3
  "frontend-engineer":  ["openai-api-extension/kimi-k3:max"],
  "ui-leader":          ["openai-api-extension/kimi-k3:max"],

  // 内建角色 (settings.json agentOverrides 保留主模型)
  "scout":              ["openai-api-extension/xl/gemini-3.8-flash-high:medium", "openai-api-extension/kimi-coding/kimi-k2.8-code:high"],
  "delegate":           ["openai-api-extension/devin/devin/swe-2:high", "openai-api-extension/gpt-6-luna:xhigh", "openai-api-extension/glm-5.3-flash:max", "openai-api-extension/grok-4.7:high"],
  "researcher":         ["openai-api-extension/xl/gemini-3.8-flash-high:high", "openai-api-extension/kimi-coding/kimi-k2.8-code:max"],
  "evidence-auditor":   ["openai-api-extension/devin/devin/swe-2:max", "openai-api-extension/grok-4.7:max"],
});

/** Effort suffixes the Pi workflow used; passed through as reasoningEffort. */
const EFFORT_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max"];
const EFFORTS = new Set(EFFORT_ORDER);

/**
 * Pi `clampThinkingLevel`: keep a supported effort, else the nearest higher
 * supported one, else the nearest lower one, else the first supported.
 * @param {string} requested
 * @param {string[]} supported - effort ids the exact route accepts.
 * @returns {string}
 */
export function clampEffort(requested, supported) {
  if (!supported.length || supported.includes(requested)) return requested;
  const at = EFFORT_ORDER.indexOf(requested);
  if (at === -1) return supported[0];
  for (let i = at; i < EFFORT_ORDER.length; i++) if (supported.includes(EFFORT_ORDER[i])) return EFFORT_ORDER[i];
  for (let i = at - 1; i >= 0; i--) if (supported.includes(EFFORT_ORDER[i])) return EFFORT_ORDER[i];
  return supported[0];
}

/**
 * Parse one selector `provider/model...:effort` into a DSH route.
 * The provider prefix is always rewritten to the gateway provider; the
 * `:effort` suffix is optional and must be a known effort when present.
 * @param {string} selector
 * @param {string} gatewayProvider - DSH provider id (default `gateway`).
 * @returns {{ provider: string, model: string, reasoningEffort?: string, selector: string }}
 */
export function parseModelSelector(selector, gatewayProvider = "gateway") {
  if (typeof selector !== "string" || !selector.trim()) {
    throw new Error("model selector must be a non-empty string");
  }
  const text = selector.trim();
  let effort;
  let route = text;
  const cut = text.lastIndexOf(":");
  if (cut > 0) {
    const suffix = text.slice(cut + 1);
    if (EFFORTS.has(suffix)) {
      effort = suffix;
      route = text.slice(0, cut);
    }
  }
  const prefix = "openai-api-extension/";
  if (!route.startsWith(prefix) || route.length === prefix.length || (cut > 0 && effort === undefined)) {
    throw new Error(`model selector "${selector}" must look like openai-api-extension/model[:effort]`);
  }
  const model = route.slice(prefix.length);
  return { provider: gatewayProvider, model, ...(effort !== undefined ? { reasoningEffort: effort } : {}), selector: text };
}

/**
 * Resolve the ordered model list for one delegation, mirroring the Pi
 * workflow's precedence: explicit `models` win; otherwise CHAINS[chain],
 * where chain defaults to the agent's lowercase name.
 * @param {{ agent: string, chain?: string, models?: string[] }} input
 * @returns {{ chain: string, models: string[] }}
 */
export function resolveChain({ agent, chain, models }) {
  const role = agent.trim().toLowerCase();
  let chainName = role;
  if (chain !== undefined) {
    if (typeof chain !== "string" || !chain.trim()) throw new Error("chain must be a non-empty string");
    chainName = chain.trim().toLowerCase();
    if (!Object.hasOwn(CHAINS, chainName)) throw new Error(`Unknown chain: ${chainName}`);
  }
  if (models !== undefined) {
    if (!Array.isArray(models) || models.length === 0) throw new Error("models must be a non-empty array of model strings");
    return { chain: chainName, models: models.map((m) => {
      if (typeof m !== "string" || !m.trim()) throw new Error("models entry must be a non-empty string");
      return m.trim();
    }) };
  }
  if (!Object.hasOwn(CHAINS, chainName)) {
    throw new Error(`No chain for agent '${agent}'; pass models or a valid chain`);
  }
  return { chain: chainName, models: [...CHAINS[chainName]] };
}
