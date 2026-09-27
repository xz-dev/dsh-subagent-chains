// Agent definition loader: markdown files with a minimal `key: value`
// frontmatter block. Ported from Pi's ~/.pi/agent/agents/*.md; the frontmatter
// keys are a DSH-facing subset (Pi-only keys are dropped or mapped).
//
// Supported keys:
//   name        (required) agent id, matched case-insensitively
//   aliases     comma-separated extra names
//   description (required) shown in the use_agent tool schema / list_agents
//   model       primary model selector (informational; CHAINS owns order)
//   thinking    primary reasoning effort (informational)
//   context     `fork` (child sees the parent's completed turns) | `fresh`
//   tools       comma-separated DSH tool allowlist for the child
//   reads       comma-separated workspace files read into the prompt
//   output      workspace path the child's final text is also written to
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

/** Parse one agent markdown file into a definition object. */
export function parseAgentMarkdown(text, source = "<inline>") {
  if (typeof text !== "string") throw new Error(`${source}: agent definition must be text`);
  const lines = text.split("\n");
  if (lines[0]?.trim() !== "---") throw new Error(`${source}: missing opening --- frontmatter fence`);
  let end = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === "---") { end = i; break; }
  }
  if (end < 0) throw new Error(`${source}: missing closing --- frontmatter fence`);
  const meta = {};
  for (const line of lines.slice(1, end)) {
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const cut = line.indexOf(":");
    if (cut <= 0) throw new Error(`${source}: malformed frontmatter line: ${line}`);
    const key = line.slice(0, cut).trim();
    let value = line.slice(cut + 1).trim();
    if ((value.startsWith("'") && value.endsWith("'")) || (value.startsWith('"') && value.endsWith('"'))) {
      value = value.slice(1, -1);
    }
    meta[key] = value;
  }
  const body = lines.slice(end + 1).join("\n").replace(/^\s+/, "").replace(/\s+$/, "");
  if (typeof meta.name !== "string" || !meta.name.trim()) throw new Error(`${source}: frontmatter requires name`);
  if (typeof meta.description !== "string" || !meta.description.trim()) throw new Error(`${source}: frontmatter requires description`);
  if (!body) throw new Error(`${source}: empty system prompt body`);
  const list = (key) => meta[key] === undefined ? undefined
    : meta[key].split(",").map((v) => v.trim()).filter(Boolean);
  const context = meta.context ?? "fresh";
  if (context !== "fresh" && context !== "fork") throw new Error(`${source}: context must be fresh|fork`);
  return {
    name: meta.name.trim(),
    aliases: list("aliases") ?? [],
    description: meta.description.trim(),
    model: meta.model,
    thinking: meta.thinking,
    context,
    tools: list("tools"),
    reads: list("reads"),
    output: meta.output,
    body,
    source,
  };
}

/** Load every *.md agent definition in a directory. */
export function loadAgentsDir(dir) {
  const agents = new Map();
  const aliases = new Map();
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".md")).sort()) {
    const def = parseAgentMarkdown(readFileSync(join(dir, file), "utf8"), join(dir, file));
    const key = def.name.toLowerCase();
    if (agents.has(key)) throw new Error(`${def.source}: duplicate agent name ${def.name}`);
    agents.set(key, def);
    for (const alias of def.aliases) {
      const ak = alias.toLowerCase();
      if (ak === key) continue;
      if (agents.has(ak) || aliases.has(ak)) throw new Error(`${def.source}: duplicate alias ${alias}`);
      aliases.set(ak, def);
    }
  }
  return {
    agents,
    /** Resolve by name or alias, case-insensitively; undefined when unknown. */
    resolve(name) {
      if (typeof name !== "string") return undefined;
      const key = name.trim().toLowerCase();
      return agents.get(key) ?? aliases.get(key);
    },
    /** Catalog rows for prompts / list_agents. */
    list() {
      return [...agents.values()].map((a) => ({
        name: a.name,
        description: a.description,
        model: a.model,
        thinking: a.thinking,
        context: a.context,
        ...(a.aliases.length ? { aliases: a.aliases } : {}),
      }));
    },
  };
}
