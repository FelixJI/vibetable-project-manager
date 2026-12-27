package app

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"reflect"
	"testing"

	"github.com/vibetable/vibetable/sidecar/internal/audit"
	"github.com/vibetable/vibetable/sidecar/internal/mutation"
	"github.com/vibetable/vibetable/sidecar/internal/productrow"
	"github.com/vibetable/vibetable/sidecar/internal/schemaexecution"
	"github.com/vibetable/vibetable/sidecar/internal/transactionrules"
)

// All admission, schemas and rules come from PMVT_PLANNING_MANIFEST, which the
// runner fixes to plugin/manifest.json. The shared fixture owns its temporary PB.
func invoiceProbeSeed(t *testing.T) (*transactionFixture, map[string]map[string]string) {
	t.Helper()
	f, ids := deliveryProbeSeed(t)
	profile := [4]int{len(f.model.Bindings), int(f.declaration.Version), len(f.declaration.Rules), len(f.declaration.Decimals)}
	if profile != [4]int{40, 6, 192, 65} && profile != [4]int{44, 7, 202, 67} && profile != [4]int{45, 8, 205, 67} {
		t.Fatalf("formal invoice, reports or overview model required, got %v", profile)
	}
	type v = map[string]any
	extra := f.submit(t, planningPlan(f,
		planningCreate("parties", "c", v{"code": "SYN-IV-C", "name": "合成客户", "kind": "customer"}),
		planningCreate("agreements", "a", v{"code": "SYN-IV-A", "kind": "contract", "currency": "CNY", "customer": planningRef("parties", "c")}),
		planningCreate("agreements", "b", v{"code": "SYN-IV-B", "kind": "contract", "currency": "CNY", "customer": planningRef("parties", "c")}),
		planningCreate("projects", "other", v{"code": "SYN-IV-OTHER"}),
	)).NewIDs
	for entity, rows := range extra {
		if ids[entity] == nil {
			ids[entity] = map[string]string{}
		}
		for key, id := range rows {
			ids[entity][key] = id
		}
	}
	return f, ids
}
func invoiceProbeFace(ids map[string]map[string]string, no, direction, purpose, q, net, tax, gross string, original any) []transactionOperation {
	var redKind any
	if purpose != "" {
		redKind = purpose
	}
	return []transactionOperation{
		planningCreate("actual_invoices", "h", map[string]any{"invoice_no": no, "invoice_code": "", "direction": direction, "date": "2026-03-01", "currency": "CNY", "sign_convention": "magnitude", "original_invoice": original, "package": nil, "agreement": nil, "latest_evidence": nil}),
		planningCreate("actual_invoice_lines", "l", map[string]any{"invoice": planningRef("actual_invoices", "h"), "order": 1, "face_name": "合成原票名称", "face_spec": "原样规格", "face_unit": "件", "material": ids["materials"]["m"], "red_kind": redKind, "quantity": q, "unit_price": nil, "tax_rate": nil, "net_amount": net, "tax_amount": tax, "gross_amount": gross}),
	}
}
func invoiceProbeAllocation(ids map[string]map[string]string, invoice, line any, q, net, tax, gross string, source, anchor any) transactionOperation {
	values := map[string]any{"invoice": invoice, "actual_line": line, "owner_kind": "project", "project": ids["projects"]["p"], "package": nil, "agreement": nil, "obligation": nil, "plan_item": nil, "plan_version": nil, "column_batch": nil, "application_source": source, "original_blue_allocation": anchor, "quantity": q, "net_amount": net, "tax_amount": tax, "gross_amount": gross}
	if source != nil {
		values["owner_kind"] = "requestSource"
		if anchor == nil {
			values["obligation"] = ids["obligations"]["o"]
		}
	}
	return planningCreate("invoice_allocations", "a", values)
}
func invoiceProbeRequest(ids map[string]map[string]string, no, direction, q, net, tax, gross string, anchor any) []transactionOperation {
	source := map[string]any{"request_line": planningRef("invoice_request_lines", "rl"), "source_kind": "obligation", "original_blue_allocation": nil, "obligation": ids["obligations"]["o"], "plan_version": nil, "plan_item": nil, "column_batch": nil, "delivery_line": nil, "application_line": nil, "actual_line": nil, "project": ids["projects"]["p"], "package": ids["packages"]["p"], "agreement": nil, "quantity": q, "net_amount": net, "tax_amount": tax, "gross_amount": gross}
	if direction == "red" {
		source["source_kind"] = "originalBlue"
		source["original_blue_allocation"] = anchor
		source["package"] = nil
		source["obligation"] = nil
	}
	return []transactionOperation{
		planningCreate("invoice_requests", "r", map[string]any{"request_no": no, "direction": direction, "date": "2026-03-01", "currency": "CNY", "status": "confirmed", "customer_code": "SYN-CUSTOMER", "project": ids["projects"]["p"], "package": ids["packages"]["p"], "agreement": nil}),
		planningCreate("invoice_request_lines", "rl", map[string]any{"request": planningRef("invoice_requests", "r"), "order": 1, "basis": "quantity", "quantity": q, "net_amount": net, "tax_amount": tax, "gross_amount": gross, "currency": "CNY", "material": ids["materials"]["m"], "material_name": "合成通知名称", "material_unit": "件", "customer_material_code": "SYN-A", "tax_basis": "exclusive", "unit_price": "10.0000", "inclusive_unit_price": nil, "tax_rate": "0.0000"}),
		planningCreate("invoice_request_sources", "s", source),
	}
}
func invoiceProbeEvidence(invoice any, note string) transactionOperation {
	return planningCreate("invoice_adjustments", "e", map[string]any{"type": "correctInvoice", "evidence": note, "date": nil, "close_remaining": false, "quantity": "0.000", "net_amount": "0", "tax_amount": "0", "gross_amount": "0", "request": nil, "request_source": nil, "actual_invoice": invoice, "actual_allocation": nil})
}
func invoiceProbeCorrection(t *testing.T, f *transactionFixture, invoice string, ops ...transactionOperation) transactionPlan {
	t.Helper()
	header := map[string]any{"latest_evidence": planningRef("invoice_adjustments", "e")}
	remaining := []transactionOperation{}
	for _, op := range ops {
		if op.Entity == "actual_invoices" && op.RecordID == invoice && op.Kind == "update" {
			for key, value := range op.Values {
				header[key] = value
			}
		} else {
			remaining = append(remaining, op)
		}
	}
	result := []transactionOperation{invoiceProbeEvidence(invoice, "合成更正依据"), deliveryProbeUpdate(t, f, "actual_invoices", invoice, "update", header)}
	return planningPlan(f, append(result, remaining...)...)
}

func invoiceProbeAppliedStatus(t *testing.T, f *transactionFixture, result transactionResult) {
	t.Helper()
	before := transactionBusinessSnapshot(t, f)
	recovered, err := f.call("transaction.status", map[string]any{"requestId": result.RequestID})
	if err != nil || !reflect.DeepEqual(recovered, result) {
		t.Fatalf("same request receipt changed: %v", err)
	}
	if transactionBusinessSnapshot(t, f) != before {
		t.Fatal("status query rewrote business facts")
	}
}
func TestPMVTInvoiceRedAllocationKeepsAnchorScope(t *testing.T) {
	f, ids := invoiceProbeSeed(t)
	// Each scenario creates its own originals and requests in the same
	// synthetic workspace. Install the full formal model once for this group.
	t.Run("DelayedPreview", func(t *testing.T) { invoiceProbeDelayedPreview(t, f, ids) })
	t.Run("CommitOrders", func(t *testing.T) { invoiceProbeAnchorCommitOrders(t, f, ids) })
	t.Run("ActualAllocation", func(t *testing.T) { invoiceProbeActualScope(t, f, ids) })
}

func TestPMVTInvoiceRawAndDifference(t *testing.T) {
	f, ids := invoiceProbeSeed(t)
	for _, direction := range []string{"blue", "red"} {
		ops := invoiceProbeFace(ids, "SYN-RAW-"+direction, direction, "", "99.000", "999900", "0", "999900", nil)
		ops[1].Values["material"] = nil
		saved := f.submit(t, planningPlan(f, ops...))
		if got := planningField(t, f, "actual_invoice_lines", saved.NewIDs["actual_invoice_lines"]["l"], "net_amount"); got != "999900" {
			t.Fatal("raw unallocated face was truncated", got)
		}
		invoiceProbeAppliedStatus(t, f, saved)
	}
	request := f.submit(t, planningPlan(f, invoiceProbeRequest(ids, "SYN-NOTICE-10", "blue", "10.000", "10000", "0", "10000", nil)...))
	face := f.submit(t, planningPlan(f, invoiceProbeFace(ids, "SYN-ACTUAL-9999", "blue", "", "10.000", "9999", "0", "9999", nil)...))
	allocation := invoiceProbeAllocation(ids, face.NewIDs["actual_invoices"]["h"], face.NewIDs["actual_invoice_lines"]["l"], "10.000", "9999", "0", "9999", request.NewIDs["invoice_request_sources"]["s"], nil)
	applied := f.submit(t, planningPlan(f, allocation))
	if planningField(t, f, "invoice_request_sources", request.NewIDs["invoice_request_sources"]["s"], "quantity") != "10.000" || planningField(t, f, "invoice_allocations", applied.NewIDs["invoice_allocations"]["a"], "net_amount") != "9999" {
		t.Fatal("quantity complete/minor difference facts changed")
	}
	invoiceProbeAppliedStatus(t, f, applied)
	planningReject(t, f, planningPlan(f, invoiceProbeAllocation(ids, face.NewIDs["actual_invoices"]["h"], face.NewIDs["actual_invoice_lines"]["l"], "0.001", "1", "0", "1", request.NewIDs["invoice_request_sources"]["s"], nil)), "transaction.allocation_exceeded")
}
func TestPMVTInvoiceRedRequestCoverage(t *testing.T) {
	f, ids := invoiceProbeSeed(t)
	const missingCoverage = "transaction.allocation_mismatch"
	zero := invoiceProbeRequest(ids, "SYN-RED-ZERO", "red", "0.000", "0", "0", "0", nil)[:2]
	zero[1].Values["basis"] = "amount"
	zero[1].Values["unit_price"] = nil
	zero[1].Values["tax_rate"] = nil
	planningReject(t, f, planningPlan(f, zero...), missingCoverage)

	blueRequest := invoiceProbeRequest(ids, "SYN-BLUE-UNSOURCED", "blue", "1.000", "1000", "0", "1000", nil)[:2]
	blue := f.submit(t, planningPlan(f, blueRequest...))
	if planningField(t, f, "invoice_requests", blue.NewIDs["invoice_requests"]["r"], "status") != "confirmed" {
		t.Fatal("blue request without a source was not confirmed")
	}

	blueOps := invoiceProbeFace(ids, "SYN-COVERAGE-ORIGINAL", "blue", "", "10.000", "10000", "0", "10000", nil)
	blueOps = append(blueOps, invoiceProbeAllocation(ids, planningRef("actual_invoices", "h"), planningRef("actual_invoice_lines", "l"), "10.000", "10000", "0", "10000", nil, nil))
	anchor := f.submit(t, planningPlan(f, blueOps...)).NewIDs["invoice_allocations"]["a"]

	first := invoiceProbeRequest(ids, "SYN-RED-DRAFT", "red", "1.000", "1000", "0", "1000", anchor)
	second := invoiceProbeRequest(ids, "SYN-RED-DRAFT", "red", "1.000", "1000", "0", "1000", anchor)
	second[1].TempID, second[2].TempID = "rl2", "s2"
	second[1].Values["order"] = 2
	partialNew := append([]transactionOperation{}, first...)
	partialNew = append(partialNew, second[1])
	planningReject(t, f, planningPlan(f, partialNew...), missingCoverage)

	draftHeader := first[0]
	draftHeader.Values["status"] = "draft"
	amounts := map[string]any{"net_amount": "1000", "tax_amount": "0", "gross_amount": "1000"}
	for _, line := range []transactionOperation{first[1], second[1]} {
		for field := range amounts {
			line.Values[field] = nil
		}
	}
	draft := f.submit(t, planningPlan(f, draftHeader, first[1], second[1]))
	requestID := draft.NewIDs["invoice_requests"]["r"]
	firstLine, secondLine := draft.NewIDs["invoice_request_lines"]["rl"], draft.NewIDs["invoice_request_lines"]["rl2"]
	if planningField(t, f, "invoice_requests", requestID, "status") != "draft" ||
		planningField(t, f, "invoice_request_lines", secondLine, "net_amount") != nil {
		t.Fatal("red draft lost its draft status or unknown amounts")
	}
	deliveryProbeNativeReject(t, f, "invoice_requests", requestID, mutation.OperationUpdate, map[string]any{"status": "confirmed"}, missingCoverage)

	first[2].Values["request_line"], second[2].Values["request_line"] = firstLine, secondLine
	confirm := f.submit(t, planningPlan(f,
		deliveryProbeUpdate(t, f, "invoice_requests", requestID, "update", map[string]any{"status": "confirmed"}),
		deliveryProbeUpdate(t, f, "invoice_request_lines", firstLine, "update", amounts),
		deliveryProbeUpdate(t, f, "invoice_request_lines", secondLine, "update", amounts),
		first[2], second[2],
	))
	if planningField(t, f, "invoice_requests", requestID, "status") != "confirmed" {
		t.Fatal("one transaction did not confirm the same red draft")
	}
	for key, line := range map[string]string{"s": firstLine, "s2": secondLine} {
		source := confirm.NewIDs["invoice_request_sources"][key]
		if planningField(t, f, "invoice_request_sources", source, "request_line") != line ||
			planningField(t, f, "invoice_request_sources", source, "original_blue_allocation") != anchor ||
			planningField(t, f, "invoice_request_sources", source, "gross_amount") != "1000" {
			t.Fatalf("confirmed line %s did not retain its exact original blue source", line)
		}
	}
	invoiceProbeAppliedStatus(t, f, confirm)
	deliveryProbeNativeReject(t, f, "invoice_request_sources", confirm.NewIDs["invoice_request_sources"]["s2"], mutation.OperationDelete, nil, "mutation.relation.restricted")
}

func TestPMVTInvoiceRedCompetition(t *testing.T) {
	f, ids := invoiceProbeSeed(t)
	blueOps := invoiceProbeFace(ids, "SYN-BLUE", "blue", "", "10.000", "10000", "1300", "11300", nil)
	blueOps = append(blueOps, invoiceProbeAllocation(ids, planningRef("actual_invoices", "h"), planningRef("actual_invoice_lines", "l"), "10.000", "10000", "1300", "11300", nil, nil))
	blue := f.submit(t, planningPlan(f, blueOps...))
	anchor := blue.NewIDs["invoice_allocations"]["a"]
	original := blue.NewIDs["actual_invoices"]["h"]
	a, err := f.call("transaction.preview", map[string]any{"plan": planningPlan(f, invoiceProbeRequest(ids, "SYN-RED-REQUEST-A", "red", "6.000", "6000", "780", "6780", anchor)...)})
	if err != nil {
		t.Fatal(err)
	}
	b, err := f.call("transaction.preview", map[string]any{"plan": planningPlan(f, invoiceProbeRequest(ids, "SYN-RED-REQUEST-B", "red", "6.000", "6000", "780", "6780", anchor)...)})
	if err != nil {
		t.Fatal(err)
	}
	committed, err := f.call("transaction.commit", map[string]any{"requestId": a.(transactionPreview).RequestID})
	if err != nil {
		t.Fatal(err)
	}
	before := transactionBusinessSnapshot(t, f)
	if _, err = f.call("transaction.commit", map[string]any{"requestId": b.(transactionPreview).RequestID}); err == nil {
		t.Fatal("two previews consumed twelve of ten")
	}
	if transactionBusinessSnapshot(t, f) != before {
		t.Fatal("losing red request commit changed facts/audit")
	}
	winner := committed.(transactionResult)
	invoiceProbeAppliedStatus(t, f, winner)
	redOps := invoiceProbeFace(ids, "SYN-RED-EXECUTE", "red", "physicalReturn", "6.000", "6000", "780", "6780", original)
	redOps = append(redOps, invoiceProbeAllocation(ids, planningRef("actual_invoices", "h"), planningRef("actual_invoice_lines", "l"), "-6.000", "-6000", "-780", "-6780", winner.NewIDs["invoice_request_sources"]["s"], anchor))
	f.submit(t, planningPlan(f, redOps...))
	discount := invoiceProbeFace(ids, "SYN-DISCOUNT", "red", "priceDiscount", "10.000", "4000", "520", "4520", original)
	discount = append(discount, invoiceProbeAllocation(ids, planningRef("actual_invoices", "h"), planningRef("actual_invoice_lines", "l"), "0.000", "-4000", "-520", "-4520", nil, anchor))
	f.submit(t, planningPlan(f, discount...))
	for _, row := range []struct{ no, purpose, q, net, tax, gross, aq, an, at, ag string }{
		{"SYN-QUANTITY-OVER", "physicalReturn", "5.000", "0", "0", "0", "-5.000", "0", "0", "0"},
		{"SYN-NET-OVER", "priceDiscount", "10.000", "1", "0", "1", "0.000", "-1", "0", "-1"},
		{"SYN-TAX-OVER", "priceDiscount", "10.000", "0", "1", "1", "0.000", "0", "-1", "-1"},
	} {
		ops := invoiceProbeFace(ids, row.no, "red", row.purpose, row.q, row.net, row.tax, row.gross, original)
		raw := f.submit(t, planningPlan(f, ops...)) // Existing anomalous real originals remain independently saved.
		plan := planningPlan(f, invoiceProbeAllocation(ids, raw.NewIDs["actual_invoices"]["h"], raw.NewIDs["actual_invoice_lines"]["l"], row.aq, row.an, row.at, row.ag, nil, anchor))
		planningReject(t, f, plan, "transaction.settlement_exceeded")
	}
}

func invoiceProbeAnchorCommitOrders(t *testing.T, f *transactionFixture, ids map[string]map[string]string) {
	t.Helper()
	for _, first := range []string{"request", "correction"} {
		t.Log("first commit:", first)
		faceOps := invoiceProbeFace(ids, "SYN-SCOPE-ORDER-"+first, "blue", "", "2.000", "2000", "0", "2000", nil)
		blueAllocation := invoiceProbeAllocation(ids, planningRef("actual_invoices", "h"), planningRef("actual_invoice_lines", "l"), "2.000", "2000", "0", "2000", nil, nil)
		blue := f.submit(t, planningPlan(f, append(faceOps, blueAllocation)...))
		invoice, anchor := blue.NewIDs["actual_invoices"]["h"], blue.NewIDs["invoice_allocations"]["a"]
		correction := func() transactionPlan {
			update := deliveryProbeUpdate(t, f, "invoice_allocations", anchor, "update", map[string]any{"project": ids["projects"]["other"]})
			return invoiceProbeCorrection(t, f, invoice, update)
		}
		request := invoiceProbeRequest(ids, "SYN-RED-SCOPE-ORDER-"+first, "red", "2.000", "2000", "0", "2000", anchor)
		requestPlan := planningPlan(f, request...)
		plans := map[string]transactionPlan{"request": requestPlan, "correction": correction()}
		previews := map[string]string{}
		for _, name := range []string{"request", "correction"} {
			preview, err := f.call("transaction.preview", map[string]any{"plan": plans[name]})
			if err != nil {
				t.Fatalf("initial %s preview: %v", name, err)
			}
			previews[name] = preview.(transactionPreview).RequestID
		}
		winner, err := f.call("transaction.commit", map[string]any{"requestId": previews[first]})
		if err != nil {
			t.Fatal(err)
		}
		loser := "request"
		if first == "request" {
			loser = "correction"
		}
		before := transactionBusinessSnapshot(t, f)
		if _, err := f.call("transaction.commit", map[string]any{"requestId": previews[loser]}); err == nil {
			t.Fatal("conflicting second commit applied")
		}
		if transactionBusinessSnapshot(t, f) != before {
			t.Fatal("conflicting second commit changed business facts")
		}

		if first == "request" {
			planningReject(t, f, correction(), "transaction.settlement_invalid")
			source := winner.(transactionResult).NewIDs["invoice_request_sources"]["s"]
			const evidence = "合成关闭原归属剩余两件"
			closure := planningCreate("invoice_adjustments", "close", map[string]any{
				"type": "closeRemaining", "evidence": evidence, "date": "2026-03-02", "close_remaining": true,
				"quantity": "2.000", "net_amount": "2000", "tax_amount": "0", "gross_amount": "2000",
				"request": nil, "request_source": source, "actual_invoice": nil, "actual_allocation": nil,
			})
			closed := f.submit(t, planningPlan(f, closure)).NewIDs["invoice_adjustments"]["close"]
			f.submit(t, correction())
			for field, want := range map[string]any{"project": ids["projects"]["p"], "original_blue_allocation": anchor, "quantity": "2.000", "gross_amount": "2000"} {
				if got := planningField(t, f, "invoice_request_sources", source, field); got != want {
					t.Fatalf("correction rewrote source %s: %v", field, got)
				}
			}
			for field, want := range map[string]any{"evidence": evidence, "request_source": source, "quantity": "2.000", "gross_amount": "2000"} {
				if got := planningField(t, f, "invoice_adjustments", closed, field); got != want {
					t.Fatalf("correction rewrote closure %s: %v", field, got)
				}
			}
		} else {
			planningReject(t, f, requestPlan, "transaction.settlement_invalid")
			request[2].Values["project"] = ids["projects"]["other"]
			fresh := f.submit(t, planningPlan(f, request...)).NewIDs["invoice_request_sources"]["s"]
			if planningField(t, f, "invoice_request_sources", fresh, "project") != ids["projects"]["other"] {
				t.Fatal("new request did not follow corrected anchor")
			}
		}
		if planningField(t, f, "invoice_allocations", anchor, "project") != ids["projects"]["other"] {
			t.Fatal("authorized scope correction did not persist")
		}
	}
}

func TestPMVTInvoiceCorrectionAuditAndNative(t *testing.T) {
	f, ids := invoiceProbeSeed(t)
	initial := f.submit(t, planningPlan(f, invoiceProbeFace(ids, "SYN-ORIGINAL", "blue", "", "10.000", "10000", "0", "10000", nil)...))
	invoice, line := initial.NewIDs["actual_invoices"]["h"], initial.NewIDs["actual_invoice_lines"]["l"]
	deliveryProbeNativeReject(t, f, "actual_invoices", invoice, mutation.OperationUpdate, map[string]any{"invoice_no": "SYN-CORRECTED"}, "transaction.evidence_required")
	history, err := audit.New(f.pb, f.kernel)
	if err != nil {
		t.Fatal(err)
	}
	table := f.model.Bindings["actual_invoices"].TableID
	page, err := history.ReadChangeSets(t.Context(), audit.ReadParams{TableID: table, ItemID: &invoice, Scope: "row", Limit: 10})
	if err != nil || len(page.ChangeSets) != 1 {
		t.Fatalf("original history %v %v", page, err)
	}
	originalRevision := page.ChangeSets[0].RootRevisionID
	corrected := f.submit(t, invoiceProbeCorrection(t, f, invoice, deliveryProbeUpdate(t, f, "actual_invoices", invoice, "update", map[string]any{"invoice_no": "SYN-CORRECTED"})))
	evidence := corrected.NewIDs["invoice_adjustments"]["e"]
	for _, item := range []struct{ entity, id string }{{"actual_invoices", invoice}, {"invoice_adjustments", evidence}} {
		events, err := history.ReadChangeSets(t.Context(), audit.ReadParams{TableID: f.model.Bindings[item.entity].TableID, ItemID: &item.id, Scope: "row", Limit: 10})
		if err != nil || len(events.ChangeSets) == 0 || events.ChangeSets[0].ChangeSetID != corrected.Receipt.ChangeSetID {
			t.Fatalf("same changeSet audit missing: %v", err)
		}
		if item.entity == "actual_invoices" {
			changes := append([]audit.ScalarFieldChange{}, events.ChangeSets[0].ScalarChanges...)
			for _, record := range events.ChangeSets[0].RecordChanges {
				changes = append(changes, record.ScalarChanges...)
			}
			found := false
			for _, change := range changes {
				if change.Before == "SYN-ORIGINAL" && change.After == "SYN-CORRECTED" {
					found = true
				}
			}
			if !found {
				t.Fatal("audit lost before/after face")
			}
		}
	}
	invoiceProbeAppliedStatus(t, f, corrected)
	invoiceNoField := f.model.Bindings["actual_invoices"].Fields["invoice_no"]
	for _, scenario := range []struct {
		scope, code string
		field       *string
	}{
		{"row", "transaction.state_frozen", nil},                 // Restoring the old row would also unlink its frozen evidence.
		{"cell", "transaction.evidence_reused", &invoiceNoField}, // Restoring only the number cannot reuse old evidence.
	} {
		before := transactionBusinessSnapshot(t, f)
		restored, err := history.PreviewRestore(t.Context(), audit.PreviewParams{TableID: table, ItemID: invoice, TargetRevision: originalRevision, Scope: scenario.scope, Field: scenario.field})
		if err != nil {
			t.Fatal(err)
		}
		if !restored.CanApply || scenario.scope == "cell" && (len(restored.RelationChanges) != 0 || len(restored.ScalarChanges) != 1 ||
			restored.ScalarChanges[0].Before != "SYN-CORRECTED" || restored.ScalarChanges[0].After != "SYN-ORIGINAL") {
			t.Fatalf("unexpected history preview for %s restore: %+v", scenario.scope, restored)
		}
		_, err = history.ApplyRestore(t.Context(), audit.ApplyParams{TableID: table, ItemID: invoice, Token: restored.Token})
		var denied *audit.Error
		if !errors.As(err, &denied) || denied.Code != "restore_validation_failed" || denied.Details["mutationCode"] != scenario.code {
			t.Errorf("history %s restore must fail with %s: %#v", scenario.scope, scenario.code, err)
		}
		if transactionBusinessSnapshot(t, f) != before {
			t.Fatalf("rejected history %s restore changed facts/revisions/audit", scenario.scope)
		}
	}
	allocation := f.submit(t, planningPlan(f, invoiceProbeAllocation(ids, invoice, line, "4.000", "4000", "0", "4000", nil, nil))).NewIDs["invoice_allocations"]["a"]
	deliveryProbeNativeReject(t, f, "invoice_allocations", allocation, mutation.OperationUpdate, map[string]any{"project": ids["projects"]["other"]}, "transaction.evidence_reused")
	f.submit(t, invoiceProbeCorrection(t, f, invoice, deliveryProbeUpdate(t, f, "invoice_allocations", allocation, "update", map[string]any{"project": ids["projects"]["other"]})))
	f.submit(t, invoiceProbeCorrection(t, f, invoice, deliveryProbeUpdate(t, f, "invoice_allocations", allocation, "delete", nil)))
	planningReject(t, f, planningPlan(f, deliveryProbeUpdate(t, f, "actual_invoices", invoice, "update", map[string]any{"invoice_no": "SYN-REUSED", "latest_evidence": evidence})), "transaction.evidence_reused")

	t.Run("closed source canonical correction", func(t *testing.T) {
		request := f.submit(t, planningPlan(f, invoiceProbeRequest(ids, "SYN-CLOSED-SOURCE", "blue", "10.000", "10000", "0", "10000", nil)...))
		source := request.NewIDs["invoice_request_sources"]["s"]
		allocation := f.submit(t, planningPlan(f, invoiceProbeAllocation(ids, invoice, line, "6.000", "6000", "0", "6000", source, nil))).NewIDs["invoice_allocations"]["a"]
		closure := f.submit(t, invoiceProbeCommandPlan(t, f, source, ""))
		var closedID string
		for _, id := range closure.NewIDs["invoice_adjustments"] {
			closedID = id
		}
		closedRange := func() []any {
			var values []any
			for _, field := range []string{"request_source", "quantity", "net_amount", "tax_amount", "gross_amount", "evidence"} {
				values = append(values, planningField(t, f, "invoice_adjustments", closedID, field))
			}
			return values
		}
		fixed := []any{source, "4.000", "4000", "0", "4000", "合成固定关闭剩余"}
		if got := closedRange(); !reflect.DeepEqual(got, fixed) {
			t.Fatalf("fixed closure mismatch: %v", got)
		}
		applied := f.submit(t, invoiceProbeCommandPlan(t, f, allocation, "5"))
		if got := closedRange(); !reflect.DeepEqual(got, fixed) {
			t.Fatalf("correction changed fixed closure: %v", got)
		}
		for _, item := range []struct {
			entity, id, field string
			want              any
		}{
			{"invoice_allocations", allocation, "quantity", "5.000"},
			{"invoice_allocations", allocation, "net_amount", "5000"},
			{"invoice_allocations", allocation, "tax_amount", "0"},
			{"invoice_allocations", allocation, "gross_amount", "5000"},
			{"invoice_allocations", allocation, "application_source", source},
			{"actual_invoice_lines", line, "quantity", "10.000"},
			{"actual_invoice_lines", line, "gross_amount", "10000"},
			{"actual_invoices", invoice, "invoice_no", "SYN-CORRECTED"},
			{"invoice_requests", request.NewIDs["invoice_requests"]["r"], "status", "confirmed"},
		} {
			if got := planningField(t, f, item.entity, item.id, item.field); got != item.want {
				t.Fatalf("%s %s: got %v, want %v", item.entity, item.field, got, item.want)
			}
		}
		evidence, ok := planningField(t, f, "actual_invoices", invoice, "latest_evidence").(string)
		if !ok || planningField(t, f, "invoice_adjustments", evidence, "evidence") != "合成原归属减量更正" ||
			planningField(t, f, "invoice_adjustments", evidence, "actual_invoice") != invoice {
			t.Fatal("correction did not link new evidence to the original invoice")
		}
		for _, item := range []struct{ entity, id string }{{"invoice_allocations", allocation}, {"invoice_adjustments", evidence}} {
			events, err := history.ReadChangeSets(t.Context(), audit.ReadParams{TableID: f.model.Bindings[item.entity].TableID, ItemID: &item.id, Scope: "row", Limit: 10})
			if err != nil || len(events.ChangeSets) == 0 || events.ChangeSets[0].ChangeSetID != applied.Receipt.ChangeSetID {
				t.Fatalf("correction and evidence must share one audited changeSet: %v", err)
			}
		}
		planningReject(t, f, planningPlan(f, invoiceProbeAllocation(ids, invoice, line, "1.000", "1000", "0", "1000", source, nil)), "transaction.settlement_invalid")
	})
}

// Feed the production commands canonical PB rows and real optimistic digests.
func invoiceProbeRows(t *testing.T, f *transactionFixture) map[string][]map[string]any {
	t.Helper()
	rows := map[string][]map[string]any{}
	for entity, binding := range f.model.Bindings {
		table, err := schemaexecution.Describe(t.Context(), f.pb, binding.TableID)
		if err != nil {
			t.Fatal(err)
		}
		records, err := f.pb.FindRecordsByFilter(table.PhysicalName, "", "id", 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		rows[entity] = []map[string]any{}
		for _, record := range records {
			product := mutation.ProductRow(f.pb, table, record)
			digest, err := productrow.Digest(product)
			if err != nil {
				t.Fatal(err)
			}
			values := map[string]any{}
			for key, fieldID := range binding.Fields {
				field, ok := table.Field(fieldID)
				if !ok {
					t.Fatal("missing declared field", key)
				}
				values[key] = product[field.Identity.PhysicalName]
			}
			rows[entity] = append(rows[entity], map[string]any{"id": record.Id, "digest": digest, "values": values})
		}
	}
	return rows
}

func invoiceProbePluginPlan(t *testing.T, rows map[string][]map[string]any, input map[string]any, script string) transactionPlan {
	t.Helper()
	input["rows"] = rows
	body, err := json.Marshal(input)
	if err != nil {
		t.Fatal(err)
	}
	node, root := os.Getenv("PMVT_NODE_EXECUTABLE"), os.Getenv("PMVT_PLUGIN_ROOT")
	if node == "" || root == "" {
		t.Fatal("run this formal command probe through tests/run-authority-probe.mjs")
	}
	command := exec.CommandContext(t.Context(), node, "--input-type=module", "--eval", script)
	command.Dir, command.Stdin = root, bytes.NewReader(body)
	output, err := command.CombinedOutput()
	if err != nil {
		t.Fatalf("production invoice command: %v: %s", err, output)
	}
	var plan transactionPlan
	if err := json.Unmarshal(output, &plan); err != nil {
		t.Fatalf("production invoice plan: %v: %s", err, output)
	}
	return plan
}

func invoiceProbeCommandPlan(t *testing.T, f *transactionFixture, target, quantity string) transactionPlan {
	t.Helper()
	return invoiceProbePluginPlan(t, invoiceProbeRows(t, f), map[string]any{"target": target, "quantity": quantity}, `
		import { readFileSync } from "node:fs";
		import { amendInvoiceAllocation, invoiceFactsFromRows, invoiceIds, requestAction } from "./plugin/src/invoice-writes.ts";
		const { rows, target, quantity } = JSON.parse(readFileSync(0, "utf8"));
		const facts = invoiceFactsFromRows(rows);
		const previous = facts.allocations.find(row => row.id === invoiceIds.allocation(target));
		const write = quantity === ""
		  ? requestAction(rows, facts, "closeRemaining", invoiceIds.source(target), "合成固定关闭剩余", null)
		  : amendInvoiceAllocation(rows, facts, { id: "evt_new", allocationId: previous.id, evidence: "合成原归属减量更正",
		      replacement: { owner: previous.owner, quantity } });
		process.stdout.write(JSON.stringify(write.plan));
	`)
}

func invoiceProbeDelayedPreview(t *testing.T, f *transactionFixture, ids map[string]map[string]string) {
	t.Helper()
	packageID := ids["packages"]["p"]
	for _, scenario := range []struct {
		name     string
		from, to any
	}{
		{"KNOWN-TO-UNKNOWN", packageID, nil},
		{"UNKNOWN-TO-KNOWN", nil, packageID},
	} {
		t.Log(scenario.name)
		ops := invoiceProbeFace(ids, "SYN-BLUE-"+scenario.name, "blue", "", "2.000", "2000", "0", "2000", nil)
		allocation := invoiceProbeAllocation(ids, planningRef("actual_invoices", "h"), planningRef("actual_invoice_lines", "l"), "2.000", "2000", "0", "2000", nil, nil)
		allocation.Values["package"] = scenario.from
		blue := f.submit(t, planningPlan(f, append(ops, allocation)...))
		invoice, anchor := blue.NewIDs["actual_invoices"]["h"], blue.NewIDs["invoice_allocations"]["a"]
		loaded := invoiceProbeRows(t, f)
		makeRequest := func(rows map[string][]map[string]any) transactionPlan {
			return invoiceProbePluginPlan(t, rows, map[string]any{"target": anchor, "number": "SYN-RED-" + scenario.name}, `
				import { readFileSync } from "node:fs";
				import { invoiceFactsFromRows, invoiceIds, saveInvoiceRequest } from "./plugin/src/invoice-writes.ts";
				const { rows, target, number } = JSON.parse(readFileSync(0, "utf8"));
				const facts = invoiceFactsFromRows(rows);
				const anchor = facts.allocations.find(row => row.id === invoiceIds.allocation(target));
				const face = facts.invoiceLines.find(line => line.id === anchor.lineId);
				const requestId = invoiceIds.request("new");
				const lineId = invoiceIds.requestLine("new");
				const line = {
					id: lineId, order: 1, basis: "quantity", quantity: "1", expectedNetAmount: "1000",
					expectedTaxAmount: "0", expectedGrossAmount: "1000", currency: "CNY", materialId: face.materialId,
					customerMaterialCode: "SYN-A", materialName: "合成通知行", materialUnit: face.faceUnit,
					priceSnapshot: {taxBasis: "exclusive", unitPrice: "10", inclusiveUnitPrice: null, taxRate: "0"},
				};
				const write = saveInvoiceRequest(rows, facts, {
					id: requestId, requestNo: number, direction: "red", status: "confirmed", date: "2026-03-01", currency: "CNY", lines: [line],
				}, [{ requestId, lineId, shares: [{id: "rs_new", blueAllocationId: anchor.id, quantity: "1"}] }]);
				process.stdout.write(JSON.stringify(write.plan));
			`)
		}

		update := deliveryProbeUpdate(t, f, "invoice_allocations", anchor, "update", map[string]any{"package": scenario.to})
		f.submit(t, invoiceProbeCorrection(t, f, invoice, update))
		planningReject(t, f, makeRequest(loaded), "mutation.digest_conflict")

		fresh := f.submit(t, makeRequest(invoiceProbeRows(t, f)))
		for _, source := range fresh.NewIDs["invoice_request_sources"] {
			if planningField(t, f, "invoice_request_sources", source, "original_blue_allocation") != anchor ||
				planningField(t, f, "invoice_request_sources", source, "package") != scenario.to {
				t.Fatal("fresh preview failed to capture current original blue scope")
			}
		}
		if len(fresh.NewIDs["invoice_request_sources"]) != 1 ||
			planningField(t, f, "invoice_allocations", anchor, "package") != scenario.to ||
			planningField(t, f, "invoice_allocations", anchor, "owner_kind") != "project" ||
			planningField(t, f, "invoice_allocations", anchor, "quantity") != "2.000" {
			t.Fatal("fresh request did not save exactly one source while preserving the original blue scope")
		}
	}
}

func TestPMVTInvoiceKnownContractsAndKinds(t *testing.T) {
	f, ids := invoiceProbeSeed(t)
	ops := invoiceProbeFace(ids, "SYN-GROUPED", "blue", "", "10.000", "10000", "0", "10000", nil)
	face := f.submit(t, planningPlan(f, ops...))
	invoice, line := face.NewIDs["actual_invoices"]["h"], face.NewIDs["actual_invoice_lines"]["l"]
	first := invoiceProbeAllocation(ids, invoice, line, "4.000", "4000", "0", "4000", nil, nil)
	first.Values["agreement"] = ids["agreements"]["a"]
	firstID := f.submit(t, planningPlan(f, first)).NewIDs["invoice_allocations"]["a"]
	second := invoiceProbeAllocation(ids, invoice, line, "6.000", "6000", "0", "6000", nil, nil)
	second.Values["agreement"] = ids["agreements"]["b"]
	planningReject(t, f, planningPlan(f, second), "transaction.same_target_violation")
	second.Values["agreement"] = ids["agreements"]["a"]
	second.Values["owner_kind"] = "obligation"
	second.Values["obligation"] = nil
	planningReject(t, f, planningPlan(f, second), "transaction.reference_violation")
	second.Values["owner_kind"] = "project"
	valid := f.submit(t, planningPlan(f, invoiceProbeRequest(ids, "SYN-VALID-FK", "blue", "1.000", "1000", "0", "1000", nil)...))
	second.Values["application_source"] = valid.NewIDs["invoice_request_sources"]["s"]
	planningReject(t, f, planningPlan(f, second), "transaction.state_invalid")
	second.Values["application_source"] = nil
	badFK := invoiceProbeAllocation(ids, invoice, line, "1.000", "1000", "0", "1000", nil, nil)
	badFK.Values["project"] = "xxxxxxxxxxxxxxx"
	planningReject(t, f, planningPlan(f, badFK), "mutation.relation.target_not_found")
	f.submit(t, planningPlan(f, second))
	separate := invoiceProbeFace(ids, "SYN-DIFFERENT-INVOICE-B", "blue", "", "1.000", "1000", "0", "1000", nil)
	other := invoiceProbeAllocation(ids, planningRef("actual_invoices", "h"), planningRef("actual_invoice_lines", "l"), "1.000", "1000", "0", "1000", nil, nil)
	other.Values["agreement"] = ids["agreements"]["b"]
	f.submit(t, planningPlan(f, append(separate, other)...))
	red := invoiceProbeRequest(ids, "SYN-REFERENCE-CONTRACT-CONFLICT", "red", "1.000", "1000", "0", "1000", firstID)
	red[0].Values["agreement"] = ids["agreements"]["b"]
	planningReject(t, f, planningPlan(f, red...), "transaction.same_target_violation")
	related := invoiceProbeFace(ids, "SYN-RELATED-CONTRACT-CONFLICT", "red", "physicalReturn", "1.000", "1000", "0", "1000", invoice)
	relatedAllocation := invoiceProbeAllocation(ids, planningRef("actual_invoices", "h"), planningRef("actual_invoice_lines", "l"), "-1.000", "-1000", "0", "-1000", nil, firstID)
	relatedAllocation.Values["agreement"] = ids["agreements"]["b"]
	planningReject(t, f, planningPlan(f, append(related, relatedAllocation)...), "transaction.same_target_violation")
	registration := transactionrules.Registration{WorkspaceID: f.workspace, PluginID: f.input.PluginID, InstallationID: f.input.InstallationID, Declaration: f.declaration, Bindings: f.model.Bindings}
	projected, err := registration.Read(t.Context(), f.pb)
	if err != nil {
		t.Fatal(err)
	}
	if err = registration.Validate(projected, projected); err != nil {
		t.Fatal(err)
	}
	for _, entity := range []string{"invoice_requests", "invoice_request_sources", "invoice_allocations", "agreements"} {
		if !registration.ProtectsBinding(f.model.Bindings[entity].TableID, "") {
			t.Fatal("N6/N7 dependency not protected", entity)
		}
	}
	request := invoiceProbeRequest(ids, "SYN-BAD-KIND", "blue", "1.000", "1000", "0", "1000", nil)
	request[2].Values["source_kind"] = "planItem"
	request[2].Values["plan_item"] = nil
	planningReject(t, f, planningPlan(f, request...), "transaction.reference_violation")
}

func TestPMVTInvoiceAmountFulfillmentIsAtomic(t *testing.T) {
	f, ids := invoiceProbeSeed(t)
	blueOps := invoiceProbeFace(ids, "SYN-AMOUNT-BLUE", "blue", "", "10.000", "10000", "1300", "11300", nil)
	blueOps = append(blueOps, invoiceProbeAllocation(ids, planningRef("actual_invoices", "h"), planningRef("actual_invoice_lines", "l"), "10.000", "10000", "1300", "11300", nil, nil))
	blue := f.submit(t, planningPlan(f, blueOps...))
	anchor := blue.NewIDs["invoice_allocations"]["a"]
	requestOps := invoiceProbeRequest(ids, "SYN-AMOUNT-REQUEST", "red", "0.000", "10000", "1300", "11300", anchor)
	requestOps[1].Values["basis"] = "amount"
	requestOps[1].Values["unit_price"] = nil
	requestOps[1].Values["tax_rate"] = nil
	requestOps[1].Values["material"] = nil
	requestOps[2].Values["project"] = nil
	request := f.submit(t, planningPlan(f, requestOps...))
	source := request.NewIDs["invoice_request_sources"]["s"]
	raw := f.submit(t, planningPlan(f, invoiceProbeFace(ids, "SYN-AMOUNT-DISCOUNT", "red", "priceDiscount", "4.000", "10000", "1300", "11300", blue.NewIDs["actual_invoices"]["h"])...))
	allocation := invoiceProbeAllocation(ids, raw.NewIDs["actual_invoices"]["h"], raw.NewIDs["actual_invoice_lines"]["l"], "0.000", "-10000", "-1300", "-11300", source, anchor)
	allocation.Values["project"] = nil
	planningReject(t, f, planningPlan(f, allocation), "transaction.settlement_exceeded")
	fulfillment := planningCreate("invoice_adjustments", "fulfill", map[string]any{"type": "fulfillAmount", "evidence": "合成明确金额同事务兑现", "date": nil, "close_remaining": false, "quantity": "0.000", "net_amount": "10000", "tax_amount": "1300", "gross_amount": "11300", "request": nil, "request_source": source, "actual_invoice": nil, "actual_allocation": planningRef("invoice_allocations", "a")})
	applied := f.submit(t, planningPlan(f, allocation, fulfillment))
	invoiceProbeAppliedStatus(t, f, applied)
	allocationID := applied.NewIDs["invoice_allocations"]["a"]
	if planningField(t, f, "invoice_allocations", allocationID, "project") != nil ||
		planningField(t, f, "invoice_allocations", allocationID, "original_blue_allocation") != anchor ||
		planningField(t, f, "invoice_allocations", anchor, "project") != ids["projects"]["p"] {
		t.Fatal("the optional project snapshot must retain its original blue reference for attribution")
	}
	update := deliveryProbeUpdate(t, f, "invoice_allocations", anchor, "update", map[string]any{"project": ids["projects"]["other"]})
	planningReject(t, f, invoiceProbeCorrection(t, f, blue.NewIDs["actual_invoices"]["h"], update), "transaction.settlement_invalid")
	if planningField(t, f, "invoice_allocations", applied.NewIDs["invoice_allocations"]["a"], "quantity") != "0.000" || planningField(t, f, "actual_invoice_lines", raw.NewIDs["actual_invoice_lines"]["l"], "quantity") != "4.000" {
		t.Fatal("discount face quantity was consumed as internal quantity")
	}
	history, err := audit.New(f.pb, f.kernel)
	if err != nil {
		t.Fatal(err)
	}
	for _, item := range []struct{ entity, id string }{{"invoice_allocations", applied.NewIDs["invoice_allocations"]["a"]}, {"invoice_adjustments", applied.NewIDs["invoice_adjustments"]["fulfill"]}} {
		page, err := history.ReadChangeSets(t.Context(), audit.ReadParams{TableID: f.model.Bindings[item.entity].TableID, ItemID: &item.id, Scope: "row", Limit: 10})
		if err != nil || len(page.ChangeSets) == 0 || page.ChangeSets[0].ChangeSetID != applied.Receipt.ChangeSetID {
			t.Fatalf("allocation/fulfillment not one audited changeSet: %v", err)
		}
	}
}

func TestPMVTInvoiceUnscopedSourceAndAmountFulfillment(t *testing.T) {
	f, ids := invoiceProbeSeed(t)
	batch := f.submit(t, planningPlan(f, planningCreate("column_batches", "b", map[string]any{"package": ids["packages"]["p"], "label": "SYN-UNSCOPED"}))).NewIDs["column_batches"]["b"]
	for _, basis := range []string{"quantity", "amount"} {
		q := "10.000"
		if basis == "amount" {
			q = "0.000"
		}
		requestOps := invoiceProbeRequest(ids, "SYN-UNSCOPED-"+basis, "blue", q, "10000", "0", "10000", nil)
		requestOps[2].Values["source_kind"] = "columnBatch"
		requestOps[2].Values["column_batch"] = batch
		requestOps[2].Values["obligation"] = nil
		if basis == "amount" {
			requestOps[1].Values["basis"] = "amount"
			requestOps[1].Values["unit_price"] = nil
			requestOps[1].Values["tax_rate"] = nil
			requestOps[1].Values["material"] = nil
			requestOps[1].Values["material_unit"] = "元"
		}
		request := f.submit(t, planningPlan(f, requestOps...))
		source := request.NewIDs["invoice_request_sources"]["s"]
		faceOps := invoiceProbeFace(ids, "SYN-UNSCOPED-FACE-"+basis, "blue", "", q, "10000", "0", "10000", nil)
		if basis == "amount" {
			faceOps[1].Values["face_unit"] = nil
			faceOps[1].Values["material"] = nil
		}
		face := f.submit(t, planningPlan(f, faceOps...))
		allocation := invoiceProbeAllocation(ids, face.NewIDs["actual_invoices"]["h"], face.NewIDs["actual_invoice_lines"]["l"], q, "10000", "0", "10000", source, nil)
		allocation.Values["obligation"] = nil
		operations := []transactionOperation{allocation}
		if basis == "amount" {
			fulfillment := planningCreate("invoice_adjustments", "fulfill", map[string]any{"type": "fulfillAmount", "evidence": "合成无义务金额明确兑现", "date": nil, "close_remaining": false, "quantity": "0.000", "net_amount": "10001", "tax_amount": "0", "gross_amount": "10001", "request": nil, "request_source": source, "actual_invoice": nil, "actual_allocation": planningRef("invoice_allocations", "a")})
			planningReject(t, f, planningPlan(f, allocation, fulfillment), "transaction.settlement_exceeded")
			fulfillment.Values["net_amount"] = "10000"
			fulfillment.Values["gross_amount"] = "10000"
			operations = append(operations, fulfillment)
		}
		applied := f.submit(t, planningPlan(f, operations...))
		invoiceProbeAppliedStatus(t, f, applied)
		if planningField(t, f, "invoice_request_sources", source, "obligation") != nil || planningField(t, f, "invoice_allocations", applied.NewIDs["invoice_allocations"]["a"], "obligation") != nil {
			t.Fatal("unscoped source or allocation acquired an invented obligation")
		}
	}
}

func invoiceProbeActualScope(t *testing.T, f *transactionFixture, ids map[string]map[string]string) {
	t.Helper()
	otherPackage := f.submit(t, planningPlan(f, planningCreate("packages", "other", map[string]any{"code": "SYN-IV-PACKAGE-OTHER", "project": ids["projects"]["p"]}))).NewIDs["packages"]["other"]
	blueOps := invoiceProbeFace(ids, "SYN-SCOPE-BLUE", "blue", "", "10.000", "10000", "0", "10000", nil)
	blueAllocation := invoiceProbeAllocation(ids, planningRef("actual_invoices", "h"), planningRef("actual_invoice_lines", "l"), "10.000", "10000", "0", "10000", nil, nil)
	blueAllocation.Values["package"] = ids["packages"]["p"]
	blue := f.submit(t, planningPlan(f, append(blueOps, blueAllocation)...))
	raw := f.submit(t, planningPlan(f, invoiceProbeFace(ids, "SYN-SCOPE-RED", "red", "priceDiscount", "0.000", "1000", "0", "1000", blue.NewIDs["actual_invoices"]["h"])...))
	redAllocation := invoiceProbeAllocation(ids, raw.NewIDs["actual_invoices"]["h"], raw.NewIDs["actual_invoice_lines"]["l"], "0.000", "-1000", "0", "-1000", nil, blue.NewIDs["invoice_allocations"]["a"])
	redAllocation.Values["package"] = ids["packages"]["p"]
	redAllocation.Values["project"] = ids["projects"]["other"]
	planningReject(t, f, planningPlan(f, redAllocation), "transaction.settlement_invalid")
	redAllocation.Values["project"] = ids["projects"]["p"]
	redAllocation.Values["package"] = otherPackage
	planningReject(t, f, planningPlan(f, redAllocation), "transaction.settlement_invalid")
	redAllocation.Values["package"] = ids["packages"]["p"]
	applied := f.submit(t, planningPlan(f, redAllocation))
	saved := applied.NewIDs["invoice_allocations"]["a"]
	if planningField(t, f, "invoice_allocations", saved, "project") != ids["projects"]["p"] ||
		planningField(t, f, "invoice_allocations", saved, "package") != ids["packages"]["p"] {
		t.Fatal("red allocation lost the blue anchor scope")
	}
}

func TestPMVTInvoiceBatchSourceScopeIsPerShare(t *testing.T) {
	f, ids := invoiceProbeSeed(t)
	added := f.submit(t, planningPlan(f,
		planningCreate("packages", "other", map[string]any{"code": "SYN-IV-PACKAGE-2", "project": ids["projects"]["other"]}),
		planningCreate("obligations", "other", map[string]any{"source_key": "SYN-IV-OBLIGATION-2", "package": planningRef("packages", "other"), "material": ids["materials"]["m"], "unit": "件", "quantity": "10.000", "unpriced_currency": "CNY", "confirmed": "1"}),
		planningCreate("column_batches", "first", map[string]any{"package": ids["packages"]["p"], "label": "SYN-IV-BATCH-1"}),
		planningCreate("column_batches", "other", map[string]any{"package": planningRef("packages", "other"), "label": "SYN-IV-BATCH-2"}),
	)).NewIDs
	request := invoiceProbeRequest(ids, "SYN-BATCH-SCOPE", "blue", "10.000", "10000", "0", "10000", nil)
	first := request[2].Values
	first["source_kind"] = "columnBatch"
	first["column_batch"] = added["column_batches"]["first"]
	first["obligation"] = added["obligations"]["other"]
	planningReject(t, f, planningPlan(f, request...), "transaction.same_target_violation")
	first["obligation"] = ids["obligations"]["o"]
	first["package"] = added["packages"]["other"]
	planningReject(t, f, planningPlan(f, request...), "transaction.same_target_violation")
	first["package"] = ids["packages"]["p"]
	first["quantity"], first["net_amount"], first["gross_amount"] = "2.000", "2000", "2000"
	second := invoiceProbeRequest(ids, "SYN-BATCH-SCOPE", "blue", "8.000", "8000", "0", "8000", nil)[2].Values
	second["source_kind"], second["column_batch"], second["obligation"] = "columnBatch", added["column_batches"]["other"], nil
	second["project"], second["package"] = ids["projects"]["other"], added["packages"]["other"]
	applied := f.submit(t, planningPlan(f, append(request, planningCreate("invoice_request_sources", "other", second))...))
	for key, expectedPackage := range map[string]string{"s": ids["packages"]["p"], "other": added["packages"]["other"]} {
		if planningField(t, f, "invoice_request_sources", applied.NewIDs["invoice_request_sources"][key], "package") != expectedPackage {
			t.Fatalf("request source %s lost its own package", key)
		}
	}
}
