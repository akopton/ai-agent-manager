// Verifies the C5.2d conclusions against the sanitized live fixtures, and the prototype helpers.
// Run: pnpm exec tsx --test prototypes/native-sessions/tests/*.test.ts
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  claudeCompaction,
  contextPercentage,
  fromClaudeContextUsage,
  fromCodexTokenUsage,
} from '../src/context-measurement.js';
import { createSanitizer } from '../src/shared.js';

type Json = Record<string, unknown>;
type FixtureEvent = { direction: 'in' | 'out'; message: Json };

const fixtures = fileURLToPath(new URL('../fixtures/', import.meta.url));
const load = (provider: string, step: string): FixtureEvent[] =>
  JSON.parse(readFileSync(join(fixtures, provider, `${step}.json`), 'utf8')) as FixtureEvent[];
const record = (value: unknown): Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : {};

const codexUsage = (step: string): Json[] =>
  load('codex-0.166.0', step)
    .filter(({ message }) => message.method === 'thread/tokenUsage/updated')
    .map(({ message }) => record(record(message.params).tokenUsage));
const tokens = (usage: Json, key: 'last' | 'total'): number =>
  Number(record(usage[key]).totalTokens);

const claudeContext = (step: string): Json[] =>
  load('claude-2.1.317', step)
    .map(({ message }) => record(record(message.response).response))
    .filter((payload) => typeof payload.totalTokens === 'number');

const common = {
  measuredAt: '2026-11-26T00:00:00.000Z',
  sessionBinding: null,
  applicationTurnId: null,
};

test('Codex tokenUsage.total is cumulative consumption, not retained context', () => {
  const [first, second] = codexUsage('start');
  assert.ok(first && second);
  assert.equal(tokens(second, 'total'), tokens(first, 'last') + tokens(second, 'last'));
  // Retained context grows only by the new exchange, far less than the cumulative total.
  assert.ok(tokens(second, 'last') - tokens(first, 'last') < 100);
  const measurement = fromCodexTokenUsage(second, {
    ...common,
    event: 'turn_completed',
    effectiveModel: 'gpt-6.1-sol',
  });
  assert.equal(measurement.retainedContextTokens, tokens(second, 'last'));
  assert.equal(measurement.contextLimitTokens, 475_000);
  assert.equal(measurement.state, 'fresh');
  assert.equal(measurement.percentage, 2);
});

test('Codex resume re-emits the last snapshot before any new turn', () => {
  const [snapshot] = codexUsage('resume');
  const [, lastOfStart] = codexUsage('start');
  assert.ok(snapshot && lastOfStart);
  assert.deepEqual(snapshot, lastOfStart);
  const measurement = fromCodexTokenUsage(snapshot, {
    ...common,
    event: 'resume_snapshot',
    effectiveModel: null,
  });
  assert.equal(measurement.provenance, 'codex_resume_snapshot');
});

test('Codex interrupted turns repeat the previous snapshot and are marked stale', () => {
  const [beforeTurn, interrupted] = codexUsage('cancel');
  assert.ok(beforeTurn && interrupted);
  assert.deepEqual(interrupted, beforeTurn);
  const completed = load('codex-0.166.0', 'cancel')
    .filter(({ message }) => message.method === 'turn/completed')
    .map(({ message }) => record(record(message.params).turn).status);
  assert.deepEqual(completed, ['interrupted', 'completed']);
  const measurement = fromCodexTokenUsage(interrupted, {
    ...common,
    event: 'turn_interrupted',
    effectiveModel: null,
  });
  assert.equal(measurement.state, 'stale');
  assert.equal(measurement.staleReason, 'turn_interrupted');
});

test('Codex manual compaction emits a contextCompaction item and an estimated snapshot', () => {
  const events = load('codex-0.166.0', 'compact');
  assert.ok(
    events.some(
      ({ message }) =>
        message.method === 'item/completed' &&
        record(record(message.params).item).type === 'contextCompaction',
    ),
  );
  const estimate = codexUsage('compact').find(
    (usage) => record(usage.last).inputTokens === 0 && tokens(usage, 'last') > 0,
  );
  assert.ok(estimate, 'post-compaction snapshot with zero input/output');
  const measurement = fromCodexTokenUsage(estimate, {
    ...common,
    event: 'compaction_completed',
    effectiveModel: null,
  });
  assert.equal(measurement.estimated, true);
  assert.equal(measurement.state, 'stale');
  assert.equal(measurement.staleReason, 'compaction_estimate');
});

test('Codex with every built-in tool feature disabled still executes built-in MCP resource tools', () => {
  const items = load('codex-0.166.0', 'tools')
    .filter(({ message }) => message.method === 'item/completed')
    .map(({ message }) => record(record(message.params).item).type);
  assert.ok(items.includes('mcpToolCall'));
  assert.ok(!items.includes('commandExecution'));
  const control = load('codex-0.166.0', 'tools-control');
  assert.ok(
    control.some(({ message }) => message.method === 'item/commandExecution/requestApproval'),
  );
});

test('Claude get_context_usage is reported after a turn and estimated before the first one', () => {
  const [beforeFirstTurn, afterFirstTurn] = claudeContext('start');
  assert.ok(beforeFirstTurn && afterFirstTurn);
  const initial = fromClaudeContextUsage(beforeFirstTurn, common);
  assert.equal(initial.estimated, true);
  const measured = fromClaudeContextUsage(afterFirstTurn, common);
  assert.equal(measured.estimated, false);
  assert.equal(measured.contextLimitTokens, 1_000_000);
  assert.equal(measured.reservedTokens, 33_000);
  // The provider's integer percentage (0) is not reused; we recompute from raw integers.
  assert.equal(afterFirstTurn.percentage, 0);
  assert.equal(measured.percentage, 0.2);
});

test('Claude measurement after an interrupt mixes API usage with a local estimate', () => {
  const [afterInterrupt] = claudeContext('cancel');
  assert.ok(afterInterrupt);
  const results = load('claude-2.1.317', 'cancel')
    .filter(({ message }) => message.type === 'result')
    .map(({ message }) => message.subtype);
  assert.deepEqual(results, ['error_during_execution', 'success']);
  const measurement = fromClaudeContextUsage(afterInterrupt, {
    ...common,
    interruptedSinceLastTurn: true,
  });
  assert.equal(measurement.estimated, true);
  assert.equal(measurement.state, 'stale');
});

test('Claude manual compaction emits a structured compact_boundary', () => {
  const boundary = load('claude-2.1.317', 'compact').find(
    ({ message }) => message.type === 'system' && message.subtype === 'compact_boundary',
  );
  assert.ok(boundary);
  const compaction = claudeCompaction(boundary.message.compact_metadata);
  assert.equal(compaction.trigger, 'manual');
  assert.ok((compaction.preTokens ?? 0) > (compaction.postTokens ?? Infinity));
});

test('Claude restricted profile advertises no tools, also after --resume', () => {
  for (const step of ['tools', 'tools-after-resume']) {
    const init = load('claude-2.1.317', step).find(
      ({ message }) => message.type === 'system' && message.subtype === 'init',
    );
    assert.ok(init, step);
    assert.deepEqual(init.message.tools, []);
  }
});

test('percentage is withheld for missing or incompatible denominators', () => {
  assert.equal(contextPercentage(10, null, 'fresh'), null);
  assert.equal(contextPercentage(10, 0, 'fresh'), null);
  assert.equal(contextPercentage(10, 100, 'incompatible'), null);
  assert.equal(contextPercentage(1, 3, 'stale'), 33.3);
});

test('sanitizer keeps structure and numbers, redacts text, ids and credentials', () => {
  const { sanitize } = createSanitizer({ omitKeys: ['gridRows'] });
  const output = sanitize({
    type: 'assistant',
    session_id: '0b5f0c1e-0000-4000-8000-000000000001',
    threadId: 'thread-abc',
    text: 'private words',
    cwd: '/Users/someone/repo',
    usage: { input_tokens: 12, output_tokens: 3 },
    apiKeySource: 'none',
    access_token: 'secret',
    email: 'someone@example.com',
    gridRows: [[1]],
    perFile: { '/Users/someone/file.ts': 4 },
    note: 'see 0b5f0c1e-0000-4000-8000-000000000001',
  });
  assert.deepEqual(output, {
    type: 'assistant',
    session_id: '<id-1>',
    threadId: '<id-2>',
    text: '<text:13>',
    cwd: '<text:19>',
    usage: { input_tokens: 12, output_tokens: 3 },
    gridRows: '<omitted>',
    perFile: { '<key:22>': 4 },
    note: '<text-with-ids:40>',
  });
});
