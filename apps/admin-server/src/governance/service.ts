import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { GatewayGovernance } from '@cw/shared';
import type { ConfigRepoService, Check, Proposal } from '../liquid/configRepo.js';
import {
  ACCESS_FILE,
  GOV_PREFIX,
  PINS_FILE,
  SCANNER_FILE,
  FLOW_FILE,
  classifyFlow,
  flowSchema,
  flowYaml,
  normalizeFlow,
  type Flow,
  pinsYaml,
  type Pins,
  POLICY_PREFIX,
  SETTINGS_FILE,
  TOOLS_FILE,
  accessSchema,
  accessYaml,
  classify,
  classifyAccess,
  fullOntologyUpstreams,
  normalizeAccess,
  type AccessRules,
  type OntologyData,
  deriveAllowLists,
  modeRank,
  normalize,
  parseGovernance,
  peopleIndex,
  seedFromAllowLists,
  settingsYaml,
  sha,
  toolsSchema,
  toolsYaml,
  type Classification,
  type GovernanceFiles,
  type Mode,
  type ToolsMatrix,
} from './matrix.js';
import { GOVERNANCE_URL, GOVERNANCE_VERSION } from './manifest.js';

/*
 * Data governance in the control plane (docs/governance.md, ADR-0055):
 *   - the applied revision's governance/** files become a rules bundle for the governance server (pushed when changed,
 *     and again when the server restarted)
 *   - the gateway is told the mode, the server URL and the Key Vault reference of its token
 *   - the gateway allow-lists follow the tool matrix (tighten-only where someone else tightened them meanwhile)
 *   - matrix and mode changes from the console: tightening is one commit on main, loosening is a pull request
 */

type User = { id: string; email: string; disabled?: boolean; platformRoles: string[]; agentRoles: Record<string, string[]> };

export interface GovernanceDeps {
  dataDir: string;
  /** Installed (synchronous check, for the gateway configuration). */
  installed: () => boolean;
  /** Installed, no extension operation running, Liquid installed: the rules may be applied. */
  ready: () => boolean;
  secret: (name: string) => string | undefined;
  /** Key Vault reference of the gateway's token for the governance server. */
  tokenRef: string;
  repo: Pick<ConfigRepoService, 'appliedFiles' | 'commitFiles' | 'propose' | 'list' | 'initialized' | 'status' | 'beginEdit' | 'endEdit' | 'capture'> & { git: Pick<ConfigRepoService['git'], 'rev' | 'files'> };
  users: () => Promise<User[]>;
  agentIds: () => string[];
  gateway: { allowedTools(agentId: string): string[]; allAllowedTools: Record<string, string[]>; setAllowedTools(agentId: string, patterns: string[]): Promise<void>; push(): Promise<void>; tools(): Promise<Array<{ name: string; description?: string; inputSchema?: unknown; fingerprint?: string }>> };
  /** Seed policies of this version (policies/governance in the image). */
  seedPolicyDir: string;
  /** Classes and actions of the ontology in force (the enterprise core's policy data). */
  ontology: () => Promise<Pick<OntologyData, 'classes' | 'actions'>>;
  /** Gateway upstreams (to find the ones that serve every ontology action). */
  upstreams: () => Array<{ name: string; url: string; enabled?: boolean }>;
  log: { info: (o: object, m?: string) => void; warn: (o: object, m?: string) => void };
}

export class GovernanceError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

interface LocalState {
  /** Allow-list per agent as last derived from the matrix (to see whether someone else changed it since). */
  derived: Record<string, string[]>;
  derivedFrom?: string;
  /** Mode of the last applied rules: the gateway keeps it across a control-plane restart (no fail-open gap). */
  mode?: Mode;
  /** Egress tools of the last applied session memory, for the same reason. */
  egress?: Array<{ tool: string; fields: string[] }>;
}

const ONTOLOGY_TTL_MS = 15_000;

/** Evidence of the OWASP Top 10 suite (scripts/governance/e2e-owasp.mjs), shown on the Overview. */
export interface OwaspEvidence {
  runAt: string;
  by: string;
  ok: boolean;
  risks: Array<{ id: string; risk: string; status: 'covered' | 'partial' | 'gap' | 'failed'; checks: Array<{ name: string; ok: boolean; detail?: string }>; gaps: string[] }>;
}

export interface ChangeResult {
  applied: 'direct' | 'proposal' | 'none';
  classification: Classification;
  commit?: string | null;
  proposal?: Pick<Proposal, 'id' | 'title' | 'pr' | 'validation'>;
}

const PEOPLE_TTL_MS = 30_000;
const SCAN_EVERY_MS = 60_000;

/** One tool as the last scan saw it (OWASP ASI04). */
export interface ToolScanEntry {
  name: string;
  upstream: string;
  fingerprint: string;
  description: string;
  /** approved: pinned in this definition; new: no pin; changed: pinned, but the definition is different now. */
  status: 'approved' | 'new' | 'changed';
  approved?: { approvedBy: string; approvedAt: string; description: string; sha256: string };
  findings: Array<{ type: string; severity: string; message: string; pattern?: string | null }>;
  critical: boolean;
}
export interface ToolScan {
  at: string;
  ruleset?: string;
  pinning: boolean;
  tools: ToolScanEntry[];
  error?: string;
}

export class GovernanceService {
  private applied?: GovernanceFiles & { configRevision: string | null };
  private pushed?: { revision: string; at: string };
  private lastError?: { at: string; message: string };
  private people?: { at: number; value: ReturnType<typeof peopleIndex> };
  /** Last ontology fetched from the enterprise core: kept when the core is briefly unreachable, so access rules never lapse. */
  private ontologyCache?: OntologyData;
  private ontologyAt = 0;
  private local: LocalState = { derived: {} };
  private readonly stateFile: string;
  private lastScan?: ToolScan;
  private scanRevision?: string | null;
  private scanSignature?: string;

  constructor(private readonly d: GovernanceDeps) {
    this.stateFile = path.join(d.dataDir, 'admin', 'governance.json');
  }

  async load() {
    this.local = { derived: {}, ...(JSON.parse(await readFile(this.stateFile, 'utf8').catch(() => '{}')) as Partial<LocalState>) };
  }

  private async persist() {
    await mkdir(path.dirname(this.stateFile), { recursive: true });
    await writeFile(`${this.stateFile}.tmp`, JSON.stringify(this.local, null, 2));
    await rename(`${this.stateFile}.tmp`, this.stateFile);
  }

  /** Uninstall with delete data. */
  async reset() {
    this.applied = this.pushed = this.lastError = this.people = undefined;
    this.local = { derived: {} };
    await this.persist();
  }

  /* ------------------------------------------------------------------------------------- governance server */

  async call<T>(method: string, p: string, body?: unknown): Promise<T> {
    const token = this.d.secret('admin_token');
    if (!token) throw new GovernanceError(409, 'the governance extension is not installed');
    const res = await fetch(`${GOVERNANCE_URL}${p}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    }).catch((err: unknown) => {
      throw new GovernanceError(502, `governance server not reachable: ${String(err)}`);
    });
    const json = (await res.json().catch(() => ({}))) as T & { detail?: unknown };
    if (!res.ok) throw new GovernanceError(res.status === 401 ? 502 : res.status, `governance server ${method} ${p}: ${typeof json.detail === 'string' ? json.detail : JSON.stringify(json.detail ?? res.status)}`);
    return json;
  }

  async health() {
    return this.call<{ status: string; opa: boolean; revision: string | null; mode: string; appliedAt: string | null; configRevision: string | null; policies: string[] }>('GET', '/health');
  }

  /* ------------------------------------------------------------------------------------- rules bundle */

  private async peopleNow() {
    if (this.people && Date.now() - this.people.at < PEOPLE_TTL_MS) return this.people.value;
    const value = peopleIndex(await this.d.users(), this.d.agentIds());
    this.people = { at: Date.now(), value };
    return value;
  }

  /** The ontology for the policy: fresh from the core, else the last one seen; none at all is an error (fail closed). */
  async ontologyNow(fresh = false): Promise<OntologyData> {
    if (!fresh && this.ontologyCache && Date.now() - this.ontologyAt < ONTOLOGY_TTL_MS) return { ...this.ontologyCache, upstreams: fullOntologyUpstreams(this.d.upstreams()) };
    try {
      const o = await this.d.ontology();
      this.ontologyCache = { classes: o.classes, actions: o.actions, upstreams: fullOntologyUpstreams(this.d.upstreams()) };
      this.ontologyAt = Date.now();
    } catch (err) {
      if (!this.ontologyCache) throw new GovernanceError(502, `the ontology of the enterprise core is not available: ${(err as Error).message}`);
    }
    return this.ontologyCache!;
  }

  private async readApplied() {
    const files = (await this.d.repo.appliedFiles(GOV_PREFIX)) ?? {};
    const configRevision = (await this.d.repo.status()).applied;
    return { ...parseGovernance(files), configRevision };
  }

  private dataOf(tools: ToolsMatrix, access: AccessRules, people: ReturnType<typeof peopleIndex>, ontology: OntologyData, pins: Pins | null, flow: Flow | null = null) {
    // pins as the policy needs them (tool → fingerprint); null = pinning off; flow null = session memory off
    return { tools, access, people, ontology, pins: pins ? Object.fromEntries(Object.entries(pins.pins).map(([k, v]) => [k, v.sha256])) : null, flow, agents: this.d.agentIds().sort() };
  }

  private bundleOf(g: GovernanceFiles & { configRevision: string | null }, people: ReturnType<typeof peopleIndex>, ontology: OntologyData, by?: string) {
    const data = this.dataOf(g.tools, g.access, people, ontology, g.pins, g.flow);
    const policies = Object.fromEntries(Object.entries(g.policies).sort(([a], [b]) => a.localeCompare(b)));
    const revision = sha(JSON.stringify({ data, policies, mode: g.settings.mode })).slice(0, 16);
    return { revision, configRevision: g.configRevision ?? undefined, mode: g.settings.mode, by, data, policies };
  }

  /** Brings the governance server and the gateway in line with the applied revision. Runs every 5 s while installed. */
  async tick(by?: string): Promise<{ pushed: boolean; revision?: string }> {
    if (!this.d.ready() || !(await this.d.repo.initialized())) return { pushed: false };
    const g = await this.readApplied();
    if (g.errors.length) {
      this.lastError = { at: new Date().toISOString(), message: `governance files of the applied revision are invalid: ${g.errors.map((e) => `${e.path}: ${e.message}`).join('; ')}` };
      return { pushed: false }; // keep serving the last good rules
    }
    let ontology: OntologyData;
    try {
      ontology = await this.ontologyNow();
    } catch (err) {
      this.lastError = { at: new Date().toISOString(), message: (err as Error).message };
      return { pushed: false }; // without the ontology the access rules could not apply: keep the last good rules
    }
    const modeChanged = this.applied?.settings.mode !== g.settings.mode;
    this.applied = g;
    const egressChanged = JSON.stringify(this.local.egress ?? []) !== JSON.stringify(g.flow?.egress ?? []);
    if (this.local.mode !== g.settings.mode || egressChanged) {
      this.local.mode = g.settings.mode;
      this.local.egress = g.flow?.egress ?? [];
      await this.persist();
      if (egressChanged) await this.d.gateway.push();
    }
    const bundle = this.bundleOf(g, await this.peopleNow(), ontology, by);
    const serverRevision = await this.health()
      .then((h) => h.revision)
      .catch(() => undefined);
    let pushed = false;
    if (serverRevision !== bundle.revision) {
      try {
        await this.call('PUT', '/v1/bundle', bundle);
        this.pushed = { revision: bundle.revision, at: new Date().toISOString() };
        this.lastError = undefined;
        pushed = true;
        this.d.log.info({ revision: bundle.revision, mode: bundle.mode, config: g.configRevision?.slice(0, 12) }, 'governance rules applied');
      } catch (err) {
        this.lastError = { at: new Date().toISOString(), message: (err as Error).message };
        return { pushed: false };
      }
    } else if (!this.pushed) this.pushed = { revision: bundle.revision, at: new Date().toISOString() };
    await this.syncAllowLists(g.tools);
    if (modeChanged || pushed) await this.d.gateway.push();
    await this.scanTools(false).catch((err: Error) => this.d.log.warn({ err: err.message }, 'tool definition scan failed'));
    return { pushed, revision: bundle.revision };
  }

  /** The gateway allow-lists follow the matrix; where someone else (a playbook) tightened one, only common patterns stay. */
  private async syncAllowLists(tools: ToolsMatrix) {
    const from = sha(JSON.stringify(tools));
    const agents = this.d.agentIds();
    const want = deriveAllowLists(tools, agents);
    const changes: Array<[string, string[]]> = [];
    for (const a of agents) {
      const have = [...this.d.gateway.allowedTools(a)].sort();
      const last = this.local.derived[a];
      const touchedByOthers = last !== undefined && JSON.stringify(have) !== JSON.stringify(last);
      const next = touchedByOthers ? want[a]!.filter((p) => have.includes(p)) : want[a]!;
      if (touchedByOthers && from !== this.local.derivedFrom) this.d.log.warn({ agentId: a, have, matrix: want[a] }, 'allow-list was tightened outside the tool matrix: keeping only the patterns in both');
      if (JSON.stringify(have) !== JSON.stringify(next)) changes.push([a, next]);
      this.local.derived[a] = next;
    }
    if (!changes.length && from === this.local.derivedFrom) return;
    this.local.derivedFrom = from;
    await this.persist();
    if (!changes.length) return;
    this.d.repo.beginEdit();
    try {
      for (const [a, ps] of changes) await this.d.gateway.setAllowedTools(a, ps);
    } finally {
      this.d.repo.endEdit();
    }
    await this.d.repo.capture('governance@platform.local', `gateway allow-lists follow the tool matrix (${changes.map(([a]) => a).join(', ')})`);
  }

  /** Gateway configuration: only while installed and not off. */
  gatewayGovernance(): GatewayGovernance | undefined {
    // right after a restart the rules are not read yet: the mode last applied holds (never a fail-open gap)
    const mode = this.applied?.settings.mode ?? this.local.mode;
    if (!this.d.installed() || !mode || mode === 'off') return undefined;
    return { url: GOVERNANCE_URL, tokenRef: this.d.tokenRef, mode, revision: this.pushed?.revision, egress: this.applied?.flow?.egress ?? this.local.egress };
  }

  /* ------------------------------------------------------------------------------------- OWASP evidence */

  private get owaspFile() {
    return path.join(this.d.dataDir, 'admin', 'governance-owasp.json');
  }

  async owasp(): Promise<OwaspEvidence | null> {
    return JSON.parse(await readFile(this.owaspFile, 'utf8').catch(() => 'null')) as OwaspEvidence | null;
  }

  async setOwasp(e: OwaspEvidence) {
    await mkdir(path.dirname(this.owaspFile), { recursive: true });
    await writeFile(`${this.owaspFile}.tmp`, JSON.stringify(e, null, 2));
    await rename(`${this.owaspFile}.tmp`, this.owaspFile);
    await this.call('POST', '/v1/events', { event_type: 'owasp_evidence', by: e.by, action: 'owasp suite', data: { runAt: e.runAt, ok: e.ok, summary: e.risks.map((r) => `${r.id}:${r.status}`).join(' ') } }).catch(() => undefined);
  }

  /* ------------------------------------------------------------------------------------- install seed */

  private async seedPolicies(): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    const names = await readdir(this.d.seedPolicyDir).catch(() => [] as string[]);
    for (const f of names.filter((x) => x.endsWith('.rego')).sort()) out[`${POLICY_PREFIX}${f}`] = await readFile(path.join(this.d.seedPolicyDir, f), 'utf8');
    // the scanner rules for tool definitions are reviewed like the policies
    if (names.includes('scanner.yaml')) out[SCANNER_FILE] = await readFile(path.join(this.d.seedPolicyDir, 'scanner.yaml'), 'utf8');
    return out;
  }

  /** Install step: tool matrix from today's allow-lists, observe mode, the policies of this version (missing files only). */
  async seed(by: string): Promise<string> {
    if (!(await this.d.repo.initialized())) throw new Error('the config repository of Liquid Enterprise is not initialised');
    const main = (await this.d.repo.git.rev('main'))!;
    const have = await this.d.repo.git.files(main, GOV_PREFIX);
    const changes: Record<string, string> = {};
    if (have[TOOLS_FILE] === undefined) changes[TOOLS_FILE] = toolsYaml(seedFromAllowLists(this.d.gateway.allAllowedTools));
    if (have[ACCESS_FILE] === undefined) changes[ACCESS_FILE] = accessYaml({ agents: {} }); // no restrictions: today's behaviour
    if (have[SETTINGS_FILE] === undefined) changes[SETTINGS_FILE] = settingsYaml({ mode: 'observe' });
    // session memory: confidential data marks a task; internal = the e-mail domains of the platform's people
    if (have[FLOW_FILE] === undefined) {
      const domains = [...new Set((await this.d.users().catch(() => [])).map((u) => u.email.split('@')[1]?.toLowerCase()).filter((x): x is string => !!x && /^[a-z0-9.-]+\.[a-z0-9-]+$/.test(x)))];
      changes[FLOW_FILE] = flowYaml({ after: ['confidential'], internal_domains: domains, sources: {}, egress: [] });
    }
    const seed = await this.seedPolicies();
    for (const [p, text] of Object.entries(seed)) if (have[p] === undefined) changes[p] = text;
    const out: string[] = [];
    // trust on first use: the tool definitions of the running platform become the approved ones (ASI04)
    if (have[PINS_FILE] === undefined) {
      const pins = await this.currentPins('install (trust on first use)', changes[SCANNER_FILE] ?? have[SCANNER_FILE] ?? null).catch((err: Error) => {
        out.push(`tool definitions not pinned yet: ${err.message}`);
        return undefined;
      });
      if (pins) {
        changes[PINS_FILE] = pinsYaml(pins.pins);
        out.push(`${Object.keys(pins.pins.pins).length} tool definitions pinned on first use${pins.flagged.length ? ` (scanner findings to review: ${pins.flagged.join(', ')})` : ''}`);
      }
    }
    if (Object.keys(changes).length) {
      await this.d.repo.commitFiles(by, `governance: initial rules (${Object.keys(changes).sort().join(', ')})`, changes);
      out.push(`governance files added: ${Object.keys(changes).sort().join(', ')}`);
    }
    // policies of a newer version where the repository has older ones: policy files change only by review
    const outdated = Object.entries(seed).filter(([p, text]) => have[p] !== undefined && have[p] !== text);
    const title = `Governance policies of version ${GOVERNANCE_VERSION}`;
    if (outdated.length && !this.pendingProposals().some((p) => p.title === title)) {
      const p = await this.d.repo.propose({ title, reason: `The data governance extension ${GOVERNANCE_VERSION} ships changed policies: ${outdated.map(([x]) => x).join(', ')}. Until this is merged the policies in the repository stay in force.`, changes: outdated.map(([path, content]) => ({ path, content })), author: { kind: 'person', id: by } });
      out.push(`policy update proposed for review: ${p.id}${p.pr ? ` (pull request #${p.pr.number})` : ''}`);
    }
    return out.length ? out.join('; ') : 'governance files present and current in the config repository';
  }

  /* ------------------------------------------------------------------------------------- tool definitions (ASI04) */

  /** Scanner findings for the given definitions under a rule set (the toolkit's MCPSecurityScanner on the server). */
  private async scanWith(tools: Array<{ name: string; description?: string; inputSchema?: unknown }>, rules: string | null) {
    return this.call<{ ruleset: string; findings: Record<string, ToolScanEntry['findings']> }>('POST', '/v1/scan/tools', { tools: tools.map((t) => ({ name: t.name, description: t.description ?? '', inputSchema: t.inputSchema ?? {} })), rules });
  }

  /** Every current definition pinned (trust on first use). Refuses an empty tool list: that would block every tool. */
  private async currentPins(approvedBy: string, rules: string | null): Promise<{ pins: Pins; flagged: string[] }> {
    await this.d.gateway.push(); // fresh definitions, not the gateway's 60 s cache
    const tools = (await this.d.gateway.tools()).filter((t) => t.fingerprint);
    if (!tools.length) throw new Error('the gateway reports no tools');
    const scan = await this.scanWith(tools, rules).catch(() => undefined);
    const at = new Date().toISOString();
    return {
      pins: { pins: Object.fromEntries(tools.map((t) => [t.name, { sha256: t.fingerprint!, description: t.description ?? '', approvedBy, approvedAt: at }])) },
      flagged: Object.entries(scan?.findings ?? {})
        .filter(([, f]) => f.some((x) => x.severity === 'critical'))
        .map(([n]) => n),
    };
  }

  /** Compares the gateway's live definitions with the approved ones and scans them. Every 60 s, or at once with force. */
  async scanTools(force = true): Promise<ToolScan> {
    const g = this.applied ?? (await this.readApplied());
    // reuse a recent scan only while the applied rules are the same (a merged approval must show at once)
    if (!force && this.lastScan && this.scanRevision === g.configRevision && Date.now() - Date.parse(this.lastScan.at) < SCAN_EVERY_MS) return this.lastScan;
    this.scanRevision = g.configRevision;
    if (force) await this.d.gateway.push(); // the gateway drops its tool cache and asks the upstreams again
    const tools = (await this.d.gateway.tools()).filter((t) => t.fingerprint);
    let findings: Record<string, ToolScanEntry['findings']> = {};
    let ruleset: string | undefined;
    let error: string | undefined;
    try {
      const r = await this.scanWith(tools, g.scanner);
      findings = r.findings;
      ruleset = r.ruleset;
    } catch (err) {
      error = (err as Error).message;
    }
    const pins = g.pins?.pins ?? {};
    const entries: ToolScanEntry[] = tools.map((t) => {
      const p = pins[t.name];
      const f = findings[t.name] ?? [];
      return {
        name: t.name,
        upstream: t.name.split('__')[0]!,
        fingerprint: t.fingerprint!,
        description: t.description ?? '',
        status: !g.pins ? 'approved' : !p ? 'new' : p.sha256 === t.fingerprint ? 'approved' : 'changed',
        approved: p ? { approvedBy: p.approvedBy, approvedAt: p.approvedAt, description: p.description, sha256: p.sha256 } : undefined,
        findings: f,
        critical: f.some((x) => x.severity === 'critical'),
      };
    });
    this.lastScan = { at: new Date().toISOString(), ruleset, pinning: !!g.pins, tools: entries.sort((a, b) => a.name.localeCompare(b.name)), error };
    // a ledger entry when what needs attention changed (new or changed definitions, critical findings)
    const attention = entries
      .filter((e) => e.status !== 'approved' || e.critical)
      .map((e) => `${e.name}:${e.status}${e.critical ? ':critical' : ''}`)
      .sort();
    const signature = attention.join(',');
    if (this.scanSignature !== undefined && signature !== this.scanSignature) await this.event('tool_scan', 'system', 'tool definitions', { attention, ruleset, scanned: entries.length });
    this.scanSignature = signature;
    return this.lastScan;
  }

  async definitions() {
    const scan = await this.scanTools(false);
    return { ...scan, pending: this.pendingProposals().filter((p) => p.paths.includes(PINS_FILE)).map((p) => ({ id: p.id, title: p.title, pr: p.pr, createdAt: p.createdAt })) };
  }

  /** Approving definitions gives access: a pull request listing the scanner's findings for the reviewer. */
  async approveDefinitions(by: string, names: string[], reason: string) {
    const m = await this.mainGovernance();
    if (!m.pins) throw new GovernanceError(409, 'pinning is not active: pin the current definitions first');
    const scan = await this.scanTools(true);
    const pins: Pins = structuredClone(m.pins);
    const approved: ToolScanEntry[] = [];
    for (const n of names) {
      const e = scan.tools.find((t) => t.name === n);
      if (!e) throw new GovernanceError(404, `the gateway does not offer ${n}`);
      if (pins.pins[n]?.sha256 === e.fingerprint) continue;
      pins.pins[n] = { sha256: e.fingerprint, description: e.description, approvedBy: by, approvedAt: new Date().toISOString() };
      approved.push(e);
    }
    if (!approved.length) return { applied: 'none' as const };
    const critical = approved.filter((e) => e.critical);
    if (critical.length && reason.trim().length < 10) throw new GovernanceError(400, `the scanner reports critical findings for ${critical.map((e) => e.name).join(', ')}: give a reason (at least 10 characters) for the reviewer`);
    const lines = approved.map((e) =>
      [
        `- ${e.name} (${e.status === 'changed' ? 'changed definition' : 'new tool'}, fingerprint ${e.fingerprint.slice(0, 12)}…)`,
        ...(e.findings.length ? e.findings.map((f) => `  - scanner ${f.severity}: ${f.message}`) : ['  - scanner: no findings']),
        ...(e.status === 'changed' && e.approved ? [`  - approved description was: ${e.approved.description.slice(0, 300)}`] : []),
        `  - description now: ${e.description.slice(0, 600)}`,
      ].join('\n'),
    );
    const p = await this.d.repo.propose({
      title: `Tool definitions: approve ${approved.map((e) => e.name).join(', ')}`.slice(0, 140),
      reason: `${reason || 'Approved in the admin console.'}\n\n${lines.join('\n')}`,
      changes: [{ path: PINS_FILE, content: pinsYaml(pins) }],
      author: { kind: 'person', id: by },
    });
    await this.event('rules_change_proposed', by, 'tool definitions', { proposal: p.id, pr: p.pr?.url, tools: approved.map((e) => e.name), critical: critical.map((e) => e.name), reason });
    return { applied: 'proposal' as const, proposal: { id: p.id, title: p.title, pr: p.pr, validation: p.validation } };
  }

  /** Revoking approvals takes access away: committed at once. */
  async revokeDefinitions(by: string, names: string[], reason: string) {
    const m = await this.mainGovernance();
    if (!m.pins) throw new GovernanceError(409, 'pinning is not active');
    const pins: Pins = structuredClone(m.pins);
    const removed = names.filter((n) => pins.pins[n] && delete pins.pins[n]);
    if (!removed.length) return { applied: 'none' as const };
    const commit = await this.d.repo.commitFiles(by, `governance: tool definitions revoked (${removed.join(', ')})${reason ? ` — ${reason.slice(0, 120)}` : ''}`, { [PINS_FILE]: pinsYaml(pins) });
    await this.event('rules_change_committed', by, 'tool definitions', { commit, revoked: removed, reason });
    await this.tick(by);
    return { applied: 'direct' as const, commit };
  }

  /** Switches pinning on with every current definition approved (trust on first use): only tightens. */
  async pinCurrent(by: string) {
    const m = await this.mainGovernance();
    if (m.pins) throw new GovernanceError(409, 'pinning is already active');
    const r = await this.currentPins(by, m.scanner);
    const commit = await this.d.repo.commitFiles(by, `governance: pin the current tool definitions (${Object.keys(r.pins.pins).length})`, { [PINS_FILE]: pinsYaml(r.pins) });
    await this.event('rules_change_committed', by, 'tool definitions', { commit, pinned: Object.keys(r.pins.pins).length, flagged: r.flagged });
    await this.tick(by);
    return { applied: 'direct' as const, commit, pinned: Object.keys(r.pins.pins).length, flagged: r.flagged };
  }

  /* ------------------------------------------------------------------------------------- session memory */

  async flow() {
    const m = await this.mainGovernance();
    const sessions = await this.call<Record<string, { data_classes: string[]; classes: string[]; at: number }>>('GET', '/v1/sessions').catch(() => ({}));
    return { main: m.main, flow: m.flow, sessions, pending: this.pendingProposals().filter((p) => p.paths.includes(FLOW_FILE)).map((p) => ({ id: p.id, title: p.title, pr: p.pr, createdAt: p.createdAt })) };
  }

  /** New session-memory rules: stricter is committed at once, looser becomes a pull request. */
  async changeFlow(by: string, next: Flow, reason: string) {
    const parsed = flowSchema.safeParse(next);
    if (!parsed.success) throw new GovernanceError(400, parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
    const candidate = normalizeFlow(parsed.data);
    const m = await this.mainGovernance();
    const c = classifyFlow(m.flow, candidate);
    if (c.kind === 'none') return { applied: 'none' as const, classification: c };
    if (c.kind === 'tighten') {
      const commit = await this.d.repo.commitFiles(by, `governance: session memory stricter (${c.tightened.slice(0, 4).join('; ')})${reason ? ` — ${reason.slice(0, 120)}` : ''}`, { [FLOW_FILE]: flowYaml(candidate) });
      await this.event('rules_change_committed', by, 'session memory', { commit, tightened: c.tightened, reason });
      await this.tick(by);
      return { applied: 'direct' as const, classification: c, commit };
    }
    const p = await this.d.repo.propose({
      title: `Session memory: ${c.loosened.slice(0, 2).join('; ')}`.slice(0, 140),
      reason: [reason || 'Changed in the admin console.', '', 'Looser:', ...c.loosened.map((x) => `- ${x}`), ...(c.tightened.length ? ['', 'Stricter:', ...c.tightened.map((x) => `- ${x}`)] : [])].join('\n'),
      changes: [{ path: FLOW_FILE, content: flowYaml(candidate) }],
      author: { kind: 'person', id: by },
    });
    await this.event('rules_change_proposed', by, 'session memory', { proposal: p.id, pr: p.pr?.url, loosened: c.loosened, reason });
    return { applied: 'proposal' as const, classification: c, proposal: { id: p.id, title: p.title, pr: p.pr, validation: p.validation } };
  }

  /* ------------------------------------------------------------------------------------- console: read */

  private async mainGovernance() {
    const main = await this.d.repo.git.rev('main');
    if (!main) throw new GovernanceError(409, 'the config repository is not initialised');
    return { main, ...parseGovernance(await this.d.repo.git.files(main, GOV_PREFIX)) };
  }

  pendingProposals() {
    return this.d.repo.list({ status: 'pending' }).filter((p) => p.paths.some((x) => x.startsWith(GOV_PREFIX)));
  }

  async overview() {
    const health = await this.health().catch((err: Error) => ({ status: 'unreachable', error: err.message }) as const);
    const stats = await this.call<{ outcomes: Record<string, number>; agents: Record<string, Record<string, number>> }>('GET', '/v1/stats').catch(() => undefined);
    const verify = await this.call<{ valid: boolean; entries: number; errors: string[]; rotated: string[] }>('GET', '/v1/audit/verify').catch(() => undefined);
    return {
      mode: this.applied?.settings.mode ?? null,
      applied: this.applied ? { configRevision: this.applied.configRevision, policies: Object.keys(this.applied.policies) } : null,
      pushed: this.pushed ?? null,
      lastError: this.lastError ?? null,
      server: health,
      stats: stats ?? null,
      ledger: verify ?? null,
      pending: this.pendingProposals().map((p) => ({ id: p.id, title: p.title, pr: p.pr, createdAt: p.createdAt })),
      owasp: await this.owasp(),
      matrix: this.applied ? { agents: Object.keys(this.applied.tools.agents).length, cells: Object.values(this.applied.tools.agents).reduce((n, c) => n + Object.keys(c).length, 0) } : null,
      definitions: this.lastScan ? { at: this.lastScan.at, pinning: this.lastScan.pinning, total: this.lastScan.tools.length, unapproved: this.lastScan.tools.filter((t) => t.status !== 'approved').length, critical: this.lastScan.tools.filter((t) => t.critical).length } : null,
      access: this.applied ? { agents: Object.keys(this.applied.access.agents).length, entries: Object.values(this.applied.access.agents).reduce((n, r) => n + Object.keys(r.classes).length + Object.keys(r.domains).length + Object.keys(r.data_classes).length, 0) } : null,
    };
  }

  async matrix() {
    const m = await this.mainGovernance();
    const people = await this.peopleNow();
    const tools = await this.d.gateway.tools().catch(() => []);
    return {
      main: m.main,
      tools: m.tools,
      mode: m.settings.mode,
      errors: m.errors,
      agents: this.d.agentIds().sort(),
      known: tools.map((t) => ({ name: t.name, description: t.description })).sort((a, b) => a.name.localeCompare(b.name)),
      people: Object.values(people).map((p) => ({ upn: p.upn, roles: p.roles })),
      pending: this.pendingProposals().map((p) => ({ id: p.id, title: p.title, pr: p.pr, createdAt: p.createdAt, author: p.author })),
    };
  }

  async files() {
    const m = await this.mainGovernance();
    const all = await this.d.repo.git.files(m.main, GOV_PREFIX);
    return { main: m.main, applied: this.applied?.configRevision ?? null, files: Object.entries(all).map(([p, content]) => ({ path: p, content })).sort((a, b) => a.path.localeCompare(b.path)), errors: m.errors };
  }

  /* ------------------------------------------------------------------------------------- console: change */

  private async knownToolNames() {
    return (await this.d.gateway.tools().catch(() => [])).map((t) => t.name);
  }

  async preview(next: ToolsMatrix) {
    const parsed = toolsSchema.safeParse(next);
    if (!parsed.success) throw new GovernanceError(400, parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
    const m = await this.mainGovernance();
    const candidate = normalize(parsed.data);
    const classification = classify(m.tools, candidate, await this.knownToolNames());
    return { classification, replay: await this.replay({ tools: m.tools, access: m.access }, { tools: candidate, access: m.access }).catch((err: Error) => ({ error: err.message, changes: [] as unknown[], calls: 0 })) };
  }

  /** "What would change": recent recorded calls decided under the current and under the candidate rules. */
  private async replay(current: { tools: ToolsMatrix; access: AccessRules }, candidate: { tools: ToolsMatrix; access: AccessRules }) {
    const recent = await this.call<Array<{ action: string; agent_did: string; timestamp: string; data?: { kind?: string; identity?: string; upn?: string } }>>('GET', '/v1/audit?limit=2000');
    const seen = new Set<string>();
    const calls: Array<{ agent: string; tool: string; identity: { type: 'service' } | { type: 'user'; upn: string }; at: string }> = [];
    for (const e of recent) {
      if (e.data?.kind !== 'tool_call') continue;
      const agent = e.agent_did.replace(/^agent:/, '');
      const identity = e.data.identity === 'user' && e.data.upn ? { type: 'user' as const, upn: e.data.upn } : { type: 'service' as const };
      const k = `${agent}|${e.action}|${identity.type}|${'upn' in identity ? identity.upn : ''}`;
      if (seen.has(k)) continue;
      seen.add(k);
      calls.push({ agent, tool: e.action, identity, at: e.timestamp });
      if (calls.length >= 300) break;
    }
    if (!calls.length) return { calls: 0, changes: [] };
    const people = await this.peopleNow();
    const ontology = await this.ontologyNow();
    const body = (r: { tools: ToolsMatrix; access: AccessRules }) => ({ data: this.dataOf(r.tools, r.access, people, ontology, null), calls: calls.map(({ agent, tool, identity }) => ({ agent, tool, identity })) });
    const [before, after] = await Promise.all([this.call<{ decisions: Array<{ allow: boolean; rule: string }> }>('POST', '/v1/replay/tools', body(current)), this.call<{ decisions: Array<{ allow: boolean; rule: string }> }>('POST', '/v1/replay/tools', body(candidate))]);
    const changes = calls
      .map((c, i) => ({ ...c, before: before.decisions[i]!, after: after.decisions[i]! }))
      .filter((x) => x.before && x.after && x.before.allow !== x.after.allow)
      .map((x) => ({ agent: x.agent, tool: x.tool, identity: x.identity.type, upn: 'upn' in x.identity ? x.identity.upn : undefined, lastSeen: x.at, before: x.before.allow ? 'allow' : 'deny', after: x.after.allow ? 'allow' : 'deny', rule: x.after.rule }));
    return { calls: calls.length, changes };
  }

  /** A new matrix from the console: tightening is committed to main, loosening becomes a reviewed pull request. */
  async changeMatrix(by: string, next: ToolsMatrix, reason: string): Promise<ChangeResult> {
    const parsed = toolsSchema.safeParse(next);
    if (!parsed.success) throw new GovernanceError(400, parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
    const unknownAgents = Object.keys(parsed.data.agents).filter((a) => !this.d.agentIds().includes(a));
    if (unknownAgents.length) throw new GovernanceError(400, `unknown agents: ${unknownAgents.join(', ')}`);
    const m = await this.mainGovernance();
    const candidate = normalize(parsed.data);
    const classification = classify(m.tools, candidate, await this.knownToolNames());
    if (classification.kind === 'none') return { applied: 'none', classification };
    const content = toolsYaml(candidate);
    const summary = (c: Classification) => [...c.granted.slice(0, 8).map((g) => `grant ${g.agent} → ${g.tool} (${g.who})`), ...c.removed.slice(0, 8).map((r) => `remove ${r.agent} → ${r.tool} (${r.who})`)].join('; ');
    if (classification.kind === 'tighten') {
      const commit = await this.d.repo.commitFiles(by, `governance: tool matrix, access removed${reason ? ` — ${reason.slice(0, 120)}` : ''}`, { [TOOLS_FILE]: content });
      await this.event('rules_change_committed', by, 'tool matrix', { commit, removed: classification.removed.length, summary: summary(classification), reason });
      await this.tick(by);
      return { applied: 'direct', classification, commit };
    }
    const p = await this.d.repo.propose({
      title: `Tool matrix: grant access (${[...new Set(classification.granted.map((g) => g.agent))].join(', ')})`,
      reason: `${reason || 'Granted in the admin console.'}\n\nAccess granted:\n${classification.granted.map((g) => `- ${g.agent}: ${g.tool} — ${g.who}`).join('\n')}${classification.removed.length ? `\n\nAccess removed:\n${classification.removed.map((g) => `- ${g.agent}: ${g.tool} — ${g.who}`).join('\n')}` : ''}`,
      changes: [{ path: TOOLS_FILE, content }],
      author: { kind: 'person', id: by },
    });
    await this.event('rules_change_proposed', by, 'tool matrix', { proposal: p.id, pr: p.pr?.url, granted: classification.granted.length, summary: summary(classification), reason });
    return { applied: 'proposal', classification, proposal: { id: p.id, title: p.title, pr: p.pr, validation: p.validation } };
  }

  /* ------------------------------------------------------------------------------------- ontology access */

  async access() {
    const m = await this.mainGovernance();
    const ontology = await this.ontologyNow().catch(() => undefined);
    return {
      main: m.main,
      access: m.access,
      mode: m.settings.mode,
      errors: m.errors,
      agents: this.d.agentIds().sort(),
      ontology: ontology ?? null,
      pending: this.pendingProposals().map((p) => ({ id: p.id, title: p.title, pr: p.pr, createdAt: p.createdAt, author: p.author })),
    };
  }

  private parseAccess(next: AccessRules) {
    const parsed = accessSchema.safeParse(next);
    if (!parsed.success) throw new GovernanceError(400, parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
    const unknownAgents = Object.keys(parsed.data.agents).filter((a) => !this.d.agentIds().includes(a));
    if (unknownAgents.length) throw new GovernanceError(400, `unknown agents: ${unknownAgents.join(', ')}`);
    return normalizeAccess(parsed.data);
  }

  async previewAccess(next: AccessRules) {
    const candidate = this.parseAccess(next);
    const m = await this.mainGovernance();
    const ontology = await this.ontologyNow(true);
    const classification = classifyAccess(m.access, candidate, ontology, this.d.agentIds());
    return { classification, replay: await this.replay({ tools: m.tools, access: m.access }, { tools: m.tools, access: candidate }).catch((err: Error) => ({ error: err.message, changes: [] as unknown[], calls: 0 })) };
  }

  /** New ontology access rules from the console: taking access away is committed, giving access is a pull request. */
  async changeAccess(by: string, next: AccessRules, reason: string) {
    const candidate = this.parseAccess(next);
    const m = await this.mainGovernance();
    const ontology = await this.ontologyNow(true);
    const unknownClasses = [...new Set(Object.values(candidate.agents).flatMap((r) => Object.keys(r.classes)))].filter((c) => !ontology.classes[c]);
    if (unknownClasses.length) throw new GovernanceError(400, `unknown classes: ${unknownClasses.join(', ')}`);
    const classification = classifyAccess(m.access, candidate, ontology, this.d.agentIds());
    if (classification.kind === 'none') return { applied: 'none' as const, classification };
    const content = accessYaml(candidate);
    const line = (c: (typeof classification.granted)[number]) => `${c.agent}: ${c.kind} ${c.target} (${c.action}) ${c.from} → ${c.to}`;
    if (classification.kind === 'tighten') {
      const commit = await this.d.repo.commitFiles(by, `governance: ontology access, access removed${reason ? ` — ${reason.slice(0, 120)}` : ''}`, { [ACCESS_FILE]: content });
      await this.event('rules_change_committed', by, 'ontology access', { commit, removed: classification.removed.length, summary: classification.removed.slice(0, 8).map(line).join('; '), reason });
      await this.tick(by);
      return { applied: 'direct' as const, classification, commit };
    }
    const agents = [...new Set(classification.granted.map((g) => g.agent))];
    const p = await this.d.repo.propose({
      title: `Ontology access: give access (${agents.join(', ')})`,
      reason: `${reason || 'Given in the admin console.'}\n\nAccess given:\n${classification.granted.map((g) => `- ${line(g)}`).join('\n')}${classification.removed.length ? `\n\nAccess removed:\n${classification.removed.map((g) => `- ${line(g)}`).join('\n')}` : ''}`,
      changes: [{ path: ACCESS_FILE, content }],
      author: { kind: 'person', id: by },
    });
    await this.event('rules_change_proposed', by, 'ontology access', { proposal: p.id, pr: p.pr?.url, granted: classification.granted.length, summary: classification.granted.slice(0, 8).map(line).join('; '), reason });
    return { applied: 'proposal' as const, classification, proposal: { id: p.id, title: p.title, pr: p.pr, validation: p.validation } };
  }

  async setMode(by: string, mode: Mode, reason: string): Promise<ChangeResult & { from: Mode; to: Mode }> {
    const m = await this.mainGovernance();
    const from = m.settings.mode;
    const none: Classification = { kind: 'none', granted: [], removed: [] };
    if (from === mode) return { applied: 'none', classification: none, from, to: mode };
    const content = settingsYaml({ mode });
    if (modeRank(mode) > modeRank(from)) {
      const commit = await this.d.repo.commitFiles(by, `governance: mode ${from} → ${mode}${reason ? ` — ${reason.slice(0, 120)}` : ''}`, { [SETTINGS_FILE]: content });
      await this.event('rules_change_committed', by, `mode ${from} → ${mode}`, { commit, reason });
      await this.tick(by);
      return { applied: 'direct', classification: { ...none, kind: 'tighten' }, commit, from, to: mode };
    }
    const p = await this.d.repo.propose({ title: `Data governance: mode ${from} → ${mode}`, reason: reason || `Lower the data governance mode from ${from} to ${mode}.`, changes: [{ path: SETTINGS_FILE, content }], author: { kind: 'person', id: by } });
    await this.event('mode_change_requested', by, `mode ${from} → ${mode}`, { proposal: p.id, pr: p.pr?.url, reason });
    return { applied: 'proposal', classification: { ...none, kind: 'loosen' }, proposal: { id: p.id, title: p.title, pr: p.pr, validation: p.validation }, from, to: mode };
  }

  private async event(type: 'rules_change_proposed' | 'rules_change_committed' | 'mode_change_requested' | 'tool_scan', by: string, action: string, data: Record<string, unknown>) {
    await this.call('POST', '/v1/events', { event_type: type, by, action, data }).catch((err: Error) => this.d.log.warn({ err: err.message }, 'governance ledger entry not written'));
  }

  /* ------------------------------------------------------------------------------------- proposals: checks */

  /** Extra checks of the config repository for proposals that touch governance/** (schemas, opa check + opa test). */
  readonly checks = async (files: Record<string, string>, paths: string[]): Promise<Check[]> => {
    if (!paths.some((p) => p.startsWith(GOV_PREFIX))) return [];
    const g = parseGovernance(Object.fromEntries(Object.entries(files).filter(([p]) => p.startsWith(GOV_PREFIX))));
    const out: Check[] = [{ name: 'governance: schemas', ok: g.errors.length === 0, errors: g.errors.length ? g.errors : undefined }];
    const unknown = [...new Set([...Object.keys(g.tools.agents), ...Object.keys(g.access.agents)])].filter((a) => !this.d.agentIds().includes(a));
    if (unknown.length) out.push({ name: 'governance: agents exist', ok: false, detail: `unknown agents: ${unknown.join(', ')}` });
    const classes = [...new Set(Object.values(g.access.agents).flatMap((r) => Object.keys(r.classes)))];
    if (classes.length) {
      const ontology = await this.ontologyNow(true).catch(() => undefined);
      const missing = ontology ? classes.filter((c) => !ontology.classes[c]) : [];
      out.push({ name: 'governance: classes exist in the ontology', ok: !!ontology && missing.length === 0, detail: !ontology ? 'the ontology of the enterprise core is not available' : missing.length ? `unknown classes: ${missing.join(', ')}` : `${classes.length} classes` });
    }
    if (paths.includes(SCANNER_FILE) && this.d.secret('admin_token')) {
      const v = await this.call<{ ok: boolean; error?: string; ruleset?: string }>('POST', '/v1/scan/validate', { tools: [], rules: g.scanner }).catch((err: Error) => ({ ok: false, error: err.message, ruleset: undefined as string | undefined }));
      out.push({ name: 'governance: scanner rules load', ok: v.ok, detail: v.ok ? `rule set ${v.ruleset}` : v.error });
    }
    // the server is asked whenever it exists: also during the install's bootstrap (the service is up before it runs)
    if (!this.d.secret('admin_token')) out.push({ name: 'governance: opa check + opa test', ok: false, detail: 'the governance extension is not installed' });
    else {
      const r = await this.call<{ ok: boolean; errors: Array<{ path: string; message: string }>; tests: { passed: number; failed: number } }>('POST', '/v1/validate', { policies: g.policies }).catch((err: Error) => ({ ok: false, errors: [{ path: 'governance server', message: err.message }], tests: { passed: 0, failed: 0 } }));
      out.push({ name: 'governance: opa check + opa test', ok: r.ok, detail: `${r.tests.passed} tests passed${r.tests.failed ? `, ${r.tests.failed} failed` : ''}`, errors: r.errors.length ? r.errors : undefined });
    }
    return out;
  };
}
