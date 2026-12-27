import { baselineManifest, historicalSource } from "../helpers/baselines.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { qualificationProfiles, validateDeclarations, assertCompleteBindings, assertRetainedBindings, verifySource } from "./qualification.mjs";
import { writePluginTree } from "./qualification-source.mjs";
const old = baselineManifest("0.2.0");
// Historical profiles use their formal candidate, never the evolving Task6 tree.
const planningCandidate = baselineManifest(qualificationProfiles.planning.candidateVersion);
const candidate = baselineManifest("0.4.0");

test("qualification keeps every old logical declaration and independent raw quantity format", () => {
  assert.doesNotThrow(() => validateDeclarations(old, planningCandidate));
  for (const fault of ["old field", "old rule", "raw decimal", "model version", "rules budget"]) {
    const broken = structuredClone(planningCandidate);
    if (fault === "old field") broken.permissions.model.entities[0].fields[0].type = "number";
    if (fault === "old rule") broken.permissions.transactions.rules.shift();
    if (fault === "raw decimal") broken.permissions.transactions.decimals.push({ entity: "package_materials", field: "quantity", storage: "decimalText", scale: 2, digits: 18 });
    if (fault === "model version") broken.permissions.model.version = 1;
    if (fault === "rules budget") broken.permissions.transactions.rules.push(...Array.from({ length: 193 - broken.permissions.transactions.rules.length }, (_, i) => ({ id: "extra_" + i })));
    assert.throws(() => validateDeclarations(old, broken), assert.AssertionError, fault);
  }
});

const model = candidate.permissions.model;
function stateFor() {
  return { status: "completed", model, bindings: Object.fromEntries(model.entities.map(entity => [entity.key, {
    tableId: "tbl_" + entity.key,
    fields: Object.fromEntries(entity.fields.map(field => [field.key, "fld_" + entity.key + "_" + field.key])),
  }])) };
}
test("full-model acceptance rejects incomplete fields, repeated identities and mismatched versions", () => {
  assert.doesNotThrow(() => assertCompleteBindings(model, stateFor()));
  for (const fault of ["field", "entity", "shared table", "shared field", "version"]) {
    const state = stateFor();
    if (fault === "field") delete state.bindings.projects.fields.owner;
    if (fault === "entity") delete state.bindings.delivery_plan_logical_items;
    if (fault === "shared table") state.bindings.projects.tableId = state.bindings.parties.tableId;
    if (fault === "shared field") state.bindings.projects.fields.owner = state.bindings.projects.fields.name;
    if (fault === "version") state.model = { ...model, version: 1 };
    assert.throws(() => assertCompleteBindings(model, state), assert.AssertionError, fault);
  }
});
test("upgrading may add bindings while every old canonical field remains immutable", () => {
  const before = stateFor().bindings, after = structuredClone(before);
  after.projects.fields.new_field = "fld_new";
  after.new_entity = { tableId: "tbl_new", fields: { name: "fld_name" } };
  assert.doesNotThrow(() => assertRetainedBindings(before, after));
  after.projects.fields.owner = "fld_replacement";
  assert.throws(() => assertRetainedBindings(before, after), /Old canonical field changed/);
  after.projects.fields.owner = before.projects.fields.owner;
  after.projects.tableId = "tbl_replacement";
  assert.throws(() => assertRetainedBindings(before, after), /Old canonical table changed/);
});

test("Task5 qualification independently upgrades the committed 30-table/128-rule source without changing old contracts", () => {
  const deliveryOld = baselineManifest("0.3.0");
  assert.doesNotThrow(() => validateDeclarations(deliveryOld, candidate, "delivery"));
  const loosened = structuredClone(candidate);
  loosened.permissions.transactions.decimals.find(decimal => decimal.entity === "delivery_plan_items" && decimal.field === "quantity").sign = "nonnegative";
  assert.throws(() => validateDeclarations(deliveryOld, loosened, "delivery"), assert.AssertionError);
  assert.throws(() => validateDeclarations(old, candidate, "delivery"), assert.AssertionError);
});

test("invoice alone permits 65 decimal declarations and requires the exact 0.4/model3 baseline", () => {
  // Synthetic declarations test profile dispatch only; they are not formal package or Host evidence.
  const next = structuredClone(candidate);
  next.version = "0.5.0"; next.permissions.model.version = 4;
  next.permissions.transactions.version = 6;
  while (next.permissions.model.entities.length < 40) next.permissions.model.entities.push({ key: "invoice_fixture_" + next.permissions.model.entities.length, fields: [], operations: [] });
  while (next.permissions.transactions.rules.length < 192) next.permissions.transactions.rules.push({ id: "invoice_fixture_rule_" + next.permissions.transactions.rules.length });
  while (next.permissions.transactions.decimals.length < 65) next.permissions.transactions.decimals.push({ entity: "invoice_fixture", field: "field_" + next.permissions.transactions.decimals.length });
  assert.equal(qualificationProfiles.invoice.version, "0.4.0");
  assert.doesNotThrow(() => validateDeclarations(candidate, next, "invoice"));
  for (const fault of ["version", "model", "entities", "decimals", "rules version", "rules", "missing rule", "old field", "old rule"]) {
    const broken = structuredClone(next);
    if (fault === "version") broken.version = "0.6.0";
    if (fault === "model") broken.permissions.model.version = 5;
    if (fault === "entities") broken.permissions.model.entities.pop();
    if (fault === "decimals") broken.permissions.transactions.decimals.push({ entity: "extra", field: "extra" });
    if (fault === "rules version") broken.permissions.transactions.version = 5;
    if (fault === "rules") broken.permissions.transactions.rules.push({ id: "extra" });
    if (fault === "missing rule") broken.permissions.transactions.rules.pop();
    if (fault === "old field") broken.permissions.model.entities[0].fields[0].type = "number";
    if (fault === "old rule") broken.permissions.transactions.rules.shift();
    assert.throws(() => validateDeclarations(candidate, broken, "invoice"), assert.AssertionError, fault);
  }
  assert.throws(() => validateDeclarations(old, next, "invoice"), assert.AssertionError);
  assert.throws(() => validateDeclarations(candidate, next, "delivery"), assert.AssertionError);
  const legacy = structuredClone(candidate);
  while (legacy.permissions.transactions.decimals.length < 65) legacy.permissions.transactions.decimals.push({ entity: "extra", field: "field_" + legacy.permissions.transactions.decimals.length });
  const previous = baselineManifest(qualificationProfiles.delivery.version);
  assert.throws(() => validateDeclarations(previous, legacy, "delivery"), assert.AssertionError);
});
test("Task7 从完整开票版本升级，保留所有旧规则并单独绑定受控原件", async () => {
  const base = baselineManifest(qualificationProfiles.reports.version);
  const current = baselineManifest(qualificationProfiles.reports.candidateVersion);
  validateDeclarations(base, current, "reports");
  assert.equal(qualificationProfiles.invoice.candidateVersion, qualificationProfiles.reports.version);
  const edition = current.permissions.model.entities.find(entity => entity.key === "report_editions");
  const file = edition.fields.find(item => item.key === "archive_file");
  assert.equal(file.type, "file");
  const rules = current.permissions.transactions.rules;
  assert.deepEqual(rules.find(rule => rule.id === "budget_estimate_unique").fields, ["profile","kind","month","scope_key"]);
  for (const [child, parent] of [["budget_estimates","budget_profiles"],["report_parts","report_editions"]]) {
    const guard = rules.find(rule => rule.entity === child && rule.kind === "parentFreeze");
    assert.deepEqual(guard.frozenStates, ["frozen"]);
    assert.equal(guard.parentPath[0].target, parent);
  }
});

test("正式插件源码按原始字节准备和验证，中文路径和跨批次文件均可回读", async t => {
  const repo = await fs.mkdtemp(path.join(await fs.realpath(tmpdir()), "pmvt-qualification-source-"));
  t.after(() => fs.rm(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
  git("init", "--quiet");
  const binary = Buffer.from([0, 10, 13, 255, 128, 254, 10]);
  const files = new Map([
    ["manifest.json", Buffer.from(JSON.stringify(baselineManifest("0.2.0")) + "\n")],
    ["合成 说明.txt", Buffer.from("第一行\r\n第二行")],
    ["empty.bin", Buffer.alloc(0)],
    ["分组/原件.bin", binary], ["分组/副本.bin", binary],
    ["large.bin", Buffer.alloc(8 << 20, 255)],
  ]);
  for (const [name, bytes] of files) {
    const source = path.join(repo, "plugin", name);
    await fs.mkdir(path.dirname(source), { recursive: true });
    await fs.writeFile(source, bytes);
  }
  git("-c", "core.autocrlf=false", "add", "--", "plugin");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "fixture");
  const commit = git("rev-parse", "HEAD");
  const config = path.join(repo, "local.json");
  await fs.writeFile(config, JSON.stringify({repo, commits: {"0.2.0": commit, "0.3.0": commit}}));
  assert.deepEqual(historicalSource("0.2.0", config), {repo, commit});
  assert.throws(() => historicalSource("0.3.0", config), /历史声明与 0.3.0 不一致/);
  assert.throws(() => historicalSource("0.4.0", config), /缺少 0.4.0 的历史提交/);
  const copy = path.join(repo, "copy");
  writePluginTree(repo, commit, copy);
  for (const [name, bytes] of files) assert.deepEqual(await fs.readFile(path.join(copy, name)), bytes, name);
  await verifySource(repo, copy, commit);
  await fs.writeFile(path.join(copy, "分组", "原件.bin"), Buffer.from([1, ...binary.subarray(1)]));
  await assert.rejects(verifySource(repo, copy, commit), /Source differs from its committed provenance: 分组\/原件\.bin/);
});

test("总览升级保留正式报表模型，绑定计数单位和一次性异常历史", async () => {
  const base = baselineManifest(qualificationProfiles.overview.version);
  const current = JSON.parse(await fs.readFile(new URL("../../plugin/manifest.json", import.meta.url), "utf8"));
  validateDeclarations(base, current, "overview");
  const {model, transactions} = current.permissions;
  assert.equal(model.entities.find(entity => entity.key === "column_batches").fields.find(field => field.key === "count_unit").type, "text");
  const guards = transactions.rules.filter(rule => rule.entity === "followup_cases");
  assert.deepEqual(guards.find(rule => rule.kind === "unique").fields, ["case_key"]);
  assert.ok(guards.find(rule => rule.id === "followup_case_origin").fields.includes("source_id"));
  assert.ok(guards.find(rule => rule.id === "followup_case_closed").fields.includes("outcome"));
});
