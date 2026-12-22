<p align="center">
  <img src="public/robonovol-logo.png" alt="RoboNovol — Human Literary Craft ↔ Stateful AI Co-Author" width="760" />
</p>

<h1 align="center">RoboNovol</h1>

<p align="center">
  <strong>分层上下文 · 故事状态机 · 契约护栏 · 双卡风格编译 · 多模型去 AI 味</strong><br />
  面向长篇文学创作者的单机 Agent 写作工坊——核心不是“让模型硬写一章”，而是让一部长篇在 200 章之后依然逻辑自洽、人味不丢。
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-blue.svg" alt="License: Apache-2.0" /></a>
  <img src="https://img.shields.io/badge/Node.js-%E2%89%A522.5-339933.svg" alt="Node.js >= 22.5" />
  <img src="https://img.shields.io/badge/Next.js-15-000000.svg" alt="Next.js 15" />
  <img src="https://img.shields.io/badge/SQLite-Built--in_WAL-003B57.svg" alt="SQLite Built-in" />
  <img src="https://img.shields.io/badge/Evals-63%2F63_Passing-22c55e.svg" alt="63/63 Evals Passing" />
</p>

> **名字由来**：左半边 `Robo` 是小机器人的机械双眸，右半边 `Novol` 的 `o-v-o` 是阅读时的圆框鼻眼镜——两者隔页对视，象征**人机契约共创**而非“一键口水文”。

---

## 核心能力全景

- **五阶段人机协商工作流（[design.md](design.md)）**
  - **阶段 1 · 故事设定（`/bible`）**：主视口双 Tab 展示 Story Bible 与卷级骨架；支持上传 `.txt / .md` 提纲一键抽取、右侧全高 Copilot 访谈抽屉与 SQLite 对话历史持久化。
  - **阶段 2 · 卷级骨架**：按卷规划总章数、核心冲突、关键事件与新开线索，确认后由 `assembler` 自动按章序定位并注入当前卷与下一卷。
  - **阶段 3 · 章节契约（HITL 门禁）**：章纲按「项目法条 + 本章意图 + 挂载结构卡」动态构建 Zod 契约；生成后暂停供人工编辑批准，冻结 `contract_version` 并受并发租约与章节乐观锁保护。
  - **阶段 4 · 流式生成、并行审阅与局部润色**：SSE 实时推流 → 专职三席并行 Critic（法条 / 信息边界 / 拍点覆盖）→ 代码决策（`block > rewrite > accept`）→ 定向重写 → De-Slop 段落级异构手术润色 → 原子化章末状态写回。
  - **阶段 5 · 世界状态投影与变更传播**：独立顶级「世界状态」Tab（角色 / 线索 / 情境记忆三层记忆模型），人工修改设定记入审计日志并经 `chapter_refs` 反向标记受影响章节 `stale`。
- **双卡工坊（`/cards`）**
  - **风格卡（Style Card）**：跨章分层抽样 + Map-Reduce 共识去噪（隔离单章孤例），量化句长 / 对话比 / 段落上限 DNA + 7 类场景 exemplar；正文按 `sceneTypes` 精准路由，DNA 偏离仅告警不阻断；支持自定义 20~600 字大纲做 A/B 试金石盲测。
  - **结构卡（Structure Card）**：去实体化 AST 统计反编译为章型模板与命名空间约束包，接入四级确定性约束合并器（`章 override > 卷 policy > 结构卡 > 全局默认`）。
  - **双存储与防注入沙箱**：同时写入 `cards/`（便于同好分享 Git/JSON）与 SQLite（UUID `serial_number` + 手动版本锁）；导入外部卡片强制经过 Prompt 注入拦截，外部结构卡 `block` 权限自动降级 `warn`。
- **通用多模型去 AI 味系统（De-Slop）**
  - 内置 `generic / deepseek / claude / gpt` 小说规则包，支持订阅外部 GitHub Raw Feed（`json-pack` / `markdown-list`），内置 ReDoS 静态正则防护与 SQLite 时间戳版本历史，远端失效自动优雅回退至最新缓存版本。
  - 三层纯代码扫描（L1 高频套语 / L2 句式频次配额 / L3 跨章 5-gram 复读与专名白名单豁免），命中超标段落后由 `polish` 席位（推荐路由异构模型）执行段落级局部润色，并经人名守恒、长度漂移、降分验证与单段隔离回滚守卫。
- **多项目管理工作台与系统治理**
  - 左侧随屏浮动项目管理树（项目切换、新建项目、章节快照一键恢复、新章默认承接前一章）、人类友好的章节标题续跑下拉。
  - 独立「系统设置」页（`/settings`）：左分类导航 + 右配置面板，集中管理 OpenAI 兼容端点、本地密钥（绝不回传明文）、**10 席位异构模型路由**、日/夜双主题（同步切换浏览器标签 Favicon）以及动态读取 `languages/*.json` 的多语言切换（内置简中 / English）。
  - **只读 MCP Server**（`mcp-server.mjs`）：通过 stdio 向外部 IDE / Agent 暴露角色档案、线索账本、情境记忆与生效法条。

---

## 架构分层

| 层 | 核心模块 | 职责 | 对应传统后端 |
|---|---|---|---|
| 接入层 | `src/app/api/*` | REST + SSE 流式推送 + 输入契约校验 | Controller / API Gateway |
| 运行底座 | `src/lib/agent/loop.ts` | Run / Step 持久化状态机、并发租约、断点续跑 | 分布式事务 + WAL |
| 上下文引擎 | `src/lib/agent/assembler.ts` | 分层上下文装配（L0~L3）、卷纲定位、预算裁剪 | Query Assembler |
| 流程编排 | `src/lib/agent/workflow.ts` | 章纲 → 审批 → 正文 → 审阅 → 重写 → 去味 → 写回 | Service 层 SOP |
| 审阅与校验 | `src/lib/agent/critic-core.ts`, `critic.ts` | 零成本代码判定 + 三席并行专职审阅 + 确定性动作决策 | Validator / Rule Engine |
| 双卡与去味 | `src/lib/cards/*`, `src/lib/slop/*` | 风格/结构离线编译、四级约束合并、De-Slop 扫描与手术补丁 | Asset Compiler / Policy Engine |
| 模型网关 | `src/lib/llm/gateway.ts`, `src/lib/config.ts` | 10 席位路由、指数退避重试、JSON 契约修复、Token 计量 | RPC Gateway |
| 配置与法条 | `src/lib/project/manifest.ts`, `projects/*/constraints.json` | JSONC 项目法条加载、版本与冲突检测 | Config Center |
| 持久化层 | `src/lib/db.ts`, `src/lib/workspace.ts` | 内置 `node:sqlite`（WAL + 事务 + 乐观锁）与快照恢复 | DAL / Storage |
| 声明式技能 | `src/skills/**/*.md` | 分阶段提示词 SOP（宪章 / 访谈 / 卷纲 / 章纲 / 正文 / 审阅 / 抽取） | Declarative SOP |

---

## 进展总览与核心达标点

> 详细设计、风险权衡与架构决策记录（D1–D11）见 [design.md](design.md)。

| 阶段 / 里程碑 | 状态 | 关键达标项（Acceptance Criteria） |
|---|---|---|
| **P0 · 状态机与数据一致性地基** | ✅ 已达标 | 卷纲与近章摘要注入上下文；原子/幂等状态写回；`chapter_refs` 全量覆盖无幽灵 `stale`；并发租约（`runs.lease_until`）与章节乐观锁（`chapters.version`）；真实重试与取消语义 |
| **双卡工坊（迭代 A & B）** | ✅ 已达标 | 风格卡跨章共识编译 + DNA 校验（warn-only）+ 自定义试金石；结构卡 AST 反编译 + 四级约束合并；`cards/` + SQLite 双写与防注入沙箱 |
| **P1-1 · 通用多模型去 AI 味** | ✅ 已达标 | 多家族内置词库 + GitHub Feed 订阅与历史版本回退；ReDoS 拦截；三层确定性扫描；带守卫与单段回滚的异构手术润色 |
| **P1-2 · 并行三席专职 Critic** | ✅ 已达标 | `rules` / `info-boundary` / `beats` 三席上下文隔离并行审阅；`reverify` 精准单席路由 |
| **工作台 UX、多语言与品牌** | ✅ 已达标 | 多项目树与快照恢复；`/settings` 独立设置中心；`languages/*.json` 动态多语言（键名 1:1 回归锁）；全站吸顶面包屑 + 浮动侧边栏 + AutoTextarea；Story Bible 右侧全高 Copilot 抽屉 + 提纲上传；`RoboNovol` 品牌与主题同步 Favicon |
| **P1-3 ~ P1-5（进行中规划）** | 🚧 待推进 | 本书高分章节「风格自我采样」回流；章级 Override UI + `Proposal` 原语；`--with-llm` 语义层黄金 Eval 集 |
| **P2（中长期演进）** | 📋 规划中 | Run Trace 耗时/Token 时间线页；模型网关主备 Fallback 链；Prefix Cache 静态前缀排序；SQLite FTS5 历史正文检索；势力钟与离屏世界演化 |

---

## 快速开始

环境要求：**Node.js ≥ 22.5**（使用内置 `node:sqlite`，零原生模块编译依赖）。

```powershell
git clone https://github.com/CreonLY/RoboNovol.git
cd RoboNovol
npm install
npm run dev          # http://127.0.0.1:3000
```

> 若 Windows 受限目录导致 `npm install` 报 `EPERM mkdir ...\npm-cache`，可运行 `npm install --cache .npm-cache`。

首次使用：
1. 打开右上角 **「系统设置」(`/settings`)**，配置 OpenAI 兼容端点与 API Key（支持 DeepSeek 官方及各类 `/v1` 中转站，密钥仅存本地 `data/novel.db`，接口绝不回传明文）；按需在「分角色异构路由」里为 `polish`、`outline`、`critic` 指定不同模型。
2. 开箱自带明快星际科幻范本 **《铁鸦号：边境佣兵》**（`projects/starmerc/constraints.json`，T1~T9 舰船装备升级法条），可直接点击生成验证契约违背、信息边界与世界状态写回；也可在左侧项目树点击 **「+ 新建项目」** 开始自己的作品。
3. 前往 **「故事设定」(`/bible`)** 与 AI 对话或上传 `.txt / .md` 提纲整理 Story Bible 和卷纲，或前往 **「卡片工坊」(`/cards`)** 编译风格卡 / 结构卡与管理去 AI 味规则源。

---

## 数据模型（`data/novel.db`）

| 表 | 作用 |
|---|---|
| `settings` | 模型网关配置、活动项目与工作台游标 |
| `projects` | 多作品元信息、Story Bible 草案/正式字段、访谈历史（`bible_chat`）、卷纲与绑定法条路径 |
| `characters` | 人物档案，含 `knows` / `doesnt_know` 信息边界、`state` 与最近出场章 |
| `threads` | 明线 / 支线 / 伏笔状态机与计划/实际回收章 |
| `chapters` | 章纲 JSON、正文、滚动摘要、`contract_version`、`stale` 标记与乐观锁 `version` |
| `chapter_refs` | 章节 ↔ 角色/线索/约束 依赖图，用于设定变更时的精准 `stale` 传播 |
| `memory_items` | 情境记忆（TTL 过期 + 重复命中升格候选线索） |
| `state_edits` | 人工修改世界状态的完整审计账本 |
| `runs` / `steps` / `llm_calls` | 任务租约状态机、节点快照（支持断点续跑）与每次模型调用计量 |
| `cards` / `project_cards` | 风格卡 / 结构卡双写索引（UUID + 手动版本）与项目主/副槽位绑定 |
| `slop_feeds` / `slop_rule_versions` | De-Slop 外部/内置规则源与按时间戳归档的历史版本 |

---

## 回归测试（零模型确定性 Eval）

```powershell
npm run typecheck    # TypeScript 严格静态检查
npm run eval         # 63 条零模型确定性回归断言（数秒跑完）
```

当前 **63/63** 断言全部在临时数据库（`NOVELHELPER_DATA_DIR`）运行，绝不触碰真实 `data/novel.db`，覆盖：
- **契约与决策核心（23 条）**：章纲 Zod 动态契约、角色/线索/义务引用校验、标题规范化、判定去重、动作优先级、卷纲定位与上下文装配；
- **章末写回与并发护栏（16 条）**：未出场角色丢弃、状态合并、`knows` 去重、线索幂等、情境 TTL 与升格、`chapter_refs` 全量同步、运行租约与章节乐观锁；
- **双卡工坊与约束合并（9 条）**：防注入与权限降级、双写与主副卡冲突、纯代码风格 DNA、跨章共识去噪、试金石上限、AST 归约与四级约束合并；
- **并行 Critic 与 De-Slop（7 条）**：三席路由与复验单席、拍点与信息边界归约、ReDoS 拦截、Feed 版本回退/回滚、三层扫描与补丁守卫；
- **工作台、国际化与访谈（8 条）**：章节快照恢复、多项目切换与默认承接、续跑标题下拉、`languages/*.json` 键名 1:1 对齐与防路径穿越、提纲上传 Prompt 拼装与访谈历史持久化。

---

## 开源协议与创作者版权声明

- 本项目源码采用 **[Apache License 2.0](LICENSE)** 协议开源，版权归属 `Copyright 2026 CreonLY <creonly@hotmail.com>`，品牌与商标保留条款见 [NOTICE](NOTICE)。
- **创作者作品归属**：Apache-2.0 仅适用于 RoboNovol 软件源码本身。用户使用本工具创作的一切小说正文、大纲、Story Bible、世界状态数据与自制风格卡 / 结构卡，其版权 **100% 归创作者本人所有**，不受本开源协议限制。
