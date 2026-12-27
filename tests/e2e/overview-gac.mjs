import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { awaitPreparedRequestId, logicalRows, physicalFields, quantityUnits } from "./delivery-flow.mjs";

import { verifyProjectPackages } from "./project-packages.mjs";

const START = "2026-12-25", END = "2027-01-03", AS_OF = "2026-12-31";
const COUNT_UNIT = "列";
const OBJECT_SECTION = "列批完成度（整列批）";
const DELIVERY_TREND = "交付趋势（按月）";
const REQUEST_SECTION = "开票申请剩余";

/** 逻辑字段（与 report-flow 同口径；列批 / 预算 / 定额为本流程补充） */
const fields = {
  projects: ["code"], parties: ["code"], agreements: ["code"], packages: ["code", "project"],
  materials: ["code", "unit"], column_batches: ["label", "group_id", "package", "count_unit"],
  quota_schemes: ["code", "name"], quota_items: ["scheme", "material", "unit_quantity", "confirmed"],
  batch_quota_uses: ["batch", "quota_scheme", "seq", "confirmed"],
  obligations: ["material", "quantity", "package", "unit"], obligation_exceptions: ["column_batch", "material", "unit_quantity"],
  delivery_documents: ["document_no", "phase", "date"], delivery_lines: ["document", "material", "quantity"],
  delivery_sources: ["owner_line", "obligation", "column_batch", "quantity", "instruction_source"],
  invoice_requests: ["request_no"], invoice_request_lines: ["request"], invoice_request_sources: ["request_line"],
  actual_invoices: ["invoice_no"], invoice_allocations: ["invoice_line", "covered_quantity"],
  standard_terms: ["package"], budget_profiles: ["label", "version_key", "revision", "state", "month"],
  budget_estimates: ["profile", "kind", "period_minor"],
};

/** 显示文本 → 规范十进制字符串（去千分位、去尾零；"10.00" ≡ "10"）。null/空/破折号 → null。 */
function decimal(text) {
  const value = String(text ?? "").replace(/[\s,，]/g, "");
  if (value === "" || value === "—" || value === "-" || value === "无数据" || /未知/.test(value)) return null;
  if (!/^-?\d+(\.\d+)?$/.test(value)) throw new Error("Unexpected decimal display: " + JSON.stringify(text));
  const [whole, fraction = ""] = value.split(".");
  const trimmed = fraction.replace(/0+$/, "");
  return (whole + (trimmed ? "." + trimmed : "")).replace(/^(-?)0+(?=\d)/, "$1");
}

export async function verifyOverviewGac(context) {
  const { page, frame, owner, workspace, bindings, hostRead, observeTable, check, saveRecord, confirmTransaction, observed, capture } = context;
  for (const key of ["page", "frame", "owner", "workspace", "bindings", "hostRead", "observeTable", "check", "saveRecord", "confirmTransaction", "observed", "capture"])
    assert.ok(context[key], "verifyOverviewGac context requires " + key);
  assert.match(owner.runId, /^[a-f0-9]{32}$/);
  assert.equal(path.resolve(owner.runRoot), path.resolve(import.meta.dirname, "../../.ai-flow/runtime/e2e", owner.runId));
  const report = JSON.parse((await fs.readFile(path.join(owner.runRoot, "reports-seed.json"), "utf8")).replace(/^\uFEFF/, ""));
  assert.equal(report.runId, owner.runId, "reports-seed must come from this run");
  assert.equal(report.workspaceId, workspace.workspaceId, "reports-seed must come from this workspace");
  const ids = { ...report.ids };
  for (const key of ["project", "agreement", "pkg", "material", "obligation", "request", "firstProfile", "nextProfile"])
    assert.ok(ids[key], "reports-seed ids missing: " + key);

  const at = id => frame.locator("#" + id);
  const nav = section => frame.locator('[data-section="' + section + '"]').click();
  const shapes = {}, names = [], evidence = { runId: owner.runId, workspaceId: workspace.workspaceId, at: new Date().toISOString() };
  const named = async (name, action) => { names.push(name); await check(name, action); };

  // ── 授权读取（只读已绑定表；拒绝截断证据）────────────────────────────────────────────
  async function rows(entity) {
    const binding = bindings[entity];
    assert.ok(binding, "Complete overview model binding: " + entity);
    observeTable(binding.tableId);
    shapes[entity] ??= physicalFields(await hostRead("schema.getTable", { tableId: binding.tableId }), binding, fields[entity], entity);
    const reply = await hostRead("query.page", { tableId: binding.tableId, query: { filters: [], sorts: [], offset: 0, limit: 100 } });
    assert.ok(reply.rows.length < 100, "Refusing truncated overview evidence: " + entity);
    return logicalRows(reply.rows, shapes[entity], entity);
  }
  const only = (items, what) => { assert.equal(items.length, 1, "One authoritative " + what); return items[0]; };
  const find = async (entity, match) => only((await rows(entity)).filter(match), entity);

  // ── 原生写入：点击 → 等待待核验请求 → 原生确认 → 等真实回执 ─────────────────────────────
  async function commit(button, { returnToProjects = true, overview = false } = {}) {
    await at(button).click();
    const requestId = await awaitPreparedRequestId(frame);
    const marker = Date.now();
    await confirmTransaction(false, { returnToProjects, overviewRefresh: overview });
    const applied = await observed(reply => reply.result?.requestId === requestId && reply.result.status === "applied", marker);
    assert.equal(applied.workspaceId, workspace.workspaceId);
    assert.equal(applied.receipt.status, "applied");
    assert.ok(applied.receipt.changeSetId);
    if (overview) await nav("overview");
    return applied;
  }
  async function section(name, ready) {
    await nav(name);
    await at(ready + ":not([disabled])").waitFor({ state: "visible", timeout: 120000 });
  }
  async function fill(prefix, values) {
    for (const [field, value] of Object.entries(values)) await at(prefix + field).fill(value);
  }
  async function newMaster(entity, key, values) {
    await saveRecord(entity, values);
    return (await find(entity, item => item[key] === values[key])).id;
  }

  // ── 总览读取（只读真实 DOM）──────────────────────────────────────────────────────────
  const metricCard = (key, unit) => at("ov-metrics").locator(`li[data-metric="${key}"][data-unit="${unit}"]`);
  async function metric(key, unit) {
    const card = metricCard(key, unit);
    await card.waitFor({ state: "visible", timeout: 60000 });
    const [state, number, unitText] = await card.evaluate(el => [el.dataset.state, el.querySelector(".ov-metric-number")?.textContent ?? "", el.querySelector(".ov-metric-unit")?.textContent ?? ""]);
    assert.equal(unitText, unit, `metric ${key} must display its own unit`);
    return { state, value: decimal(number), text: number, card };
  }
  const sectionDetails = title => at("ov-sections").locator(`details[data-ov-section="${title}"]`);
  async function sectionRows(title) {
    const details = sectionDetails(title);
    await details.waitFor({ state: "attached", timeout: 60000 });
    return details.locator("table tbody tr").evaluateAll(trs => trs.map(tr => [...tr.children].slice(0, -1).map(td => td.textContent.trim())));
  }
  async function overviewFilters({ pkg, budget = "" } = {}) {
    await nav("overview");
    await frame.locator('#workspace[aria-busy="false"]').waitFor({ state:"attached",timeout:180000 });
    await at("ov-project").selectOption(ids.project);
    await at("ov-package").selectOption(pkg);
    if (await at("ov-material").count()) await at("ov-material").selectOption("");
    await at("ov-period-start").fill(START);
    await at("ov-period-end").fill(END);
    await at("ov-as-of").fill(AS_OF);
    if (budget) await at("ov-budget").selectOption(budget);
    await at("ov-metrics").locator("li[data-metric]").first().waitFor({ timeout: 60000 });
  }
  const traceEntities = async () => (await at("ov-trace-rows").locator("tr").evaluateAll(trs => trs.map(tr => tr.dataset.entity))).sort();

  // ════════════════════════════════════════════════════════════════════════════════════
  // AC1：T04 计划 / 指令、T05 实票 + 分配、T06 预算 —— 同口径实际值按固定样本对账
  // ════════════════════════════════════════════════════════════════════════════════════
  await named("AC1·T04 计划/指令/实际按固定样本对账：实际 3、计划 12、待发 9（件）", async () => {
    await overviewFilters({ pkg: ids.pkg });
    const expected = { "delivery.actual": "3", "delivery.plan": "12", "delivery.pending": "9" };
    for (const [key, value] of Object.entries(expected)) {
      const card = await metric(key, "件");
      assert.equal(card.state, "value", `${key} must be a determined value (null ≠ 0)`);
      assert.equal(card.value, value, key);
      await card.card.locator("button[data-ov-action='trace']").click();
      const entities = await traceEntities();
      assert.ok(entities.includes("delivery_sources") || entities.includes("delivery_plan_items"), key + " trace must cite delivery facts");
      evidence[key] = { value: card.value, entities };
    }
    // 趋势按月：2026-12 仅实际 3；2027-01 计划 12 = 未承接 6（A01 4 + 101 2）+ 指令未执行 3
    const trend = Object.fromEntries((await sectionRows(DELIVERY_TREND)).map(cells => [cells[0] + "|" + cells[1], cells.slice(2).map(decimal)]));
    assert.deepEqual(trend["2026-12|件"], ["3", "0", "0", "0"]);
    assert.deepEqual(trend["2027-01|件"], ["0", "12", "6", "3"]);
    evidence.deliveryTrend = trend;
  });

  await named("AC1·T05 实票与分配：蓝 10 / 红 0 / 净 10 / 票面未分配 0（CNY），欠开与申请剩余同口径", async () => {
    const expected = { "invoice.blue": "10", "invoice.red": "0", "invoice.net": "10", "invoice.unassigned": "0" };
    for (const [key, value] of Object.entries(expected)) {
      const card = await metric(key, "CNY");
      assert.equal(card.value, value, key);
      // 红 0 / 未分配 0 是“确定为 0”，不是“未知”也不是“空”
      assert.equal(card.state, value === "0" ? "zero" : "value", key + " state");
      await card.card.locator("button[data-ov-action='trace']").click();
      const entities = await traceEntities();
      assert.ok(entities.includes("actual_invoices") && entities.includes("invoice_allocations"), key + " trace must cite actual invoice + allocation");
      evidence[key] = { value: card.value, state: card.state, entities };
    }
    const request = only((await sectionRows(REQUEST_SECTION)).filter(cells => cells[3] === "QA7-REQUEST"), "QA7-REQUEST remainder row");
    // 剩余数量 = 申请 1 − 已执行 1 = 0；票已分配 1，欠开数量必须为 0 而不是未知
    // 列序：项目 合同 包件 申请号 方向 状态 行序 物料 单位 申请数量 已执行 已关闭 剩余数量 剩余含税 币种 说明
    assert.equal(decimal(request[9]), "1", "QA7-REQUEST requested quantity");
    assert.equal(decimal(request[10]), "1", "QA7-REQUEST executed quantity");
    assert.equal(decimal(request[12]), "0", "QA7-REQUEST remaining quantity");
    const pendingQuantity = await metric("invoice.pendingQuantity", "件");
    assert.equal(pendingQuantity.state, "zero");
    assert.equal(pendingQuantity.value, "0");
    // 金额口径与数量口径一致：卡片的欠开金额必须等于申请剩余行的“剩余含税”（同为确定值或同为未知，不混）
    const pendingAmount = await metric("invoice.pending", "CNY");
    const rowAmount = decimal(request[13]);
    assert.equal(pendingAmount.value, rowAmount, "invoice.pending must equal the request row's remaining gross");
    assert.equal(pendingAmount.state === "unknown", rowAmount === null, "amount unknown ⇔ row unknown (null ≠ 0)");
    evidence.requestRow = request;
    evidence.invoicePending = { amount: pendingAmount.value, state: pendingAmount.state };
  });

  await named("AC1·T06 预算同口径实际值：甲 rev1 销售 90/成本 50，乙 rev2 销售 100/成本 50", async () => {
    await overviewFilters({ pkg: "" });
    const options = await at("ov-budget").locator("option").evaluateAll(list => list.map(option => option.value));
    for (const id of [ids.firstProfile, ids.nextProfile]) assert.ok(options.includes(id), "ov-budget must offer frozen profile " + id);
    const read = async profile => {
      await at("ov-budget").selectOption(profile);
      await at("ov-metrics").locator(`li[data-metric="budget.sales"]`).waitFor({ timeout: 60000 });
      const sales = await metric("budget.sales", "CNY"), cost = await metric("budget.cost", "CNY");
      const detail = await at("ov-budget-detail").innerText();
      return { sales, cost, detail };
    };
    const first = await read(ids.firstProfile);
    assert.equal(first.sales.state, "value"); assert.equal(first.sales.value, "90");
    assert.equal(first.cost.state, "value"); assert.equal(first.cost.value, "50");
    assert.match(first.detail, /QA7预算甲/); assert.match(first.detail, /修订号\s*1/);
    const next = await read(ids.nextProfile);
    assert.equal(next.sales.value, "100", "rev2 sales must follow the selected frozen version");
    assert.equal(next.cost.value, "50");
    assert.match(next.detail, /QA7预算乙/); assert.match(next.detail, /修订号\s*2/);
    // 来源必须追溯到冻结预算的估算行，而不是报表版本或前端缓存
    await next.sales.card.locator("button[data-ov-action='trace'], button[data-ov-action='drill']").first().click();
    const entities = await traceEntities();
    assert.ok(entities.includes("budget_estimates"), "budget.sales trace must cite budget_estimates: " + entities.join(","));
    assert.ok(!entities.includes("report_editions"), "预算指标不得依赖报表版本");
    evidence.budgetEntities = entities;
    evidence.budget = { first: { sales: first.sales.value, cost: first.cost.value }, next: { sales: next.sales.value, cost: next.cost.value } };
  });

  // ════════════════════════════════════════════════════════════════════════════════════
  // AC2：原生界面建两列（count_unit='列'），每列均需 A+B，各仅交齐一种 → 整列完整 0 / 部分 2
  //   A = QA7-A（复用），B = QA8-B（新建）；新包件 QA8-PKG2（同项目、同合同），避免 QA7-PKG 的松散来源污染
  // ════════════════════════════════════════════════════════════════════════════════════
  await named("AC2·原生建档：包件 QA8-PKG2、物料 QA8-B、义务 A/B 各 2 件、定额 QA8-Q（A 1/列 + B 1/列）", async () => {
    await nav("projects");
    ids.pkg2 = await verifyProjectPackages(context, ids);
    await saveRecord("package_agreement_bindings", { package: ids.pkg2, agreement: ids.agreement, bound_date: "2026-01-01" });
    ids.materialB = await newMaster("materials", "code", { code: "QA8-B", name: "合成配件乙", spec: "合成图号乙", unit: "件" });
    // 义务（确认来源）：A、B 各 2 件，归属 QA8-PKG2
    await section("planning", "planning-fields");

    const obligations = {};
    for (const [key, material, code] of [["A", ids.material, "QA8-OBL-A"], ["B", ids.materialB, "QA8-OBL-B"]]) {
      await section("planning", "planning-fields");
      await at("planning-view").selectOption("source");
      await at("planning-package").selectOption(ids.pkg2);
      await at("source-material").selectOption(material);
      await at("source-currency").selectOption("CNY");
      await fill("source-", { code, quantity: "2", note: "合成义务 " + key });
      obligations[key] = (await commit("source-confirm")).newIds.obligations.obligation;
    }
    for (const [key, material] of [["A", ids.material], ["B", ids.materialB]]) {
      const row = await find("obligations", item => item.id === obligations[key]);
      assert.equal(row.material, material); assert.equal(quantityUnits(row.quantity), 2000n); assert.equal(row.package, ids.pkg2, "obligation must belong to QA8-PKG2");
    }
    // 定额方案 QA8-Q：A 每列 1，B 每列 1
    await section("planning", "planning-fields");
    await at("planning-view").selectOption("quota");
    await at("quota-existing").selectOption("");
    await fill("quota-", { code: "QA8-Q", name: "合成定额 AB" });
    for (const material of [ids.material, ids.materialB]) {
      await at("quota-material").selectOption(material);
      await at("quota-quantity").fill("1");
      await at("quota-add").click();
    }
    await at("quota-lines").locator("tr").nth(1).waitFor();
    const quota = (await commit("quota-publish")).newIds.quota_schemes;
    ids.scheme = quota.scheme;
    const items = (await rows("quota_items")).filter(item => item.scheme === ids.scheme);
    assert.deepEqual(items.map(item => [item.material, quantityUnits(item.unit_quantity), item.confirmed]).sort(), [[ids.material, 1000n, "1"], [ids.materialB, 1000n, "1"]].sort());
    ids.obligationA = obligations.A; ids.obligationB = obligations.B;
    evidence.ac2Seed = { pkg2: ids.pkg2, materialB: ids.materialB, scheme: ids.scheme, obligations };
  });

  await named("AC2·原生界面建两列 C01/C02，计数单位明确为“列”，均选用定额 QA8-Q", async () => {
    await section("planning", "planning-fields");
    await at("planning-view").selectOption("batch");
    await at("planning-package").selectOption(ids.pkg2);
    await at("batch-edit").selectOption("");
    await at("batch-range").fill("C01–C02");
    // 契约 C2：计数单位必须由原生界面明确选择，而不是从 group_id 推断
    assert.equal(await at("batch-unit").count(), 1, "DOM 契约 C2 缺失：列批编辑器没有 #batch-unit（列/批/辆），AC2 无法原生明确 count_unit");
    await at("batch-unit").selectOption({ label: COUNT_UNIT });
    await at("batch-quota").selectOption(ids.scheme);
    await at("batch-preview").filter({ hasText: "C01" }).waitFor();
    await commit("batch-create");
    const batches = (await rows("column_batches")).filter(row => row.package === ids.pkg2);
    assert.deepEqual(batches.map(row => row.label).sort(), ["C01", "C02"]);
    for (const row of batches) {
      assert.equal(row.count_unit, COUNT_UNIT, `列批 ${row.label} 的 count_unit 必须来自宿主授权记录`);
      const use = only((await rows("batch_quota_uses")).filter(item => item.batch === row.id), "quota use of " + row.label);
      assert.equal(use.quota_scheme, ids.scheme); assert.equal(use.confirmed, "1");
    }
    ids.columnA = batches.find(row => row.label === "C01").id;
    ids.columnB = batches.find(row => row.label === "C02").id;
    evidence.ac2Columns = { C01: ids.columnA, C02: ids.columnB, count_unit: COUNT_UNIT };
  });

  await named("AC2·原生交付：C01 仅交齐 A、C02 仅交齐 B（来源显式归属列批）", async () => {
    // 每个来源绑定自己的列批。
    await section("delivery", "delivery-fields");
    assert.equal(await at("source-batch-filter").count(), 1, "DOM 契约 C3 缺失：交付来源区没有 #source-batch-filter，无法原生把已确认来源归属到列批；所有来源将成“未显式归属”→ 完成度未知");
    for (const [key, batch, material, obligation, no] of [["A", "columnA", "material", "obligationA", "QA8-ACT-A"], ["B", "columnB", "materialB", "obligationB", "QA8-ACT-B"]]) {
      await section("delivery", "delivery-fields");
      await at("delivery-view").selectOption("editor");
      await at("delivery-mode").selectOption("register");
      await at("delivery-package").selectOption(ids.pkg2);
      await at("document-no").fill(no);
      await at("actual-date").fill(AS_OF);
      await at("line-material").selectOption(ids[material]);
      await at("line-purpose").selectOption("normal");
      await at("line-currency").selectOption("CNY");
      await at("line-tax").selectOption("exclusive");
      await fill("line-", { quantity: "1", price: "10", rate: "0" });
      await at("line-add").click();
      await at("source-obligation-filter").selectOption(ids[obligation]);
      await at("source-plan-filter").selectOption("");
      await at("source-batch-filter").selectOption(ids[batch]);
      await at("source-quantity-filter").fill("1");
      await at("source-add").click();
      await commit("delivery-confirm");
      const doc = await find("delivery_documents", row => row.document_no === no && row.phase === "delivery_confirmed");
      const line = await find("delivery_lines", row => row.document === doc.id);
      const source = await find("delivery_sources", row => row.owner_line === line.id);
      assert.equal(source.column_batch, ids[batch], `${no} 的来源必须显式归属 ${key === "A" ? "C01" : "C02"}`);
      assert.equal(source.obligation, ids[obligation]); assert.equal(quantityUnits(source.quantity), 1000n);
    }
    evidence.ac2Deliveries = { A: ids.columnA, B: ids.columnB };
  });

  await named("AC2·整列批对象：完整 0 / 部分 2 / 未知 0（计数单位：列），C01 与 C02 各 1 完整 + 1 部分", async () => {
    await overviewFilters({ pkg: ids.pkg2 });
    const complete = await metric("delivery.completion.complete", COUNT_UNIT);
    const partial = await metric("delivery.completion.partial", COUNT_UNIT);
    const unknown = await metric("delivery.completion.unknown", COUNT_UNIT);
    assert.equal(complete.state, "zero"); assert.equal(complete.value, "0", "整列完整必须为 0：两列各缺一种物料");
    assert.equal(partial.state, "value"); assert.equal(partial.value, "2", "整列部分必须为 2");
    assert.equal(unknown.state, "zero"); assert.equal(unknown.value, "0", "不得出现未知：来源已显式归属、定额已确认、单位一致");
    await partial.card.locator("button[data-ov-action='drill']").click();
    const objects = await sectionRows(OBJECT_SECTION);
    assert.equal(objects.length, 2, "整列批对象表必须恰好两行（按包件筛选，不混入 QA7-PKG 的 A01/101）");
    for (const cells of objects) {
      assert.equal(cells[4], COUNT_UNIT, "计数单位列必须显示“列”");
      assert.equal(decimal(cells[5]), "2", "物料（项）= A + B");
      assert.equal(decimal(cells[6]), "1", "完整（项）= 1");
      assert.equal(decimal(cells[7]), "1", "部分（项）= 1");
      assert.equal(decimal(cells[8]), "0", "未知（项）= 0");
      assert.equal(cells[9], "部分");
    }
    assert.deepEqual(objects.map(cells => cells[3]).sort(), ["C01", "C02"]);
    assert.ok(objects.every(cells => /尚无已交净量/.test(cells[10]) && /已交 ≥ 应交定额/.test(cells[10])), "每列必须同时体现一种已交齐、一种未交齐");
    // 计数单位不互相合计：“批”“辆”“未标明单位”维度均不得出现这两列
    for (const unit of ["批", "辆"]) {
      if (await metricCard("delivery.completion.partial", unit).count()) assert.equal((await metric("delivery.completion.partial", unit)).value, "0", unit + " 维度不得混入列");
    }
    evidence.ac2 = { complete: complete.value, partial: partial.value, unknown: unknown.value, objects };
  });

  // ════════════════════════════════════════════════════════════════════════════════════
  // AC4：同一包件补验收后 5 阶段；保函替代仅名义；不同包件基数不重复
  // ════════════════════════════════════════════════════════════════════════════════════
  await named("AC4·QA7-PKG 补录验收日期后条款阶段仍为 5 阶段（10/40/30/10/10）且保函替代仅名义", async () => {
    await overviewFilters({ pkg: ids.pkg });
    const before = await capture({ standard_terms: bindings.standard_terms, actual_invoices: bindings.actual_invoices });
    const entry = at("ov-terms-list").locator(`[data-ov-package="${ids.pkg}"]`);
    await entry.locator("select[data-ov-terms]").selectOption("standard_terms:" + ids.terms);
    const warranty = entry.locator("dt").filter({ hasText: /^质保到期$/ }).locator("xpath=following-sibling::dd[1]");
    assert.match(await warranty.innerText(), /验收事实缺失/);
    await at("ov-ms-package").selectOption(ids.pkg);
    await at("ov-ms-kind").selectOption("acceptance");
    await at("ov-ms-date").fill(AS_OF);
    await at("ov-ms-evidence").fill("QA8-合成验收单");
    await commit("ov-ms-save", {returnToProjects:false, overview:true});
    const pkgRows = await capture({ packages: bindings.packages });
    const physical = pkgRows.packages.fields.find(item => item.identity.fieldId === bindings.packages.fields.acceptance_evidence)?.identity.physicalName;
    assert.ok(physical, "packages.acceptance_evidence binding");
    assert.equal(pkgRows.packages.rows.find(item => item.id === ids.pkg)?.cells[physical]?.value, "QA8-合成验收单");
    // 条款阶段表（契约 C4）
    await entry.waitFor({ timeout: 60000 });
    await entry.locator(`select[data-ov-terms]`).selectOption("standard_terms:" + ids.terms);
    assert.equal(await warranty.innerText(), "2027-12-31");
    const stages = entry.locator(".ov-stage-table tbody tr[data-stage]");
    await stages.first().waitFor({ timeout: 60000 });
    const table = await stages.evaluateAll(trs => trs.map(tr => ({ stage: tr.dataset.stage, nominal: tr.dataset.nominal === "true", cells: [...tr.children].map(td => td.textContent.trim()) })));
    assert.equal(table.length, 5, "同一包件条款必须呈现 5 个阶段");
    assert.deepEqual(table.map(row => Number(row.cells[1])), [10, 40, 30, 10, 10], "阶段比例必须来自已确认条款，不因补验收而改写");
    assert.equal(table.filter(row => row.nominal).length, 1, "契约 C4：保函替代的阶段必须恰好 1 行且标记 data-nominal（仅名义）");
    assert.match(table.find(row => row.nominal).cells.join(" "), /保函|名义/, "保函替代行必须写明仅名义，不计作现金阶段");
    assert.deepEqual(await capture({ standard_terms: bindings.standard_terms, actual_invoices: bindings.actual_invoices }), before, "补验收只写包件里程碑，不得改写条款与实票");
    // 只切换截至日。已记录的验收事实可回看，触发日到来前不得据此推算质保金。
    const nominalDue = entry.locator('.ov-stage-table tr[data-nominal="true"] td').nth(4);
    assert.equal(await nominalDue.innerText(), "2027-12-31");
    await at("ov-as-of").fill("2026-12-30");
    assert.match(await warranty.innerText(), /晚于截至日|截至日后|尚未发生/);
    assert.doesNotMatch(await warranty.innerText(), /2027-12-31/);
    assert.match(await entry.innerText(), /2026-12-31/);
    assert.equal(await nominalDue.innerText(), "—");
    assert.equal(await entry.locator("select[data-ov-terms]").inputValue(), "standard_terms:" + ids.terms);
    await at("ov-as-of").fill(AS_OF);
    assert.equal(await warranty.innerText(), "2027-12-31");
    assert.equal(await nominalDue.innerText(), "2027-12-31");
    assert.deepEqual(await capture({ packages: bindings.packages }), pkgRows);
    assert.equal(await at("transaction-identity").textContent(), "");
    evidence.ac4Cutoff = { accepted: AS_OF, before: "2026-12-30", warranty: await warranty.innerText() };
    evidence.ac4Stages = table;
  });

  await named("AC4·不同包件基数不重复：按包件筛选只呈现该包件自己的条款阶段", async () => {
    const read = async pkg => {
      await at("ov-package").selectOption(pkg);
      await at("ov-metrics").locator("li[data-metric]").first().waitFor({ timeout: 60000 });
      return at("ov-terms-list").locator("[data-ov-package]").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-ov-package")));
    };
    const forQa7 = await read(ids.pkg);
    assert.deepEqual(forQa7, [ids.pkg], "筛选 QA7-PKG 时条款跟进只能有 QA7-PKG 自己的阶段表");
    const forQa8 = await read(ids.pkg2);
    assert.ok(!forQa8.includes(ids.pkg), "QA7-PKG 的 5 阶段（基数 100）不得重复出现在其他包件下");
    for (const id of forQa8) assert.equal(id, ids.pkg2, "QA8-PKG2 无条款时不得借用他人基数");
    evidence.ac4Packages = { [ids.pkg]: forQa7, [ids.pkg2]: forQa8 };
  });

  await page.screenshot({ path: path.join(owner.runRoot, "overview-gac.png"), fullPage: true });
  return { status: "passed-overview-gac", checks: names, evidence };
}
