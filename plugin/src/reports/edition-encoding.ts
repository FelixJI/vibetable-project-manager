/** 大版以有界 UTF-8 gzip + Base64 落库。小版及历史版保持原始 JSON。 */
const prefix = "pmvt-report:gzip-v1:";
const compressionThreshold = 32 * 1024;
// 与正式工作簿上限一致，单独限制冻结 JSON，防止很小的分段展开成无界输出。
const maximumJsonBytes = 32 * 1024 * 1024;
const capacity = "冻结版本超过宿主单次事务或重建容量，请缩小期间或包件范围，或保存当前文件";
const damaged = "冻结版本编码损坏，无法重建数据。可尝试打开归档原件，或联系宿主管理员";
const unsupported = "当前宿主不支持大版冻结数据的压缩和解压，请升级宿主，或保存当前文件、打开归档原件";

async function readBytes(stream: ReadableStream<Uint8Array>, limit: number): Promise<Uint8Array<ArrayBuffer> | null> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function base64(bytes: Uint8Array): string {
  // 步长是 3 的倍数，只有最后一组可能有填充。
  const block = 3 * 8192;
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += block) {
    chunks.push(btoa(String.fromCharCode(...bytes.subarray(i, i + block))));
  }
  return chunks.join("");
}

export async function encodeEditionPayload(json: string, maximumPayloadLength: number): Promise<string> {
  if (json.length > maximumJsonBytes) throw new Error(capacity);
  const bytes = new TextEncoder().encode(json);
  if (bytes.length > maximumJsonBytes) throw new Error(capacity);
  if (bytes.length <= compressionThreshold) return json;
  if (typeof CompressionStream !== "function" || typeof DecompressionStream !== "function" || typeof btoa !== "function" || typeof atob !== "function")
    throw new Error(unsupported);

  const header = prefix + bytes.length + ":";
  // 只采用可实际减少分段和储存的结果，给事务操作留下独立的容量校验。
  const limit = Math.min(maximumPayloadLength, Math.floor(json.length * 0.9));
  const compressed = await readBytes(new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip")), 3 * Math.floor((limit - header.length) / 4));
  return compressed ? header + base64(compressed) : json;
}

export async function decodeEditionPayload(payload: string): Promise<unknown> {
  if (!payload.startsWith(prefix)) {
    if (payload.startsWith("pmvt-report:"))
      throw new Error("冻结版本使用当前插件无法读取的格式，请更新插件，或打开归档原件");
    try { return JSON.parse(payload); }
    catch { throw new Error(damaged); }
  }
  if (typeof DecompressionStream !== "function" || typeof atob !== "function" || typeof btoa !== "function") throw new Error(unsupported);
  const colon = payload.indexOf(":", prefix.length);
  const length = payload.slice(prefix.length, colon);
  if (colon < 0 || !/^[1-9][0-9]{0,7}$/.test(length)) throw new Error(damaged);
  const size = Number(length);
  if (size > maximumJsonBytes) throw new Error("冻结版本超过重建容量。可尝试打开归档原件，或联系宿主管理员");

  const encoded = payload.slice(colon + 1);
  const body = encoded.replace(/={1,2}$/, "");
  if (!encoded.length || encoded.length % 4 !== 0 || /[^A-Za-z0-9+/]/.test(body)) throw new Error(damaged);
  try {
    const tail = encoded.slice(-4);
    if (btoa(atob(tail)) !== tail) throw new Error(damaged);
    const bytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
    const decoded = await readBytes(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip")), size);
    if (decoded?.byteLength !== size) throw new Error(damaged);
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(decoded));
  } catch {
    throw new Error(damaged);
  }
}
