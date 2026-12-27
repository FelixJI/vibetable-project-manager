/** 显示值在业务投影中一次确定，预览、XLSX 与月度冻结共用。 */
export type TemplateCode = "T01" | "T02" | "T03" | "T04" | "T05" | "T06";

export interface ReportSource {
  readonly entity: string;
  readonly id: string;
  readonly digest: string;
}

/** number 为十进制文本；无法无损写入电子表格数值时保留精确文本。 */
export type ReportCell = string | null | { readonly number: string };

export interface ReportRow {
  readonly cells: readonly ReportCell[];
  readonly sources: readonly ReportSource[];
}

export interface ReportSection {
  readonly title: string;
  readonly columns: readonly string[];
  /** 宽幅日历每一横向打印页重复左侧的项目、包件等标识列。 */
  readonly repeatColumns?: number;
  readonly rows: readonly ReportRow[];
  readonly totals?: readonly ReportRow[];
}

export interface ReportDataset {
  readonly schemaVersion: 1;
  readonly template: TemplateCode;
  readonly title: string;
  readonly templateVersion: string;
  readonly dataVersion: string;
  readonly metadata: readonly (readonly [string, string])[];
  readonly issues: readonly string[];
  readonly sections: readonly ReportSection[];
  readonly notes: readonly string[];
  readonly signatures: readonly string[];
}

const META_LABELS: Readonly<Record<string, string>> = {
  profileId: "预算版本标识", profileState: "预算版本状态", versionKey: "版本号", label: "版本说明", salesBasis: "销售依据",
  taxBasis: "税口径", currency: "币种", displayUnit: "金额单位", month: "月份", cutoff: "配置截止日", range: "期间",
  selectionAsOf: "选择截止日", asOfUsed: "计算采用日", profileSaved: "预算配置保存状态",
  dataVersion: "数据版本", rulesVersion: "预算规则版本", deliveryPlanVersion: "交付计划版本", invoicePlanVersion: "开票计划版本", draft: "缺项草稿",
};
const META_VALUES: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  salesBasis: { deliveryForecast: "交付预测", invoiceForecast: "开票预测", manualEstimate: "期间销售预计" },
  taxBasis: { inclusive: "含税", exclusive: "无税" },
  displayUnit: { major: "币种主单位", minor: "币种最小单位" },
  profileState: { frozen: "已确认", draft: "草稿" },
  profileSaved: { true: "已保存", false: "未保存" },
  deliveryPlanVersion: { current: "当前有效版本", "n/a": "不适用" },
  invoicePlanVersion: { current: "当前有效版本", "n/a": "不适用" },
  申请状态: { draft: "草稿", confirmed: "已确认", closed: "已关闭", cancelled: "已取消" },
  draft: { true: "是", false: "否" },
};

export function displayMetadata([key, raw]: readonly [string, string]): readonly [string, string] {
  return [META_LABELS[key] ?? key, META_VALUES[key]?.[raw] ?? (raw === "null" ? "待确认" : raw)];
}
