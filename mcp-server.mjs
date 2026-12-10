/**
 * MCP 启动器。
 *
 * 为什么不直接在 package.json 里用 `node --import ... src/mcp/server.ts`：
 *   - 外部客户端（Claude Desktop / Cursor）配置的是**绝对路径**，
 *     而 Windows 下 `--import` 只接受 `file://` URL 或相对路径，配起来很容易踩坑；
 *   - 由这个 .mjs 自己装解析钩子，外部只需要一个文件路径，零参数。
 *
 * 用法（Claude Desktop 配置）：
 *   {
 *     "mcpServers": {
 *       "novelhelper": {
 *         "command": "node",
 *         "args": ["D:\\Projects\\NovelHelper\\mcp-server.mjs"]
 *       }
 *     }
 *   }
 */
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

// 入口固定为项目内的 TS 文件，cwd 由 server.ts 自己纠正
await import("./src/mcp/server.ts");
