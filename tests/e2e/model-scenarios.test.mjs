import test from "node:test";
import assert from "node:assert/strict";
import { assertProjectRead, assertSingleFieldChange } from "./model-scenarios.mjs";

test("桌面验收核对本轮项目快照和全部行，不接受其他句柄、截断或越权字段", () => {
  const binding = { tableId: "projects", fields: { code: "code" } };
  const extension = { recordId: "a", fieldId: "userField", physicalName: "user_text" };
  const info = { contract: "vibetable.plugin-snapshot.v1", snapshotId: "new",
    sources: [{ collection: "projects", fields: ["id", "code"], complete: true, filteredRows: 2 }] };
  const batch = (id, last) => ({
    snapshotId: "new", next: last ? null : { collection: "projects", offset: 1 },
    chunks: [{ collection: "projects", items: [{ id, code: id }], nextOffset: last ? null : 1 }],
  });
  const first = batch("a", false);
  const last = batch("b", true);
  const verify = replies => assertProjectRead(replies, binding, extension);
  verify([info, first, last]);
  assert.throws(() => verify([info, first]), /final snapshot batch/);
  assert.throws(() => verify([info, { ...first, snapshotId: "old" }, last]), /Incomplete project evidence/);
  assert.throws(() => verify([info, batch("other", false), last]), /original project row/);
  const overgrant = structuredClone(info);
  overgrant.sources[0].fields.push(extension.fieldId);
  assert.throws(() => verify([overgrant, first, last]), /authorized fields/);
  for (const field of [extension.fieldId, extension.physicalName]) {
    const extra = batch("b", true);
    extra.chunks[0].items[0][field] = "用户扩展";
    assert.throws(() => verify([info, first, extra]), /User extension/);
  }
  const page = { contract: "vibetable.plugin-query-page.v2", items: [{ id: "a", code: "A" }] };
  verify([page]);
  assert.throws(() => verify([info, page]), /final snapshot batch/);
  assert.throws(() => assertProjectRead([page], binding), /empty/);
  assertProjectRead([{ ...page, items: [] }], binding);
});

const before = {
  projects: { tableId: "table", fields: { owner: "old-owner", code: "code" } },
  parties: { tableId: "party", fields: { name: "name" } },
};
test("repair scope accepts only the explicitly selected formal field", () => {
  const next = structuredClone(before);
  next.projects.fields.owner = "spare";
  assertSingleFieldChange(before, next, "owner", "spare");
});
test("repair scope rejects collateral canonical changes and unsupported targets", () => {
  const next = structuredClone(before);
  next.projects.fields.owner = "spare";
  next.parties.tableId = "another";
  assert.throws(() => assertSingleFieldChange(before, next, "owner", "spare"));
  assert.throws(() => assertSingleFieldChange(before, before, "name", "spare"));
});
