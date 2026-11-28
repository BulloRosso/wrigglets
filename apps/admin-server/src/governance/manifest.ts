import type { ExtensionManifestInput } from '@cw/extensions';

/*
 * Data governance and trust relationships (docs/governance.md, ADR-0055) as an extension manifest, installed from the
 * admin console on top of Liquid Enterprise (its rules live in the config repository and are reviewed on its Git host).
 * One service: the governance server, built on the Agent Governance Toolkit (Agent Mesh's OPA evaluator and audit
 * trail) with a pinned OPA next to it. Its volume holds the applied rules and the hash-chained audit ledger.
 */

export const GOVERNANCE_ID = 'governance';
export const GOVERNANCE_URL = 'http://governance-server:7900';
/** 0.2.0: ontology access. 0.3.0: tool definitions pinned and scanned (OWASP ASI04), session memory. */
export const GOVERNANCE_VERSION = '0.3.0';

export const governanceManifest: ExtensionManifestInput = {
  id: GOVERNANCE_ID,
  name: 'Data governance',
  description:
    'Data governance and trust relationships on the Agent Governance Toolkit: a tool matrix that says which agent may use which MCP tool as the service identity or under which users, and ontology access rules that say which classes it may read or change. Decided before every call by a policy gate and written to a hash-chained audit ledger. Removing access applies at once, granting access is a reviewed pull request.',
  version: GOVERNANCE_VERSION,
  docs: 'docs/governance.md',
  requires: ['liquid'],
  secrets: [
    // the enforcement points (MCP gateway) ask the gate with it; also in Key Vault for the gateway
    { name: 'decide_token', bytes: 32 },
    // the control plane: rules bundle, ledger, validation
    { name: 'admin_token', bytes: 32 },
    // HMAC key of the audit ledger
    { name: 'ledger_key', bytes: 32 },
  ],
  vaultSecrets: ['decide_token'],
  services: [
    {
      name: 'governance-server',
      description: 'Policy gate (Agent Mesh OPA evaluator with a pinned OPA server), audit ledger (hash chain and HMAC per entry), rule validation',
      image: 'coworking/governance-server:local',
      local: true,
      port: 7900,
      env: {
        DECIDE_TOKEN: '{{secret:decide_token}}',
        ADMIN_TOKEN: '{{secret:admin_token}}',
        LEDGER_KEY: '{{secret:ledger_key}}',
        DATA_DIR: '/data',
      },
      volumes: [{ name: 'governance-data', target: '/data' }],
      healthcheck: { test: ['CMD', 'python', '-c', "import urllib.request,sys; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:7900/health', timeout=3).status == 200 else 1)"], intervalSec: 5, timeoutSec: 4, retries: 30, startPeriodSec: 5 },
      memoryMb: 512,
    },
  ],
  bootstrap: [
    // the rules in the config repository: a tool matrix that keeps today's allow-lists, observe mode, the seed policies
    { id: 'governance-seed', description: 'Config repository: governance/tools.yaml from the current allow-lists, observe mode, the policies of this version' },
  ],
  uiRoutes: [
    { label: 'Overview', path: '/governance' },
    { label: 'Tool matrix', path: '/governance/tools' },
    { label: 'Ontology access', path: '/governance/access' },
    { label: 'Tool definitions', path: '/governance/definitions' },
    { label: 'Decisions', path: '/governance/decisions' },
    { label: 'Configuration', path: '/governance/config' },
  ],
};
