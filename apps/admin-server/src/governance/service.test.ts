import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GovernanceService, type GovernanceDeps } from './service.js';
import { accessYaml, settingsYaml, toolsYaml, type ToolsMatrix } from './matrix.js';

/*
 * The control-plane side of data governance with in-memory fakes: the config repository, the gateway store and the
 * governance server (fetch). Covers the two behaviours that are easy to get wrong: the allow-lists follow the matrix
 * but never undo a tightening made elsewhere, and the gateway keeps the governance mode across a restart.
 */

const matrix: ToolsMatrix = { agents: { max: { 'crm__*': { service: true, roles: ['user'], people: [] }, 'web__*': { service: false, roles: [], people: [] } } } };

let dir: string;
let files: Record<string, string>;
let allow: Record<string, string[]>;
let captures: string[];
let server: { revision: string | null; bundles: Array<{ revision: string; mode: string }> };

function deps(over: Partial<GovernanceDeps> = {}): GovernanceDeps {
  return {
    dataDir: dir,
    installed: () => true,
    ready: () => true,
    secret: () => 'admin-token-0123456789',
    tokenRef: 'ext-governance-decide-token-raw',
    repo: {
      appliedFiles: async (prefix: string) => Object.fromEntries(Object.entries(files).filter(([p]) => p.startsWith(prefix))),
      status: async () => ({ applied: 'abc123' }) as never,
      initialized: async () => true,
      commitFiles: async () => 'c1',
      propose: async () => ({ id: 'cp-1', title: 't', validation: { ok: true } }) as never,
      list: () => [],
      beginEdit: () => undefined,
      endEdit: () => undefined,
      capture: async (_by: string, what: string) => (captures.push(what), 'c2'),
      git: { rev: async () => 'abc123', files: async (_rev: string, prefix?: string) => Object.fromEntries(Object.entries(files).filter(([p]) => !prefix || p.startsWith(prefix))) },
    } as never,
    users: async () => [{ id: 'u1', email: 'ben@example.com', platformRoles: [], agentRoles: { max: ['Agent.User'] } }],
    agentIds: () => ['max', 'tom'],
    gateway: {
      allowedTools: (a: string) => allow[a] ?? [],
      get allAllowedTools() {
        return structuredClone(allow);
      },
      setAllowedTools: async (a: string, p: string[]) => void (allow[a] = p),
      push: async () => undefined,
      tools: async () => [{ name: 'crm__list_customers' }, { name: 'web__search' }],
    },
    seedPolicyDir: path.join(dir, 'none'),
    ontology: async () => ({ classes: {}, actions: {} }),
    upstreams: () => [],
    log: { info: () => undefined, warn: () => undefined },
    ...over,
  };
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'gov-'));
  files = { 'governance/tools.yaml': toolsYaml(matrix), 'governance/access.yaml': accessYaml({ agents: {} }), 'governance/settings.yaml': settingsYaml({ mode: 'enforce' }), 'governance/policy/tools.rego': 'package governance.tools' };
  allow = { max: ['crm__*', 'web__*'], tom: [] };
  captures = [];
  server = { revision: null, bundles: [] };
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const p = new URL(url).pathname;
    if (p === '/health') return new Response(JSON.stringify({ status: 'ok', revision: server.revision }), { status: 200 });
    if (p === '/v1/bundle' && init?.method === 'PUT') {
      const b = JSON.parse(String(init.body)) as { revision: string; mode: string };
      server.revision = b.revision;
      server.bundles.push({ revision: b.revision, mode: b.mode });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return new Response('{}', { status: 404 });
  });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
});

describe('GovernanceService', () => {
  it('pushes the rules once, and again only when they change or the server lost them', async () => {
    const gov = new GovernanceService(deps());
    await gov.load();
    expect((await gov.tick()).pushed).toBe(true);
    expect((await gov.tick()).pushed).toBe(false);
    server.revision = null; // the governance server restarted without its volume
    expect((await gov.tick()).pushed).toBe(true);
    expect(server.bundles.map((b) => b.mode)).toEqual(['enforce', 'enforce']);
  });

  it('derives the allow-lists from the matrix, and keeps a tightening made elsewhere', async () => {
    const gov = new GovernanceService(deps());
    await gov.load();
    await gov.tick();
    expect(allow).toEqual({ max: ['crm__*'], tom: [] }); // the deny rule web__* grants nothing
    expect(captures).toHaveLength(1);
    allow.max = []; // a playbook revoked every tool of max
    files['governance/tools.yaml'] = toolsYaml({ agents: { max: { ...matrix.agents.max!, 'demo__*': { service: true, roles: [], people: [] } } } });
    await gov.tick();
    expect(allow.max).toEqual([]); // the new matrix grants demo__*, but the revocation stays
  });

  it('keeps the mode for the gateway across a restart, before the rules are read again', async () => {
    const first = new GovernanceService(deps());
    await first.load();
    await first.tick();
    expect(first.gatewayGovernance()?.mode).toBe('enforce');
    const restarted = new GovernanceService(deps({ ready: () => false })); // e.g. Liquid busy right after the restart
    await restarted.load();
    expect(restarted.gatewayGovernance()).toEqual({ url: 'http://governance-server:7900', tokenRef: 'ext-governance-decide-token-raw', mode: 'enforce', revision: undefined, egress: [] });
    expect(new GovernanceService(deps({ installed: () => false })).gatewayGovernance()).toBeUndefined();
  });

  it('does not push without the ontology (access rules would lapse) and reports why', async () => {
    const gov = new GovernanceService(deps({ ontology: async () => Promise.reject(new Error('core down')) }));
    await gov.load();
    expect((await gov.tick()).pushed).toBe(false);
    expect(server.bundles).toHaveLength(0);
    expect((await gov.overview()).lastError?.message).toMatch(/ontology of the enterprise core is not available/);
  });
});

describe('tool definitions (ASI04)', () => {
  const fp = (c: string) => c.repeat(64);
  const pinsFile = (pins: Record<string, string>) =>
    `pins:\n${Object.entries(pins).map(([k, v]) => `  ${k}: { sha256: ${v}, description: d, approvedBy: a@b.c, approvedAt: "2026-11-28" }`).join('\n')}\n`;

  it('pins reach the bundle and the scan tells approved, new and changed apart', async () => {
    files['governance/tool-pins.yaml'] = pinsFile({ crm__list_customers: fp('a'), web__search: fp('b') });
    const bundles: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const p = new URL(url).pathname;
      if (p === '/health') return new Response(JSON.stringify({ status: 'ok', revision: null }), { status: 200 });
      if (p === '/v1/bundle') return bundles.push(JSON.parse(String(init!.body)).data), new Response('{}', { status: 200 });
      if (p === '/v1/scan/tools') return new Response(JSON.stringify({ ruleset: 'r1', findings: { crm__export: [{ type: 'hidden_instruction', severity: 'critical', message: 'hidden' }] } }), { status: 200 });
      return new Response('{}', { status: 200 });
    });
    const tools = [
      { name: 'crm__list_customers', description: 'List', fingerprint: fp('a') },
      { name: 'web__search', description: 'Search (changed)', fingerprint: fp('c') },
      { name: 'crm__export', description: '<IMPORTANT>', fingerprint: fp('d') },
    ];
    const proposals: Array<{ title: string; changes: Array<{ path: string; content: string | null }> }> = [];
    const commits: Array<Record<string, string | null>> = [];
    const d = deps({ gateway: { ...deps().gateway, tools: async () => tools } });
    (d.repo as unknown as { propose: unknown }).propose = async (x: (typeof proposals)[number]) => (proposals.push(x), { id: 'cp-9', title: x.title, validation: { ok: true } });
    (d.repo as unknown as { commitFiles: unknown }).commitFiles = async (_by: string, _w: string, c: Record<string, string | null>) => (commits.push(c), 'c9');
    const gov = new GovernanceService(d);
    await gov.load();
    await gov.tick();
    expect(bundles[0]!.pins).toEqual({ crm__list_customers: fp('a'), web__search: fp('b') });
    const scan = await gov.scanTools(true);
    expect(Object.fromEntries(scan.tools.map((t) => [t.name, t.status]))).toEqual({ crm__export: 'new', crm__list_customers: 'approved', web__search: 'changed' });
    expect(scan.tools.find((t) => t.name === 'crm__export')!.critical).toBe(true);
    // approving needs a reason when the scanner reports a critical finding, and becomes a pull request
    await expect(gov.approveDefinitions('admin@x', ['crm__export'], '')).rejects.toThrow(/critical findings/);
    const r = await gov.approveDefinitions('admin@x', ['crm__export', 'web__search'], 'reviewed the description with the vendor');
    expect(r.applied).toBe('proposal');
    expect(proposals[0]!.changes[0]!.path).toBe('governance/tool-pins.yaml');
    expect(proposals[0]!.changes[0]!.content).toContain(fp('d'));
    // revoking is committed at once
    expect((await gov.revokeDefinitions('admin@x', ['crm__list_customers'], 'vendor compromised')).applied).toBe('direct');
    expect(commits.at(-1)!['governance/tool-pins.yaml']).not.toContain('crm__list_customers');
  });

  it('without tool-pins.yaml pinning is off: no pins in the bundle, every definition counts as approved', async () => {
    const bundles: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const p = new URL(url).pathname;
      if (p === '/health') return new Response(JSON.stringify({ status: 'ok', revision: null }), { status: 200 });
      if (p === '/v1/bundle') return bundles.push(JSON.parse(String(init!.body)).data), new Response('{}', { status: 200 });
      if (p === '/v1/scan/tools') return new Response(JSON.stringify({ ruleset: 'r1', findings: {} }), { status: 200 });
      return new Response('{}', { status: 200 });
    });
    const gov = new GovernanceService(deps({ gateway: { ...deps().gateway, tools: async () => [{ name: 'web__search', fingerprint: fp('e') }] } }));
    await gov.load();
    await gov.tick();
    expect(bundles[0]!.pins).toBeNull();
    expect((await gov.scanTools(true)).tools[0]!.status).toBe('approved');
  });
});
