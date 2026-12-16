/**
 * Role policy (milestones 1 and 2). Pure functions so they are trivially testable;
 * every route calls these on the server. The browser never decides access.
 */
export type Role = 'admin' | 'sales_manager' | 'sales_rep' | 'solutions_engineer' | 'viewer';

export interface Actor {
  userId: string;
  workspaceId: string;
  role: Role;
}

const MANAGES_RECORDS: Role[] = ['admin', 'sales_manager'];

export const can = {
  readSharedRecords: (_a: Actor) => true, // every active member; viewers may be narrowed later
  createAccount: (a: Actor) => a.role !== 'viewer' && a.role !== 'solutions_engineer',
  createContact: (a: Actor) => a.role !== 'viewer',
  /** Edit an account or contact. Reps edit only what they own; managers can correct anything. */
  editRecord: (a: Actor, ownerUserId: string | null) =>
    MANAGES_RECORDS.includes(a.role) || (a.role === 'sales_rep' && ownerUserId === a.userId),
  /** Changing ownership is a manager action; a rep may only claim an unowned record. */
  reassignOwner: (a: Actor, currentOwner: string | null, newOwner: string | null) =>
    MANAGES_RECORDS.includes(a.role) ||
    (a.role === 'sales_rep' && currentOwner === null && newOwner === a.userId),
  addNote: (a: Actor) => a.role !== 'viewer',
  createTask: (a: Actor, ownerUserId: string) =>
    a.role !== 'viewer' && (ownerUserId === a.userId || MANAGES_RECORDS.includes(a.role)),
  updateTask: (a: Actor, taskOwner: string) =>
    a.role !== 'viewer' && (taskOwner === a.userId || MANAGES_RECORDS.includes(a.role)),
  archive: (a: Actor) => MANAGES_RECORDS.includes(a.role),
  manageMembers: (a: Actor) => a.role === 'admin',
  readAudit: (a: Actor) => a.role !== 'viewer',

  // ---- Milestone 2: opportunities, pilots, revenue lines
  createOpportunity: (a: Actor) => MANAGES_RECORDS.includes(a.role) || a.role === 'sales_rep',
  /** Commercial fields and stage: managers, or the owning rep. */
  editOpportunity: (a: Actor, o: OppAccess) =>
    MANAGES_RECORDS.includes(a.role) || (a.role === 'sales_rep' && o.ownerUserId === a.userId),
  /** Technical-review fields: the above, plus the solutions engineer assigned to the opportunity. */
  editTechnicalReview: (a: Actor, o: OppAccess) =>
    can.editOpportunity(a, o) || (a.role === 'solutions_engineer' && o.solutionsEngineerUserId === a.userId),
  /** Only an engineer (or admin) can record a feasibility verdict. Reps can request one. */
  recordFeasibilityVerdict: (a: Actor, o: OppAccess) =>
    a.role === 'admin' || (a.role === 'solutions_engineer' && o.solutionsEngineerUserId === a.userId),
  /** Pilots: commercial owners plus the assigned engineer (who records results). */
  editPilot: (a: Actor, o: OppAccess) => can.editTechnicalReview(a, o),
  /** Proposed revenue lines: whoever can edit the opportunity. */
  editRevenueLine: (a: Actor, o: OppAccess) => can.editOpportunity(a, o),
  /** Signing or activating a line changes bookings and ARR, so it is a manager action. */
  commitRevenue: (a: Actor) => MANAGES_RECORDS.includes(a.role),
  /** Reopening a closed opportunity is a correction. */
  reopenOpportunity: (a: Actor) => MANAGES_RECORDS.includes(a.role),
  manageProductLines: (a: Actor) => a.role === 'admin',
};

export interface OppAccess {
  ownerUserId: string | null;
  solutionsEngineerUserId: string | null;
}

/** Managers editing a record owned by someone else must give an attributed reason. */
export function correctionReasonRequired(a: Actor, ownerUserId: string | null): boolean {
  return MANAGES_RECORDS.includes(a.role) && ownerUserId !== null && ownerUserId !== a.userId;
}
