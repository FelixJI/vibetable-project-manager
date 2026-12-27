import type { TransactionPlan } from "@vibetable/plugin-sdk";
import type { Authority, AuthorityRow } from "../authority.ts";
import { MODEL_DECLARATION, TRANSACTIONS_DECLARATION } from "../domain/binding.ts";
import { readReportWorkspace } from "../workspace.ts";

// 固定宿主 transactionrules.ValidateGuards 对所有命中的注册合计前后两次镜像。
// 本插件只能估算自己声明的字段，不能观察其它有效注册、锁定并发写入或预留容量。
const MAX_ROWS = 10_000;
const MAX_BYTES = 1 << 20;
const encoder = new TextEncoder();
const hostSize = (value: unknown) =>
  encoder.encode(JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, "\\u0000")).length;

function identifiers(value: unknown): string[] {
  if (typeof value === "string") return [value];
  return value && typeof value === "object" ? Object.values(value).flatMap(identifiers) : [];
}

// 宿主只读取规则和十进制声明引用的字段。取同一声明中出现的实体和字段名的组合，
// 不解释计算公式或关系路径。同名字段可能多估，不把未用备注、附件或反向列表全部计入。
const terms = [...TRANSACTIONS_DECLARATION.rules, ...TRANSACTIONS_DECLARATION.decimals]
  .map(item => new Set(identifiers(item)));
const projection = MODEL_DECLARATION.entities.map(({ key, fields }) => ({
  key, fields: fields.filter(field => terms.some(item => item.has(key) && item.has(field.key))),
}));

export function checkFreezeCapacity(rows: Readonly<Record<string, readonly AuthorityRow[]>>, plan: TransactionPlan): void {
  let bytes = 2, count = 0;
  // {"表名":{"记录号":{...}}}。按表和行各预留一个逗号，包括最后一项。
  const record = (id: string, values: object): void => {
    count++;
    bytes += hostSize(id) + 2 + hostSize(values);
  };
  for (const { key, fields } of projection) {
    if (!Array.isArray(rows[key])) throw new Error("缺少签发容量核对所需的数据，请刷新后再试。");
    bytes += hostSize(key) + 4;
    for (const row of rows[key]) {
      const values: Record<string, unknown> = {};
      for (const field of fields) {
        const value = row.values[field.key] ?? null;
        // 在 Authority 解码日历日期时已去掉宿主 UTC 零点后缀。
        values[field.key] = field.type === "date" && typeof value === "string" ? value + " 00:00:00.000Z" : value;
      }
      record(row.id, values);
    }
  }
  // 只测算长度。头与分段各分配一个 15 字符宿主 ID，分段引用同一头。
  const id = "x".repeat(15);
  for (const operation of plan.operations) {
    if (operation.kind !== "create" || !["report_editions", "report_parts"].includes(operation.entity))
      throw new Error("冻结计划包含未识别的写入，无法核对容量。");
    const entry = operation.values;
    record(id, operation.entity === "report_parts" ? { ...entry, edition: id } : { ...entry, cutoff: String(entry.cutoff) + " 00:00:00.000Z" });
  }
  // 不只检查本次能否写入。下一笔即使没有净增长，也须再次读到签发后的两份数据。
  if (count * 2 >= MAX_ROWS || bytes * 2 >= MAX_BYTES) {
    throw new Error(`签发后可能无法继续建档或办理交付。按本插件可见数据保守估算，后续写入需核对约 ${count * 2} 行、${Math.ceil(bytes * 2 / 1024)} KiB，宿主上限为 ${MAX_ROWS} 行、1024 KiB。本次未发起冻结。如生成的文件仍可用，请先保存当前文件，再缩小报表范围重试。历史版本也占容量，仍不足时请联系工作区管理员。`);
  }
}

export function isFreezePlan(plan: TransactionPlan): boolean {
  return plan.operations.some(op => op.entity === "report_editions" || op.entity === "report_parts");
}

export async function checkFreezeWorkspace(authority: Authority, plan: TransactionPlan): Promise<void> {
  const snapshot = await readReportWorkspace(authority, projection.map(entity => entity.key));
  checkFreezeCapacity(snapshot.rows, plan);
}
