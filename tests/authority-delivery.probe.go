package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/pocketbase/pocketbase/core"
	"github.com/vibetable/vibetable/sidecar/internal/mutation"
	"github.com/vibetable/vibetable/sidecar/internal/productrow"
	v2 "github.com/vibetable/vibetable/sidecar/internal/schema/v2"
	"github.com/vibetable/vibetable/sidecar/internal/schemaexecution"
	"github.com/vibetable/vibetable/sidecar/internal/transactionrules"
)

// Uses the formal 33-entity manifest and the real PocketBase mutation kernel.
// No caller workspace, fake Host, private business store, or modified platform source.
func deliveryProbeSeed(t *testing.T) (*transactionFixture, map[string]map[string]string) {
	t.Helper()
	f := planningAuthorityFixture(t)
	type values = map[string]any
	ids := f.submit(t, planningPlan(f,
		planningCreate("projects", "p", values{"code": "SYN-DELIVERY"}),
		planningCreate("packages", "p", values{"code": "SYN-DELIVERY", "project": planningRef("projects", "p")}),
		planningCreate("materials", "m", values{"code": "SYN-A", "unit": "件"}),
		planningCreate("materials", "other", values{"code": "SYN-B", "unit": "件"}),
		planningCreate("obligations", "o", values{"source_key": "SYN-DELIVERY", "package": planningRef("packages", "p"), "material": planningRef("materials", "m"), "unit": "件", "quantity": "10.000", "unpriced_currency": "CNY", "confirmed": "1"}),
		planningCreate("delivery_series", "s", values{"code": "SYN-DELIVERY", "package": planningRef("packages", "p"), "current_version": planningRef("delivery_plan_versions", "v")}),
		planningCreate("delivery_plan_versions", "v", values{"series": planningRef("delivery_series", "s"), "version": 1, "expected_items": "1", "confirmed": "1"}),
		planningCreate("delivery_plan_logical_items", "l", values{"series": planningRef("delivery_series", "s"), "obligation": planningRef("obligations", "o"), "confirmed": "1"}),
		planningCreate("delivery_plan_items", "i", values{"plan_version": planningRef("delivery_plan_versions", "v"), "logical_item": planningRef("delivery_plan_logical_items", "l"), "share": 1, "obligation": planningRef("obligations", "o"), "quantity": "10.000", "plan_date": "2026-01-01", "confirmed": "1"}),
	)).NewIDs
	return f, ids
}
func deliveryProbeBody(ids map[string]map[string]string, no, phase, purpose, quantity string, instruction any) []transactionOperation {
	plan := any(nil)
	if purpose == "normal" {
		plan = ids["delivery_plan_items"]["i"]
	}
	return []transactionOperation{
		planningCreate("delivery_documents", "d", map[string]any{"document_no": no, "phase": phase, "date": "2026-01-10", "agreement": nil, "note": nil, "closed_date": nil, "closed_reason": nil, "transferred_to": nil, "source_revision": 0}),
		planningCreate("delivery_lines", "l", map[string]any{"document": planningRef("delivery_documents", "d"), "order": 1, "project": ids["projects"]["p"], "package": ids["packages"]["p"], "material": ids["materials"]["m"], "unit": "件", "purpose": purpose, "quantity": quantity, "price_version": nil, "price_note": nil, "unit_price": nil, "currency": "CNY", "tax_basis": "exclusive", "tax_rate": nil, "net_amount": nil, "tax_amount": nil, "gross_amount": nil, "original_line": nil}),
		planningCreate("delivery_sources", "s", map[string]any{"owner_line": planningRef("delivery_lines", "l"), "order": 1, "obligation": ids["obligations"]["o"], "plan_item": plan, "column_batch": nil, "instruction_source": instruction, "transferred_from": nil, "quantity": quantity, "net_amount": nil, "tax_amount": nil, "gross_amount": nil}),
	}
}
func deliveryProbeUpdate(t *testing.T, f *transactionFixture, entity, id, kind string, values map[string]any) transactionOperation {
	t.Helper()
	binding := f.model.Bindings[entity]
	table, err := schemaexecution.Describe(t.Context(), f.pb, binding.TableID)
	if err != nil {
		t.Fatal(err)
	}
	row, err := f.pb.FindRecordById(table.PhysicalName, id)
	if err != nil {
		t.Fatal(err)
	}
	digest, err := productrow.Digest(mutation.ProductRow(f.pb, table, row))
	if err != nil {
		t.Fatal(err)
	}
	return transactionOperation{Entity: entity, Kind: kind, RecordID: id, ExpectedDigest: &digest, Values: values}
}
func deliveryProbeReversion(t *testing.T, f *transactionFixture, ids map[string]map[string]string, quantity string, keepLogical bool) transactionPlan {
	t.Helper()
	logical := any(ids["delivery_plan_logical_items"]["l"])
	ops := []transactionOperation{planningCreate("delivery_plan_versions", "new", map[string]any{"series": ids["delivery_series"]["s"], "version": 2, "expected_items": "1", "confirmed": "1"})}
	if !keepLogical {
		logical = planningRef("delivery_plan_logical_items", "new")
		ops = append(ops, planningCreate("delivery_plan_logical_items", "new", map[string]any{"series": ids["delivery_series"]["s"], "obligation": ids["obligations"]["o"], "confirmed": "1"}))
	}
	ops = append(ops, planningCreate("delivery_plan_items", "new", map[string]any{"plan_version": planningRef("delivery_plan_versions", "new"), "logical_item": logical, "share": 1, "obligation": ids["obligations"]["o"], "quantity": quantity, "plan_date": "2026-02-01", "confirmed": "1"}), deliveryProbeUpdate(t, f, "delivery_series", ids["delivery_series"]["s"], "update", map[string]any{"current_version": planningRef("delivery_plan_versions", "new")}))
	return planningPlan(f, ops...)
}
func TestPMVTDeliveryAuthority(t *testing.T) {
	f, ids := deliveryProbeSeed(t)
	instruction := f.submit(t, planningPlan(f, deliveryProbeBody(ids, "SYN-INS", "instruction_open", "normal", "10.000", nil)...))
	source := instruction.NewIDs["delivery_sources"]["s"]
	t.Run("formal pending price stays null and same-transaction temp references resolve", func(t *testing.T) {
		if got := planningField(t, f, "delivery_lines", instruction.NewIDs["delivery_lines"]["l"], "net_amount"); got != nil {
			t.Fatalf("unknown price became %#v", got)
		}
		if got := planningField(t, f, "delivery_sources", source, "owner_line"); got != instruction.NewIDs["delivery_lines"]["l"] {
			t.Fatal("temp line reference did not resolve", got)
		}
	})
	t.Run("two independently prepared actuals compete for the same eight of ten", func(t *testing.T) {
		a, err := f.call("transaction.preview", map[string]any{"plan": planningPlan(f, deliveryProbeBody(ids, "SYN-A", "delivery_confirmed", "normal", "8.000", source)...)})
		if err != nil {
			t.Fatal(err)
		}
		b, err := f.call("transaction.preview", map[string]any{"plan": planningPlan(f, deliveryProbeBody(ids, "SYN-B", "delivery_confirmed", "normal", "8.000", source)...)})
		if err != nil {
			t.Fatal(err)
		}
		committed, err := f.call("transaction.commit", map[string]any{"requestId": a.(transactionPreview).RequestID})
		if err != nil {
			t.Fatal(err)
		}
		before := transactionBusinessSnapshot(t, f)
		if _, err = f.call("transaction.commit", map[string]any{"requestId": b.(transactionPreview).RequestID}); err == nil {
			t.Fatal("competing eight committed twice")
		}
		if transactionBusinessSnapshot(t, f) != before {
			t.Fatal("losing commit changed facts")
		}
		recovered, err := f.call("transaction.status", map[string]any{"requestId": a.(transactionPreview).RequestID})
		if err != nil || !reflect.DeepEqual(recovered, committed) {
			t.Fatalf("original request recovery changed receipt: %v", err)
		}
		duplicate, err := f.call("transaction.commit", map[string]any{"requestId": a.(transactionPreview).RequestID})
		if err != nil || !reflect.DeepEqual(duplicate, committed) {
			t.Fatalf("duplicate submit changed receipt: %v", err)
		}
		ids["actual_line"] = map[string]string{"a": committed.(transactionResult).NewIDs["delivery_lines"]["l"]}
	})
	t.Run("fresh actual cannot overconsume the remaining two", func(t *testing.T) {
		planningReject(t, f, planningPlan(f, deliveryProbeBody(ids, "SYN-EXCESS", "delivery_confirmed", "normal", "3.000", source)...), "reservation_exhausted")
	})
	t.Run("normal instruction cannot be consumed as a gift", func(t *testing.T) {
		body := deliveryProbeBody(ids, "SYN-WRONG-PURPOSE", "delivery_confirmed", "gift", "1.000", source)
		body[2].Values["plan_item"] = ids["delivery_plan_items"]["i"]
		planningReject(t, f, planningPlan(f, body...), "reservation_invalid")
	})
	t.Run("another material cannot borrow the obligation", func(t *testing.T) {
		body := deliveryProbeBody(ids, "SYN-WRONG-MATERIAL", "delivery_draft", "normal", "1.000", nil)
		body[1].Values["material"] = ids["materials"]["other"]
		planningReject(t, f, planningPlan(f, body...), "same_target")
	})
	t.Run("native single-table edits and child insertion cannot bypass frozen parent", func(t *testing.T) {
		binding := f.model.Bindings["delivery_sources"]
		table, err := schemaexecution.Describe(t.Context(), f.pb, binding.TableID)
		if err != nil {
			t.Fatal(err)
		}
		record, err := f.pb.FindRecordById(table.PhysicalName, source)
		if err != nil {
			t.Fatal(err)
		}
		digest, err := productrow.Digest(mutation.ProductRow(f.pb, table, record))
		if err != nil {
			t.Fatal(err)
		}
		before := transactionBusinessSnapshot(t, f)
		_, err = f.kernel.Apply(context.Background(), mutation.Request{ContractVersion: mutation.ContractVersion, RequestID: "SYN-NATIVE", IdempotencyKey: "SYN-NATIVE", TableID: binding.TableID, SchemaRevision: table.Snapshot.SchemaRevision, Actor: mutation.Actor{Type: "user", ID: "local-user"}, Operations: []mutation.Operation{{Kind: mutation.OperationUpdate, RecordID: &source, ExpectedDigest: &digest, Values: map[string]any{binding.Fields["quantity"]: "9.000"}}}})
		if err == nil || !strings.Contains(err.Error(), "parent_frozen") {
			t.Fatalf("native source changed frozen fact: %v", err)
		}
		if transactionBusinessSnapshot(t, f) != before {
			t.Fatal("native rejected edit changed facts")
		}
		body := deliveryProbeBody(ids, "unused", "delivery_draft", "normal", "1.000", nil)
		newSource := body[2]
		newSource.Values["owner_line"] = instruction.NewIDs["delivery_lines"]["l"]
		newSource.Values["order"] = 2
		planningReject(t, f, planningPlan(f, newSource), "parent_frozen")
		planningReject(t, f, planningPlan(f, deliveryProbeUpdate(t, f, "delivery_sources", source, "delete", nil)), "parent_frozen")
	})
	t.Run("plan revision cannot shrink or drop executed stable share; keeping ten does not double count", func(t *testing.T) {
		planningReject(t, f, deliveryProbeReversion(t, f, ids, "7.000", true), "reservation_exceeded")
		planningReject(t, f, deliveryProbeReversion(t, f, ids, "10.000", false), "reservation_plan_required")
		revised := f.submit(t, deliveryProbeReversion(t, f, ids, "10.000", true))
		ids["delivery_plan_items"]["current"] = revised.NewIDs["delivery_plan_items"]["new"]
		if got := planningField(t, f, "delivery_plan_items", ids["delivery_plan_items"]["i"], "quantity"); got != "10.000" {
			t.Fatal("old plan mutated", got)
		}
	})
	t.Run("gift instruction can execute while normal capacity is full", func(t *testing.T) {
		gift := f.submit(t, planningPlan(f, deliveryProbeBody(ids, "SYN-GIFT-INS", "instruction_open", "gift", "10.000", nil)...))
		f.submit(t, planningPlan(f, deliveryProbeBody(ids, "SYN-GIFT-A", "delivery_confirmed", "gift", "8.000", gift.NewIDs["delivery_sources"]["s"])...))
		planningReject(t, f, planningPlan(f, deliveryProbeBody(ids, "SYN-GIFT-EXCESS", "delivery_confirmed", "gift", "3.000", gift.NewIDs["delivery_sources"]["s"])...), "reservation_exhausted")
	})
	t.Run("nullable is explicit and quantity never becomes null or zero by omission", func(t *testing.T) {
		body := deliveryProbeBody(ids, "SYN-MISSING-PRICE", "delivery_draft", "normal", "1.000", nil)
		delete(body[1].Values, "unit_price")
		planningReject(t, f, planningPlan(f, body...), "decimal")
		body = deliveryProbeBody(ids, "SYN-NULL-Q", "delivery_draft", "normal", "1.000", nil)
		body[2].Values["quantity"] = nil
		planningReject(t, f, planningPlan(f, body...), "decimal")
	})
	t.Run("a package project change after form read rejects its stale snapshot atomically", func(t *testing.T) {
		staleGuard := deliveryProbeUpdate(t, f, "packages", ids["packages"]["p"], "update", map[string]any{"project": ids["projects"]["p"]})
		f.submit(t, planningPlan(f, planningCreate("projects", "rebound", map[string]any{"code": "SYN-REBOUND"}), deliveryProbeUpdate(t, f, "packages", ids["packages"]["p"], "update", map[string]any{"project": planningRef("projects", "rebound")})))
		operations := deliveryProbeBody(ids, "SYN-STALE-SNAPSHOT", "delivery_confirmed", "normal", "1.000", source)
		operations = append(operations, staleGuard)
		planningReject(t, f, planningPlan(f, operations...), "conflict")
	})

}

// A and B read the original before A's return, but B only previews afterwards.
// Two already-prepared transactions do not cover this stale-form boundary.
func TestPMVTDeliverySalesReturnDelayedPreview(t *testing.T) {
	f, ids := deliveryProbeSeed(t)
	original := f.submit(t, planningPlan(f, deliveryProbeBody(ids, "SYN-ORIGINAL-10", "delivery_confirmed", "normal", "10.000", nil)...))
	originalLine := original.NewIDs["delivery_lines"]["l"]
	readGuard := deliveryProbeUpdate(t, f, "delivery_lines", originalLine, "update", map[string]any{"quantity": "10.000"})
	makeReturn := func(number, quantity string) []transactionOperation {
		operations := deliveryProbeBody(ids, number, "delivery_confirmed", "salesReturn", quantity, nil)
		operations[1].Values["original_line"] = originalLine
		return operations
	}
	first := append(makeReturn("SYN-RETURN-A-6", "6.000"), readGuard)
	f.submit(t, planningPlan(f, first...))
	freshGuard := deliveryProbeUpdate(t, f, "delivery_lines", originalLine, "update", map[string]any{"quantity": "10.000"})
	if *readGuard.ExpectedDigest == *freshGuard.ExpectedDigest {
		t.Fatal("actual reciprocal return_lines did not change the original read guard")
	}
	stale := append(makeReturn("SYN-RETURN-B-6", "6.000"), readGuard)
	planningReject(t, f, planningPlan(f, stale...), "conflict")
	remaining := append(makeReturn("SYN-RETURN-C-4", "4.000"), freshGuard)
	f.submit(t, planningPlan(f, remaining...))
	if got := planningField(t, f, "delivery_lines", originalLine, "quantity"); got != "10.000" {
		t.Fatal("return read guard changed the original actual quantity", got)
	}
}

// This helper calls the real native single-table mutation boundary. It does not
// construct a plugin plan or add a plugin original-line digest guard.
func deliveryProbeNativeRequest(t *testing.T, f *transactionFixture, entity, id string, kind mutation.OperationKind, values map[string]any) mutation.Request {
	t.Helper()
	binding := f.model.Bindings[entity]
	table, err := schemaexecution.Describe(t.Context(), f.pb, binding.TableID)
	if err != nil {
		t.Fatal(err)
	}
	row, err := f.pb.FindRecordById(table.PhysicalName, id)
	if err != nil {
		t.Fatal(err)
	}
	digest, err := productrow.Digest(mutation.ProductRow(f.pb, table, row))
	if err != nil {
		t.Fatal(err)
	}
	physical := map[string]any{}
	for key, value := range values {
		field, exists := binding.Fields[key]
		if !exists {
			field = key
		} // A real user extension uses its schema field ID.
		physical[field] = value
	}
	if kind == mutation.OperationDelete {
		physical = nil
	}
	requestID := fmt.Sprintf("SYN-REVERSAL-NATIVE-%d", deliveryNativeSequence.Add(1))
	return mutation.Request{ContractVersion: mutation.ContractVersion,
		RequestID: requestID, IdempotencyKey: requestID, TableID: binding.TableID, SchemaRevision: table.Snapshot.SchemaRevision,
		Actor: mutation.Actor{Type: "user", ID: "local-user"}, Operations: []mutation.Operation{{Kind: kind, RecordID: &id, ExpectedDigest: &digest, Values: physical}}}
}

func deliveryProbeNative(t *testing.T, f *transactionFixture, entity, id string, kind mutation.OperationKind, values map[string]any) error {
	t.Helper()
	_, err := f.kernel.Apply(t.Context(), deliveryProbeNativeRequest(t, f, entity, id, kind, values))
	return err
}

var deliveryNativeSequence atomic.Uint64

func deliveryProbeNativeReject(t *testing.T, f *transactionFixture, entity, id string, kind mutation.OperationKind, values map[string]any, code string) {
	t.Helper()
	before := transactionBusinessSnapshot(t, f)
	err := deliveryProbeNative(t, f, entity, id, kind, values)
	if err == nil || !strings.Contains(err.Error(), code) {
		t.Fatalf("native expected %s, got %v", code, err)
	}
	if transactionBusinessSnapshot(t, f) != before {
		t.Fatal("rejected native mutation changed persisted facts")
	}
	if code == "mutation.relation.restricted" {
		var product *mutation.ProductError
		if !errors.As(err, &product) || product.Code != code {
			t.Fatal("expected exact native relation error", err)
		}
		found := false
		for entity, binding := range f.model.Bindings {
			if binding.TableID != product.Details["tableId"] {
				continue
			}
			table, describeErr := schemaexecution.Describe(t.Context(), f.pb, binding.TableID)
			if describeErr != nil {
				t.Fatal(describeErr)
			}
			for key, id := range binding.Fields {
				if id != product.Details["fieldId"] {
					continue
				}
				field, ok := table.Field(id)
				if !ok || field.Relation == nil || field.Relation.DeletePolicy != "restrict" {
					t.Fatal("missing declared restrict relation", entity, key)
				}
				t.Logf("single-table native delete: actual incoming %s.%s, deletePolicy=%s; facts/audit unchanged; parentFreeze not reached", entity, key, field.Relation.DeletePolicy)
				found = true
			}
		}
		if !found {
			t.Fatal("restriction did not identify a formal bound relation", product.Details)
		}
	}
}

func deliveryProbeNativePlanDeleteFrozen(t *testing.T, f *transactionFixture, entity, id string) {
	t.Helper()
	before := transactionBusinessSnapshot(t, f)
	request := deliveryProbeNativeRequest(t, f, entity, id, mutation.OperationDelete, nil)
	_, err := f.kernel.ApplyPlan(t.Context(), []mutation.Request{request},
		func(context.Context, core.App, string, string) error { return nil },
		func(core.App, mutation.PlanReceipt) error {
			return errors.New("frozen native delete unexpectedly reached commit")
		})
	var product *mutation.ProductError
	if !errors.As(err, &product) || product.Code != "transaction.parent_frozen" {
		t.Fatalf("native plan deletion expected exact transaction.parent_frozen, got %v", err)
	}
	if transactionBusinessSnapshot(t, f) != before {
		t.Fatal("rejected native plan deletion changed business facts or audit")
	}
	t.Log("native ApplyPlan delete: exact transaction.parent_frozen; business facts and audit unchanged")
}

func deliveryProbeNoSources(ids map[string]map[string]string, no, phase, purpose, quantity string, original any) []transactionOperation {
	body := deliveryProbeBody(ids, no, phase, purpose, quantity, nil)[:2]
	body[1].Values["original_line"] = original
	return body
}

func TestPMVTDeliveryReversalNative(t *testing.T) {
	t.Run("incomplete sourceless draft persists but native header-only confirmation and bad confirmed creation roll back", func(t *testing.T) {
		f, ids := deliveryProbeSeed(t)
		draft := f.submit(t, planningPlan(f, deliveryProbeNoSources(ids, "SYN-INCOMPLETE-RETURN", "delivery_draft", "salesReturn", "1.000", nil)...))
		head := draft.NewIDs["delivery_documents"]["d"]
		deliveryProbeNativeReject(t, f, "delivery_documents", head, mutation.OperationUpdate, map[string]any{"phase": "delivery_confirmed"}, "transaction.reversal_invalid")
		if got := planningField(t, f, "delivery_documents", head, "phase"); got != "delivery_draft" {
			t.Fatal("failed confirmation did not retain draft", got)
		}
		planningReject(t, f, planningPlan(f, deliveryProbeNoSources(ids, "SYN-BAD-CONFIRMED", "delivery_confirmed", "salesReturn", "1.000", nil)...), "transaction.reversal_invalid")
	})
	t.Run("native six then late six rejects without plugin original guard; four succeeds then any positive rejects", func(t *testing.T) {
		f, ids := deliveryProbeSeed(t)
		original := f.submit(t, planningPlan(f, deliveryProbeNoSources(ids, "SYN-ORIGINAL", "delivery_confirmed", "normal", "10.000", nil)...))
		originalLine := original.NewIDs["delivery_lines"]["l"]
		for index, quantity := range []string{"6.000", "6.000", "4.000", "0.001"} {
			draft := f.submit(t, planningPlan(f, deliveryProbeNoSources(ids, fmt.Sprintf("SYN-NATIVE-RETURN-%d", index), "delivery_draft", "salesReturn", quantity, originalLine)...))
			head := draft.NewIDs["delivery_documents"]["d"]
			if index == 1 || index == 3 {
				deliveryProbeNativeReject(t, f, "delivery_documents", head, mutation.OperationUpdate, map[string]any{"phase": "delivery_confirmed"}, "transaction.reversal_exceeded")
			} else if err := deliveryProbeNative(t, f, "delivery_documents", head, mutation.OperationUpdate, map[string]any{"phase": "delivery_confirmed"}); err != nil {
				t.Fatal(err)
			}
		}
		if got := planningField(t, f, "delivery_lines", originalLine, "quantity"); got != "10.000" {
			t.Fatal("reversal modified original", got)
		}
	})
	t.Run("two independent plugin previews also compete on the native reversal budget", func(t *testing.T) {
		f, ids := deliveryProbeSeed(t)
		original := f.submit(t, planningPlan(f, deliveryProbeNoSources(ids, "SYN-CONCURRENT-ORIGINAL", "delivery_confirmed", "normal", "10.000", nil)...))
		makePlan := func(no string) transactionPlan {
			return planningPlan(f, deliveryProbeNoSources(ids, no, "delivery_confirmed", "salesReturn", "6.000", original.NewIDs["delivery_lines"]["l"])...)
		}
		a, err := f.call("transaction.preview", map[string]any{"plan": makePlan("SYN-REV-A")})
		if err != nil {
			t.Fatal(err)
		}
		b, err := f.call("transaction.preview", map[string]any{"plan": makePlan("SYN-REV-B")})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.call("transaction.commit", map[string]any{"requestId": a.(transactionPreview).RequestID}); err != nil {
			t.Fatal(err)
		}
		before := transactionBusinessSnapshot(t, f)
		if _, err := f.call("transaction.commit", map[string]any{"requestId": b.(transactionPreview).RequestID}); err == nil {
			t.Fatal("both six-of-ten returns committed")
		}
		if transactionBusinessSnapshot(t, f) != before {
			t.Fatal("losing return changed persisted facts")
		}
	})
	t.Run("original must be confirmed normal and identity comparisons preserve null", func(t *testing.T) {
		for _, scenario := range []string{"unconfirmed", "instruction", "gift", "unit", "currency", "agreement", "package"} {
			t.Run(scenario, func(t *testing.T) {
				f, ids := deliveryProbeSeed(t)
				phase, purpose := "delivery_confirmed", "normal"
				if scenario == "unconfirmed" {
					phase = "delivery_draft"
				}
				if scenario == "instruction" {
					phase = "instruction_open"
				}
				if scenario == "gift" {
					purpose = "gift"
				}
				original := f.submit(t, planningPlan(f, deliveryProbeNoSources(ids, "SYN-IDENTITY-ORIGINAL", phase, purpose, "10.000", nil)...))
				body := deliveryProbeNoSources(ids, "SYN-IDENTITY-RETURN", "delivery_draft", "salesReturn", "1.000", original.NewIDs["delivery_lines"]["l"])
				code := "transaction.reversal_mismatch"
				switch scenario {
				case "unconfirmed", "instruction", "gift":
					code = "transaction.reversal_invalid"
				case "unit":
					body[1].Values["unit"] = "箱"
				case "currency":
					body[1].Values["currency"] = "USD"
				case "package":
					body[1].Values["package"] = nil
				case "agreement":
					agreement := f.submit(t, planningPlan(f,
						planningCreate("parties", "customer", map[string]any{"code": "SYN-REVERSAL-CUSTOMER", "kind": "customer"}),
						planningCreate("agreements", "a", map[string]any{"code": "SYN-NONNULL-AGREEMENT", "customer": planningRef("parties", "customer")}),
					))
					body[0].Values["agreement"] = agreement.NewIDs["agreements"]["a"]
				}
				draft := f.submit(t, planningPlan(f, body...))
				deliveryProbeNativeReject(t, f, "delivery_documents", draft.NewIDs["delivery_documents"]["d"], mutation.OperationUpdate, map[string]any{"phase": "delivery_confirmed"}, code)
			})
		}
	})
	t.Run("instruction issue checks each reversal before any actual and self-reference is invalid", func(t *testing.T) {
		f, ids := deliveryProbeSeed(t)
		original := f.submit(t, planningPlan(f, deliveryProbeNoSources(ids, "SYN-RETURN-ISSUE-ORIGINAL", "delivery_confirmed", "normal", "10.000", nil)...))
		body := deliveryProbeNoSources(ids, "SYN-RETURN-ISSUE-11", "instruction_draft", "salesReturn", "11.000", original.NewIDs["delivery_lines"]["l"])
		draft := f.submit(t, planningPlan(f, body...))
		deliveryProbeNativeReject(t, f, "delivery_documents", draft.NewIDs["delivery_documents"]["d"], mutation.OperationUpdate, map[string]any{"phase": "instruction_open"}, "transaction.reversal_exceeded")
		self := deliveryProbeNoSources(ids, "SYN-SELF-RETURN", "delivery_confirmed", "salesReturn", "1.000", planningRef("delivery_lines", "l"))
		planningReject(t, f, planningPlan(f, self...), "transaction.reversal_invalid")
	})
	t.Run("same transaction original and reversal confirm with nullable money; frozen core and user extension remain distinct", func(t *testing.T) {
		f, ids := deliveryProbeSeed(t)
		original := deliveryProbeNoSources(ids, "SYN-SAME-TX-ORIGINAL", "delivery_confirmed", "normal", "10.000", nil)
		original[0].TempID = "original_d"
		original[1].TempID = "original_l"
		original[1].Values["document"] = planningRef("delivery_documents", "original_d")
		// Both nullable package and agreement snapshots are exactly null.
		original[1].Values["package"] = nil
		back := deliveryProbeNoSources(ids, "SYN-SAME-TX-RETURN", "delivery_confirmed", "salesReturn", "2.000", planningRef("delivery_lines", "original_l"))
		back[1].Values["package"] = nil
		result := f.submit(t, planningPlan(f, append(original, back...)...))
		line := result.NewIDs["delivery_lines"]["l"]
		if got := planningField(t, f, "delivery_lines", line, "net_amount"); got != nil {
			t.Fatal("null money replaced", got)
		}
		deliveryProbeNativeReject(t, f, "delivery_lines", line, mutation.OperationUpdate, map[string]any{"quantity": "3.000"}, "parent_frozen")
		// Single-table Apply checks incoming restrict relations first. The native
		// plan boundary stages reciprocal edges before its parentFreeze check.
		deliveryProbeNativeReject(t, f, "delivery_lines", line, mutation.OperationDelete, nil, "mutation.relation.restricted")
		deliveryProbeNativePlanDeleteFrozen(t, f, "delivery_lines", line)
		binding := f.model.Bindings["delivery_lines"]
		note := createSchemaProductField(t, f.pb, binding.TableID, v2.LogicalText, "退回用户备注", "reversal-user-note")
		if err := deliveryProbeNative(t, f, "delivery_lines", line, mutation.OperationUpdate, map[string]any{note.FieldID: "SYN-RETURN-NOTE"}); err != nil {
			t.Fatal(err)
		}
		table, err := schemaexecution.Describe(t.Context(), f.pb, binding.TableID)
		if err != nil {
			t.Fatal(err)
		}
		field, ok := table.Field(note.FieldID)
		if !ok {
			t.Fatal("extension field missing")
		}
		record, err := f.pb.FindRecordById(table.PhysicalName, line)
		if err != nil || record.GetString(field.Identity.PhysicalName) != "SYN-RETURN-NOTE" {
			t.Fatal("extension not persisted", err)
		}
		t.Log("native confirmed return user extension persisted after both rejected deletion boundaries")
	})
	t.Run("normal real oversupply twelve with only ten allocated remains legal", func(t *testing.T) {
		f, ids := deliveryProbeSeed(t)
		body := deliveryProbeBody(ids, "SYN-REAL-12-ALLOCATED-10", "delivery_confirmed", "normal", "12.000", nil)
		body[2].Values["quantity"] = "10.000"
		result := f.submit(t, planningPlan(f, body...))
		if got := planningField(t, f, "delivery_lines", result.NewIDs["delivery_lines"]["l"], "quantity"); got != "12.000" {
			t.Fatal("actual truncated", got)
		}
		if got := planningField(t, f, "delivery_sources", result.NewIDs["delivery_sources"]["s"], "quantity"); got != "10.000" {
			t.Fatal("allocation changed", got)
		}
	})
}

func TestPMVTDeliveryReversalAdmissionPreservesBadHistory(t *testing.T) {
	var formal transactionrules.Declaration
	f := planningAuthorityFixture(t, func(previous *transactionrules.Declaration) {
		formal = *previous
		// The fixture validates the formal profile first. Simulate its predecessor
		// by removing exactly one reversal rule, retaining every other rule.
		previous.Version--
		previous.Rules = nil
		for _, rule := range formal.Rules {
			if rule.ID == "delivery_return_capacity" {
				if rule.Kind != "reversalBalance" || rule.Entity != "delivery_lines" {
					t.Fatal("unexpected delivery return capacity declaration")
				}
				continue
			}
			previous.Rules = append(previous.Rules, rule)
		}
		if len(previous.Rules) != len(formal.Rules)-1 {
			t.Fatal("expected exactly one delivery_return_capacity rule", len(formal.Rules), len(previous.Rules))
		}
	})
	seed := f.submit(t, planningPlan(f,
		planningCreate("projects", "p", map[string]any{"code": "SYN-LEGACY-INVALID"}),
		planningCreate("packages", "p", map[string]any{"code": "SYN-LEGACY-INVALID", "project": planningRef("projects", "p")}),
		planningCreate("materials", "m", map[string]any{"code": "SYN-LEGACY-INVALID", "unit": "件"}),
	)).NewIDs
	bad := f.submit(t, planningPlan(f, deliveryProbeNoSources(seed, "SYN-OLD-BAD-CONFIRMED", "delivery_confirmed", "salesReturn", "1.000", nil)...))
	// Installation/model upgrade has its own legitimate audit events. Compare
	// every business row and table revision, not the upgrade's audit bookkeeping.
	factsSnapshot := func() string {
		state := map[string]any{}
		for _, binding := range f.model.Bindings {
			table, err := schemaexecution.Describe(t.Context(), f.pb, binding.TableID)
			if err != nil {
				t.Fatal(err)
			}
			rows, err := f.pb.FindRecordsByFilter(table.PhysicalName, "", "id", 0, 0)
			if err != nil {
				t.Fatal(err)
			}
			images := []map[string]any{}
			for _, row := range rows {
				images = append(images, mutation.ProductRow(f.pb, table, row))
			}
			state[binding.TableID], state[binding.TableID+":revision"] = images, table.Snapshot.DataRevision
		}
		raw, err := json.Marshal(state)
		if err != nil {
			t.Fatal(err)
		}
		return string(raw)
	}
	before := factsSnapshot()
	err := f.configureUpgradedRules(t, formal)
	if err == nil || !strings.Contains(err.Error(), "transaction.reversal_invalid") {
		t.Fatalf("new rule admitted bad existing confirmed return: %v", err)
	}
	if factsSnapshot() != before {
		t.Fatal("rule registration silently changed business history")
	}
	if got := planningField(t, f, "delivery_documents", bad.NewIDs["delivery_documents"]["d"], "phase"); got != "delivery_confirmed" {
		t.Fatal("registration rewrote the bad history", got)
	}
}

// Read only declared core fields, but obtain each optimistic digest from the
// real full ProductRow. Native extension values never enter the plugin input.
func deliveryProbeCommandPlan(t *testing.T, f *transactionFixture, document, action, quantity string) transactionPlan {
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
	input, err := json.Marshal(map[string]any{"rows": rows, "documentId": document, "action": action, "quantity": quantity})
	if err != nil {
		t.Fatal(err)
	}
	node, root := os.Getenv("PMVT_NODE_EXECUTABLE"), os.Getenv("PMVT_PLUGIN_ROOT")
	if node == "" || root == "" {
		t.Fatal("run this formal command probe through tests/run-authority-probe.mjs")
	}
	command := exec.CommandContext(t.Context(), node, filepath.Join(root, "tests/delivery-edit-plan.mjs"))
	command.Dir, command.Stdin = root, bytes.NewReader(input)
	output, err := command.CombinedOutput()
	if err != nil {
		t.Fatalf("production command: %v: %s", err, output)
	}
	var plan transactionPlan
	if err := json.Unmarshal(output, &plan); err != nil {
		t.Fatalf("production command plan: %v: %s", err, output)
	}
	return plan
}

func TestPMVTDeliveryStableDraftIdentity(t *testing.T) {
	f, ids := deliveryProbeSeed(t)
	normal := f.submit(t, planningPlan(f, deliveryProbeBody(ids, "SYN-STABLE-N", "delivery_draft", "normal", "10.000", nil)...))
	normalDoc, normalLine, normalSource := normal.NewIDs["delivery_documents"]["d"], normal.NewIDs["delivery_lines"]["l"], normal.NewIDs["delivery_sources"]["s"]
	back := f.submit(t, planningPlan(f, deliveryProbeNoSources(ids, "SYN-STABLE-R", "delivery_draft", "salesReturn", "2.000", normalLine)...))
	extensionIDs := map[string]string{}
	for _, entity := range []string{"delivery_lines", "delivery_sources"} {
		field := createSchemaProductField(t, f.pb, f.model.Bindings[entity].TableID, v2.LogicalText, "用户交付扩展", "stable-"+entity)
		extensionIDs[entity] = field.FieldID
		id := normalLine
		if entity == "delivery_sources" {
			id = normalSource
		}
		if err := deliveryProbeNative(t, f, entity, id, mutation.OperationUpdate, map[string]any{field.FieldID: "SYN-EXT-" + entity}); err != nil {
			t.Fatal(err)
		}
	}
	if err := deliveryProbeNative(t, f, "delivery_documents", normalDoc, mutation.OperationUpdate, map[string]any{"note": "SYN-NATIVE-HEAD-NOTE"}); err != nil {
		t.Fatal(err)
	}
	if err := deliveryProbeNative(t, f, "materials", ids["materials"]["m"], mutation.OperationUpdate, map[string]any{"unit": "箱"}); err != nil {
		t.Fatal(err)
	}
	for _, action := range []string{"update", "confirm"} {
		plan := deliveryProbeCommandPlan(t, f, normalDoc, action, "8.000")
		for _, op := range plan.Operations {
			if (op.Entity == "delivery_lines" || op.Entity == "delivery_sources") && op.Kind != "update" {
				t.Fatal("ordinary edit recreated its rows", op)
			}
		}
		f.submit(t, plan)
		for _, entity := range []string{"delivery_lines", "delivery_sources"} {
			binding := f.model.Bindings[entity]
			table, err := schemaexecution.Describe(t.Context(), f.pb, binding.TableID)
			if err != nil {
				t.Fatal(err)
			}
			field, ok := table.Field(extensionIDs[entity])
			if !ok {
				t.Fatal("extension disappeared")
			}
			id := normalLine
			if entity == "delivery_sources" {
				id = normalSource
			}
			record, err := f.pb.FindRecordById(table.PhysicalName, id)
			if err != nil || record.GetString(field.Identity.PhysicalName) != "SYN-EXT-"+entity {
				t.Fatal("canonical record or native extension lost", action, entity, err)
			}
			if got := planningField(t, f, entity, id, "quantity"); got != "8.000" {
				t.Fatal("quantity not applied", got)
			}
		}
		if got := planningField(t, f, "delivery_documents", normalDoc, "note"); got != "SYN-NATIVE-HEAD-NOTE" {
			t.Fatal("head note lost", got)
		}
		if got := planningField(t, f, "delivery_lines", normalLine, "unit"); got != "件" {
			t.Fatal("saved line unit followed changed material master data", action, got)
		}
		if got := planningField(t, f, "delivery_lines", back.NewIDs["delivery_lines"]["l"], "original_line"); got != normalLine {
			t.Fatal("return reference changed", got)
		}
	}
	f.submit(t, deliveryProbeCommandPlan(t, f, back.NewIDs["delivery_documents"]["d"], "confirm", "2.000"))
	if got := planningField(t, f, "delivery_documents", back.NewIDs["delivery_documents"]["d"], "phase"); got != "delivery_confirmed" {
		t.Fatal("return could not confirm after original", got)
	}
	deliveryProbeNativeReject(t, f, "delivery_lines", normalLine, mutation.OperationUpdate, map[string]any{"quantity": "9.000"}, "parent_frozen")
}
