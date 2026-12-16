import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withTx, type Db, type Queryable } from '../db.js';
import { requireMember } from '../authz/context.js';
import { can, type Actor } from '../authz/permissions.js';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { recordAudit } from '../lib/audit.js';
import { parse, uuid, version } from '../lib/validate.js';
import { assertMemberUser } from './members.js';

const taskInput = z.object({
  title: z.string().trim().min(1, 'Describe the next step').max(500),
  dueAt: z.iso.datetime({ offset: true }),
  ownerUserId: uuid.optional(),
  contactId: uuid.nullable().optional(),
  opportunityId: uuid.nullable().optional(),
});

const SELECT_TASK = `
  SELECT t.id, t.account_id AS "accountId", a.display_name AS "accountName", t.contact_id AS "contactId",
    t.opportunity_id AS "opportunityId", op.name AS "opportunityName",
    t.title, t.due_at AS "dueAt", t.status, t.owner_user_id AS "ownerUserId", o.display_name AS "ownerName",
    t.completed_at AS "completedAt", t.completed_by AS "completedBy", cb.display_name AS "completedByName",
    t.created_by AS "createdBy", t.version, t.created_at AS "createdAt", t.updated_at AS "updatedAt"
  FROM tasks t JOIN accounts a ON a.id = t.account_id JOIN users o ON o.id = t.owner_user_id
  LEFT JOIN users cb ON cb.id = t.completed_by LEFT JOIN opportunities op ON op.id = t.opportunity_id`;

async function getTask(q: Queryable, ws: string, id: string, lock = false) {
  const r = await q.query(`${SELECT_TASK} WHERE t.workspace_id = $1 AND t.id = $2${lock ? ' FOR UPDATE OF t' : ''}`, [ws, id]);
  return r.rows[0] as (Record<string, unknown> & { id: string; ownerUserId: string; version: number; status: string }) | undefined;
}

async function lockAccount(q: Queryable, actor: Actor, accountId: string) {
  const r = await q.query(`SELECT id FROM accounts WHERE workspace_id = $1 AND id = $2 AND archived_at IS NULL`, [actor.workspaceId, accountId]);
  if (!r.rowCount) throw notFound('Account');
}

async function assertContactOnAccount(q: Queryable, actor: Actor, accountId: string, contactId: string | null | undefined) {
  if (!contactId) return;
  const r = await q.query(
    `SELECT 1 FROM contact_affiliations WHERE workspace_id = $1 AND account_id = $2 AND contact_id = $3`,
    [actor.workspaceId, accountId, contactId],
  );
  if (!r.rowCount) throw badRequest('That contact is not linked to this account');
}

async function assertOpportunityOnAccount(q: Queryable, actor: Actor, accountId: string, opportunityId: string | null | undefined) {
  if (!opportunityId) return;
  const r = await q.query(
    `SELECT 1 FROM opportunities WHERE workspace_id = $1 AND account_id = $2 AND id = $3 AND archived_at IS NULL`,
    [actor.workspaceId, accountId, opportunityId],
  );
  if (!r.rowCount) throw badRequest('That opportunity is not on this account');
}

async function insertTask(q: Queryable, actor: Actor, accountId: string, t: z.infer<typeof taskInput>) {
  const owner = t.ownerUserId ?? actor.userId;
  if (!can.createTask(actor, owner)) {
    throw forbidden(owner === actor.userId ? 'Your role cannot create tasks' : 'Only a sales manager or admin can assign a task to someone else');
  }
  await assertMemberUser(q, actor.workspaceId, owner);
  await assertContactOnAccount(q, actor, accountId, t.contactId);
  await assertOpportunityOnAccount(q, actor, accountId, t.opportunityId);
  const r = await q.query<{ id: string }>(
    `INSERT INTO tasks (workspace_id, account_id, contact_id, opportunity_id, title, due_at, owner_user_id, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [actor.workspaceId, accountId, t.contactId ?? null, t.opportunityId ?? null, t.title, t.dueAt, owner, actor.userId],
  );
  const task = await getTask(q, actor.workspaceId, r.rows[0]!.id);
  await recordAudit(q, actor, { entityType: 'task', entityId: task!.id, action: 'create', after: task });
  return task;
}

export function registerActivityRoutes(app: FastifyInstance, db: Db) {
  const ws = '/api/workspaces/:workspaceId';

  /**
   * The most common action after a call: a short attributed note plus an optional dated next step,
   * committed together so neither is lost.
   */
  app.post<{ Params: { workspaceId: string; id: string } }>(`${ws}/accounts/:id/log`, async (req, reply) => {
    const actor = await requireMember(db, req, req.params.workspaceId);
    if (!can.addNote(actor)) throw forbidden('Your role cannot log activity');
    const body = parse(z.object({
      note: z.string().trim().min(1, 'Write a short note').max(20000),
      contactId: uuid.nullable().optional(),
      opportunityId: uuid.nullable().optional(),
      sourceMessageRef: z.string().trim().max(2000).nullable().optional(),
      nextStep: taskInput.optional(),
    }), req.body);
    const accountId = parse(uuid, req.params.id);
    return withTx(db, async (tx) => {
      await lockAccount(tx, actor, accountId);
      await assertContactOnAccount(tx, actor, accountId, body.contactId);
      await assertOpportunityOnAccount(tx, actor, accountId, body.opportunityId);
      const n = await tx.query(
        `INSERT INTO notes (workspace_id, account_id, contact_id, opportunity_id, body, source_message_ref, author_user_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         RETURNING id, body, contact_id AS "contactId", opportunity_id AS "opportunityId", source_message_ref AS "sourceMessageRef", author_user_id AS "authorUserId", created_at AS "createdAt"`,
        [actor.workspaceId, accountId, body.contactId ?? null, body.opportunityId ?? null, body.note, body.sourceMessageRef ?? null, actor.userId],
      );
      await recordAudit(tx, actor, { entityType: 'note', entityId: n.rows[0].id, action: 'create', after: n.rows[0] });
      const task = body.nextStep
        ? await insertTask(tx, actor, accountId, {
          ...body.nextStep,
          contactId: body.nextStep.contactId ?? body.contactId,
          opportunityId: body.nextStep.opportunityId ?? body.opportunityId,
        })
        : null;
      return reply.code(201).send({ note: n.rows[0], task });
    });
  });

  app.post<{ Params: { workspaceId: string; id: string } }>(`${ws}/accounts/:id/tasks`, async (req, reply) => {
    const actor = await requireMember(db, req, req.params.workspaceId);
    const body = parse(taskInput, req.body);
    const accountId = parse(uuid, req.params.id);
    return withTx(db, async (tx) => {
      await lockAccount(tx, actor, accountId);
      return reply.code(201).send({ task: await insertTask(tx, actor, accountId, body) });
    });
  });

  app.patch<{ Params: { workspaceId: string; id: string } }>(`${ws}/tasks/:id`, async (req) => {
    const actor = await requireMember(db, req, req.params.workspaceId);
    const body = parse(z.object({
      version,
      status: z.enum(['open', 'completed', 'cancelled']).optional(),
      title: z.string().trim().min(1).max(500).optional(),
      dueAt: z.iso.datetime({ offset: true }).optional(),
      ownerUserId: uuid.optional(),
    }), req.body);
    return withTx(db, async (tx) => {
      const before = await getTask(tx, actor.workspaceId, parse(uuid, req.params.id), true);
      if (!before) throw notFound('Task');
      if (!can.updateTask(actor, before.ownerUserId)) throw forbidden('You can only update your own tasks');
      if (before.version !== body.version) {
        throw conflict('This task changed since you opened it. Review the latest version.', before);
      }
      if (body.ownerUserId && body.ownerUserId !== before.ownerUserId) {
        if (!can.createTask(actor, body.ownerUserId)) throw forbidden('Only a sales manager or admin can reassign a task');
        await assertMemberUser(tx, actor.workspaceId, body.ownerUserId);
      }
      const status = body.status ?? before.status;
      const completing = status === 'completed' && before.status !== 'completed';
      const reopening = status !== 'completed' && before.status === 'completed';
      await tx.query(
        `UPDATE tasks SET status = $3, title = COALESCE($4, title), due_at = COALESCE($5, due_at),
           owner_user_id = COALESCE($6, owner_user_id),
           completed_at = CASE WHEN $7 THEN now() WHEN $8 THEN NULL ELSE completed_at END,
           completed_by = CASE WHEN $7 THEN $9::uuid WHEN $8 THEN NULL ELSE completed_by END,
           version = version + 1, updated_at = now()
         WHERE workspace_id = $1 AND id = $2`,
        [actor.workspaceId, before.id, status, body.title ?? null, body.dueAt ?? null, body.ownerUserId ?? null,
         completing, reopening, actor.userId],
      );
      const after = await getTask(tx, actor.workspaceId, before.id);
      await recordAudit(tx, actor, {
        entityType: 'task', entityId: before.id, action: completing ? 'complete' : reopening ? 'reopen' : 'update', before, after,
      });
      return { task: after };
    });
  });

  /** Today: overdue and due tasks, upcoming work, and owned accounts with no next step. */
  app.get<{ Params: { workspaceId: string }; Querystring: { tz?: string } }>(`${ws}/today`, async (req) => {
    const actor = await requireMember(db, req, req.params.workspaceId);
    const tz = req.query.tz && /^[A-Za-z_]+(\/[A-Za-z0-9_+-]+)*$/.test(req.query.tz) ? req.query.tz : 'America/Toronto';
    const valid = await db.query(`SELECT 1 FROM pg_timezone_names WHERE name = $1`, [tz]);
    const zone = valid.rowCount ? tz : 'America/Toronto';
    const tasks = await db.query(
      `${SELECT_TASK},
         LATERAL (SELECT (date_trunc('day', now() AT TIME ZONE $3) + interval '1 day') AT TIME ZONE $3 AS end_of_today) d
       WHERE t.workspace_id = $1 AND t.owner_user_id = $2 AND t.status = 'open'
         AND t.due_at < d.end_of_today + interval '7 days'
       ORDER BY t.due_at`,
      [actor.workspaceId, actor.userId, zone],
    );
    const endOfToday = await db.query<{ e: Date }>(
      `SELECT (date_trunc('day', now() AT TIME ZONE $1) + interval '1 day') AT TIME ZONE $1 AS e`, [zone]);
    const end = endOfToday.rows[0]!.e.getTime();
    const now = Date.now();
    const rows = tasks.rows as { dueAt: Date }[];
    const noNextStep = await db.query(
      `SELECT a.id, a.display_name AS "displayName", a.prospecting_status AS "prospectingStatus"
         FROM accounts a
        WHERE a.workspace_id = $1 AND a.owner_user_id = $2 AND a.archived_at IS NULL
          AND a.prospecting_status IN ('ready_to_contact','contacted','engaged')
          AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.account_id = a.id AND t.status = 'open')
        ORDER BY a.display_name LIMIT 100`,
      [actor.workspaceId, actor.userId],
    );
    const oppsWithoutNextStep = await db.query(
      `SELECT o.id, o.name, o.stage, o.account_id AS "accountId", a.display_name AS "accountName"
         FROM opportunities o JOIN accounts a ON a.id = o.account_id
        WHERE o.workspace_id = $1 AND o.owner_user_id = $2 AND o.archived_at IS NULL
          AND o.stage NOT IN ('closed_won', 'closed_lost')
          AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.opportunity_id = o.id AND t.status = 'open')
        ORDER BY o.name LIMIT 100`,
      [actor.workspaceId, actor.userId],
    );
    const reviewRequests = await db.query(
      `SELECT o.id, o.name, o.stage, o.account_id AS "accountId", a.display_name AS "accountName", o.updated_at AS "updatedAt"
         FROM opportunities o JOIN accounts a ON a.id = o.account_id
        WHERE o.workspace_id = $1 AND o.solutions_engineer_user_id = $2 AND o.archived_at IS NULL
          AND o.feasibility_status = 'requested' AND o.stage NOT IN ('closed_won', 'closed_lost')
        ORDER BY o.updated_at LIMIT 100`,
      [actor.workspaceId, actor.userId],
    );
    return {
      timeZone: zone,
      opportunitiesWithoutNextStep: oppsWithoutNextStep.rows,
      technicalReviewRequests: reviewRequests.rows,
      overdue: rows.filter((t) => new Date(t.dueAt).getTime() < now),
      dueToday: rows.filter((t) => { const d = new Date(t.dueAt).getTime(); return d >= now && d < end; }),
      upcoming: rows.filter((t) => new Date(t.dueAt).getTime() >= end),
      accountsWithoutNextStep: noNextStep.rows,
    };
  });

  app.get<{ Params: { workspaceId: string; entityType: string; id: string } }>(`${ws}/history/:entityType/:id`, async (req) => {
    const actor = await requireMember(db, req, req.params.workspaceId);
    if (!can.readAudit(actor)) throw forbidden('Your role cannot view change history');
    const type = parse(z.enum(['account', 'contact', 'task', 'note', 'membership', 'opportunity', 'pilot', 'revenue_line', 'product_line']), req.params.entityType);
    const r = await db.query(
      `SELECT e.id, e.action, e.before, e.after, e.reason, e.created_at AS "createdAt",
              e.actor_user_id AS "actorUserId", u.display_name AS "actorName"
         FROM audit_events e JOIN users u ON u.id = e.actor_user_id
        WHERE e.workspace_id = $1 AND e.entity_type = $2 AND e.entity_id = $3 ORDER BY e.id`,
      [actor.workspaceId, type, parse(uuid, req.params.id)],
    );
    return { events: r.rows };
  });
}
