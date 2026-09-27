// Ordered model-fallback runner — a DSH port of the Pi
// with-model-fallback.js loop. CHAINS owns the ordered backup policy; a
// failed child is replayed with the next model, even after partial work.
import { parseModelSelector } from "./chains.js";

/** Pi's execution/setup classifier: same-protocol diagnosis, not a new model. */
const EXECUTION_BLOCKED = /extension[ _-]+(?:load|init|activat|error|failed)|(?:load|initialize)[^\n]*extension|cannot find (?:module|package)|launch setup failed|(?:unavailable|missing) tools?|tools? (?:unavailable|not found)/i;

/** DSH stop reasons that map to Pi's `child_failed` (a retryable clean failure). */
const RETRYABLE_STOP_REASONS = new Set(["error", "max-tokens", "refusal"]);

const textOf = (output) => (Array.isArray(output) ? output : [])
  .filter((b) => b && b.type === "text" && typeof b.text === "string")
  .map((b) => b.text)
  .join("");

/**
 * Classify one settled child result into the Pi workflow's stop-reason
 * vocabulary plus retryability.
 * @returns {{ ok: boolean, stopReason: string, canRetry: boolean, error: string }}
 */
export function classifyResult(result) {
  if (!result || !Array.isArray(result.output) || typeof result.stopReason !== "string") {
    return { ok: false, stopReason: "workflow_exception", canRetry: false, error: "Invalid child receipt" };
  }
  const stopReason = result.stopReason;
  const diagnostic = typeof result?.diagnostic === "string" ? result.diagnostic : "";
  const partial = textOf(result?.output);
  if (stopReason === "completed") return { ok: true, stopReason: "completed", canRetry: false, error: "" };
  const error = diagnostic || "Child did not complete successfully; inspect its receipt before retrying";
  if (stopReason === "aborted") return { ok: false, stopReason: "child_not_completed", canRetry: false, error };
  if (!RETRYABLE_STOP_REASONS.has(stopReason)) {
    // Unknown/extension stop reasons behave like Pi's unsettled receipts.
    return { ok: false, stopReason: "child_not_completed", canRetry: false, error };
  }
  if (EXECUTION_BLOCKED.test([diagnostic, partial].filter(Boolean).join("\n"))) {
    return { ok: false, stopReason: "execution_blocked", canRetry: false, error };
  }
  return { ok: false, stopReason: "child_failed", canRetry: true, error };
}

/**
 * Run one delegation down an ordered model selector list.
 * @param {object} input
 * @param {(route: object, signal: AbortSignal) => Promise<{ result: Promise<object>, dispose(): Promise<void> }>} input.startRun
 *   Starts one child; defaults shaped like `ctx.subagents.start`.
 * @param {string[]} input.models - ordered selectors (first = primary).
 * @param {string} input.gatewayProvider - DSH provider id the selectors map to.
 * @param {(message: string) => void} [input.emit] - progress narration.
 * @param {AbortSignal} [input.signal]
 * @returns the Pi-shaped receipt: ok/model/attempts/attemptHistory/... ;
 *   ok=false adds error, stopReason, remainingModels and possibly fallbackHint.
 */
export async function runChain({ startRun, models, gatewayProvider = "gateway", emit = () => {}, signal }) {
  const attemptHistory = [];
  for (let i = 0; i < models.length; i++) {
    const selector = models[i];
    const route = parseModelSelector(selector, gatewayProvider);
    const key = "try-" + i;
    emit(`attempt ${i + 1}: ${selector}`);
    let result;
    let runId;
    let settled;
    try {
      if (signal?.aborted) throw new Error("delegation cancelled");
      const run = await startRun(route, signal);
      runId = run.id;
      try {
        result = await run.result;
      } finally {
        // Do not report completion or replay partial work until the prior child
        // has actually stopped; a failed dispose is an infrastructure error.
        await run.dispose();
      }
      settled = signal?.aborted
        ? { ok: false, stopReason: "child_not_completed", canRetry: false, error: "delegation cancelled" }
        : classifyResult(result);
    } catch (error) {
      settled = {
        ok: false,
        stopReason: signal?.aborted ? "child_not_completed" : "workflow_exception",
        canRetry: false,
        error: error && typeof error.message === "string" ? error.message : String(error),
      };
    }
    const history = {
      key,
      model: selector,
      ok: settled.ok,
      ...(!settled.ok ? { error: settled.error } : {}),
      ...(settled.canRetry ? { retryBasis: "failed_child" } : {}),
      stopReason: settled.stopReason,
      ...(runId ? { runId } : {}),
      ...(result?.output ? { output: result.output } : {}),
    };
    attemptHistory.push(history);
    if (settled.ok) {
      const text = textOf(result.output);
      return {
        ok: true,
        model: selector,
        route: { provider: route.provider, model: route.model, ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}) },
        attempts: attemptHistory.length,
        attemptHistory,
        output: result.output ?? [],
        ...(runId ? { runId } : {}),
        text,
        ...(result.structured !== undefined ? { structured: result.structured } : {}),
      };
    }
    if (settled.canRetry && i + 1 < models.length) {
      emit("child failed; trying next model");
      continue;
    }
    let stopReason = settled.stopReason;
    if (settled.canRetry) stopReason = "models_exhausted";
    const remainingModels = models.slice(i + 1);
    const fallbackHint = remainingModels.length
      ? "Main agent: automatic fallback stopped. Confirm the old child has stopped and inspect partial work/artifacts before deciding whether to continue with " + remainingModels[0]
        + ". Honor cancellation; resolve infrastructure and budget blocks first. This suggestion does not launch another child."
      : undefined;
    emit("stopped: " + stopReason);
    if (fallbackHint) emit(fallbackHint);
    return {
      ok: false,
      model: selector,
      attempts: attemptHistory.length,
      attemptHistory,
      remainingModels,
      error: settled.error,
      stopReason,
      ...(runId ? { runId } : {}),
      ...(result?.output ? { output: result.output, text: textOf(result.output) } : {}),
      ...(fallbackHint ? { fallbackHint } : {}),
    };
  }
  // Unreachable with a validated non-empty models list; kept total.
  return { ok: false, model: "", attempts: 0, attemptHistory, remainingModels: [], error: "empty model chain", stopReason: "models_exhausted" };
}
