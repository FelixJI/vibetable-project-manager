/**
 * 交付确认领域：三实体唯一事实契约——delivery_documents / delivery_lines / delivery_sources。
 * 本模块收口物理字段与数量/占用算法，命令层据此生成原子事务；manifest 登记宿主最终约束。
 *
 * 核心不变量：
 * - 单据 phase 决定角色：instruction_* 是提前安排（草稿不占用，open 真实占用），delivery_* 是实际交付
 *   （draft 不计实际，confirmed 才计）；禁止为了直接交付造指令。
 * - 指令源 Q 永不改小；实际源是独立事实；余量 = Q − 已执行 仅查询推导，不持久化。
 * - 数量一律精确正数；退回也存正数，投影符号由 purpose 决定；null 价格 ≠ 0（免费）。
 * - 源金额只能从真实行既有金额按数量权重守恒分摊，绝不按来源重定价。
 * - 转移/关闭不改义务、不删实际；已全部执行的源不造零源承接。
 * - 行携带显式 project 快照（创建/确认入口从包件当时关系捕获并封存）；历史一致性靠快照，
 *   不靠 line.project == package.project 的永久 sameTarget（那会阻塞未来合法重绑或把旧历史判坏）。
 */
import { compareDecimal, parseDecimal } from "./decimal.ts";
import { calendarDate } from "./dates.ts";
import { ids } from "./ids.ts";
import { allocateSources, type SourceRef } from "./allocation.ts";
import {
  buildComputedLine,
  LINE_PURPOSES,
  mergeCompatibility,
  registerPendingPriceLine,
  sumDecimalStrings,
  type BusinessLine,
  type LinePurpose,
  type TaxBasis,
} from "./line.ts";
import { byId, groupBy, groupByOrder } from "./indexes.ts";
import { parseAmountMinor } from "./money.ts";
import { DomainError, QUANTITY_MAX_SCALE } from "./rules.ts";
import type { DeliveryDocumentId, DeliverySourceId, LineId, MaterialRef, PriceVersionRef } from "./ids.ts";

export const DELIVERY_PHASES = [
  "instruction_draft", "instruction_open", "instruction_closed", "instruction_transferred",
  "delivery_draft", "delivery_confirmed",
] as const;
export type DeliveryPhase = (typeof DELIVERY_PHASES)[number];

export function readDeliveryPhase(value: unknown): DeliveryPhase {
  const phase = DELIVERY_PHASES.find(item => item === value);
  if (!phase) throw new DomainError("delivery_phase", "非法单据阶段，请核对交付单据");
  return phase;
}

export function isInstructionPhase(phase: DeliveryPhase): boolean {
  return phase.startsWith("instruction_");
}

export function isActualPhase(phase: DeliveryPhase): boolean {
  return phase.startsWith("delivery_");
}

/** 允许的单据阶段迁移（显式业务命令）；其余迁移一律拒绝。 */
const PHASE_TRANSITIONS: Readonly<Record<DeliveryPhase, readonly DeliveryPhase[]>> = {
  instruction_draft: ["instruction_open"],
  instruction_open: ["instruction_closed", "instruction_transferred"],
  instruction_closed: [],
  instruction_transferred: [],
  delivery_draft: ["delivery_confirmed"],
  delivery_confirmed: [],
};

export function requirePhaseTransition(from: DeliveryPhase, to: DeliveryPhase): void {
  if (from === to) throw new DomainError("delivery_phase_same", "单据已处于目标阶段");
  if (!PHASE_TRANSITIONS[from]?.includes(to))
    throw new DomainError("delivery_phase_transition", `不允许的阶段迁移：${from} → ${to}`);
}

export interface DeliveryDocument {
  readonly id: DeliveryDocumentId;
  readonly phase: DeliveryPhase;
  readonly documentNo: string;
  /** 指令日期 / 实际交付日期（confirmed 时为真实发生日期，必填）。 */
  readonly date: string;
  /** 合同快照：历史单据不随主数据漂移。 */
  readonly agreementId: string | null;
  readonly note: string | null;
  readonly closedDate: string | null;
  readonly closedReason: string | null;
  /** 转移目标指令；非转移单据为 null。 */
  readonly transferredTo: DeliveryDocumentId | null;
}

export interface DeliveryLine {
  readonly id: LineId;
  readonly documentId: DeliveryDocumentId;
  /** 单据内稳定顺序 1..n；合拆是显式结构变更。 */
  readonly order: number;
  /** 行表明包件身份；不强迫头唯一包件（同合同多包件可在一单据）。 */
  readonly packageId: string | null;
  /** 项目快照：创建/确认时从包件捕获、随核心冻结；历史读快照，不随包件改项目漂移。 */
  readonly projectId: string | null;
  readonly materialId: MaterialRef;
  readonly unit: string;
  readonly purpose: LinePurpose;
  /** 精确正数（退回也是正数，投影符号由 purpose 决定）。 */
  readonly quantity: string;
  /** 价格版本按宿主原值封存（命令层边界标注品牌，不加 pxv_ 前缀）。 */
  readonly priceVersionId: PriceVersionRef | null;
  readonly priceNote: string | null;
  /** null = 价格未知（不强迫 0）；"0" = 明确免费。 */
  readonly unitPrice: string | null;
  readonly currency: string;
  readonly taxBasis: TaxBasis;
  readonly taxRate: string | null;
  /** 最小单位整数；价格未知时为 null。 */
  readonly netAmount: string | null;
  readonly taxAmount: string | null;
  readonly grossAmount: string | null;
  /** salesReturn 行必须关联原 confirmed 正常交付行。 */
  readonly originalLineId: LineId | null;
}

export interface DeliverySource {
  readonly id: DeliverySourceId;
  readonly ownerLineId: LineId;
  /** 行内来源顺序 1..m。 */
  readonly order: number;
  readonly obligationId: string;
  readonly planItemId: string | null;
  readonly columnBatchId: string | null;
  /** 实际来源承接的指令源（仅实际单据使用）。 */
  readonly instructionSourceId: DeliverySourceId | null;
  /** 转移承接的原指令源（仅转移生成的新指令使用，量 = 原源余量）。 */
  readonly transferredFrom: DeliverySourceId | null;
  readonly quantity: string;
  readonly netAmount: string | null;
  readonly taxAmount: string | null;
  readonly grossAmount: string | null;
}

export interface DeliveryFacts {
  readonly documents: readonly DeliveryDocument[];
  readonly lines: readonly DeliveryLine[];
  readonly sources: readonly DeliverySource[];
}

export const emptyDeliveryFacts: DeliveryFacts = { documents: [], lines: [], sources: [] };

// ---------------------------------------------------------------------------
// 数量小工具
// ---------------------------------------------------------------------------

function positiveQuantity(value: string): string {
  const parsed = parseDecimal(value, { maxScale: QUANTITY_MAX_SCALE, allowNegative: false });
  if (parsed.digits === "0") throw new DomainError("delivery_quantity_zero", `数量必须是精确正数：${value}`);
  return value;
}

export function quantitiesEqualPrecise(a: string, b: string): boolean {
  return compareDecimal(
    parseDecimal(a, { maxScale: QUANTITY_MAX_SCALE, allowNegative: true }),
    parseDecimal(b, { maxScale: QUANTITY_MAX_SCALE, allowNegative: true }),
  ) === 0;
}

function qtyAtBase(value: string): bigint {
  const parsed = parseDecimal(value, { maxScale: QUANTITY_MAX_SCALE, allowNegative: true });
  return BigInt(parsed.sign) * BigInt(parsed.digits) * 10n ** BigInt(QUANTITY_MAX_SCALE - parsed.scale);
}

function formatQtyBase(base: bigint): string {
  const negative = base < 0n;
  const abs = negative ? -base : base;
  const digits = abs.toString().padStart(QUANTITY_MAX_SCALE + 1, "0");
  const whole = digits.slice(0, digits.length - QUANTITY_MAX_SCALE) || "0";
  const text = `${whole}.${digits.slice(digits.length - QUANTITY_MAX_SCALE)}`.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
  return negative && abs !== 0n ? `-${text}` : text;
}

// ---------------------------------------------------------------------------
// 行与来源构造
// ---------------------------------------------------------------------------

export type DeliveryLineInput = Omit<DeliveryLine, "netAmount" | "taxAmount" | "grossAmount">;

function lineFields(line: DeliveryLineInput) {
  return {
    id: line.id, order: line.order, materialId: line.materialId, unit: line.unit,
    currency: line.currency, purpose: line.purpose,
    priceBasis: { versionId: line.priceVersionId, sourceNote: line.priceNote },
    quantity: line.quantity, taxBasis: line.taxBasis, taxRate: line.taxRate,
  };
}

function businessView(line: DeliveryLine): BusinessLine {
  return {
    ...lineFields(line), calculation: line.unitPrice === null ? "pendingPrice" : "computed",
    unitPrice: line.unitPrice, netAmount: line.netAmount, taxAmount: line.taxAmount, grossAmount: line.grossAmount,
  };
}

function priceLine(line: DeliveryLineInput): BusinessLine {
  const fields = lineFields(line);
  return line.unitPrice === null ? registerPendingPriceLine(fields) : buildComputedLine({ ...fields, unitPrice: line.unitPrice });
}

/** 构造交付行：价格已知按整行独立舍入计算金额；未知保留 null（不强迫 0）。 */
export function buildDeliveryLine(input: DeliveryLineInput): DeliveryLine {
  ids.deliveryDocument(input.documentId);
  ids.line(input.id);
  const computed = priceLine(input);
  positiveQuantity(input.quantity);
  return { ...input, netAmount: computed.netAmount, taxAmount: computed.taxAmount, grossAmount: computed.grossAmount };
}

export interface DeliverySourceShare {
  readonly obligationId: string;
  readonly planItemId?: string | null;
  readonly columnBatchId?: string | null;
  readonly instructionSourceId?: DeliverySourceId | null;
  readonly quantity: string;
}

export interface DeliveryLineAllocation {
  readonly sources: readonly DeliverySource[];
  /** 明确未分配残余（数量与金额守恒：分配 + 残余 = 整行）。 */
  readonly unallocated: { readonly quantity: string; readonly netAmount: string | null; readonly taxAmount: string | null; readonly grossAmount: string | null };
}

const syntheticRef = (index: number): SourceRef => ({ kind: "obligation", obligationId: ids.obligation(`obl__alloc_${index}`) });

/** 把整行数量与金额按数量权重守恒分摊到来源；金额来自真实行既有金额，不重定价。 */
export function allocateLineSources(line: DeliveryLine, shares: readonly DeliverySourceShare[], allocateId: () => DeliverySourceId): DeliveryLineAllocation {
  positiveQuantity(line.quantity);
  const quantities = shares.map((share) => positiveQuantity(share.quantity));
  for (const share of shares) if (share.instructionSourceId != null) ids.deliverySource(share.instructionSourceId);
  const amountsKnown = line.netAmount !== null && line.taxAmount !== null && line.grossAmount !== null;
  let allocated: Array<{ net: string; tax: string; gross: string }> ;
  let residual: { quantity: string; netAmount: string | null; taxAmount: string | null; grossAmount: string | null };
  if (amountsKnown) {
    const result = allocateSources(
      { quantity: line.quantity, netAmount: line.netAmount!, taxAmount: line.taxAmount!, grossAmount: line.grossAmount! },
      quantities.map((quantity, index) => ({ quantity, source: syntheticRef(index) })),
    );
    allocated = result.allocations.map((item) => ({ net: item.netAmount, tax: item.taxAmount, gross: item.grossAmount }));
    residual = { quantity: result.unallocated.quantity, netAmount: result.unallocated.netAmount, taxAmount: result.unallocated.taxAmount, grossAmount: result.unallocated.grossAmount };
  } else {
    // 价格未知：只按数量守恒，金额保持 null（不造伪金额）。
    const total = qtyAtBase(line.quantity);
    const covered = quantities.reduce((acc, value) => acc + qtyAtBase(value), 0n);
    if (covered > total) throw new DomainError("share_exceeds_line", "来源数量之和超过整行数量；不能超量分配");
    allocated = shares.map(() => ({ net: "", tax: "", gross: "" }));
    // 金额分支由 allocateSources 承担；此分支只守恒数量。
    residual = { quantity: formatQtyBase(total - covered), netAmount: null, taxAmount: null, grossAmount: null };
  }
  const sources: DeliverySource[] = shares.map((share, index) => ({
    id: ids.deliverySource(allocateId()),
    ownerLineId: line.id,
    order: index + 1,
    obligationId: share.obligationId,
    planItemId: share.planItemId ?? null,
    columnBatchId: share.columnBatchId ?? null,
    instructionSourceId: share.instructionSourceId ?? null,
    transferredFrom: null,
    quantity: quantities[index],
    netAmount: amountsKnown ? allocated[index].net : null,
    taxAmount: amountsKnown ? allocated[index].tax : null,
    grossAmount: amountsKnown ? allocated[index].gross : null,
  }));
  return { sources, unallocated: residual };
}

// ---------------------------------------------------------------------------
// 事实集合校验（关系闭合 + 每行守恒）
// ---------------------------------------------------------------------------

export interface DeliveryReferenceIndex {
  /** 携带身份字段时启用兼容性核验：义务的物料/单位/包件、计划项的义务、列批的包件。 */
  readonly obligations?: readonly { readonly id: string; readonly materialId?: string; readonly unit?: string; readonly packageId?: string }[];
  readonly planItems?: readonly { readonly id: string; readonly obligationId?: string }[];
  readonly columnBatches?: readonly { readonly id: string; readonly packageId?: string }[];
  readonly materials?: readonly { readonly id: string }[];
  readonly packages?: readonly { readonly id: string }[];
  readonly agreements?: readonly { readonly id: string }[];
}

function indexReferences(refs: DeliveryReferenceIndex) {
  return {
    obligations: refs.obligations && byId(refs.obligations),
    planItems: refs.planItems && byId(refs.planItems),
    columnBatches: refs.columnBatches && byId(refs.columnBatches),
    materials: refs.materials && byId(refs.materials),
    packages: refs.packages && byId(refs.packages),
    agreements: refs.agreements && byId(refs.agreements),
  };
}
type IndexedReferences = ReturnType<typeof indexReferences>;

function requireRef(rows: ReadonlyMap<string, unknown> | undefined, id: string, label: string): void {
  if (rows && !rows.has(id))
    throw new DomainError("delivery_reference_broken", `引用的${label}不存在：${id}`);
}

export function validateDeliveryDocument(document: DeliveryDocument): void {
  ids.deliveryDocument(document.id);
  readDeliveryPhase(document.phase);
  if (typeof document.documentNo !== "string" || document.documentNo.trim().length === 0 || document.documentNo.length > 64)
    throw new DomainError("delivery_document_no", "单据编号必须是非空 ≤64 字符");
  calendarDate(document.date);
  if (document.closedDate !== null) calendarDate(document.closedDate);
  if (document.transferredTo !== null) ids.deliveryDocument(document.transferredTo);
  // 关闭/迁移只属于指令单据；关闭必须有理由与日期。
  if ((document.closedDate !== null || document.closedReason !== null) && !["instruction_closed", "instruction_open"].includes(document.phase))
    throw new DomainError("delivery_close_fields", "关闭日期/理由只属于已关闭的指令单据");
  if (document.phase === "instruction_closed" && (document.closedDate === null || !String(document.closedReason ?? "").trim()))
    throw new DomainError("delivery_close_fields", "关闭指令必须填写关闭日期与理由");
  if (document.phase === "instruction_transferred" && document.transferredTo === null)
    throw new DomainError("delivery_transfer_target", "已转移指令必须指向承接余量的新指令");
}

export function validateDeliveryLine(line: DeliveryLine, lineCount: number): void {
  ids.deliveryDocument(line.documentId);
  ids.line(line.id);
  if (!Number.isInteger(line.order) || line.order < 1 || line.order > lineCount)
    throw new DomainError("line_order", `行序号必须是 1..${lineCount}`);
  if (line.unitPrice === null) {
    if (line.netAmount !== null || line.taxAmount !== null || line.grossAmount !== null)
      throw new DomainError("pending_price", "未知价格行必须保留未知金额（null），不得伪造金额");
    priceLine(line);
  } else {
    const computed = priceLine(line);
    if (line.netAmount === null || line.taxAmount === null || line.grossAmount === null)
      throw new DomainError("amount_missing", "已知价格行金额必须完整");
    const net = parseAmountMinor(line.netAmount, line.currency);
    const tax = parseAmountMinor(line.taxAmount, line.currency);
    if (net + tax !== parseAmountMinor(line.grossAmount, line.currency))
      throw new DomainError("amount_inconsistent", "净额+税额必须等于总额（整行一致）");
    for (const key of ["netAmount", "taxAmount", "grossAmount"] as const) if (line[key] !== computed[key])
      throw new DomainError("delivery_amount_mismatch", "交付行金额与已保存量价口径的独立行舍入不一致，请核对原生录入事实");
  }
  positiveQuantity(line.quantity);
  // 项目快照必填：跨包件合行（package=null）也保留项目快照；包件可空、项目不可空。
  // 只验存在性，不与包件当前项目比对（历史一致性靠快照，不做永久 sameTarget）。
  if (typeof line.projectId !== "string" || line.projectId.length === 0)
    throw new DomainError("delivery_project_snapshot", `行 ${line.id} 缺少项目快照；跨包件行也必须封存项目`);
  if (line.originalLineId !== null) ids.line(line.originalLineId);
}

function amountMinor(value: string | null, currency: string): bigint {
  return value === null ? 0n : parseAmountMinor(value, currency);
}

/** 全量事实校验：单据内行序闭合、来源归属闭合、每行数量/金额守恒、角色规则与退回关联。 */
export function validateDeliveryFacts(facts: DeliveryFacts, references: DeliveryReferenceIndex = {}): void {
  const refs = indexReferences(references);
  const documents = new Map<string, DeliveryDocument>();
  for (const document of facts.documents) {
    validateDeliveryDocument(document);
    if (documents.has(document.id)) throw new DomainError("delivery_document_duplicate", `单据 ID 重复：${document.id}`);
    documents.set(document.id, document);
    if (document.agreementId !== null) requireRef(refs.agreements, document.agreementId, "合同");
  }
  for (const document of facts.documents) {
    if (document.transferredTo !== null && !documents.has(document.transferredTo))
      throw new DomainError("delivery_reference_broken", `转移目标指令不存在：${document.transferredTo}`);
  }
  const lines = new Map<string, DeliveryLine>();
  for (const line of facts.lines) {
    const document = documents.get(line.documentId);
    if (!document) throw new DomainError("delivery_reference_broken", `行 ${line.id} 引用不存在的单据：${line.documentId}`);
    if (lines.has(line.id)) throw new DomainError("delivery_line_duplicate", `交付行 ID 重复：${line.id}`);
    lines.set(line.id, line);
    if (line.packageId !== null) requireRef(refs.packages, line.packageId, "包件");
    requireRef(refs.materials, line.materialId, "物料");
  }
  const linesByDocument = groupBy(facts.lines, line => line.documentId);
  for (const [documentId, document] of documents) {
    const own = linesByDocument.get(document.id) ?? [];
    const orders = new Set(own.map((line) => line.order));
    if (orders.size !== own.length) throw new DomainError("line_order", `单据 ${documentId} 内行序号重复`);
    for (let index = 1; index <= own.length; index += 1)
      if (!orders.has(index)) throw new DomainError("line_order", `单据 ${documentId} 行序号必须连续覆盖 1..${own.length}`);
    for (const line of own) validateDeliveryLine(line, own.length);
    if (isInstructionPhase(document.phase) && own.length === 0)
      throw new DomainError("delivery_empty_document", "指令单据必须至少包含一行真实行");
  }
  const sources = new Map<string, DeliverySource>();
  for (const source of facts.sources) {
    ids.deliverySource(source.id);
    const line = lines.get(source.ownerLineId);
    if (!line) throw new DomainError("delivery_reference_broken", `来源 ${source.id} 引用不存在的行：${source.ownerLineId}`);
    if (sources.has(source.id)) throw new DomainError("delivery_source_duplicate", `来源 ID 重复：${source.id}`);
    sources.set(source.id, source);
    validateSourceReferences(source, refs);
  }
  const sourcesByLine = groupByOrder(facts.sources, source => source.ownerLineId);
  for (const line of facts.lines) {
    const own = sourcesByLine.get(line.id) ?? [];
    const orders = new Set(own.map((source) => source.order));
    if (orders.size !== own.length) throw new DomainError("delivery_source_order", `行 ${line.id} 内来源序号重复`);
    for (let index = 1; index <= own.length; index += 1)
      if (!orders.has(index)) throw new DomainError("delivery_source_order", `行 ${line.id} 来源序号必须连续覆盖 1..${own.length}`);
    let quantity = 0n, net = 0n, tax = 0n, gross = 0n;
    for (const source of own) {
      quantity += qtyAtBase(source.quantity);
      net += amountMinor(source.netAmount, line.currency);
      tax += amountMinor(source.taxAmount, line.currency);
      gross += amountMinor(source.grossAmount, line.currency);
    }
    assertSourceQuantityLimit(line, quantity);
    if (line.netAmount !== null && (net > parseAmountMinor(line.netAmount, line.currency) || tax > parseAmountMinor(line.taxAmount!, line.currency) || gross > parseAmountMinor(line.grossAmount!, line.currency)))
      throw new DomainError("delivery_line_over_allocated", `行 ${line.id} 来源金额之和超过行金额；不能按来源重定价放大`);
    if (line.netAmount !== null && net + tax !== gross)
      throw new DomainError("amount_inconsistent", `行 ${line.id} 来源净额+税额必须等于总额`);
    let index = 0;
    const allocated = allocateLineSources(line, own, () => own[index++]!.id);
    for (const [position, source] of own.entries()) for (const key of ["netAmount", "taxAmount", "grossAmount"] as const)
      if (source[key] !== allocated.sources[position]![key]) throw new DomainError("delivery_source_amount_mismatch", "来源金额未从真实行金额按数量守恒分配，请核对原生录入事实");
  }
  const checkRole = sourceRoleValidator(facts, documents, lines, sources, refs);
  for (const source of facts.sources) checkRole(source);
  validateSalesReturnLinks(facts, documents, lines);
}

function validateSourceReferences(source: DeliverySource, refs: IndexedReferences): void {
  positiveQuantity(source.quantity);
  requireRef(refs.obligations, source.obligationId, "确认来源（义务）");
  if (source.planItemId !== null) requireRef(refs.planItems, source.planItemId, "计划项");
  if (source.columnBatchId !== null) requireRef(refs.columnBatches, source.columnBatchId, "列批");
}

function assertSourceQuantityLimit(line: DeliveryLine, quantity: bigint) {
  if (quantity > qtyAtBase(line.quantity))
    throw new DomainError("delivery_line_over_allocated", `行 ${line.id} 来源数量之和超过行数量；残余必须显式保留为未分配`);
}

/** 来源身份核验：义务与行同物料同单位、计划项属同一义务、列批属义务包件；B 箱不能用 A 件义务消耗 A 额度。 */
function checkSourceIdentity(source: DeliverySource, line: DeliveryLine, refs: IndexedReferences): void {
  const obligation = refs.obligations?.get(source.obligationId);
  if (obligation) {
    if (obligation.materialId !== undefined && obligation.materialId !== line.materialId)
      throw new DomainError("delivery_source_identity", `来源 ${source.id} 的义务物料与行物料不一致，不能跨物料消耗额度`);
    if (obligation.unit !== undefined && obligation.unit !== line.unit)
      throw new DomainError("delivery_source_identity", `来源 ${source.id} 的义务单位与行单位不一致（不换算）`);
  }
  if (line.packageId !== null && obligation?.packageId !== undefined && line.packageId !== obligation.packageId)
    throw new DomainError("delivery_source_identity", "来源义务不属于此行包件；跨包件来源请显式合行保留各自分配");
  if (source.planItemId !== null) {
    const planItem = refs.planItems?.get(source.planItemId);
    if (planItem?.obligationId !== undefined && planItem.obligationId !== source.obligationId)
      throw new DomainError("delivery_source_identity", `来源 ${source.id} 的计划项属于另一义务，不能借用计划额度`);
  }
  if (source.columnBatchId !== null && obligation?.packageId !== undefined) {
    const batch = refs.columnBatches?.get(source.columnBatchId);
    if (batch?.packageId !== undefined && batch.packageId !== obligation.packageId)
      throw new DomainError("delivery_source_identity", `来源 ${source.id} 的列批不属于义务所在包件`);
  }
}

function sourceRoleValidator(facts: DeliveryFacts, documents: Map<string, DeliveryDocument>, lines: Map<string, DeliveryLine>, sources: Map<string, DeliverySource>, refs: IndexedReferences,
  executed?: ReturnType<typeof executedBySource>) {
  return (source: DeliverySource) => {
    const line = lines.get(source.ownerLineId)!;
    const document = documents.get(line.documentId)!;
    checkSourceIdentity(source, line, refs);
    if (source.instructionSourceId !== null) {
      if (!isActualPhase(document.phase))
        throw new DomainError("delivery_source_role", "只有实际交付单据的来源可以承接指令源");
      const target = sources.get(source.instructionSourceId);
      if (!target) throw new DomainError("delivery_reference_broken", `承接的指令源不存在：${source.instructionSourceId}`);
      const targetLine = lines.get(target.ownerLineId)!;
      const targetDocument = documents.get(targetLine.documentId)!;
      // 历史实际可长期指向已关闭/已转移指令源（当时确实开放）；新承接的开放性由命令层余量检查约束。
      if (!isInstructionPhase(targetDocument.phase) || targetDocument.phase === "instruction_draft")
        throw new DomainError("delivery_source_role", "只能承接指令中的来源；草稿/非指令单据不占用");
      // 指令源承接必须同义务同物料同单位：B 箱/另一物料不能借 A 件指令额度。
      if (target.obligationId !== source.obligationId)
        throw new DomainError("delivery_source_identity", "承接指令源的义务必须与实际源同一义务");
      if (targetLine.purpose !== line.purpose || targetLine.currency !== line.currency)
        throw new DomainError("delivery_source_identity", "承接指令源的用途/币种必须与实际行一致");
      if (targetDocument.agreementId !== document.agreementId)
        throw new DomainError("delivery_source_identity", "承接指令源的合同快照必须与实际单据一致");
      if (targetLine.materialId !== line.materialId || targetLine.unit !== line.unit)
        throw new DomainError("delivery_source_identity", "承接指令源的物料/单位与实际行不一致（不换算）");
    }
    if (source.transferredFrom !== null) {
      // 转移承接只属于指令单据；承接后的新指令后续关闭/转移时，承接关系作为历史继续成立。
      if (!isInstructionPhase(document.phase) || document.phase === "instruction_draft")
        throw new DomainError("delivery_source_role", "转移承接来源只属于已下达的指令单据");
      const prior = sources.get(source.transferredFrom);
      if (!prior) throw new DomainError("delivery_reference_broken", `转移来源的原指令源不存在：${source.transferredFrom}`);
      const priorLine = lines.get(prior.ownerLineId)!;
      const priorDocument = documents.get(priorLine.documentId)!;
      if (priorDocument.phase !== "instruction_transferred")
        throw new DomainError("delivery_source_role", "转移承接的原指令必须已标记 transferred");
      if (priorLine.purpose !== line.purpose) throw new DomainError("delivery_transfer_source", "转移承接必须保留原指令用途");
      if (prior.obligationId !== source.obligationId || prior.planItemId !== source.planItemId || prior.columnBatchId !== source.columnBatchId)
        throw new DomainError("delivery_transfer_source", "转移承接必须原样保留原源的义务/计划/列批身份");
      executed ??= executedBySource(facts);
      if (qtyAtBase(source.quantity) !== qtyAtBase(prior.quantity) - executed(prior.id))
        throw new DomainError("delivery_transfer_source", "转移承接数量必须精确等于原源余量（Q−X）");
    }
    if (isInstructionPhase(document.phase) && source.transferredFrom === null && source.instructionSourceId !== null)
      throw new DomainError("delivery_source_role", "指令来源只能来自计划/义务，不能承接其他指令");
  };
}

/** 按截至日已截取的来源链做局部诊断。只返回原因，不能将缺项的快照作为有效事实发布。 */
export function deliveryInstructionIssues(facts: DeliveryFacts, references: DeliveryReferenceIndex, dangling: ReadonlySet<string>) {
  const documents = byId(facts.documents), lines = byId(facts.lines), sources = byId(facts.sources);
  const refs = indexReferences(references);
  const executed = executedBySource(facts);
  const checkRole = sourceRoleValidator(facts, documents, lines, sources, refs, executed);
  const dependents = groupBy(facts.sources, source => source.instructionSourceId ?? source.transferredFrom);
  const byLine = groupBy(facts.sources, source => source.ownerLineId);
  const problems = new Map<DeliverySourceId, string>();
  const checkedLines = new Map<LineId, string | null>();
  function owner(source: DeliverySource) {
    const line = lines.get(source.ownerLineId), document = line && documents.get(line.documentId);
    if (!line || !document) throw new DomainError("delivery_reference_broken", "指令来源的原行或单据缺失或无效");
    return { line, document };
  }
  function instructionIssue(line: DeliveryLine, document: DeliveryDocument) {
    if (!checkedLines.has(line.id)) {
      try {
        validateDeliveryDocument(document);
        if (document.transferredTo && !documents.has(document.transferredTo))
          throw new DomainError("delivery_reference_broken", "转移目标指令不存在");
        positiveQuantity(line.quantity);
        const total = (byLine.get(line.id) ?? []).reduce((sum, item) => sum + qtyAtBase(item.quantity), 0n);
        assertSourceQuantityLimit(line, total);
        checkedLines.set(line.id, null);
      } catch (error) {
        if (!(error instanceof DomainError)) throw error;
        checkedLines.set(line.id, error.message);
      }
    }
    return checkedLines.get(line.id);
  }
  for (const source of facts.sources) {
    const parentId = source.instructionSourceId ?? source.transferredFrom;
    if (dangling.has(source.id)) {
      problems.set(source.id, "截至日无法核实指令或转移来源及其原行");
      continue;
    }
    if (!parentId && !dependents.has(source.id)) continue;
    try {
      const { line, document } = owner(source);
      const parent = parentId && sources.get(parentId);
      const target = parent && owner(parent);
      validateSourceReferences(source, refs);
      checkRole(source);
      if (isInstructionPhase(document.phase)) {
        const problem = instructionIssue(line, document);
        if (problem) { problems.set(source.id, problem); continue; }
        // 历史指令即使后来关闭或转移，已确认执行量仍不能超过原承接量。
        instructionRemaining(source, executed(source.id));
      }
      if (source.instructionSourceId && target && (!target.line.projectId || line.projectId !== target.line.projectId))
        problems.set(source.id, "实际交付与原指令的项目快照不一致");
      if (source.transferredFrom && target && target.document.transferredTo !== document.id)
        problems.set(source.id, "原指令的转移目标与承接单据不一致");
    } catch (error) {
      if (!(error instanceof DomainError)) throw error;
      problems.set(source.id, error.message);
    }
  }
  // 根源异常仅向其承接者传播。每个来源至多入队一次，转移多次也不重复累计。
  for (const [id, reason] of problems) for (const child of dependents.get(id) ?? [])
    if (!problems.has(child.id)) problems.set(child.id, reason);
  return problems;
}

type ReturnSnapshot = Readonly<Record<"materialId" | "unit" | "currency" | "projectId" | "packageId", string | null>>;

export function assertSalesReturnScope(line: ReturnSnapshot, originalLine: ReturnSnapshot,
  agreementId: string | null, originalAgreementId: string | null): void {
  if (originalLine.materialId !== line.materialId || originalLine.unit !== line.unit || originalLine.currency !== line.currency)
    throw new DomainError("delivery_return_incompatible", "退回行与原交付行的物料/单位/币种不一致");
  // 退回沿原交付的项目/合同/单位快照：不随包件后来重绑漂移。
  if (originalLine.projectId !== line.projectId)
    throw new DomainError("delivery_return_incompatible", "退回行项目快照必须沿原交付行，不随包件重绑漂移");
  if (originalLine.packageId !== line.packageId)
    throw new DomainError("delivery_return_incompatible", "退回行与原交付行的包件不一致");
  if (agreementId !== originalAgreementId)
    throw new DomainError("delivery_return_incompatible", "退回单据与原交付单据的合同快照不一致");
}

/** 退回上限按原交付行核实，数量均为正幅值。 */
export function assertSalesReturnTotal(originalId: string, originalQuantity: string, total: string): void {
  if (qtyAtBase(total) > qtyAtBase(originalQuantity))
    throw new DomainError("delivery_return_excess", `原交付行 ${originalId} 的退回总量超过原行数量；补发请另行登记正常交付`);
}

function validateSalesReturnLinks(facts: DeliveryFacts, documents: Map<string, DeliveryDocument>, lines: ReadonlyMap<string, DeliveryLine>): void {
  const returned: Map<string, string> = new Map();
  for (const line of facts.lines) {
    if (line.purpose !== "salesReturn") continue;
    const phase = documents.get(line.documentId)!.phase;
    const draft = phase === "delivery_draft" || phase === "instruction_draft";
    if (line.originalLineId === null) {
      if (draft) continue;
      throw new DomainError("delivery_return_original", "销售退回行必须关联原已确认的正常交付行");
    }
    const originalLine = lines.get(line.originalLineId);
    if (!originalLine)
      throw new DomainError("delivery_return_original", `退回关联的原行不存在：${line.originalLineId}`);
    if (draft) {
      // These two unconditional sameTarget rules still apply to native drafts.
      // Reversal semantics become mandatory only on issue/confirmation.
      if (originalLine.materialId !== line.materialId || originalLine.projectId !== line.projectId)
        throw new DomainError("delivery_return_incompatible", "退回草稿关联原行的物料/项目不一致");
      continue;
    }
    const originalDocument = documents.get(originalLine.documentId)!;
    if (originalDocument.phase !== "delivery_confirmed")
      throw new DomainError("delivery_return_original", "只能退回已确认交付单据中的行；草稿/指令行不能退回");
    if (originalLine.purpose !== "normal")
      throw new DomainError("delivery_return_original", "只能退回正常用途的交付行");
    assertSalesReturnScope(line, originalLine, documents.get(line.documentId)!.agreementId, originalDocument.agreementId);
    if (qtyAtBase(line.quantity) > qtyAtBase(originalLine.quantity)) throw new DomainError("delivery_return_excess", "退回数量超过原行数量");
    if (documents.get(line.documentId)?.phase === "delivery_confirmed") {
      const previous = returned.get(line.originalLineId) ?? "0";
      returned.set(line.originalLineId, sumDecimalStrings([previous, line.quantity]));
    }
  }
  for (const [originalId, total] of returned) {
    const originalLine = lines.get(originalId)!;
    assertSalesReturnTotal(originalId, originalLine.quantity, total);
  }
}

// ---------------------------------------------------------------------------
// 派生查询：已执行 / 余量 / 用途投影（只读推导，不持久化）
// ---------------------------------------------------------------------------

/** 仅归集已确认实际单据，保留整数基数，直到输出时再格式化。 */
function executedBySource(facts: DeliveryFacts): (sourceId: DeliverySourceId) => bigint {
  const documents = byId(facts.documents);
  const confirmedLines = new Set(facts.lines.filter(line => documents.get(line.documentId)?.phase === "delivery_confirmed").map(line => line.id));
  const executions = groupBy(facts.sources, source => confirmedLines.has(source.ownerLineId) ? source.instructionSourceId : null);
  return id => executions.get(id)?.reduce((total, row) => total + qtyAtBase(row.quantity), 0n) ?? 0n;
}

export function executedQuantityOf(facts: DeliveryFacts, instructionSourceId: DeliverySourceId): string {
  return formatQtyBase(executedBySource(facts)(instructionSourceId));
}

export interface InstructionSourceStatus {
  readonly source: DeliverySource;
  readonly documentId: DeliveryDocumentId;
  readonly lineId: LineId;
  readonly acceptedQuantity: string;
  readonly executedQuantity: string;
  readonly remainingQuantity: string;
  readonly netAmount: string | null;
}

function instructionRemaining(source: DeliverySource, used: bigint) {
  const remaining = qtyAtBase(source.quantity) - used;
  if (remaining < 0n) throw new DomainError("undertaking_overexecuted", `指令源 ${source.id} 执行超过承接量`);
  return remaining;
}

/** 开放指令的每个来源及余量（Q−X，仅查询推导）。 */
export function openInstructionSources(facts: DeliveryFacts): readonly InstructionSourceStatus[] {
  const result: InstructionSourceStatus[] = [];
  const open = facts.documents.filter(document => document.phase === "instruction_open");
  if (!open.length) return result;
  const lines = groupByOrder(facts.lines, line => line.documentId);
  const sources = groupByOrder(facts.sources, source => source.ownerLineId);
  const executed = executedBySource(facts);
  for (const document of open) {
    for (const line of lines.get(document.id) ?? []) {
      for (const source of sources.get(line.id) ?? []) {
        const used = executed(source.id);
        const remaining = instructionRemaining(source, used);
        result.push({ source, documentId: document.id, lineId: line.id, acceptedQuantity: source.quantity,
          executedQuantity: formatQtyBase(used), remainingQuantity: formatQtyBase(remaining), netAmount: source.netAmount });
      }
    }
  }
  return result;
}

export interface PurposeProjection {
  readonly perPurpose: ReadonlyArray<{ readonly purpose: LinePurpose; readonly quantity: string }>;
  /** 正常净交付 = normal − salesReturn；gift/afterSales/repairRecycle 各自保留，不抬高/冲减正常履约。 */
  readonly normalNetQuantity: string;
}

/** 只统计已确认实际单据；草稿/指令/导出/重印一律不计实际。 */
export function purposeProjection(facts: DeliveryFacts): PurposeProjection {
  const documents = new Map(facts.documents.map((document) => [document.id, document]));
  const perPurpose = new Map<LinePurpose, bigint>();
  for (const line of facts.lines) {
    const document = documents.get(line.documentId);
    if (document?.phase !== "delivery_confirmed") continue;
    perPurpose.set(line.purpose, (perPurpose.get(line.purpose) ?? 0n) + qtyAtBase(line.quantity));
  }
  const normalNet = (perPurpose.get("normal") ?? 0n) - (perPurpose.get("salesReturn") ?? 0n);
  return {
    perPurpose: LINE_PURPOSES.map((purpose) => ({ purpose, quantity: formatQtyBase(perPurpose.get(purpose) ?? 0n) })),
    normalNetQuantity: formatQtyBase(normalNet),
  };
}

/** 原正常交付行尚可退回的数量（原量 − 已退回）。 */
export function returnableQuantityOf(facts: DeliveryFacts, originalLineId: LineId): string {
  const original = facts.lines.find((line) => line.id === originalLineId);
  if (!original) throw new DomainError("delivery_return_original", `原交付行不存在：${originalLineId}`);
  const documents = new Map(facts.documents.map((document) => [document.id, document]));
  const originalDocument = documents.get(original.documentId);
  if (!originalDocument || originalDocument.phase !== "delivery_confirmed" || original.purpose !== "normal")
    throw new DomainError("delivery_return_original", "只能退回已确认交付的正常用途行");
  let returned = 0n;
  for (const line of facts.lines) {
    const document = documents.get(line.documentId);
    if (line.purpose === "salesReturn" && line.originalLineId === originalLineId && document?.phase === "delivery_confirmed")
      returned += qtyAtBase(line.quantity);
  }
  return formatQtyBase(qtyAtBase(original.quantity) - returned);
}

/** 创建入口的当时关系核对：包件必须有当前项目才封存快照；解析不到就是入口数据不完整，拒绝而非猜空。 */
function requireCurrentProject(currentProjectOf: (packageId: string) => string | null | undefined, packageId: string): string {
  const project = currentProjectOf(packageId);
  if (typeof project !== "string" || project.length === 0)
    throw new DomainError("delivery_project_snapshot", `包件 ${packageId} 缺少当前项目，不能封存项目快照`);
  return project;
}

/** 新动作按全部来源包件捕获共同项目，历史与销售退回仍沿已保存快照。 */
export function captureProjectSnapshot(line: Pick<DeliveryLine, "packageId" | "projectId" | "purpose">, sources: readonly Pick<DeliverySource, "obligationId">[], refs: DeliveryReferenceIndex, currentProjectOf: (packageId: string) => string | null | undefined): string | null {
  if (line.purpose === "salesReturn") return line.projectId;
  const packages = new Set(line.packageId === null ? [] : [line.packageId]);
  for (const source of sources) {
    const id = refs.obligations?.find(obligation => obligation.id === source.obligationId)?.packageId;
    if (id) packages.add(id);
  }
  const projects = new Set([...packages].map(id => requireCurrentProject(currentProjectOf, id)));
  if (projects.size > 1) throw new DomainError("delivery_project_snapshot", "来源包件当前分属不同项目，不能合到同一交付明细");
  return projects.size ? [...projects][0]! : line.projectId;
}

/** 按项目快照统计正常净交付；调用方先按物料/单位/币种/量价分组，历史不随包件重绑漂移。 */
export function confirmedProjectTotals(facts: DeliveryFacts): ReadonlyArray<{ readonly projectId: string | null; readonly quantity: string }> {
  const documents = new Map(facts.documents.map((document) => [document.id, document]));
  const order: Array<string | null> = [];
  const totals = new Map<string | null, bigint>();
  for (const line of facts.lines) {
    const document = documents.get(line.documentId);
    if (document?.phase !== "delivery_confirmed" || (line.purpose !== "normal" && line.purpose !== "salesReturn")) continue;
    const key = line.projectId ?? null;
    if (!totals.has(key)) { totals.set(key, 0n); order.push(key); }
    totals.set(key, totals.get(key)! + (line.purpose === "salesReturn" ? -qtyAtBase(line.quantity) : qtyAtBase(line.quantity)));
  }
  return order.map((projectId) => ({ projectId, quantity: formatQtyBase(totals.get(projectId)!) }));
}

// ---------------------------------------------------------------------------
// 宿主 reservationBalance 同口径占用校验（业务入口提前报同类错误）
// ---------------------------------------------------------------------------

export interface ReservationPlanItem {
  readonly id: string;
  readonly logicalItemId: string;
  readonly share: number;
  readonly seriesId: string;
  /** 计划项归属义务：占用校验只统计本义务的计划桶，不混入其他义务/包件的计划。 */
  readonly obligationId: string;
  /** 历史版本项也传入以解析稳定桶身份，只有 current 项贡献 P。 */
  readonly current: boolean;
  readonly quantity: string;
}

export interface ReservationCheckInput {
  readonly obligation: { readonly id: string; readonly quantity: string };
  readonly planItems: readonly ReservationPlanItem[];
  readonly facts: DeliveryFacts;
}

export interface ReservationViolation {
  readonly code: "reservation_over_plan" | "reservation_over_obligation" | "reservation_plan_required";
  readonly message: string;
}

export interface ReservationReport {
  readonly buckets: ReadonlyArray<{
    readonly key: string;
    readonly planned: string;
    readonly executed: string;
    readonly openReserved: string;
    readonly usage: string;
    readonly occupied: string;
  }>;
  readonly directOccupied: string;
  readonly totalOccupied: string;
  readonly obligationQuantity: string;
  readonly violations: readonly ReservationViolation[];
}

/**
 * 义务下每稳定 logical_item+share 桶：
 * E = 累计正向正常实际（confirmed + purpose normal），R = 开放指令 Q−X，U = E + R；
 * 当前计划 P 时 U ≤ P 且占用 P，否则占用 U；所有桶 + 无计划直接占用 ≤ 义务数量。
 */
export function reservationBalance(input: ReservationCheckInput): ReservationReport {
  const { obligation, planItems, facts } = input;
  const documents = new Map(facts.documents.map((document) => [document.id, document]));
  const lines = new Map(facts.lines.map((line) => [line.id, line]));
  const sources = new Map(facts.sources.map((source) => [source.id, source]));
  // 全部历史计划项参与桶身份解析（同 logical/share 换版后仍归同一桶），只有本义务的 current 项贡献 P。
  const planById = new Map(planItems.map((item) => [item.id, item]));
  const bucketOf = (source: DeliverySource): string | null => {
    let planItemId = source.planItemId;
    if (planItemId === null && source.instructionSourceId !== null) {
      const instructionSource = sources.get(source.instructionSourceId);
      planItemId = instructionSource?.planItemId ?? null;
    }
    if (planItemId === null) return null;
    const item = planById.get(planItemId);
    return item && item.obligationId === obligation.id ? `${item.seriesId}/${item.logicalItemId}/${item.share}` : null;
  };
  const planned = new Map<string, bigint>();
  for (const item of planItems) {
    if (!item.current || item.obligationId !== obligation.id) continue;
    const key = `${item.seriesId}/${item.logicalItemId}/${item.share}`;
    planned.set(key, (planned.get(key) ?? 0n) + qtyAtBase(item.quantity));
  }
  const executed = new Map<string, bigint>();
  let directExecuted = 0n;
  for (const source of facts.sources) {
    if (source.obligationId !== obligation.id) continue;
    const line = lines.get(source.ownerLineId);
    const document = line ? documents.get(line.documentId) : undefined;
    if (document?.phase !== "delivery_confirmed" || line?.purpose !== "normal") continue;
    const key = bucketOf(source);
    if (key === null) directExecuted += qtyAtBase(source.quantity);
    else executed.set(key, (executed.get(key) ?? 0n) + qtyAtBase(source.quantity));
  }
  const reserved = new Map<string, bigint>();
  let directReserved = 0n;
  for (const status of openInstructionSources(facts)) {
    if (status.source.obligationId !== obligation.id || lines.get(status.lineId)?.purpose !== "normal") continue;
    const key = bucketOf(status.source);
    const remaining = qtyAtBase(status.remainingQuantity);
    if (key === null) directReserved += remaining;
    else reserved.set(key, (reserved.get(key) ?? 0n) + remaining);
  }
  const violations: ReservationViolation[] = [];
  const keys = new Set([...planned.keys(), ...executed.keys(), ...reserved.keys()]);
  let total = directExecuted + directReserved;
  const buckets = [...keys].sort().map((key) => {
    const P = planned.get(key) ?? 0n;
    const E = executed.get(key) ?? 0n;
    const R = reserved.get(key) ?? 0n;
    const usage = E + R;
    let occupied: bigint;
    if (P > 0n) {
      if (usage > P)
        violations.push({ code: "reservation_over_plan", message: `计划桶 ${key} 的占用（已执行 ${formatQtyBase(E)} + 开放指令 ${formatQtyBase(R)}）超过当前计划 ${formatQtyBase(P)}` });
      occupied = P;
    } else {
      if (E > 0n) violations.push({ code: "reservation_plan_required", message: `已有执行的计划份额 ${key} 必须保留在当前计划版本中` });
      occupied = usage;
    }
    total += occupied;
    return { key, planned: formatQtyBase(P), executed: formatQtyBase(E), openReserved: formatQtyBase(R), usage: formatQtyBase(usage), occupied: formatQtyBase(occupied) };
  });
  const obligationQuantity = qtyAtBase(obligation.quantity);
  if (total > obligationQuantity)
    violations.push({ code: "reservation_over_obligation", message: `义务 ${obligation.id} 总占用 ${formatQtyBase(total)} 超过确认数量 ${obligation.quantity}` });
  return {
    buckets, directOccupied: formatQtyBase(directExecuted + directReserved),
    totalOccupied: formatQtyBase(total), obligationQuantity: obligation.quantity, violations,
  };
}

// ---------------------------------------------------------------------------
// 显式合行 / 拆行（仅草稿单据）
// ---------------------------------------------------------------------------

function draftOf(facts: DeliveryFacts, documentId: DeliveryDocumentId): DeliveryDocument {
  const document = facts.documents.find((item) => item.id === documentId);
  if (!document) throw new DomainError("delivery_document_missing", `单据不存在：${documentId}`);
  if (document.phase !== "instruction_draft" && document.phase !== "delivery_draft")
    throw new DomainError("delivery_phase_edit", "已下达指令/已确认交付的单据不可编辑行结构；更正请另记事实");
  return document;
}

/** 合并兼容性：材质/单位/币种/用途/价税/价格版本/单价一致，且同单据、同项目快照、同退回关联。
 * 跨包件不机械阻断：同项目、同合同（同单据头）、其余兼容时可显式合到一行（package=null 表示多包件）；
 * 每份来源保留 obligation（包件/义务追溯），真实行不因来源不同被机械拆开。 */
export function deliveryMergeCompatibility(lines: readonly DeliveryLine[]): ReturnType<typeof mergeCompatibility> & { reasons: Array<{ code: string; detail: string }> } {
  const check = mergeCompatibility(lines.map(businessView));
  const reasons = [...check.reasons];
  const [first, ...rest] = lines;
  for (const line of rest) {
    if (line.documentId !== first.documentId) reasons.push({ code: "document_differs", detail: "只能合并在同一草稿单据内的行" });
    if ((line.projectId ?? null) !== (first.projectId ?? null)) reasons.push({ code: "project_differs", detail: "项目快照不同，不能合并" });
    if ((line.originalLineId ?? null) !== (first.originalLineId ?? null)) reasons.push({ code: "original_line_differs", detail: "退回关联不同，不能合并" });
  }
  return { ok: reasons.length === 0, reasons };
}

export interface DeliveryDocumentDraft {
  readonly lines: readonly DeliveryLine[];
  readonly sources: readonly DeliverySource[];
}

/** 显式合行：数量求和、金额按行规则重算（结构变更导致的合计差返回给 UI 呈现）；
 * 来源随行合并后从新真实行金额按数量权重重新守恒分摊（不沿用旧源金额、不按来源重乘单价），
 * 跨包件来源各自保留 obligation/包件追溯；同包件时行保留包件，跨包件时行 package=null、项目快照保留。 */
export function mergeDeliveryLines(facts: DeliveryFacts, documentId: DeliveryDocumentId, lineIds: readonly LineId[], newLineId: LineId): DeliveryDocumentDraft & { readonly recomputeDelta: { readonly net: bigint; readonly tax: bigint; readonly gross: bigint } } {
  // 仅借用草稿阶段校验（非草稿单据不可合行）；单据本身不参与合行结果。
  draftOf(facts, documentId);
  const picked = lineIds.map((id) => {
    const line = facts.lines.find((item) => item.id === id);
    if (!line || line.documentId !== documentId) throw new DomainError("line_missing", `行不存在或不属于本单据：${id}`);
    return line;
  });
  const check = deliveryMergeCompatibility(picked);
  if (!check.ok) throw new DomainError("merge_incompatible", `行不可合并：${check.reasons.map((reason) => reason.code).join(", ")}`);
  const first = picked[0];
  const samePackage = picked.every((line) => line.packageId === first.packageId);
  const merged = buildDeliveryLine({
    ...first, id: newLineId, packageId: samePackage ? first.packageId : null, projectId: first.projectId,
    quantity: sumDecimalStrings(picked.map((line) => line.quantity)),
  });
  const sumOf = (pick: (line: DeliveryLine) => string | null): bigint =>
    picked.reduce((acc, line) => acc + amountMinor(pick(line), line.currency), 0n);
  const recomputeDelta = {
    net: amountMinor(merged.netAmount, merged.currency) - sumOf((line) => line.netAmount),
    tax: amountMinor(merged.taxAmount, merged.currency) - sumOf((line) => line.taxAmount),
    gross: amountMinor(merged.grossAmount, merged.currency) - sumOf((line) => line.grossAmount),
  };
  const kept = facts.lines.filter((line) => line.documentId === documentId && !lineIds.includes(line.id));
  const lines = [...kept.slice(0, first.order - 1), merged, ...kept.slice(first.order - 1)]
    .map((line, index) => ({ ...line, order: index + 1 }));
  const moved = facts.sources
    .filter((source) => lineIds.includes(source.ownerLineId))
    .sort((a, b) => {
      const orderA = facts.lines.find((line) => line.id === a.ownerLineId)!.order;
      const orderB = facts.lines.find((line) => line.id === b.ownerLineId)!.order;
      return orderA - orderB || a.order - b.order;
    });
  // 从合并后的新真实行金额重新守恒分摊（102.21 → 102.22 时旧源金额总和不数、不重乘单价）。
  let allocationIndex = 0;
  const reallocated = allocateLineSources(merged, moved.map((source) => ({
    obligationId: source.obligationId, planItemId: source.planItemId, columnBatchId: source.columnBatchId,
    instructionSourceId: source.instructionSourceId, quantity: source.quantity,
  })), () => moved[allocationIndex++]!.id);
  const newMoved = moved.map((source, index) => ({
    ...source, ownerLineId: newLineId, order: index + 1,
    netAmount: reallocated.sources[index].netAmount, taxAmount: reallocated.sources[index].taxAmount, grossAmount: reallocated.sources[index].grossAmount,
  }));
  const others = facts.sources.filter((source) => !lineIds.includes(source.ownerLineId));
  return { lines, sources: [...others.filter((source) => facts.lines.some((line) => line.documentId === documentId && line.id === source.ownerLineId)), ...newMoved], recomputeDelta };
}

export interface SplitSourceShare {
  readonly sourceId: string;
  /** 该来源在新行中的份额；同一来源可拆到多个新行，累计须恰等于原来源数量。 */
  readonly quantity: string;
}

export interface SplitPart {
  readonly quantity: string;
  /** 原行来源在新行间的显式数量份额归属（同一来源可跨多行拆分，不静默丢弃）。 */
  readonly sources: readonly SplitSourceShare[];
}

/** 显式拆行：数量精确拆分、逐行独立舍入；原行来源按显式数量份额跨新行归属（同源可拆 2+8），
 * 每源累计恰等原量、各行量/钱守恒（金额从各新行金额分摊，不按来源重乘单价）。 */
export function splitDeliveryLine(facts: DeliveryFacts, documentId: DeliveryDocumentId, lineId: LineId, parts: readonly SplitPart[], newIds: readonly LineId[], allocateSourceId: () => DeliverySourceId): DeliveryDocumentDraft & { readonly totalDelta: { readonly net: bigint; readonly tax: bigint; readonly gross: bigint } } {
  // 仅借用草稿阶段校验（非草稿单据不可拆行）；单据本身不参与拆行结果。
  draftOf(facts, documentId);
  const line = facts.lines.find((item) => item.id === lineId);
  if (!line || line.documentId !== documentId) throw new DomainError("line_missing", `行不存在或不属于本单据：${lineId}`);
  if (parts.length !== newIds.length || parts.length < 1) throw new DomainError("split_parts", "拆分份额与新行 ID 数量必须一致且至少 1 份");
  const idSet = new Set(newIds);
  if (idSet.size !== newIds.length) throw new DomainError("split_ids_duplicate", "拆分行 ID 必须唯一");
  const originalSources = facts.sources.filter((source) => source.ownerLineId === lineId);
  const shareTotals = new Map<string, bigint>();
  let quantitySum = 0n;
  const newLines: DeliveryLine[] = [];
  const newSources: DeliverySource[] = [];
  for (const [index, part] of parts.entries()) {
    positiveQuantity(part.quantity);
    quantitySum += qtyAtBase(part.quantity);
    const partLine = buildDeliveryLine({ ...line, id: newIds[index], quantity: part.quantity });
    newLines.push(partLine);
    const assigned = part.sources.map((share) => {
      const source = originalSources.find((item) => item.id === share.sourceId);
      if (!source) throw new DomainError("delivery_source_order", `拆分归属的来源不存在或不属于原行：${share.sourceId}`);
      positiveQuantity(share.quantity);
      shareTotals.set(share.sourceId, (shareTotals.get(share.sourceId) ?? 0n) + qtyAtBase(share.quantity));
      return { source, quantity: share.quantity };
    });
    const partSources = assigned.map(({ source }, order) => ({ ...source, id: ids.deliverySource(allocateSourceId()), ownerLineId: newIds[index], order: order + 1, quantity: assigned[order].quantity }));
    if (partSources.length) {
      const reallocated = allocateLineSources(partLine, partSources.map((source) => ({
        obligationId: source.obligationId, planItemId: source.planItemId, columnBatchId: source.columnBatchId,
        instructionSourceId: source.instructionSourceId, quantity: source.quantity,
      })), () => partSources[0].id);
      // 金额从各新行金额分摊（不重乘单价）；来源身份新发，义务/计划/列批/指令承接关系原样随行。
      newSources.push(...partSources.map((source, order) => {
        const amounts = reallocated.sources[order];
        return { ...source, netAmount: amounts.netAmount, taxAmount: amounts.taxAmount, grossAmount: amounts.grossAmount };
      }));
    }
  }
  for (const source of originalSources) {
    const assignedTotal = shareTotals.get(source.id) ?? 0n;
    if (assignedTotal !== qtyAtBase(source.quantity))
      throw new DomainError("delivery_source_order", `原行来源 ${source.id} 的份额累计 ${formatQtyBase(assignedTotal)} 必须恰等于原来源数量 ${source.quantity}；不能静默丢弃或发明来源量`);
  }
  if (quantitySum !== qtyAtBase(line.quantity))
    throw new DomainError("split_quantity_mismatch", "拆分数量之和必须精确等于原行数量");
  const kept = facts.lines.filter((item) => item.documentId === documentId && item.id !== lineId);
  const ordered = [...kept.slice(0, line.order - 1), ...newLines, ...kept.slice(line.order - 1)]
    .map((item, index) => ({ ...item, order: index + 1 }));
  const others = facts.sources.filter((source) => source.ownerLineId !== lineId && ordered.some((item) => item.id === source.ownerLineId));
  const sumOf = (pick: (l: DeliveryLine) => string | null): bigint => newLines.reduce((acc, l) => acc + amountMinor(pick(l), l.currency), 0n);
  return {
    lines: ordered, sources: [...others, ...newSources],
    totalDelta: {
      net: sumOf((l) => l.netAmount) - amountMinor(line.netAmount, line.currency),
      tax: sumOf((l) => l.taxAmount) - amountMinor(line.taxAmount, line.currency),
      gross: sumOf((l) => l.grossAmount) - amountMinor(line.grossAmount, line.currency),
    },
  };
}

// ---------------------------------------------------------------------------
// 阶段命令的领域结果（命令层转成原子事务操作）
// ---------------------------------------------------------------------------

/** 下达指令：draft → open；要求真实日期与至少一行；快照封存（行/源不再可编辑）。 */
export function issueInstructionDocument(facts: DeliveryFacts, documentId: DeliveryDocumentId, refs?: DeliveryReferenceIndex): DeliveryDocument {
  const document = facts.documents.find((item) => item.id === documentId);
  if (!document) throw new DomainError("delivery_document_missing", `单据不存在：${documentId}`);
  requirePhaseTransition(document.phase, "instruction_open");
  const lines = facts.lines.filter((line) => line.documentId === documentId);
  if (!lines.length) throw new DomainError("delivery_empty_document", "下达指令前必须保存真实行");
  calendarDate(document.date);
  const next: DeliveryDocument = { ...document, phase: "instruction_open" };
  validateDeliveryFacts({ ...facts, documents: facts.documents.map((item) => item.id === documentId ? next : item) }, refs);
  return next;
}

export interface TransferResult {
  readonly closedDocument: DeliveryDocument;
  readonly newDocument: DeliveryDocument;
  readonly lines: readonly DeliveryLine[];
  readonly sources: readonly DeliverySource[];
}

/** 转移余量：旧指令 → transferred；新指令逐真实行承接「原行数量 − 该行全部原来源已确认执行量」的正余量
 * （等价于原未分配残量 + 各源余量；未分配不当已执行、不被丢弃），无来源行同样承接；
 * 源只承接其自身正余量（qty = Q−X 精确），保留 transferredFrom、不造零源、不改原 Q、不凭空制造来源，
 * 未分配残量沿 allocateLineSources 显式保留在新行上。
 * currentProjectOf 是创建入口的当时关系核对：新行从包件当前项目重新捕获快照，不继承旧快照；
 * 未提供时（纯领域回放）沿用原行快照。 */
export function transferInstructionRemainder(facts: DeliveryFacts, fromId: DeliveryDocumentId, input: { readonly id: DeliveryDocumentId; readonly documentNo: string; readonly date: string; readonly note?: string | null }, allocateLineId: () => LineId, refs?: DeliveryReferenceIndex, currentProjectOf?: (packageId: string) => string | null | undefined): TransferResult {
  const from = facts.documents.find((item) => item.id === fromId);
  if (!from) throw new DomainError("delivery_document_missing", `指令不存在：${fromId}`);
  requirePhaseTransition(from.phase, "instruction_transferred");
  const openSources = openInstructionSources(facts).filter((status) => status.documentId === fromId);
  // 同权来源的分币余数取决于业务顺序，不能使用宿主的物理返回次序。
  const remainingByLine = groupBy(openSources, status => qtyAtBase(status.remainingQuantity) > 0n ? status.lineId : null);
  // 按原真实行聚合已确认执行量：新行余量 = 原行数量 − Σ原来源已执行（= 原未分配 + 各源余量）。
  const executedOfLine = new Map<string, bigint>();
  for (const status of openSources)
    executedOfLine.set(status.lineId, (executedOfLine.get(status.lineId) ?? 0n) + qtyAtBase(status.executedQuantity));
  const carried = facts.lines
    .filter((line) => line.documentId === fromId)
    .sort((a, b) => a.order - b.order)
    .map((line) => ({ line, remainder: qtyAtBase(line.quantity) - (executedOfLine.get(line.id) ?? 0n) }))
    .filter((entry) => entry.remainder > 0n);
  if (!carried.length)
    throw new DomainError("delivery_transfer_empty", "指令已全部执行，没有可转移余量；请直接关闭指令");
  const newDocument: DeliveryDocument = {
    id: ids.deliveryDocument(input.id), phase: "instruction_open", documentNo: input.documentNo,
    date: calendarDate(input.date), agreementId: from.agreementId, note: input.note ?? null,
    closedDate: null, closedReason: null, transferredTo: null,
  };
  const closedDocument: DeliveryDocument = { ...from, phase: "instruction_transferred", transferredTo: newDocument.id };
  // 按原真实行承接：新行数量 = 该行未执行余量（含未分配），单价/口径原样，金额按行规则重算；
  // 来源仅承接各自正余量，剩余部分作为新行的未分配残量沿守恒分摊保留。
  const lines: DeliveryLine[] = [];
  const sources: DeliverySource[] = [];
  let sourceSeq = 0;
  for (const { line: originalLine, remainder } of carried) {
    const statuses = remainingByLine.get(originalLine.id) ?? [];
    const lineId = ids.line(allocateLineId());
    const projectId = currentProjectOf
      ? captureProjectSnapshot(originalLine, statuses.map(status => status.source), refs ?? {}, currentProjectOf)
      : originalLine.projectId;
    const newLine = buildDeliveryLine({ ...originalLine, id: lineId, documentId: newDocument.id, order: lines.length + 1, projectId, quantity: formatQtyBase(remainder) });
    lines.push(newLine);
    const allocation = allocateLineSources(newLine, statuses.map((status) => ({
      obligationId: status.source.obligationId, planItemId: status.source.planItemId, columnBatchId: status.source.columnBatchId,
      quantity: status.remainingQuantity,
    })), () => ids.deliverySource("dls_transfer_" + lineId + "_" + (++sourceSeq)));
    sources.push(...allocation.sources.map((source, index) => ({ ...source, order: index + 1, transferredFrom: statuses[index].source.id })));
  }
  const mergedFacts: DeliveryFacts = {
    documents: [...facts.documents.map((item) => item.id === fromId ? closedDocument : item), newDocument],
    lines: [...facts.lines, ...lines],
    sources: [...facts.sources, ...sources],
  };
  validateDeliveryFacts(mergedFacts, refs);
  return { closedDocument, newDocument, lines, sources };
}

/** 关闭指令：open → closed + 理由/日期；不改义务、不删实际；剩余回到仍生效计划的未承接。 */
export function closeInstructionDocument(facts: DeliveryFacts, documentId: DeliveryDocumentId, closedDate: string, reason: string): DeliveryDocument {
  const document = facts.documents.find((item) => item.id === documentId);
  if (!document) throw new DomainError("delivery_document_missing", `指令不存在：${documentId}`);
  requirePhaseTransition(document.phase, "instruction_closed");
  calendarDate(closedDate);
  if (!reason.trim()) throw new DomainError("delivery_close_fields", "关闭指令必须填写理由");
  return { ...document, phase: "instruction_closed", closedDate, closedReason: reason.trim(), transferredTo: null };
}

/** 实际登记的领域校验：逐源承接 ≤ 开放指令余量、退回关联合法、事实闭合、占用不超（提前报同类可懂错误）。 */
export function validateRegistration(facts: DeliveryFacts, document: DeliveryDocument, refs?: DeliveryReferenceIndex): readonly ReservationViolation[] {
  const merged: DeliveryFacts = { documents: [...facts.documents, document], lines: facts.lines, sources: facts.sources };
  validateDeliveryFacts({ ...merged, lines: [...facts.lines], sources: [...facts.sources] }, refs);
  return [];
}
