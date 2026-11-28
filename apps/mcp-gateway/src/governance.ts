import { createHash } from 'node:crypto';
import type { SecretStore } from '@cw/secrets';
import type { GatewayGovernance, Identity } from '@cw/shared';

/*
 * Data governance (docs/governance.md, ADR-0055): the governance server decides, the gateway enforces. Asked before every
 * upstream tool call and for the tool list. Which identity is asked for:
 *   - user: a signed-in person requested the task (interactive, with the person's identity)
 *   - service: no person behind the task (schedules, delegations from other agents, calls outside a task step)
 * observe: decisions are recorded by the governance server, nothing is blocked here.
 * enforce: a deny blocks; an unreachable server or a failed evaluation blocks too (fail closed).
 */

export type GovernanceIdentity = { type: 'service' } | { type: 'user'; upn: string; oid: string };

export interface StepContextLike {
  taskId?: string;
  phase?: string;
  interactive?: boolean;
  requestedBy?: Partial<Identity>;
}

export function identityOf(ctx: StepContextLike | undefined): GovernanceIdentity {
  const upn = ctx?.requestedBy?.upn;
  return ctx?.interactive === true && upn && upn !== 'system' ? { type: 'user', upn: upn.toLowerCase(), oid: ctx.requestedBy?.oid ?? '' } : { type: 'service' };
}

/** JSON with sorted keys at every level: the same definition always gives the same text. */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`).join(',')}}`;
  return JSON.stringify(v ?? null);
}

/**
 * Fingerprint of a tool definition as the upstream serves it (ASI04, docs/governance.md): SHA-256 over the description
 * and the input schema, the two parts a model reads. An approved definition is pinned by this value; any change to
 * either (a "rug pull") gives a different fingerprint, so the tool is no longer approved.
 */
export function toolFingerprint(t: { description?: string; inputSchema?: unknown }): string {
  return createHash('sha256').update(canonicalJson({ description: t.description ?? '', inputSchema: t.inputSchema ?? {} })).digest('hex');
}

/** Addresses in the egress fields of a call (comma/semicolon separated strings or arrays); nothing else of the arguments. */
export function recipientsOf(egress: GatewayGovernance['egress'], tool: string, args: Record<string, unknown>, match: (pattern: string, tool: string) => boolean): string[] | undefined {
  const e = (egress ?? []).find((x) => match(x.tool, tool));
  if (!e) return undefined;
  const out: string[] = [];
  for (const f of e.fields) {
    const v = args[f];
    for (const item of Array.isArray(v) ? v : [v]) if (typeof item === 'string') out.push(...item.split(/[,;\s]+/).filter(Boolean));
  }
  return out.slice(0, 50);
}

export interface GovernanceVerdict {
  allow: boolean;
  reason: string;
  rule: string;
  /** The server could not be asked or could not evaluate (counts as deny). */
  error: boolean;
}

/** What the gateway does with a verdict in a mode, and how it appears in the gateway audit. */
export function governanceOutcome(mode: GatewayGovernance['mode'], v: GovernanceVerdict): { block: boolean; audit: 'allow' | 'deny' | 'would_deny' | 'error' } {
  if (v.allow && !v.error) return { block: false, audit: 'allow' };
  if (mode === 'enforce') return { block: true, audit: v.error ? 'error' : 'deny' };
  return { block: false, audit: v.error ? 'error' : 'would_deny' };
}

export class GovernanceClient {
  private tokenCache?: { ref: string; value: string; at: number };

  constructor(
    private readonly secrets: SecretStore | undefined,
    private readonly timeoutMs = 2500,
  ) {}

  private async token(ref: string, fresh = false): Promise<string> {
    if (!fresh && this.tokenCache?.ref === ref && Date.now() - this.tokenCache.at < 60_000) return this.tokenCache.value;
    if (!this.secrets) throw new Error('no Key Vault configured for the governance token');
    const value = await this.secrets.get(ref, { fresh });
    this.tokenCache = { ref, value, at: Date.now() };
    return value;
  }

  private async post<T>(gov: GatewayGovernance, path: string, body: unknown): Promise<T> {
    const send = async (fresh: boolean) =>
      fetch(`${gov.url.replace(/\/$/, '')}${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${await this.token(gov.tokenRef, fresh)}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    let res = await send(false);
    // the token was rotated (a reinstall): read it from Key Vault, past every cache, and ask once more
    if (res.status === 401) res = await send(true);
    if (!res.ok) throw new Error(`governance server ${path}: HTTP ${res.status}`);
    return (await res.json()) as T;
  }

  async decide(gov: GatewayGovernance, agent: string, tool: string, identity: GovernanceIdentity, task?: { id?: string; step?: string }, fingerprint?: string, recipients?: string[]): Promise<GovernanceVerdict> {
    try {
      const r = await this.post<{ allow: boolean; reason: string; rule: string; error?: boolean }>(gov, '/v1/decide/tool', { agent, tool, identity, task: task?.id ? task : undefined, fingerprint, recipients });
      return { allow: r.allow === true, reason: r.reason ?? '', rule: r.rule ?? '', error: r.error === true };
    } catch (err) {
      return { allow: false, reason: `governance server not reachable: ${String(err).slice(0, 200)}`, rule: '', error: true };
    }
  }

  /** Tools of `tools` the identity may use; undefined when the server could not answer. */
  async visible(gov: GatewayGovernance, agent: string, identity: GovernanceIdentity, tools: string[], fingerprints: Record<string, string> = {}): Promise<string[] | undefined> {
    try {
      const r = await this.post<{ tools: string[]; error?: string }>(gov, '/v1/visible/tools', { agent, identity, tools, fingerprints });
      return r.error ? undefined : r.tools;
    } catch {
      return undefined;
    }
  }
}
