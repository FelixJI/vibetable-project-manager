import type { AuthorityRow } from "./authority.ts";
import { MODEL_DECLARATION, TRANSACTIONS_DECLARATION } from "./domain/binding.ts";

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

export const ruleSources = projection.map(entity => entity.key);
export const newRecordId = "x".repeat(15);
type Rows = Readonly<Record<string, readonly AuthorityRow[]>>;

// 固定声明 v8 的 Registration.Read 对 materials 只投影 material_code_unique 的 code。
// package_materials 等反向字段只是同名实体。声明变化时回到原来的保守投影，签发始终用原口径。
const materialFields = MODEL_DECLARATION.version === 6 && TRANSACTIONS_DECLARATION.version === 8
  ? [{key:"code", type:"text"}] : undefined;

export function ruleCapacity(rows: Rows, purpose: "签发" | "物料清单", additions: readonly Record<string, unknown>[]): string {
  let bytes = 2, count = 0;
  // {"表名":{"记录号":{...}}}。按表和行各预留一个逗号，包括最后一项。
  const record = (id: string, values: object): void => {
    count++;
    bytes += hostSize(id) + 2 + hostSize(values);
  };
  for (const { key, fields: original } of projection) {
    if (!Array.isArray(rows[key])) throw new Error(`缺少${purpose}容量核对所需的数据，请刷新后再试。`);
    const materials = key === "materials" && purpose === "物料清单";
    const fields = materials && materialFields ? materialFields : original;
    const entries = materials ? [...rows[key], ...additions.map(values => ({id:newRecordId, values}))] : rows[key];
    bytes += hostSize(key) + 4;
    for (const row of entries) {
      const values: Record<string, unknown> = {};
      for (const field of fields) {
        const value = row.values[field.key] ?? null;
        // 在 Authority 解码日历日期时已去掉宿主 UTC 零点后缀。
        values[field.key] = field.type === "date" && typeof value === "string" ? value + " 00:00:00.000Z" : value;
      }
      record(row.id, values);
    }
  }
  // 签发新增头与分段沿用原来的全部字段，清单新增已与已有物料一并投影。
  if (purpose === "签发") for (const entry of additions) record(newRecordId, entry);
  if (count * 2 < MAX_ROWS && bytes * 2 < MAX_BYTES) return "";
  return `${purpose}后可能无法继续建档或办理交付。按本插件可见数据保守估算，后续写入需核对约 ${count * 2} 行、${Math.ceil(bytes * 2 / 1024)} KiB，宿主上限为 ${MAX_ROWS} 行、1024 KiB。`;
}
