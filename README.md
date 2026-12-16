# dsh-subagent-chains

Named one-shot delegation and ordered model fallback for DeepSeek Harness 0.1.7-rc.2. Bundled 15 Pi role prompts, with original pi-subagents built-in prompts attributed to Nico Bailon (MIT). Agent prompts not copied from DSH or dsh-TUI. Pi agent configuration and current limitations documented in [BEHAVIOR.md](BEHAVIOR.md).

Install with `dsh plugin --profile tui add file:/absolute/path/dsh-subagent-chains-0.1.1.tgz --ignore-scripts`. Bundle patch registers `use_agent` and `list_chain_agents`. Native DSH `subagent`, `subagent_fork`, `list_agents`, `send_message`, `interrupt_agent`, and `workflow` remain untouched. Select a role using `use_agent({agent,task})`; optional `context`, `chain`, `models`, and `run_in_background`. Fetch asynchronous result with native `job_output`. Clean child failure replays full task on next model, including when first attempt produced partial work. A stopped child never triggers automatic fallback. `CHAINS` in `lib/chains.js` alone owns ordered routing; Pi-style selectors convert to provider `gateway`, preserving slash-containing model ids and effort suffixes.

**Not one-to-one supervisor parity:** one-shot children cannot pause for blocking `contact_supervisor`/reply. Do not use for decisions that require in-flight human approval; return the blocker in child result instead. See gaps before enabling daily.

## License

Licensed under [AGPL-3.0-only](LICENSE). Code contributed before 66bc2c6 was released under the MIT License (see [LICENSE-MIT](LICENSE-MIT)); those notices are retained.
