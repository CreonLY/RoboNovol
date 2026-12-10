import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  getCharacter,
  getSceneMemory,
  listOpenThreads,
  readConstraintsRaw,
  readConstraintsSummary,
  searchHistory,
  searchLore,
} from "../lib/mcp/data";

/**
 * NovelHelper MCP Server（stdio，只读）。
 *
 * 定位：把"这本书的设定与状态"暴露给外部 Agent（Claude Desktop / Cursor / 其他写作工具）。
 * **不是**给本应用内部用的——内部仍然直连数据库，绕 MCP 只会多一层序列化。
 *
 * 安全边界：
 *   - 全部只读，没有任何写工具
 *   - 读到的是本机 SQLite 与项目文件，不联网
 *   - 外部 Agent 只能看到这里声明的操作，拿不到库
 *
 * 注意：stdio 传输会把 stdout 当作协议通道，**任何 console.log 都会破坏协议**。
 * 需要日志请写 stderr。
 */

// 外部客户端（Claude Desktop / Cursor）启动子进程时 cwd 不一定是项目根。
// 不修正的话 SQLite 会在别人的工作目录里新建一个空库——静默的灾难。
import path from "node:path";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "../..");
if (process.cwd() !== PROJECT_ROOT) {
  process.chdir(PROJECT_ROOT);
}
process.env.NOVELHELPER_DATA_DIR ??= path.join(PROJECT_ROOT, "data");

const server = new McpServer({ name: "novelhelper", version: "0.1.0" });

const text = (data: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
});

server.registerTool(
  "get_character",
  {
    title: "取人物卡",
    description:
      "按名字取一个人物卡：目标、当前状态、已知、不知道、行为约束、最近出场章节。" +
      "写对话或做决策前用它确认「这个角色此刻知道什么」。",
    inputSchema: { name: z.string().min(1).describe("人物名，需与建档名逐字一致") },
  },
  async ({ name }) => {
    const card = getCharacter(name);
    if (!card) {
      return text({
        error: `未建档角色：${name}`,
        hint: "用 list_open_threads 或 search_lore 确认名字；不要凭空发明角色",
      });
    }
    return text(card);
  },
);

server.registerTool(
  "list_open_threads",
  {
    title: "列出进行中的线索",
    description:
      "列出所有未回收的线索（明线/支线/伏笔），含埋设章、计划回收章与是否逾期。" +
      "用于检查「还有哪些伏笔没埋完」。",
    inputSchema: {},
  },
  async () => text(listOpenThreads()),
);

server.registerTool(
  "search_lore",
  {
    title: "检索设定",
    description:
      "按关键词检索设定：人物、线索、情境记忆。**当前是子串匹配，不是向量检索**——" +
      "用具体名词（人名、地名、物件名）查，效果最好。",
    inputSchema: {
      query: z.string().min(1).describe("关键词，如「铜钥匙」「司命司」"),
      k: z.number().int().min(1).max(20).optional().describe("返回条数，默认 5"),
    },
  },
  async ({ query, k }) => text({ query, hits: searchLore(query, k ?? 5) }),
);

server.registerTool(
  "search_history",
  {
    title: "检索历史章节",
    description:
      "在已生成章节的正文与摘要里按关键词检索，返回章节号、标题、摘要与命中片段。" +
      "用于回答「这件事之前发生过吗」。",
    inputSchema: {
      query: z.string().min(1),
      k: z.number().int().min(1).max(20).optional().describe("返回章数，默认 3"),
    },
  },
  async ({ query, k }) => text({ query, hits: searchHistory(query, k ?? 3) }),
);

server.registerTool(
  "get_scene_memory",
  {
    title: "取近期情境",
    description:
      "取最近几章的环境事实（会过期的短期记忆），可按地点/对象过滤。" +
      "这些事「角色离开后仍然成立」，所以查它们不要查人物卡。",
    inputSchema: {
      subject: z.string().optional().describe("地点或范围，如「棚屋」；留空取全部"),
    },
  },
  async ({ subject }) => text(getSceneMemory(subject)),
);

server.registerTool(
  "get_constraints",
  {
    title: "取世界规则",
    description:
      "取本书的硬约束清单（id / 名称 / 作用域 / 规则原文）。写任何情节前先读它，" +
      "违反有代价的约束必须当场兑现。",
    inputSchema: {},
  },
  async () => text(readConstraintsSummary()),
);

server.registerResource(
  "constraints-file",
  "novel://constraints",
  {
    title: "constraints.json 原文",
    description: "世界规则文件原文（JSONC，含注释）",
    mimeType: "application/json",
  },
  async (uri) => ({
    contents: [{ uri: uri.href, mimeType: "application/json", text: readConstraintsRaw() }],
  }),
);

await server.connect(new StdioServerTransport());
console.error("[novelhelper-mcp] ready (stdio, read-only)");
