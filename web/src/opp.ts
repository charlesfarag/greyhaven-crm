import type { OpportunityFacts } from '@domain/pipeline';

export const VALUE_BASIS_LABELS: Record<string, string> = {
  estimate: 'Estimate', buyer_confirmed: 'Buyer-confirmed', priced_proposal: 'Priced proposal',
};
export const COST_BASIS_LABELS: Record<string, string> = {
  unknown: 'Unknown', buyer_reported: 'Buyer-reported', greyhaven_estimate: 'Greyhaven estimate', mixed: 'Mixed',
};
export const FEASIBILITY_LABELS: Record<string, string> = {
  not_requested: 'Not requested', requested: 'Review requested', feasible: 'Feasible',
  feasible_with_conditions: 'Feasible with conditions', not_feasible: 'Not feasible',
};
export const BUYING_ROLE_LABELS: Record<string, string> = {
  business_owner: 'Business owner', economic_buyer: 'Economic buyer', champion: 'Champion',
  technical_evaluator: 'Technical evaluator', security_reviewer: 'Security reviewer', procurement: 'Procurement',
  legal: 'Legal', end_user: 'End user', influencer: 'Influencer', other: 'Other',
};
export const PILOT_STATUS_LABELS: Record<string, string> = {
  proposed: 'Proposed', contracted: 'Contracted', running: 'Running', passed: 'Passed', failed: 'Failed', cancelled: 'Cancelled',
};
export const KIND_LABELS: Record<string, string> = {
  pilot: 'Pilot fee (one-time)', project: 'Implementation / project (one-time)', recurring: 'Recurring', pass_through: 'Pass-through',
};
export const INTERVAL_LABELS: Record<string, string> = { month: 'per month', quarter: 'per quarter', year: 'per year' };

/** Picks the stage-rule inputs from an opportunity row returned by the API. */
export function factsFrom(o: any): OpportunityFacts {
  return {
    accountId: o.accountId, workflow: o.workflow, ownerUserId: o.ownerUserId, hasOpenNextStep: o.hasOpenNextStep,
    hasBusinessOwner: o.hasBusinessOwner, confirmedProblem: o.confirmedProblem, buyingPath: o.buyingPath,
    feasibilityStatus: o.feasibilityStatus, scope: o.scope, targetDecisionDate: o.targetDecisionDate,
    proposalRef: o.proposalRef, signedAgreementRef: o.signedAgreementRef,
    signedRevenueLineCount: o.signedRevenueLineCount, lossReason: o.lossReason,
  };
}

export const fmtDay = (d: string | null | undefined) => (d ? new Date(`${d}T12:00:00`).toLocaleDateString(undefined, { dateStyle: 'medium' }) : '—');
export const daysSince = (d: string) => Math.floor((Date.now() - new Date(d).getTime()) / 86400_000);
