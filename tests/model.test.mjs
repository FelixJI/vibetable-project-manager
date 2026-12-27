import test from "node:test";
import assert from "node:assert/strict";
import { validatePaymentTerms, validateColumnBatch, validateQuotaScheme, validateCustomerMapping, validatePackageBinding, unifiedTaxBasis, validateDocumentDates, validateReferences } from "../plugin/src/domain/model.ts";
import { dictionaryReport } from "../plugin/src/domain/dictionary.ts";

const stage = (ratio, extra = {}) => ({ ratio, base: "packageNet", triggerNote: null, bankGuaranteeSubstitution: null, ...extra });
const fiveStages = (ratios) => ratios.map((ratio, i) => ({ stage: ["prepayment", "onDelivery", "acceptance", "audit", "warranty"][i], ...stage(ratio) }));
const terms = (stages, extra = {}) => ({ id: "pt_1", packageId: "pkg_1", stages, basisOverride: null, version: 1, effectiveBasisNote: null, warranty: null, ...extra });

test("付款五阶段：部分未知允许；单阶段100%合法；普通完整条款合计恰100%", () => {
  validatePaymentTerms(terms(fiveStages([null, "0.3", null, null, "0.05"]))); // 草稿未知，不补余
  validatePaymentTerms(terms(fiveStages(["0.3", "0.4", "0.2", "0.05", "0.05"])));
  validatePaymentTerms(terms(fiveStages(["1", "0", "0", "0", "0"]))); // 单阶段 100% 合法
  assert.throws(() => validatePaymentTerms(terms(fiveStages(["1.1", "0", "0", "0", "0"]))), { code: "payment_ratio" }); // 超 100% 非法
  assert.throws(() => validatePaymentTerms(terms(fiveStages(["0.3", "0.3", "0.2", "0.1", "0.05"]))), { code: "payment_ratio_sum" }); // 合计≠100% 且无依据
  validatePaymentTerms(terms(fiveStages(["0.3", "0.4", "0.2", "0.05", null]))); // 部分未知仍是草稿，不自动补余、不校验合计
});

test("付款条款：版本必填；非100%拆分必须显式 basisOverride", () => {
  validatePaymentTerms(terms(fiveStages(["0.3", "0.3", "0.2", "0.1", "0.05"]), { basisOverride: { explicitBasisId: "agr_x#s1", note: "审计款另按补充协议以验收净额为基数" } }));
  assert.throws(() => validatePaymentTerms(terms(fiveStages(["0.3", "0.3", "0.2", "0.1", "0.05"]), { basisOverride: { explicitBasisId: "", note: "" } })), { code: "payment_ratio_basis" });
  assert.throws(() => validatePaymentTerms(terms(fiveStages(["0.3", "0.4", "0.2", "0.05", "0.05"]), { version: 0 })), { code: "terms_version" });
});

test("列批标签原样保留：01/101/自定义；编组与定额独立；必须归属包件", () => {
  for (const label of ["01", "101", "第1列", "A-01", "5"]) {
    const batch = { id: "col_1", packageId: "pkg_1", label, groupId: null, quotaSchemeId: null, quotaSchemeVersion: null };
    validateColumnBatch(batch);
    assert.equal(batch.label, label); // 不自动补号
  }
  assert.throws(() => validateColumnBatch({ id: "col_1", label: "01", groupId: null, quotaSchemeId: null, quotaSchemeVersion: null }), { code: "column_package" });
  assert.throws(() => validateColumnBatch({ id: "col_1", packageId: "pkg_1", label: "", groupId: null, quotaSchemeId: null, quotaSchemeVersion: null }), { code: "column_label" });
  assert.throws(() => validateColumnBatch({ id: "col_1", packageId: "pkg_1", label: "01", groupId: "g1", quotaSchemeId: "qts_1", quotaSchemeVersion: null }), { code: "column_scheme_binding" });
  // 同编组不同定额合法
  validateColumnBatch({ id: "col_1", packageId: "pkg_1", label: "01", groupId: "g1", quotaSchemeId: "qts_1", quotaSchemeVersion: 1 });
  validateColumnBatch({ id: "col_2", packageId: "pkg_1", label: "101", groupId: "g1", quotaSchemeId: "qts_2", quotaSchemeVersion: 3 });
});

test("定额方案固定版本；客户映射按客户/合同范围唯一", () => {
  validateQuotaScheme({ id: "qts_1", version: 2, items: [{ materialId: "mat_a", unitQuantity: "2" }, { materialId: "mat_b", unitQuantity: "0.5" }] });
  validateQuotaScheme({ id: "qts_2", version: 1, items: [{ materialId: "mat_a", unitQuantity: "1" }] }); // 旧数据缺省名称按未知保留
  assert.throws(() => validateQuotaScheme({ id: "qts_1", version: 0, items: [{ materialId: "mat_a", unitQuantity: "1" }] }), { code: "quota_version" });
  validateCustomerMapping([
    { id: "m1", customerId: "pty_c1", agreementId: null, materialId: "mat_a", customerMaterialCode: "C-A" },
    { id: "m2", customerId: "pty_c1", agreementId: "agr_1", materialId: "mat_a", customerMaterialCode: "C-A2" },
  ]);
  assert.throws(() => validateCustomerMapping([
    { id: "m1", customerId: "pty_c1", agreementId: null, materialId: "mat_a", customerMaterialCode: "C-A" },
    { id: "m2", customerId: "pty_c1", agreementId: null, materialId: "mat_a", customerMaterialCode: "C-B" },
  ]), { code: "mapping_duplicate" });
});

test("包件绑定：可空、绑定后引用必须存在（1→N，最多一合同）", () => {
  const agreements = new Map([["agr_1", { id: "agr_1" }]]);
  validatePackageBinding({ id: "pkg_1", code: "P1", projectId: "prj_1", agreementId: null }, agreements);
  validatePackageBinding({ id: "pkg_2", code: "P2", projectId: "prj_1", agreementId: "agr_1" }, agreements);
  assert.throws(() => validatePackageBinding({ id: "pkg_3", code: "P3", projectId: "prj_1", agreementId: "agr_x" }, agreements), { code: "package_agreement_missing" });
});

test("通知单整单口径切换：无税单价任何非零小数部分触发含税", () => {
  assert.equal(unifiedTaxBasis([{ taxBasis: "exclusive", unitPrice: "10" }]), null);
  assert.equal(unifiedTaxBasis([{ taxBasis: "exclusive", unitPrice: "10.0000" }]), null); // 归一化后无小数
  assert.equal(unifiedTaxBasis([{ taxBasis: "exclusive", unitPrice: "10.22" }]), "inclusive"); // 任何非零小数
  assert.equal(unifiedTaxBasis([{ taxBasis: "exclusive", unitPrice: "10.2215" }]), "inclusive");
  assert.equal(unifiedTaxBasis([{ taxBasis: "exclusive", unitPrice: null }]), null);
  assert.equal(unifiedTaxBasis([{ taxBasis: "inclusive", unitPrice: "11.5" }]), null);
});

test("单据日期必须是合法日历日期", () => {
  validateDocumentDates([{ date: "2025-06-30" }, { date: "2024-02-29" }]);
  assert.throws(() => validateDocumentDates([{ date: "2025-02-29" }]), { code: "date_day" });
});

test("关系闭合：合成数据集 FK 全部有目标；断链被拒绝", () => {
  const dataset = {
    agreements: [{ id: "agr_1" }],
    projects: [{ id: "prj_1" }],
    packages: [
      { id: "pkg_1", code: "P1", projectId: "prj_1", agreementId: "agr_1" },
      { id: "pkg_2", code: "P2", projectId: "prj_1", agreementId: null },
    ],
    columnBatches: [
      { id: "col_1", packageId: "pkg_1", label: "1", groupId: "g1", quotaSchemeId: "qts_1", quotaSchemeVersion: 1 },
      { id: "col_2", packageId: "pkg_1", label: "101", groupId: "g1", quotaSchemeId: "qts_2", quotaSchemeVersion: 2 },
    ],
    quotaSchemes: [{ id: "qts_1" }, { id: "qts_2" }],
    priceVersions: [{ id: "pxv_1" }],
    materials: [{ id: "mat_a" }, { id: "mat_b" }],
    obligations: [{ id: "obl_1", packageId: "pkg_1", materialId: "mat_a", unit: "件", quantity: "40", currency: "CNY", priceVersionId: "pxv_1", basisNote: "合同附件一" }],
    obligationExceptions: [{ id: "oe_1", obligationId: "obl_1", packageId: "pkg_1", columnBatchId: "col_2", materialId: "mat_a", unitQuantityOverride: "3", reason: "设计变更单" }],
    planVersions: [{ id: "plv_1" }],
    planItems: [{ id: "pli_1", planVersionId: "plv_1", materialId: "mat_a", quantity: "10", planDate: "2025-07-01" }],
    instructions: [{ id: "ins_1", instructionNo: "INS-1", date: "2025-07-01", packageId: "pkg_1", status: "open", closedDate: null, transferredToInstructionId: null, lineIds: ["ln_i1"] }],
    documents: [
      { id: "dlv_1", agreementId: "agr_1" },
      { id: "app_1", agreementId: null },
    ],
  };
  validateReferences(dataset);
  assert.throws(() => validateReferences({ ...dataset, packages: [...dataset.packages, { id: "pkg_9", code: "P9", projectId: "prj_x", agreementId: null }] }), { code: "reference_broken" });
  assert.throws(() => validateReferences({ ...dataset, columnBatches: [...dataset.columnBatches, { id: "col_9", packageId: "pkg_x", label: "9", groupId: null, quotaSchemeId: null, quotaSchemeVersion: null }] }), { code: "reference_broken" });
  assert.throws(() => validateReferences({ ...dataset, planItems: [...dataset.planItems, { id: "pli_9", planVersionId: "plv_x", materialId: "mat_a", quantity: "1", planDate: null }] }), { code: "reference_broken" });
  assert.throws(() => validateReferences({ ...dataset, documents: [...dataset.documents, { id: "app_9", agreementId: "agr_x" }] }), { code: "reference_broken" });
});

test("持久化形态 JSON roundtrip：无裸 BigInt、无浮点金额", () => {
  const sample = {
    line: { id: "ln_1", order: 1, calculation: "computed", materialId: "mat_a", unit: "件", currency: "CNY", purpose: "normal", priceBasis: { versionId: "pxv_v1", sourceNote: null }, quantity: "10", unitPrice: "10.2215", taxBasis: "exclusive", taxRate: "0", netAmount: "10222", taxAmount: "0", grossAmount: "10222" },
    pendingLine: { id: "ln_2", order: 2, calculation: "pendingPrice", materialId: "mat_b", unit: "件", currency: "CNY", purpose: "normal", priceBasis: { versionId: null, sourceNote: null }, quantity: "1", unitPrice: null, taxBasis: "exclusive", taxRate: null, netAmount: null, taxAmount: null, grossAmount: null },
    allocation: { source: { kind: "invoice", documentId: "inv_1", lineId: "ln_iv1" }, quantity: "2", netAmount: "2044", taxAmount: "0", grossAmount: "2044" },
  };
  const roundtrip = JSON.parse(JSON.stringify(sample));
  assert.deepEqual(roundtrip, sample);
  assert.equal(typeof roundtrip.line.netAmount, "string");
  assert.equal(roundtrip.pendingLine.unitPrice, null);
});

test("数据字典：覆盖 Goal 事实域；可空元数据与具体字段断言", () => {
  const report = dictionaryReport();
  const names = Object.keys(report.entities);
  // 事实域覆盖（不只数行数）
  for (const name of ["Project", "Agreement", "Package", "MaterialIdentity", "CustomerMaterialMapping", "QuotaScheme", "ColumnBatch", "PaymentTerms", "PriceVersion", "PackageMaterialObligation", "ObligationException", "PlanVersion", "PlanItem", "ShipmentInstruction", "SourceAllocationRecord", "BusinessLine", "SourceRef", "DeliveryDocument", "InvoiceApplication", "ActualInvoice", "MilestoneFact", "ExceptionRecord", "BudgetInput", "FieldMapping", "TemplateVersion"])
    assert.ok(names.includes(name), `缺少实体 ${name}`);
  assert.ok(!names.includes("BudgetBasis"), "旧预算实体应并入 BudgetInput");
  // 具体字段/可空断言
  const line = report.entities.BusinessLine.fields;
  assert.equal(line.unitPrice.nullable, true);
  assert.equal(line.taxRate.nullable, true);
  assert.equal(line.netAmount.nullable, true); // pendingPrice 保留未知金额
  assert.equal(line.calculation.authority, "fact");
  assert.ok("packageId" in report.entities.ColumnBatch.fields, "列批缺所属包件");
  assert.ok("agreementId" in report.entities.DeliveryDocument.fields, "交付单缺当时合同依据");
  assert.ok("termsVersion" in report.entities.ActualInvoice.fields, "实际票据缺当时条款版本");
  assert.ok("versionId" in report.entities.PriceBasis.fields);
  assert.ok("priceVersionId" in report.entities.PackageMaterialObligation.fields, "义务引用价格版本");
  assert.ok(report.entities.SourceRef.fields.kind.type.includes("planItem"), "来源联合应含计划项");
  assert.ok(report.entities.SourceRef.fields.kind.type.includes("obligation"), "来源联合应含商业义务");
  assert.ok(report.entities.SourceAllocationRecord.fields.target.type.includes("invoiceLine"), "分配记录应有类型化目标行");
  assert.ok("basisOverride" in report.entities.PaymentTerms.fields, "条款应可表达特殊基数依据");
  // 权威与投影
  for (const entity of Object.values(report.entities)) {
    for (const decl of Object.values(entity.fields)) assert.equal(decl.authority, "fact");
  }
  for (const projection of report.projections) {
    assert.ok(projection.derivedFrom && projection.rule && projection.consumer, projection.name);
    assert.equal(projection.persisted, false);
  }
});
