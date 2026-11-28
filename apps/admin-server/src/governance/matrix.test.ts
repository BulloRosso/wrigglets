import { describe, expect, it } from 'vitest';
import { accessYaml, classify, classifyAccess, decide, deriveAllowLists, effectiveAccess, fullOntologyUpstreams, parseGovernance, peopleIndex, seedFromAllowLists, toolsYaml, type AccessRules, type OntologyData, type ToolsMatrix } from './matrix.js';

const m: ToolsMatrix = {
  agents: {
    max: {
      'crm__*': { service: false, roles: ['approver'], people: ['anna@example.com'] },
      crm__list_customers: { service: true, roles: ['user', 'approver', 'admin'], people: [] },
      'web__*': { service: false, roles: [], people: [] },
    },
  },
};

describe('decide (mirror of tools.rego)', () => {
  it('lets the most specific pattern decide', () => {
    expect(decide(m, 'max', 'crm__list_customers', { type: 'service' })).toEqual({ allow: true, rule: 'crm__list_customers' });
    expect(decide(m, 'max', 'crm__create_order', { type: 'service' }).allow).toBe(false);
    expect(decide(m, 'max', 'crm__create_order', { type: 'user', roles: ['approver'] }).allow).toBe(true);
    expect(decide(m, 'max', 'crm__create_order', { type: 'user', roles: ['user'], upn: 'ANNA@example.com' }).allow).toBe(true);
    expect(decide(m, 'max', 'web__search', { type: 'user', roles: ['admin'] }).allow).toBe(false);
    expect(decide(m, 'max', 'mail__send', { type: 'service' })).toEqual({ allow: false, rule: '' });
    expect(decide(m, 'nobody', 'crm__list_customers', { type: 'service' }).allow).toBe(false);
  });
});

describe('classify', () => {
  const copy = () => structuredClone(m);
  it('removing access tightens', () => {
    const next = copy();
    next.agents.max!.crm__list_customers!.service = false;
    const c = classify(m, next, ['crm__list_customers']);
    expect(c.kind).toBe('tighten');
    expect(c.granted).toEqual([]);
    expect(c.removed).toContainEqual({ agent: 'max', tool: 'crm__list_customers', who: 'service identity' });
  });
  it('granting a role loosens', () => {
    const next = copy();
    next.agents.max!['crm__*']!.roles = ['approver', 'user'];
    const c = classify(m, next, ['crm__create_order']);
    expect(c.kind).toBe('loosen');
    expect(c.granted.some((g) => g.tool === 'crm__create_order' && g.who.includes('user'))).toBe(true);
  });
  it('naming a person loosens', () => {
    const next = copy();
    next.agents.max!['crm__*']!.people.push('ben@example.com');
    expect(classify(m, next).kind).toBe('loosen');
  });
  it('removing a specific deny cell that hides a broader allow loosens', () => {
    const base: ToolsMatrix = { agents: { max: { 'crm__*': { service: true, roles: [], people: [] }, 'crm__delete*': { service: false, roles: [], people: [] } } } };
    const next = structuredClone(base);
    delete next.agents.max!['crm__delete*'];
    expect(classify(base, next).kind).toBe('loosen');
  });
  it('adding a specific deny cell under a broad allow tightens', () => {
    const base: ToolsMatrix = { agents: { max: { 'crm__*': { service: true, roles: ['user'], people: [] } } } };
    const next = structuredClone(base);
    next.agents.max!['crm__delete*'] = { service: false, roles: [], people: [] };
    expect(classify(base, next).kind).toBe('tighten');
  });
  it('a new agent with access loosens; an identical matrix changes nothing', () => {
    const next = copy();
    next.agents.tom = { 'web__*': { service: true, roles: [], people: [] } };
    expect(classify(m, next).kind).toBe('loosen');
    expect(classify(m, copy()).kind).toBe('none');
  });
});

describe('seed and allow-lists', () => {
  it('seeds today\'s behaviour and derives the allow-lists back', () => {
    const seed = seedFromAllowLists({ max: ['crm__*', 'web__search'], tom: [] });
    expect(seed.agents.max!['crm__*']).toEqual({ service: true, roles: ['user', 'approver', 'admin'], people: [] });
    expect(deriveAllowLists(seed, ['max', 'tom', 'new'])).toEqual({ max: ['crm__*', 'web__search'], tom: [], new: [] });
    expect(deriveAllowLists(m, ['max'])).toEqual({ max: ['crm__*', 'crm__list_customers'] });
  });
});

describe('files', () => {
  it('round-trips the matrix and reports schema errors', () => {
    const files = { 'governance/tools.yaml': toolsYaml(m), 'governance/settings.yaml': 'mode: enforce\n', 'governance/policy/tools.rego': 'package x' };
    const g = parseGovernance(files);
    expect(g.errors).toEqual([]);
    expect(g.tools).toEqual(parseGovernance({ 'governance/tools.yaml': toolsYaml(g.tools) }).tools);
    expect(g.settings.mode).toBe('enforce');
    expect(Object.keys(g.policies)).toEqual(['tools.rego']);
    const bad = parseGovernance({ 'governance/tools.yaml': 'agents:\n  max:\n    "CRM tool": { service: maybe }\n', 'governance/other.txt': 'x' });
    expect(bad.errors.length).toBeGreaterThanOrEqual(2);
  });
});

describe('peopleIndex', () => {
  it('applies the roles claim rule: all agents (*), per agent, platform admin holds every role', () => {
    const p = peopleIndex(
      [
        { id: 'u1', email: 'Ben@Example.com', platformRoles: [], agentRoles: { '*': ['Agent.User'], max: ['Agent.Approver'] } },
        { id: 'u2', email: 'root@example.com', platformRoles: ['Platform.Admin'], agentRoles: {} },
        { id: 'u3', email: 'gone@example.com', disabled: true, platformRoles: [], agentRoles: { max: ['Agent.User'] } },
      ],
      ['max', 'tom'],
    );
    expect(p['ben@example.com']).toEqual({ upn: 'ben@example.com', oid: 'u1', roles: { max: ['user', 'approver'], tom: ['user'] } });
    expect(p['root@example.com']!.roles.tom).toEqual(['user', 'approver', 'admin']);
    expect(p['gone@example.com']).toBeUndefined();
  });
});

describe('ontology access (mirror of access.rego)', () => {
  const ont: OntologyData = {
    upstreams: ['onto'],
    classes: { Customer: { data_class: 'confidential', mcp_group: 'crm' }, Machine: { data_class: 'internal', mcp_group: 'erp' }, Worker: { data_class: 'confidential', mcp_group: 'erp' } },
    actions: {
      list_customers: { target: 'Customer', read_only: true, mcp_group: 'crm' },
      update_customer: { target: 'Customer', read_only: false, mcp_group: 'crm' },
      list_machines: { target: 'Machine', read_only: true, mcp_group: 'erp' },
      list_workers: { target: 'Worker', read_only: true, mcp_group: 'erp' },
    },
  };
  const rules: AccessRules = { agents: { max: { classes: { Customer: { read: 'allow', write: 'deny' } }, domains: { erp: { read: 'allow', write: 'allow' } }, data_classes: { confidential: { read: 'user', write: 'deny' } } } } };
  it('class entry decides, otherwise the stricter of domain and data class, otherwise allow', () => {
    expect(effectiveAccess(rules, ont, 'max', ont.actions.list_customers!).value).toBe('allow');
    expect(effectiveAccess(rules, ont, 'max', ont.actions.update_customer!).value).toBe('deny');
    expect(effectiveAccess(rules, ont, 'max', ont.actions.list_workers!).value).toBe('user');
    expect(effectiveAccess(rules, ont, 'max', ont.actions.list_machines!).value).toBe('allow');
    expect(effectiveAccess(rules, ont, 'tom', ont.actions.list_workers!)).toEqual({ value: 'allow', kind: 'read', source: 'default' });
  });
  it('classifies removing as tightening and giving as loosening', () => {
    const stricter = structuredClone(rules);
    stricter.agents.max!.classes.Customer!.read = 'deny';
    expect(classifyAccess(rules, stricter, ont, ['max']).kind).toBe('tighten');
    const looser = structuredClone(rules);
    looser.agents.max!.data_classes.confidential!.read = 'allow';
    const c = classifyAccess(rules, looser, ont, ['max']);
    expect(c.kind).toBe('loosen');
    expect(c.granted).toContainEqual({ agent: 'max', action: 'list_workers', target: 'Worker', kind: 'read', from: 'user', to: 'allow' });
    expect(classifyAccess(rules, structuredClone(rules), ont, ['max']).kind).toBe('none');
    // a new restriction for another agent tightens
    expect(classifyAccess(rules, { agents: { ...rules.agents, tom: { classes: {}, domains: { crm: { read: 'deny', write: 'deny' } }, data_classes: {} } } }, ont, ['max', 'tom']).kind).toBe('tighten');
  });
  it('round-trips access.yaml and finds the upstreams serving every action', () => {
    expect(parseGovernance({ 'governance/access.yaml': accessYaml(rules) }).access).toEqual(rules);
    expect(parseGovernance({ 'governance/access.yaml': 'agents:\n  max:\n    classes:\n      Customer: { read: maybe }\n' }).errors.length).toBe(1);
    expect(fullOntologyUpstreams([{ name: 'onto', url: 'http://ontology-server:7710/onto/mcp' }, { name: 'erp', url: 'http://mcp-sofa:7660/erp/mcp' }])).toEqual(['onto']);
  });
});

describe('session memory (flow.yaml)', () => {
  it('classifies stricter and looser changes', async () => {
    const { classifyFlow, flowSchema } = await import('./matrix.js');
    const base = flowSchema.parse({ after: ['confidential'], internal_domains: ['sofaworks.example'], egress: [{ tool: '*__mail_send', fields: ['to'] }] });
    expect(classifyFlow(base, { ...base, egress: [{ tool: '*__mail_send', fields: ['to', 'bcc'] }] }).kind).toBe('tighten');
    expect(classifyFlow(base, { ...base, internal_domains: ['sofaworks.example', 'gmail.com'] })).toMatchObject({ kind: 'loosen', loosened: ['gmail.com counts as internal'] });
    expect(classifyFlow(base, { ...base, egress: [] }).kind).toBe('loosen');
    expect(classifyFlow(base, null).kind).toBe('loosen');
    expect(classifyFlow(null, base).kind).toBe('tighten');
    expect(classifyFlow(base, structuredClone(base)).kind).toBe('none');
  });
});
