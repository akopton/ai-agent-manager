import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  ConversationError,
  conversationDisclosure,
  conversationReferenceSnapshotsSchema,
  projectSourceDisclosure,
  type ConversationErrorCode,
  type ConversationMentionInput,
} from '@ai-agent-manager/core';
import {
  acceptConversationDisclosure,
  addConversationNote,
  applyMigrations,
  createConversation,
  createDatabase,
  createTask,
  deleteConversationNote,
  finishConversationTurn,
  insertProject,
  listProjectTasks,
  retryConversationTurn,
  sendConversationMessage,
  setProjectSourceAccess,
  updateConversation,
  type DatabaseConnection,
} from '../src/index.js';

// C5.3 — inline mentions reuse the turn reference snapshots: notes through the existing resolver,
// tasks scoped to the conversation's project, files only as paths in Project-Aware Chat. Typing or
// sending a mention never changes a task.

type Db = DatabaseConnection['db'];

const projectA = '00000000-0000-4000-8000-00000000000a';
const projectB = '00000000-0000-4000-8000-00000000000b';
const general = '00000000-0000-4000-8000-000000000101';
const aware = '00000000-0000-4000-8000-000000000102';
const generalScope = { projectId: projectA, conversationId: general };
const awareScope = { projectId: projectA, conversationId: aware };

const withDatabase = (run: (db: Db) => void): void => {
  const directory = mkdtempSync(join(tmpdir(), 'ai-agent-manager-mentions-'));
  const connection = createDatabase({ path: join(directory, 'database.sqlite') });
  try {
    applyMigrations(connection);
    for (const [id, name] of [
      [projectA, 'website'],
      [projectB, 'api'],
    ] as const) {
      insertProject(connection.db, {
        id,
        name,
        localPath: `/repos/${name}`,
        gitCommonDir: `/repos/${name}/.git`,
        remoteName: 'origin',
        defaultBaseBranch: 'main',
        createdAt: 1_000,
        updatedAt: 1_000,
      });
    }
    acceptConversationDisclosure(connection.db, {
      input: { disclosureVersion: conversationDisclosure.version },
      now: 1_000,
    });
    setProjectSourceAccess(connection.db, {
      projectId: projectA,
      input: {
        access: 'allowed',
        gitCommonDir: '/repos/website/.git',
        disclosureVersion: projectSourceDisclosure.version,
      },
      repositoryIdentity: { root: '1:2', common: '1:3' },
      now: 1_000,
    });
    for (const [id, contextMode] of [
      [general, 'general'],
      [aware, 'project_aware'],
    ] as const) {
      createConversation(connection.db, {
        id,
        input: { projectId: projectA, title: 'Plan', agentRuntime: 'claude', contextMode },
        now: 2_000,
      });
    }
    run(connection.db);
  } finally {
    connection.close();
    rmSync(directory, { recursive: true, force: true });
  }
};

const throwsCode = (run: () => unknown, code: ConversationErrorCode, message?: RegExp): void => {
  assert.throws(
    run,
    (error: unknown) =>
      error instanceof ConversationError &&
      error.code === code &&
      (message === undefined || message.test(error.message)),
    `expected ${code}`,
  );
};

const task = (db: Db, projectId: string, title: string, prompt = `Do ${title}`) =>
  createTask(db, {
    id: randomUUID(),
    input: { projectId, title, prompt, agentRuntime: 'claude' },
    now: 1_500,
  });

const send = (
  db: Db,
  scope: typeof generalScope,
  mentions: ConversationMentionInput[],
  {
    requestId = randomUUID(),
    referenceIds = [],
    content = 'Look at these',
  }: { requestId?: string; referenceIds?: string[]; content?: string } = {},
) =>
  sendConversationMessage(db, {
    scope,
    messageId: randomUUID(),
    turnId: randomUUID(),
    input: { requestId, content, referenceIds, mentions },
    now: 4_000,
  });

const snapshots = (json: string) => conversationReferenceSnapshotsSchema.parse(JSON.parse(json));

test('task and note mentions become labelled snapshots; tasks are not changed', () => {
  withDatabase((db) => {
    const login = task(db, projectA, 'Fix login');
    const note = addConversationNote(db, {
      scope: generalScope,
      id: randomUUID(),
      input: { requestId: randomUUID(), content: 'Remember the SSO edge case' },
      now: 3_000,
    }).message;
    const before = listProjectTasks(db, projectA);
    const sent = send(db, generalScope, [
      { kind: 'task', id: login.id, label: '#Fix login' },
      { kind: 'note', id: note.id, label: `&note-${note.sequence}` },
    ]);
    const stored = snapshots(sent.turn.referencesJson);
    assert.deepEqual(
      stored.map((item) => [item.kind, item.sourceId, item.label]),
      [
        ['task', login.id, '#Fix login'],
        ['note', note.id, `&note-${note.sequence}`],
      ],
    );
    const [taskSnapshot] = stored;
    assert.equal(taskSnapshot?.kind, 'task');
    if (taskSnapshot?.kind === 'task') {
      assert.equal(taskSnapshot.title, 'Fix login');
      assert.equal(taskSnapshot.status, 'backlog');
      assert.equal(taskSnapshot.content, 'Do Fix login');
    }
    assert.deepEqual(listProjectTasks(db, projectA), before);
  });
});

test('duplicate titles keep their own identity; cross-project and unknown tasks are refused', () => {
  withDatabase((db) => {
    const first = task(db, projectA, 'Refactor', 'First body');
    const second = task(db, projectA, 'Refactor', 'Second body');
    const foreign = task(db, projectB, 'Refactor');
    throwsCode(
      () => send(db, generalScope, [{ kind: 'task', id: foreign.id, label: '#Refactor' }]),
      'invalid_conversation_input',
      /unavailable in this project/,
    );
    throwsCode(
      () => send(db, generalScope, [{ kind: 'task', id: randomUUID(), label: '#Gone' }]),
      'invalid_conversation_input',
    );
    const sent = send(db, generalScope, [
      { kind: 'task', id: second.id, label: `#Refactor [${second.id.slice(0, 8)}]` },
    ]);
    const [stored] = snapshots(sent.turn.referencesJson);
    assert.equal(stored?.sourceId, second.id);
    assert.equal(stored?.kind === 'task' ? stored.content : null, 'Second body');
    assert.notEqual(stored?.sourceId, first.id);
  });
});

test('labels are display text: a label naming another task does not change the identity', () => {
  withDatabase((db) => {
    const real = task(db, projectA, 'Real');
    task(db, projectA, 'Secret plan');
    const sent = send(db, generalScope, [{ kind: 'task', id: real.id, label: '#Secret plan' }]);
    const [stored] = snapshots(sent.turn.referencesJson);
    assert.equal(stored?.sourceId, real.id);
    assert.equal(stored?.kind === 'task' ? stored.title : null, 'Real');
  });
});

test('deleted notes, messages posing as notes and notes of other conversations are refused', () => {
  withDatabase((db) => {
    const note = addConversationNote(db, {
      scope: generalScope,
      id: randomUUID(),
      input: { requestId: randomUUID(), content: 'Temporary' },
      now: 3_000,
    }).message;
    const elsewhere = addConversationNote(db, {
      scope: awareScope,
      id: randomUUID(),
      input: { requestId: randomUUID(), content: 'Other conversation' },
      now: 3_000,
    }).message;
    throwsCode(
      () => send(db, generalScope, [{ kind: 'note', id: elsewhere.id, label: '&note-1' }]),
      'invalid_conversation_input',
    );
    const chat = send(db, generalScope, [], { content: 'A chat message' });
    finishConversationTurn(
      db,
      chat.turn.id,
      { status: 'completed', reply: 'ok', effectiveModelId: null, exitCode: 0, endedAt: 5_000 },
      { createMessageId: randomUUID },
    );
    throwsCode(
      () => send(db, generalScope, [{ kind: 'note', id: chat.message.id, label: '&note-2' }]),
      'invalid_conversation_input',
      /not a saved note/,
    );
    deleteConversationNote(db, {
      scope: generalScope,
      noteId: note.id,
      input: { revision: 1 },
      now: 6_000,
    });
    throwsCode(
      () => send(db, generalScope, [{ kind: 'note', id: note.id, label: '&note-1' }]),
      'invalid_conversation_input',
    );
  });
});

test('file mentions need Project-Aware Chat and source sharing; only the path is stored', () => {
  withDatabase((db) => {
    throwsCode(
      () => send(db, generalScope, [{ kind: 'file', path: 'src/app.ts', label: '@src/app.ts' }]),
      'invalid_conversation_input',
      /Project-Aware Chat/,
    );
    const sent = send(db, awareScope, [
      { kind: 'file', path: 'src/lib/app.ts', label: '@src/lib/app.ts' },
    ]);
    assert.deepEqual(snapshots(sent.turn.referencesJson), [
      {
        sourceId: 'file:src/lib/app.ts',
        kind: 'file',
        path: 'src/lib/app.ts',
        label: '@src/lib/app.ts',
      },
    ]);
    finishConversationTurn(
      db,
      sent.turn.id,
      { status: 'completed', reply: 'ok', effectiveModelId: null, exitCode: 0, endedAt: 5_000 },
      { createMessageId: randomUUID },
    );
    setProjectSourceAccess(db, { projectId: projectA, input: { access: 'none' }, now: 6_000 });
    throwsCode(
      () => send(db, awareScope, [{ kind: 'file', path: 'src/app.ts', label: '@src/app.ts' }]),
      'conversation_source_access_required',
    );
  });
});

test('mention inputs refuse traversal, absolute paths, duplicates and too many references', () => {
  withDatabase((db) => {
    for (const path of ['../secret.txt', '/etc/passwd', 'src/../x.ts', 'C:/x.ts', 'src\\x.ts']) {
      throwsCode(
        () => send(db, awareScope, [{ kind: 'file', path, label: `@${path}` }]),
        'invalid_conversation_input',
      );
    }
    const login = task(db, projectA, 'Login');
    throwsCode(
      () =>
        send(db, generalScope, [
          { kind: 'task', id: login.id, label: '#Login' },
          { kind: 'task', id: login.id, label: '#Login again' },
        ]),
      'invalid_conversation_input',
    );
    const many = Array.from({ length: 6 }, (_, index) => ({
      kind: 'file' as const,
      path: `src/file-${index}.ts`,
      label: `@src/file-${index}.ts`,
    }));
    throwsCode(() => send(db, awareScope, many), 'invalid_conversation_input');
    const note = addConversationNote(db, {
      scope: generalScope,
      id: randomUUID(),
      input: { requestId: randomUUID(), content: 'Note' },
      now: 3_000,
    }).message;
    throwsCode(
      () =>
        send(db, generalScope, [{ kind: 'note', id: note.id, label: '&note-1' }], {
          referenceIds: [note.id],
        }),
      'invalid_conversation_input',
    );
  });
});

test('a repeated request returns the stored turn; changed mentions conflict', () => {
  withDatabase((db) => {
    const login = task(db, projectA, 'Login');
    const requestId = randomUUID();
    const mentions: ConversationMentionInput[] = [{ kind: 'task', id: login.id, label: '#Login' }];
    const first = send(db, generalScope, mentions, { requestId });
    const repeated = send(db, generalScope, mentions, { requestId });
    assert.equal(repeated.created, false);
    assert.equal(repeated.turn.id, first.turn.id);
    throwsCode(
      () => send(db, generalScope, [{ ...mentions[0]!, label: '#Other' }], { requestId }),
      'conversation_request_conflict',
    );
    throwsCode(() => send(db, generalScope, [], { requestId }), 'conversation_request_conflict');
  });
});

test('Retry copies the snapshot; file mentions cannot be retried after switching to General Chat', () => {
  withDatabase((db) => {
    const login = task(db, projectA, 'Login', 'Original body');
    const sent = send(db, awareScope, [
      { kind: 'task', id: login.id, label: '#Login' },
      { kind: 'file', path: 'README.md', label: '@README.md' },
    ]);
    finishConversationTurn(
      db,
      sent.turn.id,
      {
        status: 'failed',
        errorCode: 'cli_failed',
        errorMessage: 'Failed',
        effectiveModelId: null,
        exitCode: 1,
        signal: null,
        endedAt: 5_000,
      },
      { createMessageId: randomUUID },
    );
    const retried = retryConversationTurn(db, {
      scope: awareScope,
      turnId: sent.turn.id,
      newTurnId: randomUUID(),
      input: { requestId: randomUUID() },
      now: 6_000,
    });
    assert.equal(retried.turn.referencesJson, sent.turn.referencesJson);
    finishConversationTurn(
      db,
      retried.turn.id,
      {
        status: 'failed',
        errorCode: 'cli_failed',
        errorMessage: 'Failed',
        effectiveModelId: null,
        exitCode: 1,
        signal: null,
        endedAt: 7_000,
      },
      { createMessageId: randomUUID },
    );
    updateConversation(db, {
      scope: awareScope,
      input: { revision: 1, contextMode: 'general' },
      now: 8_000,
    });
    throwsCode(
      () =>
        retryConversationTurn(db, {
          scope: awareScope,
          turnId: retried.turn.id,
          newTurnId: randomUUID(),
          input: { requestId: randomUUID() },
          now: 9_000,
        }),
      'invalid_conversation_input',
      /Project-Aware Chat/,
    );
  });
});

test('historical snapshots without mention fields still parse', () => {
  const legacy = [
    {
      sourceId: randomUUID(),
      kind: 'note',
      role: 'user',
      sequence: 2,
      content: 'Old note',
    },
  ];
  assert.deepEqual(conversationReferenceSnapshotsSchema.parse(legacy), legacy);
});
