import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

// The original provenance check allowed up to 8 MiB per blob. Use the same budget for each batch.
const BATCH_BYTES = 8 << 20;

function* readBatch(repo, entries, byteLength) {
  // Git returns "<decimal size>\n<raw bytes>\n" for each requested object, in input order.
  const output = execFileSync("git", ["cat-file", "--batch=%(objectsize)"], {
    cwd: repo, input: entries.map(entry => entry.oid + "\n").join(""), maxBuffer: byteLength,
  });
  let offset = 0;
  for (const { relative, size } of entries) {
    const header = size + "\n";
    const start = offset + header.length, end = start + size;
    assert.equal(output.toString("ascii", offset, start), header, "Unexpected Git blob header for " + relative);
    assert.equal(output[end], 10, "Incomplete Git blob for " + relative);
    yield [relative, output.subarray(start, end)];
    offset = end + 1;
  }
  assert.equal(offset, output.length, "Unexpected trailing Git data");
}

export function* readPluginTree(repo, commit) {
  assert.match(commit, /^[a-f0-9]{40}$/);
  const listing = execFileSync("git", ["ls-tree", "-rlz", commit, "--", "plugin"], {
    cwd: repo, encoding: "utf8", maxBuffer: BATCH_BYTES,
  });
  let batch = [], byteLength = 0;
  for (const record of listing.split("\0").filter(Boolean)) {
    const match = /^100(?:644|755) blob ([a-f0-9]{40}) +(\d+)\tplugin\/(.+)$/s.exec(record);
    assert.ok(match, "Expected a regular file under plugin/");
    const [, oid, sizeText, relative] = match;
    const size = Number(sizeText);
    assert.ok(size <= BATCH_BYTES, "Plugin source exceeds the per-file read limit: " + relative);
    const frameLength = sizeText.length + 2 + size;
    if (batch.length && byteLength + frameLength > BATCH_BYTES) {
      yield* readBatch(repo, batch, byteLength);
      batch = [];
      byteLength = 0;
    }
    batch.push({ oid, size, relative });
    byteLength += frameLength;
  }
  if (batch.length) yield* readBatch(repo, batch, byteLength);
}

export function writePluginTree(repo, commit, target) {
  for (const [relative, content] of readPluginTree(repo, commit)) {
    const file = path.resolve(target, relative);
    assert.ok(file.startsWith(target + path.sep), "Preparation path escaped its root");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
}
