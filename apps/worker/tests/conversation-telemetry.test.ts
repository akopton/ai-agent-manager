import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  parseConversationTelemetry,
  projectSourceDisclosure,
  providerInputTotal,
} from '@ai-agent-manager/core';
import {
  findConversationTurn,
  requestConversationTurnStop,
  retryConversationTurn,
  setProjectSourceAccess,
} from '@ai-agent-manager/database';
import { reply, scope, withFixture, type Fixture, type Step } from './conversation-fixtures.js';

const telemetry = (fixture: Fixture, turnId: string) => {
  const value = parseConversationTelemetry(
    findConversationTurn(fixture.db, turnId)?.telemetryJson ?? null,
  );
  assert.ok(value);
  return value;
};
const wait = async (check: () => boolean) => {
  const deadline = Date.now() + 10000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for telemetry');
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};
const usage = {
  type: 'turn.completed',
  usage: { input_tokens: 101, cached_input_tokens: 80, output_tokens: 12 },
};
const codexReply = (text: string): Step[] => [
  ...reply.codex(text).slice(0, -1),
  { stdout: usage },
  { stdout: usage },
];

test('Project-Aware telemetry separates selection/answer and persists exact application input sizes', async () => {
  await withFixture(async (fixture) => {
    writeFileSync(join(fixture.repository.root, 'notes.md'), 'Zażółć 🐈\nSecond line\n');
    setProjectSourceAccess(fixture.db, {
      projectId: fixture.projectId,
      repositoryIdentity: {
        root: `${statSync(fixture.repository.root).dev}:${statSync(fixture.repository.root).ino}`,
        common: `${statSync(fixture.repository.commonDir).dev}:${statSync(fixture.repository.commonDir).ino}`,
      },
      input: {
        access: 'allowed',
        gitCommonDir: fixture.repository.commonDir,
        disclosureVersion: projectSourceDisclosure.version,
      },
      now: Date.now(),
    });
    const conversationId = fixture.conversation('codex', { contextMode: 'project_aware' });
    fixture.fakes.codex.setSequence([
      codexReply(JSON.stringify({ files: [{ path: 'notes.md' }, { path: '.env' }], searches: [] })),
      codexReply('Here is the analysis.'),
    ]);
    const service = fixture.service();
    await service.start();
    try {
      const { turnId } = fixture.send(conversationId, 'Inspect notes.md');
      assert.equal(await fixture.waitForTurn(turnId, ['completed', 'failed']), 'completed');
      const stored = telemetry(fixture, turnId);
      assert.deepEqual(
        stored.invocations.map((item) => [item.stage, item.status]),
        [
          ['selection', 'completed'],
          ['answer', 'completed'],
        ],
      );
      assert.notEqual(stored.invocations[0]?.id, stored.invocations[1]?.id);
      const calls = fixture.fakes.codex.invocations();
      stored.invocations.forEach((item, index) => {
        const prompt = calls[index]?.stdin ?? '';
        assert.equal(item.context.promptBytes, Buffer.byteLength(prompt));
        assert.equal(item.context.promptCharacters, prompt.length);
        assert.equal(item.provider.usage?.inputTokens, 101, 'duplicate completion is not added');
        assert.equal(item.reportedModelId, null, 'Default is not a reported model');
      });
      assert.equal(stored.invocations[0]?.context.historyCharacterLimit, 12000);
      assert.equal(stored.invocations[0]?.context.repository, null);
      const repository = stored.invocations[1]?.context.repository;
      assert.equal(repository?.characters, 'Zażółć 🐈\nSecond line'.length);
      assert.equal(repository?.bytes, Buffer.byteLength('Zażółć 🐈\nSecond line'));
      assert.equal(repository?.rejected, 1);
      assert.equal(repository?.limited, true);
      assert.ok(!JSON.stringify(stored).includes('Zażółć'));
      const other = fixture.conversation('codex');
      assert.notEqual(other, conversationId);
      assert.equal(fixture.send(other, 'Other conversation').turnId === turnId, false);
    } finally {
      await service.stop();
    }
  });
});

test('Stop retains partial Claude observations; Retry starts separate telemetry and deduplicates requests', async () => {
  await withFixture(async (fixture) => {
    const conversationId = fixture.conversation('claude');
    const observed = {
      type: 'assistant',
      message: {
        id: 'msg-1',
        model: 'claude-reported',
        usage: {
          input_tokens: 10,
          output_tokens: 1,
          cache_read_input_tokens: 5,
          cache_creation_input_tokens: 0,
        },
        content: [],
      },
    };
    fixture.fakes.claude.setSteps([{ stdout: observed }, { stdout: observed }, { hang: true }]);
    const service = fixture.service();
    await service.start();
    try {
      const { turnId } = fixture.send(conversationId, 'Question');
      await wait(
        () =>
          parseConversationTelemetry(
            findConversationTurn(fixture.db, turnId)?.telemetryJson ?? null,
          )?.invocations[0]?.provider.usage !== undefined &&
          parseConversationTelemetry(
            findConversationTurn(fixture.db, turnId)?.telemetryJson ?? null,
          )?.invocations[0]?.provider.usage !== null,
      );
      requestConversationTurnStop(fixture.db, {
        scope: scope(fixture, conversationId),
        turnId,
        now: Date.now(),
      });
      assert.equal(await fixture.waitForTurn(turnId, ['cancelled', 'failed']), 'cancelled');
      const before = telemetry(fixture, turnId);
      assert.equal(before.invocations[0]?.status, 'cancelled');
      assert.equal(before.invocations[0]?.reportedModelId, 'claude-reported');
      assert.equal(providerInputTotal(before.invocations[0]?.provider.usage ?? null), 15);
      assert.equal(before.invocations[0]?.provider.usage?.outputTokens, null);
      fixture.fakes.claude.setSteps(reply.claude('Retried answer'));
      const requestId = randomUUID();
      const retried = retryConversationTurn(fixture.db, {
        scope: scope(fixture, conversationId),
        turnId,
        newTurnId: randomUUID(),
        input: { requestId },
        now: Date.now(),
      });
      const duplicate = retryConversationTurn(fixture.db, {
        scope: scope(fixture, conversationId),
        turnId,
        newTurnId: randomUUID(),
        input: { requestId },
        now: Date.now(),
      });
      assert.equal(duplicate.turn.id, retried.turn.id);
      assert.equal(retried.turn.telemetryJson, null);
      assert.equal(
        await fixture.waitForTurn(retried.turn.id, ['completed', 'failed']),
        'completed',
      );
      assert.equal(telemetry(fixture, retried.turn.id).invocations.length, 1);
      assert.equal(telemetry(fixture, retried.turn.id).invocations[0]?.provider.usage, null);
      assert.deepEqual(telemetry(fixture, turnId), before);
    } finally {
      await service.stop();
    }
  });
});

test('restart closes running telemetry without relaunching or losing provider observations', async () => {
  await withFixture(async (fixture) => {
    const conversationId = fixture.conversation('codex');
    fixture.fakes.codex.setSteps(codexReply('First answer'));
    const service = fixture.service();
    await service.start();
    const first = fixture.send(conversationId, 'First');
    await fixture.waitForTurn(first.turnId, ['completed']);
    await service.stop();
    const observed = telemetry(fixture, first.turnId);
    const second = fixture.send(conversationId, 'Interrupted');
    const running = {
      ...observed,
      invocations: observed.invocations.map((item) => ({
        ...item,
        status: 'running',
        endedAt: null,
      })),
    };
    fixture.connection.sqlite
      .prepare(
        "UPDATE conversation_turns SET status = 'running', worker_instance_id = 'crashed-worker', telemetry_json = ? WHERE id = ?",
      )
      .run(JSON.stringify(running), second.turnId);
    const restarted = fixture.service();
    await restarted.start();
    try {
      assert.equal(findConversationTurn(fixture.db, second.turnId)?.status, 'interrupted');
      assert.equal(telemetry(fixture, second.turnId).invocations[0]?.status, 'interrupted');
      assert.deepEqual(
        telemetry(fixture, second.turnId).invocations[0]?.provider,
        observed.invocations[0]?.provider,
      );
      assert.equal(fixture.fakes.codex.invocations().length, 1);
    } finally {
      await restarted.stop();
    }
  });
});

test('source consent remains mandatory; refused source access creates no invocation telemetry', async () => {
  await withFixture(async (fixture) => {
    const conversationId = fixture.conversation('codex', { contextMode: 'project_aware' });
    assert.throws(() => fixture.send(conversationId, 'Read files'), /source/i);
    assert.equal(fixture.fakes.codex.invocations().length, 0);
    for (const table of ['tasks', 'task_runs', 'worker_commands', 'workspaces']) {
      assert.equal(
        fixture.connection.sqlite.prepare(`SELECT count(*) FROM ${table}`).pluck().get(),
        0,
      );
    }
  });
});
