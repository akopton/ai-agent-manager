import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { conversationTelemetrySchema, type ConversationInvocation } from '@ai-agent-manager/core';
import { ContextDetails } from '@/components/conversations/context-details';
import { conversationTurnViewSchema } from '@/lib/conversations/contracts';

const turn = conversationTurnViewSchema.parse({
  id: 'attempt',
  status: 'completed',
  active: false,
  userMessageId: 'user',
  assistantMessageId: 'reply',
  retryOfTurnId: null,
  agentRuntime: 'codex',
  requestedModelId: null,
  effectiveModelId: null,
  languageMode: 'en',
  cliVersion: null,
  errorCode: null,
  errorMessage: null,
  replyTruncated: false,
  contextMode: 'general',
  contextStage: null,
  repository: null,
  context: null,
  createdAt: 1,
  startedAt: null,
  endedAt: null,
  stopRequestedAt: null,
});
const invocation: ConversationInvocation = {
  id: '00000000-0000-4000-8000-000000000001',
  stage: 'selection',
  status: 'completed',
  startedAt: 1,
  endedAt: 2,
  cliVersion: '0.166.0',
  reportedModelId: null,
  context: {
    promptCharacters: 1000,
    promptBytes: 1010,
    promptByteLimit: 1048576,
    historyIncluded: 2,
    historyOmitted: 4,
    historyCharacters: 50,
    historyBytes: 55,
    historyCharacterLimit: 12000,
    catalogCharacters: 100,
    catalogBytes: 105,
    catalogCharacterLimit: 24000,
    repository: null,
  },
  provider: {
    usage: {
      inputTokens: 100,
      outputTokens: 20,
      cacheReadInputTokens: 80,
      cacheCreationInputTokens: null,
      inputIncludesCache: true,
    },
    usageSource: 'provider_result',
    models: [],
    compactions: [],
  },
};

test('old records disclose unavailable usage and occupancy without a fabricated percentage or model', () => {
  const html = renderToStaticMarkup(createElement(ContextDetails, { turn }));
  assert.match(html, /Context Details/);
  assert.match(html, /Context occupancy: Unavailable/);
  assert.match(html, /Compaction: Unknown/);
  assert.match(html, /History: Unavailable/);
  assert.doesNotMatch(html, /\d+%|Default|200,000/);
});

test('multi-invocation breakdown sums cache-inclusive input once and labels missing observations partial', () => {
  const telemetry = conversationTelemetrySchema.parse({
    version: 1,
    invocations: [
      invocation,
      {
        ...invocation,
        id: '00000000-0000-4000-8000-000000000002',
        stage: 'answer',
        status: 'cancelled',
        provider: { ...invocation.provider, usage: null, usageSource: null },
      },
    ],
  });
  const html = renderToStaticMarkup(
    createElement(ContextDetails, { turn: { ...turn, telemetry } }),
  );
  assert.match(html, /Application turn usage: input 100 \(partial\).*output 20 \(partial\)/);
  assert.match(html, /Source selection/);
  assert.match(html, /Answer.*cancelled/);
  assert.match(html, /2 included · 4 omitted/);
  assert.match(html, /reported model: Unavailable/);
  assert.match(html, /Cache reads are included in input/);
  assert.doesNotMatch(html, /input 180|\d+%/);
});

test('compaction, per-model windows and excerpt omissions stay separate from occupancy', () => {
  const telemetry = conversationTelemetrySchema.parse({
    version: 1,
    invocations: [
      {
        ...invocation,
        context: {
          ...invocation.context,
          repository: {
            characters: 200,
            bytes: 220,
            characterLimit: 60000,
            sources: 2,
            partialSources: 1,
            omitted: 2,
            rejected: 1,
            truncatedSearches: 1,
            limited: true,
          },
        },
        provider: {
          ...invocation.provider,
          compactions: [{ trigger: 'auto', preTokens: 1234 }],
          models: [
            {
              modelId: 'reported-model',
              usage: invocation.provider.usage,
              contextWindow: 200000,
              maxOutputTokens: 32000,
            },
          ],
        },
      },
    ],
  });
  const html = renderToStaticMarkup(
    createElement(ContextDetails, { turn: { ...turn, telemetry } }),
  );
  assert.match(html, /1 observed event/);
  assert.match(html, /pre-compaction 1,234 tokens/);
  assert.match(html, /200 \/ 60,000 characters/);
  assert.match(html, /Recorded omissions 2 · refusals 1 · limited searches 1/);
  assert.match(html, /reported window maximum 200,000/);
  assert.match(html, /Context occupancy: Unavailable/);
});
