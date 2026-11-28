# ADR-0055: Data governance as a third extension, on the Agent Governance Toolkit

- **Status:** Accepted
- **Date:** 2026-11-28
- **Extends:** [ADR-0021](0021-mcp-gateway.md) (gateway), [ADR-0039](0039-extension-manager.md) (extension manager), [ADR-0046](0046-config-repository-proposals.md) (config repository), [ADR-0047](0047-playbooks-tighten-only.md) (tighten-only rule), [ADR-0049](0049-liquid-simplification.md) (Git host)

## Context

The platform has two parts:

- the agent platform;
- the Liquid Enterprise data extension.

Access to tools is an allow-list of patterns per agent. It knows nothing about the person behind a task: a scheduled
run and a run requested by the head of sales get the same tools. Nothing records why a call was allowed in a way that
someone could check afterwards.

The decision was to add a third box, "data governance and trust relationships", built on Microsoft's Agent Governance
Toolkit (AGT). Its first deliverable is a matrix the admin edits: which agent may use which MCP tool:

- (a) as a shared service identity;
- (b) under a certain user.

Facts about the toolkit found before the design, checked in its repository and on PyPI (2026-11-28):

- Only Python has the full feature set. This repository is TypeScript only.
- Its current policy layer (v5, "Agent Control Specification") needs `agent-control-specification >= 0.4`. PyPI has
  only 0.3.1b1, and there is no v5 GitHub release yet. `agent-governance-toolkit-core 5.0.0` installs cleanly and
  contains Agent Mesh (OPA evaluator, audit trail, identity), Agent OS (MCP security scanner) and the hypervisor.
- The OPA evaluator has a local mode that starts `opa eval` once per decision and reads `/dev/stdin`. Its remote mode
  asks an OPA server.
- The audit sink writes JSON lines, each with a SHA-256 content hash, the previous entry's hash and an HMAC signature.
  A verifier checks the file.
- The services keep state in memory. The "MCP Security Gateway" is a library, not a proxy. The governance dashboard is
  a Streamlit demo on simulated data.
- Its OWASP Agentic Top 10 mapping is a self-assessment: seven risks "Full" and three "Partial".

## Decision

1. **A third extension, `governance`**, installed from the console like Liquid. It requires Liquid: a new manifest
   field `requires`. Install is refused until Liquid is installed, and Liquid cannot be uninstalled while governance
   is installed.
   - One container, `governance-server`, with the volume `governance-data` and three secrets.
   - The decide token is also in Key Vault, so the gateway can reach the server.
2. **The governance server is Python** (FastAPI), a thin wrapper around `agent-governance-toolkit-core==5.0.0`. Every
   version is pinned exactly.
   - Decisions go through Agent Mesh's `OPAEvaluator` in remote mode, against an OPA server started on the loopback
     interface. It is the same pinned OPA 1.22 as in the control plane.
   - The ledger is Agent Mesh's `FileAuditSink` and `HashChainVerifier`.
   - The v5 policy layer replaces the evaluator once it is installable. The Rego and the HTTP contract stay.
3. **The tool matrix** is stored as `governance/tools.yaml` in the config repository. Each agent has patterns
   (`<upstream>__<tool>`, `*`), and each pattern holds a cell `{service, roles, people}`.
   - The identity is the signed-in person when a person requested the task interactively. Otherwise (schedules,
     delegations, calls outside a step) it is the service identity.
   - A person's roles for the agent follow the rule of the ID token's roles claim: roles for all agents, plus roles
     for this agent, and a platform admin holds every role.
   - The most specific matching pattern decides. Equally specific patterns must all allow. No pattern means deny.
   - The policy is `governance/policy/tools.rego`, with tests.
4. **The gateway enforces, the server decides.** Before every upstream tool call (A2A tools stay with the discovery
   sets), the gateway asks `POST /v1/decide/tool`. The server records every decision in the ledger.
   - **observe:** nothing is blocked; a deny is recorded as `would_deny`.
   - **enforce:** a deny blocks, an unreachable server blocks (fail closed), and tool lists show only allowed tools.
   - **off:** the gateway does not ask.
   - The Liquid policy for ontology upstreams stays after the gate, unchanged.
5. **Tighten-only, as everywhere else** (ADR-0038, ADR-0047).
   - The control plane compares effective access before and after a change. It does this for every agent, every known
     tool plus samples of every pattern, and every identity (the service, each combination of roles, each named person
     with each combination).
   - A change that only removes access is one commit on main and is loaded at once. One that grants anything becomes a
     pull request with `liquid/validate` (schemas, agents exist, `opa check`, `opa test` on the governance server) and
     an owner's review.
   - The mode works the same way: raising it is direct, lowering it is reviewed. Policy files change only by pull
     request.
6. **One place to change access.** While governance is installed, the gateway allow-lists are derived from the
   matrix: every pattern that grants anything. The allow-list editor is read-only.
   - Where someone else tightened an allow-list since the last derivation (a playbook revoking tools), only the
     patterns in both stay. A re-derivation never undoes a tightening.
   - On install the matrix is seeded from the allow-lists: the service identity and every role, so nothing changes.
     The install starts in observe.
7. **Ontology access** (version 0.2.0) is stored as `governance/access.yaml`.
   - Per agent there are entries per class, domain (`mcp_group`) and data class, each for read and change. The values
     are allow, user (only when a signed-in person is behind the task) or deny.
   - The class entry decides. Without one, the stricter of the domain and the data-class entry applies; without either,
     the action is allowed.
   - The gate maps an MCP tool to its ontology action: from the core's `onto` upstream, or from an upstream named after
     the action's domain. It uses the enterprise core's policy data, which the control plane adds to the rules bundle.
   - It only takes access away: the tool matrix must still allow the tool.
   - Without the ontology no bundle is pushed (fail closed).
   - Objects touched through inputs, and single properties, are decided later at the enterprise core.
8. **Tool definitions and session memory** (version 0.3.0).
   - **Tool definitions:** every definition is pinned by its fingerprint (`governance/tool-pins.yaml`, trust on first
     use). The gate denies a new or changed definition. The toolkit's `MCPSecurityScanner` runs with our reviewed rule
     set (`governance/scanner.yaml`), because its sample rules miss the published tool-poisoning attack. Approve is a
     pull request with the findings; revoke is direct.
   - **Session memory** (`governance/flow.yaml`): a task that read confidential data may not address external
     recipients with an outbound tool. The gateway sends addresses only, never content, and the marks persist for
     12 hours.
9. **Policies of a newer version** reach an existing config repository as a pull request, opened when the extension is
   installed or repaired, never as a commit.
10. **The admin console** gets a "Data governance" nav group with six pages:
   - **Overview:** mode, gate, 24-hour outcomes, ledger integrity, OWASP table;
   - **Tool matrix:** grid, rules, review with replay of recent calls;
   - **Ontology access:** by class, defaults per agent, session memory;
   - **Tool definitions:** status, scanner findings, approve and revoke;
   - **Decisions:** the ledger, with filters and chain verification;
   - **Configuration:** the files.

## Consequences

- Access can depend on who asked. The audit trail says why each call was allowed or denied, and it can be verified.
- It is the first Python service in the repository, with its own Dockerfile target, `requirements.txt` and pytest suite
  (`governance-test`). Deprecation warnings of the toolkit's module names are filtered: they fire unconditionally.
- Every upstream tool call makes one more HTTP round trip inside the network. Measured locally: a few milliseconds per
  decision, about 0.5 s from saving a removal to enforcement, and about 10 s from a merge to enforcement.
- The ledger keeps the most recent 5000 entries in memory for queries. The file rotates at 10 MB, and only the current
  file is verified in the console.
- An OWASP Top 10 suite (`scripts/governance/e2e-owasp.mjs`) runs attack scenarios per risk against the live platform. Its evidence, not a self-assessment, is shown on the Overview: first run 3 covered, 6 partial, 1 gap, no control failed.
- Planned in the same box (docs/governance.md):
  - objects touched through inputs, and hidden properties, decided at the enterprise core;
  - a trust registry with signed, narrowed delegation;
  - result scanning;
  - forwarding of ledger entries into the Liquid event log.

## Rejected alternatives

- **Evaluate the matrix as WASM inside the gateway** (like the Liquid policy). It is faster and has no new service, but
  it does not use the toolkit, and it leaves no signed ledger.
- **The toolkit's TypeScript SDK in the gateway.** It does not have the full feature set, and it is unclear whether it
  embeds the policy layer.
- **Build on the v4.1.0 release.** Its packaging is more stable, but it has an older rule format with no path to
  property masking, so a migration would follow at once.
- **A separate allow-list and matrix.** Two places to grant access is the kind of drift this box is meant to prevent.
