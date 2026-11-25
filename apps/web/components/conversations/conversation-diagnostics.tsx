import { ContextDetails } from '@/components/conversations/context-details';
import type { ConversationTurnView } from '@/lib/conversations/contracts';

export const ConversationDiagnostics = ({ turns }: { turns: readonly ConversationTurnView[] }) => (
  <details className="min-w-0 rounded-lg border px-3 py-2 text-sm">
    <summary className="min-h-9 cursor-pointer content-center font-medium focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
      Conversation diagnostics
    </summary>
    <div className="space-y-3 py-3">
      <p>Conversation context occupancy: Unavailable</p>
      <p className="text-xs text-muted-foreground">
        Each invocation reconstructs a request from selected history and sources. These diagnostics
        measure individual requests and token consumption. They do not measure a persistent provider
        conversation window or account quota.
      </p>
      {turns.length === 0 ? (
        <p>No turn attempts recorded.</p>
      ) : (
        turns.map((turn, index) => (
          <ContextDetails
            key={turn.id}
            turn={turn}
            label={`Attempt ${index + 1} · ${turn.agentRuntime} · ${turn.status}${turn.retryOfTurnId ? ' · Retry' : ''}`}
          />
        ))
      )}
    </div>
  </details>
);
