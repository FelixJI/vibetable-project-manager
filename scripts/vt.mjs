#!/usr/bin/env node
/**
 * 包装真实平台 CLI（.platform/vibetable/scripts/vibetable_plugin.py）：
 * - 先用最小 Git 语义校验固定 checkout（HEAD=固定 SHA 且工作区干净），不凭脏源码冒充固定工具链；
 * - 经根 uv 最小环境运行（uv run --frozen --no-sync，依赖见 pyproject.toml/uv.lock）；
 * - 把根 node_modules 的 esbuild 通过 VIBETABLE_ESBUILD_JS 提供给 CLI（插件包目录自身不装依赖）。
 * 用法：node scripts/vt.mjs <validate|build|pack|test> plugin [--json|--output dist/...]
 */
import { spawnSync, execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const PINNED_SHA = "583656cb19121baf841be073855fb0c8e48cb08e";
const root = join(fileURLToPath(new URL("..", import.meta.url)));
const platform = join(root, ".platform", "vibetable");
const esbuild = join(root, "node_modules", "esbuild", "lib", "main.js");
const cli = join(platform, "scripts", "vibetable_plugin.py");

if (!existsSync(esbuild)) {
  console.error("缺少 esbuild 依赖（node_modules/esbuild）：请先在仓库根执行 npm ci。");
  process.exit(1);
}
if (!existsSync(cli)) {
  console.error("缺少固定平台检出（.platform/vibetable）：请先执行 node scripts/fetch-platform.mjs。");
  process.exit(1);
}
try {
  const head = execFileSync("git", ["-C", platform, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const dirty = execFileSync("git", ["-C", platform, "status", "--porcelain"], { encoding: "utf8" }).trim();
  if (head !== PINNED_SHA || dirty) {
    console.error(`固定平台校验失败：HEAD=${head}${dirty ? " 工作区不干净" : ""}；请恢复 .platform/vibetable 到 ${PINNED_SHA}。`);
    process.exit(1);
  }
} catch (error) {
  console.error(`无法校验平台检出：${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

const args = ["run", "--frozen", "--no-sync", "python", cli, ...process.argv.slice(2)];
const result = spawnSync("uv", args, {
  stdio: "inherit",
  cwd: root,
  env: { ...process.env, VIBETABLE_ESBUILD_JS: esbuild },
});
if (result.error) {
  console.error(`无法启动 uv：${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
