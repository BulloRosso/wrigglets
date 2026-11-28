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

  private async token(ref: string): Promise<string> {
    if (this.tokenCache?.ref === ref && Date.now() - this.tokenCache.at < 60_000) return this.tokenCache.value;
    if (!this.secrets) throw new Error('no Key Vault configured for the governance token');
    const value = await this.secrets.get(ref);
    this.tokenCache = { ref, value, at: Date.now() };
    return value;
  }

  private async post<T>(gov: GatewayGovernance, path: string, body: unknown): Promise<T> {
    const res = await fetch(`${gov.url.replace(/\/$/, '')}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${await this.token(gov.tokenRef)}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (res.status === 401) this.tokenCache = undefined; // rotated: read it again next time
    if (!res.ok) throw new Error(`governance server ${path}: HTTP ${res.status}`);
    return (await res.json()) as T;
  }

  async decide(gov: GatewayGovernance, agent: string, tool: string, identity: GovernanceIdentity, task?: { id?: string; step?: string }): Promise<GovernanceVerdict> {
    try {
      const r = await this.post<{ allow: boolean; reason: string; rule: string; error?: boolean }>(gov, '/v1/decide/tool', { agent, tool, identity, task: task?.id ? task : undefined });
      return { allow: r.allow === true, reason: r.reason ?? '', rule: r.rule ?? '', error: r.error === true };
    } catch (err) {
      return { allow: false, reason: `governance server not reachable: ${String(err).slice(0, 200)}`, rule: '', error: true };
    }
  }

  /** Tools of `tools` the identity may use; undefined when the server could not answer. */
  async visible(gov: GatewayGovernance, agent: string, identity: GovernanceIdentity, tools: string[]): Promise<string[] | undefined> {
    try {
      const r = await this.post<{ tools: string[]; error?: string }>(gov, '/v1/visible/tools', { agent, identity, tools });
      return r.error ? undefined : r.tools;
    } catch {
      return undefined;
    }
  }
}
