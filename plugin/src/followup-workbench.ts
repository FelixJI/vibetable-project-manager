import type { AuthorityRow } from "./authority.ts";
import { calendarDate } from "./domain/dates.ts";
import { caseReferenceScopeProblem, followupAgreement, type FollowupBoard, type FollowupCase, type FollowupIssue, type FollowupRows } from "./followup-writes.ts";

export const CASE_DUE_LABELS = {
  overdue: "逾期", today: "当天到期", missing: "待补期限", invalid: "期限无效", future: "未到期",
} as const;
type CaseDue = keyof typeof CASE_DUE_LABELS;
const DUE_ORDER = { overdue: 0, today: 1, missing: 2, invalid: 2, unverified: 2, future: 3, closed: 4 } as const;
const SEVERITY_ORDER = { blocking: 0, warning: 1, info: 2 } as const;

export interface CaseWorkItem {
  readonly item: FollowupCase;
  readonly due: CaseDue | "closed" | "unverified";
  readonly currentProjectId: string | null;
  readonly ownershipProblem: string | null;
  readonly keyProblem: string | null;
  readonly resultProblem: string | null;
}

export function caseWorkItems(board: FollowupBoard, data: FollowupRows): CaseWorkItem[] {
  const packageById = new Map(data.packages?.map(row => [row.id, row]));
  const projectIds = new Set(data.projects?.map(row => row.id));
  return board.cases.map(item => {
    const { caseKey, projectId, packageId } = item.values;
    const rawProject = packageId !== null ? packageById.get(packageId)?.values.project : null;
    const currentProjectId = typeof rawProject === "string" && rawProject ? rawProject : null;
    const moved = projectId !== null && currentProjectId !== null && projectId !== currentProjectId;
    const packageUnverified = packageId !== null && (currentProjectId === null || !projectIds.has(currentProjectId));
    const ownershipProblem = moved ? "归属冲突" : packageUnverified ? "包件当前归属待核验"
      : projectId !== null && !projectIds.has(projectId) ? "原项目待核验" : null;
    const keyProblem = caseKey === null || !item.caseKeyValid ? "案件键无效"
      : board.ambiguousCaseKeys.has(caseKey) ? "案件键重复" : null;
    const resultProblem = item.resultProblem ?? (item.values.result === null ? null
      : item.values.status !== "closed" ? "案件尚无已核实的关闭结果"
      : caseReferenceScopeProblem(data, item.values, item.values.result, "result"));
    return { item, due: dueState(item, board.today), currentProjectId, ownershipProblem, keyProblem, resultProblem };
  });
}

function dueState({ values }: FollowupCase, referenceDay: string): CaseWorkItem["due"] {
  if (values.status === "closed") return "closed";
  if (values.dueDate === null) return "missing";
  try { calendarDate(values.dueDate); } catch { return "invalid"; }
  if (values.status === null) return "unverified";
  return values.dueDate < referenceDay ? "overdue" : values.dueDate === referenceDay ? "today" : "future";
}

export function compareCases(a: CaseWorkItem, b: CaseWorkItem): number {
  const severity = (item: FollowupCase) => item.values.severity === null ? 3 : SEVERITY_ORDER[item.values.severity];
  const date = (item: CaseWorkItem) => item.due === "missing" || item.due === "invalid" ? "" : item.item.values.dueDate ?? "";
  return DUE_ORDER[a.due] - DUE_ORDER[b.due] || severity(a.item) - severity(b.item) || date(a).localeCompare(date(b))
    || (a.item.id < b.item.id ? -1 : a.item.id > b.item.id ? 1 : 0);
}

interface CaseScopeSelection {
  readonly project: string;
  readonly agreement: string;
  readonly pkg: string;
  readonly boundPackages: ReadonlySet<unknown>;
  readonly boundAgreements: ReadonlySet<unknown>;
}

export function caseMatchesScope(workItem: CaseWorkItem, scope: CaseScopeSelection, data: FollowupRows): boolean {
  const { projectId, packageId, source } = workItem.item.values;
  if (scope.pkg) return packageId === scope.pkg;
  if (!scope.project && !scope.agreement) return true;
  const project = projectId ?? workItem.currentProjectId;
  if (scope.project && project !== null && project !== scope.project) return false;
  if (packageId !== null) {
    if (scope.project && project === null) return false;
    return !scope.agreement || scope.boundPackages.has(packageId);
  }
  const agreementId = followupAgreement(data, source);
  if (scope.agreement) return agreementId === scope.agreement;
  return project === scope.project || (agreementId !== null && scope.boundAgreements.has(agreementId));
}

export function assigneeFilter(assignee: string | null): string {
  return assignee === null ? "unassigned" : `person:${assignee}`;
}

export function matchCaseToIssue(issue: FollowupIssue, board: FollowupBoard, byId: ReadonlyMap<string, CaseWorkItem>):
  { readonly item: CaseWorkItem | null; readonly problem: string | null } {
  if (board.ambiguousCaseKeys.has(issue.caseKey)) return { item: null, problem: "案件键重复" };
  const item = board.caseByKey.get(issue.caseKey);
  if (!item) return { item: null, problem: null };
  const workItem = byId.get(item.id);
  const saved = item.values;
  const project = saved.projectId ?? workItem?.currentProjectId ?? null;
  if (!workItem || workItem.ownershipProblem || project !== issue.projectId || saved.packageId !== issue.packageId)
    return { item: null, problem: "原案件归属与提醒不一致" };
  if (saved.category !== issue.category || saved.source?.entity !== issue.source.entity || saved.source.id !== issue.source.id || item.sourceProblem)
    return { item: null, problem: "原案件来源与提醒不一致" };
  return { item: workItem, problem: null };
}

export function caseScopeLabel(row: AuthorityRow | undefined, id: string | null, empty: string): string {
  if (id === null) return empty;
  if (!row) return `${id}（当前未读到）`;
  const label = [row.values.code, row.values.name].filter(value => typeof value === "string" && value.trim()).join(" / ");
  return label ? `${label}（${id}）` : id;
}
