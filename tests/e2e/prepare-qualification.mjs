import { historicalSource } from "../helpers/baselines.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { loadQualification, qualificationProfiles, validateDeclarations } from "./qualification.mjs";
import { writePluginTree } from "./qualification-source.mjs";

assert.ok(process.argv.length <= 3 && (!process.argv[2] || ["--delivery", "--invoice", "--reports", "--overview"].includes(process.argv[2])), "Usage: prepare-qualification.mjs [--delivery|--invoice|--reports|--overview]");
const profile = process.argv[2]?.slice(2) ?? "planning", profileInfo = qualificationProfiles[profile];
const previous = historicalSource(profileInfo.version);
const repo = path.resolve(import.meta.dirname, "../..");
const git = (...args) => execFileSync("git", args, { cwd: repo });
const candidate = profileInfo.candidateVersion
  ? historicalSource(profileInfo.candidateVersion)
  : {repo, commit: git("rev-parse", "HEAD").toString().trim()};
const {commit} = candidate;
const platformSha = git("-C", ".platform/vibetable", "rev-parse", "HEAD").toString().trim();
const input = {
  contract: "pmvt.host-model-qualification.v1", profile, platformSha,
  old: { source: "old-source", package: "old.vtplugin", sourceCommit: previous.commit },
  candidate: { source: "candidate-source", package: "candidate.vtplugin", sourceCommit: commit,
    kind: "formal", provenance: "Committed plugin tree at " + commit },
};
const declaration = source => JSON.parse(git("-C", source.repo, "show", source.commit + ":plugin/manifest.json"));
validateDeclarations(declaration(previous), declaration(candidate), profile);
let runtime = repo;
for (const part of [".ai-flow", "runtime"]) {
  runtime = path.join(runtime, part);
  if (!fs.existsSync(runtime)) fs.mkdirSync(runtime);
  assert.equal(fs.realpathSync.native(runtime), runtime, "E2E preparation needs a local directory in this checkout");
}
const root = path.join(runtime, profileInfo.directory);
const inputFile = path.join(root, "input.json");
if (fs.existsSync(root)) {
  const previous = await loadQualification(repo, inputFile);
  assert.equal(previous.platformSha, platformSha, "Existing evidence belongs to a different host");
  assert.equal(previous.candidate.sourceCommit, commit, "Existing evidence belongs to a different plugin commit");
} else {
  const staging = fs.mkdtempSync(path.join(runtime, "prepare-model-"));
  console.log("Preparing committed sources in " + staging);
  for (const item of [input.old, input.candidate]) {
    const sources = path.join(staging, item.source);
    writePluginTree(item === input.old ? previous.repo : candidate.repo, item.sourceCommit, sources);
    for (const args of [["build", sources], ["pack", sources, "--output", path.join(staging, item.package)]]) {
      execFileSync(process.execPath, ["scripts/vt.mjs", ...args], { cwd: repo, stdio: "inherit" });
    }
  }
  fs.writeFileSync(path.join(staging, "input.json"), JSON.stringify(input, null, 2));
  fs.renameSync(staging, root);
  await loadQualification(repo, inputFile);
}
console.log(inputFile);
