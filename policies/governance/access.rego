package governance.access

import rego.v1

# Ontology access (docs/governance.md, ADR-0055): which parts of the ontology an agent may read or change.
#
# data.bundle.access.agents[<agent>] = {
#   "classes":      {<Class>:      {"read": v, "write": v}},   # decides for that class
#   "domains":      {<mcp_group>:  {"read": v, "write": v}},   # e.g. erp, crm
#   "data_classes": {<data_class>: {"read": v, "write": v}},   # public, internal, confidential
# }
# v = "allow" | "user" (only when a signed-in person is behind the task) | "deny"
# Resolution: a class entry decides; otherwise the stricter of the domain and the data-class entry; otherwise allow.
# A missing entry never adds access the tool matrix did not grant: this policy only takes access away.
#
# data.bundle.ontology = {"classes": {...}, "actions": {<name>: {target, read_only, mcp_group, data_class, ...}},
#                         "upstreams": [<upstream serving every action, e.g. "onto">]}
# A tool is an ontology action when it is <upstream>__<action> and the upstream serves every action ("onto") or is the
# action's domain ("erp", "crm": the parity upstreams expose the same actions by domain).

ontology := object.get(data.bundle, "ontology", {"classes": {}, "actions": {}, "upstreams": []})

rules := object.get(object.get(object.get(data.bundle, "access", {}), "agents", {}), input.agent, {})

is_user if input.identity.type == "user"

split_tool(tool) := [substring(tool, 0, i), substring(tool, i + 2, -1)] if {
	i := indexof(tool, "__")
	i > 0
}

action(tool) := a if {
	[upstream, name] := split_tool(tool)
	a := ontology.actions[name]
	served_by(a, upstream)
}

served_by(_, upstream) if upstream in ontology.upstreams

served_by(a, upstream) if a.mcp_group == upstream

kind(a) := "read" if a.read_only == true

else := "write"

class_value(a, k) := v if {
	a.target != null
	v := rules.classes[a.target][k]
}

broad(a, k) := {v | v := rules.domains[a.mcp_group][k]} | {v | v := rules.data_classes[class_data_class(a)][k]}

class_data_class(a) := ontology.classes[a.target].data_class if a.target != null

else := object.get(a, "data_class", "internal")

strictest(vs) := "deny" if "deny" in vs

else := "user" if "user" in vs

else := "allow"

value(a, k) := v if {
	v := class_value(a, k)
} else := v if {
	bs := broad(a, k)
	count(bs) > 0
	v := strictest(bs)
} else := "allow"

source(a, k) := sprintf("class %s", [a.target]) if {
	class_value(a, k)
} else := "domain or data class" if {
	count(broad(a, k)) > 0
} else := "default"

granted("allow")

granted("user") if is_user

# The tool touches the ontology and the agent may not do this there.
denied(tool) if {
	a := action(tool)
	not granted(value(a, kind(a)))
}

target_name(a) := a.target if a.target != null

else := "company data"

reason(tool) := sprintf("ontology access: %s may not %s %s (%s: %s%s)", [input.agent, kind(a), target_name(a), source(a, kind(a)), value(a, kind(a)), user_hint(value(a, kind(a)))]) if {
	a := action(tool)
}

user_hint("user") := ", only when a signed-in person is behind the task"

user_hint(v) := "" if v != "user"

rule(tool) := sprintf("access:%s.%s", [target_name(a), kind(a)]) if a := action(tool)
