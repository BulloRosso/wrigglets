package governance.supply

import rego.v1

# Tool definitions (OWASP ASI04, docs/governance.md): a tool may only be used in the definition a person approved.
#
# data.bundle.pins = {<upstream>__<tool>: <sha256 of description and input schema>}   (governance/tool-pins.yaml)
#                    null = pinning not active
# input.fingerprint            the definition the agent was shown, for a decision on one tool
# input.fingerprints[<tool>]   the same for the tool list
#
# A tool without a pin (new) or whose definition changed since it was pinned (a "rug pull") is denied until a person
# approves the definition. A missing fingerprint counts as a mismatch (fail closed).

pins := object.get(data.bundle, "pins", null)

active if pins != null

fingerprint(tool) := input.fingerprint if {
	input.tool == tool
	input.fingerprint
} else := f if {
	f := input.fingerprints[tool]
} else := ""

denied(tool) if {
	active
	object.get(pins, tool, "") != fingerprint(tool)
}

reason(tool) := sprintf("the definition of %s is not approved yet (a new tool): a person approves it under Data governance → Tool definitions", [tool]) if {
	active
	not pins[tool]
} else := sprintf("the definition of %s changed since it was approved (now %s…, approved %s…)", [tool, substring(fingerprint(tool), 0, 12), substring(pins[tool], 0, 12)])

rule(tool) := sprintf("pin:%s", [tool])
