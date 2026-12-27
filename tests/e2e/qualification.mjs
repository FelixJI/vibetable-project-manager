import { historicalSource } from "../helpers/baselines.mjs";
import fs from "node:fs/promises";
import path from "node:path";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { readPluginTree } from "./qualification-source.mjs";

export const qualificationProfiles = {
  planning: { directory: "task4-qualification", version: "0.2.0", candidateVersion: "0.3.0", entities: 16, rules: 64, model: 1 },
  delivery: { directory: "task5-qualification", version: "0.3.0", candidateVersion: "0.4.0", entities: 30, rules: 128, model: 2 },
  invoice: { directory: "task6-qualification", version: "0.4.0", candidateVersion: "0.5.0", entities: 33, rules: 155, model: 3 },
  reports: { directory: "task7-qualification", version: "0.5.0", candidateVersion: "0.6.0", entities: 40, rules: 192, model: 4 },
  overview: { directory: "task8-qualification", version: "0.6.0", entities: 44, rules: 202, model: 5 },
};

export function validateDeclarations(old, candidate, profile = Object.keys(qualificationProfiles).find(key => qualificationProfiles[key].version === old.version)) {
  const previousProfile = qualificationProfiles[profile];
  assert.ok(previousProfile, "Unknown qualification profile");
  assert.equal(old.pluginId, "pmvt.project-manager");
  assert.equal(old.version, previousProfile.version);
  assert.equal(candidate.pluginId, old.pluginId);
  assert.notEqual(candidate.version, old.version, "Upgrade needs a new package version");
  const previous = old.permissions, next = candidate.permissions;
  assert.equal(previous.model.entities.length, previousProfile.entities);
  assert.equal(previous.transactions.rules.length, previousProfile.rules);
  assert.equal(previous.model.version, previousProfile.model);
  assert.ok(next.model.version > previousProfile.model);
  if (profile === "delivery") { assert.equal(candidate.version, "0.4.0"); assert.equal(next.model.version, 3); }
  if (profile === "invoice") {
    assert.equal(candidate.version, "0.5.0");
    assert.equal(next.model.version, 4);
    assert.equal(next.model.entities.length, 40);
    assert.equal(next.transactions.version, 6);
    assert.equal(next.transactions.rules.length, 192);
    assert.equal(previous.transactions.decimals.length, 40);
    assert.equal(next.transactions.decimals.length, 65);
  }
  assert.equal(next.model.modelId, previous.model.modelId);
  if (profile === "reports") {
    assert.equal(candidate.version, "0.6.0");
    assert.equal(next.model.version, 5);
    assert.equal(next.transactions.version, 7);
    assert.equal(next.model.entities.length, 44);
    assert.equal(next.transactions.rules.length, 202);
    assert.equal(next.transactions.decimals.length, 67);
    assert.equal(previous.transactions.decimals.length, 65);
  }
  if (profile === "overview") {
    assert.equal(candidate.version, "0.7.0");
    assert.equal(next.model.version, 6);
    assert.equal(next.transactions.version, 8);
    assert.equal(next.model.entities.length, 45);
    assert.equal(next.transactions.rules.length, 205);
    assert.equal(next.transactions.decimals.length, 67);
  }
  assert.equal(next.transactions.modelId, previous.transactions.modelId);
  assert.ok(next.transactions.version > previous.transactions.version);
  assert.ok(next.model.entities.length > previousProfile.entities && next.model.entities.length <= ({overview: 45, reports: 44}[profile] ?? 40));
  assert.ok(next.transactions.rules.length > previousProfile.rules && next.transactions.rules.length <= ({overview: 205, reports: 202}[profile] ?? 192));
  assert.ok(next.transactions.decimals.length <= ({overview: 67, reports: 67, invoice: 65}[profile] ?? 64));
  for (const entity of previous.model.entities) {
    const actual = next.model.entities.find(item => item.key === entity.key);
    assert.ok(actual, "Candidate cannot remove an old entity");
    assert.deepEqual(actual.operations, entity.operations);
    for (const field of entity.fields)
      assert.deepEqual(actual.fields.find(item => item.key === field.key), field, "Old logical fields cannot be reinterpreted");
  }
  for (const rule of previous.transactions.rules)
    assert.deepEqual(next.transactions.rules.find(item => item.id === rule.id), rule, "Old rules must remain intact");
  for (const decimal of previous.transactions.decimals)
    assert.deepEqual(next.transactions.decimals.find(item => item.entity === decimal.entity && item.field === decimal.field), decimal);
  for (const manifest of [old, candidate]) {
    const quantity = manifest.permissions.model.entities.find(item => item.key === "package_materials").fields.find(item => item.key === "quantity");
    assert.equal(quantity.type, "text");
    assert.ok(!manifest.permissions.transactions.decimals.some(item => item.entity === "package_materials" && item.field === "quantity"));
  }
}

export function assertCompleteBindings(model, state) {
  assert.equal(state.status, "completed");
  assert.equal(state.model.modelId, model.modelId);
  assert.equal(state.model.version, model.version);
  assert.deepEqual(Object.keys(state.bindings).sort(), model.entities.map(item => item.key).sort());
  const tables = new Set(), fields = new Set();
  for (const entity of model.entities) {
    const binding = state.bindings[entity.key];
    assert.equal(typeof binding.tableId, "string");
    assert.ok(binding.tableId && !tables.has(binding.tableId));
    tables.add(binding.tableId);
    assert.deepEqual(Object.keys(binding.fields).sort(), entity.fields.map(item => item.key).sort());
    for (const id of Object.values(binding.fields)) {
      assert.ok(typeof id === "string" && id && !fields.has(id));
      fields.add(id);
    }
  }
}

export function assertRetainedBindings(before, after) {
  for (const [entity, binding] of Object.entries(before)) {
    assert.equal(after[entity]?.tableId, binding.tableId, "Old canonical table changed");
    for (const [key, fieldId] of Object.entries(binding.fields))
      assert.equal(after[entity].fields[key], fieldId, "Old canonical field changed");
  }
}

async function ownedPath(root, relative) {
  assert.ok(typeof relative === "string" && relative && !path.isAbsolute(relative));
  const resolved = path.resolve(root, relative), prefix = root + path.sep;
  assert.ok(resolved.startsWith(prefix), "Preparation path escaped its root");
  let current = root;
  for (const piece of path.relative(root, resolved).split(path.sep)) {
    current = path.join(current, piece);
    assert.equal((await fs.lstat(current)).isSymbolicLink(), false, "Preparation reparse points are forbidden");
  }
  assert.equal(await fs.realpath(resolved), resolved);
  return resolved;
}

export async function verifySource(repo, source, commit) {
  const files = new Set();
  for (const [relative, expected] of readPluginTree(repo, commit)) {
    const target = await ownedPath(source, relative);
    assert.deepEqual(await fs.readFile(target), expected, "Source differs from its committed provenance: " + relative);
    files.add(relative);
  }
  assert.ok(files.size > 2 && files.has("manifest.json"));
}

export async function loadQualification(repo, inputFile) {
  const matchedProfile = Object.entries(qualificationProfiles).find(([, item]) => path.resolve(inputFile) === path.join(repo, ".ai-flow/runtime", item.directory, "input.json"));
  assert.ok(matchedProfile, "Qualification input must be in the selected profile's owned preparation directory");
  const [profile, profileInfo] = matchedProfile;
  const root = path.join(repo, ".ai-flow/runtime", profileInfo.directory);
  assert.equal(path.resolve(inputFile), path.join(root, "input.json"));
  assert.equal(await fs.realpath(root), root);
  assert.equal((await fs.lstat(root)).isSymbolicLink(), false);
  const input = JSON.parse((await fs.readFile(await ownedPath(root, "input.json"), "utf8")).replace(/^\uFEFF/, ""));
  assert.equal(input.contract, "pmvt.host-model-qualification.v1");
  assert.match(input.platformSha, /^[a-f0-9]{40}$/);
  const pin = (await fs.readFile(path.join(repo, "scripts/fetch-platform.mjs"), "utf8")).match(/^const PINNED_SHA = "([a-f0-9]{40})";$/m);
  const cliPin = (await fs.readFile(path.join(repo, "scripts/vt.mjs"), "utf8")).match(/^const PINNED_SHA = "([a-f0-9]{40})";$/m);
  assert.ok(pin && cliPin && input.platformSha === pin[1] && pin[1] === cliPin[1], "Prepared SDK/CLI/Host pin differs from the fixed repository pin");
  const previous = historicalSource(profileInfo.version);
  const historicalCandidate = profileInfo.candidateVersion && historicalSource(profileInfo.candidateVersion);
  assert.equal(input.old.sourceCommit, previous.commit);
  assert.equal(input.profile ?? "planning", profile);
  assert.ok(["formal", "host-schema-settings-qualification"].includes(input.candidate.kind));
  if (["reports", "overview"].includes(profile)) assert.equal(input.candidate.kind, "formal");
  if (profile === "invoice") {
    assert.equal(input.candidate.kind, "formal", "Invoice qualification requires the committed formal package");
    assert.notEqual(input.platformSha, "ef964f53cd79030a0e5ef91fa9be4b73bcb4d5da", "The old Task5 platform cannot qualify 65 decimal declarations");
  }
  if (historicalCandidate && input.candidate.kind === "formal") assert.equal(input.candidate.sourceCommit, historicalCandidate.commit, "Historical qualification candidate must use its formal Git revision");
  assert.ok(typeof input.candidate.provenance === "string" && input.candidate.provenance.trim());
  if (input.candidate.kind !== "formal") assert.equal(input.candidate.sourceCommit, undefined, "A generated qualification package cannot claim a committed formal source");
  const packages = {};
  for (const key of ["old", "candidate"]) {
    const item = input[key];
    assert.equal(item.source, key === "old" ? "old-source" : "candidate-source");
    assert.equal(item.package, key === "old" ? "old.vtplugin" : "candidate.vtplugin");
    const source = await ownedPath(root, item.source), archive = await ownedPath(root, item.package);
    const manifest = JSON.parse(await fs.readFile(await ownedPath(source, "manifest.json"), "utf8"));
    const inspected = JSON.parse(execFileSync("powershell.exe", ["-NoProfile", "-File",
      path.join(repo, "tests/e2e/inspect-qualification-package.ps1"), "-Source", source, "-Archive", archive],
      { cwd: repo, windowsHide: true, encoding: "utf8", timeout: 20000 }).replace(/^\uFEFF/, ""));
    assert.deepEqual(inspected.manifest, manifest, "Archive manifest differs from the source actually inspected");
    assert.ok(inspected.entries.includes(manifest.actions.find(action => action.presentation === "application").entry));
    if (key === "old" || item.kind === "formal") await verifySource(key === "old" ? previous.repo : historicalCandidate?.repo ?? repo, source, item.sourceCommit);
    packages[key] = { ...item, source, archive, manifest, entries: inspected.entries };
  }
  validateDeclarations(packages.old.manifest, packages.candidate.manifest, profile);
  return { contract: input.contract, profile, platformSha: input.platformSha, old: packages.old, candidate: packages.candidate };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const repo = path.resolve(import.meta.dirname, "../..");
  const value = await loadQualification(repo, process.argv[2]);
  console.log(JSON.stringify({
    contract: value.contract, platformSha: value.platformSha,
    old: { version: value.old.manifest.version, entities: value.old.manifest.permissions.model.entities.length, rules: value.old.manifest.permissions.transactions.rules.length },
    candidate: { kind: value.candidate.kind, provenance: value.candidate.provenance, version: value.candidate.manifest.version,
      entities: value.candidate.manifest.permissions.model.entities.length, rules: value.candidate.manifest.permissions.transactions.rules.length },
  }));
}
