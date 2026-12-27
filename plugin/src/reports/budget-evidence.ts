import type { AuthorityRow } from "../authority.ts";
import type { ReportCell, ReportRow, ReportSection, ReportSource } from "./dataset.ts";

export const T06_EVIDENCE_TITLE = "预算核对";
const COLUMNS = ["业务范围", "核对项", "数量构成", "计量单位", "成本单价（主单位）", "填报期间金额", "本范围采用金额", "原始事实及取舍", "采用的填报依据"] as const;

export interface BudgetEvidenceRow {
  readonly scope: string;
  readonly item: string;
  readonly quantity?: string;
  readonly unit?: string;
  readonly price?: ReportCell;
  readonly declared?: ReportCell;
  readonly applied?: ReportCell;
  readonly decision: string;
  readonly basis?: string | null;
  readonly sources?: readonly ReportSource[];
}

/** XLSX 行高有限。拆成连续行，保留原文字、换行及补充平面字符。 */
function textParts(value: string): string[] {
  const parts: string[] = [];
  let text = "", width = 0;
  for (const char of value) {
    const next = char === "\n" ? 16 : char.charCodeAt(0) > 255 ? 2 : 1;
    if (width + next > 240) {
      parts.push(text);
      text = "";
      width = 0;
    }
    text += char;
    width += next;
  }
  parts.push(text);
  return parts;
}

export function budgetEvidenceSection(evidence: readonly BudgetEvidenceRow[]): ReportSection {
  const rows: ReportRow[] = [];
  for (const item of evidence) {
    const scope = textParts(item.scope), label = textParts(item.item), decision = textParts(item.decision);
    const basis = item.basis == null ? [] : textParts(item.basis);
    const quantity = item.quantity === undefined ? [] : textParts(item.quantity);
    const unit = item.unit === undefined ? [] : textParts(item.unit);
    rows.push({
      cells: [scope[0]!, label[0]!, quantity[0] ?? null, unit[0] ?? null, item.price ?? null,
        item.declared ?? null, item.applied ?? null, decision[0]!, basis[0] ?? null],
      sources: item.sources ?? [],
    });
    const lines = Math.max(scope.length, label.length, decision.length, basis.length, quantity.length, unit.length);
    for (let i = 1; i < lines; i++) {
      rows.push({
        cells: [scope[i] ?? null, label[i] ?? "续上行", quantity[i] ?? null, unit[i] ?? null,
          null, null, null, decision[i] ?? null, basis[i] ?? null],
        sources: [],
      });
    }
  }
  return { title: T06_EVIDENCE_TITLE, columns: COLUMNS, rows };
}

const LABEL_ENTITIES = ["packages", "materials", "delivery_documents", "delivery_lines", "delivery_sources",
  "delivery_plan_items", "delivery_plan_versions", "obligations"] as const;

export function budgetEvidenceLabels(rows: Readonly<Record<string, readonly AuthorityRow[]>>) {
  const catalogs = new Map(LABEL_ENTITIES.map(entity => [entity, new Map((rows[entity] ?? []).map(row => [row.id, row]))]));
  const label = (row: AuthorityRow | undefined, id: string): string => {
    const name = [row?.values.code, row?.values.name].filter(value => typeof value === "string" && value.trim() !== "").join(" · ");
    return name ? `${name}（${id}）` : id || "未知";
  };
  const scope = (project: AuthorityRow, pkg: string | null = null, material: string | null = null): string => {
    const names = [`项目 ${label(project, project.id)}`];
    if (pkg !== null) names.push(`包件 ${label(catalogs.get("packages")?.get(pkg), pkg)}`);
    if (material !== null) names.push(`物料 ${label(catalogs.get("materials")?.get(material), material)}`);
    return names.join(" / ");
  };
  const describeFacts = (sources: readonly ReportSource[], unallocated = false): string => {
    const find = (entity: (typeof LABEL_ENTITIES)[number]): AuthorityRow | undefined => {
      const ref = sources.find(source => source.entity === entity);
      return ref ? catalogs.get(entity)?.get(ref.id) : undefined;
    };
    const document = find("delivery_documents"), line = find("delivery_lines");
    const source = find("delivery_sources"), plan = find("delivery_plan_items"), obligation = find("obligations");
    const details: string[] = [];
    if (document && line) {
      const sourcesOfLine = sources.filter(item => item.entity === "delivery_sources");
      const sourceLabel = !unallocated && sourcesOfLine.length === 1 && source ? `，来源第 ${source.values.order} 项` : "";
      details.push(`${document.values.date} · ${document.values.document_no} 第 ${line.values.order} 行${sourceLabel}`);
    }
    if (plan) {
      const version = catalogs.get("delivery_plan_versions")?.get(String(plan.values.plan_version));
      details.push(`${plan.values.plan_date} · 交付计划${version ? `第 ${version.values.version} 版` : ""}份额 ${plan.values.share}（${plan.id}）`);
    }
    if (obligation) details.push(`义务 ${obligation.values.source_key || obligation.id}`);
    return details.join("；");
  };
  return { scope, describeFacts };
}
