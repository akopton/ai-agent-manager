import {
  repositoryContextLimits,
  selectConversationHistory,
  type ConversationHistoryEntry,
  type InvocationContext,
  type RepositoryContextRecord,
  type RepositoryExcerpt,
} from '@ai-agent-manager/core';
import { maxPromptBytes } from '@ai-agent-manager/agents';

/** Counts the actual application input, not hidden provider instructions or model tokens. */
export const measureInvocationContext = ({
  prompt,
  history,
  historyLimit,
  catalog,
  repository,
}: {
  prompt: string;
  history: readonly ConversationHistoryEntry[];
  historyLimit: number;
  catalog?: string;
  repository?: { record: RepositoryContextRecord; excerpts: readonly RepositoryExcerpt[] };
}): InvocationContext => {
  const selected = selectConversationHistory(history, historyLimit);
  return {
    promptCharacters: prompt.length,
    promptBytes: Buffer.byteLength(prompt, 'utf8'),
    promptByteLimit: maxPromptBytes,
    historyIncluded: selected.included.length,
    historyOmitted: selected.omitted,
    historyCharacters: selected.characters,
    historyBytes: selected.included.reduce(
      (total, item) => total + Buffer.byteLength(item.content, 'utf8'),
      0,
    ),
    historyCharacterLimit: historyLimit,
    catalogCharacters: catalog?.length ?? null,
    catalogBytes: catalog === undefined ? null : Buffer.byteLength(catalog, 'utf8'),
    catalogCharacterLimit: catalog === undefined ? null : repositoryContextLimits.catalogCharacters,
    repository:
      repository === undefined
        ? null
        : {
            characters: repository.record.characters,
            bytes: repository.excerpts.reduce(
              (total, item) => total + Buffer.byteLength(item.content, 'utf8'),
              0,
            ),
            characterLimit: repositoryContextLimits.maxContextCharacters,
            sources: repository.excerpts.length,
            partialSources: repository.excerpts.filter((item) => item.partial).length,
            omitted: repository.record.omitted.length,
            rejected: repository.record.rejected.length,
            truncatedSearches: repository.record.searches.filter((item) => item.truncated).length,
            limited: repository.record.limited,
          },
  };
};
