'use client';

import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type SyntheticEvent,
} from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { AlertCircle, Loader2, NotebookPen, Send } from 'lucide-react';
import {
  conversationMessageContentSchema,
  conversationReferenceLimits,
  conversationMessageMaxLength,
} from '@ai-agent-manager/core';

import {
  FloatingMentionLayer,
  MentionChips,
  MentionHighlight,
  MentionSuggestionList,
  optionId,
  useMentionAutocomplete,
} from '@/components/conversations/composer-mentions';
import {
  ReferencePreviews,
  useReferenceDraft,
} from '@/components/conversations/conversation-references';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/input';
import { requestJson, type ClientError } from '@/lib/projects/api-client';
import { cn } from '@/lib/utils';
import {
  conversationMessageResponseSchema,
  sendConversationMessageResponseSchema,
} from '@/lib/conversations/contracts';
import {
  insertMention,
  mentionKeyAction,
  reconcileMentions,
  removeMentionToken,
  toMentionInput,
  type DraftMention,
} from '@/lib/conversations/mentions';

type ComposerMode = 'chat' | 'note';

export type MessageComposerProps = {
  projectId: string;
  mode?: ComposerMode;
  conversationId: string;
  /** AI replies are enabled in Settings. */
  aiEnabled: boolean;
  /** A reply is pending or running; nothing new can be added until it finishes. */
  turnActive: boolean;
  /** Task proposals are being generated (C3); chat waits, notes can still be saved. */
  proposalsActive?: boolean;
  /** For example "Claude Code · Default · Polish, technical English". */
  target: string;
  /** Presentation-only notification after a successful chat submission. */
  onSent?: () => void;
};

/**
 * Writes either a chat message that is sent to the conversation's AI (C2), or a note that stays
 * in AI Agent Manager (C1). Each draft keeps one request ID until it is stored, so a double
 * submission or a retry after a lost response is stored once.
 */
export const MessageComposer = ({
  projectId,
  mode = 'chat',
  conversationId,
  aiEnabled,
  turnActive,
  proposalsActive = false,
  target,
  onSent,
}: MessageComposerProps) => {
  const router = useRouter();
  const referenceDraft = useReferenceDraft();
  const requestSignature = useRef<string | null>(null);
  const fieldId = useId();
  const [content, setContent] = useState('');
  // C5.3: structured mentions; each one exists only while its exact token is in the text.
  const [mentions, setMentions] = useState<DraftMention[]>([]);
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  // Caret to restore right after an inserted or removed mention is committed, before the next
  // keystroke is handled (an animation frame would race fast typing).
  const pendingCaret = useRef<number | null>(null);
  useLayoutEffect(() => {
    const caret = pendingCaret.current;
    const field = fieldRef.current;
    if (caret === null || field === null) return;
    pendingCaret.current = null;
    field.focus();
    field.setSelectionRange(caret, caret);
  }, [content]);
  const [error, setError] = useState<ClientError | null>(null);
  const [pending, setPending] = useState(false);
  const requestId = useRef<string | null>(null);
  const submitting = useRef(false);

  const length = content.replace(/\r\n?/g, '\n').trim().length;
  const isEmpty = length === 0;
  const tooLong = length > conversationMessageMaxLength;
  const chat = mode === 'chat';
  const blocked = turnActive || (chat && (!aiEnabled || proposalsActive));
  const autocomplete = useMentionAutocomplete({
    projectId,
    conversationId,
    enabled: chat && !pending,
  });
  const referenceCount = referenceDraft.references.length + mentions.length;
  const limitReached = referenceCount >= conversationReferenceLimits.count;
  // Notes already attached with Reference are not offered again.
  const suggestions = autocomplete.items.filter(
    (item) =>
      !(
        item.kind === 'note' &&
        referenceDraft.references.some((reference) => reference.sourceId === item.id)
      ),
  );
  const listId = `${fieldId}-mentions`;
  const sharedContent = [
    ...(referenceDraft.references.some((item) => item.kind === 'note') ||
    mentions.some((item) => item.kind === 'note')
      ? ['note']
      : []),
    ...(mentions.some((item) => item.kind === 'task') ? ['task'] : []),
  ];
  const sharingNotice =
    [
      ...(sharedContent.length === 0
        ? []
        : [
            `Referenced ${sharedContent.join(' and ')} content will be shared with ${target} when you send this message.`,
          ]),
      ...(mentions.some((item) => item.kind === 'file')
        ? ['Mentioned files are re-checked and shared as bounded excerpts when the reply runs.']
        : []),
    ].join(' ') || null;
  const listOpen = autocomplete.open && autocomplete.trigger !== null;

  const changeText = (text: string, caret: number | null) => {
    setContent(text);
    setMentions((current) => reconcileMentions(text, current));
    autocomplete.update(text, caret);
  };

  const selectSuggestion = (index: number) => {
    const item = suggestions[index];
    const trigger = autocomplete.trigger;
    if (item === undefined || trigger === null) return;
    const existing = mentions.find(
      (mention) => mention.kind === item.kind && mention.id === item.id,
    );
    if (existing === undefined && limitReached) return;
    const label = existing?.label ?? item.label;
    const next = insertMention(content, trigger, label);
    setContent(next.text);
    setMentions((current) =>
      reconcileMentions(next.text, existing === undefined ? [...current, item] : current),
    );
    if (requestId.current !== null) requestId.current = null;
    setError(null);
    autocomplete.reset();
    pendingCaret.current = next.caret;
  };

  const removeMention = (mention: DraftMention) => {
    const text = removeMentionToken(content, mention.label);
    // Only a changed text commits, so only then is a caret restore pending.
    if (text !== content) pendingCaret.current = fieldRef.current?.selectionStart ?? text.length;
    else fieldRef.current?.focus();
    setContent(text);
    setMentions((current) =>
      reconcileMentions(
        text,
        current.filter((item) => !(item.kind === mention.kind && item.id === mention.id)),
      ),
    );
    autocomplete.reset();
  };

  const submit = async () => {
    if (submitting.current || blocked) {
      return;
    }
    if (chat && referenceDraft.references.some((item) => item.sourceAvailable === false)) {
      setError({
        code: 'invalid_reference',
        message:
          'A referenced note or message is unavailable or was deleted. Remove its reference before sending.',
      });
      return;
    }
    const parsed = conversationMessageContentSchema.safeParse(content);
    if (!parsed.success) {
      setError({
        code: 'invalid_request',
        message: parsed.error.issues[0]?.message ?? 'The message is invalid.',
      });
      return;
    }
    const referenceIds = chat ? referenceDraft.references.map((item) => item.sourceId) : [];
    // Labels are display text; the server resolves identities within this project/conversation.
    const mentionInputs = chat ? reconcileMentions(content, mentions).map(toMentionInput) : [];
    const signature = JSON.stringify({ content, referenceIds, mentionInputs });
    if (requestSignature.current !== signature) requestId.current = null;
    requestSignature.current = signature;
    requestId.current ??= crypto.randomUUID();
    setError(null);
    submitting.current = true;
    setPending(true);
    if (chat) referenceDraft.lock(true);
    const base = `/api/projects/${projectId}/conversations/${conversationId}`;
    const body = {
      requestId: requestId.current,
      content,
      ...(chat ? { referenceIds, mentions: mentionInputs } : {}),
    };
    const response = chat
      ? await requestJson('POST', `${base}/turns`, sendConversationMessageResponseSchema, body)
      : await requestJson('POST', `${base}/messages`, conversationMessageResponseSchema, body);
    submitting.current = false;
    setPending(false);
    if (chat) referenceDraft.lock(false);
    if (!response.ok) {
      // Keep the draft and its request ID: retrying the same text cannot store it twice.
      setError(response.error);
      return;
    }
    requestId.current = null;
    setContent('');
    setMentions([]);
    autocomplete.reset();
    if (chat) {
      referenceDraft.clear();
      onSent?.();
    }
    router.refresh();
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void submit();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (listOpen && !event.nativeEvent.isComposing) {
      const action = mentionKeyAction(event, autocomplete.active, suggestions.length);
      if (action.type === 'close') {
        event.preventDefault();
        autocomplete.dismiss();
        return;
      }
      if (action.type === 'move') {
        event.preventDefault();
        autocomplete.setActive(action.index);
        return;
      }
      if (action.type === 'select') {
        event.preventDefault();
        selectSuggestion(action.index);
        return;
      }
      // While suggestions are still loading, Tab must not move focus away mid-mention.
      if (event.key === 'Tab' && !event.shiftKey && autocomplete.loading) {
        event.preventDefault();
        return;
      }
    }
    if (
      event.key === 'Enter' &&
      (event.metaKey || event.ctrlKey) &&
      !event.nativeEvent.isComposing &&
      !event.repeat
    ) {
      event.preventDefault();
      void submit();
    }
  };

  return (
    <form
      aria-label={chat ? `Message to ${target}` : 'Save a local note'}
      onSubmit={handleSubmit}
      className={chat ? 'space-y-2' : 'space-y-3'}
      noValidate
      aria-busy={pending}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Label className={chat ? 'sr-only' : undefined} htmlFor={`${fieldId}-content`}>
          {chat ? 'Message to the AI' : 'New note'}
        </Label>
      </div>
      {chat ? (
        <>
          <ReferencePreviews
            references={referenceDraft.references}
            onRemove={referenceDraft.remove}
            disabled={pending}
          />
          {referenceDraft.references.length > 0 ? (
            <p role="status" className="text-xs text-muted-foreground">
              {referenceDraft.references.length} / {conversationReferenceLimits.count} references.
              References are shared only when you send.
            </p>
          ) : null}
          {sharingNotice === null ? null : <p className="text-xs text-warning">{sharingNotice}</p>}
          <MentionChips mentions={mentions} disabled={pending} onRemove={removeMention} />
          {listOpen && autocomplete.trigger !== null ? (
            <FloatingMentionLayer anchorRef={fieldRef}>
              <MentionSuggestionList
                id={listId}
                scope={autocomplete.trigger.scope}
                items={suggestions}
                active={autocomplete.active}
                loading={autocomplete.loading}
                error={autocomplete.error}
                files={autocomplete.files}
                truncated={autocomplete.truncated}
                limitReached={limitReached}
                onHover={autocomplete.setActive}
                onSelect={selectSuggestion}
              />
            </FloatingMentionLayer>
          ) : null}
        </>
      ) : null}
      <div className="relative">
        {chat && mentions.length > 0 ? (
          <MentionHighlight
            text={content}
            tokens={mentions.map((item) => item.label)}
            fieldRef={fieldRef}
          />
        ) : null}
        <Textarea
          ref={fieldRef}
          id={`${fieldId}-content`}
          name="content"
          disabled={pending}
          value={content}
          onChange={(event) => {
            changeText(event.target.value, event.target.selectionStart);
            if (requestId.current !== null) {
              // Edited text is a new submission.
              requestId.current = null;
            }
            setError(null);
          }}
          onSelect={(event: SyntheticEvent<HTMLTextAreaElement>) => {
            if (!chat) return;
            const field = event.currentTarget;
            autocomplete.update(
              field.value,
              field.selectionStart === field.selectionEnd ? field.selectionStart : null,
            );
          }}
          onBlur={() => autocomplete.reset()}
          onKeyDown={handleKeyDown}
          rows={chat ? 2 : 4}
          className={cn(
            chat ? 'max-h-[30dvh] min-h-20 resize-y' : 'max-h-[50dvh] min-h-28 resize-y',
            chat && mentions.length > 0 && 'relative bg-transparent [scrollbar-gutter:stable]',
          )}
          placeholder={
            chat
              ? 'Ask a question, describe a goal or paste context to plan… Type @ to mention files, tasks or notes.'
              : 'Write down a question, an idea or context for yourself…'
          }
          aria-invalid={tooLong || error !== null}
          aria-describedby={`${fieldId}-hint${error === null ? '' : ` ${fieldId}-error`}`}
          {...(chat
            ? {
                'aria-autocomplete': 'list' as const,
                ...(listOpen ? { 'aria-controls': listId } : {}),
                ...(listOpen && suggestions.length > 0
                  ? { 'aria-activedescendant': optionId(listId, autocomplete.active) }
                  : {}),
              }
            : {})}
        />
      </div>
      {chat ? (
        <p role="status" aria-live="polite" className="sr-only">
          {listOpen && !autocomplete.loading
            ? suggestions.length === 0
              ? 'No suggestions.'
              : `${suggestions.length} suggestion${suggestions.length === 1 ? '' : 's'}. Use the arrow keys to choose and Enter to insert.`
            : ''}
        </p>
      ) : null}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p
          id={`${fieldId}-hint`}
          className="min-w-0 flex-1 text-xs leading-5 break-words text-muted-foreground"
        >
          {chat ? (
            aiEnabled ? (
              <>
                Notes are private unless explicitly referenced. Type @ for files, tasks and notes, #
                for tasks, &amp; for notes.{' '}
              </>
            ) : (
              <>
                AI replies are off.{' '}
                <Link href="/settings" className="text-primary underline underline-offset-4">
                  Enable AI Conversations in Settings
                </Link>{' '}
                or save a note in Notes.{' '}
              </>
            )
          ) : (
            <>
              Saved in AI Agent Manager only. Share it later only by explicitly referencing it in
              Chat.{' '}
            </>
          )}
          <span className={tooLong ? 'text-destructive' : undefined}>
            {length.toLocaleString('en')} / {conversationMessageMaxLength.toLocaleString('en')}{' '}
            characters.
          </span>{' '}
          <span className="whitespace-nowrap">Ctrl/⌘ + Enter submits.</span>
        </p>
        <Button
          type="submit"
          variant={chat ? 'default' : 'outline'}
          disabled={pending || isEmpty || tooLong || blocked}
        >
          {pending ? (
            <Loader2 className="animate-spin" aria-hidden="true" />
          ) : chat ? (
            <Send aria-hidden="true" />
          ) : (
            <NotebookPen aria-hidden="true" />
          )}
          {pending ? (chat ? 'Sending…' : 'Saving…') : chat ? 'Send to AI' : 'Save as Note'}
        </Button>
      </div>
      {turnActive ? (
        <p role="status" className="text-xs text-muted-foreground">
          A reply is still pending. Wait for it or stop it before adding a message or note.
        </p>
      ) : proposalsActive && chat ? (
        <p role="status" className="text-xs text-muted-foreground">
          Task proposals are being generated. Wait for them or stop the generation before sending a
          message; notes can still be saved.
        </p>
      ) : null}
      {error !== null ? (
        <Alert variant="destructive" id={`${fieldId}-error`}>
          <AlertCircle aria-hidden="true" />
          <AlertTitle>{chat ? 'The message was not sent' : 'The note was not saved'}</AlertTitle>
          <AlertDescription>
            <p>{error.message}</p>
          </AlertDescription>
        </Alert>
      ) : null}
    </form>
  );
};
