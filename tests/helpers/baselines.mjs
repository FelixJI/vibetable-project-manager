import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
import assert from "node:assert/strict";

export function baselineManifest(version) {
  assert.match(version, /^0\.[2-6]\.0$/);
  const manifest = JSON.parse(readFileSync(new URL(`../../fixtures/manifests/${version}.json`, import.meta.url), "utf8"));
  assert.equal(manifest.version, version);
  return manifest;
}

// 桌面回归需要完整源码，不能用一份旧声明代替旧版安装包。
export function historicalSource(version, config = process.env.PMVT_LEGACY_CONFIG) {
  assert.ok(config && isAbsolute(config), "请先提供 PMVT_LEGACY_CONFIG，参见 tests/e2e/README.md");
  const { repo, commits } = JSON.parse(readFileSync(config, "utf8").replace(/^\uFEFF/, ""));
  assert.ok(isAbsolute(repo));
  const commit = commits[version];
  assert.match(commit, /^[a-f0-9]{40}$/, `缺少 ${version} 的历史提交`);
  const text = execFileSync("git", ["show", commit + ":plugin/manifest.json"], { cwd: repo, encoding: "utf8" });
  assert.deepEqual(JSON.parse(text), baselineManifest(version), `历史声明与 ${version} 不一致`);
  return {repo, commit};
}
