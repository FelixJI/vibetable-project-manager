/**
 * ids 构造器的真实 TS 消费者类型检查（纳入 `npm run typecheck`，不用 mjs 冒充）：
 * - 构造器返回值可直接赋给领域接口的品牌字段；
 * - 跨品牌、裸字符串、前缀不符都必须在编译期被拒绝（@ts-expect-error 表示此处必须报错）。
 */
import { authorityRefs, ids, type LineId, type ProjectId } from "../plugin/src/domain/ids.ts";
import { buildComputedLine, type BusinessLine } from "../plugin/src/domain/line.ts";

const lineId: LineId = ids.line("ln_1");
const projectId: ProjectId = ids.project("prj_1");

// 构造器输出可用的领域对象（真实消费者路径，不只是类型存在）
const computed: BusinessLine = buildComputedLine({
  id: lineId,
  order: 1,
  materialId: ids.material("mat_a"),
  unit: "件",
  currency: "CNY",
  purpose: "normal",
  priceBasis: { versionId: ids.priceVersion("pxv_v1"), sourceNote: "合同附件一" },
  quantity: "10",
  unitPrice: "10.2215",
  taxBasis: "exclusive",
  taxRate: "0",
});
const computedLineId: LineId = computed.id;

// @ts-expect-error 跨品牌：ProjectId 不是 LineId
const wrongBrand: LineId = projectId;
// @ts-expect-error 裸字符串没有品牌，不能直接当 LineId
const rawString: LineId = "ln_2";
// @ts-expect-error 行构造器的前缀产生不了 ProjectId
const wrongPrefix: ProjectId = ids.line("ln_3");
// @ts-expect-error 实际票据头 ID 不能冒充行 ID
const wrongEntity: LineId = ids.actualInvoice("inv_1");

const materialRef: BusinessLine["materialId"] = authorityRefs.material("example_record");
const priceRef: BusinessLine["priceBasis"]["versionId"] = authorityRefs.priceVersion("other_record");
// @ts-expect-error 价格版本的宿主记录标识不能用于物料
const mixedRef: BusinessLine["materialId"] = priceRef!;
// @ts-expect-error 宿主原始字符串只能从校验入口进入
const uncheckedRef: BusinessLine["materialId"] = "example_record";

void [materialRef, priceRef, mixedRef, uncheckedRef, computedLineId, wrongBrand, rawString, wrongPrefix, wrongEntity];
