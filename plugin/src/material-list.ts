import type { TransactionPlan } from "@vibetable/plugin-sdk";
import type { AuthorityRow } from "./authority.ts";
import { catalogIssues } from "./catalog.ts";
import { MODEL_ID } from "./domain/binding.ts";

export const materialColumns = [
  ["code", "物料编号"], ["name", "物料名称"], ["spec", "规格图号"], ["unit", "计量单位"],
] as const;
const header = materialColumns.map(([, label]) => label).join("\t");
const prefix = "material_line_";
const maxOperations = 1000;
const messageLimit = 1 << 20;
const sizeProblem = "清单超过整份事务消息 1 MiB 的容量，请精简原文后重新核对。未拆分或保存。";
const countProblem = "一笔清单最多新增 1000 条物料，请核对原文。未拆分或保存。";

export type MaterialLine = {
  readonly line: number;
  readonly values: {code: string; name: string; spec: string | null; unit: string};
};
type Issue = { line: number; message: string };
export interface MaterialCheck {
  readonly rows: readonly MaterialLine[];
  readonly issues: readonly Issue[];
  readonly headerLine: number | null;
  readonly blankLines: number;
  readonly problem: string;
}

function validate(rows: readonly MaterialLine[], existing: readonly AuthorityRow[]): Issue[] {
  const issues: Issue[] = [];
  const codes = new Set(existing.map(row => row.values.code));
  const first = new Map<string, number>();
  const repeated = new Set<string>();
  for (const {line, values} of rows) {
    const required = catalogIssues("materials", values);
    for (const [key, label] of materialColumns) {
      const value = values[key];
      let reason = "";
      if (required.some(item => item.field === key)) reason = "必须填写";
      else if (value !== null && value.trim() !== value) reason = "首尾有空白，请明确修正";
      else if (value && (/^"|"$/.test(value) || /[\p{Cc}\p{Cs}\u200b\u200e\u200f\u2028-\u202e\u2060\u2066-\u2069\ufeff]/u.test(value)))
        reason = "含边界引号、不可见字符或多行内容，请改为单行纯文本";
      if (reason) issues.push({line, message: label + reason});
    }
    const code = values.code;
    if (!code.trim()) continue;
    if (codes.has(code)) issues.push({line, message:"物料编号已建档，清单只能新增"});
    const prior = first.get(code);
    if (prior === undefined) first.set(code, line);
    else {
      if (!repeated.has(code)) issues.push({line:prior, message:`物料编号批内重复，见第 ${line} 行`});
      repeated.add(code);
      issues.push({line, message:`物料编号批内重复，见第 ${prior} 行`});
    }
  }
  return issues;
}

function planOf(rows: readonly MaterialLine[]): TransactionPlan {
  return {
    contract:"vibetable.transaction-plan.v1", modelId:MODEL_ID,
    operations:rows.map(({line, values}) => ({entity:"materials", kind:"create", tempId:prefix + line, values})),
  };
}

// 固定 WPF EncodeCall 使用默认 JSON 转义（含非 ASCII 和 HTML 敏感字符）。
// 预留方法、请求 ID、刷新参数与宿主身份的外层开销。预览回复和其它宿主上限仍由宿主裁决。
function exceedsMessage(plan: TransactionPlan): boolean {
  const json = JSON.stringify({plan}).replace(/\\"|[^\x20-\x7e]|[<>&'+\x60]/g, "\\u0000");
  return json.length + 1024 > messageLimit;
}

function looksLikeHeader(cells: string[]): boolean {
  const label = /^(物料编号|物料编码|编号|物料名称|名称|规格图号|规格|计量单位|单位)$/;
  return (label.test(cells[0].trim()) && cells.slice(1).some(cell => label.test(cell.trim()))) ||
    materialColumns.slice(1).every(([, title], index) => cells[index + 1].trim() === title);
}

/** 以物理行为准。空规格需要两个连续的分隔符，整行空单元格不能当成空行略过。 */
export function checkMaterialList(text: string, existing: readonly AuthorityRow[] = []): MaterialCheck {
  const rows: MaterialLine[] = [], issues: Issue[] = [];
  let headerLine: number | null = null, blankLines = 0, count = 0;
  const stop = (problem: string): MaterialCheck => ({rows:[], issues:[], headerLine, blankLines, problem});
  if (text.length > messageLimit) return stop(sizeProblem);
  for (const [index, raw] of text.split(/\r\n?|\n/).entries()) {
    const line = index + 1;
    if (!raw) { blankLines++; continue; }
    if (!count && !headerLine && raw === header) { headerLine = line; continue; }
    if (++count > maxOperations) return stop(countProblem);
    const cells = raw.split("\t", 5);
    const [code, name, spec, unit] = cells;
    if (cells.length !== 4) {
      issues.push({line, message:cells.length > 4 ? "第 5 列起有多余内容或分隔符，只接受 4 列"
        : "不足 4 列，请核对编号、名称、规格图号和计量单位，空规格也要保留第 3 列"});
    } else if (looksLikeHeader(cells)) {
      issues.push({line, message:"疑似表头或列序错误，表头只能在首个非空行按指定四列完整填写"});
    } else rows.push({line, values:{code, name, spec:spec === "" ? null : spec, unit}});
  }
  if (!count) return stop("请粘贴至少一行物料明细。");
  issues.push(...validate(rows, existing));
  issues.sort((a,b) => a.line - b.line);
  const problem = !issues.length && exceedsMessage(planOf(rows)) ? sizeProblem : "";
  return {rows, issues, headerLine, blankLines, problem};
}

export function materialListPlan(check: MaterialCheck): TransactionPlan {
  if (check.problem || check.issues.length || !check.rows.length)
    throw new Error(check.problem || "请修正清单中的问题行后重新核对。");
  return planOf(check.rows);
}

/** 单笔建档固定使用 record。来源和原行号随宿主原计划恢复，不需要持久保存粘贴文本。 */
export function isMaterialListPlan(plan: TransactionPlan): boolean {
  return plan.operations.some(op => op.kind === "create" && (
    op.tempId?.startsWith(prefix) || (op.entity === "materials" && (plan.operations.length > 1 || op.tempId !== "record"))));
}

export function materialPlanRows(plan: TransactionPlan, existing: readonly AuthorityRow[] = []): MaterialLine[] {
  const invalid = new Error("无法按原行序核对物料清单的四列新增内容。");
  if (plan.contract !== "vibetable.transaction-plan.v1" || plan.modelId !== MODEL_ID || !plan.operations.length) throw invalid;
  if (plan.operations.length > maxOperations) throw new Error(countProblem);
  if (exceedsMessage(plan)) throw new Error(sizeProblem);
  const rows: MaterialLine[] = [];
  for (const op of plan.operations) {
    if (op.kind !== "create" || op.entity !== "materials" || typeof op.tempId !== "string" || !op.values || Object.keys(op.values).length !== 4) throw invalid;
    const {code, name, spec, unit} = op.values;
    const line = Number(op.tempId.slice(prefix.length));
    if (!Number.isSafeInteger(line) || line <= (rows.at(-1)?.line ?? 0) || op.tempId !== prefix + line ||
        typeof code !== "string" || typeof name !== "string" || typeof unit !== "string" ||
        !(spec === null || typeof spec === "string" && spec !== "")) throw invalid;
    rows.push({line, values:{code, name, spec, unit}});
  }
  const [issue] = validate(rows, existing);
  if (issue) throw new Error(`第 ${issue.line} 行 · ${issue.message}。`);
  return rows;
}
