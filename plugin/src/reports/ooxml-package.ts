// ZIP 的反射 CRC-32 多项式。每个表项预先合并一个字节的八次移位。
const crc32Table = Uint32Array.from({ length: 256 }, (_, byte) => {
  let value = byte;
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  return value;
});

/** ZIP store 模式，无压缩和时间/作者元数据。CRC 是 ZIP 文件头要求的字段。 */
export function packageWorkbook(parts: ReadonlyMap<string, string>): Uint8Array {
  const encoder = new TextEncoder();
  const localBlocks: Uint8Array[] = [];
  const directoryBlocks: Uint8Array[] = [];
  let offset = 0;
  let directorySize = 0;
  const maximum = 32 * 1024 * 1024;
  if (parts.size > 65535) throw new Error("工作簿包含过多部件");
  for (const [path, xml] of parts) {
    const name = encoder.encode(path);
    const content = encoder.encode(xml);
    const local = new Uint8Array(30 + name.length);
    const central = new Uint8Array(46 + name.length);
    if (offset + local.length + content.length + directorySize + central.length + 22 > maximum)
      throw new Error("工作簿超过宿主 32 MiB 产物上限，请缩小范围");
    let crc = 0xffffffff;
    for (let i = 0; i < content.length; i++) {
      crc = (crc >>> 8) ^ crc32Table[(crc ^ content[i]) & 0xff];
    }
    crc = (crc ^ 0xffffffff) >>> 0;
    const header = new DataView(local.buffer);
    header.setUint32(0, 0x04034b50, true);
    header.setUint16(4, 20, true);
    header.setUint16(12, 33, true); // 1980-01-01，DOS 日期下限
    header.setUint32(14, crc, true);
    header.setUint32(18, content.length, true);
    header.setUint32(22, content.length, true);
    header.setUint16(26, name.length, true);
    local.set(name, 30);
    const entry = new DataView(central.buffer);
    entry.setUint32(0, 0x02014b50, true);
    entry.setUint16(4, 20, true);
    entry.setUint16(6, 20, true);
    entry.setUint16(14, 33, true);
    entry.setUint32(16, crc, true);
    entry.setUint32(20, content.length, true);
    entry.setUint32(24, content.length, true);
    entry.setUint16(28, name.length, true);
    entry.setUint32(42, offset, true);
    central.set(name, 46);
    localBlocks.push(local, content);
    directoryBlocks.push(central);
    offset += local.length + content.length;
    directorySize += central.length;
  }
  const end = new Uint8Array(22);
  const summary = new DataView(end.buffer);
  summary.setUint32(0, 0x06054b50, true);
  summary.setUint16(8, parts.size, true);
  summary.setUint16(10, parts.size, true);
  summary.setUint32(12, directorySize, true);
  summary.setUint32(16, offset, true);
  const archive = new Uint8Array(offset + directorySize + end.length);
  let cursor = 0;
  for (const bytes of [...localBlocks, ...directoryBlocks, end]) {
    archive.set(bytes, cursor);
    cursor += bytes.length;
  }
  return archive;
}
