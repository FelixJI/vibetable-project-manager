import { displayMetadata, type ReportCell, type ReportDataset, type ReportRow, type ReportSection } from "./dataset.ts";
import { packageWorkbook } from "./ooxml-package.ts";

const main = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const office = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const pkg = "http://schemas.openxmlformats.org/package/2006";
const declaration = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const escapeXml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function textValue(cell: ReportCell): string {
  return cell === null ? "—" : typeof cell === "string" ? cell : cell.number;
}

function columnName(index: number): string {
  let value = index + 1, name = "";
  while (value > 0) {
    value--;
    name = String.fromCharCode(65 + value % 26) + name;
    value = Math.floor(value / 26);
  }
  return name;
}

function cellXml(value: ReportCell, position: string, style: number): string {
  const text = textValue(value);
  if (text.length > 32767) throw new Error(`单元格 ${position} 超过 XLSX 文字上限`);
  if (typeof value === "object" && value !== null) {
    if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(text)) throw new Error(`单元格 ${position} 不是十进制数`);
    const digits = text.replace(/[-.]/g, "").replace(/^0+/, "");
    const scale = text.split(".")[1]?.length ?? 0;
    if (digits.length <= 15 && text.length <= 300 && scale <= 4)
      return `<c r="${position}" s="${scale * 3 + style}"><v>${text}</v></c>`;
  }
  const literal = text.replace(/_x[\da-fA-F]{4}_/g, code => "_x005F_" + code.slice(1))
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g,
      char => "_x" + char.charCodeAt(0).toString(16).padStart(4, "0") + "_");
  return `<c r="${position}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${escapeXml(literal)}</t></is></c>`;
}

// 与定点文本相同的小数位数同时用于普通明细与合计行。
const decimalFormats = [0, 164, 2, 165, 166];
const alignments = ['vertical="center"', 'horizontal="center" vertical="center"', 'vertical="center"'];
const cellFormats = decimalFormats.flatMap(format => alignments.map((alignment, style) =>
  `<xf numFmtId="${format}" fontId="${style}" fillId="${style === 2 ? 2 : 0}" borderId="0" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyAlignment="1"><alignment ${alignment} wrapText="1"/></xf>`));
const styles = declaration + `<styleSheet xmlns="${main}">
<numFmts count="3"><numFmt numFmtId="164" formatCode="0.0"/><numFmt numFmtId="165" formatCode="0.000"/><numFmt numFmtId="166" formatCode="0.0000"/></numFmts>
<fonts count="3"><font><sz val="11"/><name val="等线"/></font><font><b/><sz val="18"/><color rgb="FF18364A"/><name val="等线"/></font><font><b/><sz val="11"/><name val="等线"/></font></fonts>
<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFDBE9EF"/><bgColor indexed="64"/></patternFill></fill></fills>
<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>
<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
<cellXfs count="${cellFormats.length}">${cellFormats.join("")}</cellXfs>
<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;

function makeSheet(data: ReportDataset, section: ReportSection, last: boolean) {
  const count = section.columns.length;
  if (!count || count > 16384) throw new Error("报表列数超出 XLSX 范围");
  const end = columnName(count - 1);
  const rows: string[] = [], merges: string[] = [];
  const repeated = section.repeatColumns ?? 0;
  const calendar = data.template === "T03" && repeated > 0;
  const widths = section.columns.map((label, i) => calendar && i >= repeated
    ? 12 : Math.min(36, Math.max(16, label.length * 2 + 4)));
  function add(cells: readonly ReportCell[], style = 0, merge = false) {
    const row = rows.length + 1;
    if (row > 1048576 || cells.length > count) throw new Error("报表明细超出工作表范围");
    if (merge && count > 1) merges.push(`<mergeCell ref="A${row}:${end}${row}"/>`);
    let height = style === 1 ? 32 : 22;
    cells.forEach((cell, i) => {
      const width = merge ? widths.reduce((a, b) => a + b, 0) : widths[i];
      const lines = textValue(cell).split("\n").reduce((n, line) => n + Math.max(1, Math.ceil([...line].reduce((w, c) => w + (c.charCodeAt(0) > 255 ? 2 : 1), 0) / width)), 0);
      height = Math.max(height, Math.min(409, 17 * lines + 5));
    });
    rows.push(`<row r="${row}" ht="${height}" customHeight="1">${cells.map((v, i) => cellXml(v, columnName(i) + row, style)).join("")}</row>`);
  }
  add([data.title], 1, true);
  add([`${data.templateVersion} · 数据版本 ${data.dataVersion}`], 0, true);
  for (const [label, value] of data.metadata.map(displayMetadata)) add([label + "　" + value], 0, true);
  for (const issue of data.issues) add(["草稿 · " + issue], 0, true);
  add([section.title], 2, true);
  add(section.columns, 2);
  const header = rows.length;
  function addData(row: ReportRow, style: number) {
    if (row.cells.length !== count) throw new Error(`${section.title} 的字段映射与明细列数不一致`);
    add(row.cells, style);
  }
  for (const row of section.rows) addData(row, 0);
  for (const total of section.totals ?? []) addData(total, 2);
  if (last) {
    for (const note of data.notes) add([note], 0, true);
    if (data.signatures.length) add([data.signatures.map(role => role + " __________").join("　　　")], 0, true);
  }
  if (!Number.isInteger(repeated) || repeated < 0 || repeated > count) throw new Error("重复打印列超出字段范围");
  const wide = calendar && count - repeated > 7;
  // A3 横向 420mm，扣除页边距后将重复上下文和一周日历放入同一页。
  const weekPixels = widths.slice(0, repeated + 7).reduce((sum, width) => sum + 7 * width + 5, 0);
  const calendarScale = Math.min(100, Math.max(10, Math.floor(100 * (420 / 25.4 - 0.7) * 96 / weekPixels)));
  const paper = wide ? `paperSize="8" scale="${calendarScale}"` : 'paperSize="9" fitToWidth="1" fitToHeight="0"';
  const breaks: string[] = [];
  if (wide) for (let i = repeated + 7; i < count; i += 7) breaks.push(`<brk id="${i}" min="0" max="1048575" man="1"/>`);
  const xml = declaration + `<worksheet xmlns="${main}"><sheetPr><pageSetUpPr fitToPage="${wide ? 0 : 1}"/></sheetPr><dimension ref="A1:${end}${rows.length}"/>
<sheetViews><sheetView workbookViewId="0" showGridLines="0"/></sheetViews><sheetFormatPr defaultRowHeight="18"/>
<cols>${widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join("")}</cols>
<sheetData>${rows.join("")}</sheetData>${merges.length ? `<mergeCells count="${merges.length}">${merges.join("")}</mergeCells>` : ""}
<printOptions horizontalCentered="1"/><pageMargins left="0.35" right="0.35" top="0.5" bottom="0.5" header="0.2" footer="0.2"/>
<pageSetup ${paper} orientation="${count > 6 ? "landscape" : "portrait"}"/><headerFooter><oddFooter>&amp;C第 &amp;P 页 / 共 &amp;N 页</oddFooter></headerFooter>
${breaks.length ? `<colBreaks count="${breaks.length}" manualBreakCount="${breaks.length}">${breaks.join("")}</colBreaks>` : ""}</worksheet>`;
  return { xml, end, header, repeated, lastRow: rows.length };
}

export function buildReportWorkbook(data: ReportDataset): Uint8Array {
  if (data.schemaVersion !== 1 || !data.sections.length) throw new Error("缺少可生成的报表分区");
  const sources: ReportRow[] = [];
  for (const section of data.sections) {
    [...section.rows, ...(section.totals ?? [])].forEach((row, i) => {
      for (const source of row.sources) sources.push({ cells: [section.title, { number: String(i + 1) }, source.entity, source.id, source.digest], sources: [] });
    });
  }
  const sections = [...data.sections];
  if (sources.length) sections.push({ title: "来源索引", columns: ["分区", "数据行", "来源表", "记录标识", "来源版本"], rows: sources });
  const files = new Map<string, string>();
  const sheets: string[] = [], names: string[] = [], links: string[] = [], overrides: string[] = [];
  for (const [i, section] of sections.entries()) {
    const sheet = makeSheet(data, section, i === data.sections.length - 1);
    // 编号在标题前保留，即使标题相同或过长也有稳定、唯一、合法的工作表名。
    const name = (String(i + 1) + " " + section.title.replace(/[\\/:*?\[\]'\u0000-\u001f]/g, " ")).slice(0, 31).trim();
    const ref = escapeXml("'" + name + "'!");
    sheets.push(`<sheet name="${escapeXml(name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`);
    names.push(`<definedName name="_xlnm.Print_Area" localSheetId="${i}">${ref}$A$1:$${sheet.end}$${sheet.lastRow}</definedName>`);
    const columns = sheet.repeated ? `,${ref}$A:$${columnName(sheet.repeated - 1)}` : "";
    names.push(`<definedName name="_xlnm.Print_Titles" localSheetId="${i}">${ref}$${sheet.header}:$${sheet.header}${columns}</definedName>`);
    const path = `worksheets/sheet${i + 1}.xml`;
    links.push(`<Relationship Id="rId${i + 1}" Type="${office}/worksheet" Target="${path}"/>`);
    overrides.push(`<Override PartName="/xl/${path}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`);
    files.set("xl/" + path, sheet.xml);
  }
  files.set("xl/styles.xml", styles);
  files.set("xl/workbook.xml", declaration + `<workbook xmlns="${main}" xmlns:r="${office}"><sheets>${sheets.join("")}</sheets><definedNames>${names.join("")}</definedNames></workbook>`);
  files.set("xl/_rels/workbook.xml.rels", declaration + `<Relationships xmlns="${pkg}/relationships">${links.join("")}<Relationship Id="styles" Type="${office}/styles" Target="styles.xml"/></Relationships>`);
  files.set("_rels/.rels", declaration + `<Relationships xmlns="${pkg}/relationships"><Relationship Id="workbook" Type="${office}/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
  files.set("[Content_Types].xml", declaration + `<Types xmlns="${pkg}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${overrides.join("")}</Types>`);
  return packageWorkbook(files);
}
