import { execFile, spawn } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { z } from 'zod';
import { StringDecoder } from 'node:string_decoder';
import type { ProviderAccountUsage, UsageFailure, UsageProvider } from '@ai-agent-manager/core';
import { getAgentAdapter } from './registry.js';
import { getConversationSecurityProfile } from './conversation-profiles.js';
import { parseClaudeAccountUsage, parseCodexAccountUsage } from './account-usage-parsing.js';

export class AccountUsageError extends Error {
  constructor(readonly code: UsageFailure) {
    super(code);
  }
}
const execFileAsync = promisify(execFile);
const envelopeSchema = z.object({
  id: z.union([z.number(), z.string()]).optional(),
  type: z.string().optional(),
  result: z.unknown().optional(),
  error: z.unknown().optional(),
  usage_report: z.unknown().optional(),
  is_error: z.boolean().optional(),
});
const authenticationError = (value: unknown): boolean =>
  /unauthenticated|not (?:logged|signed) in|unauthorized|authentication|login required|401/i.test(
    JSON.stringify(value),
  );

/** Fixed account-only commands, no caller-supplied prompt, repository path or RPC method. */
export const readProviderAccountUsage = async (
  provider: UsageProvider,
  options: {
    executable?: string;
    sourceEnvironment?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    maxOutputBytes?: number;
  } = {},
): Promise<ProviderAccountUsage> => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'aam-account-usage-')));
  try {
    if (provider === 'claude') {
      // Fail closed: an unknown CLI must never interpret /usage as a model prompt.
      // Expand this compatibility list only after validating the local command on that version.
      try {
        const { stdout } = await execFileAsync(options.executable ?? 'claude', ['--version'], {
          cwd: scratch,
          env: getAgentAdapter('claude').buildEnvironment(options.sourceEnvironment ?? process.env),
          shell: false,
          timeout: 5_000,
          maxBuffer: 4096,
          killSignal: 'SIGKILL',
        });
        if (!/^2\.1\.317(?:\s|$)/.test(stdout.trim())) throw new AccountUsageError('unsupported');
      } catch (error) {
        if (error instanceof AccountUsageError) throw error;
        const code = z
          .object({ code: z.string().optional(), killed: z.boolean().optional() })
          .safeParse(error);
        throw new AccountUsageError(
          code.success && code.data.code === 'ENOENT'
            ? 'not_installed'
            : code.success && code.data.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
              ? 'output_limit'
              : code.success && code.data.killed
                ? 'timeout'
                : 'provider_error',
        );
      }
    }
    return await new Promise<ProviderAccountUsage>((resolve, reject) => {
      const args =
        provider === 'codex'
          ? ['app-server', '--stdio']
          : [
              // /usage is a built-in local command; disabling slash commands blocks it too.
              ...getConversationSecurityProfile('claude').launchArguments.filter(
                (argument) => argument !== '--disable-slash-commands',
              ),
              '--output-format',
              'stream-json',
              '--verbose',
            ];
      const child = spawn(options.executable ?? provider, args, {
        cwd: scratch,
        env: getAgentAdapter(provider).buildEnvironment(options.sourceEnvironment ?? process.env),
        shell: false,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      const decoder = new StringDecoder('utf8');
      let bytes = 0;
      let buffer = '';
      let data: ProviderAccountUsage | undefined;
      let failure: UsageFailure | undefined;
      let settled = false;
      let initialized = false;
      const kill = (): void => {
        try {
          if (child.pid && process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
          else child.kill('SIGKILL');
        } catch {
          /* The child may have already exited. */
        }
      };
      let drainTimer: ReturnType<typeof setTimeout> | undefined;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(drainTimer);
        kill();
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
        if (failure) reject(new AccountUsageError(failure));
        else if (data) resolve(data);
        else reject(new AccountUsageError(buffer.trim() ? 'malformed_response' : 'unsupported'));
      };
      const stop = (): void => {
        kill();
        // Escaped descendants are not contained; their inherited pipes cannot block the API.
        drainTimer ??= setTimeout(finish, 250);
      };
      const fail = (code: UsageFailure): void => {
        failure ??= code;
        stop();
      };
      const timer = setTimeout(
        () => fail('timeout'),
        Math.min(options.timeoutMs ?? 30_000, 30_000),
      );
      const send = (value: unknown): void => {
        child.stdin.write(`${JSON.stringify(value)}\n`);
      };
      child.stdin.on('error', () => {
        /* Exit handling returns a sanitized failure. */
      });
      child.on('error', (error: NodeJS.ErrnoException) => {
        failure = error.code === 'ENOENT' ? 'not_installed' : 'provider_error';
      });
      const consume = (chunk: Buffer, stdout: boolean): void => {
        if (settled) return;
        bytes += chunk.length;
        if (bytes > Math.min(options.maxOutputBytes ?? 512_000, 512_000)) {
          fail('output_limit');
          return;
        }
        if (!stdout) {
          if (authenticationError(chunk.toString('utf8'))) failure ??= 'authentication_required';
          return;
        }
        buffer += decoder.write(chunk);
        let end: number;
        while ((end = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 1);
          if (!line.trim()) continue;
          try {
            const message = envelopeSchema.parse(JSON.parse(line));
            if (
              message.error ||
              message.is_error ||
              ((message.type === 'assistant' || message.type === 'result') &&
                !message.usage_report &&
                authenticationError(line))
            ) {
              fail(
                authenticationError(message.error ?? line)
                  ? 'authentication_required'
                  : 'provider_error',
              );
              return;
            }
            if (provider === 'codex') {
              if (message.id === 1 && !initialized) {
                initialized = true;
                send({ method: 'initialized', params: {} });
                send({ id: 2, method: 'account/rateLimits/read', params: {} });
              } else if (message.id === 2) {
                data = parseCodexAccountUsage(message.result);
                stop();
              } else if (message.id !== undefined) {
                // Never satisfy server credential-refresh or tool requests.
                fail('unsupported');
              }
            } else if (message.type === 'assistant' && message.usage_report !== undefined) {
              data = parseClaudeAccountUsage(message.usage_report);
              stop();
            }
          } catch (error) {
            fail(
              error instanceof Error && error.message === 'unsupported'
                ? 'unsupported'
                : 'malformed_response',
            );
            return;
          }
        }
      };
      child.stdout.on('data', (chunk: Buffer) => consume(chunk, true));
      child.stderr.on('data', (chunk: Buffer) => consume(chunk, false));
      child.on('close', finish);
      if (provider === 'codex') {
        send({
          id: 1,
          method: 'initialize',
          params: {
            clientInfo: { name: 'ai-agent-manager-usage', version: '1.0.0' },
          },
        });
      } else child.stdin.end('/usage\n');
    });
  } finally {
    // Only this adapter's newly created empty diagnostic directory is removed.
    await rm(scratch, { recursive: true, force: true });
  }
};
