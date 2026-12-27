import {mkdirSync, writeFileSync, readFileSync} from "node:fs";
import {resolve} from "node:path";
import {spawnSync} from "node:child_process";
import {TRANSACTIONS_DECLARATION} from "../plugin/src/domain/binding.ts";
import {confirmStandardTermsPlan,confirmSpecialTermsPlan} from "../plugin/src/domain/terms.ts";
import {catalogPlan} from "../plugin/src/catalog.ts";

const root=resolve(import.meta.dirname,"..");
export function assertInvoiceProbeManifest(manifest) {
  const {model,transactions}=manifest.permissions??{};
  const profiles = {
    "0.5.0": [4, 40, 6, 192, 65],
    "0.6.0": [5, 44, 7, 202, 67],
    "0.7.0": [6, 45, 8, 205, 67],
  };
  const expected = profiles[manifest.version];
  const count = entries => Array.isArray(entries) ? entries.length : -1;
  const actual = [model?.version, count(model?.entities), transactions?.version, count(transactions?.rules), count(transactions?.decimals)];
  if (!Array.isArray(expected) || !expected.every((value, i) => actual[i] === value))
    throw new Error("WAITING_DEPENDENCY: --invoice requires the formal invoice or reports model and transaction declarations");
  for(const kind of ["allocationBalance","settlementBalance","changeEvidence","groupSameTarget"])if(!transactions.rules.some(rule=>rule.kind===kind))throw new Error("WAITING_DEPENDENCY: formal invoice guard missing: "+kind);
  if(!transactions.rules.some(rule=>rule.kind==="state"&&rule.entity==="invoice_allocations"&&rule.relationCases)||!transactions.rules.some(rule=>rule.kind==="state"&&rule.entity==="invoice_request_sources"&&rule.relationCases))throw new Error("WAITING_DEPENDENCY: formal N6 relationCases are missing");
  const requiredGuards = {
    iv_invoice_known_contract: "groupSameTarget", iv_red_anchor_project: "sameTarget",
    iv_red_anchor_package: "sameTarget", iv_red_anchor_obligation: "sameTarget",
    iv_source_batch_obligation_package: "groupSameTarget",
  };
  for(const [id,kind] of Object.entries(requiredGuards))if(!transactions.rules.some(rule=>rule.id===id&&rule.kind===kind))throw new Error("WAITING_DEPENDENCY: formal invoice guard missing: "+id);
  const scope = transactions.rules.find(rule => rule.id === "iv_red_settlement" && rule.kind === "settlementBalance")?.settlement?.scopeDimensions;
  const fields = Object.entries({project: "projects", package: "packages", obligation: "obligations"});
  if (!Array.isArray(scope) || scope.length !== fields.length || fields.some(([key, target], index) => {
    const dimension = scope[index];
    return dimension?.capacity !== key || dimension.request !== key || dimension.actual !== key || dimension.target !== target;
  })) throw new Error("WAITING_DEPENDENCY: formal red settlement scope dimensions are missing");
}
export function runAuthorityProbe() {
// Default and the first positional Go test filter keep the original ranges probe.
// --planning [Go test filter] runs only the formal-model PocketBase regression.
if (["--planning", "--delivery", "--invoice", "--reports", "--followup"].includes(process.argv[2])) {
  const followup = process.argv[2] === "--followup";
  const reports = process.argv[2] === "--reports";
  const invoice = process.argv[2] === "--invoice", delivery = process.argv[2] === "--delivery";
  if(invoice || followup)assertInvoiceProbeManifest(JSON.parse(readFileSync(resolve(root,"plugin/manifest.json"),"utf8")));
  if (process.argv.length > 4 || process.argv[3]?.startsWith("--")) {
    throw new Error("用法：node tests/run-authority-probe.mjs --planning|--delivery|--invoice|--reports|--followup [Go测试筛选]；不接受业务工作区路径");
  }
  const runtime = resolve(root, followup ? ".ai-flow/runtime/task8-authority-probe" : reports ? ".ai-flow/runtime/task7-authority-probe" : invoice ? ".ai-flow/runtime/task6-authority-probe" : delivery ? ".ai-flow/runtime/task5-authority-probe" : ".ai-flow/runtime/task4-authority-probe");
  mkdirSync(runtime, {recursive: true});
  const manifest = resolve(root, "plugin/manifest.json");
  const sidecar = resolve(root, ".platform/vibetable/sidecar");
  const overlay = resolve(runtime, "overlay.json");
  writeFileSync(overlay, JSON.stringify({Replace: {
    [resolve(sidecar, "internal/app/pmvt_planning_probe_test.go")]: resolve(root, "tests/authority-planning.probe.go"),
    ...((delivery || invoice || reports || followup) ? { [resolve(sidecar, "internal/app/pmvt_delivery_probe_test.go")]: resolve(root, "tests/authority-delivery.probe.go") } : {}),
    ...(followup ? { [resolve(sidecar, "internal/app/pmvt_followup_probe_test.go")]: resolve(root, "tests/authority-followup.probe.go") } : {}),
    ...(reports ? { [resolve(sidecar, "internal/app/pmvt_reports_probe_test.go")]: resolve(root, "tests/authority-reports.probe.go") } : {}),
    ...(invoice ? { [resolve(sidecar, "internal/app/pmvt_invoice_probe_test.go")]: resolve(root, "tests/authority-invoice.probe.go") } : {}),
  }}));
  const run = spawnSync("go", ["test", "-overlay", overlay, "./internal/app", "-run",
    process.argv[3] ?? (followup ? "^TestPMVTFollowup" : reports ? "^TestPMVTReports" : invoice ? "^TestPMVTInvoice" : delivery ? "^TestPMVTDelivery" : "^TestPMVTPlanningSources$"), "-v", "-count=1",
    // Formal delivery tests exceeded Go's default 10m total budget in a real run.
    ...((delivery || invoice || reports || followup) ? ["-timeout", "30m"] : [])], {
    cwd: sidecar,
    env: {...process.env, PMVT_PLANNING_MANIFEST: manifest, PMVT_NODE_EXECUTABLE: process.execPath, PMVT_PLUGIN_ROOT: root},
    stdio: "inherit",
  });
  if (run.error) throw run.error;
  process.exit(run.status ?? 1);
}
const runtime=resolve(root,".ai-flow/runtime/task3-authority-probe");mkdirSync(runtime,{recursive:true});
const images={parties:{party:{code:"SYN-PARTY"}},projects:{project:{code:"SYN-PROJECT"}},agreements:{agreement:{code:"SYN-AGREEMENT",customer:"party"}},packages:{package:{code:"SYN-PACKAGE",project:"project"}}};
const input={packageRecordId:"package",basisAgreementRecordId:"agreement",currency:"CNY",ratios:["1","0","0","0","0"],bases:Array(5).fill("600"),triggers:Array(5).fill(null),dueDays:Array(5).fill(null),bankGuarantee:Array(5).fill(false),note:null,draft:{recordId:"draft",expectedDigest:"host-guard"},warranty:{durationValue:"12",durationUnit:"month",startRule:"acceptance"}};
function add(plan,prefix){const ids=new Map(plan.operations.filter(op=>op.kind==="create").map((op,i)=>[`${op.entity}:${op.tempId}`,i===0?prefix:`${prefix}_${i-1}`]));for(const op of plan.operations){if(op.kind!=="create")continue;const id=ids.get(`${op.entity}:${op.tempId}`);const values=Object.fromEntries(Object.entries(op.values).map(([key,value])=>[key,value&&typeof value==="object"&&!Array.isArray(value)&&"tempId"in value?ids.get(`${value.entity}:${value.tempId}`):value]));if(values.guard_target===id)values.guarded_by=id;(images[op.entity]??={})[id]=values;}}
add(confirmStandardTermsPlan(input),"normal");
add(confirmSpecialTermsPlan({...input,totalRatio:"1",basisKind:"per_stage_basis"}),"special");
add(catalogPlan("price_versions",{code:"SYN-PRICE",agreement:"agreement",version:1,currency:"CNY",price:"1"}),"price");
const fixture=resolve(runtime,"fixture.json");writeFileSync(fixture,JSON.stringify({declaration:TRANSACTIONS_DECLARATION,images}));
const virtual=resolve(root,".platform/vibetable/sidecar/internal/transactionrules/pmvt_review_probe_test.go");const overlay=resolve(runtime,"overlay.json");writeFileSync(overlay,JSON.stringify({Replace:{[virtual]:resolve(root,"tests/authority-ranges.probe.go")}}));
const run=spawnSync("go",["test","-overlay",overlay,"./internal/transactionrules","-run",process.argv[2]??"^TestPMVTReviewRanges$","-v","-count=1"],{cwd:resolve(root,".platform/vibetable/sidecar"),env:{...process.env,PMVT_AUTHORITY_PROBE:fixture},stdio:"inherit"});
if(run.error)throw run.error;process.exitCode=run.status??1;

}
if(process.argv[1] && resolve(process.argv[1])===resolve(import.meta.filename))runAuthorityProbe();
