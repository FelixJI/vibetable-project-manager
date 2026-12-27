package app

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"

	"github.com/vibetable/vibetable/sidecar/internal/mutation"
	"github.com/vibetable/vibetable/sidecar/internal/pluginmodel"
	"github.com/vibetable/vibetable/sidecar/internal/pluginstore"
	"github.com/vibetable/vibetable/sidecar/internal/queryschema"
	"github.com/vibetable/vibetable/sidecar/internal/schemaexecution"
	"github.com/vibetable/vibetable/sidecar/internal/transactionrules"
)

// 从插件实际的文本检查与计划生产入口取得完整计划。不能用合成宿主替代唯一规则和提交。
func materialBatchPlan(t *testing.T, seventh string, history map[string]map[string]any) transactionPlan {
	t.Helper()
	executable, root := os.Getenv("PMVT_NODE_EXECUTABLE"), os.Getenv("PMVT_PLUGIN_ROOT")
	if executable == "" || root == "" {
		t.Fatal("use tests/run-authority-probe.mjs --planning")
	}
	command := exec.CommandContext(t.Context(), executable, "--input-type=module", "--eval", `
import { readFileSync } from "node:fs";
const history = Object.entries(JSON.parse(readFileSync(0, "utf8")) ?? {}).map(([id, values]) => ({id, values}));
import {materialList} from "./tests/helpers/material-list.mjs";
const { text } = materialList(process.argv[1]);
import assert from "node:assert/strict";
import {checkMaterialList, materialListPlan} from "./plugin/src/material-list.ts";
import {checkMaterialCapacity} from "./plugin/src/material-capacity.ts";
import {MODEL_DECLARATION} from "./plugin/src/domain/binding.ts";
const tables = Object.fromEntries(MODEL_DECLARATION.entities.map(({key}) => [key, []]));
tables.materials = history;
const plan = materialListPlan(checkMaterialList(text, history));
checkMaterialCapacity(tables, plan);
if (history.length === 4500) {
  const excess = Array.from({length:600}, (_, i) => ["NEW-" + (i+1), "批量配件", "", "件"].join("\t")).join("\n");
  const tooMany = materialListPlan(checkMaterialList(excess, history));
  assert.equal(tooMany.operations.length, 600);
  assert.throws(() => checkMaterialCapacity(tables, tooMany), /物料清单.*10200 行/);
}
process.stdout.write(JSON.stringify(plan));
`, seventh)
	encoded, err := json.Marshal(history)
	if err != nil {
		t.Fatal(err)
	}
	command.Stdin = bytes.NewReader(encoded)
	command.Dir = root
	var stderr bytes.Buffer
	command.Stderr = &stderr
	output, err := command.Output()
	if err != nil {
		t.Fatalf("material plan: %v: %s", err, stderr.String())
	}
	var plan transactionPlan
	if err := json.Unmarshal(output, &plan); err != nil {
		t.Fatalf("material plan: %v: %s", err, output)
	}
	if len(plan.Operations) != 30 || plan.Operations[6].Values["code"] != seventh || plan.Operations[29].Values["code"] != "7" {
		t.Fatal("unexpected batch, order or code")
	}
	return plan
}

func TestPMVTMaterialBatch(t *testing.T) {
	f := planningAuthorityFixture(t)
	type values = map[string]any
	plan := materialBatchPlan(t, "0007", nil)
	prepared, err := f.call("transaction.preview", values{"plan": plan})
	if err != nil {
		t.Fatal(err)
	}
	losing := prepared.(transactionPreview)
	if len(losing.NewIDs["materials"]) != 30 || len(losing.Plan.Operations) != 30 {
		t.Fatal("preview did not cover the complete batch")
	}
	winner := f.submit(t, planningPlan(f, planningCreate("materials", "single", values{"code": "0007", "name": "已建合成配件", "unit": "套"}))).NewIDs["materials"]["single"]
	baseline := transactionBusinessSnapshot(t, f)
	if _, err = f.call("transaction.commit", values{"requestId": losing.RequestID}); err == nil || !strings.Contains(err.Error(), "unique_violation") {
		t.Fatalf("expected duplicate code rejection on commit: %v", err)
	}
	if transactionBusinessSnapshot(t, f) != baseline {
		t.Fatal("conflict changed business state")
	}
	t.Log("after preview, another material claimed 0007. No part of the losing batch persisted:", err)
	planningReject(t, f, plan, "unique_violation")
	registration := transactionrules.Registration{WorkspaceID: f.workspace, PluginID: f.input.PluginID, InstallationID: f.input.InstallationID, Declaration: f.declaration, Bindings: f.model.Bindings}
	history, err := registration.Read(t.Context(), f.pb)
	if err != nil || len(history["materials"]) != 1 || history["materials"][winner]["code"] != "0007" {
		t.Fatalf("missing the first writer when reviewing the corrected list: %v", err)
	}
	corrected := materialBatchPlan(t, "0007-B", history["materials"])
	applied := f.submit(t, corrected)
	if applied.RequestID == losing.RequestID || applied.Status != "applied" || applied.Receipt.ChangeSetID == "" || len(applied.Receipt.Rows) != 30 || len(applied.NewIDs["materials"]) != 30 {
		t.Fatal("expected one applied receipt covering all thirty materials")
	}
	if planningField(t, f, "materials", winner, "name") != "已建合成配件" {
		t.Fatal("prior material changed")
	}
	seen := map[string]bool{}
	for _, op := range corrected.Operations {
		id := applied.NewIDs["materials"][op.TempID]
		if id == "" || id == winner || seen[id] {
			t.Fatal("invalid new identity", op.TempID)
		}
		seen[id] = true
		for _, key := range []string{"code", "name", "unit", "spec"} {
			if got := planningField(t, f, "materials", id, key); got != op.Values[key] {
				t.Fatalf("row %s %s: expected %#v, got %#v", op.TempID, key, op.Values[key], got)
			}
		}
	}
	beforeStatus := transactionBusinessSnapshot(t, f)
	status, err := f.call("transaction.status", values{"requestId": applied.RequestID})
	if err != nil || !reflect.DeepEqual(applied, status) || transactionBusinessSnapshot(t, f) != beforeStatus {
		t.Fatalf("status must recover original receipt without writing again: %v", err)
	}
	t.Log("one request, 30 distinct new materials, pre-existing 0007 preserved, original receipt recovered")
}

// 已有历史只在合成夹具里分批建。用户的一份清单必须始终是一次提交。
func TestPMVTMaterialBatchCapacity(t *testing.T) {
	f := planningAuthorityFixture(t)
	type values = map[string]any
	for offset := 0; offset < 4500; offset += 900 {
		batch := make([]transactionOperation, 900)
		for i := range batch {
			code := fmt.Sprintf("QA-%06d", offset+i+1)
			batch[i] = planningCreate("materials", fmt.Sprintf("m_%d", i+1),
				values{"code": code, "name": "合成配件 " + code, "unit": "件", "spec": nil})
		}
		saved := f.submit(t, planningPlan(f, batch...))
		if len(saved.Receipt.Rows) != 900 || len(saved.NewIDs["materials"]) != 900 {
			t.Fatal("failed to prepare history")
		}
	}
	registration := transactionrules.Registration{WorkspaceID: f.workspace, PluginID: f.input.PluginID, InstallationID: f.input.InstallationID, Declaration: f.declaration, Bindings: f.model.Bindings}
	all, err := registration.Read(t.Context(), f.pb)
	if err != nil {
		t.Fatal(err)
	}
	history := all["materials"]
	if len(history) != 4500 {
		t.Fatal("incomplete registered material history", len(history))
	}
	for _, values := range history {
		if len(values) != 1 || values["code"] == nil {
			t.Fatal("capacity must cover the fields read by the registered rules")
		}
	}
	saved := f.submit(t, materialBatchPlan(t, "0007", history))
	if len(saved.Receipt.Rows) != 30 || len(saved.NewIDs["materials"]) != 30 {
		t.Fatal("expected one complete batch of 30")
	}
	project := f.submit(t, planningPlan(f, planningCreate("projects", "next", values{"code": "QA-P", "name": "建档后项目"})))
	after, err := registration.Read(t.Context(), f.pb)
	if err != nil || len(after["materials"]) != 4530 || len(after["projects"]) != 1 || len(project.NewIDs["projects"]) != 1 {
		t.Fatalf("ordinary follow-up write failed: %v", err)
	}
	t.Log("4500 prior materials, 600 blocked at preflight, 30 in one application, next project saved")
}

// 用真实原子事务写入合成历史，验证普通快照达到容量上限后分页仍能收齐物料。
func TestPMVTLargeWorkspace(t *testing.T) {
	f := planningAuthorityFixture(t)
	s, err := queryschema.New(f.pb.DataDir())
	if err != nil {
		t.Fatal(err)
	}
	query := versionsFixture{pb: f.pb, workspace: f.workspace, source: s, input: f.input}
	binding := f.model.Bindings["materials"]
	fields := []string{"id"}
	for _, id := range binding.Fields {
		fields = append(fields, id)
	}
	if len(fields) != 15 {
		t.Fatal("ensure this matches all non-file material fields")
	}
	sort.Strings(fields[1:])
	type values = map[string]any
	req := pluginQueryRequest{Contract: "vibetable.plugin-query.v2", Collection: binding.TableID, Fields: fields}
	sources := []pluginVersionsSource{{Collection: binding.TableID, Fields: fields}}
	version := func() pluginDatasetVersion {
		b, c := query.call(t, f.pb, versionsRequest(sources, nil))
		if c != "" {
			t.Fatal(c)
		}
		return versionsOf(t, b, binding.TableID)
	}
	var previous pluginDatasetVersion
	saved := map[string]string{}
	total := 0
	for _, amount := range []int{900, 900, 900, 900, 900, 30} {
		ops := make([]transactionOperation, amount)
		for i := range ops {
			code := fmt.Sprintf("QA-%06d", total+i+1)
			ops[i] = planningCreate("materials", fmt.Sprintf("m_%d", i+1), values{"code": code, "name": "合成配件 " + code, "spec": nil, "unit": "件"})
		}
		r := f.submit(t, planningPlan(f, ops...))
		if r.Status != "applied" || len(r.NewIDs["materials"]) != amount || len(r.Receipt.Rows) != amount {
			t.Fatal("not all items saved")
		}
		for i := range ops {
			code := fmt.Sprintf("QA-%06d", total+i+1)
			id := r.NewIDs["materials"][fmt.Sprintf("m_%d", i+1)]
			if id == "" {
				t.Fatalf("missing saved id for %s", code)
			}
			saved[code] = id
		}
		total += amount
		if total != 900 && total != 4500 && total != 4530 {
			continue
		}
		if _, code := query.snapshot(t, f.pb, "snapshot.open", snapshotRequest(req)); code != "plugin_snapshot_limit" {
			t.Fatalf("%d records: expected snapshot limit, got %q", total, code)
		}
		before := version()
		if total > 900 && reflect.DeepEqual(previous, before) {
			t.Fatal("insert did not advance the vector")
		}
		items, guards := query.legacyQuery(t, f.pb, req, 200)
		after := version()
		if !reflect.DeepEqual(before, after) || len(items) != total || len(guards) != total {
			t.Fatalf("unexpected page count or version at %d", total)
		}
		seen := map[string]bool{}
		for _, item := range items {
			row := item.(map[string]any)
			code := row[binding.Fields["code"]].(string)
			id := row["id"].(string)
			for _, field := range fields {
				if _, ok := row[field]; !ok {
					t.Fatalf("missing returned field %s for %s", field, code)
				}
			}
			if id == "" || id != saved[code] || len(row) != len(fields) || guards[id] == nil || seen[code] || row[binding.Fields["name"]] != "合成配件 "+code || row[binding.Fields["unit"]] != "件" || row[binding.Fields["spec"]] != nil {
				t.Fatalf("inconsistent projection at %s", code)
			}
			seen[code] = true
		}
		for i := 1; i <= total; i++ {
			if !seen[fmt.Sprintf("QA-%06d", i)] {
				t.Fatalf("missing item %d", i)
			}
		}
		t.Logf("total=%d full fields=%d rows=%d guards=%d, snapshot limit and consistent version across pages of up to 200", total, len(fields), len(items), len(guards))
		previous = after
	}
}

// The overlay shares the host's tracked PocketBase fixture, never an existing workspace.
func planningAuthorityFixture(t *testing.T, beforeInstall ...func(*transactionrules.Declaration)) *transactionFixture {
	t.Helper()
	raw, err := os.ReadFile(os.Getenv("PMVT_PLANNING_MANIFEST"))
	if err != nil {
		t.Fatal(err)
	}
	var manifest struct {
		Version     string `json:"version"`
		Permissions struct {
			Model        json.RawMessage `json:"model"`
			Transactions json.RawMessage `json:"transactions"`
		} `json:"permissions"`
	}
	if err := json.Unmarshal(raw, &manifest); err != nil {
		t.Fatal(err)
	}
	model, err := pluginmodel.Decode(manifest.Permissions.Model)
	if err != nil {
		t.Fatalf("formal model admission: %v", err)
	}
	declaration, err := transactionrules.Decode(manifest.Permissions.Transactions)
	if err != nil {
		t.Fatalf("formal transaction admission: %v", err)
	}
	if model.ModelID != "pmvt_project_manager" || !((manifest.Version == "0.4.0" && model.Version == 3 && len(model.Entities) == 33 && len(declaration.Decimals) == 40) || (manifest.Version == "0.5.0" && model.Version == 4 && len(model.Entities) == 40 && len(declaration.Decimals) == 65) || (manifest.Version == "0.6.0" && model.Version == 5 && len(model.Entities) == 44 && len(declaration.Decimals) == 67 && len(declaration.Rules) == 202) || (manifest.Version == "0.7.0" && model.Version == 6 && len(model.Entities) == 45 && len(declaration.Decimals) == 67 && len(declaration.Rules) == 205)) {
		t.Fatal("probe requires formal 0.4/model3/33/40-decimal or 0.5/model4/40/65-decimal or 0.6/model5/44/67-decimal or 0.7/model6/45/67-decimal declarations")
	}
	// A migration probe may explicitly seed a synthetic previous registration;
	// every ordinary probe installs the unmodified formal declaration.
	transactionWire := manifest.Permissions.Transactions
	for _, transform := range beforeInstall {
		transform(&declaration)
	}
	if len(beforeInstall) > 0 {
		transactionWire, err = json.Marshal(declaration)
		if err != nil {
			t.Fatal(err)
		}
	}

	pb, workspace, input, domain := modelFixture(t)
	if filepath.Dir(pb.DataDir()) != filepath.Dir(t.TempDir()) {
		t.Fatal("refusing PocketBase outside this test's temporary directory")
	}
	store := pluginstore.New(pb, workspace)
	raw, err = store.GetInstallation(t.Context(), input.ProjectKey, input.PluginID)
	if err != nil {
		t.Fatal(err)
	}
	var installation map[string]any
	if err := json.Unmarshal(raw, &installation); err != nil {
		t.Fatal(err)
	}
	permissions := installation["manifest"].(map[string]any)["permissions"].(map[string]any)
	permissions["model"], permissions["transactions"] = model, transactionWire
	previous := input.InstallationRevision
	input.InstallationRevision++
	installation["revision"] = input.InstallationRevision
	raw, err = json.Marshal(installation)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.SaveInstallation(t.Context(), raw, &previous); err != nil {
		t.Fatal(err)
	}
	preview, err := modelCall(t, pb, workspace, input, domain, "model.preview", modelPreviewRequest{Mode: "create"})
	if err != nil {
		t.Fatal(err)
	}
	completed, err := modelCall(t, pb, workspace, input, domain, "model.commit", map[string]any{"requestId": preview.(modelPreview).RequestID})
	if err != nil {
		t.Fatal(err)
	}
	f := &transactionFixture{pb: pb, workspace: workspace, input: input, model: completed.(pluginmodel.State), domain: domain,
		kernel: mutation.New(pb, mutation.MetadataSchemaSource{}), epoch: 1, declaration: declaration}
	if _, err := f.call("transaction.configure", map[string]any{"declaration": transactionWire}); err != nil {
		t.Fatal(err)
	}
	return f
}

func planningRef(entity, key string) any { return map[string]any{"entity": entity, "tempId": key} }
func planningCreate(entity, key string, values map[string]any) transactionOperation {
	return transactionOperation{Entity: entity, Kind: "create", TempID: key, Values: values}
}
func planningPlan(f *transactionFixture, operations ...transactionOperation) transactionPlan {
	return transactionPlan{Contract: "vibetable.transaction-plan.v1", ModelID: f.declaration.ModelID, Operations: operations}
}
func planningSubmit(f *transactionFixture, plan transactionPlan) (any, error) {
	preview, err := f.call("transaction.preview", map[string]any{"plan": plan})
	if err != nil {
		return nil, err
	}
	return f.call("transaction.commit", map[string]any{"requestId": preview.(transactionPreview).RequestID})
}
func planningField(t *testing.T, f *transactionFixture, entity, id, key string) any {
	t.Helper()
	binding := f.model.Bindings[entity]
	table, err := schemaexecution.Describe(t.Context(), f.pb, binding.TableID)
	if err != nil {
		t.Fatal(err)
	}
	field, ok := table.Field(binding.Fields[key])
	if !ok {
		t.Fatal("missing field", entity, key)
	}
	record, err := f.pb.FindRecordById(table.PhysicalName, id)
	if err != nil {
		t.Fatal(err)
	}
	return mutation.ProductRow(f.pb, table, record)[field.Identity.PhysicalName]
}
func planningReject(t *testing.T, f *transactionFixture, plan transactionPlan, code string) {
	t.Helper()
	before := transactionBusinessSnapshot(t, f)
	_, err := planningSubmit(f, plan)
	if err == nil || !strings.Contains(err.Error(), code) {
		t.Fatalf("want %s rejection, got %v", code, err)
	}
	if after := transactionBusinessSnapshot(t, f); before != after {
		t.Fatal("rejected transaction changed actual business rows, revisions or delivery history")
	}
	t.Log("atomic rejection; persisted business facts unchanged:", err)
}

func TestPMVTPlanningSources(t *testing.T) {
	f := planningAuthorityFixture(t)
	type values = map[string]any
	seed := planningPlan(f)
	add := func(entity, key string, v values) {
		seed.Operations = append(seed.Operations, planningCreate(entity, key, v))
	}
	add("projects", "project", values{"code": "SYN-PROJECT"})
	add("packages", "package", values{"code": "SYN-PACKAGE", "project": planningRef("projects", "project")})
	for _, key := range []string{"material", "other_material"} {
		add("materials", key, values{"code": "SYN-" + key, "unit": "件"})
	}
	add("package_materials", "draft", values{"package": planningRef("packages", "package"), "material": planningRef("materials", "material"), "note": "SYN-DRAFT"})
	for _, key := range []string{"from_draft", "direct_omitted", "direct_null", "other_material"} {
		material := "material"
		if key == "other_material" {
			material = key
		}
		v := values{"source_key": "SYN-" + key, "package": planningRef("packages", "package"), "material": planningRef("materials", material),
			"unit": "件", "quantity": "10.000", "unpriced_currency": "CNY", "confirmed": "1"}
		if key == "from_draft" {
			v["draft_source"] = planningRef("package_materials", "draft")
		}
		if key == "direct_null" {
			v["draft_source"] = nil
		}
		add("obligations", key, v)
	}
	for _, key := range []string{"independent", "specific"} {
		add("column_batches", key, values{"package": planningRef("packages", "package"), "label": "SYN-" + key})
		v := values{"package": planningRef("packages", "package"), "material": planningRef("materials", "material"),
			"column_batch": planningRef("column_batches", key), "unit_quantity": "1.000", "reason": "SYN-EXCEPTION", "confirmed": "1"}
		if key == "specific" {
			v["obligation"] = planningRef("obligations", "from_draft")
		}
		add("obligation_exceptions", key, v)
	}
	for index, quota := range []struct{ scheme, item, use, quantity string }{
		{"quota", "item", "use", "1.000"},
		{"alternate", "alternate_item", "alternate_use", "1.000"},
		{"zero", "zero_item", "zero_use", "0.000"},
	} {
		add("quota_schemes", quota.scheme, values{"code": "SYN-" + quota.scheme, "name": "合成定额", "version": 1, "status": "published", "expected_items": "1"})
		add("quota_items", quota.item, values{"scheme": planningRef("quota_schemes", quota.scheme), "material": planningRef("materials", "material"), "unit_quantity": quota.quantity, "confirmed": "1"})
		add("batch_quota_uses", quota.use, values{"batch": planningRef("column_batches", "specific"), "quota_scheme": planningRef("quota_schemes", quota.scheme), "seq": index + 1, "confirmed": "1"})
	}
	ids := f.submit(t, seed).NewIDs

	t.Run("independent sources keep both optional draft relations empty", func(t *testing.T) {
		for _, key := range []string{"direct_omitted", "direct_null"} {
			value := planningField(t, f, "obligations", ids["obligations"][key], "draft_source")
			if value != nil {
				if text, ok := value.(string); !ok || text != "" {
					t.Fatalf("%s draft source persisted as %#v", key, value)
				}
			}
		}
		if ids["obligations"]["direct_omitted"] == ids["obligations"]["direct_null"] {
			t.Fatal("independent sources lost their identities")
		}
	})
	t.Run("renaming source key cannot reuse an already confirmed draft", func(t *testing.T) {
		plan := planningPlan(f,
			planningCreate("column_batches", "companion", values{"package": ids["packages"]["package"], "label": "SYN-MUST-ROLL-BACK"}),
			planningCreate("obligations", "reused", values{"source_key": "SYN-DIFFERENT-KEY", "package": ids["packages"]["package"], "material": ids["materials"]["material"],
				"unit": "件", "quantity": "1.000", "unpriced_currency": "CNY", "draft_source": ids["package_materials"]["draft"], "confirmed": "1"}))
		planningReject(t, f, plan, "reciprocal_cardinality")
	})
	for _, direction := range []string{"delivery", "invoice"} {
		for _, scenario := range []struct {
			name, exception, batch, obligation, failure string
			quotaUse, quotaItem                         string
		}{
			{name: "independent_valid", exception: "independent", batch: "independent", obligation: "direct_omitted"},
			{name: "specific_valid", exception: "specific", batch: "specific", obligation: "from_draft"},
			{name: "wrong_batch", exception: "specific", batch: "independent", obligation: "from_draft", failure: "same_target_violation"},
			{name: "wrong_material", exception: "specific", batch: "specific", obligation: "other_material", failure: "same_target_violation"},
			{name: "wrong_obligation", exception: "specific", batch: "specific", obligation: "direct_omitted", failure: "same_target_violation"},
			{name: "quota_and_exception", exception: "specific", batch: "specific", obligation: "from_draft", failure: "at_most_one_violation", quotaUse: "use", quotaItem: "item"},
			{name: "quota_valid", batch: "specific", obligation: "from_draft", quotaUse: "use", quotaItem: "item"},
			{name: "quota_zero_valid", batch: "specific", obligation: "from_draft", quotaUse: "zero_use", quotaItem: "zero_item"},
			{name: "direct_other_material_valid", batch: "specific", obligation: "other_material"},
			{name: "quota_wrong_material", batch: "specific", obligation: "other_material", quotaUse: "use", quotaItem: "item", failure: "same_target_violation"},
			{name: "quota_wrong_scheme", batch: "specific", obligation: "from_draft", quotaUse: "use", quotaItem: "alternate_item", failure: "same_target_violation"},
			{name: "orphan_quota_item", batch: "specific", obligation: "from_draft", quotaItem: "item", failure: "reference_violation"},
			{name: "orphan_quota_use", batch: "specific", obligation: "from_draft", quotaUse: "use", failure: "reference_violation"},
		} {
			t.Run(direction+"/"+scenario.name, func(t *testing.T) {
				series, version, logical, item := direction+"_series", direction+"_plan_versions", direction+"_plan_logical_items", direction+"_plan_items"
				source := values{"series": planningRef(series, "series"), "obligation": ids["obligations"][scenario.obligation],
					"column_batch": ids["column_batches"][scenario.batch], "confirmed": "1"}
				if scenario.exception != "" {
					source["exception"] = ids["obligation_exceptions"][scenario.exception]
				}
				if scenario.quotaUse != "" {
					source["quota_use"] = ids["batch_quota_uses"][scenario.quotaUse]
				}
				if scenario.quotaItem != "" {
					source["quota_item"] = ids["quota_items"][scenario.quotaItem]
				}
				plan := planningPlan(f,
					planningCreate(series, "series", values{"package": ids["packages"]["package"], "code": "SYN-" + scenario.name, "current_version": planningRef(version, "version")}),
					planningCreate(version, "version", values{"series": planningRef(series, "series"), "version": 1, "expected_items": "1", "confirmed": "1"}),
					planningCreate(logical, "logical", source),
					planningCreate(item, "item", values{"plan_version": planningRef(version, "version"), "logical_item": planningRef(logical, "logical"),
						"obligation": ids["obligations"][scenario.obligation], "share": 1, "quantity": "1.000", "confirmed": "1"}))
				if scenario.failure != "" {
					planningReject(t, f, plan, scenario.failure)
					return
				}
				created := f.submit(t, plan).NewIDs
				if created[item]["item"] == "" {
					t.Fatal("missing persisted schedule share")
				}
				if scenario.exception != "" {
					if got := planningField(t, f, logical, created[logical]["logical"], "exception"); got != ids["obligation_exceptions"][scenario.exception] {
						t.Fatalf("persisted exception = %v, want exact adopted exception", got)
					}
				}
				if scenario.quotaItem != "" {
					if got := planningField(t, f, logical, created[logical]["logical"], "quota_item"); got != ids["quota_items"][scenario.quotaItem] {
						t.Fatalf("persisted quota item = %v, want exact adopted material item", got)
					}
				}
			})
		}
	}
}
