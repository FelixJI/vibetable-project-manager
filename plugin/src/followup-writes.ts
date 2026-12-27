/**
 * 跟进命令层：里程碑依据写入、条款跟进投影、共享指标提醒与人工异常案件。
 *
 * - 里程碑：验收/审计/约定起算日期与依据成对写入 packages，带宿主行 digest 守卫；日期与依据缺一不可。
 *   真实交付日期只取已确认交付单（delivery_documents + delivery_lines）中正常用途的正向交付行，跨包件合行按来源义务归属、按截至日截取；
 *   不在包件上复制或改写。
 * - 投影：复用 warrantyProjection / stageDueProjection；有效条款由用户明确选择，没有“默认最新版本”；
 *   保函替代只是名义参考，不是回款，也不改变任何票据或余额。
 * - 提醒：刷新只派生（阶段到期/待确认、依据缺失、交付日期不一致，以及共享指标口径的缺价/未核对/未分配），不持久化派生行；
 *   每条提醒有稳定 case_key，点击跟进只建一条案件；共享指标模块可用同一键避免重复开案。
 * - 案件：一张 canonical 表 followup_cases，严重度对齐 ExceptionRecord.severity（info/warning/blocking）；
 *   人工分类（缺陷/错发/质量/客户变更/票据争议/一般）必须记录办理责任期限；开案/跟进/关闭只改案件行，
 *   来源与纠偏结果都核验属于案件范围（不能关联其他项目的纠偏），原来源与任何余额不变。案件不是宿主企业任务。
 */
import type { TransactionApplied, TransactionOperation, TransactionPlan, TransactionValue } from "@vibetable/plugin-sdk";
import type { AuthorityRow } from "./authority.ts";
import { MODEL_ID, STAGE_NAMES, type StageName } from "./domain/binding.ts";
import { groupBy } from "./domain/indexes.ts";
import { calendarDate } from "./domain/dates.ts";
import { formatScaled, isZeroDecimal, parseDecimal, toScaled } from "./domain/decimal.ts";
import { actualLineEffects, type RedKind } from "./domain/invoice.ts";
import { parseMinorUnits } from "./domain/invoice-model.ts";
import { formatAmountMinor } from "./domain/money.ts";
import { isCurrency, DomainError, QUANTITY_MAX_SCALE } from "./domain/rules.ts";
import { checkedDays, stageAmountText, stageDueProjection, validateWarrantyAgreement, warrantyProjection, type StageTrigger, type WarrantyAgreement, type WarrantyProjection } from "./domain/terms.ts";

export const followupEntities = ["followup_cases"] as const;
/** 案件来源/纠偏结果可引用的真实业务实体（均已授权读取；按真实外键解析归属项目/包件）。 */
export const FOLLOWUP_SOURCE_ENTITIES = [
  "projects", "agreements", "package_agreement_bindings", "packages",
  "standard_terms", "standard_stages", "special_terms", "special_stages", "terms_drafts",
  "delivery_series", "delivery_plan_versions", "delivery_plan_logical_items", "delivery_plan_items",
  "invoice_series", "invoice_plan_versions", "invoice_plan_logical_items", "invoice_plan_items",
  "obligations", "obligation_exceptions", "column_batches", "package_materials", "price_versions",
  "delivery_documents", "delivery_lines", "delivery_sources",
  "invoice_requests", "invoice_request_lines", "invoice_request_sources",
  "actual_invoices", "actual_invoice_lines", "invoice_allocations", "invoice_adjustments",
] as const;
export type FollowupSourceEntity = (typeof FOLLOWUP_SOURCE_ENTITIES)[number];
/** 跟进界面需要的只读事实来源；刷新只重新读取这些行并派生，不写回任何派生结果（materials 仅用于标签）。 */
export const followupReadEntities = [...followupEntities, ...FOLLOWUP_SOURCE_ENTITIES, "materials"] as const;
export type FollowupRows = Readonly<Record<string, readonly AuthorityRow[]>>;

export const FOLLOWUP_DERIVED_CATEGORIES = ["evidence_missing", "stage_due", "stage_pending", "delivery_mismatch", "price_missing", "verification_pending", "allocation_pending"] as const;
/** 人工异常分类：一般问题 + 缺陷/错发/质量/客户变更/票据争议；开案必须记录办理责任期限（due_date）。 */
export const FOLLOWUP_MANUAL_CATEGORIES = ["manual", "defect", "wrong_shipment", "quality", "customer_change", "invoice_dispute"] as const;
export const FOLLOWUP_CATEGORIES = [...FOLLOWUP_DERIVED_CATEGORIES, ...FOLLOWUP_MANUAL_CATEGORIES] as const;
export type DerivedCategory = (typeof FOLLOWUP_DERIVED_CATEGORIES)[number];
export type ManualCategory = (typeof FOLLOWUP_MANUAL_CATEGORIES)[number];
export type FollowupCategory = (typeof FOLLOWUP_CATEGORIES)[number];
export const FOLLOWUP_CATEGORY_LABELS: Readonly<Record<FollowupCategory, string>> = {
  evidence_missing: "依据缺失", stage_due: "阶段到期", stage_pending: "阶段待确认", delivery_mismatch: "交付日期不一致",
  price_missing: "缺价", verification_pending: "未核对", allocation_pending: "未分配",
  manual: "人工问题", defect: "缺陷", wrong_shipment: "错发", quality: "质量", customer_change: "客户变更", invoice_dispute: "票据争议",
};
/** 与 ExceptionRecord.severity 同一取值集合（domain/model.ts）。 */
export const FOLLOWUP_SEVERITIES = ["info", "warning", "blocking"] as const;
export type FollowupSeverity = (typeof FOLLOWUP_SEVERITIES)[number];
export const FOLLOWUP_SEVERITY_LABELS: Readonly<Record<FollowupSeverity, string>> = { info: "提示", warning: "警告", blocking: "阻断" };
export const FOLLOWUP_STATUSES = ["open", "in_progress", "closed"] as const;
export type FollowupStatus = (typeof FOLLOWUP_STATUSES)[number];
export const FOLLOWUP_STATUS_LABELS: Readonly<Record<FollowupStatus, string>> = { open: "待跟进", in_progress: "跟进中", closed: "已关闭" };
export interface CaseReference { readonly entity: FollowupSourceEntity; readonly id: string }
const CASE_TITLE_MAX_LENGTH = 200;
/** 案件键：可打印 ASCII，3–128 位，供宿主 unique 兜底并发重复。 */
const CASE_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{2,127}$/;
/** 共享指标/派生提醒的稳定键：同一事实同一类别只有一条案件。 */
export const issueCaseKey = (category: DerivedCategory, entity: FollowupSourceEntity, id: string): string => `${category}:${entity}:${id}`;

const rowsOf = (data: FollowupRows, entity: string): readonly AuthorityRow[] => data[entity] ?? [];
function text(row: AuthorityRow, field: string): string | null {
  const value = row.values[field];
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string") throw new DomainError("authority_field", `宿主记录 ${row.id}.${field} 类型不符`);
  return value;
}
function requireRow(data: FollowupRows, entity: string, id: string, label: string): AuthorityRow {
  const row = rowsOf(data, entity).find(item => item.id === id);
  if (!row) throw new DomainError("followup_ref_missing", `请选择有效的${label}`);
  return row;
}
function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
export function transaction(operations: TransactionOperation[]): TransactionPlan {
  if (!operations.length || operations.length > 1000) throw new Error("每笔事务需要 1 至 1000 项操作，请调整本次范围");
  return { contract: "vibetable.transaction-plan.v1", modelId: MODEL_ID, operations };
}

/** 写入结果：plan 交 Authority.prepare 原生确认；selection 用于 applied 回执取回新 canonical 身份。 */
export interface FollowupWrite {
  readonly plan: TransactionPlan;
  readonly selection: { readonly entity: "followup_cases" | "packages"; readonly recordId: string | null; readonly tempId: string | null };
}
const CASE_TEMP_ID = "case";
export function appliedFollowupSelection(write: FollowupWrite, result: TransactionApplied): string {
  if (write.selection.tempId === null) {
    if (write.selection.recordId === null) throw new Error("写入缺少记录身份");
    return write.selection.recordId;
  }
  const canonical = result.newIds[write.selection.entity]?.[write.selection.tempId];
  if (typeof canonical !== "string" || !canonical) throw new Error("保存已应用，但回执缺少新记录映射，请重新读取列表，不要重提");
  return canonical;
}

// ---------------------------------------------------------------------------
// AC4 里程碑：日期 + 依据成对写入（digest 守卫）
// ---------------------------------------------------------------------------

export const MILESTONE_KINDS = ["acceptance", "audit", "explicit_start"] as const;
export type MilestoneKind = (typeof MILESTONE_KINDS)[number];
/** 需要依据的事实类别：三个包件里程碑 + 由交付单承载的交付事实。 */
export type EvidenceKind = MilestoneKind | "delivery";
const MILESTONE_FIELDS: Readonly<Record<MilestoneKind, { readonly date: string; readonly evidence: string; readonly label: string }>> = {
  acceptance: { date: "acceptance_date", evidence: "acceptance_evidence", label: "验收" },
  audit: { date: "audit_date", evidence: "audit_evidence", label: "审计" },
  explicit_start: { date: "explicit_start_date", evidence: "explicit_start_evidence", label: "约定起算" },
};

export interface MilestoneInput {
  readonly kind: MilestoneKind | "delivery";
  readonly packageId: string;
  /** null = 明确清除错误日期（同时清除依据）；非空须为合法日历日。 */
  readonly date: string | null;
  /** 日期非空时必填；清除日期时忽略并写 null。 */
  readonly evidence: string | null;
}

function evidenceText(value: string | null | undefined, required: boolean, label: string): string | null {
  if (value === null || value === undefined || value.trim() === "") {
    if (required) throw new DomainError("milestone_evidence", `记录${label}日期必须填写依据`);
    return null;
  }
  return value.trim();
}

/** 明确记录或更正验收/审计/约定起算里程碑：一笔 update，带包件行 digest；交付日期拒绝写入。 */
export function recordMilestone(data: FollowupRows, input: MilestoneInput): FollowupWrite {
  if (input.kind === "delivery") throw new DomainError("milestone_readonly", "真实交付日期取自已确认交付单，不在包件上复制或改写");
  const pkg = requireRow(data, "packages", input.packageId, "包件");
  const fields = MILESTONE_FIELDS[input.kind];
  const date = input.date === null ? null : calendarDate(input.date);
  const evidence = evidenceText(input.evidence, date !== null, fields.label);
  if (text(pkg, fields.date) === date && text(pkg, fields.evidence) === evidence) throw new DomainError("milestone_unchanged", `${fields.label}日期与依据没有变更`);
  const values: Record<string, TransactionValue> = { [fields.date]: date, [fields.evidence]: evidence };
  return {
    plan: transaction([{ entity: "packages", kind: "update", recordId: pkg.id, expectedDigest: pkg.digest, values }]),
    selection: { entity: "packages", recordId: pkg.id, tempId: null },
  };
}

// ---------------------------------------------------------------------------
// AC4 读侧：里程碑事实、交付原事实、条款跟进投影
// ---------------------------------------------------------------------------

export interface MilestoneFact {
  readonly kind: MilestoneKind; readonly label: string;
  /** 本次读取的原始日期和依据，历史截至日也保留。 */
  readonly date: string | null; readonly evidence: string | null;
  /** 日期有效且在截至日内，但缺少依据。 */
  readonly missingEvidence: boolean;
  readonly pendingReason: string | null;
}
export interface SigningFact {
  readonly date: string | null; readonly agreementId: string | null; readonly boundDate: string | null;
  readonly bindingPendingReason: string | null;
  readonly pendingReason: string | null;
}
export interface DeliveryDocumentFact { readonly id: string; readonly documentNo: string; readonly date: string | null }
export interface DeliveryFact {
  /** 截至日内核实的最晚交付业务日期（已确认、正常用途、归属本包件）；没有时为 null，不用包件记录副本代替。 */
  readonly date: string | null;
  readonly firstDate: string | null;
  /** 截至日内已计的交付单（按业务日期排序；日期缺失的仍列出）。 */
  readonly documents: readonly DeliveryDocumentFact[];
  /** packages.delivery_date 记录副本，只用于一致性诊断。 */
  readonly recordedDate: string | null;
  /** 记录副本与任何一张已确认交付单日期都不一致（含没有交付单却填了日期）；对照全部已确认单据，不受截至日影响。 */
  readonly mismatch: boolean;
  /** 已有正常交付单，但其日期缺失或晚于截至日时，供到期推算解释等待原因。 */
  readonly datePendingReason: string | null;
  /** 仅有晚于截至日的交付单时，不含单号的提醒标题用语。 */
  readonly deferredDateSummary: string | null;
  readonly pendingReason: string | null;
}
export interface PackageMilestones {
  readonly acceptance: MilestoneFact; readonly audit: MilestoneFact; readonly explicitStart: MilestoneFact;
  readonly signing: SigningFact;
  readonly delivery: DeliveryFact;
  readonly missingEvidence: readonly EvidenceKind[];
}

function recordedDateIssue(date: string, label: string, asOf: string | null): string | null {
  try { calendarDate(date); } catch { return `${label} ${date} 无效`; }
  return asOf !== null && date > asOf ? `${label} ${date} 晚于截至日 ${asOf}，尚未计入` : null;
}

function milestoneFact(kind: MilestoneKind, pkg: AuthorityRow, asOf: string | null): MilestoneFact {
  const fields = MILESTONE_FIELDS[kind];
  const date = text(pkg, fields.date);
  const evidence = text(pkg, fields.evidence);
  const dateLabel = `${fields.label}日期`;
  const dateIssue = date === null ? null : recordedDateIssue(date, dateLabel, asOf);
  const missingEvidence = date !== null && dateIssue === null && !evidence?.trim();
  return {
    kind, label: fields.label, date, evidence, missingEvidence,
    pendingReason: missingEvidence ? `${dateLabel} ${date} 已记录但缺少依据` : dateIssue,
  };
}

/** 交付行归属的包件：行自身 package（单包件行）；跨包件合行 package=null 时按来源义务（delivery_sources.owner_line → obligations.package）逐来源归属，
 *  与 domain/delivery 合行规则一致（项目快照保留、来源各自可追溯）。两者皆无 → 空集合，不猜归属。 */
function deliveryLinePackages(line: AuthorityRow, sourcesByLine: ReadonlyMap<string, readonly AuthorityRow[]>, obligationPackage: ReadonlyMap<string, string>): ReadonlySet<string> {
  const own = text(line, "package");
  if (own !== null) return new Set([own]);
  const packages = new Set<string>();
  for (const source of sourcesByLine.get(line.id) ?? []) {
    const obligation = text(source, "obligation");
    const pkg = obligation === null ? null : obligationPackage.get(obligation) ?? null;
    if (pkg !== null) packages.add(pkg);
  }
  return packages;
}

function groupByField(rows: readonly AuthorityRow[], field: string): Map<string, AuthorityRow[]> {
  return groupBy(rows, row => text(row, field));
}

/** 一次读取的交付索引。跨包件合行按来源分别归属，同一单据在同一包件中只计一次。
 * 有交付行但没有正常交付时保留空集合，用于区分“没有正常交付”和“没有单据”。 */
function deliveryIndex(data: FollowupRows) {
  const confirmed = new Map(rowsOf(data, "delivery_documents").filter(row => row.values.phase === "delivery_confirmed").map(row => [row.id, row]));
  const obligationPackage = new Map(rowsOf(data, "obligations").flatMap(row => { const pkg = text(row, "package"); return pkg === null ? [] : [[row.id, pkg] as const]; }));
  const sourcesByLine = groupByField(rowsOf(data, "delivery_sources"), "owner_line");
  const byPackage = new Map<string, Set<string>>();
  for (const line of rowsOf(data, "delivery_lines")) {
    const document = text(line, "document");
    if (document === null || !confirmed.has(document)) continue;
    for (const pkg of deliveryLinePackages(line, sourcesByLine, obligationPackage)) {
      let forward = byPackage.get(pkg);
      if (!forward) { forward = new Set(); byPackage.set(pkg, forward); }
      if (line.values.purpose === "normal") forward.add(document);
    }
  }
  return { confirmed, byPackage, sourcesByLine };
}

/** 真实交付日期只从原事实派生：已确认交付单（phase=delivery_confirmed）中 purpose=normal 的正向交付行（与 domain/delivery 的累计正向正常实际 E 同口径；
 *  退回/赠品/售后/维修回收不是交付事实），行归属本包件（自身 package 或跨包件合行的来源义务，见 deliveryLinePackages）。
 *  asOf 给定时只计业务日期 ≤ asOf 的单据（晚于截至日的已确认单据尚未计入；日期缺失仍列出并提示）；
 *  记录副本一致性对照全部已确认单据日期，不受截至日影响。 */
export function deliveryFact(data: FollowupRows, packageId: string, asOf: string | null = null): DeliveryFact {
  if (asOf !== null) calendarDate(asOf);
  return indexedDelivery(deliveryIndex(data), packageId, rowsOf(data, "packages").find(row => row.id === packageId), asOf);
}

function indexedDelivery(index: ReturnType<typeof deliveryIndex>, packageId: string, recorded: AuthorityRow | undefined, asOf: string | null): DeliveryFact {
  const forward = index.byPackage.get(packageId);
  const afterCutoff = (item: DeliveryDocumentFact): boolean => asOf !== null && item.date !== null && item.date > asOf;
  const all = [...(forward ?? [])].flatMap(id => { const row = index.confirmed.get(id); return row ? [{ id: row.id, documentNo: text(row, "document_no") ?? row.id, date: text(row, "date") }] : []; })
    .sort((a, b) => (a.date ?? "").localeCompare(b.date ?? "") || a.id.localeCompare(b.id));
  const documents = all.filter(item => !afterCutoff(item));
  const deferred = all.filter(afterCutoff);
  const dates = documents.map(item => item.date).filter((item): item is string => item !== null);
  const recordedDate = recorded ? text(recorded, "delivery_date") : null;
  const hasUndatedDocument = documents.some(item => item.date === null);
  const deferredDateSummary = !dates.length && !hasUndatedDocument && deferred.length
    ? `已有 ${deferred.length} 张已确认交付单，日期晚于截至日 ${asOf}，尚未计入` : null;
  const datePendingReason = dates.length ? null
    : hasUndatedDocument ? "已确认交付单缺少业务日期"
    : deferredDateSummary !== null ? `已确认交付单 ${deferred.map(item => item.documentNo).join("、")} 日期晚于截至日 ${asOf}，尚未计入`
    : null;
  const pendingReason = dates.length ? null : datePendingReason ?? (forward
    ? "已确认交付单中没有正常用途（normal）的正向交付行"
    : "真实交付单缺失（不以包件记录的交付日期代替）");
  return {
    date: dates.length ? dates[dates.length - 1] : null,
    firstDate: dates.length ? dates[0] : null,
    documents,
    recordedDate,
    mismatch: recordedDate !== null && !all.some(item => item.date === recordedDate),
    datePendingReason,
    deferredDateSummary,
    pendingReason,
  };
}

function milestoneIndex(data: FollowupRows) {
  return {
    delivery: deliveryIndex(data),
    bindings: groupByField(rowsOf(data, "package_agreement_bindings"), "package"),
    agreements: new Map(rowsOf(data, "agreements").map(row => [row.id, row])),
  };
}

export function packageMilestones(data: FollowupRows, packageId: string, asOf: string | null = null): PackageMilestones {
  const pkg = requireRow(data, "packages", packageId, "包件");
  if (asOf !== null) calendarDate(asOf);
  return indexedMilestones(milestoneIndex(data), pkg, asOf);
}

function signingFact(index: ReturnType<typeof milestoneIndex>, packageId: string, asOf: string | null): SigningFact {
  const bindings = index.bindings.get(packageId) ?? [];
  if (bindings.length > 1) throw new DomainError("package_multiple_agreements", "包件存在多个合同绑定，禁止猜测归属");
  const binding = bindings[0];
  if (!binding) {
    const pendingReason = "包件未记录合同绑定";
    return { date: null, agreementId: null, boundDate: null, bindingPendingReason: pendingReason, pendingReason };
  }
  const agreementId = text(binding, "agreement");
  const agreement = agreementId === null ? undefined : index.agreements.get(agreementId);
  const date = agreement ? text(agreement, "sign_date") : null;
  const boundDate = text(binding, "bound_date");
  const state = text(binding, "state");
  // 无日期、无状态的存量绑定沿用既有口径；其他记录须明确生效。
  let bindingPendingReason: string | null;
  if (state !== "bound" && (state !== null || boundDate !== null)) bindingPendingReason = "包件合同绑定未生效";
  else if (agreementId === null) bindingPendingReason = "包件合同绑定未明确合同";
  else if (!agreement) bindingPendingReason = "找不到所绑定的合同";
  else bindingPendingReason = boundDate === null ? null : recordedDateIssue(boundDate, "绑定日期", asOf);
  const pendingReason = bindingPendingReason ?? (date === null ? "合同未记录签订日期" : recordedDateIssue(date, "签订日期", asOf));
  return { date, agreementId, boundDate, bindingPendingReason, pendingReason };
}

function indexedMilestones(index: ReturnType<typeof milestoneIndex>, pkg: AuthorityRow, asOf: string | null): PackageMilestones {
  const signing = signingFact(index, pkg.id, asOf);
  const facts = {
    acceptance: milestoneFact("acceptance", pkg, asOf), audit: milestoneFact("audit", pkg, asOf), explicitStart: milestoneFact("explicit_start", pkg, asOf),
  };
  const delivery = indexedDelivery(index.delivery, pkg.id, pkg, asOf);
  const missingEvidence: EvidenceKind[] = [];
  for (const fact of [facts.acceptance, facts.audit, facts.explicitStart]) if (fact.missingEvidence) missingEvidence.push(fact.kind);
  if (delivery.mismatch) missingEvidence.push("delivery");
  return { ...facts, signing, delivery, missingEvidence };
}

export type TermsKind = "standard_terms" | "special_terms";
/** 有效条款：用户明确选择的具体 canonical 版本；没有“默认最新”。 */
export interface TermsSelection { readonly kind: TermsKind; readonly termsId: string }
export interface TermsVersion {
  readonly kind: TermsKind; readonly id: string; readonly packageId: string; readonly currency: string | null;
  readonly totalRatio: string | null; readonly stageCount: number; readonly note: string | null;
}

function termsHead(data: FollowupRows, packageId: string, selection: TermsSelection): AuthorityRow {
  if (selection.kind !== "standard_terms" && selection.kind !== "special_terms") throw new DomainError("terms_kind", "条款类型无效");
  const head = requireRow(data, selection.kind, selection.termsId, "条款版本");
  if (head.values.package !== packageId) throw new DomainError("terms_package", "所选条款版本不属于本包件，请明确选择本包件的有效条款");
  return head;
}
/** 可供用户明确选择的候选版本（只列出不排序推荐）。 */
export function availableTerms(data: FollowupRows, packageId: string): readonly TermsVersion[] {
  requireRow(data, "packages", packageId, "包件");
  return (["standard_terms", "special_terms"] as const).flatMap(kind => rowsOf(data, kind).filter(row => row.values.package === packageId).map(row => ({
    kind, id: row.id, packageId, currency: text(row, "currency"), totalRatio: text(row, "total_ratio"), note: text(row, "note"),
    stageCount: rowsOf(data, kind === "standard_terms" ? "standard_stages" : "special_stages").filter(stage => stage.values.terms === row.id).length,
  })));
}

export const STAGE_LABELS = ["预付款", "到货款", "验收款", "审计款", "质保金"] as const;
const TRIGGER_LABELS: Readonly<Record<string, string>> = { pending: "未约定", signing: "签订", delivery: "交付", acceptance: "验收", audit: "审计", warranty_end: "质保到期", explicit: "约定日期" };
/** 触发规则依赖的事实类别：用于报告“日期已有但依据缺失”。 */
const EVIDENCE_FOR_TRIGGER: Readonly<Record<string, readonly EvidenceKind[]>> = {
  delivery: ["delivery"], acceptance: ["acceptance"], audit: ["audit"], explicit: ["explicit_start"], pending: [], signing: [], warranty_end: [],
};
type Events = {
  readonly dates: Readonly<Record<Exclude<StageTrigger, "pending">, string | null>>;
  readonly pendingReasons: Readonly<Partial<Record<StageTrigger, string | null>>>;
};

/** 持久比例是百分数文本（scale 2）→ 领域比例（÷100，纯 BigInt）。 */
export function percentToRatio(percent: string): string {
  const scaled = toScaled(parseDecimal(percent, { maxScale: 2, allowNegative: false }));
  return formatScaled({ value: scaled.value, scale: scaled.scale + 2 });
}

export interface StageFollowup {
  readonly order: number; readonly name: StageName | null; readonly label: string; readonly stageId: string;
  readonly ratioPercent: string | null; readonly baseAmount: string | null; readonly amount: string | null; readonly currency: string | null;
  readonly trigger: string; readonly triggerLabel: string; readonly triggerNote: string | null; readonly dueDays: string | null;
  /** 保函替代约定：金额只是名义参考，不是回款，也不产生票据或余额变化。 */
  readonly bankGuarantee: boolean; readonly nominal: boolean;
  readonly dueDate: string | null; readonly overdue: boolean | null; readonly pendingReason: string | null;
  /** 非空 = 存储约定本身无效，未推算到期。 */
  readonly invalid: string | null;
  readonly missingEvidence: readonly EvidenceKind[];
}
export interface PackageFollowup {
  readonly packageId: string; readonly projectId: string | null; readonly agreementId: string | null; readonly code: string | null; readonly name: string | null;
  readonly milestones: PackageMilestones;
  readonly terms: TermsSelection | null; readonly termsPendingReason: string | null;
  readonly warranty: WarrantyProjection | null; readonly warrantyInvalid: string | null;
  readonly stages: readonly StageFollowup[];
  readonly summary: { readonly duePassed: number; readonly pending: number; readonly nominal: number; readonly missingEvidence: readonly EvidenceKind[] };
}

/** 五阶段必须完整、唯一且正确命名（名称集合恰为 STAGE_NAMES）：缺阶段、重名、未知名称、多余行都是脏历史，真实阻断，不按行位置猜顺序。 */
function stageRows(data: FollowupRows, selection: TermsSelection): readonly AuthorityRow[] {
  const entity = selection.kind === "standard_terms" ? "standard_stages" : "special_stages";
  const rows = rowsOf(data, entity).filter(row => row.values.terms === selection.termsId);
  const names = rows.map(row => row.values.name);
  const missing = STAGE_NAMES.filter(name => !names.includes(name));
  const duplicated = STAGE_NAMES.filter(name => names.filter(item => item === name).length > 1);
  const unknown = names.filter(name => !STAGE_NAMES.includes(name as StageName));
  if (missing.length || duplicated.length || unknown.length)
    throw new DomainError("terms_incomplete", `所选条款版本阶段不完整或命名不合法，不能用于跟进投影：${[
      missing.length ? `缺少 ${missing.join("/")}` : "", duplicated.length ? `重复 ${duplicated.join("/")}` : "", unknown.length ? `未知名称 ${unknown.map(String).join("/")}` : "",
    ].filter(Boolean).join("；")}`);
  return [...rows].sort((a, b) => STAGE_NAMES.indexOf(a.values.name as StageName) - STAGE_NAMES.indexOf(b.values.name as StageName));
}
/** 字段名核对（plugin/manifest.json）：standard_stages/special_stages = terms,name,ratio,trigger,due_days,bank_guarantee,trigger_note；
 * special_stages 另有 base_amount；standard_stages 的基数取 standard_terms.base_amount。 */
function stageFollowup(stage: AuthorityRow, index: number, head: AuthorityRow, events: Events, milestones: PackageMilestones, warrantyInvalid: string | null, today: string): StageFollowup {
  const ratioPercent = text(stage, "ratio");
  const baseAmount = stage.values.base_amount !== undefined && stage.values.base_amount !== null ? text(stage, "base_amount") : text(head, "base_amount");
  let amount: string | null = null;
  if (ratioPercent !== null && baseAmount !== null) { try { amount = stageAmountText(baseAmount, percentToRatio(ratioPercent)); } catch { amount = null; } }
  const trigger = text(stage, "trigger") ?? "pending";
  const dueDays = text(stage, "due_days");
  const bankGuarantee = stage.values.bank_guarantee === true;
  let dueDate: string | null = null, pendingReason: string | null = null, invalid: string | null = null;
  try {
    if (trigger === "warranty_end" && warrantyInvalid) throw new DomainError("warranty_invalid", warrantyInvalid);
    checkedDays(dueDays);
    const due = stageDueProjection(trigger as StageTrigger, dueDays, events.dates);
    dueDate = due.dueDate;
    pendingReason = dueDate === null ? events.pendingReasons[trigger as StageTrigger] ?? due.pendingReason : null;
  } catch (error) { invalid = message(error); pendingReason = `约定无效：${invalid}`; }
  const missingEvidence: EvidenceKind[] = [];
  for (const kind of EVIDENCE_FOR_TRIGGER[trigger] ?? []) {
    const missing = kind === "delivery" ? milestones.delivery.mismatch : kind === "explicit_start" ? milestones.explicitStart.missingEvidence : milestones[kind].missingEvidence;
    if (missing) missingEvidence.push(kind);
  }
  return {
    order: index + 1, name: STAGE_NAMES.includes(stage.values.name as StageName) ? stage.values.name as StageName : null, label: STAGE_LABELS[index] ?? String(stage.values.name), stageId: stage.id,
    ratioPercent, baseAmount, amount, currency: text(head, "currency"),
    trigger, triggerLabel: TRIGGER_LABELS[trigger] ?? trigger, triggerNote: text(stage, "trigger_note"), dueDays, bankGuarantee, nominal: bankGuarantee,
    dueDate, overdue: dueDate === null ? null : dueDate < today, pendingReason, invalid, missingEvidence,
  };
}

/** 签订触发同时依赖已生效的绑定与确认版依据。按顺序核对后才使用原签订日。 */
function termsSigningPendingReason(head: AuthorityRow, signing: SigningFact, agreements: ReadonlyMap<string, AuthorityRow>): string | null {
  if (signing.bindingPendingReason !== null) return signing.bindingPendingReason;
  const basisId = text(head, "basis_reference");
  if (basisId === null) return "所选条款版本缺少依据合同";
  if (basisId === signing.agreementId) return signing.pendingReason;
  const basis = agreements.get(basisId);
  if (!basis) return `找不到所选条款版本的依据合同 ${basisId}`;
  const bound = signing.agreementId === null ? undefined : agreements.get(signing.agreementId);
  const basisCode = text(basis, "code") ?? basisId;
  const boundCode = bound ? text(bound, "code") ?? bound.id : signing.agreementId;
  const sameCode = basisCode === boundCode;
  const basisDate = text(basis, "sign_date");
  return `所选条款版本的依据合同 ${sameCode ? basisId : basisCode} 与包件绑定合同 ${sameCode ? signing.agreementId : boundCode} 不一致`
    + (basisDate === null ? "" : `（依据合同原签订日期 ${basisDate}）`);
}

/** 单包件跟进投影：里程碑事实 + 明确选定条款的五阶段到期/名义参考 + 质保到期。 */
export function packageFollowup(data: FollowupRows, packageId: string, selection: TermsSelection | null, today: string): PackageFollowup {
  calendarDate(today);
  const pkg = requireRow(data, "packages", packageId, "包件");
  return buildPackageFollowup(data, pkg, milestoneIndex(data), selection, today);
}

function buildPackageFollowup(data: FollowupRows, pkg: AuthorityRow, index: ReturnType<typeof milestoneIndex>, selection: TermsSelection | null, today: string): PackageFollowup {
  const packageId = pkg.id;
  const milestones = indexedMilestones(index, pkg, today);
  let terms: TermsSelection | null = null, termsPendingReason: string | null = null;
  let warranty: WarrantyProjection | null = null, warrantyInvalid: string | null = null;
  let stages: readonly StageFollowup[] = [];
  if (selection === null) termsPendingReason = "未明确选定有效条款；没有默认最新版本";
  else {
    terms = { kind: selection.kind, termsId: selection.termsId };
    const head = termsHead(data, packageId, selection);
    const { signing, delivery, acceptance, audit, explicitStart } = milestones;
    const signingPendingReason = termsSigningPendingReason(head, signing, index.agreements);
    const acceptanceDate = acceptance.pendingReason === null ? acceptance.date : null;
    const explicitStartDate = explicitStart.pendingReason === null ? explicitStart.date : null;
    try {
      const agreement: WarrantyAgreement = {
        durationValue: text(head, "warranty_duration_value"), durationUnit: text(head, "warranty_duration_unit") as WarrantyAgreement["durationUnit"], startRule: text(head, "warranty_start_rule") as WarrantyAgreement["startRule"],
      };
      validateWarrantyAgreement(agreement);
      warranty = warrantyProjection({
        warrantyStartRule: agreement.startRule, acceptanceDate, deliveryDate: delivery.date, explicitStartDate,
        warrantyDurationValue: agreement.durationValue, warrantyDurationUnit: agreement.durationUnit,
      });
      const startReasons = { acceptance: acceptance.pendingReason, delivery: delivery.datePendingReason, explicit: explicitStart.pendingReason };
      const startReason = agreement.startRule === null ? null : startReasons[agreement.startRule];
      if (warranty.startDate === null && startReason !== null) warranty = { ...warranty, pendingReason: startReason };
    } catch (error) { warrantyInvalid = message(error); }
    const events: Events = {
      dates: {
        signing: signingPendingReason === null ? signing.date : null, delivery: delivery.date, acceptance: acceptanceDate,
        audit: audit.pendingReason === null ? audit.date : null, explicit: explicitStartDate, warranty_end: warranty?.dueDate ?? null,
      },
      pendingReasons: {
        signing: signingPendingReason, delivery: delivery.datePendingReason, acceptance: acceptance.pendingReason,
        audit: audit.pendingReason, explicit: explicitStart.pendingReason, warranty_end: warranty?.pendingReason ?? null,
      },
    };
    stages = stageRows(data, terms).map((stage, index) => stageFollowup(stage, index, head, events, milestones, warrantyInvalid, today));
  }
  return {
    packageId, projectId: text(pkg, "project"), agreementId: milestones.signing.agreementId, code: text(pkg, "code"), name: text(pkg, "name"),
    milestones, terms, termsPendingReason, warranty, warrantyInvalid, stages,
    summary: {
      duePassed: stages.filter(stage => stage.overdue === true).length,
      pending: stages.filter(stage => stage.dueDate === null).length,
      nominal: stages.filter(stage => stage.nominal).length,
      missingEvidence: milestones.missingEvidence,
    },
  };
}

// ---------------------------------------------------------------------------
// 归属解析：真实外键链 → 项目/包件（案件范围核验 + 提醒归属），字段名核对自 plugin/manifest.json
// ---------------------------------------------------------------------------

/** 归属：row.projectId/packageId 供范围核验；agreementId 只在项目级（packageId=null）且记录自带 agreement 时随行（invoiceScope），
 *  供看板按合同筛选（followupAgreement）；包件级 / 未归属 / 其他实体的行归属不带该字段，深相等断言保持原形。 */
export type FollowupScope =
  | { readonly kind: "free" }
  | { readonly kind: "row"; readonly projectId: string | null; readonly packageId: string | null; readonly agreementId?: string }
  | { readonly kind: "agreement"; readonly agreementId: string }
  | { readonly kind: "document"; readonly documentId: string }
  | { readonly kind: "unverifiable"; readonly reason: string };
export interface CaseScope { readonly projectId: string | null; readonly packageId: string | null }

const FREE: FollowupScope = { kind: "free" };
const unverifiable = (reason: string): FollowupScope => ({ kind: "unverifiable", reason });
const STAGE_HEAD: Readonly<Record<string, "standard_terms" | "special_terms">> = { standard_stages: "standard_terms", special_stages: "special_terms" };
const VERSION_SERIES: Readonly<Record<string, "delivery_series" | "invoice_series">> = { delivery_plan_versions: "delivery_series", delivery_plan_logical_items: "delivery_series", invoice_plan_versions: "invoice_series", invoice_plan_logical_items: "invoice_series" };
const ADJUSTMENT_PATHS: readonly (readonly ["invoice_requests" | "invoice_request_sources" | "actual_invoices" | "invoice_allocations", string])[] = [
  ["invoice_requests", "request"], ["invoice_request_sources", "request_source"], ["actual_invoices", "actual_invoice"], ["invoice_allocations", "actual_allocation"],
];

function packageScope(data: FollowupRows, packageId: string | null, projectSnapshot: string | null = null): FollowupScope {
  if (packageId === null) return { kind: "row", projectId: projectSnapshot, packageId: null };
  if (!data.packages) return unverifiable("包件实体未读取");
  const pkg = data.packages.find(row => row.id === packageId);
  if (!pkg) return unverifiable(`包件 ${packageId} 不存在`);
  return { kind: "row", projectId: projectSnapshot ?? text(pkg, "project"), packageId };
}
function viaRow(data: FollowupRows, entity: string, id: string | null, pick: (row: AuthorityRow) => FollowupScope): FollowupScope {
  if (id === null) return FREE;
  if (!data[entity]) return unverifiable(`实体 ${entity} 未读取`);
  const row = data[entity]!.find(item => item.id === id);
  if (!row) return unverifiable(`${entity} 记录 ${id} 不存在`);
  return pick(row);
}
/** 发票申请/实际票据/归属/来源：package → package.project（有包件按包件，不带合同）；否则 project（项目级：记录自带的 agreement 作为附加合同随行，
 *  申请行 / 申请来源 / 处置依据 / 票面行经真实外键继承同一归属，不必重查）；否则合同级；都没有 = 未归属。 */
function invoiceScope(data: FollowupRows, row: AuthorityRow): FollowupScope {
  const pkg = text(row, "package");
  if (pkg !== null) return packageScope(data, pkg, text(row, "project"));
  const project = text(row, "project"), agreement = text(row, "agreement");
  if (project !== null) return agreement === null ? { kind: "row", projectId: project, packageId: null } : { kind: "row", projectId: project, packageId: null, agreementId: agreement };
  return agreement === null ? { kind: "row", projectId: null, packageId: null } : { kind: "agreement", agreementId: agreement };
}
/** 按真实外键解析一条记录的业务归属；供 UI 下钻展示与案件范围核验共用。 */
export function followupScope(data: FollowupRows, ref: CaseReference): FollowupScope {
  switch (ref.entity) {
    case "projects": return { kind: "row", projectId: ref.id, packageId: null };
    case "packages": return packageScope(data, ref.id);
    case "agreements": return { kind: "agreement", agreementId: ref.id };
    case "price_versions": return viaRow(data, "price_versions", ref.id, row => { const agreement = text(row, "agreement"); return agreement === null ? FREE : { kind: "agreement", agreementId: agreement }; });
    case "package_agreement_bindings": case "standard_terms": case "special_terms": case "terms_drafts": case "delivery_series": case "invoice_series":
    case "obligations": case "obligation_exceptions": case "column_batches": case "package_materials":
      return viaRow(data, ref.entity, ref.id, row => packageScope(data, text(row, "package")));
    case "standard_stages": case "special_stages":
      return viaRow(data, ref.entity, ref.id, row => { const terms = text(row, "terms"); return terms === null ? unverifiable("阶段缺少条款版本") : followupScope(data, { entity: STAGE_HEAD[ref.entity], id: terms }); });
    case "delivery_plan_versions": case "invoice_plan_versions": case "delivery_plan_logical_items": case "invoice_plan_logical_items":
      return viaRow(data, ref.entity, ref.id, row => { const series = text(row, "series"); return series === null ? FREE : followupScope(data, { entity: VERSION_SERIES[ref.entity], id: series }); });
    case "delivery_plan_items": case "invoice_plan_items":
      return viaRow(data, ref.entity, ref.id, row => {
        const planVersion = text(row, "plan_version");
        if (planVersion !== null) return followupScope(data, { entity: ref.entity === "delivery_plan_items" ? "delivery_plan_versions" : "invoice_plan_versions", id: planVersion });
        const obligation = text(row, "obligation");
        return obligation === null ? FREE : followupScope(data, { entity: "obligations", id: obligation });
      });
    case "delivery_documents": return { kind: "document", documentId: ref.id };
    case "delivery_lines":
      return viaRow(data, "delivery_lines", ref.id, row => packageScope(data, text(row, "package"), text(row, "project")));
    case "delivery_sources":
      return viaRow(data, "delivery_sources", ref.id, row => {
        const line = text(row, "owner_line"), obligation = text(row, "obligation");
        const owner: FollowupScope = line === null ? FREE : followupScope(data, { entity: "delivery_lines", id: line });
        if (obligation === null || owner.kind === "unverifiable") return owner;
        // 来源的包件只来自真实义务（obligations.package）：合行 package=null 但保留项目快照，来源各自归属自己义务的包件（domain/delivery 合行规则），
        // 不能把合行上的来源一律当成行级归属而放过其他包件。义务解析出包件 → 项目优先所属行的项目快照（历史读快照，不随包件改项目漂移）；
        // 义务给不出包件 → 保留所属行归属，不猜包件；合行上义务未读取/不存在 → 包件不可核验，不回落成行级归属（单包件行的来源义务必属该包件，可用行归属）。
        const scope = followupScope(data, { entity: "obligations", id: obligation });
        if (scope.kind === "unverifiable") return owner.kind === "row" && owner.packageId !== null ? owner : scope;
        if (scope.kind !== "row" || scope.packageId === null) return owner;
        const ownerLine = line === null ? undefined : data.delivery_lines?.find(item => item.id === line);
        return { kind: "row", projectId: (ownerLine ? text(ownerLine, "project") : null) ?? scope.projectId, packageId: scope.packageId };
      });
    case "invoice_requests": case "actual_invoices": case "invoice_allocations":
      return viaRow(data, ref.entity, ref.id, row => invoiceScope(data, row));
    case "invoice_request_lines":
      return viaRow(data, "invoice_request_lines", ref.id, row => { const request = text(row, "request"); return request === null ? FREE : followupScope(data, { entity: "invoice_requests", id: request }); });
    case "invoice_request_sources":
      return viaRow(data, "invoice_request_sources", ref.id, row => {
        const scope = invoiceScope(data, row);
        if (scope.kind !== "row" || scope.projectId !== null || scope.packageId !== null) return scope;
        const line = text(row, "request_line");
        return line === null ? scope : followupScope(data, { entity: "invoice_request_lines", id: line });
      });
    case "actual_invoice_lines":
      return viaRow(data, "actual_invoice_lines", ref.id, row => { const invoice = text(row, "invoice"); return invoice === null ? FREE : followupScope(data, { entity: "actual_invoices", id: invoice }); });
    case "invoice_adjustments":
      return viaRow(data, "invoice_adjustments", ref.id, row => {
        for (const [entity, field] of ADJUSTMENT_PATHS) { const id = text(row, field); if (id !== null) return followupScope(data, { entity, id }); }
        return FREE;
      });
    default: return unverifiable("实体不属于案件可引用范围");
  }
}

/** 来源记录明确指明的合同（看板按合同筛选用；口径与 followupScope / invoiceScope / documentScopeIssue 一致）：
 *  合同本身；项目级归属随行的 agreementId（invoiceScope 在项目级保留记录自带的 agreement，申请行 / 申请来源 / 处置依据 / 票面行经外键继承同一归属，
 *  这里不重查记录）—— 记录带项目快照（project + agreement 都有）时仍只归该合同，项目快照不能把别的合同带进来；
 *  交付单只在没有行时取单头 agreement（有行按行归属，可跨合同，不猜）。
 *  包件级归属（按包件筛）/ 记录未指明合同 / 实体未读取 / 记录不存在 / 无法核验 → null。 */
export function followupAgreement(data: FollowupRows, ref: CaseReference | null): string | null {
  if (ref === null) return null;
  const scope = followupScope(data, ref);
  if (scope.kind === "agreement") return scope.agreementId;
  if (scope.kind === "document") {
    if (!data.delivery_lines || !data.delivery_documents) return null;
    if (data.delivery_lines.some(line => line.values.document === scope.documentId)) return null;
    const document = data.delivery_documents.find(item => item.id === scope.documentId);
    return document ? text(document, "agreement") : null;
  }
  return scope.kind === "row" && scope.packageId === null ? scope.agreementId ?? null : null;
}

function packageProject(data: FollowupRows, packageId: string): string {
  if (!data.packages) throw new DomainError("followup_scope_unverified", "包件实体未读取，不能核验案件范围");
  const pkg = data.packages.find(row => row.id === packageId);
  if (!pkg) throw new DomainError("followup_ref_missing", "请选择有效的包件");
  const project = text(pkg, "project");
  if (project === null) throw new DomainError("followup_scope_unverified", `包件 ${packageId} 没有项目，不能核验案件范围`);
  return project;
}
const lineProject = (data: FollowupRows, line: AuthorityRow): string | null => { const pkg = text(line, "package"); return text(line, "project") ?? (pkg !== null && data.packages ? packageProject(data, pkg) : null); };

/** 目标记录不属于案件范围时返回说明；null = 在范围内/不受限。未分配（无项目）与主数据不算其他项目的纠偏。 */
export function followupScopeIssue(data: FollowupRows, scope: CaseScope, target: FollowupScope, label: string, requireEvidence = false): string | null {
  if (target.kind === "unverifiable") return `${label}归属无法核验：${target.reason}`;
  if (target.kind === "free" && !requireEvidence) return null;
  let project: string | null;
  try { project = scope.packageId !== null ? packageProject(data, scope.packageId) : scope.projectId; } catch (error) { return message(error); }
  if (scope.packageId === null && project === null) return null;
  if (target.kind === "free" || (requireEvidence && target.kind === "row" && target.projectId === null && target.packageId === null))
    return `${label}未分配，无法核验所属案件范围`;
  if (target.kind === "agreement") return agreementScopeIssue(data, target.agreementId, scope, project, label);
  if (target.kind === "document") return documentScopeIssue(data, target.documentId, scope, project, label, requireEvidence);
  if (target.packageId !== null) {
    if (scope.packageId !== null) return target.packageId === scope.packageId ? null : `${label}不属于案件范围：记录属于包件 ${target.packageId}，案件包件为 ${scope.packageId}`;
    const targetProject = target.projectId ?? packageProject(data, target.packageId);
    return targetProject === project ? null : `${label}不属于案件范围：记录属于项目 ${targetProject}，案件项目为 ${project}`;
  }
  if (target.projectId !== null && project !== null && target.projectId !== project) return `${label}不属于案件范围：记录属于项目 ${target.projectId}，案件项目为 ${project}`;
  return null;
}
function agreementScopeIssue(data: FollowupRows, agreementId: string, scope: CaseScope, project: string | null, label: string): string | null {
  if (!data.package_agreement_bindings) return `${label}为合同级记录，但合同绑定实体未读取，不能核验案件范围`;
  const bound = data.package_agreement_bindings.filter(row => row.values.agreement === agreementId);
  if (!bound.length) return `${label}不属于案件范围：合同 ${agreementId} 未绑定任何包件`;
  if (scope.packageId !== null) return bound.some(row => row.values.package === scope.packageId) ? null : `${label}不属于案件范围：合同 ${agreementId} 未绑定案件包件 ${scope.packageId}`;
  for (const row of bound) { const pkg = text(row, "package"); if (pkg !== null && packageProject(data, pkg) === project) return null; }
  return `${label}不属于案件范围：合同 ${agreementId} 未绑定项目 ${project} 的包件`;
}
function documentScopeIssue(data: FollowupRows, documentId: string, scope: CaseScope, project: string | null, label: string, requireEvidence: boolean): string | null {
  if (!data.delivery_lines) return `${label}为交付单，但交付行实体未读取，不能核验案件范围`;
  const lines = data.delivery_lines.filter(row => row.values.document === documentId);
  if (!lines.length) {
    const document = data.delivery_documents ? data.delivery_documents.find(row => row.id === documentId) : undefined;
    const agreement = document ? text(document, "agreement") : null;
    if (agreement === null) return requireEvidence ? "交付单没有交付行或合同，纠偏归属待核验" : null;
    return agreementScopeIssue(data, agreement, scope, project, label);
  }
  for (const line of lines) {
    const pkg = text(line, "package");
    if (!requireEvidence && scope.packageId !== null && pkg === scope.packageId) return null;
    if (project !== null && lineProject(data, line) === project) return null;
  }
  return `${label}不属于案件范围：交付单 ${documentId} 的行不属于案件包件/项目`;
}
/** 只有原本未分配的来源允许继续按未分配记录办理。缺行、缺表及外键失效不算未分配。 */
export function isUnassignedSource(data: FollowupRows, source: CaseReference): boolean {
  const target = followupScope(data, source);
  if (target.kind === "document") {
    const head = data.delivery_documents?.find(row => row.id === target.documentId);
    return !!head && text(head, "agreement") === null && !!data.delivery_lines
      && !data.delivery_lines.some(line => line.values.document === target.documentId);
  }
  return target.kind === "free" || (target.kind === "row" && target.projectId === null && target.packageId === null);
}

/** 已有归属的来源和已核实的纠偏结果都需正面证明归属。总览与目标页各用自己刚读到的事实核验。 */
export function caseReferenceScopeProblem(data: FollowupRows, scope: CaseScope, ref: CaseReference,
  role: "source" | "unassignedSource" | "result"): string | null {
  const label = role === "result" ? "纠偏结果" : "来源";
  try {
    const { projectId, packageId } = scope;
    const project = packageId === null ? projectId : packageProject(data, packageId);
    if (projectId !== null && project !== projectId) return "案件项目与包件归属不一致";
    if (project !== null && !data.projects?.some(row => row.id === project)) return "案件项目待核验";
    const target = followupScope(data, ref);
    if (project !== null && target.kind === "row" && target.projectId !== null && target.projectId !== project)
      return label + "所属项目不一致";
    const requireEvidence = role !== "unassignedSource" || !isUnassignedSource(data, ref);
    return followupScopeIssue(data, scope, target, label, requireEvidence);
  } catch (error) {
    return (role === "result" ? "纠偏" : "来源") + "归属无法核验：" + message(error);
  }
}

function assertFollowupScope(data: FollowupRows, scope: CaseScope, target: FollowupScope, label: string): void {
  if (target.kind === "unverifiable") throw new DomainError("followup_scope_unverified", `${label}归属无法核验：${target.reason}`);
  const issue = followupScopeIssue(data, scope, target, label);
  if (issue !== null) throw new DomainError(issue.includes("核验") ? "followup_scope_unverified" : "followup_scope", issue);
}
/** 提醒归属（尽力解析，供看板分组；解析不到不阻断派生）。 */
function issueScope(data: FollowupRows, ref: CaseReference): CaseScope {
  const scope = followupScope(data, ref);
  if (scope.kind === "row") return { projectId: scope.projectId, packageId: scope.packageId };
  if (scope.kind === "document") {
    const lines = rowsOf(data, "delivery_lines").filter(row => row.values.document === scope.documentId);
    const distinct = (values: readonly (string | null)[]): string | null => { const set = [...new Set(values.filter((item): item is string => item !== null))]; return set.length === 1 ? set[0]! : null; };
    return { projectId: distinct(lines.map(line => lineProject(data, line))), packageId: distinct(lines.map(line => text(line, "package"))) };
  }
  return { projectId: null, packageId: null };
}

// ---------------------------------------------------------------------------
// 派生提醒：刷新只派生，不持久化；每条有稳定 case_key，点击跟进只建一条案件
// ---------------------------------------------------------------------------

export interface FollowupIssue {
  readonly caseKey: string;
  readonly category: DerivedCategory;
  readonly severity: FollowupSeverity;
  readonly title: string;
  readonly detail: string;
  readonly projectId: string | null;
  readonly packageId: string | null;
  readonly source: CaseReference;
  /** 问题所指的业务到期日；无法确定时为 null。 */
  readonly dueDate: string | null;
}
const DECIMAL_LIMITS = { maxScale: QUANTITY_MAX_SCALE, allowNegative: true } as const;
/** 文本十进制是否为 0（复用 domain/decimal.isZeroDecimal）；不可解析或为空 → false，不猜。 */
function isZeroText(value: string | null): boolean {
  if (value === null) return false;
  try { return isZeroDecimal(parseDecimal(value, DECIMAL_LIMITS)); } catch { return false; }
}
/** 残余 = 数量 − Σ来源数量（BigInt，比例对齐）；不可解析即抛出，不猜。 */
function scaledResidual(total: string, parts: readonly string[]): string {
  const [head, ...rest] = [total, ...parts].map(value => toScaled(parseDecimal(value, DECIMAL_LIMITS)));
  const scale = [head, ...rest].reduce((max, item) => Math.max(max, item.scale), 0);
  const pow = (digits: number): bigint => 10n ** BigInt(digits);
  const value = rest.reduce((sum, item) => sum - item.value * pow(scale - item.scale), head.value * pow(scale - head.scale));
  return formatScaled({ value, scale });
}
/** 残余 = 数量 − Σ来源数量（BigInt，数量精度）；不可解析时返回 null，不猜。 */
function residualQuantity(quantity: string, parts: readonly string[]): string | null {
  try { return scaledResidual(quantity, parts); } catch { return null; }
}

function derivePackageIssues(pkg: PackageFollowup): FollowupIssue[] {
  const issues: FollowupIssue[] = [];
  const scope: CaseScope = { projectId: pkg.projectId, packageId: pkg.packageId };
  for (const fact of [pkg.milestones.acceptance, pkg.milestones.audit, pkg.milestones.explicitStart]) {
    if (!fact.missingEvidence) continue;
    issues.push({ caseKey: `evidence_missing:packages:${pkg.packageId}:${fact.kind}`, category: "evidence_missing", severity: "warning", ...scope,
      title: `${fact.label}日期已记录（${fact.date}）但缺少依据`, detail: `${fact.label}日期 ${fact.date} 已写入包件，但 ${MILESTONE_FIELDS[fact.kind].evidence} 为空；请补充依据或清除日期。`,
      source: { entity: "packages", id: pkg.packageId }, dueDate: null });
  }
  const delivery = pkg.milestones.delivery;
  if (delivery.mismatch) issues.push({ caseKey: `delivery_mismatch:packages:${pkg.packageId}`, category: "delivery_mismatch", severity: "warning", ...scope,
    title: `包件记录交付日期 ${delivery.recordedDate} 与已确认交付单不一致`,
    detail: delivery.date === null ? `${delivery.pendingReason}；包件副本不参与到期推算。` : `已确认交付单日期为 ${delivery.documents.map(item => item.date ?? "—").join("、")}；跟进以交付单为准，包件副本不参与到期推算。`,
    source: { entity: "packages", id: pkg.packageId }, dueDate: null });
  const stageEntity = pkg.terms?.kind === "standard_terms" ? "standard_stages" : "special_stages";
  for (const stage of pkg.stages) {
    const source: CaseReference = { entity: stageEntity, id: stage.stageId };
    const amount = stage.amount === null ? "—" : `${stage.amount} ${stage.currency ?? ""}`.trim();
    if (stage.dueDate === null) {
      const reason = stage.pendingReason ?? "";
      const heading = `${stage.label}到期待确认：`;
      const fullTitle = heading + reason;
      const useSummary = fullTitle.length > CASE_TITLE_MAX_LENGTH;
      const summary = reason === delivery.datePendingReason ? delivery.deferredDateSummary : null;
      const detail = `${stage.label}（${stage.ratioPercent ?? "—"}% × ${stage.baseAmount ?? "—"} = ${amount}）触发 ${stage.triggerLabel}，期限 ${stage.dueDays ?? "未约定"} 天；未推算到期。`;
      issues.push({ caseKey: `stage_pending:${stageEntity}:${stage.stageId}`, category: "stage_pending", severity: "warning", ...scope,
        title: useSummary ? heading + (summary ?? "待核对触发依据，原因见提醒详情") : fullTitle,
        detail: useSummary ? detail + ` 待确认原因：${reason}` : detail, source, dueDate: null });
    } else if (stage.overdue === true) issues.push({ caseKey: `stage_due:${stageEntity}:${stage.stageId}`, category: "stage_due", severity: stage.nominal ? "info" : "blocking", ...scope,
      title: stage.nominal ? `${stage.label}（保函替代·名义 ${amount}）到期日 ${stage.dueDate} 已过；保函不回款，请核对释放条件` : `${stage.label}（${amount}）到期日 ${stage.dueDate} 已过，请核对回款`,
      detail: `${stage.label}由${stage.triggerLabel}触发后 ${stage.dueDays ?? "0"} 天到期；${stage.nominal ? "保函替代只是名义参考，不产生到账、票据或余额变化。" : "系统没有回款事实，需人工核对。"}`,
      source, dueDate: stage.dueDate });
  }
  return issues;
}

const materialLabel = (data: FollowupRows, id: string | null): string => { const row = id === null ? undefined : rowsOf(data, "materials").find(item => item.id === id); return row ? text(row, "name") ?? text(row, "internal_code") ?? id! : id ?? "未知物料"; };

// ---------------------------------------------------------------------------
// 票面归属残余：domain actualLineEffects 最小真实载体 − 该行全部真实归属记录份额
// ---------------------------------------------------------------------------
/** 票面效果只经 domain actualLineEffects（全领域唯一规范符号约定转换）：载体只取票头 direction/sign_convention 与票面行 red_kind/四维值，
 *  不构造 ActualInvoice/ActualInvoiceLine 域对象，也不复制 invoice-writes 读取器；再按 domain invoiceEffects 同式逐行减去 invoice_allocations 中
 *  actual_line 指向该行的全部真实份额（数量按比例对齐，金额按最小单位整数）。票头/票面行/归属记录任一必填字段缺失或非法、归属票据与票头不一致
 *  → 该行不可核验并附原因，不猜符号约定、不编金额。更正（invoice_adjustments.correctInvoice）在域内就地改写票面行与归属，
 *  按当前行值算出的残余即最新有效票面的残余；旧值历史由宿主 audit 负责。 */
type Dims = readonly [quantity: string, net: string, tax: string, gross: string];
type LineResidual = { readonly effect: Dims; readonly remaining: Dims; readonly allocations: number } | { readonly reason: string };
const RED_KINDS: readonly string[] = ["physicalReturn", "priceDiscount"];
const scaledSign = (value: string): bigint => toScaled(parseDecimal(value, DECIMAL_LIMITS)).value;
const DIM_SIGN: readonly ((value: string) => bigint)[] = [scaledSign, BigInt, BigInt, BigInt];
function lineResidual(invoice: AuthorityRow | undefined, line: AuthorityRow, allocations: readonly AuthorityRow[]): LineResidual {
  try {
    const invoiceRef = text(line, "invoice");
    if (!invoice) throw new DomainError("authority_field", invoiceRef === null ? "票面行缺少票头 invoice" : `票头 ${invoiceRef} 不存在`);
    const direction = invoice.values.direction, signConvention = invoice.values.sign_convention;
    if ((direction !== "blue" && direction !== "red") || (signConvention !== "signed" && signConvention !== "magnitude"))
      throw new DomainError("authority_field", `票据 ${text(invoice, "invoice_no") ?? invoice.id} 的 direction/sign_convention 缺失或非法`);
    const redKind = text(line, "red_kind");
    if (redKind !== null && !RED_KINDS.includes(redKind)) throw new DomainError("authority_field", `red_kind 非法：${redKind}`);
    // 必填字段：缺失或不可解析即抛出（金额用 domain parseMinorUnits），不猜
    const field = (row: AuthorityRow, name: string, label: string, parse: (value: string) => bigint): string => {
      const value = text(row, name);
      if (value === null) throw new DomainError("authority_field", `${label} ${name} 缺失`);
      try { parse(value); } catch (error) { throw new DomainError("authority_field", `${label} ${name} 不可解析：${message(error)}`); }
      return value;
    };
    const dims = (row: AuthorityRow, label: string): Dims => [field(row, "quantity", label, scaledSign), field(row, "net_amount", label, value => parseMinorUnits(value, "net_amount")),
      field(row, "tax_amount", label, value => parseMinorUnits(value, "tax_amount")), field(row, "gross_amount", label, value => parseMinorUnits(value, "gross_amount"))];
    const face = dims(line, "票面行");
    const effect = actualLineEffects({ direction, signConvention }, { redKind: redKind as RedKind | null, quantity: face[0], netAmount: face[1], taxAmount: face[2], grossAmount: face[3] });
    const own = allocations.map(row => {
      if (text(row, "invoice") !== invoice.id) throw new DomainError("authority_field", `归属 ${row.id} 的票据与票面行票头不一致`);
      return dims(row, `归属 ${row.id}`);
    });
    const effectDims: Dims = [effect.quantityEffect, effect.netEffect, effect.taxEffect, effect.grossEffect];
    const minor = (index: 1 | 2 | 3): string => String(BigInt(effectDims[index]) - own.reduce((sum, part) => sum + BigInt(part[index]), 0n));
    return { effect: effectDims, remaining: [scaledResidual(effectDims[0], own.map(part => part[0])), minor(1), minor(2), minor(3)], allocations: own.length };
  } catch (error) { return { reason: message(error) }; }
}
/** 残余 ≠ 0：净/税/总/数量任一含非零数字（与 reports/invoice-reports 的待核对归属判定同一写法）。 */
const hasResidual = (dims: Dims): boolean => dims.some(value => /[1-9]/.test(value));
/** 欠分配：每一维度残余为 0 或与票面效果同号；否则是归属超过票面。 */
const underAllocated = ({ effect, remaining }: { readonly effect: Dims; readonly remaining: Dims }): boolean =>
  remaining.every((value, index) => { const r = DIM_SIGN[index](value), e = DIM_SIGN[index](effect[index]); return r === 0n || (e !== 0n && (r < 0n) === (e < 0n)); });
/** 残余文本：金额按票头币种从最小单位换算（domain/money.formatAmountMinor）；币种未知保留最小单位原值并注明，不猜币种。 */
function residualText(remaining: Dims, currency: string | null): string {
  const amount = (value: string): string => isCurrency(currency) ? `${formatAmountMinor(BigInt(value), currency)} ${currency}` : `${value}（最小单位）`;
  const parts = [`净 ${amount(remaining[1])}`, `税 ${amount(remaining[2])}`, `总 ${amount(remaining[3])}`];
  if (/[1-9]/.test(remaining[0])) parts.push(`数量 ${remaining[0]}`);
  return parts.join(" / ");
}
/** 行序号显示：原生 order 为 number（manifest），兼容合法非负整数字符串；其它不猜，显示 "?"。 */
function orderLabel(row: AuthorityRow): string {
  const value = row.values.order;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
  if (typeof value === "string" && /^(?:0|[1-9][0-9]*)$/.test(value)) return value;
  return "?";
}
/** 截至日：业务日期晚于 asOf 的记录尚未发生，不提前开案；日期缺失不能证明在未来，仍计入。义务没有事件日期字段（manifest），无法截取。 */
function afterCutoff(date: string | null, asOf: string | null): boolean { return asOf !== null && date !== null && date > asOf; }

/** 共享指标口径的提醒（与共享指标模块同一事实、同一键 → 只跟进一次）：
 *  缺价 = 义务无价格版本（币种已知）/ 已确认交付行单价未知；未核对 = 开票申请草稿 / 红票行未分类 / 交付单草稿未确认；
 *  未分配 = 票面行归属残余 ≠ 0（domain actualLineEffects 最小载体减逐行真实归属份额：符号约定、更正后最新有效票面、全部归属记录）/ 归属未指明项目或指向不存在的票面行 / 已确认交付行数量未分配来源。
 *  asOf 给定时按记录的真实业务日期截取：晚于截至日的交付单/申请/票据尚未发生，其提醒不提前开案。只读取已加载实体，缺失实体不猜测。 */
export function deriveMetricIssues(data: FollowupRows, asOf: string | null = null): readonly FollowupIssue[] {
  if (asOf !== null) calendarDate(asOf);
  return metricIssuesForRows(data, asOf, deliveryIndex(data));
}

function metricIssuesForRows(data: FollowupRows, asOf: string | null, index: ReturnType<typeof deliveryIndex>): readonly FollowupIssue[] {
  const issues: FollowupIssue[] = [];
  const push = (source: CaseReference, issue: Omit<FollowupIssue, "source" | "projectId" | "packageId">): void => { issues.push({ ...issueScope(data, source), ...issue, source }); };
  // 缺价：义务
  for (const row of rowsOf(data, "obligations")) {
    const currency = text(row, "unpriced_currency");
    if (row.values.price_version != null || currency === null) continue;
    push({ entity: "obligations", id: row.id }, { caseKey: issueCaseKey("price_missing", "obligations", row.id), category: "price_missing", severity: "blocking",
      title: `义务 ${materialLabel(data, text(row, "material"))} 缺价：币种 ${currency} 已知但未选定价格版本`, detail: "义务数量与币种已确认但没有价格版本；金额未知不等于 0，开票与预算保持未知直到选定价格。", dueDate: null });
  }
  const documents = rowsOf(data, "delivery_documents");
  const { confirmed, sourcesByLine } = index;
  // 缺价 / 未分配：已确认交付行（交付单业务日期晚于截至日 → 交付尚未发生，不提前开案）
  for (const line of rowsOf(data, "delivery_lines")) {
    const document = text(line, "document");
    const head = document === null ? undefined : confirmed.get(document);
    if (!head || afterCutoff(text(head, "date"), asOf)) continue;
    const quantity = text(line, "quantity");
    const tag = `交付单 ${text(head, "document_no") ?? head.id} 第 ${orderLabel(line)} 行`;
    if (quantity !== null && !isZeroText(quantity) && text(line, "unit_price") === null)
      push({ entity: "delivery_lines", id: line.id }, { caseKey: issueCaseKey("price_missing", "delivery_lines", line.id), category: "price_missing", severity: "warning",
        title: `已确认${tag}单价未知（缺价）`, detail: "交付已确认但单价为空；金额保持未知（≠ 0），请补充价格依据。", dueDate: null });
    if (quantity === null || isZeroText(quantity)) continue;
    const own = sourcesByLine.get(line.id) ?? [];
    const residual = own.length ? residualQuantity(quantity, own.map(source => text(source, "quantity") ?? "0")) : quantity;
    if (residual === null || residual.startsWith("-") || isZeroText(residual)) continue;
    push({ entity: "delivery_lines", id: line.id }, { caseKey: issueCaseKey("allocation_pending", "delivery_lines", line.id), category: "allocation_pending", severity: "warning",
      title: own.length ? `${tag}数量 ${quantity} 部分未分配来源（残余 ${residual}）` : `${tag}数量 ${quantity} 未分配来源`, detail: "未分配残余完整保留并标为待核对，不截断；请分配到义务/计划项/指令来源。", dueDate: null });
  }
  // 未核对：开票申请草稿、交付草稿（申请/交付单业务日期晚于截至日 → 尚未发生，不提前开案）
  for (const row of rowsOf(data, "invoice_requests")) {
    if (row.values.status !== "draft" || afterCutoff(text(row, "date"), asOf)) continue;
    push({ entity: "invoice_requests", id: row.id }, { caseKey: issueCaseKey("verification_pending", "invoice_requests", row.id), category: "verification_pending", severity: "warning",
      title: `开票申请 ${text(row, "request_no") ?? row.id} 仍是草稿，未核对确认`, detail: "申请草稿尚未确认；数量/金额口径未核对前不会进入实际票据归属。", dueDate: null });
  }
  for (const row of documents) {
    if (row.values.phase !== "delivery_draft" || afterCutoff(text(row, "date"), asOf)) continue;
    push({ entity: "delivery_documents", id: row.id }, { caseKey: issueCaseKey("verification_pending", "delivery_documents", row.id), category: "verification_pending", severity: "warning",
      title: `交付单 ${text(row, "document_no") ?? row.id} 仍是草稿，未确认实际交付日期`, detail: "交付草稿未确认；真实交付日期只取已确认交付单，草稿不参与到期推算。", dueDate: null });
  }
  const invoices = new Map(rowsOf(data, "actual_invoices").map(row => [row.id, row]));
  const invoiceOf = (id: string | null): AuthorityRow | undefined => id === null ? undefined : invoices.get(id);
  const invoiceNo = (invoice: AuthorityRow | undefined): string => invoice ? text(invoice, "invoice_no") ?? invoice.id : "未知票据";
  const allocations = rowsOf(data, "invoice_allocations"), lineIds = new Set(rowsOf(data, "actual_invoice_lines").map(row => row.id));
  const allocationsByLine = groupByField(allocations, "actual_line");
  // 票面归属残余：domain actualLineEffects 最小载体 − 全部真实归属记录（票头符号约定、更正后最新有效行值、截至日）；未核对：红票行未分类
  for (const line of rowsOf(data, "actual_invoice_lines")) {
    const invoice = invoiceOf(text(line, "invoice"));
    const tag = `票据 ${invoiceNo(invoice)} 第 ${orderLabel(line)} 行`;
    const key: CaseReference = { entity: "actual_invoice_lines", id: line.id };
    if (invoice !== undefined && afterCutoff(text(invoice, "date"), asOf)) continue; // 票据日期晚于截至日 → 尚未发生
    if (invoice?.values.direction === "red" && text(line, "red_kind") === null)
      push(key, { caseKey: issueCaseKey("verification_pending", "actual_invoice_lines", line.id), category: "verification_pending", severity: "warning",
        title: `红票 ${tag}未分类（折让/退货）`, detail: "红票行 red_kind 为空只能登记待核对；结算前必须明确永久折让或实物退回。", dueDate: null });
    const own = allocationsByLine.get(line.id) ?? [];
    const residual = lineResidual(invoice, line, own);
    if ("reason" in residual) {
      // 票头/票面行/归属字段不满足开票模型：残余无法按符号约定核验；只有“没有任何归属记录且票面非零”可以确定未分配
      if (["quantity", "net_amount", "tax_amount", "gross_amount"].every(field => isZeroText(text(line, field)))) continue;
      const unallocated = own.length === 0 && !isZeroText(text(line, "gross_amount"));
      push(key, { caseKey: issueCaseKey("allocation_pending", "actual_invoice_lines", line.id), category: "allocation_pending", severity: "warning",
        title: unallocated ? `${tag}票面金额未分配归属` : `${tag}票面归属残余无法核验（${residual.reason}）`,
        detail: unallocated ? `票面行没有任何归属记录；金额留待核对，不计入任何包件/义务。残余金额暂无法按符号约定核验：${residual.reason}。`
          : "票头、票面行或归属记录字段不满足开票模型，无法按 domain actualLineEffects 计算残余；请先修正票据登记再核对归属。金额留待核对，不计入任何包件/义务。", dueDate: null });
      continue;
    }
    if (!hasResidual(residual.remaining)) continue;
    const remaining = residualText(residual.remaining, invoice ? text(invoice, "currency") : null);
    const title = residual.allocations === 0 ? `${tag}票面金额未分配归属（残余 ${remaining}）`
      : underAllocated(residual) ? `${tag}票面部分未分配归属（残余 ${remaining}）`
      : `${tag}票面归属超过票面（残余 ${remaining}）`;
    push(key, { caseKey: issueCaseKey("allocation_pending", "actual_invoice_lines", line.id), category: "allocation_pending", severity: "warning", title,
      detail: "按 domain actualLineEffects 以票头符号约定换算的最新有效票面（含更正后行值）减去全部归属记录得到残余，残余 ≠ 0 即提醒；未分配残余完整保留并标为待核对，不截断。", dueDate: null });
  }
  // 未分配：归属未指明项目 / 指向不存在的票面行（按所属票据业务日期截取）
  for (const row of allocations) {
    const key: CaseReference = { entity: "invoice_allocations", id: row.id };
    const invoice = invoiceOf(text(row, "invoice"));
    if (invoice !== undefined && afterCutoff(text(invoice, "date"), asOf)) continue;
    const caseKey = issueCaseKey("allocation_pending", "invoice_allocations", row.id);
    const lineRef = text(row, "actual_line");
    if (lineRef !== null && !lineIds.has(lineRef)) {
      push(key, { caseKey, category: "allocation_pending", severity: "warning", title: `票据归属 ${row.id} 指向的票面行不存在（待核对）`, detail: `票据归属 ${row.id} 指向的票面行 ${lineRef} 不存在；归属落不到任何票面行，金额待核对，不进入任何项目进度。`, dueDate: null });
      continue;
    }
    if (text(row, "project") !== null || text(row, "package") !== null || isZeroText(text(row, "gross_amount"))) continue;
    push(key, { caseKey, category: "allocation_pending", severity: "warning",
      title: `票据归属 ${invoiceNo(invoice)} 仅登记，未归属项目（待核对）`, detail: "归属没有项目/包件，也没有明细归属；金额待核对，不进入任何项目进度。", dueDate: null });
  }
  return issues;
}

// ---------------------------------------------------------------------------
// 看板：包件投影 + 派生提醒 + 已有案件（同一事实同一类别只算一条）
// ---------------------------------------------------------------------------

export interface FollowupBoard {
  readonly today: string;
  readonly packages: readonly PackageFollowup[];
  readonly packageIssues: readonly FollowupIssue[];
  readonly metricIssues: readonly FollowupIssue[];
  readonly issues: readonly FollowupIssue[];
  readonly cases: readonly FollowupCase[];
  readonly caseByKey: ReadonlyMap<string, FollowupCase>;
  readonly ambiguousCaseKeys: ReadonlySet<string>;
  readonly issuesWithoutCase: readonly FollowupIssue[];
}
/** 刷新 = 重新读取 + 派生；不写回派生结果。selections 缺少包件 = 用户尚未明确选定有效条款（只派生依据/交付诊断）。 */
export function followupBoard(data: FollowupRows, today: string, selections: Readonly<Record<string, TermsSelection | null>> = {}): FollowupBoard {
  calendarDate(today);
  const index = milestoneIndex(data);
  const packages = rowsOf(data, "packages").map(pkg =>
    buildPackageFollowup(data, pkg, index, Object.hasOwn(selections, pkg.id) ? selections[pkg.id] ?? null : null, today));
  const packageIssues = packages.flatMap(pkg => derivePackageIssues(pkg));
  const metricIssues = metricIssuesForRows(data, today, index.delivery);
  const cases = followupCasesFromRows(data);
  const caseByKey = new Map<string, FollowupCase>();
  const ambiguousCaseKeys = new Set<string>();
  for (const item of cases) {
    const key = item.values.caseKey;
    if (key === null || ambiguousCaseKeys.has(key)) continue;
    if (caseByKey.delete(key)) ambiguousCaseKeys.add(key);
    else caseByKey.set(key, item);
  }
  const issues = [...packageIssues, ...metricIssues];
  return {
    today, packages, packageIssues, metricIssues, issues, cases, caseByKey, ambiguousCaseKeys,
    issuesWithoutCase: issues.filter(issue => !caseByKey.has(issue.caseKey) && !ambiguousCaseKeys.has(issue.caseKey)),
  };
}

// ---------------------------------------------------------------------------
// 案件：canonical 表 followup_cases；开案 / 跟进 / 关闭各只写案件行，不改来源、余额、票据或计划
// 与宿主原生规则一致：case_key 全局唯一；open→[open,in_progress,closed]、in_progress→[in_progress,closed]、closed 冻结；
// 来源身份从 open 起在所有状态冻结；关闭结果在 closed 冻结（宿主按前像判定，关闭 op 可同笔写结果）。
// ---------------------------------------------------------------------------

export interface CaseInput {
  readonly caseKey: string;
  readonly category: FollowupCategory;
  readonly severity: FollowupSeverity;
  readonly title: string;
  readonly assignee: string | null;
  /** 办理责任期限；人工分类（含一般问题）必填，派生类别可空。 */
  readonly dueDate: string | null;
  readonly projectId: string | null;
  readonly packageId: string | null;
  readonly source: CaseReference | null;
  readonly openedDate: string;
}
export interface CaseProgress { readonly severity?: FollowupSeverity; readonly title?: string; readonly assignee?: string | null; readonly dueDate?: string | null }
export interface CaseClose {
  /** 处理结果说明（必填）。 */
  readonly outcome: string;
  /** 纠偏结果（可选）：红冲/改期/新版本等真实记录；须属于案件范围。 */
  readonly result: CaseReference | null;
  readonly closedDate: string;
}
export interface FollowupOptions { readonly assignee: string | null; readonly dueDate: string | null; readonly openedDate: string }
export interface FollowupCase {
  readonly id: string;
  readonly values: {
    readonly caseKey: string | null; readonly category: FollowupCategory | null; readonly categoryLabel: string | null;
    readonly severity: FollowupSeverity | null; readonly severityLabel: string | null;
    readonly status: FollowupStatus | null; readonly statusLabel: string | null;
    readonly title: string | null; readonly assignee: string | null; readonly dueDate: string | null;
    readonly projectId: string | null; readonly packageId: string | null;
    readonly source: CaseReference | null; readonly openedDate: string | null;
    readonly outcome: string | null; readonly result: CaseReference | null; readonly closedDate: string | null;
  };
  /** 数据完整性问题（只报告，不改源）。 */
  readonly issues: readonly string[];
  readonly caseKeyValid: boolean;
  readonly sourceProblem: string | null;
  readonly resultProblem: string | null;
  readonly sourceReachable: boolean | null;
  readonly resultReachable: boolean | null;
}

const isDerivedCategory = (category: string): category is DerivedCategory => (FOLLOWUP_DERIVED_CATEGORIES as readonly string[]).includes(category);
function optionalText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw new DomainError("followup_ref", "记录身份必须是文本");
  return value.trim() || null;
}
function labeledDate(value: string, label: string): string {
  try { return calendarDate(value); } catch (error) {
    if (error instanceof DomainError) throw new DomainError(error.code, `${label}：${error.message}`);
    throw error;
  }
}
function optionalDate(value: string | null | undefined, label: string): string | null {
  if (value === null || value === undefined || value === "") return null;
  return labeledDate(value, label);
}
function cleanText(value: unknown, label: string, max: number): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw new DomainError("followup_title", `${label}必须是文本`);
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > max) throw new DomainError("followup_title", `${label}不能超过 ${max} 字`);
  return trimmed;
}
function requireText(value: unknown, label: string, max: number): string {
  const text = cleanText(value, label, max);
  if (text === null) throw new DomainError("followup_title", `请填写${label}`);
  return text;
}
function oneOf<T extends string>(value: unknown, allowed: readonly T[], code: string, label: string): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) throw new DomainError(code, `${label}无效：${allowed.join("/")}`);
  return value as T;
}
function caseReference(input: unknown): CaseReference | null {
  if (input === null || input === undefined) return null;
  const entity = (input as { entity?: unknown }).entity;
  const id = (input as { id?: unknown }).id;
  if (entity === null || entity === undefined) {
    if (id === null || id === undefined) return null;
    throw new DomainError("followup_source", "引用必须同时给出实体与记录身份");
  }
  if (id === null || id === undefined || id === "") throw new DomainError("followup_source", "引用缺少记录身份");
  if (typeof entity !== "string" || typeof id !== "string") throw new DomainError("followup_source", "引用的实体与记录身份必须是文本");
  return { entity: entity as FollowupSourceEntity, id };
}
function pairReference(entity: unknown, id: unknown): CaseReference | null | "partial" {
  const e = entity === null || entity === undefined || entity === "" ? null : String(entity);
  const i = id === null || id === undefined || id === "" ? null : String(id);
  if (e === null && i === null) return null;
  if (e === null || i === null) return "partial";
  return { entity: e as FollowupSourceEntity, id: i };
}
function verifyReference(data: FollowupRows, ref: CaseReference, label: string): CaseReference {
  if (!(FOLLOWUP_SOURCE_ENTITIES as readonly string[]).includes(ref.entity)) throw new DomainError("followup_enum", `${label}实体不在允许范围：${String(ref.entity)}`);
  if (!data[ref.entity]) throw new DomainError("followup_ref_unverified", `${label}实体 ${ref.entity} 未读取，不能核验记录是否存在；请重新读取`);
  requireRow(data, ref.entity, ref.id, `${label}记录`);
  return { entity: ref.entity, id: ref.id };
}
function verifyCaseScope(data: FollowupRows, projectId: string | null, packageId: string | null): void {
  if (packageId !== null) {
    if (!data.packages) throw new DomainError("followup_ref_unverified", "包件实体未读取，不能核验案件范围；请重新读取");
    const pkg = requireRow(data, "packages", packageId, "包件");
    if (projectId !== null && pkg.values.project !== projectId) throw new DomainError("followup_scope", "案件包件不属于所选项目");
  }
  if (projectId !== null) {
    if (!data.projects) throw new DomainError("followup_ref_unverified", "项目实体未读取，不能核验案件范围；请重新读取");
    requireRow(data, "projects", projectId, "项目");
  }
}
function dueDateFor(category: FollowupCategory, dueDate: string | null | undefined): string | null {
  const date = optionalDate(dueDate, "办理责任期限");
  if (date === null && (FOLLOWUP_MANUAL_CATEGORIES as readonly string[]).includes(category)) throw new DomainError("followup_due_required", `${FOLLOWUP_CATEGORY_LABELS[category]}属于人工异常分类，必须记录办理责任期限`);
  return date;
}
const caseWrite = (plan: TransactionPlan, recordId: string | null): FollowupWrite => ({ plan, selection: { entity: "followup_cases", recordId, tempId: recordId === null ? CASE_TEMP_ID : null } });

/** 点击提醒 / 人工异常 → 恰好一条 followup_cases create（open）。来源须真实存在且属于案件范围。 */
export function openCase(data: FollowupRows, input: CaseInput): FollowupWrite {
  const caseKey = requireText(input.caseKey, "案件键", 128);
  if (!CASE_KEY_PATTERN.test(caseKey)) throw new DomainError("followup_case_key", "案件键须为 3–128 位字母、数字、_ . : -，且以字母或数字开头");
  if (rowsOf(data, "followup_cases").some(row => row.values.case_key === caseKey)) throw new DomainError("followup_case_exists", "该问题已有跟进案件，请勿重复开案");
  const category = oneOf(input.category, FOLLOWUP_CATEGORIES, "followup_enum", "案件类别");
  const severity = oneOf(input.severity, FOLLOWUP_SEVERITIES, "followup_enum", "严重度");
  const projectId = optionalText(input.projectId);
  const packageId = optionalText(input.packageId);
  verifyCaseScope(data, projectId, packageId);
  const source = caseReference(input.source);
  if (source === null) throw new DomainError("followup_source", "请选择问题的来源记录");
  assertFollowupScope(data, { projectId, packageId }, followupScope(data, verifyReference(data, source, "来源")), "来源");
  const dueDate = dueDateFor(category, input.dueDate);
  const title = requireText(input.title, "标题", CASE_TITLE_MAX_LENGTH);
  const assignee = cleanText(input.assignee, "责任人", 100);
  if (!isDerivedCategory(category) && !assignee) throw new DomainError("followup_assignee", "请填写人工问题的责任人");
  const openedDate = labeledDate(input.openedDate, "开案日期");
  const values: Record<string, TransactionValue> = {
    case_key: caseKey, category, severity, status: "open", project: projectId, package: packageId, title, assignee, due_date: dueDate,
    source_entity: source.entity, source_id: source.id, opened_date: openedDate,
    outcome: null, result_entity: null, result_id: null, closed_date: null,
  };
  return caseWrite(transaction([{ entity: "followup_cases", kind: "create", tempId: CASE_TEMP_ID, values }]), null);
}

/** 共享指标模块的同一提醒（缺价/未核对/未分配等）跟进一次：键必须与派生规则一致，归属以来源记录为准。 */
export function followUpIssue(data: FollowupRows, issue: FollowupIssue, options: FollowupOptions): FollowupWrite {
  if (issue === null || typeof issue !== "object") throw new DomainError("followup_source", "缺少提醒内容");
  const category = oneOf(issue.category, FOLLOWUP_DERIVED_CATEGORIES, "followup_enum", "提醒类别");
  if (typeof issue.caseKey !== "string" || !issue.caseKey.startsWith(`${category}:`)) throw new DomainError("followup_case_key", "提醒键必须以类别开头，与派生规则一致");
  const source = caseReference(issue.source);
  if (source === null) throw new DomainError("followup_source", "提醒缺少来源记录");
  const scope = issueScope(data, source);
  const severity = oneOf(issue.severity, FOLLOWUP_SEVERITIES, "followup_enum", "严重度");
  return openCase(data, {
    caseKey: issue.caseKey, category, severity, title: issue.title,
    projectId: optionalText(issue.projectId) ?? scope.projectId, packageId: optionalText(issue.packageId) ?? scope.packageId, source, ...options,
  });
}
export const hasFollowupCase = (data: FollowupRows, caseKey: string): boolean => rowsOf(data, "followup_cases").some(row => row.values.case_key === caseKey);

function openRow(data: FollowupRows, caseId: string): AuthorityRow {
  const row = requireRow(data, "followup_cases", caseId, "案件");
  if (oneOf(row.values.status, FOLLOWUP_STATUSES, "followup_status", "案件状态") === "closed") throw new DomainError("followup_case_closed", "已关闭案件不能修改");
  return row;
}
/** 跟进（open → in_progress）：只改案件行，且只写有变更的字段（严重度/标题/责任人/办理责任期限/状态），不改来源。 */
export function progressCase(data: FollowupRows, caseId: string, patch: CaseProgress): FollowupWrite {
  const row = openRow(data, caseId);
  const category = oneOf(row.values.category, FOLLOWUP_CATEGORIES, "followup_enum", "案件类别");
  const severity = patch.severity === undefined ? text(row, "severity") : oneOf(patch.severity, FOLLOWUP_SEVERITIES, "followup_enum", "严重度");
  const title = patch.title === undefined ? text(row, "title") : requireText(patch.title, "标题", CASE_TITLE_MAX_LENGTH);
  const assignee = patch.assignee === undefined ? text(row, "assignee") : cleanText(patch.assignee, "责任人", 100);
  if (!isDerivedCategory(category) && !assignee) throw new DomainError("followup_assignee", "请填写人工问题的责任人");
  const dueDate = dueDateFor(category, patch.dueDate === undefined ? text(row, "due_date") : patch.dueDate);
  const values: Record<string, TransactionValue> = {};
  if (text(row, "status") !== "in_progress") values.status = "in_progress";
  if (text(row, "severity") !== severity) values.severity = severity;
  if (text(row, "title") !== title) values.title = title;
  if (text(row, "assignee") !== assignee) values.assignee = assignee;
  if (text(row, "due_date") !== dueDate) values.due_date = dueDate;
  if (!Object.keys(values).length) throw new DomainError("followup_case_unchanged", "案件没有变更");
  return caseWrite(transaction([{ entity: "followup_cases", kind: "update", recordId: row.id, expectedDigest: row.digest, values }]), row.id);
}
/** 关闭（open/in_progress → closed）：同一 op 写状态 + 处理结果 + 纠偏结果 + 关闭日期；纠偏结果须属于案件范围。 */
export function closeCase(data: FollowupRows, caseId: string, input: CaseClose): FollowupWrite {
  const row = openRow(data, caseId);
  const outcome = cleanText(input.outcome, "处理结果", 2000);
  if (outcome === null) throw new DomainError("followup_outcome", "请填写处理结果");
  const result = caseReference(input.result);
  if (result !== null) {
    const scope: CaseScope = { projectId: text(row, "project"), packageId: text(row, "package") };
    assertFollowupScope(data, scope, followupScope(data, verifyReference(data, result, "纠偏结果")), "纠偏结果");
  }
  const closedDate = labeledDate(input.closedDate, "关闭日期");
  const openedDate = text(row, "opened_date");
  if (openedDate !== null && closedDate < openedDate) throw new DomainError("followup_close_date", "关闭日期不能早于开案日期");
  const values: Record<string, TransactionValue> = { status: "closed", outcome, result_entity: result === null ? null : result.entity, result_id: result === null ? null : result.id, closed_date: closedDate };
  return caseWrite(transaction([{ entity: "followup_cases", kind: "update", recordId: row.id, expectedDigest: row.digest, values }]), row.id);
}

/** 案件列表（只读）：校验类别/严重度/状态、来源与结果成对、真实存在、属于案件范围、关闭完整性；问题只报告不改源。 */
export function followupCasesFromRows(data: FollowupRows): readonly FollowupCase[] {
  return rowsOf(data, "followup_cases").map(row => {
    const issues: string[] = [];
    const caseKey = text(row, "case_key");
    const caseKeyValid = caseKey !== null && CASE_KEY_PATTERN.test(caseKey);
    if (caseKey === null) issues.push("缺少案件键");
    else if (!caseKeyValid) issues.push("案件键格式无效");
    const category = typeof row.values.category === "string" && (FOLLOWUP_CATEGORIES as readonly string[]).includes(row.values.category) ? row.values.category as FollowupCategory : null;
    if (category === null) issues.push(`案件类别无效：${String(row.values.category)}`);
    const severity = typeof row.values.severity === "string" && (FOLLOWUP_SEVERITIES as readonly string[]).includes(row.values.severity) ? row.values.severity as FollowupSeverity : null;
    if (severity === null) issues.push(`案件严重度无效：${String(row.values.severity)}（须为 info/warning/blocking）`);
    const status = typeof row.values.status === "string" && (FOLLOWUP_STATUSES as readonly string[]).includes(row.values.status) ? row.values.status as FollowupStatus : null;
    if (status === null) issues.push(`案件状态无效：${String(row.values.status)}`);
    const projectId = text(row, "project");
    const packageId = text(row, "package");
    const scope: CaseScope = { projectId, packageId };
    if (packageId !== null && data.packages) {
      const pkg = data.packages.find(item => item.id === packageId);
      if (!pkg) issues.push(`包件 ${packageId} 不存在`);
      else if (projectId !== null && pkg.values.project !== projectId) issues.push("案件项目与包件归属不一致");
    }
    const openedDate = text(row, "opened_date");
    const closedDate = text(row, "closed_date");
    if (openedDate === null) issues.push("缺少开案日期");
    if (openedDate !== null && closedDate !== null && closedDate < openedDate) issues.push("关闭日期早于开案日期");
    const reference = (ref: CaseReference | null | "partial", label: string): { reachable: boolean | null; problem: string | null } => {
      const report = (reachable: boolean | null, problem: string) => {
        issues.push(problem);
        return { reachable, problem };
      };
      if (ref === "partial") return report(false, `${label}实体与记录身份必须成对出现`);
      if (ref === null) return { reachable: null, problem: null };
      if (!(FOLLOWUP_SOURCE_ENTITIES as readonly string[]).includes(ref.entity)) return report(null, `${label}实体不在允许范围：${ref.entity}`);
      const candidates = data[ref.entity];
      if (!candidates) return { reachable: null, problem: `${label}实体 ${ref.entity} 未读取` };
      const matches = candidates.filter(item => item.id === ref.id);
      if (!matches.length) return report(false, `${label}记录 ${ref.entity}/${ref.id} 不存在`);
      if (matches.length > 1) return report(false, `${label}记录 ${ref.entity}/${ref.id} 标识重复`);
      try {
        const target = followupScope(data, ref);
        const issue = followupScopeIssue(data, scope, target, label);
        if (issue !== null) return report(true, issue);
        if (projectId !== null && target.kind === "row" && target.projectId !== null && target.projectId !== projectId)
          return report(true, `${label}不属于案件范围：记录属于项目 ${target.projectId}，案件项目为 ${projectId}`);
      } catch (error) {
        return report(true, `${label}归属无法核验：${message(error)}`);
      }
      return { reachable: true, problem: null };
    };
    const source = pairReference(row.values.source_entity, row.values.source_id);
    const result = pairReference(row.values.result_entity, row.values.result_id);
    const sourceCheck = reference(source, "来源");
    const resultCheck = reference(result, "纠偏结果");
    if (category !== null) {
      if (isDerivedCategory(category) && source === null) issues.push("派生类别缺少来源记录");
      if (!isDerivedCategory(category) && text(row, "due_date") === null) issues.push("人工异常分类缺少办理责任期限");
    }
    if (status === "closed") { if (text(row, "outcome") === null) issues.push("已关闭但缺少处理结果"); }
    else if (result !== null || closedDate !== null) issues.push("未关闭却已有纠偏结果或关闭日期");
    const label = <T extends string>(value: T | null, labels: Readonly<Record<T, string>>): string | null => value === null ? null : labels[value];
    return {
      id: row.id,
      values: {
        caseKey, category, categoryLabel: label(category, FOLLOWUP_CATEGORY_LABELS), severity, severityLabel: label(severity, FOLLOWUP_SEVERITY_LABELS), status, statusLabel: label(status, FOLLOWUP_STATUS_LABELS),
        title: text(row, "title"), assignee: text(row, "assignee"), dueDate: text(row, "due_date"), projectId, packageId,
        source: source === "partial" ? null : source, openedDate,
        outcome: text(row, "outcome"), result: result === "partial" ? null : result, closedDate,
      },
      issues, caseKeyValid,
      sourceReachable: sourceCheck.reachable, sourceProblem: sourceCheck.problem,
      resultReachable: resultCheck.reachable, resultProblem: resultCheck.problem,
    };
  });
}
