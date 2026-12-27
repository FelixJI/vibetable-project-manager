import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { startOverview } from "../../plugin/src/overview-panel.ts";
import { entityProjection } from "../../plugin/src/domain/projection.ts";
import { SNAPSHOT_OPEN_STAGE } from "../../plugin/src/snapshot-stage.ts";
import { MODEL_DECLARATION } from "../../plugin/src/domain/binding.ts";
import { FOLLOWUP_CATEGORY_LABELS, FOLLOWUP_MANUAL_CATEGORIES, FOLLOWUP_SOURCE_ENTITIES, followupReadEntities } from "../../plugin/src/followup-writes.ts";
import { describeCommitFailure, describeRefreshFailure } from "../../plugin/src/commit-outcome.ts";
import { OVERVIEW_COMPLETION_SECTION, OVERVIEW_DELIVERY_TREND_SECTION, OVERVIEW_INVOICE_TREND_SECTION, OVERVIEW_REQUEST_SECTION } from "../../plugin/src/overview-metrics.ts";
import { invoiceReadEntities } from "../../plugin/src/invoice-writes.ts";

/** 总览面板测试共用底座（合成工作区数据 + 宿主数据面仿真 + jsdom 挂载）：overview-panel / surface-lifecycle 等行为测试共用，断言不在这里做。 */
export const html = readFileSync(new URL("../../plugin/ui/index.html", import.meta.url), "utf8");
export const manifest = JSON.parse(readFileSync(new URL("../../plugin/manifest.json", import.meta.url), "utf8"));
export const modelEntities = manifest.permissions.model.entities;
export const row = (id, values) => ({ id, digest: "guard-" + id, values });
export const line = (doc, order, quantity, net, extra = {}) => row(`l_${doc}_${order}`, { document: doc, order, package: "pkg1", project: "proj1", material: "mat1", unit: "件", purpose: "normal", quantity, price_version: null, price_note: null, unit_price: net === null ? null : "10.2215", currency: "CNY", tax_basis: "exclusive", tax_rate: "0", net_amount: net, tax_amount: net === null ? null : "0", gross_amount: net, original_line: null, ...extra });
export const source = (owner, order, quantity, net) => row(`s_${owner}`, { owner_line: owner, order, obligation: "obl1", plan_item: "pli_1", column_batch: null, instruction_source: null, transferred_from: null, quantity, net_amount: net, tax_amount: "0", gross_amount: net });
export const document = (key, phase, no, date) => row(key, { phase, document_no: no, date, agreement: "agr1", note: null, closed_date: null, closed_reason: null, transferred_to: null, source_revision: 0 });
export const planItem = (key, logical, share, quantity, extra = {}) => row(key, { plan_version: "plv_1", logical_item: logical, obligation: "obl1", share, quantity, plan_date: "2026-01-31", confirmed: "1", ...extra });
export const stageRow = (terms, prefix) => ["prepayment|10.00|signing|30", "onDelivery|30.00|delivery|30", "acceptance|40.00|acceptance|60", "audit|10.00|audit|90", "warranty|10.00|warranty_end|0"]
  .map((spec, index) => { const [name, ratio, trigger, due_days] = spec.split("|"); return row(`${prefix}${index + 1}`, { terms, name, ratio, trigger, due_days, bank_guarantee: name === "warranty" }); });

/** 全合成底座：两个项目各一个包件；义务 15 件 = 计划 10 + 5；已确认交付行缺价且未分配来源；开票申请草稿；包件 pkg1 验收日期缺依据、记录交付副本与真实交付单不一致。 */
export function base() {
  return {
    ...Object.fromEntries(invoiceReadEntities.map(entity => [entity, []])),
    followup_cases: [],
    projects: [row("proj1", { code: "A", name: "合成项目", customer: "pty1", category: "标准" }), row("proj2", { code: "B", name: "另一项目", customer: "pty2", category: "标准" }), row("proj3", { code: "Z", name: "空项目", customer: "pty2", category: "标准" })],
    parties: [row("pty1", { code: "C", name: "合成客户", kind: "customer" }), row("pty2", { code: "D", name: "第二客户", kind: "customer" })],
    packages: [
      row("pkg1", { code: "P", name: "包件一", project: "proj1", acceptance_date: "2026-03-01", acceptance_evidence: null, audit_date: null, audit_evidence: null, explicit_start_date: null, explicit_start_evidence: null, delivery_date: "2026-02-01" }),
      row("pkg2", { code: "Q", name: "包件二", project: "proj2", acceptance_date: null, acceptance_evidence: null, audit_date: null, audit_evidence: null, explicit_start_date: null, explicit_start_evidence: null, delivery_date: null }),
    ],
    materials: [row("mat1", { code: "A", name: "配件", unit: "件" }), row("mat2", { code: "B", name: "电缆", unit: "米" })],
    package_materials: [row("pm1", { package: "pkg1", material: "mat1" }), row("pm2", { package: "pkg2", material: "mat2" })],
    obligations: [row("obl1", { package: "pkg1", material: "mat1", quantity: "15", unit: "件", source_key: "S1" }), row("obl2", { package: "pkg2", material: "mat2", quantity: "8", unit: "米", source_key: "S2", price_version: null, unpriced_currency: "CNY" })],
    agreements: [row("agr1", { code: "C", currency: "CNY", sign_date: "2026-01-01" })],
    package_agreement_bindings: [row("b1", { package: "pkg1", agreement: "agr1", state: "bound" }), row("b2", { package: "pkg2", agreement: "agr1", state: "bound" })],
    standard_terms: [
      row("t1", { package: "pkg1", currency: "CNY", base_amount: "600.00", total_ratio: "100.00", warranty_duration_value: "12", warranty_duration_unit: "month", warranty_start_rule: "acceptance", basis_reference: "agr1" }),
      row("t2", { package: "pkg2", currency: "CNY", base_amount: "400.00", total_ratio: "100.00", warranty_duration_value: null, warranty_duration_unit: null, warranty_start_rule: null, basis_reference: "agr1" }),
    ],
    standard_stages: [...stageRow("t1", "s"), ...stageRow("t2", "c")],
    special_terms: [], special_stages: [],
    column_batches: [],
    delivery_series: [row("s1", { package: "pkg1", current_version: "plv_1", code: "S1" })],
    delivery_plan_versions: [row("plv_1", { series: "s1", version: 1, confirmed: "1", expected_items: 2 })],
    delivery_plan_logical_items: [row("lg1", { series: "s1", obligation: "obl1" }), row("lg2", { series: "s1", obligation: "obl1" })],
    delivery_plan_items: [planItem("pli_1", "lg1", 1, "10", { plan_date: "2026-01-10" }), planItem("pli_2", "lg2", 1, "5")],
    delivery_documents: [document("ins", "instruction_open", "INS-1", "2026-01-05"), document("d2", "delivery_draft", "DRAFT-2", "2026-03-01"), document("dlv1", "delivery_confirmed", "DLV-1", "2026-02-10")],
    delivery_lines: [line("ins", 1, "10", "10222"), line("d2", 1, "5", null, { package: "pkg2", project: "proj2", material: "mat2" }), line("dlv1", 1, "5", null)],
    delivery_sources: [source("l_ins_1", 1, "10", "10222")],
    invoice_requests: [row("r1", { direction: "blue", request_no: "R1", date: "2026-01-20", currency: "CNY", status: "draft", project: "proj1", package: "pkg1", agreement: "agr1", customer_code: "C" })],
    invoice_request_lines: [row("rl1", { request: "r1", order: 1, basis: "quantity", quantity: "10", net_amount: null, tax_amount: null, gross_amount: null, currency: "CNY", material: "mat1", customer_material_code: "C-A", material_name: "配件", material_unit: "件", tax_basis: "exclusive", unit_price: null, inclusive_unit_price: null, tax_rate: null })],
  };
}

/** 计划页编制的开票计划行（与交付计划同构）：用于验证计划页实体的入口映射。 */
export function withInvoicePlan() {
  const data = base();
  data.invoice_series = [row("is1", { package: "pkg1", current_version: "ipv_1", code: "I1" })];
  data.invoice_plan_versions = [row("ipv_1", { series: "is1", version: 1, confirmed: "1", expected_items: 1 })];
  data.invoice_plan_logical_items = [row("ilg_1", { series: "is1", obligation: "obl1" })];
  data.invoice_plan_items = [row("ipl_1", { plan_version: "ipv_1", logical_item: "ilg_1", obligation: "obl1", share: 1, quantity: "10", plan_date: "2026-02-28", confirmed: "1" })];
  return data;
}

/** 跨年逾期反例：计划份额 pli_1（10 件）排期 2025-12-29，INS-1 开放指令 10 件（2025-12-25），ACT-8 已确认交付 8 件（2026-01-02）全部承接 INS-1 第 1 行；pli_2（5 件）仍在本期。
 *  期间 2026-01：实际 8 / 计划 5 / 待发 5——其中 2 件是指令行排期落在期前的逾期余量（不在本期 T04），余下 5 件是本期未承接份额。 */
export function crossYear() {
  const data = base();
  data.delivery_plan_items[0].values.plan_date = "2025-12-29";
  data.delivery_documents[0].values.date = "2025-12-25";
  data.delivery_documents[2] = document("dlv1", "delivery_confirmed", "ACT-8", "2026-01-02");
  data.delivery_lines[2] = line("dlv1", 1, "8", "8177");
  const taken = source("l_dlv1_1", 1, "8", "8177");
  taken.values.instruction_source = "s_l_ins_1";
  data.delivery_sources.push(taken);
  return data;
}

/** 合同级（仅合同、无包件）来源。两个合同都跨两个项目（agr1 → pkg1 / pkg2，agr2 → pkg4 / pkg3）：不能把合同当成唯一项目。
 *  合同级开票申请草稿：agr1 / agr2 各一条（无项目快照）；另各一条自带项目快照（proj1）的，用于验证项目 + 合同联合筛选看来源合同；
 *  agr2 的无行交付草稿；未归属申请（无项目 / 无包件 / 无合同，以及只有项目快照但没有合同）；以及跟进后冻结为无项目 / 无包件、或带项目快照的案件
 *  （来源申请已确认，不再派生，只靠冻结来源归属）。 */
export function withAgreementIssues() {
  const data = base();
  const emptyPackage = { acceptance_date: null, acceptance_evidence: null, audit_date: null, audit_evidence: null, explicit_start_date: null, explicit_start_evidence: null, delivery_date: null };
  data.agreements.push(row("agr2", { code: "D", currency: "CNY", sign_date: "2026-01-15" }));
  data.packages.push(row("pkg3", { code: "R", name: "包件三", project: "proj2", ...emptyPackage }), row("pkg4", { code: "S", name: "包件四", project: "proj1", ...emptyPackage }));
  data.package_agreement_bindings.push(row("b3", { package: "pkg3", agreement: "agr2", state: "bound" }), row("b4", { package: "pkg4", agreement: "agr2", state: "bound" }));
  data.package_materials.push(row("pm3", { package: "pkg3", material: "mat2" }), row("pm4", { package: "pkg4", material: "mat1" }));
  const request = (id, no, agreement, status = "draft", project = null) => row(id, { direction: "blue", request_no: no, date: "2026-02-01", currency: "CNY", status, project, package: null, agreement, customer_code: "C" });
  data.invoice_requests.push(request("r2", "R2", "agr1"), request("r3", "R3", "agr2"), request("r4", "R4", "agr1", "confirmed"), request("r5", "R5", null),
    request("r6", "R6", "agr2", "draft", "proj1"), request("r7", "R7", "agr1", "draft", "proj1"), request("r8", "R8", null, "draft", "proj1"));
  // 开票模型要求申请至少一行（confirmed 申请行金额三项齐全）；行本身不带项目 / 包件 / 合同（归属由票头解析）
  const confirmedAmounts = { unit_price: "10.00", tax_rate: "0", net_amount: "10000", tax_amount: "0", gross_amount: "10000" };
  for (const id of ["r2", "r3", "r4", "r5", "r6", "r7", "r8"]) data.invoice_request_lines.push(row("rl_" + id, { ...data.invoice_request_lines[0].values, request: id, ...(id === "r4" ? confirmedAmounts : {}) }));
  data.delivery_documents.push(row("d3", { ...document("d3", "delivery_draft", "DRAFT-3", "2026-03-02").values, agreement: "agr2" }));
  const frozen = (id, sourceId, status) => row(id, { case_key: "verification_pending:invoice_requests:" + sourceId, category: "verification_pending", severity: "warning", status, project: null, package: null, title: `开票申请 ${sourceId.toUpperCase()} 核对中`, assignee: "合成经办甲", due_date: "2026-04-30", source_entity: "invoice_requests", source_id: sourceId, opened_date: "2026-02-02", outcome: null, result_entity: null, result_id: null, closed_date: null });
  data.followup_cases.push(frozen("case_r4", "r4", "in_progress"), row("case_r6", { ...frozen("case_r6", "r6", "open").values, project: "proj1" }), row("case_r8", { ...frozen("case_r8", "r8", "open").values, project: "proj1" }));
  return data;
}

export function store(initial = base(), readFixture) {
  const records = structuredClone(initial), bindings = Object.fromEntries(modelEntities.map(item =>
    [item.key, { tableId: item.key, fields: Object.fromEntries(item.fields.map(field => [field.key, "field-" + field.key])) }]));
  let serial = 0;
  const reads = [], released = [], described = [], batches = [], probed = [], releasedDatasets = [], versionsCalls = [], opens = [], snapshotBatches = [], releases = [], snapshotReads = [];
  // revision：这些集合的宿主 data 版本；mismatch：核对版本时持续不一致；pages / describe：扩展字段读取的宿主应答。
  // 默认模拟新宿主（有 data.versions）；legacy：旧 SDK 没有该方法；unsupported：旧宿主对 data.versions 回 plugin_api_unsupported。
  // beforeVersions(call, collections)：第 call 次 data.versions 应答前的钩子；vector：按集合改写完整向量（时钟周期 / 计算字段，data 版本不变）；
  // deny：data.versions 对哪些集合回 plugin_read_denied；omitVersions：回复缺哪些集合；versionError：其它失败码；beforeDataset：dataset.open 应答前的钩子。
  // snapshot：宿主 / SDK 有 data.openSnapshot（#590），按 200 行 / 批续读；snapshotError / batchError / releaseError：snapshot.open / readBatch / release 的失败码；
  // beforeSnapshot(call)：第 call 次 snapshot.open 应答前的钩子；omitSnapshotVersions：snapshot.open 回复缺哪些来源版本。
  const options = { revision: new Map(), mismatch: new Set(), pages: null, describe: null, prepareError: null, beforeDataset: null, omitNewIds: false,
    legacy: false, unsupported: false, beforeVersions: null, vector: new Map(), deny: new Set(), omitVersions: new Set(), versionError: null,
    snapshot: false, snapshotError: null, batchError: null, releaseError: null, beforeSnapshot: null, omitSnapshotVersions: new Set() };
  const version = collection => {
    const revision = options.revision.get(collection) ?? 1;
    return { schemaRevision: "schema-" + collection, dataRevision: options.mismatch.has(collection) ? revision + 100 : revision };
  };
  // 与宿主一致：没有计算字段的集合 computed 为 {}、clockPeriod 为 ""。
  const vector = collection => ({ ...version(collection), clockPeriod: "", computed: {}, ...(options.vector.get(collection) ?? {}) });
  let openDatasets = 0, openSnapshots = 0, snapshotSerial = 0, snapshotUnsupportedSeen = false;
  // #590 快照宿主：open 一次返回全部来源在同一读取点的版本，readBatch 每批至多 200 行、按请求顺序跨来源切片，读完 next 为 null；版本不受之后的数据修改影响。
  async function openSnapshot(request) {
    assert.deepEqual(Object.keys(request).sort(), ["contract", "sources"]);
    assert.equal(request.contract, "vibetable.plugin-snapshot.v1");
    assert.ok(request.sources.length >= 1 && request.sources.length <= 64, "单次至多 64 个来源");
    for (const source of request.sources) assert.deepEqual(Object.keys(source.query).sort(), ["collection", "contract", "fields"]);
    const collections = request.sources.map(source => source.query.collection);
    assert.equal(new Set(collections).size, collections.length, "来源不得重复");
    opens.push(structuredClone(request));
    await options.beforeSnapshot?.(opens.length, collections);
    if (options.snapshotError) {
      if (options.snapshotError === "plugin_api_unsupported") snapshotUnsupportedSeen = true;
      throw Object.assign(new Error("合成快照打开失败 " + options.snapshotError), { code: options.snapshotError });
    }
    const snapshotId = "snap-" + (++snapshotSerial);
    const versions = Object.fromEntries(collections.filter(collection => !options.omitSnapshotVersions.has(collection)).map(collection => [collection, vector(collection)]));
    // 行按宿主字段 ID（bindings[collection].fields）提供，与真实宿主一致：真实 Authority.snapshotRows（surface-lifecycle 测试）与仿真 snapshotRows 都能解码。
    const logical = Object.fromEntries(collections.map(collection => [collection, Object.fromEntries(Object.entries(bindings[collection].fields).map(([key, id]) => [id, key]))]));
    const corpus = collections.flatMap(collection => structuredClone((records[collection] ?? []).map(values => ({ collection,
      item: { id: values.id, ...Object.fromEntries(Object.entries(values.values).map(([key, value]) => [bindings[collection].fields[key] ?? key, value])) } }))));
    openSnapshots += 1;
    let offset = 0;
    return { contract: "vibetable.plugin-snapshot.v1", snapshotId, versions,
      sources: collections.map(collection => ({ collection, fields: request.sources.find(source => source.query.collection === collection).query.fields, computedFields: [],
        filteredRows: corpus.filter(row => row.collection === collection).length, totalRows: corpus.filter(row => row.collection === collection).length, complete: true })),
      expiresAt: new Date(Date.now() + 300_000).toISOString(),
      async readBatch(next) {
        assert.equal(openSnapshots, 1, "读完或失败后须先释放快照");
        assert.deepEqual(next, offset === 0 ? null : { collection: corpus[offset].collection, offset: 0 }, "从上一批的续读位置继续");
        snapshotBatches.push({ snapshotId, next, rows: Math.min(200, corpus.length - offset) });
        if (options.batchError) throw Object.assign(new Error("合成快照续读失败 " + options.batchError), { code: options.batchError });
        const slice = corpus.slice(offset, offset + 200);
        const chunks = [];
        for (const { collection, item } of slice) {
          const chunk = chunks.at(-1);
          if (chunk && chunk.collection === collection) { chunk.items.push(item); chunk.rowGuards[item.id] = "guard-" + item.id; chunk.nextOffset += 1; }
          else chunks.push({ collection, items: [item], rowGuards: { [item.id]: "guard-" + item.id }, nextOffset: 1, complete: true });
        }
        offset += slice.length;
        return { snapshotId, chunks, next: offset < corpus.length ? { collection: corpus[offset].collection, offset: 0 } : null, versions, logical };
      },
      async close() {
        openSnapshots -= 1; releases.push(snapshotId);
        if (options.releaseError) throw Object.assign(new Error("合成快照释放失败 " + options.releaseError), { code: options.releaseError });
      } };
  }
  // 新宿主：一次调用返回全部来源在同一事务内的完整向量；请求只带 contract + sources（不回传旧版本）。
  async function versions(request) {
    assert.deepEqual(Object.keys(request).sort(), ["contract", "sources"]);
    assert.equal(request.contract, "vibetable.plugin-data-versions.v1");
    assert.ok(request.sources.length >= 1 && request.sources.length <= 64, "单次至多 64 个来源");
    const collections = request.sources.map(source => source.collection);
    assert.equal(new Set(collections).size, collections.length, "来源不得重复");
    for (const source of request.sources) assert.deepEqual(Object.keys(source).sort(), ["collection", "fields"]);
    versionsCalls.push(structuredClone(request));
    await options.beforeVersions?.(versionsCalls.length, collections);
    if (options.versionError) throw Object.assign(new Error("合成版本读取失败 " + options.versionError), { code: options.versionError });
    if (options.unsupported) throw Object.assign(new Error("合成旧宿主"), { code: "plugin_api_unsupported" });
    for (const collection of options.deny) if (collections.includes(collection)) throw Object.assign(new Error("合成撤权"), { code: "plugin_read_denied" });
    return { contract: "vibetable.plugin-data-versions.v1", versions: Object.fromEntries(request.sources
      .filter(source => !options.omitVersions.has(source.collection)).map(source => [source.collection, vector(source.collection)])) };
  }
  const api = {
    dataset: { async open(request) {
      assert.equal(request.contract, "vibetable.plugin-dataset.v1");
      assert.ok(request.sources.length <= 3);
      assert.equal(openDatasets, 0, "核验批次结束须先释放上一个 dataset");
      const collections = request.sources.map(({ query, groupBy, sums }) => {
        assert.deepEqual(query, { contract: "vibetable.plugin-query.v2", collection: query.collection, fields: ["id"], ids: [] });
        assert.deepEqual([groupBy, sums], [[], []]);
        return query.collection;
      });
      batches.push(collections);
      await options.beforeDataset?.(collections);
      openDatasets += 1;
      return { sources: collections.map(collection => ({ collection, complete: true, filteredRows: 0 })),
        versions: Object.fromEntries(collections.map(collection => [collection, version(collection)])),
        async release() { openDatasets -= 1; releasedDatasets.push(collections); } };
    } },
    data: {
      // 旧 SDK 没有 data.versions 方法：每次按 options.legacy 现取（typeof 检查在读取时才发生）
      get versions() { return options.legacy ? undefined : versions; },
      // 旧 SDK / 旧宿主没有 data.openSnapshot：读取时按 options.snapshot 现取
      get openSnapshot() { return options.snapshot ? openSnapshot : undefined; },
    async query(request) {
      probed.push(request.collection);
      return { complete: true, ...version(request.collection), nextCursor: null };
    },
    async describe(request) { described.push(request); return options.describe ? options.describe(request) : { contract: "vibetable.plugin-data.v2", tables: [] }; },
    async *pages(request) {
      // 与 SDK 一致：生成器在 finally 中释放尚未消费完的游标；完整读完（nextCursor=null）不释放。
      let cursor = request.cursor ?? null;
      try {
        if (options.pages) {
          do { const page = await options.pages(cursor, request); cursor = page.nextCursor ?? null; yield page; } while (cursor);
          return;
        }
        yield { items: [], nextCursor: null, filteredRows: 0, totalRows: 0, schemaRevision: "schema", dataRevision: 1, complete: true };
      } finally { if (cursor) await api.data.releaseCursor(cursor); }
    },
    async releaseCursor(cursor) { released.push(cursor); },
  } };
  const authority = { model: { status: "completed", bindings }, ready: true, pending: null, notice: null, applied: null, canDiscard: true, cancelled: false, api,
      // 与真实 Authority.snapshotSupported 同一约定：宿主对 snapshot.open 明确回 plugin_api_unsupported 后，本会话不再尝试快照。
      get snapshotSupported() { return options.snapshot && !snapshotUnsupportedSeen; },
      // 与真实 Authority.projection 同一函数：授权表 + 逻辑字段 → 字段 ID 映射（跳过文件字段）+ 请求字段顺序。
    projection(name) {
      return entityProjection({ status: "completed", bindings }, name);
    },
    readFixture,
    async rows(name, onRevision) {
      reads.push(name);
      onRevision?.("schema-" + bindings[name].tableId, options.revision.get(name) ?? 1);
      return structuredClone((authority.readFixture ? await authority.readFixture(name) : records[name]) ?? []);
    },
    // 与真实 Authority.snapshotRows 同一约定：同表实体合并为一个来源（字段并集），open → readBatch 直到 next 为 null → close（成功失败都释放），返回行 + 同一读取点的版本。
    async snapshotRows(entities) {
      const unique = [...new Set(entities)];
      snapshotReads.push([...unique]);
      if (snapshotUnsupportedSeen) throw Object.defineProperty(Object.assign(new Error("宿主已明确不支持快照读取"), { code: "plugin_api_unsupported" }), "snapshotStage", { value: SNAPSHOT_OPEN_STAGE, enumerable: false, configurable: true });
      const sources = new Map();
      for (const name of unique) {
        const { collection, fieldIds } = authority.projection(name);
        sources.set(collection, [...new Set([...(sources.get(collection) ?? []), ...fieldIds])]);
      }
      let snapshot;
      // 与真实 Authority.snapshotRows 同一约定：只有 snapshot.open 阶段的错误带 snapshotStage:"open"（原错误对象上附加）。
      try { snapshot = await api.data.openSnapshot({ contract: "vibetable.plugin-snapshot.v1",
        sources: [...sources].map(([collection, fields]) => ({ query: { contract: "vibetable.plugin-query.v2", collection, fields } })) }); }
      catch (error) { throw Object.defineProperty(error, "snapshotStage", { value: SNAPSHOT_OPEN_STAGE, enumerable: false, configurable: true }); }
      const rows = Object.fromEntries(unique.map(name => [name, []]));
      try {
        let next = null;
        do {
          const batch = await snapshot.readBatch(next);
          for (const chunk of batch.chunks) for (const name of unique) if (bindings[name].tableId === chunk.collection) rows[name].push(...chunk.items.map(item => row(item.id, Object.fromEntries(Object.entries(item).filter(([key]) => key !== "id").map(([fieldId, value]) => [batch.logical[chunk.collection][fieldId] ?? fieldId, value])))));
          next = batch.next;
        } while (next !== null);
      } finally { await snapshot.close(); }
      return { rows, versions: snapshot.versions };
    } };
  function apply(plan) {
    const ids = new Map(plan.operations.filter(operation => operation.kind === "create").map(operation => [operation.tempId, "persisted-" + (++serial)]));
    const decode = value => value && typeof value === "object" && !Array.isArray(value) && "tempId" in value ? ids.get(value.tempId) : value;
    const affected = plan.operations.map(operation => {
      if (operation.kind === "create") {
        const recordId = ids.get(operation.tempId);
        (records[operation.entity] ??= []).push(row(recordId, Object.fromEntries(Object.entries(operation.values).map(([key, value]) => [key, decode(value)]))));
        return { tableId: operation.entity, recordId, operation: "insert" };
      }
      const record = records[operation.entity].find(item => item.id === operation.recordId);
      assert.equal(operation.expectedDigest, record.digest);
      Object.assign(record.values, Object.fromEntries(Object.entries(operation.values).map(([key, value]) => [key, decode(value)])));
      return { tableId: operation.entity, recordId: operation.recordId, operation: "update" };
    });
    const revisions = {};
    for (const collection of new Set(affected.map(effect => effect.tableId))) {
      const next = (options.revision.get(collection) ?? 1) + 1;
      options.revision.set(collection, next);
      revisions[collection] = String(next);
    }
    return { receipt: { rows: affected, revisions }, newIds: options.omitNewIds ? {} : Object.fromEntries([...ids].map(([tempId, id]) => [plan.operations.find(operation => operation.tempId === tempId).entity, { [tempId]: id }])) };
  }
  return { records, options, authority, apply, reads, released, described, bindings, batches, probed, releasedDatasets, versionsCalls, opens, snapshotBatches, releases, snapshotReads };
}

export async function mount(host, extra = {}) {
  const dom = new JSDOM(html);
  const doc = dom.window.document;
  const overviewHost = doc.createElement("div"); overviewHost.id = "overview-host";
  const dashboardHost = doc.querySelector('[data-panel="dashboard"]');
  dashboardHost.append(doc.createTextNode(""));
  doc.querySelector("main").append(overviewHost);
  const authority = host.authority;
  let task = Promise.resolve(), pending = null, dirtyCount = 0, lastDirty = false, located = null;
  const confirmations = [], appliedStatuses = [];
  const act = action => (task = (async () => {
    panel.availability(true);
    try { await action(); return true; }
    finally { panel.availability(false); }
  })());
  const panel = startOverview(overviewHost, authority, act, async (plan, after) => {
    assert.equal(doc.getElementById("ov-editor-fields").disabled, true, "事务预览必须通过公共忙碌门禁");
    assert.equal(doc.getElementById("ov-milestone-fields").disabled, true, "预览期间里程碑表单也必须锁定");
    if (host.options.prepareError) { const error = host.options.prepareError; host.options.prepareError = null; throw error; }
    pending = { plan, after };
    authority.pending = { phase: "prepared" };
  }, value => { dirtyCount += 1; lastDirty = value; }, (action, origin) => { confirmations.push([action, origin]); if (!extra.deferConfirmation) void action(); },
  extra.locate === false ? undefined : (entry, origin) => { located = { entry, origin }; }, (message, state) => { appliedStatuses.push([message, state]); }, extra.preparation);
  const $ = id => doc.getElementById(id);
  const tick = () => new Promise(resolve => setTimeout(resolve, 0));
  const change = async (id, value) => {
    const element = typeof id === "string" ? $(id) : id;
    if (element.tagName === "SELECT") assert.ok(Array.from(element.options).some(option => option.value === value), `${id} 缺少选项 ${value}`);
    element.value = value;
    element.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    element.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    await tick(); await task;
  };
  const submit = async id => { $(id).dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true })); await tick(); await task; };
  const click = async (target) => { assert.ok(target, "点击目标不存在"); target.click(); await tick(); await task; };
  const query = selector => doc.querySelector(selector);
  const queryAll = selector => [...doc.querySelectorAll(selector)];
  const state = id => $(id).textContent;
  const metric = (key, unit) => query(`#ov-metrics li[data-metric="${key}"][data-unit="${unit}"]`);
  const open = async () => {
    const ok = await panel.open();
    if (ok && extra.period !== false && panel.snapshot()) {
      await change("ov-period-start", "2026-01-01"); await change("ov-period-end", "2026-03-31"); await change("ov-as-of", "2026-03-31");
    }
    return ok;
  };
  return { ...panel, open, rawOpen: panel.open, authority, dom, doc, $, tick, change, submit, click, query, queryAll, state, metric, overviewHost, dashboardHost,
    get dirty() { return lastDirty; }, get dirtyCount() { return dirtyCount; }, get pending() { return pending; }, get located() { return located; }, confirmations, appliedStatuses,
    async apply() {
      const transaction = pending;
      pending = null; authority.pending = null;
      await act(() => transaction.after(host.apply(transaction.plan)));
    } };
}

/** 直接确认包件物料，实交 3、申请 1、实票 1，申请头未填项目。 */
export function quantityFixture() {
  const data = base();
  data.package_materials = [];
  Object.assign(data.obligations[0].values, { confirmed: "1", draft_source: null });
  data.delivery_lines[2].values.quantity = "3.000";
  data.delivery_sources.push(row("ds", { owner_line: "l_dlv1_1", order: 1, obligation: "obl1", quantity: "3.000" }));
  Object.assign(data.invoice_requests[0].values, { status: "confirmed", project: null });
  const amounts = { quantity: "1.000", net_amount: "1000", tax_amount: "0", gross_amount: "1000" };
  const owner = { project: "proj1", package: "pkg1", agreement: "agr1", obligation: "obl1" };
  Object.assign(data.invoice_request_lines[0].values, amounts, { unit_price: "10", tax_rate: "0" });
  data.invoice_request_sources = [row("rs", { ...amounts, ...owner, request_line: "rl1", application_line: null, source_kind: "obligation" })];
  data.actual_invoices = [row("bill", { direction: "blue", invoice_no: "DLV-1", invoice_code: "蓝", date: "2026-02-10",
    currency: "CNY", sign_convention: "magnitude", agreement: "agr1", package: "pkg1" })];
  data.actual_invoice_lines = [row("face", { ...amounts, invoice: "bill", order: 1, material: "mat1", face_name: "配件", face_unit: "件" })];
  data.invoice_allocations = [row("share", { ...amounts, ...owner, invoice: "bill", actual_line: "face", owner_kind: "requestSource", application_source: "rs" })];
  return data;
}
