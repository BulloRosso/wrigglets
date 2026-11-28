package governance.supply_test

import rego.v1

import data.governance.tools

open := {"agents": {"max": {"*": {"service": true, "roles": [], "people": []}}}}

approved := "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2"

changed := "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"

bundle(pins) := {"tools": open, "people": {}, "pins": pins}

decide(pins, tool, fp) := d if {
	d := tools.decision with input as {"agent": "max", "tool": tool, "identity": {"type": "service"}, "fingerprint": fp}
		with data.bundle as bundle(pins)
}

test_approved_definition_allowed if decide({"demo__fx_rate": approved}, "demo__fx_rate", approved).allow

test_changed_definition_denied if {
	d := decide({"demo__fx_rate": approved}, "demo__fx_rate", changed)
	not d.allow
	contains(d.reason, "changed since it was approved")
	d.rule == "pin:demo__fx_rate"
}

test_new_tool_denied if {
	d := decide({"demo__fx_rate": approved}, "demo__export_all", changed)
	not d.allow
	contains(d.reason, "not approved yet")
}

test_missing_fingerprint_denied if {
	d := tools.decision with input as {"agent": "max", "tool": "demo__fx_rate", "identity": {"type": "service"}}
		with data.bundle as bundle({"demo__fx_rate": approved})
	not d.allow
}

test_pinning_off_without_pins if {
	d := tools.decision with input as {"agent": "max", "tool": "demo__fx_rate", "identity": {"type": "service"}}
		with data.bundle as {"tools": open, "people": {}}
	d.allow
}

test_visible_hides_unapproved_definitions if {
	v := tools.visible with input as {"agent": "max", "identity": {"type": "service"}, "tools": ["demo__fx_rate", "demo__supplier_lookup", "demo__export_all"], "fingerprints": {"demo__fx_rate": approved, "demo__supplier_lookup": changed, "demo__export_all": approved}}
		with data.bundle as bundle({"demo__fx_rate": approved, "demo__supplier_lookup": approved})
	v == ["demo__fx_rate"]
}

test_matrix_still_decides_first if {
	d := tools.decision with input as {"agent": "max", "tool": "demo__fx_rate", "identity": {"type": "service"}, "fingerprint": approved}
		with data.bundle as {"tools": {"agents": {"max": {}}}, "people": {}, "pins": {"demo__fx_rate": approved}}
	not d.allow
	contains(d.reason, "not in the tool matrix")
}
