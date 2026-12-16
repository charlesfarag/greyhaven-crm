/**
 * Reporting definitions from the brief. Every total is per currency: USD and CAD are never summed
 * until the team adopts a dated exchange-rate policy. Unknown values are counted, never treated as 0.
 *
 *  - Qualified ARR pipeline: expected recurring annual value on open opportunities at Solution fit or later.
 *  - Unpriced opportunities: counted separately, shown next to the known totals.
 *  - Signed recurring bookings: annualized value of signed recurring lines not yet ended, including future starts.
 *  - Live ARR: annualized value of signed recurring lines that are activated and in effect on the as-of date.
 *  - One-time bookings: signed pilot and project fees in the period. Never part of ARR.
 *  - Pass-through: reported on its own; neither ARR nor services bookings.
 * ARR comes only from recurring revenue lines, each counted once. Opportunity estimates never add to bookings.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db.js';
import { requireMember } from '../authz/context.js';
import { parse } from '../lib/validate.js';
import { annualizedRecurringMinor, CURRENCIES, isQualifiedStage, OPEN_STAGES, type RecurringInterval, type RevenueKind, type Stage } from '../domain/pipeline.js';

export interface SignedLine {
  kind: RevenueKind; currency: string; amountMinor: number; recurringInterval: RecurringInterval | null;
  startDate: string | null; endDate: string | null; signedOn: string; activatedOn: string | null;
}

type PerCurrency<T> = Record<string, T>;
const perCurrency = <T>(make: () => T): PerCurrency<T> => Object.fromEntries(CURRENCIES.map((c) => [c, make()]));

/** Pure so it can be tested directly. Dates are ISO yyyy-mm-dd strings, which compare correctly as text. */
export function summarizeRevenue(lines: SignedLine[], asOf: string, from: string) {
  const signedRecurringBookings = perCurrency(() => ({ minor: 0, lines: 0 }));
  const liveArr = perCurrency(() => ({ minor: 0, lines: 0 }));
  const oneTimeBookings = perCurrency(() => ({ pilotMinor: 0, projectMinor: 0, totalMinor: 0 }));
  const passThrough = perCurrency(() => ({ minor: 0 }));
  for (const l of lines) {
    if (l.signedOn > asOf) continue;
    const notEnded = !l.endDate || l.endDate >= asOf;
    if (l.kind === 'recurring') {
      const annual = annualizedRecurringMinor(l)!;
      if (notEnded) { signedRecurringBookings[l.currency]!.minor += annual; signedRecurringBookings[l.currency]!.lines++; }
      const inEffect = !!l.activatedOn && l.activatedOn <= asOf && (!l.startDate || l.startDate <= asOf) && notEnded;
      if (inEffect) { liveArr[l.currency]!.minor += annual; liveArr[l.currency]!.lines++; }
    } else if (l.signedOn >= from) {
      if (l.kind === 'pilot') oneTimeBookings[l.currency]!.pilotMinor += l.amountMinor;
      if (l.kind === 'project') oneTimeBookings[l.currency]!.projectMinor += l.amountMinor;
      if (l.kind === 'pilot' || l.kind === 'project') oneTimeBookings[l.currency]!.totalMinor += l.amountMinor;
      if (l.kind === 'pass_through') passThrough[l.currency]!.minor += l.amountMinor;
    }
  }
  return { signedRecurringBookings, liveArr, oneTimeBookings, passThrough };
}

interface StageRow {
  stage: Stage; currency: string; count: number; priced: number; unpriced: number; knownMinor: number;
  estimateMinor: number; avgDaysInStage: number; oldestDaysInStage: number; missingNextStep: number;
}

export function summarizePipeline(rows: StageRow[]) {
  const qualifiedArrPipeline = perCurrency(() => ({ knownMinor: 0, estimateMinor: 0, pricedCount: 0, unpricedCount: 0 }));
  const byStage = OPEN_STAGES.map((stage) => {
    const rs = rows.filter((r) => r.stage === stage);
    const count = rs.reduce((n, r) => n + r.count, 0);
    return {
      stage,
      count,
      unpricedCount: rs.reduce((n, r) => n + r.unpriced, 0),
      knownMinor: perCurrency(() => 0) as PerCurrency<number>,
      avgDaysInStage: count ? rs.reduce((n, r) => n + r.avgDaysInStage * r.count, 0) / count : null,
      oldestDaysInStage: rs.length ? Math.max(...rs.map((r) => r.oldestDaysInStage)) : null,
      missingNextStep: rs.reduce((n, r) => n + r.missingNextStep, 0),
      inQualifiedPipeline: isQualifiedStage(stage),
    };
  });
  for (const r of rows) {
    const s = byStage.find((x) => x.stage === r.stage);
    if (s) s.knownMinor[r.currency] = (s.knownMinor[r.currency] ?? 0) + r.knownMinor;
    if (!isQualifiedStage(r.stage)) continue;
    const q = qualifiedArrPipeline[r.currency]!;
    q.knownMinor += r.knownMinor; q.estimateMinor += r.estimateMinor; q.pricedCount += r.priced; q.unpricedCount += r.unpriced;
  }
  return { qualifiedArrPipeline, byStage };
}

export function registerReportRoutes(app: FastifyInstance, db: Db) {
  app.get<{ Params: { workspaceId: string }; Querystring: { asOf?: string; from?: string } }>(
    '/api/workspaces/:workspaceId/reports/summary',
    async (req) => {
      const actor = await requireMember(db, req, req.params.workspaceId);
      const q = parse(z.object({ asOf: z.iso.date().optional(), from: z.iso.date().optional() }), req.query);
      const today = (await db.query<{ d: string }>(`SELECT (now() AT TIME ZONE 'America/Toronto')::date::text AS d`)).rows[0]!.d;
      const asOf = q.asOf ?? today;
      const from = q.from ?? `${asOf.slice(0, 4)}-01-01`;

      const stageRows = await db.query<StageRow>(
        `SELECT o.stage, o.currency, count(*)::int AS count,
                count(*) FILTER (WHERE o.expected_arr_minor IS NOT NULL)::int AS priced,
                count(*) FILTER (WHERE o.expected_arr_minor IS NULL)::int AS unpriced,
                COALESCE(sum(o.expected_arr_minor), 0)::int8 AS "knownMinor",
                COALESCE(sum(o.expected_arr_minor) FILTER (WHERE o.value_basis = 'estimate'), 0)::int8 AS "estimateMinor",
                avg(extract(epoch FROM now() - o.stage_entered_at) / 86400)::float8 AS "avgDaysInStage",
                max(extract(epoch FROM now() - o.stage_entered_at) / 86400)::float8 AS "oldestDaysInStage",
                count(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM tasks t WHERE t.opportunity_id = o.id AND t.status = 'open'))::int AS "missingNextStep"
           FROM opportunities o
          WHERE o.workspace_id = $1 AND o.archived_at IS NULL AND o.stage NOT IN ('closed_won', 'closed_lost')
          GROUP BY o.stage, o.currency`,
        [actor.workspaceId],
      );
      const lines = await db.query<SignedLine>(
        `SELECT r.kind, r.currency, r.amount_minor AS "amountMinor", r.recurring_interval AS "recurringInterval",
                r.start_date::text AS "startDate", r.end_date::text AS "endDate", r.signed_on::text AS "signedOn", r.activated_on::text AS "activatedOn"
           FROM revenue_lines r JOIN opportunities o ON o.id = r.opportunity_id
          WHERE r.workspace_id = $1 AND r.status = 'signed' AND o.archived_at IS NULL`,
        [actor.workspaceId],
      );
      const outcomes = await db.query(
        `SELECT count(*) FILTER (WHERE o.stage = 'closed_won')::int AS won,
                count(*) FILTER (WHERE o.stage = 'closed_lost')::int AS lost,
                count(*) FILTER (WHERE o.stage = 'closed_won' AND NOT EXISTS (
                  SELECT 1 FROM revenue_lines r WHERE r.opportunity_id = o.id AND r.status = 'signed' AND r.kind = 'recurring'))::int AS "wonWithoutRecurring"
           FROM opportunities o
          WHERE o.workspace_id = $1 AND o.archived_at IS NULL
            AND (o.closed_at AT TIME ZONE 'America/Toronto')::date BETWEEN $2 AND $3`,
        [actor.workspaceId, from, asOf],
      );
      const { won, lost, wonWithoutRecurring } = outcomes.rows[0];
      return {
        asOf, from, currencies: CURRENCIES,
        ...summarizePipeline(stageRows.rows),
        ...summarizeRevenue(lines.rows, asOf, from),
        outcomes: { won, lost, wonWithoutRecurring, winRate: won + lost ? won / (won + lost) : null },
        notes: [
          'Totals are per currency; USD and CAD are not converted or combined.',
          'Pipeline values are current; the as-of date applies to bookings and live ARR.',
          'Weighted pipeline is intentionally not shown until conversion data supports calibrated assumptions.',
        ],
      };
    },
  );
}
