# NovelHelper

面向长篇网络小说创作的单机 Agent 应用。
核心不是"让模型写一章"，而是**让一部长篇在 200 章之后仍然自洽**。

## 架构分层

| 层 | 职责 | 对应传统后端 |
|---|---|---|
| `src/app/api/*` | 接入层：REST + SSE | Controller |
| `src/lib/agent/loop.ts` | Run / Step 状态机，落盘可续跑 | 事务 + WAL |
| `src/lib/agent/assembler.ts` | 上下文装配（分层 + 预算裁剪） | 查询组装 + 缓存 |
| `src/lib/agent/workflow.ts` | 章纲 → 正文 → 验收 → 修订 的 SOP | Service 层流程 |
| `src/lib/agent/critic-core.ts` | 零成本判定 + 动作决策（纯函数） | 校验器 |
| `src/lib/agent/critic.ts` | LLM 验收与定向重写 | 外部校验服务 |
| `src/lib/llm/gateway.ts` | 重试 / 超时 / 计量 / 契约校验 | RPC 网关 + DAO |
| `src/lib/project/manifest.ts` | 项目法条加载与校验（JSONC） | 配置中心 |
| `src/lib/db.ts` | SQLite 状态模型 | 持久化层 |
| `src/skills/**/*.md` | 提示词 SOP，带版本 | 配置即代码 |

## 项目约束（`projects/<项目>/constraints.json`）

**不变的是法条（文件），会变的是状态（数据库）。**

`constraints.json` 是每本书一份的配置，用 JSONC（允许注释）。每条约束声明：

| 字段 | 说明 |
|---|---|
| `id` | 稳定标识，章节内容靠它引用，**改了内容也不许改 id** |
| `scope` | `world` / `character` / `chapter` / `text` |
| `statement` | 规则原文，喂给生成模型 |
| `cost` | 可选。守规价 `baseline`、违约价 `violation`、升级判据 `escalation` |
| `enforcement` | `reference` / `numeric_range` / `forbidden_pattern` / `llm_rubric` |
| `severity` | `high` / `medium` / `low` |
| `onViolation` | `block` / `rewrite` / `warn` |

`enforcement.type` 决定谁来判定：前三类由**代码**零成本判定，`llm_rubric` 才交给 critic。
原则：能用查表和正则判的，绝不交给 LLM。

生成器只看到 `statement` + `cost`；`rubric` 只给 critic。**判据不能让选手看见**，否则它会开始应试作文。

## 快速开始

要求 **Node.js ≥ 22.5**（用到内置 `node:sqlite`，无需原生编译）。本机实测：Node 24 / Node 26 均可用。

> **注意**：Node 25 起官方已移除 `corepack`，`corepack enable` 不再可用。本项目因此改用 npm，
> 不需要任何额外的包管理器。

```powershell
cd D:\Projects\NovelHelper
npm install
npm run dev          # http://127.0.0.1:3000
```

首次打开：

1. 在「模型网关」里填 Base URL + 模型名 + API Key，保存。
   - DeepSeek 官方：`https://api.deepseek.com/v1`，模型 `deepseek-chat`
   - 中转站：填它给的 `/v1` 地址即可，协议一致
2. 在「作品设定」填标题、题材、核心设定、风格样本（贴你自己的旧文，用于模仿句长与对话密度）。
3. 填章序与本章要求，点「生成本章」。

密钥只写在本地 `data/novel.db`，接口只回传掩码，不会发到浏览器。

## 已实现（v0.2）

- 模型网关：OpenAI 兼容端点、3 次指数退避重试、超时、调用记账、`response_format` 不支持时自动降级
- 结构化输出：zod 契约校验 + 失败回灌修复（最多 2 次），仍失败则显式报错
- 上下文装配：L0 宪章 / L1 状态 / L2 风格样本 / L3 局部上下文，超预算时只裁可选项
- Agent Loop：Run + Step 落盘，每步内容入库，支持事后回放
- 章纲 → 正文 → 验收 → 修订 四段式流水线，SSE 流式推送
- 项目法条外置到 `constraints.json`，章纲只引用 `obligations[]`，不再有 cost 专用字段
- 章纲契约按"本章意图 + 项目法条"动态构建：不许发明约束、违约必须写升级维度
- Critic：代码判定（正则/字数/引用）→ LLM 判定（rubric）→ 代码决策（accept/rewrite/block）
- 定向重写：只改被判 fail 的问题，保留其余文字
- 线索表：章纲声明的埋伏笔/收伏笔由代码写入，不交给模型
- 工作台 UI：模型配置、作品设定、章节意图、步骤状态、上下文构成、校验结果可视化

## 数据模型（`data/novel.db`）

| 表 | 作用 |
|---|---|
| `projects` | 作品设定、风格样本 |
| `characters` | 人物卡，含 `knows` / `doesnt_know` 信息边界 |
| `threads` | 明线/支线/伏笔，含计划回收章与逾期判定 |
| `chapters` | 章纲（JSON）+ 正文 + 状态门禁 |
| `runs` | 一次生成任务（含本章意图） |
| `steps` | 任务内的节点，落盘可续跑 |
| `llm_calls` | 每次模型调用：token、耗时、重试次数、错误 |

> 世界规则**不在库里**，在 `projects/yaqing/constraints.json`。

## SSE 事件协议

```
{"type":"run","runId":"...","chapterIdx":1}
{"type":"step","name":"outline","status":"running"}
{"type":"context","step":"outline","sections":[...],"totalTokens":812,"budget":12000}
{"type":"outline","data":{...},"chapterId":"..."}
{"type":"delta","text":"……"}
{"type":"usage","usage":{"promptTokens":900,"completionTokens":1200}}
{"type":"verdicts","verdicts":[{"constraintId":"vow-1","status":"fail","why":"..."}]}
{"type":"decision","action":"rewrite","reasons":["..."]}
{"type":"revision","text":"（修订后的完整正文）"}
{"type":"done","words":2600,"decision":"rewrite"}
{"type":"error","message":"..."}
```

## 回归测试

```powershell
npm run eval
```

30 条断言，分三组：

- **契约校验**（10）：角色/线索/义务引用、字段长度、字数区间
- **决策与判定**（6）：block > rewrite > accept、unclear 不阻断、同 id 判定去重
- **章末写回**（11）：未出场角色丢弃、状态合并、knows 去重、线索 advance/payoff/plant、已回收不复活、情境 hits 与 TTL 过期

前 16 条打在纯函数上；写回那 11 条跑在**临时数据库**里（`NOVELHELPER_DATA_DIR` 指向系统临时目录），**绝不碰 `data/novel.db`**。
全部用例都不调模型，几秒出结果。每一条都对应一次真实踩过的坑；改 prompt 或契约前先跑一遍。

## 环境说明

- 包管理用 **npm**（Node 自带）。Node 25+ 已移除 corepack，`corepack enable` 不存在。
- `npm run build` 需要能 fork 子进程（Next 的静态生成），在受限沙箱里会报 `spawn EPERM`。
- 若 npm 报 `EPERM mkdir ...\npm-cache`，说明默认缓存在受限目录外，用
  `npm install --cache .npm-cache` 指到项目内。

## 下一步

1. 人物卡 / 约束文件编辑 UI（当前都靠直接改文件或写库）
2. RAG：范文库 / 设定库 / 历史摘要三个 collection，接检索
3. Eval：把真实失败样本固化成回归集，改 prompt 前先跑一遍
4. 章节快照：约束会改，历史章节要记录当时的 `constraintsVersion` 与原文
4. Eval：20 条黄金样本 + 自动打分，改 prompt 前先跑回归
