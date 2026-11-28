import type { GovAccessRules, GovAccessValue, GovAgentAccess, GovOntology, GovReadWrite } from '../api';

/*
 * Ontology access as the console shows it (same rule as policies/governance/access.rego): a class entry decides; without
 * one, the stricter of the domain and the data-class entry; without either, allow. Display only.
 */

export const VALUES: GovAccessValue[] = ['allow', 'user', 'deny'];
export const VALUE_LABEL: Record<GovAccessValue, string> = { allow: 'allowed', user: 'only under a user', deny: 'denied' };
export const DATA_CLASSES = ['public', 'internal', 'confidential'] as const;
const RANK: Record<GovAccessValue, number> = { deny: 0, user: 1, allow: 2 };

export const emptyAgent = (): GovAgentAccess => ({ classes: {}, domains: {}, data_classes: {} });

export function inherited(rules: GovAccessRules, ont: GovOntology, agent: string, cls: string, kind: 'read' | 'write'): { value: GovAccessValue; source: string } {
  const r = rules.agents[agent];
  if (!r) return { value: 'allow', source: 'default' };
  const c = ont.classes[cls];
  const vs: Array<[GovAccessValue, string]> = [];
  if (c?.mcp_group && r.domains[c.mcp_group]) vs.push([r.domains[c.mcp_group]![kind], `domain ${c.mcp_group}`]);
  const dc = c?.data_class as (typeof DATA_CLASSES)[number] | undefined;
  if (dc && r.data_classes[dc]) vs.push([r.data_classes[dc]![kind], `data class ${dc}`]);
  if (!vs.length) return { value: 'allow', source: 'default' };
  const [value, source] = vs.reduce((m, v) => (RANK[v[0]] < RANK[m[0]] ? v : m));
  return { value, source };
}

export function effectiveFor(rules: GovAccessRules, ont: GovOntology, agent: string, cls: string): { read: GovAccessValue; write: GovAccessValue; explicit: boolean; source: Record<'read' | 'write', string> } {
  const own = rules.agents[agent]?.classes[cls];
  if (own) return { read: own.read, write: own.write, explicit: true, source: { read: `class ${cls}`, write: `class ${cls}` } };
  const r = inherited(rules, ont, agent, cls, 'read');
  const w = inherited(rules, ont, agent, cls, 'write');
  return { read: r.value, write: w.value, explicit: false, source: { read: r.source, write: w.source } };
}

export function normalizeAccess(a: GovAccessRules): GovAccessRules {
  const sort = <T,>(o: Record<string, T>) => Object.fromEntries(Object.entries(o).sort(([x], [y]) => x.localeCompare(y)));
  const sec = (o: Record<string, GovReadWrite | undefined>) => sort(Object.fromEntries(Object.entries(o).filter((e): e is [string, GovReadWrite] => !!e[1]).map(([k, v]) => [k, { read: v.read, write: v.write }])));
  return {
    agents: sort(
      Object.fromEntries(
        Object.entries(a.agents)
          .map(([agent, r]) => [agent, { classes: sec(r.classes), domains: sec(r.domains), data_classes: sec(r.data_classes) }] as const)
          .filter(([, r]) => Object.keys(r.classes).length + Object.keys(r.domains).length + Object.keys(r.data_classes).length > 0),
      ),
    ),
  };
}

export const sameAccess = (a: GovAccessRules, b: GovAccessRules) => JSON.stringify(normalizeAccess(a)) === JSON.stringify(normalizeAccess(b));
