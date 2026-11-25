import assert from 'node:assert/strict';
import { test } from 'node:test';
import { providerInputTotal, type ProviderTelemetry } from '@ai-agent-manager/core';
import { claudeAdapter, codexAdapter } from '../src/index.js';
import type { AgentAdapter } from '../src/contract.js';

// Documentation-derived, content-free examples. No authenticated capture exists in this repo.
// https://learn.chatgpt.com/docs/non-interactive-mode
// https://code.claude.com/docs/en/agent-sdk/cost-tracking
// https://code.claude.com/docs/en/agent-sdk/typescript#sdkcompactboundarymessage
const parse = (adapter: AgentAdapter, events: unknown[]) => {
  const parser = adapter.createOutputParser({ explicitModel: false, telemetry: true });
  return events
    .flatMap((event) => parser.parseLine(JSON.stringify(event)))
    .flatMap((event) =>
      event.type === 'metadata' && event.telemetry !== undefined ? [event.telemetry] : [],
    );
};
const last = (snapshots: ProviderTelemetry[]) => {
  const value = snapshots.at(-1);
  assert.ok(value);
  return value;
};
const counters = {
  input_tokens: 100,
  output_tokens: 8,
  cache_read_input_tokens: 40,
  cache_creation_input_tokens: 20,
};
const assistant = (id: string, usage: unknown = counters) => ({
  type: 'assistant',
  message: { id, model: 'claude-test', usage, content: [] },
});

test('Codex completion usage includes cached input; duplicates replace rather than accumulate', () => {
  const event = {
    type: 'turn.completed',
    usage: { input_tokens: 24763, cached_input_tokens: 24448, output_tokens: 122 },
  };
  const snapshots = parse(codexAdapter, [event, event]);
  assert.equal(snapshots.length, 1);
  const result = last(snapshots);
  assert.deepEqual(result.usage, {
    inputTokens: 24763,
    outputTokens: 122,
    cacheReadInputTokens: 24448,
    cacheCreationInputTokens: null,
    inputIncludesCache: true,
  });
  assert.equal(providerInputTotal(result.usage), 24763);
  assert.equal(result.usageSource, 'provider_result');
});

test('Claude deduplicates message blocks, excludes subagents and replaces fallback with result totals', () => {
  const result = {
    type: 'result',
    subtype: 'success',
    usage: { ...counters, input_tokens: 230, output_tokens: 30 },
    modelUsage: {
      'claude-test': {
        inputTokens: 230,
        outputTokens: 30,
        cacheReadInputTokens: 40,
        cacheCreationInputTokens: 20,
        contextWindow: 200000,
        maxOutputTokens: 32000,
      },
    },
  };
  const snapshots = parse(claudeAdapter, [
    assistant('msg-1'),
    assistant('msg-1'),
    { ...assistant('subagent'), parent_tool_use_id: 'tool-1' },
    assistant('msg-2'),
    result,
    result,
  ]);
  assert.equal(snapshots.length, 3);
  assert.equal(snapshots[0]?.usage?.inputTokens, 100);
  assert.equal(
    snapshots[0]?.usage?.outputTokens,
    null,
    'assistant output is a placeholder, not reliable usage',
  );
  assert.equal(snapshots[1]?.usage?.inputTokens, 200);
  const final = last(snapshots);
  assert.equal(final.usage?.inputTokens, 230);
  assert.equal(final.usage?.outputTokens, 30);
  assert.equal(providerInputTotal(final.usage), 290);
  assert.equal(final.models[0]?.contextWindow, 200000);
  assert.equal(final.models[0]?.usage.inputTokens, 230);
});

test('missing/malformed counters stay unavailable; valid independent fields survive', () => {
  for (const value of [undefined, {}, null, [], 'bad', { input_tokens: -1, output_tokens: 1.5 }]) {
    assert.deepEqual(parse(codexAdapter, [{ type: 'turn.completed', usage: value }]), []);
  }
  const final = last(
    parse(codexAdapter, [
      {
        type: 'turn.completed',
        usage: { input_tokens: '123', output_tokens: 2, cached_input_tokens: Number.MAX_VALUE },
      },
    ]),
  );
  assert.equal(final.usage?.inputTokens, null);
  assert.equal(final.usage?.outputTokens, 2);
  assert.equal(final.usage?.cacheReadInputTokens, null);
  assert.equal(providerInputTotal(final.usage), null);
  const claude = last(
    parse(claudeAdapter, [{ type: 'result', usage: { input_tokens: 2, output_tokens: 3 } }]),
  );
  assert.equal(providerInputTotal(claude.usage), null, 'missing caches are not assumed zero');
  assert.deepEqual(parse(claudeAdapter, [assistant('', counters)]), [
    { usage: null, usageSource: null, models: [], compactions: [] },
  ]);
});

test('observed Claude compaction is bounded and deduplicated; no event means unknown', () => {
  const event = {
    type: 'system',
    subtype: 'compact_boundary',
    uuid: 'boundary-1',
    compact_metadata: { trigger: 'auto', pre_tokens: 1234 },
  };
  const snapshots = parse(claudeAdapter, [event, event]);
  assert.equal(snapshots.length, 1);
  assert.deepEqual(last(snapshots).compactions, [{ trigger: 'auto', preTokens: 1234 }]);
  assert.equal(last(parse(claudeAdapter, [assistant('msg-1')])).compactions.length, 0);
});

test('telemetry is opt-in so task execution parsers retain their existing output', () => {
  for (const adapter of [claudeAdapter, codexAdapter]) {
    const parser = adapter.createOutputParser({ explicitModel: false });
    const events = parser.parseLine(
      JSON.stringify(
        adapter.runtime === 'codex'
          ? { type: 'turn.completed', usage: counters }
          : { type: 'result', usage: counters },
      ),
    );
    assert.ok(events.every((event) => event.type !== 'metadata' || event.telemetry === undefined));
  }
});
