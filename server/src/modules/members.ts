import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withTx, type Db, type Queryable } from '../db.js';
import { requireMember, requireUser } from '../authz/context.js';
import { can } from '../authz/permissions.js';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { recordAudit } from '../lib/audit.js';
import { parse, uuid, version } from '../lib/validate.js';

const ROLES = ['admin', 'sales_manager', 'sales_rep', 'solutions_engineer', 'viewer'] as const;

/** Owners and assignees must be active members of the same workspace. */
export async function assertMemberUser(q: Queryable, workspaceId: string, userId: string) {
  const r = await q.query(`SELECT 1 FROM memberships WHERE workspace_id = $1 AND user_id = $2 AND active`, [workspaceId, userId]);
  if (!r.rowCount) throw badRequest('That person is not an active member of this workspace');
}

export function registerMemberRoutes(app: FastifyInstance, db: Db) {
  app.get('/api/me', async (req) => {
    const userId = await requireUser(db, req);
    const user = await db.query(`SELECT id, email, display_name AS "displayName" FROM users WHERE id = $1`, [userId]);
    const memberships = await db.query(
      `SELECT w.id AS "workspaceId", w.name AS "workspaceName", m.role
         FROM memberships m JOIN workspaces w ON w.id = m.workspace_id WHERE m.user_id = $1 AND m.active`,
      [userId],
    );
    return { user: user.rows[0], memberships: memberships.rows };
  });

  const base = '/api/workspaces/:workspaceId/members';

  app.get<{ Params: { workspaceId: string } }>(base, async (req) => {
    const actor = await requireMember(db, req, req.params.workspaceId);
    const r = await db.query(
      `SELECT m.id, m.user_id AS "userId", u.email, u.display_name AS "displayName", m.role, m.active, m.version
         FROM memberships m JOIN users u ON u.id = m.user_id
        WHERE m.workspace_id = $1 ${can.manageMembers(actor) ? '' : 'AND m.active'} ORDER BY u.display_name`,
      [actor.workspaceId],
    );
    return { members: r.rows };
  });

  /** Admin invites by email. The person gains access once they sign in with that verified email. */
  app.post<{ Params: { workspaceId: string } }>(base, async (req, reply) => {
    const actor = await requireMember(db, req, req.params.workspaceId);
    if (!can.manageMembers(actor)) throw forbidden('Only an admin can manage membership');
    const body = parse(z.object({ email: z.email(), displayName: z.string().trim().min(1).max(200), role: z.enum(ROLES) }), req.body);
    return withTx(db, async (tx) => {
      const u = await tx.query<{ id: string }>(
        `INSERT INTO users (email, display_name) VALUES ($1,$2) ON CONFLICT (email) DO UPDATE SET email = EXCLUDED.email RETURNING id`,
        [body.email, body.displayName],
      );
      const userId = u.rows[0]!.id;
      const m = await tx.query(
        `INSERT INTO memberships (workspace_id, user_id, role) VALUES ($1,$2,$3)
         ON CONFLICT (workspace_id, user_id) DO NOTHING RETURNING id, user_id AS "userId", role, active, version`,
        [actor.workspaceId, userId, body.role],
      );
      if (!m.rows[0]) throw badRequest('That person is already a member; change their role instead');
      await recordAudit(tx, actor, { entityType: 'membership', entityId: m.rows[0].id, action: 'create', after: m.rows[0] });
      return reply.code(201).send({ member: m.rows[0] });
    });
  });

  app.patch<{ Params: { workspaceId: string; id: string } }>(`${base}/:id`, async (req) => {
    const actor = await requireMember(db, req, req.params.workspaceId);
    if (!can.manageMembers(actor)) throw forbidden('Only an admin can manage membership');
    parse(uuid, req.params.id);
    const body = parse(z.object({ role: z.enum(ROLES).optional(), active: z.boolean().optional(), version }), req.body);
    return withTx(db, async (tx) => {
      const cur = await tx.query(
        `SELECT id, user_id AS "userId", role, active, version FROM memberships WHERE workspace_id = $1 AND id = $2 FOR UPDATE`,
        [actor.workspaceId, req.params.id],
      );
      const before = cur.rows[0];
      if (!before) throw notFound('Membership');
      if (before.version !== body.version) throw conflict('This membership changed since you opened it', before);
      const role = body.role ?? before.role;
      const active = body.active ?? before.active;
      if (before.role === 'admin' && (role !== 'admin' || !active)) {
        const admins = await tx.query(
          `SELECT count(*)::int AS n FROM memberships WHERE workspace_id = $1 AND role = 'admin' AND active`,
          [actor.workspaceId],
        );
        if (admins.rows[0].n <= 1) throw badRequest('The workspace needs at least one active admin');
      }
      const upd = await tx.query(
        `UPDATE memberships SET role = $3, active = $4, version = version + 1, updated_at = now()
          WHERE workspace_id = $1 AND id = $2 RETURNING id, user_id AS "userId", role, active, version`,
        [actor.workspaceId, before.id, role, active],
      );
      if (!active) await tx.query(`DELETE FROM sessions WHERE user_id = $1`, [before.userId]);
      await recordAudit(tx, actor, { entityType: 'membership', entityId: before.id, action: 'update', before, after: upd.rows[0] });
      return { member: upd.rows[0] };
    });
  });
}
