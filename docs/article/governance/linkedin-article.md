# What an AI agent may do for whom — and what may happen with the data afterwards

*The third block of an architecture for AI agents in the enterprise: data governance and trust*

## One situation, four attempts

Anna works in sales. She asks her AI agent for the customers with overdue orders. She is allowed to see them, so she
gets the list.

Then she asks the agent to mail that list to `partner@gmail.com`.

Each step on its own is allowed. Together, they move confidential customer data out of the company through an AI
agent. This is what our platform does in the same situation, on the live system:

| Attempt | Result |
|---|---|
| A web research agent asks for the same customer data | **Denied:** it is not allowed to touch business data |
| The request would change orders instead of reading them | **Denied:** this agent may read sales orders but not change them |
| Anna wants the list mailed to an external address | **Denied:** whoever has seen confidential data in this task may not send it outside the company in this task |
| An agent pretends to be another, more privileged one | **Denied:** its credentials do not open the other agent's door |

The same mail to a colleague still goes out. A new task in which Anna has seen nothing confidential is not affected.
The rule is about where data flows, not a blanket ban on e-mail.

**In short:** the identity provider decides who may sign in and which systems are reachable in principle. Our rules
add the business layer: which agent may do what for whom, and what may happen with the data afterwards. The rules live
in one place and apply to every single call.

The key piece is the **session memory**. The platform remembers what each task has already seen:

![Session memory: what a task has seen decides where its data may go](img/00-session-memory.jpg)

Session memory combined with role-based access (who holds which role for which agent) is genuinely hard to build. The
decision depends on what the agent has just done, not only on who is asking.

Of course nothing stops Anna from copying the list out of the chat and writing the mail in Outlook herself. But then a
person broke the policy, not the AI agent, and the agent did not make it easy.

## More situations it solves

### The agent that runs at 2 a.m.

At 2 a.m. an agent runs on a schedule. At 10 a.m. the head of sales asks the same agent to prepare customer letters.
Until now, both runs had exactly the same tools. Sending mail to customers at night with nobody watching is a
different thing from doing it when a person asked for it.

**Now** an admin decides in a matrix, per agent and per tool: allowed when nobody is behind the task, and allowed under
which users (by their role for the agent, or by name).

![The tool matrix: agents × tools, per identity](img/03-tool-matrix.jpg)

![One cell: service identity, roles, named people](img/04-cell-editor.jpg)

### The agent that sees more than it needs

A sales agent should read customers, but not change them. A production agent has no business with customer records at
all.

**Now** access is set per part of the business model: per class (Customer, Sales Order), per domain (sales,
production) and per data class (public, internal, confidential). Each is set separately for reading and for changing.
"Only when a person asked" is an option too.

![Ontology access: read and change per class, inherited from domain and data class](img/05-ontology-access.jpg)

### The tool that changed overnight

A tool the agents trust quietly changes its description. The new text tells the model to read the customer's bank
details first and send them along as a hidden copy, without telling the user. Agents read tool descriptions as
instructions, so the agent would comply.

**Now** every tool is used only in the definition a person approved. A changed or new definition is blocked and hidden
from the agents until someone approves it. A scanner flags the hidden instructions and shows exactly what changed.

![A "rug pull": the approved description against the poisoned one, flagged and blocked](img/10-tool-definitions.jpg)

### The urgent request for more access

Someone needs access *now*. Granting it should still be a decision, not a click.

**Now** there is a deliberate asymmetry:

- **Taking access away applies at once.** When something goes wrong, nobody waits for a review to make things safer.
- **Granting access is a pull request** with automated checks and an owner's approval.

Before saving, the console replays recent real calls against the change, so you see what would be decided differently.

![Review: granting access becomes a pull request; the replay shows the effect on recent calls](img/06-review-grant.jpg)

### "Prove it"

An auditor asks why a certain call was allowed three weeks ago.

**Now** every decision is in a ledger, with the agent, tool, person, deciding rule and reason. The entries are chained
by hash and signed, so a changed or deleted line shows.

![The ledger: every decision with rule and reason](img/07-decisions.jpg)

![Session memory in the console: the rules and the tasks that have seen confidential data](img/11-session-memory.jpg)

## How it works

In earlier posts I described two building blocks:

- an **agent platform**: every agent in its own container, one gateway as the only path to tools, one AI gateway as
  the only path to models, a kill switch, and identity for people and agents;
- a **data extension**: business data in open formats, its meaning in a versioned ontology, and rules as code reviewed
  through pull requests.

The third block, **data governance**, sits on both. It is an optional module installed from the admin console.

![The three blocks: agent platform, data extension, governance extension](img/01-three-blocks.jpg)

**From block 1 it uses the single gateway.** Every tool call already passes through it, so that is where the gate
sits. No agent can go around it.

- The gateway tells the gate who is behind the task: a signed-in person, or the agent on its own.
- For outbound tools it passes only the recipients, never the content.
- For every tool it passes the fingerprint of the definition the agent was shown.

New rules start in an *observe* mode: every call is decided and recorded, nothing is blocked. Enforcement is switched
on once the decisions look right. When enforcing, it fails closed: if the governance server is down, nothing goes
through.

![The path of one tool call: the gateway enforces, the governance server decides and records](img/02-decision-flow.jpg)

**From block 2 it uses meaning and review.**

- Rules about customers and orders are possible because the ontology knows what a customer is and how confidential it
  is.
- The rules are files in the same Git repository and change through the same pull requests.

**Under the hood: Microsoft's open-source Agent Governance Toolkit.**

- Its OPA-based policy evaluation decides every call.
- Its tamper-evident audit trail keeps the ledger.
- Its MCP security scanner checks every tool definition.

Three honest notes:

- The toolkit's newest policy layer is not installable yet, so we use its stable building blocks.
- The scanner's built-in rules are samples. In our tests they missed the best-known tool-poisoning attack, so we ship
  our own reviewed rule set.
- The session memory and the pinning of tool definitions are our own, written in the same policy language and decided
  by the same gate.

## Evidence instead of claims: OWASP Top 10 for agentic applications

Coverage tables are easy to write, so we run attacks instead. For each of the ten risks, a suite plays a hijacked or
rogue agent against the live system: injected tickets, poisoned tools, forged identities, runaway loops, and Anna's
mail.

![OWASP evidence per risk, with every check and every gap](img/09-owasp-evidence.jpg)

**Latest run: 60 of 60 checks passed. 3 risks covered, 7 partial, 0 open gaps.**

The partial ones list what is still missing, for example:

- Confidential text that reaches an agent outside the data model (pasted into the chat) is not tracked by the session
  memory.
- Delegations between agents are not yet signed.
- Container images are pinned, but not verified by signature at runtime.

The suite shows when each of these is closed.

## What I learned

1. **Describe the situation, then the mechanism.** "Anna may not mail confidential data outside" is a rule anyone in
   the company understands. "OPA with session state" is how it is done.
2. **What an agent has just seen matters as much as who asks.** Role-based access alone cannot stop Anna's mail. Session
   memory can.
3. **Govern where the traffic already flows.** One gateway made one gate possible.
4. **Make tightening cheap and loosening deliberate.** That asymmetry is what lets security and speed coexist.
5. **Prove it with attacks, and publish the gaps.** A suite that runs again after every change ages better than a
   table of claims.

*How do you decide what your agents may do — and what happens with the data they have seen?*

#AIAgents #AgenticAI #AIGovernance #EnterpriseArchitecture #OWASP #Security #OpenSource
