import assert from "node:assert/strict";
import test from "node:test";
import { gzipSync } from "node:zlib";
import { freezeEdition, readEdition } from "../plugin/src/reports/editions.ts";
import { checkFreezeCapacity } from "../plugin/src/reports/freeze-capacity.ts";
import { MODEL_DECLARATION } from "../plugin/src/domain/binding.ts";
import { buildReportWorkbook } from "../plugin/src/reports/xlsx.ts";
import { ReportOutput } from "../plugin/src/reports/output.ts";
import { openReportWorkspace, readReportWorkspace } from "../plugin/src/workspace.ts";

const dataset = () => ({
  schemaVersion:1,template:"T06",templateVersion:"T06-v1",dataVersion:"synthetic-v1",title:"合成预算",
  metadata:[["月份","2026-12"]],issues:[],sections:[{title:"合成明细",columns:["项目"],rows:[{cells:["合成项目"],sources:[]}]}],notes:[],signatures:[]
});
const wrap = data => ({dataset:data,selection:{asOf:"2026-12-31",from:"2026-12-01",to:"2026-12-31",dataVersion:data.dataVersion},revisions:{}});
const row = (id,values) => ({id,values,digest:"synthetic-guard-"+id});

test("冻结事务固定整版数据；重排分段可恢复，缺段或篡改头拒绝", async () => {
  const d=dataset();
  d.sections[0].rows.push({cells:["合成𠮷".repeat(900)],sources:[]});
  const {operations:[head,...pieces]}=await freezeEdition(wrap(d),"synthetic-issued");
  assert.ok(pieces.length>1);
  assert.equal(pieces.map(part => part.values.payload).join(""), JSON.stringify(wrap(d)));
  assert.ok(pieces.every(p=>p.values.edition.tempId===head.tempId));
  const savedHead=row("version",head.values);
  const saved=pieces.map((p,i)=>row(String(i),{...p.values,edition:"version"}));
  const original=structuredClone(d);
  d.sections[0].rows[0].cells[0]="后续改价改期";
  assert.deepEqual((await readEdition(savedHead,saved.toReversed())).dataset,original);
  await assert.rejects(readEdition(savedHead,saved.slice(1)),/分段/);
  await assert.rejects(readEdition(row("version",{...head.values,data_version:"future"}),saved),/不一致/);
  d.issues=["未确认销售依据"];
  await assert.rejects(freezeEdition(wrap(d),"draft"),/草稿/);
});

const format = "pmvt-report:gzip-v1:";

function largeEdition(template = "T06") {
  const data = dataset();
  data.template = template;
  data.templateVersion = template + "-v1";
  data.notes = ['备注𠮷 "引号" \\路径 \n 第二行'];
  data.signatures = ["制表", "复核"];
  data.sections[0] = {
    title: "结算顺序", columns: ["单据", "说明", "数量", "金额"], repeatColumns: 2,
    rows: Array.from({length: 1500}, (_, index) => ({
      cells: [String(index % 1200 + 1), '中𠮷文"\\\n'.repeat(34), index % 2 ? {number:"21.527"} : null, {number:index % 2 ? "53.82" : "0"}],
      sources: [
        {entity:"delivery_documents",id:"synthetic-document-" + index,digest:"synthetic-revision-" + index},
        {entity:"projects",id:"synthetic-project",digest:"common-synthetic-revision"},
        {entity:"report_editions",id:"synthetic-attachment-" + index % 3,digest:"合成来源𠮷" + index % 5},
      ],
    })),
    totals: [{cells:["合计", null, {number:"21.527"}, {number:"53.82"}], sources:[]}],
  };
  return {
    ...wrap(data),
    revisions: {
      delivery_documents: {collection:"synthetic-table-documents",schemaRevision:"schema-5",dataRevision:42},
      projects: {collection:"synthetic-table-projects",schemaRevision:"schema-2",dataRevision:101},
    },
  };
}

function persisted(plan) {
  const [head, ...parts] = plan.operations;
  assert.equal(head.entity, "report_editions");
  assert.equal(head.kind, "create");
  assert.equal(head.values.part_count, parts.length);
  assert.ok(parts.every((part, index) => part.entity === "report_parts" && part.kind === "create"
    && part.values.position === index + 1 && part.values.edition.tempId === head.tempId && part.values.payload.length <= 1000));
  return {
    head: row("version", head.values),
    parts: parts.map(part => row(part.tempId, {...part.values, edition:"version"})),
  };
}

function supplied(payload, head) {
  const segments = payload.match(/.{1,1000}/gs);
  return [
    row(head.id, {...head.values, part_count:segments.length}),
    segments.map((part, i) => row("version-" + i, {position:i + 1, payload:part, edition:head.id})),
  ];
}

test("六个模板共用大版编码，超过 1 MiB 的合成冻结仅需一笔，完整读回后工作簿逐字节一致", async () => {
  for (const template of ["T01", "T02", "T03", "T04", "T05", "T06"]) {
    const edition = largeEdition(template);
    assert.ok(Buffer.byteLength(JSON.stringify(edition)) > 1024 * 1024);
    const plan = await freezeEdition(edition, "synthetic-issued");
    assert.ok(plan.operations.length > 2 && plan.operations.length < 1000);
    assert.ok(Buffer.byteLength(JSON.stringify({plan})) < 1024 * 1024);
    const {head, parts} = persisted(plan);
    assert.ok(parts[0].values.payload.startsWith(format));
    const result = await readEdition(head, parts.toReversed());
    assert.deepEqual(result, edition);
    if (template === "T06") assert.deepEqual(buildReportWorkbook(result.dataset), buildReportWorkbook(edition.dataset));
  }
});

test("损坏、超量、无效 UTF-8、未知格式及分段异常拒绝重建", async () => {
  const {head, parts} = persisted(await freezeEdition(largeEdition(), "synthetic-issued"));
  const payload = parts.map(part => part.values.payload).join("");
  const [key, version, size, encoded] = payload.split(":");
  const invalidGzip = Buffer.from(encoded, "base64");
  invalidGzip[invalidGzip.length - 8] ^= 1; // gzip 原生 CRC 拒绝
  for (const [malformed, reason] of [
    [payload.replace(version, "gzip-v2"), /更新插件/],
    [payload.replace(":" + size + ":", ":33554433:"), /重建容量/],
    [payload.replace(":" + size + ":", ":" + (Number(size) - 1) + ":"), /损坏/],
    [format + size + ":" + encoded.slice(0, -4), /损坏/],
    [format + size + ":" + "!" + encoded.slice(1), /损坏/],
    [format + size + ":" + invalidGzip.toString("base64"), /损坏/],
    [format + "2:" + gzipSync(Buffer.from([0xc0, 0x80])).toString("base64"), /损坏/],
    [format + "4:" + gzipSync("nope").toString("base64"), /损坏/],
    ["{", /损坏/],
  ]) await assert.rejects(readEdition(...supplied(malformed, head)), reason);
  await assert.rejects(readEdition(head, parts.toReversed().slice(1)), /分段/);
  await assert.rejects(readEdition(head, [parts[1], ...parts.slice(1)]), /分段/);
  await assert.rejects(readEdition(row(head.id, {...head.values, part_count:1000}), parts), /分段/);
  await assert.rejects(readEdition(row(head.id, {...head.values, title:"伪造头"}), parts), /不一致/);
  await assert.rejects(readEdition(...supplied(JSON.stringify({...wrap(dataset()), revisions:[]}), head)), /不一致/);
});

test("单次事务可以装下仍需检查签发后的规则容量，计入已有分段、转义和多语言字节", async () => {
  const visible = () => Object.fromEntries(MODEL_DECLARATION.entities.map(entity => [entity.key, []]));
  const plan = await freezeEdition(wrap(dataset()), "synthetic-issued");
  const prior = (count, text) => Array.from({ length: count }, (_, i) =>
    row(String(i + 1).padStart(15, "0"), { edition: "e".repeat(15), position: i + 1, payload: text.repeat(1000) }));
  const facts = visible();
  assert.doesNotThrow(() => checkFreezeCapacity(facts, plan));
  for (const [count, text] of [[500, "x"], [180, "单"], [90, "&"], [90, "<"], [90, "\u2028"]]) {
    facts.report_parts = prior(count, text);
    assert.throws(() => checkFreezeCapacity(facts, plan), /后续写入.*未发起冻结/);
  }
  facts.report_parts = prior(180, "x");
  assert.doesNotThrow(() => checkFreezeCapacity(facts, plan));

  // 只靠先前容量和当前请求分别核对无法发现这次跨界。
  facts.report_parts = prior(450, "x");
  assert.doesNotThrow(() => checkFreezeCapacity(facts, plan));
  const priorPayloads = prior(60, "x").map((part, i) => ({
    kind: "create", entity: "report_parts", tempId: "part_" + i,
    values: { ...part.values, edition: { entity: "report_editions", tempId: "edition" } },
  }));
  const header = plan.operations[0];
  const next = { ...plan, operations: [{ ...header, values: { ...header.values, part_count: priorPayloads.length } }, ...priorPayloads] };
  assert.doesNotThrow(() => checkFreezeCapacity(visible(), next));
  assert.throws(() => checkFreezeCapacity(facts, next), /无法继续建档/);
  delete facts.delivery_sources;
  assert.throws(() => checkFreezeCapacity(facts, plan), /缺少/);
});

test("签发后即使用量很小，达到宿主前后 1 万行也不能再添加下一行", async () => {
  const facts = Object.fromEntries(MODEL_DECLARATION.entities.map(entity => [entity.key, []]));
  const plan = await freezeEdition(wrap(dataset()), "synthetic-issued");
  facts.projects = Array.from({ length: 5_000 - plan.operations.length }, (_, i) =>
    row(String(i + 1).padStart(15, "0"), { code: "S" + i }));
  assert.throws(() => checkFreezeCapacity(facts, plan), /10000 行/);
  facts.projects.pop();
  assert.doesNotThrow(() => checkFreezeCapacity(facts, plan));
});

test("不可有效减量的可办小容量保持原样，超量时明确拒绝", async () => {
  // 可复现的合成文本。每一字符来自独立演进的伪随机状态。
  let state = 123456789;
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const randomText = Array.from({length: 1_100_000}, () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return alphabet[state & 63];
  }).join("");
  const edition = wrap(dataset());
  edition.dataset.notes = [randomText.slice(0, 50_000)];
  const {head, parts} = persisted(await freezeEdition(edition, "synthetic-issued"));
  assert.equal(parts.map(part => part.values.payload).join(""), JSON.stringify(edition));
  assert.deepEqual(await readEdition(head, parts), edition);
  edition.dataset.notes = [randomText];
  await assert.rejects(freezeEdition(edition, "synthetic-issued"), /单次事务容量/);
  edition.dataset.notes = ["中".repeat(12 * 1024 * 1024)];
  await assert.rejects(freezeEdition(edition, "synthetic-issued"), /重建容量/);
});

test("宿主缺少解压能力时仍可读写旧格式并给新版可操作提示", async t => {
  const edition = largeEdition(), {head, parts} = persisted(await freezeEdition(edition, "synthetic-issued"));
  const capability = Object.getOwnPropertyDescriptor(globalThis, "DecompressionStream");
  Object.defineProperty(globalThis, "DecompressionStream", {value:undefined, configurable:true});
  t.after(() => Object.defineProperty(globalThis, "DecompressionStream", capability));
  await assert.rejects(readEdition(head, parts), /升级宿主.*打开归档原件/);
  await assert.rejects(freezeEdition(edition, "synthetic-issued"), /升级宿主.*保存当前文件/);
  const legacy = wrap(dataset());
  const small = persisted(await freezeEdition(legacy, "synthetic-small"));
  assert.deepEqual(await readEdition(small.head, small.parts), legacy);
});

test("保存回执丢失查询同一保存 ID，取消后可另存；归档只提交模型附件预览", async () => {
  const events=[];
  let lost=true;
  const source={templateVersion:"T06-v1",dataVersion:"synthetic-v1",purpose:"issued-copy"};
  const current={outputId:"issued",source,release(){events.push("release")},async save(id){events.push(["save",id]);if(lost)throw Error("lost");return {state:"succeeded"}},
    async status(id){events.push(["status",id]);return {state:"cancelled"}},async previewArchive(target){events.push(["archive",target]);return {planId:"plan"}}};
  const output=new ReportOutput({output:{async create(){events.push("create");return current},async reopen(id){events.push(["reopen",id]);return {...current,outputId:"original-copy"}}},
    mutation:{async submit(plan){events.push(["submit",plan]);return {status:"rejected"}}}});
  await output.generate(dataset());
  await assert.rejects(output.save(),/lost/);
  await assert.rejects(output.save(),/原保存请求/);
  await assert.rejects(output.generate(dataset()),/原保存请求/);
  assert.equal((await output.status()).state,"cancelled");
  assert.equal(events[1][1],events[2][1]);
  lost=false;
  assert.equal((await output.save()).state,"succeeded");
  assert.notEqual(events[3][1],events[1][1]);
  const edition=row("e",{artifact_id:"issued",template_version:"T06-v1",data_version:"synthetic-v1"});
  const binding={tableId:"bound-table",fields:{archive_file:"bound-field"}};
  assert.equal((await output.archive(edition,binding)).status,"rejected");
  assert.deepEqual(events.slice(-2),[["archive",{collection:"bound-table",recordId:"e",fieldId:"bound-field",expectedDigest:edition.digest}],["submit","plan"]]);
  await output.reopen(edition);
  assert.equal(output.artifactId,"issued");
  assert.deepEqual(events.slice(-2),[["reopen","issued"],"release"]);
  assert.equal(events.filter(e=>e==="create").length,1);
});

test("读取多表期间任何来源版本变化均拒绝产生报表", async () => {
  const released = [];
  const authority={model:{status:"completed",bindings:{one:{tableId:"a"},two:{tableId:"b"}}},
    async rows(entity,observe){observe("schema",1);return [row(entity,{})]},
    api:{data:{async query({collection}){return {nextCursor:"next-"+collection,complete:true,totalRows:1,schemaRevision:"schema",dataRevision:collection==="a"?2:1}},
      async releaseCursor(cursor){released.push(cursor)}}}};
  await assert.rejects(readReportWorkspace(authority,["one","two"]),/来源已变化/);
  assert.deepEqual(released,["next-a"]);
  authority.api.data.query=async({collection})=>({nextCursor:collection==="b"?"next-b":null,complete:true,totalRows:1,schemaRevision:"schema",dataRevision:1});
  const snapshot=await readReportWorkspace(authority,["one","two"]);
  assert.deepEqual(Object.keys(snapshot.rows),["one","two"]);
  assert.equal(snapshot.revisions.two.dataRevision,1);
  assert.deepEqual(released,["next-a","next-b"]);
});

test("报表读取多行来源后只核对版本，不再读取业务行或申请游标", async () => {
  const items = [row("first", {}), row("second", {})];
  const extraRows = [], released = [];
  let complete = true;
  const authority = {
    model: { status: "completed", bindings: { records: { tableId: "table" } } },
    async rows(_entity, observe) { observe("schema", 1); return items; },
    api: { data: {
      async query({ ids, pageSize }) {
        const matches = items.filter(item => ids === undefined || ids.includes(item.id));
        const page = matches.slice(0, pageSize);
        extraRows.push(...page);
        return { items: page, totalRows: items.length, nextCursor: matches.length > page.length ? "next" : null, complete, schemaRevision: "schema", dataRevision: 1 };
      },
      async releaseCursor(cursor) { released.push(cursor); },
    } },
  };
  const snapshot = await readReportWorkspace(authority, ["records"]);
  assert.deepEqual(snapshot.rows.records, items);
  assert.deepEqual(extraRows, []);
  assert.deepEqual(released, []);
  complete = false;
  await assert.rejects(readReportWorkspace(authority, ["records"]), /来源已变化/);
});

test("分阶段读取：先读决定口径的来源再按其补读，已读来源不重复请求，最终核对覆盖全部阶段", async () => {
  const reads=[],queries=[];let revision=1;
  const authority={model:{status:"completed",bindings:{one:{tableId:"a"},two:{tableId:"b"}}},
    async rows(entity,observe){reads.push(entity);observe("schema",revision);return [row(entity,{})]},
    api:{data:{async query({collection}){queries.push(collection);return {complete:true,totalRows:1,schemaRevision:"schema",dataRevision:collection==="a"?revision:1}}}}};
  const workspace=openReportWorkspace(authority);
  await workspace.read(["one"]);
  await workspace.read(["one","two"]);
  // one 复用第一阶段结果：宿主行读取与版本核对均按来源计一次
  assert.deepEqual(reads,["one","two"]);
  await workspace.verify();
  assert.deepEqual(queries,["a","b"]);
  assert.deepEqual(Object.keys(workspace.revisions),["one","two"]);
  // 第二阶段期间第一阶段来源已变化：最终核对拒绝，不把两阶段的读取拼成陈旧快照
  reads.length=0;queries.length=0;revision=2;
  const next=openReportWorkspace(authority);
  await next.read(["one"]);
  revision=3;
  await next.read(["two"]);
  await assert.rejects(next.verify(),/来源已变化/);
  // 同一来源在一次读取内版本变化同样拒绝
  reads.length=0;
  const flipping={...authority,async rows(entity,observe){observe("schema",1);revision=4;observe("schema",4);return []}};
  await assert.rejects(openReportWorkspace(flipping).read(["two"]),/来源已变化/);
  assert.throws(()=>openReportWorkspace({model:{status:"pending"}}),/请先完成报表工作区绑定/);
});
