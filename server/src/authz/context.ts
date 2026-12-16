import type { FastifyRequest } from 'fastify';
import type { Queryable } from '../db.js';
import { forbidden, unauthenticated } from '../lib/errors.js';
import { resolveSession, SESSION_COOKIE } from '../auth/sessions.js';
import type { Actor, Role } from './permissions.js';

export async function requireUser(q: Queryable, req: FastifyRequest): Promise<string> {
  const s = await resolveSession(q, req.cookies[SESSION_COOKIE]);
  if (!s) throw unauthenticated();
  return s.userId;
}

/** Resolves the caller's active membership in the workspace named by the URL, or refuses. */
export async function requireMember(q: Queryable, req: FastifyRequest, workspaceId: string): Promise<Actor> {
  const userId = await requireUser(q, req);
  const r = await q.query<{ role: Role }>(
    `SELECT role FROM memberships WHERE workspace_id = $1 AND user_id = $2 AND active`,
    [workspaceId, userId],
  );
  if (!r.rows[0]) throw forbidden('You are not a member of this workspace');
  return { userId, workspaceId, role: r.rows[0].role };
}
