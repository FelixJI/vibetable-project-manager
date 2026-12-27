/**
 * 建档条款领域逻辑：比例/质保投影与跨表事务计划构建。
 * 领域比例是 [0,1] 十进制（≤4 位小数）；持久为百分数文本（scale 2，如 "10.00"）。
 * 阶段金额只乘本包件基数，绝不乘合同总额；缺验收事实时质保到期保持待确认（null）。
 * 事务计划是纯数据：确认条款 = 建条款头 + 五阶段（自引用 guardTarget）+ 删除草稿，一笔原子完成。
 */
import { compareDecimal, divideRoundHalfAway, formatScaled, parseDecimal, toScaled, rescaleRoundHalfAway, type ScaledDecimal } from "./decimal.ts";
import { DomainError, AMOUNT_MAX_ABS, TAX_RATE_MAX_SCALE } from "./rules.ts";
import type { TransactionPlan, TransactionOperation, TransactionValue } from "@vibetable/plugin-sdk";
import { calendarDate } from "./dates.ts";
import { MODEL_ID, STAGE_NAMES, type StageName } from "./binding.ts";

export type PlanValue = TransactionValue;
export type PlanOperation = TransactionOperation;
export type TransactionPlanJson = TransactionPlan;
export interface ExistingRowRef { readonly recordId: string; readonly expectedDigest: string }

/** 领域比例 [0,1]（≤4 位小数）→ 规范百分数文本（scale 2）：0.1 → "10.00"。 */
export function percentText(ratio: string): string {
  const parsed = parseDecimal(ratio, { maxScale: TAX_RATE_MAX_SCALE, allowNegative: false });
  if (compareDecimal(parsed, parseDecimal("1", { maxScale: 0, allowNegative: false })) > 0)
    throw new DomainError("ratio_range", `阶段比例必须在 [0,1]：${ratio}`);
  return formatPercent(parsed);
}

function formatPercent(parsed: ScaledDecimal): string {
  const scaled = toScaled(parsed);
  const percent = scaled.value * 10n ** BigInt(4 - scaled.scale); // 比例 ≤4 位小数 → 百分数 ≤2 位小数，无精度损失
  return formatScaled({ value: percent, scale: 2 });
}

/** 精确求和领域比例（对齐最大标度）；调用方先按 [0,1] 校验单阶段范围。 */
export function sumRatios(ratios: readonly string[]): string {
  const parsed = ratios.map((ratio) => parseDecimal(ratio, { maxScale: TAX_RATE_MAX_SCALE, allowNegative: false }));
  const scale = Math.max(0, ...parsed.map((d) => d.scale));
  const sum = parsed.reduce((acc, d) => acc + BigInt(d.sign) * BigInt(d.digits) * 10n ** BigInt(scale - d.scale), 0n);
  return formatScaled({ value: sum, scale });
}

export interface RatioCheck {
  readonly ok: boolean;
  /** null=未知（草稿允许保留）；非法值给出字段级原因。 */
  readonly errors: ReadonlyArray<{ readonly stage: number; readonly code: string; readonly message: string }>;
}

/** 逐阶段字段校验：null 保留为未知，0 合法，负数/超界/精度拒绝。 */
export function checkStageRatios(ratios: readonly (string | null)[]): RatioCheck {
  const errors: Array<{ stage: number; code: string; message: string }> = [];
  const one = parseDecimal("1", { maxScale: 0, allowNegative: false });
  ratios.forEach((ratio, index) => {
    if (ratio === null || ratio === "") return;
    try {
      const parsed = parseDecimal(ratio, { maxScale: TAX_RATE_MAX_SCALE, allowNegative: false });
      if (compareDecimal(parsed, one) > 0) errors.push({ stage: index, code: "ratio_range", message: `第 ${index + 1} 阶段比例超过 1：${ratio}` });
    } catch (error) {
      errors.push({ stage: index, code: error instanceof DomainError ? error.code : "ratio_invalid", message: `第 ${index + 1} 阶段比例非法：${ratio}` });
    }
  });
  return { ok: errors.length === 0, errors };
}

function requiredStages(ratios: readonly (string | null)[], kind: "普通" | "特殊") {
  const errors = [...checkStageRatios(ratios).errors];
  if (ratios.length !== STAGE_NAMES.length) errors.push({ stage: -1, code: "stage_count", message: kind + "条款必须恰有五个阶段" });
  const missing = ratios.findIndex(ratio => ratio === null || ratio === "");
  if (missing >= 0) errors.push({ stage: missing, code: "ratio_unknown",
    message: `请填写第 ${missing + 1} 阶段比例。若为零请填 0，系统不会自动补余` });
  const sum = errors.length ? null : sumRatios(ratios.filter((ratio): ratio is string => ratio !== null));
  return { errors, sum };
}

/** 普通条款五阶段合计恰为 1，反馈与约定都按百分数显示。 */
export function standardRatiosReady(ratios: readonly (string | null)[]): RatioCheck & { readonly ready: boolean } {
  const { errors, sum } = requiredStages(ratios, "普通");
  if (sum !== null && !isExactly(sum, "1"))
    errors.push({ stage: -1, code: "ratio_sum", message: `普通条款五阶段合计必须恰为 100%（当前 ${fixedPercentTotal(sum)}%）` });
  const ok = errors.length === 0;
  return { ok, errors, ready: ok };
}

function isExactly(value: string, expected: string): boolean {
  return compareDecimal(parseDecimal(value, { maxScale: TAX_RATE_MAX_SCALE + 4, allowNegative: true }), parseDecimal(expected, { maxScale: TAX_RATE_MAX_SCALE + 4, allowNegative: true })) === 0;
}

/** 特殊条款确认校验：五阶段齐全、各 [0,1] 且精确合计等于用户显式给定的特殊总额（≤5 十进制，各阶段仍≤1）。 */
export function specialRatiosReady(ratios: readonly (string | null)[], totalRatio: string | null): RatioCheck & { readonly ready: boolean } {
  const { errors, sum } = requiredStages(ratios, "特殊");
  if (totalRatio === null || totalRatio === "") errors.push({ stage: -1, code: "ratio_unknown", message: "请填写特殊约定总比例，例如 105% 填 1.05" });
  else try {
    const parsed = parseDecimal(totalRatio, { maxScale: TAX_RATE_MAX_SCALE, allowNegative: false });
    const limit = parseDecimal("5", { maxScale: 0, allowNegative: false });
    if (compareDecimal(parsed, limit) > 0) errors.push({ stage: -1, code: "ratio_range", message: "特殊约定总比例不能超过 500%，请填写 0 到 5 之间的小数" });
  } catch (error) {
    errors.push({ stage: -1, code: error instanceof DomainError ? error.code : "ratio_invalid", message: `特殊约定总比例格式有误，请填写最多四位小数。当前输入为 ${totalRatio}` });
  }
  if (sum !== null && totalRatio !== null && errors.length === 0 && !isExactly(sum, totalRatio))
    errors.push({ stage: -1, code: "ratio_sum", message: `特殊条款五阶段合计必须等于约定总比例（当前 ${fixedPercentTotal(sum)}%，约定 ${fixedPercentTotal(totalRatio)}%）` });
  const ok = errors.length === 0;
  return { ok, errors, ready: ok };
}

/** 阶段金额投影：只乘本包件基数（十进制元），half-away 舍入到分；绝不用合同总额。 */
export function stageAmountText(packageBaseText: string, ratio: string): string {
  percentText(ratio);
  const base = parseDecimal(fixedBase(packageBaseText), { maxScale: 2, allowNegative: false, maxDigits: 16 });
  const parsed = parseDecimal(ratio, { maxScale: TAX_RATE_MAX_SCALE, allowNegative: false });
  const scaled = toScaled(base);
  const ratioScaled = toScaled(parsed);
  const minor = divideRoundHalfAway(scaled.value * ratioScaled.value * 100n, 10n ** BigInt(scaled.scale + ratioScaled.scale));
  return formatScaled({ value: minor, scale: 2 });
}

/** 多包件阶段投影（AC3）：bases=[600,400] ratio=0.1 → [60.00, 40.00]，总额 100.00；与合同总额无关。 */
export function stageAmountProjection(bases: readonly string[], ratios: readonly string[]): { readonly amounts: string[][]; readonly stageTotals: string[] } {
  const amounts = bases.map((base) => ratios.map((ratio) => stageAmountText(base, ratio)));
  const stageTotals = ratios.map((_, index) =>
    amounts.reduce((acc, row) => acc + rescaleRoundHalfAway(toScaled(parseDecimal(row[index], { maxScale: 2, allowNegative: true, maxDigits:16 })), 2), 0n));
  return { amounts, stageTotals: stageTotals.map((minor) => formatScaled({ value: minor, scale: 2 })) };
}

export interface WarrantyInput {
  readonly warrantyStartRule: "acceptance" | "delivery" | "explicit" | null;
  readonly acceptanceDate: string | null;
  readonly deliveryDate: string | null;
  readonly explicitStartDate: string | null;
  readonly warrantyDurationValue: string | null;
  readonly warrantyDurationUnit: "day" | "month" | "year" | null;
}
export interface WarrantyProjection {
  /** null = 待确认（缺起算事实），不是 0 或猜测日期。 */
  readonly dueDate: string | null;
  readonly pendingReason: string | null;
  readonly startDate: string | null;
}

/** 质保起算：按验收起算但没有验收事实 → 到期保持待确认；绝不用发货日期猜测（合同边界）。 */
export function warrantyProjection(input: WarrantyInput): WarrantyProjection {
  let startDate: string | null = null;
  let pendingReason: string | null = null;
  if (input.warrantyStartRule === "acceptance") {
    if (input.acceptanceDate === null) pendingReason = "按验收起算但验收事实缺失，起止/到期待确认";
    else startDate = input.acceptanceDate;
  } else if (input.warrantyStartRule === "delivery") { startDate = input.deliveryDate; if (!startDate) pendingReason = "交付事实缺失，起止/到期待确认"; }
  else if (input.warrantyStartRule === "explicit") { startDate = input.explicitStartDate; if (!startDate) pendingReason = "约定起算日期缺失，起止/到期待确认"; }
  else pendingReason = "起算规则未约定";
  if (startDate === null) return { dueDate: null, pendingReason, startDate: null };
  calendarDate(startDate);
  if (input.warrantyDurationValue === null || input.warrantyDurationUnit === null)
    return { dueDate: null, pendingReason: "质保时长未约定", startDate };
  if (!["day","month","year"].includes(input.warrantyDurationUnit)) throw new DomainError("warranty_unit", "质保时长单位非法");
  const duration = parseDecimal(input.warrantyDurationValue, { maxScale: 0, allowNegative: false });
  const count = Number(duration.digits);
  if (!Number.isSafeInteger(count) || count > 36500) throw new DomainError("warranty_duration", "质保时长超出支持范围");
  return { dueDate: addDuration(startDate, count, input.warrantyDurationUnit), pendingReason: null, startDate };
}

function addDuration(date: string, count: number, unit: "day" | "month" | "year"): string {
  calendarDate(date);
  const result = new Date(`${date}T00:00:00.000Z`);
  if (unit === "day") result.setUTCDate(result.getUTCDate() + count);
  else {
    const day = result.getUTCDate();
    const total = result.getUTCFullYear() * 12 + result.getUTCMonth() + (unit === "year" ? count * 12 : count);
    const year = Math.floor(total / 12), month = total % 12;
    const last = new Date(0); last.setUTCFullYear(year, month + 1, 0);
    result.setUTCFullYear(year, month, Math.min(day, last.getUTCDate()));
  }
  const year = result.getUTCFullYear();
  if (!Number.isInteger(year) || year < 0 || year > 9999) throw new DomainError("warranty_duration", "到期日期超出四位年份范围");
  return calendarDate(`${String(year).padStart(4,"0")}-${String(result.getUTCMonth()+1).padStart(2,"0")}-${String(result.getUTCDate()).padStart(2,"0")}`);
}

export interface WarrantyAgreement {
  readonly durationValue: string | null;
  readonly durationUnit: "day" | "month" | "year" | null;
  readonly startRule: "acceptance" | "delivery" | "explicit" | null;
}
export function warrantyAgreementValues(warranty?: WarrantyAgreement): Record<string,string|null> {
  return {warranty_duration_value:warranty?.durationValue ?? null,warranty_duration_unit:warranty?.durationUnit ?? null,warranty_start_rule:warranty?.startRule ?? null};
}
export function validateWarrantyAgreement(warranty?: WarrantyAgreement): void {
  if (!warranty) return;
  if (warranty.durationValue !== null) { const duration = parseDecimal(warranty.durationValue,{maxScale:0,allowNegative:false,maxDigits:5}); if (BigInt(duration.digits)>36500n) throw new DomainError("warranty_duration","质保时长不能超过36500个所选单位"); }
  if (warranty.durationUnit !== null && !["day","month","year"].includes(warranty.durationUnit)) throw new DomainError("warranty_unit","质保单位非法");
  if (warranty.startRule !== null && !["acceptance","delivery","explicit"].includes(warranty.startRule)) throw new DomainError("warranty_rule","质保起算规则非法");
}
export interface TermsPlanInput {
  readonly warranty?: WarrantyAgreement;
  readonly packageRecordId: string;
  readonly ratios: readonly string[];
  readonly note: string | null;
  readonly draft: ExistingRowRef;
  readonly currency: string;
  readonly basisAgreementRecordId: string;
  readonly baseKind?: "package_net" | "package_gross" | "explicit_basis";
  readonly bases: readonly string[];
  readonly triggers: readonly (string | null)[];
  readonly events?: readonly string[];
  readonly dueDays: readonly (string | null)[];
  readonly bankGuarantee: readonly boolean[];
}

/** 普通条款确认事务：建 active 条款头（总额固定 100.00、阶段数 5）+ 五阶段（比例百分数、自引用 guardTarget）+ 删除草稿。 */
export function confirmStandardTermsPlan(input: TermsPlanInput): TransactionPlanJson {
  checkTermsInput(input);
  if (!input.basisAgreementRecordId) throw new DomainError("terms_basis", "请选择已建档依据合同");
  if (input.bases.some(base => fixedBase(base) !== fixedBase(input.bases[0]))) throw new DomainError("terms_base", "普通条款共用本包件基数；不同基数请使用特殊口径");
  if (!standardRatiosReady(input.ratios).ready) throw new DomainError("ratio_sum", "普通条款比例未满足确认条件");
  const operations: PlanOperation[] = [
    { entity: "standard_terms", kind: "create", tempId: "terms", values: {
      ...warrantyAgreementValues(input.warranty), currency: input.currency, package: input.packageRecordId, total_ratio: "100.00", expected_stages: "5", note: input.note,
      base_maximum:"10000000000000.00", guard_target:{entity:"standard_terms",tempId:"terms"}, base_amount: fixedBase(input.bases[0]), base_kind: input.baseKind ?? "package_net", basis_reference: input.basisAgreementRecordId,
    } },
  ];
  STAGE_NAMES.forEach((name: StageName, index) => {
    const tempId = `stage_${index + 1}`;
    operations.push({ entity: "standard_stages", kind: "create", tempId, values: {
      terms: { entity: "standard_terms", tempId: "terms" }, name,
      ratio: percentText(input.ratios[index]), unit_count: "1", minimum: "0.00",
      bank_guarantee: input.bankGuarantee[index],
      trigger: input.events?.[index] ?? "pending", trigger_note: input.triggers[index], due_days: checkedDays(input.dueDays[index]),
      guard_target: { entity: "standard_stages", tempId }, // 自关系：上下界 balance 的权威分组
    } });
  });
  operations.push({ entity: "terms_drafts", kind: "delete", recordId: input.draft.recordId, expectedDigest: input.draft.expectedDigest });
  return { contract: "vibetable.transaction-plan.v1", modelId: MODEL_ID, operations };
}

export interface SpecialTermsPlanInput extends TermsPlanInput {
  readonly totalRatio: string;
  readonly basisKind: "staged_non_full" | "per_stage_basis";
  readonly basisAgreementRecordId: string;
}

/** 特殊条款确认事务：总额为真实特殊约定（仍五阶段精确合计），闭集口径 + 真实已建档合同依据。 */
export function confirmSpecialTermsPlan(input: SpecialTermsPlanInput): TransactionPlanJson {
  checkTermsInput(input);
  if (!input.basisAgreementRecordId || !["staged_non_full", "per_stage_basis"].includes(input.basisKind)) throw new DomainError("terms_basis", "特殊口径必须明确选择口径和依据合同");
  if (!specialRatiosReady(input.ratios, input.totalRatio).ready) throw new DomainError("ratio_sum", "特殊条款比例未满足确认条件");
  const operations: PlanOperation[] = [
    { entity: "special_terms", kind: "create", tempId: "terms", values: {
      ...warrantyAgreementValues(input.warranty), currency: input.currency, package: input.packageRecordId, total_ratio: fixedPercentTotal(input.totalRatio), expected_stages: "5",
      basis_kind: input.basisKind, basis_reference: input.basisAgreementRecordId, note: input.note,
    } },
  ];
  STAGE_NAMES.forEach((name: StageName, index) => {
    const tempId = `stage_${index + 1}`;
    operations.push({ entity: "special_stages", kind: "create", tempId, values: {
      base_maximum:"10000000000000.00", base_kind: input.baseKind ?? "explicit_basis", base_amount: fixedBase(input.bases[index]), terms: { entity: "special_terms", tempId: "terms" }, name,
      ratio: percentText(input.ratios[index]), unit_count: "1", minimum: "0.00", maximum: "100.00",
      bank_guarantee: input.bankGuarantee[index],
      trigger: input.events?.[index] ?? "pending", trigger_note: input.triggers[index], due_days: checkedDays(input.dueDays[index]),
      guard_target: { entity: "special_stages", tempId },
    } });
  });
  operations.push({ entity: "terms_drafts", kind: "delete", recordId: input.draft.recordId, expectedDigest: input.draft.expectedDigest });
  return { contract: "vibetable.transaction-plan.v1", modelId: MODEL_ID, operations };
}

export interface DraftInput {
  readonly warranty?: WarrantyAgreement;
  readonly packageRecordId: string;
  readonly kind: "standard" | "special";
  /** 原样草稿：null=未知、0=明确零，均不转换；非法字符串也保留原样待修复。 */
  readonly ratios: readonly (string | null)[];
  readonly totalRatio: string | null;
  readonly note: string | null;
  readonly bases: readonly (string | null)[];
  readonly triggers: readonly (string | null)[];
  readonly events?: readonly string[];
  readonly dueDays: readonly (string | null)[];
  readonly bankGuarantee: readonly boolean[];
  readonly basisKind: string | null;
  readonly basisReference: string | null;
  readonly baseKind?: "package_net" | "package_gross" | "explicit_basis";
}

/** 草稿保存事务：原字符串/null/0 全部保留，不做任何约束（草稿是独立权威实体，非空约束在确认时才检查）。 */
export function saveTermsDraftPlan(input: DraftInput): TransactionPlanJson {
  const values: Record<string, PlanValue> = {
    ...warrantyAgreementValues(input.warranty), package: input.packageRecordId, kind: input.kind,
    note: input.note,
    base_kind: input.baseKind ?? "package_net", total_ratio: input.totalRatio, basis_kind: input.basisKind, basis_reference: input.basisReference,
  };
  if (input.ratios.length !== 5) throw new DomainError("stage_count", "草稿必须包含五阶段槽位");
  input.ratios.forEach((ratio, index) => {
    const n = index + 1;
    values[`r${n}`] = ratio; values[`b${n}`] = input.bases[index] ?? null;
    values[`t${n}`] = input.triggers[index] ?? null; values[`d${n}`] = input.dueDays[index] ?? null;
    values[`g${n}`] = input.bankGuarantee[index] ?? false; values[`e${n}`] = input.events?.[index] ?? "pending";
  });
  return { contract: "vibetable.transaction-plan.v1", modelId: MODEL_ID, operations: [
    { entity: "terms_drafts", kind: "create", tempId: "draft", values },
  ] };
}

/** 后补合同绑定事务：独立绑定事实（unique(package)，bound 后冻结不可改绑/删除）。 */
export function bindPackageAgreementPlan(input: { readonly packageRecordId: string; readonly agreementRecordId: string; readonly boundDate: string }): TransactionPlanJson {
  return { contract: "vibetable.transaction-plan.v1", modelId: MODEL_ID, operations: [
    { entity: "package_agreement_bindings", kind: "create", tempId: "binding", values: {
      package: input.packageRecordId, agreement: input.agreementRecordId, state: "bound", bound_date: input.boundDate,
    } },
  ] };
}

/** 通用单事实建档事务（主体/物料/项目/合同/包件/包件物料/价格版本）。 */
export function createEntityPlan(entity: string, tempId: string, values: Readonly<Record<string, PlanValue>>): TransactionPlanJson {
  return { contract: "vibetable.transaction-plan.v1", modelId: MODEL_ID, operations: [{ entity, kind: "create", tempId, values }] };
}

function fixedBase(value: string): string {
  const minor = rescaleRoundHalfAway(toScaled(parseDecimal(value, {maxScale: 2, allowNegative: false, maxDigits: 16})), 2);
  if (minor > AMOUNT_MAX_ABS) throw new DomainError("amount_range", "本包件基数超过精确业务金额范围");
  return formatScaled({ value: minor, scale: 2 });
}
function fixedPercentTotal(value: string): string {
  return formatPercent(parseDecimal(value, { maxScale: TAX_RATE_MAX_SCALE, allowNegative: false }));
}
export function checkedDays(value: string | null): string | null {
  if (value === null || value === "") return null;
  parseDecimal(value, {maxScale: 0, allowNegative: false, maxDigits: 5});
  return value;
}

function checkTermsInput(input: TermsPlanInput): void {
  validateWarrantyAgreement(input.warranty);
  if (![input.ratios,input.bases,input.triggers,input.dueDays,input.bankGuarantee].every(values => values.length === 5)) throw new DomainError("stage_count", "确认条款必须完整提供五阶段槽位");
  if (!input.packageRecordId || !input.draft.recordId || !input.draft.expectedDigest) throw new DomainError("terms_identity", "确认条款缺少宿主身份或查询守卫");
  if (!["CNY","USD","EUR"].includes(input.currency)) throw new DomainError("terms_currency", "此建档版本仅支持两位最小单位币种CNY/USD/EUR");
}

export type StageTrigger = "pending" | "signing" | "delivery" | "acceptance" | "audit" | "warranty_end" | "explicit";
export function stageDueProjection(trigger: StageTrigger, dueDays: string | null, events: Readonly<Record<Exclude<StageTrigger,"pending">,string|null>>): {readonly dueDate:string|null;readonly pendingReason:string|null} {
  if (!["pending","signing","delivery","acceptance","audit","warranty_end","explicit"].includes(trigger)) throw new DomainError("stage_trigger", `触发规则无效：${String(trigger)}`);
  if (trigger === "pending") return {dueDate:null,pendingReason:"触发规则未约定"};
  const date = events[trigger];
  if (!date) return {dueDate:null,pendingReason:`${({signing:"签订",delivery:"交付",acceptance:"验收",audit:"审计",warranty_end:"质保到期",explicit:"约定日期"})[trigger]}事实缺失，期限待确认`};
  if (dueDays === null || dueDays === "") return {dueDate:null,pendingReason:"触发后期限未约定"};
  checkedDays(dueDays);
  return {dueDate:addDuration(date,Number(dueDays),"day"),pendingReason:null};
}
