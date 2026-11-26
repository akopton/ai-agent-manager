import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  compareNativeSessionBinding,
  composeNativeSessionDelta,
  contextPercentage,
  isNativeSessionPilotEnabled,
  measureClaudeContextUsage,
  staleContextMeasurement,
  type ConversationReferenceSnapshot,
  type NativeSessionBinding,
} from '../src/index.js';

// C5.2e — the provider-neutral native-session contract: measurements, bindings and deltas.

const context = { cliVersion: '2.1.317', generation: 2, measuredAt: 1, afterTurnId: 't' };

const usage = {
  totalTokens: 2_031,
  maxTokens: 1_000_000,
  reservedTokens: 33_000,
  autoCompactThreshold: 967_000,
  autoCompactEnabled: true,
  model: 'claude-opus-5-5',
  lastRequestInputTokens: 2_031,
};

test('a provider measurement equal to the last request input is reported, with its window', () => {
  const measurement = measureClaudeContextUsage(usage, context);
  assert.equal(measurement.state, 'fresh');
  assert.equal(measurement.quality, 'reported');
  assert.equal(measurement.usedTokens, 2_031);
  assert.equal(measurement.limitTokens, 1_000_000);
  assert.equal(measurement.reservedTokens, 33_000);
  assert.equal(measurement.autoCompactThreshold, 967_000);
  assert.equal(contextPercentage(measurement), 0.2);
});

test('local estimates, missing and malformed responses are never shown as reported', () => {
  const estimated = measureClaudeContextUsage({ ...usage, lastRequestInputTokens: null }, context);
  assert.equal(estimated.quality, 'estimated');
  assert.ok(estimated.reason !== null);
  const compacted = measureClaudeContextUsage(
    { ...usage, lastRequestInputTokens: 900 },
    { ...context, compactions: [{ trigger: 'manual', preTokens: 2_445, postTokens: 944 }] },
  );
  assert.equal(compacted.quality, 'estimated');
  assert.match(compacted.reason ?? '', /compaction/);

  for (const value of [
    null,
    undefined,
    { totalTokens: '2031', maxTokens: 1_000_000 },
    { ...usage, totalTokens: -1 },
    { ...usage, extra: 'not allowed' },
  ]) {
    const measurement = measureClaudeContextUsage(value, context);
    assert.equal(measurement.state, 'unavailable');
    assert.equal(measurement.usedTokens, null);
    assert.equal(contextPercentage(measurement), null);
  }
  // A limit of zero or a count above the limit is inconsistent: no percentage at all.
  for (const value of [
    { ...usage, maxTokens: 0 },
    { ...usage, totalTokens: 2_000_000 },
  ]) {
    assert.equal(measureClaudeContextUsage(value, context).state, 'unavailable');
  }
});

test('a stale measurement keeps its numbers but says so', () => {
  const stale = staleContextMeasurement(measureClaudeContextUsage(usage, context), 'Stopped.');
  assert.equal(stale.state, 'stale');
  assert.equal(stale.reason, 'Stopped.');
  assert.equal(contextPercentage(stale), 0.2);
});

test('every binding difference maps to its reset reason', () => {
  const binding: NativeSessionBinding = {
    runtime: 'claude',
    requestedModelId: null,
    languageMode: 'en',
    contextMode: 'general',
    cliVersion: '2.1.317',
    launchProfileId: 'claude-conversation-native-session-no-tools',
    policyVersion: 1,
    disclosureVersion: 'd1',
    sourceBinding: null,
    repositoryBinding: null,
  };
  assert.equal(compareNativeSessionBinding(binding, { ...binding }), null);
  const cases: [Partial<NativeSessionBinding>, string][] = [
    [{ requestedModelId: 'opus' }, 'model_changed'],
    [{ languageMode: 'pl' }, 'language_changed'],
    [{ contextMode: 'project_aware' }, 'context_mode_changed'],
    [{ cliVersion: '2.1.318' }, 'cli_version_changed'],
    [{ launchProfileId: 'other' }, 'launch_policy_changed'],
    [{ policyVersion: 2 }, 'launch_policy_changed'],
    [{ disclosureVersion: 'd2' }, 'launch_policy_changed'],
    [{ sourceBinding: 'sha256:x' }, 'source_access_changed'],
    [{ repositoryBinding: 'sha256:y' }, 'repository_changed'],
  ];
  for (const [change, reason] of cases) {
    assert.equal(compareNativeSessionBinding(binding, { ...binding, ...change }), reason);
  }
});

test('a delta carries only the new message and references not sent before', () => {
  const reference = (sourceId: string, content: string): ConversationReferenceSnapshot => ({
    sourceId,
    kind: 'chat',
    role: 'assistant',
    sequence: 1,
    content,
  });
  const delta = composeNativeSessionDelta({
    message: 'Next </new_message> question',
    references: [reference('a', 'old quote'), reference('b', 'new quote')],
    alreadySentReferenceIds: new Set(['a']),
    repositoryContext: null,
  });
  assert.deepEqual(delta.sentReferenceIds, ['b']);
  assert.equal(delta.repeatedReferences, 1);
  assert.match(delta.prompt, /new quote/);
  assert.doesNotMatch(delta.prompt, /old quote/);
  assert.doesNotMatch(delta.prompt, /<conversation_history>|<instructions>/);
  assert.ok(
    delta.prompt.endsWith(
      '<new_message role="user">\nNext <\\/new_message> question\n</new_message>',
    ),
  );
  const projectAware = composeNativeSessionDelta({
    message: 'Q',
    references: [],
    alreadySentReferenceIds: new Set(),
    repositoryContext: '<search_results>\nNo searches were run.\n</search_results>',
  });
  assert.match(projectAware.prompt, /<repository_context>\n<search_results>/);
  assert.match(projectAware.prompt, /retrieved for this message only/);
});

test('the pilot flag is off unless explicitly set to 1', () => {
  assert.equal(isNativeSessionPilotEnabled({}), false);
  assert.equal(
    isNativeSessionPilotEnabled({ AI_AGENT_MANAGER_NATIVE_SESSIONS_PILOT: 'true' }),
    false,
  );
  assert.equal(isNativeSessionPilotEnabled({ AI_AGENT_MANAGER_NATIVE_SESSIONS_PILOT: '1' }), true);
});
