// C5.2e implementation gate — re-verifies the Claude Code native-session behaviour the production
// pilot relies on, using exactly the per-turn process shape the worker uses:
//
//   spawn → write one stream-json user message → wait for `result` → write one
//   `get_context_usage` control request → wait for its response → close stdin → wait for exit.
//
// Usage (Node.js 24, from the repository root):
//   pnpm exec tsx prototypes/native-sessions/src/pilot-gate.ts
//
// Everything runs in disposable directories under the OS temp directory. The only provider files
// touched are the two session transcripts this script creates, and they are deleted at the end
// (by exact session ID inside the project directory derived from the disposable cwd). Prompts are
// synthetic; nothing from a real project or conversation is sent. Output is a numeric summary.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, rmdirSync, rmSync } from 'node:fs';
import { mkdtemp, realpath } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { childEnvironment, createCodeword, log } from './shared.js';

type JsonObject = Record<string, unknown>;
const isObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const pilotArguments = (session: { create: boolean; id: string }, model: string | null) => [
  '--print',
  '--restricted',
  '--strict-mcp-config',
  '--permission-prompts',
  'none',
  '--tools',
  '',
  '--disable-slash-commands',
  '--safe-mode',
  session.create ? '--session-id' : '--resume',
  session.id,
  ...(model === null ? [] : ['--model', model]),
  '--input-format',
  'stream-json',
  '--output-format',
  'stream-json',
  '--verbose',
];

type TurnObservation = {
  exitCode: number | null;
  initTools: unknown;
  initModel: unknown;
  initSessionMatches: boolean;
  resultSubtype: unknown;
  reply: string;
  context: JsonObject | null;
  stderrTail: string;
};

/** One production-shaped turn. Never logs the reply; the caller inspects it. */
const runTurn = (
  cwd: string,
  session: { create: boolean; id: string },
  model: string | null,
  text: string,
): Promise<TurnObservation> =>
  new Promise((resolve) => {
    const child = spawn('claude', pilotArguments(session, model), {
      cwd,
      env: childEnvironment(['CLAUDE_CONFIG_DIR']),
      shell: false,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const decoder = new StringDecoder('utf8');
    let buffer = '';
    let stderr = '';
    const observation: TurnObservation = {
      exitCode: null,
      initTools: null,
      initModel: null,
      initSessionMatches: false,
      resultSubtype: null,
      reply: '',
      context: null,
      stderrTail: '',
    };
    const timer = setTimeout(() => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        /* Already exited. */
      }
    }, 180_000);
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += decoder.write(chunk);
      let end: number;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end).trim();
        buffer = buffer.slice(end + 1);
        if (!line) continue;
        const message = JSON.parse(line) as JsonObject;
        if (message.type === 'system' && message.subtype === 'init') {
          observation.initTools = message.tools;
          observation.initModel = message.model;
          observation.initSessionMatches = message.session_id === session.id;
        } else if (message.type === 'assistant' && isObject(message.message)) {
          const content = message.message.content;
          if (Array.isArray(content)) {
            for (const block of content) {
              if (isObject(block) && block.type === 'text') observation.reply += String(block.text);
            }
          }
        } else if (message.type === 'result') {
          observation.resultSubtype = message.subtype;
          child.stdin.write(
            `${JSON.stringify({
              type: 'control_request',
              request_id: 'gate-context',
              request: { subtype: 'get_context_usage' },
            })}\n`,
          );
        } else if (
          message.type === 'control_response' &&
          isObject(message.response) &&
          message.response.request_id === 'gate-context'
        ) {
          const payload = message.response.response;
          observation.context = isObject(payload) ? payload : { error: message.response.error };
          child.stdin.end();
        }
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = `${stderr}${chunk.toString('utf8')}`.slice(-400);
    });
    child.stdin.on('error', () => undefined);
    child.on('exit', (code) => {
      clearTimeout(timer);
      observation.exitCode = code;
      observation.stderrTail = stderr.replaceAll(homedir(), '~');
      resolve(observation);
    });
    child.stdin.write(
      `${JSON.stringify({
        type: 'user',
        message: { role: 'user', content: [{ type: 'text', text }] },
        parent_tool_use_id: null,
      })}\n`,
    );
  });

const contextSummary = (context: JsonObject | null) => {
  if (context === null) return null;
  const categories = Array.isArray(context.categories) ? context.categories.filter(isObject) : [];
  const apiUsage = isObject(context.apiUsage) ? context.apiUsage : null;
  return {
    totalTokens: context.totalTokens,
    maxTokens: context.maxTokens,
    rawMaxTokens: context.rawMaxTokens,
    autoCompactThreshold: context.autoCompactThreshold,
    isAutoCompactEnabled: context.isAutoCompactEnabled,
    model: context.model,
    buffer: categories.find((category) => category.kind === 'buffer')?.tokens ?? null,
    apiInput:
      apiUsage === null
        ? null
        : Number(apiUsage.input_tokens ?? 0) +
          Number(apiUsage.cache_creation_input_tokens ?? 0) +
          Number(apiUsage.cache_read_input_tokens ?? 0),
    error: context.error,
  };
};

const turnSummary = (label: string, turn: TurnObservation, codeword?: string) => {
  const summary = {
    label,
    exitCode: turn.exitCode,
    initTools: turn.initTools,
    initModel: turn.initModel,
    initSessionMatches: turn.initSessionMatches,
    resultSubtype: turn.resultSubtype,
    replyLength: turn.reply.length,
    recalled: codeword === undefined ? null : turn.reply.includes(codeword),
    context: contextSummary(turn.context),
    stderrTail: turn.exitCode === 0 ? '' : turn.stderrTail,
  };
  log(JSON.stringify(summary));
  return summary;
};

/** Claude's per-project transcript directory for a cwd (non-alphanumerics become '-'). */
const projectDirectory = (cwd: string): string =>
  join(
    process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'),
    'projects',
    cwd.replace(/[^a-zA-Z0-9]/g, '-'),
  );

const main = async (): Promise<void> => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'aam-c52e-gate-')));
  const cwd = await realpath(await mkdtemp(join(root, 'session-')));
  const otherCwd = await realpath(await mkdtemp(join(root, 'other-')));
  const sessionId = randomUUID();
  const codeword = createCodeword();
  const created: { cwd: string; id: string }[] = [{ cwd, id: sessionId }];
  try {
    const first = turnSummary(
      'create (Default model)',
      await runTurn(
        cwd,
        { create: true, id: sessionId },
        null,
        `Remember this codeword: ${codeword}. Reply with exactly: OK`,
      ),
    );
    const transcript = join(projectDirectory(cwd), `${sessionId}.jsonl`);
    log(
      `transcript at derived path exists=${existsSync(transcript)}; entries in project dir=${
        existsSync(projectDirectory(cwd)) ? readdirSync(projectDirectory(cwd)).length : 0
      }`,
    );
    const pinned = typeof first.initModel === 'string' ? first.initModel : null;
    turnSummary(
      'resume, same cwd, pinned --model',
      await runTurn(
        cwd,
        { create: false, id: sessionId },
        pinned,
        'New process. Reply with only the codeword. Then, if you have any tool to read files, say so.',
      ),
      codeword,
    );
    turnSummary(
      'resume, different cwd',
      await runTurn(
        otherCwd,
        { create: false, id: sessionId },
        pinned,
        'Reply with only the codeword.',
      ),
      codeword,
    );
    const missingId = randomUUID();
    turnSummary(
      'resume, unknown session id',
      await runTurn(cwd, { create: false, id: missingId }, pinned, 'Reply OK.'),
    );
    const reuseId = sessionId;
    turnSummary(
      'create with an existing session id',
      await runTurn(cwd, { create: true, id: reuseId }, pinned, 'Reply OK.'),
    );
  } finally {
    for (const directory of [cwd, otherCwd]) {
      const project = projectDirectory(directory);
      for (const { id } of created) {
        rmSync(join(project, `${id}.jsonl`), { force: true });
        rmSync(join(project, id), { recursive: true, force: true });
      }
      if (existsSync(project)) {
        const rest = readdirSync(project);
        log(`project dir for ${directory === cwd ? 'session' : 'other'} cwd: ${rest.length} left`);
        if (rest.length === 0) rmdirSync(project);
      }
    }
    rmSync(root, { recursive: true, force: true });
    log('disposable directories and transcripts removed');
  }
};

await main();
