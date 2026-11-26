'use client';

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { FileText, ListTodo, Loader2, StickyNote, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  detectMentionTrigger,
  mentionSearchResponseSchema,
  splitMentionSegments,
  type DraftMention,
  type MentionKind,
  type MentionSearchResponse,
  type MentionSuggestion,
  type MentionTrigger,
} from '@/lib/conversations/mentions';
import { cn } from '@/lib/utils';

// C5.3 — inline mention UI for the chat composer. The suggestion list floats in a body-level
// layer anchored to the field, so the panel footer's scroll container never clips it and the
// composer layout does not move while it is open.

export const mentionKindLabels: Readonly<Record<MentionKind, string>> = {
  file: 'File',
  task: 'Task',
  note: 'Note',
};

export const MentionKindIcon = ({ kind, className }: { kind: MentionKind; className?: string }) => {
  const Icon = kind === 'file' ? FileText : kind === 'task' ? ListTodo : StickyNote;
  return <Icon aria-hidden="true" className={cn('size-3.5 shrink-0', className)} />;
};

type SearchState = {
  key: string;
  status: 'loading' | 'ready' | 'error';
  response: MentionSearchResponse | null;
  error: string | null;
};

/**
 * Tracks the trigger at the caret and fetches suggestions for it (debounced, cancelled when the
 * query changes). Escape dismisses the current trigger until the caret leaves it.
 */
export const useMentionAutocomplete = ({
  projectId,
  conversationId,
  enabled,
}: {
  projectId: string;
  conversationId: string;
  enabled: boolean;
}) => {
  const [trigger, setTrigger] = useState<MentionTrigger | null>(null);
  const [dismissed, setDismissed] = useState<number | null>(null);
  const [active, setActive] = useState(0);
  const [search, setSearch] = useState<SearchState | null>(null);
  const open = enabled && trigger !== null && dismissed !== trigger.start;
  const key = trigger === null ? '' : `${trigger.scope}\0${trigger.query}`;

  useEffect(() => {
    if (!open || trigger === null) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      // Keep earlier results while refining the same scope; never show another scope's items.
      setSearch((current) => ({
        key,
        status: 'loading',
        response:
          current !== null && current.key.split('\0')[0] === trigger.scope
            ? current.response
            : null,
        error: null,
      }));
      const params = new URLSearchParams({ q: trigger.query, scope: trigger.scope });
      fetch(`/api/projects/${projectId}/conversations/${conversationId}/mentions?${params}`, {
        signal: controller.signal,
      })
        .then(async (response) => {
          const json: unknown = await response.json().catch(() => undefined);
          const parsed = mentionSearchResponseSchema.safeParse(json);
          if (!response.ok || !parsed.success) {
            throw new Error('Suggestions could not be loaded.');
          }
          setSearch({ key, status: 'ready', response: parsed.data, error: null });
          setActive(0);
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) return;
          setSearch({
            key,
            status: 'error',
            response: null,
            error: error instanceof Error ? error.message : 'Suggestions could not be loaded.',
          });
        });
    }, 120);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
    // `key` captures the trigger's scope and query; the start position does not change results.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, key, projectId, conversationId]);

  // Results from another trigger scope (for example `@` before `#`) are never shown.
  const sameScope = trigger !== null && search?.key.split('\0')[0] === trigger.scope;
  const items = open && sameScope ? (search?.response?.items ?? []) : [];
  return {
    open,
    trigger: open ? trigger : null,
    items,
    active: Math.min(active, Math.max(items.length - 1, 0)),
    setActive,
    loading: open && (search === null || search.status === 'loading' || search.key !== key),
    error: open ? (search?.error ?? null) : null,
    files: open && sameScope ? (search?.response?.files ?? null) : null,
    truncated: open && sameScope ? (search?.response?.truncated ?? false) : false,
    /** Re-reads the trigger at the caret after typing, clicking or moving the caret. */
    update: (text: string, caret: number | null) => {
      const next = caret === null ? null : detectMentionTrigger(text, caret);
      setTrigger(next);
      if (next === null || next.start !== dismissed) setDismissed(null);
      if (next === null || next.start !== trigger?.start) setActive(0);
    },
    dismiss: () => {
      if (trigger !== null) setDismissed(trigger.start);
    },
    reset: () => {
      setTrigger(null);
      setDismissed(null);
    },
  };
};

/** The listbox of suggestions; options are referenced by the textarea's activedescendant. */
export const MentionSuggestionList = ({
  id,
  scope,
  items,
  active,
  loading,
  error,
  files,
  truncated,
  limitReached,
  onHover,
  onSelect,
}: {
  id: string;
  scope: MentionTrigger['scope'];
  items: readonly MentionSuggestion[];
  active: number;
  loading: boolean;
  error: string | null;
  files: MentionSearchResponse['files'] | null;
  truncated: boolean;
  limitReached: boolean;
  onHover: (index: number) => void;
  onSelect: (index: number) => void;
}) => {
  const listRef = useRef<HTMLUListElement>(null);
  useEffect(() => {
    listRef.current
      ?.querySelector(`#${CSS.escape(optionId(id, active))}`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [id, active]);
  const what = scope === 'task' ? 'tasks' : scope === 'note' ? 'notes' : 'files, tasks or notes';
  return (
    <div className="flex max-h-[inherit] flex-col overflow-hidden rounded-lg border bg-popover text-popover-foreground shadow-lg">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b px-3 py-1.5 text-xs text-muted-foreground">
        <span>
          {scope === 'task' ? 'Mention a task' : scope === 'note' ? 'Mention a note' : 'Mention'}
          <span className="hidden sm:inline"> · ↑↓ to choose, Enter to insert, Esc to close</span>
        </span>
        {loading ? <Loader2 aria-hidden="true" className="size-3.5 animate-spin" /> : null}
      </div>
      {limitReached ? (
        <p className="shrink-0 px-3 py-2 text-xs text-warning">
          The reference limit is reached. Remove a reference or mention before adding another.
        </p>
      ) : null}
      <ul
        ref={listRef}
        id={id}
        role="listbox"
        aria-label={`Suggestions: ${what}`}
        className="max-h-56 min-h-0 flex-1 overflow-y-auto overscroll-contain p-1"
      >
        {items.map((item, index) => (
          <li
            key={`${item.kind}:${item.id}`}
            id={optionId(id, index)}
            role="option"
            aria-selected={index === active}
            aria-label={`${mentionKindLabels[item.kind]}: ${item.title}, ${item.detail}`}
            className={cn(
              'flex min-h-10 min-w-0 cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm',
              index === active ? 'bg-accent text-accent-foreground' : 'hover:bg-accent/60',
            )}
            // Keep focus (and the caret) in the message field.
            onMouseDown={(event) => event.preventDefault()}
            onMouseMove={() => onHover(index)}
            onClick={() => onSelect(index)}
          >
            <MentionKindIcon kind={item.kind} className="text-muted-foreground" />
            <span className="min-w-0 flex-1">
              <span className="block truncate font-medium">{item.title}</span>
              <span className="block truncate text-xs text-muted-foreground">{item.detail}</span>
            </span>
            <span className="shrink-0 rounded-sm border px-1.5 text-[0.6875rem] text-muted-foreground">
              {mentionKindLabels[item.kind]}
            </span>
          </li>
        ))}
      </ul>
      {!loading && error === null && items.length === 0 ? (
        <p className="shrink-0 px-3 pb-2 text-xs text-muted-foreground">No matching {what}.</p>
      ) : null}
      {error !== null ? (
        <p className="shrink-0 px-3 pb-2 text-xs text-destructive">{error}</p>
      ) : null}
      {truncated ? (
        <p className="shrink-0 px-3 pb-2 text-xs text-muted-foreground">
          More results exist. Keep typing to narrow them down.
        </p>
      ) : null}
      {scope === 'all' && files !== null && !files.available && files.reason !== null ? (
        <p className="shrink-0 border-t px-3 py-2 text-xs text-muted-foreground">{files.reason}</p>
      ) : null}
    </div>
  );
};

export const optionId = (listId: string, index: number): string => `${listId}-option-${index}`;

const floatingGap = 6;
const viewportMargin = 8;
const preferredHeight = 320;

/**
 * Floats its content in a fixed, body-level layer next to `anchorRef`: above the field, or below
 * it when there is clearly more room there. Follows scrolling, resizing and field growth. Theme
 * tokens live on `<html>`, so the layer keeps the active theme and accent.
 */
export const FloatingMentionLayer = ({
  anchorRef,
  children,
}: {
  anchorRef: RefObject<HTMLElement | null>;
  children: ReactNode;
}) => {
  const [style, setStyle] = useState<CSSProperties | null>(null);
  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    if (anchor === null) return;
    const place = () => {
      const rect = anchor.getBoundingClientRect();
      const viewport = window.visualViewport?.height ?? window.innerHeight;
      const above = rect.top - floatingGap - viewportMargin;
      const below = viewport - rect.bottom - floatingGap - viewportMargin;
      const useAbove = above >= Math.min(preferredHeight, below);
      const left = Math.max(viewportMargin, rect.left);
      setStyle({
        position: 'fixed',
        left,
        width: Math.min(rect.width, window.innerWidth - left - viewportMargin),
        maxHeight: Math.max(120, Math.min(preferredHeight, useAbove ? above : below)),
        ...(useAbove
          ? { bottom: window.innerHeight - rect.top + floatingGap }
          : { top: rect.bottom + floatingGap }),
      });
    };
    place();
    const observer = new ResizeObserver(place);
    observer.observe(anchor);
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    window.visualViewport?.addEventListener('resize', place);
    return () => {
      observer.disconnect();
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
      window.visualViewport?.removeEventListener('resize', place);
    };
  }, [anchorRef]);
  if (style === null) return null;
  return createPortal(
    <div style={style} className="z-50 flex flex-col">
      {children}
    </div>,
    document.body,
  );
};

/**
 * A mirror behind the transparent textarea that highlights selected mention tokens. It copies the
 * field's box, font and wrapping, and follows its scroll position.
 */
export const MentionHighlight = ({
  text,
  tokens,
  fieldRef,
}: {
  text: string;
  tokens: readonly string[];
  fieldRef: RefObject<HTMLTextAreaElement | null>;
}) => {
  const mirrorRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const field = fieldRef.current;
    const mirror = mirrorRef.current;
    if (field === null || mirror === null) return;
    const sync = () => {
      mirror.scrollTop = field.scrollTop;
    };
    sync();
    field.addEventListener('scroll', sync);
    return () => field.removeEventListener('scroll', sync);
  }, [fieldRef, text]);
  return (
    <div
      ref={mirrorRef}
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 overflow-hidden rounded-lg border border-transparent bg-inset px-2.5 py-2 text-sm leading-6 break-words whitespace-pre-wrap text-transparent [scrollbar-gutter:stable]"
    >
      {splitMentionSegments(text, tokens).map((segment, index) =>
        segment.mention === null ? (
          <span key={index}>{segment.text}</span>
        ) : (
          <mark key={index} className="rounded-[3px] bg-primary/20 text-transparent">
            {segment.text}
          </mark>
        ),
      )}
      {/* Keeps a trailing newline's height identical to the textarea. */}{' '}
    </div>
  );
};

/** Selected mentions with labelled removal; removing one also removes its token from the text. */
export const MentionChips = ({
  mentions,
  disabled,
  onRemove,
}: {
  mentions: readonly DraftMention[];
  disabled: boolean;
  onRemove: (mention: DraftMention) => void;
}) =>
  mentions.length === 0 ? null : (
    <ul aria-label="Mentions in this message" className="flex flex-wrap gap-1.5">
      {mentions.map((mention) => (
        <li
          key={`${mention.kind}:${mention.id}`}
          className="flex max-w-full min-w-0 items-center gap-1 rounded-md border bg-inset py-0.5 pr-0.5 pl-2 text-xs"
        >
          <MentionKindIcon kind={mention.kind} className="text-primary" />
          <span className="sr-only">{mentionKindLabels[mention.kind]}:</span>
          <span className="min-w-0 truncate font-medium" title={mention.label}>
            {mention.label}
          </span>
          <span className="hidden min-w-0 truncate text-muted-foreground sm:inline">
            · {mention.detail}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="size-7 min-h-0 p-0"
            disabled={disabled}
            aria-label={`Remove mention ${mention.label}`}
            onClick={() => onRemove(mention)}
          >
            <X aria-hidden="true" />
          </Button>
        </li>
      ))}
    </ul>
  );

/** Sent message text with its mention tokens highlighted (C5.3). Plain text otherwise. */
export const MentionedText = ({ text, tokens }: { text: string; tokens: readonly string[] }) => (
  <>
    {splitMentionSegments(text, tokens).map((segment, index) =>
      segment.mention === null ? (
        <span key={index}>{segment.text}</span>
      ) : (
        <span
          key={index}
          className="rounded-[3px] bg-primary/15 px-0.5 font-medium text-primary"
          data-mention=""
        >
          {segment.text}
        </span>
      ),
    )}
  </>
);
