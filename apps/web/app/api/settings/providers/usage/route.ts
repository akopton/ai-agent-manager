import { z } from 'zod';
import { usageProviderSchema } from '@ai-agent-manager/core';
import { errorResponse, guardContentRead, jsonResponse } from '@/lib/server/api';
import { providerUsageCache } from '@/lib/server/provider-usage';

const querySchema = z
  .object({
    provider: usageProviderSchema,
    refresh: z.enum(['true', 'false']).optional(),
  })
  .strict();

export const GET = async (request: Request): Promise<Response> => {
  const rejected = guardContentRead(request);
  if (rejected) return rejected;
  const parameters = new URL(request.url).searchParams;
  const parsed = querySchema.safeParse(Object.fromEntries(parameters));
  if (!parsed.success || [...parameters.keys()].length !== new Set(parameters.keys()).size) {
    return errorResponse('invalid_request', 'Specify only provider and optional refresh.', 400);
  }
  return jsonResponse(
    await providerUsageCache.read(parsed.data.provider, parsed.data.refresh === 'true'),
  );
};
