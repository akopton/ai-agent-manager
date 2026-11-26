import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { nativeSessionDisclosure, parseContextMeasurement } from '@ai-agent-manager/core';
import {
  createTask,
  findConversationTurn,
  sendConversationMessage,
  updateTask,
  getNativeSessionView,
  findProjectConversation,
  listConversationMessages,
  requestConversationTurnStop,
  retryConversationTurn,
  setConversationNativeSession,
  updateConversation,
} from '@ai-agent-manager/database';
import { reply, scope, withFixture, type Fixture } from './conversation-fixtures.js';
import {
  enableNative,
  generations,
  installNativeFake,
  projectFiles,
  waitFor,
  type NativeFake,
} from './native-session-fixtures.js';

// C5.2e — the Claude native-session pilot in the worker, end to end with a stateful fake Claude
// Code (real transcript files in a temporary config directory), a disposable repository and a
// temporary database. No real CLI runs; no real Claude session is touched.

const withNative = async (
  run: (fixture: Fixture, fake: NativeFake) => Promise<void>,
): Promise<void> => {
  const previous = process.env.CLAUDE_CONFIG_DIR;
  try {
    await withFixture(async (fixture) => {
      const fake = installNativeFake(fixture);
      await run(fixture, fake);
    });
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
  }
};

const nativeService = (fixture: Fixture, fake: NativeFake, pilot = true) =>
  fixture.service({ nativeSessionsPilot: pilot, claudeConfigDirectory: fake.configDirectory });

const turnRow = (fixture: Fixture, turnId: string) => {
  const turn = findConversationTurn(fixture.db, turnId);
  assert.ok(turn !== undefined);
  return turn;
};

const optionValue = (args: readonly string[], option: string): string | undefined => {
  const index = args.indexOf(option);
  return index < 0 ? undefined : args[index + 1];
};

const noToolFlags = [
  '--print',
  '--restricted',
  '--strict-mcp-config',
  '--disable-slash-commands',
  '--safe-mode',
];

test('native sessions are off by default: an opted-out Claude turn stays a fresh invocation', async () => {
  await withNative(async (fixture, fake) => {
    const conversationId = fixture.conversation('claude');
    fixture.fakes.claude.setSteps(reply.claude('unused'));
    const service = nativeService(fixture, fake);
    await service.start();
    try {
      const { turnId } = fixture.send(conversationId, 'Hello');
      // The native fake refuses launches without a session option: a fresh launch fails here,
      // which proves no session was requested for a conversation that did not opt in.
      await fixture.waitForTurn(turnId, ['completed', 'failed']);
    } finally {
      await service.stop();
    }
    const [invocation] = fake.invocations();
    assert.ok(invocation !== undefined);
    assert.equal(invocation.error, 'no_session');
    assert.ok(invocation.args.includes('--no-session-persistence'));
    assert.ok(!invocation.args.includes('--session-id') && !invocation.args.includes('--resume'));
    assert.deepEqual(generations(fixture, conversationId), []);
    assert.deepEqual(projectFiles(fake.configDirectory), []);
    const conversation = findProjectConversation(fixture.db, scope(fixture, conversationId));
    assert.ok(conversation !== undefined);
    assert.equal(
      getNativeSessionView(fixture.db, conversation, { pilotEnabled: true }).state,
      'off',
    );
  });
});

test('create, then resume by ID: deltas only, pinned model, no-tool flags on every launch', async () => {
  await withNative(async (fixture, fake) => {
    const conversationId = fixture.conversation('claude');
    enableNative(fixture, conversationId);
    const service = nativeService(fixture, fake);
    await service.start();
    const turnIds: string[] = [];
    try {
      for (const text of ['First question', 'Second question', 'Third question']) {
        const { turnId } = fixture.send(conversationId, text);
        turnIds.push(turnId);
        assert.equal(await fixture.waitForTurn(turnId, ['completed', 'failed']), 'completed');
      }
    } finally {
      await service.stop();
    }
    const [generation, ...more] = generations(fixture, conversationId);
    assert.ok(generation !== undefined);
    assert.equal(more.length, 0);
    assert.equal(generation.status, 'active');
    assert.equal(generation.confirmedTurns, 3);
    assert.equal(generation.pinnedModelId, 'claude-opus-5-5');
    assert.equal(generation.inflightTurnId, null);

    const invocations = fake.invocations();
    assert.equal(invocations.length, 3);
    const [create, resume, resumeAgain] = invocations;
    assert.ok(create !== undefined && resume !== undefined && resumeAgain !== undefined);
    assert.equal(optionValue(create.args, '--session-id'), generation.providerSessionId);
    assert.equal(optionValue(create.args, '--model'), undefined, 'Default is not pinned yet');
    for (const invocation of [resume, resumeAgain]) {
      assert.equal(optionValue(invocation.args, '--resume'), generation.providerSessionId);
      assert.equal(optionValue(invocation.args, '--model'), 'claude-opus-5-5');
    }
    for (const invocation of invocations) {
      for (const flag of noToolFlags) assert.ok(invocation.args.includes(flag), flag);
      assert.equal(optionValue(invocation.args, '--tools'), '');
      assert.equal(optionValue(invocation.args, '--permission-prompts'), 'none');
      assert.equal(optionValue(invocation.args, '--input-format'), 'stream-json');
      assert.ok(!invocation.args.includes('--no-session-persistence'));
      assert.equal(invocation.cwd, generation.sessionDirectory);
    }
    // Seed once; later turns carry only the new message (no duplicate history injection).
    assert.match(create.message ?? '', /<instructions>/);
    assert.match(create.message ?? '', /<conversation_history>/);
    for (const invocation of [resume, resumeAgain]) {
      assert.doesNotMatch(invocation.message ?? '', /<conversation_history>|<instructions>/);
      assert.match(invocation.message ?? '', /<session_note>/);
    }
    assert.doesNotMatch(resumeAgain.message ?? '', /First question|Second question/);
    assert.match(resumeAgain.message ?? '', /Third question/);
    // The provider session holds exactly the confirmed exchanges, once each.
    const transcript = fake.transcript(generation) ?? [];
    assert.equal(transcript.length, 6);
    assert.equal(transcript.filter((entry) => entry.role === 'user').length, 3);
    // Replies prove the session state persisted across processes.
    const messages = listConversationMessages(fixture.db, scope(fixture, conversationId)) ?? [];
    assert.deepEqual(
      messages.filter((message) => message.role === 'assistant').map((message) => message.content),
      ['REPLY after 0 entries', 'REPLY after 2 entries', 'REPLY after 4 entries'],
    );
    assert.equal(generation.checkpointSequence, messages.at(-1)?.sequence);

    // Provider context metrics: occupancy, effective window and reserve from the last read.
    const measurement = parseContextMeasurement(generation.contextMeasurementJson);
    assert.ok(measurement !== null);
    assert.equal(measurement.state, 'fresh');
    assert.equal(measurement.quality, 'reported');
    assert.equal(measurement.limitTokens, 1_000_000);
    assert.equal(measurement.reservedTokens, 33_000);
    assert.equal(measurement.autoCompactThreshold, 967_000);
    assert.equal(
      measurement.usedTokens,
      1000 + transcript.reduce((total, entry) => total + entry.text.length, 0),
    );
    assert.equal(measurement.generation, 1);
    assert.equal(measurement.afterTurnId, turnIds.at(-1));

    // The provider session ID never reaches turn rows or the UI view.
    const conversation = findProjectConversation(fixture.db, scope(fixture, conversationId));
    assert.ok(conversation !== undefined);
    const view = getNativeSessionView(fixture.db, conversation, { pilotEnabled: true });
    assert.equal(view.state, 'active');
    assert.ok(!JSON.stringify(view).includes(generation.providerSessionId));
    for (const turnId of turnIds) {
      assert.ok(!JSON.stringify(turnRow(fixture, turnId)).includes(generation.providerSessionId));
    }
  });
});

test('two conversations get isolated sessions', async () => {
  await withNative(async (fixture, fake) => {
    const first = fixture.conversation('claude');
    const second = fixture.conversation('claude');
    enableNative(fixture, first);
    enableNative(fixture, second);
    const service = nativeService(fixture, fake);
    await service.start();
    try {
      for (const conversationId of [first, second, first, second]) {
        const { turnId } = fixture.send(conversationId, `Message for ${conversationId}`);
        assert.equal(await fixture.waitForTurn(turnId, ['completed', 'failed']), 'completed');
      }
    } finally {
      await service.stop();
    }
    const [a] = generations(fixture, first);
    const [b] = generations(fixture, second);
    assert.ok(a !== undefined && b !== undefined);
    assert.notEqual(a.providerSessionId, b.providerSessionId);
    assert.notEqual(a.sessionDirectory, b.sessionDirectory);
    for (const [generation, conversationId] of [
      [a, first],
      [b, second],
    ] as const) {
      const transcript = fake.transcript(generation) ?? [];
      assert.equal(transcript.length, 4);
      assert.ok(
        transcript
          .filter((entry) => entry.role === 'user')
          .every((entry) => entry.text.includes(conversationId)),
      );
    }
  });
});

test('Stop resets the session and deletes its transcript; Retry seeds a new one without duplicates', async () => {
  await withNative(async (fixture, fake) => {
    const conversationId = fixture.conversation('claude');
    enableNative(fixture, conversationId);
    const service = nativeService(fixture, fake);
    await service.start();
    try {
      const first = fixture.send(conversationId, 'Seed question');
      assert.equal(await fixture.waitForTurn(first.turnId, ['completed', 'failed']), 'completed');
      fake.setModes(['reply', 'hang', 'reply']);
      const stopped = fixture.send(conversationId, 'Please stop me');
      await waitFor(
        () => fake.invocations().length === 2 && turnRow(fixture, stopped.turnId).pid !== null,
        'the second turn to start',
      );
      const [generation] = generations(fixture, conversationId);
      assert.ok(generation !== undefined);
      await waitFor(
        () => (fake.transcript(generation) ?? []).some((entry) => entry.text === 'PARTIAL'),
        'the partial reply to reach the provider transcript',
      );
      requestConversationTurnStop(fixture.db, {
        scope: scope(fixture, conversationId),
        turnId: stopped.turnId,
        now: Date.now(),
      });
      assert.equal(await fixture.waitForTurn(stopped.turnId, ['cancelled']), 'cancelled');
      const [invalidated] = generations(fixture, conversationId);
      assert.equal(invalidated?.status, 'invalidated');
      assert.equal(invalidated?.invalidationReason, 'operator_stop');
      await waitFor(
        () => generations(fixture, conversationId)[0]?.cleanupStatus === 'removed',
        'the transcript cleanup',
      );
      assert.equal(existsSync(fake.transcriptPath(generation)), false);
      assert.equal(existsSync(generation.sessionDirectory), false);

      const retry = retryConversationTurn(fixture.db, {
        scope: scope(fixture, conversationId),
        turnId: stopped.turnId,
        newTurnId: randomUUID(),
        input: { requestId: randomUUID() },
        now: Date.now(),
      });
      assert.equal(await fixture.waitForTurn(retry.turn.id, ['completed', 'failed']), 'completed');
    } finally {
      await service.stop();
    }
    const [old, current] = generations(fixture, conversationId);
    assert.ok(old !== undefined && current !== undefined);
    assert.equal(current.generation, 2);
    assert.notEqual(current.providerSessionId, old.providerSessionId);
    const retryLaunch = fake.invocations().at(-1);
    assert.equal(optionValue(retryLaunch?.args ?? [], '--session-id'), current.providerSessionId);
    // Seeded from SQLite: the confirmed exchange and the retried message, never the partial reply.
    assert.match(retryLaunch?.message ?? '', /Seed question/);
    assert.match(retryLaunch?.message ?? '', /REPLY after 0 entries/);
    assert.doesNotMatch(retryLaunch?.message ?? '', /PARTIAL/);
    const transcript = fake.transcript(current) ?? [];
    assert.equal(transcript.filter((entry) => entry.text.includes('Please stop me')).length, 1);
    assert.equal(transcript.length, 2);
  });
});

test('a provider failure after the message was accepted resets the session', async () => {
  await withNative(async (fixture, fake) => {
    const conversationId = fixture.conversation('claude');
    enableNative(fixture, conversationId);
    fake.setModes(['fail', 'reply']);
    const service = nativeService(fixture, fake);
    await service.start();
    try {
      const failed = fixture.send(conversationId, 'Will fail');
      assert.equal(await fixture.waitForTurn(failed.turnId, ['completed', 'failed']), 'failed');
      const [generation] = generations(fixture, conversationId);
      assert.equal(generation?.invalidationReason, 'turn_failed');
      const retry = retryConversationTurn(fixture.db, {
        scope: scope(fixture, conversationId),
        turnId: failed.turnId,
        newTurnId: randomUUID(),
        input: { requestId: randomUUID() },
        now: Date.now(),
      });
      assert.equal(await fixture.waitForTurn(retry.turn.id, ['completed', 'failed']), 'completed');
    } finally {
      await service.stop();
    }
    const current = generations(fixture, conversationId).at(-1);
    assert.equal(current?.generation, 2);
    assert.equal(current?.confirmedTurns, 1);
    assert.equal((fake.transcript(current!) ?? []).length, 2);
  });
});

test('available tools fail closed after create and after resume', async () => {
  await withNative(async (fixture, fake) => {
    const conversationId = fixture.conversation('claude');
    enableNative(fixture, conversationId);
    fake.setModes(['tools', 'reply', 'tools']);
    const service = nativeService(fixture, fake);
    await service.start();
    try {
      const first = fixture.send(conversationId, 'Tools on create');
      assert.equal(await fixture.waitForTurn(first.turnId, ['completed', 'failed']), 'failed');
      assert.equal(turnRow(fixture, first.turnId).errorCode, 'native_session_tool_policy');
      assert.equal(turnRow(fixture, first.turnId).assistantMessageId, null);
      assert.equal(
        generations(fixture, conversationId)[0]?.invalidationReason,
        'tool_policy_violation',
      );
      const second = fixture.send(conversationId, 'Clean create');
      assert.equal(await fixture.waitForTurn(second.turnId, ['completed', 'failed']), 'completed');
      const third = fixture.send(conversationId, 'Tools on resume');
      assert.equal(await fixture.waitForTurn(third.turnId, ['completed', 'failed']), 'failed');
      assert.equal(turnRow(fixture, third.turnId).errorCode, 'native_session_tool_policy');
    } finally {
      await service.stop();
    }
    const [, second] = generations(fixture, conversationId);
    assert.equal(second?.status, 'invalidated');
    assert.equal(second?.invalidationReason, 'tool_policy_violation');
    const resumed = fake.invocations().at(-1);
    assert.equal(optionValue(resumed?.args ?? [], '--resume'), second?.providerSessionId);
    assert.equal(optionValue(resumed?.args ?? [], '--tools'), '');
  });
});

test('a worker crash during a reply leaves an ambiguous session that is reset, never resumed', async () => {
  await withNative(async (fixture, fake) => {
    const conversationId = fixture.conversation('claude');
    enableNative(fixture, conversationId);
    const first = nativeService(fixture, fake);
    await first.start();
    let lostTurnId = '';
    try {
      const seed = fixture.send(conversationId, 'Seed');
      assert.equal(await fixture.waitForTurn(seed.turnId, ['completed']), 'completed');
      fake.setModes(['reply', 'completeThenHang', 'reply']);
      lostTurnId = fixture.send(conversationId, 'Lost acknowledgement').turnId;
      await waitFor(() => fake.invocations().length === 2, 'the second launch');
      const [generation] = generations(fixture, conversationId);
      assert.ok(generation !== undefined);
      await waitFor(
        () => (fake.transcript(generation) ?? []).some((entry) => entry.text === 'LOST REPLY'),
        'the provider to complete the reply',
      );
      assert.ok(generations(fixture, conversationId)[0]?.launchedAt !== null);
    } finally {
      await first.stop();
    }
    // A crash records nothing: put the rows back into the state a killed worker leaves behind
    // (turn running under a dead worker, generation in flight and launched).
    fixture.connection.sqlite
      .prepare(
        "UPDATE conversation_turns SET status = 'running', worker_instance_id = 'crashed-worker', error_code = NULL, ended_at = NULL WHERE id = ?",
      )
      .run(lostTurnId);
    const crashed = generations(fixture, conversationId)[0];
    assert.ok(crashed !== undefined);
    fixture.connection.sqlite
      .prepare(
        "UPDATE conversation_native_sessions SET status = 'active', invalidation_reason = NULL, invalidated_at = NULL, cleanup_status = NULL, inflight_turn_id = ?, launched_at = ? WHERE id = ?",
      )
      .run(lostTurnId, Date.now(), crashed.id);

    const restarted = fixture.service({
      workerInstanceId: 'worker-b',
      nativeSessionsPilot: true,
      claudeConfigDirectory: fake.configDirectory,
    });
    await restarted.start();
    try {
      assert.equal(turnRow(fixture, lostTurnId).status, 'interrupted');
      const [reset] = generations(fixture, conversationId);
      assert.equal(reset?.status, 'invalidated');
      assert.equal(reset?.invalidationReason, 'ambiguous_turn');
      const next = fixture.send(conversationId, 'After restart');
      assert.equal(await fixture.waitForTurn(next.turnId, ['completed', 'failed']), 'completed');
    } finally {
      await restarted.stop();
    }
    const current = generations(fixture, conversationId).at(-1);
    assert.equal(current?.generation, 2);
    const launch = fake.invocations().at(-1);
    assert.equal(optionValue(launch?.args ?? [], '--session-id'), current?.providerSessionId);
    // The reply the application never received is not part of the new session's seed.
    assert.doesNotMatch(launch?.message ?? '', /LOST REPLY/);
    assert.match(launch?.message ?? '', /REPLY after 0 entries/);
  });
});

test('model, CLI version and launch policy changes start a new generation', async () => {
  await withNative(async (fixture, fake) => {
    const conversationId = fixture.conversation('claude');
    enableNative(fixture, conversationId);
    const service = nativeService(fixture, fake);
    await service.start();
    const send = async (text: string) => {
      const { turnId } = fixture.send(conversationId, text);
      assert.equal(await fixture.waitForTurn(turnId, ['completed', 'failed']), 'completed');
    };
    try {
      await send('One');
      const conversation = findProjectConversation(fixture.db, scope(fixture, conversationId));
      updateConversation(fixture.db, {
        scope: scope(fixture, conversationId),
        input: { revision: conversation?.revision ?? 1, modelId: 'sonnet' },
        now: Date.now(),
      });
      assert.equal(generations(fixture, conversationId)[0]?.invalidationReason, 'model_changed');
      await send('Two');
      const second = generations(fixture, conversationId)[1];
      assert.equal(optionValue(fake.invocations().at(-1)?.args ?? [], '--model'), 'sonnet');
      // As if the CLI had been updated since the generation was created.
      fixture.connection.sqlite
        .prepare("UPDATE conversation_native_sessions SET cli_version = '2.1.300' WHERE id = ?")
        .run(second?.id);
      await send('Three');
      assert.equal(
        generations(fixture, conversationId)[1]?.invalidationReason,
        'cli_version_changed',
      );
      const third = generations(fixture, conversationId)[2];
      fixture.connection.sqlite
        .prepare('UPDATE conversation_native_sessions SET policy_version = 0 WHERE id = ?')
        .run(third?.id);
      await send('Four');
      assert.equal(
        generations(fixture, conversationId)[2]?.invalidationReason,
        'launch_policy_changed',
      );
    } finally {
      await service.stop();
    }
    assert.equal(generations(fixture, conversationId).length, 4);
  });
});

test('measurements: missing, estimated and compaction are labelled honestly', async () => {
  await withNative(async (fixture, fake) => {
    const conversationId = fixture.conversation('claude');
    enableNative(fixture, conversationId);
    fake.setModes(['noUsage', 'estimated', 'compact']);
    const service = nativeService(fixture, fake);
    await service.start();
    const measurements = [];
    try {
      for (const text of ['A', 'B', 'C']) {
        const { turnId } = fixture.send(conversationId, text);
        assert.equal(await fixture.waitForTurn(turnId, ['completed', 'failed']), 'completed');
        measurements.push(
          parseContextMeasurement(
            generations(fixture, conversationId)[0]?.contextMeasurementJson ?? null,
          ),
        );
      }
    } finally {
      await service.stop();
    }
    const [missing, estimated, compacted] = measurements;
    assert.equal(missing?.state, 'unavailable');
    assert.equal(missing?.usedTokens, null);
    assert.equal(estimated?.state, 'fresh');
    assert.equal(estimated?.quality, 'estimated');
    assert.equal(compacted?.quality, 'reported');
    assert.deepEqual(compacted?.compactions, [
      { trigger: 'auto', preTokens: 5000, postTokens: null },
    ]);
  });
});

test('turning the pilot off or opting out falls back to fresh invocations and cleans up only owned files', async () => {
  await withNative(async (fixture, fake) => {
    const conversationId = fixture.conversation('claude');
    enableNative(fixture, conversationId);
    const first = nativeService(fixture, fake);
    await first.start();
    try {
      const { turnId } = fixture.send(conversationId, 'Native');
      assert.equal(await fixture.waitForTurn(turnId, ['completed']), 'completed');
    } finally {
      await first.stop();
    }
    const [generation] = generations(fixture, conversationId);
    assert.ok(generation !== undefined);
    // Unrelated Claude sessions: one in the same project folder, one elsewhere.
    const projectFolder = join(
      fake.configDirectory,
      'projects',
      generation.sessionDirectory.replace(/[^a-zA-Z0-9]/g, '-'),
    );
    const unrelatedSameFolder = join(projectFolder, `${randomUUID()}.jsonl`);
    const unrelatedFolder = join(fake.configDirectory, 'projects', '-Users-someone-project');
    mkdirSync(unrelatedFolder, { recursive: true });
    writeFileSync(unrelatedSameFolder, '{}\n');
    writeFileSync(join(unrelatedFolder, `${randomUUID()}.jsonl`), '{}\n');

    // Pilot off: the next Claude turn is a fresh invocation and the generation is retired.
    fixture.fakes.claude.setSteps(reply.claude('fresh'));
    const off = nativeService(fixture, fake, false);
    await off.start();
    try {
      const { turnId } = fixture.send(conversationId, 'Pilot off');
      await fixture.waitForTurn(turnId, ['completed', 'failed']);
      await waitFor(
        () => generations(fixture, conversationId)[0]?.cleanupStatus === 'removed',
        'cleanup after the pilot was turned off',
      );
    } finally {
      await off.stop();
    }
    const freshLaunch = fake.invocations().at(-1);
    assert.equal(freshLaunch?.error, 'no_session');
    assert.ok(freshLaunch?.args.includes('--no-session-persistence'));
    assert.equal(generations(fixture, conversationId)[0]?.invalidationReason, 'pilot_disabled');
    assert.equal(existsSync(fake.transcriptPath(generation)), false);
    assert.equal(existsSync(unrelatedSameFolder), true, 'another session in the folder is kept');
    assert.equal(projectFiles(fake.configDirectory).length, 2);

    // Opting out: refused while nothing is native; afterwards the setting is off.
    setConversationNativeSession(fixture.db, {
      scope: scope(fixture, conversationId),
      input: { enabled: false },
      pilotEnabled: true,
      now: Date.now(),
    });
    const conversation = findProjectConversation(fixture.db, scope(fixture, conversationId));
    assert.equal(conversation?.nativeSessionAcceptedAt, null);
    assert.equal(conversation?.nativeSessionDisclosureVersion, null);
    assert.ok(nativeSessionDisclosure.version.length > 0);
  });
});

test('Codex conversations stay on the fresh-invocation path even with a stored opt-in', async () => {
  await withNative(async (fixture, fake) => {
    const conversationId = fixture.conversation('codex');
    // The command refuses Codex; force the column to prove the worker ignores it.
    assert.throws(() => enableNative(fixture, conversationId), /Claude Code conversations only/);
    fixture.connection.sqlite
      .prepare(
        'UPDATE conversations SET native_session_accepted_at = ?, native_session_disclosure_version = ? WHERE id = ?',
      )
      .run(Date.now(), nativeSessionDisclosure.version, conversationId);
    fixture.fakes.codex.setSteps(reply.codex('Codex reply'));
    const service = nativeService(fixture, fake);
    await service.start();
    try {
      const { turnId } = fixture.send(conversationId, 'Hello Codex');
      assert.equal(await fixture.waitForTurn(turnId, ['completed', 'failed']), 'completed');
    } finally {
      await service.stop();
    }
    const [invocation] = fixture.fakes.codex.invocations();
    assert.ok(invocation !== undefined);
    assert.equal(invocation.args[0], 'exec');
    assert.ok(invocation.args.includes('--ephemeral'));
    assert.deepEqual(generations(fixture, conversationId), []);
    assert.equal(fake.invocations().length, 0);
  });
});

test('C5.3: a mentioned task enters a session once, and again only after an edit', async () => {
  await withNative(async (fixture, fake) => {
    const conversationId = fixture.conversation('claude');
    enableNative(fixture, conversationId);
    const task = createTask(fixture.db, {
      id: randomUUID(),
      input: {
        projectId: fixture.projectId,
        title: 'Fix login',
        prompt: 'BODY_V1',
        agentRuntime: 'claude',
      },
      now: 1_000,
    });
    const sendMention = (content: string) =>
      sendConversationMessage(fixture.db, {
        scope: scope(fixture, conversationId),
        messageId: randomUUID(),
        turnId: randomUUID(),
        input: {
          requestId: randomUUID(),
          content,
          mentions: [{ kind: 'task', id: task.id, label: '#Fix login' }],
        },
        now: Date.now(),
      }).turn.id;
    const service = nativeService(fixture, fake);
    await service.start();
    try {
      for (const text of ['First #Fix login', 'Again #Fix login']) {
        assert.equal(
          await fixture.waitForTurn(sendMention(text), ['completed', 'failed']),
          'completed',
        );
      }
      updateTask(fixture.db, { id: task.id, input: { prompt: 'BODY_V2' }, now: 2_000 });
      assert.equal(
        await fixture.waitForTurn(sendMention('Edited #Fix login'), ['completed', 'failed']),
        'completed',
      );
    } finally {
      await service.stop();
    }
    const [create, repeat, edited] = fake.invocations();
    assert.match(create?.message ?? '', /BODY_V1/);
    assert.doesNotMatch(repeat?.message ?? '', /BODY_V1/);
    assert.match(repeat?.message ?? '', /already provided earlier in this session/);
    assert.match(edited?.message ?? '', /BODY_V2/);
    assert.equal(generations(fixture, conversationId).length, 1);
  });
});

test('C5.3: Stop then Retry of a message with a mentioned task reseeds the snapshot once', async () => {
  await withNative(async (fixture, fake) => {
    const conversationId = fixture.conversation('claude');
    enableNative(fixture, conversationId);
    const task = createTask(fixture.db, {
      id: randomUUID(),
      input: {
        projectId: fixture.projectId,
        title: 'Fix login',
        prompt: 'SNAPSHOT_BODY',
        agentRuntime: 'claude',
      },
      now: 1_000,
    });
    const service = nativeService(fixture, fake);
    await service.start();
    try {
      const first = fixture.send(conversationId, 'Seed question');
      assert.equal(await fixture.waitForTurn(first.turnId, ['completed', 'failed']), 'completed');
      fake.setModes(['reply', 'hang', 'reply']);
      const stopped = sendConversationMessage(fixture.db, {
        scope: scope(fixture, conversationId),
        messageId: randomUUID(),
        turnId: randomUUID(),
        input: {
          requestId: randomUUID(),
          content: 'Plan #Fix login',
          mentions: [{ kind: 'task', id: task.id, label: '#Fix login' }],
        },
        now: Date.now(),
      }).turn;
      await waitFor(
        () => fake.invocations().length === 2 && turnRow(fixture, stopped.id).pid !== null,
        'the mention turn to start',
      );
      requestConversationTurnStop(fixture.db, {
        scope: scope(fixture, conversationId),
        turnId: stopped.id,
        now: Date.now(),
      });
      assert.equal(await fixture.waitForTurn(stopped.id, ['cancelled']), 'cancelled');
      // The task changes after sending; Retry uses the stored snapshot, not the live task.
      updateTask(fixture.db, { id: task.id, input: { prompt: 'LIVE_BODY' }, now: 2_000 });
      const retry = retryConversationTurn(fixture.db, {
        scope: scope(fixture, conversationId),
        turnId: stopped.id,
        newTurnId: randomUUID(),
        input: { requestId: randomUUID() },
        now: Date.now(),
      });
      assert.equal(retry.turn.referencesJson, stopped.referencesJson);
      assert.equal(await fixture.waitForTurn(retry.turn.id, ['completed', 'failed']), 'completed');
    } finally {
      await service.stop();
    }
    const [, current] = generations(fixture, conversationId);
    assert.equal(current?.generation, 2);
    const retryLaunch = fake.invocations().at(-1);
    assert.match(retryLaunch?.message ?? '', /<instructions>/);
    assert.equal((retryLaunch?.message ?? '').split('SNAPSHOT_BODY').length - 1, 1);
    assert.doesNotMatch(retryLaunch?.message ?? '', /LIVE_BODY/);
  });
});
