import { lstat, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import {
  classifyRepositoryCandidate,
  ConversationError,
  conversationMentionLabelMaxLength,
  evaluateProjectSourceAccess,
  repositoryContextLimits,
  repositoryPathExclusionLabels,
  sourceRepositoryIdentitySchema,
  taskStatusLabels,
  type ConversationMentionInput,
  type RepositoryPathExclusionReason,
} from '@ai-agent-manager/core';
import {
  findProjectById,
  findProjectConversation,
  listConversationMessages,
  listProjectTasks,
  resolveRuntimePaths,
  type DatabaseConnection,
  type ProjectRecord,
} from '@ai-agent-manager/database';
// Read-only listing; the only Git entry point conversation code may use.
import {
  listIgnoredTrackedPaths,
  listWorkingSourceTree,
  protectedRepositoryPrefixes,
  resolveWorkingSourceSnapshot,
  sourceSnapshotIdentity,
} from '@ai-agent-manager/git/source-context';
import {
  mentionPrefix,
  mentionSearchLimit,
  rankMentionSuggestions,
  type MentionScope,
  type MentionSearchResponse,
  type MentionSuggestion,
} from '@/lib/conversations/mentions';

// C5.3 — suggestions for inline mentions and the send-time file check. Tasks come from the
// conversation's project, notes from the conversation itself, files from the same eligible
// working-tree listing as Project-Aware retrieval. Only names and paths are returned; no file
// content is read here. Typing a mention grants nothing: consent is checked on every request.

type Database = DatabaseConnection['db'];

type EligibleFiles = {
  paths: string[];
  excluded: Map<string, RepositoryPathExclusionReason>;
  truncated: boolean;
};

const fileCacheTtlMs = 10_000;
type FileCache = { key: string; at: number; files: Promise<EligibleFiles> };
const cache = globalThis as typeof globalThis & {
  aiAgentManagerMentionFiles?: Map<string, FileCache>;
};
const fileCache = (cache.aiAgentManagerMentionFiles ??= new Map());

const managedRoots = async (): Promise<string[]> => {
  try {
    const { worktreeRoot } = resolveRuntimePaths();
    return [await realpath(worktreeRoot).catch(() => worktreeRoot)];
  } catch {
    return [];
  }
};

/** Why file mentions are unavailable for this conversation, or `null` when they are possible. */
export const fileMentionUnavailableReason = (
  project: ProjectRecord,
  contextMode: string,
): string | null => {
  if (contextMode !== 'project_aware') {
    return 'File mentions need Project-Aware Chat. Switch the conversation in Settings to mention files.';
  }
  const access = evaluateProjectSourceAccess(project);
  return access.ok ? null : `File mentions need source sharing. ${access.message}`;
};

/**
 * Lists eligible repository files after verifying the granted repository identity. Throws a
 * ConversationError when the repository cannot be verified. Cached briefly for typing; the
 * send-time check always bypasses the cache.
 */
export const listEligibleRepositoryFiles = async (
  project: ProjectRecord,
  { fresh = false, now = Date.now }: { fresh?: boolean; now?: () => number } = {},
): Promise<EligibleFiles> => {
  const key = `${project.localPath}\0${project.gitCommonDir}\0${project.conversationSourceIdentity ?? ''}`;
  const cached = fileCache.get(project.id);
  if (!fresh && cached !== undefined && cached.key === key && now() - cached.at < fileCacheTtlMs) {
    return cached.files;
  }
  const files = (async (): Promise<EligibleFiles> => {
    let snapshot;
    try {
      snapshot = await resolveWorkingSourceSnapshot({
        localPath: project.localPath,
        gitCommonDir: project.gitCommonDir,
      });
      const expected = sourceRepositoryIdentitySchema.parse(
        JSON.parse(project.conversationSourceIdentity ?? 'null'),
      );
      const actual = sourceSnapshotIdentity(snapshot);
      if (actual.root !== expected.root || actual.common !== expected.common) {
        throw new Error('The checkout or Git directory was replaced; allow source sharing again.');
      }
      const protectedPrefixes = protectedRepositoryPrefixes(snapshot.root, await managedRoots());
      const tree = await listWorkingSourceTree(snapshot, {
        maxEntries: repositoryContextLimits.maxTreeEntries,
      });
      const ignored = await listIgnoredTrackedPaths(snapshot);
      const paths: string[] = [];
      const excluded = new Map<string, RepositoryPathExclusionReason>();
      for (const entry of tree.files) {
        let reason = classifyRepositoryCandidate(entry, { ignored, protectedPrefixes });
        // Git lists untracked symlinks by name; offer regular files only. The worker's no-follow
        // descriptor read remains the enforcing check at execution.
        if (reason === null && entry.tracking === 'untracked') {
          const stats = await lstat(join(snapshot.root, entry.path)).catch(() => null);
          if (stats === null || !stats.isFile()) reason = 'not_regular_file';
        }
        if (reason === null) paths.push(entry.path);
        else excluded.set(entry.path, reason);
      }
      for (const path of tree.skipped) excluded.set(path, 'not_regular_file');
      return { paths, excluded, truncated: tree.truncated };
    } catch (error) {
      throw new ConversationError(
        'conversation_changed',
        `The repository files cannot be listed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  })();
  fileCache.set(project.id, { key, at: now(), files });
  files.catch(() => fileCache.delete(project.id));
  return files;
};

const basename = (path: string): string => path.slice(path.lastIndexOf('/') + 1);
const dirname = (path: string): string =>
  path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
const firstLine = (text: string): string => text.trim().split('\n')[0]?.trim() ?? '';

/** `#Title`, or `#Title [1a2b3c4d]` when several tasks of the project share the title. */
const taskLabels = (tasks: readonly { id: string; title: string }[]): Map<string, string> => {
  const counts = new Map<string, number>();
  for (const task of tasks) {
    const title = task.title.replace(/\s+/g, ' ').trim();
    counts.set(title.toLowerCase(), (counts.get(title.toLowerCase()) ?? 0) + 1);
  }
  return new Map(
    tasks.map((task) => {
      const title = task.title.replace(/\s+/g, ' ').trim();
      const unique = counts.get(title.toLowerCase()) === 1;
      return [task.id, `${mentionPrefix.task}${title}${unique ? '' : ` [${task.id.slice(0, 8)}]`}`];
    }),
  );
};

const notFound = (): ConversationError =>
  new ConversationError('conversation_not_found', 'The conversation does not exist.');

/** Suggestions for one typed query. Scoped to the project and conversation of the URL. */
export const searchConversationMentions = async (
  db: Database,
  projectId: string,
  conversationId: string,
  { q, scope }: { q: string; scope: MentionScope },
): Promise<MentionSearchResponse> => {
  const project = findProjectById(db, projectId);
  if (project === undefined) {
    throw new ConversationError('project_not_found', 'The project does not exist.');
  }
  const conversation = findProjectConversation(db, { projectId: project.id, conversationId });
  const messages = listConversationMessages(db, { projectId: project.id, conversationId });
  if (conversation === undefined || messages === undefined) throw notFound();

  const query = q.trim();
  const candidates: (MentionSuggestion & { name: string; full: string })[] = [];
  if (scope !== 'note') {
    const tasks = listProjectTasks(db, project.id).filter((task) => task.archivedAt === null);
    const labels = taskLabels(tasks);
    for (const task of [...tasks].sort((left, right) => right.updatedAt - left.updatedAt)) {
      candidates.push({
        kind: 'task',
        id: task.id,
        label: labels.get(task.id) ?? `${mentionPrefix.task}${task.title}`,
        title: task.title,
        // Same-titled tasks also show their short ID, matching the label's disambiguator.
        detail: `Task · ${taskStatusLabels[task.status]}${
          labels.get(task.id)?.endsWith(']') === true ? ` · ${task.id.slice(0, 8)}` : ''
        }`,
        name: task.title,
        full: task.title,
      });
    }
  }
  if (scope !== 'task') {
    for (const note of [...messages].reverse()) {
      if (note.kind !== 'note' || note.role !== 'user') continue;
      const title = firstLine(note.content).slice(0, 120) || 'Saved note';
      candidates.push({
        kind: 'note',
        id: note.id,
        label: `${mentionPrefix.note}note-${note.sequence}`,
        title,
        detail: `Note ${note.sequence}`,
        name: `note-${note.sequence} ${title}`,
        full: note.content.slice(0, 2_000),
      });
    }
  }

  let files: MentionSearchResponse['files'] = { available: false, reason: null };
  let truncated = false;
  if (scope === 'all') {
    const reason = fileMentionUnavailableReason(project, conversation.contextMode);
    if (reason === null) {
      try {
        const eligible = await listEligibleRepositoryFiles(project);
        truncated = eligible.truncated;
        files = { available: true, reason: null };
        for (const path of eligible.paths) {
          // A token must fit the label limit; such deep paths are rare and not offered.
          if (path.length + 1 > conversationMentionLabelMaxLength) continue;
          const directory = dirname(path);
          candidates.push({
            kind: 'file',
            id: path,
            label: `${mentionPrefix.file}${path}`,
            title: basename(path),
            detail: directory === '' ? 'Repository root' : directory,
            name: basename(path),
            full: path,
          });
        }
      } catch (error) {
        files = {
          available: false,
          reason: error instanceof Error ? error.message : 'The repository files are unavailable.',
        };
      }
    } else {
      files = { available: false, reason };
    }
  }

  const ranked = rankMentionSuggestions(
    candidates,
    query,
    (item) => ({ name: item.name, full: item.full }),
    Number.MAX_SAFE_INTEGER,
  );
  // Without a query, every kind gets room instead of tasks filling the whole list.
  const capped =
    query === '' && scope === 'all'
      ? [
          ...ranked.filter((item) => item.kind === 'task').slice(0, 8),
          ...ranked.filter((item) => item.kind === 'note').slice(0, 6),
          ...ranked.filter((item) => item.kind === 'file'),
        ].slice(0, mentionSearchLimit)
      : ranked.slice(0, mentionSearchLimit);
  return {
    items: capped.map(({ kind, id, label, title, detail }) => ({
      kind,
      id,
      label,
      title: title.slice(0, 240),
      detail: detail.slice(0, 240),
    })),
    files,
    truncated: truncated || ranked.length > capped.length,
  };
};

/**
 * Send-time check of file mentions against a fresh eligible listing. Task and note mentions are
 * resolved later inside the send transaction; the worker re-validates files before reading.
 */
export const validateFileMentions = async (
  db: Database,
  projectId: string,
  conversationId: string,
  mentions: readonly ConversationMentionInput[],
): Promise<void> => {
  const files = mentions.flatMap((mention) => (mention.kind === 'file' ? [mention] : []));
  if (files.length === 0) return;
  const project = findProjectById(db, projectId);
  const conversation =
    project === undefined
      ? undefined
      : findProjectConversation(db, { projectId: project.id, conversationId });
  if (project === undefined || conversation === undefined) throw notFound();
  const reason = fileMentionUnavailableReason(project, conversation.contextMode);
  if (reason !== null) {
    throw new ConversationError('invalid_conversation_input', `${reason} Remove the file mention.`);
  }
  const eligible = await listEligibleRepositoryFiles(project, { fresh: true });
  const paths = new Set(eligible.paths);
  for (const mention of files) {
    if (paths.has(mention.path)) continue;
    const excluded = eligible.excluded.get(mention.path);
    throw new ConversationError(
      'invalid_conversation_input',
      `${mention.label} cannot be shared: ${
        excluded === undefined
          ? 'the file no longer exists in the repository'
          : repositoryPathExclusionLabels[excluded]
      }. Remove the mention.`,
    );
  }
};
