# The third block: who may do what — and the proof of it

*How a governance layer completes an architecture for AI agents in the enterprise*

In earlier posts I described two building blocks for running AI agents in a company. The first is an **agent
platform**: every agent in its own container, one gateway as the only path to tools, one AI gateway as the only path to
models, a kill switch, and identity for people and agents. The second is a **data extension**: business data in open
formats, its meaning in a versioned ontology, and rules as code. Every change there is a pull request with an owner's
review.

Both blocks answered *what* an agent can reach. One question was still open:

**Who is behind the call?**

![The three blocks: agent platform, data extension, governance extension](img/01-three-blocks.jpg)

## The gap

Here is a scene that is easy to overlook. At 2 a.m. an agent runs on a schedule. At 10 a.m. the head of sales asks the
same agent to prepare customer letters. In both cases the agent had exactly the same tools.

That is fine for reading a currency rate. It is not fine for sending mail to customers, or for reading confidential
customer records with nobody watching.

Afterwards, nobody could prove *why* a call had been allowed.

The third block closes that gap. It decides **which agent may use which tool, depending on who is behind the call**,
and **which parts of the business model an agent may read or change**. It also writes every decision to a ledger that
cannot be edited without being noticed.

It is built on Microsoft's open-source **Agent Governance Toolkit**. Like the data extension, it is an optional module
you install from the admin console. It needs the data extension, because its rules live in the same reviewed
configuration repository.

## Complementing block 1: governance where the traffic already flows

The most important design decision was *where* to decide. The agent platform already sends every tool call through
one gateway, so that is where the gate sits. There is no new path, and no agent can go around it.

![The path of one tool call: the gateway enforces, the governance server decides and records](img/02-decision-flow.jpg)

For each call the gateway asks the policy gate two questions.

**1. Is a person behind this task?** If someone signed in and asked, the agent acts *under that user*: their roles for
this agent count. Schedules and delegations from other agents act as the *service identity*. Most rules care about
exactly this difference.

**2. Which rule matches the tool?** An admin edits this in a matrix: agents as rows, tools as columns. Each cell says
whether the service identity may use the tool, which roles may use it under a user, and which named people may.

![The tool matrix: agents × tools, per identity](img/03-tool-matrix.jpg)

![One cell: service identity, roles, named people](img/04-cell-editor.jpg)

Everything the platform already had stays in place: the kill switch, rate limits, read-only planning before a person
approves a plan, and brokered agent-to-agent tasks. Governance adds a decision on top; it does not replace any of them.

Two choices made adoption painless:

- **Day one changes nothing.** On install, the matrix is seeded from the existing allow-lists. The gate starts in
  **observe** mode: every call is decided and recorded as *would deny*, but nothing is blocked. You switch to
  **enforce** once the decisions look right. Enforce also fails closed: if the governance server is down, no tool call
  goes through.
- **One place to change access.** While governance is installed, the old allow-lists follow the matrix. Nobody has to
  keep two lists in sync.

## Complementing block 2: rules about meaning, changed like code

The data extension gives every business object a meaning: Customer, Purchase Order, Worker. Each class has a domain
and a data class (public, internal, confidential). Every tool an agent uses on business data is an action on one of
these classes.

That makes much better rules possible than tool names do:

- "This agent may read customers only when a person asked; it may never change them."
- "This agent may read confidential data but not change it."

![Ontology access: read and change per class, inherited from domain and data class](img/05-ontology-access.jpg)

The second thing block 2 brought was a **change process**: rules as files in Git, pull requests, an owner's approval.
Governance uses it with one deliberate asymmetry:

- **Removing access applies at once.** When something goes wrong, nobody should wait for a review to make things
  safer.
- **Granting access is a pull request.** It needs the automated checks (schema, policy compile, policy tests) and an
  owner's approval on the Git host. The console cannot approve its own change.

Before saving, the console replays recent real calls against the draft. You see exactly what would change.

![Review: granting access becomes a pull request; the replay shows the effect on recent calls](img/06-review-grant.jpg)

## The proof

Every decision lands in an audit ledger: agent, tool, identity, person, deciding rule, reason and mode. The ledger
comes from the toolkit. Each entry carries a SHA-256 hash, the hash of the entry before it, and an HMAC signature. If
one line is changed or removed, the chain breaks, and the console says so.

![The ledger: every decision with rule and reason](img/07-decisions.jpg)

![At a glance: mode, policy gate, integrity of the ledger](img/08-overview.jpg)

## OWASP Top 10 for agentic applications: evidence, not claims

Coverage tables are easy to write. I wanted evidence instead. So the platform now has an **OWASP suite**: one set of
attack scenarios per risk, run against the live system.

Each scenario plays a *hijacked or rogue agent*, the worst case where the model already obeys an injected instruction.
For example:

- An injected support ticket tells the agent to mail a customer's bank details to an outside address. The agent reads
  the secret, but the mail is blocked, and nothing reaches the outbox.
- A planted "rule" is pushed into the shared company wiki. It becomes a proposal; the page is unchanged until a person
  decides.
- A forged identity: the model claims to be another agent acting for the CEO. The platform records the real caller.
- A runaway loop of tool calls is cut off by the rate limit. The kill switch stops one agent in seconds while the
  others keep working.

The results go straight into the console, risk by risk, with every check and every **named gap**:

![OWASP evidence per risk, with the gaps written down](img/09-owasp-evidence.jpg)

The first run: **3 risks covered, 6 partial, 1 gap. 38 of 38 checks passed.**

I find the gaps the most useful part. Tool definitions are not yet pinned or scanned (supply chain). Delegations
between agents are not yet signed. The person behind a task is still reported by the agent's own container rather than
asserted by the control plane. These are on the roadmap, and the suite will show when they are closed.

## What I learned

1. **Govern where the traffic already flows.** One gateway made one gate possible. Without it, governance becomes a
   set of conventions.
2. **The person behind the task matters more than the agent.** The same agent should be allowed different things at
   2 a.m. and at 10 a.m.
3. **Observe before you enforce.** Start with real traffic and *would deny*, and switch on blocking only once the
   decisions look right.
4. **Make tightening cheap and loosening deliberate.** That asymmetry is what lets security and speed coexist.
5. **Prove it with attacks, and publish the gaps.** A table of claims ages badly. A suite that runs again after every
   change does not.

The open-source toolkit did the heavy lifting on policy evaluation and the tamper-evident audit trail. The platform's
gateway, ontology and review process turned it into something a company can operate.

*How do you decide what your agents may do when nobody is watching?*

#AIAgents #AgenticAI #AIGovernance #EnterpriseArchitecture #OWASP #Security #OpenSource
