/**
 * 交付命令层：把领域契约转成宿主原子事务操作。
 * 三实体与原生守卫由随包 manifest 统一声明；未完成实际模型绑定/原生规则登记时禁止提交。
 *
 * 关键行为：
 * - 保存/更新草稿（头+行+拟定源）一笔事务；不用多次单表写冒充事务。
 * - 下达指令 draft→open、确认交付 draft→confirmed、直接登记实际，全部逐源核对开放指令余量。
 * - 实际登记对涉及的每张开放指令写 guard 递增（expectedDigest + source_revision+1）：
 *   双窗口竞争同一余量时第二笔整事务被宿主冲突拒绝，不截断 allocation、不重提全未分配。
 * - 项目快照：创建/确认/转移入口从包件当前关系捕获并封存；历史读快照，不随包件改项目漂移。
 */
import type { TransactionOperation, TransactionPlan, TransactionValue } from "@vibetable/plugin-sdk";
import type { AuthorityRow } from "./authority.ts";
import { MODEL_ID } from "./domain/binding.ts";
import { authorityRefs, ids, type DeliveryDocumentId, type DeliverySourceId, type LineId } from "./domain/ids.ts";
import {
  allocateLineSources,
  buildDeliveryLine,
  captureProjectSnapshot,
  closeInstructionDocument,
  deliveryInstructionIssues,
  emptyDeliveryFacts,
  issueInstructionDocument,
  openInstructionSources,
  quantitiesEqualPrecise,
  reservationBalance,
  returnableQuantityOf,
  transferInstructionRemainder,
  validateDeliveryFacts,
  type DeliveryDocument,
  type DeliveryFacts,
  type DeliveryLine,
  type DeliveryLineInput,
  readDeliveryPhase,
  type DeliverySource,
  type DeliverySourceShare,
  type ReservationPlanItem,
} from "./domain/delivery.ts";
import { readLinePurpose, readTaxBasis, sumDecimalStrings, type LinePurpose, type TaxBasis } from "./domain/line.ts";
import { readCurrency } from "./domain/rules.ts";
import { compareDecimal, parseDecimal } from "./domain/decimal.ts";

export const deliveryEntities = ["delivery_documents", "delivery_lines", "delivery_sources"] as const;

/** 交付界面需要的只读事实来源（复用计划实体和三个交付实体）。 */
export const deliveryReadEntities = [
  ...deliveryEntities,
  "packages", "projects", "agreements", "materials", "obligations", "price_versions", "column_batches",
  "package_agreement_bindings", "delivery_series", "delivery_plan_versions", "delivery_plan_items", "delivery_plan_logical_items",
] as const;
export type DeliveryRows = Readonly<Record<string, readonly AuthorityRow[]>>;

export function requiredRow(rows: readonly AuthorityRow[], id: string, label: string) {
  const row = rows.find((item) => item.id === id);
  if (!row) throw new Error("请选择有效的" + label);
  return row;
}

type Values = Readonly<Record<string, TransactionValue>>;
const create = (entity: string, tempId: string, values: Values): TransactionOperation => ({ entity, kind: "create", tempId, values });
const ref = (entity: string, tempId: string) => ({ entity, tempId });

export function transaction(operations: TransactionOperation[]): TransactionPlan {
  if (!operations.length || operations.length > 1000) throw new Error("每笔事务需要 1 至 1000 项操作，请调整本次范围");
  return { contract: "vibetable.transaction-plan.v1", modelId: MODEL_ID, operations };
}

// ---------------------------------------------------------------------------
// 权威行 → 领域事实
// ---------------------------------------------------------------------------

function valueText(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/** canonical ↔ domain 可逆适配（复用 authority-model 模式）：真实宿主 15 位 ID 加品牌前缀进入领域，
 * 写回时去掉前缀恢复 canonical；不删品牌安全、不伪造宿主 ID。 */
export const authorityDeliveryIds = {
  document: (canonical: string): ReturnType<typeof ids.deliveryDocument> => ids.deliveryDocument(`dld_${canonical}`),
  line: (canonical: string): ReturnType<typeof ids.line> => ids.line(`ln_${canonical}`),
  source: (canonical: string): ReturnType<typeof ids.deliverySource> => ids.deliverySource(`dls_${canonical}`),
};
export const canonicalDeliveryIds = {
  document: (id: string): string => ids.deliveryDocument(id).slice(4),
  line: (id: string): string => ids.line(id).slice(3),
  source: (id: string): string => ids.deliverySource(id).slice(4),
};

export function deliveryFactsFromRows(rows: DeliveryRows): DeliveryFacts {
  if (!rows.delivery_documents || !rows.delivery_lines || !rows.delivery_sources)
    throw new Error("交付实体尚未纳入本工作区模型绑定，无法读取交付单据");
  const facts = decodeDeliveryRows(rows);
  validateDeliveryFacts(facts, referenceIndex(rows));
  return facts;
}

/** 数量核对单独记录缺项，不暴露可绕过严格校验的事实对象。 */
export function deliveryQuantityIssues(rows: DeliveryRows, dangling: ReadonlySet<string>) {
  const failed = new Set<AuthorityRow>();
  const facts = decodeDeliveryRows(rows, row => failed.add(row));
  const cut = new Set(facts.sources.filter(source => dangling.has(canonicalDeliveryIds.source(source.id))).map(source => source.id));
  const issues = new Map<string, string>();
  for (const [id, reason] of deliveryInstructionIssues(facts, referenceIndex(rows), cut))
    issues.set(canonicalDeliveryIds.source(id), "指令来源待核对，" + reason);
  for (const row of rows.delivery_sources) if (failed.has(row))
    issues.set(row.id, "交付来源信息缺失或无效");
  return issues;
}

function decodeDeliveryRows(rows: DeliveryRows, onInvalid?: (row: AuthorityRow) => void): DeliveryFacts {
  function read<T>(items: readonly AuthorityRow[], decode: (row: AuthorityRow) => T) {
    if (!onInvalid) return items.map(decode);
    const values: T[] = [];
    for (const row of items) {
      try { values.push(decode(row)); }
      catch { onInvalid(row); }
    }
    return values;
  }
  const documents: DeliveryDocument[] = read(rows.delivery_documents, (row) => ({
    id: authorityDeliveryIds.document(row.id), phase: readDeliveryPhase(row.values.phase), documentNo: String(row.values.document_no ?? ""),
    date: String(row.values.date ?? ""), agreementId: valueText(row.values.agreement), note: typeof row.values.note === "string" ? row.values.note : null,
    closedDate: valueText(row.values.closed_date), closedReason: valueText(row.values.closed_reason),
    transferredTo: valueText(row.values.transferred_to) === null ? null : authorityDeliveryIds.document(valueText(row.values.transferred_to)!),
  }));
  const documentByCanonical = new Map(documents.map(document => [canonicalDeliveryIds.document(document.id), document.id]));
  const lines: DeliveryLine[] = read(rows.delivery_lines, (row) => ({
    id: authorityDeliveryIds.line(row.id), documentId: documentByCanonical.get(String(row.values.document)) ?? authorityDeliveryIds.document(String(row.values.document)), order: Number(row.values.order ?? 0),
    packageId: valueText(row.values.package), projectId: valueText(row.values.project), materialId: authorityRefs.material(row.values.material),
    unit: String(row.values.unit ?? ""), purpose: readLinePurpose(row.values.purpose), quantity: String(row.values.quantity ?? ""),
    priceVersionId: authorityRefs.priceVersion(row.values.price_version), priceNote: valueText(row.values.price_note),
    unitPrice: valueText(row.values.unit_price), currency: readCurrency(row.values.currency),
    taxBasis: readTaxBasis(row.values.tax_basis), taxRate: valueText(row.values.tax_rate),
    netAmount: valueText(row.values.net_amount), taxAmount: valueText(row.values.tax_amount), grossAmount: valueText(row.values.gross_amount),
    originalLineId: valueText(row.values.original_line) === null ? null : authorityDeliveryIds.line(valueText(row.values.original_line)!),
  }));
  const lineByCanonical = new Map(lines.map(line => [canonicalDeliveryIds.line(line.id), line.id]));
  const sources: DeliverySource[] = read(rows.delivery_sources, (row) => ({
    id: authorityDeliveryIds.source(row.id), ownerLineId: lineByCanonical.get(String(row.values.owner_line)) ?? authorityDeliveryIds.line(String(row.values.owner_line)), order: Number(row.values.order ?? 0),
    obligationId: String(row.values.obligation ?? ""), planItemId: valueText(row.values.plan_item),
    columnBatchId: valueText(row.values.column_batch), instructionSourceId: valueText(row.values.instruction_source) === null ? null : authorityDeliveryIds.source(valueText(row.values.instruction_source)!),
    transferredFrom: valueText(row.values.transferred_from) === null ? null : authorityDeliveryIds.source(valueText(row.values.transferred_from)!), quantity: String(row.values.quantity ?? ""),
    netAmount: valueText(row.values.net_amount), taxAmount: valueText(row.values.tax_amount), grossAmount: valueText(row.values.gross_amount),
  }));
  return { documents, lines, sources };
}

export function referenceIndex(rows: DeliveryRows) {
  return {
    obligations: rows.obligations?.map((row) => ({ id: row.id, materialId: valueText(row.values.material) ?? undefined, unit: valueText(row.values.unit) ?? undefined, packageId: valueText(row.values.package) ?? undefined })),
    planItems: rows.delivery_plan_items?.map((row) => ({ id: row.id, obligationId: valueText(row.values.obligation) ?? undefined })),
    columnBatches: rows.column_batches?.map((row) => ({ id: row.id, packageId: valueText(row.values.package) ?? undefined })),
    materials: rows.materials?.map((row) => ({ id: row.id })),
    packages: rows.packages?.map((row) => ({ id: row.id })),
    agreements: rows.agreements?.map((row) => ({ id: row.id })),
  };
}

/** 计划项 → 预留校验桶输入：全部历史项参与桶解析，仅 current 贡献 P；携带义务 scope。 */
export function currentPlanItems(rows: DeliveryRows): readonly ReservationPlanItem[] {
  const series = rows.delivery_series ?? [];
    const logicals = rows.delivery_plan_logical_items ?? [];
  const currentVersions = new Set(series.map((item) => item.values.current_version).filter(Boolean));
  const logicalOf = new Map(logicals.map((item) => [item.id, item]));
  return (rows.delivery_plan_items ?? [])
    .filter((item) => logicalOf.has(String(item.values.logical_item)))
    .map((item) => {
      const logical = logicalOf.get(String(item.values.logical_item))!;
      return {
        id: item.id, logicalItemId: String(item.values.logical_item), share: Number(item.values.share ?? 1),
        seriesId: String(logical.values.series ?? ""), obligationId: String(item.values.obligation ?? logical.values.obligation ?? ""),
        current: currentVersions.has(item.values.plan_version), quantity: String(item.values.quantity ?? "0"),
      };
    });
}

function checkReservation(rows: DeliveryRows, facts: DeliveryFacts, sources: readonly DeliverySource[]): void {
  for (const obligationId of new Set(sources.map(source => source.obligationId))) {
    const obligation = requiredRow(rows.obligations ?? [], obligationId, "确认来源（义务）");
    const report = reservationBalance({ obligation: { id: obligationId, quantity: String(obligation.values.quantity) }, planItems: currentPlanItems(rows), facts });
    if (report.violations.length) throw new Error(report.violations.map(violation => violation.message).join("；"));
  }
}

/** 包件 → 当前项目（创建/确认入口封存项目快照的唯一来源）。 */
export function projectOfPackage(rows: DeliveryRows, packageId: string | null): string | null {
  if (packageId === null) return null;
  const pkg = requiredRow(rows.packages ?? [], packageId, "包件");
  const project = valueText(pkg.values.project);
  if (project === null) throw new Error("包件缺少所属项目，不能封存项目快照");
  return project;
}

// ---------------------------------------------------------------------------
// 草稿输入
// ---------------------------------------------------------------------------

export interface SourceDraftInput {
  readonly recordId?: string;
  readonly obligation: string;
  readonly planItem?: string | null;
  readonly columnBatch?: string | null;
  readonly instructionSource?: string | null;
  readonly quantity: string;
}

export interface LineDraftInput {
  readonly recordId?: string;
  readonly packageId: string | null;
  /** 本次编辑合行前的包件依据；只用于同事务读守卫，不写为业务余额或历史归属。 */
  readonly scopePackages?: readonly string[];
  /** 显式项目快照：跨包件合行（package=null）或退回行必须提供；普通行从包件当前关系捕获。 */
  readonly project?: string | null;
  readonly material: string;
  /** 编辑时带入的计量单位，只用于核对，不替代原行、指令或物料的权威单位。 */
  readonly expectedUnit?: string;
  readonly purpose: LinePurpose;
  readonly quantity: string;
  readonly priceVersion?: string | null;
  readonly priceNote?: string | null;
  readonly unitPrice?: string | null;
  readonly currency?: string | null;
  readonly taxBasis?: TaxBasis | null;
  readonly taxRate?: string | null;
  readonly originalLine?: string | null;
  readonly sources: readonly SourceDraftInput[];
}

export interface DocumentDraftInput {
  readonly phase: "instruction_draft" | "instruction_open" | "delivery_draft" | "delivery_confirmed";
  readonly documentNo: string;
  readonly date: string;
  readonly agreement?: string | null;
  readonly note?: string | null;
  readonly removedLineIds?: readonly string[];
  readonly removedSourceIds?: readonly string[];
  readonly lines: readonly LineDraftInput[];
}

/** 合行前保留每条明细与来源的包件依据，不能先清 package 再做合同检查。 */
export function deliveryPackageScope(rows: DeliveryRows, line: LineDraftInput): readonly string[] {
  return [...new Set([...(line.packageId ? [line.packageId] : []), ...(line.scopePackages ?? []),
    ...line.sources.map(source => valueText(requiredRow(rows.obligations ?? [], source.obligation, "确认来源").values.package)).filter((id): id is string => id !== null)])];
}

/** 仅从明细的已知包件合同捕获共同合同；无包件时沿调用方显式/已存快照。 */
export function capturePackageAgreement(rows: DeliveryRows, lines: readonly LineDraftInput[], fallback: string | null): string | null {
  const packages = new Set(lines.filter(line => line.purpose !== "salesReturn").flatMap(line => deliveryPackageScope(rows, line)));
  const agreements = new Set((rows.package_agreement_bindings ?? []).filter(binding => packages.has(String(binding.values.package))).map(binding => valueText(binding.values.agreement)));
  if (agreements.size > 1) throw new Error("交付明细不属于同一合同，不能跨合同登记或合行");
  return agreements.size ? [...agreements][0]! : fallback;
}

const lineTemp = (index: number) => "line_" + index;
const sourceTemp = (line: number, index: number) => "source_" + line + "_" + index;

/** 编辑身份仅接受当前草稿及当前所属行中已读取的 canonical 记录。 */
function validateDraftIdentities(facts: DeliveryFacts, documentId: DeliveryDocumentId, input: DocumentDraftInput): void {
  const document = facts.documents.find(item => item.id === documentId);
  const oldLines = facts.lines.filter(line => line.documentId === documentId);
  const oldLineIds = new Set(oldLines.map(line => canonicalDeliveryIds.line(line.id)));
  const oldSources = facts.sources.filter(source => oldLines.some(line => line.id === source.ownerLineId));
  if (document && document.phase !== "instruction_draft" && document.phase !== "delivery_draft") throw new Error("只有草稿允许编辑记录身份");
  const lines = new Set<string>(), sources = new Set<string>();
  for (const line of input.lines) {
    if (line.recordId !== undefined) {
      if (lines.has(line.recordId)) throw new Error("草稿明细记录身份重复");
      if (!oldLineIds.has(line.recordId)) throw new Error("明细记录身份不属于当前草稿");
      lines.add(line.recordId);
    }
    for (const source of line.sources) if (source.recordId !== undefined) {
      if (sources.has(source.recordId)) throw new Error("草稿来源记录身份重复");
      const old = oldSources.find(item => canonicalDeliveryIds.source(item.id) === source.recordId);
      if (!line.recordId || !old || canonicalDeliveryIds.line(old.ownerLineId) !== line.recordId) throw new Error("来源记录身份不属于当前草稿明细");
      sources.add(source.recordId);
    }
  }
  const removedLines = new Set(input.removedLineIds ?? []), removedSources = new Set(input.removedSourceIds ?? []);
  if (removedLines.size !== (input.removedLineIds?.length ?? 0) || removedSources.size !== (input.removedSourceIds?.length ?? 0)) throw new Error("显式移除记录身份重复");
  for (const id of removedLines) if (!oldLineIds.has(id) || lines.has(id)) throw new Error("移除明细身份不属于当前草稿或仍被保留");
  for (const id of removedSources) if (!oldSources.some(source => canonicalDeliveryIds.source(source.id) === id) || sources.has(id)) throw new Error("移除来源身份不属于当前草稿或仍被保留");
  for (const id of oldLineIds) if (!lines.has(id) && !removedLines.has(id)) throw new Error("已保存明细缺少原记录身份；请载入草稿编辑或显式移除");
  for (const source of oldSources) if (!sources.has(canonicalDeliveryIds.source(source.id)) && !removedSources.has(canonicalDeliveryIds.source(source.id)) && !removedLines.has(canonicalDeliveryIds.line(source.ownerLineId))) throw new Error("已保存来源只能保留原身份或显式移除");
}

/** 快捷带入与命令执行共用同一条来源归属规则。历史查询不依赖包件的当前归属。 */
export function instructionScopeIssue(doc: DeliveryDocument, line: DeliveryLine, project: unknown, bindings: readonly AuthorityRow[]): string {
  if (!line.projectId || !project) return "指令来源包件或项目归属待核对，请核实后手工登记。";
  if (project !== line.projectId) return "包件当前项目与指令快照不一致，请核实归属后手工登记。";
  if (bindings.length && (bindings.length !== 1 || bindings[0].values.agreement !== doc.agreementId))
    return "包件当前合同与指令快照不一致，请核实归属后手工登记。";
  return "";
}

/** 旧草稿可能仅记录承接关系。只继承指令明示的关联，计划回查的列批仅供展示。 */
export function effectiveSourceLinks(source: Pick<SourceDraftInput, "planItem" | "columnBatch">, instruction?: DeliverySource) {
  return {
    planItemId: source.planItem ?? instruction?.planItemId ?? null,
    columnBatchId: source.columnBatch ?? instruction?.columnBatchId ?? null,
  };
}

/** 只核对本次写入的承接关系，含草稿重开与未编辑确认。多行承接同一来源时整单累计。 */
function checkInstructionAllocations(rows: DeliveryRows, facts: DeliveryFacts, lines: readonly DeliveryLine[], sources: readonly DeliverySource[]): void {
  if (!sources.some(source => source.instructionSourceId !== null)) return;
  const open = new Map(openInstructionSources(facts).map(status => [status.source.id, status]));
  const documents = new Map(facts.documents.map(doc => [doc.id, doc]));
  const originals = new Map(facts.lines.map(line => [line.id, line]));
  const targets = new Map(lines.map(line => [line.id, line]));
  const used = new Map<DeliverySourceId, string>();
  for (const source of sources) {
    const id = source.instructionSourceId;
    if (id === null) continue;
    const status = open.get(id);
    if (!status) throw new Error("承接的指令源不存在或已不在开放指令中；请刷新后重新选择");
    const original = originals.get(status.lineId)!;
    const target = targets.get(source.ownerLineId)!;
    if (source.planItemId !== null && source.planItemId !== status.source.planItemId)
      throw new Error(`第 ${target.order} 行来源 ${source.order} 承接指令必须保留其原计划份额，请核对后重新选择指令源。`);
    const originalBatch = status.source.columnBatchId;
    if (source.columnBatchId !== null && originalBatch !== null && source.columnBatchId !== originalBatch) {
      const label = (key: string) => valueText(rows.column_batches?.find(row => row.id === key)?.values.label) ?? key;
      const actual = label(source.columnBatchId), expected = label(originalBatch);
      const conflict = actual === expected ? `同名列批“${actual}”对应两条不同记录` : `列批“${actual}”与原指令列批“${expected}”不一致`;
      throw new Error(`第 ${target.order} 行来源 ${source.order} 的${conflict}。请核对后先取消承接，再重新选择指令源。`);
    }
    if (!original.projectId || target.projectId !== original.projectId)
      throw new Error("本次交付行与原指令的项目快照不一致，请核实归属或解除承接后手工登记。");
    // 退回沿用原交付快照，不按当前包件重新归属。
    if (target.purpose !== "salesReturn") {
      const obligation = requiredRow(rows.obligations ?? [], status.source.obligationId, "指令来源义务");
      const pkg = valueText(obligation.values.package);
      const project = projectOfPackage(rows, pkg);
      const bindings = (rows.package_agreement_bindings ?? []).filter(row => row.values.package === pkg);
      const known = !rows.projects || rows.projects.some(item => item.id === project);
      const issue = instructionScopeIssue(documents.get(status.documentId)!, original, known ? project : null, bindings);
      if (issue) throw new Error(issue);
    }
    const total = addQuantities(used.get(id) ?? "0", source.quantity);
    used.set(id, total);
    if (compareQuantities(total, status.remainingQuantity) > 0)
      throw new Error(`指令源余量不足：需 ${total}，开放余量仅 ${status.remainingQuantity}；不能截断分配或转成未分配，请调整本次数量`);
  }
}

function addQuantities(a: string, b: string): string {
  // 复用领域精确十进制求和，避免本地浮点/截断。
  return sumDecimalStrings([a, b]);
}

function compareQuantities(a: string, b: string): number {
  const limits = { maxScale: 3, allowNegative: true };
  return compareDecimal(parseDecimal(a, limits), parseDecimal(b, limits));
}

/** 组装草稿/实际单据的领域对象并全量校验（含余量、退回、占用、项目快照封存）。 */
export function assembleDocument(rows: DeliveryRows, facts: DeliveryFacts, input: DocumentDraftInput, newDocumentId: DeliveryDocumentId, allocateLineIds: () => LineId, allocateSourceIds: () => DeliverySourceId): { document: DeliveryDocument; lines: readonly DeliveryLine[]; sources: readonly DeliverySource[] } {
  validateDraftIdentities(facts, newDocumentId, input);
  const existing = facts.documents.find(document => document.id === newDocumentId);
  if (!input.documentNo.trim()) throw new Error("请填写单据编号");
  if (!input.lines.length) throw new Error("请至少添加一行真实行");
  // 退回单据沿原交付的合同快照（调用方未显式指定时继承原单据），不随包件重绑漂移。
  const returnOriginalLineId = input.lines.find(line => line.purpose === "salesReturn" && line.originalLine)?.originalLine ?? null;
  const returnOriginalDocument = returnOriginalLineId
    ? facts.documents.find(document => document.id === facts.lines.find(line => line.id === returnOriginalLineId)?.documentId)
    : undefined;
  const instructionAgreements = new Set(input.lines.flatMap(line => line.sources.flatMap(source => {
    if (!source.instructionSource) return [];
    const targetLine = facts.lines.find(item => item.id === facts.sources.find(item => item.id === source.instructionSource)?.ownerLineId);
    return [facts.documents.find(item => item.id === targetLine?.documentId)?.agreementId ?? null];
  })));
  if (instructionAgreements.size > 1) throw new Error("不能承接不同合同的指令来源");
  const agreement = returnOriginalDocument ? returnOriginalDocument.agreementId : input.agreement ?? (instructionAgreements.size ? [...instructionAgreements][0]! : null);
  if (instructionAgreements.size && !instructionAgreements.has(agreement)) throw new Error("单据合同与承接指令的合同快照不一致");
  if (capturePackageAgreement(rows, input.lines, agreement) !== agreement) throw new Error("包件明细与单据不属于同一合同，不能跨合同登记或合行");
  const document: DeliveryDocument = {
    id: newDocumentId, phase: input.phase, documentNo: input.documentNo.trim(),
    date: input.date, agreementId: agreement, note: input.note === undefined ? existing?.note ?? null : input.note,
    closedDate: null, closedReason: null, transferredTo: null,
  };
  const lines: DeliveryLine[] = [];
  const sources: DeliverySource[] = [];
  const refs = referenceIndex(rows);
  for (const [index, lineInput] of input.lines.entries()) {
    const material = requiredRow(rows.materials ?? [], lineInput.material, "物料");
    const retainedId = lineInput.recordId;
    const retained = retainedId === undefined ? undefined : facts.lines.find(line => line.id === authorityDeliveryIds.line(retainedId));
    const retainedUnit = retained?.materialId === material.id ? retained.unit : undefined;
    let instructionUnit: string | undefined;
    for (const [position, source] of lineInput.sources.entries()) {
      if (!source.instructionSource) continue;
      const target = facts.sources.find(item => item.id === source.instructionSource);
      const line = facts.lines.find(item => item.id === target?.ownerLineId);
      if (!line) throw new Error("承接的指令源不存在，请刷新后重新选择");
      // 先逐项核对，避免重开草稿沿用原单位或合并多来源时丢失冲突位置。
      const expected = lineInput.expectedUnit ?? retainedUnit ?? instructionUnit;
      if (expected !== undefined && line.unit !== expected)
        throw new Error(`第 ${index + 1} 行单位不一致。本行按“${expected}”计量，来源 ${position + 1} 的指令单位为“${line.unit}”，不能自动换算。请改选同单位的指令，或另起一行核对数量和单价。`);
      instructionUnit = line.unit;
    }
    // 编辑器提供的单位只用于核对。保存时仍以原行、承接指令或当前物料为准。
    let unit = retainedUnit ?? instructionUnit ?? valueText(material.values.unit);
    if (lineInput.project && rows.projects && !rows.projects.some(project => project.id === lineInput.project))
      throw new Error("未找到同一项目的有效快照，请刷新后重新选择");
    // 历史交付/指令保留单位，主数据改名或改单位不改写既有业务口径。
    let projectId = lineInput.project ?? null;
    if (lineInput.purpose === "salesReturn" && lineInput.originalLine) {
      const original = facts.lines.find((line) => line.id === lineInput.originalLine);
      if (!original) throw new Error("退回关联的原交付行不存在，请刷新后重选");
      projectId = original.projectId;
      unit = original.unit;
    }
    if (unit === null) throw new Error("物料缺少计量单位");
    if (lineInput.expectedUnit !== undefined && lineInput.expectedUnit !== unit)
      throw new Error(`第 ${index + 1} 行按“${lineInput.expectedUnit}”带入，当前单位为“${unit}”，不能自动换算。请恢复原单位的指令来源，或移除此行后按当前单位重新录入数量和单价。`);
    projectId = captureProjectSnapshot({ ...lineInput, projectId }, lineInput.sources.map(source => ({ obligationId: source.obligation })), refs, id => projectOfPackage(rows, id));
    if (projectId === null) projectId = projectOfPackage(rows, lineInput.packageId);
    if (lineInput.purpose !== "salesReturn") {
      const projects = new Set(deliveryPackageScope(rows, lineInput).map(id => projectOfPackage(rows, id)));
      if (projects.size > 1) throw new Error("合行前的包件当前分属不同项目，不能合行");
      if (projects.size) projectId = [...projects][0]!;
    }
    if (projectId === null) throw new Error("行缺少项目快照：跨包件行请明确项目（或先选择包件）");
    const lineInputBase: DeliveryLineInput = {
      id: lineInput.recordId === undefined ? allocateLineIds() : authorityDeliveryIds.line(lineInput.recordId), documentId: document.id, order: index + 1,
      packageId: lineInput.packageId, projectId, materialId: authorityRefs.material(material.id), unit,
      purpose: lineInput.purpose, quantity: lineInput.quantity,
      priceVersionId: authorityRefs.priceVersion(lineInput.priceVersion ?? null), priceNote: lineInput.priceNote ?? null,
      unitPrice: lineInput.unitPrice ?? null, currency: lineInput.currency ?? valueText(material.values.currency) ?? "CNY",
      taxBasis: lineInput.taxBasis ?? "exclusive", taxRate: lineInput.taxRate ?? null,
      // 原行身份按领域 ln_ 前缀校验（空值仍为 null；非法前缀在此即拒绝，不等到全量校验）。
      originalLineId: lineInput.originalLine == null ? null : ids.line(lineInput.originalLine),
    };
    const line = buildDeliveryLine(lineInputBase);
    lines.push(line);
    const shares: DeliverySourceShare[] = [];
    for (const sourceInput of lineInput.sources) {
      const obligation = requiredRow(rows.obligations ?? [], sourceInput.obligation, "确认来源（义务）");
      const sourcePackage = valueText(obligation.values.package);
      if (lineInput.purpose !== "salesReturn" && sourcePackage !== null) {
        if (projectOfPackage(rows, sourcePackage) !== projectId) throw new Error("来源义务与本次真实行不属于同一项目，不能跨项目合行");
        const binding = (rows.package_agreement_bindings ?? []).find(item => item.values.package === sourcePackage);
        if (binding && valueText(binding.values.agreement) !== agreement) throw new Error("来源义务与单据不属于同一合同，不能跨合同合行");
      }
      if (sourceInput.planItem) requiredRow(rows.delivery_plan_items ?? [], sourceInput.planItem, "计划项");
      if (sourceInput.columnBatch) requiredRow(rows.column_batches ?? [], sourceInput.columnBatch, "列批");
      const inherited = sourceInput.instructionSource ? facts.sources.find(source => source.id === sourceInput.instructionSource) : undefined;
      if (sourceInput.instructionSource && !inherited) throw new Error("承接的指令源不存在，请刷新后重新选择");
      shares.push({
        obligationId: sourceInput.obligation, ...effectiveSourceLinks(sourceInput, inherited),
        instructionSourceId: sourceInput.instructionSource == null ? null : ids.deliverySource(sourceInput.instructionSource),
        quantity: sourceInput.quantity,
      });
    }
    let sourceIndex = 0;
    const allocation = allocateLineSources(line, shares, () => {
      const recordId = lineInput.sources[sourceIndex++].recordId;
      return recordId === undefined ? allocateSourceIds() : authorityDeliveryIds.source(recordId);
    });
    sources.push(...allocation.sources);
  }
  checkInstructionAllocations(rows, facts, lines, sources);
  // 草稿可保留待修订的原行/数量；下达或确认才要求原单已确认及可退额度。
  for (const line of lines) {
    if (input.phase !== "delivery_draft" && input.phase !== "instruction_draft" && line.purpose === "salesReturn" && line.originalLineId !== null) {
      const returnable = returnableQuantityOf(facts, line.originalLineId);
      if (compareQuantities(line.quantity, returnable) > 0)
        throw new Error(`退回数量 ${line.quantity} 超过原交付行可退余量 ${returnable}；补发请另行登记正常交付`);
    }
  }
  const background = existing ? stripDocument(facts, newDocumentId) : facts;
  const merged: DeliveryFacts = { documents: [...background.documents, document], lines: [...background.lines, ...lines], sources: [...background.sources, ...sources] };
  validateDeliveryFacts(merged, referenceIndex(rows));
  if (input.phase === "delivery_confirmed" || input.phase === "instruction_open") checkReservation(rows, merged, sources);
  return { document, lines, sources };
}

function documentValues(document: DeliveryDocument, lineRefs: Values = {}): Values {
  return {
    phase: document.phase, document_no: document.documentNo, date: document.date,
    agreement: document.agreementId, note: document.note, closed_date: document.closedDate,
    closed_reason: document.closedReason, transferred_to: document.transferredTo, ...lineRefs,
  };
}

/** 行 FK 语义：同一事务新建单据用 temp 引用；既存单据用 canonical 字符串；退回原行永远是既存 canonical。 */
function lineValues(line: DeliveryLine, documentRef: string | ReturnType<typeof ref>): Values {
  return {
    document: documentRef, order: line.order, package: line.packageId, project: line.projectId,
    material: line.materialId, unit: line.unit, purpose: line.purpose, quantity: line.quantity,
    price_version: line.priceVersionId, price_note: line.priceNote, unit_price: line.unitPrice, currency: line.currency,
    tax_basis: line.taxBasis, tax_rate: line.taxRate, net_amount: line.netAmount, tax_amount: line.taxAmount,
    gross_amount: line.grossAmount,
    original_line: line.originalLineId === null ? null : canonicalDeliveryIds.line(line.originalLineId),
  };
}

/** 源 FK 语义：行内新建行用 temp；指令承接/转移承接/义务/计划/列批全部是既存 canonical。 */
const sourceValues = (source: DeliverySource, lineRef: string | ReturnType<typeof ref>): Values => ({
  owner_line: lineRef, order: source.order, obligation: source.obligationId,
  plan_item: source.planItemId, column_batch: source.columnBatchId,
  instruction_source: source.instructionSourceId === null ? null : canonicalDeliveryIds.source(source.instructionSourceId),
  transferred_from: source.transferredFrom === null ? null : canonicalDeliveryIds.source(source.transferredFrom),
  quantity: source.quantity, net_amount: source.netAmount,
  tax_amount: source.taxAmount, gross_amount: source.grossAmount,
});

function draftOperations(documentRef: string | ReturnType<typeof ref>, document: DeliveryDocument, lines: readonly DeliveryLine[], sources: readonly DeliverySource[], withHead: boolean): TransactionOperation[] {
  const operations: TransactionOperation[] = withHead ? [create("delivery_documents", "document", documentValues(document))] : [];
  for (const line of lines) {
    const temp = lineTemp(line.order - 1);
    operations.push(create("delivery_lines", temp, lineValues(line, documentRef)));
    for (const source of sources.filter((item) => item.ownerLineId === line.id))
      operations.push(create("delivery_sources", sourceTemp(line.order - 1, source.order - 1), sourceValues(source, ref("delivery_lines", temp))));
  }
  return operations;
}

let sequence = 0;
const nextId = (prefix: string) => prefix + "_new_" + Date.now().toString(36) + "_" + (sequence++).toString(36);
/** 同事务内新建记录的领域 ID：经类型化构造校验前缀，写回时由 canonicalDeliveryIds 去前缀 / temp 引用替代。 */
const newDocumentId = (): DeliveryDocumentId => ids.deliveryDocument(nextId("dld"));
const newLineId = (): LineId => ids.line(nextId("ln"));
const newSourceId = (): DeliverySourceId => ids.deliverySource(nextId("dls"));

/** 用同事务读守卫保护本次项目快照，包件未来仍可合法重绑。 */
function guardProjectPackages(operations: TransactionOperation[], rows: DeliveryRows, lines: readonly DeliveryLine[], sources: readonly DeliverySource[], input?: DocumentDraftInput): TransactionOperation[] {
  const packages = new Set<string>();
  for (const [index, line] of lines.entries()) {
    if (line.purpose === "salesReturn") continue;
    const related = new Set([...(line.packageId ? [line.packageId] : []), ...(input?.lines[index]?.scopePackages ?? []), ...sources.filter(source => source.ownerLineId === line.id).map(source =>
      valueText(requiredRow(rows.obligations ?? [], source.obligationId, "确认来源").values.package)).filter((id): id is string => id !== null)]);
    for (const id of related) {
      if (projectOfPackage(rows, id) !== line.projectId) throw new Error("本次来源包件的当前项目已不兼容，请刷新并调整本次行，不能改变历史项目快照");
      packages.add(id);
    }
  }
  return [...operations, ...[...packages].map(id => {
    const row = requiredRow(rows.packages ?? [], id, "包件");
    return { kind: "update" as const, entity: "packages", recordId: id, expectedDigest: row.digest, values: { project: projectOfPackage(rows, id) } };
  }), ...(rows.package_agreement_bindings ?? []).filter(row => packages.has(String(row.values.package))).map(row => ({
    kind: "update" as const, entity: "package_agreement_bindings", recordId: row.id, expectedDigest: row.digest, values: { agreement: valueText(row.values.agreement) },
  }))];
}

/** 保存新草稿（默认指令草稿；交付草稿显式传 phase）：头+行+拟定源原子一次。 */
export function saveDeliveryDraft(rows: DeliveryRows, facts: DeliveryFacts, input: Omit<DocumentDraftInput, "phase"> & { readonly phase?: "instruction_draft" | "delivery_draft" }): TransactionPlan {
  const assembled = assembleDocument(rows, facts, { ...input, phase: input.phase ?? "instruction_draft" } as DocumentDraftInput, newDocumentId(), newLineId, newSourceId);
  const operations = draftOperations(ref("delivery_documents", "document"), assembled.document, assembled.lines, assembled.sources, true);
  return transaction(input.lines.some(line => line.scopePackages?.length) ? guardProjectPackages(operations, rows, assembled.lines, assembled.sources, { ...input, phase: input.phase ?? "instruction_draft" }) : operations);
}

/** 差量核心更新：稳定身份保留扩展和外部引用，缺席记录必须已显式移除。 */
function draftBodyChanges(rows: DeliveryRows, facts: DeliveryFacts, documentId: DeliveryDocumentId, assembled: { document: DeliveryDocument; lines: readonly DeliveryLine[]; sources: readonly DeliverySource[] }): TransactionOperation[] {
  const canonical = canonicalDeliveryIds.document(documentId);
  const operations: TransactionOperation[] = [];
  const oldLineIds = new Set(facts.lines.filter((line) => line.documentId === documentId).map((line) => line.id));
  const oldSourceIds = new Set(facts.sources.filter(source => oldLineIds.has(source.ownerLineId)).map(source => source.id));
  for (const source of facts.sources.filter((source) => oldLineIds.has(source.ownerLineId) && !assembled.sources.some(item => item.id === source.id)))
    operations.push({ kind: "delete", entity: "delivery_sources", recordId: canonicalDeliveryIds.source(source.id), expectedDigest: requiredRow(rows.delivery_sources ?? [], canonicalDeliveryIds.source(source.id), "交付来源").digest });
  for (const lineId of oldLineIds) if (!assembled.lines.some(line => line.id === lineId)) operations.push({ kind: "delete", entity: "delivery_lines", recordId: canonicalDeliveryIds.line(lineId), expectedDigest: requiredRow(rows.delivery_lines ?? [], canonicalDeliveryIds.line(lineId), "交付行").digest });
  for (const line of assembled.lines) {
    const temp = lineTemp(line.order - 1), id = canonicalDeliveryIds.line(line.id);
    if (oldLineIds.has(line.id)) operations.push({ kind: "update", entity: "delivery_lines", recordId: id, expectedDigest: requiredRow(rows.delivery_lines ?? [], id, "交付行").digest, values: lineValues(line, canonical) });
    else operations.push(create("delivery_lines", temp, lineValues(line, canonical)));
    const owner = oldLineIds.has(line.id) ? id : ref("delivery_lines", temp);
    for (const source of assembled.sources.filter(source => source.ownerLineId === line.id)) {
      const sourceId = canonicalDeliveryIds.source(source.id);
      if (oldSourceIds.has(source.id)) operations.push({ kind: "update", entity: "delivery_sources", recordId: sourceId, expectedDigest: requiredRow(rows.delivery_sources ?? [], sourceId, "交付来源").digest, values: sourceValues(source, owner) });
      else operations.push(create("delivery_sources", sourceTemp(line.order - 1, source.order - 1), sourceValues(source, owner)));
    }
  }
  return operations;
}

function checkDraftPhase(existing: DeliveryDocument, input: DocumentDraftInput) {
  // 历史调用未传阶段时沿用原单。显式选择的类型必须在覆盖输入阶段前核对。
  if (input.phase !== undefined && input.phase !== existing.phase)
    throw new Error("草稿类型与原单不符，请放弃编辑后另开单据。");
}

/** 更新草稿：头、保留行/源的核心差量和显式新增/移除在同一事务提交。 */
export function updateDeliveryDraft(rows: DeliveryRows, facts: DeliveryFacts, documentId: DeliveryDocumentId, input: DocumentDraftInput): TransactionPlan {
  const existing = facts.documents.find((document) => document.id === documentId);
  if (!existing) throw new Error("草稿单据不存在，请刷新列表");
  if (existing.phase !== "instruction_draft" && existing.phase !== "delivery_draft") throw new Error("只有草稿可以编辑；已下达/确认的单据请另记事实");
  checkDraftPhase(existing, input);
  const assembled = assembleDocument(rows, facts, { ...input, phase: existing.phase }, documentId, newLineId, newSourceId);
  const operations: TransactionOperation[] = [
    { kind: "update", entity: "delivery_documents", recordId: canonicalDeliveryIds.document(documentId), expectedDigest: requiredRow(rows.delivery_documents ?? [], canonicalDeliveryIds.document(documentId), "草稿单据").digest, values: documentValues(assembled.document) },
    ...draftBodyChanges(rows, facts, documentId, assembled),
  ];
  return transaction(input.lines.some(line => line.scopePackages?.length) ? guardProjectPackages(operations, rows, assembled.lines, assembled.sources, input) : operations);
}

function stripDocument(facts: DeliveryFacts, documentId: DeliveryDocumentId): DeliveryFacts {
  return { ...facts, documents: facts.documents.filter((document) => document.id !== documentId), lines: facts.lines.filter((line) => line.documentId !== documentId), sources: facts.sources.filter((source) => !facts.lines.some((line) => line.id === source.ownerLineId && line.documentId === documentId)) };
}

/** 编辑中的草稿与确认同一原子事务：差量更新行/源 + 头置 confirmed + 实际日期 + 指令 guard。 */
export function confirmEditedDeliveryDraft(rows: DeliveryRows, facts: DeliveryFacts, documentId: DeliveryDocumentId, input: DocumentDraftInput, actualDate: string): TransactionPlan {
  const existing = facts.documents.find((document) => document.id === documentId);
  if (!existing || existing.phase !== "delivery_draft") throw new Error("只能对交付草稿做编辑确认；请先保存草稿");
  checkDraftPhase(existing, input);
  const assembled = assembleDocument(rows, facts, { ...input, phase: "delivery_confirmed", date: actualDate }, documentId, newLineId, newSourceId);
  const canonical = canonicalDeliveryIds.document(documentId);
  const operations: TransactionOperation[] = [
    { kind: "update", entity: "delivery_documents", recordId: canonical, expectedDigest: requiredRow(rows.delivery_documents ?? [], canonical, "交付草稿").digest, values: { ...documentValues(assembled.document), phase: "delivery_confirmed", date: actualDate } },
    ...draftBodyChanges(rows, facts, documentId, assembled),
  ];
  return transaction(guardDelivery(operations, rows, facts, assembled.lines, assembled.sources, { ...input, phase: "delivery_confirmed" }));
}

/** 编辑中的指令草稿连同行、来源在同一事务下达，数量与屏幕输入一致。 */
export function issueEditedInstruction(rows: DeliveryRows, facts: DeliveryFacts, documentId: DeliveryDocumentId, input: DocumentDraftInput, issueDate: string): TransactionPlan {
  const existing = facts.documents.find(document => document.id === documentId);
  if (!existing || existing.phase !== "instruction_draft") throw new Error("只能下达指令草稿");
  checkDraftPhase(existing, input);
  const assembled = assembleDocument(rows, facts, { ...input, phase: "instruction_open", date: issueDate }, documentId, newLineId, newSourceId);
  const canonical = canonicalDeliveryIds.document(documentId);
  return transaction(guardProjectPackages([
    { kind: "update", entity: "delivery_documents", recordId: canonical, expectedDigest: requiredRow(rows.delivery_documents ?? [], canonical, "指令草稿").digest, values: documentValues(assembled.document) },
    ...draftBodyChanges(rows, facts, documentId, assembled),
  ], rows, assembled.lines, assembled.sources, input));
}

/** 下达指令：draft → open（快照封存）。项目快照按当时关系在事务内刷新（退回行沿原快照不刷）；
 * 下达时按开放口径预演占用（草稿不占用，额度检查在此执行）。 */
export function issueInstruction(rows: DeliveryRows, facts: DeliveryFacts, documentId: DeliveryDocumentId, actualDate: string): TransactionPlan {
  const refreshed = refreshProjectSnapshots(rows, facts, documentId);
  const opened = issueInstructionDocument(refreshed, documentId, referenceIndex(rows));
  const openedFacts: DeliveryFacts = { ...refreshed, documents: refreshed.documents.map(item => item.id === documentId ? opened : item) };
  const openedSources = openedFacts.sources.filter(source => openedFacts.lines.some(line => line.id === source.ownerLineId && line.documentId === documentId));
  checkReservation(rows, openedFacts, openedSources);
  const canonical = canonicalDeliveryIds.document(documentId);
  const operations: TransactionOperation[] = [
    { kind: "update", entity: "delivery_documents", recordId: canonical, expectedDigest: requiredRow(rows.delivery_documents ?? [], canonical, "指令草稿").digest, values: { phase: "instruction_open", date: actualDate } },
  ];
  for (const line of refreshed.lines.filter((line) => line.documentId === documentId)) {
    operations.push({ kind: "update", entity: "delivery_lines", recordId: canonicalDeliveryIds.line(line.id), expectedDigest: requiredRow(rows.delivery_lines ?? [], canonicalDeliveryIds.line(line.id), "交付行").digest, values: { project: line.projectId } });
  }
  return transaction(guardProjectPackages(operations, rows, refreshed.lines.filter(line => line.documentId === documentId), openedSources));
}

/** 确认交付草稿（未编辑）：draft → confirmed，登记真实交付日期并刷新项目快照/复核余量。 */
export function confirmDeliveryDraft(rows: DeliveryRows, facts: DeliveryFacts, documentId: DeliveryDocumentId, actualDate: string): TransactionPlan {
  const draft = facts.documents.find((document) => document.id === documentId);
  if (!draft || draft.phase !== "delivery_draft") throw new Error("只能确认交付草稿；请先保存草稿");
  const refreshed = refreshProjectSnapshots(rows, facts, documentId);
  const document = { ...draft, phase: "delivery_confirmed" as const, date: actualDate };
  const lines = refreshed.lines.filter((line) => line.documentId === documentId);
  const sources = refreshed.sources.filter((source) => lines.some((line) => line.id === source.ownerLineId));
  const confirmed = { ...refreshed, documents: refreshed.documents.map(item => item.id === documentId ? document : item) };
  validateDeliveryFacts(confirmed, referenceIndex(rows));
  checkInstructionAllocations(rows, refreshed, lines, sources);
  checkReservation(rows, confirmed, sources);
  const canonical = canonicalDeliveryIds.document(documentId);
  const operations: TransactionOperation[] = [
    { kind: "update", entity: "delivery_documents", recordId: canonical, expectedDigest: requiredRow(rows.delivery_documents ?? [], canonical, "交付草稿").digest, values: { phase: "delivery_confirmed", date: actualDate } },
  ];
  for (const line of lines) {
    operations.push({ kind: "update", entity: "delivery_lines", recordId: canonicalDeliveryIds.line(line.id), expectedDigest: requiredRow(rows.delivery_lines ?? [], canonicalDeliveryIds.line(line.id), "交付行").digest, values: { project: line.projectId } });
  }
  return transaction(guardDelivery(operations, rows, facts, lines, sources));
}

/** 直接登记实际交付（不经任何形式指令）：confirmed 单据 + 行 + 源 + 涉及指令 guard，一笔事务。 */
export function registerDelivery(rows: DeliveryRows, facts: DeliveryFacts, input: Omit<DocumentDraftInput, "phase"> & { phase?: "delivery_confirmed" }): TransactionPlan {
  const assembled = assembleDocument(rows, facts, { ...input, phase: "delivery_confirmed" }, newDocumentId(), newLineId, newSourceId);
  const operations = draftOperations(ref("delivery_documents", "document"), assembled.document, assembled.lines, assembled.sources, true);
  return transaction(guardDelivery(operations, rows, facts, assembled.lines, assembled.sources, { ...input, phase: "delivery_confirmed" }));
}

/** 原行的 reciprocal 退回关系会改变 digest；旧表单不能在他人退回后重新 preview 绕过限额。 */
function guardDelivery(operations: TransactionOperation[], rows: DeliveryRows, facts: DeliveryFacts, lines: readonly DeliveryLine[], sources: readonly DeliverySource[], input?: DocumentDraftInput): TransactionOperation[] {
  const guarded = guardProjectPackages(guardInstructions(operations, rows, facts, sources), rows, lines, sources, input);
  const originals = new Set(lines.filter(line => line.purpose === "salesReturn" && line.originalLineId !== null).map(line => canonicalDeliveryIds.line(line.originalLineId!)));
  for (const id of originals) {
    const original = requiredRow(rows.delivery_lines ?? [], id, "退回原交付行");
    guarded.push({ kind: "update", entity: "delivery_lines", recordId: id, expectedDigest: original.digest, values: { quantity: original.values.quantity! } });
  }
  return guarded;
}

/** 涉及开放指令的实际登记写入 guard 递增（source_revision + 1，expectedDigest 并发守卫）。 */
function guardInstructions(operations: TransactionOperation[], rows: DeliveryRows, facts: DeliveryFacts, sources: readonly DeliverySource[]): TransactionOperation[] {
  const lineDocument = new Map(facts.lines.map((line) => [line.id, line.documentId]));
  const involved = new Set<string>();
  for (const source of sources) {
    if (source.instructionSourceId === null) continue;
    const instructionSource = facts.sources.find((item) => item.id === source.instructionSourceId);
    const line = instructionSource ? facts.lines.find((item) => item.id === instructionSource.ownerLineId) : undefined;
    const documentId = line ? lineDocument.get(line.id) : undefined;
    if (documentId) involved.add(documentId);
  }
  const guarded = [...operations];
  for (const documentId of involved) {
    const canonical = canonicalDeliveryIds.document(documentId);
    const row = requiredRow(rows.delivery_documents ?? [], canonical, "开放指令");
    const revision = Number(row.values.source_revision ?? 0);
    if (!Number.isSafeInteger(revision) || revision < 0) throw new Error("指令并发守卫序号无效，请刷新后重试");
    guarded.push({ kind: "update", entity: "delivery_documents", recordId: canonical, expectedDigest: row.digest, values: { source_revision: revision + 1 } });
  }
  return guarded;
}

/** 转移余量：旧指令 → transferred + 新开放指令逐源承接 remaining>0；同一笔事务，不造额外占用。 */
export function transferInstruction(rows: DeliveryRows, facts: DeliveryFacts, fromId: DeliveryDocumentId, input: { documentNo: string; date: string; note?: string | null }): TransactionPlan {
  const result = transferInstructionRemainder(facts, fromId, { id: newDocumentId(), documentNo: input.documentNo, date: input.date, note: input.note }, newLineId, referenceIndex(rows), (packageId) => projectOfPackage(rows, packageId));
  const operations: TransactionOperation[] = [
    // 头迁移的 transferred_to 指向同事务新建单据（temp 引用）；新源 transferred_from 是既存 canonical。
    { kind: "update", entity: "delivery_documents", recordId: canonicalDeliveryIds.document(fromId), expectedDigest: requiredRow(rows.delivery_documents ?? [], canonicalDeliveryIds.document(fromId), "开放指令").digest, values: { phase: "instruction_transferred", transferred_to: ref("delivery_documents", "document") } },
  ];
  operations.push(create("delivery_documents", "document", documentValues(result.newDocument)));
  operations.push(...draftOperations(ref("delivery_documents", "document"), result.newDocument, result.lines, result.sources, false));
  return transaction(guardProjectPackages(operations, rows, result.lines, result.sources));
}

/** 关闭指令：open → closed + 理由/日期；不改义务、不删实际。 */
export function closeInstruction(rows: DeliveryRows, facts: DeliveryFacts, documentId: DeliveryDocumentId, closedDate: string, reason: string): TransactionPlan {
  closeInstructionDocument(facts, ids.deliveryDocument(documentId), closedDate, reason);
  const canonical = canonicalDeliveryIds.document(documentId);
  return transaction([{ kind: "update", entity: "delivery_documents", recordId: canonical, expectedDigest: requiredRow(rows.delivery_documents ?? [], canonical, "开放指令").digest, values: { phase: "instruction_closed", closed_date: closedDate, closed_reason: reason.trim() } }]);
}

/** 确认/转移入口刷新项目快照：按包件当前项目重新封存（包件改项目后新确认用新快照，历史不动）；
 * 退回沿旧快照；跨包件行从其全部来源包件捕获共同当前项目。 */
function refreshProjectSnapshots(rows: DeliveryRows, facts: DeliveryFacts, documentId: DeliveryDocumentId): DeliveryFacts {
  return {
    ...facts,
    lines: facts.lines.map((line) => line.documentId !== documentId || line.purpose === "salesReturn"
      ? line
      : { ...line, projectId: captureProjectSnapshot(line, facts.sources.filter(source => source.ownerLineId === line.id), referenceIndex(rows), id => projectOfPackage(rows, id)) }),
  };
}

export { emptyDeliveryFacts, quantitiesEqualPrecise };
