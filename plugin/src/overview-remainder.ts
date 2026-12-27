/** T04 的同一份截至日余量。排期归属决定是否计入本期，逾期与否单独看截至日。 */
import { sumDecimalStrings } from "./domain/line.ts";
import { type deliveryIndex, textValue, type DeliveryRemainderRow } from "./reports/delivery-reports-remainder.ts";
import type { ReportSource } from "./reports/dataset.ts";
import type { ReportSelection } from "./reports/selection.ts";

type Index = ReturnType<typeof deliveryIndex>;
export const REMAINDER_BUCKETS = { current: "本期", prior: "期前", unscheduled: "未排期" } as const;
export const REMAINDER_KINDS = { "plan-unaccepted": "计划未承接", "instruction-unexecuted": "指令未执行" } as const;
type Bucket = keyof typeof REMAINDER_BUCKETS;

export interface OverviewRemainderItem {
  readonly key: string;
  readonly bucket: Bucket;
  readonly overdue: boolean;
  readonly row: DeliveryRemainderRow;
  readonly basis: string;
  readonly target: ReportSource | null;
}

export interface OverviewRemainder {
  readonly items: readonly OverviewRemainderItem[];
  readonly totals: readonly {
    readonly bucket: Bucket;
    readonly overdue: boolean;
    readonly unit: string;
    readonly count: number;
    readonly quantity: string;
  }[];
  readonly issues: readonly string[];
}

export function remainderBucketLabel(bucket: Bucket, overdue: boolean): string {
  if (bucket === "prior") return overdue ? "期前逾期" : "期前未逾期";
  return REMAINDER_BUCKETS[bucket];
}

export function remainderBucket(selection: Pick<ReportSelection, "from">, date: string | null): Bucket {
  if (date === null) return "unscheduled";
  return date < selection.from ? "prior" : "current";
}

function planBasis(index: Index, row: DeliveryRemainderRow): string {
  const version = index.row("delivery_plan_versions", row.planVersionId);
  const series = index.row("delivery_series", textValue(version?.values.series));
  const code = textValue(series?.values.code) ?? textValue(series?.values.name);
  const versionText = version ? `${code ? code + " " : ""}版本 ${version.values.version ?? "未知"}`
    : row.planVersionId ? `版本 ${row.planVersionId}（不在当前快照）` : "版本未知";
  return `计划份额 ${row.planItemId ?? "未知"} · ${versionText}`;
}

function instructionBasis(index: Index, row: DeliveryRemainderRow): string {
  const document = index.row("delivery_documents", row.deliveryDocumentId);
  const line = index.row("delivery_lines", row.deliveryLineId);
  const result = [document ? `指令 ${textValue(document.values.document_no) ?? document.id}` : "缺少指令单据"];
  if (line) result.push(`第 ${line.values.order ?? "?"} 行`);
  else if (row.deliveryLineId) result.push(`第 ? 行（行 ${row.deliveryLineId} 不在当前快照）`);
  if (!row.deliverySourceId) return [...result, "未分配余量"].join(" · ");
  const source = index.row("delivery_sources", row.deliverySourceId);
  if (!source) return [...result, `来源 ${row.deliverySourceId}（不在当前快照）`].join(" · ");
  result.push(`来源 ${source.values.order ?? source.id}，承接 ${source.values.quantity ?? "?"} ${row.unit}`);
  // 只列截至日已计入、且实际承接这条指令源的交付。不重算关单、调拨或换版。
  for (const ref of row.sources) {
    if (ref.entity !== "delivery_sources") continue;
    const actual = index.row(ref.entity, ref.id);
    if (actual?.values.instruction_source !== source.id) continue;
    const actualLine = index.row("delivery_lines", textValue(actual.values.owner_line));
    const receipt = index.row("delivery_documents", textValue(actualLine?.values.document));
    if (receipt) result.push(`已交 ${actual.values.quantity ?? "?"} ${row.unit}（${textValue(receipt.values.document_no) ?? receipt.id}）`);
  }
  return result.join(" · ");
}

export function buildOverviewRemainder(index: Index, selection: Pick<ReportSelection, "from" | "asOf">,
  rows: readonly DeliveryRemainderRow[], issues: readonly string[]): OverviewRemainder {
  const groups = new Map<string, { bucket: Bucket; unit: string; overdue: boolean; quantities: string[] }>();
  const items = rows.map((row): OverviewRemainderItem => {
    const bucket = remainderBucket(selection, row.date);
    const overdue = row.date !== null && row.date < selection.asOf;
    // 预看下月时，本月已到期和未到期都在期前，不能把整组标成逾期。
    const groupKey = JSON.stringify([bucket, row.unit, bucket === "prior" && overdue]);
    let group = groups.get(groupKey);
    if (!group) {
      group = { bucket, unit: row.unit, overdue, quantities: [] };
      groups.set(groupKey, group);
    }
    group.quantities.push(row.quantity);
    group.overdue ||= overdue;
    const instruction = row.kind === "instruction-unexecuted";
    const [target] = instruction ? index.sources(["delivery_documents", row.deliveryDocumentId])
      : index.sources(["delivery_plan_items", row.planItemId]);
    return {
      key: JSON.stringify([row.kind, row.deliveryDocumentId, row.deliveryLineId, row.deliverySourceId, row.planItemId]),
      bucket, overdue, row, basis: instruction ? instructionBasis(index, row) : planBasis(index, row), target: target ?? null,
    };
  });
  const rank = { current: 0, prior: 1, unscheduled: 2 };
  const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  items.sort((a, b) => rank[a.bucket] - rank[b.bucket] || compare(a.row.date ?? "", b.row.date ?? "") || compare(a.key, b.key));
  const totals = [...groups.values()].map(({ quantities, ...group }) => ({
    ...group, count: quantities.length, quantity: sumDecimalStrings(quantities),
  }));
  totals.sort((a, b) => rank[a.bucket] - rank[b.bucket] || compare(a.unit, b.unit) || Number(b.overdue) - Number(a.overdue));
  return { items, totals, issues };
}
