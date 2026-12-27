import type { TransactionPlan } from "@vibetable/plugin-sdk";
import type { Authority, AuthorityRow } from "./authority.ts";
import { materialPlanRows } from "./material-list.ts";
import { ruleCapacity, ruleSources } from "./rule-capacity.ts";
import { readWorkspace, workspaceSourcesChanged } from "./workspace.ts";

export function checkMaterialCapacity(rows: Readonly<Record<string, readonly AuthorityRow[]>>, plan: TransactionPlan): void {
  const additions = materialPlanRows(plan, rows.materials).map(row => row.values);
  const problem = ruleCapacity(rows, "物料清单", additions);
  if (problem) throw new Error(problem + "请核实清单范围或联系工作区管理员核查占用。请勿清理历史或重复提交。");
}

// 遵守本窗口的快照或完整分页选择。复核只在本次操作内复用读到的行，任何版本变化都作废。
export async function readMaterialCapacity(authority: Authority, plan: TransactionPlan) {
  const snapshot = await readWorkspace(authority, ruleSources);
  if (ruleSources.some(key => !snapshot.vectors[key])) throw new Error("未取得完整的容量核对版本，请检查宿主读取能力。");
  checkMaterialCapacity(snapshot.rows, plan);
  const verify = async () => {
    const current = await readWorkspace(authority, ruleSources, snapshot);
    if (workspaceSourcesChanged(snapshot, current, ruleSources)) throw new Error("容量核对期间来源已变化，请重新核对清单。");
  };
  // 快照只保证读取点的一致性。取回各分块期间，宿主仍可能新增记录。
  await verify();
  return verify;
}
