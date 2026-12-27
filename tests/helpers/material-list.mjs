// 仅由合成数据构造。第七行与最后一行刻意区分编号 0007 和 7。
export function materialList(seventh = "0007") {
  const rows = Array.from({length: 30}, (_, index) => ({
    code: index === 6 ? seventh : index === 29 ? "7" : String(index + 1).padStart(4, "0"),
    name: "合成配件 " + (index + 1),
    spec: index % 3 ? "图号-" + (index + 1) : null,
    unit: index % 2 ? "米" : "件",
  }));
  const records = rows.map(({code, name, spec, unit}) => [code, name, spec, unit].join("\t"));
  return {rows, text: ["物料编号\t物料名称\t规格图号\t计量单位", "", ...records, ""].join("\n")};
}
