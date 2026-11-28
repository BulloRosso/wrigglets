package governance.access_test

import rego.v1

import data.governance.tools

ontology := {
	"upstreams": ["onto"],
	"classes": {
		"Customer": {"data_class": "confidential", "mcp_group": "crm"},
		"SalesOrder": {"data_class": "confidential", "mcp_group": "crm"},
		"Machine": {"data_class": "internal", "mcp_group": "erp"},
		"Worker": {"data_class": "confidential", "mcp_group": "erp"},
	},
	"actions": {
		"list_customers": {"target": "Customer", "read_only": true, "mcp_group": "crm", "data_class": "confidential"},
		"create_order": {"target": "SalesOrder", "read_only": false, "mcp_group": "crm", "data_class": "confidential"},
		"list_machines": {"target": "Machine", "read_only": true, "mcp_group": "erp", "data_class": "internal"},
		"list_workers": {"target": "Worker", "read_only": true, "mcp_group": "erp", "data_class": "confidential"},
		"get_overview": {"target": null, "read_only": true, "mcp_group": "erp", "data_class": "internal"},
	},
}

# the tool matrix allows everything for everyone, so these tests see only the ontology access
open_matrix := {"agents": {"max": {"*": {"service": true, "roles": ["user", "approver", "admin"], "people": []}}}}

people := {"ben@example.com": {"upn": "ben@example.com", "oid": "u-ben", "roles": {"max": ["user"]}}}

bundle(access) := {"tools": open_matrix, "people": people, "ontology": ontology, "access": {"agents": {"max": access}}}

service := {"type": "service"}

ben := {"type": "user", "upn": "ben@example.com", "oid": "u-ben"}

decide(access, tool, identity) := d if {
	d := tools.decision with input as {"agent": "max", "tool": tool, "identity": identity}
		with data.bundle as bundle(access)
}

test_no_rules_allow_everything if {
	decide({}, "onto__list_customers", service).allow
	decide({}, "onto__create_order", service).allow
}

test_class_deny_read if {
	d := decide({"classes": {"Customer": {"read": "deny", "write": "deny"}}}, "onto__list_customers", ben)
	not d.allow
	contains(d.reason, "may not read Customer")
	d.rule == "access:Customer.read"
}

test_class_rule_only_touches_its_class if decide({"classes": {"Customer": {"read": "deny", "write": "deny"}}}, "onto__list_machines", service).allow

test_data_class_deny_write_but_read_allowed if {
	a := {"data_classes": {"confidential": {"read": "allow", "write": "deny"}}}
	not decide(a, "onto__create_order", ben).allow
	decide(a, "onto__list_customers", ben).allow
}

test_class_entry_overrides_data_class if {
	a := {"data_classes": {"confidential": {"read": "deny", "write": "deny"}}, "classes": {"Customer": {"read": "allow", "write": "deny"}}}
	decide(a, "onto__list_customers", service).allow
	not decide(a, "onto__list_workers", service).allow
}

test_user_value_needs_a_person if {
	a := {"domains": {"crm": {"read": "user", "write": "deny"}}}
	not decide(a, "onto__list_customers", service).allow
	decide(a, "onto__list_customers", ben).allow
	contains(decide(a, "onto__list_customers", service).reason, "only when a signed-in person")
}

test_stricter_of_domain_and_data_class if {
	a := {"domains": {"erp": {"read": "allow", "write": "allow"}}, "data_classes": {"confidential": {"read": "user", "write": "deny"}}}
	not decide(a, "onto__list_workers", service).allow
	decide(a, "onto__list_machines", service).allow
}

test_parity_upstream_by_domain if {
	a := {"domains": {"crm": {"read": "deny", "write": "deny"}}}
	not decide(a, "crm__list_customers", service).allow
	# erp does not serve crm actions: not an ontology action there, the matrix alone decides
	decide(a, "erp__list_customers", service).allow
}

test_non_ontology_tool_untouched if decide({"data_classes": {"internal": {"read": "deny", "write": "deny"}}}, "web__search", service).allow

test_company_wide_action_uses_its_domain if {
	a := {"domains": {"erp": {"read": "deny", "write": "deny"}}}
	d := decide(a, "onto__get_overview", service)
	not d.allow
	contains(d.reason, "company data")
}

test_access_never_grants_what_the_matrix_denies if {
	b := {"tools": {"agents": {"max": {}}}, "people": people, "ontology": ontology, "access": {"agents": {"max": {"classes": {"Customer": {"read": "allow", "write": "allow"}}}}}}
	d := tools.decision with input as {"agent": "max", "tool": "onto__list_customers", "identity": service}
		with data.bundle as b
	not d.allow
}

test_visible_hides_denied_ontology_tools if {
	v := tools.visible with input as {"agent": "max", "identity": service, "tools": ["onto__list_customers", "onto__list_machines", "web__search"]}
		with data.bundle as bundle({"classes": {"Customer": {"read": "deny", "write": "deny"}}})
	v == ["onto__list_machines", "web__search"]
}
