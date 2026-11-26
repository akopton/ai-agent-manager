// C5.2d — PROPOSED provider-neutral context measurement contract (prototype only).
//
// Not integrated into production. It encodes the semantics verified live with Codex 0.166.0 App
// Server and Claude Code 2.1.317 (see ../README.md) so that a future milestone can adopt it with
// Zod validation in `packages/core`. Rules enforced here:
//   - occupancy is never derived by summing historical input tokens (Codex `total` is cumulative);
//   - a provider's rounded percentage is never shown as an exact value (we recompute from raw
//     integers, and only when numerator and denominator come from the same measurement);
//   - a provider-local estimate is labelled as an estimate;
//   - an advertised model maximum is never substituted for an effective runtime limit.

export type ContextProvider = 'codex' | 'claude';

export type ContextMeasurementState =
  /** Measured for the current session generation after the latest confirmed turn. */
  | 'fresh'
  /** A measurement exists but a later event (interrupt, crash, model change) may have changed it. */
  | 'stale'
  /** No compatible measurement exists (no native session, not yet measured, provider error). */
  | 'unavailable'
  /** Numerator and denominator are not comparable (e.g. different model or session generation). */
  | 'incompatible';

export type ContextMeasurementProvenance =
  /** Codex `thread/tokenUsage/updated.last` after a completed model request. */
  | 'codex_last_request_usage'
  /** Codex snapshot re-emitted by `thread/resume` for the last completed turn. */
  | 'codex_resume_snapshot'
  /** Claude `get_context_usage` control response. */
  | 'claude_context_query';

export type ContextMeasurement = {
  version: 1;
  provider: ContextProvider;
  /** Model the provider reports for the measurement; never the application's requested model. */
  effectiveModel: string | null;
  /** Non-sensitive binding: application session generation plus a hash of the native ID. */
  sessionBinding: { generation: number; nativeSessionFingerprint: string } | null;
  scope: 'native_session';
  state: ContextMeasurementState;
  staleReason:
    | 'turn_interrupted'
    | 'turn_outcome_unknown'
    | 'compaction_estimate'
    | 'model_changed'
    | 'not_measured_since_resume'
    | null;
  /** Tokens currently retained in the provider-side context, when supported. */
  retainedContextTokens: number | null;
  /** True when the provider computed the value locally instead of reporting request usage. */
  estimated: boolean;
  /** Denominator reported with the same measurement (Codex `modelContextWindow`, Claude `maxTokens`). */
  contextLimitTokens: number | null;
  /** Capacity the provider reserves before compaction (Claude autocompact buffer); null = unknown. */
  reservedTokens: number | null;
  /** Retained / limit, one decimal, only when both are present and the state is not incompatible. */
  percentage: number | null;
  provenance: ContextMeasurementProvenance;
  measuredAt: string;
  compaction: {
    observed: boolean;
    trigger: 'manual' | 'auto' | null;
    preTokens: number | null;
    postTokens: number | null;
  };
  /** Last application turn confirmed to be reflected in this measurement. */
  checkpoint: { applicationTurnId: string | null };
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const integer = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

/** Exact one-decimal percentage from raw integers; never reuses a provider-rounded percentage. */
export const contextPercentage = (
  retained: number | null,
  limit: number | null,
  state: ContextMeasurementState,
): number | null => {
  if (retained === null || limit === null || limit <= 0) return null;
  if (state === 'incompatible' || state === 'unavailable') return null;
  return Math.round((retained / limit) * 1000) / 10;
};

const noCompaction = { observed: false, trigger: null, preTokens: null, postTokens: null } as const;

type Common = {
  measuredAt: string;
  sessionBinding: ContextMeasurement['sessionBinding'];
  applicationTurnId: string | null;
};

/**
 * Codex: `tokenUsage.last.totalTokens` is the size of the most recent model request plus its
 * output, i.e. what the next request will carry before the new user message. `total` is
 * cumulative consumption and is deliberately ignored. A `last` with zero input and output but a
 * positive total is Codex's local post-compaction estimate.
 */
export const fromCodexTokenUsage = (
  tokenUsage: unknown,
  context: Common & {
    event: 'turn_completed' | 'turn_interrupted' | 'resume_snapshot' | 'compaction_completed';
    effectiveModel: string | null;
  },
): ContextMeasurement => {
  const usage = isRecord(tokenUsage) ? tokenUsage : {};
  const last = isRecord(usage.last) ? usage.last : {};
  const retained = integer(last.totalTokens);
  const limit = integer(usage.modelContextWindow);
  const estimated =
    retained !== null && retained > 0 && last.inputTokens === 0 && last.outputTokens === 0;
  const state: ContextMeasurementState =
    retained === null
      ? 'unavailable'
      : context.event === 'turn_interrupted' || estimated
        ? 'stale'
        : 'fresh';
  return {
    version: 1,
    provider: 'codex',
    effectiveModel: context.effectiveModel,
    sessionBinding: context.sessionBinding,
    scope: 'native_session',
    state,
    staleReason:
      context.event === 'turn_interrupted'
        ? 'turn_interrupted'
        : estimated
          ? 'compaction_estimate'
          : null,
    retainedContextTokens: retained,
    estimated,
    contextLimitTokens: limit,
    // Codex does not report its reserve; the denominator is shown exactly as reported.
    reservedTokens: null,
    percentage: contextPercentage(retained, limit, state),
    provenance:
      context.event === 'resume_snapshot' ? 'codex_resume_snapshot' : 'codex_last_request_usage',
    measuredAt: context.measuredAt,
    compaction:
      context.event === 'compaction_completed'
        ? { observed: true, trigger: 'manual', preTokens: null, postTokens: retained }
        : noCompaction,
    checkpoint: { applicationTurnId: context.applicationTurnId },
  };
};

/**
 * Claude: `get_context_usage.totalTokens` equals the last API request's input tokens (uncached +
 * cache creation + cache read) when nothing happened since; otherwise the CLI adds a local
 * estimate for newer messages. It is reported (not estimated) only when it matches `apiUsage`.
 */
export const fromClaudeContextUsage = (
  response: unknown,
  context: Common & { interruptedSinceLastTurn?: boolean },
): ContextMeasurement => {
  const payload = isRecord(response) ? response : {};
  const retained = integer(payload.totalTokens);
  const limit = integer(payload.maxTokens);
  const apiUsage = isRecord(payload.apiUsage) ? payload.apiUsage : null;
  const apiInput = apiUsage
    ? (integer(apiUsage.input_tokens) ?? 0) +
      (integer(apiUsage.cache_creation_input_tokens) ?? 0) +
      (integer(apiUsage.cache_read_input_tokens) ?? 0)
    : null;
  const estimated = retained === null || apiInput === null || apiInput !== retained;
  const categories = Array.isArray(payload.categories) ? payload.categories.filter(isRecord) : [];
  const buffer = categories.find((category) => category.kind === 'buffer');
  const state: ContextMeasurementState =
    retained === null || limit === null
      ? 'unavailable'
      : context.interruptedSinceLastTurn
        ? 'stale'
        : 'fresh';
  return {
    version: 1,
    provider: 'claude',
    effectiveModel: typeof payload.model === 'string' ? payload.model : null,
    sessionBinding: context.sessionBinding,
    scope: 'native_session',
    state,
    staleReason: context.interruptedSinceLastTurn ? 'turn_interrupted' : null,
    retainedContextTokens: retained,
    estimated,
    contextLimitTokens: limit,
    reservedTokens: buffer ? integer(buffer.tokens) : null,
    percentage: contextPercentage(retained, limit, state),
    provenance: 'claude_context_query',
    measuredAt: context.measuredAt,
    compaction: noCompaction,
    checkpoint: { applicationTurnId: context.applicationTurnId },
  };
};

/** Claude `system/compact_boundary.compact_metadata` → compaction observation. */
export const claudeCompaction = (metadata: unknown): ContextMeasurement['compaction'] => {
  const value = isRecord(metadata) ? metadata : {};
  return {
    observed: true,
    trigger: value.trigger === 'manual' || value.trigger === 'auto' ? value.trigger : null,
    preTokens: integer(value.pre_tokens),
    postTokens: integer(value.post_tokens),
  };
};
