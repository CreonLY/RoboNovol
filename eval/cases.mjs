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
