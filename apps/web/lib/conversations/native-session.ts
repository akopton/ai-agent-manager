import {
  contextPercentage,
  type ContextMeasurement,
  type NativeSessionView,
} from '@ai-agent-manager/core';

// C5.2e — pure presentation helpers for the Claude native-session pilot. Occupancy is shown only
// from a provider measurement of the current session; nothing is derived from per-turn usage.

/** Compact token count: 950, 12.3K, 1M, 1.5M. */
export const formatTokenCount = (value: number): string => {
  if (value >= 1_000_000) {
    const millions = value / 1_000_000;
    return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}M`;
  }
  if (value >= 1_000) return `${(value / 1_000).toFixed(1).replace(/\.0$/, '')}K`;
  return String(value);
};

export type ContextIndicator = {
  /** One short line for the conversation header. */
  text: string;
  /** A sentence or two explaining the value and its quality. */
  detail: string;
  tone: 'muted' | 'normal' | 'warning';
};

const unavailable = (detail: string): ContextIndicator => ({
  text: 'Context: Unavailable',
  detail,
  tone: 'muted',
});

const describeMeasurement = (
  measurement: ContextMeasurement,
  inFlight: boolean,
): ContextIndicator => {
  const percentage = contextPercentage(measurement);
  if (
    measurement.state === 'unavailable' ||
    percentage === null ||
    measurement.usedTokens === null ||
    measurement.limitTokens === null
  ) {
    return unavailable(
      `Native session generation ${measurement.generation}: ${measurement.reason ?? 'no measurement was reported.'}`,
    );
  }
  const qualifiers = [
    measurement.quality === 'estimated' ? 'estimated' : null,
    measurement.state === 'stale' ? 'stale' : null,
    inFlight ? 'before current reply' : null,
  ].filter((part) => part !== null);
  const reserve =
    measurement.reservedTokens === null
      ? ''
      : ` Claude Code reserves ${measurement.reservedTokens.toLocaleString('en')} tokens for automatic compaction${
          measurement.autoCompactThreshold === null
            ? '.'
            : `, which starts at ${measurement.autoCompactThreshold.toLocaleString('en')} tokens.`
        }`;
  return {
    text: `Context ${formatTokenCount(measurement.usedTokens)} / ${formatTokenCount(measurement.limitTokens)} · ${percentage}%${
      qualifiers.length === 0 ? '' : ` · ${qualifiers.join(', ')}`
    }`,
    detail: `Claude Code reported ${measurement.usedTokens.toLocaleString('en')} of ${measurement.limitTokens.toLocaleString('en')} tokens in use by this native session (generation ${measurement.generation}${
      measurement.model === null ? '' : `, ${measurement.model}`
    }) after the last confirmed reply. ${
      measurement.quality === 'reported'
        ? 'The value equals the input of the provider’s last request.'
        : (measurement.reason ?? 'The value includes a local estimate.')
    }${reserve}${
      measurement.compactions.length > 0
        ? ` Compaction observed during that reply (${measurement.compactions.length}).`
        : ''
    }`,
    tone: percentage >= 80 ? 'warning' : 'normal',
  };
};

/** The single context indicator of the conversation header. */
export const describeContextIndicator = (view: NativeSessionView): ContextIndicator => {
  if (!view.enabled) {
    return unavailable(
      'Each reply rebuilds its context from the saved history, so there is no persistent provider conversation to measure. Per-request diagnostics are in Conversation settings.',
    );
  }
  if (view.state === 'paused') {
    return unavailable(
      view.supported
        ? 'Native sessions are paused because the pilot is turned off. Replies use fresh invocations.'
        : 'Native sessions apply to Claude Code only. This conversation uses fresh invocations.',
    );
  }
  if (view.state === 'ready') {
    return view.lastReset === null
      ? {
          text: 'Context: new session on next reply',
          detail:
            'The next reply starts a Claude Code native session seeded from the saved history.',
          tone: 'muted',
        }
      : {
          text: 'Context: session reset',
          detail: `${view.lastReset.explanation} The next reply starts a new native session seeded from the saved history.`,
          tone: 'warning',
        };
  }
  if (view.measurement === null) {
    return unavailable(
      'The native session has no context measurement yet. It is read after each confirmed reply.',
    );
  }
  return describeMeasurement(view.measurement, view.state === 'in_flight');
};

export const nativeSessionStateLabels: Readonly<Record<NativeSessionView['state'], string>> = {
  off: 'Off',
  ready: 'On · next reply starts a session',
  active: 'On · session active',
  in_flight: 'On · reply in progress',
  paused: 'Paused',
};

export const nativeSessionCleanupLabels: Readonly<
  Record<NonNullable<NativeSessionView['lastReset']>['cleanupStatus'], string>
> = {
  pending: 'Transcript deletion pending (the worker deletes it when idle).',
  removed: 'The transcript file AI Agent Manager created was deleted.',
  not_found: 'No transcript file was found at the expected location.',
  failed: 'Deleting the transcript failed; it is retried after the next worker start.',
};
