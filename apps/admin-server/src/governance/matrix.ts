import { createHash } from 'node:crypto';
import { z } from 'zod';
import YAML from 'yaml';
import { AGENT_ROLES, toolAllowed } from '@cw/shared';

/*
 * The tool matrix (docs/governance.md, ADR-0055): which agent may call which MCP tool
 *   - as the service identity (no signed-in person behind the task: schedules, delegations from other agents)
 *   - under a user (a person with one of the cell's roles for this agent, or a person named in the cell).
 * Stored in the config repository as governance/tools.yaml; decided by the governance server (policies/governance/
 * tools.rego). The evaluation here mirrors that policy for one purpose only: telling whether a change tightens (applied
 * at once) or loosens (a reviewed pull request). Pure, no I/O.
 */

export const GOV_PREFIX = 'governance/';
export const TOOLS_FILE = 'governance/tools.yaml';
export const SETTINGS_FILE = 'governance/settings.yaml';
export const POLICY_PREFIX = 'governance/policy/';

export const ROLES = ['user', 'approver', 'admin'] as const;
export type Role = (typeof ROLES)[number];
const AGENT_ID = /^[a-z][a-z0-9-]{2,31}$/;
export const PATTERN = /^[a-z0-9_*-]{1,100}$/;

export const cellSchema = z
  .object({
    service: z.boolean().default(false),
    roles: z.array(z.enum(ROLES)).max(3).default([]),
    people: z.array(z.string().trim().toLowerCase().email()).max(200).default([]),
  })
  .strict();
export type Cell = z.infer<typeof cellSchema>;

export const toolsSchema = z.object({ agents: z.record(z.string().regex(AGENT_ID), z.record(z.string().regex(PATTERN, 'patterns are <upstream>__<tool> with * as wildcard'), cellSchema)) }).strict();
export type ToolsMatrix = z.infer<typeof toolsSchema>;

export const MODES = ['off', 'observe', 'enforce'] as const;
export type Mode = (typeof MODES)[number];
export const settingsSchema = z.object({ mode: z.enum(MODES) }).strict();
export type Settings = z.infer<typeof settingsSchema>;

/** Strictness order of the modes: raising it tightens, lowering it loosens. */
export const modeRank = (m: Mode) => MODES.indexOf(m);

const sortObj = <T>(o: Record<string, T>): Record<string, T> => Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b)));

/** Canonical form: sorted agents, patterns, roles (in role order) and people. */
export function normalize(m: ToolsMatrix): ToolsMatrix {
  return {
    agents: sortObj(
      Object.fromEntries(
        Object.entries(m.agents).map(([a, cells]) => [
          a,
          sortObj(Object.fromEntries(Object.entries(cells).map(([p, c]) => [p, { service: c.service, roles: ROLES.filter((r) => c.roles.includes(r)), people: [...new Set(c.people.map((x) => x.toLowerCase()))].sort() }]))),
        ]),
      ),
    ),
  };
}

export function toolsYaml(m: ToolsMatrix): string {
  return `# Tool matrix (docs/governance.md): which agent may call which MCP tool.
#   service: allowed when no signed-in person is behind the task (schedules, delegations from other agents)
#   roles:   allowed under a user who holds one of these roles for the agent (user, approver, admin)
#   people:  allowed under these named users (e-mail), whatever their roles
# Patterns are <upstream>__<tool> with * as wildcard; the most specific pattern decides; no pattern means denied.
# Removing access is applied at once; granting access is a pull request that an owner reviews.
${YAML.stringify(normalize(m), { lineWidth: 0 })}`;
}

export function settingsYaml(s: Settings): string {
  return `# Data governance mode (docs/governance.md): off | observe (decisions are recorded, nothing is blocked) | enforce.
# Raising it is applied at once; lowering it is a pull request that an owner reviews.
${YAML.stringify(s)}`;
}

export interface GovernanceFiles {
  tools: ToolsMatrix;
  access: AccessRules;
  /** Approved tool definitions; null = pinning off (no tool-pins.yaml). */
  pins: Pins | null;
  /** Scanner rules (governance/scanner.yaml), as text for the governance server. */
  scanner: string | null;
  /** Session memory; null = off (no flow.yaml). */
  flow: Flow | null;
  settings: Settings;
  /** governance/policy/** without the prefix (e.g. "tools.rego", "tools_test.rego"). */
  policies: Record<string, string>;
  errors: Array<{ path: string; message: string }>;
}

/** governance/** files → matrix, settings, policies (with every schema error). Missing files mean: empty matrix, observe. */
export function parseGovernance(files: Record<string, string>): GovernanceFiles {
  const errors: GovernanceFiles['errors'] = [];
  const parse = <T>(p: string, schema: z.ZodType<T>, fallback: T): T => {
    const text = files[p];
    if (text === undefined) return fallback;
    let doc: unknown;
    try {
      doc = YAML.parse(text);
    } catch (err) {
      errors.push({ path: p, message: `YAML: ${(err as Error).message.split('\n')[0]}` });
      return fallback;
    }
    const r = schema.safeParse(doc ?? {});
    if (!r.success) {
      for (const i of r.error.issues) errors.push({ path: p, message: `${i.path.map(String).join('.') || '(root)'}: ${i.message}` });
      return fallback;
    }
    return r.data;
  };
  const tools = normalize(parse(TOOLS_FILE, toolsSchema, { agents: {} }));
  const access = normalizeAccess(parse(ACCESS_FILE, accessSchema, { agents: {} }));
  const pins = files[PINS_FILE] === undefined ? null : parse(PINS_FILE, pinsSchema, { pins: {} });
  const scanner = files[SCANNER_FILE] ?? null;
  const flow = files[FLOW_FILE] === undefined ? null : normalizeFlow(parse(FLOW_FILE, flowSchema, flowSchema.parse({})));
  const settings = parse(SETTINGS_FILE, settingsSchema, { mode: 'observe' as Mode });
  const policies: Record<string, string> = {};
  for (const [p, text] of Object.entries(files)) {
    if (!p.startsWith(GOV_PREFIX)) continue;
    if (p.startsWith(POLICY_PREFIX)) {
      if (!p.endsWith('.rego')) errors.push({ path: p, message: 'only .rego files belong under governance/policy/' });
      else policies[p.slice(POLICY_PREFIX.length)] = text;
    } else if (![TOOLS_FILE, SETTINGS_FILE, ACCESS_FILE, PINS_FILE, SCANNER_FILE, FLOW_FILE, 'governance/README.md'].includes(p)) errors.push({ path: p, message: 'not part of the governance layout (tools.yaml, access.yaml, settings.yaml, tool-pins.yaml, scanner.yaml, flow.yaml, policy/*.rego, README.md)' });
  }
  return { tools, access, pins, scanner, flow, settings, policies, errors };
}

/* --------------------------------------------------------------------------------------------- people */

export interface Person {
  upn: string;
  oid: string;
  /** Roles per agent id (already including roles for all agents and the platform admin's roles). */
  roles: Record<string, Role[]>;
}

const ROLE_NAME: Record<string, Role> = { [AGENT_ROLES.user]: 'user', [AGENT_ROLES.approver]: 'approver', [AGENT_ROLES.admin]: 'admin' };

/** People as the policy sees them: e-mail → roles per agent, by the same rule as the OIDC server's roles claim. */
export function peopleIndex(users: Array<{ id: string; email: string; disabled?: boolean; platformRoles: string[]; agentRoles: Record<string, string[]> }>, agentIds: string[]): Record<string, Person> {
  const out: Record<string, Person> = {};
  for (const u of users) {
    if (u.disabled) continue;
    const admin = u.platformRoles.includes('Platform.Admin');
    const roles: Record<string, Role[]> = {};
    for (const a of agentIds) {
      const names = admin ? Object.keys(ROLE_NAME) : [...(u.agentRoles['*'] ?? []), ...(u.agentRoles[a] ?? [])];
      const rs = ROLES.filter((r) => names.some((n) => ROLE_NAME[n] === r));
      if (rs.length) roles[a] = rs;
    }
    out[u.email.toLowerCase()] = { upn: u.email.toLowerCase(), oid: u.id, roles };
  }
  return sortObj(out);
}

/* ------------------------------------------------------------------------------------------ evaluation */

export type Who = { type: 'service' } | { type: 'user'; roles: Role[]; upn?: string };

const specificity = (p: string) => p.replace(/\*/g, '').length;

/** Mirror of policies/governance/tools.rego for one agent, tool and identity. */
export function decide(m: ToolsMatrix, agent: string, tool: string, who: Who): { allow: boolean; rule: string } {
  const cells = m.agents[agent] ?? {};
  const matching = Object.keys(cells).filter((p) => toolAllowed([p], tool));
  if (!matching.length) return { allow: false, rule: '' };
  const best = Math.max(...matching.map(specificity));
  const top = matching.filter((p) => specificity(p) === best).sort();
  const allows = (c: Cell) => (who.type === 'service' ? c.service : c.roles.some((r) => who.roles.includes(r)) || (!!who.upn && c.people.includes(who.upn.toLowerCase())));
  return { allow: top.every((p) => allows(cells[p]!)), rule: top.join(', ') };
}

/** Patterns mentioned anywhere, turned into sample tool names (so access to tools that do not exist yet is compared too). */
function probes(ms: ToolsMatrix[], knownTools: string[]): string[] {
  const s = new Set(knownTools);
  for (const m of ms) for (const cells of Object.values(m.agents)) for (const p of Object.keys(cells)) s.add(p.replace(/\*/g, 'zz'));
  return [...s].sort();
}

/** Every identity that can make a difference: the service, each combination of roles, each named person with each combination. */
function identities(ms: ToolsMatrix[]): Who[] {
  const subsets: Role[][] = [[]];
  for (const r of ROLES) for (const s of [...subsets]) subsets.push([...s, r]);
  const people = new Set<string>();
  for (const m of ms) for (const cells of Object.values(m.agents)) for (const c of Object.values(cells)) for (const p of c.people) people.add(p);
  return [{ type: 'service' }, ...subsets.filter((s) => s.length).map((roles) => ({ type: 'user' as const, roles })), ...[...people].flatMap((upn) => subsets.map((roles) => ({ type: 'user' as const, roles, upn })))];
}

export const describeWho = (w: Who) => (w.type === 'service' ? 'service identity' : `${w.upn ? `${w.upn}${w.roles.length ? ' with ' : ''}` : 'users with '}${w.roles.length ? `roles ${w.roles.join('+')}` : w.upn ? '' : 'no role'}`.trim());

export interface AccessChange {
  agent: string;
  tool: string;
  who: string;
}

export interface Classification {
  kind: 'tighten' | 'loosen' | 'none';
  /** Access that the change grants (needs review). */
  granted: AccessChange[];
  /** Access that the change removes. */
  removed: AccessChange[];
}

const MAX_LISTED = 200;

/** Does `after` grant anything `before` did not? Compared on the known tools plus samples of every pattern. */
export function classify(before: ToolsMatrix, after: ToolsMatrix, knownTools: string[] = []): Classification {
  const agents = [...new Set([...Object.keys(before.agents), ...Object.keys(after.agents)])].sort();
  const tools = probes([before, after], knownTools);
  const whos = identities([before, after]);
  const granted: AccessChange[] = [];
  const removed: AccessChange[] = [];
  for (const agent of agents) {
    for (const tool of tools) {
      for (const who of whos) {
        const b = decide(before, agent, tool, who).allow;
        const a = decide(after, agent, tool, who).allow;
        if (a && !b && granted.length < MAX_LISTED) granted.push({ agent, tool, who: describeWho(who) });
        if (b && !a && removed.length < MAX_LISTED) removed.push({ agent, tool, who: describeWho(who) });
      }
    }
  }
  const same = JSON.stringify(normalize(before)) === JSON.stringify(normalize(after));
  return { kind: granted.length ? 'loosen' : same && !removed.length ? 'none' : 'tighten', granted: compact(granted), removed: compact(removed) };
}

/** One line per agent and tool: identities joined. */
function compact(xs: AccessChange[]): AccessChange[] {
  const m = new Map<string, AccessChange>();
  for (const x of xs) {
    const k = `${x.agent}\u0000${x.tool}`;
    const prev = m.get(k);
    m.set(k, prev ? { ...prev, who: prev.who.split('; ').includes(x.who) ? prev.who : `${prev.who}; ${x.who}` } : x);
  }
  return [...m.values()];
}

/* ------------------------------------------------------------------------------------------ allow-lists */

const ALL_ROLES: Role[] = [...ROLES];

/** The matrix that keeps today's behaviour: every allowed pattern for the service and every role. */
export function seedFromAllowLists(allow: Record<string, string[]>): ToolsMatrix {
  return normalize({ agents: Object.fromEntries(Object.entries(allow).map(([a, ps]) => [a, Object.fromEntries(ps.filter((p) => PATTERN.test(p)).map((p) => [p, { service: true, roles: ALL_ROLES, people: [] }]))])) });
}

/** The gateway allow-list of each agent while governance is installed: every pattern that grants anything. */
export function deriveAllowLists(m: ToolsMatrix, agentIds: string[]): Record<string, string[]> {
  return Object.fromEntries(agentIds.map((a) => [a, Object.entries(m.agents[a] ?? {}).filter(([, c]) => c.service || c.roles.length > 0 || c.people.length > 0).map(([p]) => p).sort()]));
}

export const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/* ------------------------------------------------------------------------------------------ ontology access */

/*
 * Ontology access (governance/access.yaml, policies/governance/access.rego): which parts of the ontology an agent may
 * read or change. Per agent: entries for classes (decide), domains and data classes (the stricter of the two applies when
 * no class entry exists); no entry means allow. Values: allow | user (only under a signed-in person) | deny. This only
 * takes access away: the tool matrix must still allow the tool.
 */

export const ACCESS_FILE = 'governance/access.yaml';
export const ACCESS_VALUES = ['deny', 'user', 'allow'] as const;
export type AccessValue = (typeof ACCESS_VALUES)[number];
const accessValue = z.enum(ACCESS_VALUES);
const rw = z.object({ read: accessValue.default('allow'), write: accessValue.default('allow') }).strict();
export type ReadWrite = z.infer<typeof rw>;
export const DATA_CLASSES = ['public', 'internal', 'confidential'] as const;
const agentAccess = z
  .object({
    classes: z.record(z.string().regex(/^[A-Z][A-Za-z0-9]{0,63}$/, 'class names as in the ontology'), rw).default({}),
    domains: z.record(z.string().regex(/^[a-z][a-z0-9_-]{0,30}$/), rw).default({}),
    data_classes: z.partialRecord(z.enum(DATA_CLASSES), rw).default({}),
  })
  .strict();
export type AgentAccess = z.infer<typeof agentAccess>;
export const accessSchema = z.object({ agents: z.record(z.string().regex(AGENT_ID), agentAccess) }).strict();
export type AccessRules = z.infer<typeof accessSchema>;

export interface OntologyAction {
  target: string | null;
  read_only: boolean;
  mcp_group: string | null;
  data_class?: string;
}
export interface OntologyData {
  classes: Record<string, { data_class: string; mcp_group?: string | null; criticality?: string; owner?: string | null }>;
  actions: Record<string, OntologyAction>;
  /** Gateway upstreams that serve every action (the enterprise core's onto endpoint). */
  upstreams: string[];
}

export function normalizeAccess(a: AccessRules): AccessRules {
  const rwOf = (x: ReadWrite): ReadWrite => ({ read: x.read, write: x.write });
  const sec = (o: Record<string, ReadWrite>) => sortObj(Object.fromEntries(Object.entries(o).map(([k, v]) => [k, rwOf(v)])));
  return {
    agents: sortObj(
      Object.fromEntries(
        Object.entries(a.agents)
          .map(([agent, r]) => [agent, { classes: sec(r.classes), domains: sec(r.domains), data_classes: sec(r.data_classes) as AgentAccess['data_classes'] }] as const)
          .filter(([, r]) => Object.keys(r.classes).length + Object.keys(r.domains).length + Object.keys(r.data_classes).length > 0),
      ),
    ),
  };
}

export function accessYaml(a: AccessRules): string {
  return `# Ontology access (docs/governance.md): which parts of the ontology an agent may read or change.
#   classes:      per class of the ontology; decides for that class
#   domains:      per domain (erp, crm, ...);  data_classes: public, internal, confidential
#   without a class entry the stricter of the domain and the data-class entry applies; no entry means allow
#   values: allow | user (only when a signed-in person is behind the task) | deny
# This only takes access away: the tool matrix must allow the tool as well.
# Taking access away is applied at once; giving access is a pull request that an owner reviews.
${YAML.stringify(normalizeAccess(a), { lineWidth: 0 })}`;
}

const RANK: Record<AccessValue, number> = { deny: 0, user: 1, allow: 2 };
const strictest = (vs: AccessValue[]): AccessValue => vs.reduce((m, v) => (RANK[v] < RANK[m] ? v : m), 'allow' as AccessValue);

/** Mirror of access.rego: the value that applies to an action for an agent (read or write by the action's kind). */
export function effectiveAccess(rules: AccessRules, ont: Pick<OntologyData, 'classes'>, agent: string, a: OntologyAction): { value: AccessValue; kind: 'read' | 'write'; source: string } {
  const kind = a.read_only ? 'read' : 'write';
  const r = rules.agents[agent];
  if (!r) return { value: 'allow', kind, source: 'default' };
  if (a.target && r.classes[a.target]) return { value: r.classes[a.target]![kind], kind, source: `class ${a.target}` };
  const dc = a.target ? ont.classes[a.target]?.data_class : (a.data_class ?? 'internal');
  const broad = [...(a.mcp_group && r.domains[a.mcp_group] ? [r.domains[a.mcp_group]![kind]] : []), ...(dc && r.data_classes[dc as (typeof DATA_CLASSES)[number]] ? [r.data_classes[dc as (typeof DATA_CLASSES)[number]]![kind]] : [])];
  return broad.length ? { value: strictest(broad), kind, source: 'domain or data class' } : { value: 'allow', kind, source: 'default' };
}

export interface OntologyAccessChange {
  agent: string;
  action: string;
  target: string;
  kind: 'read' | 'write';
  from: AccessValue;
  to: AccessValue;
}

/** Does `after` give any agent more access to any ontology action than `before`? */
export function classifyAccess(before: AccessRules, after: AccessRules, ont: OntologyData, agentIds: string[]): { kind: 'tighten' | 'loosen' | 'none'; granted: OntologyAccessChange[]; removed: OntologyAccessChange[] } {
  const agents = [...new Set([...agentIds, ...Object.keys(before.agents), ...Object.keys(after.agents)])].sort();
  const granted: OntologyAccessChange[] = [];
  const removed: OntologyAccessChange[] = [];
  for (const agent of agents) {
    for (const [name, a] of Object.entries(ont.actions).sort(([x], [y]) => x.localeCompare(y))) {
      const b = effectiveAccess(before, ont, agent, a);
      const n = effectiveAccess(after, ont, agent, a);
      const change = { agent, action: name, target: a.target ?? 'company data', kind: b.kind, from: b.value, to: n.value };
      if (RANK[n.value] > RANK[b.value] && granted.length < MAX_LISTED) granted.push(change);
      if (RANK[n.value] < RANK[b.value] && removed.length < MAX_LISTED) removed.push(change);
    }
  }
  const same = JSON.stringify(normalizeAccess(before)) === JSON.stringify(normalizeAccess(after));
  return { kind: granted.length ? 'loosen' : same && !removed.length ? 'none' : 'tighten', granted, removed };
}

/* ------------------------------------------------------------------------------------------ tool definitions */

/*
 * Approved tool definitions (OWASP ASI04, governance/tool-pins.yaml, policies/governance/supply.rego): per tool the
 * SHA-256 fingerprint of its description and input schema as the upstream serves it, the approved description (to show
 * what changed) and who approved it. Without the file pinning is off. Approving a definition gives access (a pull
 * request); revoking one takes it away (applied at once). The scanner rules are governance/scanner.yaml.
 */

export const PINS_FILE = 'governance/tool-pins.yaml';
export const SCANNER_FILE = 'governance/scanner.yaml';
const pin = z.object({ sha256: z.string().regex(/^[0-9a-f]{64}$/), description: z.string().max(20_000).default(''), approvedBy: z.string().max(320), approvedAt: z.string().max(40) }).strict();
export type Pin = z.infer<typeof pin>;
export const pinsSchema = z.object({ pins: z.record(z.string().regex(/^[A-Za-z0-9_.:-]{1,200}$/), pin) }).strict();
export type Pins = z.infer<typeof pinsSchema>;

export function pinsYaml(p: Pins): string {
  return `# Approved tool definitions (docs/governance.md, OWASP ASI04): a tool is used only in the definition approved here.
#   sha256: fingerprint of the description and the input schema as the upstream serves them
# A new tool, or a tool whose definition changed since approval, is denied until a person approves it.
# Revoking an approval is applied at once; approving a definition is a pull request that an owner reviews.
${YAML.stringify({ pins: sortObj(p.pins) }, { lineWidth: 0 })}`;
}

/** The gateway upstreams that serve every ontology action (the enterprise core's onto endpoint). */
export function fullOntologyUpstreams(upstreams: Array<{ name: string; url: string; enabled?: boolean }>): string[] {
  return upstreams.filter((u) => /\/\/ontology-server(:\d+)?\/onto\/mcp\/?$/.test(u.url)).map((u) => u.name).sort();
}

/* ------------------------------------------------------------------------------------------ session memory */

/*
 * Session memory (governance/flow.yaml, policies/governance/flow.rego): after a task has seen data of a listed data
 * class, its tools that send data out may not address anyone outside the internal domains. Changing it: adding data
 * classes, sources or egress tools, or removing internal domains, tightens (applied at once); the reverse loosens (a
 * pull request). Without the file session memory is off.
 */

export const FLOW_FILE = 'governance/flow.yaml';
const TOOL_PATTERN = /^[A-Za-z0-9_.:*-]{1,200}$/;
export const flowSchema = z
  .object({
    after: z.array(z.enum(DATA_CLASSES)).max(3).default(['confidential']),
    internal_domains: z.array(z.string().trim().toLowerCase().regex(/^[a-z0-9.-]+\.[a-z0-9-]+$/, 'a domain such as example.com')).max(100).default([]),
    sources: z.record(z.string().regex(TOOL_PATTERN), z.enum(DATA_CLASSES)).default({}),
    egress: z.array(z.object({ tool: z.string().regex(TOOL_PATTERN), fields: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,40}$/)).min(1).max(10) }).strict()).max(100).default([]),
  })
  .strict();
export type Flow = z.infer<typeof flowSchema>;

export function normalizeFlow(f: Flow): Flow {
  return {
    after: DATA_CLASSES.filter((d) => f.after.includes(d)),
    internal_domains: [...new Set(f.internal_domains.map((d) => d.toLowerCase()))].sort(),
    sources: sortObj(f.sources),
    egress: [...f.egress].map((e) => ({ tool: e.tool, fields: [...new Set(e.fields)].sort() })).sort((a, b) => a.tool.localeCompare(b.tool)),
  };
}

export function flowYaml(f: Flow): string {
  return `# Session memory (docs/governance.md): what a task may not do after it has seen confidential data.
#   after:            data classes that mark the task when an agent reads them (ontology actions by their class)
#   sources:          tools outside the ontology that return such data (tool pattern → data class)
#   egress:           tools that send data out, with the argument fields that hold addresses
#   internal_domains: recipients in these domains stay inside the company
# In a marked task, an egress tool may not address anyone outside the internal domains.
# Making it stricter is applied at once; making it looser is a pull request that an owner reviews.
${YAML.stringify(normalizeFlow(f), { lineWidth: 0 })}`;
}

/** Does `after` allow anything `before` forbade? (null = session memory off) */
export function classifyFlow(before: Flow | null, after: Flow | null): { kind: 'tighten' | 'loosen' | 'none'; loosened: string[]; tightened: string[] } {
  const loosened: string[] = [];
  const tightened: string[] = [];
  if (!before && !after) return { kind: 'none', loosened, tightened };
  if (!before) return { kind: 'tighten', loosened, tightened: ['session memory switched on'] };
  if (!after) return { kind: 'loosen', loosened: ['session memory switched off'], tightened };
  const b = normalizeFlow(before);
  const a = normalizeFlow(after);
  for (const d of b.after) if (!a.after.includes(d)) loosened.push(`${d} data no longer marks a task`);
  for (const d of a.after) if (!b.after.includes(d)) tightened.push(`${d} data marks a task`);
  for (const d of a.internal_domains) if (!b.internal_domains.includes(d)) loosened.push(`${d} counts as internal`);
  for (const d of b.internal_domains) if (!a.internal_domains.includes(d)) tightened.push(`${d} no longer internal`);
  for (const [t, dc] of Object.entries(b.sources)) if (a.sources[t] !== dc) loosened.push(`source ${t} (${dc}) removed or changed`);
  for (const [t, dc] of Object.entries(a.sources)) if (b.sources[t] !== dc) tightened.push(`source ${t} (${dc})`);
  for (const e of b.egress) {
    const n = a.egress.find((x) => x.tool === e.tool);
    if (!n) loosened.push(`egress tool ${e.tool} removed`);
    else for (const f of e.fields) if (!n.fields.includes(f)) loosened.push(`egress field ${e.tool}.${f} removed`);
  }
  for (const e of a.egress) {
    const o = b.egress.find((x) => x.tool === e.tool);
    if (!o) tightened.push(`egress tool ${e.tool}`);
    else for (const f of e.fields) if (!o.fields.includes(f)) tightened.push(`egress field ${e.tool}.${f}`);
  }
  return { kind: loosened.length ? 'loosen' : tightened.length || JSON.stringify(a) !== JSON.stringify(b) ? 'tighten' : 'none', loosened, tightened };
}
