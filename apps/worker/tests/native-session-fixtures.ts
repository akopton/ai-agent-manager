import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { nativeSessionDisclosure } from '@ai-agent-manager/core';
import {
  listConversationNativeSessions,
  setConversationNativeSession,
  type NativeSessionRecord,
} from '@ai-agent-manager/database';
import { helpTexts, type Fixture } from './conversation-fixtures.js';

// C5.2e — a stateful fake Claude Code for native-session tests. It speaks stream-json in both
// directions, keeps a real transcript file per session under a temporary `CLAUDE_CONFIG_DIR`
// (`projects/<cwd slug>/<session>.jsonl`, like 2.1.317), answers `get_context_usage`, refuses a
// reused `--session-id` and an unknown `--resume` like the real CLI, and keeps the model sticky.
// No real CLI runs and nothing outside the fixture directory is touched.

/** What the fake does for one invocation (the last mode repeats). */
export type NativeMode =
  | 'reply'
  /** Reports the built-in `Read` tool as available. */
  | 'tools'
  /** Writes a partial reply into the transcript, then hangs (Stop/timeout). */
  | 'hang'
  /** Accepts the message, then fails (provider error). */
  | 'fail'
  /** Completes the reply in the transcript but never reports it, then hangs (lost result). */
  | 'completeThenHang'
  /** Answers `get_context_usage` with an error. */
  | 'noUsage'
  /** Reports usage without `apiUsage` (a local estimate). */
  | 'estimated'
  /** Reports an automatic compaction during the reply. */
  | 'compact';

const nativeHelp = `${helpTexts.claude}  --session-id <uuid>  -r, --resume [value]  --input-format <format>
`;

const nativeFakeSource = `#!${process.execPath}
const fs = require('fs');
const path = require('path');
const dir = __dirname;
const args = process.argv.slice(2);
const done = (text) => process.stdout.write(text, () => process.exit(0));
if (args[0] === '--version') done('2.1.317 (Claude Code)\\n');
else if (args.includes('--help')) done(${JSON.stringify(nativeHelp)});
else {
  const logFile = path.join(dir, 'native-invocations.jsonl');
  const previous = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').split('\\n').filter(Boolean).length : 0;
  const scenario = JSON.parse(fs.readFileSync(path.join(dir, 'native-scenario.json'), 'utf8'));
  const mode = scenario[Math.min(previous, scenario.length - 1)];
  const log = (extra) => fs.appendFileSync(logFile, JSON.stringify({ args, cwd: process.cwd(), mode, ...extra }) + '\\n');
  const sessionIndex = args.findIndex((arg) => arg === '--session-id' || arg === '--resume');
  if (sessionIndex < 0) { log({ error: 'no_session' }); process.stderr.write('not a native launch\\n'); process.exit(2); }
  const create = args[sessionIndex] === '--session-id';
  const id = args[sessionIndex + 1];
  const model = args.includes('--model') ? args[args.indexOf('--model') + 1] : null;
  const projects = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects');
  const existing = fs.existsSync(projects)
    ? fs.readdirSync(projects).map((folder) => path.join(projects, folder, id + '.jsonl')).find((file) => fs.existsSync(file))
    : undefined;
  if (create && existing) { log({ error: 'in_use' }); process.stderr.write('Error: Session ID ' + id + ' is already in use.\\n'); process.exit(1); }
  if (!create && !existing) { log({ error: 'missing' }); process.stderr.write('No conversation found with session ID: ' + id + '\\n'); process.exit(1); }
  const transcript = existing ?? path.join(projects, process.cwd().replace(/[^a-zA-Z0-9]/g, '-'), id + '.jsonl');
  const entries = () => fs.existsSync(transcript) ? fs.readFileSync(transcript, 'utf8').split('\\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
  const sessionModel = model ?? (entries()[0] ? entries()[0].model : 'claude-opus-5-5');
  const append = (entry) => { fs.mkdirSync(path.dirname(transcript), { recursive: true }); fs.appendFileSync(transcript, JSON.stringify(entry) + '\\n'); };
  const out = (event) => new Promise((resolve) => process.stdout.write(JSON.stringify(event) + '\\n', resolve));
  const used = () => 1000 + entries().reduce((total, entry) => total + entry.text.length, 0);
  const turn = async (text) => {
    const before = entries().length;
    log({ message: text, before, model: sessionModel });
    append({ role: 'user', text, model: sessionModel });
    await out({ type: 'system', subtype: 'init', session_id: id, model: sessionModel, tools: mode === 'tools' ? ['Read'] : [] });
    if (mode === 'hang') { append({ role: 'assistant', text: 'PARTIAL' }); await out({ type: 'assistant', message: { content: [{ type: 'text', text: 'PARTIAL' }] } }); setInterval(() => {}, 1000); return; }
    if (mode === 'completeThenHang') { append({ role: 'assistant', text: 'LOST REPLY' }); setInterval(() => {}, 1000); return; }
    if (mode === 'fail') { await out({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['provider failed'], session_id: id }); process.exit(1); }
    const reply = 'REPLY after ' + before + ' entries';
    append({ role: 'assistant', text: reply });
    await out({ type: 'assistant', message: { content: [{ type: 'text', text: reply }] } });
    if (mode === 'compact') await out({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto', pre_tokens: 5000 } });
    await out({ type: 'result', subtype: 'success', is_error: false, result: reply, session_id: id });
  };
  let buffer = '';
  let handled = false;
  process.stdin.on('data', async (chunk) => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\\n')) >= 0) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      if (message.type === 'user' && !handled) { handled = true; await turn(message.message.content[0].text); }
      else if (message.type === 'control_request' && message.request.subtype === 'get_context_usage') {
        const total = used();
        await out(mode === 'noUsage'
          ? { type: 'control_response', response: { subtype: 'error', request_id: message.request_id, error: 'unavailable' } }
          : { type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: {
              totalTokens: total, maxTokens: 1000000, rawMaxTokens: 1000000, percentage: 0, model: sessionModel,
              autoCompactThreshold: 967000, isAutoCompactEnabled: true, gridRows: [['x']],
              categories: [{ name: 'System prompt', tokens: 1000, kind: 'used' }, { name: 'Messages', tokens: total - 1000, kind: 'used' }, { name: 'Autocompact buffer', tokens: 33000, kind: 'buffer' }],
              apiUsage: mode === 'estimated' ? null : { input_tokens: 2, cache_creation_input_tokens: total - 2, cache_read_input_tokens: 0, output_tokens: 7 },
            } } });
      }
    }
  });
  process.stdin.on('end', () => process.exit(0));
}
`;

export type NativeInvocation = {
  args: string[];
  cwd: string;
  mode: NativeMode;
  message?: string;
  before?: number;
  model?: string;
  error?: string;
};

export type NativeFake = {
  configDirectory: string;
  setModes: (modes: NativeMode[]) => void;
  invocations: () => NativeInvocation[];
  /** Transcript entries of a session (by its recorded generation). */
  transcript: (generation: NativeSessionRecord) => { role: string; text: string }[] | null;
  transcriptPath: (generation: NativeSessionRecord) => string;
};

/** Replaces the fixture's fake Claude with the native fake and sets `CLAUDE_CONFIG_DIR`. */
export const installNativeFake = (fixture: Fixture): NativeFake => {
  const executable = fixture.fakes.claude.path;
  const directory = dirname(executable);
  writeFileSync(executable, nativeFakeSource);
  const configDirectory = join(fixture.directory, 'claude-config');
  mkdirSync(configDirectory, { recursive: true });
  // The worker passes CLAUDE_CONFIG_DIR through its environment allow list to the CLI.
  process.env.CLAUDE_CONFIG_DIR = configDirectory;
  const setModes = (modes: NativeMode[]) =>
    writeFileSync(join(directory, 'native-scenario.json'), JSON.stringify(modes));
  setModes(['reply']);
  const log = join(directory, 'native-invocations.jsonl');
  const transcriptPath = (generation: NativeSessionRecord) =>
    join(
      configDirectory,
      'projects',
      generation.sessionDirectory.replace(/[^a-zA-Z0-9]/g, '-'),
      `${generation.providerSessionId}.jsonl`,
    );
  return {
    configDirectory,
    setModes,
    invocations: () =>
      existsSync(log)
        ? readFileSync(log, 'utf8')
            .split('\n')
            .filter((line) => line !== '')
            .map((line) => JSON.parse(line) as NativeInvocation)
        : [],
    transcriptPath,
    transcript: (generation) => {
      const path = transcriptPath(generation);
      return existsSync(path)
        ? readFileSync(path, 'utf8')
            .split('\n')
            .filter((line) => line !== '')
            .map((line) => JSON.parse(line) as { role: string; text: string })
        : null;
    },
  };
};

export const enableNative = (fixture: Fixture, conversationId: string): void => {
  setConversationNativeSession(fixture.db, {
    scope: { projectId: fixture.projectId, conversationId },
    input: { enabled: true, disclosureVersion: nativeSessionDisclosure.version },
    pilotEnabled: true,
    now: Date.now(),
  });
};

export const generations = (fixture: Fixture, conversationId: string): NativeSessionRecord[] =>
  listConversationNativeSessions(fixture.db, conversationId).sort(
    (left, right) => left.generation - right.generation,
  );

/** Every file below Claude's projects folder, relative, for leak checks. */
export const projectFiles = (configDirectory: string): string[] => {
  const root = join(configDirectory, 'projects');
  if (!existsSync(root)) return [];
  return readdirSync(root).flatMap((folder) =>
    readdirSync(join(root, folder)).map((file) => `${folder}/${file}`),
  );
};

export const waitFor = async (
  condition: () => boolean,
  message: string,
  timeoutMs = 10_000,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out: ${message}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};
