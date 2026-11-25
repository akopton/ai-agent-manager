import { providerInputTotal, type ConversationInvocation } from '@ai-agent-manager/core';
import type { ConversationTurnView } from '@/lib/conversations/contracts';

const number = (value: number | null | undefined): string =>
  value === null || value === undefined ? 'Unavailable' : value.toLocaleString('en-US');

const total = (invocations: readonly ConversationInvocation[], output = false): string => {
  const values = invocations.map((item) =>
    output ? (item.provider.usage?.outputTokens ?? null) : providerInputTotal(item.provider.usage),
  );
  const known = values.filter((value) => value !== null);
  if (known.length === 0) return 'Unavailable';
  const sum = known.reduce((sum, value) => sum + value, 0);
  if (!Number.isSafeInteger(sum)) return 'Unavailable';
  const partial =
    known.length < values.length ||
    invocations.some(
      (item) => item.status !== 'completed' || item.provider.usageSource !== 'provider_result',
    );
  return `${number(sum)}${partial ? ' (partial)' : ''}`;
};

/** Shared, keyboard-native disclosure. These counters never represent window occupancy. */
export const ContextDetails = ({
  turn,
  label = 'Context Details',
}: {
  turn: ConversationTurnView;
  label?: string;
}) => {
  const invocations = turn.telemetry?.invocations ?? [];
  const last = invocations.at(-1);
  const compactions = invocations.flatMap((item) => item.provider.compactions);
  return (
    <details className="mt-3 min-w-0 rounded-lg border bg-inset/40 px-3 py-1 text-xs">
      <summary className="min-h-9 cursor-pointer content-center font-semibold text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none">
        {label}
      </summary>
      <div className="space-y-3 py-2 leading-5 break-words [overflow-wrap:anywhere]">
        <p>Context occupancy: Unavailable. Token consumption is not context-window occupancy.</p>
        <p>
          Last provider invocation: {last?.stage ?? 'Unknown'} · input{' '}
          {number(providerInputTotal(last?.provider.usage ?? null))} · output{' '}
          {number(last?.provider.usage?.outputTokens)} tokens.
        </p>
        <p>
          Application turn usage: input {total(invocations)} · output {total(invocations, true)}{' '}
          tokens (observed invocations in this attempt only).
        </p>
        <p>
          Compaction:{' '}
          {compactions.length === 0
            ? 'Unknown — no event observed'
            : `${compactions.length} observed event(s)`}
          .
          {compactions.map((item, index) => (
            <span key={index}>
              {' '}
              {item.trigger} · pre-compaction {number(item.preTokens)} tokens.
            </span>
          ))}
        </p>
        {invocations.length === 0 ? (
          <p>
            Invocation measurements: Unavailable.
            {turn.context === null
              ? ' History: Unavailable.'
              : ` History: ${turn.context.includedMessages} included · ${turn.context.omittedMessages} omitted.`}
          </p>
        ) : (
          <ol aria-label="Provider invocations" className="space-y-3">
            {invocations.map((item, index) => {
              const { context, provider } = item;
              const repository = context.repository;
              return (
                <li key={item.id} className="space-y-1 border-t pt-2">
                  <p className="font-semibold">
                    {index + 1}. {item.stage === 'selection' ? 'Source selection' : 'Answer'} ·{' '}
                    {item.status}
                  </p>
                  <p>
                    CLI {item.cliVersion} · reported model: {item.reportedModelId ?? 'Unavailable'}
                  </p>
                  <p>
                    Input {number(providerInputTotal(provider.usage))} · output{' '}
                    {number(provider.usage?.outputTokens)} tokens ·{' '}
                    {provider.usageSource === 'provider_result'
                      ? 'provider result'
                      : provider.usageSource === 'assistant_messages'
                        ? 'partial assistant-message observations; output unavailable'
                        : 'usage unavailable'}
                    .
                  </p>
                  <p>
                    Provider input counter {number(provider.usage?.inputTokens)} · cache read{' '}
                    {number(provider.usage?.cacheReadInputTokens)} · cache creation{' '}
                    {number(provider.usage?.cacheCreationInputTokens)} tokens.{' '}
                    {turn.agentRuntime === 'codex'
                      ? 'Cache reads are included in input.'
                      : 'Claude cache tokens are separate from its input counter.'}
                  </p>
                  <p>
                    Application prompt: {number(context.promptCharacters)} characters ·{' '}
                    {number(context.promptBytes)} / {number(context.promptByteLimit)} UTF-8 bytes.
                    Provider-added context is not measured.
                  </p>
                  <p>
                    History: {context.historyIncluded} included · {context.historyOmitted} omitted ·{' '}
                    {number(context.historyCharacters)} / {number(context.historyCharacterLimit)}{' '}
                    characters · {number(context.historyBytes)} UTF-8 bytes.
                  </p>
                  {context.catalogCharacters === null ? null : (
                    <p>
                      Repository catalog: {number(context.catalogCharacters)} /{' '}
                      {number(context.catalogCharacterLimit)} characters ·{' '}
                      {number(context.catalogBytes)} UTF-8 bytes.
                    </p>
                  )}
                  {repository === null ? null : (
                    <p>
                      Repository excerpts: {number(repository.characters)} /{' '}
                      {number(repository.characterLimit)} characters · {number(repository.bytes)}{' '}
                      UTF-8 bytes · {repository.sources} excerpts · {repository.partialSources}{' '}
                      partial. Recorded omissions {repository.omitted} · refusals{' '}
                      {repository.rejected} · limited searches {repository.truncatedSearches}.{' '}
                      {repository.limited ? 'Limited context.' : ''}
                    </p>
                  )}
                  {provider.models.map((model) => (
                    <p key={model.modelId}>
                      Per-model report: {model.modelId} · input{' '}
                      {number(providerInputTotal(model.usage))} · output{' '}
                      {number(model.usage.outputTokens)} · cache read{' '}
                      {number(model.usage.cacheReadInputTokens)} · cache creation{' '}
                      {number(model.usage.cacheCreationInputTokens)} tokens · reported window
                      maximum {number(model.contextWindow)}. Per-model counters are not added again
                      to turn usage.
                    </p>
                  ))}
                </li>
              );
            })}
          </ol>
        )}
        <p>
          Characters use JavaScript UTF-16 length; bytes use UTF-8. History and excerpt counts
          exclude prompt framing. Missing measurements are not zero. Totals may be incomplete after
          failure or Stop; provider reports are not billing records.
        </p>
      </div>
    </details>
  );
};
