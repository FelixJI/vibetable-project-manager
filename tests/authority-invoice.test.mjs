import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { assertInvoiceProbeManifest } from "./run-authority-probe.mjs";

test("invoice probe only admits the formal profile size and required guards", () => {
  // A synthetic shape tests dispatch only; it is not an installed formal manifest.
  const manifest={version:"0.5.0",permissions:{model:{version:4,entities:Array.from({length:40},()=>({}))},transactions:{version:6,decimals:Array.from({length:65},()=>({})),rules:[
    ...["allocationBalance","changeEvidence"].map(kind=>({kind})),
    {id:"iv_red_settlement",kind:"settlementBalance",settlement:{scopeDimensions:[
      {capacity:"project",request:"project",actual:"project",target:"projects"},
      {capacity:"package",request:"package",actual:"package",target:"packages"},
      {capacity:"obligation",request:"obligation",actual:"obligation",target:"obligations"},
    ]}},
    {id:"iv_invoice_known_contract",kind:"groupSameTarget"},
    ...["invoice_allocations","invoice_request_sources"].map(entity=>({kind:"state",entity,relationCases:{}})),
    ...["iv_red_anchor_project","iv_red_anchor_package","iv_red_anchor_obligation"].map(id=>({id,kind:"sameTarget"})),
    {id:"iv_source_batch_obligation_package",kind:"groupSameTarget"},
    ...Array.from({length:182},()=>({kind:"reference"})),
  ]}}};
  assert.doesNotThrow(()=>assertInvoiceProbeManifest(manifest));
  for(const fault of ["version","model","entities","decimals","too few rules","too many rules","rule version","N6","N7","anchor guard","batch guard"]){const bad=structuredClone(manifest);
    if(fault==="version")bad.version="0.4.0";if(fault==="model")bad.permissions.model.version=3;if(fault==="entities")bad.permissions.model.entities.pop();if(fault==="decimals")bad.permissions.transactions.decimals.push({});if(fault==="too few rules")bad.permissions.transactions.rules.pop();if(fault==="too many rules")bad.permissions.transactions.rules.push({});if(fault==="rule version")bad.permissions.transactions.version=4;if(fault==="N6")delete bad.permissions.transactions.rules[4].relationCases;if(fault==="N7")bad.permissions.transactions.rules[3].kind="sameTarget";if(fault==="anchor guard")delete bad.permissions.transactions.rules[6].id;if(fault==="batch guard")delete bad.permissions.transactions.rules[9].id;
    assert.throws(()=>assertInvoiceProbeManifest(bad),/WAITING_DEPENDENCY/,fault);
  }
  const invalidScope = structuredClone(manifest);
  invalidScope.permissions.transactions.rules.find(rule=>rule.id==="iv_red_settlement").settlement.scopeDimensions[1].actual = "project";
  assert.throws(()=>assertInvoiceProbeManifest(invalidScope), /WAITING_DEPENDENCY.*scope dimensions/);
});
test("invoice command fails before creating an overlay when formal dependencies are absent",(t)=>{
  const root=resolve(import.meta.dirname,".."),manifest=JSON.parse(readFileSync(resolve(root,"plugin/manifest.json"),"utf8"));
  if(["0.5.0","0.6.0","0.7.0"].includes(manifest.version)){
    assert.doesNotThrow(()=>assertInvoiceProbeManifest(manifest));
    t.skip("Formal dependencies are present; execute the real PB command separately");
    return;
  }
  const runtime=resolve(root,".ai-flow/runtime/task6-authority-probe"),existed=existsSync(runtime);
  const result=spawnSync(process.execPath,["tests/run-authority-probe.mjs","--invoice"],{cwd:root,encoding:"utf8"});
  assert.equal(result.status,1);assert.match(result.stderr,/WAITING_DEPENDENCY/);assert.equal(existsSync(runtime),existed);
});
