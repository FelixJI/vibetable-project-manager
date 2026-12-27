import type { TransactionPlan } from "@vibetable/plugin-sdk";
import { calendarDate } from "../domain/dates.ts";
import { transaction } from "../delivery-writes.ts";
import { decodeEditionPayload, encodeEditionPayload } from "./edition-encoding.ts";
import type { ReportDataset } from "./dataset.ts";
import type { ReportSelection } from "./selection.ts";
import type { SourceRevision } from "../workspace.ts";

export interface ReportEdition {
  readonly dataset: ReportDataset;
  readonly selection: ReportSelection;
  readonly revisions: Readonly<Record<string, SourceRevision>>;
}

const partSize = 1000;
const maxParts = 999; // 单次事务最多 1000 项，冻结头占一项。
const transactionBytes = 1024 * 1024;
const capacityMessage = "冻结版本超过宿主单次事务容量，请缩小期间或包件范围，或保存当前文件";

// 单个文本字段受宿主限制。逐字符分段，补充平面字符不会跨段。
function splitText(value: string) {
  const parts: string[] = [];
  let part = "";
  for (const char of value) {
    if (part.length + char.length > partSize) { parts.push(part); part = ""; }
    part += char;
  }
  if (part) parts.push(part);
  return parts;
}

/** 头与全部分段在同一宿主事务冻结。附件保存/归档分别取得各自回执。 */
export async function freezeEdition(edition: ReportEdition, artifactId: string) {
  const { dataset, selection } = edition;
  if (!dataset.dataVersion || selection.dataVersion !== dataset.dataVersion || !artifactId.trim())
    throw new Error("冻结需要当前数据版本和产物标识");
  if (dataset.issues.length) throw new Error("当前为缺项草稿，请补齐后冻结正式版本");
  const payload = await encodeEditionPayload(JSON.stringify(edition), partSize * maxParts);
  if (payload.length > partSize * maxParts) throw new Error(capacityMessage);
  const parts = splitText(payload);
  if (parts.length > maxParts) throw new Error(capacityMessage);
  const result = transaction([
    { kind: "create", entity: "report_editions", tempId: "edition", values: {
      state: "frozen", template: dataset.template, template_version: dataset.templateVersion, data_version: dataset.dataVersion,
      title: dataset.title, cutoff: selection.asOf, artifact_id: artifactId, part_count: parts.length
    } },
    ...parts.map((payload, index) => ({
      kind: "create" as const, entity: "report_parts", tempId: "part_" + index,
      values: { edition: { entity: "report_editions", tempId: "edition" }, position: index + 1, payload }
    }))
  ]);
  if (new TextEncoder().encode(JSON.stringify({ plan: result })).length > transactionBytes)
    throw new Error(capacityMessage);
  return result;
}

function validDataset(value: unknown): value is ReportDataset {
  if (!value || typeof value !== "object") return false;
  const data = value as Partial<ReportDataset>;
  const strings = (list: unknown) => Array.isArray(list) && list.every(item => typeof item === "string");
  if (data.schemaVersion !== 1 || !/^T0[1-6]$/.test(data.template ?? "") || typeof data.title !== "string" || typeof data.templateVersion !== "string"
    || typeof data.dataVersion !== "string" || !strings(data.issues) || !strings(data.notes) || !strings(data.signatures)
    || !Array.isArray(data.metadata) || !data.metadata.every(pair => Array.isArray(pair) && pair.length === 2 && strings(pair))
    || !Array.isArray(data.sections) || !data.sections.length) return false;
  return data.sections.every(section => section && typeof section.title === "string" && strings(section.columns) && section.columns.length
    && Array.isArray(section.rows) && (section.totals === undefined || Array.isArray(section.totals))
    && [...section.rows, ...(section.totals ?? [])].every(row => row && Array.isArray(row.cells) && row.cells.length === section.columns.length
      && row.cells.every((cell: unknown) => cell === null || typeof cell === "string" || (typeof cell === "object" && typeof (cell as {number?: unknown}).number === "string"))
      && Array.isArray(row.sources) && row.sources.every((source: Record<string, unknown>) => source && [source.entity, source.id, source.digest].every(field => typeof field === "string"))));
}

function validRevisions(value: unknown): value is ReportEdition["revisions"] {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.values(value).every((item: Partial<SourceRevision> | null) => item
    && typeof item.collection === "string" && typeof item.schemaRevision === "string" && Number.isSafeInteger(item.dataRevision));
}

type EditionRow = { readonly id: string; readonly values: Readonly<Record<string, unknown>> };

export async function readEdition(head: EditionRow, parts: readonly EditionRow[]): Promise<ReportEdition> {
  const count = head.values.part_count;
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 1 || count > maxParts)
    throw new Error("冻结版本分段数量无效，无法重建预览");
  const selected = parts.filter(row => row.values.edition === head.id).sort((a, b) => Number(a.values.position) - Number(b.values.position));
  if (selected.length !== count || selected.some((row, i) => {
    const payload = row.values.payload;
    return row.values.position !== i + 1 || typeof payload !== "string" || !payload.length || payload.length > partSize;
  })) throw new Error("冻结版本分段不完整，无法重建预览");

  const saved = await decodeEditionPayload(selected.map(row => row.values.payload).join("")) as Partial<ReportEdition> | null;
  if (head.values.state !== "frozen" || !saved || !validDataset(saved.dataset) || !saved.selection || !validRevisions(saved.revisions)
    || typeof saved.selection.from !== "string" || typeof saved.selection.to !== "string"
    || saved.dataset.dataVersion !== head.values.data_version || saved.selection.dataVersion !== saved.dataset.dataVersion
    || saved.selection.asOf !== head.values.cutoff || saved.dataset.template !== head.values.template
    || saved.dataset.templateVersion !== head.values.template_version || saved.dataset.title !== head.values.title)
    throw new Error("冻结数据与签发版本不一致");
  return { dataset: saved.dataset, selection: saved.selection, revisions: saved.revisions };
}


/** 签发计划中的逻辑引用指向同笔事务的临时头；历史读取则使用已持久化的记录号。 */
export async function readPlannedEdition(plan: TransactionPlan): Promise<ReportEdition> {
  const invalid = () => new Error("冻结计划的签发头与分段不完整或不一致");
  const heads = plan.operations.filter(operation => operation.entity === "report_editions");
  const head = heads[0];
  if (heads.length !== 1 || head?.kind !== "create" || !head.tempId
    || typeof head.values.artifact_id !== "string" || !head.values.artifact_id.trim()) throw invalid();
  const partIds = new Set<string>();
  const parts: EditionRow[] = [];
  for (const operation of plan.operations) {
    if (operation === head) continue;
    if (operation.entity !== "report_parts" || operation.kind !== "create" || !operation.tempId || partIds.has(operation.tempId))
      throw invalid();
    const { edition, position, payload } = operation.values;
    if (!edition || typeof edition !== "object" || Array.isArray(edition)
      || !("entity" in edition) || edition.entity !== "report_editions"
      || !("tempId" in edition) || edition.tempId !== head.tempId) throw invalid();
    partIds.add(operation.tempId);
    parts.push({ id: operation.tempId, values: { edition: head.tempId, position, payload } });
  }
  const saved = await readEdition({ id: head.tempId, values: head.values }, parts);
  const { dataset, selection } = saved;
  if (!dataset.dataVersion.trim() || !dataset.templateVersion.trim() || !dataset.title.trim() || dataset.issues.length
    || typeof selection.asOf !== "string" || calendarDate(selection.from) > calendarDate(selection.to)) throw invalid();
  calendarDate(selection.asOf);
  for (const id of [selection.projectId, selection.agreementId, selection.packageId, selection.requestId,
    selection.planVersionId, selection.shippingAddressId]) {
    if (id !== undefined && (typeof id !== "string" || !id.trim())) throw invalid();
  }
  if (selection.deliveryKind !== undefined && selection.deliveryKind !== "instruction" && selection.deliveryKind !== "actual")
    throw invalid();
  if (selection.deliveryDocumentIds !== undefined && (!Array.isArray(selection.deliveryDocumentIds)
    || selection.deliveryDocumentIds.some(id => typeof id !== "string" || !id.trim()))) throw invalid();
  return saved;
}
