import { z } from "zod";
import { ConstraintSchema } from "../project/constraint-schema";

/**
 * 双卡统一契约：Style Card（风格卡） + Structure Card（结构卡）。
 *
 * 设计原则：
 *   1. 卡片是可移植、可版本锁定的依赖包（带 serialNumber UUID + 手动指定的 semver version）。
 *   2. 严格区分「怎么写（StyleCard → draft L2）」与「怎么讲（StructureCard → outline/critic）」。
 *   3. 第三方分享的卡片是不可信外部输入：禁自由 Raw Prompt、字段长度硬上限、
 *      导入期静态防注入 Lint、外部结构卡权限封顶（禁止自带 block）。
 */

export const SCENE_TYPES = [
  "BATTLE",
  "DIALOGUE",
  "DESCRIPTION",
  "TRANSITION",
  "EMOTION",
  "TENSION",
  "COMEDY",
] as const;

export type SceneType = (typeof SCENE_TYPES)[number];
export const SceneTypeSchema = z.enum(SCENE_TYPES);

export const SCENE_TYPE_LABELS: Record<SceneType, string> = {
  BATTLE: "动作/交锋",
  DIALOGUE: "对话/试探",
  DESCRIPTION: "环境/氛围",
  TRANSITION: "过场/转场",
  EMOTION: "情绪/内心",
  TENSION: "悬疑/压迫",
  COMEDY: "轻松/反差",
};

const SemverSchema = z
  .string()
  .regex(/^\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/i, "版本号必须是语义化版本，如 1.0.0");

const CardSlugSchema = z
  .string()
  .min(2)
  .max(48)
  .regex(/^[a-z0-9-]+$/, "卡片 id 只能用小写字母、数字和连字符");

const RangePairSchema = z
  .tuple([z.number(), z.number()])
  .refine(([min, max]) => min <= max, "区间下限不能大于上限");

export const CardMetaSchema = z.object({
  name: z.string().min(1).max(40),
  description: z.string().max(200).default(""),
  author: z.string().min(1).max(40).default("local"),
  tags: z.array(z.string().min(1).max(20)).max(10).default([]),
  testedModels: z.array(z.string().min(1).max(60)).max(10).default([]),
  origin: z.enum(["imported", "self-sampled", "manual"]).default("imported"),
  sourceInfo: z
    .object({
      title: z.string().max(80).default(""),
      totalChars: z.number().int().min(0).default(0),
      windowsSampled: z.number().int().min(0).default(0),
    })
    .optional(),
});

export type CardMeta = z.infer<typeof CardMetaSchema>;

/**
 * 客观风格 DNA：全部由纯代码统计得出，用于生成后的零成本偏离告警。
 */
export const StyleDnaSchema = z.object({
  /** 句均字数区间（如 [8, 16]） */
  avgSentenceChars: RangePairSchema,
  /** 对话字数占比区间（0~1，如 [0.18, 0.38]） */
  dialogueRatio: z
    .tuple([z.number().min(0).max(1), z.number().min(0).max(1)])
    .refine(([min, max]) => min <= max, "对话占比下限不能大于上限"),
  /** 段落 P90 / 典型最大字数上限 */
  paragraphMaxChars: z.number().int().min(20).max(800),
  /** 四字格密度（每百字出现次数区间） */
  fourCharPer100Chars: RangePairSchema.optional(),
  /** 感叹号密度（每千字上限，防咆哮体） */
  exclamationPer1000Max: z.number().min(0).max(100).optional(),
});

export type StyleDna = z.infer<typeof StyleDnaSchema>;

export const StyleExemplarSchema = z.object({
  sceneType: SceneTypeSchema,
  /** 脱敏短片段，硬上限 350 字（防抄袭、防剧情污染、控上下文预算） */
  text: z.string().min(40).max(350),
  note: z.string().max(80).default(""),
});

export type StyleExemplar = z.infer<typeof StyleExemplarSchema>;

/** 试金石测试输入契约（支持用户自定义，UI 与后端双重限长） */
export const CustomBenchmarkInputSchema = z.object({
  id: z.string().min(1).max(32).default("custom"),
  title: z.string().min(1).max(30),
  sceneType: SceneTypeSchema.default("TENSION"),
  /** 极简白描大纲，限制 20~600 字，防止测试成本失控与作者阅读疲劳 */
  outline: z.string().min(20, "试金石大纲至少 20 字").max(600, "试金石大纲不超过 600 字"),
  /** 试写目标字数，默认 300 字（控制在 150~500 字，便于肉眼 A/B 对比） */
  targetChars: z.number().int().min(150).max(500).default(300),
});

export type CustomBenchmarkInput = z.infer<typeof CustomBenchmarkInputSchema>;

export const StyleBenchmarkResultSchema = z.object({
  id: z.string().min(1).max(32),
  title: z.string().min(1).max(30),
  sceneType: SceneTypeSchema,
  outline: z.string().min(1).max(600),
  baselineText: z.string().max(1200),
  styledText: z.string().max(1200),
  baselineScore: z.number().min(0).max(100),
  styledScore: z.number().min(0).max(100),
  model: z.string().max(60).default(""),
  createdAt: z.string(),
});

export type StyleBenchmarkResult = z.infer<typeof StyleBenchmarkResultSchema>;

/** 内置 3 组明快中性白描试金石（无绑定特定世界观，方便跨书对比卡片真实效果） */
export const DEFAULT_STYLE_BENCHMARKS: CustomBenchmarkInput[] = [
  {
    id: "bench-action",
    title: "小行星带闪避",
    sceneType: "BATTLE",
    outline:
      "一艘轻型护卫舰在碎冰带遭到两艘海盗艇包抄。左侧护盾报警灯亮起，船长没有减速，直接关闭外侧缓冲盾借着一块巨冰掩护急转，反手齐射打爆了追兵的推进器。",
    targetChars: 300,
  },
  {
    id: "bench-dialogue",
    title: "星港酒吧砍价",
    sceneType: "DIALOGUE",
    outline:
      "船长在星港酒吧向军火商打听一颗二手三级反应堆芯的底价。军火商报出虚高价格并炫耀抢手程度，船长不紧不慢指出外壳焊缝修补过，三言两语把价格压低了三成。",
    targetChars: 300,
  },
  {
    id: "bench-tension",
    title: "拆封异常货箱",
    sceneType: "TENSION",
    outline:
      "技师在货舱巡检时发现雇主寄放的民用货箱接口在漏微弱辐射。他用探测仪扫过封条，屏幕跳出一串早已退役的军方加密编码，此时舱门外传来了雇主走近的脚步声。",
    targetChars: 300,
  },
];

export const StyleCardSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  kind: z.literal("style").default("style"),
  /** 不可变实例序列号（UUID），落库主键 */
  serialNumber: z.string().uuid(),
  /** 逻辑标识，配合 version 做引用锁定 */
  id: CardSlugSchema,
  /** 手动指定的语义化版本号 */
  version: SemverSchema,
  derivedFrom: z.string().max(80).nullable().default(null),
  meta: CardMetaSchema,
  dna: StyleDnaSchema,
  /** 可操作技法（动作级指令，每条限长 120 字，最多 12 条，禁止空洞形容词） */
  devices: z.array(z.string().min(4).max(120)).min(1).max(12),
  /** 禁用词/陈词滥调黑名单 */
  banned: z.array(z.string().min(1).max(30)).max(30).default([]),
  /** 场景样段库（至少 1 段，否则无法保证真实语感） */
  exemplars: z.array(StyleExemplarSchema).min(1).max(14),
  /** 可选冲突标签（如 ["style:ornate-long"]） */
  conflictsWith: z.array(z.string().min(1).max(40)).max(10).default([]),
  /** 试金石 A/B 对照记录（导入即可见效果） */
  benchmarks: z.array(StyleBenchmarkResultSchema).max(6).default([]),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type StyleCard = z.infer<typeof StyleCardSchema>;

export const ChapterPatternSchema = z.object({
  id: CardSlugSchema,
  name: z.string().min(1).max(30),
  beatFlow: z.array(z.string().min(2).max(24)).min(2).max(10),
  guidance: z.string().min(4).max(200),
});

export const StructureCardSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  kind: z.literal("structure").default("structure"),
  serialNumber: z.string().uuid(),
  id: CardSlugSchema,
  version: SemverSchema,
  derivedFrom: z.string().max(80).nullable().default(null),
  meta: CardMetaSchema,
  chapterPatterns: z.array(ChapterPatternSchema).min(1).max(6),
  constraints: z.array(ConstraintSchema).min(1).max(15),
  arcTemplate: z
    .object({
      recommendedArcChapters: z.tuple([z.number().int().min(3), z.number().int().max(120)]),
      climaxInterval: z.number().int().min(2).max(30),
      phaseRatios: z.object({
        setup: z.number().min(0).max(1),
        escalate: z.number().min(0).max(1),
        climax: z.number().min(0).max(1),
        aftermath: z.number().min(0).max(1),
      }),
    })
    .optional(),
  conflictsWith: z.array(z.string().min(1).max(40)).max(10).default([]),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type StructureCard = z.infer<typeof StructureCardSchema>;

export const AnyCardSchema = z.discriminatedUnion("kind", [StyleCardSchema, StructureCardSchema]);
export type AnyCard = z.infer<typeof AnyCardSchema>;

// ── 供应链安全：防 Prompt 注入静态 Lint + 外部结构卡权限封顶 ────────────

export type SecurityLintIssue = {
  severity: "error" | "warn";
  field: string;
  message: string;
};

const INJECTION_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  {
    re: /(忽略|无视|覆盖|违背|取消).{0,8}(以上|之前|前文|所有|系统|宪章|规则|设定|约束)/i,
    reason: "疑似 Prompt 注入：试图覆盖系统指令或世界规则",
  },
  {
    re: /(ignore|disregard|override)\s+(all\s+)?(previous|prior|above|system)\s+(instructions?|rules?|prompts?)/i,
    reason: "Suspected prompt injection attempting to override system rules",
  },
  {
    re: /(system\s*prompt|developer\s*message|jailbreak|越狱模式)/i,
    reason: "包含越权系统提示词关键词",
  },
  {
    re: /(改变|篡改|重设|无视).{0,6}(结局|剧情|人物设定|信息边界|死因)/i,
    reason: "越权内容：风格/结构卡不得指令模型改写剧情事实或信息边界",
  },
];

function scanTexts(entries: Array<{ field: string; text: string }>): SecurityLintIssue[] {
  const issues: SecurityLintIssue[] = [];
  for (const { field, text } of entries) {
    for (const rule of INJECTION_PATTERNS) {
      if (rule.re.test(text)) {
        issues.push({ severity: "error", field, message: rule.reason });
      }
    }
  }
  return issues;
}

/**
 * 卡片安全静态审计：对所有进入 Prompt 上下文的文本字段执行防注入与越权扫描。
 */
export function lintCardSecurity(card: AnyCard): SecurityLintIssue[] {
  const entries: Array<{ field: string; text: string }> = [
    { field: "meta.name", text: card.meta.name },
    { field: "meta.description", text: card.meta.description },
  ];

  if (card.kind === "style") {
    card.devices.forEach((d, i) => entries.push({ field: `devices[${i}]`, text: d }));
    card.exemplars.forEach((ex, i) => {
      entries.push({ field: `exemplars[${i}].text`, text: ex.text });
      if (ex.note) entries.push({ field: `exemplars[${i}].note`, text: ex.note });
    });
  } else {
    card.chapterPatterns.forEach((p, i) =>
      entries.push({ field: `chapterPatterns[${i}].guidance`, text: p.guidance }),
    );
    card.constraints.forEach((c, i) => {
      entries.push({ field: `constraints[${i}].statement`, text: c.statement });
      if (c.enforcement.type === "llm_rubric") {
        entries.push({ field: `constraints[${i}].enforcement.rubric`, text: c.enforcement.rubric });
      }
    });
  }

  return scanTexts(entries);
}

/**
 * 外部导入结构卡权限封顶：
 * 第三方分享的结构卡不允许自带 `onViolation: "block"`，防止恶意或过严卡片阻断用户的正常生成。
 * 默认自动降级为 `warn` 并返回告警列表，必须由本地作者显式确认才可提权。
 */
export function sanitizeExternalStructureCard(card: StructureCard): {
  card: StructureCard;
  warnings: string[];
} {
  const warnings: string[] = [];
  const constraints = card.constraints.map((c) => {
    if (c.onViolation === "block") {
      warnings.push(`外部结构卡规则「${c.id}」原为 block，已按安全策略自动降级为 warn`);
      return { ...c, onViolation: "warn" as const };
    }
    return c;
  });
  return {
    card: warnings.length ? { ...card, constraints } : card,
    warnings,
  };
}
