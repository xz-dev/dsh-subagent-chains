// dsh-subagent-chains — named-agent delegation with per-role ordered model
// fallback, ported from the user's Pi setup (pi-subagents agent files +
// workflows/with-model-fallback.js).
//
// Registers two model-facing tools:
//   use_agent  — delegate a task to a named agent (agents/*.md); on a cleanly
//                failed child the task is replayed with the next model in the
//                role's chain (CHAINS in lib/chains.js is the source of truth).
//   list_agents — the agent catalog (names, descriptions, primary route,
//                fallback chain) for discovery.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import z from "@deepseek-ai/schemastery";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { loadAgentsDir } from "./agents.js";
import { CHAINS, clampEffort, resolveChain } from "./chains.js";
import { runChain } from "./run.js";

export const name = "subagent-chains";
export const inject = ["tools", "subagents"];

export const Config = z.object({
  /** ctx.subagents provider for fresh-context children. */
  provider: z.string().default("spawn"),
  /** ctx.subagents provider for fork-context children (inherits the parent's completed turns). */
  forkProvider: z.string().default("fork"),
  /** Model-facing delegation tool name. */
  toolName: z.string().default("use_agent"),
  /** Model-facing catalog tool name (native DSH already owns list_agents). */
  listToolName: z.string().default("list_chain_agents"),
  /** Agent definitions directory; defaults to the bundled agents/. */
  agentsDir: z.string().default(void 0),
  /** DSH LLM provider id every chain selector resolves to. */
  gatewayProvider: z.string().default("gateway"),
  /** Expose run_in_background (default true); background chains are DSH jobs. */
  enableRunInBackground: z.boolean().default(true),
  /** Ordered model fallback on child failure (default true); false pins the primary. */
  enableFallback: z.boolean().default(true),
  /** Per-file byte cap for an agent's `reads` attachments. */
  readFileMaxBytes: z.number().default(32768),
});

const BUNDLED_AGENTS = join(dirname(fileURLToPath(import.meta.url)), "..", "agents");

function readAttachments(reads, cwd, maxBytes) {
  const blocks = [];
  for (const rel of reads ?? []) {
    try {
      const path = resolve(cwd, rel);
      const raw = readFileSync(path);
      const text = raw.length > maxBytes
        ? raw.subarray(0, maxBytes).toString("utf8") + `\n[... truncated at ${maxBytes} bytes]`
        : raw.toString("utf8");
      blocks.push(`## ${rel}\n\n\`\`\`\n${text}\n\`\`\``);
    } catch {
      // Missing optional context files are skipped, matching pi-subagents' defaultReads.
    }
  }
  return blocks;
}

function writeArtifact(output, text, cwd) {
  const path = isAbsolute(output) ? output : resolve(cwd, output);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
}

function receiptText(receipt) {
  if (receipt.ok) return receipt.text || "(child completed with no text output)";
  const lines = [
    `Delegation failed (${receipt.stopReason}) after ${receipt.attempts} attempt(s); last model: ${receipt.model}.`,
    `Error: ${receipt.error}`,
  ];
  if (receipt.fallbackHint) lines.push(receipt.fallbackHint);
  return lines.join("\n");
}

export function apply(ctx, config) {
  const agentsDir = config.agentsDir ?? BUNDLED_AGENTS;
  const catalog = loadAgentsDir(agentsDir);
  const logger = ctx.logger ?? console;

  // A one-shot child cannot wait on a parent that may itself be waiting for
  // this tool's result. DSH's continuable send_message is not a replacement.
  ctx.on("tools/pre-execute", async (exec, next) => {
    if (exec.name === "intercom" && exec.arguments?.action === "ask" && exec.agent?.session?.header?.origin === "subagent") {
      return { kind: "deny", reason: "intercom ask is disabled inside subagents: parent-child wait deadlock. Report the decision needed in your result." };
    }
    return next();
  });

  const catalogLines = catalog.list().map((a) => {
    const chain = CHAINS[a.name.toLowerCase()];
    return `- ${a.name}: ${a.description}` + (chain ? ` (fallback: ${chain.join(" → ")})` : "");
  });

  ctx.tools.register(defineTool({
    name: config.listToolName,
    description: "List the named delegation agents registered by dsh-subagent-chains, with their primary model route and ordered fallback chain. Call this before use_agent when unsure which agent fits.",
    parameters: {},
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => [{
        type: "text",
        text: value.agents.map((a) => `- ${a.name}: ${a.description}`).join("\n") || "(no agents registered)",
      }],
    },
    isConcurrencySafe: () => true,
    async execute() {
      return {
        agents: catalog.list().map((a) => ({
          ...a,
          chain: CHAINS[a.name.toLowerCase()] ?? null,
        })),
      };
    },
  }));

  ctx.tools.register(defineTool({
    name: config.toolName,
    description:
      "Delegate a task to a named agent (a subagent with its own persona, model route, and tool policy). " +
      "If the child fails cleanly, the task is automatically replayed with the next model in the agent's ordered fallback chain; the receipt reports every attempt. " +
      "Available agents:\n" + catalogLines.join("\n"),
    parameters: {
      agent: { type: "string", required: true, description: "Agent name or alias (see list_agents)." },
      task: { type: "string", required: true, description: "The complete task for the agent. Fresh children do not share this conversation's context — include everything needed. Fork children see this conversation's completed turns." },
      description: { type: "string", description: "A short (3-5 word) label for the delegation, for display." },
      context: { type: "string", enum: ["fresh", "fork"], description: "Override the agent's default context mode: fork inherits this conversation's completed turns; fresh starts clean." },
      chain: { type: "string", description: "Use another role's fallback chain (see list_agents). Defaults to the agent's own chain." },
      models: { type: "array", items: { type: "string" }, description: "Explicit ordered model selectors (provider/model[:effort]); overrides every chain. Each entry is tried in order until one succeeds." },
      run_in_background: { type: "boolean", description: "Run the whole chain as a background job and return its id (collect with job_output, stop with job_kill). Defaults to false." },
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render: (_args, value) => [{ type: "text", text: value.kind === "background" ? `started background delegation job ${value.jobId}` : receiptText(value) }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const parent = exec.agent;
      if (!parent) throw new Error(`${config.toolName} requires a calling agent (exec.agent was undefined)`);
      const def = catalog.resolve(args.agent);
      if (!def) {
        const names = catalog.list().map((a) => a.name).join(", ");
        throw new Error(`unknown agent "${args.agent}". Registered agents: ${names}`);
      }
      if (args.run_in_background === true && !config.enableRunInBackground) {
        throw new Error(`run_in_background is disabled for this tool instance (enableRunInBackground: false)`);
      }
      const { models } = resolveChain({ agent: def.name, chain: args.chain, models: args.models });
      const chain = config.enableFallback ? models : models.slice(0, 1);
      const context = args.context ?? def.context;
      if (context !== "fresh" && context !== "fork") throw new Error("context must be fresh|fork");
      const provider = context === "fork" ? config.forkProvider : config.provider;
      const subagents = ctx.subagents;
      if (subagents.getProvider(provider) === undefined) {
        throw new Error(`subagent provider "${provider}" is not registered (${context} context)`);
      }

      const cwd = parent.session?.header?.cwd ?? process.cwd();
      const attachments = readAttachments(def.reads, cwd, config.readFileMaxBytes);
      const promptText = (attachments.length ? attachments.join("\n\n") + "\n\n" : "")
        + "## Task\n\n" + args.task;
      const label = args.description?.trim() || `Run ${def.name} task`;

      // DSH rejects an effort the exact route lacks; Pi clamps it. Clamp here.
      const effortFor = async (route, signal) => {
        if (!route.reasoningEffort) return undefined;
        const info = await ctx.get("llm")?.resolveModelInfo(route.provider, route.model, signal).catch(() => undefined);
        return clampEffort(route.reasoningEffort, (info?.reasoning?.efforts ?? []).map((e) => e.id));
      };
      const startRun = async (route, signal) => {
        const reasoningEffort = await effortFor(route, signal);
        return subagents.start(provider, {
        label,
        prompt: [{ type: "text", text: promptText }],
        parent,
        agentOptions: {
          provider: route.provider,
          model: route.model,
          ...(reasoningEffort ? { reasoningEffort } : {}),
        },
        persona: def.body,
        ...(def.tools ? { toolFilter: { allow: def.tools } } : {}),
        signal,
        });
      };
      const emit = (message) => logger.info?.(`[${config.toolName}] ${message}`);

      if (args.run_in_background === true) {
        const jobs = ctx.get("jobs");
        if (jobs === undefined) throw new Error("background jobs unavailable: load @deepseek-ai/dsh-jobs and @deepseek-ai/dsh-tool-jobs");
        const jobId = jobs.start({
          kind: "subagent",
          label,
          owner: parent.id,
          run: () => {
            const controller = new AbortController();
            return {
              cancel: (reason) => controller.abort(reason ?? "background delegation job killed"),
              done: runChain({ startRun, models: chain, gatewayProvider: config.gatewayProvider, emit, signal: controller.signal })
                .then((receipt) => {
                  let artifactPath;
                  let artifactError;
                  if (receipt.ok && def.output) {
                    try { artifactPath = writeArtifact(def.output, receipt.text, cwd); }
                    catch (error) { artifactError = error instanceof Error ? error.message : String(error); }
                  }
                  const report = { agent: def.name, context, ...receipt, ...(artifactPath ? { artifactPath } : {}), ...(artifactError ? { artifactError } : {}) };
                  return {
                    status: controller.signal.aborted ? "killed" : receipt.ok && !artifactError ? "completed" : "failed",
                    detail: receipt.ok ? artifactError : receipt.stopReason,
                    result: JSON.stringify(report),
                  };
                }),
            };
          },
        });
        return { kind: "background", jobId: String(jobId), agent: def.name, chain };
      }

      const receipt = await runChain({ startRun, models: chain, gatewayProvider: config.gatewayProvider, emit, signal: exec.signal });
      let artifactPath;
      let artifactError;
  if (receipt.ok && def.output) {
        try {
          artifactPath = writeArtifact(def.output, receipt.text, cwd);
        } catch (error) {
          artifactError = error instanceof Error ? error.message : String(error);
        }
      }
      return {
        kind: "foreground",
        agent: def.name,
        context,
        ...receipt,
        ...(artifactPath ? { artifactPath } : {}),
        ...(artifactError ? { artifactError } : {}),
      };
    },
  }));

  logger.info?.(`${name}: registered ${config.toolName}/${config.listToolName} with ${catalog.list().length} agents from ${agentsDir}`);
}
