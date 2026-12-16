import type { Queryable } from '../db.js';
import type { Actor } from '../authz/permissions.js';

export async function recordAudit(
  q: Queryable,
  actor: Actor,
  e: { entityType: string; entityId: string; action: string; before?: unknown; after?: unknown; reason?: string | null },
): Promise<void> {
  await q.query(
    `INSERT INTO audit_events (workspace_id, actor_user_id, entity_type, entity_id, action, before, after, reason)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      actor.workspaceId,
      actor.userId,
      e.entityType,
      e.entityId,
      e.action,
      e.before === undefined ? null : JSON.stringify(e.before),
      e.after === undefined ? null : JSON.stringify(e.after),
      e.reason ?? null,
    ],
  );
}
