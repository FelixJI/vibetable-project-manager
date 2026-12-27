import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

/**
 * 结构卫生检查（真实可执行，但只覆盖结构——不冒充完整隐私检测）：
 * - 仓库文本文件不包含本机绝对路径
 * - 无二进制/Office/图片等源外附件扩展名
 * - manifest 与页面入口一致、无运行时网络域名
 * - 语料 JSON 可解析
 */

const root = join(fileURLToPath(new URL("..", import.meta.url)));
const IGNORED = new Set([".git", "node_modules", "dist", ".platform", ".venv", ".ai-flow", "build"]);
const TEXT_EXTENSIONS = new Set([".ts", ".mjs", ".js", ".json", ".md", ".html", ".css", ".yml", ".yaml", ".txt", ".gitignore", ".npmrc", ".lock"]);
const FORBIDDEN_EXTENSIONS = new Set([".xlsx", ".xls", ".docx", ".doc", ".pdf", ".zip", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".exe", ".dll", ".7z", ".rar", ".pptx"]);
const ABSOLUTE_PATH_PATTERN = new RegExp(
  ["[Cc]:[\\\\/](Users|Windows|Program Files)", "/Us" + "ers/", "/ho" + "me/", "%USER" + "PROFILE%"].join("|"),
);

function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(path);
    else yield path;
  }
}

const files = [...walk(root)];

test("无禁止的二进制/附件扩展名文件", () => {
  const violations = files.filter((file) => FORBIDDEN_EXTENSIONS.has(extensionOf(file)));
  assert.deepEqual(violations.map((file) => file.replace(root, "")), []);
});

test("文本文件不含本机绝对路径", () => {
  const violations = [];
  for (const file of files) {
    if (!TEXT_EXTENSIONS.has(extensionOf(file))) continue;
    if (statSync(file).size > 1024 * 1024) continue;
    const text = readFileSync(file, "utf8");
    if (ABSOLUTE_PATH_PATTERN.test(text)) violations.push(file.replace(root, ""));
  }
  assert.deepEqual(violations, []);
});

test("manifest 合法：application 入口存在、无网络域名、恢复存储与只读扩展授权", () => {
  const manifest = JSON.parse(readFileSync(join(root, "plugin", "manifest.json"), "utf8"));
  assert.equal(manifest["$schema"], "vibetable.plugin-manifest.v2");
  assert.equal(manifest.permissions.privateStorage, true);
  assert.deepEqual(manifest.permissions.network.domains, []);
  assert.deepEqual(manifest.permissions.data, [{collection:"$active",operations:["read","query"],fields:["*"]}]);
  assert.ok(manifest.permissions.model);
  assert.ok(manifest.permissions.transactions);
  const action = manifest.actions.find((a) => a.presentation === "application");
  assert.ok(action);
  assert.ok(readFileSync(join(root, "plugin", action.entry), "utf8").includes("../dist/app.js"));
});

test("页面引用的脚本源文件存在", () => {
  const html = readFileSync(join(root, "plugin", "ui", "index.html"), "utf8");
  assert.ok(html.includes('src="../dist/app.js"'));
  assert.ok(readFileSync(join(root, "plugin", "src", "app.ts"), "utf8").length > 0);
});

test("语料目录只包含六个 T 代码 JSON", () => {
  const corpusDir = join(root, "fixtures", "corpus");
  const names = readdirSync(corpusDir).sort();
  assert.deepEqual(names, ["t01.json", "t02.json", "t03.json", "t04.json", "t05.json", "t06.json"]);
  for (const name of names) JSON.parse(readFileSync(join(corpusDir, name), "utf8"));
});

function extensionOf(file) {
  const name = file.split(/[\\/]/).pop();
  const dot = name.lastIndexOf(".");
  return dot === -1 ? name : name.slice(dot).toLowerCase();
}
