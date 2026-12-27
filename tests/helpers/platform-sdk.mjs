import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { transformSync } from "esbuild";

// 固定 SDK 入口是 TS，内部使用 .js 说明符和构造函数参数属性。
// 仅在导入期间转换 SDK，插件直接按仓库源码加载，避免临时打包掩盖覆盖率。
const sdkRoot = new URL("./", import.meta.resolve("@vibetable/plugin-sdk")).href;
export async function withPlatformSdk(load) {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL?.startsWith(sdkRoot) && specifier.startsWith("./") && specifier.endsWith(".js")) {
        return nextResolve(specifier.slice(0, -3) + ".ts", context);
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (!url.startsWith(sdkRoot) || !url.endsWith(".ts")) return nextLoad(url, context);
      const { code: source } = transformSync(readFileSync(new URL(url), "utf8"), { loader: "ts", format: "esm", sourcefile: url });
      return { format: "module", source, shortCircuit: true };
    },
  });
  try { return await load(); }
  finally { hooks.deregister(); }
}
