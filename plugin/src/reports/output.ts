import type { SurfaceCapabilities, SurfaceOutput, SurfaceOutputReceipt } from "@vibetable/plugin-sdk";
import type { AuthorityRow } from "../authority.ts";
import type { ReportDataset } from "./dataset.ts";
import { buildReportWorkbook } from "./xlsx.ts";

export const workbookMime = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/** 一个可见工作簿、一次保存请求。结果未知时继续核对原请求。 */
export class ReportOutput {
  private current: SurfaceOutput | undefined;
  private saveId: string | undefined;
  private pendingSave = false;
  private originalId: string | undefined;

  private readonly api: Pick<SurfaceCapabilities, "output" | "mutation">;
  constructor(api: Pick<SurfaceCapabilities, "output" | "mutation">) { this.api = api; }

  get artifactId() { return this.originalId; }
  get waitingForSave() { return this.pendingSave; }

  private replace(output: SurfaceOutput, originalId: string) {
    this.current?.release();
    this.current = output;
    this.originalId = originalId;
    this.saveId = undefined;
    this.pendingSave = false;
  }

  private mayReplace() {
    if (this.pendingSave) throw new Error("保存结果尚待核对，请先查询原保存请求");
  }

  async generate(data: ReportDataset) {
    this.mayReplace();
    const output = await this.api.output.create(buildReportWorkbook(data), {
      suggestedName: data.template + "-" + data.dataVersion.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) + ".xlsx",
      mediaType: workbookMime,
      source: { templateVersion: data.templateVersion, dataVersion: data.dataVersion, purpose: data.issues.length ? "draft" : "issued-copy" }
    });
    this.replace(output, output.outputId);
  }

  async reopen(edition: AuthorityRow) {
    this.mayReplace();
    const artifact = edition.values.artifact_id;
    if (typeof artifact !== "string" || !artifact) throw new Error("签发版本缺少原始产物标识");
    const output = await this.api.output.reopen(artifact);
    if (output.source.dataVersion !== edition.values.data_version || output.source.templateVersion !== edition.values.template_version) {
      output.release();
      throw new Error("归档原件与所选签发版本不一致");
    }
    this.replace(output, artifact);
  }

  private settled(receipt: SurfaceOutputReceipt) {
    this.pendingSave = receipt.state === "pending";
    return receipt;
  }

  async save(): Promise<SurfaceOutputReceipt> {
    if (!this.current) throw new Error("请先生成文件或打开已归档的原件");
    this.mayReplace();
    this.saveId = crypto.randomUUID();
    this.pendingSave = true;
    return this.settled(await this.current.save(this.saveId));
  }

  async status() {
    if (!this.current || !this.saveId) throw new Error("没有可查询的保存请求");
    return this.settled(await this.current.status(this.saveId));
  }

  async archive(edition: AuthorityRow, binding: { readonly tableId: string; readonly fields: Readonly<Record<string, string>> }) {
    if (!this.current || this.current.outputId !== edition.values.artifact_id) throw new Error("当前文件与冻结版本不一致，请选择对应版本");
    if (!binding.fields.archive_file) throw new Error("宿主尚未绑定此模型的归档附件字段");
    const preview = await this.current.previewArchive({
      collection: binding.tableId, recordId: edition.id, fieldId: binding.fields.archive_file, expectedDigest: edition.digest
    });
    return this.api.mutation.submit(preview.planId);
  }
}
