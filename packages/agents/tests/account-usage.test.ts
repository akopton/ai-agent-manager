import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountUsageError, readProviderAccountUsage } from '../src/account-usage.js';
import { parseClaudeAccountUsage, parseCodexAccountUsage } from '../src/account-usage-parsing.js';

// Sanitized schema-derived examples; no authenticated capture was supplied with the C5.2b audit.
const codex = {
  rateLimits: {
    limitId: 'codex',
    primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1795600000 },
    secondary: null,
    credits: { hasCredits: true, unlimited: false, balance: '12.50' },
  },
  email: 'PRIVATE_IDENTITY',
  accessToken: 'PRIVATE_SECRET',
};
const claude = {
  session: { total_cost_usd: 999, model_usage: { secret: 123 } },
  rate_limits: {
    limits: [
      { kind: 'session', group: 'session', percent: 37, resets_at: '2026-11-25T12:00:00Z' },
      { kind: 'weekly_all', group: 'weekly', percent: 8, resets_at: null },
    ],
    extra_usage: { is_enabled: true, monthly_limit: 1000, used_credits: null, utilization: null },
  },
};

test('Codex preserves used percentage, seconds-to-milliseconds reset, optional credits and unknowns', () => {
  const parsed = parseCodexAccountUsage(codex);
  assert.equal(parsed.windows[0]?.usedPercent, 25);
  assert.equal(parsed.windows[0]?.resetsAt, 1795600000000);
  assert.equal(parsed.windows[1]?.usedPercent, null);
  assert.equal(parsed.credits?.balance, '12.50');
  assert.doesNotMatch(JSON.stringify(parsed), /PRIVATE/);
  assert.equal(parseCodexAccountUsage({ rateLimits: { primary: {} } }).credits, null);
  assert.throws(() => parseCodexAccountUsage({}));
  assert.equal(
    parseCodexAccountUsage({ rateLimits: { primary: { usedPercent: -1, resetsAt: 'invalid' } } })
      .windows[0]?.usedPercent,
    null,
  );
});

test('Codex multi-bucket limits are not summed or duplicated', () => {
  const parsed = parseCodexAccountUsage({
    ...codex,
    rateLimitsByLimitId: {
      codex: codex.rateLimits,
      other: { limitName: 'Other', primary: { usedPercent: 0 }, secondary: { usedPercent: 120 } },
    },
  });
  assert.equal(parsed.windows.length, 4);
  assert.equal(parsed.windows[2]?.usedPercent, 0);
  assert.equal(parsed.windows[3]?.usedPercent, 120);
});

test('Claude report percentages are already percent; disposable session totals are excluded', () => {
  const parsed = parseClaudeAccountUsage(claude);
  assert.equal(parsed.windows[0]?.usedPercent, 37);
  assert.equal(parsed.windows[0]?.resetsAt, Date.parse('2026-11-25T12:00:00Z'));
  assert.equal(parsed.windows[1]?.name, 'weekly_all');
  assert.equal(parsed.windows[1]?.resetsAt, null);
  assert.equal(parsed.extraUsage?.usedMinorUnits, null);
  assert.equal(parsed.extraUsage?.limitMinorUnits, 1000);
  assert.doesNotMatch(JSON.stringify(parsed), /999|model_usage|secret/);
  assert.throws(() => parseClaudeAccountUsage({ rate_limits: null }));
  assert.equal(parseClaudeAccountUsage({ rate_limits: { limits: null } }).windows.length, 0);
});

const fakeCli = async (body: string, run: (executable: string) => Promise<void>): Promise<void> => {
  const directory = await mkdtemp(join(tmpdir(), 'account-test-'));
  const executable = join(directory, 'fake-cli');
  await writeFile(
    executable,
    `#!${process.execPath}\nif (process.argv.includes('--version')) { console.log('2.1.317 (Claude Code)'); process.exit(0); }\n${body}`,
    { mode: 0o755 },
  );
  try {
    await run(executable);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

const expectFailure =
  (code: string) =>
  (error: unknown): boolean => {
    assert.ok(error instanceof AccountUsageError);
    assert.equal(error.code, code);
    assert.doesNotMatch(error.message, /PRIVATE|credential|email/);
    return true;
  };

test('Codex sends only initialize, initialized and quota read; scratch is outside repositories and secrets are omitted', async () => {
  await fakeCli(
    `
    const fs = require('node:fs');
    const readline = require('node:readline');
    if (fs.existsSync('.git') || fs.readdirSync('.').length || process.env.OPENAI_API_KEY || process.env.SSH_AUTH_SOCK) process.exit(9);
    const methods = [];
    readline.createInterface({ input: process.stdin }).on('line', (line) => {
      const message = JSON.parse(line); methods.push(message.method);
      if (message.method === 'initialize') console.log(JSON.stringify({id:1,result:{}}));
      else if (message.method === 'account/rateLimits/read') {
        if (methods.join(',') !== 'initialize,initialized,account/rateLimits/read') process.exit(8);
        console.log(JSON.stringify({id:2,result:${JSON.stringify(codex)}}));
      } else if (message.method !== 'initialized') process.exit(7);
    });
  `,
    async (executable) => {
      const parsed = await readProviderAccountUsage('codex', {
        executable,
        sourceEnvironment: {
          ...process.env,
          OPENAI_API_KEY: 'PRIVATE_SECRET',
          SSH_AUTH_SOCK: 'PRIVATE_SECRET',
        },
      });
      assert.equal(parsed.windows[0]?.usedPercent, 25);
    },
  );
});

test('Claude uses restricted tools-disabled launch and exactly the built-in /usage command', async () => {
  await fakeCli(
    `
    const args = process.argv.slice(2);
    if(args.includes('--disable-slash-commands')) process.exit(7);
    if (!['--restricted','--safe-mode','--strict-mcp-config','--no-session-persistence'].every(x => args.includes(x)) || args[args.indexOf('--tools')+1] !== '') process.exit(9);
    let input = ''; process.stdin.on('data', x => input += x); process.stdin.on('end', () => {
      if (input !== '/usage\\n') process.exit(8);
      console.log(JSON.stringify({type:'assistant',usage_report:${JSON.stringify(claude)}}));
      setInterval(() => {}, 1000);
    });
  `,
    async (executable) => {
      assert.equal(
        (await readProviderAccountUsage('claude', { executable })).windows[0]?.usedPercent,
        37,
      );
    },
  );
});

test('missing executable, authentication, unsupported and malformed responses expose only classified errors', async () => {
  await assert.rejects(
    readProviderAccountUsage('codex', { executable: '/nonexistent/cli' }),
    expectFailure('not_installed'),
  );
  for (const [body, code] of [
    [
      `console.log(JSON.stringify({id:1,error:{message:'401 PRIVATE_SECRET'}}))`,
      'authentication_required',
    ],
    [`console.log('invalid PRIVATE_SECRET')`, 'malformed_response'],
    [
      `console.log(JSON.stringify({id:1,result:{}})); setTimeout(() => console.log(JSON.stringify({id:2,result:{}})), 20)`,
      'unsupported',
    ],
    [
      `console.log(JSON.stringify({id:90,method:'account/chatgptAuthTokens/refresh'}))`,
      'unsupported',
    ],
  ]) {
    await fakeCli(body ?? '', async (executable) => {
      await assert.rejects(
        readProviderAccountUsage('codex', { executable }),
        expectFailure(code ?? ''),
      );
    });
  }
});

test('timeout and combined stdout/stderr output limits terminate the process', async () => {
  await fakeCli('setInterval(() => {}, 1000)', async (executable) => {
    await assert.rejects(
      readProviderAccountUsage('claude', { executable, timeoutMs: 80 }),
      expectFailure('timeout'),
    );
  });
  for (const stream of ['stdout', 'stderr']) {
    await fakeCli(
      `process.${stream}.write('x'.repeat(4096)); setInterval(() => {}, 1000)`,
      async (executable) => {
        await assert.rejects(
          readProviderAccountUsage('claude', { executable, maxOutputBytes: 1024 }),
          expectFailure('output_limit'),
        );
      },
    );
  }
});

test('sanitized authenticated native fixtures replay through the production parsers', async () => {
  const codexFixture: unknown = JSON.parse(
    await readFile(new URL('./fixtures/account-usage/codex-0.166.0.json', import.meta.url), 'utf8'),
  );
  const claudeFixture: unknown = JSON.parse(
    await readFile(
      new URL('./fixtures/account-usage/claude-2.1.317.json', import.meta.url),
      'utf8',
    ),
  );
  const codexUsage = parseCodexAccountUsage(codexFixture);
  const claudeUsage = parseClaudeAccountUsage(claudeFixture);
  assert.equal(codexUsage.windows[0]?.usedPercent, 15);
  assert.equal(codexUsage.windows[1]?.durationMinutes, 10080);
  assert.equal(codexUsage.credits?.hasCredits, false);
  assert.equal(codexUsage.credits?.balance, null);
  assert.equal(claudeUsage.windows[0]?.usedPercent, 0);
  assert.equal(claudeUsage.windows[0]?.resetsAt, null);
  assert.equal(claudeUsage.windows[1]?.name, 'weekly_all');
  assert.equal(claudeUsage.extraUsage?.enabled, false);
});

test('an unaudited Claude version refuses /usage before any diagnostic session', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'usage-version-'));
  const executable = join(directory, 'fake-cli');
  await writeFile(
    executable,
    `#!${process.execPath}\nif (process.argv.includes('--version')) { console.log('2.1.1'); process.exit(0); } process.exit(99);`,
    { mode: 0o755 },
  );
  try {
    await assert.rejects(
      readProviderAccountUsage('claude', { executable }),
      expectFailure('unsupported'),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('Claude local authentication failures are classified without returning assistant text', async () => {
  await fakeCli(
    `console.log(JSON.stringify({type:'assistant',message:{content:[{type:'text',text:'Not logged in: PRIVATE_SECRET'}]}})); setInterval(() => {}, 1000)`,
    async (executable) => {
      await assert.rejects(
        readProviderAccountUsage('claude', { executable }),
        expectFailure('authentication_required'),
      );
    },
  );
});
