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
