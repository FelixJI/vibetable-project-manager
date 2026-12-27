import type { AuthorityRow } from "../authority.ts";
import { invoiceFactsFromRows, invoiceIds, type InvoiceRows } from "../invoice-writes.ts";
import { buildInvoiceNoticeDataset } from "../domain/invoice-notice.ts";
import { invoiceAllocationScope, invoiceEffects } from "../domain/invoice.ts";
import { formatScaled, parseDecimal, toScaled } from "../domain/decimal.ts";
import { formatAmountMinor } from "../domain/money.ts";
import { stageAmountText } from "../domain/terms.ts";
import type { ReportCell, ReportDataset, ReportRow, ReportSource } from "./dataset.ts";
import { cnyAmountInWords } from "./money-words.ts";
import type { ReportSelection } from "./selection.ts";

const ref = (entity: string, row: AuthorityRow): ReportSource => ({ entity, id: row.id, digest: row.digest });
const numeric = (value: string | null | undefined): ReportCell => value == null ? null : { number: value };
const money = (value: string | null, currency: string) => numeric(value === null ? null : formatAmountMinor(BigInt(value), currency));
function find(rows: InvoiceRows, entity: string, id: unknown) { return rows[entity]?.find(row => row.id === id); }
function label(row: AuthorityRow | undefined) {
  return row ? [row.values.code, row.values.name].filter(Boolean).join(" · ") || row.id : "待补";
}
function inPeriod(date: string, selection: ReportSelection) { return date >= selection.from && date <= selection.to && date <= selection.asOf; }

export function buildInvoiceNoticeReport(rows: InvoiceRows, selection: ReportSelection): ReportDataset {
  const header = find(rows, "invoice_requests", selection.requestId);
  if (!header) throw new Error("请选择一份已保存的开票申请");
  const facts = invoiceFactsFromRows(rows);
  const request = facts.requests.find(item => item.id === invoiceIds.request(header.id))!;
  const lines = facts.requestLines.filter(line => line.requestId === request.id).sort((a, b) => a.order - b.order);
  const physical = (rows.invoice_request_lines ?? []).filter(row => row.values.request === header.id);
  const byLine = new Map(physical.map(row => [invoiceIds.requestLine(row.id), row]));
  const lineIds = new Set(physical.map(row => row.id));
  const sources = (rows.invoice_request_sources ?? []).filter(row => lineIds.has(String(row.values.request_line)));
  const scope = (key: string, selected?: string) => !selected ||
    (header.values[key] ? header.values[key] === selected : sources.length > 0 && sources.every(source => source.values[key] === selected));
  if (!inPeriod(request.date, selection) || !scope("project", selection.projectId) || !scope("package", selection.packageId) || !scope("agreement", selection.agreementId))
    throw new Error("所选范围不能包含整份原申请，请调整筛选范围");
  const notice = buildInvoiceNoticeDataset(lines.filter(line => line.basis === "quantity").map(line => ({
    id: line.id, order: line.order, materialName: line.materialName, customerMaterialCode: line.customerMaterialCode, unit: line.materialUnit,
    currency: line.currency, quantity: line.quantity!, ...line.priceSnapshot,
    netAmount: line.expectedNetAmount, taxAmount: line.expectedTaxAmount, grossAmount: line.expectedGrossAmount
  })), lines.some(line => line.basis === "amount" && line.priceSnapshot.taxBasis === "inclusive"));
  const basis = notice.taxBasis ?? (lines.some(line => line.priceSnapshot.taxBasis === "inclusive") ? "inclusive" : "exclusive");
  const issues: string[] = [];
  if (request.status === "draft") issues.push("原申请为草稿");
  if (request.status === "cancelled") issues.push("原申请已取消");
  if (!request.customerCode) issues.push("客户编码快照待补");
  if (!lines.length) issues.push("申请没有明细行");
  let sum: bigint | null = 0n;
  const table = lines.map(line => {
    const projected = notice.rows.find(item => item.id === line.id);
    const original = byLine.get(line.id)!;
    const amount = basis === "inclusive" ? line.expectedGrossAmount : line.expectedNetAmount;
    if (sum !== null) sum = amount === null ? null : sum + BigInt(amount);
    for (const issue of projected?.issues ?? []) issues.push(`第${line.order}行：${issue.detail}`);
    if (!projected && amount === null) issues.push(`第${line.order}行金额待补`);
    if (!projected && line.priceSnapshot.taxRate == null) issues.push(`第${line.order}行税率待补`);
    return { cells: [{ number: String(line.order) }, line.materialName, projected?.spec ?? line.customerMaterialCode,
      line.basis === "amount" ? "仅金额" : line.materialUnit, line.basis === "amount" ? "" : numeric(line.quantity),
      line.basis === "amount" ? "" : numeric(projected?.displayUnitPrice), money(amount, request.currency), line.priceSnapshot.taxRate ?? "待补"],
      sources: [ref("invoice_requests", header), ref("invoice_request_lines", original),
        ...sources.filter(source => source.values.request_line === original.id).map(row => ref("invoice_request_sources", row))] };
  });
  const agreement = find(rows, "agreements", header.values.agreement);
  const project = find(rows, "projects", header.values.project);
  const customer = find(rows, "parties", agreement?.values.customer ?? project?.values.customer);
  if (!customer) issues.push("购方资料待补，请核对本申请关联的合同或项目");
  const tax = basis === "inclusive" ? "含税" : "无税";
  const total = sum === null ? null : String(sum);
  return { template: "T01", schemaVersion: 1, templateVersion: "T01-v1", dataVersion: selection.dataVersion, title: "开票通知单",
    metadata: [["申请单号", request.requestNo], ["申请日期", request.date], ["方向", request.direction === "red" ? "红字" : "蓝字"], ["申请状态", request.status],
      ["合同", label(agreement)], ["购方", label(customer)], ["客户编码快照", request.customerCode ?? "待补"], ["币种", request.currency]],
    sections: [{ title: "通知明细", columns: ["序号","物料","规格型号（客户物料码）","单位","数量",`单价（${tax}）`,`金额（${tax}）`,"税率（小数）"],
      rows: table, totals: [{ cells: ["合计","","","","","",money(total, request.currency),""], sources: [] }] }],
    issues, notes: [`全单采用${tax}口径；金额逐行汇总。`, ...(request.currency === "CNY" ? ["人民币大写：" + cnyAmountInWords(total)] : [])], signatures: ["制单", "复核"] };
}

export function buildPackageInvoiceReport(rows: InvoiceRows, selection: ReportSelection): ReportDataset {
  const facts = invoiceFactsFromRows(rows), effects = invoiceEffects(facts);
  const totals = new Map<string, { pkg: string | null; currency: string; net: bigint; tax: bigint; gross: bigint; sources: ReportSource[] }>();
  const details: ReportRow[] = [], unallocated: ReportRow[] = [], warranty: ReportRow[] = [];
  const issues: string[] = [];
  const includedPackages = new Set<string>();
  const physicalLine = new Map<string, AuthorityRow>((rows.actual_invoice_lines ?? []).map(row => [invoiceIds.actualLine(row.id), row]));
  const physicalInvoice = new Map<string, AuthorityRow>((rows.actual_invoices ?? []).map(row => [invoiceIds.invoice(row.id), row]));
  const physicalAllocation = new Map((rows.invoice_allocations ?? []).map(row => [invoiceIds.allocation(row.id), row]));
  const matches = (project: unknown, pkg: unknown, agreement: unknown) => (!selection.projectId || project === selection.projectId) &&
    (!selection.packageId || pkg === selection.packageId) && (!selection.agreementId || agreement === selection.agreementId);
  const packageKey = new Map((rows.packages ?? []).map(row => [invoiceIds.package(row.id), row.id]));
  const projectKey = new Map((rows.projects ?? []).map(row => [invoiceIds.project(row.id), row.id]));
  for (const line of effects.lines) {
    const face = physicalLine.get(line.lineId)!, invoice = physicalInvoice.get(line.invoiceId)!;
    const date = String(invoice.values.date);
    if (!inPeriod(date, selection)) continue;
    const currency = String(invoice.values.currency), direction = line.direction === "red" ? "红字" : "蓝字";
    const faceSources = [ref("actual_invoices", invoice), ref("actual_invoice_lines", face)];
    for (const allocation of facts.allocations.filter(item => item.lineId === line.lineId)) {
      const scope = invoiceAllocationScope(facts, allocation);
      const pkg = scope.packageId ? packageKey.get(scope.packageId) ?? null : null;
      const project = scope.projectId ? projectKey.get(scope.projectId) ?? null : null;
      const original = physicalAllocation.get(allocation.id)!;
      const anchor = facts.allocations.find(item => item.id === allocation.originalBlueAllocationId);
      const agreement = original.values.agreement ?? (anchor && physicalAllocation.get(anchor.id)?.values.agreement) ?? invoice.values.agreement;
      if (!matches(project, pkg, agreement)) continue;
      if (pkg) includedPackages.add(pkg);
      const sources = [...faceSources, ref("invoice_allocations", original)];
      if (anchor) sources.push(ref("invoice_allocations", physicalAllocation.get(anchor.id)!));
      const key = JSON.stringify([pkg, currency]);
      const group = totals.get(key) ?? { pkg, currency, net: 0n, tax: 0n, gross: 0n, sources: [] };
      group.net += BigInt(allocation.netAmount); group.tax += BigInt(allocation.taxAmount); group.gross += BigInt(allocation.grossAmount);
      group.sources.push(...sources); totals.set(key, group);
      const blue = anchor && physicalAllocation.get(anchor.id);
      const source = find(rows, "invoice_request_sources", original.values.application_source ?? blue?.values.application_source);
      const plan = find(rows, "invoice_plan_items", original.values.plan_item ?? blue?.values.plan_item ?? source?.values.plan_item);
      const logical = find(rows, "invoice_plan_logical_items", plan?.values.logical_item);
      const batch = find(rows, "column_batches", original.values.column_batch ?? blue?.values.column_batch ?? source?.values.column_batch ?? logical?.values.column_batch);
      if (batch) sources.push(ref("column_batches", batch));
      details.push({ cells: [pkg ? label(find(rows,"packages",pkg)) : "未归属包件", String(invoice.values.invoice_no), date, direction,
        String(face.values.face_name), batch ? String(batch.values.label) : "待核对", String(face.values.face_unit ?? "单位未知"), numeric(allocation.quantityEffect), currency,
        money(allocation.netAmount,currency),money(allocation.taxAmount,currency),money(allocation.grossAmount,currency)], sources });
    }
    const headerPkg = invoice.values.package;
    const headerProject = find(rows,"packages",headerPkg)?.values.project ?? null;
    if (matches(headerProject, headerPkg, invoice.values.agreement) &&
      [line.remainingNetAmount,line.remainingTaxAmount,line.remainingGrossAmount,line.remainingQuantityEffect].some(value => /[1-9]/.test(value)))
      unallocated.push({ cells: [String(invoice.values.invoice_no), date, direction, String(face.values.face_name), currency, money(line.remainingNetAmount,currency),
        money(line.remainingTaxAmount,currency),money(line.remainingGrossAmount,currency), "待核对归属",
        numeric(line.remainingQuantityEffect),String(face.values.face_unit ?? "单位未知")], sources: faceSources });
  }
  if (selection.packageId) includedPackages.add(selection.packageId);
  for (const pkg of includedPackages) {
    const selected = selection.warrantyTerms?.[pkg];
    const table = selected?.kind === "special" ? "special_terms" : "standard_terms";
    const terms = selected && find(rows,table,selected.id);
    if (terms && terms.values.package !== pkg) throw new Error("质保条款与所选包件不一致");
    const stages = table === "special_terms" ? "special_stages" : "standard_stages";
    const stage = terms && rows[stages]?.find(row => row.values.terms === terms.id && row.values.name === "warranty");
    const base = table === "standard_terms" ? terms?.values.base_amount : stage?.values.base_amount;
    const percent = stage?.values.ratio;
    let amount: string | null = null;
    if (typeof percent === "string" && typeof base === "string") {
      const ratio = toScaled(parseDecimal(percent,{maxScale:2}));
      amount = stageAmountText(base,formatScaled({value:ratio.value,scale:ratio.scale+2}));
    }
    const version = terms ? [table === "standard_terms" ? "普通条款" : "特殊条款", terms.values.note, terms.id].filter(Boolean).join(" · ") : "待选择条款版本";
    if (!terms || !stage || amount === null)
      issues.push(`${label(find(rows,"packages",pkg))} 的名义质保金额待核对，请选择有完整依据的条款版本`);
    warranty.push({ cells: [label(find(rows,"packages",pkg)), version, String(terms?.values.currency ?? "待补"),
      numeric(typeof percent === "string" ? percent : null),numeric(amount), stage ? (stage.values.bank_guarantee === true ? "约定替代" : "未约定替代") : "待补"],
      sources: terms && stage ? [ref(table,terms),ref(stages,stage)] : [] });
  }
  return { schemaVersion:1, template:"T05", templateVersion:"T05-v1", dataVersion:selection.dataVersion, title:"包件开票记录汇总",
    metadata:[["票据期间",selection.from+" 至 "+selection.to],["截止",selection.asOf]],issues,
    sections:[
      {title:"按包件及币种汇总",columns:["包件","币种","无税金额","税额","含税金额"],rows:[...totals.values()].map(g=>({
        cells:[g.pkg ? label(find(rows,"packages",g.pkg)) : "未归属包件",g.currency,money(String(g.net),g.currency),money(String(g.tax),g.currency),money(String(g.gross),g.currency)],sources:g.sources}))},
      {title:"原票与归属明细",columns:["包件","原票号","票日","方向","原票物料","列批范围","原票单位","数量效果","币种","无税","税额","含税"],rows:details},
      {title:"票面未分配",columns:["原票号","票日","方向","原票物料","币种","无税差额","税额差额","含税差额","备注","未分配数量效果","原票单位"],rows:unallocated},
      {title:"名义质保约定",columns:["包件","条款版本","币种","比例（%）","名义质保金","保函"],rows:warranty}],
    notes:["开票金额来自所列实际蓝红票的归属。名义质保金与保函约定独立展示。","未分配余量无包件归属；按包件筛选时仅显示票头已指明该包件的待核对金额。"],signatures:[] };
}
