package app

import (
	"errors"
	"testing"

	"github.com/vibetable/vibetable/sidecar/internal/mutation"
	"github.com/vibetable/vibetable/sidecar/internal/schemaexecution"
)

// 用正式完整声明和一次真实事务建立冻结头与分段，再核验后续操作的原子拒绝。
func TestPMVTReportsEditionAndBudgetFreeze(t *testing.T) {
	f := planningAuthorityFixture(t)
	type values = map[string]any
	ids := f.submit(t, planningPlan(f,
		planningCreate("projects", "project", values{"code": "SYN-REPORT-PROJECT"}),
		planningCreate("budget_profiles", "profile", values{"state": "frozen", "version_key": "SYN-PROFILE", "revision": 1, "label": "合成预算", "basis": "manualEstimate", "currency": "CNY", "display_unit": "major", "tax_basis": "exclusive", "month": "2026-12", "cutoff": "2026-12-31"}),
		planningCreate("budget_estimates", "estimate", values{"profile": planningRef("budget_profiles", "profile"), "project": planningRef("projects", "project"), "kind": "periodCost", "scope_key": "synthetic-range", "month": "2026-12", "currency": "CNY", "period_minor": "123", "unit_cost": nil, "basis": "演示报价"}),
		planningCreate("report_editions", "edition", values{"state": "frozen", "template": "T06", "template_version": "T06.1", "data_version": "synthetic-v1", "title": "合成报表", "cutoff": "2026-12-31", "artifact_id": "synthetic-output", "part_count": 1}),
		planningCreate("report_parts", "part", values{"edition": planningRef("report_editions", "edition"), "position": 1, "payload": "合成快照"}),
	)).NewIDs
	// 安装信任下由已登记的冻结规则拒绝。不能把其它拒绝（如容量不足）记作原件保护。
	assertFrozen := func(action string, try func() error) {
		t.Helper()
		before := transactionBusinessSnapshot(t, f)
		err := try()
		var rejected *mutation.ProductError
		if !errors.As(err, &rejected) || rejected.Code != "transaction.parent_frozen" {
			t.Fatalf("%s expected transaction.parent_frozen, got %v", action, err)
		}
		if transactionBusinessSnapshot(t, f) != before {
			t.Fatalf("%s changed business rows, revisions, audit or outbox", action)
		}
		t.Log(action, rejected.Code, "unchanged")
	}
	for _, check := range []struct {
		entity, key, field string
		changed            any
	}{
		{"budget_estimates", "estimate", "basis", "替换报价"}, {"report_parts", "part", "payload", "替换版本"},
	} {
		id := ids[check.entity][check.key]
		assertFrozen("plugin update "+check.entity, func() error {
			_, err := planningSubmit(f, planningPlan(f, deliveryProbeUpdate(t, f, check.entity, id, "update", values{check.field: check.changed})))
			return err
		})
		assertFrozen("native update "+check.entity, func() error {
			return deliveryProbeNative(t, f, check.entity, id, mutation.OperationUpdate, values{check.field: check.changed})
		})
	}
	assertFrozen("append to frozen edition", func() error {
		_, err := planningSubmit(f, planningPlan(f, planningCreate("report_parts", "extra", values{"edition": ids["report_editions"]["edition"], "position": 2, "payload": "追加"})))
		return err
	})
	assertFrozen("native append to frozen edition", func() error {
		binding := f.model.Bindings["report_parts"]
		table, err := schemaexecution.Describe(t.Context(), f.pb, binding.TableID)
		if err != nil {
			t.Fatal(err)
		}
		id := "syntheticpart02"
		_, err = f.kernel.Apply(t.Context(), mutation.Request{
			ContractVersion: mutation.ContractVersion, TableID: binding.TableID, SchemaRevision: table.Snapshot.SchemaRevision,
			RequestID: "SYN-NATIVE-PART", IdempotencyKey: "SYN-NATIVE-PART", Actor: mutation.Actor{Type: "user", ID: "local-user"},
			Operations: []mutation.Operation{{Kind: mutation.OperationInsert, RecordID: &id, Values: values{
				binding.Fields["edition"]: ids["report_editions"]["edition"], binding.Fields["position"]: 2, binding.Fields["payload"]: "追加",
			}}},
		})
		return err
	})
	assertFrozen("create project and replace frozen part", func() error {
		_, err := planningSubmit(f, planningPlan(f,
			planningCreate("projects", "next", values{"code": "SYN-NEXT-PROJECT"}),
			deliveryProbeUpdate(t, f, "report_parts", ids["report_parts"]["part"], "update", values{"payload": "替换版本"}),
		))
		return err
	})
	// 单独提交同一项目应成功，排除原事务因新项目本身非法而失败。
	f.submit(t, planningPlan(f, planningCreate("projects", "next", values{"code": "SYN-NEXT-PROJECT"})))
	if got := planningField(t, f, "budget_estimates", ids["budget_estimates"]["estimate"], "basis"); got != "演示报价" {
		t.Fatalf("persisted frozen estimate changed: %v", got)
	}
	if got := planningField(t, f, "report_parts", ids["report_parts"]["part"], "payload"); got != "合成快照" {
		t.Fatalf("persisted frozen part changed: %v", got)
	}
}

// 两个窗口对下一月同一修订号分别预览。先确认者胜出，另一个请求不能留下部分预计。
func TestPMVTReportsNextMonthConflict(t *testing.T) {
	f := planningAuthorityFixture(t)
	type values = map[string]any
	project := f.submit(t, planningPlan(f, planningCreate("projects", "p", values{"code": "QA83-P"}))).NewIDs["projects"]["p"]
	plan := func(month, label, cutoff, amount string) transactionPlan {
		return planningPlan(f,
			planningCreate("budget_profiles", "profile", values{
				"state": "frozen", "version_key": "budget-" + month + "-r1", "revision": 1, "label": label,
				"basis": "manualEstimate", "tax_basis": "exclusive", "currency": "CNY", "display_unit": "major",
				"month": month, "cutoff": cutoff,
			}),
			planningCreate("budget_estimates", "estimate_0", values{
				"profile": planningRef("budget_profiles", "profile"), "project": project, "kind": "periodSales",
				"scope_key": "project:" + project, "month": month, "currency": "CNY",
				"period_minor": amount, "unit_cost": nil, "basis": label + "合成依据",
			}),
		)
	}
	original := f.submit(t, plan("2026-12", "上月", "2026-12-31", "9000")).NewIDs
	next := plan("2027-01", "次月草稿", "2027-01-04", "10345")
	prepared, err := f.call("transaction.preview", values{"plan": next})
	if err != nil {
		t.Fatal(err)
	}
	winner := f.submit(t, plan("2027-01", "已确认次月", "2027-01-04", "10100")).NewIDs
	before := transactionBusinessSnapshot(t, f)
	if _, err = f.call("transaction.commit", values{"requestId": prepared.(transactionPreview).RequestID}); err == nil {
		t.Fatal("a second request wrote the same month and revision")
	}
	if transactionBusinessSnapshot(t, f) != before {
		t.Fatal("losing preview changed budget history or left an estimate")
	}
	planningReject(t, f, next, "unique_violation")
	for id, want := range map[string]string{
		original["budget_estimates"]["estimate_0"]: "上月合成依据",
		winner["budget_estimates"]["estimate_0"]:   "已确认次月合成依据",
	} {
		if got := planningField(t, f, "budget_estimates", id, "basis"); got != want {
			t.Fatalf("expected %s, got %v", want, got)
		}
	}
}
