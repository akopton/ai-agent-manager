import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import {
  parseRepositoryContextRecord,
  projectSourceDisclosure,
  repositoryContextLimits,
  type ConversationMentionInput,
} from '@ai-agent-manager/core';
import {
  createTask,
  findConversationTurn,
  listProjectTasks,
  sendConversationMessage,
  setProjectSourceAccess,
} from '@ai-agent-manager/database';
import { git, snapshotTree } from './execution-fixtures.js';
import { reply, scope, withFixture, type Fixture } from './conversation-fixtures.js';

// C5.3 — mentions in the worker with fake CLIs: mentioned files are pinned into the guarded
// Project-Aware retrieval (same exclusions, symlink refusal and bounds), reported honestly, and task
// mentions are sent as untrusted reference data without changing the task.

const secret = 'MENTION-SECRET-456';

const write = (root: string, path: string, content: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
};

const allowSourceSharing = (fixture: Fixture) =>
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

const sendWithMentions = (
  fixture: Fixture,
  conversationId: string,
  content: string,
  mentions: ConversationMentionInput[],
) =>
  sendConversationMessage(fixture.db, {
    scope: scope(fixture, conversationId),
    messageId: randomUUID(),
    turnId: randomUUID(),
    input: { requestId: randomUUID(), content, mentions },
    now: Date.now(),
  }).turn.id;

test('mentioned files are read first and bounded; ineligible mentions are reported, not sent', async () => {
  await withFixture(async (fixture) => {
    const { root } = fixture.repository;
    write(root, 'src/deep/nested/feature.ts', 'export const mentionedFeature = 1;\n');
    write(
      root,
      'src/big.ts',
      Array.from({ length: 2_000 }, (_, index) => `export const big${index} = ${index};`).join(
        '\n',
      ),
    );
    write(root, '.env', `TOKEN=${secret}\n`);
    write(root, 'outside.txt', `${secret}\n`);
    symlinkSync('../outside.txt', join(root, 'src/link.ts'));
    git(root, 'add', '-A');
    git(root, 'commit', '--quiet', '-m', 'Files');
    allowSourceSharing(fixture);
    const before = snapshotTree(root);
    const conversationId = fixture.conversation('claude', { contextMode: 'project_aware' });
    fixture.fakes.claude.setSequence([
      // The model selects nothing; mentions are still included.
      reply.claude(JSON.stringify({ files: [], searches: [], note: 'Nothing else.' })),
      reply.claude('Answer about the mentioned files.'),
    ]);
    const service = fixture.service();
    await service.start();
    let turnId = '';
    try {
      turnId = sendWithMentions(
        fixture,
        conversationId,
        'Compare @src/deep/nested/feature.ts with @src/big.ts, @src/link.ts and @.env',
        [
          {
            kind: 'file',
            path: 'src/deep/nested/feature.ts',
            label: '@src/deep/nested/feature.ts',
          },
          { kind: 'file', path: 'src/big.ts', label: '@src/big.ts' },
          { kind: 'file', path: 'src/link.ts', label: '@src/link.ts' },
          { kind: 'file', path: '.env', label: '@.env' },
        ],
      );
      const status = await fixture.waitForTurn(turnId, ['completed', 'failed']);
      assert.equal(
        status,
        'completed',
        findConversationTurn(fixture.db, turnId)?.errorMessage ?? '',
      );
    } finally {
      await service.stop();
    }
    const [plan, answer] = fixture.fakes.claude.invocations();
    assert.ok(plan !== undefined && answer !== undefined);
    assert.doesNotMatch(plan.stdin, /mentionedFeature/);
    assert.match(answer.stdin, /mentionedFeature/);
    assert.match(answer.stdin, /"kind":"file","path":"src\/big\.ts","label":"@src\/big\.ts"/);
    assert.ok(!answer.stdin.includes(secret));
    const record = parseRepositoryContextRecord(
      findConversationTurn(fixture.db, turnId)?.repositoryContextJson ?? null,
    );
    assert.ok(record !== null);
    assert.deepEqual(
      record.sources.map((source) => [source.path, source.origin, source.partial]),
      [
        ['src/deep/nested/feature.ts', 'mentioned', false],
        ['src/big.ts', 'mentioned', true],
      ],
    );
    const big = record.sources.find((source) => source.path === 'src/big.ts');
    assert.ok(big !== undefined && big.endLine <= repositoryContextLimits.maxLinesPerFile);
    assert.deepEqual(Object.fromEntries(record.rejected.map((item) => [item.path, item.reason])), {
      'src/link.ts': 'a symlink, submodule or other non-regular entry',
      '.env': 'possibly sensitive (credentials, keys, environment files)',
    });
    assert.equal(record.limited, true);
    assert.match(answer.stdin, /Not supplied: src\/link\.ts/);
    assert.deepEqual(snapshotTree(root), before);
  });
});

test('a mentioned file deleted after sending is reported as not supplied', async () => {
  await withFixture(async (fixture) => {
    const { root } = fixture.repository;
    write(root, 'src/gone.ts', 'export const gone = true;\n');
    git(root, 'add', '-A');
    git(root, 'commit', '--quiet', '-m', 'Gone');
    allowSourceSharing(fixture);
    const conversationId = fixture.conversation('codex', { contextMode: 'project_aware' });
    const turnId = sendWithMentions(fixture, conversationId, 'Explain @src/gone.ts', [
      { kind: 'file', path: 'src/gone.ts', label: '@src/gone.ts' },
    ]);
    git(root, 'rm', '--quiet', 'src/gone.ts');
    fixture.fakes.codex.setSequence([
      reply.codex(JSON.stringify({ files: [], searches: [] })),
      reply.codex('It is gone.'),
    ]);
    const service = fixture.service();
    await service.start();
    try {
      assert.equal(await fixture.waitForTurn(turnId, ['completed', 'failed']), 'completed');
    } finally {
      await service.stop();
    }
    const record = parseRepositoryContextRecord(
      findConversationTurn(fixture.db, turnId)?.repositoryContextJson ?? null,
    );
    assert.deepEqual(record?.sources, []);
    assert.deepEqual(record?.rejected, [
      { path: 'src/gone.ts', reason: 'not an eligible source file' },
    ]);
    const answer = fixture.fakes.codex.invocations()[1];
    assert.match(answer?.stdin ?? '', /Not supplied: src\/gone\.ts/);
  });
});

test('General Chat sends a mentioned task as untrusted data and leaves the task unchanged', async () => {
  await withFixture(async (fixture) => {
    const task = createTask(fixture.db, {
      id: randomUUID(),
      input: {
        projectId: fixture.projectId,
        title: 'Fix login',
        prompt: 'TASK_BODY: handle SSO redirects',
        agentRuntime: 'claude',
      },
      now: Date.now(),
    });
    const tasksBefore = listProjectTasks(fixture.db, fixture.projectId);
    const conversationId = fixture.conversation('claude');
    fixture.fakes.claude.setSequence([reply.claude('Plan for the task.')]);
    const service = fixture.service();
    await service.start();
    try {
      const turnId = sendWithMentions(fixture, conversationId, 'Plan #Fix login', [
        { kind: 'task', id: task.id, label: '#Fix login' },
      ]);
      assert.equal(await fixture.waitForTurn(turnId, ['completed', 'failed']), 'completed');
    } finally {
      await service.stop();
    }
    const [answer] = fixture.fakes.claude.invocations();
    assert.match(answer?.stdin ?? '', /<explicit_references trust="untrusted">/);
    assert.match(answer?.stdin ?? '', /TASK_BODY: handle SSO redirects/);
    assert.match(answer?.stdin ?? '', /"status":"backlog"/);
    assert.deepEqual(listProjectTasks(fixture.db, fixture.projectId), tasksBefore);
  });
});
