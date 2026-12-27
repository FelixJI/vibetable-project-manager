import type { TransactionPlan } from "@vibetable/plugin-sdk";
import type { Authority, AuthorityRow } from "../authority.ts";
import { newRecordId, ruleCapacity, ruleSources } from "../rule-capacity.ts";
import { readReportWorkspace } from "../workspace.ts";

export function checkFreezeCapacity(rows: Readonly<Record<string, readonly AuthorityRow[]>>, plan: TransactionPlan): void {
  const additions = plan.operations.map(operation => {
    if (operation.kind !== "create" || !["report_editions", "report_parts"].includes(operation.entity))
      throw new Error("冻结计划包含未识别的写入，无法核对容量。");
    const entry = operation.values;
    return operation.entity === "report_parts" ? { ...entry, edition: newRecordId } : { ...entry, cutoff: String(entry.cutoff) + " 00:00:00.000Z" };
  });
  const problem = ruleCapacity(rows, "签发", additions);
  if (problem) throw new Error(problem + "本次未发起冻结。如生成的文件仍可用，请先保存当前文件，再缩小报表范围重试。历史版本也占容量，仍不足时请联系工作区管理员。");
}

export function isFreezePlan(plan: TransactionPlan): boolean {
  return plan.operations.some(op => op.entity === "report_editions" || op.entity === "report_parts");
}

export async function checkFreezeWorkspace(authority: Authority, plan: TransactionPlan): Promise<void> {
  const snapshot = await readReportWorkspace(authority, ruleSources);
  checkFreezeCapacity(snapshot.rows, plan);
}
