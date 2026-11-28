package governance.tools_test

import rego.v1

import data.governance.tools

bundle := {
	"tools": {"agents": {"max": {
		"crm__*": {"service": false, "roles": ["approver"], "people": ["anna@example.com"]},
		"crm__list_customers": {"service": true, "roles": ["user", "approver", "admin"], "people": []},
		"web__*": {"service": false, "roles": [], "people": []},
		"erp__get_*": {"service": true, "roles": ["user"], "people": []},
		"erp__*_overview": {"service": false, "roles": ["user"], "people": []},
	}}},
	"people": {
		"anna@example.com": {"upn": "anna@example.com", "oid": "u-anna", "roles": {"max": []}},
		"ben@example.com": {"upn": "ben@example.com", "oid": "u-ben", "roles": {"max": ["user"]}},
		"cleo@example.com": {"upn": "cleo@example.com", "oid": "u-cleo", "roles": {"max": ["approver"]}},
	},
}

service := {"type": "service"}

user(upn) := {"type": "user", "upn": upn, "oid": ""}

decide(tool, identity) := d if {
	d := tools.decision with input as {"agent": "max", "tool": tool, "identity": identity}
		with data.bundle as bundle
}

test_service_allowed_by_exact_rule if {
	d := decide("crm__list_customers", service)
	d.allow
	d.rule == "crm__list_customers"
}

test_service_denied_by_wildcard_rule if {
	d := decide("crm__create_order", service)
	not d.allow
	contains(d.reason, "service identity")
}

test_role_allows_user if decide("crm__create_order", user("cleo@example.com")).allow

test_named_person_allows_user if decide("crm__create_order", user("ANNA@example.com")).allow

test_user_without_role_denied if {
	d := decide("crm__create_order", user("ben@example.com"))
	not d.allow
	d.roles == ["user"]
}

test_more_specific_rule_wins if decide("crm__list_customers", user("ben@example.com")).allow

test_unknown_tool_denied if {
	d := decide("mail__send", service)
	not d.allow
	contains(d.reason, "not in the tool matrix")
}

test_unknown_agent_denied if {
	d := tools.decision with input as {"agent": "nobody", "tool": "crm__list_customers", "identity": service}
		with data.bundle as bundle
	not d.allow
}

test_unknown_person_has_no_roles if not decide("crm__create_order", user("eve@example.com")).allow

test_person_found_by_oid if {
	d := tools.decision with input as {"agent": "max", "tool": "crm__create_order", "identity": {"type": "user", "upn": "other-name@corp", "oid": "u-cleo"}}
		with data.bundle as bundle
	d.allow
}

test_equally_specific_rules_must_all_allow if {
	# erp__get_overview matches erp__get_* and erp__*_overview (both 9 characters): the service is denied by the second
	not decide("erp__get_overview", service).allow
	decide("erp__get_overview", user("ben@example.com")).allow
}

test_deny_all_cell if not decide("web__search", user("cleo@example.com")).allow

test_visible if {
	v := tools.visible with input as {"agent": "max", "identity": service, "tools": ["crm__list_customers", "crm__create_order", "erp__get_stock", "web__search"]}
		with data.bundle as bundle
	v == ["crm__list_customers", "erp__get_stock"]
}
