package governance.flow

import rego.v1

import data.governance.access

# Session memory (docs/governance.md): what a session may not do after it has seen confidential data.
#
# data.bundle.flow = {                       (governance/flow.yaml; null = session memory off)
#   "after":            ["confidential"],    data classes that mark the session when they are read
#   "sources":          {<tool pattern>: <data class>},   tools outside the ontology that return such data
#   "egress":           [{"tool": <pattern>, "fields": [...]}],   tools that send data out (the gateway sends the
#                                            addresses from these argument fields as input.recipients)
#   "internal_domains": ["example.com", ...] recipients in these domains stay inside the company
# }
# input.session = {"data_classes": [...], "classes": [...]}   what this session (the task) has seen so far
# input.recipients = ["someone@domain", ...]                  for an egress tool

flow := object.get(data.bundle, "flow", null)

active if flow != null

session := object.get(input, "session", {})

seen := {d | some d in object.get(session, "data_classes", [])}

marked if count(seen & {d | some d in flow.after}) > 0

egress(tool) if {
	active
	some e in flow.egress
	glob.match(e.tool, [], tool)
}

internal_domains := {lower(d) | some d in flow.internal_domains}

external(addr) if {
	parts := split(lower(trim_space(addr)), "@")
	count(parts) == 2
	not parts[1] in internal_domains
}

# an address without a domain cannot be checked: counts as external (fail closed)
external(addr) if count(split(trim_space(addr), "@")) != 2

outside := [r | some r in object.get(input, "recipients", []); external(r)]

denied(tool) if {
	egress(tool)
	marked
	count(outside) > 0
}

reason(_) := sprintf("session memory: this task has seen %s data (%s); sending it to %s outside the company is not allowed in this task", [concat(", ", sort([d | some d in seen])), concat(", ", sort(object.get(session, "classes", []))), concat(", ", outside)])

rule(_) := "flow:after-confidential"

# What reading this tool marks in the session (after an allowed call): ontology actions by their data class, other
# tools as declared in sources.
marks(tool) := [{"data_class": dc, "class": a.target}] if {
	active
	a := access.action(tool)
	a.read_only == true
	dc := access.class_data_class(a)
	dc in flow.after
} else := [{"data_class": dc, "class": tool}] if {
	active
	some pattern, dc in flow.sources
	glob.match(pattern, [], tool)
	dc in flow.after
} else := []
