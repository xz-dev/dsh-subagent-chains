import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { apply, Config } from '../lib/index.js';
import { loadAgentsDir } from '../lib/agents.js';
import { CHAINS, parseModelSelector, resolveChain } from '../lib/chains.js';
import { classifyResult, runChain } from '../lib/run.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const text = (value) => [{ type: 'text', text: value }];
const run = (stopReason, diagnostic = '', output = []) => ({ id: 'child-1', result: Promise.resolve({ stopReason, diagnostic, output }), dispose: async () => {} });

test('all configured Pi roles have single-source CHAINS primaries and gateway routes', () => {
  const agents = loadAgentsDir(join(ROOT, 'agents'));
  assert.equal(agents.list().length, 15);
  for (const [role, chain] of Object.entries(CHAINS)) {
    const agent = agents.resolve(role);
    assert.ok(agent, role);
    const route = parseModelSelector(chain[0]);
    assert.equal(agent.model, `openai-api-extension/${route.model}`);
    assert.equal(agent.thinking, route.reasoningEffort);
    assert.equal(route.provider, 'gateway');
  }
  assert.equal(agents.resolve('PLAN').name, 'Plan');
  assert.equal(agents.resolve('developer').name, 'worker');
  assert.deepEqual(resolveChain({ agent: 'reviewer', models: ['openai-api-extension/kimi-k3:max'] }).models,
    ['openai-api-extension/kimi-k3:max']);
  for (const selector of ['', 'gateway/model:high', 'openai-api-extension/model:bogus']) {
    assert.throws(() => parseModelSelector(selector));
  }
  assert.throws(() => resolveChain({ agent: 'worker', chain: 'not-a-chain' }));
  assert.equal(CHAINS['ui-leader'].length, 1);
});

test('retry clean failed child including partial work; preserve output and run ids', async () => {
  const calls = [];
  const models = CHAINS.reviewer;
  const receipt = await runChain({ models, startRun: async (route) => {
    calls.push(route);
    return calls.length === 1 ? run('error', 'rate limit', text('partial')) : run('completed', '', text('done'));
  } });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.attempts, 2);
  assert.deepEqual(calls.map((r) => r.model), ['gpt-6-sol', 'glm-5.3']);
  assert.equal(receipt.attemptHistory[0].retryBasis, 'failed_child');
  assert.deepEqual(receipt.attemptHistory[0].output, text('partial'));
  assert.equal(receipt.attemptHistory[0].runId, 'child-1');
  assert.equal(receipt.text, 'done');
});

test('no replay after abort, setup block, infrastructure exception, or failed dispose', async () => {
  for (const outcome of [run('aborted'), run('error', 'Cannot find module tool'), null]) {
    let calls = 0;
    const receipt = await runChain({ models: CHAINS.reviewer, startRun: async () => {
      calls++;
      if (outcome === null) throw new Error('launch failed');
      return outcome;
    } });
    assert.equal(calls, 1);
    assert.ok(['child_not_completed', 'execution_blocked', 'workflow_exception'].includes(receipt.stopReason));
    assert.equal(receipt.remainingModels.length, 2);
    assert.match(receipt.fallbackHint, /This suggestion does not launch another child/);
  }
  let calls = 0;
  const failedDispose = await runChain({ models: CHAINS.reviewer, startRun: async () => {
    calls++;
    return { ...run('error'), dispose: async () => { throw new Error('still active'); } };
  } });
  assert.equal(calls, 1);
  assert.equal(failedDispose.stopReason, 'workflow_exception');
  assert.match(failedDispose.error, /still active/);
  assert.equal(classifyResult({ stopReason: 'max-tokens', output: [] }).canRetry, true);
  assert.equal(classifyResult({ stopReason: 'refusal', output: [] }).canRetry, true);
  assert.equal(classifyResult({ stopReason: 'error' }).stopReason, 'workflow_exception');
});

test('tools dispatch named roles with fork/fresh, per-role tool scope, effort and guarded intercom ask', async () => {
  const tools = new Map();
  const listeners = new Map();
  const starts = [];
  const ctx = {
    logger: { info() {} },
    tools: { register(t) { assert.ok(!tools.has(t.name)); tools.set(t.name, t); } },
    on(event, callback) { listeners.set(event, callback); },
    subagents: {
      getProvider(name) { return ['fork', 'spawn'].includes(name) ? {} : undefined; },
      async start(provider, request) { starts.push({ provider, request }); return run('completed', '', text('finished')); },
    },
    get() { return undefined; },
  };
  apply(ctx, Config({}));
  assert.ok(tools.has('use_agent'));
  assert.ok(tools.has('list_chain_agents'));
  const exec = { agent: { id: 'parent', session: { header: {} } }, signal: new AbortController().signal };
  const catalog = await tools.get('list_chain_agents').execute({});
  assert.equal(catalog.agents.length, 15);
  const previous = process.cwd();
  const scratch = mkdtempSync(join(tmpdir(), 'dsh-subagent-test-'));
  process.chdir(scratch);
  try {
    const result = await tools.get('use_agent').execute({ agent: 'Plan', task: 'Make plan' }, exec);
  assert.equal(result.ok, true);
  assert.equal(starts[0].provider, 'fork');
  assert.deepEqual(starts[0].request.agentOptions, { provider: 'gateway', model: 'gpt-6-astra', reasoningEffort: 'max' });
  assert.deepEqual(starts[0].request.toolFilter.allow, ['read', 'grep', 'glob']);
  const fresh = await tools.get('use_agent').execute({ agent: 'researcher', task: 'Research', context: 'fresh' }, exec);
  assert.equal(fresh.ok, true);
  assert.equal(starts[1].provider, 'spawn');
  assert.deepEqual(starts[1].request.toolFilter.allow, ['read', 'write']);
  const next = async () => ({ kind: 'allow' });
  assert.equal((await listeners.get('tools/pre-execute')({ name: 'intercom', arguments: { action: 'ask' }, agent: { session: { header: { origin: 'subagent' } } } }, next)).kind, 'deny');
  assert.equal((await listeners.get('tools/pre-execute')({ name: 'intercom', arguments: { action: 'send' }, agent: { session: { header: { origin: 'subagent' } } } }, next)).kind, 'allow');
  assert.equal((await listeners.get('tools/pre-execute')({ name: 'intercom', arguments: { action: 'ask' }, agent: { session: { header: {} } } }, next)).kind, 'allow');
  } finally {
    process.chdir(previous);
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('background delegation reports DSH JobOutcome and writes configured output', async () => {
  const tools = new Map();
  let job;
  const jobs = { start(spec) { job = spec; return 'subagent-1'; } };
  const ctx = {
    tools: { register(tool) { tools.set(tool.name, tool); } },
    on() {},
    logger: { info() {} },
    subagents: { getProvider() { return {}; }, start: async () => run('completed', '', text('ready')) },
    get(name) { return name === 'jobs' ? jobs : undefined; },
  };
  apply(ctx, Config({}));
  const exec = { agent: { id: 'parent' }, signal: new AbortController().signal };
  const previous = process.cwd();
  const scratch = mkdtempSync(join(tmpdir(), 'dsh-subagent-job-test-'));
  process.chdir(scratch);
  try {
    const response = await tools.get('use_agent').execute({ agent: 'reviewer', task: 'Review', run_in_background: true }, exec);
  assert.equal(response.jobId, 'subagent-1');
  assert.equal(job.owner, 'parent');
  const outcome = await job.run().done;
  assert.equal(outcome.status, 'completed');
  assert.equal(JSON.parse(outcome.result).model, CHAINS.reviewer[0]);
  } finally {
    process.chdir(previous);
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('effort clamps like Pi clampThinkingLevel (up first, then down)', async () => {
  const { clampEffort } = await import('../lib/chains.js');
  assert.equal(clampEffort('max', ['minimal', 'low', 'medium', 'high', 'xhigh']), 'xhigh');
  assert.equal(clampEffort('medium', ['minimal', 'low', 'high', 'max']), 'high');
  assert.equal(clampEffort('low', ['medium', 'high', 'max']), 'medium');
  assert.equal(clampEffort('high', ['high']), 'high');
  assert.equal(clampEffort('high', []), 'high');
});
