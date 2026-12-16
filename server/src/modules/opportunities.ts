import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withTx, type Db, type Queryable } from '../db.js';
import { requireMember } from '../authz/context.js';
import { can, correctionReasonRequired, type Actor } from '../authz/permissions.js';
import { badRequest, conflict, forbidden, HttpError, notFound } from '../lib/errors.js';
import { recordAudit } from '../lib/audit.js';
import { optionalText, parse, uuid, version } from '../lib/validate.js';
import { assertMemberUser } from './members.js';
import {
  CLOSED_STAGES, CURRENCIES, missingForStage, newGapsFromEdit, STAGES,
  type OpportunityFacts, type Requirement, type Stage,
} from '../domain/pipeline.js';

export const money = z.number().int('Use whole cents').min(0).max(900_000_000_000_000).nullable();
const isoDate = z.iso.date().nullable().optional();
const reason = z.string().trim().min(3).max(1000).optional();

const COMMERCIAL = {
  name: z.string().trim().min(1, 'Name the opportunity').max(300),
  parentOpportunityId: uuid.nullable().optional(),
  workflow: optionalText,
  ownerUserId: uuid.nullable().optional(),
  solutionsEngineerUserId: uuid.nullable().optional(),
  productLines: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
  expectedArrMinor: money.optional(),
  currency: z.enum(CURRENCIES).optional(),
  valueBasis: z.enum(['estimate', 'buyer_confirmed', 'priced_proposal']).nullable().optional(),
  targetDecisionDate: isoDate,
  confirmedProblem: optionalText,
  currentCost: optionalText,
  currentCostBasis: z.enum(['buyer_reported', 'greyhaven_estimate', 'mixed', 'unknown']).optional(),
  incumbentTools: optionalText,
  gapToAddress: optionalText,
  buyingPath: optionalText,
  approvalCriteria: optionalText,
  blockers: optionalText,
  scope: optionalText,
  proposalRef: optionalText,
  signedAgreementRef: optionalText,
  lossReason: optionalText,
  revisitDate: isoDate,
  stage: z.enum(STAGES).optional(),
};
const TECHNICAL = {
  systemsAndData: optionalText,
  constraints: optionalText,
  feasibilityStatus: z.enum(['not_requested', 'requested', 'feasible', 'feasible_with_conditions', 'not_feasible']).optional(),
  feasibilityNotes: optionalText,
  deliveryEffort: optionalText,
  openUnknowns: optionalText,
};
const TECHNICAL_KEYS = Object.keys(TECHNICAL);
const VERDICTS = ['feasible', 'feasible_with_conditions', 'not_feasible'];

const nextStepSchema = z.object({
  title: z.string().trim().min(1, 'Describe the next step').max(500),
  dueAt: z.iso.datetime({ offset: true }),
  ownerUserId: uuid.optional(),
});
const createSchema = z.object({
  accountId: uuid,
  ...COMMERCIAL,
  ...TECHNICAL,
  stage: z.literal('discovery').optional(),
  nextStep: nextStepSchema.optional(),
});
const patchSchema = z.object({
  ...Object.fromEntries(Object.entries({ ...COMMERCIAL, ...TECHNICAL }).map(([k, v]) => [k, (v as z.ZodType).optional()])),
  version,
  reason,
}) as unknown as z.ZodType<Partial<z.infer<typeof createSchema>> & { stage?: Stage; version: number; reason?: string }>;

const COLUMNS: Record<string, string> = {
  name: 'name', parentOpportunityId: 'parent_opportunity_id', workflow: 'workflow', ownerUserId: 'owner_user_id',
  solutionsEngineerUserId: 'solutions_engineer_user_id', productLines: 'product_lines', expectedArrMinor: 'expected_arr_minor',
  currency: 'currency', valueBasis: 'value_basis', targetDecisionDate: 'target_decision_date',
  confirmedProblem: 'confirmed_problem', currentCost: 'current_cost', currentCostBasis: 'current_cost_basis',
  incumbentTools: 'incumbent_tools', gapToAddress: 'gap_to_address', buyingPath: 'buying_path',
  approvalCriteria: 'approval_criteria', blockers: 'blockers', scope: 'scope', proposalRef: 'proposal_ref',
  signedAgreementRef: 'signed_agreement_ref', lossReason: 'loss_reason', revisitDate: 'revisit_date',
  systemsAndData: 'systems_and_data', constraints: 'constraints', feasibilityStatus: 'feasibility_status',
  feasibilityNotes: 'feasibility_notes', deliveryEffort: 'delivery_effort', openUnknowns: 'open_unknowns',
  stage: 'stage',
};

export const SELECT_OPPORTUNITY = `
  SELECT o.id, o.workspace_id AS "workspaceId", o.account_id AS "accountId", a.display_name AS "accountName",
    o.parent_opportunity_id AS "parentOpportunityId", po.name AS "parentOpportunityName",
    o.name, o.workflow, o.owner_user_id AS "ownerUserId", ou.display_name AS "ownerName",
    o.solutions_engineer_user_id AS "solutionsEngineerUserId", se.display_name AS "solutionsEngineerName",
    o.stage, o.stage_entered_at AS "stageEnteredAt", o.product_lines AS "productLines",
    o.expected_arr_minor AS "expectedArrMinor", o.currency, o.value_basis AS "valueBasis",
    o.target_decision_date::text AS "targetDecisionDate",
    o.confirmed_problem AS "confirmedProblem", o.current_cost AS "currentCost", o.current_cost_basis AS "currentCostBasis",
    o.incumbent_tools AS "incumbentTools", o.gap_to_address AS "gapToAddress", o.buying_path AS "buyingPath",
    o.approval_criteria AS "approvalCriteria", o.blockers,
    o.systems_and_data AS "systemsAndData", o.constraints, o.feasibility_status AS "feasibilityStatus",
    o.feasibility_notes AS "feasibilityNotes", o.delivery_effort AS "deliveryEffort", o.open_unknowns AS "openUnknowns",
    o.feasibility_reviewed_by AS "feasibilityReviewedBy", fr.display_name AS "feasibilityReviewedByName",
    o.feasibility_reviewed_at AS "feasibilityReviewedAt",
    o.scope, o.proposal_ref AS "proposalRef", o.signed_agreement_ref AS "signedAgreementRef",
    o.loss_reason AS "lossReason", o.revisit_date::text AS "revisitDate", o.closed_at AS "closedAt",
    o.version, o.archived_at AS "archivedAt", o.created_by AS "createdBy", o.created_at AS "createdAt", o.updated_at AS "updatedAt",
    EXISTS (SELECT 1 FROM tasks t WHERE t.opportunity_id = o.id AND t.status = 'open') AS "hasOpenNextStep",
    (SELECT min(t.due_at) FROM tasks t WHERE t.opportunity_id = o.id AND t.status = 'open') AS "nextStepDueAt",
    (SELECT t.title FROM tasks t WHERE t.opportunity_id = o.id AND t.status = 'open' ORDER BY t.due_at LIMIT 1) AS "nextStepTitle",
    EXISTS (SELECT 1 FROM opportunity_contacts oc WHERE oc.opportunity_id = o.id AND oc.role = 'business_owner') AS "hasBusinessOwner",
    (SELECT count(*)::int FROM revenue_lines r WHERE r.opportunity_id = o.id AND r.status = 'signed') AS "signedRevenueLineCount"
  FROM opportunities o
  JOIN accounts a ON a.id = o.account_id
  LEFT JOIN opportunities po ON po.id = o.parent_opportunity_id
  LEFT JOIN users ou ON ou.id = o.owner_user_id
  LEFT JOIN users se ON se.id = o.solutions_engineer_user_id
  LEFT JOIN users fr ON fr.id = o.feasibility_reviewed_by`;

export type OpportunityRow = Record<string, unknown> & OpportunityFacts & {
  id: string; stage: Stage; version: number; solutionsEngineerUserId: string | null; closedAt: string | null;
};

export async function getOpportunity(q: Queryable, ws: string, id: string, lock = false): Promise<OpportunityRow | undefined> {
  const r = await q.query(`${SELECT_OPPORTUNITY} WHERE o.workspace_id = $1 AND o.id = $2${lock ? ' FOR UPDATE OF o' : ''}`, [ws, id]);
  return r.rows[0];
}

export function factsOf(o: OpportunityRow): OpportunityFacts {
  return {
    accountId: o.accountId, workflow: o.workflow, ownerUserId: o.ownerUserId, hasOpenNextStep: o.hasOpenNextStep,
    hasBusinessOwner: o.hasBusinessOwner, confirmedProblem: o.confirmedProblem, buyingPath: o.buyingPath,
    feasibilityStatus: o.feasibilityStatus, scope: o.scope, targetDecisionDate: o.targetDecisionDate,
    proposalRef: o.proposalRef, signedAgreementRef: o.signedAgreementRef,
    signedRevenueLineCount: o.signedRevenueLineCount, lossReason: o.lossReason,
  };
}

export const stageBlocked = (stage: Stage, missing: Requirement[], changing: boolean) =>
  new HttpError(
    422, 'stage_requirements',
    changing
      ? `This opportunity cannot move to ${stage.replace('_', ' ')} yet.`
      : `That change would remove evidence the ${stage.replace('_', ' ')} stage needs.`,
    missing,
  );

/**
 * Re-checks an opportunity after a change to something it depends on (a contact link, a revenue line).
 * The change is rejected, and its transaction rolled back, if it removes evidence the current stage needs.
 */
export async function assertStageStillHolds(q: Queryable, ws: string, oppId: string, before: OpportunityFacts) {
  const after = await getOpportunity(q, ws, oppId);
  const gaps = newGapsFromEdit(after!.stage, before, factsOf(after!));
  if (gaps.length) throw stageBlocked(after!.stage, gaps, false);
}

export async function lockOpportunityForEdit(q: Queryable, actor: Actor, id: string, check: (o: OpportunityRow) => boolean, msg: string) {
  const o = await getOpportunity(q, actor.workspaceId, parse(uuid, id), true);
  if (!o || o.archivedAt) throw notFound('Opportunity');
  if (!check(o)) throw forbidden(msg);
  return o;
}

async function assertProductLines(q: Queryable, ws: string, keys: string[] | undefined) {
  if (!keys?.length) return;
  const r = await q.query<{ key: string }>(`SELECT key FROM product_lines WHERE workspace_id = $1 AND active AND key = ANY($2)`, [ws, keys]);
  const known = new Set(r.rows.map((x) => x.key));
  const unknown = keys.filter((k) => !known.has(k));
  if (unknown.length) throw badRequest(`Unknown product line: ${unknown.join(', ')}. An admin can add it in Settings.`);
}

async function assertParentOpp(q: Queryable, ws: string, parentId: string | null | undefined, selfId?: string) {
  if (!parentId) return;
  if (parentId === selfId) throw badRequest('An opportunity cannot be its own parent');
  const r = await q.query(`SELECT 1 FROM opportunities WHERE workspace_id = $1 AND id = $2`, [ws, parentId]);
  if (!r.rowCount) throw badRequest('Linked opportunity not found in this workspace');
}

/** Value and basis travel together: a known value says whether it is an estimate; unknown has no basis. */
function resolveValue(body: { expectedArrMinor?: number | null; valueBasis?: string | null }, before?: Record<string, unknown>) {
  const value = body.expectedArrMinor !== undefined ? body.expectedArrMinor : (before?.expectedArrMinor as number | null | undefined) ?? null;
  let basis = body.valueBasis !== undefined ? body.valueBasis : (before?.valueBasis as string | null | undefined) ?? null;
  if (value === null) basis = null;
  else if (!basis) {
    throw badRequest('Say whether the expected value is an estimate, buyer-confirmed or from a priced proposal',
      [{ field: 'valueBasis', message: 'Required when a value is entered' }]);
  }
  return { value, basis };
}

export function registerOpportunityRoutes(app: FastifyInstance, db: Db) {
  const ws = '/api/workspaces/:workspaceId';
  const base = `${ws}/opportunities`;

  app.get<{ Params: { workspaceId: string }; Querystring: { q?: string; stage?: string; owner?: string; accountId?: string; productLine?: string; open?: string } }>(
    base,
    async (req) => {
      const actor = await requireMember(db, req, req.params.workspaceId);
      if (!can.readSharedRecords(actor)) throw forbidden('You cannot view opportunities');
      const { q, stage, owner, accountId, productLine, open } = req.query;
      const params: unknown[] = [actor.workspaceId];
      const where = ['o.workspace_id = $1', 'o.archived_at IS NULL'];
      if (q) { params.push(`%${q.toLowerCase()}%`); where.push(`(lower(o.name) LIKE $${params.length} OR lower(a.display_name) LIKE $${params.length})`); }
      if (stage) { params.push(parse(z.enum(STAGES), stage)); where.push(`o.stage = $${params.length}`); }
      if (open === 'true') where.push(`o.stage NOT IN ('closed_won','closed_lost')`);
      if (owner === 'me') { params.push(actor.userId); where.push(`(o.owner_user_id = $${params.length} OR o.solutions_engineer_user_id = $${params.length})`); }
      if (accountId) { params.push(parse(uuid, accountId)); where.push(`o.account_id = $${params.length}`); }
      if (productLine) { params.push(productLine); where.push(`$${params.length} = ANY(o.product_lines)`); }
      const r = await db.query(`${SELECT_OPPORTUNITY} WHERE ${where.join(' AND ')} ORDER BY o.stage, o.target_decision_date NULLS LAST, o.name LIMIT 1000`, params);
      return { opportunities: r.rows };
    },
  );

  app.get<{ Params: { workspaceId: string; id: string } }>(`${base}/:id`, async (req) => {
    const actor = await requireMember(db, req, req.params.workspaceId);
    const o = await getOpportunity(db, actor.workspaceId, parse(uuid, req.params.id));
    if (!o) throw notFound('Opportunity');
    const [contacts, pilots, lines, tasks, notes, followOns] = await Promise.all([
      db.query(`SELECT oc.id, oc.contact_id AS "contactId", c.full_name AS "fullName", c.title, oc.role, oc.note, c.suppressed
                  FROM opportunity_contacts oc JOIN contacts c ON c.id = oc.contact_id
                 WHERE oc.workspace_id = $1 AND oc.opportunity_id = $2 ORDER BY oc.role, c.full_name`, [actor.workspaceId, o.id]),
      db.query(`${SELECT_PILOT} WHERE p.workspace_id = $1 AND p.opportunity_id = $2 ORDER BY p.created_at`, [actor.workspaceId, o.id]),
      db.query(`${SELECT_REVENUE_LINE} WHERE r.workspace_id = $1 AND r.opportunity_id = $2 ORDER BY r.kind, r.created_at`, [actor.workspaceId, o.id]),
      db.query(`SELECT t.id, t.title, t.due_at AS "dueAt", t.status, t.owner_user_id AS "ownerUserId", u.display_name AS "ownerName",
                  t.completed_at AS "completedAt", cb.display_name AS "completedByName", t.version
                  FROM tasks t JOIN users u ON u.id = t.owner_user_id LEFT JOIN users cb ON cb.id = t.completed_by
                 WHERE t.workspace_id = $1 AND t.opportunity_id = $2 ORDER BY (t.status = 'open') DESC, t.due_at`, [actor.workspaceId, o.id]),
      db.query(`SELECT n.id, n.body, n.source_message_ref AS "sourceMessageRef", u.display_name AS "authorName", n.created_at AS "createdAt"
                  FROM notes n JOIN users u ON u.id = n.author_user_id
                 WHERE n.workspace_id = $1 AND n.opportunity_id = $2 ORDER BY n.created_at DESC LIMIT 200`, [actor.workspaceId, o.id]),
      db.query(`SELECT id, name, stage FROM opportunities WHERE workspace_id = $1 AND parent_opportunity_id = $2 ORDER BY created_at`, [actor.workspaceId, o.id]),
    ]);
    return {
      opportunity: o, facts: factsOf(o), contacts: contacts.rows, pilots: pilots.rows, revenueLines: lines.rows,
      tasks: tasks.rows, notes: notes.rows, followOns: followOns.rows,
    };
  });

  app.post<{ Params: { workspaceId: string } }>(base, async (req, reply) => {
    const actor = await requireMember(db, req, req.params.workspaceId);
    if (!can.createOpportunity(actor)) throw forbidden('Your role cannot create opportunities');
    const body = parse(createSchema, req.body);
    const ownerUserId = body.ownerUserId === undefined ? actor.userId : body.ownerUserId;
    if (ownerUserId !== actor.userId && !can.reassignOwner(actor, null, ownerUserId)) {
      throw forbidden('Only a sales manager or admin can assign an opportunity to someone else');
    }
    if (body.feasibilityStatus && VERDICTS.includes(body.feasibilityStatus)) {
      throw forbidden('Only the assigned solutions engineer or an admin can record a feasibility verdict');
    }
    const { value, basis } = resolveValue(body);
    const result = await withTx(db, async (tx) => {
      const acct = await tx.query(`SELECT id FROM accounts WHERE workspace_id = $1 AND id = $2 AND archived_at IS NULL FOR UPDATE`, [actor.workspaceId, body.accountId]);
      if (!acct.rowCount) throw notFound('Account');
      if (ownerUserId) await assertMemberUser(tx, actor.workspaceId, ownerUserId);
      if (body.solutionsEngineerUserId) await assertMemberUser(tx, actor.workspaceId, body.solutionsEngineerUserId);
      await assertProductLines(tx, actor.workspaceId, body.productLines);
      await assertParentOpp(tx, actor.workspaceId, body.parentOpportunityId);
      const cols = ['workspace_id', 'account_id', 'owner_user_id', 'expected_arr_minor', 'value_basis', 'created_by'];
      const vals: unknown[] = [actor.workspaceId, body.accountId, ownerUserId, value, basis, actor.userId];
      for (const [key, col] of Object.entries(COLUMNS)) {
        const v = (body as Record<string, unknown>)[key];
        if (v === undefined || cols.includes(col) || key === 'stage') continue;
        cols.push(col); vals.push(v);
      }
      const ins = await tx.query<{ id: string }>(
        `INSERT INTO opportunities (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`, vals);
      const id = ins.rows[0]!.id;
      if (body.nextStep) {
        const owner = body.nextStep.ownerUserId ?? actor.userId;
        if (!can.createTask(actor, owner)) throw forbidden('Only a sales manager or admin can assign a task to someone else');
        await assertMemberUser(tx, actor.workspaceId, owner);
        const t = await tx.query<{ id: string }>(
          `INSERT INTO tasks (workspace_id, account_id, opportunity_id, title, due_at, owner_user_id, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
          [actor.workspaceId, body.accountId, id, body.nextStep.title, body.nextStep.dueAt, owner, actor.userId]);
        await recordAudit(tx, actor, { entityType: 'task', entityId: t.rows[0]!.id, action: 'create', after: { ...body.nextStep, opportunityId: id } });
      }
      const o = (await getOpportunity(tx, actor.workspaceId, id))!;
      const missing = missingForStage('discovery', factsOf(o));
      if (missing.length) throw stageBlocked('discovery', missing, true);
      await recordAudit(tx, actor, { entityType: 'opportunity', entityId: id, action: 'create', after: o });
      return { opportunity: o, facts: factsOf(o) };
    });
    return reply.code(201).send(result);
  });

  app.patch<{ Params: { workspaceId: string; id: string } }>(`${base}/:id`, async (req) => {
    const actor = await requireMember(db, req, req.params.workspaceId);
    const body = parse(patchSchema, req.body);
    return withTx(db, async (tx) => {
      const before = await getOpportunity(tx, actor.workspaceId, parse(uuid, req.params.id), true);
      if (!before || before.archivedAt) throw notFound('Opportunity');
      const changed = Object.keys(COLUMNS).filter((k) => {
        const v = (body as Record<string, unknown>)[k];
        return v !== undefined && JSON.stringify(v) !== JSON.stringify(before[k]);
      });
      const commercialChange = changed.some((k) => !TECHNICAL_KEYS.includes(k));
      const technicalChange = changed.some((k) => TECHNICAL_KEYS.includes(k));
      if (commercialChange && !can.editOpportunity(actor, before)) {
        throw forbidden('You can only edit opportunities assigned to you. Ask a sales manager to reassign it.');
      }
      if (technicalChange && !can.editTechnicalReview(actor, before)) {
        throw forbidden('Only the owner, a manager or the assigned solutions engineer can edit the technical review');
      }
      if (before.version !== body.version) {
        throw conflict('Someone else saved this opportunity after you opened it. Review their changes, then reapply yours.', before);
      }
      const verdictChange = changed.includes('feasibilityStatus') && VERDICTS.includes(body.feasibilityStatus!);
      if (verdictChange && !can.recordFeasibilityVerdict(actor, before)) {
        throw forbidden('Only the assigned solutions engineer or an admin can record a feasibility verdict');
      }
      if (changed.includes('ownerUserId')) {
        if (!can.reassignOwner(actor, before.ownerUserId, body.ownerUserId ?? null)) throw forbidden('Only a sales manager or admin can reassign an opportunity');
        if (body.ownerUserId) await assertMemberUser(tx, actor.workspaceId, body.ownerUserId);
      }
      if (changed.includes('solutionsEngineerUserId') && body.solutionsEngineerUserId) {
        await assertMemberUser(tx, actor.workspaceId, body.solutionsEngineerUserId);
      }
      const newStage = body.stage ?? before.stage;
      const stageChange = newStage !== before.stage;
      const reopening = CLOSED_STAGES.includes(before.stage) && stageChange;
      if (reopening && !can.reopenOpportunity(actor)) throw forbidden('Only a sales manager or admin can reopen a closed opportunity');
      if ((reopening || (commercialChange && correctionReasonRequired(actor, before.ownerUserId))) && !body.reason) {
        throw badRequest(reopening ? 'Give a reason for reopening a closed opportunity' : 'Give a reason when correcting a record owned by someone else',
          [{ field: 'reason', message: 'Required' }]);
      }
      await assertProductLines(tx, actor.workspaceId, changed.includes('productLines') ? body.productLines : undefined);
      await assertParentOpp(tx, actor.workspaceId, body.parentOpportunityId, before.id);
      const { value, basis } = resolveValue(body, before);

      if (newStage === 'closed_lost') {
        // Checked before the UPDATE because the table also enforces it with a CHECK constraint.
        const lossReason = body.lossReason !== undefined ? body.lossReason : before.lossReason;
        const missing = missingForStage('closed_lost', { ...factsOf(before), lossReason: lossReason ?? null });
        if (missing.length) throw stageBlocked(newStage, missing, stageChange);
      }

      const sets: string[] = [];
      const params: unknown[] = [actor.workspaceId, before.id];
      const set = (col: string, v: unknown) => { params.push(v); sets.push(`${col} = $${params.length}`); };
      for (const k of changed) if (k !== 'expectedArrMinor' && k !== 'valueBasis') set(COLUMNS[k]!, (body as Record<string, unknown>)[k]);
      set('expected_arr_minor', value);
      set('value_basis', basis);
      if (stageChange) {
        sets.push('stage_entered_at = now()');
        sets.push(CLOSED_STAGES.includes(newStage) ? 'closed_at = now()' : 'closed_at = NULL');
      }
      if (verdictChange) { set('feasibility_reviewed_by', actor.userId); sets.push('feasibility_reviewed_at = now()'); }
      await tx.query(`UPDATE opportunities SET ${[...sets, 'version = version + 1', 'updated_at = now()'].join(', ')}
                       WHERE workspace_id = $1 AND id = $2`, params);
      const after = (await getOpportunity(tx, actor.workspaceId, before.id))!;
      const missing = stageChange
        ? missingForStage(newStage, factsOf(after))
        : newGapsFromEdit(newStage, factsOf(before), factsOf(after));
      if (missing.length) throw stageBlocked(newStage, missing, stageChange);
      await recordAudit(tx, actor, {
        entityType: 'opportunity', entityId: before.id, action: stageChange ? 'stage_change' : 'update', before, after, reason: body.reason,
      });
      return { opportunity: after, facts: factsOf(after) };
    });
  });

  // ---- Buying committee: per-opportunity roles for account contacts
  app.post<{ Params: { workspaceId: string; id: string } }>(`${base}/:id/contacts`, async (req, reply) => {
    const actor = await requireMember(db, req, req.params.workspaceId);
    const body = parse(z.object({
      contactId: uuid,
      role: z.enum(['business_owner', 'economic_buyer', 'champion', 'technical_evaluator', 'security_reviewer', 'procurement', 'legal', 'end_user', 'influencer', 'other']),
      note: optionalText,
    }), req.body);
    return withTx(db, async (tx) => {
      const o = await lockOpportunityForEdit(tx, actor, req.params.id, (x) => can.editOpportunity(actor, x), 'You can only change the buying committee on opportunities assigned to you');
      const aff = await tx.query(`SELECT 1 FROM contact_affiliations WHERE workspace_id = $1 AND account_id = $2 AND contact_id = $3`,
        [actor.workspaceId, o.accountId, body.contactId]);
      if (!aff.rowCount) throw badRequest('Link that contact to the account first');
      const r = await tx.query(
        `INSERT INTO opportunity_contacts (workspace_id, opportunity_id, contact_id, role, note, created_by)
         VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (opportunity_id, contact_id, role) DO NOTHING RETURNING id`,
        [actor.workspaceId, o.id, body.contactId, body.role, body.note ?? null, actor.userId]);
      if (!r.rowCount) throw badRequest('That contact already has this role on the opportunity');
      await recordAudit(tx, actor, { entityType: 'opportunity', entityId: o.id, action: 'add_contact', after: { linkId: r.rows[0].id, ...body } });
      return reply.code(201).send({ id: r.rows[0].id });
    });
  });

  app.delete<{ Params: { workspaceId: string; id: string; linkId: string } }>(`${base}/:id/contacts/:linkId`, async (req) => {
    const actor = await requireMember(db, req, req.params.workspaceId);
    return withTx(db, async (tx) => {
      const o = await lockOpportunityForEdit(tx, actor, req.params.id, (x) => can.editOpportunity(actor, x), 'You can only change the buying committee on opportunities assigned to you');
      const del = await tx.query(`DELETE FROM opportunity_contacts WHERE workspace_id = $1 AND opportunity_id = $2 AND id = $3 RETURNING contact_id AS "contactId", role`,
        [actor.workspaceId, o.id, parse(uuid, req.params.linkId)]);
      if (!del.rowCount) throw notFound('Buying committee entry');
      await assertStageStillHolds(tx, actor.workspaceId, o.id, factsOf(o));
      await recordAudit(tx, actor, { entityType: 'opportunity', entityId: o.id, action: 'remove_contact', before: del.rows[0] });
      return { ok: true };
    });
  });

  // ---- Product lines (configurable, admin-managed)
  app.get<{ Params: { workspaceId: string } }>(`${ws}/product-lines`, async (req) => {
    const actor = await requireMember(db, req, req.params.workspaceId);
    const r = await db.query(`SELECT id, key, label, active, version FROM product_lines WHERE workspace_id = $1 ORDER BY label`, [actor.workspaceId]);
    return { productLines: r.rows };
  });
  app.post<{ Params: { workspaceId: string } }>(`${ws}/product-lines`, async (req, reply) => {
    const actor = await requireMember(db, req, req.params.workspaceId);
    if (!can.manageProductLines(actor)) throw forbidden('Only an admin can configure product lines');
    const body = parse(z.object({ key: z.string().regex(/^[a-z0-9_]{1,60}$/, 'Use lowercase letters, digits and underscores'), label: z.string().trim().min(1).max(200) }), req.body);
    return withTx(db, async (tx) => {
      const r = await tx.query(`INSERT INTO product_lines (workspace_id, key, label) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING
                                RETURNING id, key, label, active, version`, [actor.workspaceId, body.key, body.label]);
      if (!r.rowCount) throw badRequest('That key is already used');
      await recordAudit(tx, actor, { entityType: 'product_line', entityId: r.rows[0].id, action: 'create', after: r.rows[0] });
      return reply.code(201).send({ productLine: r.rows[0] });
    });
  });
  app.patch<{ Params: { workspaceId: string; id: string } }>(`${ws}/product-lines/:id`, async (req) => {
    const actor = await requireMember(db, req, req.params.workspaceId);
    if (!can.manageProductLines(actor)) throw forbidden('Only an admin can configure product lines');
    const body = parse(z.object({ version, label: z.string().trim().min(1).max(200).optional(), active: z.boolean().optional() }), req.body);
    return withTx(db, async (tx) => {
      const cur = await tx.query(`SELECT id, key, label, active, version FROM product_lines WHERE workspace_id = $1 AND id = $2 FOR UPDATE`,
        [actor.workspaceId, parse(uuid, req.params.id)]);
      const before = cur.rows[0];
      if (!before) throw notFound('Product line');
      if (before.version !== body.version) throw conflict('This product line changed since you opened it', before);
      const r = await tx.query(`UPDATE product_lines SET label = COALESCE($3, label), active = COALESCE($4, active), version = version + 1
                                 WHERE id = $2 AND workspace_id = $1 RETURNING id, key, label, active, version`,
        [actor.workspaceId, before.id, body.label ?? null, body.active ?? null]);
      await recordAudit(tx, actor, { entityType: 'product_line', entityId: before.id, action: 'update', before, after: r.rows[0] });
      return { productLine: r.rows[0] };
    });
  });
}

// Shared SELECTs used by the opportunity record (defined here to keep one import surface).
export const SELECT_PILOT = `
  SELECT p.id, p.opportunity_id AS "opportunityId", p.name, p.status, p.sponsor_contact_id AS "sponsorContactId",
    sc.full_name AS "sponsorName", p.scope, p.baseline, p.success_metric AS "successMetric", p.target,
    p.acceptance_criteria AS "acceptanceCriteria", p.start_date::text AS "startDate", p.end_date::text AS "endDate",
    p.decision_date::text AS "decisionDate", p.results, p.version, p.created_at AS "createdAt", p.updated_at AS "updatedAt"
  FROM pilots p LEFT JOIN contacts sc ON sc.id = p.sponsor_contact_id`;

export const SELECT_REVENUE_LINE = `
  SELECT r.id, r.account_id AS "accountId", r.opportunity_id AS "opportunityId", r.pilot_id AS "pilotId", r.kind, r.status,
    r.description, r.agreement_ref AS "agreementRef", r.currency, r.amount_minor AS "amountMinor",
    r.recurring_interval AS "recurringInterval", r.start_date::text AS "startDate", r.end_date::text AS "endDate",
    r.signed_on::text AS "signedOn", r.activated_on::text AS "activatedOn", r.version,
    r.created_at AS "createdAt", r.updated_at AS "updatedAt"
  FROM revenue_lines r`;
