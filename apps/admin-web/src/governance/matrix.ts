import type { GovCell, GovMatrix, GovRole } from '../api';

/*
 * The tool matrix as the console shows it: the effective permission of an agent for a tool, computed with the same rule
 * as the governance policy (policies/governance/tools.rego): the most specific matching pattern decides, equally
 * specific patterns must all allow, no pattern means denied. Display only; the governance server decides.
 */

export const ROLES: GovRole[] = ['user', 'approver', 'admin'];
export const ROLE_LABEL: Record<GovRole, string> = { user: 'User', approver: 'Approver', admin: 'Admin' };

const glob = (p: string) => new RegExp(`^${p.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
const specificity = (p: string) => p.replace(/\*/g, '').length;

export interface Effective {
  /** Deciding patterns (more than one when equally specific). */
  rules: string[];
  service: boolean;
  /** Roles that pass every deciding pattern. */
  roles: GovRole[];
  /** People named in every deciding pattern. */
  people: string[];
}

export function effective(m: GovMatrix, agent: string, tool: string): Effective {
  const cells = m.agents[agent] ?? {};
  const matching = Object.keys(cells).filter((p) => glob(p).test(tool));
  if (!matching.length) return { rules: [], service: false, roles: [], people: [] };
  const best = Math.max(...matching.map(specificity));
  const top = matching.filter((p) => specificity(p) === best).sort();
  const cs = top.map((p) => cells[p]!);
  return {
    rules: top,
    service: cs.every((c) => c.service),
    roles: ROLES.filter((r) => cs.every((c) => c.roles.includes(r))),
    people: cs.reduce<string[]>((acc, c, i) => (i === 0 ? [...c.people] : acc.filter((x) => c.people.includes(x))), []),
  };
}

export const emptyCell = (): GovCell => ({ service: false, roles: [], people: [] });
export const grantsAnything = (c: GovCell) => c.service || c.roles.length > 0 || c.people.length > 0;

export function upstreamOf(tool: string) {
  const i = tool.indexOf('__');
  return i > 0 ? tool.slice(0, i) : tool;
}

/** Normalised copy (sorted keys, roles in order, people lower-case and unique) for comparing drafts. */
export function normalize(m: GovMatrix): GovMatrix {
  const sort = <T,>(o: Record<string, T>) => Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));
  return {
    agents: sort(Object.fromEntries(Object.entries(m.agents).map(([a, cells]) => [a, sort(Object.fromEntries(Object.entries(cells).map(([p, c]) => [p, { service: c.service, roles: ROLES.filter((r) => c.roles.includes(r)), people: [...new Set(c.people.map((x) => x.toLowerCase()))].sort() }])))]))),
  };
}

export const sameMatrix = (a: GovMatrix, b: GovMatrix) => JSON.stringify(normalize(a)) === JSON.stringify(normalize(b));
