import { z } from "zod";

/**
 * De-Slop（去 AI 味）通用契约与安全校验（零 Node.js 依赖，前后端安全共享）。
 *
 * 架构类比：WAF 特征库（如 OWASP CRS）——支持内置基线 + 外部 GitHub Feed 订阅 +
 * 时间戳版本落库与断网/失效无缝回退。
 */

export const MODEL_FAMILIES = [
  "generic",
  "deepseek",
  "claude",
  "gpt",
  "gemini",
  "qwen",
] as const;

export type ModelFamily = (typeof MODEL_FAMILIES)[number];
export const ModelFamilySchema = z.enum(MODEL_FAMILIES);

export const MODEL_FAMILY_LABELS: Record<ModelFamily, string> = {
  generic: "通用中文小说",
  deepseek: "DeepSeek 家族",
  claude: "Claude 家族",
  gpt: "GPT / OpenAI 家族",
  gemini: "Gemini 家族",
  qwen: "Qwen / 通义家族",
};

export const SlopLexicalRuleSchema = z.object({
  phrase: z.string().min(2).max(40),
  weight: z.number().int().min(1).max(5).default(2),
  note: z.string().max(120).default(""),
});

export type SlopLexicalRule = z.infer<typeof SlopLexicalRuleSchema>;

export const SlopPatternRuleSchema = z.object({
  id: z.string().min(1).max(48),
  name: z.string().min(1).max(40),
  /** 正则表达式源码，入库前必须通过 ReDoS 安全静态审计 */
  pattern: z.string().min(2).max(120),
  flags: z.string().max(4).default("g"),
  /** 单章允许出现的最大次数（0 = 零容忍，1 = 出现 ≥2 次即超标告警） */
  maxPerChapter: z.number().int().min(0).max(10).default(1),
  weight: z.number().int().min(1).max(5).default(2),
  note: z.string().max(120).default(""),
});

export type SlopPatternRule = z.infer<typeof SlopPatternRuleSchema>;

export const SlopRulePackSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  name: z.string().min(1).max(60),
  modelFamily: ModelFamilySchema.default("generic"),
  domain: z.enum(["fiction", "general"]).default("fiction"),
  description: z.string().max(240).default(""),
  lexical: z.array(SlopLexicalRuleSchema).max(200).default([]),
  patterns: z.array(SlopPatternRuleSchema).max(60).default([]),
});

export type SlopRulePack = z.infer<typeof SlopRulePackSchema>;

export const FeedFormatSchema = z.enum(["json-pack", "markdown-list"]);
export type FeedFormat = z.infer<typeof FeedFormatSchema>;

/** 根据当前模型名自动推断模型家族，用于运行时叠加对应指纹规则包。 */
export function detectModelFamily(modelName: string): ModelFamily {
  const m = modelName.toLowerCase();
  if (m.includes("deepseek") || m.includes("ds-")) return "deepseek";
  if (m.includes("claude")) return "claude";
  if (m.includes("gpt") || /^o[134](-|$)/.test(m)) return "gpt";
  if (m.includes("gemini")) return "gemini";
  if (m.includes("qwen") || m.includes("qwq")) return "qwen";
  return "generic";
}

/**
 * 外部正则 ReDoS 静态安全审计：
 * 拦截嵌套量词、反向引用、超长模式与非法语法，防止不可信外部 Feed 拖死事件循环。
 */
export function validateSafeRegex(
  pattern: string,
  flags = "g",
): { ok: true; regex: RegExp } | { ok: false; reason: string } {
  if (!pattern || pattern.length > 120) {
    return { ok: false, reason: "正则长度必须在 1~120 字符之间" };
  }
  if (/[^gimsu]/.test(flags)) {
    return { ok: false, reason: `不支持的正则 flags：${flags}` };
  }
  // 拦截反向引用（可能导致指数回溯）
  if (/\\[1-9]/.test(pattern)) {
    return { ok: false, reason: "禁止正则反向引用" };
  }
  // 拦截典型嵌套量词，如 (a+)+ / (.*)* / ([^x]+){2,}
  if (/\([^()]*[+*][^()]*\)\s*(?:[+*]|\{\s*\d+\s*,)/.test(pattern)) {
    return { ok: false, reason: "检测到嵌套量词，存在 ReDoS 风险" };
  }
  try {
    const normalizedFlags = flags.includes("g") ? flags : `${flags}g`;
    const regex = new RegExp(pattern, normalizedFlags);
    return { ok: true, regex };
  } catch (err) {
    return { ok: false, reason: `非法正则语法：${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * 清洗并校验规则包（剔除不安全正则并记录跳过原因）。
 */
export function sanitizeRulePack(raw: unknown): {
  pack: SlopRulePack;
  rejectedPatterns: string[];
} {
  const parsed = SlopRulePackSchema.parse(raw);
  const safePatterns: SlopPatternRule[] = [];
  const rejectedPatterns: string[] = [];

  for (const p of parsed.patterns) {
    const check = validateSafeRegex(p.pattern, p.flags);
    if (check.ok) {
      safePatterns.push(p);
    } else {
      rejectedPatterns.push(`${p.id}: ${check.reason}`);
    }
  }

  return {
    pack: { ...parsed, patterns: safePatterns },
    rejectedPatterns,
  };
}

/**
 * Markdown / 纯文本列表适配器：
 * 支持直接订阅 GitHub Raw 的 README.md / SKILL.md / wordlist.txt，
 * 从列表项或引号/反引号中提取短语词表，编译为标准 SlopRulePack。
 */
export function parseMarkdownFeedToPack(
  rawText: string,
  meta: { name: string; modelFamily: ModelFamily; domain?: "fiction" | "general" },
): SlopRulePack {
  const seen = new Set<string>();
  const lexical: SlopLexicalRule[] = [];

  const lines = rawText.replace(/\r\n/g, "\n").split("\n");
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("```") || line.startsWith(">")) continue;

    // 优先提取 bullet / 编号列表项
    const bullet = line.match(/^(?:[-*+]|\d+[.)、])\s+(.+)$/);
    const body = bullet ? bullet[1].trim() : "";
    if (!body) continue;

    // 如果行内用顿号/逗号/斜杠分隔了多个短词，拆分提取
    const cleaned = body
      .replace(/^\*\*([^*]+)\*\*[：:]\s*/, "")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/（[^）]*）|\([^)]*\)/g, "")
      .trim();

    const parts = cleaned
      .split(/[、,，/｜|]+/)
      .map((s) => s.replace(/^[「『"“'《【\[]+|[」』"”'》】\]]+$/g, "").trim())
      .filter((s) => s.length >= 2 && s.length <= 24 && !/^https?:\/\//i.test(s));

    for (const phrase of parts) {
      if (seen.has(phrase)) continue;
      seen.add(phrase);
      lexical.push({ phrase, weight: 2, note: "来自外部 Markdown 订阅源" });
      if (lexical.length >= 180) break;
    }
    if (lexical.length >= 180) break;
  }

  if (lexical.length === 0) {
    throw new Error("未能从该 Markdown/文本源中解析出有效的禁用词条（请确认包含列表项）");
  }

  return SlopRulePackSchema.parse({
    schemaVersion: 1,
    name: meta.name,
    modelFamily: meta.modelFamily,
    domain: meta.domain ?? "fiction",
    description: `从外部 Markdown 列表自动解析（${lexical.length} 条词汇）`,
    lexical,
    patterns: [],
  });
}
