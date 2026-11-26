import { errorResponse, guardContentRead, handleRouteError, jsonResponse } from '@/lib/server/api';
import { mentionSearchQuerySchema } from '@/lib/conversations/mentions';
import { searchConversationMentions } from '@/lib/server/conversation-mentions';
import { getDatabase } from '@/lib/server/database';

type RouteContext = { params: Promise<{ projectId: string; conversationId: string }> };

/**
 * C5.3: inline mention suggestions (`?q=…&scope=all|task|note`) for the composer. Returns names,
 * paths, task statuses and short note titles of this project and conversation; never file content.
 * Read-only; starts no process. Refuses cross-origin browser reads like the conversation itself.
 */
export const GET = async (request: Request, { params }: RouteContext): Promise<Response> => {
  const rejected = guardContentRead(request);
  if (rejected !== undefined) {
    return rejected;
  }
  const url = new URL(request.url);
  const parsed = mentionSearchQuerySchema.safeParse({
    q: url.searchParams.get('q') ?? undefined,
    scope: url.searchParams.get('scope') ?? undefined,
  });
  if (!parsed.success) {
    return errorResponse('invalid_request', 'Invalid mention search.', 400);
  }
  try {
    const { projectId, conversationId } = await params;
    return jsonResponse(
      await searchConversationMentions(getDatabase(), projectId, conversationId, parsed.data),
    );
  } catch (error) {
    return handleRouteError(error);
  }
};
