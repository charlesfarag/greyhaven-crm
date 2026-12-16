import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { withTx, type Db, type Queryable } from '../db.js';
import { requireMember } from '../authz/context.js';
import { can, correctionReasonRequired, type Actor } from '../authz/permissions.js';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { normalizeDomain, normalizeName } from '../lib/normalize.js';
import { recordAudit } from '../lib/audit.js';
import { optionalText, parse, uuid, version } from '../lib/validate.js';
import { assertMemberUser } from './members.js';

const STATUSES = ['research', 'ready_to_contact', 'contacted', 'engaged', 'nurture', 'disqualified'] as const;
const PROVINCES = ['AB', 'BC', 'MB', 'NB', 'NL', 'NS', 'NT', 'NU', 'ON', 'PE', 'QC', 'SK', 'YT'] as const;

const location = z.object({
  country: z.string().length(2).toUpperCase().default('CA'),
  province: z.string().toUpperCase().nullable().optional(),
  city: optionalText,
  locationBasis: z.enum(['verified_hq', 'reported_hq', 'office', 'branch', 'unverified']).default('unverified'),
}).refine((l) => l.country !== 'CA' || !l.province || (PROVINCES as readonly string[]).includes(l.province), {
  message: 'Use a Canadian province or territory code such as ON or QC',
  path: ['province'],
});

const tag = z.string().trim().min(1).max(100);
const nullableCount = z.number().int().min(0).nullable().optional();

const accountFields = {
  displayName: z.string().trim().min(1, 'Company name is required').max(300),
  legalName: optionalText,
  externalRef: z.string().trim().max(200).nullable().optional(),
  parentAccountId: uuid.nullable().optional(),
  ownerUserId: uuid.nullable().optional(),
  prospectingStatus: z.enum(STATUSES).optional(),
  icpTags: z.array(tag).max(50).optional(),
  fitFlags: z.array(tag).max(50).optional(),
  sizeGuideException: z.boolean().optional(),
  sizeNote: optionalText,
  employeeCountMin: nullableCount,
  employeeCountMax: nullableCount,
  source: optionalText,
  workflowHypothesis: optionalText,
  domains: z.array(z.string().max(500)).max(20).optional(),
  locations: z.array(location).max(50).optional(),
};
const createSchema = z.object(accountFields);
const patchSchema = z.object({
  ...Object.fromEntries(Object.entries(accountFields).map(([k, v]) => [k, (v as z.ZodType).optional()])),
  version,
  reason: z.string().trim().min(3).max(1000).optional(),
}) as unknown as z.ZodType<Partial<z.infer<typeof createSchema>> & { version: number; reason?: string }>;

const evidenceSchema = z.object({
  field: z.string().trim().min(1).max(100),
  claim: z.string().trim().min(1).max(2000),
  sourceUrl: z.url().nullable().optional(),
  sourceFile: z.string().trim().max(500).nullable().optional(),
  researchDate: z.iso.date().nullable().optional(),
  verification: z.enum(['verified', 'unverified']).default('unverified'),
  originalValue: optionalText,
}).refine((e) => e.sourceUrl || e.sourceFile, { message: 'Give a source URL or file', path: ['sourceUrl'] });

const COLUMNS: Record<string, string> = {
  displayName: 'display_name', legalName: 'legal_name', externalRef: 'external_ref',
  parentAccountId: 'parent_account_id', ownerUserId: 'owner_user_id', prospectingStatus: 'prospecting_status',
  icpTags: 'icp_tags', fitFlags: 'fit_flags', sizeGuideException: 'size_guide_exception', sizeNote: 'size_note',
  employeeCountMin: 'employee_count_min', employeeCountMax: 'employee_count_max', source: 'source',
  workflowHypothesis: 'workflow_hypothesis',
};

const SELECT_ACCOUNT = `
  SELECT a.id, a.workspace_id AS "workspaceId", a.display_name AS "displayName", a.legal_name AS "legalName",
    a.external_ref AS "externalRef", a.parent_account_id AS "parentAccountId", a.owner_user_id AS "ownerUserId",
    u.display_name AS "ownerName", a.prospecting_status AS "prospectingStatus", a.icp_tags AS "icpTags",
    a.fit_flags AS "fitFlags", a.size_guide_exception AS "sizeGuideException", a.size_note AS "sizeNote",
    a.employee_count_min AS "employeeCountMin", a.employee_count_max AS "employeeCountMax", a.source,
    a.workflow_hypothesis AS "workflowHypothesis", a.version, a.archived_at AS "archivedAt",
    a.created_by AS "createdBy", a.created_at AS "createdAt", a.updated_at AS "updatedAt",
    COALESCE((SELECT array_agg(d.domain ORDER BY d.is_primary DESC, d.domain) FROM account_domains d WHERE d.account_id = a.id), '{}') AS domains,
    COALESCE((SELECT json_agg(json_build_object('country', l.country, 'province', l.province, 'city', l.city,
       'locationBasis', l.location_basis) ORDER BY l.province, l.city) FROM account_locations l WHERE l.account_id = a.id), '[]') AS locations
  FROM accounts a LEFT JOIN users u ON u.id = a.owner_user_id`;

export async function getAccount(q: Queryable, workspaceId: string, id: string, lock = false) {
  const r = await q.query(`${SELECT_ACCOUNT} WHERE a.workspace_id = $1 AND a.id = $2${lock ? ' FOR UPDATE OF a' : ''}`, [
    workspaceId,
    id,
  ]);
  return r.rows[0] as (Record<string, unknown> & { id: string; ownerUserId: string | null; version: number; archivedAt: string | null }) | undefined;
}

/** Accounts that share a normalized domain or name. Suggestions for human review, never auto-merged. */
export async function findDuplicateCandidates(
  q: Queryable, workspaceId: string, domains: string[], name: string | null, excludeId?: string,
) {
  const r = await q.query(
    `SELECT DISTINCT a.id, a.display_name AS "displayName",
        CASE WHEN EXISTS (SELECT 1 FROM account_domains d WHERE d.account_id = a.id AND d.domain = ANY($2))
             THEN 'same_domain' ELSE 'similar_name' END AS reason
       FROM accounts a
      WHERE a.workspace_id = $1 AND a.archived_at IS NULL AND ($4::uuid IS NULL OR a.id <> $4)
        AND (EXISTS (SELECT 1 FROM account_domains d WHERE d.account_id = a.id AND d.domain = ANY($2))
             OR ($3::text IS NOT NULL AND $3 <> '' AND a.normalized_name = $3))
      LIMIT 20`,
    [workspaceId, domains, name, excludeId ?? null],
  );
  return r.rows;
}

function normalizeDomains(input: string[] | undefined): string[] {
  if (!input) return [];
  const out: string[] = [];
  for (const raw of input) {
    const d = normalizeDomain(raw);
    if (!d) throw badRequest(`"${raw}" is not a usable website or domain`);
    if (!out.includes(d)) out.push(d);
  }
  return out;
}

async function replaceDomains(q: Queryable, workspaceId: string, accountId: string, domains: string[]) {
  await q.query(`DELETE FROM account_domains WHERE account_id = $1`, [accountId]);
  for (const [i, d] of domains.entries()) {
    await q.query(`INSERT INTO account_domains (workspace_id, account_id, domain, is_primary) VALUES ($1,$2,$3,$4)`, [
      workspaceId, accountId, d, i === 0,
    ]);
  }
}

async function replaceLocations(q: Queryable, workspaceId: string, accountId: string, locs: z.infer<typeof location>[]) {
  await q.query(`DELETE FROM account_locations WHERE account_id = $1`, [accountId]);
  for (const l of locs) {
    await q.query(
      `INSERT INTO account_locations (workspace_id, account_id, country, province, city, location_basis) VALUES ($1,$2,$3,$4,$5,$6)`,
      [workspaceId, accountId, l.country, l.province ?? null, l.city ?? null, l.locationBasis],
    );
  }
}

async function assertParent(q: Queryable, actor: Actor, parentId: string | null | undefined, selfId?: string) {
  if (!parentId) return;
  if (parentId === selfId) throw badRequest('An account cannot be its own parent');
  const r = await q.query(`SELECT 1 FROM accounts WHERE workspace_id = $1 AND id = $2`, [actor.workspaceId, parentId]);
  if (!r.rowCount) throw badRequest('Parent account not found in this workspace');
}

function checkCounts(min: number | null | undefined, max: number | null | undefined) {
  if (min != null && max != null && min > max) throw badRequest('Minimum employee count is above the maximum');
}

export function registerAccountRoutes(app: FastifyInstance, db: Db) {
  const base = '/api/workspaces/:workspaceId/accounts';

  app.get<{ Params: { workspaceId: string }; Querystring: { q?: string; status?: string; owner?: string; archived?: string } }>(
    base,
    async (req) => {
      const actor = await requireMember(db, req, req.params.workspaceId);
      if (!can.readSharedRecords(actor)) throw forbidden('You cannot view accounts');
      const { q, status, owner, archived } = req.query;
      const params: unknown[] = [actor.workspaceId];
      const where = ['a.workspace_id = $1', archived === 'true' ? 'a.archived_at IS NOT NULL' : 'a.archived_at IS NULL'];
      if (q) {
        params.push(`%${q.toLowerCase()}%`, normalizeDomain(q) ?? '');
        where.push(`(lower(a.display_name) LIKE $${params.length - 1} OR EXISTS (SELECT 1 FROM account_domains d
                     WHERE d.account_id = a.id AND d.domain = $${params.length}))`);
      }
      if (status) { params.push(status); where.push(`a.prospecting_status::text = $${params.length}`); }
      if (owner === 'me') { params.push(actor.userId); where.push(`a.owner_user_id = $${params.length}`); }
      else if (owner === 'none') where.push('a.owner_user_id IS NULL');
      const r = await db.query(`${SELECT_ACCOUNT} WHERE ${where.join(' AND ')} ORDER BY a.display_name LIMIT 500`, params);
      return { accounts: r.rows };
    },
  );

  app.get<{ Params: { workspaceId: string; id: string } }>(`${base}/:id`, async (req) => {
    const actor = await requireMember(db, req, req.params.workspaceId);
    parse(uuid, req.params.id);
    const account = await getAccount(db, actor.workspaceId, req.params.id);
    if (!account) throw notFound('Account');
    const [evidence, contacts, notes, tasks, opportunities] = await Promise.all([
      db.query(`SELECT e.id, e.field, e.claim, e.source_url AS "sourceUrl", e.source_file AS "sourceFile",
                  e.research_date AS "researchDate", e.verification, e.original_value AS "originalValue",
                  e.created_at AS "createdAt", u.display_name AS "createdByName"
                FROM research_evidence e JOIN users u ON u.id = e.created_by
               WHERE e.workspace_id = $1 AND e.account_id = $2 ORDER BY e.created_at DESC`, [actor.workspaceId, account.id]),
      db.query(`SELECT c.id, c.full_name AS "fullName", c.business_email AS "businessEmail", COALESCE(ca.title, c.title) AS title,
                  c.suppressed, ca.is_current AS "isCurrent"
                FROM contact_affiliations ca JOIN contacts c ON c.id = ca.contact_id
               WHERE ca.workspace_id = $1 AND ca.account_id = $2 AND c.archived_at IS NULL ORDER BY c.full_name`,
               [actor.workspaceId, account.id]),
      db.query(`SELECT n.id, n.body, n.contact_id AS "contactId", n.source_message_ref AS "sourceMessageRef",
                  n.author_user_id AS "authorUserId", u.display_name AS "authorName", n.created_at AS "createdAt"
                FROM notes n JOIN users u ON u.id = n.author_user_id
               WHERE n.workspace_id = $1 AND n.account_id = $2 ORDER BY n.created_at DESC LIMIT 200`,
               [actor.workspaceId, account.id]),
      db.query(`SELECT t.id, t.title, t.due_at AS "dueAt", t.status, t.owner_user_id AS "ownerUserId", o.display_name AS "ownerName",
                  t.completed_at AS "completedAt", t.completed_by AS "completedBy", cb.display_name AS "completedByName",
                  t.contact_id AS "contactId", t.version
                FROM tasks t JOIN users o ON o.id = t.owner_user_id LEFT JOIN users cb ON cb.id = t.completed_by
               WHERE t.workspace_id = $1 AND t.account_id = $2 ORDER BY (t.status = 'open') DESC, t.due_at`,
               [actor.workspaceId, account.id]),
      db.query(`SELECT o.id, o.name, o.stage, o.expected_arr_minor AS "expectedArrMinor", o.currency, o.value_basis AS "valueBasis",
                  u.display_name AS "ownerName", o.target_decision_date::text AS "targetDecisionDate"
                FROM opportunities o LEFT JOIN users u ON u.id = o.owner_user_id
               WHERE o.workspace_id = $1 AND o.account_id = $2 AND o.archived_at IS NULL ORDER BY o.created_at DESC`,
               [actor.workspaceId, account.id]),
    ]);
    const duplicates = await findDuplicateCandidates(
      db, actor.workspaceId, account.domains as string[], normalizeName(account.displayName as string), account.id,
    );
    return { account, evidence: evidence.rows, contacts: contacts.rows, notes: notes.rows, tasks: tasks.rows, opportunities: opportunities.rows, duplicateCandidates: duplicates };
  });

  /** Preview duplicates before creating, so the UI can warn without blocking. */
  app.post<{ Params: { workspaceId: string } }>(`${base}/duplicate-check`, async (req) => {
    const actor = await requireMember(db, req, req.params.workspaceId);
    const body = parse(z.object({ displayName: z.string().optional(), domains: z.array(z.string()).optional() }), req.body);
    const domains = (body.domains ?? []).map(normalizeDomain).filter((d): d is string => !!d);
    return { duplicateCandidates: await findDuplicateCandidates(db, actor.workspaceId, domains, body.displayName ? normalizeName(body.displayName) : null) };
  });

  app.post<{ Params: { workspaceId: string } }>(base, async (req, reply) => {
    const actor = await requireMember(db, req, req.params.workspaceId);
    if (!can.createAccount(actor)) throw forbidden('Your role cannot create accounts');
    const body = parse(createSchema, req.body);
    const ownerUserId = body.ownerUserId === undefined ? actor.userId : body.ownerUserId;
    if (!can.reassignOwner(actor, null, ownerUserId) && ownerUserId !== actor.userId) {
      throw forbidden('Only a sales manager or admin can assign an account to someone else');
    }
    checkCounts(body.employeeCountMin, body.employeeCountMax);
    const domains = normalizeDomains(body.domains);
    const result = await withTx(db, async (tx) => {
      if (ownerUserId) await assertMemberUser(tx, actor.workspaceId, ownerUserId);
      await assertParent(tx, actor, body.parentAccountId);
      const ins = await tx.query<{ id: string }>(
        `INSERT INTO accounts (workspace_id, display_name, legal_name, normalized_name, external_ref, parent_account_id,
           owner_user_id, prospecting_status, icp_tags, fit_flags, size_guide_exception, size_note,
           employee_count_min, employee_count_max, source, workflow_hypothesis, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING id`,
        [actor.workspaceId, body.displayName, body.legalName ?? null, normalizeName(body.displayName), body.externalRef ?? null,
         body.parentAccountId ?? null, ownerUserId, body.prospectingStatus ?? 'research', body.icpTags ?? [], body.fitFlags ?? [],
         body.sizeGuideException ?? false, body.sizeNote ?? null, body.employeeCountMin ?? null, body.employeeCountMax ?? null,
         body.source ?? null, body.workflowHypothesis ?? null, actor.userId],
      ).catch((e) => {
        if (e.code === '23505') throw badRequest('Another account already uses this external reference');
        throw e;
      });
      const id = ins.rows[0]!.id;
      const duplicateCandidates = await findDuplicateCandidates(tx, actor.workspaceId, domains, normalizeName(body.displayName), id);
      await replaceDomains(tx, actor.workspaceId, id, domains);
      await replaceLocations(tx, actor.workspaceId, id, body.locations ?? []);
      const account = await getAccount(tx, actor.workspaceId, id);
      await recordAudit(tx, actor, { entityType: 'account', entityId: id, action: 'create', after: account });
      return { account, duplicateCandidates };
    });
    return reply.code(201).send(result);
  });

  app.patch<{ Params: { workspaceId: string; id: string } }>(`${base}/:id`, async (req) => {
    const actor = await requireMember(db, req, req.params.workspaceId);
    parse(uuid, req.params.id);
    const body = parse(patchSchema, req.body);
    return withTx(db, async (tx) => {
      const before = await getAccount(tx, actor.workspaceId, req.params.id, true);
      if (!before) throw notFound('Account');
      if (!can.editRecord(actor, before.ownerUserId)) {
        throw forbidden('You can only edit accounts assigned to you. Ask a sales manager to reassign it.');
      }
      if (before.version !== body.version) {
        throw conflict('Someone else saved this account after you opened it. Review their changes, then reapply yours.', before);
      }
      if (body.ownerUserId !== undefined && body.ownerUserId !== before.ownerUserId) {
        if (!can.reassignOwner(actor, before.ownerUserId, body.ownerUserId)) {
          throw forbidden('Only a sales manager or admin can reassign an account');
        }
        if (body.ownerUserId) await assertMemberUser(tx, actor.workspaceId, body.ownerUserId);
      }
      if (correctionReasonRequired(actor, before.ownerUserId) && !body.reason) {
        throw badRequest('Give a reason when correcting a record owned by someone else', [{ field: 'reason', message: 'Required' }]);
      }
      await assertParent(tx, actor, body.parentAccountId, before.id as string);
      checkCounts(
        body.employeeCountMin !== undefined ? body.employeeCountMin : (before.employeeCountMin as number | null),
        body.employeeCountMax !== undefined ? body.employeeCountMax : (before.employeeCountMax as number | null),
      );
      const sets: string[] = [];
      const params: unknown[] = [actor.workspaceId, before.id];
      for (const [key, col] of Object.entries(COLUMNS)) {
        const v = (body as Record<string, unknown>)[key];
        if (v === undefined) continue;
        params.push(v);
        sets.push(`${col} = $${params.length}`);
        if (key === 'displayName') { params.push(normalizeName(v as string)); sets.push(`normalized_name = $${params.length}`); }
      }
      await tx.query(
        `UPDATE accounts SET ${[...sets, 'version = version + 1', 'updated_at = now()'].join(', ')}
          WHERE workspace_id = $1 AND id = $2`,
        params,
      ).catch((e) => {
        if (e.code === '23505') throw badRequest('Another account already uses this external reference');
        throw e;
      });
      if (body.domains) await replaceDomains(tx, actor.workspaceId, before.id as string, normalizeDomains(body.domains));
      if (body.locations) await replaceLocations(tx, actor.workspaceId, before.id as string, body.locations);
      const after = await getAccount(tx, actor.workspaceId, before.id as string);
      await recordAudit(tx, actor, { entityType: 'account', entityId: before.id as string, action: 'update', before, after, reason: body.reason });
      return { account: after };
    });
  });

  app.post<{ Params: { workspaceId: string; id: string } }>(`${base}/:id/archive`, async (req) => {
    const actor = await requireMember(db, req, req.params.workspaceId);
    const body = parse(z.object({ version, reason: z.string().trim().min(3).max(1000), archived: z.boolean().default(true) }), req.body);
    if (!can.archive(actor)) throw forbidden('Only a sales manager or admin can archive accounts');
    return withTx(db, async (tx) => {
      const before = await getAccount(tx, actor.workspaceId, req.params.id, true);
      if (!before) throw notFound('Account');
      if (before.version !== body.version) throw conflict('This account changed since you opened it', before);
      await tx.query(
        `UPDATE accounts SET archived_at = ${body.archived ? 'now()' : 'NULL'}, version = version + 1, updated_at = now()
          WHERE workspace_id = $1 AND id = $2`,
        [actor.workspaceId, before.id],
      );
      const after = await getAccount(tx, actor.workspaceId, before.id as string);
      await recordAudit(tx, actor, { entityType: 'account', entityId: before.id as string, action: body.archived ? 'archive' : 'restore', before, after, reason: body.reason });
      return { account: after };
    });
  });

  app.post<{ Params: { workspaceId: string; id: string } }>(`${base}/:id/evidence`, async (req, reply) => {
    const actor = await requireMember(db, req, req.params.workspaceId);
    const body = parse(evidenceSchema, req.body);
    return withTx(db, async (tx) => {
      const account = await getAccount(tx, actor.workspaceId, req.params.id, true);
      if (!account) throw notFound('Account');
      if (!can.addNote(actor)) throw forbidden('Your role cannot add research evidence');
      if (body.verification === 'verified' && !can.editRecord(actor, account.ownerUserId)) {
        throw forbidden('Only the account owner or a manager can mark evidence verified');
      }
      const r = await tx.query(
        `INSERT INTO research_evidence (workspace_id, account_id, field, claim, source_url, source_file, research_date,
           verification, original_value, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
        [actor.workspaceId, account.id, body.field, body.claim, body.sourceUrl ?? null, body.sourceFile ?? null,
         body.researchDate ?? null, body.verification, body.originalValue ?? null, actor.userId],
      );
      await recordAudit(tx, actor, { entityType: 'account', entityId: account.id as string, action: 'add_evidence', after: r.rows[0] });
      return reply.code(201).send({ evidence: r.rows[0] });
    });
  });
}
