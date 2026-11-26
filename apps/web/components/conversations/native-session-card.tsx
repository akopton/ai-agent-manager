'use client';

import { useId, useState } from 'react';
import { useRouter } from 'next/navigation';
import { AlertCircle, History, Loader2 } from 'lucide-react';
import { contextPercentage, type NativeSessionView } from '@ai-agent-manager/core';

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { requestJson, type ClientError } from '@/lib/projects/api-client';
import { nativeSessionResponseSchema } from '@/lib/conversations/contracts';
import {
  nativeSessionCleanupLabels,
  nativeSessionStateLabels,
} from '@/lib/conversations/native-session';

type NativeSessionCardProps = {
  projectId: string;
  conversationId: string;
  nativeSession: NativeSessionView;
  /** A reply or proposal request is active; the setting cannot change meanwhile. */
  busy: boolean;
};

const Row = ({ label, value }: { label: string; value: string }) => (
  <>
    <dt className="text-muted-foreground">{label}</dt>
    <dd className="break-words">{value}</dd>
  </>
);

/**
 * C5.2e — explicit per-conversation opt-in to the Claude Code native-session pilot. Enabling
 * names the disclosure shown; disabling returns the conversation to fresh invocations and queues
 * the deletion of the session transcript AI Agent Manager created. Changes no other setting.
 */
export const NativeSessionCard = ({
  projectId,
  conversationId,
  nativeSession,
  busy,
}: NativeSessionCardProps) => {
  const router = useRouter();
  const id = useId();
  const [confirmed, setConfirmed] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<ClientError | null>(null);

  if (!nativeSession.pilotEnabled && !nativeSession.enabled) {
    return null;
  }

  const submit = async (enable: boolean) => {
    setPending(true);
    setError(null);
    const result = await requestJson(
      'PUT',
      `/api/projects/${projectId}/conversations/${conversationId}/native-session`,
      nativeSessionResponseSchema,
      enable
        ? { enabled: true, disclosureVersion: nativeSession.disclosure.version }
        : { enabled: false },
    );
    setPending(false);
    setConfirmed(false);
    if (!result.ok) {
      setError(result.error);
    }
    router.refresh();
  };

  const measurement = nativeSession.measurement;
  const percentage = contextPercentage(measurement);
  return (
    <section
      aria-labelledby={`${id}-title`}
      className="space-y-3 rounded-lg border px-3 py-3 text-sm"
    >
      <h3 id={`${id}-title`} className="flex flex-wrap items-center gap-2 font-semibold">
        <History className="size-4" aria-hidden="true" />
        Native session (pilot)
        <Badge variant={nativeSession.enabled ? 'secondary' : 'outline'}>
          {nativeSessionStateLabels[nativeSession.state]}
        </Badge>
      </h3>
      {nativeSession.enabled ? (
        <>
          <p className="leading-6 text-muted-foreground">
            Claude Code keeps this conversation in its own session between replies. Stop, a failed
            or interrupted reply, Retry, and changes to the model, runtime, language, context mode
            or source sharing reset the session; the next reply then starts a new one seeded from
            the saved history.
          </p>
          {nativeSession.state === 'paused' ? (
            <p className="leading-6">
              {nativeSession.supported
                ? 'Paused: the pilot is turned off for this installation. Replies use fresh invocations.'
                : 'Paused: native sessions apply to Claude Code only. Replies use fresh invocations.'}
            </p>
          ) : null}
          {nativeSession.lastReset === null ? null : (
            <p className="leading-6">
              Last reset (generation {nativeSession.lastReset.generation}):{' '}
              {nativeSession.lastReset.explanation}{' '}
              {nativeSessionCleanupLabels[nativeSession.lastReset.cleanupStatus]}
              {nativeSession.lastReset.cleanupError === null
                ? ''
                : ` (${nativeSession.lastReset.cleanupError})`}
            </p>
          )}
          {nativeSession.cleanupFailed > 0 ? (
            <p className="leading-6 text-destructive">
              Transcript deletion failed for {nativeSession.cleanupFailed} earlier session
              {nativeSession.cleanupFailed === 1 ? '' : 's'}; it is retried after the next worker
              start.
            </p>
          ) : null}
          {measurement === null ? null : (
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
              <Row label="Generation" value={String(measurement.generation)} />
              <Row
                label="In use"
                value={
                  measurement.usedTokens === null || measurement.limitTokens === null
                    ? `Unavailable${measurement.reason === null ? '' : ` — ${measurement.reason}`}`
                    : `${measurement.usedTokens.toLocaleString('en')} of ${measurement.limitTokens.toLocaleString('en')} tokens${percentage === null ? '' : ` (${percentage}%)`}`
                }
              />
              {measurement.reservedTokens === null ? null : (
                <Row
                  label="Compaction reserve"
                  value={`${measurement.reservedTokens.toLocaleString('en')} tokens${
                    measurement.autoCompactThreshold === null
                      ? ''
                      : `; automatic compaction at ${measurement.autoCompactThreshold.toLocaleString('en')}`
                  }`}
                />
              )}
              <Row
                label="Quality"
                value={`${measurement.state}${measurement.quality === null ? '' : `, ${measurement.quality}`}${
                  measurement.reason === null ? '' : ` — ${measurement.reason}`
                }`}
              />
              <Row
                label="Source"
                value={`Claude Code ${measurement.cliVersion ?? ''} get_context_usage${
                  measurement.model === null ? '' : ` · ${measurement.model}`
                }`}
              />
              <Row label="Measured" value={new Date(measurement.measuredAt).toLocaleString('en')} />
              {measurement.compactions.length === 0 ? null : (
                <Row
                  label="Compactions"
                  value={measurement.compactions
                    .map(
                      (compaction) =>
                        `${compaction.trigger}${compaction.preTokens === null ? '' : ` from ${compaction.preTokens.toLocaleString('en')}`}`,
                    )
                    .join(', ')}
                />
              )}
            </dl>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={pending || busy}
            onClick={() => void submit(false)}
          >
            {pending ? <Loader2 className="animate-spin" aria-hidden="true" /> : null}
            Turn off and use fresh invocations
          </Button>
        </>
      ) : !nativeSession.supported ? (
        <p className="leading-6 text-muted-foreground">
          Native sessions are available for Claude Code conversations only. Codex conversations
          always use fresh invocations.
        </p>
      ) : (
        <>
          <p className="leading-6 text-muted-foreground">
            Off: each reply rebuilds its context from the saved history (fresh invocation).
          </p>
          <details className="rounded-lg border bg-inset/60 px-3 py-2">
            <summary className="cursor-pointer font-medium">
              {nativeSession.disclosure.title}
            </summary>
            <ul className="mt-2 list-disc space-y-1.5 pl-5 text-xs leading-5 text-muted-foreground">
              {nativeSession.disclosure.statements.map((statement) => (
                <li key={statement}>{statement}</li>
              ))}
            </ul>
          </details>
          <label className="flex items-start gap-3">
            <input
              type="checkbox"
              className="mt-1 size-4"
              checked={confirmed}
              onChange={(event) => setConfirmed(event.target.checked)}
            />
            <span className="leading-6">
              I understand that Claude Code will keep this conversation in a native session and
              store its transcript locally, and that resets may happen.
            </span>
          </label>
          <Button
            type="button"
            size="sm"
            disabled={!confirmed || pending || busy}
            onClick={() => void submit(true)}
          >
            {pending ? <Loader2 className="animate-spin" aria-hidden="true" /> : null}
            Use a native session for this conversation
          </Button>
        </>
      )}
      {busy ? (
        <p className="text-xs text-muted-foreground">
          Wait until the current reply or proposal request finishes to change this setting.
        </p>
      ) : null}
      {error !== null ? (
        <Alert variant="destructive" role="alert">
          <AlertCircle aria-hidden="true" />
          <AlertTitle>The native-session setting was not changed</AlertTitle>
          <AlertDescription>
            <p>{error.message}</p>
          </AlertDescription>
        </Alert>
      ) : null}
    </section>
  );
};
