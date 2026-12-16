import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withTx, type Db, type Queryable } from '../db.js';
import { requireMember } from '../authz/context.js';
import { can, correctionReasonRequired } from '../authz/permissions.js';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { recordAudit } from '../lib/audit.js';
import { optionalText, parse, uuid, version } from '../lib/validate.js';
import { assertMemberUser } from './members.js';

const fields = {
  fullName: z.string().trim().min(1, 'Name is required').max(300),
  businessEmail: z.email().nullable().optional(),
  phone: z.string().trim().max(50).nullable().optional(),
  title: optionalText,
  relationshipContext: optionalText,
  ownerUserId: uuid.nullable().optional(),
  outreachBasis: optionalText,
  outreachBasisEvidence: optionalText,
  suppressed: z.boolean().optional(),
  suppressionReason: optionalText,
};
const createSchema = z.object({ ...fields, accountIds: z.array(uuid).min(1, 'Link the contact to at least one account').max(20) });
const patchSchema = z.object({
  ...Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, (v as z.ZodType).optional()])),
  version,
  reason: z.string().trim().min(3).max(1000).optional(),
}) as unknown as z.ZodType<Partial<z.infer<z.ZodObject<typeof fields>>> & { version: number; reason?: string }>;

const COLUMNS: Record<string, string> = {
  fullName: 'full_name', businessEmail: 'business_email', phone: 'phone', title: 'title',
  relationshipContext: 'relationship_context', ownerUserId: 'owner_user_id', outreachBasis: 'outreach_basis',
  outreachBasisEvidence: 'outreach_basis_evidence', suppressed: 'suppressed', suppressionReason: 'suppression_reason',
};

const SELECT = `
  SELECT c.id, c.full_name AS "fullName", c.business_email AS "businessEmail", c.phone, c.title,
    c.relationship_context AS "relationshipContext", c.owner_user_id AS "ownerUserId", o.display_name AS "ownerName",
    c.outreach_basis AS "outreachBasis", c.outreach_basis_evidence AS "outreachBasisEvidence",
    c.outreach_basis_reviewed_at AS "outreachBasisReviewedAt", rv.display_name AS "outreachBasisReviewedByName",
    c.suppressed, c.suppression_reason AS "suppressionReason", c.version, c.archived_at AS "archivedAt",
    c.created_at AS "createdAt", c.updated_at AS "updatedAt",
    COALESCE((SELECT json_agg(json_build_object('accountId', a.id, 'displayName', a.display_name, 'title', ca.title,
       'isCurrent', ca.is_current) ORDER BY a.display_name)
       FROM contact_affiliations ca JOIN accounts a ON a.id = ca.account_id WHERE ca.contact_id = c.id), '[]') AS affiliations
  FROM contacts c LEFT JOIN users o ON o.id = c.owner_user_id LEFT JOIN users rv ON rv.id = c.outreach_basis_reviewed_by`;

async function getContact(q: Queryable, ws: string, id: string, lock = false) {
  const r = await q.query(`${SELECT} WHERE c.workspace_id = $1 AND c.id = $2${lock ? ' FOR UPDATE OF c' : ''}`, [ws, id]);
  return r.rows[0] as (Record<string, unknown> & { id: string; ownerUserId: string | null; version: number; suppressed: boolean; suppressionReason: string | null }) | undefined;
}

export function registerContactRoutes(app: FastifyInstance, db: Db) {
  const base = '/api/workspaces/:workspaceId/contacts';

  app.get<{ Params: { workspaceId: string }; Querystring: { q?: string; accountId?: string } }>(base, async (req) => {
    const actor = await requireMember(db, req, req.params.workspaceId);
    const params: unknown[] = [actor.workspaceId];
    const where = ['c.workspace_id = $1', 'c.archived_at IS NULL'];
    if (req.query.q) {
      params.push(`%${req.query.q.toLowerCase()}%`);
      where.push(`(lower(c.full_name) LIKE $${params.length} OR lower(c.business_email::text) LIKE $${params.length})`);
    }
    if (req.query.accountId) {
      params.push(parse(uuid, req.query.accountId));
      where.push(`EXISTS (SELECT 1 FROM contact_affiliations ca WHERE ca.contact_id = c.id AND ca.account_id = $${params.length})`);
    }
    const r = await db.query(`${SELECT} WHERE ${where.join(' AND ')} ORDER BY c.full_name LIMIT 500`, params);
    return { contacts: r.rows };
  });

  app.get<{ Params: { workspaceId: string; id: string } }>(`${base}/:id`, async (req) => {
    const actor = await requireMember(db, req, req.params.workspaceId);
    const contact = await getContact(db, actor.workspaceId, parse(uuid, req.params.id));
    if (!contact) throw notFound('Contact');
    const sameEmail = contact.businessEmail
      ? (await db.query(`SELECT id, full_name AS "fullName" FROM contacts WHERE workspace_id = $1 AND business_email = $2 AND id <> $3`,
          [actor.workspaceId, contact.businessEmail, contact.id])).rows
      : [];
    return { contact, duplicateCandidates: sameEmail };
  });

  app.post<{ Params: { workspaceId: string } }>(base, async (req, reply) => {
    const actor = await requireMember(db, req, req.params.workspaceId);
    if (!can.createContact(actor)) throw forbidden('Your role cannot create contacts');
    const body = parse(createSchema, req.body);
    if (body.suppressed && !body.suppressionReason) throw badRequest('Give a suppression reason');
    const ownerUserId = body.ownerUserId === undefined ? actor.userId : body.ownerUserId;
    if (ownerUserId !== actor.userId && !can.reassignOwner(actor, null, ownerUserId)) {
      throw forbidden('Only a sales manager or admin can assign a contact to someone else');
    }
    return withTx(db, async (tx) => {
      if (ownerUserId) await assertMemberUser(tx, actor.workspaceId, ownerUserId);
      const accts = await tx.query(`SELECT id FROM accounts WHERE workspace_id = $1 AND id = ANY($2)`, [actor.workspaceId, body.accountIds]);
      if (accts.rowCount !== new Set(body.accountIds).size) throw badRequest('One or more accounts were not found');
      const ins = await tx.query<{ id: string }>(
        `INSERT INTO contacts (workspace_id, full_name, business_email, phone, title, relationship_context, owner_user_id,
           outreach_basis, outreach_basis_evidence, outreach_basis_reviewed_by, outreach_basis_reviewed_at,
           suppressed, suppression_reason, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING id`,
        [actor.workspaceId, body.fullName, body.businessEmail ?? null, body.phone ?? null, body.title ?? null,
         body.relationshipContext ?? null, ownerUserId, body.outreachBasis ?? null, body.outreachBasisEvidence ?? null,
         body.outreachBasis ? actor.userId : null, body.outreachBasis ? new Date() : null,
         body.suppressed ?? false, body.suppressionReason ?? null, actor.userId],
      );
      const id = ins.rows[0]!.id;
      for (const accountId of new Set(body.accountIds)) {
        await tx.query(`INSERT INTO contact_affiliations (workspace_id, contact_id, account_id, title) VALUES ($1,$2,$3,$4)`,
          [actor.workspaceId, id, accountId, body.title ?? null]);
      }
      const contact = await getContact(tx, actor.workspaceId, id);
      const dupes = body.businessEmail
        ? (await tx.query(`SELECT id, full_name AS "fullName" FROM contacts WHERE workspace_id = $1 AND business_email = $2 AND id <> $3`,
            [actor.workspaceId, body.businessEmail, id])).rows
        : [];
      await recordAudit(tx, actor, { entityType: 'contact', entityId: id, action: 'create', after: contact });
      return reply.code(201).send({ contact, duplicateCandidates: dupes });
    });
  });

  app.patch<{ Params: { workspaceId: string; id: string } }>(`${base}/:id`, async (req) => {
    const actor = await requireMember(db, req, req.params.workspaceId);
    const body = parse(patchSchema, req.body);
    return withTx(db, async (tx) => {
      const before = await getContact(tx, actor.workspaceId, parse(uuid, req.params.id), true);
      if (!before) throw notFound('Contact');
      // Anyone who can add notes may suppress (opt-out must never be blocked); other edits follow ownership.
      const onlySuppressing = Object.keys(body).every((k) => ['suppressed', 'suppressionReason', 'version', 'reason'].includes(k)) && body.suppressed === true;
      if (!(onlySuppressing && can.addNote(actor)) && !can.editRecord(actor, before.ownerUserId)) {
        throw forbidden('You can only edit contacts assigned to you. Ask a sales manager to reassign it.');
      }
      if (before.version !== body.version) {
        throw conflict('Someone else saved this contact after you opened it. Review their changes, then reapply yours.', before);
      }
      if (body.ownerUserId !== undefined && body.ownerUserId !== before.ownerUserId) {
        if (!can.reassignOwner(actor, before.ownerUserId, body.ownerUserId)) throw forbidden('Only a sales manager or admin can reassign a contact');
        if (body.ownerUserId) await assertMemberUser(tx, actor.workspaceId, body.ownerUserId);
      }
      if (!onlySuppressing && correctionReasonRequired(actor, before.ownerUserId) && !body.reason) {
        throw badRequest('Give a reason when correcting a record owned by someone else', [{ field: 'reason', message: 'Required' }]);
      }
      const suppressed = body.suppressed ?? before.suppressed;
      const reasonAfter = body.suppressionReason !== undefined ? body.suppressionReason : before.suppressionReason;
      if (suppressed && !reasonAfter) throw badRequest('Give a suppression reason');
      const sets: string[] = [];
      const params: unknown[] = [actor.workspaceId, before.id];
      for (const [key, col] of Object.entries(COLUMNS)) {
        const v = (body as Record<string, unknown>)[key];
        if (v === undefined) continue;
        params.push(v);
        sets.push(`${col} = $${params.length}`);
      }
      if (body.outreachBasis !== undefined) {
        params.push(body.outreachBasis ? actor.userId : null);
        sets.push(`outreach_basis_reviewed_by = $${params.length}`, `outreach_basis_reviewed_at = ${body.outreachBasis ? 'now()' : 'NULL'}`);
      }
      await tx.query(`UPDATE contacts SET ${[...sets, 'version = version + 1', 'updated_at = now()'].join(', ')} WHERE workspace_id = $1 AND id = $2`, params);
      const after = await getContact(tx, actor.workspaceId, before.id);
      await recordAudit(tx, actor, { entityType: 'contact', entityId: before.id, action: 'update', before, after, reason: body.reason });
      return { contact: after };
    });
  });

  app.post<{ Params: { workspaceId: string; id: string } }>(`${base}/:id/affiliations`, async (req, reply) => {
    const actor = await requireMember(db, req, req.params.workspaceId);
    const body = parse(z.object({ accountId: uuid, title: optionalText }), req.body);
    return withTx(db, async (tx) => {
      const c = await getContact(tx, actor.workspaceId, parse(uuid, req.params.id), true);
      if (!c) throw notFound('Contact');
      if (!can.editRecord(actor, c.ownerUserId)) throw forbidden('You can only change affiliations on contacts assigned to you');
      const a = await tx.query(`SELECT 1 FROM accounts WHERE workspace_id = $1 AND id = $2`, [actor.workspaceId, body.accountId]);
      if (!a.rowCount) throw notFound('Account');
      await tx.query(
        `INSERT INTO contact_affiliations (workspace_id, contact_id, account_id, title) VALUES ($1,$2,$3,$4)
         ON CONFLICT (contact_id, account_id) DO UPDATE SET title = EXCLUDED.title, is_current = true`,
        [actor.workspaceId, c.id, body.accountId, body.title ?? null],
      );
      await tx.query(`UPDATE contacts SET version = version + 1, updated_at = now() WHERE id = $1`, [c.id]);
      const after = await getContact(tx, actor.workspaceId, c.id);
      await recordAudit(tx, actor, { entityType: 'contact', entityId: c.id, action: 'affiliate', before: c, after });
      return reply.code(201).send({ contact: after });
    });
  });
}
