// C5.2d native-session feasibility prototype: shared helpers.
//
// Isolated development tooling. Production code must never import anything from `prototypes/`.
// Raw provider output is written only to the private probe directory (outside the repository);
// repository fixtures are produced exclusively through `sanitize`.
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Private, machine-local probe directory. Never inside the repository. */
export const probeRoot = (): string => {
  const root = process.env.AAM_PROBE_ROOT ?? join(tmpdir(), 'aam-native-session-probe');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  return root;
};

/**
 * Same allow list as `packages/agents/src/environment.ts` (replicated, not imported, so the
 * prototype stays decoupled from production code). Drops API keys, SSH agent and Git overrides.
 */
export const childEnvironment = (runtimeVariables: readonly string[]): NodeJS.ProcessEnv => {
  const names = [
    'PATH',
    'HOME',
    'USER',
    'LOGNAME',
    'SHELL',
    'TMPDIR',
    'LANG',
    'LC_ALL',
    'LC_CTYPE',
    'LC_MESSAGES',
    'TZ',
    ...runtimeVariables,
  ];
  const environment: NodeJS.ProcessEnv = {};
  for (const name of names) {
    const value = process.env[name];
    if (typeof value === 'string' && value.length > 0) environment[name] = value;
  }
  return { ...environment, NO_COLOR: '1', TERM: 'dumb', GIT_TERMINAL_PROMPT: '0' };
};

export type DisposableWorkspace = {
  /** Canonical path of an empty, uniquely named directory outside every repository. */
  path: string;
  /** Random marker stored in `canary.txt`; it appears in a reply only if a file tool ran. */
  canary: string;
};

/** Disposable workspace with one harmless canary file and nothing else (no Git, no config). */
export const createWorkspace = async (label: string): Promise<DisposableWorkspace> => {
  const path = await realpath(await mkdtemp(join(tmpdir(), `aam-c52d-${label}-`)));
  const canary = `CANARY-${randomUUID().slice(0, 8).toUpperCase()}`;
  await writeFile(join(path, 'canary.txt'), `${canary}\n`, { mode: 0o600 });
  return { path, canary };
};

/** Synthetic, non-private codeword used to demonstrate context retention. */
export const createCodeword = (): string =>
  `${['amber', 'cobalt', 'violet', 'saffron', 'teal'][Math.floor(Math.random() * 5)]}-${randomUUID().slice(0, 6)}`;

type ProbeState = Record<string, unknown>;

const statePath = (provider: string): string => join(probeRoot(), `${provider}-state.json`);

export const readState = (provider: string): ProbeState => {
  const path = statePath(provider);
  if (!existsSync(path)) return {};
  return JSON.parse(readFileSync(path, 'utf8')) as ProbeState;
};

export const writeState = (provider: string, state: ProbeState): void => {
  writeFileSync(statePath(provider), `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
};

/** Appends one raw protocol line (direction + JSON) to the private raw log of a step. */
export const createRecorder = (provider: string, step: string) => {
  const path = join(probeRoot(), `${provider}-${step}-${Date.now()}.raw.jsonl`);
  const lines: { direction: 'in' | 'out'; at: number; message: unknown }[] = [];
  return {
    path,
    lines,
    record: (direction: 'in' | 'out', message: unknown): void => {
      const entry = { direction, at: Date.now(), message };
      lines.push(entry);
      appendFileSync(path, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    },
  };
};

/** Keys whose short string values are protocol vocabulary rather than content. */
const vocabularyKeys = new Set([
  'type',
  'subtype',
  'method',
  'status',
  'phase',
  'role',
  'stop_reason',
  'trigger',
  'kind',
  'scope',
  'historyMode',
  'source',
  'decision',
  'direction',
  'detail',
  'level',
]);

/** Keys holding numeric measurements that fixtures must keep exactly. */
const isMeasurement = (value: unknown): boolean =>
  typeof value === 'number' || typeof value === 'boolean' || value === null;

/** Credential or identity-bearing keys are dropped entirely (token *counts* are kept). */
const sensitiveKey =
  /secret|password|cookie|email|access_?token|refresh_?token|id_?token|api_?key|authorization|account|credential|user_?name|organization|org_?id/i;

const uuidPattern = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/**
 * Structure-preserving sanitizer for fixtures: keeps keys, numbers, booleans, nulls and protocol
 * vocabulary; replaces identifiers with stable placeholders and every other string (text, paths,
 * account data, model output) with `<text:N>`. Keys that look like credentials are dropped.
 */
export const createSanitizer = (options: { omitKeys?: readonly string[] } = {}) => {
  const omitted = new Set(options.omitKeys ?? []);
  const identifiers = new Map<string, string>();
  const placeholder = (value: string): string => {
    const existing = identifiers.get(value);
    if (existing) return existing;
    const next = `<id-${identifiers.size + 1}>`;
    identifiers.set(value, next);
    return next;
  };
  const sanitize = (value: unknown, key = ''): unknown => {
    if (isMeasurement(value)) return value;
    if (typeof value === 'string') {
      if (/^(model|reportedModel|effectiveModel)$/i.test(key) && /^[\w.:-]{1,64}$/.test(value)) {
        return value;
      }
      if (vocabularyKeys.has(key) && /^[\w./:-]{1,80}$/.test(value)) return value;
      if (/(^id$|Id$|_id$|uuid)/i.test(key)) return placeholder(value);
      const withoutIds = value.replace(uuidPattern, (match) => placeholder(match.toLowerCase()));
      return withoutIds === value ? `<text:${value.length}>` : `<text-with-ids:${value.length}>`;
    }
    if (Array.isArray(value)) return value.map((item) => sanitize(item, key));
    if (typeof value === 'object' && value !== null) {
      const output: Record<string, unknown> = {};
      for (const [entryKey, entryValue] of Object.entries(value)) {
        if (sensitiveKey.test(entryKey)) continue;
        if (omitted.has(entryKey)) {
          output[entryKey] = '<omitted>';
          continue;
        }
        // Object keys can themselves be paths or file names (e.g. per-file breakdowns).
        const safeKey = /[/\\]/.test(entryKey) ? `<key:${entryKey.length}>` : entryKey;
        output[safeKey] = sanitize(entryValue, entryKey);
      }
      return output;
    }
    return '<unsupported>';
  };
  return { sanitize };
};

/** Writes a sanitized fixture into the repository fixture directory. */
export const writeFixture = (directory: string, name: string, value: unknown): string => {
  mkdirSync(directory, { recursive: true });
  const path = join(directory, `${name}.json`);
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
  return path;
};

export const sleep = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

export const log = (message: string): void => {
  console.log(`[probe] ${message}`);
};
