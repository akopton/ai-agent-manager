import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { nativeSessionDisclosure, nativeSessionPilotVariable } from '@ai-agent-manager/core';
import { applyMigrations, createDatabase } from '@ai-agent-manager/database';
import { PUT as nativeRoute } from '@/app/api/projects/[projectId]/conversations/[conversationId]/native-session/route';
import { GET as getRoute } from '@/app/api/projects/[projectId]/conversations/[conversationId]/route';
import { POST as createRoute } from '@/app/api/projects/[projectId]/conversations/route';
import { POST as registerRoute } from '@/app/api/projects/route';
import {
  conversationDetailResponseSchema,
  conversationResponseSchema,
  nativeSessionResponseSchema,
} from '@/lib/conversations/contracts';
import { apiErrorResponseSchema, projectResponseSchema } from '@/lib/projects/contracts';
import { closeDatabase } from '@/lib/server/database';
import { createFixtureDirectory, createRepository, removeFixtureDirectory } from './fixtures';

// C5.2e — the per-conversation native-session opt-in API: off by default, gated by the pilot
// flag, Claude only, explicit disclosure, same-origin only, and no other setting changes.

const origin = 'http://127.0.0.1:3000';
const databaseVariable = 'AI_AGENT_MANAGER_DATABASE_PATH';
let directory = '';
const previous: Record<string, string | undefined> = {};

before(() => {
  directory = createFixtureDirectory();
  for (const name of [databaseVariable, nativeSessionPilotVariable])
    previous[name] = process.env[name];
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
  for (const [name, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  removeFixtureDirectory(directory);
});

const send = (method: 'POST' | 'PUT', path: string, body: unknown, extra = {}): Request =>
  new Request(`${origin}${path}`, {
    method,
    headers: { host: '127.0.0.1:3000', origin, 'content-type': 'application/json', ...extra },
    body: JSON.stringify(body),
  });

const setUp = async (agentRuntime: 'claude' | 'codex') => {
  const root = createRepository(join(directory, `repo-${agentRuntime}`));
  const registered = await registerRoute(
    send('POST', '/api/projects', {
      path: root,
      name: `native-${agentRuntime}`,
      defaultBaseBranch: 'main',
      remoteName: null,
    }),
  );
  const { project } = projectResponseSchema.parse(await registered.json());
  const created = await createRoute(
    send('POST', `/api/projects/${project.id}/conversations`, { title: 'Pilot', agentRuntime }),
    { params: Promise.resolve({ projectId: project.id }) },
  );
  const { conversation } = conversationResponseSchema.parse(await created.json());
  const params = {
    params: Promise.resolve({ projectId: project.id, conversationId: conversation.id }),
  };
  const path = `/api/projects/${project.id}/conversations/${conversation.id}/native-session`;
  const detail = async () =>
    conversationDetailResponseSchema.parse(
      await (
        await getRoute(
          new Request(`${origin}/api/projects/${project.id}/conversations/${conversation.id}`, {
            headers: { host: '127.0.0.1:3000' },
          }),
          params,
        )
      ).json(),
    );
  return { conversation, params, path, detail };
};

const enableBody = { enabled: true, disclosureVersion: nativeSessionDisclosure.version };

test('the opt-in is off by default and needs the pilot flag and the current disclosure', async () => {
  delete process.env[nativeSessionPilotVariable];
  const { params, path, detail, conversation } = await setUp('claude');
  const initial = await detail();
  assert.equal(initial.nativeSession.enabled, false);
  assert.equal(initial.nativeSession.state, 'off');
  assert.equal(initial.nativeSession.pilotEnabled, false);

  const refused = await nativeRoute(send('PUT', path, enableBody), params);
  assert.equal(refused.status, 409);
  assert.equal(
    apiErrorResponseSchema.parse(await refused.json()).error.code,
    'native_session_unavailable',
  );

  process.env[nativeSessionPilotVariable] = '1';
  const stale = await nativeRoute(
    send('PUT', path, { enabled: true, disclosureVersion: 'older' }),
    params,
  );
  assert.equal(stale.status, 409);
  const crossOrigin = await nativeRoute(
    send('PUT', path, enableBody, { origin: 'https://evil.example' }),
    params,
  );
  assert.equal(crossOrigin.status, 403);

  const enabled = await nativeRoute(send('PUT', path, enableBody), params);
  assert.equal(enabled.status, 200);
  assert.equal(
    nativeSessionResponseSchema.parse(await enabled.json()).nativeSession.state,
    'ready',
  );
  const after = await detail();
  assert.equal(after.nativeSession.enabled, true);
  // Nothing else about the conversation changed.
  assert.equal(after.conversation.revision, conversation.revision);
  assert.equal(after.conversation.modelId, conversation.modelId);

  const disabled = await nativeRoute(send('PUT', path, { enabled: false }), params);
  assert.equal(disabled.status, 200);
  assert.equal(nativeSessionResponseSchema.parse(await disabled.json()).nativeSession.state, 'off');
});

test('Codex conversations cannot opt in', async () => {
  process.env[nativeSessionPilotVariable] = '1';
  const { params, path, detail } = await setUp('codex');
  const refused = await nativeRoute(send('PUT', path, enableBody), params);
  assert.equal(refused.status, 409);
  const view = (await detail()).nativeSession;
  assert.equal(view.supported, false);
  assert.equal(view.enabled, false);
});
