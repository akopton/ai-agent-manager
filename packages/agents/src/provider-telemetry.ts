import { z } from 'zod';
import type { AgentRuntime, ProviderTelemetry, ProviderUsage } from '@ai-agent-manager/core';
import type { AgentOutputEvent } from './contract.js';
import { identifierField, isRecord, type JsonRecord } from './output-parsing.js';

const counter = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const count = (value: unknown): number | null => {
  const parsed = counter.safeParse(value);
  return parsed.success ? parsed.data : null;
};

const usage = (value: unknown, runtime: AgentRuntime, camelCase = false): ProviderUsage | null => {
  if (!isRecord(value)) return null;
  const result: ProviderUsage = {
    inputTokens: count(value[camelCase ? 'inputTokens' : 'input_tokens']),
    outputTokens: count(value[camelCase ? 'outputTokens' : 'output_tokens']),
    cacheReadInputTokens: count(
      value[
        camelCase
          ? 'cacheReadInputTokens'
          : runtime === 'codex'
            ? 'cached_input_tokens'
            : 'cache_read_input_tokens'
      ],
    ),
    cacheCreationInputTokens: count(
      value[camelCase ? 'cacheCreationInputTokens' : 'cache_creation_input_tokens'],
    ),
    inputIncludesCache: runtime === 'codex',
  };
  // A malformed optional counter does not invalidate independent valid counters.
  return Object.entries(result).some(
    ([key, value]) => key !== 'inputIncludesCache' && value !== null,
  )
    ? result
    : null;
};

/** Opt-in conversation telemetry only. Never copies provider text, tool input or raw events. */
export const createProviderTelemetryMapper = (runtime: AgentRuntime) => {
  const snapshot: ProviderTelemetry = {
    usage: null,
    usageSource: null,
    models: [],
    compactions: [],
  };
  const messages = new Map<string, ProviderUsage>();
  const compactions = new Set<string>();
  let previous = '';
  let reportedModelId: string | undefined;
  return (event: JsonRecord, type: string): AgentOutputEvent[] => {
    if (runtime === 'codex' && type === 'turn.completed') {
      const parsed = usage(event.usage, runtime);
      if (parsed !== null) {
        snapshot.usage = parsed;
        snapshot.usageSource = 'provider_result';
      }
    }
    if (
      runtime === 'claude' &&
      type === 'assistant' &&
      !event.parent_tool_use_id &&
      isRecord(event.message)
    ) {
      reportedModelId = identifierField(event.message, 'model') ?? reportedModelId;
      const id = identifierField(event.message, 'id');
      const parsed = usage(event.message.usage, runtime);
      if (
        id !== undefined &&
        parsed !== null &&
        snapshot.usageSource !== 'provider_result' &&
        (messages.has(id) || messages.size < 1000)
      ) {
        // Repeated content blocks share a message ID. Replace rather than add their usage.
        // Claude's per-message output counter can be a placeholder; only result output is used.
        messages.set(id, { ...parsed, outputTokens: null });
        const sum = (key: 'inputTokens' | 'cacheReadInputTokens' | 'cacheCreationInputTokens') => {
          let total = 0;
          for (const item of messages.values()) {
            const value = item[key];
            if (value === null || !Number.isSafeInteger(total + value)) return null;
            total += value;
          }
          return total;
        };
        snapshot.usage = {
          inputTokens: sum('inputTokens'),
          outputTokens: null,
          cacheReadInputTokens: sum('cacheReadInputTokens'),
          cacheCreationInputTokens: sum('cacheCreationInputTokens'),
          inputIncludesCache: false,
        };
        snapshot.usageSource = 'assistant_messages';
      }
    }
    if (runtime === 'claude' && type === 'result') {
      const parsed = usage(event.usage, runtime);
      if (parsed !== null) {
        snapshot.usage = parsed;
        snapshot.usageSource = 'provider_result';
      }
      if (isRecord(event.modelUsage)) {
        snapshot.models = Object.entries(event.modelUsage)
          .slice(0, 20)
          .flatMap(([modelId, raw]) => {
            const parsed = usage(raw, runtime, true);
            if (
              !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/.test(modelId) ||
              parsed === null ||
              !isRecord(raw)
            )
              return [];
            return [
              {
                modelId,
                usage: parsed,
                contextWindow: count(raw.contextWindow),
                maxOutputTokens: count(raw.maxOutputTokens),
              },
            ];
          });
      }
    }
    if (runtime === 'claude' && type === 'system' && event.subtype === 'compact_boundary') {
      const metadata = isRecord(event.compact_metadata) ? event.compact_metadata : {};
      const trigger =
        metadata.trigger === 'auto' || metadata.trigger === 'manual' ? metadata.trigger : 'unknown';
      const preTokens = count(metadata.pre_tokens);
      const key = identifierField(event, 'uuid') ?? JSON.stringify([trigger, preTokens]);
      if (!compactions.has(key) && compactions.size < 100) {
        compactions.add(key);
        snapshot.compactions.push({ trigger, preTokens });
      }
    }
    const serialized = JSON.stringify([snapshot, reportedModelId]);
    if (
      serialized === previous ||
      (snapshot.usage === null &&
        snapshot.models.length === 0 &&
        snapshot.compactions.length === 0 &&
        reportedModelId === undefined)
    )
      return [];
    previous = serialized;
    return [
      {
        type: 'metadata',
        ...(reportedModelId === undefined ? {} : { reportedModelId }),
        telemetry: structuredClone(snapshot),
      },
    ];
  };
};
