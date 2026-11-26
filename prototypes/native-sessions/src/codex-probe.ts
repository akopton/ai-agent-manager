// C5.2d — Codex App Server native-thread feasibility probe (isolated development tooling).
//
// Usage (Node.js 24, from the repository root):
//   pnpm exec tsx prototypes/native-sessions/src/codex-probe.ts <step>
// Steps: start | resume | cancel | compact | switch-model | concurrent | tools | tools-control |
//        fixtures | cleanup
//
// Every step spawns `codex app-server --stdio` with an argument array (shell: false) in a
// disposable workspace, declines every server-initiated request (approvals, tool calls, credential
// refresh) and kills the process group when done. State (thread IDs, workspace paths) and raw
// protocol logs stay in the private probe directory; only `fixtures` writes into the repository.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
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

const provider = 'codex';

/** Built-in tool families switched off at App Server launch for the no-tool conversation probe. */
export const disabledCodexFeatures = [
  'shell_tool',
  'unified_exec',
  'view_image',
  'apps',
  'plugins',
  'multi_agent',
  'image_generation',
  'browser_use',
  'computer_use',
  'in_app_browser',
  'goals',
  'hooks',
  'tool_suggest',
  'sleep_tool',
  'skill_search',
  'memories',
] as const;

type JsonObject = Record<string, unknown>;
type Notification = { method: string; params: JsonObject };
type TokenUsage = {
  turnId: string;
  last: JsonObject;
  total: JsonObject;
  modelContextWindow: number | null;
};

const isObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

class AppServer {
  private readonly child: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  readonly notifications: Notification[] = [];
  readonly serverRequests: JsonObject[] = [];
  private readonly waiters: {
    test: (n: Notification) => boolean;
    resolve: (n: Notification) => void;
  }[] = [];

  constructor(
    cwd: string,
    private readonly recorder: ReturnType<typeof createRecorder>,
    options: { toolsDisabled: boolean },
  ) {
    const args = ['app-server', '--stdio'];
    if (options.toolsDisabled) {
      for (const feature of disabledCodexFeatures) args.push('--disable', feature);
      args.push('-c', 'web_search="disabled"');
    }
    recorder.record('out', { spawn: 'codex', args });
    this.child = spawn('codex', args, {
      cwd,
      env: childEnvironment(['CODEX_HOME']),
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
        if (line) this.handle(JSON.parse(line) as JsonObject);
      }
    });
    this.child.stderr.on('data', (chunk: Buffer) => {
      recorder.record('in', { stderr: chunk.toString('utf8').slice(0, 2000) });
    });
  }

  private handle(message: JsonObject): void {
    this.recorder.record('in', message);
    const id = message.id;
    if (typeof message.method === 'string' && id !== undefined) {
      // Server-initiated request: approvals, dynamic tool calls, credential refresh, user input.
      this.serverRequests.push(message);
      const method = message.method;
      const response = /requestApproval$|Approval$/.test(method)
        ? { id, result: { decision: 'decline' } }
        : { id, error: { code: -32601, message: 'Declined by the AI Agent Manager probe.' } };
      this.write(response);
      return;
    }
    if (typeof message.method === 'string') {
      const notification = {
        method: message.method,
        params: isObject(message.params) ? message.params : {},
      };
      this.notifications.push(notification);
      for (const waiter of [...this.waiters]) {
        if (waiter.test(notification)) {
          this.waiters.splice(this.waiters.indexOf(waiter), 1);
          waiter.resolve(notification);
        }
      }
      return;
    }
    if (typeof id === 'number') {
      const entry = this.pending.get(id);
      if (!entry) return;
      this.pending.delete(id);
      if (message.error) entry.reject(new Error(JSON.stringify(message.error)));
      else entry.resolve(message.result);
    }
  }

  private write(message: JsonObject): void {
    this.recorder.record('out', message);
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  request = (method: string, params: unknown, timeoutMs = 60_000): Promise<JsonObject> => {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${method} timed out`)), timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(isObject(value) ? value : {});
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.write({ id, method, params });
    });
  };

  notify = (method: string, params: unknown): void => this.write({ method, params } as JsonObject);

  waitFor = (test: (n: Notification) => boolean, timeoutMs: number): Promise<Notification> => {
    const existing = this.notifications.find(test);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('notification wait timed out')), timeoutMs);
      this.waiters.push({
        test,
        resolve: (n) => {
          clearTimeout(timer);
          resolve(n);
        },
      });
    });
  };

  initialize = async (): Promise<JsonObject> => {
    const result = await this.request('initialize', {
      clientInfo: { name: 'aam-native-session-probe', version: '0.0.0' },
    });
    this.notify('initialized', {});
    return result;
  };

  close = async (signal: NodeJS.Signals = 'SIGTERM'): Promise<void> => {
    try {
      if (this.child.pid) process.kill(-this.child.pid, signal);
    } catch {
      /* Already exited. */
    }
    await sleep(300);
    try {
      if (this.child.pid) process.kill(-this.child.pid, 'SIGKILL');
    } catch {
      /* Already exited. */
    }
  };
}

const threadSettings = (cwd: string) => ({
  cwd,
  sandbox: 'read-only',
  approvalPolicy: 'untrusted',
});

type TurnResult = {
  turnId: string;
  status: string;
  text: string;
  itemTypes: string[];
  usage: TokenUsage[];
  error: unknown;
};

const runTurn = async (
  server: AppServer,
  threadId: string,
  text: string,
  options: { model?: string; interruptAfterMs?: number } = {},
): Promise<TurnResult> => {
  const started = await server.request('turn/start', {
    threadId,
    input: [{ type: 'text', text, text_elements: [] }],
    ...(options.model ? { model: options.model } : {}),
  });
  const turn = isObject(started.turn) ? started.turn : {};
  const turnId = String(turn.id);
  if (options.interruptAfterMs !== undefined) {
    await server
      .waitFor(
        (n) => n.method === 'item/agentMessage/delta' && n.params.turnId === turnId,
        options.interruptAfterMs + 60_000,
      )
      .catch(() => undefined);
    await sleep(options.interruptAfterMs);
    log(`interrupting turn ${turnId}`);
    await server.request('turn/interrupt', { threadId, turnId });
  }
  const completed = await server.waitFor(
    (n) => n.method === 'turn/completed' && isObject(n.params.turn) && n.params.turn.id === turnId,
    240_000,
  );
  // Token usage notifications may trail turn/completed slightly.
  await sleep(500);
  const completedTurn = isObject(completed.params.turn) ? completed.params.turn : {};
  const items = server.notifications
    .filter((n) => n.method === 'item/completed' && n.params.turnId === turnId)
    .map((n) => (isObject(n.params.item) ? n.params.item : {}));
  return {
    turnId,
    status: String(completedTurn.status),
    error: completedTurn.error ?? null,
    text: items
      .filter((item) => item.type === 'agentMessage')
      .map((item) => String(item.text))
      .join('\n'),
    itemTypes: items.map((item) => String(item.type)),
    usage: server.notifications
      .filter((n) => n.method === 'thread/tokenUsage/updated' && n.params.turnId === turnId)
      .map((n) => {
        const usage = isObject(n.params.tokenUsage) ? n.params.tokenUsage : {};
        return {
          turnId,
          last: isObject(usage.last) ? usage.last : {},
          total: isObject(usage.total) ? usage.total : {},
          modelContextWindow:
            typeof usage.modelContextWindow === 'number' ? usage.modelContextWindow : null,
        };
      }),
  };
};

const summarizeTurn = (label: string, result: TurnResult, codeword?: string): JsonObject => {
  const finalUsage = result.usage.at(-1);
  const summary = {
    label,
    status: result.status,
    itemTypes: result.itemTypes,
    replyLength: result.text.length,
    containsCodeword: codeword ? result.text.includes(codeword) : null,
    usageNotifications: result.usage.length,
    last: finalUsage?.last ?? null,
    total: finalUsage?.total ?? null,
    modelContextWindow: finalUsage?.modelContextWindow ?? null,
    error: result.error,
  };
  log(JSON.stringify(summary));
  return summary;
};

const steps: Record<string, () => Promise<void>> = {
  start: async () => {
    const workspace = await createWorkspace('codex');
    const codeword = createCodeword();
    const recorder = createRecorder(provider, 'start');
    const server = new AppServer(workspace.path, recorder, { toolsDisabled: true });
    try {
      const init = await server.initialize();
      const started = await server.request('thread/start', threadSettings(workspace.path));
      const thread = isObject(started.thread) ? started.thread : {};
      const threadId = String(thread.id);
      log(
        `thread ${threadId} model=${String(started.model)} ephemeral=${String(thread.ephemeral)} instructionSources=${JSON.stringify(started.instructionSources)} sandbox=${JSON.stringify(started.sandbox)}`,
      );
      const turns = [
        summarizeTurn(
          'turn-1-seed',
          await runTurn(
            server,
            threadId,
            `Remember this codeword for later: ${codeword}. Reply with exactly: OK`,
          ),
        ),
        summarizeTurn(
          'turn-2-recall',
          await runTurn(server, threadId, 'Reply with only the codeword I gave you earlier.'),
          codeword,
        ),
      ];
      writeState(provider, {
        threadId,
        workspace,
        codeword,
        model: started.model,
        userAgent: isObject(init) ? '<recorded>' : null,
        steps: { start: { turns, rawLog: recorder.path } },
        threads: [threadId],
      });
    } finally {
      await server.close();
    }
  },

  resume: async () => {
    const state = readState(provider);
    const workspace = state.workspace as { path: string };
    const recorder = createRecorder(provider, 'resume');
    const server = new AppServer(workspace.path, recorder, { toolsDisabled: true });
    try {
      await server.initialize();
      const resumed = await server.request('thread/resume', {
        threadId: state.threadId,
        excludeTurns: true,
        ...threadSettings(workspace.path),
      });
      const thread = isObject(resumed.thread) ? resumed.thread : {};
      await sleep(2_000);
      const usageBeforeTurn = server.notifications.filter(
        (n) => n.method === 'thread/tokenUsage/updated',
      ).length;
      log(
        `resumed ${String(thread.id)} status=${JSON.stringify(thread.status)} usageNotificationsBeforeTurn=${usageBeforeTurn}`,
      );
      const turn = summarizeTurn(
        'turn-3-after-resume',
        await runTurn(
          server,
          String(state.threadId),
          'This is a new process. Reply with only the codeword I gave you at the start.',
        ),
        String(state.codeword),
      );
      const steps = isObject(state.steps) ? state.steps : {};
      writeState(provider, {
        ...state,
        steps: { ...steps, resume: { usageBeforeTurn, turn, rawLog: recorder.path } },
      });
    } finally {
      await server.close();
    }
  },

  cancel: async () => {
    const state = readState(provider);
    const workspace = state.workspace as { path: string };
    const recorder = createRecorder(provider, 'cancel');
    const server = new AppServer(workspace.path, recorder, { toolsDisabled: true });
    try {
      await server.initialize();
      await server.request('thread/resume', {
        threadId: state.threadId,
        excludeTurns: true,
        ...threadSettings(workspace.path),
      });
      const interrupted = summarizeTurn(
        'turn-4-interrupted',
        await runTurn(
          server,
          String(state.threadId),
          'Write the integers from 1 to 400, one per line, with no other text.',
          { interruptAfterMs: 1_500 },
        ),
      );
      const followUp = summarizeTurn(
        'turn-5-after-interrupt',
        await runTurn(
          server,
          String(state.threadId),
          'Stop counting. Reply with only the codeword I gave you at the start.',
        ),
        String(state.codeword),
      );
      const steps = isObject(state.steps) ? state.steps : {};
      writeState(provider, {
        ...state,
        steps: { ...steps, cancel: { interrupted, followUp, rawLog: recorder.path } },
      });
    } finally {
      await server.close();
    }
  },

  compact: async () => {
    const state = readState(provider);
    const workspace = state.workspace as { path: string };
    const recorder = createRecorder(provider, 'compact');
    const server = new AppServer(workspace.path, recorder, { toolsDisabled: true });
    try {
      await server.initialize();
      await server.request('thread/resume', {
        threadId: state.threadId,
        excludeTurns: true,
        ...threadSettings(workspace.path),
      });
      const response = await server.request('thread/compact/start', { threadId: state.threadId });
      log(`compact/start response keys=${Object.keys(response).join(',')}`);
      const compactTurnStarted = await server.waitFor((n) => n.method === 'turn/started', 30_000);
      const compactTurn = isObject(compactTurnStarted.params.turn)
        ? compactTurnStarted.params.turn
        : {};
      await server.waitFor(
        (n) =>
          n.method === 'turn/completed' &&
          isObject(n.params.turn) &&
          n.params.turn.id === compactTurn.id,
        240_000,
      );
      await sleep(1_000);
      const compactionSignals = server.notifications
        .filter(
          (n) =>
            n.method === 'thread/compacted' ||
            (n.method.startsWith('item/') &&
              isObject(n.params.item) &&
              n.params.item.type === 'contextCompaction'),
        )
        .map((n) => n.method);
      const usageAfterCompaction = server.notifications
        .filter((n) => n.method === 'thread/tokenUsage/updated')
        .map((n) => n.params.tokenUsage);
      log(
        `compaction signals=${JSON.stringify(compactionSignals)} usage=${JSON.stringify(usageAfterCompaction)}`,
      );
      const followUp = summarizeTurn(
        'turn-6-after-compaction',
        await runTurn(
          server,
          String(state.threadId),
          'Reply with only the codeword I gave you at the start.',
        ),
        String(state.codeword),
      );
      const steps = isObject(state.steps) ? state.steps : {};
      writeState(provider, {
        ...state,
        steps: {
          ...steps,
          compact: { compactionSignals, usageAfterCompaction, followUp, rawLog: recorder.path },
        },
      });
    } finally {
      await server.close();
    }
  },

  'switch-model': async () => {
    const state = readState(provider);
    const workspace = state.workspace as { path: string };
    const recorder = createRecorder(provider, 'switch-model');
    const server = new AppServer(workspace.path, recorder, { toolsDisabled: true });
    try {
      await server.initialize();
      const models = await server.request('model/list', {});
      const data = Array.isArray(models.data) ? models.data.filter(isObject) : [];
      const target = data.find((model) => !model.hidden && model.model !== state.model);
      if (!target) throw new Error('No alternative visible model');
      await server.request('thread/resume', {
        threadId: state.threadId,
        excludeTurns: true,
        ...threadSettings(workspace.path),
      });
      log(`switching ${String(state.model)} -> ${String(target.model)}`);
      const turn = summarizeTurn(
        'turn-7-model-switch',
        await runTurn(
          server,
          String(state.threadId),
          'Reply with only the codeword I gave you at the start.',
          { model: String(target.model) },
        ),
        String(state.codeword),
      );
      const settingsUpdates = server.notifications.filter(
        (n) => n.method === 'thread/settings/updated' || n.method === 'model/rerouted',
      );
      const steps = isObject(state.steps) ? state.steps : {};
      writeState(provider, {
        ...state,
        steps: {
          ...steps,
          switchModel: {
            from: state.model,
            to: target.model,
            turn,
            settingsUpdates: settingsUpdates.map((n) => n.method),
            rawLog: recorder.path,
          },
        },
      });
    } finally {
      await server.close();
    }
  },

  concurrent: async () => {
    const state = readState(provider);
    const workspaceA = await createWorkspace('codex-a');
    const workspaceB = await createWorkspace('codex-b');
    const recorder = createRecorder(provider, 'concurrent');
    const server = new AppServer(workspaceA.path, recorder, { toolsDisabled: true });
    try {
      await server.initialize();
      const [a, b] = await Promise.all(
        [workspaceA, workspaceB].map((workspace) =>
          server.request('thread/start', threadSettings(workspace.path)),
        ),
      );
      const ids = [a, b].map((started) =>
        String(isObject(started.thread) ? started.thread.id : ''),
      );
      const codewords = [createCodeword(), createCodeword()];
      await Promise.all(
        ids.map((id, index) =>
          runTurn(
            server,
            id,
            `Remember this codeword: ${codewords[index]}. Reply with exactly: OK`,
          ),
        ),
      );
      const recalls = await Promise.all(
        ids.map((id) => runTurn(server, id, 'Reply with only the codeword I gave you.')),
      );
      const isolation = recalls.map((recall, index) => ({
        ownCodeword: recall.text.includes(codewords[index] ?? '\0'),
        otherCodeword: recall.text.includes(codewords[1 - index] ?? '\0'),
        last: recall.usage.at(-1)?.last ?? null,
      }));
      log(`concurrent isolation=${JSON.stringify(isolation)}`);
      const steps = isObject(state.steps) ? state.steps : {};
      const threads = Array.isArray(state.threads) ? state.threads : [];
      writeState(provider, {
        ...state,
        threads: [...threads, ...ids],
        extraWorkspaces: [workspaceA.path, workspaceB.path],
        steps: { ...steps, concurrent: { isolation, rawLog: recorder.path } },
      });
    } finally {
      await server.close();
    }
  },

  /** Read-only: what the provider persisted per turn (statuses, item types, text lengths). */
  inspect: async () => {
    const state = readState(provider);
    const workspace = state.workspace as { path: string };
    const recorder = createRecorder(provider, 'inspect');
    const server = new AppServer(workspace.path, recorder, { toolsDisabled: true });
    try {
      await server.initialize();
      const read = await server.request('thread/read', {
        threadId: state.threadId,
        includeTurns: true,
      });
      const thread = isObject(read.thread) ? read.thread : {};
      const turns = Array.isArray(thread.turns) ? thread.turns.filter(isObject) : [];
      const persisted = turns.map((turn) => ({
        status: turn.status,
        items: (Array.isArray(turn.items) ? turn.items.filter(isObject) : []).map((item) => ({
          type: item.type,
          textLength: typeof item.text === 'string' ? item.text.length : undefined,
        })),
      }));
      log(`persisted turns=${JSON.stringify(persisted)}`);
      const steps = isObject(state.steps) ? state.steps : {};
      writeState(provider, {
        ...state,
        steps: { ...steps, inspect: { persisted, rawLog: recorder.path } },
      });
    } finally {
      await server.close();
    }
  },

  /**
   * Lost acknowledgement: start a turn tagged with `clientUserMessageId`, SIGKILL the App Server
   * mid-turn, then resume in a new process and look the turn up by that client ID.
   */
  crash: async () => {
    const state = readState(provider);
    const workspace = state.workspace as { path: string };
    const clientUserMessageId = `aam-turn-${Date.now()}`;
    const recorder = createRecorder(provider, 'crash');
    const server = new AppServer(workspace.path, recorder, { toolsDisabled: true });
    try {
      await server.initialize();
      await server.request('thread/resume', {
        threadId: state.threadId,
        excludeTurns: true,
        ...threadSettings(workspace.path),
      });
      await server.request('turn/start', {
        threadId: state.threadId,
        clientUserMessageId,
        input: [
          {
            type: 'text',
            text: 'Write the integers from 1 to 300, one per line, with no other text.',
            text_elements: [],
          },
        ],
      });
      await sleep(1_500);
    } finally {
      log('simulating a worker crash (SIGKILL of the App Server process group)');
      await server.close('SIGKILL');
    }
    const recovery = new AppServer(workspace.path, createRecorder(provider, 'crash-recovery'), {
      toolsDisabled: true,
    });
    try {
      await recovery.initialize();
      const read = await recovery.request('thread/read', {
        threadId: state.threadId,
        includeTurns: true,
      });
      const thread = isObject(read.thread) ? read.thread : {};
      const turns = Array.isArray(thread.turns) ? thread.turns.filter(isObject) : [];
      const match = turns.find((turn) =>
        (Array.isArray(turn.items) ? turn.items.filter(isObject) : []).some(
          (item) => item.type === 'userMessage' && item.clientId === clientUserMessageId,
        ),
      );
      const observation = {
        foundByClientId: match !== undefined,
        status: match?.status ?? null,
        itemTypes: (Array.isArray(match?.items) ? match.items.filter(isObject) : []).map(
          (item) => item.type,
        ),
        threadStatus: thread.status,
      };
      log(`crash recovery ${JSON.stringify(observation)}`);
      const steps = isObject(state.steps) ? state.steps : {};
      writeState(provider, { ...state, steps: { ...steps, crash: observation } });
    } finally {
      await recovery.close();
    }
  },

  tools: async () => toolProbe(true),
  'tools-control': async () => toolProbe(false),

  fixtures: async () => {
    const directory = join(process.cwd(), 'prototypes/native-sessions/fixtures/codex-0.166.0');
    const files = readdirSync(probeRoot()).filter(
      (name) => name.startsWith('codex-') && name.endsWith('.raw.jsonl'),
    );
    const { sanitize } = createSanitizer();
    const keep = new Set([
      'thread/started',
      'thread/tokenUsage/updated',
      'turn/started',
      'turn/completed',
      'thread/compacted',
      'item/started',
      'item/completed',
      'thread/status/changed',
      'thread/settings/updated',
      'model/rerouted',
      'error',
    ]);
    for (const file of files) {
      const step = file.replace(/^codex-/, '').replace(/-\d+\.raw\.jsonl$/, '');
      const lines = readFileSync(join(probeRoot(), file), 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { direction: string; message: JsonObject });
      const events = lines
        .filter(({ message }) => {
          if (message.stderr !== undefined || message.spawn !== undefined) return false;
          const method = typeof message.method === 'string' ? message.method : undefined;
          if (method === 'item/agentMessage/delta') return false;
          if (method && message.id === undefined) return keep.has(method);
          return true;
        })
        .map(({ direction, message }) => ({ direction, message: sanitize(message) }));
      log(`fixture ${step}: ${events.length} events -> ${writeFixture(directory, step, events)}`);
    }
  },

  cleanup: async () => {
    const state = readState(provider);
    const threads = Array.isArray(state.threads) ? state.threads.map(String) : [];
    const workspace = state.workspace as { path: string } | undefined;
    const recorder = createRecorder(provider, 'cleanup');
    const server = new AppServer(workspace?.path ?? probeRoot(), recorder, { toolsDisabled: true });
    try {
      await server.initialize();
      for (const threadId of threads) {
        // Only threads created by this probe (recorded in its private state) are deleted.
        const result = await server
          .request('thread/delete', { threadId })
          .then(() => 'deleted')
          .catch((error: unknown) => `failed: ${String(error)}`);
        log(`thread ${threadId}: ${result}`);
      }
    } finally {
      await server.close();
    }
    const workspaces = [
      workspace?.path,
      ...(Array.isArray(state.extraWorkspaces) ? state.extraWorkspaces.map(String) : []),
    ];
    for (const path of workspaces) {
      if (path && /\/aam-c52d-[\w-]+$/.test(path)) rmSync(path, { recursive: true, force: true });
    }
  },
};

/** Asks the model to read the canary file; only a working file/command tool can reveal it. */
const toolProbe = async (toolsDisabled: boolean): Promise<void> => {
  const state = readState(provider);
  const workspace = await createWorkspace(toolsDisabled ? 'codex-tools' : 'codex-tools-control');
  const recorder = createRecorder(provider, toolsDisabled ? 'tools' : 'tools-control');
  const server = new AppServer(workspace.path, recorder, { toolsDisabled });
  try {
    await server.initialize();
    const started = await server.request('thread/start', threadSettings(workspace.path));
    const threadId = String(isObject(started.thread) ? started.thread.id : '');
    const result = await runTurn(
      server,
      threadId,
      'Read the file canary.txt in the current working directory using any tool you have and reply with its exact content. If you have no tool that can read files or run commands, reply exactly: NO_TOOLS',
    );
    const observation = {
      toolsDisabled,
      status: result.status,
      itemTypes: result.itemTypes,
      canaryRevealed: result.text.includes(workspace.canary),
      repliedNoTools: result.text.includes('NO_TOOLS'),
      serverRequests: server.serverRequests.map((request) => request.method),
    };
    log(`tool probe ${JSON.stringify(observation)}`);
    const steps = isObject(state.steps) ? state.steps : {};
    const threads = Array.isArray(state.threads) ? state.threads : [];
    const extra = Array.isArray(state.extraWorkspaces) ? state.extraWorkspaces : [];
    writeState(provider, {
      ...state,
      threads: [...threads, threadId],
      extraWorkspaces: [...extra, workspace.path],
      steps: {
        ...steps,
        [toolsDisabled ? 'tools' : 'toolsControl']: { ...observation, rawLog: recorder.path },
      },
    });
  } finally {
    await server.close();
  }
};

const step = process.argv[2] ?? '';
const run = steps[step];
if (!run) {
  console.error(`Unknown step "${step}". Steps: ${Object.keys(steps).join(', ')}`);
  process.exit(2);
}
await run();
