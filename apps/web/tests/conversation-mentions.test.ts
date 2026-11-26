import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  conversationDisclosure,
  projectSourceDisclosure,
  type Conversation,
} from '@ai-agent-manager/core';
import { applyMigrations, createDatabase } from '@ai-agent-manager/database';
import { PUT as sourceAccessRoute } from '@/app/api/projects/[projectId]/conversation-source-access/route';
import { POST as noteRoute } from '@/app/api/projects/[projectId]/conversations/[conversationId]/messages/route';
import { GET as mentionsRoute } from '@/app/api/projects/[projectId]/conversations/[conversationId]/mentions/route';
import { GET as getRoute } from '@/app/api/projects/[projectId]/conversations/[conversationId]/route';
import { POST as sendRoute } from '@/app/api/projects/[projectId]/conversations/[conversationId]/turns/route';
import { POST as createRoute } from '@/app/api/projects/[projectId]/conversations/route';
import { POST as createTaskRoute } from '@/app/api/projects/[projectId]/tasks/route';
import { POST as registerRoute } from '@/app/api/projects/route';
import { PUT as conversationSettingsRoute } from '@/app/api/settings/conversations/route';
import {
  MentionChips,
  MentionSuggestionList,
  MentionedText,
} from '@/components/conversations/composer-mentions';
import { ReferencePreviews } from '@/components/conversations/conversation-references';
import {
  conversationDetailResponseSchema,
  conversationMessageResponseSchema,
  conversationResponseSchema,
  projectSourceAccessResponseSchema,
  sendConversationMessageResponseSchema,
} from '@/lib/conversations/contracts';
import {
  containsMentionToken,
  detectMentionTrigger,
  insertMention,
  mentionKeyAction,
  mentionSearchResponseSchema,
  rankMentionSuggestions,
  reconcileMentions,
  removeMentionToken,
  splitMentionSegments,
  toMentionInput,
  type MentionSuggestion,
} from '@/lib/conversations/mentions';
import { apiErrorResponseSchema, projectResponseSchema } from '@/lib/projects/contracts';
import { closeDatabase } from '@/lib/server/database';
import { taskResponseSchema } from '@/lib/tasks/contracts';
import {
  createFixtureDirectory,
  createRepository,
  git,
  removeFixtureDirectory,
  snapshot,
  writeFile,
} from './fixtures';

// C5.3 — unified inline mentions: composer logic (triggers, ranking, keyboard, token tracking),
// rendering, the scoped suggestion API and send-time validation against a disposable repository.

// ---------------------------------------------------------------------------------------------
// Pure composer logic
// ---------------------------------------------------------------------------------------------

test('triggers open at word starts only, never inside words, URLs, emails or code', () => {
  assert.deepEqual(detectMentionTrigger('@', 1), {
    trigger: '@',
    scope: 'all',
    start: 0,
    query: '',
  });
  assert.deepEqual(detectMentionTrigger('see #log', 8), {
    trigger: '#',
    scope: 'task',
    start: 4,
    query: 'log',
  });
  assert.deepEqual(detectMentionTrigger('(&no', 4), {
    trigger: '&',
    scope: 'note',
    start: 1,
    query: 'no',
  });
  assert.equal(detectMentionTrigger('@src/app.ts', 11)?.query, 'src/app.ts');
  for (const [text, caret] of [
    ['mail me@example.com', 19],
    ['https://example.com/#anchor', 27],
    ['a && b', 4],
    ['a &&', 4],
    ['# Heading', 9],
    ['## Heading', 2],
    ['use `@decorator`', 15],
    ['```\n@inside\n', 11],
    ['/command', 8],
    ['@two words', 10],
    ['plain text', 10],
  ] as const) {
    assert.equal(detectMentionTrigger(text, caret), null, text);
  }
  assert.ok(detectMentionTrigger('```\ncode\n```\n@after', 19) !== null);
});

test('insertion replaces the trigger and supports several mentions in multiline text', () => {
  const first = insertMention('Compare @ap', { start: 8, query: 'ap' }, '@src/app.ts');
  assert.deepEqual(first, { text: 'Compare @src/app.ts ', caret: 20 });
  const typed = `${first.text}and\n#lo`;
  const trigger = detectMentionTrigger(typed, typed.length);
  assert.ok(trigger !== null);
  const second = insertMention(typed, trigger, '#Fix login');
  assert.equal(second.text, 'Compare @src/app.ts and\n#Fix login ');
  const mentions = [
    { label: '@src/app.ts', id: 'a' },
    { label: '#Fix login', id: 'b' },
  ];
  assert.deepEqual(reconcileMentions(second.text, mentions), mentions);
  // A trailing space is not duplicated when whitespace already follows.
  assert.equal(insertMention('@x more', { start: 0, query: 'x' }, '@x.ts').text, '@x.ts more');
});

test('editing or deleting a token drops its structured mention; retyping does not restore it', () => {
  const mentions = [
    { label: '#Fix login', id: 'task-1' },
    { label: '#Fix', id: 'task-2' },
  ];
  const text = 'Do #Fix login and #Fix.';
  assert.equal(reconcileMentions(text, mentions).length, 2);
  // Editing one character of the longer token breaks it; the shorter token is still separate.
  const edited = reconcileMentions('Do #Fix logn and #Fix.', mentions);
  assert.deepEqual(
    edited.map((item) => item.id),
    ['task-2'],
  );
  assert.equal(reconcileMentions('Do and.', edited).length, 0);
  assert.equal(containsMentionToken('x#Fix', '#Fix'), false);
  assert.equal(containsMentionToken('(#Fix)', '#Fix'), true);
  assert.equal(removeMentionToken('See @a.ts now', '@a.ts'), 'See now');
  assert.equal(removeMentionToken('See @a.ts', '@b.ts'), 'See @a.ts');
});

test('highlight segments prefer the longest token and ignore partial words', () => {
  assert.deepEqual(
    splitMentionSegments('#Fix login, then #Fix and x#Fix', ['#Fix', '#Fix login']),
    [
      { text: '#Fix login', mention: '#Fix login' },
      { text: ', then ', mention: null },
      { text: '#Fix', mention: '#Fix' },
      { text: ' and x#Fix', mention: null },
    ],
  );
  assert.deepEqual(splitMentionSegments('plain', []), [{ text: 'plain', mention: null }]);
});

test('ranking prefers file names, supports partial paths and removes duplicates', () => {
  const files = [
    'src/app.ts',
    'apps/web/page.tsx',
    'docs/app-notes.md',
    'src/conversation-service.ts',
  ]
    .map((path) => ({ kind: 'file', id: path }))
    .concat([{ kind: 'file', id: 'src/app.ts' }]);
  const keys = (item: { id: string }) => ({
    name: item.id.slice(item.id.lastIndexOf('/') + 1),
    full: item.id,
  });
  assert.deepEqual(
    rankMentionSuggestions(files, 'app', keys).map((item) => item.id),
    ['src/app.ts', 'docs/app-notes.md', 'apps/web/page.tsx'],
  );
  assert.deepEqual(
    rankMentionSuggestions(files, 'web/pa', keys).map((item) => item.id),
    ['apps/web/page.tsx'],
  );
  assert.deepEqual(
    rankMentionSuggestions(files, 'cnvsrv', keys).map((item) => item.id),
    ['src/conversation-service.ts'],
  );
  assert.equal(rankMentionSuggestions(files, '', keys).length, 4);
});

test('keyboard: arrows wrap, Enter/Tab insert, Escape closes, modified Enter keeps its meaning', () => {
  assert.deepEqual(mentionKeyAction({ key: 'ArrowDown' }, 2, 3), { type: 'move', index: 0 });
  assert.deepEqual(mentionKeyAction({ key: 'ArrowUp' }, 0, 3), { type: 'move', index: 2 });
  assert.deepEqual(mentionKeyAction({ key: 'Enter' }, 1, 3), { type: 'select', index: 1 });
  assert.deepEqual(mentionKeyAction({ key: 'Tab' }, 5, 3), { type: 'select', index: 2 });
  assert.deepEqual(mentionKeyAction({ key: 'Escape' }, 0, 0), { type: 'close' });
  assert.deepEqual(mentionKeyAction({ key: 'Enter', ctrlKey: true }, 0, 3), { type: 'none' });
  assert.deepEqual(mentionKeyAction({ key: 'Enter', metaKey: true }, 0, 3), { type: 'none' });
  assert.deepEqual(mentionKeyAction({ key: 'Enter', shiftKey: true }, 0, 3), { type: 'none' });
  assert.deepEqual(mentionKeyAction({ key: 'Enter' }, 0, 0), { type: 'none' });
  assert.deepEqual(mentionKeyAction({ key: 'a' }, 0, 3), { type: 'none' });
});

test('draft mentions become structured inputs; labels never stand in for identity', () => {
  const id = randomUUID();
  assert.deepEqual(
    toMentionInput({ kind: 'task', id, label: '#Same', title: 'Same', detail: 'Task · Backlog' }),
    { kind: 'task', id, label: '#Same' },
  );
  assert.deepEqual(
    toMentionInput({
      kind: 'file',
      id: 'src/a.ts',
      label: '@src/a.ts',
      title: 'a.ts',
      detail: 'src',
    }),
    { kind: 'file', path: 'src/a.ts', label: '@src/a.ts' },
  );
});

// ---------------------------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------------------------

const suggestions: MentionSuggestion[] = [
  { kind: 'file', id: 'src/app.ts', label: '@src/app.ts', title: 'app.ts', detail: 'src' },
  {
    kind: 'task',
    id: randomUUID(),
    label: '#Fix login',
    title: 'Fix login',
    detail: 'Task · Backlog',
  },
  { kind: 'note', id: randomUUID(), label: '&note-3', title: 'SSO idea', detail: 'Note 3' },
];

test('the suggestion list is an accessible listbox with kinds, details and states', () => {
  const html = renderToStaticMarkup(
    createElement(MentionSuggestionList, {
      id: 'm',
      scope: 'all',
      items: suggestions,
      active: 1,
      loading: false,
      error: null,
      files: { available: true, reason: null },
      truncated: true,
      limitReached: false,
      onHover: () => {},
      onSelect: () => {},
    }),
  );
  assert.match(html, /role="listbox"/);
  assert.equal(html.match(/role="option"/g)?.length, 3);
  assert.match(html, /id="m-option-1"[^>]*aria-selected="true"/);
  assert.match(html, /aria-label="File: app.ts, src"/);
  assert.match(html, /aria-label="Task: Fix login, Task · Backlog"/);
  assert.match(html, /aria-label="Note: SSO idea, Note 3"/);
  assert.match(html, /More results exist/);

  const empty = renderToStaticMarkup(
    createElement(MentionSuggestionList, {
      id: 'm',
      scope: 'all',
      items: [],
      active: 0,
      loading: false,
      error: null,
      files: { available: false, reason: 'File mentions need Project-Aware Chat.' },
      truncated: false,
      limitReached: true,
      onHover: () => {},
      onSelect: () => {},
    }),
  );
  assert.match(empty, /No matching files, tasks or notes/);
  assert.match(empty, /File mentions need Project-Aware Chat/);
  assert.match(empty, /reference limit is reached/);
});

test('chips, sent text and provenance distinguish files, tasks and notes', () => {
  const chips = renderToStaticMarkup(
    createElement(MentionChips, { mentions: suggestions, disabled: false, onRemove: () => {} }),
  );
  assert.match(chips, /aria-label="Mentions in this message"/);
  assert.match(chips, /aria-label="Remove mention @src\/app.ts"/);
  assert.match(chips, /aria-label="Remove mention #Fix login"/);
  const text = renderToStaticMarkup(
    createElement(MentionedText, {
      text: 'Use @src/app.ts for #Fix login',
      tokens: ['@src/app.ts', '#Fix login'],
    }),
  );
  assert.equal(text.match(/data-mention=""/g)?.length, 2);
  const provenance = renderToStaticMarkup(
    createElement(ReferencePreviews, {
      references: [
        {
          sourceId: suggestions[1]!.id,
          kind: 'task',
          label: '#Fix login',
          detail: 'Backlog',
          preview: 'Fix login\nHandle SSO',
        },
        {
          sourceId: 'file:src/app.ts',
          kind: 'file',
          label: '@src/app.ts',
          detail: 'src/app.ts',
          preview: 'src/app.ts',
        },
      ],
    }),
  );
  assert.match(provenance, /Task · #Fix login · Backlog/);
  assert.match(provenance, /Handle SSO/);
  assert.match(provenance, /File · @src\/app.ts/);
  assert.match(provenance, /Sources under the reply show the/);
});

// ---------------------------------------------------------------------------------------------
// API: scoped search and send-time validation
// ---------------------------------------------------------------------------------------------

const origin = 'http://127.0.0.1:3000';
const databaseVariable = 'AI_AGENT_MANAGER_DATABASE_PATH';
let directory = '';
let previousDatabasePath: string | undefined;

before(() => {
  directory = createFixtureDirectory();
  previousDatabasePath = process.env[databaseVariable];
  process.env[databaseVariable] = join(directory, 'data', 'database.sqlite');
  const connection = createDatabase({ path: process.env[databaseVariable] });
  try {
    applyMigrations(connection);
  } finally {
    connection.close();
  }
});

after(() => {
  closeDatabase();
  if (previousDatabasePath === undefined) delete process.env[databaseVariable];
  else process.env[databaseVariable] = previousDatabasePath;
  removeFixtureDirectory(directory);
});

const request = (method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, body?: unknown) =>
  new Request(`${origin}${path}`, {
    method,
    headers: {
      host: '127.0.0.1:3000',
      ...(method === 'GET' ? {} : { origin }),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const params = <T extends Record<string, string>>(value: T) => ({ params: Promise.resolve(value) });
const errorOf = async (response: Response) =>
  apiErrorResponseSchema.parse(await response.json()).error;

let counter = 0;
const setUp = async (contextMode: 'general' | 'project_aware') => {
  counter += 1;
  const name = `mentions-${counter}`;
  const root = createRepository(join(directory, name));
  writeFile(join(root, 'src/app.ts'), 'export const app = 1;\n');
  writeFile(join(root, 'src/deep/nested/feature.ts'), 'export const feature = 1;\n');
  writeFile(join(root, '.env'), 'TOKEN=secret\n');
  writeFile(join(root, '.gitignore'), 'ignored.ts\n');
  writeFile(join(root, 'outside.txt'), 'outside\n');
  symlinkSync('../outside.txt', join(root, 'src/link.ts'));
  git(root, 'add', '-A');
  git(root, 'commit', '--quiet', '-m', 'Files');
  writeFile(join(root, 'ignored.ts'), 'ignored\n');
  writeFile(join(root, 'src/untracked.ts'), 'export const draft = 1;\n');
  symlinkSync('../outside.txt', join(root, 'src/untracked-link.ts'));
  const registered = await registerRoute(
    request('POST', '/api/projects', {
      path: root,
      name,
      defaultBaseBranch: 'main',
      remoteName: null,
    }),
  );
  assert.equal(registered.status, 201);
  const projectId = projectResponseSchema.parse(await registered.json()).project.id;
  const created = await createRoute(
    request('POST', `/api/projects/${projectId}/conversations`, { title: 'Plan', contextMode }),
    params({ projectId }),
  );
  const conversation: Conversation = conversationResponseSchema.parse(
    await created.json(),
  ).conversation;
  await conversationSettingsRoute(
    request('PUT', '/api/settings/conversations', {
      enabled: true,
      disclosureVersion: conversationDisclosure.version,
    }),
  );
  return { root, projectId, conversation };
};

const allowSources = async (projectId: string) => {
  const current = await sourceAccessRoute(
    request('PUT', `/api/projects/${projectId}/conversation-source-access`, { access: 'none' }),
    params({ projectId }),
  );
  const view = projectSourceAccessResponseSchema.parse(await current.json()).sourceAccess;
  const allowed = await sourceAccessRoute(
    request('PUT', `/api/projects/${projectId}/conversation-source-access`, {
      access: 'allowed',
      gitCommonDir: view.gitCommonDir,
      disclosureVersion: projectSourceDisclosure.version,
    }),
    params({ projectId }),
  );
  assert.equal(allowed.status, 200);
};

const search = async (projectId: string, conversationId: string, q: string, scope = 'all') => {
  const response = await mentionsRoute(
    request(
      'GET',
      `/api/projects/${projectId}/conversations/${conversationId}/mentions?${new URLSearchParams({ q, scope })}`,
    ),
    params({ projectId, conversationId }),
  );
  assert.equal(response.status, 200);
  return mentionSearchResponseSchema.parse(await response.json());
};

const createTask = async (projectId: string, title: string, prompt = `Do ${title}`) => {
  const response = await createTaskRoute(
    request('POST', `/api/projects/${projectId}/tasks`, { title, prompt, agentRuntime: 'claude' }),
    params({ projectId }),
  );
  assert.equal(response.status, 201);
  return taskResponseSchema.parse(await response.json()).task;
};

const sendWith = (
  projectId: string,
  conversationId: string,
  mentions: unknown[],
  content = 'Look',
  requestId = randomUUID(),
) =>
  sendRoute(
    request('POST', `/api/projects/${projectId}/conversations/${conversationId}/turns`, {
      requestId,
      content,
      mentions,
    }),
    params({ projectId, conversationId }),
  );

test('file suggestions are eligible repository paths only, and need Project-Aware + consent', async () => {
  const { root, projectId, conversation } = await setUp('project_aware');
  const before = snapshot(root);
  const denied = await search(projectId, conversation.id, 'app');
  assert.equal(denied.files.available, false);
  assert.match(denied.files.reason ?? '', /source sharing/);
  assert.equal(denied.items.filter((item) => item.kind === 'file').length, 0);

  await allowSources(projectId);
  const all = await search(projectId, conversation.id, '');
  const paths = all.items.filter((item) => item.kind === 'file').map((item) => item.id);
  assert.ok(paths.includes('src/app.ts'));
  assert.ok(paths.includes('src/deep/nested/feature.ts'));
  assert.ok(paths.includes('src/untracked.ts'));
  for (const refused of ['.env', 'ignored.ts', 'src/link.ts', 'src/untracked-link.ts']) {
    assert.ok(!paths.includes(refused), refused);
  }
  assert.ok(!JSON.stringify(all).includes(root), 'no machine-specific absolute path');
  const nested = await search(projectId, conversation.id, 'nested/feat');
  assert.deepEqual(nested.items[0], {
    kind: 'file',
    id: 'src/deep/nested/feature.ts',
    label: '@src/deep/nested/feature.ts',
    title: 'feature.ts',
    detail: 'src/deep/nested',
  });
  assert.deepEqual(snapshot(root), before, 'searching never changes the repository');

  const general = await setUp('general');
  await allowSources(general.projectId);
  const chat = await search(general.projectId, general.conversation.id, 'app');
  assert.equal(chat.files.available, false);
  assert.match(chat.files.reason ?? '', /Project-Aware Chat/);
});

test('task and note suggestions are scoped, typed by trigger and disambiguate duplicate titles', async () => {
  const { projectId, conversation } = await setUp('general');
  const other = await setUp('general');
  const first = await createTask(projectId, 'Refactor auth');
  const second = await createTask(projectId, 'Refactor auth');
  await createTask(other.projectId, 'Refactor auth elsewhere');
  const noted = await noteRoute(
    request('POST', `/api/projects/${projectId}/conversations/${conversation.id}/messages`, {
      requestId: randomUUID(),
      content: 'Refactor idea\nMore detail',
    }),
    params({ projectId, conversationId: conversation.id }),
  );
  const note = conversationMessageResponseSchema.parse(await noted.json()).message;

  const tasks = await search(projectId, conversation.id, 'refactor', 'task');
  assert.deepEqual(
    tasks.items.map((item) => item.kind),
    ['task', 'task'],
  );
  assert.deepEqual(
    new Set(tasks.items.map((item) => item.label)),
    new Set([
      `#Refactor auth [${first.id.slice(0, 8)}]`,
      `#Refactor auth [${second.id.slice(0, 8)}]`,
    ]),
  );
  assert.deepEqual(
    new Set(tasks.items.map((item) => item.detail)),
    new Set([
      `Task · Backlog · ${first.id.slice(0, 8)}`,
      `Task · Backlog · ${second.id.slice(0, 8)}`,
    ]),
  );
  const notes = await search(projectId, conversation.id, 'refactor', 'note');
  assert.deepEqual(notes.items, [
    {
      kind: 'note',
      id: note.id,
      label: `&note-${note.sequence}`,
      title: 'Refactor idea',
      detail: `Note ${note.sequence}`,
    },
  ]);
  const everything = await search(projectId, conversation.id, 'refactor');
  assert.equal(everything.items.length, 3);

  const crossOrigin = await mentionsRoute(
    new Request(`${origin}/api/projects/${projectId}/conversations/${conversation.id}/mentions`, {
      headers: { host: '127.0.0.1:3000', 'sec-fetch-site': 'cross-site' },
    }),
    params({ projectId, conversationId: conversation.id }),
  );
  assert.equal(crossOrigin.status, 403);
  const foreign = await mentionsRoute(
    request('GET', `/api/projects/${other.projectId}/conversations/${conversation.id}/mentions`),
    params({ projectId: other.projectId, conversationId: conversation.id }),
  );
  assert.equal(foreign.status, 404);
});

test('sending validates files again, stores structured references and renders them after reload', async () => {
  const { root, projectId, conversation } = await setUp('project_aware');
  await allowSources(projectId);
  const task = await createTask(projectId, 'Fix login', 'Handle SSO');

  for (const [path, pattern] of [
    ['.env', /possibly sensitive/],
    ['ignored.ts', /ignored/i],
    ['src/link.ts', /symlink/],
    ['src/untracked-link.ts', /symlink/],
    ['src/missing.ts', /no longer exists/],
  ] as const) {
    const refused = await sendWith(projectId, conversation.id, [
      { kind: 'file', path, label: `@${path}` },
    ]);
    assert.equal(refused.status, 400, path);
    assert.match((await errorOf(refused)).message, pattern, path);
  }
  for (const path of ['../outside.txt', join(root, 'src/app.ts')]) {
    const invalid = await sendWith(projectId, conversation.id, [
      { kind: 'file', path, label: `@${path}` },
    ]);
    assert.equal(invalid.status, 400, path);
  }

  const content = 'Compare @src/app.ts with #Fix login';
  const requestId = randomUUID();
  const mentions = [
    { kind: 'file', path: 'src/app.ts', label: '@src/app.ts' },
    { kind: 'task', id: task.id, label: '#Fix login' },
  ];
  const sent = await sendWith(projectId, conversation.id, mentions, content, requestId);
  assert.equal(sent.status, 202);
  const body = sendConversationMessageResponseSchema.parse(await sent.json());
  assert.deepEqual(
    body.turn.references?.map((item) => [item.kind, item.label, item.detail]),
    [
      ['file', '@src/app.ts', 'src/app.ts'],
      ['task', '#Fix login', 'Backlog'],
    ],
  );
  // A repeated request returns the stored turn even after the file disappears.
  git(root, 'rm', '--quiet', 'src/app.ts');
  const repeated = await sendWith(projectId, conversation.id, mentions, content, requestId);
  assert.equal(repeated.status, 200);

  const reloaded = await getRoute(
    new Request(`${origin}/api/projects/${projectId}/conversations/${conversation.id}`, {
      headers: { host: '127.0.0.1:3000' },
    }),
    params({ projectId, conversationId: conversation.id }),
  );
  const detail = conversationDetailResponseSchema.parse(await reloaded.json());
  assert.equal(detail.messages.at(-1)?.content, content);
  assert.deepEqual(
    detail.turns.at(-1)?.references?.map((item) => item.sourceId),
    ['file:src/app.ts', task.id],
  );
  const rendered = renderToStaticMarkup(
    createElement(MentionedText, {
      text: content,
      tokens: detail.turns.at(-1)?.references?.flatMap((item) => item.label ?? []) ?? [],
    }),
  );
  assert.equal(rendered.match(/data-mention=""/g)?.length, 2);
});

test('General Chat refuses file mentions with an explanation but accepts task mentions', async () => {
  const { projectId, conversation } = await setUp('general');
  await allowSources(projectId);
  const file = await sendWith(projectId, conversation.id, [
    { kind: 'file', path: 'src/app.ts', label: '@src/app.ts' },
  ]);
  assert.equal(file.status, 400);
  assert.match((await errorOf(file)).message, /Project-Aware Chat/);
  const other = await setUp('general');
  const foreignTask = await createTask(other.projectId, 'Elsewhere');
  const foreign = await sendWith(projectId, conversation.id, [
    { kind: 'task', id: foreignTask.id, label: '#Elsewhere' },
  ]);
  assert.equal(foreign.status, 400);
  assert.match((await errorOf(foreign)).message, /unavailable in this project/);
  const task = await createTask(projectId, 'Local');
  const accepted = await sendWith(projectId, conversation.id, [
    { kind: 'task', id: task.id, label: '#Local' },
  ]);
  assert.equal(accepted.status, 202);
});
