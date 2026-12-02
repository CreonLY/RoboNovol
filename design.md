# NovelHelper 设计文档

> 状态：草案 v0.2
> 最后更新：2026-11-21
> 本文记录**产品意图与结构设计**。实现现状见 README.md；已定决策在第 10 节。

---

## 0. 一句话定位

NovelHelper 不是"口水小说生成器"，而是**人机协商的创作系统**：

> 先把"这本书是什么"谈清楚并固化成契约，再逐章生产，最后允许作者回头修改契约并传播影响。

三条产品原则：

1. **人定方向，AI 填细节**。用户不写正文，但决定题材、理念、结构、章节切分。
2. **一切产物结构化、可回退**。任何阶段的结果都要能看、能改、能追溯。
3. **生成期不猜结构**。结构在 HITL 审批阶段定死，生成只负责执行。

---

## 1. 五阶段流程

| 阶段 | 名称 | 输入 | 产物 | 形态 | 用户动作 |
|---|---|---|---|---|---|
| 1 | 意图协商 | 用户的想法 | Story Bible：题材、架构、预期阅读体验、作者表达的理念、早期剧情高光锚点、主要角色设定 | 散文为主 + 少量枚举 | 对话、确认、改 |
| 2 | 结构协商 | Story Bible | 行文架构、重要事件线索、总体行文长度 | 半结构化（事件表 + 说明） | 调整 |
| 3 | 章节契约 | 阶段 2 产物 | 具体行文结构、章节切分、事件↔章节映射、线索架构 | **全结构化 JSON** | 逐条批准/驳回 |
| 4 | 生成 | 已批准的章节契约 | 正文 | 纯文本 | 逐章 review、润色、重写 |
| 5 | 演进 | 正文 + 用户新想法 | 变更后的设定、`stale` 标记、重规划 | 变更集 | 决定改什么、是否重写 |

**阶段 3 是关键分水岭**：它把"章节内结构"从**生成期问题**变成**审批期问题**。
一旦结构被批准并冻结，生成阶段不需要"猜"，只需要"执行"。

---

## 2. 形式化阶梯

五个阶段的本质是**产物形态逐层变硬**：

```
散文（Story Bible）
  ↓ 收敛
半结构化表（事件大纲）
  ↓ 收敛
强契约（章节 JSON，可校验）
  ↓ 执行
正文（可读文本）
  ↓ 回流
变更集（依赖图 + stale）
```

这条阶梯决定了每层能做什么校验：越往下，能代码判定的比例越高。
**没有形态变化，就没有可校验性；没有可校验性，长篇一致性只能靠祈祷。**

---

## 3. 三个核心机制

### 3.1 冻结与版本

- 章节契约批准后记录 `contract_version`。
- 正文生成时记录它消费的 `contract_version`。
- 用户改契约 → 版本 +1 → 所有 `contract_version < current` 的章节标记 `stale`。

没有这一层，"骨架落库"就只是一句口号：无法回答"这章是按哪个版本的设定写的"。

### 3.2 变更传播 = 缓存失效

阶段 5 里"更新知识库以优化后续章节"本质是一个**依赖失效问题**：

```
第 N 章 ──依赖──┬── 章节契约（事件 / 单元 / 章纲）
                ├── 角色（沈砚、老周…）
                ├── 线索（半枚铜钥匙…）
                └── 世界规则（止响三戒…）
```

改任一节点 → 反向查依赖 → 得到受影响章节集合 → 标记 `stale` → **由用户决定**重写 / 保留 / 稍后。

**不自动重写**。这是协作系统，自动重写会冲掉作者已认可的内容。

### 3.3 理念 → 可判定准则

"我想表达什么""读者应该获得什么体验"最容易被稀释成 prompt 里的一句形容词。

做法：阶段 1 结束时，把理念**翻译成 3~8 条可判定的约束**，落进 `constraints.json`。

例：用户说"我不想让主角赢得太轻松" →

```jsonc
{
  "id": "no-easy-win",
  "scope": "world",
  "statement": "主角每次解决核心冲突都必须付出可被读者看见的代价",
  "enforcement": {
    "type": "llm_rubric",
    "rubric": "本章主角是否在无代价的情况下解决了核心冲突？"
  },
  "severity": "high",
  "onViolation": "rewrite"
}
```

这样 `constraints.json` 有两种用途：**世界法条** 与 **作者理念的可执行化**。同一套机制，两种语义。

---

## 4. 风格卡（Style Card）

### 4.1 定位

回答"**怎么写**"（语感），作用于**正文生成**阶段。

### 4.2 为什么不能照搬 NovelAI 的画师串

NovelAI 的 `artist:xxx` 之所以能混合，是因为模型内部有**风格向量**，混用等于在隐空间做加权插值。

**文本模型没有这个东西。** 给它一串权重它不会插值，只会当成一句话来读。

文本里只能用三件事近似：

| 手段 | 作用 | 可靠性 |
|---|---|---|
| 示例片段（few-shot，按场景类型挑） | 让模型"看到"语感 | 高 |
| 显式特征描述（句长、对话占比、意象偏好、禁用词） | 让模型"知道"要什么 | 中 |
| 可量化指标校验（生成后算偏离） | 让代码"验证"做到了没有 | **高** |

第三条是文本相对图像的优势：**风格可以纯代码判定**，不依赖 LLM 打分。

### 4.3 数据结构

```jsonc
{
  "id": "style-cold-restrained",
  "name": "冷叙·克制",
  "source": { "file": "samples/xxx.txt", "chars": 4200 },
  "dna": {
    "avgSentenceChars": [8, 14],
    "dialogueRatio": [0.15, 0.30],
    "paragraphMaxChars": 90,
    "fourCharDensity": [0.02, 0.05],
    "favoredDevices": ["物象代情绪", "省略主语"],
    "banned": ["不禁", "嘴角勾起", "空气仿佛凝固"]
  },
  "exemplars": [
    { "sceneType": "action", "text": "……", "chars": 320 },
    { "sceneType": "interior", "text": "……", "chars": 280 }
  ],
  "weight": 0.8
}
```

生成时按**当前场景类型**挑 exemplar（战斗配 action，心理配 interior），而不是永远塞同一段。

### 4.4 混合规则：分维度，不做整体插值

```jsonc
"styleMix": [
  { "cardId": "style-cold-restrained", "weight": 0.7 },  // 主卡：句长、段落、叙述距离
  { "cardId": "style-lyrical", "weight": 0.3 }           // 副卡：只取意象密度
]
```

- 主卡定骨架，权重 ≥ 0.6。
- 副卡只做点缀，权重 0.2~0.4，且必须在维度上与主卡不冲突。
- 冲突维度一律以主卡为准；卡片上用 `conflictsWith` 标注，UI 提前警告。

文本维度是离散的，逐项拍板比"加权插值"可控。

---

## 5. 结构卡（Structure Card）

### 5.1 定位

回答"**怎么讲**"（组织方式），作用于**章纲生成**阶段。

### 5.2 本质：约束包

结构卡不是新机制，是**一组约束的打包**，直接复用 `constraints.json`：

```jsonc
{
  "id": "struct-three-beat",
  "name": "三拍结构",
  "appliesTo": "chapter",
  "constraints": [
    {
      "id": "beat-density",
      "statement": "每 800~1000 字必须有一次信息增量",
      "enforcement": { "type": "numeric_range", "field": "beats", "min": 3, "max": 5 },
      "severity": "medium",
      "onViolation": "warn"
    },
    {
      "id": "hook-every-chapter",
      "statement": "章末必须留下未解决的张力",
      "enforcement": {
        "type": "llm_rubric",
        "rubric": "章末最后 200 字是否制造了未解决的悬念或风险？"
      },
      "severity": "high",
      "onViolation": "rewrite"
    }
  ]
}
```

`constraints.json` 里用 `"includes": ["struct-three-beat"]` 引用，加载时展开。

### 5.3 为什么必须和风格卡分开

把结构塞进示例文本，模型会模仿**内容**（桥段、情节）而不是结构；
把风格写成 SKILL.md 里的形容词，等于没写。

| | 风格卡 | 结构卡 |
|---|---|---|
| 回答 | 怎么写 | 怎么讲 |
| 作用阶段 | 正文生成 | 章纲生成 |
| 实现 | 片段 + DNA + 指标校验 | 一组约束 |
| 判定 | 代码（指标）+ 少量 LLM | 代码（统计）+ critic |

---

## 6. 抽卡流程（离线 + HITL）

```
上传样文
  ↓ 一次性结构化抽取（LLM，贵，离线跑）
卡片草案（DNA + exemplars + 候选约束）
  ↓ 用户审核 / 改权重 / 剔除桥段
落库（projects/<书>/cards/*.json）
```

必须有人工确认：抽取很容易把**桥段**（"三年之期已到"）也带进来，而我们要的是**手法**。
不确认的卡片库很快会退化成套路收集器。

---

## 7. 风险清单

| 风险 | 表现 | 缓解 |
|---|---|---|
| 抽象化退化 | 卡片写着"简洁有力"，混合后等于没有 | 强制每卡带可量化 DNA + ≥1 段示例，否则不许保存 |
| 卡库膨胀 | 20 张卡，用户不知选哪个 | 按场景类型推荐，默认 1 主 1 副 |
| 版权与洗稿 | 学风格 ≠ 抄文本，边界模糊 | 只存 DNA + 短片段（≤300 字）；生成时不回灌原段落 |
| 被指标压死 | 为达标写成参数化产物 | 指标只做区间校验，不做优化目标；偏离仅告警 |
| HITL 过重 | 每步都弹窗，用户在第 3 步就烦 | 默认产出 + 一键接受；允许 accept-all 直通 |

---

## 8. 与现有实现的映射

| 阶段 | 现状 | 缺口 |
|---|---|---|
| 1 意图协商 | ✅ 访谈对话 + Story Bible（草稿与正式字段分离） | 理念 → 可判定准则的自动翻译 |
| 2 大纲 | ✅ 卷级骨架（生成 + 确认） | 卷纲的人工编辑 |
| 3 章节契约 | ✅ 章纲生成 → 暂停 → 人工编辑/批准 → 继续生成（`awaiting-approval`） | 契约版本号与冻结基准（供 stale 判定） |
| 4 生成 | outline → draft → verify → revise 四段流水线 ✅ | 单章重写（现在只能整章重跑） |
| 5 演进 | ⚠️ 契约版本 + 依赖引用 + stale 标记/人工确认（角色、线索改动可传播） | 世界规则变更传播、真正的重规划、批量重写 |
| 风格卡 | 单个 `style_sample` 文本（2000 字裁剪） | 卡片 schema、抽取、混合、指标校验 |
| 结构卡 | 无 | 卡片 schema、include 展开 |

已具备的地基：`constraints.json` 与 enforcement 分派、run/step 状态机、断点续跑、
增量落盘、critic + 复验、事件契约（AgentEvent）。

**当前最大的功能缺口**：章末事实回写（见第 13 节）。`characters.state` 至今是死字段，
导致世界状态、活跃角色、线索推进全部静态——长篇一致性从根上不成立。

---

---

## 10. 决策记录

> 每条记录：决策 / 理由 / 后果。改动需追加新条目，不覆写历史。

### D1 · 访谈形态：对话驱动，结构落盘

**决策**：对话是输入通道，Story Bible 是产物。每轮对话后 Agent 输出字段更新提案；用户可直接改表单，改完的 Bible 成为下一轮上下文。聊天记录可丢弃。

**理由**：纯表单会让用户面对空字段卡死；纯对话没有状态，第 40 轮就没人记得第 3 轮定了什么。

**后果**：需要 `Proposal` 原语；Bible 每个字段带 `status: draft | confirmed`。

### D2 · 冻结粒度：两级 + 滚动窗口

**决策**：
- **卷合同**（事件骨架、线索规划、角色弧）：阶段 2 结束时冻结。
- **章契约**（单元、义务、钩子）：按**滚动窗口**批准，默认 3 章（可配 1~10）。

**理由**：一章一冻管不住全局；全书画一次冻结没人审得完。

**后果**：`planning.approvalWindow`；卷合同带版本号，章契约记录 `derivedFrom: arc_x@vN`。

### D3 · stale 处理：按"有无人工产物"分叉

**决策**：
- 未生成的章节 → 契约自动重算（无沉没成本，不打扰）。
- 已生成/已验收 → 只标记，等人决定。
- 章节状态三值：`clean / stale / superseded`。
- 章节增加 `published` 标记：已发布的内容默认不进重写队列，只做**后文补偿**。

**理由**：`stale` 给用户感知；`superseded` 表达"我知道不一致，但我先这样"。边写边发的作者和攒稿的作者，沉没成本完全不同——这是产品选择，不是技术债。

**后果**：`superseded` 必须有 UI 出口，否则会变成没人看的僵尸状态。

### D4 · 风格阈值：卡带区间 + 项目容差，只告警

**决策**：卡片自带 DNA 区间；项目配置 `styleTolerance`（默认 0.15）。判定 = 实际值是否落在 `[min·(1-t), max·(1+t)]`。**只告警，不阻断。**

**理由**：为达标而写会写成参数化产物。

**后果**：延后实现，但要知道阈值属于**校验逻辑**，不进 prompt。

### D5 · 卡片版本：语义化 + 项目锁 + 谱系

**决策**：
- 卡片进全局库，自带语义化版本。
- 项目 `cards.json` 引用 `{id, version, weight}`，**默认锁版本**，升级需用户确认并展示 diff。
- 卡片带 `derivedFrom`，记录演化来源。

**理由**：不锁版本会导致卡片升级悄悄改变所有引用它的书——共享组件的经典事故。作者文风随作龄漂移，需要有谱系才能解释"我的冷叙为什么越来越硬"。

### D6 · 约束冲突：命名空间 + 章节 override

**决策**：
- 卡片内约束加载时加前缀（`struct-a:hook-every-chapter`），靠命名兜住 id 冲突。
- 章节级适用性由作者**显式 override**（章 override > 卷 policy > 全局默认）。
- **LLM 不参与"是否绕行"的判断**，只能提议。

详见第 12 节。

### D7 · 阶段 5：NL → diff → 确认

**决策**：自然语言是入口，产出**变更提案（diff）**，用户确认后落库并标记受影响章节。与 D1 共用 `Proposal` 原语。

**理由**：直接结构化编辑太重（用户要懂 schema），直接 NL 落库太危险（改错不知道改了啥）。diff 是安全阀。

**后果**：阶段 5 的提案必须额外产出 `staleChapters` 与 `tokensEstimate`，并在 UI 上明确提示"将影响 N 章"。

### D8 · `Proposal` 作为共用原语

**决策**：D1 与 D7 共用同一实现，只在 `stage` 上区分（`interview` / `evolution`）。

```ts
type Proposal = {
  id: string;
  stage: "interview" | "evolution";
  patch: Array<{ path: string; op: "add" | "replace" | "remove"; value: unknown }>;
  impact: { staleChapters: number[]; tokensEstimate: number };
  status: "pending" | "accepted" | "rejected";
};
```

**后果**：阶段 5 的提案会改动已生成内容，必须更新 DB 标记并显式告知用户影响范围。

---

## 11. 外部参考：同类项目的风格提取与模仿

> 调研范围：三个项目的 README / 仓库文件树 / 一个关键模块的结构。**未逐行通读全部源码**，
> 标注「未确认」的部分属于推断，不要当成事实引用。

### 11.1 速览

| 项目 | 风格提取 | 外部样文模仿 | 机制 |
|---|---|---|---|
| webnovel-writer-opencode | ✅ 有（**自我采样**） | ⚠️ 有解构 Agent，产出未确认 | 风格样本库 + 场景类型分类 + 评分门槛 + 题材模板 + CSV 技法库 |
| novel-studio | ✅ 有（**自我一致性**） | ⚠️ 有"共享写法"层，只迁移方法 | serial style memory + 防复读检测 + 风格/事实边界声明 |
| PersonAi | ❌ 无 | ❌ 无 | 协商产出 Policy（方法可借，与风格无关） |

**没有一家做"导入外部作者样文 → 抽成可混合的风格卡"**。我们的设计比三家都激进——
这是差异化，也是风险。

### 11.2 webnovel-writer-opencode

关键模块 `.opencode/scripts/data_modules/style_sampler.py`（16 KB），已确认的部分：

- 用 SQLite 存样本，表结构为
  `samples(id, chapter, scene_type, content, score, tags, created_at)`，
  在 `scene_type` 与 `score` 上建索引。
- 场景类型是 7 类枚举：`BATTLE / DIALOGUE / DESCRIPTION / TRANSITION / EMOTION / TENSION / COMEDY`。
- 对外接口：`add_sample` / `get_samples_by_type` / `get_best_samples` /
  `extract_candidates` / `select_samples_for_chapter` / `get_stats`。
- CLI 四个子命令：`stats` / `list` / `extract` / `select`。
- `extract` 从章节里抽候选样本，`select` 在写章前按大纲挑样本。

设计要点（读结构可得）：

1. **样本来自本书自己的已验收章节**，不是外部作品。带章节号与评分，天然可追溯。
2. **按场景类型分类存储**，写作时按"这一章需要哪几类场景"去取，
   而不是永远塞同一段。
3. **有评分门槛**：只有评价高的章节才进样本库。

配套资产（从仓库树确认）：

- `.opencode/genres/`：6 大题材 × 每题材 4~7 个 md
  （人物原型、情节模板、节奏、桥段、情绪张力、反派设计…）。
- `.opencode/references/csv/`：九张结构化技法表，全部几十 KB：
  `写作技法.csv`(87KB)、`桥段套路.csv`(94KB)、`场景写法.csv`(78KB)、
  `人设与关系.csv`(83KB)、`金手指与设定.csv`(74KB)、`爽点与节奏.csv`(67KB)、
  `命名规则.csv`(56KB)、`题材与调性推理.csv`、`裁决规则.csv`。
  用 BM25 检索，作为"写作技法"知识层。
- `.opencode/agents/deconstruction-agent.md`（9KB）：「作品解构 Agent」，
  最可能是"外部作品 → 结构/技法"的入口。**内容未确认**。
- `.opencode/dashboard/.../StyleEditorPage`：风格约束的可视化编辑页。

### 11.3 novel-studio

- **serial style memory**：从**已验收正文**构建，识别跨章逐字复现、非必要短语、
  同构开收尾；章节标题与正史专名排除在外。
  → 本质是「**防风格退化**」，不是「模仿外部作者」。
- **"共享写法"RAG 层**：对话、场景、节奏、类型技巧、审核校准；
  明确"只能迁移方法，不能成为正史"。
  → 与我们的「结构卡 = 约束包」思路接近。
- **边界声明**（值得引用）：
  > 配置风格只改变叙述声口、距离、句法、节奏、意象、段落和对白质感，
  > 不能改变事件、人物决定、事实、状态或 POV 知识边界。

  这句话独立佐证了本文第 4/5 节的"风格与结构必须分开"。

### 11.4 对本文设计的启示

| # | 启示 | 影响 |
|---|---|---|
| 1 | 三家的风格机制都基于**自己的产出**，没有一家吃外部样文 | 我们的"外部抽卡"是空白地带：机会与风险并存 |
| 2 | "自我风格记忆"成本最低、无版权问题、天然带评分 | 可以做成卡片的**第一类来源**，先于外部样文 |
| 3 | 7 类场景枚举可直接借用 | 作为挑选 exemplar 的键，比我原方案更具体 |
| 4 | 评分门槛（只从认可的产出里抽样本） | 避免把垃圾固化成风格；我们可用 verdicts 当分数 |
| 5 | 风格/事实的边界要写进契约 | 已体现在第 4.1 节，可再加一条硬校验：风格卡不得声明情节 |

**修正**：原设计把"外部样文抽卡"当成唯一入口。更稳的顺序是——

```
自我采样（从本书已验收章节，带评分） → 外部样文抽卡（用户主动导入，需人工审核）
```

前者解决"声口漂移"，后者解决"开新书时没有样本"。两者共用同一套卡片 schema。

---

## 12. 约束的适用性模型

### 12.1 三种"冲突"必须分开处理

把三件事混在一起，是约束系统走向失控的起点：

| 冲突类型 | 表现 | 解法 | 层次 |
|---|---|---|---|
| **命名冲突** | 两张卡里有同名 id，定义不同 | 命名空间（前缀） | 工程 |
| **适用性冲突** | 某条约束不该在本章生效，或该降级 | 章节 override（作者显式） | 产品 |
| **语义冲突** | 两条约束互相矛盾（"必有钩子" vs "平静收束"） | 卡片标 `conflictsWith`，选卡时警告 | 产品 |

三者互不替代：命名解决"谁是谁"，override 解决"管不管这章"，标注解决"能不能同时要"。

### 12.2 id 化的目的不是优先级，是引用与追溯

约束本来就是 id 化的对象。前缀的作用只有两个：

1. **共存**：`struct-a:hook-every-chapter` 与 `struct-b:hook-every-chapter` 可以同时存在。
2. **追溯**：看到 id 就知道它来自哪张卡。

> 前缀**不**表达"谁覆盖谁"。用命名解决唯一性，比用优先级谈判便宜一个数量级。

### 12.3 三层合并：确定性、可日志

```jsonc
// ① 全局默认（项目 constraints.json）
{ "hook-every-chapter": { "severity": "high", "onViolation": "rewrite" } }

// ② 卷合同 policy
"policies": [
  { "constraintId": "hook-every-chapter", "severity": "medium" }
]

// ③ 章契约 override（作者显式）
"overrides": [
  { "constraintId": "hook-every-chapter", "severity": "low",
    "reason": "本章为收束章，需要平静落地", "by": "user" }
]
```

合并规则：

```
章 override  >  卷 policy  >  全局默认
按 constraintId 精确匹配，代码合并，加载时输出一条 merge log
```

三条性质：**确定性**（同样输入同样输出）、**可审计**（log 里能看到哪条被谁覆盖）、**不可被模型改写**。

### 12.4 为什么 LLM 不判"是否绕行"

| 角色 | 能做 | 不能做 |
|---|---|---|
| LLM（critic） | 判定约束在正文里 `pass / fail / unclear` | 决定规则是否生效 |
| 代码 | 按 `severity + onViolation` 决定 `accept / rewrite / block` | 理解语义 |

**"绕行" = 修改契约的适用性 = 改契约。契约只能由人改。**

一旦允许模型自己决定"这章可以不守这条"，就退回到最初踩过的坑：模型用叙事理由把规则解释掉——只是这次它拿到了审批权。

### 12.5 模型的意见走提案，不走权限

critic 可以**发现**冲突并**提议**降级：

```jsonc
Proposal {
  "type": "constraint-override",
  "constraintId": "vow-1",
  "suggestedSeverity": "low",
  "reason": "本章意图与 vow-1 直接冲突，强行执行会导致剧情断裂",
  "status": "pending"        // 必须人工确认
}
```

确认后，override 才落到章契约。**模型有意见是资产，模型有权限是负债。**

---

## 13. 世界状态投影

### 13.1 定位：只读投影，不是真相

```
真相：characters / threads / factions / events 表
  ↓ 投影（读模型）
UI：角色面板 / 势力钟 / 线索看板 / 区域图 / 事件流
```

三条硬规则：

1. **可追溯**：面板上每个数字都必须能追到一条记录。
2. **不发明**：不允许 LLM 临时总结的"世界状态"上板——否则看板会骗人。
3. **可计算**：参与度这类指标用代码算，不用模型打分。

这个面板不只是给作者看的，它同时是**系统的调试面**：漂移在变成 100 章的问题之前，会先在这里显示出来。

### 13.2 数据模型

| 实体 | 关键字段 | 现状 |
|---|---|---|
| `characters` | `location` / `condition` / `cast_status`(active·supporting·retired·cameo) / `last_seen_chapter` / `knows` / `doesnt_know` / `goals` | 字段部分存在，**但从未被写入** |
| `items` | `holder_id` / `name` / `source_chapter` / `status` | 新增 |
| `factions` | `name` / `attitude_to_protagonist` / `last_updated_chapter` | 新增 |
| `faction_clocks` | `faction_id` / `name` / `size` / `filled` / `advance_on[]` | 新增 |
| `regions` | `name` / `perceptible`(主角能否感知) / `state` | 新增 |
| `events` | `chapter` / `kind` / `payload` / `caused_by` / `source`(onscreen·offscreen) | 新增 |
| `threads` | 状态机 `open·active·dormant·paid·abandoned` + `last_touched_chapter` | 现在只有 open/paid |

**最大缺口：`characters.state` 从来没被写过。** 不做回写就做视图，看板显示的是 seed 进去的初始值——等于假的。

### 13.3 参与度：用代码算

```
参与度 = f(近 20 章出场次数, 距最近出场章数, 对话行数占比, 是否 POV)
```

全部可从正文与 `events` 聚合。**不要用 LLM 打"7/10"**——不可复现、不可解释。

### 13.4 背景世界运转：预演定轨迹，结算定数值

主角没看见的地方要自己动，谁来决定怎么动？

| 方案 | 做法 | 问题 |
|---|---|---|
| A 写章时顺带 | 模型写正文时顺手推进世界 | 不可控，易与主线打架 |
| B 独立 tick | 每 N 章触发"世界演化" | 容易长成没有因果的第二条叙事 |
| C 卷级预演 | 卷合同阶段定好势力钟怎么走 | 需设计，但最可控 |
| D 纯人工 | 作者自己填 | 累，但不会错 |

**推荐 C + 结算**：

1. **卷合同阶段（HITL 批准）**：为每个势力定义进度钟与推进条件

```jsonc
{ "faction": "司命司",
  "clock": { "name": "封河计划", "size": 6 },
  "advanceOn": ["主角止响次数+1", "城内出现第三具河漂尸", "满月夜"] }
```

2. **章末抽取时**：判断本章是否命中 `advanceOn`，命中则 `filled += 1`（**代码结算，不是模型发挥**）。
3. **钟满时**：产出一条 `source: offscreen` 的离屏事件，写入 `events`，成为后续章纲的**可用素材**，但不自动进正文。

这样背景世界有推进感、有因果、可解释，且不会与主线脱节。

### 13.5 与 assembler 共用"活跃角色"

`activeConstraints()` 已在按"角色是否出场"过滤约束。同一份活跃角色数据可以同时供给：

- 可视化面板（谁在场、谁退场）
- assembler（哪些约束要注入上下文）

**一处计算，两处使用**，天然一致。

### 13.6 落地顺序

| 阶段 | 内容 | 依赖 | 价值 |
|---|---|---|---|
| **A** | 章末事实抽取 + 回写（Observer → Reflector） | 无 | 让状态活过来；所有可视化的地基 |
| **B** | 只读视图 v1：角色状态 + 线索看板（含 dormant 分组、待机时长） | A | 作者能看见漂移 |
| **C** | 参与度统计 + 活跃/退场分组 | A | 便宜且好用 |
| **D** | 势力 / 区域 / 进度钟 + 卷级预演 | 卷合同 | 宏大叙事的基础 |

**A 是唯一的硬前置。** B/C 在 A 之后是纯投影 + 聚合查询，很快；D 需要先有卷合同。

### 13.7 反模式

- ❌ 把 LLM 生成的"世界状态摘要"直接上板 → 看板与正文不一致，作者失去信任。
- ❌ 在 UI 里做业务计算（如"伏笔逾期天数"） → 多个入口算法不一致；计算应在后端一处。
- ❌ 用参与度当排序的唯一依据 → 刚退场的重要角色会沉底；应配合 `cast_status` 人工标记。
- ❌ 把 `offscreen` 事件当既成事实写进正文 → 必须经由章纲显式引用，否则等于宇宙自己编剧情。

### 13.8 三层记忆：属性 / 情境 / 长期

把"角色的状态"当成一个 JSON 口袋往里塞，会得到两个坏结果：**无限膨胀** 与 **归属错位**。

真实案例：第 3 章把「门板外侧有一枚湿的河滩泥右手印」写进了 `沈砚.state`。
它不是沈砚的属性——沈砚离开棚屋之后，这枚手印仍然在世界里。

三层模型：

| 层 | 存储 | 生命周期 | 例子 |
|---|---|---|---|
| **属性** | `characters.state` | 长期，被覆盖 | 左耳失聪、持有物、住处、当前目标 |
| **情境** | `memory_items` | **TTL 2~3 章** | 门板泥手印、门槛积水、当夜有差役来过 |
| **长期** | `threads` | 到回收 | 半枚铜钥匙、十年前封河 |

**判据（写进抽取 SKILL）**：

> 如果这条事实在角色离开后依然成立，它就不是角色状态。

#### 表结构

```sql
CREATE TABLE memory_items (
  id                 TEXT PRIMARY KEY,
  project_id         TEXT NOT NULL,
  scope              TEXT NOT NULL,   -- scene | character
  subject            TEXT NOT NULL,   -- 地点名 / 角色名
  kind               TEXT NOT NULL,   -- fact | focus
  text               TEXT NOT NULL,
  first_chapter      INTEGER NOT NULL,
  last_chapter       INTEGER NOT NULL,
  hits               INTEGER NOT NULL DEFAULT 1,
  status             TEXT NOT NULL DEFAULT 'active', -- active | candidate | promoted | expired
  promoted_thread_id TEXT,
  updated_at         TEXT NOT NULL
);
```

`scope=scene` 的 `subject` 是地点（棚屋、河滩）；`scope=character` 的 `subject` 是角色名，用于"当前关注"这类动机层信息。

#### 过期与升格：代码判定

```
过期    ：current - last_chapter > ttl（默认 3）且 hits < 2  → status=expired
刷新    ：本章抽取再次命中同一 (scope, subject, text) → last_chapter=current, hits+=1
升格候选：hits >= 2 且跨越 >= 2 章 → status=candidate（只打标）
升格    ：作者确认后写入 threads（status=promoted, promoted_thread_id=…）
```

**升格必须由人确认。** 自动升格会产生垃圾线索——第 2 章那 9 条整句伏笔就是"自动生成线索"的产物。代码只负责标记候选。

#### 注入策略

不注入全部。规则：

- 只取 `status='active'` 且 `current - last_chapter <= ttl`
- `scope=scene` 按 `subject` 匹配本章场景/出场角色；`scope=character` 按出场角色匹配
- 最多 8 条，按 `last_chapter` 倒序
- 在上下文中单独成段，标注"可能已过期，仅供连续性参考"

注入过多会把当前章纲稀释掉——情境记忆的价值在于"接得上"，不在于"记得全"。

#### 反模式

- ❌ 把世界事实挂在角色身上 → 多角色同场会重复，角色离场后仍然污染他的状态
- ❌ 抽取时顺手把过期项写回 → 记忆只会越滚越大
- ❌ 自动升格线索 → 线索库变垃圾场
- ❌ 把 `focus` 和 `fact` 混为一谈 → 动机该跟着人走，事实该跟着场景走


