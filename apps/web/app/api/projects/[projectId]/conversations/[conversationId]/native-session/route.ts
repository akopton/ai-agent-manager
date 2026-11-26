import { nativeSessionSettingsRequestSchema } from '@/lib/conversations/contracts';
import { handleRouteError, jsonResponse, parseMutationRequest } from '@/lib/server/api';
import { updateConversationNativeSession } from '@/lib/server/conversations';
import { getDatabase } from '@/lib/server/database';

type RouteContext = { params: Promise<{ projectId: string; conversationId: string }> };

/**
 * C5.2e: enables (naming the current native-session disclosure) or disables the Claude Code
 * native-session pilot for one conversation. Refused while a reply or proposal request is active,
 * when the pilot is off, and for Codex conversations. Disabling queues the deletion of the
 * session transcript AI Agent Manager created. No process is started here.
 */
export const PUT = async (request: Request, { params }: RouteContext): Promise<Response> => {
  const { data, response } = await parseMutationRequest(
    request,
    nativeSessionSettingsRequestSchema,
  );
  if (response !== undefined) {
    return response;
  }
  try {
    const { projectId, conversationId } = await params;
    return jsonResponse({
      nativeSession: updateConversationNativeSession(
        getDatabase(),
        projectId,
        conversationId,
        data,
      ),
    });
  } catch (error) {
    return handleRouteError(error);
  }
};
