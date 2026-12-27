import assert from "node:assert/strict";
import test from "node:test";
import { crc32 } from "node:zlib";
import { JSDOM } from "jsdom";
import { buildReportWorkbook } from "../plugin/src/reports/xlsx.ts";
import { cnyAmountInWords } from "../plugin/src/reports/money-words.ts";

// 从 ZIP 中央目录读取，而非依赖写入器内部的文件顺序。
function readParts(bytes) {
  const file = Buffer.from(bytes);
  const end = file.length - 22;
  assert.equal(file.readUInt32LE(end), 0x06054b50);
  const parts = new Map();
  let entry = file.readUInt32LE(end + 16);
  for (let i = 0; i < file.readUInt16LE(end + 10); i++) {
    assert.equal(file.readUInt32LE(entry), 0x02014b50);
    const size = file.readUInt32LE(entry + 24);
    const length = file.readUInt16LE(entry + 28);
    const name = file.toString("utf8", entry + 46, entry + 46 + length);
    const start = file.readUInt32LE(entry + 42);
    assert.equal(file.readUInt32LE(start), 0x04034b50);
    const data = start + 30 + file.readUInt16LE(start + 26) + file.readUInt16LE(start + 28);
    const content = file.subarray(data, data + size);
    const expectedCrc = crc32(content);
    assert.equal(file.readUInt32LE(start + 14), expectedCrc, name + " 本地文件头 CRC");
    assert.equal(file.readUInt32LE(entry + 16), expectedCrc, name + " 中央目录 CRC");
    const xml = content.toString("utf8");
    parts.set(name, new JSDOM(xml, { contentType: "text/xml" }).window.document);
    entry += 46 + length + file.readUInt16LE(entry + 30) + file.readUInt16LE(entry + 32);
  }
  assert.equal(entry, end);
  return parts;
}

function example(template) {
  return {
    schemaVersion: 1, template, title: "合成工作簿", templateVersion: template + "-1", dataVersion: "样例第1版",
    metadata: [["期间", "2026-12"]], issues: [], notes: ["人民币大写：" + cnyAmountInWords("10001")],
    signatures: ["经办人"],
    sections: [{ title: "合成明细", columns: ["物料", "单价", "编码", "备注"], rows: Array.from({ length: 45 }, (_, i) => ({
      cells: ["合成配件" + i, { number: "10.25" }, { number: "12345678901234567" }, "=A1<样例>&"],
      sources: [{ entity: "materials", id: "synthetic-" + i, digest: "synthetic-revision" }]
    })), totals: [{ cells: ["合计", null, "", ""], sources: [] }] }]
  };
}

test("明细超过槽位时表头、逐行值、合计、大写、签字与来源的打印范围跟随扩展", () => {
  const files = readParts(buildReportWorkbook(example("T01")));
  const detail = files.get("xl/worksheets/sheet1.xml");
  const trace = files.get("xl/worksheets/sheet2.xml");
  const workbook = files.get("xl/workbook.xml");
  const rows = [...detail.querySelectorAll("row")];
  assert.equal(rows.filter(row => /^合成配件/.test(row.textContent)).length, 45);
  assert.equal(rows.at(-3).firstElementChild.textContent, "合计");
  assert.equal(rows.at(-3).children[1].textContent, "—");
  assert.match(rows.at(-2).textContent, /壹佰元零壹分/);
  assert.match(rows.at(-1).textContent, /经办人/);
  const item = rows.find(row => row.textContent.startsWith("合成配件0"));
  assert.equal(item.children[1].querySelector("v").textContent, "10.25");
  assert.equal(item.children[2].getAttribute("t"), "inlineStr");
  assert.equal(item.lastElementChild.textContent, "=A1<样例>&");
  assert.equal(detail.querySelectorAll("f").length, 0);
  assert.equal(trace.querySelectorAll("row").length, 50);
  const area = workbook.querySelector('definedName[name="_xlnm.Print_Area"][localSheetId="0"]');
  assert.ok(area.textContent.endsWith("$D$" + rows.length));
  const titles = workbook.querySelector('definedName[name="_xlnm.Print_Titles"]');
  assert.ok(titles.textContent.endsWith("$5:$5"));
  assert.equal([...files.keys()].some(name => /external|docProps|comments|media/i.test(name)), false);
});

test("横向日历每七日换页，重复项目与包件列，跨年标题原样输出", () => {
  const report = example("T03");
  const days = Array.from({ length: 10 }, (_, i) => i < 4 ? "12/" + (28+i) : "1/" + (i-3));
  report.sections = [{ title: "跨年", columns: ["项目", "包件", ...days], repeatColumns: 2, rows: [], totals: [] }];
  report.sections.push({ title: "未排期", columns: days, rows: [] });
  const files = readParts(buildReportWorkbook(report));
  assert.equal(files.get("xl/worksheets/sheet1.xml").querySelector("colBreaks brk").getAttribute("id"), "9");
  assert.equal(files.get("xl/worksheets/sheet2.xml").querySelector("colBreaks"), null);
  assert.match(files.get("xl/workbook.xml").querySelector('definedName[name="_xlnm.Print_Titles"]').textContent, /\$A:\$B$/);
});

test("预算工作簿分别显示配置、选择和计算采用的日期以及保存状态", () => {
  const report = example("T06");
  for (const [cutoff, state, cutoffLabel, stateLabel] of [
    ["2026-12-28", "true", "2026-12-28", "已保存"],
    ["2026-12-28", "false", "2026-12-28", "未保存"],
    ["null", "null", "待确认", "待确认"],
  ]) {
    report.metadata = [["cutoff", cutoff], ["selectionAsOf", "2026-12-31"], ["asOfUsed", "2026-12-28"], ["profileSaved", state]];
    const sheet = readParts(buildReportWorkbook(report)).get("xl/worksheets/sheet1.xml");
    assert.deepEqual([...sheet.querySelectorAll("row")].slice(2, 6).map(row => row.textContent), [
      "配置截止日　" + cutoffLabel, "选择截止日　2026-12-31", "计算采用日　2026-12-28", "预算配置保存状态　" + stateLabel,
    ]);
    assert.deepEqual(report.metadata.map(pair => pair[0]), ["cutoff", "selectionAsOf", "asOfUsed", "profileSaved"]);
  }
});

test("金额大写覆盖缺项、跨组零、负数和首个角分", () => {
  assert.equal(cnyAmountInWords(null), "待补");
  assert.equal(cnyAmountInWords("0"), "零元整");
  assert.equal(cnyAmountInWords("-120"), "负壹元贰角");
  assert.equal(cnyAmountInWords("3"), "零元叁分");
  assert.equal(cnyAmountInWords("10001000105"), "壹亿零壹万零壹元零伍分");
});
