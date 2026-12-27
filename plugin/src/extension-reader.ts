import type { JsonObject, SurfaceCapabilities } from "@vibetable/plugin-sdk";

export class ExtensionSchemaChanged extends Error {
  constructor() { super("读取期间字段 schema 已变化，请重新选择表与字段后读取"); }
}

/** 两个入口都只发布一次完整读取。选择变化时退出迭代，由 SDK 释放游标。 */
export async function readExtensionValues(
  data: SurfaceCapabilities["data"], collection: string, field: string, schema: string,
  isCurrent: () => boolean,
): Promise<{ items: JsonObject[]; revision: string | null } | null> {
  const items: JsonObject[] = [];
  let revision: string | null = null;
  for await (const page of data.pages({
    contract: "vibetable.plugin-query.v2", collection, fields: field === "id" ? ["id"] : ["id", field], pageSize: 100,
  })) {
    if (!isCurrent()) return null;
    if (page.schemaRevision !== schema) throw new ExtensionSchemaChanged();
    if (!page.complete) throw new Error("宿主返回的投影值未更新（complete=false），请在设置刷新宿主数据后重试");
    if (revision !== null && String(page.dataRevision) !== revision) throw new Error("读取期间来源已变化，请重新读取");
    revision = String(page.dataRevision);
    for (const item of page.items) items.push(item);
  }
  return isCurrent() ? { items, revision } : null;
}
