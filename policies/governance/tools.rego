package governance.tools

import rego.v1

import data.governance.access
import data.governance.supply
import data.governance.flow

# A call needs all of: the tool matrix allows the tool for the identity, the ontology access (access.rego) does not take
# it away when the tool is an ontology action, the tool's definition is the approved one (supply.rego), and the session
# memory does not forbid it (flow.rego: no confidential data sent outside after it was seen in this task).
#
# Tool matrix (docs/governance.md, ADR-0055): which agent may call which MCP tool
#   - as the service identity: no signed-in person is behind the task (schedules, delegations from other agents)
#   - under a user: a person requested the task; allowed when the person holds one of the cell's roles for this agent
#     or is named in the cell.
#
# data.bundle.tools.agents[<agent>][<pattern>] = {"service": bool, "roles": ["user"|"approver"|"admin"], "people": [e-mail]}
# data.bundle.people[<e-mail>] = {"upn": e-mail, "oid": id, "roles": {<agent>: [role]}}   (prepared by the control plane)
#
# Patterns are `<upstream>__<tool>` with `*` as wildcard. The most specific matching pattern decides (most characters
# other than `*`); patterns that are equally specific must all allow. No matching pattern: denied.
#
# input = {"agent": id, "tool": name, "identity": {"type": "service"} | {"type": "user", "upn": e-mail, "oid": id}}
# input for visible = the same plus "tools": [name]

cells := object.get(data.bundle.tools.agents, input.agent, {})

matching(tool) := {p | some p, _ in cells; glob.match(p, [], tool)}

specificity(p) := count(replace(p, "*", ""))

top(tool) := {p |
	some p in matching(tool)
	specificity(p) == max({specificity(q) | some q in matching(tool)})
}

is_user if input.identity.type == "user"

upn := lower(object.get(input.identity, "upn", ""))

person := p if {
	is_user
	p := data.bundle.people[upn]
} else := p if {
	is_user
	some p in data.bundle.people
	p.oid == object.get(input.identity, "oid", "")
} else := {"upn": upn, "oid": object.get(input.identity, "oid", ""), "roles": {}}

person_roles := {r | some r in object.get(person.roles, input.agent, [])}

cell_allows(c) if {
	not is_user
	c.service == true
}

cell_allows(c) if {
	is_user
	some r in c.roles
	r in person_roles
}

cell_allows(c) if {
	is_user
	lower(person.upn) in {lower(x) | some x in c.people}
}

matrix_allowed(tool) if {
	t := top(tool)
	count(t) > 0
	every p in t {
		cell_allows(cells[p])
	}
}

allowed(tool) if {
	matrix_allowed(tool)
	not access.denied(tool)
	not supply.denied(tool)
	not flow.denied(tool)
}

rule(tool) := supply.rule(tool) if {
	matrix_allowed(tool)
	supply.denied(tool)
} else := flow.rule(tool) if {
	matrix_allowed(tool)
	flow.denied(tool)
} else := access.rule(tool) if {
	matrix_allowed(tool)
	access.denied(tool)
} else := concat(", ", sort([p | some p in top(tool)]))

who := sprintf("as %s", [person.upn]) if is_user

else := "as the service identity (no signed-in person behind the task)"

reason := sprintf("allowed by rule %s %s", [rule(input.tool), who]) if {
	allowed(input.tool)
} else := supply.reason(input.tool) if {
	matrix_allowed(input.tool)
	supply.denied(input.tool)
} else := flow.reason(input.tool) if {
	matrix_allowed(input.tool)
	not access.denied(input.tool)
	flow.denied(input.tool)
} else := access.reason(input.tool) if {
	matrix_allowed(input.tool)
} else := sprintf("%s is not in the tool matrix of agent %s", [input.tool, input.agent]) if {
	count(top(input.tool)) == 0
} else := sprintf("rule %s does not allow %s without a signed-in person (service identity)", [rule(input.tool), input.tool]) if {
	not is_user
} else := sprintf("rule %s does not allow %s for %s (roles for %s: %s)", [rule(input.tool), input.tool, person.upn, input.agent, concat(", ", sort([r | some r in person_roles]))])

decision := {
	"allow": allowed(input.tool),
	"reason": reason,
	"rule": rule(input.tool),
	"identity": object.get(input.identity, "type", "service"),
	"roles": sort([r | some r in person_roles]),
	"marks": flow.marks(input.tool),
} if {
	allowed(input.tool)
} else := {
	"allow": false,
	"reason": reason,
	"rule": rule(input.tool),
	"identity": object.get(input.identity, "type", "service"),
	"roles": sort([r | some r in person_roles]),
}

visible := [t | some t in input.tools; allowed(t)]
