import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const manifestPath = "plugin/manifest.json";
const stableVersion = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;

function parseStableVersion(value) {
  if (typeof value !== "string") return null;
  const match = stableVersion.exec(value);
  return match?.[0] === value ? match.slice(1).map(BigInt) : null;
}

export function nextReleaseVersion(manifestVersion, tags, bump) {
  let version = parseStableVersion(manifestVersion);
  if (!version) throw new Error("manifest 版本必须是稳定版本 X.Y.Z");

  for (const tag of tags) {
    const candidate = tag.startsWith("v") ? parseStableVersion(tag.slice(1)) : null;
    if (!candidate) continue;
    const firstDifference = candidate.findIndex((part, index) => part !== version[index]);
    if (firstDifference >= 0 && candidate[firstDifference] > version[firstDifference]) {
      version = candidate;
    }
  }

  const [major, minor, patch] = version;
  switch (bump) {
    case "patch": return [major, minor, patch + 1n].join(".");
    case "minor": return [major, minor + 1n, 0n].join(".");
    case "major": return [major + 1n, 0n, 0n].join(".");
    default: throw new Error("发布级别必须为 patch、minor 或 major");
  }
}

function git(args, options) {
  return execFileSync("git", args, { encoding: "utf8", ...options });
}

function createReleaseCommit(version) {
  if (!parseStableVersion(version)) throw new Error("待发布版本必须是稳定版本 X.Y.Z");
  if (git(["diff", "--cached", "--name-only", "HEAD"]).trim()) {
    throw new Error("发版准备要求 Git 暂存区无改动");
  }
  const manifest = git(["show", "HEAD:" + manifestPath]);
  const updated = manifest.replace(/^  "version": "[^"\r\n]+",/m, '  "version": "' + version + '",');
  if (updated === manifest || JSON.parse(updated).version !== version) {
    throw new Error("无法更新 manifest 顶层 version");
  }

  // 使用 Git 原始文本，保证 Windows 打包与 Linux 发布写入相同的树。
  writeFileSync(manifestPath, updated);
  git(["-c", "core.autocrlf=false", "add", "--", manifestPath]);
  const tree = git(["write-tree"]).trim();
  const date = "@" + git(["show", "-s", "--format=%ct", "HEAD"]).trim() + " +0000";
  return git(["-c", "commit.gpgSign=false", "commit-tree", tree, "-p", "HEAD", "-F", "-"], {
    input: "chore(release): 准备 v" + version + "\n",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "github-actions[bot]",
      GIT_AUTHOR_EMAIL: "41898282+github-actions[bot]@users.noreply.github.com",
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_NAME: "github-actions[bot]",
      GIT_COMMITTER_EMAIL: "41898282+github-actions[bot]@users.noreply.github.com",
      GIT_COMMITTER_DATE: date,
    },
  }).trim();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command, value] = process.argv.slice(2);
  if (command === "next") {
    const manifest = JSON.parse(git(["show", "HEAD:" + manifestPath]));
    const tags = git(["tag", "--list", "v*"]).trim().split(/\r?\n/);
    console.log(nextReleaseVersion(manifest.version, tags, value));
  } else if (command === "commit") {
    console.log(createReleaseCommit(value));
  } else {
    throw new Error("用法：node scripts/release-version.mjs next|commit <参数>");
  }
}
