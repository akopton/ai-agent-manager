import {
  conversationMentionLabelMaxLength,
  conversationMentionTriggers,
  type ConversationMentionInput,
} from '@ai-agent-manager/core';
import { z } from 'zod';

// C5.3 — pure composer logic for inline mentions: trigger detection, suggestion ranking, token
// insertion and tracking, and highlight segments. No DOM or network access; shared by the
// composer, rendered messages and the server-side search.

export type MentionScope = 'all' | 'task' | 'note';
export type MentionKind = ConversationMentionInput['kind'];

export const mentionSuggestionSchema = z.object({
  kind: z.enum(['file', 'task', 'note']),
  /** Task/note UUID or repository-relative file path. */
  id: z.string().min(1).max(1_000),
  /** The token inserted into the message, unique within the project for its kind. */
  label: z.string().min(2).max(conversationMentionLabelMaxLength),
  /** Primary text: file name, task title or note excerpt. */
  title: z.string().max(240),
  /** Secondary text: directory, task status or note number. */
  detail: z.string().max(240),
});
export type MentionSuggestion = z.infer<typeof mentionSuggestionSchema>;

export const mentionSearchResponseSchema = z.object({
  items: z.array(mentionSuggestionSchema).max(50),
  /** Whether file mentions are possible here, and why not. */
  files: z.object({ available: z.boolean(), reason: z.string().nullable() }),
  /** More files matched than the repository listing or result limit shows. */
  truncated: z.boolean(),
});
export type MentionSearchResponse = z.infer<typeof mentionSearchResponseSchema>;

export const mentionSearchQuerySchema = z.object({
  q: z.string().max(200).default(''),
  scope: z.enum(['all', 'task', 'note']).default('all'),
});

export const mentionSearchLimit = 30;
const maxQueryLength = 120;

const scopeByTrigger: Readonly<Record<string, MentionScope>> = {
  [conversationMentionTriggers.all]: 'all',
  [conversationMentionTriggers.task]: 'task',
  [conversationMentionTriggers.note]: 'note',
};

export const mentionPrefix: Readonly<Record<MentionKind, string>> = {
  file: conversationMentionTriggers.all,
  task: conversationMentionTriggers.task,
  note: conversationMentionTriggers.note,
};

export type MentionTrigger = {
  trigger: string;
  scope: MentionScope;
  /** Index of the trigger character. */
  start: number;
  /** Text typed after the trigger, up to the caret. */
  query: string;
};

/** Whether `index` lies inside a fenced code block or an inline code span. */
const insideCode = (text: string, index: number): boolean => {
  const before = text.slice(0, index);
  const fences = before.match(/^\s*(```|~~~)/gm)?.length ?? 0;
  if (fences % 2 === 1) return true;
  const line = before.slice(before.lastIndexOf('\n') + 1);
  return (line.match(/`/g)?.length ?? 0) % 2 === 1;
};

/**
 * The mention being typed at `caret`, or `null`. A trigger counts only at the start of the text,
 * after whitespace or an opening bracket, outside code, and when the query so far contains no
 * whitespace — so emails, URLs (`a.com/#x`), `&&`, Markdown headings (`# `) and code are ignored.
 * `/` is reserved for future commands and is never a trigger.
 */
export const detectMentionTrigger = (text: string, caret: number): MentionTrigger | null => {
  if (caret < 1 || caret > text.length) return null;
  for (let index = caret - 1; index >= 0 && caret - index <= maxQueryLength + 1; index -= 1) {
    const character = text[index] ?? '';
    if (/\s/.test(character)) return null;
    const scope = scopeByTrigger[character];
    if (scope === undefined) continue;
    const previous = index === 0 ? '' : (text[index - 1] ?? '');
    if (previous !== '' && !/[\s([{]/.test(previous)) {
      // Part of a word, URL or repeated trigger: keep looking only for an earlier start.
      continue;
    }
    const query = text.slice(index + 1, caret);
    if (query.length > 0 && scopeByTrigger[query[0] ?? ''] !== undefined) return null;
    if (query.includes('`') || insideCode(text, index)) return null;
    return { trigger: character, scope, start: index, query };
  }
  return null;
};

/**
 * Replaces the typed trigger and query with `token` followed by one space (unless whitespace
 * already follows). Returns the new text and caret position.
 */
export const insertMention = (
  text: string,
  trigger: Pick<MentionTrigger, 'start' | 'query'>,
  token: string,
): { text: string; caret: number } => {
  const end = trigger.start + 1 + trigger.query.length;
  const after = text.slice(end);
  const spacer = /^\s/.test(after) ? '' : ' ';
  const inserted = `${token}${spacer}`;
  return {
    text: `${text.slice(0, trigger.start)}${inserted}${after}`,
    caret: trigger.start + inserted.length + (spacer === '' ? 1 : 0),
  };
};

const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const tokenPattern = (token: string, flags = ''): RegExp =>
  new RegExp(`(?<=^|[\\s([{])${escapeRegExp(token)}(?=$|[\\s.,;:!?)\\]}'"])`, flags);

/** Whether the complete token is still present as a standalone word. */
export const containsMentionToken = (text: string, token: string): boolean =>
  tokenPattern(token).test(text);

/** Removes the first standalone occurrence of the token and one following space. */
export const removeMentionToken = (text: string, token: string): string => {
  const match = tokenPattern(token).exec(text);
  if (match === null) return text;
  const end = match.index + token.length;
  return `${text.slice(0, match.index)}${text.slice(text[end] === ' ' ? end + 1 : end)}`;
};

/**
 * Keeps only the mentions whose exact token is still in the text. Editing a token (even one
 * character) or deleting it drops the structured reference; retyping the text does not restore
 * it, so stale tokens never attach content silently.
 */
export const reconcileMentions = <T extends { label: string }>(
  text: string,
  mentions: readonly T[],
): T[] => {
  const kept = mentions.filter((mention) => containsMentionToken(text, mention.label));
  return kept.length === mentions.length ? [...mentions] : kept;
};

export type MentionSegment = { text: string; mention: string | null };

/**
 * Splits text into plain and mention segments for the given tokens (longest first, so `#Fix
 * login` wins over `#Fix`). Used for composer highlighting and sent messages.
 */
export const splitMentionSegments = (text: string, tokens: readonly string[]): MentionSegment[] => {
  const unique = [...new Set(tokens)].filter((token) => token.length > 0);
  if (unique.length === 0 || text === '') return [{ text, mention: null }];
  const alternatives = unique
    .sort((left, right) => right.length - left.length)
    .map(escapeRegExp)
    .join('|');
  const pattern = new RegExp(`(?<=^|[\\s([{])(?:${alternatives})(?=$|[\\s.,;:!?)\\]}'"])`, 'g');
  const segments: MentionSegment[] = [];
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index > last) segments.push({ text: text.slice(last, match.index), mention: null });
    segments.push({ text: match[0], mention: match[0] });
    last = match.index + match[0].length;
  }
  if (last < text.length) segments.push({ text: text.slice(last), mention: null });
  return segments;
};

// ---------------------------------------------------------------------------------------------
// Ranking
// ---------------------------------------------------------------------------------------------

/** Characters of `query` appear in order in `value` (case-insensitive). */
const isSubsequence = (query: string, value: string): boolean => {
  let position = 0;
  for (const character of value) {
    if (character === query[position]) position += 1;
    if (position === query.length) return true;
  }
  return query.length === 0;
};

/**
 * Score of one candidate for a query; `null` means no match. Exact/prefix matches of the primary
 * name rank first, then substrings of the name, then of the full path/title, then in-order
 * character matches (`cnvsrv` → `conversation-service.ts`).
 */
export const scoreMention = (query: string, name: string, full: string): number | null => {
  const needle = query.toLowerCase();
  if (needle === '') return 0;
  const lowerName = name.toLowerCase();
  const lowerFull = full.toLowerCase();
  if (lowerName === needle) return 1_000;
  if (lowerName.startsWith(needle)) return 800 - Math.min(lowerName.length, 200);
  if (lowerName.includes(needle)) return 600 - lowerName.indexOf(needle);
  if (lowerFull.includes(needle)) return 400 - Math.min(lowerFull.indexOf(needle), 200);
  if (isSubsequence(needle, lowerFull)) return 100 - Math.min(lowerFull.length, 99);
  return null;
};

/** Filters and orders candidates deterministically, removing duplicate kinds+IDs. */
export const rankMentionSuggestions = <T extends { kind: string; id: string }>(
  candidates: readonly T[],
  query: string,
  keys: (candidate: T) => { name: string; full: string },
  limit = mentionSearchLimit,
): T[] => {
  const seen = new Set<string>();
  const scored: { candidate: T; score: number; order: number }[] = [];
  candidates.forEach((candidate, order) => {
    const key = `${candidate.kind}:${candidate.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    const { name, full } = keys(candidate);
    const score = scoreMention(query, name, full);
    if (score !== null) scored.push({ candidate, score, order });
  });
  return scored
    .sort((left, right) => right.score - left.score || left.order - right.order)
    .slice(0, limit)
    .map((item) => item.candidate);
};

// ---------------------------------------------------------------------------------------------
// Keyboard handling of the open suggestion list
// ---------------------------------------------------------------------------------------------

export type MentionKeyAction =
  | { type: 'move'; index: number }
  | { type: 'select'; index: number }
  | { type: 'close' }
  | { type: 'none' };

/**
 * What a key does while suggestions are open. Enter/Tab select only without modifiers, so
 * Ctrl/⌘+Enter still submits and Shift+Enter still inserts a newline.
 */
export const mentionKeyAction = (
  key: { key: string; shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean },
  active: number,
  count: number,
): MentionKeyAction => {
  const modified = key.shiftKey === true || key.ctrlKey === true || key.metaKey === true;
  switch (key.key) {
    case 'Escape':
      return { type: 'close' };
    case 'ArrowDown':
      return count === 0 ? { type: 'none' } : { type: 'move', index: (active + 1) % count };
    case 'ArrowUp':
      return count === 0 ? { type: 'none' } : { type: 'move', index: (active - 1 + count) % count };
    case 'Enter':
    case 'Tab':
      return modified || key.altKey === true || count === 0
        ? { type: 'none' }
        : { type: 'select', index: Math.min(Math.max(active, 0), count - 1) };
    default:
      return { type: 'none' };
  }
};

// ---------------------------------------------------------------------------------------------
// Draft mentions → request
// ---------------------------------------------------------------------------------------------

export type DraftMention = Pick<MentionSuggestion, 'kind' | 'id' | 'label' | 'title' | 'detail'>;

export const toMentionInput = (mention: DraftMention): ConversationMentionInput =>
  mention.kind === 'file'
    ? { kind: 'file', path: mention.id, label: mention.label }
    : { kind: mention.kind, id: mention.id, label: mention.label };
