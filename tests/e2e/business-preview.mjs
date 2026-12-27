import assert from "node:assert/strict";
import path from "node:path";
import { awaitPreparedRequestId } from "./delivery-flow.mjs";

export async function verifySpecialPreview({frame, draft, ids, observed, settle, expectation, rows, inspect}) {
  const at = id => frame.locator("#" + id);
  const bases = ["700","700","700","900","700"];
  const note = "SYN-NOTE-97";
  const existing = await rows("terms_drafts");
  assert.equal(existing.filter(r => r.id === draft).length, 1);
  const unchanged = await rows("special_terms");
  await at("terms-common-base").fill("700");
  await at("terms-kind").selectOption("per_stage_basis");
  await at("terms-b4").fill("900");
  await at("terms-total").fill("1");
  await at("terms-note").fill(note);
  const prepared = [];
  for (const confirm of [false,true]) {
    await at(confirm ? "terms-confirm" : "terms-save").press("Enter");
    const requestId = await awaitPreparedRequestId(frame);
    const reply = await observed(r => r.result?.requestId === requestId && r.result.status === "prepared");
    const ops = reply.plan.operations;
    const operation = ops[0];
    assert.equal(ops.length, confirm ? 7 : 1);
    const values = operation.values;
    assert.equal(values.package, ids.pkg);
    assert.equal(values.basis_reference, ids.agreement);
    assert.equal(values.basis_kind, "per_stage_basis");
    assert.equal(values.note, note);
    assert.equal(values.warranty_duration_value, "12");
    assert.equal(values.warranty_start_rule, "acceptance");
    if (confirm) {
      assert.equal(operation.entity, "special_terms");
      assert.equal(operation.kind, "create");
      const stages = ops.slice(1,-1);
      for (const op of stages) {
        assert.equal(op.entity, "special_stages");
        assert.equal(op.kind, "create");
        assert.deepEqual(op.values.terms, {entity:"special_terms", tempId:operation.tempId});
      }
      assert.deepEqual(stages.map(op => op.values.base_amount), bases.map(x => x+".00"));
      assert.deepEqual(stages.map(op => op.values.ratio), ["10.00","40.00","30.00","10.00","10.00"]);
      assert.equal(stages[4].values.bank_guarantee, true);
      assert.equal(stages[4].values.trigger, "warranty_end");
      assert.equal(stages[4].values.due_days, "0");
      assert.equal(ops.at(-1).kind, "delete");
      assert.equal(ops.at(-1).entity, "terms_drafts");
      assert.equal(ops.at(-1).recordId, draft);
      assert.ok(ops.at(-1).expectedDigest);
    } else {
      assert.equal(operation.entity, "terms_drafts");
      assert.equal(operation.kind, "update");
      assert.equal(operation.recordId, draft);
      assert.ok(operation.expectedDigest);
      assert.deepEqual(bases.map((_, i) => values["b"+(i+1)]), bases);
      assert.deepEqual(bases.map((_, i) => values["r"+(i+1)]), ["0.1","0.4","0.3","0.1","0.1"]);
      assert.equal(values.g5, true);
      assert.equal(values.e5, "warranty_end");
      assert.equal(values.d5, "0");
    }
    await frame.locator('[data-section="settings"]').click();
    await inspect(reply, confirm ? "special-confirm" : "special-draft");
    await at("transaction-discard").press("Enter");
    await settle();
    assert.equal(await at("transaction-identity").textContent(), "");
    await frame.locator('[data-section="projects"]').click();
    assert.equal(await at("terms-draft").inputValue(), draft);
    assert.equal(await at("terms-note").inputValue(), note);
    assert.deepEqual(await rows("terms_drafts"), existing);
    assert.deepEqual(await rows("special_terms"), unchanged);
    prepared.push({ requestId, discarded: true });
  }
  assert.notEqual(prepared[0].requestId, prepared[1].requestId);
  await expectation("catalog-special-plans", prepared);
  // 正常草稿没有冲突操作。切换到新草稿，明确放弃未保存的修改，再选回原记录。
  assert.equal(await at("terms-conflict-actions").isVisible(), false);
  await at("terms-draft").selectOption("");
  await at("leave-confirm").click();
  await at("leave").waitFor({state:"hidden"});
  await settle();
  assert.equal(await at("terms-draft").inputValue(), "");
  assert.equal(await at("terms-note").inputValue(), "");
  await at("terms-draft").selectOption(draft);
  await settle();
  assert.equal(await at("terms-draft").inputValue(), draft);
  assert.equal(await at("terms-kind").inputValue(), "standard");
  assert.equal(await at("terms-common-base").inputValue(), "100");
  assert.equal(await at("terms-note").inputValue(), "QA7质保依据");
}

// 确认区读自实际界面，另对照同一请求的宿主回复。只操作原工作区内的合成样本。
export async function checkBusinessPreview({page, frame, owner, expectation}, preview, step) {
  const requestId = await awaitPreparedRequestId(frame);
  assert.equal(preview.requestId, requestId);
  assert.equal(preview.status, "prepared");
  const ops = preview.plan.operations;
  const [op] = ops, values = op.values;
  const panel = frame.locator("#pending-catalog");
  await panel.waitFor();
  const view = await panel.evaluate(node => ({
    title: node.querySelector("h4").textContent,
    target: node.querySelector(":scope > p")?.textContent,
    fields: Object.fromEntries([...node.querySelectorAll("dl > div")]
      .map(field => [field.querySelector("dt").textContent, field.querySelector("dd").textContent])),
    stageTitle: node.querySelector("h5")?.textContent,
    stages: [...node.querySelectorAll("ol li")].map(stage => stage.textContent),
    identity: node.querySelector("details p")?.textContent,
  }));
  const {title, target, fields, stages, identity} = view;
  const original = ops.at(-1);
  if (original.kind === "delete" || original.kind === "update") {
    assert.equal(identity, original.recordId);
    const toggle = panel.locator("details summary");
    await toggle.press("Enter");
    assert.equal(await panel.locator("details p").isVisible(), true);
    await toggle.press("Enter");
    assert.equal(await panel.locator("details p").isVisible(), false);
  } else assert.equal(identity, undefined);
  if (step.startsWith("material-")) {
    assert.equal(op.entity, "materials");
    assert.equal(title, "更新物料");
    assert.match(target, /QA-QUAL-MATERIAL.*合成完整模型物料/);
    assert.equal(values.spec, null);
    assert.ok(!target.includes("QA-QUAL-MATERIAL-01"), "不能把待保存编号当成原记录");
    assert.equal(values.code, "QA-QUAL-MATERIAL-01");
    assert.ok(values.name.length > 60 && values.name.endsWith("（末项）"));
    assert.equal(fields["物料编号"], values.code);
    assert.equal(fields["物料名称"], values.name);
    assert.equal(fields["规格图号"], "清空");
    assert.equal(fields["计量单位"], "件");
    assert.equal(values.unit, "件");
  } else if (op.entity === "projects") {
    assert.equal(fields["项目编号"], "QA7-P");
    assert.equal(fields["项目名称"], values.name);
    if (step === "empty-customer") {
      assert.equal(title, "更新项目");
      assert.match(target, /QA7-P.*合成报表项目/);
      assert.equal(values.customer, null);
      assert.equal(fields["客户主体"], "清空");
    } else {
      assert.equal(title, "新建项目");
      assert.equal(fields["负责人"], "未提供");
      assert.match(fields["客户主体"], /QA7-C.*合成报表客户/);
    }
  } else if (step === "package") {
    assert.equal(op.entity, "packages");
    assert.equal(title, "新建包件");
    assert.equal(fields["包件编号"], "QA7-PKG");
    assert.equal(fields["包件名称"], values.name);
    assert.match(fields["所属项目"], /QA7-P.*合成报表项目/);
    assert.equal(values.acceptance_date, null);
    assert.equal(fields["验收日期"], "未提供");
  } else {
    const draft = op.entity === "terms_drafts", special = step.startsWith("special-");
    assert.equal(draft, !step.endsWith("-confirm"));
    assert.match(fields["包件"], /QA7-PKG.*合成报表包件/);
    if (step === "empty-basis") assert.equal(fields["依据合同"], "清空");
    else assert.match(fields["依据合同"], /QA7-AGR.*合成报表合同/);
    assert.equal(fields["质保时长"], "12 月");
    assert.equal(fields["质保起算"], "验收");
    assert.equal(fields["备注与变更依据"], special ? "SYN-NOTE-97" : "QA7质保依据");
    assert.match(fields["条款口径"], special ? /阶段独立基数/ : /普通.*共同基数/);
    if (draft) {
      assert.equal(title, op.kind === "update" ? "更新条款草稿" : "新建条款草稿");
      assert.match(view.stageTitle, /基数未记录币种/);
      assert.equal(values.currency, undefined);
      if (special) assert.equal(fields["特殊约定总比例（小数原文）"], "1");
    } else {
      assert.equal(title, special ? "确认特殊条款新版本" : "确认普通条款新版本");
      assert.match(target, /结束原普通草稿.*QA7-PKG/);
      assert.equal(fields["版本币种"], "CNY");
      assert.equal(fields["约定总比例"], "100.00%");
      assert.equal(original.kind, "delete");
      assert.equal(original.entity, "terms_drafts");
      if (!special) assert.equal(fields["本包件共同基数"], "100.00 元");
    }
    assert.equal(stages.length, 5);
    for (const [i, label] of ["预付款", "到货款", "验收款", "审计款", "质保金"].entries()) {
      const stage = draft ? null : ops[i+1].values;
      const base = draft ? values["b"+(i+1)] : special ? stage.base_amount : values.base_amount;
      const ratio = draft ? values["r"+(i+1)] : stage.ratio + "%";
      const suffix = draft ? " · 比例 " : " 元";
      assert.ok(stages[i].startsWith(label + " · 基数 " + base + suffix), stages[i]);
      assert.ok(stages[i].includes(" · 比例 " + ratio + " · "), stages[i]);
      if (special && !draft) assert.ok(stages[i].includes("本包件净额"));
    }
    assert.match(stages[1], /触发后天数 (清空|未提供)/);
    assert.match(stages[4], /质保到期.*触发后天数 0 天.*保函替代 是/);
  }
  await expectation("business-" + step, {requestId, revision:preview.previewRevision, view, operations:ops});
  await panel.locator("h4").scrollIntoViewIfNeeded();
  if (["material-cold", "special-draft", "special-confirm", "standard-confirm"].includes(step))
    await page.screenshot({path:path.join(owner.runRoot, "business-" + step + ".png")});
  if (step === "special-confirm" || step === "material-cold")
    await checkNarrow({page, panel, owner, expectation}, step);
}

async function checkNarrow({page, panel, owner, expectation}, step) {
  const material = step === "material-cold";
  const tag = material ? "business-material-narrow" : "business-narrow";
  const host = await page.evaluate(() => ({width:innerWidth, height:innerHeight, dpr:devicePixelRatio}));
  const cdp = await page.context().newCDPSession(page);
  try {
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width:Math.floor(host.width / 2), height:Math.floor(host.height / 2), deviceScaleFactor:host.dpr * 2, mobile:false,
    });
    await page.waitForFunction(dpr => Math.abs(devicePixelRatio - dpr) < 0.01, host.dpr * 2);
    if (material) {
      const name = panel.locator("dd").filter({ hasText:"（末项）" });
      await name.scrollIntoViewIfNeeded();
      assert.ok(await name.evaluate(el => el.scrollHeight <= el.clientHeight + 1 && el.clientHeight > 0));
    } else await panel.locator("li").last().scrollIntoViewIfNeeded();
    const view = await panel.evaluate(node => ({
      viewport: document.documentElement.clientWidth, content: document.documentElement.scrollWidth,
      width:node.clientWidth, overflow:node.scrollWidth - node.clientWidth,
      clipped:[...node.querySelectorAll("dd, li, p")].filter(item => item.scrollWidth > item.clientWidth + 1).length,
    }));
    assert.ok(view.width > 0 && view.viewport < host.width * 0.65 && view.content <= view.viewport + 1);
    assert.ok(view.overflow <= 1);
    assert.equal(view.clipped, 0);
    await expectation(tag, view);
    await page.screenshot({path:path.join(owner.runRoot, tag + ".png")});
  } finally {
    await cdp.send("Emulation.clearDeviceMetricsOverride");
    await cdp.detach();
  }
}
