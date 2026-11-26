import type { NativeSessionView } from '@ai-agent-manager/core';
import { ContextDetails } from '@/components/conversations/context-details';
import type { ConversationTurnView } from '@/lib/conversations/contracts';
import { describeContextIndicator } from '@/lib/conversations/native-session';

export const ConversationDiagnostics = ({
  turns,
  nativeSession,
}: {
  turns: readonly ConversationTurnView[];
  nativeSession?: NativeSessionView;
}) => {
  const native =
    nativeSession !== undefined && nativeSession.enabled && nativeSession.measurement !== null
      ? describeContextIndicator(nativeSession)
      : null;
  return (
    <details className="min-w-0 rounded-lg border px-3 py-2 text-sm">
      <summary className="min-h-9 cursor-pointer content-center font-medium focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
        Conversation diagnostics
      </summary>
      <div className="space-y-3 py-3">
        <p>
          Conversation context occupancy:{' '}
          {native === null
            ? 'Unavailable'
            : `${native.text.replace(/^Context:? /, '')} (native session)`}
        </p>
        <p className="text-xs text-muted-foreground">
          {native === null
            ? 'Each invocation reconstructs a request from selected history and sources. '
            : 'Occupancy comes from Claude Code’s own measurement of the native session after the last confirmed reply. '}
          The per-attempt diagnostics below measure individual requests and token consumption. They
          do not measure a persistent provider conversation window or account quota.
        </p>
        {turns.length === 0 ? (
          <p>No turn attempts recorded.</p>
        ) : (
          turns.map((turn, index) => (
            <ContextDetails
              key={turn.id}
              turn={turn}
              label={`Attempt ${index + 1} · ${turn.agentRuntime} · ${turn.status}${turn.retryOfTurnId ? ' · Retry' : ''}${
                turn.nativeSession == null
                  ? ''
                  : ` · native session ${turn.nativeSession.generation} (${turn.nativeSession.mode === 'create' ? 'new, seeded' : 'resumed'})`
              }`}
            />
          ))
        )}
      </div>
    </details>
  );
};
