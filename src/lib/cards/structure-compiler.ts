import { z } from "zod";
import type { ModelConfig } from "../config";
import { resolveRoleConfig } from "../config";
import { nowIso } from "../db";
import { callStructured, type ChatMessage, type Usage } from "../llm/gateway";
import type { Constraint } from "../project/manifest";
import {
  StructureCardSchema,
  lintCardSecurity,
  type StructureCard,
} from "./schema";
import { sampleCrossChapterWindows, type SampledWindow } from "./style-analyzer";

/**
 * Structure Card 离线编译器（脱壳反编译 → 跨章统计共识 → 可执行约束包）。
 *
 * 为什么不能让 LLM 直接读正文总结结构：
 *   直接总结会把原著的桥段/设定混进结构卡。
 *   两阶段脱壳：先强制把每章压缩成无实体的「骨架 AST（功能标签序列）」，
 *   再用纯代码做跨章多数派统计，最后发射为标准 Constraint[] 与 chapterPatterns。
 */

export const BEAT_TAGS = [
  "HOOK_OPEN",
  "SETUP",
  "ESCALATE",
  "TWIST",
  "COST",
  "PAYOFF",
  "CLIFFHANGER",
  "AFTERMATH",
  "CHARACTER_DEPTH",
  "NEW_LEAD",
] as const;

export const OPENING_TYPES = [
  "ACTION_DIRECT",
  "DIALOGUE_DIRECT",
  "MYSTERY_HOOK",
  "ENV_SETUP",
] as const;

export const ENDING_HOOK_TYPES = [
  "IMMEDIATE_CRISIS",
  "INFO_TWIST",
  "NEW_MYSTERY",
  "EMOTIONAL_RESIDUE",
  "QUIET_LANDING",
] as const;

export const ChapterAstSchema = z.object({
  /** 本章按序推进的功能拍点标签（禁止出现人名/地名/事件名） */
  beats: z.array(z.enum(BEAT_TAGS)).min(2).max(10),
  openingType: z.enum(OPENING_TYPES),
  endingHookType: z.enum(ENDING_HOOK_TYPES),
  /** 本章视点人物数量（1=单 POV，>=2=多视角切换） */
  povCount: z.number().int().min(1).max(6).default(1),
  /** 明显场景/时间切分次数 */
  sceneSwitches: z.number().int().min(0).max(10).default(1),
  /** 一句话概括该章的组织节奏（纯手法，不含原著专名） */
  rhythmNote: z.string().min(4).max(100).default(""),
});

export type ChapterAst = z.infer<typeof ChapterAstSchema>;

export type StructureReductionResult = {
  constraints: Constraint[];
  chapterPatterns: StructureCard["chapterPatterns"];
  stats: {
    sampleCount: number;
    beatsRange: [number, number];
    singlePovRatio: number;
    strongHookRatio: number;
    directOpeningRatio: number;
  };
  tags: string[];
  conflictsWith: string[];
};

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
  return sorted[idx];
}

function round(n: number, d = 2): number {
  const f = 10 ** d;
  return Math.round(n * f) / f;
}

const STRONG_HOOKS = new Set<string>(["IMMEDIATE_CRISIS", "INFO_TWIST", "NEW_MYSTERY"]);
const DIRECT_OPENINGS = new Set<string>(["ACTION_DIRECT", "DIALOGUE_DIRECT"]);

/**
 * 纯代码跨章 AST 统计归约（Reduce / Quorum）。
 *
 * 导出为纯函数，方便 eval 直接回归验证不同样本分布生成的约束包。
 */
export function reduceChapterAsts(asts: ChapterAst[]): StructureReductionResult {
  const n = Math.max(1, asts.length);
  const beatCounts = asts.map((a) => a.beats.length).sort((a, b) => a - b);
  const minBeats = Math.max(3, percentile(beatCounts, 0.2));
  const maxBeats = Math.min(10, Math.max(minBeats + 1, percentile(beatCounts, 0.85)));

  const singlePovCount = asts.filter((a) => a.povCount === 1).length;
  const strongHookCount = asts.filter((a) => STRONG_HOOKS.has(a.endingHookType)).length;
  const quietEndingCount = asts.filter((a) => a.endingHookType === "QUIET_LANDING").length;
  const directOpenCount = asts.filter((a) => DIRECT_OPENINGS.has(a.openingType)).length;

  const singlePovRatio = round(singlePovCount / n);
  const strongHookRatio = round(strongHookCount / n);
  const quietEndingRatio = round(quietEndingCount / n);
  const directOpeningRatio = round(directOpenCount / n);

  const constraints: Constraint[] = [
    {
      id: "beat-range",
      name: "单章拍数节奏",
      scope: "chapter",
      statement: `每章推进拍数应控制在 ${minBeats}~${maxBeats} 拍，每拍必须有明确局势或信息增量`,
      enforcement: {
        type: "numeric_range",
        field: "beats",
        min: minBeats,
        max: maxBeats,
      },
      severity: "medium",
      onViolation: "warn",
    },
  ];

  const tags: string[] = [];
  const conflictsWith: string[] = [];

  if (singlePovRatio >= 0.7) {
    tags.push("pov:single");
    conflictsWith.push("pov:multi-head-hop");
    constraints.push({
      id: "single-pov",
      name: "单视角约束",
      scope: "chapter",
      statement: "单章只跟随一个主视点人物，不得中途无过渡切入他人内心独白",
      enforcement: {
        type: "llm_rubric",
        rubric: "正文是否在中途切入非主视角角色的心理独白（全知跳视角）？若是则 fail。",
      },
      severity: "medium",
      onViolation: "warn",
    });
  }

  if (strongHookRatio >= 0.6) {
    tags.push("ending:strong-hook");
    conflictsWith.push("ending:quiet-landing");
    constraints.push({
      id: "chapter-hook",
      name: "章末强钩子",
      scope: "chapter",
      statement: "章末最后 200 字必须留下明确的未解风险、悬念或信息反转",
      enforcement: {
        type: "llm_rubric",
        rubric: "正文最后 200 字是否制造了未解决的悬念、威胁或反转？平淡收束则 fail。",
      },
      severity: "high",
      onViolation: "rewrite",
    });
  } else if (quietEndingRatio >= 0.6) {
    tags.push("ending:quiet-landing");
    conflictsWith.push("ending:strong-hook");
    constraints.push({
      id: "quiet-ending",
      name: "章末余韵收束",
      scope: "chapter",
      statement: "章末以意象或动作余韵落地，避免生硬强行制造低级突发危机",
      enforcement: {
        type: "llm_rubric",
        rubric: "章末是否自然收束并留有余韵？若生硬硬塞无关危机则 fail。",
      },
      severity: "low",
      onViolation: "warn",
    });
  }

  if (directOpeningRatio >= 0.6) {
    tags.push("opening:direct");
    constraints.push({
      id: "direct-opening",
      name: "开篇直入现场",
      scope: "chapter",
      statement: "章首前两段必须直接进入动作或对话现场，禁止大段背景科普或前情复述",
      enforcement: {
        type: "llm_rubric",
        rubric: "正文开头前两段是否直接切入具体动作或对话？若出现大段旁白科普/复述前文则 fail。",
      },
      severity: "medium",
      onViolation: "warn",
    });
  }

  // 从高频拍点流中归约 1~2 种代表性章型模板
  const flowBuckets = new Map<string, { flow: string[]; count: number; notes: string[] }>();
  for (const a of asts) {
    // 压缩连续重复标签得到节奏骨架
    const compact: string[] = [];
    for (const tag of a.beats) {
      if (compact[compact.length - 1] !== tag) compact.push(tag);
    }
    const key = compact.slice(0, 6).join("->");
    const entry = flowBuckets.get(key) ?? { flow: compact.slice(0, 6), count: 0, notes: [] };
    entry.count += 1;
    if (a.rhythmNote) entry.notes.push(a.rhythmNote);
    flowBuckets.set(key, entry);
  }

  const topFlows = [...flowBuckets.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, 2);

  const chapterPatterns: StructureCard["chapterPatterns"] = topFlows.map((item, idx) => ({
    id: idx === 0 ? "primary-flow" : "alt-flow",
    name: idx === 0 ? "主推进章型" : "次级节奏章型",
    beatFlow: item.flow.length >= 2 ? item.flow : ["SETUP", "ESCALATE", "CLIFFHANGER"],
    guidance:
      item.notes[0] ||
      `按 ${item.flow.join(" → ")} 推进节奏，控制在 ${minBeats}~${maxBeats} 拍`,
  }));

  if (chapterPatterns.length === 0) {
    chapterPatterns.push({
      id: "primary-flow",
      name: "标准推进章型",
      beatFlow: ["HOOK_OPEN", "SETUP", "ESCALATE", "CLIFFHANGER"],
      guidance: `按 ${minBeats}~${maxBeats} 拍推进，保持单一核心冲突与清晰局势变化`,
    });
  }

  return {
    constraints,
    chapterPatterns,
    stats: {
      sampleCount: asts.length,
      beatsRange: [minBeats, maxBeats],
      singlePovRatio,
      strongHookRatio,
      directOpeningRatio,
    },
    tags,
    conflictsWith,
  };
}

function buildAstMessages(win: SampledWindow): ChatMessage[] {
  return [
    {
      role: "system",
      content:
        "你是小说叙事结构反编译器。你的任务是把一章正文剥离剧情外壳，抽象成纯结构 AST JSON。\n" +
        "硬性纪律：\n" +
        "1. 严禁出现原著的任何人名、地名、物件名或具体桥段。\n" +
        `2. beats 只能使用以下枚举标签：${BEAT_TAGS.join(" / ")}。\n` +
        `3. openingType 枚举：${OPENING_TYPES.join(" / ")}。\n` +
        `4. endingHookType 枚举：${ENDING_HOOK_TYPES.join(" / ")}。\n` +
        "5. 只输出严格 JSON，不要 markdown 代码块。",
    },
    {
      role: "user",
      content: [
        `## 采样章节（${win.label}）`,
        win.text,
        "",
        "## 输出格式",
        '{"beats":["HOOK_OPEN","SETUP","ESCALATE","CLIFFHANGER"],"openingType":"ACTION_DIRECT","endingHookType":"IMMEDIATE_CRISIS","povCount":1,"sceneSwitches":1,"rhythmNote":"一句话纯手法概括（不含专名）"}',
      ].join("\n"),
    },
  ];
}

export type CompileStructureCardResult = {
  draftCard: StructureCard;
  astCount: number;
  reductionStats: StructureReductionResult["stats"];
  stats: {
    totalChars: number;
    chapterCount: number;
    windowsSampled: number;
    usage: Usage;
  };
};

/**
 * 从上传成书/多章样文离线编译 Structure Card 草案。
 */
export async function compileStructureCardFromText(args: {
  cfg: ModelConfig;
  rawText: string;
  id: string;
  version: string;
  name: string;
  author?: string;
  description?: string;
  tags?: string[];
  sourceTitle?: string;
  derivedFrom?: string | null;
  maxWindows?: number;
  runId?: string | null;
  signal?: AbortSignal;
}): Promise<CompileStructureCardResult> {
  const { totalChars, chapterCount, windows } = sampleCrossChapterWindows(args.rawText, {
    maxWindows: args.maxWindows ?? 6,
    windowChars: 2200,
  });
  if (windows.length === 0) {
    throw new Error("样文有效内容过短（至少需要 120 字以上）");
  }

  const roleCfg = resolveRoleConfig(args.cfg, "style");
  const asts: ChapterAst[] = [];
  let totalUsage: Usage = { promptTokens: 0, completionTokens: 0 };

  const batchSize = 3;
  for (let i = 0; i < windows.length; i += batchSize) {
    const batch = windows.slice(i, i + batchSize);
    const results = await Promise.all(
      batch.map((w) =>
        callStructured({
          cfg: roleCfg,
          messages: buildAstMessages(w),
          schema: ChapterAstSchema,
          runId: args.runId,
          temperature: 0.2,
          signal: args.signal,
        }),
      ),
    );
    for (const r of results) {
      asts.push(r.data);
      totalUsage = {
        promptTokens: totalUsage.promptTokens + r.usage.promptTokens,
        completionTokens: totalUsage.completionTokens + r.usage.completionTokens,
      };
    }
  }

  const reduced = reduceChapterAsts(asts);
  const ts = nowIso();

  const draftCard = StructureCardSchema.parse({
    schemaVersion: 1,
    kind: "structure",
    serialNumber: crypto.randomUUID(),
    id: args.id,
    version: args.version,
    derivedFrom: args.derivedFrom ?? null,
    meta: {
      name: args.name,
      description: args.description ?? "",
      author: args.author ?? "local",
      tags: Array.from(new Set([...(args.tags ?? []), ...reduced.tags])).slice(0, 10),
      testedModels: [roleCfg.model],
      origin: "imported",
      sourceInfo: {
        title: args.sourceTitle ?? "",
        totalChars,
        windowsSampled: windows.length,
      },
    },
    chapterPatterns: reduced.chapterPatterns,
    constraints: reduced.constraints,
    conflictsWith: reduced.conflictsWith,
    createdAt: ts,
    updatedAt: ts,
  });

  const lintErrors = lintCardSecurity(draftCard).filter((i) => i.severity === "error");
  if (lintErrors.length > 0) {
    throw new Error(
      `结构卡编译结果命中安全拦截：${lintErrors.map((e) => e.message).join("；")}`,
    );
  }

  return {
    draftCard,
    astCount: asts.length,
    reductionStats: reduced.stats,
    stats: {
      totalChars,
      chapterCount,
      windowsSampled: windows.length,
      usage: totalUsage,
    },
  };
}
