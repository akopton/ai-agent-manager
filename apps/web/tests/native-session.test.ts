import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  measureClaudeContextUsage,
  nativeSessionDisclosure,
  nativeSessionViewSchema,
  type NativeSessionView,
} from '@ai-agent-manager/core';
import { ContextIndicator } from '@/components/conversations/context-indicator';
import { ConversationDiagnostics } from '@/components/conversations/conversation-diagnostics';
import { describeContextIndicator, formatTokenCount } from '@/lib/conversations/native-session';

// C5.2e — the header's single context indicator: provider measurements of the native session
// only, honest Unavailable otherwise, and explicit reset and quality labels.

const base: NativeSessionView = nativeSessionViewSchema.parse({
  pilotEnabled: true,
  supported: true,
  enabled: false,
  acceptedAt: null,
  state: 'off',
  generation: null,
  confirmedTurns: 0,
  lastReset: null,
  cleanupPending: 0,
  cleanupFailed: 0,
  measurement: null,
  disclosure: {
    version: nativeSessionDisclosure.version,
    title: nativeSessionDisclosure.title,
    statements: [...nativeSessionDisclosure.statements],
  },
});

const measured = (lastRequestInputTokens: number | null) =>
  measureClaudeContextUsage(
    {
      totalTokens: 812_345,
      maxTokens: 1_000_000,
      reservedTokens: 33_000,
      autoCompactThreshold: 967_000,
      autoCompactEnabled: true,
      model: 'claude-opus-5-5',
      lastRequestInputTokens,
    },
    { cliVersion: '2.1.317', generation: 3, measuredAt: 1, afterTurnId: 't' },
  );

test('token counts are compact', () => {
  assert.equal(formatTokenCount(950), '950');
  assert.equal(formatTokenCount(2_031), '2K');
  assert.equal(formatTokenCount(12_345), '12.3K');
  assert.equal(formatTokenCount(1_000_000), '1M');
  assert.equal(formatTokenCount(1_500_000), '1.5M');
});

test('conversations without a native session show Unavailable, never per-turn sums', () => {
  const off = describeContextIndicator(base);
  assert.equal(off.text, 'Context: Unavailable');
  const codex = describeContextIndicator({
    ...base,
    supported: false,
    enabled: true,
    state: 'paused',
  });
  assert.equal(codex.text, 'Context: Unavailable');
  assert.match(codex.detail, /Claude Code only/);
  const pilotOff = describeContextIndicator({ ...base, enabled: true, state: 'paused' });
  assert.match(pilotOff.detail, /pilot is turned off/);
});

test('an active session shows the provider measurement with window, reserve and quality', () => {
  const view = { ...base, enabled: true, state: 'active' as const, generation: 3 };
  const reported = describeContextIndicator({ ...view, measurement: measured(812_345) });
  assert.equal(reported.text, 'Context 812.3K / 1M · 81.2%');
  assert.equal(reported.tone, 'warning');
  assert.match(reported.detail, /33,000 tokens for automatic compaction/);
  assert.match(reported.detail, /967,000/);
  const estimated = describeContextIndicator({ ...view, measurement: measured(null) });
  assert.equal(estimated.text, 'Context 812.3K / 1M · 81.2% · estimated');
  const inFlight = describeContextIndicator({
    ...view,
    state: 'in_flight',
    measurement: measured(812_345),
  });
  assert.match(inFlight.text, /before current reply/);
  const unavailable = describeContextIndicator({
    ...view,
    measurement: measureClaudeContextUsage(null, {
      cliVersion: '2.1.317',
      generation: 3,
      measuredAt: 1,
      afterTurnId: 't',
    }),
  });
  assert.equal(unavailable.text, 'Context: Unavailable');
});

test('a reset is explained and the next reply starts a new session', () => {
  const reset = describeContextIndicator({
    ...base,
    enabled: true,
    state: 'ready',
    lastReset: {
      generation: 2,
      reason: 'operator_stop',
      explanation: 'A reply was stopped; Claude Code may have kept part of it.',
      at: 1,
      cleanupStatus: 'removed',
      cleanupError: null,
    },
  });
  assert.equal(reset.text, 'Context: session reset');
  assert.match(reset.detail, /stopped.*new native session/);
});

test('the header renders one indicator; diagnostics name the native source', () => {
  const view = {
    ...base,
    enabled: true,
    state: 'active' as const,
    measurement: measured(812_345),
  };
  const header = renderToStaticMarkup(createElement(ContextIndicator, { nativeSession: view }));
  assert.equal(header.match(/data-context-indicator/g)?.length, 1);
  assert.match(header, /Context 812\.3K \/ 1M/);
  const diagnostics = renderToStaticMarkup(
    createElement(ConversationDiagnostics, { turns: [], nativeSession: view }),
  );
  assert.match(diagnostics, /occupancy: 812\.3K \/ 1M · 81\.2% \(native session\)/);
  const fresh = renderToStaticMarkup(createElement(ConversationDiagnostics, { turns: [] }));
  assert.match(fresh, /occupancy: Unavailable/);
});
