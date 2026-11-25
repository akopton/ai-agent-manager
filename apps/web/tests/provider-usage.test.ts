import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AccountUsageError } from '@ai-agent-manager/agents';
import type { ProviderAccountUsage, ProviderUsageView } from '@ai-agent-manager/core';
import { GET } from '@/app/api/settings/providers/usage/route';
import {
  createProviderUsageCache,
  providerUsageCache,
  providerUsageTtlMs,
} from '@/lib/server/provider-usage';
import { ProviderUsageDetails } from '@/components/settings/provider-usage';
import { ConversationDiagnostics } from '@/components/conversations/conversation-diagnostics';

const data: ProviderAccountUsage = {
  windows: [{ name: 'primary', scope: null, usedPercent: 25, resetsAt: 100, durationMinutes: 300 }],
  credits: null,
  extraUsage: null,
};

test('cache coalesces concurrent normal/forced reads, expires at five minutes and never resets quota locally', async () => {
  let clock = 1000;
  let calls = 0;
  const cache = createProviderUsageCache(
    async () => {
      calls++;
      return data;
    },
    () => clock,
  );
  const first = cache.read('codex');
  const second = cache.read('codex', true);
  assert.equal(first, second);
  const result = await first;
  assert.equal(calls, 1);
  assert.equal(result.data?.windows[0]?.usedPercent, 25);
  clock += providerUsageTtlMs - 1;
  assert.deepEqual(await cache.read('codex'), result);
  assert.equal(calls, 1);
  clock++;
  await cache.read('codex');
  assert.equal(calls, 2);
  await cache.read('claude');
  assert.equal(calls, 3);
  await cache.read('codex', true);
  assert.equal(calls, 4);
});

test('failed refresh preserves data and successful timestamp, labels stale, caches failures and permits explicit retry', async () => {
  let fail = false;
  let calls = 0;
  let clock = 100;
  const cache = createProviderUsageCache(
    async () => {
      calls++;
      if (fail) throw new AccountUsageError('authentication_required');
      return data;
    },
    () => clock,
  );
  await cache.read('claude');
  fail = true;
  clock += providerUsageTtlMs;
  const stale = await cache.read('claude');
  assert.equal(stale.status, 'stale');
  assert.equal(stale.refreshedAt, 100);
  assert.equal(stale.error, 'authentication_required');
  assert.deepEqual(stale.data, data);
  await cache.read('claude');
  assert.equal(calls, 2);
  fail = false;
  assert.equal((await cache.read('claude', true)).status, 'available');
});

test('missing login/installation/unsupported and unexpected errors are sanitized with no fake zero', async () => {
  for (const code of ['not_installed', 'authentication_required', 'unsupported'] as const) {
    const cache = createProviderUsageCache(async () => {
      throw new AccountUsageError(code);
    });
    const result = await cache.read('codex');
    assert.equal(result.status, 'unavailable');
    assert.equal(result.data, null);
    assert.equal(result.refreshedAt, null);
  }
  const cache = createProviderUsageCache(async () => {
    throw new Error('PRIVATE_SECRET');
  });
  const result = await cache.read('codex');
  assert.equal(result.status, 'error');
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_SECRET/);
});

test('account API enforces loopback/same-origin and rejects project/source/prompt inputs before probing', async () => {
  const headers = { host: 'localhost:3000' };
  for (const request of [
    new Request('http://localhost/api/settings/providers/usage?provider=codex', {
      headers: { host: 'evil.example' },
    }),
    new Request('http://localhost/api/settings/providers/usage?provider=codex', {
      headers: { ...headers, origin: 'https://evil.example' },
    }),
    new Request('http://localhost/api/settings/providers/usage?provider=codex', {
      headers: { ...headers, 'sec-fetch-site': 'cross-site' },
    }),
  ])
    assert.equal((await GET(request)).status, 403);
  for (const query of [
    'provider=other',
    'provider=codex&projectId=test',
    'provider=codex&prompt=test',
    'provider=codex&refresh=1',
    'provider=codex&provider=claude',
  ]) {
    assert.equal(
      (
        await GET(
          new Request(`http://localhost/api/settings/providers/usage?${query}`, { headers }),
        )
      ).status,
      400,
    );
  }
});

test('valid API is application-scoped, no database or source consent required and HTTP caching is disabled', async () => {
  const original = providerUsageCache.read;
  const calls: unknown[] = [];
  providerUsageCache.read = async (...args) => {
    calls.push(args);
    return { provider: 'codex', status: 'available', data, refreshedAt: 12, error: null };
  };
  try {
    const response = await GET(
      new Request('http://localhost/api/settings/providers/usage?provider=codex&refresh=true', {
        headers: { host: 'localhost' },
      }),
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(calls, [['codex', true]]);
    assert.equal((await response.json()).data.windows[0].usedPercent, 25);
  } finally {
    providerUsageCache.read = original;
  }
});

test('UI distinguishes used percentage, unknown credits, stale status and missing reset values', () => {
  const view: ProviderUsageView = {
    provider: 'codex',
    status: 'stale',
    data: { ...data, windows: [{ ...data.windows[0]!, resetsAt: null }] },
    refreshedAt: 100,
    error: 'timeout',
  };
  const html = renderToStaticMarkup(createElement(ProviderUsageDetails, { view }));
  assert.match(html, /25% used/);
  assert.match(html, /Reset: Unknown/);
  assert.match(html, /Stale/);
  assert.match(html, /Credits available: Unknown/);
  assert.doesNotMatch(html, /75%|0%|balance: 0/);
  const missing = renderToStaticMarkup(
    createElement(ProviderUsageDetails, {
      view: { ...view, provider: 'claude', data: null, refreshedAt: null, status: 'unavailable' },
    }),
  );
  assert.match(missing, /Usage: Unavailable/);
  assert.doesNotMatch(missing, /\d+%/);
});

test('conversation diagnostics is one collapsed control with unavailable occupancy, preserving per-turn component', () => {
  const html = renderToStaticMarkup(createElement(ConversationDiagnostics, { turns: [] }));
  assert.match(html, /Conversation diagnostics/);
  assert.match(html, /Conversation context occupancy: Unavailable/);
  assert.doesNotMatch(html, /\d+%| open=/);
});
