import { createHash } from 'node:crypto';
import {
  ConversationError,
  compareNativeSessionBinding,
  nativeSessionDisclosure,
  nativeSessionInvalidationLabels,
  nativeSessionSettingsInputSchema,
  parseContextMeasurement,
  supportsNativeSessions,
  type NativeSessionBinding,
  type NativeSessionCleanupStatus,
  type NativeSessionInvalidationReason,
  type NativeSessionView,
} from '@ai-agent-manager/core';
import { and, desc, eq, inArray, isNotNull, isNull, max } from 'drizzle-orm';
import { z } from 'zod';
import type { DatabaseConnection } from './client.js';
import {
  activeTurnError,
  findScoped,
  hasActiveGeneration,
  hasActiveTurn,
  parseScope,
  type ConversationRecord,
  type Scope,
  type Transaction,
} from './conversations.js';
import { invalidateActiveNativeSession } from './native-session-invalidation.js';
import {
  conversationMessages,
  conversationNativeSessions,
  conversations,
  conversationTurns,
  projects,
} from './schema.js';

// C5.2e — Claude Code native session generations (`ARCHITECTURE.md` §15.12). The web process only
// records the operator's opt-in and invalidates generations; the worker plans, launches, confirms
// and abandons turns and deletes retired transcripts. A generation is reused only when its binding
// and checkpoint match the application state exactly. Every uncertainty invalidates it, and the
// next turn seeds a new generation from confirmed SQLite history. Provider session IDs never leave
// this module except to the worker's launch request.

type Database = DatabaseConnection['db'];

export type NativeSessionRecord = typeof conversationNativeSessions.$inferSelect;

const immediate = { behavior: 'immediate' } as const;

const sha256 = (value: unknown): string =>
  `sha256:${createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex')}`;

const referenceIdsSchema = z.array(z.string().max(100)).max(10_000);

const parseReferenceIds = (json: string): string[] => {
  try {
    const parsed = referenceIdsSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
};

// ---------------------------------------------------------------------------------------------
// Web commands
// ---------------------------------------------------------------------------------------------

/**
 * Enables (with the current native-session disclosure) or disables native sessions for one
 * conversation. Never changes any other setting. Refused while a reply or a proposal generation
 * is active. Disabling invalidates the active generation and queues its transcript for deletion.
 */
export const setConversationNativeSession = (
  db: Database,
  {
    scope,
    input,
    pilotEnabled,
    now,
  }: { scope: Scope; input: unknown; pilotEnabled: boolean; now: number },
): ConversationRecord => {
  const ids = parseScope(scope);
  const parsed = nativeSessionSettingsInputSchema.safeParse(input);
  if (!parsed.success) {
    throw new ConversationError(
      'invalid_conversation_input',
      parsed.error.issues[0]?.message ?? 'The native-session request is invalid.',
    );
  }
  const data = parsed.data;
  return db.transaction((tx) => {
    const conversation = findScoped(tx, ids);
    if (conversation === undefined) {
      throw new ConversationError('conversation_not_found', 'The conversation does not exist.');
    }
    if (hasActiveTurn(tx, conversation.id) || hasActiveGeneration(tx, conversation.id)) {
      throw activeTurnError();
    }
    if (data.enabled) {
      if (!pilotEnabled) {
        throw new ConversationError(
          'native_session_unavailable',
          'The native-session pilot is turned off for this installation.',
        );
      }
      if (!supportsNativeSessions(conversation.agentRuntime)) {
        throw new ConversationError(
          'native_session_unavailable',
          'Native sessions are available for Claude Code conversations only.',
        );
      }
      if (data.disclosureVersion !== nativeSessionDisclosure.version) {
        throw new ConversationError(
          'conversation_changed',
          'The native-session explanation changed. Reload the page and read it again.',
        );
      }
    } else {
      invalidateActiveNativeSession(tx, conversation.id, 'disabled', now);
    }
    const updated = tx
      .update(conversations)
      .set(
        data.enabled
          ? {
              nativeSessionAcceptedAt: conversation.nativeSessionAcceptedAt ?? now,
              nativeSessionDisclosureVersion: nativeSessionDisclosure.version,
            }
          : { nativeSessionAcceptedAt: null, nativeSessionDisclosureVersion: null },
      )
      .where(eq(conversations.id, conversation.id))
      .returning()
      .get();
    if (updated === undefined) {
      throw new ConversationError('conversation_not_found', 'The conversation does not exist.');
    }
    return updated;
  }, immediate);
};

/** Whether a conversation's stored opt-in is valid for the current disclosure. */
export const nativeSessionOptedIn = (conversation: ConversationRecord): boolean =>
  conversation.nativeSessionAcceptedAt !== null &&
  conversation.nativeSessionDisclosureVersion === nativeSessionDisclosure.version;

// ---------------------------------------------------------------------------------------------
// Worker commands
// ---------------------------------------------------------------------------------------------

/** Binding facts the worker supplies; the rest comes from the turn snapshot and the project. */
export type NativeSessionLaunchFacts = Pick<
  NativeSessionBinding,
  'cliVersion' | 'launchProfileId' | 'policyVersion' | 'disclosureVersion'
>;

export type NativeSessionTurnPlan = {
  generation: NativeSessionRecord;
  /** `create`: seed a new session from confirmed history. `resume`: send only the delta. */
  mode: 'create' | 'resume';
  /** Generations invalidated while planning, with their reasons (for the turn record). */
  invalidated: NativeSessionInvalidationReason[];
  /** Reference IDs the generation already holds. */
  sentReferenceIds: string[];
};

const projectBindings = (
  tx: Transaction,
  projectId: string,
): { sourceBinding: string; repositoryBinding: string } => {
  const project = tx
    .select({
      localPath: projects.localPath,
      gitCommonDir: projects.gitCommonDir,
      access: projects.conversationSourceAccess,
      identity: projects.conversationSourceIdentity,
      commonDir: projects.conversationSourceCommonDir,
      disclosureVersion: projects.conversationSourceDisclosureVersion,
      allowedAt: projects.conversationSourceAllowedAt,
    })
    .from(projects)
    .where(eq(projects.id, projectId))
    .get();
  if (project === undefined) {
    throw new Error('The project of the native session no longer exists.');
  }
  return {
    sourceBinding: sha256([
      project.access,
      project.identity,
      project.commonDir,
      project.disclosureVersion,
      project.allowedAt,
    ]),
    repositoryBinding: sha256([project.localPath, project.gitCommonDir, project.identity]),
  };
};

const bindingOf = (generation: NativeSessionRecord): NativeSessionBinding => ({
  runtime: generation.agentRuntime,
  requestedModelId: generation.requestedModelId,
  languageMode: generation.languageMode,
  contextMode: generation.contextMode,
  cliVersion: generation.cliVersion,
  launchProfileId: generation.launchProfileId,
  policyVersion: generation.policyVersion,
  disclosureVersion: generation.disclosureVersion,
  sourceBinding: generation.sourceBinding,
  repositoryBinding: generation.repositoryBinding,
});

const invalidateById = (
  tx: Transaction | Database,
  id: string,
  reason: NativeSessionInvalidationReason,
  now: number,
): void => {
  tx.update(conversationNativeSessions)
    .set({
      status: 'invalidated',
      invalidationReason: reason,
      invalidatedAt: now,
      cleanupStatus: 'pending',
      inflightTurnId: null,
      launchedAt: null,
      updatedAt: now,
    })
    .where(
      and(eq(conversationNativeSessions.id, id), eq(conversationNativeSessions.status, 'active')),
    )
    .run();
};

/**
 * Plans the native part of one claimed turn, in one IMMEDIATE transaction, **before** any launch:
 * reuses the active generation when its binding and checkpoint match (`resume`), or invalidates
 * it and creates the next generation (`create`). Marks the generation in flight for this turn.
 *
 * `checkpointSequence` is the sequence of the last confirmed history message before the turn's
 * user message; a resumed session must hold exactly that prefix.
 */
export const planNativeSessionTurn = (
  db: Database,
  {
    turnId,
    checkpointSequence,
    facts,
    createGenerationId,
    createSessionId,
    sessionDirectoryFor,
    now,
  }: {
    turnId: string;
    checkpointSequence: number;
    facts: NativeSessionLaunchFacts;
    createGenerationId: () => string;
    createSessionId: () => string;
    /** The private working directory a new generation will use. */
    sessionDirectoryFor: (generationId: string) => string;
    now: number;
  },
): NativeSessionTurnPlan =>
  db.transaction((tx) => {
    const turn = tx.select().from(conversationTurns).where(eq(conversationTurns.id, turnId)).get();
    if (turn === undefined || turn.status !== 'running') {
      throw new Error(`Turn ${turnId} is not running; no native session was planned.`);
    }
    if (!supportsNativeSessions(turn.agentRuntime)) {
      throw new Error(`Turn ${turnId} uses a runtime without native sessions.`);
    }
    const conversation = tx
      .select()
      .from(conversations)
      .where(eq(conversations.id, turn.conversationId))
      .get();
    if (conversation === undefined) {
      throw new Error(`The conversation of turn ${turnId} no longer exists.`);
    }
    const bindings =
      turn.contextMode === 'project_aware'
        ? projectBindings(tx, conversation.projectId)
        : { sourceBinding: null, repositoryBinding: null };
    const binding: NativeSessionBinding = {
      runtime: turn.agentRuntime,
      requestedModelId: turn.requestedModelId,
      languageMode: turn.languageMode,
      contextMode: turn.contextMode,
      ...facts,
      ...bindings,
    };
    const invalidated: NativeSessionInvalidationReason[] = [];
    const current = tx
      .select()
      .from(conversationNativeSessions)
      .where(
        and(
          eq(conversationNativeSessions.conversationId, conversation.id),
          eq(conversationNativeSessions.status, 'active'),
        ),
      )
      .get();
    let reusable: NativeSessionRecord | undefined;
    if (current !== undefined) {
      const reason: NativeSessionInvalidationReason | null =
        current.inflightTurnId !== null
          ? 'ambiguous_turn'
          : (compareNativeSessionBinding(bindingOf(current), binding) ??
            (current.confirmedTurns > 0 && current.checkpointSequence !== checkpointSequence
              ? 'history_changed'
              : current.confirmedTurns > 0 && current.pinnedModelId === null
                ? 'model_unpinned'
                : null));
      if (reason === null) {
        reusable = current;
      } else {
        invalidateById(tx, current.id, reason, now);
        invalidated.push(reason);
      }
    }
    if (reusable === undefined) {
      const latest =
        tx
          .select({ generation: max(conversationNativeSessions.generation) })
          .from(conversationNativeSessions)
          .where(eq(conversationNativeSessions.conversationId, conversation.id))
          .get()?.generation ?? 0;
      const id = createGenerationId();
      reusable = tx
        .insert(conversationNativeSessions)
        .values({
          id,
          conversationId: conversation.id,
          generation: latest + 1,
          agentRuntime: 'claude',
          providerSessionId: createSessionId(),
          sessionDirectory: sessionDirectoryFor(id),
          requestedModelId: binding.requestedModelId,
          pinnedModelId: null,
          languageMode: binding.languageMode,
          contextMode: binding.contextMode,
          cliVersion: binding.cliVersion,
          launchProfileId: binding.launchProfileId,
          policyVersion: binding.policyVersion,
          disclosureVersion: binding.disclosureVersion,
          sourceBinding: binding.sourceBinding,
          repositoryBinding: binding.repositoryBinding,
          status: 'active',
          createdAt: now,
          updatedAt: now,
        })
        .returning()
        .get();
    }
    const generation = tx
      .update(conversationNativeSessions)
      .set({ inflightTurnId: turnId, launchedAt: null, updatedAt: now })
      .where(eq(conversationNativeSessions.id, reusable.id))
      .returning()
      .get();
    if (generation === undefined) {
      throw new Error('The native session could not be marked in flight.');
    }
    return {
      generation,
      mode: generation.confirmedTurns === 0 ? 'create' : 'resume',
      invalidated,
      sentReferenceIds:
        generation.confirmedTurns === 0 ? [] : parseReferenceIds(generation.sentReferenceIdsJson),
    };
  }, immediate);

/**
 * Records that the CLI is about to be started for the in-flight turn. From here on the provider
 * may hold the message, so anything but a confirmed reply invalidates the generation.
 */
export const markNativeSessionLaunched = (
  db: Database,
  { generationId, turnId, now }: { generationId: string; turnId: string; now: number },
): void => {
  db.update(conversationNativeSessions)
    .set({ launchedAt: now, updatedAt: now })
    .where(
      and(
        eq(conversationNativeSessions.id, generationId),
        eq(conversationNativeSessions.inflightTurnId, turnId),
      ),
    )
    .run();
};

/**
 * Confirms a completed native turn after its reply was stored: advances the checkpoint to the
 * reply's sequence, pins the effective model (first reply), records the references sent and the
 * context measurement, and clears the in-flight marker. A generation invalidated meanwhile (for
 * example by a source-access change) stays invalidated. Returns the updated row.
 */
export const confirmNativeSessionTurn = (
  db: Database,
  {
    generationId,
    turnId,
    reportedModelId,
    sentReferenceIds,
    contextMeasurementJson,
    now,
  }: {
    generationId: string;
    turnId: string;
    reportedModelId: string | null;
    sentReferenceIds: readonly string[];
    contextMeasurementJson: string | null;
    now: number;
  },
): NativeSessionRecord | undefined =>
  db.transaction((tx) => {
    const generation = tx
      .select()
      .from(conversationNativeSessions)
      .where(
        and(
          eq(conversationNativeSessions.id, generationId),
          eq(conversationNativeSessions.inflightTurnId, turnId),
        ),
      )
      .get();
    if (generation === undefined) return undefined;
    const turn = tx.select().from(conversationTurns).where(eq(conversationTurns.id, turnId)).get();
    const reply =
      turn?.status === 'completed' && turn.assistantMessageId !== null
        ? tx
            .select({ sequence: conversationMessages.sequence })
            .from(conversationMessages)
            .where(eq(conversationMessages.id, turn.assistantMessageId))
            .get()
        : undefined;
    if (generation.status !== 'active' || reply === undefined) {
      // Not confirmable: keep nothing in flight; an active generation becomes unusable.
      if (generation.status === 'active') {
        invalidateById(tx, generation.id, 'ambiguous_turn', now);
      }
      return tx
        .update(conversationNativeSessions)
        .set({ inflightTurnId: null, launchedAt: null, updatedAt: now })
        .where(eq(conversationNativeSessions.id, generation.id))
        .returning()
        .get();
    }
    const sent = [
      ...new Set([...parseReferenceIds(generation.sentReferenceIdsJson), ...sentReferenceIds]),
    ];
    const pinnedModelId = generation.pinnedModelId ?? reportedModelId;
    if (pinnedModelId === null) {
      invalidateById(tx, generation.id, 'model_unpinned', now);
      return tx
        .update(conversationNativeSessions)
        .set({ contextMeasurementJson, updatedAt: now })
        .where(eq(conversationNativeSessions.id, generation.id))
        .returning()
        .get();
    }
    return tx
      .update(conversationNativeSessions)
      .set({
        inflightTurnId: null,
        launchedAt: null,
        pinnedModelId,
        confirmedTurns: generation.confirmedTurns + 1,
        checkpointSequence: reply.sequence,
        lastConfirmedTurnId: turnId,
        lastConfirmedAt: now,
        sentReferenceIdsJson: JSON.stringify(sent),
        contextMeasurementJson,
        updatedAt: now,
      })
      .where(eq(conversationNativeSessions.id, generation.id))
      .returning()
      .get();
  }, immediate);

/**
 * Ends an in-flight turn that produced no confirmed reply. The caller passes `reason: null` only
 * when no CLI process was started, so the provider never saw the message and the generation
 * stays usable. After a start, the provider may hold the message or part of a reply, so the
 * generation is invalidated with `reason`.
 */
export const abandonNativeSessionTurn = (
  db: Database,
  {
    generationId,
    turnId,
    reason,
    now,
  }: {
    generationId: string;
    turnId: string;
    reason: NativeSessionInvalidationReason | null;
    now: number;
  },
): void => {
  db.transaction((tx) => {
    const generation = tx
      .select()
      .from(conversationNativeSessions)
      .where(
        and(
          eq(conversationNativeSessions.id, generationId),
          eq(conversationNativeSessions.inflightTurnId, turnId),
        ),
      )
      .get();
    if (generation === undefined) return;
    if (reason !== null && generation.status === 'active') {
      invalidateById(tx, generation.id, reason, now);
      return;
    }
    tx.update(conversationNativeSessions)
      .set({ inflightTurnId: null, launchedAt: null, updatedAt: now })
      .where(eq(conversationNativeSessions.id, generation.id))
      .run();
  }, immediate);
};

/**
 * Worker start: a generation still in flight was left by a stopped worker. If its CLI was
 * launched, what the provider holds is unknown (it may even have completed the reply), so the
 * generation is invalidated (`ambiguous_turn`). Otherwise only the marker is cleared.
 */
export const reconcileNativeSessions = (db: Database, now: number): number =>
  db.transaction((tx) => {
    const inFlight = tx
      .select()
      .from(conversationNativeSessions)
      .where(isNotNull(conversationNativeSessions.inflightTurnId))
      .all();
    let invalidated = 0;
    for (const generation of inFlight) {
      if (generation.launchedAt !== null && generation.status === 'active') {
        invalidateById(tx, generation.id, 'ambiguous_turn', now);
        invalidated += 1;
      } else {
        tx.update(conversationNativeSessions)
          .set({ inflightTurnId: null, launchedAt: null, updatedAt: now })
          .where(eq(conversationNativeSessions.id, generation.id))
          .run();
      }
    }
    return invalidated;
  }, immediate);

/**
 * The worker ran a turn of this conversation **without** its native session (pilot off, runtime
 * not supported, opt-in withdrawn): the session no longer mirrors the history.
 */
export const invalidateNativeSessionForFreshTurn = (
  db: Database,
  conversationId: string,
  reason: Extract<
    NativeSessionInvalidationReason,
    'pilot_disabled' | 'disabled' | 'runtime_changed'
  >,
  now: number,
): number => invalidateActiveNativeSession(db, conversationId, reason, now);

/** Invalidated generations whose transcript still has to be deleted (nothing in flight). */
export const listNativeSessionCleanups = (db: Database): NativeSessionRecord[] =>
  db
    .select()
    .from(conversationNativeSessions)
    .where(
      and(
        eq(conversationNativeSessions.status, 'invalidated'),
        inArray(conversationNativeSessions.cleanupStatus, ['pending', 'failed']),
        isNull(conversationNativeSessions.inflightTurnId),
      ),
    )
    .all();

export const recordNativeSessionCleanup = (
  db: Database,
  {
    generationId,
    status,
    error,
    now,
  }: {
    generationId: string;
    status: Exclude<NativeSessionCleanupStatus, 'pending'>;
    error: string | null;
    now: number;
  },
): void => {
  db.update(conversationNativeSessions)
    .set({
      cleanupStatus: status,
      cleanupError: error === null ? null : error.slice(0, 500),
      cleanedAt: status === 'failed' ? null : now,
      updatedAt: now,
    })
    .where(
      and(
        eq(conversationNativeSessions.id, generationId),
        eq(conversationNativeSessions.status, 'invalidated'),
      ),
    )
    .run();
};

export const listConversationNativeSessions = (
  db: Database | Transaction,
  conversationId: string,
): NativeSessionRecord[] =>
  db
    .select()
    .from(conversationNativeSessions)
    .where(eq(conversationNativeSessions.conversationId, conversationId))
    .orderBy(desc(conversationNativeSessions.generation))
    .all();

// ---------------------------------------------------------------------------------------------
// View
// ---------------------------------------------------------------------------------------------

/** What the conversation UI shows. Never contains the provider session ID or directory. */
export const getNativeSessionView = (
  db: Database | Transaction,
  conversation: ConversationRecord,
  { pilotEnabled }: { pilotEnabled: boolean },
): NativeSessionView => {
  const generations = listConversationNativeSessions(db, conversation.id);
  const active = generations.find((generation) => generation.status === 'active');
  const lastInvalidated = generations.find((generation) => generation.status === 'invalidated');
  const enabled = nativeSessionOptedIn(conversation);
  const supported = supportsNativeSessions(conversation.agentRuntime);
  const usable = enabled && supported && pilotEnabled;
  const state: NativeSessionView['state'] = !enabled
    ? 'off'
    : !usable
      ? 'paused'
      : active?.inflightTurnId != null
        ? 'in_flight'
        : active !== undefined && active.confirmedTurns > 0
          ? 'active'
          : 'ready';
  const lastReset =
    lastInvalidated === undefined ||
    lastInvalidated.invalidationReason === null ||
    lastInvalidated.invalidatedAt === null ||
    lastInvalidated.cleanupStatus === null ||
    (active !== undefined &&
      active.generation > lastInvalidated.generation &&
      active.confirmedTurns > 0)
      ? null
      : {
          generation: lastInvalidated.generation,
          reason: lastInvalidated.invalidationReason,
          explanation: nativeSessionInvalidationLabels[lastInvalidated.invalidationReason],
          at: lastInvalidated.invalidatedAt,
          cleanupStatus: lastInvalidated.cleanupStatus,
          cleanupError: lastInvalidated.cleanupError,
        };
  return {
    pilotEnabled,
    supported,
    enabled,
    acceptedAt: conversation.nativeSessionAcceptedAt,
    state,
    generation: active?.generation ?? null,
    confirmedTurns: active?.confirmedTurns ?? 0,
    lastReset,
    cleanupPending: generations.filter((generation) => generation.cleanupStatus === 'pending')
      .length,
    cleanupFailed: generations.filter((generation) => generation.cleanupStatus === 'failed').length,
    measurement:
      active === undefined || !usable
        ? null
        : parseContextMeasurement(active.contextMeasurementJson),
    disclosure: {
      version: nativeSessionDisclosure.version,
      title: nativeSessionDisclosure.title,
      statements: [...nativeSessionDisclosure.statements],
    },
  };
};
