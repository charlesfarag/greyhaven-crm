import { createContext, useContext } from 'react';
export interface Session {
  user: { id: string; email: string; displayName: string };
  workspaceId: string;
  role: string;
  members: { userId: string; displayName: string; role: string; active: boolean }[];
}
export const SessionContext = createContext<Session | null>(null);
export const useSession = () => useContext(SessionContext)!;
export const ws = (s: Session, p: string) => `/api/workspaces/${s.workspaceId}${p}`;
