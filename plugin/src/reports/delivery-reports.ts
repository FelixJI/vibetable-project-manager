import { canonicalDeliveryIds, deliveryFactsFromRows, type DeliveryRows } from "../delivery-writes.ts";
import { sumDecimalStrings, type LinePurpose } from "../domain/line.ts";
import type { ReportCell, ReportDataset, ReportRow, ReportSection, ReportSource, TemplateCode } from "./dataset.ts";
import { computeDeliveryRemainder, deliveryIndex, distinctSources, matchesDeliveryScope, textValue, validateDeliveryPeriod, type DeliveryRemainderRow } from "./delivery-reports-remainder.ts";
import type { ReportSelection } from "./selection.ts";

export { computeDeliveryRemainder, deliveryReportEntities, type DeliveryRemainderRow } from "./delivery-reports-remainder.ts";

type DeliveryIndex = ReturnType<typeof deliveryIndex>;
const PURPOSE_LABEL: Record<LinePurpose, string> = {
  normal: "正常交付", gift: "赠品", afterSales: "售后", repairRecycle: "返修回收", salesReturn: "销售退回",
};
const KIND_LABEL: Record<DeliveryRemainderRow["kind"], string> = {
  "plan-unaccepted": "计划未承接", "instruction-unexecuted": "指令未执行",
};

function label(index: DeliveryIndex, entity: string, id: string | null | undefined): string | null {
  const record = index.row(entity, id);
  return [textValue(record?.values.code), textValue(record?.values.name)].filter(Boolean).join(" · ") || id || null;
}

function scopedMetadata(index: DeliveryIndex, selection: ReportSelection): ReportDataset["metadata"] {
  return [
    ["期间", `${selection.from} 至 ${selection.to}`], ["截至日", selection.asOf],
    ["项目", label(index, "projects", selection.projectId) ?? "全部"],
    ["合同", label(index, "agreements", selection.agreementId) ?? "全部"],
    ["包件", label(index, "packages", selection.packageId) ?? "全部"],
  ];
}

function planMetadata(index: DeliveryIndex, versionIds: readonly string[]): readonly [string, string] {
  const names = versionIds.map(id => {
    const version = index.row("delivery_plan_versions", id);
    return `${label(index, "delivery_series", textValue(version?.values.series)) ?? id} v${version?.values.version}`;
  });
  return ["交付计划版本", names.join("、") || "—"];
}

function dataset(template: TemplateCode, title: string, selection: ReportSelection,
  metadata: ReportDataset["metadata"], sections: readonly ReportSection[], issues: readonly string[],
  notes: readonly string[], signatures: readonly string[] = []): ReportDataset {
  return { schemaVersion: 1, template, title, templateVersion: "1.0.0", dataVersion: selection.dataVersion, metadata,
    issues, sections, notes, signatures };
}

function materialCodes(rows: DeliveryRows, index: DeliveryIndex, materialId: string, agreementId: string | null, projectId: string | null) {
  const agreement = index.row("agreements", agreementId);
  const project = index.row("projects", projectId);
  const customer = textValue(agreement?.values.customer) ?? (agreementId === null ? textValue(project?.values.customer) : null);
  if (!customer) return { code: null, sources: [] as ReportSource[] };
  const scoped = (rows.customer_material_codes ?? []).filter(row =>
    row.values.material === materialId && row.values.party === customer && row.values.agreement === agreementId);
  const entity = scoped.length ? "customer_material_codes" : "customer_global_codes";
  const candidates = scoped.length ? scoped : (rows.customer_global_codes ?? []).filter(row =>
    row.values.material === materialId && row.values.party === customer);
  const codes = [...new Set(candidates.map(row => textValue(row.values.code)))];
  return { code: codes.length === 1 ? codes[0] : null, sources: index.sources(...candidates.map(row => [entity, row.id] as const)) };
}

export function buildDeliveryNoteReport(rows: DeliveryRows, selection: ReportSelection): ReportDataset {
  validateDeliveryPeriod(selection);
  const index = deliveryIndex(rows);
  const facts = deliveryFactsFromRows(rows);
  const issues = new Set<string>();
  const kind = selection.deliveryKind;
  const requested = new Set(selection.deliveryDocumentIds ?? []);
  if (!kind) issues.add("请选择待确认指令版或已确认实际版");
  if (!requested.size) issues.add("请选择本次发货单的来源单据");
  const instruction = kind === "instruction";
  const version = instruction ? "待确认指令版" : kind === "actual" ? "已确认实际版" : "待选择";
  const columns = ["序号", "项目", "合同", "包件", "物料编码", "名称", "图号规格", "单位", "数量", "送货日期", "用途"];
  const sections: ReportSection[] = [];
  const notes: string[] = [];
  const matched = new Set<string>();

  const documents = facts.documents.filter(doc => requested.has(canonicalDeliveryIds.document(doc.id))).sort((a, b) =>
    a.date.localeCompare(b.date) || a.documentNo.localeCompare(b.documentNo) || a.id.localeCompare(b.id));
  for (const doc of documents) {
    const docId = canonicalDeliveryIds.document(doc.id);
    if ((instruction ? !doc.phase.startsWith("instruction_") : kind !== "actual" || doc.phase !== "delivery_confirmed")
      || doc.date < selection.from || doc.date > selection.to || doc.date > selection.asOf) continue;
    const output: ReportRow[] = [];
    const lines = facts.lines.filter(line => line.documentId === doc.id).sort((a, b) => a.order - b.order);
    for (const line of lines) {
      if (!matchesDeliveryScope(selection, line.projectId, doc.agreementId)) continue;
      const lineId = canonicalDeliveryIds.line(line.id);
      const lineSources = facts.sources.filter(source => source.ownerLineId === line.id);
      const packages = [...new Set([line.packageId, ...lineSources.map(source =>
        textValue(index.row("obligations", source.obligationId)?.values.package))].filter((pkg): pkg is string => pkg !== null))];
      if (selection.packageId && !packages.includes(selection.packageId)) continue;
      if (selection.packageId && (packages.length > 1 || (line.packageId === null
        && sumDecimalStrings([line.quantity, ...lineSources.map(source => "-" + source.quantity)]) !== "0"))) {
        issues.add(`单据 ${doc.documentNo} 第 ${line.order} 行包含跨包件或未分配数量，请扩大包件范围后输出整行`);
        continue;
      }
      const material = index.row("materials", line.materialId);
      const customer = materialCodes(rows, index, line.materialId, doc.agreementId, line.projectId);
      if (!customer.code) issues.add(`单据 ${doc.documentNo} 第 ${line.order} 行物料编码映射待补`);
      output.push({
        cells: [{ number: String(line.order) }, label(index, "projects", line.projectId), label(index, "agreements", doc.agreementId),
          packages.map(pkg => label(index, "packages", pkg)).join("、") || null, customer.code ?? "待补",
          textValue(material?.values.name), textValue(material?.values.spec), line.unit, { number: line.quantity }, doc.date, PURPOSE_LABEL[line.purpose]],
        sources: distinctSources([
          ...index.sources(["delivery_documents", docId], ["delivery_lines", lineId], ["materials", line.materialId],
            ["projects", line.projectId], ["agreements", doc.agreementId],
            ...packages.map(pkg => ["packages", pkg] as const),
            ...lineSources.flatMap(source => [["delivery_sources", canonicalDeliveryIds.source(source.id)], ["obligations", source.obligationId]] as const)),
          ...customer.sources,
        ]),
      });
    }
    if (!output.length) continue;
    matched.add(docId);
    sections.push({ title: doc.documentNo, columns, rows: output });
    if (doc.note && output.length === lines.length) notes.push(`${doc.documentNo}：${doc.note}`);
  }
  if (kind && matched.size < requested.size) issues.add("部分所选单据不属于当前阶段、期间或范围，或不能按当前范围输出整行");
  return dataset("T02", `发货单（${version}）`, selection, [...scopedMetadata(index, selection), ["版本", version]],
    sections.length ? sections : [{ title: "发货明细", columns, rows: [] }], [...issues], notes, ["发货人", "收货人"]);
}

const CALENDAR_CONTEXT = ["项目", "合同", "包件", "列/批", "编组", "物料", "单位", "待发状态", "用途"];
const WEEKDAYS = "日一二三四五六";

function calendarDays(from: string, to: string) {
  const first = new Date(from + "T00:00:00Z").getTime();
  const last = new Date(to + "T00:00:00Z").getTime();
  const dayLength = 86_400_000;
  const count = (last - first) / dayLength + 1;
  if (count > 16384 - CALENDAR_CONTEXT.length) throw new Error("计划日历日期列超过工作表容量，请缩短期间");
  return Array.from({ length: count }, (_, i) => {
    const date = new Date(first + i * dayLength);
    const key = date.toISOString().slice(0, 10);
    return { key, title: `${key} 周${WEEKDAYS[date.getUTCDay()]}` };
  });
}

function calendarContext(index: DeliveryIndex, row: DeliveryRemainderRow): ReportCell[] {
  const batch = index.row("column_batches", row.columnBatchId);
  return [label(index, "projects", row.projectId), label(index, "agreements", row.agreementId), label(index, "packages", row.packageId),
    textValue(batch?.values.label) ?? row.columnBatchId, textValue(batch?.values.group_id),
    label(index, "materials", row.materialId), row.unit, KIND_LABEL[row.kind], PURPOSE_LABEL[row.purpose]];
}

export function buildDeliveryCalendarReport(rows: DeliveryRows, selection: ReportSelection): ReportDataset {
  const projection = computeDeliveryRemainder(rows, selection);
  const index = deliveryIndex(rows);
  const days = calendarDays(selection.from, selection.to);
  const groups = new Map<string, { representative: DeliveryRemainderRow; dates: Map<string, DeliveryRemainderRow[]> }>();
  const unscheduled: ReportRow[] = [];
  for (const row of projection.rows) {
    if (row.date === null) {
      unscheduled.push({ cells: [...calendarContext(index, row), { number: row.quantity }], sources: row.sources });
      continue;
    }
    const batchGroup = textValue(index.row("column_batches", row.columnBatchId)?.values.group_id);
    const key = JSON.stringify([row.projectId, row.agreementId, row.packageId, row.columnBatchId, batchGroup, row.materialId, row.unit, row.kind, row.purpose]);
    let group = groups.get(key);
    if (!group) {
      group = { representative: row, dates: new Map() };
      groups.set(key, group);
    }
    const day = group.dates.get(row.date) ?? [];
    day.push(row);
    group.dates.set(row.date, day);
  }

  const columns = [...CALENDAR_CONTEXT, ...days.map(day => day.title)];
  const byProject = new Map<string | null, ReportRow[]>();
  for (const [, group] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    const project = group.representative.projectId;
    const entries = byProject.get(project) ?? [];
    entries.push({
      cells: [...calendarContext(index, group.representative), ...days.map(day => {
        const matches = group.dates.get(day.key);
        return matches ? { number: sumDecimalStrings(matches.map(row => row.quantity)) } : null;
      })],
      sources: distinctSources([...group.dates.values()].flatMap(entries => entries.flatMap(row => row.sources))),
    });
    byProject.set(project, entries);
  }
  const sections: ReportSection[] = [...byProject].map(([project, reportRows]) =>
    ({ title: label(index, "projects", project) ?? "项目待补", columns, repeatColumns: CALENDAR_CONTEXT.length, rows: reportRows }));
  if (!sections.length) sections.push({ title: "日历明细", columns, repeatColumns: CALENDAR_CONTEXT.length, rows: [] });
  if (unscheduled.length) sections.push({ title: "未排期", columns: [...CALENDAR_CONTEXT, "数量"], rows: unscheduled });
  return dataset("T03", "交付计划日历", selection,
    [...scopedMetadata(index, selection), planMetadata(index, projection.planVersionIds)], sections, projection.issues,
    ["日历显示截至日待发量。日列取所选计划份额的计划发货日期。"]);
}

const MISSING_SHIPPING = { address: "待补", contact: "待补", phone: "待补", sources: [] as ReportSource[] };

function shippingDetails(index: DeliveryIndex, selection: ReportSelection) {
  if (!selection.packageId || !selection.shippingAddressId) return null;
  const bindings = index.bindings.get(selection.packageId) ?? [];
  if (bindings.length !== 1) return null;
  const agreementId = textValue(bindings[0].values.agreement);
  const customer = textValue(index.row("agreements", agreementId)?.values.customer);
  const address = index.row("addresses", selection.shippingAddressId);
  if (!customer || !address || customer !== address.values.party) return null;
  const detail = textValue(address.values.detail);
  return {
    customer,
    contact: textValue(address.values.contact) ?? "待补",
    address: detail ? [textValue(address.values.region), detail].filter(Boolean).join(" ") : "待补",
    phone: textValue(address.values.phone) ?? "待补",
    sources: index.sources(["addresses", address.id], ["package_agreement_bindings", bindings[0].id], ["agreements", agreementId]),
  };
}

export function buildDispatchListReport(rows: DeliveryRows, selection: ReportSelection): ReportDataset {
  const projection = computeDeliveryRemainder(rows, selection);
  const index = deliveryIndex(rows);
  const chosenShipping = shippingDetails(index, selection);
  const issues = new Set(projection.issues);
  const groups = new Map<string, ReportRow[]>();
  const columns = ["包件", "列/批", "计划发货日期", "收货人", "地址", "电话", "备注"];
  for (const row of projection.rows) {
    const agreementCustomer = textValue(index.row("agreements", row.agreementId)?.values.customer);
    const shipping = chosenShipping && (row.agreementId === null || chosenShipping.customer === agreementCustomer)
      ? chosenShipping : MISSING_SHIPPING;
    if (shipping.contact === "待补" || shipping.address === "待补" || shipping.phone === "待补")
      issues.add("收货资料待补，请选择本次包件当前绑定客户的地址，并核对收货人、地址和电话");
    const pkg = label(index, "packages", row.packageId) ?? "待补";
    const batch = index.row("column_batches", row.columnBatchId);
    const note = [KIND_LABEL[row.kind], label(index, "materials", row.materialId), `${row.quantity} ${row.unit}`, PURPOSE_LABEL[row.purpose]];
    const document = index.row("delivery_documents", row.deliveryDocumentId);
    const docNo = textValue(document?.values.document_no);
    if (docNo) note.push(`指令 ${docNo}`);
    if (row.date === null) note.push("日期待补");
    const section = `${row.date === null ? "未排期" : row.date.slice(0, 7)} · ${shipping.address === "待补" ? "收货地点待补" : shipping.address}`;
    const detail = groups.get(section) ?? [];
    detail.push({
      cells: [pkg, textValue(batch?.values.label) ?? row.columnBatchId, row.date ?? "待补",
        shipping.contact, shipping.address, shipping.phone, note.filter(Boolean).join(" · ")],
      sources: distinctSources([...row.sources, ...shipping.sources]),
    });
    groups.set(section, detail);
  }
  const sections: ReportSection[] = [...groups].map(([title, reportRows]) => ({ title, columns, rows: reportRows }));
  return dataset("T04", "计划发货清单", selection,
    [...scopedMetadata(index, selection), planMetadata(index, projection.planVersionIds)],
    sections.length ? sections : [{ title: "待发明细", columns, rows: [] }], [...issues],
    ["数量按计划份额或指令剩余来源列示。计划发货日期取对应计划份额。"]);
}
