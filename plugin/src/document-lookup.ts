import type { AuthorityRow } from "./authority.ts";
import { DELIVERY_PHASES, isInstructionPhase, type DeliveryPhase } from "./domain/delivery.ts";
import { byId, groupBy } from "./domain/indexes.ts";

export const DELIVERY_PHASE_LABELS: Readonly<Record<DeliveryPhase, string>> = {
  instruction_draft: "指令草稿", instruction_open: "开放指令", instruction_closed: "已关闭指令",
  instruction_transferred: "已转移指令", delivery_draft: "交付草稿", delivery_confirmed: "已确认交付",
};

const DOCUMENT_FIELDS = {
  delivery_documents: "document_no",
  invoice_requests: "request_no",
  actual_invoices: "invoice_no",
} as const;
export type LookupEntity = keyof typeof DOCUMENT_FIELDS;
type WorkspaceRows = Readonly<Record<string, readonly AuthorityRow[]>>;

export interface DocumentMatch {
  readonly entity: LookupEntity;
  readonly id: string;
  readonly number: string;
  readonly kind: string;
  readonly date: string;
  readonly state: string;
  readonly evidence: string;
  readonly deliveryDraft: boolean;
  readonly guards: readonly (readonly [entity: string, id: string, digest: string])[];
}

const field = (row: AuthorityRow, key: string): string | null => {
  const value = row.values[key];
  return typeof value === "string" && value.trim() ? value : null;
};
const ordered = (values: readonly string[]): string[] => [...new Set(values)].sort();
const normalize = (value: string): string => value.trim().toLowerCase();

export function documentLookup(rows: WorkspaceRows) {
  const table = (key: string) => rows[key] ?? [];
  const projects = byId(table("projects")), agreements = byId(table("agreements"));
  const deliveryLines = groupBy(table("delivery_lines"), row => field(row, "document"));
  const deliverySources = groupBy(table("delivery_sources"), row => field(row, "owner_line"));
  const requestLines = groupBy(table("invoice_request_lines"), row => field(row, "request"));
  const requestSources = groupBy(table("invoice_request_sources"), row => field(row, "request_line"));
  const actualLines = groupBy(table("actual_invoice_lines"), row => field(row, "invoice"));
  const actualLineById = byId(table("actual_invoice_lines"));
  const allocations = groupBy(table("invoice_allocations"), row => field(row, "invoice"));
  const allocationById = byId(table("invoice_allocations"));
  const adjustments = table("invoice_adjustments");
  const byRequest = groupBy(adjustments, row => field(row, "request"));
  const byRequestSource = groupBy(adjustments, row => field(row, "request_source"));
  const byInvoice = groupBy(adjustments, row => field(row, "actual_invoice"));
  const byAllocation = groupBy(adjustments, row => field(row, "actual_allocation"));
  const invoiceHeaders = byId(table("actual_invoices"));

  function named(index: Map<string, AuthorityRow>, id: string | null): string {
    const row = id === null ? undefined : index.get(id);
    return row ? [field(row, "code"), field(row, "name")].filter(Boolean).join(" / ") || "未知" : "未知";
  }

  function match(entity: LookupEntity, header: AuthorityRow, number: string): DocumentMatch {
    const { id } = header;
    const evidence = [`合同（单头） ${named(agreements, field(header, "agreement"))}`];
    const guards: DocumentMatch["guards"][number][] = [[entity, id, header.digest]];
    function include(tableKey: string, owned: readonly AuthorityRow[]): void {
      const orderedRows = [...new Map(owned.map(row => [row.id, row])).values()]
        .sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
      for (const row of orderedRows) guards.push([tableKey, row.id, row.digest]);
    }
    function projectEvidence(label: string, related: readonly (string | null)[]) {
      const ids = [...new Set(related)];
      const labels = ids.map(id => named(projects, id));
      const distinguished = labels.map((name, index) => name !== "未知" && labels.indexOf(name) !== labels.lastIndexOf(name)
        ? `${name}（${ids[index]}）` : name);
      evidence.push(`${label} ${ordered(distinguished).join("、") || "未知"}`);
    }
    const direction = header.values.direction === "blue" ? "蓝字" : header.values.direction === "red" ? "红字" : "方向未知";
    let kind: string, state: string, deliveryDraft = false;
    if (entity === "delivery_documents") {
      const phase = DELIVERY_PHASES.find(value => value === header.values.phase);
      deliveryDraft = phase === "instruction_draft" || phase === "delivery_draft";
      kind = phase === undefined ? "交付单据" : isInstructionPhase(phase) ? "发货指令" : "交付单据";
      state = phase === undefined ? "阶段未知" : DELIVERY_PHASE_LABELS[phase];
      const lines = deliveryLines.get(id) ?? [];
      projectEvidence("项目（交付行）", lines.map(row => field(row, "project")));
      include("delivery_lines", lines);
      include("delivery_sources", lines.flatMap(line => deliverySources.get(line.id) ?? []));
    } else if (entity === "invoice_requests") {
      kind = "开票申请";
      const status = { draft: "草稿", confirmed: "已确认", closed: "已关闭", cancelled: "已取消" };
      const current = Object.entries(status).find(([key]) => key === header.values.status)?.[1] ?? "状态未知";
      state = `${current} · ${direction}`;
      const lines = requestLines.get(id) ?? [];
      const sources = lines.flatMap(line => requestSources.get(line.id) ?? []);
      projectEvidence("项目（申请单头）", [field(header, "project")]);
      if (sources.length) projectEvidence("项目（申请来源）", sources.map(row => field(row, "project")));
      const customer = field(header, "customer_code");
      if (customer) evidence.push(`申请客户码 ${customer}`);
      include("invoice_request_lines", lines);
      include("invoice_request_sources", sources);
      include("invoice_adjustments", [...byRequest.get(id) ?? [], ...sources.flatMap(source => byRequestSource.get(source.id) ?? [])]);
    } else {
      kind = "真实票据";
      state = direction;
      const lines = actualLines.get(id) ?? [];
      const lineIds = new Set(lines.map(line => line.id));
      const assigned = (allocations.get(id) ?? []).filter(row => lineIds.has(field(row, "actual_line") ?? ""));
      const original = invoiceHeaders.get(field(header, "original_invoice") ?? "");
      const originalBlue = header.values.direction === "red" && original?.values.direction === "blue" ? original : undefined;
      const anchorAllocations: AuthorityRow[] = [], anchorLines: AuthorityRow[] = [];
      const projectIds = assigned.map(allocation => {
        const direct = field(allocation, "project");
        if (direct !== null || !originalBlue) return direct;
        // 与开票详情一样，从明确的原蓝内部归属补足，同时核对该归属及票面行属于票头引用的原蓝票。
        const anchor = allocationById.get(field(allocation, "original_blue_allocation") ?? "");
        if (!anchor || field(anchor, "invoice") !== originalBlue.id || field(anchor, "original_blue_allocation") !== null) return null;
        const line = actualLineById.get(field(anchor, "actual_line") ?? "");
        const project = field(anchor, "project");
        if (!line || field(line, "invoice") !== originalBlue.id || project === null) return null;
        anchorAllocations.push(anchor);
        anchorLines.push(line);
        return project;
      });
      projectEvidence("项目（已有票据归属）", projectIds);
      const code = field(header, "invoice_code");
      if (code) evidence.push(`票据代码 ${code}`);
      include("actual_invoice_lines", [...lines, ...anchorLines]);
      include("invoice_allocations", [...assigned, ...anchorAllocations]);
      include("invoice_adjustments", [...byInvoice.get(id) ?? [], ...assigned.flatMap(row => byAllocation.get(row.id) ?? [])]);
      if (original) include("actual_invoices", [original]);
    }
    return { entity, id, number, kind, date: field(header, "date") ?? "未知", state, evidence: evidence.join(" · "), deliveryDraft, guards };
  }

  const entities = Object.keys(DOCUMENT_FIELDS) as LookupEntity[];
  return {
    search(text: string): DocumentMatch[] {
      const query = normalize(text);
      if (!query) return [];
      const exact: DocumentMatch[] = [], partial: DocumentMatch[] = [];
      for (const entity of entities) {
        for (const header of table(entity)) {
          const number = field(header, DOCUMENT_FIELDS[entity]);
          if (!number) continue;
          const normalized = normalize(number);
          if (normalized.includes(query)) (normalized === query ? exact : partial).push(match(entity, header, number));
        }
      }
      return exact.concat(partial);
    },
    verify(expected: DocumentMatch): void {
      const headers = table(expected.entity).filter(row => row.id === expected.id);
      const header = headers[0];
      const number = header && field(header, DOCUMENT_FIELDS[expected.entity]);
      const current = headers.length === 1 && number ? match(expected.entity, header, number) : null;
      if (!current || current.guards.some(([, , guard]) => !guard)
          || current.evidence !== expected.evidence || current.number !== expected.number || current.state !== expected.state
          || current.kind !== expected.kind || current.date !== expected.date
          || JSON.stringify(current.guards) !== JSON.stringify(expected.guards))
        throw new Error("原单或辨识信息已变化、已删除或无法核验，本次未打开。");
    },
  };
}
