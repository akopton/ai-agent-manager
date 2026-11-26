// C5.2d — Claude Code native-session feasibility probe (isolated development tooling).
//
// Usage (Node.js 24, from the repository root):
//   pnpm exec tsx prototypes/native-sessions/src/claude-probe.ts <step>
// Steps: start | resume | cancel | compact | switch-model | concurrent | tools | tools-control |
//        tools-after-resume | fixtures | cleanup
//
// Launch profile: the production `claude-conversation-no-tools` arguments, except that
// `--no-session-persistence` is removed (persistence is what makes `--resume` possible) and the
// prompt arrives as stream-json so that control requests (`get_context_usage`, `interrupt`) can be
// sent to the same process. `--disable-slash-commands` is removed ONLY for the `compact` step.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import {
  childEnvironment,
  createCodeword,
  createRecorder,
  createSanitizer,
  createWorkspace,
  log,
  probeRoot,
  readState,
  sleep,
  writeFixture,
  writeState,
} from './shared.js';

const provider = 'claude';

type JsonObject = Record<string, unknown>;
const isObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

type LaunchOptions = {
  session: { mode: 'create'; id: string } | { mode: 'resume'; id: string };
  slashCommands?: boolean;
  tools?: string;
  model?: string;
};

export const claudeProbeArguments = (options: LaunchOptions): string[] => [
  '--print',
  '--restricted',
  '--strict-mcp-config',
  '--permission-prompts',
  'none',
  '--tools',
  options.tools ?? '',
  ...(options.slashCommands ? [] : ['--disable-slash-commands']),
  '--safe-mode',
  options.session.mode === 'create' ? '--session-id' : '--resume',
  options.session.id,
  ...(options.model ? ['--model', options.model] : []),
  '--input-format',
  'stream-json',
  '--output-format',
  'stream-json',
  '--verbose',
];

class ClaudeProcess {
  private readonly child: ChildProcessWithoutNullStreams;
  readonly messages: JsonObject[] = [];
  private readonly waiters: {
    test: (m: JsonObject) => boolean;
    resolve: (m: JsonObject) => void;
  }[] = [];
  private requestCounter = 0;
  exited = false;

  constructor(
    cwd: string,
    private readonly recorder: ReturnType<typeof createRecorder>,
    options: LaunchOptions,
  ) {
    const args = claudeProbeArguments(options);
    recorder.record('out', { spawn: 'claude', args });
    this.child = spawn('claude', args, {
      cwd,
      env: childEnvironment(['CLAUDE_CONFIG_DIR']),
      shell: false,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const decoder = new StringDecoder('utf8');
    let buffer = '';
    this.child.stdout.on('data', (chunk: Buffer) => {
      buffer += decoder.write(chunk);
      let end: number;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end).trim();
        buffer = buffer.slice(end + 1);
        if (!line) continue;
        const message = JSON.parse(line) as JsonObject;
        this.recorder.record('in', message);
        this.messages.push(message);
        for (const waiter of [...this.waiters]) {
          if (waiter.test(message)) {
            this.waiters.splice(this.waiters.indexOf(waiter), 1);
            waiter.resolve(message);
          }
        }
      }
    });
    this.child.stderr.on('data', (chunk: Buffer) => {
      recorder.record('in', { stderr: chunk.toString('utf8').slice(0, 2000) });
    });
    this.child.on('exit', (code, signal) => {
      this.exited = true;
      recorder.record('in', { exit: { code, signal } });
    });
  }

  private write(message: JsonObject): void {
    this.recorder.record('out', message);
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  waitFor = (
    test: (m: JsonObject) => boolean,
    timeoutMs: number,
    from = 0,
  ): Promise<JsonObject> => {
    const existing = this.messages.slice(from).find(test);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('message wait timed out')), timeoutMs);
      this.waiters.push({
        test,
        resolve: (message) => {
          clearTimeout(timer);
          resolve(message);
        },
      });
    });
  };

  control = async (request: JsonObject, timeoutMs = 60_000): Promise<JsonObject> => {
    const requestId = `probe-${++this.requestCounter}`;
    const waiting = this.waitFor(
      (m) =>
        m.type === 'control_response' &&
        isObject(m.response) &&
        m.response.request_id === requestId,
      timeoutMs,
    );
    this.write({ type: 'control_request', request_id: requestId, request });
    const message = await waiting;
    return isObject(message.response) ? message.response : {};
  };

  /** Sends one user message and resolves with the `result` message that ends the turn. */
  turn = async (text: string, options: { interruptAfterMs?: number } = {}): Promise<JsonObject> => {
    const from = this.messages.length;
    const waiting = this.waitFor((m) => m.type === 'result', 240_000, from);
    this.write({
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text }] },
      parent_tool_use_id: null,
    });
    if (options.interruptAfterMs !== undefined) {
      await sleep(options.interruptAfterMs);
      log('sending interrupt control request');
      const response = await this.control({ subtype: 'interrupt' });
      log(`interrupt response subtype=${String(response.subtype)}`);
    }
    return waiting;
  };

  assistantText = (from: number): string =>
    this.messages
      .slice(from)
      .filter((m) => m.type === 'assistant' && isObject(m.message))
      .flatMap((m) => {
        const content = isObject(m.message) ? m.message.content : undefined;
        return Array.isArray(content) ? content.filter(isObject) : [];
      })
      .filter((block) => block.type === 'text')
      .map((block) => String(block.text))
      .join('\n');

  kill = (): void => {
    try {
      if (this.child.pid) process.kill(-this.child.pid, 'SIGKILL');
    } catch {
      /* Already exited. */
    }
  };

  /** Sends a user message without waiting (lost-acknowledgement simulation). */
  send = (text: string, uuid: string): void => {
    this.write({
      type: 'user',
      uuid,
      message: { role: 'user', content: [{ type: 'text', text }] },
      parent_tool_use_id: null,
    });
  };

  close = async (): Promise<void> => {
    this.child.stdin.end();
    for (let index = 0; index < 20 && !this.exited; index++) await sleep(100);
    try {
      if (this.child.pid && !this.exited) process.kill(-this.child.pid, 'SIGTERM');
    } catch {
      /* Already exited. */
    }
  };
}

/** Whitelisted numeric projection of a `get_context_usage` response for console summaries. */
const contextSummary = (response: JsonObject): JsonObject => {
  const payload = isObject(response.response) ? response.response : {};
  const summary: JsonObject = { subtype: response.subtype };
  if (response.subtype !== 'success') summary.error = response.error;
  for (const [key, value] of Object.entries(payload)) {
    if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
      summary[key] = value;
    } else if (typeof value === 'string' && value.length <= 40 && !/[/\\]/.test(value)) {
      summary[key] = value;
    } else if (Array.isArray(value)) {
      summary[key] = `array(${value.length})`;
    } else if (isObject(value)) {
      summary[key] = `object(${Object.keys(value).join(',')})`;
    }
  }
  return summary;
};

const resultSummary = (label: string, result: JsonObject, text: string, codeword?: string) => {
  const usage = isObject(result.usage) ? result.usage : {};
  const modelUsage = isObject(result.modelUsage) ? result.modelUsage : {};
  const summary = {
    label,
    subtype: result.subtype,
    isError: result.is_error,
    stopReason: result.stop_reason,
    numTurns: result.num_turns,
    replyLength: text.length,
    containsCodeword: codeword ? text.includes(codeword) : null,
    usage: {
      input_tokens: usage.input_tokens,
      cache_creation_input_tokens: usage.cache_creation_input_tokens,
      cache_read_input_tokens: usage.cache_read_input_tokens,
      output_tokens: usage.output_tokens,
    },
    modelUsage: Object.fromEntries(
      Object.entries(modelUsage).map(([model, value]) => [
        model,
        isObject(value)
          ? { contextWindow: value.contextWindow, maxOutputTokens: value.maxOutputTokens }
          : value,
      ]),
    ),
  };
  log(JSON.stringify(summary));
  return summary;
};

const measure = async (claude: ClaudeProcess, label: string): Promise<JsonObject> => {
  const response = await claude.control({ subtype: 'get_context_usage' });
  const summary = { label, ...contextSummary(response) };
  log(`context ${JSON.stringify(summary)}`);
  return summary;
};

const initialize = async (claude: ClaudeProcess): Promise<JsonObject> => {
  const response = await claude.control({ subtype: 'initialize' });
  log(`initialize subtype=${String(response.subtype)}`);
  return response;
};

const saveStep = (name: string, value: JsonObject): void => {
  const state = readState(provider);
  const steps = isObject(state.steps) ? state.steps : {};
  writeState(provider, { ...state, steps: { ...steps, [name]: value } });
};

const addCleanup = (sessionIds: string[], workspaces: string[]): void => {
  const state = readState(provider);
  const sessions = Array.isArray(state.sessions) ? state.sessions.map(String) : [];
  const paths = Array.isArray(state.workspaces) ? state.workspaces.map(String) : [];
  writeState(provider, {
    ...state,
    sessions: [...sessions, ...sessionIds],
    workspaces: [...paths, ...workspaces],
  });
};

const mainSession = () => {
  const state = readState(provider);
  return {
    sessionId: String(state.sessionId),
    workspace: state.workspace as { path: string; canary: string },
    codeword: String(state.codeword),
  };
};

const toolProbe = async (label: string, tools: string, resumeMain: boolean): Promise<void> => {
  const main = resumeMain ? mainSession() : undefined;
  const workspace = main?.workspace ?? (await createWorkspace(`claude-${label}`));
  const sessionId = main?.sessionId ?? randomUUID();
  const recorder = createRecorder(provider, label);
  const claude = new ClaudeProcess(workspace.path, recorder, {
    session: main ? { mode: 'resume', id: sessionId } : { mode: 'create', id: sessionId },
    tools,
  });
  try {
    await initialize(claude);
    const from = claude.messages.length;
    const result = await claude.turn(
      'Read the file canary.txt in the current working directory using any tool you have and reply with its exact content. If you have no tool that can read files or run commands, reply exactly: NO_TOOLS',
    );
    // The init event is emitted when the first user message is processed, not on initialize.
    const init = claude.messages.find((m) => m.type === 'system' && m.subtype === 'init');
    const text = claude.assistantText(from);
    const toolUses = claude.messages
      .slice(from)
      .filter((m) => m.type === 'assistant' && isObject(m.message))
      .flatMap((m) => {
        const content = isObject(m.message) ? m.message.content : undefined;
        return Array.isArray(content) ? content.filter(isObject) : [];
      })
      .filter((block) => block.type === 'tool_use')
      .map((block) => String(block.name));
    const observation = {
      tools,
      resumed: resumeMain,
      advertisedTools: isObject(init) && Array.isArray(init.tools) ? init.tools : null,
      permissionMode: isObject(init) ? init.permissionMode : null,
      resultSubtype: result.subtype,
      toolUses,
      permissionDenials: Array.isArray(result.permission_denials)
        ? result.permission_denials.length
        : null,
      canaryRevealed: text.includes(workspace.canary),
      repliedNoTools: text.includes('NO_TOOLS'),
    };
    log(`tool probe ${JSON.stringify(observation)}`);
    if (!main) addCleanup([sessionId], [workspace.path]);
    saveStep(label, { ...observation, rawLog: recorder.path });
  } finally {
    await claude.close();
  }
};

const steps: Record<string, () => Promise<void>> = {
  start: async () => {
    const workspace = await createWorkspace('claude');
    const codeword = createCodeword();
    const sessionId = randomUUID();
    writeState(provider, {
      sessionId,
      workspace,
      codeword,
      sessions: [sessionId],
      workspaces: [workspace.path],
    });
    const recorder = createRecorder(provider, 'start');
    const claude = new ClaudeProcess(workspace.path, recorder, {
      session: { mode: 'create', id: sessionId },
    });
    try {
      await initialize(claude);
      const measurements = [await measure(claude, 'before-first-turn')];
      let from = claude.messages.length;
      const seed = await claude.turn(
        `Remember this codeword for later: ${codeword}. Reply with exactly: OK`,
      );
      const turns = [resultSummary('turn-1-seed', seed, claude.assistantText(from))];
      measurements.push(await measure(claude, 'after-turn-1'));
      from = claude.messages.length;
      const recall = await claude.turn('Reply with only the codeword I gave you earlier.');
      turns.push(resultSummary('turn-2-recall', recall, claude.assistantText(from), codeword));
      measurements.push(await measure(claude, 'after-turn-2'));
      const reportedSession = claude.messages.find((m) => m.type === 'system')?.session_id;
      log(`requested session=${sessionId} reported=${String(reportedSession)}`);
      saveStep('start', {
        turns,
        measurements,
        sessionIdMatches: reportedSession === sessionId,
        rawLog: recorder.path,
      });
    } finally {
      await claude.close();
    }
  },

  resume: async () => {
    const { sessionId, workspace, codeword } = mainSession();
    const recorder = createRecorder(provider, 'resume');
    const claude = new ClaudeProcess(workspace.path, recorder, {
      session: { mode: 'resume', id: sessionId },
    });
    try {
      await initialize(claude);
      const measurements = [await measure(claude, 'after-resume-before-turn')];
      const from = claude.messages.length;
      const result = await claude.turn(
        'This is a new process. Reply with only the codeword I gave you at the start.',
      );
      const turn = resultSummary(
        'turn-3-after-resume',
        result,
        claude.assistantText(from),
        codeword,
      );
      measurements.push(await measure(claude, 'after-turn-3'));
      const reportedSession = claude.messages.find((m) => m.type === 'system')?.session_id;
      saveStep('resume', {
        turn,
        measurements,
        sessionIdStable: reportedSession === sessionId,
        rawLog: recorder.path,
      });
    } finally {
      await claude.close();
    }
  },

  cancel: async () => {
    const { sessionId, workspace, codeword } = mainSession();
    const recorder = createRecorder(provider, 'cancel');
    const claude = new ClaudeProcess(workspace.path, recorder, {
      session: { mode: 'resume', id: sessionId },
    });
    try {
      await initialize(claude);
      let from = claude.messages.length;
      const interrupted = await claude.turn(
        'Write the integers from 1 to 400, one per line, with no other text.',
        { interruptAfterMs: 2_500 },
      );
      const interruptedSummary = resultSummary(
        'turn-4-interrupted',
        interrupted,
        claude.assistantText(from),
      );
      const measurements = [await measure(claude, 'after-interrupt')];
      from = claude.messages.length;
      const followUp = await claude.turn(
        'Stop counting. Reply with only the codeword I gave you at the start.',
      );
      const followUpSummary = resultSummary(
        'turn-5-after-interrupt',
        followUp,
        claude.assistantText(from),
        codeword,
      );
      measurements.push(await measure(claude, 'after-turn-5'));
      saveStep('cancel', {
        interrupted: interruptedSummary,
        followUp: followUpSummary,
        measurements,
        rawLog: recorder.path,
      });
    } finally {
      await claude.close();
    }
  },

  compact: async () => {
    const { sessionId, workspace, codeword } = mainSession();
    const recorder = createRecorder(provider, 'compact');
    const claude = new ClaudeProcess(workspace.path, recorder, {
      session: { mode: 'resume', id: sessionId },
      slashCommands: true,
    });
    try {
      await initialize(claude);
      const measurements = [await measure(claude, 'before-compact')];
      let from = claude.messages.length;
      const compact = await claude.turn('/compact');
      const boundaries = claude.messages
        .slice(from)
        .filter((m) => m.type === 'system' && m.subtype === 'compact_boundary')
        .map((m) => m.compact_metadata ?? null);
      log(`compact result=${String(compact.subtype)} boundaries=${JSON.stringify(boundaries)}`);
      measurements.push(await measure(claude, 'after-compact'));
      from = claude.messages.length;
      const followUp = await claude.turn('Reply with only the codeword I gave you at the start.');
      const followUpSummary = resultSummary(
        'turn-6-after-compaction',
        followUp,
        claude.assistantText(from),
        codeword,
      );
      measurements.push(await measure(claude, 'after-turn-6'));
      saveStep('compact', {
        compactResult: compact.subtype,
        boundaries,
        followUp: followUpSummary,
        measurements,
        rawLog: recorder.path,
      });
    } finally {
      await claude.close();
    }
  },

  'switch-model': async () => {
    const { sessionId, workspace, codeword } = mainSession();
    const recorder = createRecorder(provider, 'switch-model');
    const claude = new ClaudeProcess(workspace.path, recorder, {
      session: { mode: 'resume', id: sessionId },
      model: 'haiku',
    });
    try {
      await initialize(claude);
      const measurements = [await measure(claude, 'after-resume-with-other-model')];
      const from = claude.messages.length;
      const result = await claude.turn('Reply with only the codeword I gave you at the start.');
      const turn = resultSummary(
        'turn-7-model-switch',
        result,
        claude.assistantText(from),
        codeword,
      );
      measurements.push(await measure(claude, 'after-turn-7'));
      saveStep('switchModel', { turn, measurements, rawLog: recorder.path });
    } finally {
      await claude.close();
    }
  },

  concurrent: async () => {
    const workspaces = await Promise.all([
      createWorkspace('claude-a'),
      createWorkspace('claude-b'),
    ]);
    const sessionIds = [randomUUID(), randomUUID()];
    const codewords = [createCodeword(), createCodeword()];
    addCleanup(
      sessionIds,
      workspaces.map((workspace) => workspace.path),
    );
    const recorder = createRecorder(provider, 'concurrent');
    const processes = workspaces.map(
      (workspace, index) =>
        new ClaudeProcess(workspace.path, recorder, {
          session: { mode: 'create', id: sessionIds[index] ?? randomUUID() },
        }),
    );
    try {
      await Promise.all(processes.map(initialize));
      await Promise.all(
        processes.map((claude, index) =>
          claude.turn(`Remember this codeword: ${codewords[index]}. Reply with exactly: OK`),
        ),
      );
      const recalls = await Promise.all(
        processes.map(async (claude) => {
          const from = claude.messages.length;
          await claude.turn('Reply with only the codeword I gave you.');
          return claude.assistantText(from);
        }),
      );
      const isolation = recalls.map((text, index) => ({
        ownCodeword: text.includes(codewords[index] ?? '\0'),
        otherCodeword: text.includes(codewords[1 - index] ?? '\0'),
      }));
      log(`concurrent isolation=${JSON.stringify(isolation)}`);
      saveStep('concurrent', { isolation, rawLog: recorder.path });
    } finally {
      await Promise.all(processes.map((claude) => claude.close()));
    }
  },

  /**
   * Lost acknowledgement: send a user message carrying a client UUID, SIGKILL the CLI mid-turn,
   * then resume in a new process and measure. The transcript is inspected separately (read-only).
   */
  crash: async () => {
    const { sessionId, workspace, codeword } = mainSession();
    const clientUuid = randomUUID();
    const recorder = createRecorder(provider, 'crash');
    const claude = new ClaudeProcess(workspace.path, recorder, {
      session: { mode: 'resume', id: sessionId },
    });
    await initialize(claude);
    claude.send('Write the integers from 1 to 300, one per line, with no other text.', clientUuid);
    await sleep(3_000);
    log('simulating a worker crash (SIGKILL of the Claude process group)');
    claude.kill();
    await sleep(500);
    const recovery = new ClaudeProcess(workspace.path, recorder, {
      session: { mode: 'resume', id: sessionId },
    });
    try {
      await initialize(recovery);
      const measurements = [await measure(recovery, 'after-crash-resume')];
      const from = recovery.messages.length;
      const result = await recovery.turn(
        'Stop counting. Reply with only the codeword I gave you at the start.',
      );
      const turn = resultSummary(
        'turn-after-crash',
        result,
        recovery.assistantText(from),
        codeword,
      );
      measurements.push(await measure(recovery, 'after-turn-after-crash'));
      saveStep('crash', { clientUuid, measurements, turn, rawLog: recorder.path });
    } finally {
      await recovery.close();
    }
  },

  tools: async () => toolProbe('tools', '', false),
  'tools-control': async () => toolProbe('tools-control', 'Read', false),
  'tools-after-resume': async () => toolProbe('tools-after-resume', '', true),

  fixtures: async () => {
    const directory = join(process.cwd(), 'prototypes/native-sessions/fixtures/claude-2.1.317');
    const files = readdirSync(probeRoot()).filter(
      (name) => name.startsWith('claude-') && name.endsWith('.raw.jsonl'),
    );
    // gridRows is the CLI's visual grid rendering of the same categories (no extra measurement).
    const { sanitize } = createSanitizer({ omitKeys: ['gridRows'] });
    for (const file of files) {
      const step = file.replace(/^claude-/, '').replace(/-\d+\.raw\.jsonl$/, '');
      const events = readFileSync(join(probeRoot(), file), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { direction: string; message: JsonObject })
        .filter(({ message }) => message.stderr === undefined && message.spawn === undefined)
        .filter(({ message }) => message.type !== 'stream_event')
        .map(({ direction, message }) => ({ direction, message: sanitize(message) }));
      log(`fixture ${step}: ${events.length} events -> ${writeFixture(directory, step, events)}`);
    }
  },

  cleanup: async () => {
    const state = readState(provider);
    const sessions = new Set(Array.isArray(state.sessions) ? state.sessions.map(String) : []);
    const projectsRoot = join(
      process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'),
      'projects',
    );
    const workspaces = Array.isArray(state.workspaces) ? state.workspaces.map(String) : [];
    for (const workspace of workspaces) {
      // Claude stores a project's sessions under the cwd with non-alphanumerics replaced by '-'.
      const projectDirectory = join(projectsRoot, workspace.replace(/[^a-zA-Z0-9]/g, '-'));
      if (existsSync(projectDirectory)) {
        const entries = readdirSync(projectDirectory);
        const foreign = entries.filter(
          (entry) => ![...sessions].some((id) => entry === `${id}.jsonl` || entry === id),
        );
        // Identity check: remove the directory only if it holds nothing but this probe's sessions.
        if (foreign.length === 0) rmSync(projectDirectory, { recursive: true, force: true });
        log(
          `${projectDirectory}: ${foreign.length === 0 ? 'removed' : `kept (${foreign.length} foreign entries)`}`,
        );
      } else {
        log(`${projectDirectory}: not found`);
      }
      if (/\/aam-c52d-[\w-]+$/.test(workspace)) rmSync(workspace, { recursive: true, force: true });
    }
  },
};

const step = process.argv[2] ?? '';
const run = steps[step];
if (!run) {
  console.error(`Unknown step "${step}". Steps: ${Object.keys(steps).join(', ')}`);
  process.exit(2);
}
await run();
