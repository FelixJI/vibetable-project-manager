/**
 * 数据字典：与类型接口同源的单一声明（`satisfies Record<keyof Entity, FieldDecl>` 保证编译期不漂移）。
 * 每个字段唯一权威；派生投影单独列出（不持久化、可重建、注明推导规则与消费者）。
 * 运行时通过 dictionaryReport() 输出可检查 JSON，供测试/文档/审阅使用。
 */
import type { ActualInvoice, Agreement, BudgetInput, ColumnBatch, CustomerMaterialMapping, LegacyDeliveryDocument, ExceptionRecord, FieldMapping, InvoiceApplication, MaterialIdentity, MilestoneFact, ObligationException, Package, PackageMaterialObligation, Party, PaymentTerms, PlanItem, PlanVersion, PriceVersion, Project, QuotaScheme, ShipmentInstruction, SourceAllocationRecord, TemplateVersion } from "./model.ts";
import type { BusinessLine, PriceBasis } from "./line.ts";
import { RULES_VERSION } from "./rules.ts";
import type { InvoiceRequest, InvoiceRequestLine, InvoiceRequestSource, ActualInvoice as RegisteredActualInvoice, ActualInvoiceLine, InvoiceAllocation } from "./invoice-model.ts";

export interface FieldDecl {
  /** fact = 权威保存的事实字段（本仓不持久化投影累计）。 */
  readonly authority: "fact";
  readonly type: string;
  readonly nullable: boolean;
  readonly notes?: string;
}

const f = (type: string, nullable: boolean, notes?: string): FieldDecl => ({ authority: "fact", type, nullable, notes });

export const PROJECT_FIELDS = {
  id: f("ProjectId", false),
  code: f("string", false),
  name: f("string", false),
  customerId: f("PartyId", true, "建档时可未关联主体"),
  category: f("string", true, "分类是维护事实；标签派生"),
  owner: f("string", true),
} as const satisfies Record<keyof Project, FieldDecl>;

export const PARTY_FIELDS = {
  id: f("PartyId", false),
  kind: f('"customer"|"supplier"', false),
  code: f("string", false),
  name: f("string", false),
} as const satisfies Record<keyof Party, FieldDecl>;

export const AGREEMENT_FIELDS = {
  id: f("AgreementId", false),
  code: f("string", false),
  kind: f('"contract"|"order"', false),
  customerId: f("PartyId", false),
  currency: f("CurrencyCode", false, "见 rules.CURRENCIES；金额最小单位位数由币种决定"),
  signDate: f("CalendarDate", true, "YYYY-MM-DD 合法日历日期"),
} as const satisfies Record<keyof Agreement, FieldDecl>;

export const PACKAGE_FIELDS = {
  id: f("PackageId", false),
  code: f("string", false),
  projectId: f("ProjectId", false),
  agreementId: f("AgreementId", true, "可空；合同1→包件N，包件最多一合同，重绑不静默串合同"),
} as const satisfies Record<keyof Package, FieldDecl>;

export const MATERIAL_FIELDS = {
  id: f("MaterialId", false),
  internalCode: f("string", false, "独立于内部规格/图号与客户物料编码"),
  name: f("string", false),
  spec: f("string", true),
  unit: f("string", false, "物料最小数量粒度；列/批不是计量单位"),
} as const satisfies Record<keyof MaterialIdentity, FieldDecl>;

export const CUSTOMER_MAPPING_FIELDS = {
  id: f("string", false),
  customerId: f("PartyId", false),
  agreementId: f("AgreementId", true, "按客户/合同范围；缺映射不猜测"),
  materialId: f("MaterialId", false),
  customerMaterialCode: f("string", false, "T01 规格型号输出取已确认映射"),
} as const satisfies Record<keyof CustomerMaterialMapping, FieldDecl>;

export const QUOTA_SCHEME_FIELDS = {
  id: f("QuotaSchemeId", false),
  name: f("string", true, "独立命名（新写入经命名边界校验）；旧数据可缺省=未知，不推断"),
  version: f("number", false, "固定版本；展开是投影不默认落库；历史选用不因新版本发布漂移"),
  items: f("Array<{materialId,unitQuantity:DecimalString}>", false, "unitQuantity 精度同数量规则；0 是显式零定额，不同于缺定额；物料不重复"),
} as const satisfies Record<keyof QuotaScheme, FieldDecl>;

export const COLUMN_BATCH_FIELDS = {
  id: f("ColumnBatchId", false),
  packageId: f("PackageId", false, "列批归属包件"),
  label: f("string", false, "原样保留 01/101/自定义；不自动补号"),
  countUnit: f("string", true, "明确登记的列、批或辆；未登记时保留未知"),
  groupId: f("string", true, "编组与定额方案独立；同编组可选不同定额"),
  quotaSchemeId: f("QuotaSchemeId", true),
  quotaSchemeVersion: f("number", true, "与方案 ID 成对"),
} as const satisfies Record<keyof ColumnBatch, FieldDecl>;

export const PAYMENT_TERMS_FIELDS = {
  id: f("string", false),
  packageId: f("PackageId", false, "条款属于包件；阶段金额只乘本包件基数"),
  stages: f("Array<{stage,ratio:DecimalString|null,base,triggerNote,bankGuaranteeSubstitution}>", false, "五阶段；比例 null=未知不补余；单阶段100%合法；全明确普通条款合计恰 1"),
  basisOverride: f("{explicitBasisId,note}|null", true, "特殊基数/非100%拆分显式依据"),
  version: f("number", false, "条款版本；历史单据保存当时版本"),
  effectiveBasisNote: f("string", true),
  warranty: f("{durationValue,durationUnit,startRule}|null", true, "起点未知不得从发货日期猜测"),
} as const satisfies Record<keyof PaymentTerms, FieldDecl>;

export const BUDGET_INPUT_FIELDS = {
  id: f("string", false),
  scope: f('{kind:"project",projectId}|{kind:"package",packageId}|{kind:"period",period}', false, "判别联合范围，不用任意字符串"),
  version: f("number", false, "同范围同口径版本化；实际只替代同口径预测"),
  currency: f("CurrencyCode", false),
  salesInput: f("{amountMinor,basisKind,note}|null", true, "销售口径显式；无法推导的期间是显式最小输入"),
  costInput: f("{amountMinor,basisKind,note}|null", true, "成本依据独立；无采购事实不称实际成本"),
} as const satisfies Record<keyof BudgetInput, FieldDecl>;

export const PRICE_VERSION_FIELDS = {
  id: f("PriceVersionId", false),
  version: f("number", false),
  currency: f("CurrencyCode", false),
  effectiveDate: f("CalendarDate", true),
  note: f("string", true),
} as const satisfies Record<keyof PriceVersion, FieldDecl>;

export const PACKAGE_MATERIAL_OBLIGATION_FIELDS = {
  id: f("ObligationId", false),
  packageId: f("PackageId", false),
  materialId: f("MaterialId", false),
  unit: f("string", false),
  quantity: f("DecimalString", false, "包件级商业义务；定额展开是投影不重复存"),
  currency: f("CurrencyCode", false),
  priceVersionId: f("PriceVersionId", true),
  basisNote: f("string", true, "合同附件等依据"),
} as const satisfies Record<keyof PackageMaterialObligation, FieldDecl>;

export const OBLIGATION_EXCEPTION_FIELDS = {
  id: f("string", false),
  obligationId: f("ObligationId", true, "可独立于义务存在"),
  packageId: f("PackageId", false),
  columnBatchId: f("ColumnBatchId", true),
  materialId: f("MaterialId", false),
  unitQuantityOverride: f("DecimalString", false, "独立确认/变更的例外事实"),
  reason: f("string", false, "变更依据必填"),
} as const satisfies Record<keyof ObligationException, FieldDecl>;

export const PLAN_VERSION_FIELDS = {
  id: f("PlanVersionId", false),
  kind: f('"delivery"|"invoice"', false, "交付/开票方向；旧数据缺方向不推断，新边界显式拒绝"),
  seriesId: f("string", false, "稳定逻辑计划身份：同包件同方向可多系列并行，版本唯一性按系列"),
  version: f("number", false, "逻辑项稳定；草稿不占用当前位"),
  packageId: f("PackageId", true),
  status: f('"draft"|"active"|"closed"', false, "active 每系列唯一；closed 保留供历史查询"),
} as const satisfies Record<keyof PlanVersion, FieldDecl>;

export const PLAN_ITEM_FIELDS = {
  id: f("PlanItemId", false),
  logicalItemId: f("string", true, "系列内跨版本稳定的逻辑项；缺省按独立旧快照处理"),
  share: f("number", true, "逻辑项内的稳定正整数份额，供执行日期归属"),
  planVersionId: f("PlanVersionId", false),
  materialId: f("MaterialId", false),
  quantity: f("DecimalString", false),
  planDate: f("CalendarDate", true, "计划日期不计实际；改期不应用于已实际部分"),
  columnBatchId: f("ColumnBatchId|null", true, "列批只是可选归属，不是计量单位"),
} as const satisfies Record<keyof PlanItem, FieldDecl>;

export const SHIPMENT_INSTRUCTION_FIELDS = {
  id: f("InstructionId", false),
  instructionNo: f("string", false),
  date: f("CalendarDate", false),
  packageId: f("PackageId", true),
  status: f('"open"|"closed"|"transferred"', false),
  closedDate: f("CalendarDate", true),
  transferredToInstructionId: f("InstructionId", true, "转移目标；真实退货/红票不自动重开"),
  lineIds: f("LineId[]", false, "指令行是真实业务行（统一 ln_），归属在本指令内闭合"),
} as const satisfies Record<keyof ShipmentInstruction, FieldDecl>;

export const SOURCE_ALLOCATION_RECORD_FIELDS = {
  id: f("string", false),
  target: f('{kind:"deliveryLine"|"applicationLine"|"invoiceLine",lineId}', false, "类型化目标行"),
  source: f("SourceRef", false, "有界判别联合来源"),
  quantity: f("DecimalString", false),
  netAmount: f("MinorUnitString", false, "仅由整行守恒分摊产生，不逐源定价"),
  taxAmount: f("MinorUnitString", false),
  grossAmount: f("MinorUnitString", false, "每份净+税=总"),
} as const satisfies Record<keyof SourceAllocationRecord, FieldDecl>;

export const MILESTONE_FACT_FIELDS = {
  id: f("string", false),
  packageId: f("PackageId", false),
  kind: f('"acceptance"|"audit"|"warrantyStart"|"delivery"|"other"', false),
  date: f("CalendarDate", true, "未知为 null，不从发货日期猜测"),
  note: f("string", true),
} as const satisfies Record<keyof MilestoneFact, FieldDecl>;

export const EXCEPTION_RECORD_FIELDS = {
  id: f("string", false),
  packageId: f("PackageId", true),
  severity: f('"info"|"warning"|"blocking"', false),
  date: f("CalendarDate", true),
  note: f("string", false),
} as const satisfies Record<keyof ExceptionRecord, FieldDecl>;

export const FIELD_MAPPING_FIELDS = {
  id: f("string", false),
  modelVersion: f("string", false, "内部逻辑键→canonical collection/field ID 映射版本"),
  entries: f("Array<{logicalKey,collectionId,fieldId}>", false),
} as const satisfies Record<keyof FieldMapping, FieldDecl>;

export const TEMPLATE_VERSION_FIELDS = {
  id: f("string", false),
  code: f('"T01"|"T02"|"T03"|"T04"|"T05"|"T06"', false),
  version: f("number", false),
  structureNote: f("string", false, "脱敏结构契约声明"),
} as const satisfies Record<keyof TemplateVersion, FieldDecl>;

export const BUSINESS_LINE_FIELDS = {
  id: f("LineId", false),
  order: f("number", false, "单据内稳定顺序；合拆是显式动作"),
  calculation: f('"computed"|"pendingPrice"|"actual"', false, "computed=可计价草稿；pendingPrice=未知价格保留未知金额；actual=票面外部事实不可重算"),
  materialId: f("MaterialId", false),
  unit: f("string", false),
  currency: f("CurrencyCode", false),
  purpose: f("LinePurpose", false, "normal/gift/afterSales/repairRecycle/salesReturn"),
  priceBasis: f("PriceBasis", false, "保存当时价格依据版本；历史不漂移"),
  quantity: f("DecimalString", false, "≤3位小数；负数仅红字/退回"),
  unitPrice: f("DecimalString", true, "null=未知≠免费0；仅 computed 行必须非空；≤4位小数"),
  taxBasis: f('"exclusive"|"inclusive"', false),
  taxRate: f("DecimalString", true, "计算时未知税率是错误而非 0；登记事实可未知"),
  netAmount: f("MinorUnitString", true, "pendingPrice 行为 null（未知金额不造 0）；actual 为外部事实不重算"),
  taxAmount: f("MinorUnitString", true, "同 netAmount"),
  grossAmount: f("MinorUnitString", true, "非空时恒满足净+税=总"),
} as const satisfies Record<keyof BusinessLine, FieldDecl>;

export const PRICE_BASIS_FIELDS = {
  versionId: f("PriceVersionId|null", true),
  sourceNote: f("string|null", true, "依据出处快照"),
} as const satisfies Record<keyof PriceBasis, FieldDecl>;

type SourceRefKeys = "kind" | "documentId" | "lineId" | "planVersionId" | "planItemId" | "columnBatchId" | "obligationId";

export const SOURCE_REF_FIELDS = {
  kind: f('"delivery"|"application"|"invoice"|"instructionLine"|"planItem"|"columnBatch"|"obligation"', false, "有界判别联合；禁止任意字符串 JSON 来源"),
  documentId: f("DeliveryId|ApplicationId|ActualInvoiceId|InstructionId", true, "kind=delivery/application/invoice/instructionLine 时必填，与 kind 匹配的单据 ID"),
  lineId: f("LineId", true, "真实行统一 ln_；必须属于 documentId 指定单据（validateSourceLineOwnership），不按单据再造行实体"),
  planVersionId: f("PlanVersionId", true, "kind=planItem 时必填（计划逻辑项）"),
  planItemId: f("PlanItemId", true),
  columnBatchId: f("ColumnBatchId", true, "kind=columnBatch 时必填（列批追溯）"),
  obligationId: f("ObligationId", true, "kind=obligation 时必填（商业义务）"),
} as const satisfies Record<SourceRefKeys, FieldDecl>;

export const DELIVERY_DOCUMENT_FIELDS = {
  id: f("string", false),
  kind: f('"delivery"', false),
  documentNo: f("string", false),
  date: f("CalendarDate", false, "确认填写的实际交付日期"),
  packageId: f("PackageId", true),
  agreementId: f("AgreementId", true, "当时合同依据（历史不漂移）"),
  termsVersion: f("number", true, "当时条款版本"),
  lineIds: f("LineId[]", false, "保留行顺序"),
} as const satisfies Record<keyof LegacyDeliveryDocument, FieldDecl>;

export const INVOICE_APPLICATION_FIELDS = {
  id: f("string", false),
  kind: f('"invoiceApplication"', false),
  documentNo: f("string", false),
  date: f("CalendarDate", false),
  packageId: f("PackageId", true),
  unifiedTaxBasisDisplay: f('"exclusive"|"inclusive"|null', false, "整单统一口径；任一行无税小数触发整单切换"),
  agreementId: f("AgreementId", true, "当时合同依据"),
  termsVersion: f("number", true, "当时条款版本"),
  lineIds: f("LineId[]", false),
} as const satisfies Record<keyof InvoiceApplication, FieldDecl>;

export const ACTUAL_INVOICE_FIELDS = {
  id: f("ActualInvoiceId", false),
  kind: f('"invoice"', false),
  direction: f('"blue"|"red"', false),
  invoiceNo: f("string", false),
  date: f("CalendarDate", false),
  originalInvoiceId: f("ActualInvoiceId", true, "红票关联原蓝票"),
  agreementId: f("AgreementId", true, "当时合同依据"),
  termsVersion: f("number", true, "当时条款版本"),
  lineIds: f("LineId[]", false, "票面行独立保存；与申请分别保存"),
} as const satisfies Record<keyof ActualInvoice, FieldDecl>;

const INVOICE_SCOPE_FIELDS={projectId:f("ProjectId",true,"当时项目快照"),packageId:f("PackageId",true,"当时包件快照"),agreementId:f("AgreementId",true,"当时合同快照")};
export const INVOICE_REQUEST_FIELDS={id:f("string",false),kind:f('"invoiceRequest"',false),direction:f('"blue"|"red"',false),requestNo:f("string",false),date:f("CalendarDate",false),currency:f("CurrencyCode",false),...INVOICE_SCOPE_FIELDS,customerCode:f("string",true),status:f('"draft"|"confirmed"|"closed"|"cancelled"',false),lineIds:f("LineId[]",false,"从真实子行关系重建，不存另一份行索引")} satisfies Record<keyof InvoiceRequest,FieldDecl>;
export const INVOICE_REQUEST_LINE_FIELDS={id:f("LineId",false),requestId:f("string",false),order:f("number",false),basis:f('"quantity"|"amount"',false),quantity:f("DecimalString",true,"数量型Q>0，金额型正式行明确0；draft未知可null"),expectedNetAmount:f("MinorUnitString",true),expectedTaxAmount:f("MinorUnitString",true),expectedGrossAmount:f("MinorUnitString",true),currency:f("CurrencyCode",false),materialId:f("MaterialId",true),customerMaterialCode:f("string",true,"确认客户编码快照，缺失不猜"),materialName:f("string",false),materialUnit:f("string",false),priceSnapshot:f("RequestPriceSnapshot",false,"原子拆存无税/含税单价、口径、税率四个真实字段，不存JSON")} satisfies Record<keyof InvoiceRequestLine,FieldDecl>;
export const INVOICE_REQUEST_SOURCE_FIELDS={id:f("string",false),requestLineId:f("LineId",false),source:f("SourceRef",true,"按判别类型保存真实FK，无自由字符串外键"),originalBlueAllocationId:f("string",true),quantity:f("DecimalString",false),netAmount:f("MinorUnitString",false),taxAmount:f("MinorUnitString",false),grossAmount:f("MinorUnitString",false),...INVOICE_SCOPE_FIELDS,obligationId:f("ObligationId",true),planVersionId:f("PlanVersionId",true),planItemId:f("PlanItemId",true)} satisfies Record<keyof InvoiceRequestSource,FieldDecl>;
export const REGISTERED_ACTUAL_INVOICE_FIELDS={id:f("ActualInvoiceId",false),kind:f('"actualInvoice"',false),direction:f('"blue"|"red"',false),invoiceNo:f("string",false),invoiceCode:f("string",true,"无代码由明确空文本载体读回null，唯一性按代码/号码二字段"),date:f("CalendarDate",false),currency:f("CurrencyCode",false),signConvention:f('"signed"|"magnitude"',false),originalInvoiceId:f("ActualInvoiceId",true),agreementId:f("AgreementId",true),packageId:f("PackageId",true),lineIds:f("LineId[]",false,"由实际行FK重建，原票无申请也可保存")} satisfies Record<keyof RegisteredActualInvoice,FieldDecl>;
export const ACTUAL_INVOICE_LINE_FIELDS={id:f("LineId",false),invoiceId:f("ActualInvoiceId",false),order:f("number",false),faceName:f("string",false),faceSpec:f("string",true),faceUnit:f("string",true),materialId:f("MaterialId",true),redKind:f('"physicalReturn"|"priceDiscount"',true),quantity:f("DecimalString",false,"raw原样保留，折让内部数量效果为0"),unitPrice:f("DecimalString",true),taxRate:f("DecimalString",true),netAmount:f("MinorUnitString",false),taxAmount:f("MinorUnitString",false),grossAmount:f("MinorUnitString",false)} satisfies Record<keyof ActualInvoiceLine,FieldDecl>;
export const INVOICE_ALLOCATION_FIELDS={id:f("string",false),invoiceId:f("ActualInvoiceId",false),lineId:f("LineId",false),owner:f("AllocationOwner",false,"单值判别目标，拆存真实owner_kind与FK"),originalBlueAllocationId:f("string",true),quantityEffect:f("DecimalString",false,"唯一signed结算效果，红负，折让0"),netAmount:f("MinorUnitString",false),taxAmount:f("MinorUnitString",false),grossAmount:f("MinorUnitString",false),...INVOICE_SCOPE_FIELDS,obligationId:f("ObligationId",true),applicationSourceId:f("string",true,"仅requestSource owner同源派生")} satisfies Record<keyof InvoiceAllocation,FieldDecl>;
export const INVOICE_ADJUSTMENT_FIELDS={id:f("string",false),type:f("InvoiceAdjustment.type",false),requestId:f("string",true),requestSourceId:f("string",true),allocationId:f("string",true),invoiceId:f("ActualInvoiceId",true),quantity:f("DecimalString",true),netAmount:f("MinorUnitString",true),taxAmount:f("MinorUnitString",true),grossAmount:f("MinorUnitString",true),evidence:f("string",false,"非空白原文，不判断外部依据真实性"),date:f("CalendarDate",true)};

export interface ProjectionDecl {
  readonly name: string;
  readonly derivedFrom: string;
  readonly rule: string;
  readonly consumer: string;
  readonly persisted: false;
}

/** 派生投影清单：绝不持久化为第二可写账本。 */
export const PROJECTIONS: readonly ProjectionDecl[] = [
  { name: "定额展开物料建议量", derivedFrom: "QuotaScheme(固定版本) + 列批选择关系", rule: "按选中列范围重建；仅独立确认例外才保存事实", consumer: "计划展开/交付建议", persisted: false },
  { name: "包件已交/已开累计", derivedFrom: "DeliveryDocument/ActualInvoice 真实行", rule: "按行聚合；可查看原始行、来源、期间和版本", consumer: "项目总览/仪表盘", persisted: false },
  { name: "合同/包件金额与阶段参考金额", derivedFrom: "Agreement/Package 行金额 + PaymentTerms 比例", rule: "阶段金额只乘本包件明确基数", consumer: "付款参考/到期提示", persisted: false },
  { name: "欠交/欠开/差异", derivedFrom: "计划量 vs 确认交付 vs 实际票据", rule: "数量已开完的金额分差呈现为待核对差异，不是欠开", consumer: "异常/对账", persisted: false },
  { name: "质保起点与提醒", derivedFrom: "验收/审计等里程碑事实", rule: "起点未知不得从发货日期猜测", consumer: "质保提醒", persisted: false },
  { name: "预算合计/趋势", derivedFrom: "BudgetInput + 明确口径的预测或实际", rule: "同范围互斥；实际只替代同口径预测", consumer: "月度预算", persisted: false },
];

export const ENTITY_DICTIONARIES = {
  Project: PROJECT_FIELDS,
  Party: PARTY_FIELDS,
  Agreement: AGREEMENT_FIELDS,
  Package: PACKAGE_FIELDS,
  MaterialIdentity: MATERIAL_FIELDS,
  CustomerMaterialMapping: CUSTOMER_MAPPING_FIELDS,
  QuotaScheme: QUOTA_SCHEME_FIELDS,
  ColumnBatch: COLUMN_BATCH_FIELDS,
  PaymentTerms: PAYMENT_TERMS_FIELDS,
  BudgetInput: BUDGET_INPUT_FIELDS,
  PriceVersion: PRICE_VERSION_FIELDS,
  PackageMaterialObligation: PACKAGE_MATERIAL_OBLIGATION_FIELDS,
  ObligationException: OBLIGATION_EXCEPTION_FIELDS,
  PlanVersion: PLAN_VERSION_FIELDS,
  PlanItem: PLAN_ITEM_FIELDS,
  ShipmentInstruction: SHIPMENT_INSTRUCTION_FIELDS,
  SourceAllocationRecord: SOURCE_ALLOCATION_RECORD_FIELDS,
  MilestoneFact: MILESTONE_FACT_FIELDS,
  ExceptionRecord: EXCEPTION_RECORD_FIELDS,
  FieldMapping: FIELD_MAPPING_FIELDS,
  TemplateVersion: TEMPLATE_VERSION_FIELDS,
  BusinessLine: BUSINESS_LINE_FIELDS,
  PriceBasis: PRICE_BASIS_FIELDS,
  SourceRef: SOURCE_REF_FIELDS,
  DeliveryDocument: DELIVERY_DOCUMENT_FIELDS,
  InvoiceApplication: INVOICE_APPLICATION_FIELDS,
  ActualInvoice: ACTUAL_INVOICE_FIELDS,
  InvoiceRequest:INVOICE_REQUEST_FIELDS,
  InvoiceRequestLine:INVOICE_REQUEST_LINE_FIELDS,
  InvoiceRequestSource:INVOICE_REQUEST_SOURCE_FIELDS,
  RegisteredActualInvoice:REGISTERED_ACTUAL_INVOICE_FIELDS,
  ActualInvoiceLine:ACTUAL_INVOICE_LINE_FIELDS,
  InvoiceAllocation:INVOICE_ALLOCATION_FIELDS,
  InvoiceAdjustment:INVOICE_ADJUSTMENT_FIELDS,
} as const;

export function dictionaryReport(): {
  rulesVersion: string;
  entities: Record<string, { fieldCount: number; fields: Record<string, FieldDecl> }>;
  projections: readonly ProjectionDecl[];
} {
  const entities: Record<string, { fieldCount: number; fields: Record<string, FieldDecl> }> = {};
  for (const [name, fields] of Object.entries(ENTITY_DICTIONARIES))
    entities[name] = { fieldCount: Object.keys(fields).length, fields: { ...fields } };
  return { rulesVersion: RULES_VERSION, entities, projections: PROJECTIONS };
}
