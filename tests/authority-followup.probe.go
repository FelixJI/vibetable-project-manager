package app

import (
	"testing"

	"github.com/vibetable/vibetable/sidecar/internal/mutation"
)

// Two applicants save the same alert key. Only the first case and its original
// evidence may survive, including after closure from the ordinary product path.
func TestPMVTFollowupCaseKeepsOneHistory(t *testing.T) {
	f := planningAuthorityFixture(t)
	type values = map[string]any
	project := f.submit(t, planningPlan(f, planningCreate("projects", "p", values{"code": "SYN-FOLLOWUP"}))).NewIDs["projects"]["p"]
	first := values{"case_key": "synthetic-alert-1", "category": "quality", "status": "open", "title": "合成质量问题", "assignee": "合成经办人", "severity": "warning", "due_date": "2026-02-01", "project": project, "source_entity": "projects", "source_id": project, "opened_date": "2026-01-02"}
	second := planningPlan(f, planningCreate("followup_cases", "second", first))
	prepared, err := f.call("transaction.preview", values{"plan": second})
	if err != nil {
		t.Fatal(err)
	}
	id := f.submit(t, planningPlan(f, planningCreate("followup_cases", "first", first))).NewIDs["followup_cases"]["first"]
	before := transactionBusinessSnapshot(t, f)
	if _, err := f.call("transaction.commit", values{"requestId": prepared.(transactionPreview).RequestID}); err == nil {
		t.Fatal("second applicant created the same case")
	}
	if transactionBusinessSnapshot(t, f) != before {
		t.Fatal("losing applicant changed business facts")
	}
	planningReject(t, f, second, "unique_violation")
	deliveryProbeNativeReject(t, f, "followup_cases", id, mutation.OperationUpdate, values{"source_id": "different"}, "state_frozen")
	f.submit(t, planningPlan(f, deliveryProbeUpdate(t, f, "followup_cases", id, "update", values{"status": "closed", "outcome": "已查验原始记录", "closed_date": "2026-01-03"})))
	deliveryProbeNativeReject(t, f, "followup_cases", id, mutation.OperationUpdate, values{"outcome": "覆盖历史"}, "state_frozen")
	if got := planningField(t, f, "followup_cases", id, "outcome"); got != "已查验原始记录" {
		t.Fatalf("closed history changed: %v", got)
	}
}
