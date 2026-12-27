#!/usr/bin/env node
/**
 * 获取固定平台检出（.platform/vibetable @ 583656cb19121baf841be073855fb0c8e48cb08e）。
 * 只读消费 SDK 与打包 CLI；本脚本不修改平台仓内容。已存在且 HEAD 一致、工作区干净时直接跳过。
 * 用法：node scripts/fetch-platform.mjs（无第三方依赖）。
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const REPO_URL = "https://github.com/FelixJI/VibeTable.git";
const PINNED_SHA = "583656cb19121baf841be073855fb0c8e48cb08e";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const target = join(root, ".platform", "vibetable");

const git = (...args) => execFileSync("git", [...args], { cwd: target, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();

function verifyPinned(label) {
  const head = git("rev-parse", "HEAD");
  if (head !== PINNED_SHA) {
    console.error(`${label}：.platform/vibetable HEAD=${head} 与固定 SHA 不一致；该目录由维护者维护，不自动改动。`);
    process.exit(1);
  }
  const dirty = git("status", "--porcelain");
  if (dirty) {
    console.error(`${label}：.platform/vibetable 工作区不干净，不能据此证明固定工具链：\n${dirty}`);
    process.exit(1);
  }
}

if (existsSync(join(target, ".git"))) {
  verifyPinned("校验现有检出");
  console.log(`.platform/vibetable 已固定在 ${PINNED_SHA} 且工作区干净，跳过。`);
  process.exit(0);
}

console.log(`克隆 ${REPO_URL} @ ${PINNED_SHA} 到 .platform/vibetable …`);
execFileSync("git", ["clone", "--filter=blob:none", "--no-checkout", REPO_URL, target], { stdio: "inherit" });
git("checkout", PINNED_SHA);
verifyPinned("校验新检出");
console.log("平台检出完成（只读）：SDK=.platform/vibetable/sdk/plugin，CLI=.platform/vibetable/scripts/vibetable_plugin.py");
