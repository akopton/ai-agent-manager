import { z } from 'zod';

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const model = z.string().min(1).max(200);

/** Raw provider counters. Codex input includes cache reads; Claude input excludes caches. */
export const providerUsageSchema = z.object({
  inputTokens: count.nullable(),
  outputTokens: count.nullable(),
  cacheReadInputTokens: count.nullable(),
  cacheCreationInputTokens: count.nullable(),
  inputIncludesCache: z.boolean(),
});
export type ProviderUsage = z.infer<typeof providerUsageSchema>;

export const providerTelemetrySchema = z.object({
  usage: providerUsageSchema.nullable(),
  usageSource: z.enum(['provider_result', 'assistant_messages']).nullable(),
  models: z
    .array(
      z.object({
        modelId: model,
        usage: providerUsageSchema,
        contextWindow: count.nullable(),
        maxOutputTokens: count.nullable(),
      }),
    )
    .max(20),
  compactions: z
    .array(
      z.object({
        trigger: z.enum(['auto', 'manual', 'unknown']),
        preTokens: count.nullable(),
      }),
    )
    .max(100),
});
export type ProviderTelemetry = z.infer<typeof providerTelemetrySchema>;

export const invocationContextSchema = z.object({
  promptCharacters: count,
  promptBytes: count,
  promptByteLimit: count,
  historyIncluded: count,
  historyOmitted: count,
  historyCharacters: count,
  historyBytes: count,
  historyCharacterLimit: count,
  catalogCharacters: count.nullable(),
  catalogBytes: count.nullable(),
  catalogCharacterLimit: count.nullable(),
  repository: z
    .object({
      characters: count,
      bytes: count,
      characterLimit: count,
      sources: count,
      partialSources: count,
      omitted: count,
      rejected: count,
      truncatedSearches: count,
      limited: z.boolean(),
    })
    .nullable(),
});
export type InvocationContext = z.infer<typeof invocationContextSchema>;

export const conversationInvocationSchema = z.object({
  id: z.uuid(),
  stage: z.enum(['selection', 'answer']),
  status: z.enum(['running', 'completed', 'failed', 'cancelled', 'interrupted']),
  startedAt: count,
  endedAt: count.nullable(),
  cliVersion: z.string().max(100),
  reportedModelId: model.nullable(),
  context: invocationContextSchema,
  provider: providerTelemetrySchema,
});
export type ConversationInvocation = z.infer<typeof conversationInvocationSchema>;

/** One bounded record per attempt; C5.2a has at most selection + answer. No prompt text. */
export const conversationTelemetrySchema = z.object({
  version: z.literal(1),
  invocations: z.array(conversationInvocationSchema).max(2),
});
export type ConversationTelemetry = z.infer<typeof conversationTelemetrySchema>;

export const parseConversationTelemetry = (json: string | null): ConversationTelemetry | null => {
  if (json === null) return null;
  try {
    const parsed = conversationTelemetrySchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
};

/** Missing cache components must not be assumed zero for Claude. */
export const providerInputTotal = (usage: ProviderUsage | null): number | null => {
  if (usage === null || usage.inputTokens === null) return null;
  if (usage.inputIncludesCache) return usage.inputTokens;
  if (usage.cacheReadInputTokens === null || usage.cacheCreationInputTokens === null) return null;
  const total = usage.inputTokens + usage.cacheReadInputTokens + usage.cacheCreationInputTokens;
  return Number.isSafeInteger(total) ? total : null;
};
