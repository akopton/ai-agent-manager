import { Gauge } from 'lucide-react';
import type { NativeSessionView } from '@ai-agent-manager/core';
import { describeContextIndicator } from '@/lib/conversations/native-session';
import { cn } from '@/lib/utils';

/**
 * C5.2e — the conversation header's single context indicator. Shows Claude Code's measurement of
 * the native session when one exists; otherwise an honest Unavailable (never per-turn sums).
 */
export const ContextIndicator = ({ nativeSession }: { nativeSession: NativeSessionView }) => {
  const indicator = describeContextIndicator(nativeSession);
  return (
    <span
      data-context-indicator
      title={indicator.detail}
      className={cn(
        'inline-flex items-center gap-1',
        indicator.tone === 'warning' && 'font-medium text-warning',
        indicator.tone === 'normal' && 'text-foreground',
      )}
    >
      <Gauge className="size-3.5" aria-hidden="true" />
      {indicator.text}
      <span className="sr-only">. {indicator.detail}</span>
    </span>
  );
};
