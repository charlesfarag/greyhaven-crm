import { domainToASCII } from 'node:url';

/**
 * Normalize a website, URL or email address into a bare registrable host for
 * duplicate detection. Returns null when nothing usable is present.
 * This is a duplicate *signal* only; it never decides that two accounts are the same.
 */
export function normalizeDomain(input: string | null | undefined): string | null {
  if (!input) return null;
  let s = input.trim().toLowerCase();
  if (!s) return null;
  const at = s.lastIndexOf('@');
  if (at >= 0 && !s.includes('/')) s = s.slice(at + 1);
  if (!/^[a-z][a-z0-9+.-]*:\/\//.test(s)) s = `http://${s}`;
  let host: string;
  try {
    host = new URL(s).hostname;
  } catch {
    return null;
  }
  host = domainToASCII(host).replace(/\.$/, '');
  host = host.replace(/^www\d*\./, '');
  if (!host.includes('.') || /^\d+(\.\d+){3}$/.test(host)) return null;
  return host;
}

const LEGAL_SUFFIXES =
  /\b(inc|incorporated|corp|corporation|ltd|limited|llc|llp|lp|ltee|ltée|co|company|plc|ulc|s\.?e\.?n\.?c\.?)\.?$/i;

/** Lowercase, accent-folded, punctuation-free company name used for "similar name" suggestions. */
export function normalizeName(name: string): string {
  let s = name
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  for (let i = 0; i < 2; i++) s = s.replace(LEGAL_SUFFIXES, '').trim();
  return s.replace(/^the /, '');
}
