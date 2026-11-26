import type { NativeSessionInvalidationReason } from '@ai-agent-manager/core';
import { and, eq, inArray } from 'drizzle-orm';
import type { DatabaseConnection } from './client.js';
import type { Transaction } from './conversations.js';
import { conversationNativeSessions, conversations } from './schema.js';

// C5.2e — invalidating native session generations. Kept apart from `native-sessions.ts` so the
// conversation settings and source-access commands can call it inside their own transactions
// without an import cycle. Invalidation only changes rows: it marks the generation unusable and
// queues the deletion of its provider transcript for the worker. Nothing here touches files.

type Database = DatabaseConnection['db'];

/**
 * Invalidates the active generation of one conversation. A generation that is in flight keeps
 * its `inflight_turn_id` so the worker still records the turn's outcome; its transcript is only
 * cleaned up once nothing runs. Returns how many generations were invalidated (0 or 1).
 */
export const invalidateActiveNativeSession = (
  db: Database | Transaction,
  conversationId: string,
  reason: NativeSessionInvalidationReason,
  now: number,
): number =>
  db
    .update(conversationNativeSessions)
    .set({
      status: 'invalidated',
      invalidationReason: reason,
      invalidatedAt: now,
      cleanupStatus: 'pending',
      updatedAt: now,
    })
    .where(
      and(
        eq(conversationNativeSessions.conversationId, conversationId),
        eq(conversationNativeSessions.status, 'active'),
      ),
    )
    .run().changes;

/**
 * Invalidates every active Project-Aware generation of a project (source-sharing permission
 * granted again, withdrawn or rebound). General Chat generations never received repository
 * content and stay usable.
 */
export const invalidateProjectAwareNativeSessions = (
  db: Database | Transaction,
  projectId: string,
  reason: Extract<NativeSessionInvalidationReason, 'source_access_changed' | 'repository_changed'>,
  now: number,
): number => {
  const conversationIds = db
    .select({ id: conversations.id })
    .from(conversations)
    .where(eq(conversations.projectId, projectId))
    .all()
    .map((row) => row.id);
  if (conversationIds.length === 0) return 0;
  return db
    .update(conversationNativeSessions)
    .set({
      status: 'invalidated',
      invalidationReason: reason,
      invalidatedAt: now,
      cleanupStatus: 'pending',
      updatedAt: now,
    })
    .where(
      and(
        inArray(conversationNativeSessions.conversationId, conversationIds),
        eq(conversationNativeSessions.status, 'active'),
        eq(conversationNativeSessions.contextMode, 'project_aware'),
      ),
    )
    .run().changes;
};
