// C5.2e — authenticated end-to-end check of the Claude native-session pilot through the real
// worker service and the installed Claude Code CLI.
//
// Usage (Node.js 24, from the repository root; uses your Claude Code login):
//   pnpm exec tsx --conditions=@ai-agent-manager/source prototypes/native-sessions/src/pilot-e2e.ts
//
// Everything application-side is disposable (temporary database, repository, scratch root). The
// only provider files are the transcripts of the sessions this run creates; the pilot's own
// cleanup must delete them, and the script verifies that by exact path. Prompts are synthetic.
// Output is a summary of statuses, booleans and token counts only.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  conversationDisclosure,
  nativeSessionDisclosure,
  parseContextMeasurement,
} from '../../../packages/core/src/index.js';
import {
  acceptConversationDisclosure,
  applyMigrations,
  createConversation,
  createDatabase,
  findConversationTurn,
  insertProject,
  listConversationMessages,
  listConversationNativeSessions,
  requestConversationTurnStop,
  sendConversationMessage,
  setConversationNativeSession,
  type NativeSessionRecord,
} from '../../../packages/database/src/index.js';
import { createExecutionService } from '../../../apps/worker/src/execution/execution-service.js';
import { createCodeword, log } from './shared.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const root = realpathSync(mkdtempSync(join(tmpdir(), 'aam-c52e-e2e-')));
const configDirectory = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');
const transcriptOf = (generation: NativeSessionRecord) =>
  join(
    configDirectory,
    'projects',
    generation.sessionDirectory.replace(/[^a-zA-Z0-9]/g, '-'),
    `${generation.providerSessionId}.jsonl`,
  );

const main = async (): Promise<void> => {
  const repository = join(root, 'repo');
  mkdirSync(repository);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repository });
  writeFileSync(join(repository, 'README.md'), 'disposable\n');
  execFileSync('git', ['add', '.'], { cwd: repository });
  execFileSync(
    'git',
    ['-c', 'user.name=e2e', '-c', 'user.email=e2e@example.invalid', 'commit', '-qm', 'init'],
    { cwd: repository },
  );
  const databasePath = join(root, 'data', 'database.sqlite');
  const connection = createDatabase({ path: databasePath });
  const seen: NativeSessionRecord[] = [];
  const summary: Record<string, unknown> = {};
  try {
    applyMigrations(connection);
    const { db } = connection;
    const projectId = randomUUID();
    insertProject(db, {
      id: projectId,
      name: 'e2e',
      localPath: realpathSync(repository),
      gitCommonDir: realpathSync(join(repository, '.git')),
      remoteName: null,
      defaultBaseBranch: 'main',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    acceptConversationDisclosure(db, {
      input: { disclosureVersion: conversationDisclosure.version },
      now: Date.now() - 60_000,
    });
    const conversationId = randomUUID();
    createConversation(db, {
      id: conversationId,
      input: { projectId, title: 'E2E', agentRuntime: 'claude', modelId: null, languageMode: 'en' },
      now: Date.now(),
    });
    const scope = { projectId, conversationId };
    setConversationNativeSession(db, {
      scope,
      input: { enabled: true, disclosureVersion: nativeSessionDisclosure.version },
      pilotEnabled: true,
      now: Date.now(),
    });
    const generations = () =>
      listConversationNativeSessions(db, conversationId).sort(
        (a, b) => a.generation - b.generation,
      );
    const remember = () => {
      for (const generation of generations()) {
        if (!seen.some((item) => item.id === generation.id)) seen.push(generation);
      }
    };
    const send = (content: string) =>
      sendConversationMessage(db, {
        scope,
        messageId: randomUUID(),
        turnId: randomUUID(),
        input: { requestId: randomUUID(), content },
        now: Date.now(),
      }).turn.id;
    const wait = async (turnId: string, statuses: string[]) => {
      const deadline = Date.now() + 240_000;
      for (;;) {
        const turn = findConversationTurn(db, turnId);
        if (turn !== undefined && statuses.includes(turn.status)) return turn;
        if (Date.now() > deadline) throw new Error(`turn did not finish (${turn?.status})`);
        await sleep(200);
      }
    };
    const lastReply = () =>
      listConversationMessages(db, scope)
        ?.filter((message) => message.role === 'assistant')
        .at(-1)?.content ?? '';

    const service = createExecutionService({
      db,
      logger: { info: () => undefined, error: () => undefined },
      worktreeRoot: join(root, 'worktrees'),
      conversationScratchRoot: join(root, 'data', 'conversation-scratch'),
      databasePath,
      pollIntervalMs: 200,
      nativeSessionsPilot: true,
      claudeConfigDirectory: configDirectory,
    });
    await service.start();
    const codeword = createCodeword();
    try {
      const t1 = await wait(send(`Remember this codeword: ${codeword}. Reply with exactly: OK`), [
        'completed',
        'failed',
      ]);
      remember();
      const g1 = generations()[0];
      summary.turn1 = { status: t1.status, errorCode: t1.errorCode, generation: g1?.generation };
      summary.measurement1 = parseContextMeasurement(g1?.contextMeasurementJson ?? null);
      summary.transcriptExistsAfterTurn1 = g1 === undefined ? null : existsSync(transcriptOf(g1));

      const t2 = await wait(send('Reply with only the codeword I gave you.'), [
        'completed',
        'failed',
      ]);
      remember();
      const resumed = generations()[0];
      const m2 = parseContextMeasurement(resumed?.contextMeasurementJson ?? null);
      summary.turn2 = {
        status: t2.status,
        recalledFromProviderSession: lastReply().includes(codeword),
        sameGeneration: resumed?.id === g1?.id,
        confirmedTurns: resumed?.confirmedTurns,
        pinnedModel: resumed?.pinnedModelId,
        deltaManifest: JSON.parse(t2.contextManifestJson ?? '{}').nativeSession,
      };
      summary.measurement2 = m2 && {
        state: m2.state,
        quality: m2.quality,
        used: m2.usedTokens,
        limit: m2.limitTokens,
        reserved: m2.reservedTokens,
        threshold: m2.autoCompactThreshold,
      };

      const t3id = send(
        'Write 60 numbered lines, each a different short fact about rivers. No introduction.',
      );
      for (let index = 0; index < 100 && findConversationTurn(db, t3id)?.pid == null; index += 1) {
        await sleep(100);
      }
      await sleep(4_000);
      requestConversationTurnStop(db, { scope, turnId: t3id, now: Date.now() });
      const t3 = await wait(t3id, ['cancelled', 'completed', 'failed']);
      remember();
      for (let index = 0; index < 50 && generations()[0]?.cleanupStatus === 'pending'; index += 1) {
        await sleep(200);
      }
      const stoppedGeneration = generations()[0];
      summary.turn3Stop = {
        status: t3.status,
        generationStatus: stoppedGeneration?.status,
        reason: stoppedGeneration?.invalidationReason,
        cleanup: stoppedGeneration?.cleanupStatus,
        transcriptExists:
          stoppedGeneration === undefined ? null : existsSync(transcriptOf(stoppedGeneration)),
        sessionDirectoryExists:
          stoppedGeneration === undefined ? null : existsSync(stoppedGeneration.sessionDirectory),
      };

      const t4 = await wait(send('Reply with only the codeword I gave you at the start.'), [
        'completed',
        'failed',
      ]);
      remember();
      const g2 = generations().at(-1);
      summary.turn4AfterReset = {
        status: t4.status,
        generation: g2?.generation,
        recalledFromSeededHistory: lastReply().includes(codeword),
        mode: JSON.parse(t4.contextManifestJson ?? '{}').nativeSession?.mode,
      };

      setConversationNativeSession(db, {
        scope,
        input: { enabled: false },
        pilotEnabled: true,
        now: Date.now(),
      });
      for (
        let index = 0;
        index < 50 && generations().at(-1)?.cleanupStatus === 'pending';
        index += 1
      ) {
        await sleep(200);
      }
      const disabled = generations().at(-1);
      summary.disable = {
        reason: disabled?.invalidationReason,
        cleanup: disabled?.cleanupStatus,
        transcriptExists: disabled === undefined ? null : existsSync(transcriptOf(disabled)),
      };
    } finally {
      await service.stop();
    }
    summary.generations = generations().map((generation) => ({
      generation: generation.generation,
      status: generation.status,
      reason: generation.invalidationReason,
      cleanup: generation.cleanupStatus,
    }));
  } finally {
    connection.close();
    // Safety net: report (and remove) any transcript of this run's sessions that is still there.
    const leftovers = seen.filter((generation) => existsSync(transcriptOf(generation)));
    summary.leftoverTranscripts = leftovers.length;
    for (const generation of leftovers) rmSync(transcriptOf(generation), { force: true });
    rmSync(root, { recursive: true, force: true });
    log(JSON.stringify(summary, null, 2));
  }
};

await main();
