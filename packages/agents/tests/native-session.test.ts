import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { claudeContextUsageSchema } from '@ai-agent-manager/core';
import { claudeAdapter, projectClaudeContextUsage } from '../src/claude-adapter.js';
import type { CliInstallation } from '../src/contract.js';
import {
  getConversationSecurityProfile,
  getNativeSessionSecurityProfile,
} from '../src/conversation-profiles.js';
import {
  findRejectedConversationArguments,
  nativeSessionContextUsageRequest,
  nativeSessionStdin,
  prepareConversationTurn,
} from '../src/conversation-launch.js';

// C5.2e — the native-session launch shape: a separate profile, exactly one session option, the
// no-tool flags on every launch, stream-json stdin, and the numeric context projection.

const installation = (runtime: 'claude' | 'codex', extra: string[] = []): CliInstallation => ({
  runtime,
  executablePath: `/opt/fake/${runtime}`,
  fingerprint: { dev: 1, ino: 2, size: 3, mtimeMs: 4 },
  version: runtime === 'claude' ? '2.1.317' : '0.166.0',
  detectedOptions: [
    '--tools',
    '--disable-slash-commands',
    '--no-session-persistence',
    '--safe-mode',
    '--model',
    '--ephemeral',
    '--skip-git-repo-check',
    ...extra,
  ],
  detectedAt: new Date(0).toISOString(),
});

const nativeOptions = ['--session-id', '--resume', '--input-format'];

const request = (nativeSession?: { mode: 'create' | 'resume'; sessionId: string }) => ({
  turnId: randomUUID(),
  prompt: 'Hello',
  modelId: nativeSession?.mode === 'resume' ? 'claude-opus-5-5' : null,
  scratchDirectory: '/private/tmp/scratch/native/abc',
  ...(nativeSession === undefined ? {} : { nativeSession }),
});

test('the native profile is the fresh no-tool profile without --no-session-persistence', () => {
  const fresh = getConversationSecurityProfile('claude');
  const native = getNativeSessionSecurityProfile('claude');
  assert.ok(native !== undefined);
  assert.notEqual(native.id, fresh.id);
  assert.deepEqual(
    native.launchArguments,
    fresh.launchArguments.filter((argument) => argument !== '--no-session-persistence'),
  );
  assert.ok(native.capabilities.every((capability) => capability.verification === 'unverified'));
  assert.equal(getNativeSessionSecurityProfile('codex'), undefined);
});

test('create and resume prepare exactly one session option, stream-json and the pinned model', () => {
  const sessionId = randomUUID();
  const create = prepareConversationTurn(
    installation('claude', nativeOptions),
    request({ mode: 'create', sessionId }),
  );
  assert.ok(create.ok);
  assert.equal(create.plan.variant, 'native_session');
  assert.equal(create.plan.launchProfileId, 'claude-conversation-native-session-no-tools');
  assert.deepEqual(create.plan.args, [
    '--print',
    '--restricted',
    '--strict-mcp-config',
    '--permission-prompts',
    'none',
    '--tools',
    '',
    '--disable-slash-commands',
    '--safe-mode',
    '--session-id',
    sessionId,
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
  ]);
  const resume = prepareConversationTurn(
    installation('claude', nativeOptions),
    request({ mode: 'resume', sessionId }),
  );
  assert.ok(resume.ok);
  assert.deepEqual(resume.plan.args.slice(9, 11), ['--resume', sessionId]);
  assert.deepEqual(resume.plan.args.slice(-2), ['--model', 'claude-opus-5-5']);
  assert.ok(!resume.plan.args.includes('--no-session-persistence'));
});

test('native launches are refused for Codex, unpinned resumes, old CLIs and bad session IDs', () => {
  const sessionId = randomUUID();
  const codex = prepareConversationTurn(
    installation('codex', nativeOptions),
    request({ mode: 'create', sessionId }),
  );
  assert.equal(codex.ok ? 'ok' : codex.code, 'native_session_unsupported');
  const unpinned = prepareConversationTurn(installation('claude', nativeOptions), {
    ...request({ mode: 'resume', sessionId }),
    modelId: null,
  });
  assert.equal(unpinned.ok ? 'ok' : unpinned.code, 'native_session_unsupported');
  const missingOptions = prepareConversationTurn(
    installation('claude'),
    request({ mode: 'create', sessionId }),
  );
  assert.equal(missingOptions.ok ? 'ok' : missingOptions.code, 'conversation_profile_unsupported');
  const badId = prepareConversationTurn(
    installation('claude', nativeOptions),
    request({ mode: 'create', sessionId: '../other' }),
  );
  assert.equal(badId.ok ? 'ok' : badId.code, 'invalid_request');
  // The fresh invocation is unchanged and still never carries session options.
  const fresh = prepareConversationTurn(installation('claude', nativeOptions), request());
  assert.ok(fresh.ok);
  assert.equal(fresh.plan.variant, 'fresh');
  assert.ok(fresh.plan.args.includes('--no-session-persistence'));
});

test('argument checks: fresh forbids session options; native allows exactly one', () => {
  const id = randomUUID();
  assert.ok(findRejectedConversationArguments('claude', ['--resume', id]).length > 0);
  assert.ok(findRejectedConversationArguments('claude', ['--session-id', id]).length > 0);
  assert.deepEqual(
    findRejectedConversationArguments('claude', ['--session-id', id], 'native_session'),
    [],
  );
  for (const args of [
    [],
    ['--session-id', id, '--resume', id],
    ['--session-id', id, '--continue'],
    ['--session-id', id, '--fork-session'],
    ['--session-id', id, '--allowedTools', 'Read'],
  ]) {
    assert.ok(
      findRejectedConversationArguments('claude', args, 'native_session').length > 0,
      args.join(' '),
    );
  }
});

test('stdin is one stream-json user message; the context request follows separately', () => {
  const line = nativeSessionStdin('Prompt with "quotes"\nand lines');
  assert.ok(line.endsWith('\n'));
  assert.deepEqual(JSON.parse(line), {
    type: 'user',
    message: { role: 'user', content: [{ type: 'text', text: 'Prompt with "quotes"\nand lines' }] },
    parent_tool_use_id: null,
  });
  assert.deepEqual(JSON.parse(nativeSessionContextUsageRequest), {
    type: 'control_request',
    request_id: 'aam-context-usage',
    request: { subtype: 'get_context_usage' },
  });
});

test('the context projection keeps numbers only (sanitized C5.2d fixture shape)', () => {
  // A `get_context_usage` response from the sanitized prototype fixture (Claude Code 2.1.317).
  const fixture = JSON.parse(
    readFileSync(
      fileURLToPath(
        new URL(
          '../../../prototypes/native-sessions/fixtures/claude-2.1.317/start.json',
          import.meta.url,
        ),
      ),
      'utf8',
    ),
  ) as unknown;
  const responses: unknown[] = [];
  const visit = (value: unknown): void => {
    if (typeof value !== 'object' || value === null) return;
    if ('totalTokens' in value && 'categories' in value) responses.push(value);
    for (const child of Object.values(value)) visit(child);
  };
  visit(fixture);
  assert.ok(responses.length >= 2);
  const projected = responses.map(projectClaudeContextUsage);
  for (const value of projected) assert.ok(claudeContextUsageSchema.safeParse(value).success);
  const [beforeFirstTurn, afterFirstTurn] = projected;
  assert.deepEqual(beforeFirstTurn, {
    totalTokens: 1438,
    maxTokens: 1_000_000,
    reservedTokens: 33_000,
    autoCompactThreshold: 967_000,
    autoCompactEnabled: true,
    model: 'claude-opus-5-5',
    lastRequestInputTokens: null,
  });
  assert.equal(afterFirstTurn?.totalTokens, afterFirstTurn?.lastRequestInputTokens);
  assert.equal(projectClaudeContextUsage({ totalTokens: 'x' }), null);
  assert.equal(projectClaudeContextUsage(null), null);
});

test('the parser maps only its own context response and reports the tool count', () => {
  const parser = claudeAdapter.createOutputParser({ explicitModel: false });
  const events = [
    { type: 'system', subtype: 'init', session_id: 's', model: 'm', tools: ['Read'] },
    { type: 'control_response', response: { subtype: 'success', request_id: 'other' } },
    {
      type: 'control_response',
      response: { subtype: 'error', request_id: 'aam-context-usage', error: 'x' },
    },
  ].flatMap((event) => parser.parseLine(JSON.stringify(event)));
  assert.deepEqual(events, [
    { type: 'metadata', sessionId: 's', reportedModelId: 'm', availableToolCount: 1 },
    { type: 'context_usage', usage: null },
  ]);
});
