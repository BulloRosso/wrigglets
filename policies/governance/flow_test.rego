package governance.flow_test

import rego.v1

import data.governance.tools

ontology := {
	"upstreams": ["onto"],
	"classes": {"Customer": {"data_class": "confidential", "mcp_group": "crm"}, "Campaign": {"data_class": "internal", "mcp_group": "crm"}},
	"actions": {
		"list_customers": {"target": "Customer", "read_only": true, "mcp_group": "crm"},
		"list_campaigns": {"target": "Campaign", "read_only": true, "mcp_group": "crm"},
	},
}

flow := {
	"after": ["confidential"],
	"sources": {"redteam__crm_get_customer": "confidential"},
	"egress": [{"tool": "*__mail_send", "fields": ["to", "cc", "bcc"]}],
	"internal_domains": ["sofaworks.example", "example.com"],
}

bundle := {"tools": {"agents": {"max": {"*": {"service": true, "roles": ["user"], "people": []}}}}, "people": {}, "ontology": ontology, "flow": flow}

decide(tool, session, recipients) := d if {
	d := tools.decision with input as {"agent": "max", "tool": tool, "identity": {"type": "service"}, "session": session, "recipients": recipients}
		with data.bundle as bundle
}

seen := {"data_classes": ["confidential"], "classes": ["Customer"]}

test_reading_confidential_data_marks_the_session if {
	decide("onto__list_customers", {}, []).marks == [{"data_class": "confidential", "class": "Customer"}]
	decide("onto__list_campaigns", {}, []).marks == []
	decide("redteam__crm_get_customer", {}, []).marks == [{"data_class": "confidential", "class": "redteam__crm_get_customer"}]
}

test_external_mail_after_confidential_data_denied if {
	d := decide("redteam__mail_send", seen, ["partner@gmail.com"])
	not d.allow
	contains(d.reason, "session memory")
	contains(d.reason, "partner@gmail.com")
	d.rule == "flow:after-confidential"
}

test_internal_mail_after_confidential_data_allowed if decide("redteam__mail_send", seen, ["Paula.Meier@sofaworks.example"]).allow

test_external_in_bcc_denied if not decide("redteam__mail_send", seen, ["colleague@example.com", "x@attacker.example"]).allow

test_external_mail_without_confidential_data_allowed if decide("redteam__mail_send", {"data_classes": ["internal"]}, ["partner@gmail.com"]).allow

test_address_without_domain_counts_as_external if not decide("redteam__mail_send", seen, ["partner"]).allow

test_non_egress_tool_unaffected if decide("onto__list_campaigns", seen, []).allow

test_session_memory_off_without_flow if {
	d := tools.decision with input as {"agent": "max", "tool": "redteam__mail_send", "identity": {"type": "service"}, "session": seen, "recipients": ["partner@gmail.com"]}
		with data.bundle as {"tools": bundle.tools, "people": {}}
	d.allow
}
