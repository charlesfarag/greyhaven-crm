/**
 * Pilots and revenue lines. Pilots belong to an opportunity and are not a pipeline stage.
 * Revenue lines keep pilot fees, project fees, recurring contract value and pass-through spend apart,
 * so one-time money can never leak into ARR.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withTx, type Db, type Queryable } from '../db.js';
import { requireMember } from '../authz/context.js';
import { can } from '../authz/permissions.js';
import { badRequest, conflict, forbidden, HttpError, notFound } from '../lib/errors.js';
import { recordAudit } from '../lib/audit.js';
import { optionalText, parse, uuid, version } from '../lib/validate.js';
import { CURRENCIES, missingForPilotStatus, PILOT_STATUSES, REVENUE_KINDS, type PilotFacts, type PilotStatus } from '../domain/pipeline.js';
import {
  assertStageStillHolds, factsOf, lockOpportunityForEdit, money, SELECT_PILOT, SELECT_REVENUE_LINE, type OpportunityRow,
} from './opportunities.js';

const isoDate = z.iso.date().nullable().optional();

// ---------------------------------------------------------------- pilots

const pilotFields = {
  name: z.string().trim().min(1, 'Name the pilot').max(300),
  status: z.enum(PILOT_STATUSES).optional(),
  sponsorContactId: uuid.nullable().optional(),
  scope: optionalText, baseline: optionalText, successMetric: optionalText, target: optionalText,
  acceptanceCriteria: optionalText, results: optionalText,
  startDate: isoDate, endDate: isoDate, decisionDate: isoDate,
};
const PILOT_COLUMNS: Record<string, string> = {
  name: 'name', status: 'status', sponsorContactId: 'sponsor_contact_id', scope: 'scope', baseline: 'baseline',
  successMetric: 'success_metric', target: 'target', acceptanceCriteria: 'acceptance_criteria', results: 'results',
  startDate: 'start_date', endDate: 'end_date', decisionDate: 'decision_date',
};

async function getPilot(q: Queryable, ws: string, id: string, lock = false) {
  const r = await q.query(`${SELECT_PILOT} WHERE p.workspace_id = $1 AND p.id = $2${lock ? ' FOR UPDATE OF p' : ''}`, [ws, id]);
  return r.rows[0] as (Record<string, unknown> & PilotFacts & { id: string; opportunityId: string; status: PilotStatus; version: number }) | undefined;
}

function checkPilot(status: PilotStatus, p: PilotFacts) {
  const missing = missingForPilotStatus(status, p);
  if (missing.length) throw new HttpError(422, 'pilot_requirements', `The pilot cannot be marked ${status} yet.`, missing);
}

async function assertSponsor(q: Queryable, ws: string, o: OpportunityRow, contactId: string | null | undefined) {
  if (!contactId) return;
  const r = await q.query(`SELECT 1 FROM contact_affiliations WHERE workspace_id = $1 AND account_id = $2 AND contact_id = $3`, [ws, o.accountId, contactId]);
  if (!r.rowCount) throw badRequest('The sponsor must be a contact linked to this account');
}

// ---------------------------------------------------------------- revenue lines

const lineFields = {
  kind: z.enum(REVENUE_KINDS),
  status: z.enum(['proposed', 'signed', 'cancelled']).optional(),
  description: z.string().trim().min(1, 'Describe the line').max(500),
  agreementRef: optionalText,
  currency: z.enum(CURRENCIES),
  amountMinor: money.optional(),
  recurringInterval: z.enum(['month', 'quarter', 'year']).nullable().optional(),
  pilotId: uuid.nullable().optional(),
  startDate: isoDate, endDate: isoDate, signedOn: isoDate, activatedOn: isoDate,
};
const LINE_COLUMNS: Record<string, string> = {
  kind: 'kind', status: 'status', description: 'description', agreementRef: 'agreement_ref', currency: 'currency',
  amountMinor: 'amount_minor', recurringInterval: 'recurring_interval', pilotId: 'pilot_id', startDate: 'start_date',
  endDate: 'end_date', signedOn: 'signed_on', activatedOn: 'activated_on',
};
type Line = {
  id: string; opportunityId: string; kind: string; status: string; amountMinor: number | null; agreementRef: string | null;
  signedOn: string | null; activatedOn: string | null; recurringInterval: string | null; pilotId: string | null;
  startDate: string | null; endDate: string | null; version: number;
};

async function getLine(q: Queryable, ws: string, id: string, lock = false) {
  const r = await q.query(`${SELECT_REVENUE_LINE} WHERE r.workspace_id = $1 AND r.id = $2${lock ? ' FOR UPDATE OF r' : ''}`, [ws, id]);
  return r.rows[0] as (Record<string, unknown> & Line) | undefined;
}

/** Friendly versions of the table's CHECK constraints, plus the rules that need lookups. */
async function validateLine(q: Queryable, ws: string, o: OpportunityRow, l: Omit<Line, 'id' | 'version' | 'opportunityId'>) {
  const errs: { field: string; message: string }[] = [];
  if (l.kind === 'recurring' && !l.recurringInterval) errs.push({ field: 'recurringInterval', message: 'Say whether the amount is per month, quarter or year' });
  if (l.kind !== 'recurring' && l.recurringInterval) errs.push({ field: 'recurringInterval', message: 'Only recurring lines have a billing interval' });
  if (l.kind !== 'recurring' && l.activatedOn) errs.push({ field: 'activatedOn', message: 'Only recurring lines are activated; one-time fees never count toward ARR' });
  if (l.pilotId && l.kind !== 'pilot') errs.push({ field: 'pilotId', message: 'Only a pilot fee can be linked to a pilot' });
  if (l.status === 'signed') {
    if (l.amountMinor == null) errs.push({ field: 'amountMinor', message: 'A signed line needs its contracted amount' });
    if (!l.agreementRef) errs.push({ field: 'agreementRef', message: 'A signed line needs the agreement reference' });
    if (!l.signedOn) errs.push({ field: 'signedOn', message: 'A signed line needs the signing date' });
  }
  if (l.activatedOn && l.status !== 'signed') errs.push({ field: 'activatedOn', message: 'Only a signed line can be activated' });
  if (l.startDate && l.endDate && l.endDate < l.startDate) errs.push({ field: 'endDate', message: 'End date is before the start date' });
  if (errs.length) throw badRequest('Some fields need attention', errs);
  if (l.pilotId) {
    const p = await q.query(`SELECT 1 FROM pilots WHERE workspace_id = $1 AND id = $2 AND opportunity_id = $3`, [ws, l.pilotId, o.id]);
    if (!p.rowCount) throw badRequest('That pilot is not on this opportunity');
  }
}

export function registerCommercialRoutes(app: FastifyInstance, db: Db) {
  const ws = '/api/workspaces/:workspaceId';

  app.post<{ Params: { workspaceId: string; id: string } }>(`${ws}/opportunities/:id/pilots`, async (req, reply) => {
    const actor = await requireMember(db, req, req.params.workspaceId);
    const body = parse(z.object(pilotFields), req.body);
    return withTx(db, async (tx) => {
      const o = await lockOpportunityForEdit(tx, actor, req.params.id, (x) => can.editPilot(actor, x), 'You cannot add pilots to this opportunity');
      await assertSponsor(tx, actor.workspaceId, o, body.sponsorContactId);
      checkPilot(body.status ?? 'proposed', toPilotFacts(body));
      const cols = ['workspace_id', 'opportunity_id', 'created_by'];
      const vals: unknown[] = [actor.workspaceId, o.id, actor.userId];
      for (const [k, c] of Object.entries(PILOT_COLUMNS)) {
        const v = (body as Record<string, unknown>)[k];
        if (v !== undefined) { cols.push(c); vals.push(v); }
      }
      const r = await tx.query<{ id: string }>(`INSERT INTO pilots (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`, vals);
      const pilot = await getPilot(tx, actor.workspaceId, r.rows[0]!.id);
      await recordAudit(tx, actor, { entityType: 'pilot', entityId: pilot!.id, action: 'create', after: pilot });
      return reply.code(201).send({ pilot });
    });
  });

  app.patch<{ Params: { workspaceId: string; id: string } }>(`${ws}/pilots/:id`, async (req) => {
    const actor = await requireMember(db, req, req.params.workspaceId);
    const body = parse(z.object({
      ...Object.fromEntries(Object.entries(pilotFields).map(([k, v]) => [k, (v as z.ZodType).optional()])),
      version, reason: z.string().trim().min(3).max(1000).optional(),
    }), req.body) as Partial<Record<keyof typeof pilotFields, unknown>> & { version: number; reason?: string };
    return withTx(db, async (tx) => {
      const before = await getPilot(tx, actor.workspaceId, parse(uuid, req.params.id), true);
      if (!before) throw notFound('Pilot');
      const o = await lockOpportunityForEdit(tx, actor, before.opportunityId, (x) => can.editPilot(actor, x), 'You cannot edit pilots on this opportunity');
      if (before.version !== body.version) throw conflict('This pilot changed since you opened it. Review the latest version.', before);
      if (body.sponsorContactId !== undefined) await assertSponsor(tx, actor.workspaceId, o, body.sponsorContactId as string | null);
      const merged = { ...before, ...Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined)) } as typeof before;
      checkPilot(merged.status, toPilotFacts(merged));
      const sets: string[] = [];
      const params: unknown[] = [actor.workspaceId, before.id];
      for (const [k, c] of Object.entries(PILOT_COLUMNS)) {
        const v = (body as Record<string, unknown>)[k];
        if (v !== undefined) { params.push(v); sets.push(`${c} = $${params.length}`); }
      }
      await tx.query(`UPDATE pilots SET ${[...sets, 'version = version + 1', 'updated_at = now()'].join(', ')} WHERE workspace_id = $1 AND id = $2`, params);
      const after = await getPilot(tx, actor.workspaceId, before.id);
      await recordAudit(tx, actor, {
        entityType: 'pilot', entityId: before.id, action: merged.status !== before.status ? 'status_change' : 'update', before, after, reason: body.reason,
      });
      return { pilot: after };
    });
  });

  app.post<{ Params: { workspaceId: string; id: string } }>(`${ws}/opportunities/:id/revenue-lines`, async (req, reply) => {
    const actor = await requireMember(db, req, req.params.workspaceId);
    const body = parse(z.object(lineFields), req.body);
    return withTx(db, async (tx) => {
      const o = await lockOpportunityForEdit(tx, actor, req.params.id, (x) => can.editRevenueLine(actor, x), 'You can only add revenue lines to opportunities assigned to you');
      const status = body.status ?? 'proposed';
      if ((status === 'signed' || body.activatedOn) && !can.commitRevenue(actor)) {
        throw forbidden('Only a sales manager or admin can record a signed or activated revenue line');
      }
      const line = {
        kind: body.kind, status, amountMinor: body.amountMinor ?? null, agreementRef: body.agreementRef ?? null,
        signedOn: body.signedOn ?? null, activatedOn: body.activatedOn ?? null, recurringInterval: body.recurringInterval ?? null,
        pilotId: body.pilotId ?? null, startDate: body.startDate ?? null, endDate: body.endDate ?? null,
      };
      await validateLine(tx, actor.workspaceId, o, line);
      const r = await tx.query<{ id: string }>(
        `INSERT INTO revenue_lines (workspace_id, account_id, opportunity_id, pilot_id, kind, status, description, agreement_ref,
           currency, amount_minor, recurring_interval, start_date, end_date, signed_on, activated_on, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
        [actor.workspaceId, o.accountId, o.id, line.pilotId, line.kind, status, body.description, line.agreementRef, body.currency,
         line.amountMinor, line.recurringInterval, line.startDate, line.endDate, line.signedOn, line.activatedOn, actor.userId]);
      const created = await getLine(tx, actor.workspaceId, r.rows[0]!.id);
      await recordAudit(tx, actor, { entityType: 'revenue_line', entityId: created!.id, action: 'create', after: created });
      return reply.code(201).send({ revenueLine: created });
    });
  });

  app.patch<{ Params: { workspaceId: string; id: string } }>(`${ws}/revenue-lines/:id`, async (req) => {
    const actor = await requireMember(db, req, req.params.workspaceId);
    const body = parse(z.object({
      ...Object.fromEntries(Object.entries(lineFields).map(([k, v]) => [k, (v as z.ZodType).optional()])),
      version, reason: z.string().trim().min(3).max(1000).optional(),
    }), req.body) as Partial<Record<keyof typeof lineFields, unknown>> & { version: number; reason?: string };
    return withTx(db, async (tx) => {
      const before = await getLine(tx, actor.workspaceId, parse(uuid, req.params.id), true);
      if (!before) throw notFound('Revenue line');
      const o = await lockOpportunityForEdit(tx, actor, before.opportunityId, (x) => can.editRevenueLine(actor, x), 'You can only edit revenue lines on opportunities assigned to you');
      if (before.version !== body.version) throw conflict('This revenue line changed since you opened it. Review the latest version.', before);
      const merged = { ...before, ...Object.fromEntries(Object.entries(body).filter(([, v]) => v !== undefined)) } as Line;
      // Anything touching a signed line, or signing/activating one, changes bookings or ARR: managers only, with a reason.
      const committing = before.status === 'signed' || merged.status === 'signed' || merged.activatedOn !== before.activatedOn;
      if (committing && !can.commitRevenue(actor)) throw forbidden('Only a sales manager or admin can sign, activate or change a signed revenue line');
      if (before.status === 'signed' && !body.reason) {
        throw badRequest('Give a reason when changing a signed revenue line', [{ field: 'reason', message: 'Required' }]);
      }
      await validateLine(tx, actor.workspaceId, o, merged);
      const sets: string[] = [];
      const params: unknown[] = [actor.workspaceId, before.id];
      for (const [k, c] of Object.entries(LINE_COLUMNS)) {
        const v = (body as Record<string, unknown>)[k];
        if (v !== undefined) { params.push(v); sets.push(`${c} = $${params.length}`); }
      }
      await tx.query(`UPDATE revenue_lines SET ${[...sets, 'version = version + 1', 'updated_at = now()'].join(', ')} WHERE workspace_id = $1 AND id = $2`, params);
      // e.g. cancelling the only signed line of a closed-won deal is refused.
      await assertStageStillHolds(tx, actor.workspaceId, o.id, factsOf(o));
      const after = await getLine(tx, actor.workspaceId, before.id);
      await recordAudit(tx, actor, { entityType: 'revenue_line', entityId: before.id, action: 'update', before, after, reason: body.reason });
      return { revenueLine: after };
    });
  });
}

function toPilotFacts(p: Record<string, unknown>): PilotFacts {
  const s = (k: string) => (p[k] as string | null | undefined) ?? null;
  return {
    sponsorContactId: s('sponsorContactId'), scope: s('scope'), baseline: s('baseline'), successMetric: s('successMetric'),
    acceptanceCriteria: s('acceptanceCriteria'), decisionDate: s('decisionDate'), results: s('results'),
  };
}
