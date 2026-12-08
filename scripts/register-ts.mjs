// 注册解析钩子：把无扩展名的相对导入补成 .ts（只在 eval 时使用）
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (err) {
      const isRelative = specifier.startsWith("./") || specifier.startsWith("../");
      const hasExt = /\.[a-z]+$/i.test(specifier);
      if (isRelative && !hasExt) {
        return nextResolve(`${specifier}.ts`, context);
      }
      throw err;
    }
  },
});
