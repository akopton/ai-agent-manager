import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  conversationDisclosure,
  nativeSessionDisclosure,
  projectSourceDisclosure,
} from '@ai-agent-manager/core';
import {
  abandonNativeSessionTurn,
  acceptConversationDisclosure,
  applyMigrations,
  claimConversationTurn,
  confirmNativeSessionTurn,
  createConversation,
  createDatabase,
  finishConversationTurn,
  getNativeSessionView,
  insertProject,
  listConversationNativeSessions,
  listNativeSessionCleanups,
  markNativeSessionLaunched,
  planNativeSessionTurn,
  reconcileNativeSessions,
  recordNativeSessionCleanup,
  sendConversationMessage,
  setConversationNativeSession,
  setProjectSourceAccess,
  updateConversation,
  findProjectConversation,
  type DatabaseConnection,
  type NativeSessionLaunchFacts,
} from '../src/index.js';

// C5.2e — native session generations in SQLite: explicit opt-in, one active generation, unique
// provider session IDs, binding and checkpoint checks, in-flight markers, restart reconciliation,
// invalidation on settings and source-access changes, and cleanup bookkeeping. No process runs.

type Db = DatabaseConnection['db'];

const projectId = '00000000-0000-4000-8000-00000000000a';
const general = '00000000-0000-4000-8000-000000000101';
const aware = '00000000-0000-4000-8000-000000000102';
const codex = '00000000-0000-4000-8000-000000000103';
const scopeOf = (conversationId: string) => ({ projectId, conversationId });

const facts: NativeSessionLaunchFacts = {
  cliVersion: '2.1.317',
  launchProfileId: 'claude-conversation-native-session-no-tools',
  policyVersion: 1,
  disclosureVersion: conversationDisclosure.version,
};

const withDatabase = (run: (db: Db, connection: DatabaseConnection) => void): void => {
  const directory = mkdtempSync(join(tmpdir(), 'ai-agent-manager-native-'));
  const connection = createDatabase({ path: join(directory, 'database.sqlite') });
  try {
    applyMigrations(connection);
    const db = connection.db;
    insertProject(db, {
      id: projectId,
      name: 'website',
      localPath: '/repos/website',
      gitCommonDir: '/repos/website/.git',
      remoteName: 'origin',
      defaultBaseBranch: 'main',
      createdAt: 1_000,
      updatedAt: 1_000,
    });
    acceptConversationDisclosure(db, {
      input: { disclosureVersion: conversationDisclosure.version },
      now: 1_000,
    });
    setProjectSourceAccess(db, {
      projectId,
      input: {
        access: 'allowed',
        gitCommonDir: '/repos/website/.git',
        disclosureVersion: projectSourceDisclosure.version,
      },
      repositoryIdentity: { root: '1:2', common: '1:3' },
      now: 1_000,
    });
    for (const [id, runtime, contextMode] of [
      [general, 'claude', 'general'],
      [aware, 'claude', 'project_aware'],
      [codex, 'codex', 'general'],
    ] as const) {
      createConversation(db, {
        id,
        input: { projectId, title: id, agentRuntime: runtime, modelId: null, contextMode },
        now: 2_000,
      });
    }
    run(db, connection);
  } finally {
    connection.close();
    rmSync(directory, { recursive: true, force: true });
  }
};

const enable = (db: Db, conversationId: string, pilotEnabled = true) =>
  setConversationNativeSession(db, {
    scope: scopeOf(conversationId),
    input: { enabled: true, disclosureVersion: nativeSessionDisclosure.version },
    pilotEnabled,
    now: 3_000,
  });

/** Sends and claims one turn of a conversation; returns its ID. */
const claimTurn = (db: Db, conversationId: string, content = 'Hello'): string => {
  const { turn } = sendConversationMessage(db, {
    scope: scopeOf(conversationId),
    messageId: randomUUID(),
    turnId: randomUUID(),
    input: { requestId: randomUUID(), content },
    now: 4_000,
  });
  const claim = claimConversationTurn(db, {
    workerInstanceId: 'w',
    now: 4_001,
    maxActivePerRuntime: 5,
  });
  assert.ok(claim.claimed && claim.claim.turn.id === turn.id);
  return turn.id;
};

const plan = (db: Db, turnId: string, checkpointSequence = 0) =>
  planNativeSessionTurn(db, {
    turnId,
    checkpointSequence,
    facts,
    createGenerationId: randomUUID,
    createSessionId: randomUUID,
    sessionDirectoryFor: (id) => `/scratch/native/${id}`,
    now: 5_000,
  });

/** A full confirmed turn: plan, launch, complete, confirm. Returns the reply sequence. */
const confirmedTurn = (db: Db, conversationId: string, checkpointSequence: number): number => {
  const turnId = claimTurn(db, conversationId);
  const planned = plan(db, turnId, checkpointSequence);
  markNativeSessionLaunched(db, { generationId: planned.generation.id, turnId, now: 5_001 });
  const finished = finishConversationTurn(
    db,
    turnId,
    {
      status: 'completed',
      reply: 'Reply',
      effectiveModelId: 'claude-opus-5-5',
      exitCode: 0,
      endedAt: 5_002,
    },
    { createMessageId: randomUUID },
  );
  assert.equal(finished?.status, 'completed');
  const confirmed = confirmNativeSessionTurn(db, {
    generationId: planned.generation.id,
    turnId,
    reportedModelId: 'claude-opus-5-5',
    sentReferenceIds: [],
    contextMeasurementJson: null,
    now: 5_003,
  });
  assert.ok(confirmed !== undefined);
  return confirmed.checkpointSequence;
};

const sessions = (db: Db, conversationId: string) =>
  listConversationNativeSessions(db, conversationId).sort((a, b) => a.generation - b.generation);

test('native sessions are opt-in: off by default, Claude only, pilot flag and disclosure required', () => {
  withDatabase((db) => {
    const conversation = findProjectConversation(db, scopeOf(general));
    assert.ok(conversation !== undefined);
    assert.equal(conversation.nativeSessionAcceptedAt, null);
    assert.equal(getNativeSessionView(db, conversation, { pilotEnabled: true }).state, 'off');
    assert.throws(() => enable(db, general, false), /pilot is turned off/);
    assert.throws(() => enable(db, codex), /Claude Code conversations only/);
    assert.throws(
      () =>
        setConversationNativeSession(db, {
          scope: scopeOf(general),
          input: { enabled: true, disclosureVersion: 'old' },
          pilotEnabled: true,
          now: 3_000,
        }),
      /explanation changed/,
    );
    const enabled = enable(db, general);
    assert.equal(enabled.nativeSessionDisclosureVersion, nativeSessionDisclosure.version);
    // Nothing else changed.
    assert.equal(enabled.revision, conversation.revision);
    assert.equal(enabled.modelId, conversation.modelId);
    const view = getNativeSessionView(db, enabled, { pilotEnabled: true });
    assert.equal(view.state, 'ready');
    assert.equal(getNativeSessionView(db, enabled, { pilotEnabled: false }).state, 'paused');
    // The change is refused while a reply is active.
    claimTurn(db, general);
    assert.throws(
      () =>
        setConversationNativeSession(db, {
          scope: scopeOf(general),
          input: { enabled: false },
          pilotEnabled: true,
          now: 3_000,
        }),
      /still pending/,
    );
  });
});

test('generations: resume only on matching checkpoint; never two active; IDs unique', () => {
  withDatabase((db, connection) => {
    enable(db, general);
    const first = confirmedTurn(db, general, 0);
    const second = confirmedTurn(db, general, first);
    const [generation, ...rest] = sessions(db, general);
    assert.equal(rest.length, 0);
    assert.equal(generation?.confirmedTurns, 2);
    assert.equal(generation?.checkpointSequence, second);
    assert.equal(generation?.pinnedModelId, 'claude-opus-5-5');

    // A history the session does not hold (for example a fresh turn in between) resets it.
    const turnId = claimTurn(db, general);
    const reset = plan(db, turnId, second + 2);
    assert.equal(reset.mode, 'create');
    assert.deepEqual(reset.invalidated, ['history_changed']);
    assert.equal(reset.generation.generation, 2);
    assert.equal(sessions(db, general)[0]?.status, 'invalidated');
    assert.equal(sessions(db, general)[0]?.cleanupStatus, 'pending');

    // The database refuses a second active generation and a reused provider session ID.
    assert.throws(() =>
      connection.sqlite
        .prepare(
          "INSERT INTO conversation_native_sessions (id, conversation_id, generation, agent_runtime, provider_session_id, session_directory, language_mode, context_mode, cli_version, launch_profile_id, policy_version, disclosure_version, status, created_at, updated_at) VALUES (?, ?, 9, 'claude', ?, '/x', 'en', 'general', 'v', 'p', 1, 'd', 'active', 1, 1)",
        )
        .run(randomUUID(), general, randomUUID()),
    );
    assert.throws(() =>
      connection.sqlite
        .prepare(
          "INSERT INTO conversation_native_sessions (id, conversation_id, generation, agent_runtime, provider_session_id, session_directory, language_mode, context_mode, cli_version, launch_profile_id, policy_version, disclosure_version, status, invalidation_reason, cleanup_status, created_at, updated_at) VALUES (?, ?, 1, 'claude', ?, '/x', 'en', 'general', 'v', 'p', 1, 'd', 'invalidated', 'disabled', 'pending', 1, 1)",
        )
        .run(randomUUID(), aware, reset.generation.providerSessionId),
    );
    assert.throws(() =>
      connection.sqlite
        .prepare(
          "INSERT INTO conversation_native_sessions (id, conversation_id, generation, agent_runtime, provider_session_id, session_directory, language_mode, context_mode, cli_version, launch_profile_id, policy_version, disclosure_version, status, created_at, updated_at) VALUES (?, ?, 1, 'codex', ?, '/x', 'en', 'general', 'v', 'p', 1, 'd', 'active', 1, 1)",
        )
        .run(randomUUID(), codex, randomUUID()),
    );
  });
});

test('in-flight turns: unlaunched failures keep the session, launched ones reset it', () => {
  withDatabase((db) => {
    enable(db, general);
    const turnId = claimTurn(db, general);
    const planned = plan(db, turnId);
    // Refused before any process started: nothing reached the provider.
    abandonNativeSessionTurn(db, {
      generationId: planned.generation.id,
      turnId,
      reason: null,
      now: 6_000,
    });
    assert.equal(sessions(db, general)[0]?.status, 'active');
    assert.equal(sessions(db, general)[0]?.inflightTurnId, null);
    finishConversationTurn(
      db,
      turnId,
      {
        status: 'failed',
        errorCode: 'x',
        errorMessage: 'x',
        exitCode: null,
        signal: null,
        effectiveModelId: null,
        endedAt: 6_001,
      },
      { createMessageId: randomUUID },
    );
    const next = claimTurn(db, general, 'Again');
    const again = plan(db, next);
    assert.equal(again.generation.id, planned.generation.id, 'the unused generation is reused');
    markNativeSessionLaunched(db, { generationId: again.generation.id, turnId: next, now: 6_002 });
    abandonNativeSessionTurn(db, {
      generationId: again.generation.id,
      turnId: next,
      reason: 'operator_stop',
      now: 6_003,
    });
    const [stopped] = sessions(db, general);
    assert.equal(stopped?.status, 'invalidated');
    assert.equal(stopped?.invalidationReason, 'operator_stop');
    assert.equal(stopped?.inflightTurnId, null);
    assert.deepEqual(
      listNativeSessionCleanups(db).map((row) => row.id),
      [stopped?.id],
    );
    recordNativeSessionCleanup(db, {
      generationId: stopped?.id ?? '',
      status: 'removed',
      error: null,
      now: 6_004,
    });
    assert.deepEqual(listNativeSessionCleanups(db), []);
  });
});

test('restart: a launched in-flight generation is ambiguous; an unlaunched one is kept', () => {
  withDatabase((db) => {
    enable(db, general);
    enable(db, aware);
    const launchedTurn = claimTurn(db, general);
    const launched = plan(db, launchedTurn);
    markNativeSessionLaunched(db, {
      generationId: launched.generation.id,
      turnId: launchedTurn,
      now: 7_000,
    });
    const quietTurn = claimTurn(db, aware);
    const quiet = plan(db, quietTurn);
    assert.equal(reconcileNativeSessions(db, 7_001), 1);
    assert.equal(sessions(db, general)[0]?.invalidationReason, 'ambiguous_turn');
    assert.equal(sessions(db, aware)[0]?.status, 'active');
    assert.equal(sessions(db, aware)[0]?.inflightTurnId, null);
    assert.equal(sessions(db, aware)[0]?.id, quiet.generation.id);
    // A confirmation that arrives for an invalidated generation never reactivates it.
    finishConversationTurn(
      db,
      launchedTurn,
      { status: 'completed', reply: 'late', effectiveModelId: 'm', exitCode: 0, endedAt: 7_002 },
      { createMessageId: randomUUID },
    );
    confirmNativeSessionTurn(db, {
      generationId: launched.generation.id,
      turnId: launchedTurn,
      reportedModelId: 'm',
      sentReferenceIds: [],
      contextMeasurementJson: null,
      now: 7_003,
    });
    assert.equal(sessions(db, general)[0]?.status, 'invalidated');
  });
});

test('settings, source-access and repository changes invalidate the right generations', () => {
  withDatabase((db, connection) => {
    enable(db, general);
    enable(db, aware);
    confirmedTurn(db, general, 0);
    const awareCheckpoint = confirmedTurn(db, aware, 0);

    // Withdrawing source sharing resets Project-Aware sessions only.
    setProjectSourceAccess(db, { projectId, input: { access: 'none' }, now: 8_000 });
    assert.equal(sessions(db, aware)[0]?.invalidationReason, 'source_access_changed');
    assert.equal(sessions(db, general)[0]?.status, 'active');

    // Allowing again starts over; a later repository rebinding is detected when planning.
    setProjectSourceAccess(db, {
      projectId,
      input: {
        access: 'allowed',
        gitCommonDir: '/repos/website/.git',
        disclosureVersion: projectSourceDisclosure.version,
      },
      repositoryIdentity: { root: '1:2', common: '1:3' },
      now: 8_001,
    });
    const awareTurn = claimTurn(db, aware);
    const reseeded = plan(db, awareTurn, awareCheckpoint);
    assert.equal(reseeded.mode, 'create');
    finishConversationTurn(
      db,
      awareTurn,
      { status: 'completed', reply: 'R', effectiveModelId: 'm', exitCode: 0, endedAt: 8_002 },
      { createMessageId: randomUUID },
    );
    const confirmed = confirmNativeSessionTurn(db, {
      generationId: reseeded.generation.id,
      turnId: awareTurn,
      reportedModelId: 'm',
      sentReferenceIds: [],
      contextMeasurementJson: null,
      now: 8_003,
    });
    connection.sqlite
      .prepare("UPDATE projects SET local_path = '/repos/moved' WHERE id = ?")
      .run(projectId);
    const movedTurn = claimTurn(db, aware);
    const moved = plan(db, movedTurn, confirmed?.checkpointSequence ?? 0);
    assert.deepEqual(moved.invalidated, ['repository_changed']);

    // Changing the model of the General Chat conversation resets its session.
    const conversation = findProjectConversation(db, scopeOf(general));
    updateConversation(db, {
      scope: scopeOf(general),
      input: { revision: conversation?.revision ?? 1, modelId: 'sonnet' },
      now: 8_004,
    });
    assert.equal(sessions(db, general)[0]?.invalidationReason, 'model_changed');

    // Disabling resets too, and the view explains the latest reset without any session ID.
    enable(db, general);
    const disabled = setConversationNativeSession(db, {
      scope: scopeOf(general),
      input: { enabled: false },
      pilotEnabled: true,
      now: 8_005,
    });
    const view = getNativeSessionView(db, disabled, { pilotEnabled: true });
    assert.equal(view.state, 'off');
    for (const row of sessions(db, general)) {
      assert.ok(!JSON.stringify(view).includes(row.providerSessionId));
      assert.ok(!JSON.stringify(view).includes(row.sessionDirectory));
    }
  });
});
