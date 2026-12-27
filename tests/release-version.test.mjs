import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { nextReleaseVersion } from "../scripts/release-version.mjs";

test("按数值最高的稳定标签递增，低位依 SemVer 归零", () => {
  const tags = ["v0.9.10", "v0.10.3", "v0.10.11", "v8.0.0-rc.1", "v9.0.0+build", "v01.0.0"];
  assert.equal(nextReleaseVersion("0.7.0", tags, "patch"), "0.10.12");
  assert.equal(nextReleaseVersion("0.7.0", tags, "minor"), "0.11.0");
  assert.equal(nextReleaseVersion("0.7.0", tags, "major"), "1.0.0");
});

test("manifest 提供初始版本与最低基线", () => {
  assert.equal(nextReleaseVersion("0.7.0", [], "patch"), "0.7.1");
  assert.equal(nextReleaseVersion("0.7.0", ["v0.6.99"], "minor"), "0.8.0");
  assert.equal(nextReleaseVersion("0.7.0", ["v1.2.9007199254740993"], "patch"), "1.2.9007199254740994");
});

test("拒绝未知的发布级别或非稳定的 manifest 版本", () => {
  assert.throws(() => nextReleaseVersion("0.7.0", [], "prepatch"), /发布级别/);
  for (const version of ["01.2.3", "1.2.3-rc.1", "1.2.3+build", "1.2.3\n", null]) {
    assert.throws(() => nextReleaseVersion(version, [], "patch"), /稳定版本/);
  }
});

test("为打包和发布重建同一个版本提交，保持原分支与其他 manifest 字段", (t) => {
  const root = mkdtempSync(join(tmpdir(), "pmvt-release-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const manifestPath = "plugin/manifest.json";
  const script = fileURLToPath(new URL("../scripts/release-version.mjs", import.meta.url));
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const prepare = (cwd) =>
    execFileSync(process.execPath, [script, "commit", "0.8.0"], { cwd, encoding: "utf8" }).trim();
  const source = join(root, "source");
  const windows = join(root, "windows");

  git(root, "init", "--quiet", source);
  git(source, "config", "core.autocrlf", "false");
  mkdirSync(join(source, "plugin"));
  const manifest = '{\n  "version": "0.7.0",\n  "schema": {"version": "unchanged"}\n}\n';
  writeFileSync(join(source, manifestPath), manifest);
  git(source, "add", "--", manifestPath);
  git(source, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
    "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "base");
  const base = git(source, "rev-parse", "HEAD");
  git(root, "clone", "--quiet", "-c", "core.autocrlf=true", source, windows);
  assert.match(readFileSync(join(windows, manifestPath), "utf8"), /\r\n/);

  const releaseCommit = prepare(source);
  assert.equal(prepare(windows), releaseCommit);
  assert.equal(git(source, "rev-parse", releaseCommit + "^"), base);
  assert.equal(git(source, "rev-parse", "HEAD"), base);
  assert.equal(git(windows, "rev-parse", "HEAD"), base);
  assert.equal(git(source, "diff", "--name-only", base, releaseCommit), manifestPath);
  assert.equal(git(source, "show", releaseCommit + ":" + manifestPath), manifest.replace("0.7.0", "0.8.0").trim());
  assert.equal(readFileSync(join(windows, manifestPath), "utf8"), manifest.replace("0.7.0", "0.8.0"));
});
