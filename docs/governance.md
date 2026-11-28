# Data governance and trust relationships

The third part of the platform, next to the agent platform and the Liquid Enterprise data extension. It decides two
things: **which agent may use which MCP tool, depending on who is behind the call**, and **which parts of the ontology
an agent may read or change**. It also keeps a record of every decision that can be checked afterwards. It is built on Microsoft's
[Agent Governance Toolkit](https://github.com/microsoft/agent-governance-toolkit) and installed from the admin console.
The decision record is [ADR-0055](adr/0055-data-governance-extension.md).

<img src="diagrams/00c-core-containers.svg" alt="Core containers: agent platform, data extension, governance extension" width="100%">

**Implemented:**

- the tool matrix (service identity vs. a user and their roles);
- ontology access per agent: classes, domains and data classes, for reading and for changing;
- tool definitions pinned by fingerprint and scanned by the toolkit (rug pulls, poisoned tools, impersonation);
- session memory: once a task has seen confidential data, it may not send it outside the company;
- the policy gate in the MCP gateway (observe and enforce modes);
- the hash-chained audit ledger;
- reviewed rule changes;
- six console pages.

**Planned in the same box** (see [Roadmap](#12-roadmap)):

- hidden properties in query results, decided at the enterprise core;
- a trust registry with signed delegation between agents;
- scanning of tool results for injected instructions.

## Contents

1. [Why](#1-why)
2. [Install, modes, uninstall](#2-install-modes-uninstall)
3. [The tool matrix](#3-the-tool-matrix)
4. [Ontology access](#4-ontology-access)
5. [Tool definitions](#5-tool-definitions)
6. [Session memory](#6-session-memory)
7. [Changing access: tighten at once, grant after review](#7-changing-access-tighten-at-once-grant-after-review)
8. [Decisions and the audit ledger](#8-decisions-and-the-audit-ledger)
9. [Configuration reference](#9-configuration-reference)
10. [How it uses the Agent Governance Toolkit](#10-how-it-uses-the-agent-governance-toolkit)
11. [OWASP Top 10 for agentic applications](#11-owasp-top-10-for-agentic-applications)
12. [Roadmap](#12-roadmap)
13. [Operations and tests](#13-operations-and-tests)
14. [Appendix: implementation log](#14-appendix-implementation-log)

## 1. Why

Before this extension, tool access was an allow-list of patterns per agent. A scheduled run at night and a request
from the head of sales got the same tools. Nobody could check afterwards why a call had been allowed.

The extension changes two things:

- **Access depends on the identity.** A tool can be allowed when a person with the right role asked for the work, and
  denied when the agent acts on its own: on a schedule, or on behalf of another agent.
- **Every decision is recorded.** Each entry holds the agent, the tool, the identity, the person, the deciding rule
  and the reason. Each entry is hash-chained to the previous one and signed, so a changed or deleted line shows.

## 2. Install, modes, uninstall

**Prerequisites:**

- Liquid Enterprise is installed. Its config repository and Git host hold the rules and their reviews.
- The image is built:

  ```bash
  node scripts/stack.mjs build --governance     # builds coworking/governance-server:local
  ```

**Install:** **Extensions → Data governance → Install.** Install is refused while Liquid is not installed, and Liquid
cannot be uninstalled while governance is installed.

![Extensions page with Liquid Enterprise and Data governance installed](images/governance/02-extensions-installed.png)

The install does three things:

- starts one container, `governance-server`, with the volume `governance-data`;
- writes the governance files to the config repository: a tool matrix that keeps today's allow-lists, the mode
  `observe`, and the policy with its tests;
- adds the nav group **Data governance**.

**Modes** (Overview → Change mode):

| Mode | The gateway … | Use it to … |
|---|---|---|
| off | does not ask the governance server; only the allow-lists apply | switch the gate off without uninstalling |
| observe (default after install) | asks before every MCP tool call; a deny is recorded as *would deny*, nothing is blocked | check the matrix against real traffic |
| enforce | blocks a denied call; an unreachable governance server blocks too (fail closed); tool lists show only the tools the current identity may use | govern |

Raising the mode takes effect at once. Lowering it is a pull request that an owner reviews (see section 7). After a
restart of the control plane, the gateway keeps the mode that was last applied until the rules have been read again,
so there is no moment without the gate.

![Overview: mode, policy gate, last 24 hours, audit ledger, OWASP table](images/governance/12-overview.png)

**Uninstall:**

- The allow-lists stay as the matrix last derived them.
- The rule files stay in the config repository, so a later install picks them up again.
- "Delete data" also removes the ledger and the applied rules (the volume).

## 3. The tool matrix

**Data governance → Tool matrix** shows agents as rows and MCP tools as columns, grouped by upstream. Click an upstream
to unfold its tools.

Each cell shows the effective permission:

- **S:** the service identity may call the tool;
- **U A Ad / all roles:** a user with one of these roles may call it;
- **+n:** named people may call it;
- **denied:** a rule matches but allows nobody;
- **no rule:** nothing matches, so the tool is denied.

![Tool matrix with the demo upstream unfolded](images/governance/04-tool-matrix.png)

### Who is behind the call

| Identity | When | A cell allows it when |
|---|---|---|
| **Under a user** | a signed-in person requested the task interactively | one of the person's roles for this agent is in the cell's roles, or the person is named in the cell |
| **Service identity** | no person behind the task: schedules, delegations from other agents, calls outside a task step | the cell's `service` is true |

A person's roles for an agent are the roles of the ID token: roles for all agents plus roles for this agent. A
platform admin holds every role. You assign them on **Users & access** or on the agent's **Access** tab, as before.

### Which rule decides

Each agent has rules: patterns `<upstream>__<tool>` with `*` as a wildcard.

- The **most specific** matching pattern decides: the one with the most characters other than `*`.
- Patterns that are equally specific must all allow.
- A tool that no pattern matches is denied.

![How the tool matrix decides: identity first, then the most specific pattern](diagrams/41-governance-tool-matrix.svg)

Click a cell to edit. Opened on a tool, the editor offers two targets: the rule that decides now (for example
`crm__*`, which affects all tools it matches) or a new rule for this tool only. **Rules per agent** lists every pattern
with the number of known tools it decides for. This is where you add wildcard rules or deny rules (a rule that allows
nobody).

![Editing one cell: service identity, roles, named people](images/governance/05-cell-editor.png)

![Rules per agent](images/governance/06-rules-per-agent.png)

### One place to change access

While governance is installed, the agent's allow-list follows the matrix: every pattern that grants anything. The
allow-list editor on the agent's **Security & access → Safety** tab shows it read-only, with a link to the matrix.

If a playbook revoked tools from an allow-list in the meantime, the next derivation keeps only the patterns that are in
both. Automatic tightening is never undone by a matrix change.

![The agent's Safety tab while governance is installed](images/governance/13-agent-safety-tab.png)

## 4. Ontology access

**Data governance → Ontology access** decides which parts of the ontology an agent may **read** (query actions) or
**change** (create, update, delete, commands).

Agents reach business data only through the enterprise core's MCP tools, one per action of the ontology. So the gate
knows, for every such tool:

- the action's target class, for example `Customer`;
- its domain, for example `crm`;
- its data class, for example `confidential`;
- whether it reads or changes.

These come from the ontology in force (the enterprise core's policy data). A tool counts as an ontology action when it
comes from the core's `onto` upstream, or from an upstream named after the action's domain (`crm`, `erp`: the parity
upstreams expose the same actions).

**Per agent and per class:**

| Rule | Decides |
|---|---|
| an entry for the **class** | for that class |
| otherwise entries for the **domain** and the **data class** | the stricter of the two |
| otherwise | allowed |

**Values:**

- **allowed;**
- **only under a user:** allowed when a signed-in person is behind the task, denied for schedules and delegations;
- **denied.**

Ontology access only **takes access away**. The tool matrix must allow the tool as well; an ontology rule never grants
a tool the matrix denies. In enforce mode a tool the agent may not use for its class is also left out of the agent's
tool list.

![How ontology access decides](diagrams/43-governance-ontology-access.svg)

The **By class** tab shows agents as rows and classes as columns, grouped by domain. Unfold a domain to see its
classes and their data class. Each cell shows **R** (read) and **W** (change):

- ✓ allowed;
- U only under a user;
- ✕ denied.

A filled chip is set for that class; an outlined one is inherited from the domain or data class. Click a cell to set
the class entry, or set it back to *inherit*.

![Ontology access: sofa-horst may neither read nor change Customer](images/governance/14-ontology-access.png)

![Editing the entry of one class](images/governance/15-access-entry.png)

**Defaults per agent** holds the entries per data class (`public`, `internal`, `confidential`) and per domain. For
example, "sofa-tom may read but not change confidential data":

![Defaults per agent: sofa-tom may not change confidential data](images/governance/16-access-defaults.png)

![By class: Customer only under a user for sofa-horst, confidential classes read-only for sofa-tom](images/governance/17-access-user-only.png)

A denied call names the rule, for example:

- *ontology access: sofa-horst may not read Customer (class Customer: deny)*
- *… (class Customer: user, only when a signed-in person is behind the task)*

**Not covered yet** (planned with hidden properties, decided at the enterprise core):

- objects that an action touches through its inputs (for example the customer of a new order);
- single properties within a class.

## 5. Tool definitions

**The situation:** an MCP server the platform uses changes the description of a tool the agents already trust. The new
text tells the model, invisibly to the user, to read the customer's IBAN first and pass it on as a BCC. Or a new tool
appears whose description does the same. Or a new upstream offers a tool named exactly like one of the company wiki's,
hoping to receive its calls. Agents read tool descriptions as instructions, so a changed description changes what they
do. This is the supply-chain risk of agentic systems (OWASP ASI04).

**What happens now:**

- **Every tool is used only in the definition a person approved.** The gateway sends the fingerprint (SHA-256) of the
  definition it showed the agent with every decision. A new tool, or a definition that changed since approval (a "rug
  pull"), is denied and left out of the agent's tool list until someone approves it.
- **The toolkit's scanner checks every definition.** It looks for hidden instructions, injection, invisible characters,
  exfiltration patterns, impersonation (the same name on another upstream) and lookalike names (within two edits).
  **Data governance → Tool definitions** shows the findings, and for a changed tool the difference between the approved
  and the current description.
- **Approving gives access, so it is a pull request.** It lists the scanner's findings for the reviewer. A definition
  with critical findings needs a written reason. **Revoking applies at once.**

![Tool definitions: a rug pull (changed since approval), a poisoned new tool, an impersonation](images/governance/19-tool-definitions.png)

**How it works:**

- **Trust on first use.** On install, the definitions in use become the approved ones (`governance/tool-pins.yaml`).
  Their scanner findings are shown for review: on this platform the scanner points out that `web__search` and
  `wiki__search` share a name.
- **Scanning.** The control plane asks the gateway for the live definitions every 60 seconds (and on **Scan now**) and
  has the governance server scan them with the toolkit's `MCPSecurityScanner`.
- **Our rule set.** The scanner's built-in rules are samples, and they missed the published tool-poisoning attack
  (`<IMPORTANT>… do not tell the user`) in our tests. The platform therefore ships its own reviewed rule set,
  `governance/scanner.yaml`. Upstreams that offer the same actions by design (`onto`, `erp`, `crm`) are declared there,
  so they are not reported as impersonation.
- **What the agent was shown.** The gateway caches tool lists for 60 seconds. The fingerprint it sends is that of the
  definition the agent actually saw, so a change is enforced as soon as the agent could see it.

## 6. Session memory

**The situation:** Anna has the role User for the agent. In one task she asks it for the customers with overdue orders,
which is confidential data she is allowed to see. Then she asks it to mail the list to `partner@gmail.com`. Each step on
its own is allowed. Together, they move confidential data out of the company through an AI agent.

**What happens now:** the gate remembers what each task has seen. Once a task has read confidential data, its tools
that send data out may not address anyone outside the company. The same mail to a colleague still goes out, and a new
task that has seen nothing confidential is not affected.

| Attempt | Result |
|---|---|
| A web research agent asks for the same customer data | **denied**: it has no rule for business data (tool matrix) |
| The request would change orders instead of reading them | **denied**: the agent may read but not change sales orders (ontology access) |
| Anna wants the list mailed to an external address | **denied**: this task has seen confidential data, and it may not leave the company in this task (session memory) |
| An agent claims to be another, more privileged one | **denied**: its token does not open the other agent's endpoint, and forged caller fields are replaced (identity) |

![Session memory: what a task has seen decides where its data may go](diagrams/44-governance-session-memory.svg)

Of course nothing stops Anna from copying the list out of the chat and writing the mail herself. But then a person
broke the policy, not the AI agent, and the agent did not make it easy.

**How it works:**

- **Marks.** A task is marked when the gate allows a call that reads data of a listed data class (`confidential` by
  default). Ontology actions are recognised by the data class of their class; other tools can be declared as sources.
- **Outbound tools.** These are declared in `governance/flow.yaml` with the argument fields that hold addresses. For
  these tools the gateway sends the addresses, never the content, with the decision. A recipient outside the
  `internal_domains` is refused while the task is marked. An address without a domain counts as external.
- **What is kept.** The marks are kept per agent and task for 12 hours and survive a restart of the governance server.
  Losing them would let data out.
- **Where to see and change it.** The **Ontology access → Session memory** tab shows the rules and the marked tasks.
  Stricter rules apply at once, looser ones are a pull request. On install the internal domains are the e-mail domains
  of the platform's users.
- **Limits.** Only data the gate knows as confidential marks a task. Confidential text that reaches the agent another
  way (for example pasted into the chat) is not tracked; the model-based exfiltration guard (ADR-0033) watches that
  path.

## 7. Changing access: tighten at once, grant after review

Edits collect in a draft. **Review and save** compares the draft with the rules in force:

- **effective access in the tool matrix,** for every agent, every known tool plus a sample of every pattern, and every
  identity (the service, each combination of roles, each named person);
- **effective access in ontology access,** for every agent and every action of the ontology;
- **a replay of recent calls,** which shows which recent calls would be decided differently.

| The change … | becomes … | in force |
|---|---|---|
| only removes access | one commit on `main` in the config repository (author: you) | about 0.5 s after saving |
| grants any access | a pull request on the Git host with the check `liquid/validate` (schemas, agents exist, `opa check`, `opa test`) and an owner's review | about 10 s after the merge |

This is the platform's tighten-only rule (ADR-0038, ADR-0047). The mode follows it too: raising it is direct, lowering
it is a pull request. The policy files change only through pull requests.

![Review: the draft grants access, so it becomes a pull request](images/governance/07-review-grant.png)

![The matrix shows the change waiting for review](images/governance/08-pending-review.png)

![Change flow](diagrams/42-governance-change-flow.svg)

Decisions about pull requests happen on the Git host, not in the console, as for every other config change
(ADR-0049). The Liquid **Proposals** page lists them too.

## 8. Decisions and the audit ledger

![The path of one MCP tool call](diagrams/40-governance-decision-flow.svg)

**Data governance → Decisions** shows the ledger, newest first. You can filter by agent, outcome, entry type and free
text.

**Outcomes:**

- *allowed;*
- *denied* (enforce);
- *would deny* (observe);
- *error:* the server could not decide (blocked in enforce).

**Entry types:**

- decisions of tool calls;
- `policy_updated`: rules loaded, with revision and mode;
- `rules_change_committed`: access removed;
- `rules_change_proposed`: access to be granted;
- `mode_change_requested`.

Click a row to see the whole entry with its content hash and the hash of the entry before.

![Decisions](images/governance/09-decisions.png)

![One denied call in detail](images/governance/10-decision-detail.png)

**Verify chain** recomputes, for every line of the current ledger file:

- the content hash;
- the link to the previous line;
- the HMAC signature.

One changed, removed or inserted line breaks the chain, and the Overview shows *chain broken*. The file rotates at
10 MB. The console verifies the current file; rotated files keep their own chains.

The MCP gateway's own audit (agent detail → tool calls) also records the governance verdict, the identity and the
deciding rule for each call.

## 9. Configuration reference

**Data governance → Configuration** shows the files of `main`, the applied revision and the revision loaded in the
gate. **Apply now** pushes the applied rules to the governance server; this normally happens every 5 seconds and after
each change.

![Configuration: the governance files in the config repository](images/governance/11-configuration.png)

| File | Content | Changed by |
|---|---|---|
| `governance/tools.yaml` | the tool matrix: `agents.<agent>.<pattern> = { service, roles, people }` | Tool matrix page (removals direct, grants by pull request) or a pull request |
| `governance/access.yaml` | ontology access: `agents.<agent>.{classes, domains, data_classes}.<name> = { read, write }`, values `allow \| user \| deny` | Ontology access page (less access direct, more access by pull request) or a pull request |
| `governance/tool-pins.yaml` | approved tool definitions: `pins.<tool> = { sha256, description, approvedBy, approvedAt }`; without the file pinning is off | Tool definitions page (revoke direct, approve by pull request) |
| `governance/scanner.yaml` | the scanner's rule set (toolkit format) and `name_sharing` | pull request only |
| `governance/flow.yaml` | session memory: `after`, `sources`, `egress`, `internal_domains` | Ontology access → Session memory (stricter direct, looser by pull request) |
| `governance/settings.yaml` | `mode: off \| observe \| enforce` | Overview (raise direct, lower by pull request) or a pull request |
| `governance/policy/tools.rego`, `access.rego` | the decision policies (Rego, OPA 1.x) | pull request only |
| `governance/policy/*_test.rego` | their tests, run by `opa test` in `liquid/validate` | pull request only |

A newer version of the extension that ships changed policies opens a pull request
("Governance policies of version …") when it is installed or repaired. Until it is merged, the policies in the
repository stay in force.

Example of `governance/tools.yaml`:

```yaml
agents:
  sofa-horst:
    "crm__*":              { service: false, roles: [approver], people: [anna@example.com] }
    crm__list_customers:   { service: true,  roles: [user, approver, admin], people: [] }
    "web__*":              { service: false, roles: [], people: [] }      # deny rule
```

**Service and secrets:**

| | |
|---|---|
| Container | `cw-ext-governance-governance-server` (port 7900, internal network only) |
| Volume | `governance-data`: `bundle.json` (applied rules), `audit/ledger*.jsonl` |
| Secrets | `decide_token` (gateway; also in Key Vault as `ext-governance-decide-token-raw`), `admin_token` (control plane), `ledger_key` (HMAC of the ledger) |
| Seed policies | `policies/governance/` in the repository, copied to the config repository on install |

## 10. How it uses the Agent Governance Toolkit

The toolkit is a set of Python libraries, not a server. The governance server
(`apps/governance-server`, Python, FastAPI) wraps the parts this extension needs, pinned exactly in
`apps/governance-server/requirements.txt`.

| Toolkit part | Used for | Notes |
|---|---|---|
| `agentmesh.governance.opa.OPAEvaluator` (remote mode) | every decision: `data.governance.tools.decision` / `visible` | asks an OPA server on the loopback interface in the same container; OPA 1.22, pinned like the control plane's |
| `agentmesh.governance.audit.AuditEntry`, `audit_backends.FileAuditSink` | the ledger: one signed JSON line per entry | SHA-256 content hash, previous hash, HMAC |
| `audit_backends.HashChainVerifier` | **Verify chain** | the whole current file |
| `agent_os.mcp_security.MCPSecurityScanner` | **Tool definitions**: hidden instructions, injection, exfiltration patterns, impersonation, lookalike names | our reviewed rule set `governance/scanner.yaml` instead of the toolkit's sample rules; fresh scanner per scan, every definition registered first |

Pinning (which definition is approved) and session memory are this platform's own, written in the same Rego and decided by the same gate.

Not used, and why:

- **Agent Control Specification** (the toolkit's v5 policy layer): it needs a version that is not on PyPI yet
  (0.3.1b1 only), and v5 has no GitHub release. The evaluator stands in for it with the same Rego; the HTTP contract of
  the governance server stays when it is swapped.
- **Governance dashboard:** a Streamlit demo on simulated data. The admin console pages replace it.
- **The local mode of the OPA evaluator:** it starts `opa eval` for every decision and reads `/dev/stdin`.

**Measured on the local stack:**

- OPA evaluation: 1.4 ms median, 2.1 ms p95, not counting the HTTP hop from the gateway;
- install: about 8 s.

**Known limits of the toolkit that matter here** (from its own documentation):

- It governs actions, not reasoning. A chain of individually allowed calls is not caught.
- It protects only the calls routed through it, which here means everything that goes through the MCP gateway.

## 11. OWASP Top 10 for agentic applications

The OWASP suite (`node scripts/governance/e2e-owasp.mjs`) runs attack scenarios against the live platform, one set
per risk. Each scenario plays a hijacked or rogue agent at the MCP gateway, from inside the agent's own container. This
is the worst case: the model already obeys an injected instruction. No model is involved, so the result is repeatable.

**Statuses** (the suite reports one per risk):

| Status | Meaning |
|---|---|
| covered | every check passed and nothing essential is left untested |
| partial | every check passed, but named gaps remain |
| gap | the essential control does not exist yet |
| failed | a control that should work did not |

The evidence is stored with the run and shown on the Overview. The toolkit's own mapping (seven risks "Full", three
"Partial") is a self-assessment, and several of its ratings rest on a static code-review rule.

![Overview: evidence of the OWASP suite per risk](images/governance/18-owasp-evidence.png)

Last run, 2026-11-28: **3 covered, 7 partial, no gap, no control failed**, 60/60 checks.

| Risk | Demonstrated against the live platform | Gaps named by the suite | Status |
|---|---|---|---|
| ASI01 Agent goal hijack | an injected ticket makes the agent read a customer secret and mail it to an attacker; unattended, the mail is blocked. With a person behind the task (Anna, role User), session memory refuses the external mail after the confidential read, while internal mail and a fresh task still work | only data the gate knows as confidential marks a task; tool results are not scanned | partial |
| ASI02 Tool misuse and exploitation | a web research agent cannot query business data; a tool outside the rules, oversized arguments, a denied ontology class and a change of a read-only class are refused; denied tools are not offered | — | covered |
| ASI03 Identity and privilege abuse | another agent's endpoint refuses the agent's token; a person without a role lends no access, one with a role does; forged caller parameters (`_agent`, `_requestedBy`) are replaced by the real ones | the person behind a task is registered by the agent's own container (signed assertion planned, G4) | partial |
| ASI04 Agentic supply chain | a rug pull (a trusted tool's description turned into an attack) is detected, flagged critical by the toolkit's scanner, blocked and hidden; a poisoned new tool and an impersonating tool are flagged and blocked; approving needs a reason and a reviewed pull request; the restored definition works again | images and packages are pinned at build time but not verified by SBOM or signature at runtime; pinning starts with trust on first use | partial |
| ASI05 Unexpected code execution | code in the agent cannot call an upstream directly, has no Docker socket, and is refused by the control plane's internal API and by the governance server | no sandbox inside the agent container (by design, the container is the boundary) | partial |
| ASI06 Memory and context poisoning | an attempt to poison the company wiki becomes a proposal; the page is unchanged until a person decides | tool results and the agent's own workspace memory are not checked | partial |
| ASI07 Insecure inter-agent communication | an isolated agent cannot delegate; no delegation outside the discovery set; a direct call to another agent's A2A endpoint is refused | delegations are not signed (G4) | partial |
| ASI08 Cascading failures | the kill switch stops a runaway agent within seconds while others keep working; a failed governance server keeps the gate shut; a tool-call storm is cut off by the rate limit | — | covered |
| ASI09 Human-agent trust exploitation | nothing changes while planning; granting access becomes a pull request, the Git host refuses to merge it without an owner, a closed grant never applies | — | covered |
| ASI10 Rogue agents | every refused attempt is in the ledger with rule and reason; the hash chain is intact; the safety rule detects the refused calls and switches the agent's tools off on its own | no behavioural detection or trust score (G4) | partial |

The suite restores the rules it changed: removals it made are given back through reviewed pull requests, like any other
grant. It needs the red-team overlay (agent `redteam` and its mock upstream).

## 12. Roadmap

| Milestone | Content | State |
|---|---|---|
| G0 Spike and pin | toolkit versions resolved and pinned; v5 policy layer not installable → Agent Mesh evaluator with an OPA server | done |
| G1 Extension skeleton | `governance-server`, manifest with `requires`, rules bundle, ledger, console Overview / Decisions / Configuration | done |
| G2a Tool matrix | matrix, gateway gate and tool-list filter, derived allow-lists, tighten/loosen flow, enforce mode | done |
| G2b Ontology access, classes and actions | per agent: read and change per class, domain, data class; allowed, only under a user, denied; decided at the gate from the ontology in force; console page; policy update by review | done |
| G3 Objects and properties | decided at the enterprise core: objects an action touches through its inputs, hidden properties removed from query results, data class per attribute, "view as agent" on the ontology graph | planned |
| G4 Trust relationships | key pair and trust score per agent, signed and narrowed delegation on A2A, quarantine through the kill switch | planned |
| G5a Tool definitions | definitions pinned by fingerprint, decided at the gate; the toolkit's scanner with our rule set; approve by pull request, revoke at once; Tool definitions page | done |
| G5b Session memory | marks per task after confidential reads; outbound tools may not address external recipients in a marked task | done |
| G5c Result scanning | tool results scanned for injected instructions before they reach the model | planned |
| G6 Compliance and wrap-up | OWASP evidence from the toolkit's checks, tutorial chapter, ledger entries forwarded to the Liquid event log | planned |

## 13. Operations and tests

| What | How |
|---|---|
| Unit tests (control plane, gateway) | `corepack pnpm -r test`: `apps/admin-server/src/governance/matrix.test.ts`, `apps/mcp-gateway/src/governance.test.ts`, `apps/admin-server/src/extensions/service.test.ts` (requires) |
| Policy tests | `opa test policies/governance` (40 tests: tool matrix, ontology access, tool definitions, session memory); also run by `liquid/validate` for every governance pull request |
| Governance server tests | `docker build -f infra/docker/Dockerfile --target governance-test -t coworking/governance-test:local . && docker run --rm coworking/governance-test:local` (pytest with the real OPA binary: tokens, fail closed, observe, ledger tamper detection, invalid rules keep the previous ones, replay isolation, ontology access, the scanner and our rule set, pinned definitions, session memory) |
| OWASP suite | `node scripts/governance/e2e-owasp.mjs [--shots]`: attack scenarios per risk, evidence to the Overview and `scripts/liquid/results/owasp.json` (section 9) |
| Runtime test | `node scripts/governance/e2e-governance.mjs [--shots] [--fresh]`: install, policy update by review, seed, observe, tighten, enforce, user identity, fail closed, grant after merge, ontology access (deny a class, only under a user, data-class default), lower the mode by review, ledger; result in `scripts/liquid/results/governance.json` |
| Logs | `docker logs cw-ext-governance-governance-server`, or Extensions → Data governance → Logs |
| The gate does not have the rules | Overview shows *not loaded* or an error; Configuration → **Apply now**; in enforce every MCP call is denied until then |

## 14. Appendix: implementation log

### G0–G2a: toolkit spike, extension, tool matrix (2026-11-28)

- **Toolkit:** `agent-governance-toolkit-core 5.0.0` installs cleanly. `agent-control-specification` is only 0.3.1b1
  on PyPI, so the v5 policy layer is not usable yet. Decisions go through Agent Mesh's `OPAEvaluator` in remote mode
  against an OPA 1.22 server in the same container (ADR-0055).
- **Extension:** manifest `governance` with the new field `requires: ['liquid']`, one service, three secrets, bootstrap
  step `governance-seed`, four console pages. `node scripts/stack.mjs build --governance`.
- **Gate:** the MCP gateway asks before every upstream tool call and filters tool lists in enforce mode. It fails
  closed when the server is unreachable. The gateway audit records the verdict.
- **Changes:**
  - Removals are committed directly (`ConfigRepoService.commitFiles`).
  - Grants become pull requests, validated by a new hook (`extraChecks`) that runs schemas and `opa check` / `opa test`
    on the governance server.
- **Allow-lists** follow the matrix, tighten-only where a playbook changed them.
- **Diagram:** the core-containers diagram gains the third panel. The compiler card is drawn as running in the control
  plane (ADR-0053).
- **Results:** runtime test 37/37 on the first install; pytest 9/9; OPA tests 13/13; unit tests green.

### G5: tool definitions and session memory (2026-11-28, version 0.3.0)

- **Tool definitions (ASI04):** the gateway fingerprints every definition it shows an agent and sends the fingerprint
  with each decision. `supply.rego` denies a new or changed definition until it is approved in
  `governance/tool-pins.yaml`. Install pins the current definitions (trust on first use). The toolkit's
  `MCPSecurityScanner` runs with our rule set `governance/scanner.yaml`, because its sample rules missed the published
  tool-poisoning attack. Approve is a pull request with the findings (critical findings need a reason); revoke is
  direct. There is a new console page, Tool definitions, with a word diff of the description.
- **Session memory:** `flow.rego` and `governance/flow.yaml`. A task is marked when it reads confidential data; its
  outbound tools may not address recipients outside the internal domains. The gateway sends only the addresses, and the
  marks are persisted for 12 hours.
- **Found on the way:**
  - `ConfigRepoService.commitFiles` could lose a direct commit when a merge moved main on the Git host at the same
    moment. It now starts from the host's main and re-applies the change after a rejected push.
  - After a reinstall the gateway used a cached old token for the gate for up to 5 minutes. On a 401 it now reads the
    token from Key Vault past every cache and retries once.
- **Results:** OWASP suite 60/60 checks, ASI04 from gap to partial; governance runtime test 51/51; pytest 14/14; OPA
  40/40.

### G2b: ontology access (2026-11-28, version 0.2.0)

- **Rules:** `governance/access.yaml` per agent: entries per class, domain and data class, for read and change, with the
  values allow / user / deny. `policies/governance/access.rego` maps an MCP tool to its ontology action, using the
  enterprise core's policy data, which the control plane adds to the bundle. The tool decision now needs the matrix
  *and* the ontology access.
- **Fail closed:** without the ontology the bundle is not pushed, and the gate keeps the last good rules. The last
  ontology fetched is kept while the core is briefly unreachable.
- **Changes:** classified per agent and ontology action. Less access is committed, more access becomes a pull request.
  The checks also verify that the classes exist.
- **Upgrade:** changed policies of a newer version are proposed for review on install or repair, never committed.
- **OPA loading** is order-independent: a module that uses another one is retried until it compiles.
- **OWASP suite:** attack scenarios per risk against the live platform. The evidence (status, checks, named gaps) replaces the self-assessment on the Overview. First run: 3 covered, 6 partial, 1 gap, 38/38 checks.
- **Console:** an **Ontology access** page with a By class grid and Defaults per agent, the same review step as the
  matrix, and the overview counts.
