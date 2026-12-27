/**
 * 列/批范围输入与定额建议展开（纯领域计算，不落任何持久化）。
 * 原则：
 * - 标签是自定义显示码，原样保留（01/101/A-01/文本）；范围只按「前缀+连续数字」展开，
 *   支持第1–2、5列（含中文外壳与连字符/短横线）、非 1 起点（101–103）、前导零/文本（A01–A03）；
 *   反向/重复/重叠/超限都返回可定位诊断，问题段不展开、绝不补造缺号（A01,A03 不生成 A02）；
 * - 不解析编组推定定额：groupId 只是手动维护事实（2/4/5/6/8/16 等任意值）；
 * - 定额按列批选用的 (方案ID, 固定版本) 精确取数：版本缺失显式报错，不静默漂移到新版本；
 *   重复选中/重复目录行不产生重复建议；缺定额（未绑定方案）≠ 零定额（显式 "0"）；
 * - 例外（ObligationException）是独立确认事实：必须归属同包件与正确列批，可覆盖建议或
 *   在无定额时独立成立；重复冲突显式拒绝，不静默覆盖，也不因新定额发布变化。
 *
 * 后续 UI 入口：范围预览 expandColumnRangeInput；批量建档 planColumnBatches（稳定 ID 由调用方分配）；
 * 按稳定 ID 选取展开建议 expandQuotaSuggestions/aggregateQuotaSuggestions——建议仅供选择，
 * 实际业务量以计划项/单据行为准（plan.ts）。
 */
import { DomainError, QUANTITY_MAX_SCALE } from "./rules.ts";
import { parseDecimal } from "./decimal.ts";
import { ids } from "./ids.ts";
import type { ColumnBatchId, MaterialId, PackageId, QuotaSchemeId } from "./ids.ts";
import type { ColumnBatch, ObligationException, QuotaScheme } from "./model.ts";
import { validateColumnBatch } from "./model.ts";
import { sumDecimalStrings } from "./line.ts";

/** 单段范围展开上限；另设总输入长度与总展开数上限，防误输入拖垮预览。 */
export const MAX_COLUMN_RANGE_EXPANSION = 2000;
export const MAX_RANGE_INPUT_LENGTH = 500;
export const MAX_RANGE_TOTAL_LABELS = 5000;

const RANGE_DASHES = "-–—"; // 连字符 / en dash / em dash
const SEGMENT_SPLIT = /[,，、]/;

interface RangeEndpoint {
  readonly prefix: string;
  readonly number: number;
  /** 起始端数字串宽度（含前导零），保留显示码补零格式。 */
  readonly width: number;
}

function parseRangeEndpoint(text: string): RangeEndpoint | null {
  const match = /^(.*?)(\d+)$/.exec(text);
  if (!match) return null;
  if (match[2].length > 15) return null; // 超出安全整数的「数字」按字面标签
  return { prefix: match[1], number: Number(match[2]), width: match[2].length };
}

interface ParsedRange {
  readonly prefix: string;
  readonly start: RangeEndpoint;
  readonly end: RangeEndpoint;
  readonly left: string;
  readonly right: string;
}

/** 范围判定：尝试每个破折号分割点，首个「两侧同为相同前缀+数字」的分割视为范围；其余按字面标签。 */
function parseRangeSegment(segment: string): ParsedRange | null {
  for (let i = 0; i < segment.length; i += 1) {
    if (!RANGE_DASHES.includes(segment[i])) continue;
    if (i === 0 || i === segment.length - 1) continue;
    const left = segment.slice(0, i);
    const right = segment.slice(i + 1);
    const start = parseRangeEndpoint(left);
    const end = parseRangeEndpoint(right);
    if (!start || !end || start.prefix !== end.prefix) continue;
    return { prefix: start.prefix, start, end, left, right };
  }
  return null;
}

/** 剥离自然中文标记：段首「第」/段尾「列」（如 第1–2、5列 或 第1列、第2列）；剥后可解析才采用，否则保留原样字面。 */
function stripSegmentShell(segment: string): string {
  let text = segment;
  if (text.startsWith("第")) text = text.slice(1);
  if (text.endsWith("列")) text = text.slice(0, -1);
  if (text === segment || text === "") return segment;
  return parseRangeEndpoint(text) !== null || parseRangeSegment(text) !== null ? text : segment;
}

export type ColumnRangeIssue =
  | { readonly code: "range_segment_empty"; readonly index: number }
  | { readonly code: "range_input_too_long"; readonly length: number; readonly max: number }
  | { readonly code: "range_reverse"; readonly segment: string; readonly from: string; readonly to: string }
  | { readonly code: "range_padding"; readonly segment: string }
  | { readonly code: "range_too_large"; readonly segment: string; readonly size: number; readonly max: number }
  | { readonly code: "range_total_too_large"; readonly count: number; readonly max: number }
  | { readonly code: "range_duplicate"; readonly segment: string; readonly labels: readonly string[] }
  | { readonly code: "range_overlap"; readonly segmentA: string; readonly segmentB: string; readonly labels: readonly string[] };

export interface ColumnRangeExpansion {
  /** true = 无诊断问题，labels 可直接用于建档。 */
  readonly ok: boolean;
  /** 预览展开（按输入顺序；问题段不展开、不补造缺号）。 */
  readonly labels: readonly string[];
  readonly issues: readonly ColumnRangeIssue[];
}

/** 范围输入展开与诊断：`1-2,5`、`第1–2、5列`、`101-103`、`A01,A03` 原样语义；重复/重叠/反向/超限可定位。 */
export function expandColumnRangeInput(input: string): ColumnRangeExpansion {
  if (typeof input !== "string") throw new DomainError("range_input", "范围输入必须是字符串");
  if (input.length > MAX_RANGE_INPUT_LENGTH)
    return { ok: false, labels: [], issues: [{ code: "range_input_too_long", length: input.length, max: MAX_RANGE_INPUT_LENGTH }] };
  const segments = input.split(SEGMENT_SPLIT).map((segment) => stripSegmentShell(segment.trim()));
  const labels: string[] = [];
  const issues: ColumnRangeIssue[] = [];
  const firstSegmentByLabel = new Map<string, string>();
  const conflicts = new Map<string, { a: string; b: string; labels: string[] }>();

  const noteConflict = (a: string, b: string, label: string): void => {
    const key = a === b ? `D\u0000${a}` : `O\u0000${[a, b].sort().join("\u0000")}`;
    const entry = conflicts.get(key) ?? { a, b, labels: [] };
    if (!entry.labels.includes(label)) entry.labels.push(label);
    conflicts.set(key, entry);
  };
  const pushLabel = (segment: string, label: string): void => {
    labels.push(label);
    const first = firstSegmentByLabel.get(label);
    if (first === undefined) firstSegmentByLabel.set(label, segment);
    else noteConflict(first, segment, label);
  };

  for (const [index, segment] of segments.entries()) {
    if (segment === "") {
      issues.push({ code: "range_segment_empty", index });
      continue;
    }
    const range = parseRangeSegment(segment);
    if (range === null) {
      pushLabel(segment, segment);
      continue;
    }
    if (range.end.number < range.start.number) {
      issues.push({ code: "range_reverse", segment, from: range.left, to: range.right });
      continue; // 反向段不展开、不倒序补造
    }
    const label = (value: number) => range.prefix + String(value).padStart(range.start.width, "0");
    if (label(range.end.number) !== range.right) {
      issues.push({ code: "range_padding", segment });
      continue;
    }
    const size = range.end.number - range.start.number + 1;
    if (size > MAX_COLUMN_RANGE_EXPANSION) {
      issues.push({ code: "range_too_large", segment, size, max: MAX_COLUMN_RANGE_EXPANSION });
      continue;
    }
    for (let value = range.start.number; value <= range.end.number; value += 1) pushLabel(segment, label(value));
  }
  if (labels.length > MAX_RANGE_TOTAL_LABELS)
    issues.push({ code: "range_total_too_large", count: labels.length, max: MAX_RANGE_TOTAL_LABELS });

  for (const conflict of conflicts.values()) {
    if (conflict.a === conflict.b) issues.push({ code: "range_duplicate", segment: conflict.a, labels: conflict.labels });
    else issues.push({ code: "range_overlap", segmentA: conflict.a, segmentB: conflict.b, labels: conflict.labels });
  }
  return { ok: issues.length === 0, labels, issues };
}

export type ColumnBatchIssue =
  | ColumnRangeIssue
  | { readonly code: "column_label_conflict"; readonly label: string; readonly existingBatchId: ColumnBatchId };

export interface ColumnBatchPlanInput {
  readonly packageId: PackageId;
  readonly rangeInput: string;
  /** 同包件既有列批（标签显示码在包件内唯一；其他包件不参与冲突判定）。 */
  readonly existing: readonly ColumnBatch[];
  /** 稳定 ID 分配器：由调用方/宿主事务提供，域层不生成身份；重复分配被拒绝。 */
  readonly allocateId: () => ColumnBatchId;
  readonly groupId?: string | null;
  readonly quotaScheme?: { readonly schemeId: QuotaSchemeId; readonly version: number } | null;
}

export interface ColumnBatchPlan {
  readonly ok: boolean;
  /** ok=true 时才有批次；失败时为空，不部分建档。 */
  readonly batches: readonly ColumnBatch[];
  readonly issues: readonly ColumnBatchIssue[];
}

/** 由范围预览生成列批建档计划：同包件标签冲突定位到既有稳定 ID；编组/定额选择只是可选归属。 */
export function planColumnBatches(input: ColumnBatchPlanInput): ColumnBatchPlan {
  const expansion = expandColumnRangeInput(input.rangeInput);
  const issues: ColumnBatchIssue[] = [...expansion.issues];
  const samePackage = input.existing.filter((batch) => batch.packageId === input.packageId);
  for (const label of expansion.labels) {
    const conflict = samePackage.find((batch) => batch.label === label);
    if (conflict) issues.push({ code: "column_label_conflict", label, existingBatchId: conflict.id });
  }
  if (issues.length > 0) return { ok: false, batches: [], issues };
  const knownIds = new Set(input.existing.map((batch) => batch.id));
  const batches = expansion.labels.map((label) => {
    const id = ids.columnBatch(input.allocateId());
    if (knownIds.has(id)) throw new DomainError("column_id_duplicate", `列批稳定 ID 已使用：${id}`);
    knownIds.add(id);
    const batch: ColumnBatch = {
      id,
      packageId: input.packageId,
      label,
      groupId: input.groupId ?? null,
      quotaSchemeId: input.quotaScheme?.schemeId ?? null,
      quotaSchemeVersion: input.quotaScheme?.version ?? null,
    };
    validateColumnBatch(batch);
    return batch;
  });
  return { ok: true, batches, issues: [] };
}

export interface QuotaSuggestionItem {
  readonly materialId: MaterialId;
  readonly suggestedQuantity: string;
  /** basis=scheme 按固定版本定额；basis=exception 按独立确认例外（不随新定额发布变化）。 */
  readonly basis: "scheme" | "exception";
}

export interface BatchQuotaSuggestions {
  readonly columnBatchId: ColumnBatchId;
  readonly label: string;
  /** null=未绑定方案（缺定额）：无方案建议，独立例外仍可成立（items 非空）。 */
  readonly scheme: { readonly schemeId: QuotaSchemeId; readonly version: number } | null;
  readonly items: readonly QuotaSuggestionItem[];
}

export interface QuotaExpansionInput {
  /** 按稳定 ID 选取（不解析标签/编组推定）；重复选中拒绝。 */
  readonly columnBatchIds: readonly ColumnBatchId[];
  readonly batches: readonly ColumnBatch[];
  /** 可含同一方案的多个版本；按 (id, version) 精确取数；重复 (id,version) 拒绝。 */
  readonly schemes: readonly QuotaScheme[];
  readonly exceptions?: readonly ObligationException[];
}

/** 将同一列批的固定定额与已确认例外合并；ID 保留调用方的权威身份。 */
export function quotaMaterialSuggestions<T extends string>(
  scheme: readonly { materialId: T; unitQuantity: string }[],
  exceptions: readonly { materialId: T; unitQuantityOverride: string }[],
) {
  const items = new Map<T, { materialId: T; suggestedQuantity: string; basis: "scheme" | "exception" }>();
  for (const item of scheme) {
    if (items.has(item.materialId)) throw new DomainError("quota_item_duplicate", "同一定额版本中物料重复");
    parseDecimal(item.unitQuantity, { maxScale: QUANTITY_MAX_SCALE, allowNegative: false });
    items.set(item.materialId, { materialId: item.materialId, suggestedQuantity: item.unitQuantity, basis: "scheme" });
  }
  for (const item of exceptions) {
    if (items.get(item.materialId)?.basis === "exception") throw new DomainError("exception_conflict", "同一列批及物料有多条例外，需要核对");
    parseDecimal(item.unitQuantityOverride, { maxScale: QUANTITY_MAX_SCALE, allowNegative: false });
    items.set(item.materialId, { materialId: item.materialId, suggestedQuantity: item.unitQuantityOverride, basis: "exception" });
  }
  return [...items.values()];
}

/** 按列批选用的固定版本展开物料建议：版本缺失报错（不静默换新）；例外覆盖/独立成立；编组不参与推导。 */
export function expandQuotaSuggestions(input: QuotaExpansionInput): readonly BatchQuotaSuggestions[] {
  const seenSelection = new Set<ColumnBatchId>();
  for (const columnBatchId of input.columnBatchIds) {
    if (seenSelection.has(columnBatchId))
      throw new DomainError("column_batch_duplicate_selected", `列批重复选中：${columnBatchId}（重复选中不产生重复建议）`);
    seenSelection.add(columnBatchId);
  }
  const result: BatchQuotaSuggestions[] = [];
  for (const columnBatchId of input.columnBatchIds) {
    const batch = input.batches.find((candidate) => candidate.id === columnBatchId);
    if (!batch) throw new DomainError("column_batch_missing", `按稳定 ID 选取的列批不存在：${columnBatchId}`);

    // 例外先行校验：必须归属同包件与正确列批；同 (列批,物料) 重复冲突显式拒绝。
    const exceptions = (input.exceptions ?? []).filter((exception) => exception.columnBatchId === batch.id);
    for (const exception of exceptions) {
      if (exception.packageId !== batch.packageId)
        throw new DomainError("exception_package_mismatch", `例外 ${exception.id} 归属包件 ${exception.packageId} 与列批 ${batch.id} 的包件 ${batch.packageId} 不一致`);
    }
    if (batch.quotaSchemeId === null || batch.quotaSchemeVersion === null) {
      // 缺定额 ≠ 零定额：无方案建议；独立例外仍可用（不因无定额被丢弃）。
      result.push({ columnBatchId: batch.id, label: batch.label, scheme: null, items: quotaMaterialSuggestions([], exceptions) });
      continue;
    }
    const schemeId = batch.quotaSchemeId;
    const version = batch.quotaSchemeVersion;
    const matches = input.schemes.filter((scheme) => scheme.id === schemeId && scheme.version === version);
    if (matches.length === 0)
      throw new DomainError("quota_version_missing", `列批 ${batch.id} 选用的定额 ${schemeId}@v${version} 不存在；历史选用不静默漂移到其他版本`);
    if (matches.length > 1)
      throw new DomainError("quota_scheme_ambiguous", `定额 ${schemeId}@v${version} 重复定义，无法确定建议依据`);
    const scheme = matches[0];
    const items = quotaMaterialSuggestions(scheme.items, exceptions);
    result.push({ columnBatchId: batch.id, label: batch.label, scheme: { schemeId: scheme.id, version: scheme.version }, items });
  }
  return result;
}

/** 跨列汇总建议量（按物料求和）：例外项与方案项同口径；缺定额且无例外的列不贡献任何物料。 */
export function aggregateQuotaSuggestions(
  suggestions: readonly BatchQuotaSuggestions[],
): ReadonlyArray<{ readonly materialId: MaterialId; readonly suggestedQuantity: string }> {
  const order: MaterialId[] = [];
  const quantities = new Map<MaterialId, string[]>();
  for (const suggestion of suggestions)
    for (const item of suggestion.items) {
      if (!quantities.has(item.materialId)) {
        quantities.set(item.materialId, []);
        order.push(item.materialId);
      }
      quantities.get(item.materialId)!.push(item.suggestedQuantity);
    }
  return order.map((materialId) => ({ materialId, suggestedQuantity: sumDecimalStrings(quantities.get(materialId)!) }));
}
