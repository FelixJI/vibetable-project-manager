import type { SurfaceModelStatus } from "@vibetable/plugin-sdk";
import { MODEL_DECLARATION } from "./binding.ts";

/** 实体在宿主上的投影：授权表 + 逻辑字段 → 宿主字段 ID 的映射（行读取取值就用这份映射）；fieldIds 是行读取与 data.versions 实际请求的字段 ID（含 id，跳过文件字段）。 */
export interface EntityProjection {
  readonly collection: string;
  /** 逻辑字段 key → 宿主字段 ID；缓存复用判定逐键比较，换列映射即使字段集合相同也不复用。 */
  readonly fields: Readonly<Record<string, string>>;
  readonly fieldIds: readonly string[];
}

/** 行读取与总览版本探针共用的唯一投影来源：同一授权表、同一份逻辑字段 → 字段 ID 映射（含 id，跳过文件字段，缺绑定即报错）。
 *  data.versions 携带的就是这份投影，因此版本向量证明的授权范围与 Authority.rows 实际读取严格同源。 */
export function entityProjection(model: SurfaceModelStatus | null, entity: string): EntityProjection {
  if (model?.status !== "completed") throw new Error("模型未完整绑定");
  const definition = MODEL_DECLARATION.entities.find(item => item.key === entity);
  const binding = model.bindings[entity];
  if (!definition || !binding) throw new Error(`缺少实体绑定：${entity}`);
  const fields: Record<string, string> = { id: "id" };
  const fieldIds: string[] = ["id"];
  for (const field of definition.fields) {
    if (field.type === "file") continue;
    const id = binding.fields[field.key];
    if (!id) throw new Error(`缺少字段绑定：${entity}.${field.key}`);
    fields[field.key] = id;
    fieldIds.push(id);
  }
  return Object.freeze({ collection: binding.tableId, fields: Object.freeze(fields), fieldIds: Object.freeze(fieldIds) });
}
