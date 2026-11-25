import { z } from 'zod';
import { providerAccountUsageSchema, type ProviderAccountUsage } from '@ai-agent-manager/core';

const number = z.number().finite().nonnegative().nullish().catch(null);
const percent = number;
const seconds = z.number().int().nonnegative().max(8640000000000).nullish().catch(null);
const label = z
  .string()
  .max(128)
  .regex(/^[\p{L}\p{N} _().:/-]+$/u)
  .nullish()
  .catch(null);
const timestamp = z.iso.datetime({ offset: true }).nullish().catch(null);
const codexWindow = z
  .object({
    usedPercent: percent,
    windowDurationMins: number,
    resetsAt: seconds,
  })
  .nullish()
  .catch(null);
const codexBucket = z.object({
  limitName: label,
  limitId: label,
  primary: codexWindow,
  secondary: codexWindow,
  credits: z
    .object({
      hasCredits: z.boolean().nullish().catch(null),
      unlimited: z.boolean().nullish().catch(null),
      balance: z
        .string()
        .max(40)
        .regex(/^\d+(?:\.\d+)?$/)
        .nullish()
        .catch(null),
    })
    .nullish()
    .catch(null),
});
const codexResponse = z.object({
  rateLimits: codexBucket.nullish(),
  rateLimitsByLimitId: z.record(z.string(), codexBucket).nullish(),
});

/** Projects only quota metadata; account identities and arbitrary response fields are discarded. */
export const parseCodexAccountUsage = (input: unknown): ProviderAccountUsage => {
  const response = codexResponse.parse(input);
  const buckets = Object.values(response.rateLimitsByLimitId ?? {});
  if (buckets.length === 0 && response.rateLimits) buckets.push(response.rateLimits);
  if (buckets.length === 0 || buckets.length > 64) throw new Error('unsupported');
  return providerAccountUsageSchema.parse({
    windows: buckets.flatMap((bucket) =>
      ['primary', 'secondary'].map((name) => {
        const window = name === 'primary' ? bucket.primary : bucket.secondary;
        return {
          name: `${bucket.limitName ?? bucket.limitId ?? 'codex'} / ${name}`,
          scope: null,
          usedPercent: window?.usedPercent ?? null,
          resetsAt: window?.resetsAt == null ? null : window.resetsAt * 1000,
          durationMinutes: window?.windowDurationMins ?? null,
        };
      }),
    ),
    credits:
      (response.rateLimits?.credits ?? buckets[0]?.credits) == null
        ? null
        : {
            hasCredits: (response.rateLimits?.credits ?? buckets[0]?.credits)?.hasCredits ?? null,
            unlimited: (response.rateLimits?.credits ?? buckets[0]?.credits)?.unlimited ?? null,
            balance: (response.rateLimits?.credits ?? buckets[0]?.credits)?.balance ?? null,
          },
    extraUsage: null,
  });
};

const claudeRow = z.object({
  kind: label,
  group: label,
  percent,
  resets_at: timestamp,
  scope: z
    .object({
      model: z.object({ display_name: label }).nullish(),
      surface: z.object({ display_name: label }).nullish(),
    })
    .nullish()
    .catch(null),
});
const claudeReport = z.object({
  rate_limits: z
    .object({
      limits: z.array(claudeRow).max(64).nullish(),
      extra_usage: z
        .object({
          is_enabled: z.boolean().nullish().catch(null),
          monthly_limit: number,
          used_credits: number,
          utilization: percent,
          currency: z
            .string()
            .regex(/^[A-Z]{3}$/)
            .nullish()
            .catch(null),
        })
        .nullish(),
    })
    .nullable(),
});

/** session totals belong to the disposable diagnostic invocation and are deliberately ignored. */
export const parseClaudeAccountUsage = (input: unknown): ProviderAccountUsage => {
  const report = claudeReport.parse(input);
  if (report.rate_limits === null) throw new Error('unsupported');
  const extra = report.rate_limits.extra_usage;
  return providerAccountUsageSchema.parse({
    windows: (report.rate_limits.limits ?? []).map((row) => ({
      name: row.kind ?? 'Unknown',
      scope:
        [row.group, row.scope?.model?.display_name, row.scope?.surface?.display_name]
          .filter(Boolean)
          .join(' · ') || null,
      usedPercent: row.percent ?? null,
      resetsAt: row.resets_at == null ? null : Date.parse(row.resets_at),
      durationMinutes: null,
    })),
    credits: null,
    extraUsage:
      extra == null
        ? null
        : {
            enabled: extra.is_enabled ?? null,
            usedPercent: extra.utilization ?? null,
            usedMinorUnits: extra.used_credits ?? null,
            limitMinorUnits: extra.monthly_limit ?? null,
            currency: extra.currency ?? null,
          },
  });
};
