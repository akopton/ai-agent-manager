import { z } from 'zod';

export const usageProviderSchema = z.enum(['codex', 'claude']);
export type UsageProvider = z.infer<typeof usageProviderSchema>;
const optionalNumber = z.number().finite().nonnegative().nullable();
export const providerAccountUsageSchema = z.object({
  windows: z
    .array(
      z.object({
        name: z.string().max(256),
        scope: z.string().max(256).nullable(),
        usedPercent: optionalNumber,
        resetsAt: z.number().int().nonnegative().max(8640000000000000).nullable(),
        durationMinutes: optionalNumber,
      }),
    )
    .max(128),
  credits: z
    .object({
      hasCredits: z.boolean().nullable(),
      unlimited: z.boolean().nullable(),
      balance: z
        .string()
        .regex(/^\d+(?:\.\d+)?$/)
        .max(40)
        .nullable(),
    })
    .nullable(),
  extraUsage: z
    .object({
      enabled: z.boolean().nullable(),
      usedPercent: optionalNumber,
      usedMinorUnits: optionalNumber,
      limitMinorUnits: optionalNumber,
      currency: z
        .string()
        .regex(/^[A-Z]{3}$/)
        .nullable(),
    })
    .nullable(),
});
export type ProviderAccountUsage = z.infer<typeof providerAccountUsageSchema>;
export const usageFailureSchema = z.enum([
  'not_installed',
  'authentication_required',
  'unsupported',
  'timeout',
  'output_limit',
  'malformed_response',
  'provider_error',
]);
export type UsageFailure = z.infer<typeof usageFailureSchema>;
export const providerUsageViewSchema = z.object({
  provider: usageProviderSchema,
  status: z.enum(['available', 'unavailable', 'stale', 'error']),
  data: providerAccountUsageSchema.nullable(),
  refreshedAt: z.number().nullable(),
  error: usageFailureSchema.nullable(),
});
export type ProviderUsageView = z.infer<typeof providerUsageViewSchema>;
