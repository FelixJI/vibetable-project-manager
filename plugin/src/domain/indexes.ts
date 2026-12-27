/** 为本次读取建立索引。保留来源顺序，缺少归属的行不进入分组。 */
export function groupBy<T, K>(rows: readonly T[], keyOf: (row: T) => K | null): Map<K, T[]> {
  const groups = new Map<K, T[]>();
  for (const row of rows) {
    const key = keyOf(row);
    if (key === null) continue;
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return groups;
}

/** 宿主分页以记录为序。单据行和分摊来源须按各自业务顺序还原，尤其是等权分摊的尾差归属。 */
export function groupByOrder<T extends { readonly order: number }, K>(rows: readonly T[], keyOf: (row: T) => K): Map<K, T[]> {
  const groups = groupBy(rows, keyOf);
  for (const group of groups.values()) group.sort((a, b) => a.order - b.order);
  return groups;
}

export function byId<T extends { readonly id: string }>(rows: readonly T[]): Map<string, T> {
  return new Map(rows.map(row => [row.id, row]));
}
