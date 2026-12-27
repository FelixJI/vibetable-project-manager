/**
 * 事实实体（只提供类型与结构校验 + 后续任务的稳定接口，不实现完整业务引擎）。
 * 原则：每个逻辑事实一个权威存储位置；派生累计（已交/已开/预算合计）不持久化；
 * 历史行保存当时的合同/条款/价格依据版本，不随主数据漂移。
 */
import { parseDecimal } from "./decimal.ts";
import { calendarDate } from "./dates.ts";
import { DomainError, PRICE_MAX_SCALE, QUANTITY_MAX_SCALE, TAX_RATE_MAX_SCALE } from "./rules.ts";
import type { ActualInvoiceId, AgreementId, ColumnBatchId, LineId, MaterialId, PackageId, PartyId, ProjectId, QuotaSchemeId } from "./ids.ts";

export interface Project {
  readonly id: ProjectId;
  readonly code: string;
  readonly name: string;
  readonly customerId: PartyId | null;
  /** 项目分类/负责人是维护事实；显示标签与查询维度由此派生。 */
  readonly category: string | null;
  readonly owner: string | null;
}

export interface Party {
  readonly id: PartyId;
  readonly kind: "customer" | "supplier";
  readonly code: string;
  readonly name: string;
}

/** 合同/订单 1 → 包件 N；包件最多绑定一个合同，绑定前 agreementId 可空。 */
export interface Agreement {
  readonly id: AgreementId;
  readonly code: string;
  readonly kind: "contract" | "order";
  readonly customerId: PartyId;
  readonly currency: string;
  readonly signDate: string | null;
}

export interface Package {
  readonly id: PackageId;
  readonly code: string;
  readonly projectId: ProjectId;
  /** 可空：建档时可未绑定合同；绑定后同一包件不能同时挂多个合同。 */
  readonly agreementId: AgreementId | null;
}

export interface MaterialIdentity {
  readonly id: MaterialId;
  readonly internalCode: string;
  readonly name: string;
  readonly spec: string | null;
  readonly unit: string;
}

/** 客户物料编码映射：按客户/合同范围取已确认映射；缺映射不猜测（T01 规格型号输出口径）。 */
export interface CustomerMaterialMapping {
  readonly id: string;
  readonly customerId: PartyId;
  readonly agreementId: AgreementId | null;
  readonly materialId: MaterialId;
  readonly customerMaterialCode: string;
}

/** 定额方案：固定版本；展开是投影，只有明确列批选择关系 + 独立例外才保存为事实。
 * name 独立命名：新写入经命名边界校验；旧数据可缺省（未知名称不推断、不阻断读取）。 */
export interface QuotaScheme {
  readonly id: QuotaSchemeId;
  readonly name?: string | null;
  readonly version: number;
  readonly items: ReadonlyArray<{ readonly materialId: MaterialId; readonly unitQuantity: string }>;
}

/** 列/批：标签字符串原样保留（"01"/"101"/自定义），不自动补号；编组与定额方案相互独立；归属包件。 */
export interface ColumnBatch {
  readonly id: ColumnBatchId;
  readonly packageId: PackageId;
  readonly label: string;
  readonly groupId: string | null;
  readonly countUnit?: "列" | "批" | "辆" | null;
  readonly quotaSchemeId: QuotaSchemeId | null;
  readonly quotaSchemeVersion: number | null;
}

export type PaymentStageKind = "prepayment" | "onDelivery" | "acceptance" | "audit" | "warranty";

/** 五阶段付款条款：比例为分阶段增量；全部明确时合计必须恰为 1；null=未知（草稿），不自动补余。 */
export interface PaymentTerms {
  readonly id: string;
  readonly packageId: PackageId;
  readonly stages: ReadonlyArray<{
    readonly stage: PaymentStageKind;
    readonly ratio: string | null;
    /** 阶段基数只作用于本包件明确基数，不重复乘合同总额。 */
    readonly base: "packageNet" | "packageGross" | { readonly explicitBasisId: string };
    readonly triggerNote: string | null;
    /** 保函替代约定：不抹掉名义质保比例，不证明到账。 */
    readonly bankGuaranteeSubstitution: { readonly guaranteeId: string } | null;
  }>;
  /** 特殊基数/非合计100%拆分的显式依据；普通完整条款仍必须合计恰 100%。 */
  readonly basisOverride: { readonly explicitBasisId: string; readonly note: string } | null;
  /** 条款版本：历史单据保存当时条款版本，不随重签漂移。 */
  readonly version: number;
  readonly effectiveBasisNote: string | null;
  /** 质保时长/单位与起算规则；验收起点未知时不得从发货日期猜测。 */
  readonly warranty: { readonly durationValue: string; readonly durationUnit: "day" | "month" | "year"; readonly startRule: "acceptance" | "delivery" | "explicit" } | null;
}

/** 预算输入事实见 BudgetInput（合并旧 BudgetBasis，单一权威）。 */

/** 价格依据版本：被 BusinessLine.priceBasis.versionId 引用的实体（修复无被引用实体问题）。 */
export interface PriceVersion {
  readonly id: string;
  readonly version: number;
  readonly currency: string;
  readonly effectiveDate: string | null;
  readonly note: string | null;
}

/** 包件物料商业义务：包件范围内对某物料的合同性数量/价格义务（定额展开是投影，不复制）。 */
export interface PackageMaterialObligation {
  readonly id: string;
  readonly packageId: PackageId;
  readonly materialId: MaterialId;
  readonly unit: string;
  readonly quantity: string;
  readonly currency: string;
  readonly priceVersionId: string | null;
  readonly basisNote: string | null;
}

/** 独立义务例外：不经定额展开的独立确认/变更事实（如替换、追加、扣减）。 */
export interface ObligationException {
  readonly id: string;
  readonly obligationId: string | null;
  readonly packageId: PackageId;
  readonly columnBatchId: ColumnBatchId | null;
  readonly materialId: MaterialId;
  readonly unitQuantityOverride: string;
  readonly reason: string;
}

/** 计划版本：交付/开票各自方向；seriesId 是稳定逻辑计划身份（同包件同方向可多系列并行），
 * 版本唯一性按系列；草稿不占用当前位，版本发布后不可变。 */
export interface PlanVersion {
  readonly id: string;
  readonly kind: "delivery" | "invoice";
  readonly seriesId: string;
  readonly version: number;
  readonly packageId: PackageId | null;
  readonly status: "draft" | "active" | "closed";
}

export interface PlanItem {
  readonly id: string;
  /** 旧输入没有逻辑项时按独立快照行计算；新版本沿用逻辑项及份额。 */
  readonly logicalItemId?: string;
  readonly share?: number;
  readonly planVersionId: string;
  readonly materialId: MaterialId;
  readonly quantity: string;
  readonly planDate: string | null;
  /** 列批只是可选归属（追溯用），不是计量单位、不是必填来源。 */
  readonly columnBatchId: ColumnBatchId | null;
}

/** 独立发货指令：确有提前安排/分次执行时才存在；关闭/转移是独立事实，不自动重开。指令行是真实业务行（统一 LineId）。 */
export interface ShipmentInstruction {
  readonly id: string;
  readonly instructionNo: string;
  readonly date: string;
  readonly packageId: PackageId | null;
  readonly status: "open" | "closed" | "transferred";
  readonly closedDate: string | null;
  readonly transferredToInstructionId: string | null;
  /** 指令行与交付/申请/票据行同为真实行（ln_），归属在本指令内闭合。 */
  readonly lineIds: readonly LineId[];
}

/** 来源分配记录：归属到目标行的持久事实（含数量/金额）；仅由整行守恒分摊产生。 */
export interface SourceAllocationRecord {
  readonly id: string;
  readonly target: { readonly kind: "deliveryLine" | "applicationLine" | "invoiceLine"; readonly lineId: string };
  readonly source: import("./allocation.ts").SourceRef;
  readonly quantity: string;
  readonly netAmount: string;
  readonly taxAmount: string;
  readonly grossAmount: string;
}

/** 里程碑事实：验收/审计/质保等起点；未知为 null，不猜测。 */
export interface MilestoneFact {
  readonly id: string;
  readonly packageId: PackageId;
  readonly kind: "acceptance" | "audit" | "warrantyStart" | "delivery" | "other";
  readonly date: string | null;
  readonly note: string | null;
}

/** 人工异常记录：跟进事实，不自动改余额。 */
export interface ExceptionRecord {
  readonly id: string;
  readonly packageId: PackageId | null;
  readonly severity: "info" | "warning" | "blocking";
  readonly date: string | null;
  readonly note: string;
}

/** 预算输入：明确项目/包件/期间范围与版本；销售与成本分别声明，同范围互斥。 */
export interface BudgetInput {
  readonly id: string;
  readonly scope: { readonly kind: "project"; readonly projectId: ProjectId } | { readonly kind: "package"; readonly packageId: PackageId } | { readonly kind: "period"; readonly period: string };
  readonly version: number;
  readonly currency: string;
  readonly salesInput: { readonly amountMinor: string; readonly basisKind: "deliveryForecast" | "invoiceForecast" | "manualEstimate"; readonly note: string | null } | null;
  readonly costInput: { readonly amountMinor: string; readonly basisKind: "unitCost" | "periodEstimate"; readonly note: string | null } | null;
}

/** 稳定表字段映射：逻辑键 → canonical collection/field ID，版本化。 */
export interface FieldMapping {
  readonly id: string;
  readonly modelVersion: string;
  readonly entries: ReadonlyArray<{ readonly logicalKey: string; readonly collectionId: string; readonly fieldId: string }>;
}

/** 模板版本：T01–T06 结构契约的版本化声明。 */
export interface TemplateVersion {
  readonly id: string;
  readonly code: "T01" | "T02" | "T03" | "T04" | "T05" | "T06";
  readonly version: number;
  readonly structureNote: string;
}

/** 单据头（占位脚手架；Task5 物理契约为 domain/delivery.ts 的 DeliveryDocument，字典键保持 DeliveryDocument 不变）。 */
export interface LegacyDeliveryDocument {
  readonly id: string;
  readonly kind: "delivery";
  readonly documentNo: string;
  readonly date: string;
  readonly packageId: PackageId | null;
  /** 当时合同与条款依据版本（历史不漂移）。 */
  readonly agreementId: AgreementId | null;
  readonly termsVersion: number | null;
  readonly lineIds: readonly LineId[];
}

/** 开票通知/申请（Legacy 占位脚手架；Task6 自然七实体 typed DTO 见 domain/invoice-model.ts；字典键与兼容导出保持不变）。 */
export interface LegacyInvoiceApplication {
  readonly id: string;
  readonly kind: "invoiceApplication";
  readonly documentNo: string;
  readonly date: string;
  readonly packageId: PackageId | null;
  /** 整单统一价税口径（任一行无税小数触发整单切含税）。 */
  readonly unifiedTaxBasisDisplay: "exclusive" | "inclusive" | null;
  readonly agreementId: AgreementId | null;
  readonly termsVersion: number | null;
  readonly lineIds: readonly LineId[];
}

/** 兼容导出：旧占位类型名继续可用（新 typed 模型在 domain/invoice-model.ts）。 */
export type InvoiceApplication = LegacyInvoiceApplication;

/** 实际票据（蓝/红，Legacy 占位脚手架）：票面金额是外部事实；红票关联原蓝票；数量/金额效果独立。新 typed 模型在 domain/invoice-model.ts。 */
export interface LegacyActualInvoice {
  readonly id: ActualInvoiceId;
  readonly kind: "invoice";
  readonly direction: "blue" | "red";
  readonly invoiceNo: string;
  readonly date: string;
  /** 红票关联的原蓝票；蓝票为 null。 */
  readonly originalInvoiceId: ActualInvoiceId | null;
  readonly agreementId: AgreementId | null;
  readonly termsVersion: number | null;
  readonly lineIds: readonly LineId[];
}

/** 兼容导出：旧占位类型名继续可用（新 typed 模型在 domain/invoice-model.ts）。 */
export type ActualInvoice = LegacyActualInvoice;

export function validatePackageBinding(pkg: Package, agreementsById: ReadonlyMap<string, Agreement>): void {
  if (pkg.agreementId !== null && !agreementsById.has(pkg.agreementId))
    throw new DomainError("package_agreement_missing", `包件 ${pkg.id} 引用的合同 ${pkg.agreementId} 不存在`);
}

export function validatePaymentTerms(terms: PaymentTerms): void {
  const required: PaymentStageKind[] = ["prepayment", "onDelivery", "acceptance", "audit", "warranty"];
  const kinds = terms.stages.map((s) => s.stage);
  if (kinds.length !== 5 || required.some((k, i) => kinds[i] !== k))
    throw new DomainError("payment_stages", "五阶段必须齐全且顺序固定：预付款/到货款/验收款/审计款/质保金");
  if (!Number.isInteger(terms.version) || terms.version < 1) throw new DomainError("terms_version", "条款版本必须 ≥1");
  const ratios = terms.stages.map((s) => s.ratio === null ? null : parseDecimal(s.ratio, { maxScale: TAX_RATE_MAX_SCALE, allowNegative: false }));
  if (ratios.some((r) => r !== null && compareScaledToOne(r) > 0))
    throw new DomainError("payment_ratio", "阶段比例必须在 [0,1] 内（单阶段 100% 合法）");
  if (ratios.every((r) => r !== null)) {
    const scale = Math.max(...ratios.map((r) => r!.scale));
    const sum = ratios.reduce((acc, r) => acc + BigInt(r!.sign) * BigInt(r!.digits) * 10n ** BigInt(scale - r!.scale), 0n);
    if (sum !== 10n ** BigInt(scale)) {
      if (terms.basisOverride === null)
        throw new DomainError("payment_ratio_sum", "五阶段比例全部明确时合计必须恰为 100%；特殊基数/非100%拆分必须显式 basisOverride");
      if (!terms.basisOverride.explicitBasisId || !terms.basisOverride.note)
        throw new DomainError("payment_ratio_basis", "非 100% 拆分的 basisOverride 必须同时含显式基数引用与说明");
    }
  }
  // 草稿允许部分未知：不自动补余、不猜测。
}

function compareScaledToOne(d: ReturnType<typeof parseDecimal>): -1 | 0 | 1 {
  const scale = Math.max(d.scale, 1);
  const v = BigInt(d.sign) * BigInt(d.digits) * 10n ** BigInt(scale - d.scale);
  const one = 10n ** BigInt(scale);
  return v === one ? 0 : v > one ? 1 : -1;
}

export function validateColumnBatch(batch: ColumnBatch): void {
  if (typeof batch.label !== "string" || batch.label.length === 0 || batch.label.length > 32)
    throw new DomainError("column_label", "列/批标签必须保留用户输入原样（如 01/101/自定义），非空且 ≤32 字符，不自动补号");
  if (typeof batch.packageId !== "string" || batch.packageId.length === 0)
    throw new DomainError("column_package", "列/批必须归属一个包件");
  // 编组与定额方案独立：同编组允许不同定额方案，不按编组比例推导。
  if ((batch.quotaSchemeId === null) !== (batch.quotaSchemeVersion === null))
    throw new DomainError("column_scheme_binding", "定额方案与版本必须成对出现");
}

export function validateQuotaScheme(scheme: QuotaScheme): void {
  if (scheme.name !== undefined && scheme.name !== null && (typeof scheme.name !== "string" || scheme.name.length === 0 || scheme.name.length > 64))
    throw new DomainError("quota_name", "定额方案命名必须非空且 ≤64 字符；旧数据缺省名称按未知保留，不推断");
  if (!Number.isInteger(scheme.version) || scheme.version < 1) throw new DomainError("quota_version", "定额方案版本必须 ≥1 且发布后不可变");
  if (scheme.items.length === 0) throw new DomainError("quota_items", "定额方案至少包含一个物料定额");
  const materials = new Set<string>();
  for (const item of scheme.items) {
    if (materials.has(item.materialId)) throw new DomainError("quota_item_duplicate", `定额方案内物料重复：${item.materialId}（重复目录行不产生重复建议）`);
    materials.add(item.materialId);
    parseDecimal(item.unitQuantity, { maxScale: QUANTITY_MAX_SCALE, allowNegative: false });
  }
}

export function validateCustomerMapping(mappings: readonly CustomerMaterialMapping[]): void {
  const seen = new Set<string>();
  for (const mapping of mappings) {
    const key = `${mapping.customerId}|${mapping.agreementId ?? "*"}|${mapping.materialId}`;
    if (seen.has(key)) throw new DomainError("mapping_duplicate", `客户物料映射重复：${key}`);
    if (mapping.customerMaterialCode.length === 0) throw new DomainError("mapping_code", "客户物料编码不能为空");
    seen.add(key);
  }
}

export function validateDocumentDates(documents: readonly { date: string }[]): void {
  for (const document of documents) calendarDate(document.date);
}

/** 关系闭合校验：数据集内每个 FK 都有明确目标实体（null 除外），不数行数。 */
export interface ReferentialDataset {
  readonly agreements: readonly { id: string }[];
  readonly projects: readonly { id: string }[];
  readonly packages: readonly Package[];
  readonly columnBatches: readonly ColumnBatch[];
  readonly quotaSchemes: readonly { id: string }[];
  readonly priceVersions: readonly { id: string }[];
  readonly materials: readonly { id: string }[];
  readonly obligations: readonly PackageMaterialObligation[];
  readonly obligationExceptions: readonly ObligationException[];
  readonly planVersions: readonly { id: string }[];
  readonly planItems: readonly PlanItem[];
  readonly instructions: readonly ShipmentInstruction[];
  readonly documents: readonly { id: string; agreementId: string | null }[];
}

export function validateReferences(dataset: ReferentialDataset): void {
  const index = <T extends { id: string }>(rows: readonly T[]): Set<string> => new Set(rows.map((row) => row.id));
  const agreements = index(dataset.agreements);
  const projects = index(dataset.projects);
  const packages = index(dataset.packages);
  const batches = index(dataset.columnBatches);
  const schemes = index(dataset.quotaSchemes);
  const priceVersions = index(dataset.priceVersions);
  const materials = index(dataset.materials);
  const obligations = index(dataset.obligations);
  const planVersions = index(dataset.planVersions);
  const instructions = index(dataset.instructions);
  for (const pkg of dataset.packages) {
    if (!projects.has(pkg.projectId)) throw new DomainError("reference_broken", `包件 ${pkg.id} 引用不存在的项目：${pkg.projectId}`);
    if (pkg.agreementId !== null && !agreements.has(pkg.agreementId)) throw new DomainError("reference_broken", `包件 ${pkg.id} 引用不存在的合同：${pkg.agreementId}`);
  }
  for (const batch of dataset.columnBatches) {
    if (!packages.has(batch.packageId)) throw new DomainError("reference_broken", `列批 ${batch.id} 引用不存在的包件：${batch.packageId}`);
    if (batch.quotaSchemeId !== null && !schemes.has(batch.quotaSchemeId)) throw new DomainError("reference_broken", `列批 ${batch.id} 引用不存在的定额方案：${batch.quotaSchemeId}`);
  }
  for (const obligation of dataset.obligations) {
    if (!packages.has(obligation.packageId)) throw new DomainError("reference_broken", `义务 ${obligation.id} 引用不存在的包件：${obligation.packageId}`);
    if (!materials.has(obligation.materialId)) throw new DomainError("reference_broken", `义务 ${obligation.id} 引用不存在的物料：${obligation.materialId}`);
    if (obligation.priceVersionId !== null && !priceVersions.has(obligation.priceVersionId)) throw new DomainError("reference_broken", `义务 ${obligation.id} 引用不存在的价格版本：${obligation.priceVersionId}`);
  }
  for (const exception of dataset.obligationExceptions) {
    if (!packages.has(exception.packageId)) throw new DomainError("reference_broken", `例外 ${exception.id} 引用不存在的包件：${exception.packageId}`);
    if (exception.obligationId !== null && !obligations.has(exception.obligationId)) throw new DomainError("reference_broken", `例外 ${exception.id} 引用不存在的义务：${exception.obligationId}`);
    if (exception.columnBatchId !== null && !batches.has(exception.columnBatchId)) throw new DomainError("reference_broken", `例外 ${exception.id} 引用不存在的列批：${exception.columnBatchId}`);
    if (!materials.has(exception.materialId)) throw new DomainError("reference_broken", `例外 ${exception.id} 引用不存在的物料：${exception.materialId}`);
  }
  for (const item of dataset.planItems) {
    if (!planVersions.has(item.planVersionId)) throw new DomainError("reference_broken", `计划项 ${item.id} 引用不存在的计划版本：${item.planVersionId}`);
    if (!materials.has(item.materialId)) throw new DomainError("reference_broken", `计划项 ${item.id} 引用不存在的物料：${item.materialId}`);
    const batchId = item.columnBatchId ?? null;
    if (batchId !== null && !batches.has(batchId)) throw new DomainError("reference_broken", `计划项 ${item.id} 引用不存在的列批：${batchId}`);
  }
  for (const instruction of dataset.instructions) {
    if (instruction.packageId !== null && !packages.has(instruction.packageId)) throw new DomainError("reference_broken", `指令 ${instruction.id} 引用不存在的包件：${instruction.packageId}`);
    if (instruction.transferredToInstructionId !== null && !instructions.has(instruction.transferredToInstructionId))
      throw new DomainError("reference_broken", `指令 ${instruction.id} 引用不存在的转移目标指令：${instruction.transferredToInstructionId}`);
  }
  for (const document of dataset.documents)
    if (document.agreementId !== null && !agreements.has(document.agreementId))
      throw new DomainError("reference_broken", `单据 ${document.id} 引用不存在的合同：${document.agreementId}`);
}

/** 通知单整单口径切换规则：无税单价任何非零小数部分（如 10.22）即触发整单含税；不推造确认含税价，缺依据保持草稿。 */
export function unifiedTaxBasis(rows: ReadonlyArray<{ taxBasis: "exclusive" | "inclusive"; unitPrice: string | null }>): "inclusive" | null {
  const trigger = rows.some((row) => {
    if (row.taxBasis !== "exclusive" || row.unitPrice === null) return false;
    return parseDecimal(row.unitPrice, { maxScale: PRICE_MAX_SCALE, allowNegative: false }).scale > 0;
  });
  return trigger ? "inclusive" : null;
}
