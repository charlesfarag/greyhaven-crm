/**
 * Milestone 2 acceptance gates from the Greyhaven CRM brief:
 *  1. API and UI enforce the same stage rules (the UI imports the same `missingForStage`)
 *  2. pilot fees never affect ARR
 *  3. unpriced and zero remain distinct
 * Plus: pilots, separate revenue lines, roles on commercial writes, conflicts and audit.
 * All companies, people and amounts below are fictional test data.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { Db } from '../src/db.js';
import { missingForStage, parseMoneyToMinor, formatMinor, annualizedRecurringMinor } from '../src/domain/pipeline.js';
import { summarizeRevenue } from '../src/modules/reports.js';
import { addMember, Client, setup } from './helpers.js';

let db: Db, app: FastifyInstance, ws: string, otherWs: string;
let admin: Client, manager: Client, alice: Client, bob: Client, viewer: Client, engineer: Client, outsider: Client;
const api = (p: string) => `/api/workspaces/${ws}${p}`;
const soon = () => new Date(Date.now() + 2 * 86400_000).toISOString();

beforeAll(async () => {
  ({ db, app, workspaceId: ws, otherWorkspaceId: otherWs } = await setup());
  admin = await Client.signIn(app, 'admin@test.example', 'Ada Admin');
  manager = await Client.signIn(app, 'manager@test.example', 'Morgan Manager');
  alice = await Client.signIn(app, 'alice@test.example', 'Alice Rep');
  bob = await Client.signIn(app, 'bob@test.example', 'Bob Rep');
  viewer = await Client.signIn(app, 'viewer@test.example', 'Val Viewer');
  engineer = await Client.signIn(app, 'se@test.example', 'Sam Engineer');
  outsider = await Client.signIn(app, 'outsider@test.example', 'Oscar Outsider');
  await addMember(db, ws, admin, 'admin');
  await addMember(db, ws, manager, 'sales_manager');
  await addMember(db, ws, alice, 'sales_rep');
  await addMember(db, ws, bob, 'sales_rep');
  await addMember(db, ws, viewer, 'viewer');
  await addMember(db, ws, engineer, 'solutions_engineer');
  await addMember(db, otherWs, outsider, 'admin');
});
afterAll(async () => { await app.close(); await db.end(); });

async function account(c: Client, name: string) {
  const r = await c.post(api('/accounts'), { displayName: name });
  expect(r.statusCode, r.body).toBe(201);
  return r.json().account.id as string;
}
async function contact(c: Client, accountId: string, fullName: string) {
  const r = await c.post(api('/contacts'), { fullName, accountIds: [accountId] });
  expect(r.statusCode, r.body).toBe(201);
  return r.json().contact.id as string;
}
async function opp(c: Client, accountId: string, extra: Record<string, unknown> = {}) {
  const r = await c.post(api('/opportunities'), {
    accountId, name: 'Fictional intake automation', workflow: 'Client onboarding document intake',
    nextStep: { title: 'Discovery call follow-up', dueAt: soon() }, ...extra,
  });
  expect(r.statusCode, r.body).toBe(201);
  return r.json().opportunity;
}
const get = async (c: Client, id: string) => (await c.get(api(`/opportunities/${id}`))).json();
const patch = (c: Client, id: string, body: Record<string, unknown>) => c.patch(api(`/opportunities/${id}`), body);

/** Takes an opportunity owned by `owner` to Solution fit with all evidence in place. */
async function toSolutionFit(owner: Client, accountId: string, extra: Record<string, unknown> = {}) {
  const o = await opp(owner, accountId, extra);
  const person = await contact(owner, accountId, `Fictional Owner ${Math.random().toString(36).slice(2, 6)}`);
  expect((await owner.post(api(`/opportunities/${o.id}/contacts`), { contactId: person, role: 'business_owner' })).statusCode).toBe(201);
  const r = await patch(owner, o.id, {
    version: o.version, stage: 'solution_fit', confirmedProblem: 'Manual re-keying of onboarding forms',
    buyingPath: 'COO signs; IT security review; no procurement portal',
  });
  expect(r.statusCode, r.body).toBe(200);
  return { ...r.json().opportunity, businessOwnerContactId: person };
}

describe('1. API and UI enforce the same stage rules', () => {
  it('refuses an opportunity with no dated next action, and explains what to do', async () => {
    const a = await account(alice, 'Fictional Maple Wealth');
    const r = await alice.post(api('/opportunities'), { accountId: a, name: 'No next step', workflow: 'Reporting' });
    expect(r.statusCode).toBe(422);
    expect(r.json().error.code).toBe('stage_requirements');
    expect(r.json().error.details).toEqual([{ field: 'nextStep', message: 'Schedule a dated next action on this opportunity.' }]);
    const list = (await alice.get(api(`/opportunities?accountId=${a}`))).json().opportunities;
    expect(list).toHaveLength(0); // rolled back, task included
    const tasks = await db.query(`SELECT 1 FROM tasks WHERE account_id = $1`, [a]);
    expect(tasks.rowCount).toBe(0);
  });

  it('a board move with missing evidence is refused with exactly what the shared UI rule predicts', async () => {
    const a = await account(alice, 'Fictional Prairie Credit');
    const o = await opp(alice, a);
    const before = await get(alice, o.id);
    const uiPrediction = missingForStage('solution_fit', before.facts);
    expect(uiPrediction.map((m) => m.field)).toEqual(['businessOwner', 'confirmedProblem', 'buyingPath']);

    const r = await patch(alice, o.id, { version: o.version, stage: 'solution_fit' });
    expect(r.statusCode).toBe(422);
    expect(r.json().error.details).toEqual(uiPrediction);
    const after = await get(alice, o.id);
    expect(after.opportunity.stage).toBe('discovery');
    expect(after.opportunity.version).toBe(o.version);

    // Skipping stages is judged cumulatively, not just by the next column.
    const skip = await patch(alice, o.id, { version: o.version, stage: 'contracting' });
    expect(skip.json().error.details).toEqual(missingForStage('contracting', before.facts));
  });

  it('advances stage by stage once evidence exists; only the assigned engineer records feasibility', async () => {
    const a = await account(alice, 'Fictional Harbour Asset Management');
    let o = await toSolutionFit(alice, a, { solutionsEngineerUserId: engineer.userId });
    expect(o.stage).toBe('solution_fit');

    const repVerdict = await patch(alice, o.id, { version: o.version, feasibilityStatus: 'feasible' });
    expect(repVerdict.statusCode).toBe(403);
    const request = await patch(alice, o.id, { version: o.version, feasibilityStatus: 'requested' });
    expect(request.statusCode, request.body).toBe(200);
    o = request.json().opportunity;
    const today = (await engineer.get(api('/today'))).json();
    expect(today.technicalReviewRequests.map((x: { id: string }) => x.id)).toContain(o.id);

    const seCommercial = await patch(engineer, o.id, { version: o.version, scope: 'Should not be allowed' });
    expect(seCommercial.statusCode).toBe(403);
    const verdict = await patch(engineer, o.id, {
      version: o.version, feasibilityStatus: 'feasible_with_conditions', feasibilityNotes: 'Needs on-prem model hosting',
      systemsAndData: 'Document management system; CRM export', constraints: 'Data must stay in Canada',
    });
    expect(verdict.statusCode, verdict.body).toBe(200);
    o = verdict.json().opportunity;
    expect(o.feasibilityReviewedBy).toBe(engineer.userId);

    const noScope = await patch(alice, o.id, { version: o.version, stage: 'proposal' });
    expect(noScope.json().error.details.map((d: { field: string }) => d.field)).toEqual(['scope', 'targetDecisionDate']);
    const proposal = await patch(alice, o.id, { version: o.version, stage: 'proposal', scope: 'Intake for two form types', targetDecisionDate: '2027-02-15' });
    expect(proposal.statusCode, proposal.body).toBe(200);
    o = proposal.json().opportunity;
    const contracting = await patch(alice, o.id, { version: o.version, stage: 'contracting', proposalRef: 'Proposal v2 (fictional)' });
    expect(contracting.statusCode, contracting.body).toBe(200);
    o = contracting.json().opportunity;

    // An edit that removes required evidence is refused; the record is unchanged.
    const clear = await patch(alice, o.id, { version: o.version, buyingPath: null });
    expect(clear.statusCode).toBe(422);
    expect(clear.json().error.details[0].field).toBe('buyingPath');
    const full = await get(alice, o.id);
    const ownerLink = full.contacts.find((c: { role: string }) => c.role === 'business_owner');
    const unlink = await alice.del(api(`/opportunities/${o.id}/contacts/${ownerLink.id}`));
    expect(unlink.statusCode).toBe(422);
    expect((await get(alice, o.id)).contacts).toHaveLength(1);

    // Audit shows the attributed stage changes.
    const history = (await manager.get(api(`/history/opportunity/${o.id}`))).json().events;
    expect(history.filter((e: { action: string }) => e.action === 'stage_change').map((e: { actorName: string }) => e.actorName))
      .toEqual(['Alice Rep', 'Alice Rep', 'Alice Rep']);
  });

  it('closing: lost needs a reason; won needs a signed agreement and a signed revenue line; reopening is a manager correction', async () => {
    const a = await account(alice, 'Fictional Laurentian Family Office');
    const lost = await opp(alice, a);
    const noReason = await patch(alice, lost.id, { version: lost.version, stage: 'closed_lost' });
    expect(noReason.statusCode).toBe(422);
    expect(noReason.json().error.details).toEqual([{ field: 'lossReason', message: 'Give the loss reason.' }]);
    const closed = await patch(alice, lost.id, { version: lost.version, stage: 'closed_lost', lossReason: 'Chose to build in-house', revisitDate: '2027-09-01' });
    expect(closed.statusCode, closed.body).toBe(200);
    const c = closed.json().opportunity;
    expect(c.closedAt).toBeTruthy();
    expect((await patch(alice, c.id, { version: c.version, stage: 'discovery' })).statusCode).toBe(403);
    expect((await patch(manager, c.id, { version: c.version, stage: 'discovery' })).statusCode).toBe(400); // reason required
    const reopened = await patch(manager, c.id, { version: c.version, stage: 'discovery', reason: 'Buyer re-engaged after budget review' });
    expect(reopened.statusCode, reopened.body).toBe(200);
    expect(reopened.json().opportunity.closedAt).toBeNull();

    const won = await opp(alice, a, { name: 'Fictional pilot-only sale' });
    const early = await patch(alice, won.id, { version: won.version, stage: 'closed_won' });
    expect(early.json().error.details.map((d: { field: string }) => d.field)).toEqual(['signedAgreementRef', 'revenueLines']);
  });

  it('roles and conflicts apply to opportunities', async () => {
    const a = await account(alice, 'Fictional Fundy Lending');
    expect((await viewer.post(api('/opportunities'), { accountId: a, name: 'x', workflow: 'y', nextStep: { title: 't', dueAt: soon() } })).statusCode).toBe(403);
    const o = await opp(alice, a);
    expect((await outsider.get(api(`/opportunities/${o.id}`))).statusCode).toBe(403);
    expect((await outsider.get(api('/reports/summary'))).statusCode).toBe(403);
    expect((await bob.get(api(`/opportunities/${o.id}`))).statusCode).toBe(200);
    expect((await patch(bob, o.id, { version: o.version, name: 'Bob was here' })).statusCode).toBe(403);
    const first = await patch(alice, o.id, { version: o.version, blockers: 'Security questionnaire pending' });
    expect(first.statusCode).toBe(200);
    const stale = await patch(alice, o.id, { version: o.version, blockers: 'Overwrites?' });
    expect(stale.statusCode).toBe(409);
    expect(stale.json().error.details.current.blockers).toBe('Security questionnaire pending');
    expect((await patch(manager, o.id, { version: o.version + 1, name: 'Renamed' })).statusCode).toBe(400); // correction reason
  });
});

describe('2. pilot fees never affect ARR', () => {
  it('a signed pilot books one-time revenue while the recurring opportunity stays open and ARR is untouched', async () => {
    const asOf = '2026-06-30';
    const before = (await manager.get(api(`/reports/summary?asOf=${asOf}`))).json();
    const a = await account(alice, 'Fictional Cabot Private Capital');
    const o = await toSolutionFit(alice, a, { expectedArrMinor: 120_000_00, valueBasis: 'estimate', solutionsEngineerUserId: engineer.userId });

    // Pilot status gates
    const bad = await alice.post(api(`/opportunities/${o.id}/pilots`), { name: 'Intake pilot', status: 'contracted' });
    expect(bad.statusCode).toBe(422);
    expect(bad.json().error.details.map((d: { field: string }) => d.field))
      .toEqual(['sponsorContactId', 'scope', 'baseline', 'successMetric', 'acceptanceCriteria', 'decisionDate']);
    const pilotRes = await alice.post(api(`/opportunities/${o.id}/pilots`), {
      name: 'Intake pilot', status: 'contracted', sponsorContactId: o.businessOwnerContactId, scope: 'One form type, 6 weeks',
      baseline: '22 minutes per file (buyer-reported)', successMetric: 'Minutes per file', target: 'Under 8 minutes',
      acceptanceCriteria: '95% field accuracy on 200 files', decisionDate: '2026-05-30',
    });
    expect(pilotRes.statusCode, pilotRes.body).toBe(201);
    const pilot = pilotRes.json().pilot;

    // Pilot fee line: a rep may propose it but only a manager may record it as signed.
    const repSigned = await alice.post(api(`/opportunities/${o.id}/revenue-lines`), {
      kind: 'pilot', pilotId: pilot.id, description: 'Pilot fee', currency: 'USD', amountMinor: 25_000_00,
      status: 'signed', agreementRef: 'PILOT-001 (fictional)', signedOn: '2026-03-01',
    });
    expect(repSigned.statusCode).toBe(403);
    const proposed = await alice.post(api(`/opportunities/${o.id}/revenue-lines`), {
      kind: 'pilot', pilotId: pilot.id, description: 'Pilot fee', currency: 'USD', amountMinor: 25_000_00,
    });
    expect(proposed.statusCode, proposed.body).toBe(201);
    const line = proposed.json().revenueLine;
    const signed = await manager.patch(api(`/revenue-lines/${line.id}`), {
      version: line.version, status: 'signed', agreementRef: 'PILOT-001 (fictional)', signedOn: '2026-03-01',
    });
    expect(signed.statusCode, signed.body).toBe(200);

    // A pilot fee cannot be made recurring or activated into ARR.
    const s = signed.json().revenueLine;
    expect((await manager.patch(api(`/revenue-lines/${s.id}`), { version: s.version, activatedOn: '2026-03-02', reason: 'try to activate' })).statusCode).toBe(400);
    expect((await manager.patch(api(`/revenue-lines/${s.id}`), { version: s.version, recurringInterval: 'month', reason: 'try to make recurring' })).statusCode).toBe(400);

    const after = (await manager.get(api(`/reports/summary?asOf=${asOf}`))).json();
    expect(after.liveArr.USD.minor).toBe(before.liveArr.USD.minor);
    expect(after.signedRecurringBookings.USD.minor).toBe(before.signedRecurringBookings.USD.minor);
    expect(after.qualifiedArrPipeline.USD.knownMinor - before.qualifiedArrPipeline.USD.knownMinor).toBe(120_000_00);
    expect(after.oneTimeBookings.USD.pilotMinor - before.oneTimeBookings.USD.pilotMinor).toBe(25_000_00);
    expect((await get(alice, o.id)).opportunity.stage).toBe('solution_fit'); // recurring opportunity remains open

    // Pilot result needs actual results recorded, by the assigned engineer.
    const p = (await get(alice, o.id)).pilots[0];
    expect((await engineer.patch(api(`/pilots/${p.id}`), { version: p.version, status: 'passed' })).statusCode).toBe(422);
    const passed = await engineer.patch(api(`/pilots/${p.id}`), { version: p.version, status: 'passed', results: '7.5 minutes per file; 96.4% accuracy' });
    expect(passed.statusCode, passed.body).toBe(200);
  });

  it('recurring lines: signed bookings include future starts; live ARR needs activation and effective dates; currencies stay separate', async () => {
    const a = await account(alice, 'Fictional Rideau Wealth Partners');
    const o = await toSolutionFit(alice, a, { expectedArrMinor: 90_000_00, valueBasis: 'buyer_confirmed', currency: 'CAD' });
    const asOf = '2026-06-30';
    const base = (await manager.get(api(`/reports/summary?asOf=${asOf}`))).json();
    const r = await manager.post(api(`/opportunities/${o.id}/revenue-lines`), {
      kind: 'recurring', description: 'Managed operations', currency: 'CAD', amountMinor: 7_500_00, recurringInterval: 'month',
      status: 'signed', agreementRef: 'MSA-7 (fictional)', signedOn: '2026-06-01', startDate: '2026-09-01', endDate: '2027-08-31',
    });
    expect(r.statusCode, r.body).toBe(201);
    let rep = (await manager.get(api(`/reports/summary?asOf=${asOf}`))).json();
    expect(rep.signedRecurringBookings.CAD.minor - base.signedRecurringBookings.CAD.minor).toBe(90_000_00);
    expect(rep.liveArr.CAD.minor).toBe(base.liveArr.CAD.minor); // future start, not activated
    expect(rep.signedRecurringBookings.USD).toEqual(base.signedRecurringBookings.USD); // never mixed into USD

    const line = r.json().revenueLine;
    const act = await manager.patch(api(`/revenue-lines/${line.id}`), { version: line.version, activatedOn: '2026-09-01', reason: 'Go-live confirmed' });
    expect(act.statusCode, act.body).toBe(200);
    rep = (await manager.get(api(`/reports/summary?asOf=2026-10-01`))).json();
    expect(rep.liveArr.CAD.minor - base.liveArr.CAD.minor).toBe(90_000_00);
    rep = (await manager.get(api(`/reports/summary?asOf=2027-09-15`))).json(); // after end date
    expect(rep.liveArr.CAD.lines).toBe(0);
  });

  it('a pilot-only sale closes won with zero ARR; the later subscription is a linked purchase counted once', async () => {
    const a = await account(alice, 'Fictional Kootenay Trust');
    const o = await opp(alice, a, { name: 'Pilot-only engagement', expectedArrMinor: 0, valueBasis: 'buyer_confirmed' });
    await manager.post(api(`/opportunities/${o.id}/revenue-lines`), {
      kind: 'pilot', description: 'Pilot fee', currency: 'USD', amountMinor: 15_000_00, status: 'signed', agreementRef: 'P-9 (fictional)', signedOn: '2026-02-01',
    });
    const cur = (await get(alice, o.id)).opportunity;
    const won = await patch(alice, o.id, { version: cur.version, stage: 'closed_won', signedAgreementRef: 'P-9 (fictional)' });
    expect(won.statusCode, won.body).toBe(200);

    // Cancelling the only signed line of a closed-won deal would remove its evidence: refused.
    const line = (await get(alice, o.id)).revenueLines[0];
    const cancel = await manager.patch(api(`/revenue-lines/${line.id}`), { version: line.version, status: 'cancelled', reason: 'test' });
    expect(cancel.statusCode).toBe(422);

    const base = (await manager.get(api('/reports/summary?asOf=2026-12-01&from=2026-01-01'))).json();
    const follow = await opp(alice, a, { name: 'Subscription after pilot', parentOpportunityId: o.id, expectedArrMinor: 60_000_00, valueBasis: 'estimate' });
    await manager.post(api(`/opportunities/${follow.id}/revenue-lines`), {
      kind: 'recurring', description: 'Subscription', currency: 'USD', amountMinor: 60_000_00, recurringInterval: 'year',
      status: 'signed', agreementRef: 'SUB-1 (fictional)', signedOn: '2026-11-01', startDate: '2026-11-01', activatedOn: '2026-11-01',
    });
    const rep = (await manager.get(api('/reports/summary?asOf=2026-12-01&from=2026-01-01'))).json();
    expect(rep.liveArr.USD.minor - base.liveArr.USD.minor).toBe(60_000_00); // once, not pilot + parent + subscription
    expect(rep.oneTimeBookings.USD.pilotMinor).toBe(base.oneTimeBookings.USD.pilotMinor);
    expect((await get(alice, o.id)).followOns.map((f: { id: string }) => f.id)).toEqual([follow.id]);
  });
});

describe('3. unpriced and zero remain distinct', () => {
  it('unknown value is counted as unpriced, zero is a known value, and a value must say whether it is an estimate', async () => {
    const a = await account(alice, 'Fictional Okanagan Capital');
    const base = (await manager.get(api('/reports/summary'))).json();
    const noBasis = await alice.post(api('/opportunities'), {
      accountId: a, name: 'x', workflow: 'y', expectedArrMinor: 50_000_00, nextStep: { title: 't', dueAt: soon() },
    });
    expect(noBasis.statusCode).toBe(400);

    const unpriced = await toSolutionFit(alice, a);
    expect(unpriced.expectedArrMinor).toBeNull();
    expect(unpriced.valueBasis).toBeNull();
    const zero = await toSolutionFit(alice, a, { expectedArrMinor: 0, valueBasis: 'buyer_confirmed' });
    expect(zero.expectedArrMinor).toBe(0);
    await opp(alice, a, { expectedArrMinor: 999_00, valueBasis: 'estimate' }); // Discovery: visible, excluded

    const rep = (await manager.get(api('/reports/summary'))).json();
    const d = (k: 'unpricedCount' | 'pricedCount' | 'knownMinor') => rep.qualifiedArrPipeline.USD[k] - base.qualifiedArrPipeline.USD[k];
    expect(d('unpricedCount')).toBe(1);
    expect(d('pricedCount')).toBe(1);
    expect(d('knownMinor')).toBe(0);
    const disc = rep.byStage.find((s: { stage: string }) => s.stage === 'discovery');
    expect(disc.inQualifiedPipeline).toBe(false);

    // Clearing a value returns it to unpriced (and clears its basis), rather than storing 0.
    const cleared = await patch(alice, zero.id, { version: zero.version, expectedArrMinor: null });
    expect(cleared.statusCode, cleared.body).toBe(200);
    expect(cleared.json().opportunity.expectedArrMinor).toBeNull();
    expect(cleared.json().opportunity.valueBasis).toBeNull();

    // Proposed lines may be unpriced; signed lines may not.
    const line = await alice.post(api(`/opportunities/${unpriced.id}/revenue-lines`), { kind: 'project', description: 'Implementation', currency: 'USD' });
    expect(line.statusCode).toBe(201);
    expect(line.json().revenueLine.amountMinor).toBeNull();
    const l = line.json().revenueLine;
    const signNoAmount = await manager.patch(api(`/revenue-lines/${l.id}`), { version: l.version, status: 'signed', agreementRef: 'X', signedOn: '2026-12-01' });
    expect(signNoAmount.statusCode).toBe(400);
    expect(signNoAmount.json().error.details[0].field).toBe('amountMinor');
  });
});

describe('product lines, Today and the shared money helpers', () => {
  it('product lines are admin-configured and validated on opportunities', async () => {
    expect((await alice.post(api('/product-lines'), { key: 'implementation', label: 'Implementation' })).statusCode).toBe(403);
    expect((await admin.post(api('/product-lines'), { key: 'implementation', label: 'Implementation' })).statusCode).toBe(201);
    const a = await account(alice, 'Fictional Yukon Holdings');
    const bad = await alice.post(api('/opportunities'), { accountId: a, name: 'x', workflow: 'y', productLines: ['made_up'], nextStep: { title: 't', dueAt: soon() } });
    expect(bad.statusCode).toBe(400);
    const ok = await opp(alice, a, { productLines: ['implementation'] });
    expect(ok.productLines).toEqual(['implementation']);
  });

  it('Today lists my open opportunities that have lost their next step', async () => {
    const a = await account(alice, 'Fictional Gaspé Advisors');
    const o = await opp(alice, a);
    const task = (await get(alice, o.id)).tasks[0];
    await alice.patch(api(`/tasks/${task.id}`), { version: task.version, status: 'completed' });
    const today = (await alice.get(api('/today'))).json();
    expect(today.opportunitiesWithoutNextStep.map((x: { id: string }) => x.id)).toContain(o.id);
    // Logging a note with a next step on the opportunity restores it.
    const log = await alice.post(api(`/accounts/${a}/log`), { note: 'Spoke to ops lead', opportunityId: o.id, nextStep: { title: 'Send recap', dueAt: soon() } });
    expect(log.statusCode, log.body).toBe(201);
    expect((await get(alice, o.id)).facts.hasOpenNextStep).toBe(true);
  });

  it('parses money without floating point and keeps blank distinct from zero', () => {
    expect(parseMoneyToMinor('')).toBeNull();
    expect(parseMoneyToMinor('0')).toBe(0);
    expect(parseMoneyToMinor('12,500.5')).toBe(1_250_050);
    expect(parseMoneyToMinor('0.29')).toBe(29);
    expect(parseMoneyToMinor('1.234')).toBe('invalid');
    expect(parseMoneyToMinor('-5')).toBe('invalid');
    expect(formatMinor(null, 'USD')).toBe('Unpriced');
    expect(formatMinor(0, 'CAD')).toBe('CAD 0');
    expect(annualizedRecurringMinor({ kind: 'pilot', amountMinor: 100, recurringInterval: 'month' })).toBeNull();
    expect(annualizedRecurringMinor({ kind: 'recurring', amountMinor: 100, recurringInterval: 'quarter' })).toBe(400);
  });

  it('summarizeRevenue never counts pilot, project or pass-through money as ARR', () => {
    const line = { currency: 'USD', amountMinor: 1000, recurringInterval: null, startDate: null, endDate: null, signedOn: '2026-01-01', activatedOn: null };
    const r = summarizeRevenue([
      { ...line, kind: 'pilot' }, { ...line, kind: 'project' }, { ...line, kind: 'pass_through' },
      { ...line, kind: 'recurring', recurringInterval: 'month', activatedOn: '2026-01-01' },
    ], '2026-06-30', '2026-01-01');
    expect(r.liveArr.USD).toEqual({ minor: 12_000, lines: 1 });
    expect(r.signedRecurringBookings.USD).toEqual({ minor: 12_000, lines: 1 });
    expect(r.oneTimeBookings.USD).toEqual({ pilotMinor: 1000, projectMinor: 1000, totalMinor: 2000 });
    expect(r.passThrough.USD.minor).toBe(1000);
    expect(r.liveArr.CAD.minor).toBe(0);
  });
});
