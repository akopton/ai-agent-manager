import { lstat, mkdir, readdir, realpath, rm, rmdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import type { NativeSessionCleanupStatus } from '@ai-agent-manager/core';

// C5.2e — files of Claude Code native sessions (`ARCHITECTURE.md` §15.12).
//
// Each generation runs in its own private, empty directory `<scratch root>/native/<generation>`.
// Claude Code stores the session transcript under its configuration directory in a project folder
// named after that working directory: `<config>/projects/<cwd with non-alphanumerics as "-">/
// <session ID>.jsonl` (verified for 2.1.317; the only file named after the session). Cleanup
// deletes exactly that file (and a same-named folder, if Claude Code ever creates one) for a
// session ID and directory recorded by AI Agent Manager, then removes the project folder only if
// it is empty. It never lists, reads or deletes any other session. Provider-side copies, backups
// and other files Claude Code may write are outside what this can verify.

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const contains = (parent: string, child: string): boolean => {
  const difference = relative(parent, child);
  return difference !== '' && !difference.startsWith('..') && !isAbsolute(difference);
};

/** `CLAUDE_CONFIG_DIR` when set (and absolute), otherwise `~/.claude`. */
export const claudeConfigDirectory = (environment: NodeJS.ProcessEnv = process.env): string => {
  const configured = environment.CLAUDE_CONFIG_DIR;
  return configured !== undefined && isAbsolute(configured)
    ? configured
    : join(homedir(), '.claude');
};

/** Claude Code's project folder name for a working directory. */
export const claudeProjectFolderName = (cwd: string): string => cwd.replace(/[^a-zA-Z0-9]/g, '-');

/** The canonical session directory for a generation, below `<scratch root>/native`. */
export const nativeSessionDirectory = (
  canonicalScratchRoot: string,
  generationId: string,
): string => join(canonicalScratchRoot, 'native', generationId);

/**
 * Creates (or verifies) a generation's private, empty working directory. Returns its canonical
 * path, or throws when it is not a real, private, empty directory inside the scratch root.
 */
export const prepareNativeSessionDirectory = async (
  canonicalScratchRoot: string,
  path: string,
): Promise<string> => {
  if (!contains(join(canonicalScratchRoot, 'native'), path)) {
    throw new Error('The native session directory is outside the conversation scratch root.');
  }
  await mkdir(join(canonicalScratchRoot, 'native'), { recursive: true, mode: 0o700 });
  await mkdir(path, { recursive: false, mode: 0o700 }).catch((error: unknown) => {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error;
  });
  const stats = await lstat(path);
  if (!stats.isDirectory() || stats.isSymbolicLink() || (stats.mode & 0o077) !== 0) {
    throw new Error('The native session directory is not a private directory.');
  }
  if ((await readdir(path)).length > 0) {
    throw new Error('The native session directory is not empty.');
  }
  const canonical = await realpath(path);
  if (canonical !== path) {
    throw new Error('The native session directory is not canonical.');
  }
  return canonical;
};

export type NativeSessionCleanupResult = {
  status: Exclude<NativeSessionCleanupStatus, 'pending'>;
  error: string | null;
};

const isMissing = (error: unknown): boolean =>
  error instanceof Error && 'code' in error && error.code === 'ENOENT';

/**
 * Deletes the transcript of one retired generation and its empty working directory. Only paths
 * derived from the recorded session ID and directory are touched; nothing is listed or read.
 */
export const removeNativeSessionFiles = async ({
  providerSessionId,
  sessionDirectory,
  canonicalScratchRoot,
  configDirectory,
}: {
  providerSessionId: string;
  sessionDirectory: string;
  canonicalScratchRoot: string;
  configDirectory: string;
}): Promise<NativeSessionCleanupResult> => {
  if (!uuidPattern.test(providerSessionId)) {
    return { status: 'failed', error: 'The recorded session ID is not a UUID; nothing deleted.' };
  }
  if (!contains(join(canonicalScratchRoot, 'native'), sessionDirectory)) {
    return {
      status: 'failed',
      error: 'The recorded session directory is outside the scratch root; nothing deleted.',
    };
  }
  const projectFolder = join(
    configDirectory,
    'projects',
    claudeProjectFolderName(sessionDirectory),
  );
  const transcript = join(projectFolder, `${providerSessionId}.jsonl`);
  const companion = join(projectFolder, providerSessionId);
  try {
    let found = false;
    for (const path of [transcript, companion]) {
      const stats = await lstat(path).catch((error: unknown) => {
        if (isMissing(error)) return null;
        throw error;
      });
      if (stats === null) continue;
      if (stats.isSymbolicLink()) {
        return { status: 'failed', error: 'The session transcript is a symbolic link; kept.' };
      }
      found = true;
      await rm(path, { recursive: stats.isDirectory(), force: true });
    }
    // The project folder belongs to this generation's unique directory; remove it only if empty.
    await rmdir(projectFolder).catch(() => undefined);
    // The working directory is expected to be empty; a non-empty one is kept and reported.
    const removedDirectory = await rmdir(sessionDirectory)
      .then(() => true)
      .catch((error: unknown) => isMissing(error));
    if (!removedDirectory) {
      return {
        status: 'failed',
        error: 'The transcript was handled, but the session working directory was not empty.',
      };
    }
    return { status: found ? 'removed' : 'not_found', error: null };
  } catch (error) {
    return {
      status: 'failed',
      error: error instanceof Error ? error.message.replaceAll(homedir(), '~') : 'Unknown error.',
    };
  }
};
