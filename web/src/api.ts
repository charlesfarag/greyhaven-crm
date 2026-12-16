export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: any) { super(message); }
}

export async function api<T = any>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(path, {
    method: init.method ?? 'GET',
    credentials: 'same-origin',
    headers: init.body !== undefined ? { 'content-type': 'application/json' } : {},
    body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
  });
  const data = res.headers.get('content-type')?.includes('json') ? await res.json() : null;
  if (!res.ok) throw new ApiError(res.status, data?.error?.code ?? 'error', data?.error?.message ?? res.statusText, data?.error?.details);
  return data as T;
}

export const STATUS_LABELS: Record<string, string> = {
  research: 'Research', ready_to_contact: 'Ready to contact', contacted: 'Contacted',
  engaged: 'Engaged', nurture: 'Nurture', disqualified: 'Disqualified',
};
export const ROLE_LABELS: Record<string, string> = {
  admin: 'Admin', sales_manager: 'Sales manager', sales_rep: 'Sales rep', solutions_engineer: 'Solutions engineer', viewer: 'Viewer',
};

export const fmtDate = (d: string | null) => (d ? new Date(d).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '');
export const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
