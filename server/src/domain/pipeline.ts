/**
 * Commercial rules shared by the API and the React UI.
 *
 * This file must stay dependency-free: the web app imports it directly (via the `@domain` alias)
 * so a board move, a record edit and an API call are judged by exactly the same code.
 * The server is the authority; the UI uses these functions only to explain what is missing
 * before a request is sent.
 */

export const STAGES = ['discovery', 'solution_fit', 'proposal', 'contracting', 'closed_won', 'closed_lost'] as const;
export type Stage = (typeof STAGES)[number];
export const OPEN_STAGES: readonly Stage[] = ['discovery', 'solution_fit', 'proposal', 'contracting'];
/** Qualified ARR pipeline: open opportunities at Solution fit or later. Discovery is visible but excluded. */
export const QUALIFIED_STAGES: readonly Stage[] = ['solution_fit', 'proposal', 'contracting'];
export const CLOSED_STAGES: readonly Stage[] = ['closed_won', 'closed_lost'];

export const STAGE_LABELS: Record<Stage, string> = {
  discovery: 'Discovery', solution_fit: 'Solution fit', proposal: 'Proposal',
  contracting: 'Contracting', closed_won: 'Closed won', closed_lost: 'Closed lost',
};

export const isOpenStage = (s: Stage) => OPEN_STAGES.includes(s);
export const isQualifiedStage = (s: Stage) => QUALIFIED_STAGES.includes(s);

/**
 * Everything the stage rules look at. The server builds this from the database
 * (see `loadOpportunityFacts`), returns it with every opportunity, and the UI passes it back
 * into `missingForStage` unchanged, or merged with an unsaved draft.
 */
export interface OpportunityFacts {
  accountId: string | null;
  workflow: string | null;
  ownerUserId: string | null;
  /** An open task on this opportunity with a due date. */
  hasOpenNextStep: boolean;
  /** At least one linked contact with the business_owner buying role. */
  hasBusinessOwner: boolean;
  confirmedProblem: string | null;
  buyingPath: string | null;
  feasibilityStatus: string;
  scope: string | null;
  targetDecisionDate: string | null;
  proposalRef: string | null;
  signedAgreementRef: string | null;
  /** Signed revenue lines (any kind) on this opportunity. */
  signedRevenueLineCount: number;
  lossReason: string | null;
}

export interface Requirement {
  field: string;
  /** Says what the rep needs to do next, not just what is absent. */
  message: string;
}

const blank = (v: string | null | undefined) => v == null || v.trim() === '';
const FEASIBLE = ['feasible', 'feasible_with_conditions'];

type Rule = { field: string; ok: (f: OpportunityFacts) => boolean; message: string };

const DISCOVERY: Rule[] = [
  { field: 'accountId', ok: (f) => !!f.accountId, message: 'Link the opportunity to an account.' },
  { field: 'workflow', ok: (f) => !blank(f.workflow), message: 'Describe the workflow hypothesis.' },
  { field: 'ownerUserId', ok: (f) => !!f.ownerUserId, message: 'Assign an owner.' },
  { field: 'nextStep', ok: (f) => f.hasOpenNextStep, message: 'Schedule a dated next action on this opportunity.' },
];
const SOLUTION_FIT: Rule[] = [
  ...DISCOVERY,
  { field: 'businessOwner', ok: (f) => f.hasBusinessOwner, message: 'Add the named business owner to the buying committee.' },
  { field: 'confirmedProblem', ok: (f) => !blank(f.confirmedProblem), message: 'Record the problem the buyer confirmed.' },
  { field: 'buyingPath', ok: (f) => !blank(f.buyingPath), message: 'Record the buying path: who signs, procurement and security review.' },
];
const PROPOSAL: Rule[] = [
  ...SOLUTION_FIT,
  { field: 'feasibilityStatus', ok: (f) => FEASIBLE.includes(f.feasibilityStatus), message: 'Get an engineer to review technical feasibility and mark it feasible.' },
  { field: 'scope', ok: (f) => !blank(f.scope), message: 'Define the proposed scope.' },
  { field: 'targetDecisionDate', ok: (f) => !!f.targetDecisionDate, message: 'Set a target decision date.' },
];
const CONTRACTING: Rule[] = [
  ...PROPOSAL,
  { field: 'proposalRef', ok: (f) => !blank(f.proposalRef), message: 'Reference the proposal and version the buyer is reviewing.' },
];
// Closing does not need an open next step. Won needs the signed agreement and its revenue breakdown.
const CLOSED_WON: Rule[] = [
  DISCOVERY[0]!, DISCOVERY[2]!,
  { field: 'signedAgreementRef', ok: (f) => !blank(f.signedAgreementRef), message: 'Reference the signed agreement.' },
  { field: 'revenueLines', ok: (f) => f.signedRevenueLineCount > 0, message: 'Record at least one signed revenue line (pilot, project or recurring).' },
];
const CLOSED_LOST: Rule[] = [
  { field: 'lossReason', ok: (f) => !blank(f.lossReason), message: 'Give the loss reason.' },
];

const RULES: Record<Stage, Rule[]> = {
  discovery: DISCOVERY, solution_fit: SOLUTION_FIT, proposal: PROPOSAL,
  contracting: CONTRACTING, closed_won: CLOSED_WON, closed_lost: CLOSED_LOST,
};

/** Evidence still missing before an opportunity may be in `stage`. Empty means allowed. */
export function missingForStage(stage: Stage, facts: OpportunityFacts): Requirement[] {
  return RULES[stage].filter((r) => !r.ok(facts)).map(({ field, message }) => ({ field, message }));
}

/**
 * Edits that keep the stage must not remove evidence the current stage relies on.
 * Gaps that already existed (e.g. a next step completed since) do not block unrelated edits;
 * the Today screen surfaces those instead.
 */
export function newGapsFromEdit(stage: Stage, before: OpportunityFacts, after: OpportunityFacts): Requirement[] {
  const had = new Set(missingForStage(stage, before).map((r) => r.field));
  return missingForStage(stage, after).filter((r) => !had.has(r.field));
}

// ---------------------------------------------------------------- pilots

export const PILOT_STATUSES = ['proposed', 'contracted', 'running', 'passed', 'failed', 'cancelled'] as const;
export type PilotStatus = (typeof PILOT_STATUSES)[number];

export interface PilotFacts {
  sponsorContactId: string | null;
  scope: string | null;
  baseline: string | null;
  successMetric: string | null;
  acceptanceCriteria: string | null;
  decisionDate: string | null;
  results: string | null;
}

/** A pilot is contracted only with a sponsor, scope, baseline, success metric, acceptance criteria and decision date. */
export function missingForPilotStatus(status: PilotStatus, p: PilotFacts): Requirement[] {
  const out: Requirement[] = [];
  if (['contracted', 'running', 'passed', 'failed'].includes(status)) {
    if (!p.sponsorContactId) out.push({ field: 'sponsorContactId', message: 'Name the buyer-side sponsor.' });
    if (blank(p.scope)) out.push({ field: 'scope', message: 'Define the pilot scope.' });
    if (blank(p.baseline)) out.push({ field: 'baseline', message: 'Record the baseline the pilot is measured against.' });
    if (blank(p.successMetric)) out.push({ field: 'successMetric', message: 'Set the success metric.' });
    if (blank(p.acceptanceCriteria)) out.push({ field: 'acceptanceCriteria', message: 'Agree acceptance criteria.' });
    if (!p.decisionDate) out.push({ field: 'decisionDate', message: 'Set the decision date.' });
  }
  if (['passed', 'failed'].includes(status) && blank(p.results)) {
    out.push({ field: 'results', message: 'Record the actual results before marking the pilot passed or failed.' });
  }
  return out;
}

// ---------------------------------------------------------------- money

export const CURRENCIES = ['USD', 'CAD'] as const;
export type Currency = (typeof CURRENCIES)[number];
export const REVENUE_KINDS = ['pilot', 'project', 'recurring', 'pass_through'] as const;
export type RevenueKind = (typeof REVENUE_KINDS)[number];
export const INTERVALS_PER_YEAR = { month: 12, quarter: 4, year: 1 } as const;
export type RecurringInterval = keyof typeof INTERVALS_PER_YEAR;

/** Annualized value of a revenue line. Only recurring lines have one; every other kind returns null. */
export function annualizedRecurringMinor(line: { kind: RevenueKind; amountMinor: number | null; recurringInterval: RecurringInterval | null }): number | null {
  if (line.kind !== 'recurring' || line.amountMinor == null || !line.recurringInterval) return null;
  return line.amountMinor * INTERVALS_PER_YEAR[line.recurringInterval];
}

/**
 * Parses a user-typed amount in major units ("12,500.50") to integer minor units without floating point.
 * Blank returns null (unknown), which is distinct from "0".
 */
export function parseMoneyToMinor(input: string): number | null | 'invalid' {
  const s = input.trim().replace(/[,\s]/g, '').replace(/^\$/, '');
  if (s === '') return null;
  const m = /^(\d{1,13})(?:\.(\d{1,2}))?$/.exec(s);
  if (!m) return 'invalid';
  return Number(m[1]) * 100 + Number((m[2] ?? '').padEnd(2, '0'));
}

export function formatMinor(minor: number | null | undefined, currency: string): string {
  if (minor == null) return 'Unpriced';
  const major = Math.trunc(minor / 100);
  const cents = minor % 100;
  return `${currency} ${major.toLocaleString('en-US')}${cents ? `.${String(cents).padStart(2, '0')}` : ''}`;
}
