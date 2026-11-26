import {
  ConversationError,
  conversationReferenceLimits,
  conversationReferenceSnapshotsSchema,
  fileReferenceSourceId,
  type ConversationMentionInput,
  type ConversationReferenceSnapshot,
} from '@ai-agent-manager/core';
import { and, eq } from 'drizzle-orm';
import type { Transaction } from './conversations.js';
import { conversationMessages, conversationTurns, tasks } from './schema.js';

type ScopedConversation = { id: string; projectId: string; contextMode: string };

const unavailable = (message: string): ConversationError =>
  new ConversationError('invalid_conversation_input', message);

const resolveMessage = (
  tx: Transaction,
  conversationId: string,
  sourceId: string,
): ConversationReferenceSnapshot => {
  const source = tx
    .select()
    .from(conversationMessages)
    .where(
      and(
        eq(conversationMessages.id, sourceId),
        eq(conversationMessages.conversationId, conversationId),
      ),
    )
    .get();
  if (source === undefined || source.deletedAt !== null) {
    throw unavailable(
      'A referenced message or note is unavailable in this conversation. Remove it and select a source from this conversation.',
    );
  }
  if (
    source.role === 'assistant' &&
    (source.kind !== 'chat' ||
      tx
        .select({ id: conversationTurns.id })
        .from(conversationTurns)
        .where(
          and(
            eq(conversationTurns.conversationId, conversationId),
            eq(conversationTurns.assistantMessageId, source.id),
            eq(conversationTurns.status, 'completed'),
          ),
        )
        .get() === undefined)
  ) {
    throw unavailable(
      'Only user messages, saved notes and completed AI replies can be referenced. Remove this reference.',
    );
  }
  return {
    sourceId,
    kind: source.kind,
    role: source.role,
    sequence: source.sequence,
    content: source.content,
  };
};

/** C5.3: one inline mention, resolved by identity inside the conversation's scope. */
const resolveMention = (
  tx: Transaction,
  conversation: ScopedConversation,
  mention: ConversationMentionInput,
): ConversationReferenceSnapshot => {
  if (mention.kind === 'note') {
    const snapshot = resolveMessage(tx, conversation.id, mention.id);
    if (snapshot.kind !== 'note') {
      throw unavailable(`${mention.label} is not a saved note of this conversation. Remove it.`);
    }
    return { ...snapshot, label: mention.label };
  }
  if (mention.kind === 'task') {
    const task = tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.id, mention.id), eq(tasks.projectId, conversation.projectId)))
      .get();
    if (task === undefined) {
      throw unavailable(
        `The task mentioned as ${mention.label} is unavailable in this project. Remove the mention.`,
      );
    }
    if (task.prompt.length > conversationReferenceLimits.sourceCharacters) {
      throw unavailable(
        `The task mentioned as ${mention.label} is longer than 20,000 characters. Remove the mention and quote the relevant part instead.`,
      );
    }
    return {
      sourceId: task.id,
      kind: 'task',
      title: task.title,
      status: task.status,
      updatedAt: task.updatedAt,
      content: task.prompt,
      label: mention.label,
    };
  }
  // Eligibility (consent, repository identity, ignore/path/type/size policy) is checked by the
  // web layer before this transaction and again by the worker before any content is read.
  if (conversation.contextMode !== 'project_aware') {
    throw new ConversationError(
      'invalid_conversation_input',
      'File mentions need Project-Aware Chat with source sharing allowed. Remove the file mention or switch the conversation to Project-Aware Chat.',
    );
  }
  return {
    sourceId: fileReferenceSourceId(mention.path),
    kind: 'file',
    path: mention.path,
    label: mention.label,
  };
};

/**
 * Resolve within the already scoped transaction; callers never supply quotation text. Button
 * references (`sourceIds`) come first, then inline mentions, in the order the operator chose.
 */
export const resolveConversationReferences = (
  tx: Transaction,
  conversation: ScopedConversation,
  sourceIds: readonly string[],
  mentions: readonly ConversationMentionInput[] = [],
): ConversationReferenceSnapshot[] => {
  const snapshots = [
    ...sourceIds.map((sourceId) => resolveMessage(tx, conversation.id, sourceId)),
    ...mentions.map((mention) => resolveMention(tx, conversation, mention)),
  ];
  const parsed = conversationReferenceSnapshotsSchema.safeParse(snapshots);
  if (!parsed.success) {
    throw unavailable(
      'References must contain at most 20,000 characters each and 30,000 characters together. Remove a reference or send a smaller quotation in your message.',
    );
  }
  return parsed.data;
};

/** C5.3: the ordered request identity of stored snapshots, for idempotent repeats. */
export const referenceRequestSignature = (
  references: readonly ConversationReferenceSnapshot[],
): string => JSON.stringify(references.map((item) => [item.sourceId, item.label ?? null]));

/** Refuses running a stored snapshot whose reference type the conversation can no longer use. */
export const requireReferencesSupported = (
  conversation: Pick<ScopedConversation, 'contextMode'>,
  references: readonly ConversationReferenceSnapshot[],
): void => {
  if (
    conversation.contextMode !== 'project_aware' &&
    references.some((item) => item.kind === 'file')
  ) {
    throw new ConversationError(
      'invalid_conversation_input',
      'This message mentions repository files, which only Project-Aware Chat can include. Switch the conversation back to Project-Aware Chat to retry, or send a new message.',
    );
  }
};
