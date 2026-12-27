import type { TransactionPreview } from "@vibetable/plugin-sdk";
import { cellText, disclose, renderReportContent } from "./report-view.ts";
import { isFreezePlan } from "./reports/freeze-capacity.ts";
import { displayMetadata } from "./reports/dataset.ts";
import { readPlannedEdition, type ReportEdition } from "./reports/editions.ts";

type Review = { readonly state: "checking" } | { readonly state: "invalid" }
  | { readonly state: "ready"; readonly edition: ReportEdition };

export function pendingReportReview(section: HTMLElement, changed: () => void) {
  const cache = new WeakMap<TransactionPreview, Review>();
  let current: TransactionPreview | null = null;
  let rendered: Review | null = null;

  function update(preview: TransactionPreview | null): Review["state"] | "none" {
    current = preview && isFreezePlan(preview.plan) ? preview : null;
    let review = current ? cache.get(current) : undefined;
    if (current && !review) {
      const original = current;
      review = { state: "checking" };
      cache.set(original, review);
      const complete = (value: Review) => {
        cache.set(original, value);
        if (current === original) changed();
      };
      void readPlannedEdition(original.plan).then(edition => complete({ state: "ready", edition }), () => complete({ state: "invalid" }));
    }
    if (rendered !== (review ?? null)) {
      rendered = review ?? null;
      section.replaceChildren();
      section.hidden = !review;
      if (review?.state === "ready") renderReview(section, review.edition);
      else if (review) {
        const status = section.ownerDocument.createElement("p");
        status.setAttribute("role", "status");
        status.textContent = review.state === "checking" ? "正在读取原请求的待签发报表。"
          : "无法核对待签发报表：原计划的签发头、分段或内容不完整、不一致或无法读取。不能确认保存。可核验保存结果，再刷新预览；确认未提交后也可放弃预览。";
        section.append(status);
      }
    }
    return review?.state ?? "none";
  }

  return { update, canConfirm: (preview: TransactionPreview) => !isFreezePlan(preview.plan) || cache.get(preview)?.state === "ready" };
}

function renderReview(section: HTMLElement, { dataset, selection }: ReportEdition): void {
  const doc = section.ownerDocument;
  const heading = doc.createElement("h4");
  heading.textContent = "待签发核对 · 尚未保存";
  const title = doc.createElement("p");
  title.className = "report-review-title";
  title.textContent = dataset.template + " · " + dataset.title;
  const fields = doc.createElement("dl");
  fields.className = "report-review-fields";
  const add = (label: string, value: string) => {
    const item = doc.createElement("div");
    const name = doc.createElement("dt"), text = doc.createElement("dd");
    name.textContent = label;
    text.textContent = value;
    item.append(name, text);
    fields.append(item);
  };
  add("期间", selection.from + " 至 " + selection.to);
  add("截止日", selection.asOf);
  add("模板版本", dataset.templateVersion);
  add("原数据版本", dataset.dataVersion);
  const metadata = new Map(dataset.metadata.map(displayMetadata));
  if (dataset.template === "T06") {
    const budget = dataset.sections.find(item => item.columns.includes("销售价") && item.columns.includes("材料成本"));
    const total = budget?.totals?.length === 1 ? budget.totals[0] : undefined;
    if (budget && total) for (const label of ["销售价", "材料成本"]) {
      add(label + "合计", cellText(total.cells[budget.columns.indexOf(label)]));
    }
    add("币种", metadata.get("币种") ?? "—");
    add("金额单位", metadata.get("金额单位") ?? "—");
    const version = metadata.get("版本号");
    if (version) add("预算版本", version);
  }
  for (const [label, id] of [["项目", selection.projectId], ["合同", selection.agreementId], ["包件", selection.packageId]] as const) {
    let name = metadata.get(label);
    if (label === "项目" && id && dataset.template === "T06") {
      const projects = dataset.sections.find(item => item.columns.includes(label));
      if (projects?.rows.length === 1) {
        const value = projects.rows[0].cells[projects.columns.indexOf(label)];
        if (typeof value === "string" && value) name = value;
      }
    }
    add(label, name ?? (id ? "原选择标识 " + id : "未按" + label + "筛选"));
  }
  for (const label of ["销售依据", "税口径", "交付计划版本", "开票计划版本", "购方", "方向"]) {
    const value = metadata.get(label);
    if (value && value !== "不适用") add(label, value);
  }
  if (dataset.template === "T04" && selection.shippingAddressId) {
    const locations = new Set<string>();
    for (const section of dataset.sections) {
      const column = section.columns.indexOf("地址");
      if (column < 0) continue;
      for (const row of section.rows) {
        const address = row.cells[column];
        if (typeof address === "string" && address) locations.add(address);
      }
    }
    add("收货地点", locations.size ? [...locations].join("、") : "原选择标识 " + selection.shippingAddressId);
  }
  const request = metadata.get("申请单号");
  if (request || selection.requestId) add("申请单号", request ?? "原选择标识 " + selection.requestId);
  if (selection.deliveryKind) add("单据类别", selection.deliveryKind === "actual" ? "实际发货单" : "发货指令");
  if (selection.deliveryDocumentIds?.length && dataset.template === "T02") {
    const first = dataset.sections.slice(0, 3).map(item => item.title).join("、");
    add("发货单据", first + (dataset.sections.length > 3 ? " 等 " + dataset.sections.length + " 张" : ""));
  }
  const count = dataset.sections.reduce((total, item) => total + item.rows.length, 0);
  add("报表明细", dataset.sections.length + " 个分区 · " + count + " 行");
  section.append(heading, title, fields);
  disclose(section, "查看待签发明细与依据", body => renderReportContent(body, dataset, true));
}
