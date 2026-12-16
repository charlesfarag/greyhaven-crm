/**
 * Role policy for milestone 1. Pure functions so they are trivially testable;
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
};

/** Managers editing a record owned by someone else must give an attributed reason. */
export function correctionReasonRequired(a: Actor, ownerUserId: string | null): boolean {
  return MANAGES_RECORDS.includes(a.role) && ownerUserId !== null && ownerUserId !== a.userId;
}
