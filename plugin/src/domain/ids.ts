/**
 * 稳定类型化 ID：品牌类型只在编译期存在，持久化载体是带前缀字符串。
 * 前缀让跨表外键在 JSON 中可静态检查，避免任意字符串伪装 FK。
 */
import { DomainError, ID_MAX_LENGTH } from "./rules.ts";

declare const brand: unique symbol;
type Brand<T extends string> = string & { readonly [brand]: T };

export type ProjectId = Brand<"ProjectId">;
export type PartyId = Brand<"PartyId">;
export type AgreementId = Brand<"AgreementId">;
export type PackageId = Brand<"PackageId">;
export type MaterialId = Brand<"MaterialId">;
export type QuotaSchemeId = Brand<"QuotaSchemeId">;
export type ColumnBatchId = Brand<"ColumnBatchId">;
export type PriceVersionId = Brand<"PriceVersionId">;
export type DeliveryId = Brand<"DeliveryId">;
export type ApplicationId = Brand<"ApplicationId">;
export type ActualInvoiceId = Brand<"ActualInvoiceId">;
export type PlanVersionId = Brand<"PlanVersionId">;
export type PlanItemId = Brand<"PlanItemId">;
export type InstructionId = Brand<"InstructionId">;
export type ObligationId = Brand<"ObligationId">;
/** 交付单据（指令与实际交付共用实体 delivery_documents）：dld_。 */
export type DeliveryDocumentId = Brand<"DeliveryDocumentId">;
/** 交付来源（delivery_sources）：dls_；行角色由所属单据 phase 决定，不自报状态。 */
export type DeliverySourceId = Brand<"DeliverySourceId">;
/** 真实业务行统一 ID（交付/申请/票据/指令行共用 ln_）：行角色由所在单据（source.kind + documentId）标识，不按单据再造行实体。 */
export type LineId = Brand<"LineId">;

/** 宿主外键按原值封存。区分它们与领域构造的前缀 ID，避免把普通字符串断言成两类 ID。 */
export type MaterialRef = MaterialId | Brand<"MaterialRecordId">;
export type PriceVersionRef = PriceVersionId | Brand<"PriceVersionRecordId">;
function recordRef<T extends string>(value: unknown, label: string): Brand<T> {
  if (typeof value !== "string" || !value || value.length > ID_MAX_LENGTH || /\s/.test(value))
    throw new DomainError("id_format", label + "记录标识缺失或无效，请核对来源数据");
  return value as Brand<T>;
}

export const authorityRefs = {
  material: (value: unknown) => recordRef<"MaterialRecordId">(value, "物料"),
  priceVersion: (value: unknown) => value == null || value === "" ? null : recordRef<"PriceVersionRecordId">(value, "价格版本"),
} as const;

const ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** 泛型参数是品牌名（如 "ProjectId"），不是品牌类型本身：typed<"ProjectId"> 返回 Brand<"ProjectId"> = ProjectId，可直接赋给领域接口字段。 */
function typed<T extends string>(prefix: string, value: string): Brand<T> {
  if (typeof value !== "string" || !value.startsWith(prefix) || value.length <= prefix.length || !ID_PATTERN.test(value))
    throw new DomainError("id_format", `ID 必须以 ${prefix} 开头、后接合法字符且 ≤${ID_MAX_LENGTH} 字符：${JSON.stringify(value)}`);
  return value as Brand<T>;
}

export const ids = {
  project: (v: string) => typed<"ProjectId">("prj_", v),
  party: (v: string) => typed<"PartyId">("pty_", v),
  agreement: (v: string) => typed<"AgreementId">("agr_", v),
  package: (v: string) => typed<"PackageId">("pkg_", v),
  material: (v: string) => typed<"MaterialId">("mat_", v),
  quotaScheme: (v: string) => typed<"QuotaSchemeId">("qts_", v),
  columnBatch: (v: string) => typed<"ColumnBatchId">("col_", v),
  priceVersion: (v: string) => typed<"PriceVersionId">("pxv_", v),
  delivery: (v: string) => typed<"DeliveryId">("dlv_", v),
  application: (v: string) => typed<"ApplicationId">("app_", v),
  actualInvoice: (v: string) => typed<"ActualInvoiceId">("inv_", v),
  planVersion: (v: string) => typed<"PlanVersionId">("plv_", v),
  planItem: (v: string) => typed<"PlanItemId">("pli_", v),
  instruction: (v: string) => typed<"InstructionId">("ins_", v),
  obligation: (v: string) => typed<"ObligationId">("obl_", v),
  deliveryDocument: (v: string) => typed<"DeliveryDocumentId">("dld_", v),
  deliverySource: (v: string) => typed<"DeliverySourceId">("dls_", v),
  line: (v: string) => typed<"LineId">("ln_", v),
} as const;

/** 解析（不强制前缀品牌之外的语义）：用于从 JSON roundtrip 重建。 */
export function parseId(prefix: string, value: string): string {
  return typed(prefix, value) as string;
}
