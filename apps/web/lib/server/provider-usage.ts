import { AccountUsageError, readProviderAccountUsage } from '@ai-agent-manager/agents';
import type {
  ProviderAccountUsage,
  ProviderUsageView,
  UsageProvider,
} from '@ai-agent-manager/core';

export const providerUsageTtlMs = 5 * 60 * 1000;

/** Per-process, bounded to two providers. Failures are cached too, preventing request storms. */
export const createProviderUsageCache = (
  probe: (provider: UsageProvider) => Promise<ProviderAccountUsage> = readProviderAccountUsage,
  now: () => number = Date.now,
) => {
  const entries = new Map<UsageProvider, { view: ProviderUsageView; checkedAt: number }>();
  const pending = new Map<UsageProvider, Promise<ProviderUsageView>>();
  const read = (provider: UsageProvider, refresh = false): Promise<ProviderUsageView> => {
    const running = pending.get(provider);
    if (running) return running;
    const cached = entries.get(provider);
    if (!refresh && cached && now() - cached.checkedAt < providerUsageTtlMs) {
      return Promise.resolve(cached.view);
    }
    const request = Promise.resolve()
      .then(async (): Promise<ProviderUsageView> => {
        let view: ProviderUsageView;
        try {
          view = {
            provider,
            status: 'available',
            data: await probe(provider),
            refreshedAt: now(),
            error: null,
          };
        } catch (error) {
          const code = error instanceof AccountUsageError ? error.code : 'provider_error';
          view = {
            provider,
            status: cached?.view.data
              ? 'stale'
              : ['not_installed', 'authentication_required', 'unsupported'].includes(code)
                ? 'unavailable'
                : 'error',
            data: cached?.view.data ?? null,
            refreshedAt: cached?.view.refreshedAt ?? null,
            error: code,
          };
        }
        entries.set(provider, { view, checkedAt: now() });
        return view;
      })
      .finally(() => pending.delete(provider));
    pending.set(provider, request);
    return request;
  };
  return { read };
};

type UsageGlobal = typeof globalThis & {
  providerUsageCache?: ReturnType<typeof createProviderUsageCache>;
};
const shared = globalThis as UsageGlobal;
export const providerUsageCache = (shared.providerUsageCache ??= createProviderUsageCache());
