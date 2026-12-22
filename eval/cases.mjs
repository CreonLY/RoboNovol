/**
 * Eval 用例集。
 *
 * 每条用例是**数据**，不是逻辑：给输入、写期望。
 * 覆盖原则：每一条都对应一次真实踩过的坑，或者一条我们反复依赖的不变量。
 *
 * 这些用例不调模型 —— 全部打在纯函数上，几秒钟跑完。
 */

/** 独立的测试 manifest，不依赖 projects/yaqing/constraints.json，避免书的内容变动影响回归 */
export const manifest = {
  projectId: "eval_fixture",
  version: 1,
  updatedAt: "2026-12-07",
  defaults: { targetWords: { min: 2800, max: 3200 }, memoryTtl: 3 },
  constraints: [
    {
      id: "c-cost",
      name: "有代价的约束",
      scope: "world",
      statement: "施术必须付出可被看见的代价",
      cost: {
        baseline: "事后虚弱一炷香",
        violation: "虚弱持续到天亮，且留下不可逆的伤",
        escalation: "必须在持续时间或不可逆性上超过基准",
      },
      enforcement: { type: "llm_rubric", rubric: "是否写出了代价？" },
      severity: "high",
      onViolation: "rewrite",
    },
    {
      id: "c-plain",
      name: "无代价的禁令",
      scope: "world",
      statement: "不得提及现代用语",
      enforcement: { type: "llm_rubric", rubric: "是否出现现代用语？" },
      severity: "medium",
      onViolation: "warn",
    },
    {
      id: "c-block",
      name: "硬阻断",
      scope: "chapter",
      statement: "出场角色必须已建档",
      enforcement: { type: "reference", collection: "characters", field: "name" },
      severity: "high",
      onViolation: "block",
    },
    {
      id: "c-thread-ref",
      name: "回收线索必须存在",
      scope: "chapter",
      statement: "threadsToPayoff 必须匹配已有线索",
      enforcement: { type: "reference", collection: "threads", field: "title" },
      severity: "high",
      onViolation: "block",
    },
  ],
};

const baseOutline = {
  title: "雨夜",
  coreEvent: "沈砚在河滩上止响",
  beats: ["他蹲在尸体旁", "他念了三戒", "他问出了名字", "回响爬进识海"],
  characters: ["沈砚"],
  newCharacters: [],
  threadsToPlant: [],
  threadsToPayoff: [],
  emotion: "压抑 → 惊惧",
  hook: "他听见了妹妹的声音",
  targetWords: 3000,
  obligations: [],
  assumptions: [],
};

const ctx = { characterNames: ["沈砚", "老周"], threadTitles: ["半枚铜钥匙", "封河"] };

export const cases = [
  // ── 契约：结构不变量 ────────────────────────────────────────────
  {
    id: "outline/合法章纲通过",
    kind: "outline",
    input: baseOutline,
    expect: { ok: true },
  },
  {
    id: "outline/未知角色被拒（真实踩过：药婆）",
    kind: "outline",
    input: { ...baseOutline, characters: ["沈砚", "药婆"] },
    expect: { ok: false, path: "characters" },
  },
  {
    id: "outline/newCharacters 声明后可用",
    kind: "outline",
    input: {
      ...baseOutline,
      characters: ["沈砚", "药婆"],
      newCharacters: [{ name: "药婆", role: "配角", goal: "认得河滩上的泥" }],
    },
    expect: { ok: true },
  },
  {
    id: "outline/伏笔标题超 20 字被拒（真实踩过：整句伏笔）",
    kind: "outline",
    input: { ...baseOutline, threadsToPlant: ["止响米碗底结出河泥门槛外积水成线指向城西河"] },
    expect: { ok: false, path: "threadsToPlant" },
  },
  {
    id: "outline/一章埋 4 条伏笔被拒",
    kind: "outline",
    input: { ...baseOutline, threadsToPlant: ["甲", "乙", "丙", "丁"] },
    expect: { ok: false, path: "threadsToPlant" },
  },
  {
    id: "outline/回收不存在的线索被拒（真实踩过）",
    kind: "outline",
    input: { ...baseOutline, threadsToPayoff: ["不存在的线"] },
    expect: { ok: false, path: "threadsToPayoff" },
  },
  {
    id: "outline/回收带「」的线索仍通过（真实踩过：引号诱导）",
    kind: "outline",
    input: { ...baseOutline, threadsToPayoff: ["「半枚铜钥匙」"] },
    expect: { ok: true },
  },
  {
    id: "outline/义务引用不存在的约束被拒",
    kind: "outline",
    input: {
      ...baseOutline,
      obligations: [
        { constraintId: "nope", mode: "honor", plan: "照常行事不作声", evidence: "他闭口不言" },
      ],
    },
    expect: { ok: false, path: "obligations" },
  },
  {
    id: "outline/违约但没写 escalation 被拒",
    kind: "outline",
    input: {
      ...baseOutline,
      obligations: [
        {
          constraintId: "c-cost",
          mode: "breach",
          plan: "他念出了死者的名字，回响顺着话头爬进来",
          evidence: "一句问话",
          escalation: "",
        },
      ],
    },
    expect: { ok: false, path: "obligations" },
  },
  {
    id: "outline/字数超出项目区间被拒",
    kind: "outline",
    input: { ...baseOutline, targetWords: 9000 },
    expect: { ok: false, path: "targetWords" },
  },

  // ── 决策：谁能定动作 ────────────────────────────────────────────
  {
    id: "decision/全部 pass 则 accept",
    kind: "decision",
    input: { verdicts: [{ constraintId: "c-cost", status: "pass" }], constraints: ["c-cost"] },
    expect: { action: "accept" },
  },
  {
    id: "decision/rewrite 级失败触发 rewrite",
    kind: "decision",
    input: { verdicts: [{ constraintId: "c-cost", status: "fail" }], constraints: ["c-cost"] },
    expect: { action: "rewrite" },
  },
  {
    id: "decision/block 优先于 rewrite",
    kind: "decision",
    input: {
      verdicts: [
        { constraintId: "c-cost", status: "fail" },
        { constraintId: "c-block", status: "fail" },
      ],
      constraints: ["c-cost", "c-block"],
    },
    expect: { action: "block" },
  },
  {
    id: "decision/unclear 不阻断",
    kind: "decision",
    input: { verdicts: [{ constraintId: "c-cost", status: "unclear" }], constraints: ["c-cost"] },
    expect: { action: "accept" },
  },
  {
    id: "decision/warn 级失败不触发重写",
    kind: "decision",
    input: { verdicts: [{ constraintId: "c-plain", status: "fail" }], constraints: ["c-plain"] },
    expect: { action: "accept" },
  },

  // ── 判定去重（真实踩过：同一条约束 fail+pass）────────────────────
  {
    id: "verdicts/同 id 的 fail 与 pass 合并为 fail",
    kind: "dedupe",
    input: [
      { constraintId: "c-cost", status: "pass" },
      { constraintId: "c-cost", status: "fail" },
      { constraintId: "c-plain", status: "unclear" },
    ],
    expect: [
      { constraintId: "c-cost", status: "fail" },
      { constraintId: "c-plain", status: "unclear" },
    ],
  },

  // ── 标题归一化（真实踩过：模型连引号一起抄）──────────────────────
  { id: "normalize/去掉「」", kind: "normalize", input: "「半枚铜钥匙」", expect: "半枚铜钥匙" },
  { id: "normalize/去掉书名号与空格", kind: "normalize", input: " 《半枚 铜钥匙》 ", expect: "半枚铜钥匙" },
  { id: "normalize/原样返回", kind: "normalize", input: "半枚铜钥匙", expect: "半枚铜钥匙" },

  // ── 代码判定与章纲口径一致（P0 回归）─────────────────────────────
  {
    id: "det-verdict/线索回收带「」仍判定 pass（不再与章纲口径冲突）",
    kind: "det-verdict",
    input: {
      outline: { ...baseOutline, threadsToPayoff: ["「半枚铜钥匙」"] },
      characterNames: ["沈砚"],
      threadTitles: ["半枚铜钥匙"],
      constraintId: "c-thread-ref",
    },
    expect: { status: "pass" },
  },
  {
    id: "det-verdict/不存在的线索回收判定 fail",
    kind: "det-verdict",
    input: {
      outline: { ...baseOutline, threadsToPayoff: ["幽灵线索"] },
      characterNames: ["沈砚"],
      threadTitles: ["半枚铜钥匙"],
      constraintId: "c-thread-ref",
    },
    expect: { status: "fail" },
  },

  // ── 卷纲定位与上下文装配（P0 回归）───────────────────────────────
  {
    id: "volume-arc/按估算章数定位当前卷与下一卷",
    kind: "volume-arc",
    input: {
      chapterIdx: 12,
      outline: {
        totalChapters: 30,
        arcs: [
          { title: "第一卷·河漂子", goal: "引出止响代价", keyEvents: ["初遇铜钥匙", "河滩破戒"], opensThreads: ["铜钥匙"], estimatedChapters: 10 },
          { title: "第二卷·司命司", goal: "揭开封河真相", keyEvents: ["夜探卷宗", "裴九反杀"], opensThreads: ["封河令"], estimatedChapters: 20 },
        ],
        notes: "",
      },
    },
    expect: { arcIndex: 2, title: "第二卷·司命司", overflow: false },
  },
  {
    id: "volume-arc/超出总章数收敛到末卷并标 overflow",
    kind: "volume-arc",
    input: {
      chapterIdx: 45,
      outline: {
        totalChapters: 30,
        arcs: [
          { title: "第一卷·河漂子", goal: "引出止响代价", keyEvents: ["初遇铜钥匙", "河滩破戒"], opensThreads: [], estimatedChapters: 10 },
          { title: "第二卷·司命司", goal: "揭开封河真相", keyEvents: ["夜探卷宗", "裴九反杀"], opensThreads: [], estimatedChapters: 20 },
        ],
        notes: "",
      },
    },
    expect: { arcIndex: 2, title: "第二卷·司命司", overflow: true },
  },
  {
    id: "assemble/注入已确认卷纲与前文滚动摘要",
    kind: "assemble",
    input: {
      nextIdx: 6,
      volumeOutline: {
        totalChapters: 30,
        arcs: [
          { title: "第一卷·河漂子", goal: "追查城西河旧案", keyEvents: ["泥手印", "铜钥匙"], opensThreads: [], estimatedChapters: 15 },
        ],
        notes: "",
      },
      recentSummaries: [
        { idx: 4, title: "泥手印与断绳", summary: "沈砚在门板发现湿泥手印，怀疑死尸自己走过巷口。" },
        { idx: 5, title: "左耳", summary: "沈砚破戒听见妹妹呼救，左耳回响不再消退。" },
      ],
    },
    expect: {
      sectionNamesInclude: ["当前卷纲", "前文摘要"],
      bodyIncludes: ["第一卷·河漂子", "追查城西河旧案", "第 4 章《泥手印与断绳》", "左耳回响不再消退"],
    },
  },
];

// ── 章末写回（需要临时数据库）──────────────────────────────────────
const emptyExtract = { summary: "本章没有发生任何变化。", characterChanges: [], threadChanges: [], sceneFacts: [] };
const ev = "正文原句";

export const applyCases = [
  {
    id: "apply/未出场角色被丢弃（真实踩过：老周虚报）",
    kind: "apply",
    chapterIdx: 3,
    text: "沈砚一个人坐在黑屋子里，听着檐角的水声。",
    seed: {
      characters: [{ name: "老周", goal: "", knows: [], state: {}, lastSeen: null }],
    },
    extract: {
      ...emptyExtract,
      characterChanges: [
        { name: "老周", stateDelta: [{ key: "位置", value: "巷口" }], knowledgeGained: [], goalChange: "", evidence: ev },
      ],
    },
    expect: { skippedIncludes: ["正文未出现"], characters: { 老周: { lastSeen: null } } },
  },
  {
    id: "apply/状态合并且保留旧键",
    kind: "apply",
    chapterIdx: 3,
    text: "沈砚把手按在门板上，泥印还是湿的。",
    seed: {
      characters: [{ name: "沈砚", goal: "原目标", knows: ["旧知"], state: { 止响次数: 137 }, lastSeen: 2 }],
    },
    extract: {
      ...emptyExtract,
      characterChanges: [
        {
          name: "沈砚",
          stateDelta: [{ key: "识海", value: "多了一块不退的石头" }],
          knowledgeGained: ["回响会顺着问话爬进来"],
          goalChange: "",
          evidence: ev,
        },
      ],
    },
    expect: {
      characters: {
        沈砚: {
          lastSeen: 3,
          goal: "原目标",
          stateHas: { 止响次数: "137", 识海: "多了一块不退的石头" },
          knowsIncludes: ["旧知", "回响会顺着问话爬进来"],
        },
      },
    },
  },
  {
    id: "apply/knows 去重",
    kind: "apply",
    chapterIdx: 3,
    text: "沈砚低头看那半枚钥匙。",
    seed: { characters: [{ name: "沈砚", goal: "", knows: ["旧知"], state: {}, lastSeen: null }] },
    extract: {
      ...emptyExtract,
      characterChanges: [
        { name: "沈砚", stateDelta: [], knowledgeGained: ["旧知", "新知"], goalChange: "", evidence: ev },
      ],
    },
    expect: { characters: { 沈砚: { knowsIncludes: ["旧知", "新知"], knowsLength: 2 } } },
  },
  {
    id: "apply/线索 advance 置为 active",
    kind: "apply",
    chapterIdx: 3,
    text: "沈砚攥紧了钥匙。",
    seed: { threads: [{ title: "半枚铜钥匙", status: "open", planted: 1 }] },
    extract: {
      ...emptyExtract,
      threadChanges: [{ threadTitle: "半枚铜钥匙", action: "advance", note: "他攥紧了", evidence: ev }],
    },
    expect: { threads: { 半枚铜钥匙: { status: "active" } } },
  },
  {
    id: "apply/线索 payoff 记回收章",
    kind: "apply",
    chapterIdx: 4,
    text: "沈砚把钥匙埋回了河滩。",
    seed: { threads: [{ title: "半枚铜钥匙", status: "active", planted: 1 }] },
    extract: {
      ...emptyExtract,
      threadChanges: [{ threadTitle: "半枚铜钥匙", action: "payoff", note: "线断了", evidence: ev }],
    },
    expect: { threads: { 半枚铜钥匙: { status: "paid", actualPayoff: 4 } } },
  },
  {
    id: "apply/plant 已存在时跳过",
    kind: "apply",
    chapterIdx: 3,
    text: "沈砚看见门上有手印。",
    seed: { threads: [{ title: "门板手印", status: "open", planted: 1 }] },
    extract: {
      ...emptyExtract,
      threadChanges: [{ threadTitle: "门板手印", action: "plant", note: "", evidence: ev }],
    },
    expect: { skippedIncludes: ["伏笔已存在"], threadCount: 1 },
  },
  {
    id: "apply/advance 不会把已回收的线索复活",
    kind: "apply",
    chapterIdx: 5,
    text: "沈砚又想起了那半枚钥匙。",
    seed: { threads: [{ title: "半枚铜钥匙", status: "paid", planted: 1, actualPayoff: 2 }] },
    extract: {
      ...emptyExtract,
      threadChanges: [{ threadTitle: "半枚铜钥匙", action: "advance", note: "他又想起", evidence: ev }],
    },
    expect: { threads: { 半枚铜钥匙: { status: "paid" } } },
  },
  {
    id: "apply/不存在的线索被跳过",
    kind: "apply",
    chapterIdx: 3,
    text: "沈砚什么也没说。",
    seed: {},
    extract: {
      ...emptyExtract,
      threadChanges: [{ threadTitle: "编出来的线", action: "advance", note: "", evidence: ev }],
    },
    expect: { skippedIncludes: ["线索不存在"] },
  },
  {
    id: "apply/情境事实重复出现则 hits+1",
    kind: "apply",
    chapterIdx: 3,
    text: "沈砚又看了一眼门板。",
    seed: {
      memories: [{ subject: "棚屋", text: "门板有一枚泥手印", first: 2, last: 2, hits: 1 }],
    },
    extract: {
      ...emptyExtract,
      sceneFacts: [{ subject: "棚屋", text: "门板有一枚泥手印", evidence: ev }],
    },
    expect: { sceneFacts: 1, memories: [{ hits: 2, status: "active" }] },
  },
  {
    id: "apply/超出 TTL 且低命中的情境过期",
    kind: "apply",
    chapterIdx: 5,
    text: "沈砚出了门。",
    seed: { memories: [{ subject: "旧事", text: "很早以前的一件小事", first: 1, last: 1, hits: 1 }] },
    extract: emptyExtract,
    expect: { expired: 1, memories: [{ status: "expired" }] },
  },
  {
    id: "apply/新情境事实被插入",
    kind: "apply",
    chapterIdx: 3,
    text: "沈砚走上河堤。",
    seed: {},
    extract: {
      ...emptyExtract,
      sceneFacts: [{ subject: "河堤", text: "堤上有比他的更大的脚印", evidence: ev }],
    },
    expect: { sceneFacts: 1, memories: [{ hits: 1, status: "active", subject: "河堤" }] },
  },
];

// ── P0 工程护栏（幂等 / 依赖清理 / 并发租约 / 乐观锁）────────────────
export const infraCases = [
  { id: "infra/applyOutlineThreads 重复调用幂等不插重伏笔", kind: "threads-idempotent" },
  { id: "infra/recordChapterRefs 覆盖旧依赖不残留幽灵 stale", kind: "refs-replace" },
  { id: "infra/startRun 拦截同章并发并在租约过期后自动释放", kind: "run-lease" },
  { id: "infra/claimRunLease 阻止并发重复续跑", kind: "claim-lease" },
  { id: "infra/upsertChapter 乐观锁拒绝过期版本号", kind: "chapter-optimistic-lock" },
  // ── 迭代 A：双卡契约 / 双存储 / 风格分析 / 共识编译 / 流水线挂载 ──
  { id: "card/防 Prompt 注入拦截 + 外部结构卡 block 自动降级 warn", kind: "card-security" },
  { id: "card/双写 cards/ 与 SQLite（UUID + 手动版本锁）与主副卡合并", kind: "card-dual-store" },
  { id: "card/纯代码风格 DNA 分析与跨章分层抽样", kind: "style-analyzer" },
  { id: "card/Map-Reduce 跨章共识晋级通则并隔离单章孤例", kind: "style-consensus" },
  { id: "card/正文装配按 sceneTypes 路由 exemplar + DNA 偏离只 warn 不阻断", kind: "style-pipeline" },
  { id: "card/自定义试金石大纲长度与字数上限校验", kind: "custom-benchmark-limit" },
  // ── 迭代 B：结构卡反编译归约 / 四级约束合并 / 章型模板接入 ──────
  { id: "struct/跨章 AST 统计归约为可执行约束包与章型模板", kind: "struct-reduce" },
  { id: "struct/四级确定性约束合并（命名空间 + 卷policy + 章override + 冲突预警）", kind: "four-tier-merge" },
  { id: "struct/章纲上下文注入章型模板且契约认可命名空间约束 id", kind: "struct-outline-wire" },
  // ── P1-2：Critic 专职并行审阅席 ─────────────────────────────────
  { id: "critic/专职席位路由（全量三席并发 + 复验精准单席路由）", kind: "critic-panel-plan" },
  { id: "critic/拍点覆盖归约（全覆 pass / 漏拍与漏钩 fail 但不阻断）", kind: "critic-beats-summary" },
  { id: "critic/信息边界动态越界告警归约与去重", kind: "critic-info-boundary" },
  // ── P1-1：De-Slop 通用规则源 / 时间戳回退 / 三层检测 / 补丁守卫 ──
  { id: "slop/外部正则 ReDoS 拦截 + Markdown 词表适配器", kind: "slop-regex-md" },
  { id: "slop/外部 Feed 同步、远端失效优雅回退历史版本与一键回滚", kind: "slop-feed-fallback" },
  { id: "slop/三层扫描（L1词表 + L2频次阈值 + L3跨章复读与专名豁免）", kind: "slop-3tier" },
  { id: "slop/局部手术补丁守卫（人名守恒 + 去味降分 + 单段隔离回滚）", kind: "slop-patch-guard" },
  // ── 工作台持久化快照 / 项目管理树 / 续跑下拉缺省 ──────────────
  { id: "workspace/章节快照完整恢复（正文 + 章纲 + 校验 + 待批准门禁 + 用量）", kind: "ws-snapshot" },
  { id: "workspace/多项目切换与新章默认承接前一章", kind: "ws-multi-project" },
  { id: "workspace/续跑下拉列表展示章节标题且缺省优先选中最新可续跑任务", kind: "ws-resume-default" },
  // ── 国际化语言包契约校验 & 访谈提纲上传 ─────────────────────────
  { id: "i18n/languages zh.json 与 en.json 键名 1:1 对齐且无空译文", kind: "i18n-parity" },
  { id: "i18n/动态扫描 languages/ 目录并拦截路径穿越 code", kind: "i18n-discovery" },
  { id: "bible/访谈支持上传 txt/md 提纲并自动拼装抽取 Prompt", kind: "bible-attachment" },
  { id: "bible/访谈对话历史落盘 SQLite 并在刷新后完整恢复", kind: "bible-chat-persist" },
];
