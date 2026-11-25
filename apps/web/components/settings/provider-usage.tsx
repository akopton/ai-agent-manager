'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  providerUsageViewSchema,
  type ProviderUsageView,
  type UsageProvider,
} from '@ai-agent-manager/core';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';

const time = (value: number | null): string =>
  value === null ? 'Unknown' : new Date(value).toLocaleString();
const percent = (value: number | null): string =>
  value === null ? 'Unknown' : `${value.toLocaleString()}% used`;
const known = (value: boolean | null): string =>
  value === null ? 'Unknown' : value ? 'Yes' : 'No';
const failures = {
  not_installed: 'CLI is not installed or is not on the application PATH.',
  authentication_required: 'Sign in using the CLI, then refresh. Login is never started here.',
  unsupported: 'Account limits are unavailable for this CLI version or login.',
  timeout: 'The usage request timed out.',
  output_limit: 'The CLI exceeded the diagnostic output limit.',
  malformed_response: 'The CLI returned an unsupported usage response.',
  provider_error: 'The provider usage request failed.',
};

export const ProviderUsageDetails = ({ view }: { view: ProviderUsageView }) => (
  <div className="min-w-0 space-y-3 text-sm break-words [overflow-wrap:anywhere]">
    <Badge variant="outline">
      {view.status === 'stale' ? 'Stale — refresh failed' : view.status}
    </Badge>
    {view.error ? <p role="status">{failures[view.error]}</p> : null}
    <p className="text-xs text-muted-foreground">
      Last successful refresh: {time(view.refreshedAt)}
    </p>
    {view.data === null ? (
      <p>Usage: Unavailable</p>
    ) : (
      <>
        {view.data.windows.length === 0 ? (
          <p>Limit windows: Unavailable</p>
        ) : (
          <ul className="space-y-3">
            {view.data.windows.map((window, index) => (
              <li key={index} className="space-y-1 rounded-lg border bg-inset/40 p-3">
                <p className="font-medium">{window.name}</p>
                {window.scope ? (
                  <p className="text-xs text-muted-foreground">{window.scope}</p>
                ) : null}
                <p>
                  {percent(window.usedPercent)} · Reset: {time(window.resetsAt)}
                </p>
                {window.durationMinutes === null ? null : (
                  <p className="text-xs text-muted-foreground">
                    Window: {window.durationMinutes.toLocaleString()} minutes
                  </p>
                )}
              </li>
            ))}
          </ul>
        )}
        {view.provider === 'codex' ? (
          <p>
            Credits available: {known(view.data.credits?.hasCredits ?? null)} · Unlimited:{' '}
            {known(view.data.credits?.unlimited ?? null)} · Reported balance:{' '}
            {view.data.credits?.balance ?? 'Unknown'}
          </p>
        ) : (
          <div className="space-y-1 border-t pt-3">
            <p className="font-medium">Additional usage</p>
            <p>
              Enabled: {known(view.data.extraUsage?.enabled ?? null)} ·{' '}
              {percent(view.data.extraUsage?.usedPercent ?? null)}
            </p>
            <p>
              Spend: {view.data.extraUsage?.usedMinorUnits?.toLocaleString() ?? 'Unknown'} /{' '}
              {view.data.extraUsage?.limitMinorUnits?.toLocaleString() ?? 'Unknown'} minor currency
              units · Currency: {view.data.extraUsage?.currency ?? 'Unknown'}
            </p>
          </div>
        )}
      </>
    )}
  </div>
);

const ProviderUsageCard = ({ provider }: { provider: UsageProvider }) => {
  const [view, setView] = useState<ProviderUsageView | null>(null);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const load = useCallback(
    (refresh: boolean, signal?: AbortSignal): Promise<void> =>
      fetch(`/api/settings/providers/usage?provider=${provider}&refresh=${refresh}`, {
        cache: 'no-store',
        signal,
      })
        .then(async (response) => {
          if (!response.ok) throw new Error('request_failed');
          const value = providerUsageViewSchema.parse(await response.json());
          if (!signal?.aborted) setView(value);
        })
        .catch(() => {
          if (signal?.aborted) return;
          setFailed(true);
          setView((previous) => (previous ? { ...previous, status: 'stale' } : null));
        })
        .finally(() => {
          if (!signal?.aborted) setLoading(false);
        }),
    [provider],
  );
  useEffect(() => {
    const controller = new AbortController();
    void load(false, controller.signal);
    return () => controller.abort();
  }, [load]);
  return (
    <section
      aria-label={`${provider === 'codex' ? 'Codex' : 'Claude Code'} account usage`}
      className="min-w-0 space-y-3 rounded-xl border p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="font-semibold">{provider === 'codex' ? 'Codex' : 'Claude Code'}</h3>
        <Button
          variant="outline"
          size="sm"
          disabled={loading}
          onClick={() => {
            setLoading(true);
            setFailed(false);
            void load(true);
          }}
        >
          {loading ? 'Refreshing…' : 'Refresh'}
        </Button>
      </div>
      {failed ? (
        <p role="alert" className="text-sm text-warning">
          Refresh failed. {view ? 'Displayed data is stale.' : 'Usage is unavailable.'}
        </p>
      ) : null}
      {view ? (
        <ProviderUsageDetails view={view} />
      ) : (
        <p className="text-sm text-muted-foreground">
          {loading ? 'Reading account limits…' : 'Unavailable'}
        </p>
      )}
    </section>
  );
};

export const ProviderUsage = () => (
  <Card id="ai-providers">
    <CardHeader>
      <CardTitle>
        <h2>AI Providers</h2>
      </CardTitle>
      <CardDescription>
        Usage from your existing local CLI logins. Provider-specific quota utilization, separate
        from message tokens and conversation context occupancy.
      </CardDescription>
    </CardHeader>
    <CardContent className="min-w-0 space-y-4">
      <h3 className="font-medium">Usage</h3>
      <p className="text-sm text-muted-foreground">
        Percentages show the share used, not remaining. Unknown values are not zero. Times use your
        local timezone. Results are cached for five minutes; Refresh requests a new reading. Reset
        times do not imply usage has returned to zero.
      </p>
      <div className="grid min-w-0 gap-4 lg:grid-cols-2">
        <ProviderUsageCard provider="codex" />
        <ProviderUsageCard provider="claude" />
      </div>
    </CardContent>
  </Card>
);
