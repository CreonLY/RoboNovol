import { z } from "zod";
import type { ModelConfig } from "../config";
import { resolveRoleConfig } from "../config";
import { nowIso } from "../db";
import { callChat, callStructured, type ChatMessage, type Usage } from "../llm/gateway";
import {
  CustomBenchmarkInputSchema,
  DEFAULT_STYLE_BENCHMARKS,
  SCENE_TYPES,
  SCENE_TYPE_LABELS,
  SceneTypeSchema,
  StyleCardSchema,
  lintCardSecurity,
  type CustomBenchmarkInput,
  type SceneType,
  type StyleBenchmarkResult,
  type StyleCard,
  type StyleExemplar,
} from "./schema";
import {
  deriveStyleDna,
  evaluateStyleDeviation,
  sampleCrossChapterWindows,
  type SampledWindow,
} from "./style-analyzer";
import type { ResolvedStyleProfile } from "./store";

/**
 * Style Card 离线编译器 + 试金石 A/B 运行器 + 运行时渲染器。
 *
 * 核心防过拟合设计：
 *   1. Map：对跨章分层抽取的 N 个独立窗口分别提炼候选技法与脱敏样段。
 *   2. Reduce（共识投票 Quorum）：只在多个独立窗口反复出现的手法才晋级为「通用技法」，
 *      单窗口孤例自动隔离进 quarantinedQuirks，交由制卡者在 HITL 界面审核决定。
 *   3. 试金石 A/B 盲测：用同一套 renderStyleCardPrompt 对比「裸跑 vs 挂卡」，
 *      保证制卡验收时看到的效果与真实写章时 100% 同构。
 */

const WindowExtractionSchema = z.object({
  /** 本片段观察到的动作级写作技法（禁止"文笔流畅/细腻"等空话） */
  devices: z.array(z.string().min(4).max(120)).max(6).default([]),
  /** 原文刻意回避或容易破坏该语感的陈词滥调 */
  banned: z.array(z.string().min(1).max(30)).max(8).default([]),
  /** 从本片段精选的 1~2 段高密度脱敏样段（每段 60~320 字） */
  exemplars: z
    .array(
      z.object({
        sceneType: SceneTypeSchema,
        text: z.string().min(40).max(350),
        note: z.string().max(80).default(""),
      }),
    )
    .max(2)
    .default([]),
});

export type WindowExtraction = z.infer<typeof WindowExtractionSchema>;

export type QuarantinedQuirk = {
  text: string;
  hits: number;
  totalWindows: number;
};

export type ConsensusMergeResult = {
  generalDevices: string[];
  quarantinedQuirks: QuarantinedQuirk[];
  banned: string[];
  exemplars: StyleExemplar[];
  quorum: number;
};

/** 归一化文本用于跨窗口技法相似度聚合 */
function normalizeForSimilarity(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s，,。！？!?；;：:、""''「」『』()（）\[\]【】—\-]/g, "");
}

function charBigrams(s: string): Set<string> {
  const out = new Set<string>();
  if (s.length <= 2) {
    if (s) out.add(s);
    return out;
  }
  for (let i = 0; i < s.length - 1; i++) {
    out.add(s.slice(i, i + 2));
  }
  return out;
}

function diceSimilarity(a: string, b: string): number {
  const na = normalizeForSimilarity(a);
  const nb = normalizeForSimilarity(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  if (na.includes(nb) || nb.includes(na)) return 0.85;
  const sa = charBigrams(na);
  const sb = charBigrams(nb);
  let overlap = 0;
  for (const bg of sa) {
    if (sb.has(bg)) overlap += 1;
  }
  return (2 * overlap) / (sa.size + sb.size);
}

const VAGUE_ADJECTIVE_RE =
  /^(文笔|语言|风格|描写)?(流畅|优美|细腻|生动|自然|紧凑|引人入胜|很有画面感|富有感染力)$/;

/**
 * 纯代码跨章共识合并（Reduce / Quorum）。
 *
 * 导出为纯函数，方便 eval 直接验证「跨章共识晋级 vs 单章孤例隔离」。
 */
export function mergeWindowExtractions(
  extractions: WindowExtraction[],
  totalWindows = extractions.length,
): ConsensusMergeResult {
  const n = Math.max(1, totalWindows);
  // ≥3 窗口时启用跨章多数派门槛（至少在 ≥50% 且 ≥2 个独立窗口出现）；单/双窗口不做过度过滤
  const quorum = n >= 3 ? Math.max(2, Math.ceil(n * 0.5)) : 1;

  type Cluster = {
    representative: string;
    windowSet: Set<number>;
  };

  const clusters: Cluster[] = [];

  extractions.forEach((ext, winIdx) => {
    for (const raw of ext.devices) {
      const cleaned = raw.trim();
      if (cleaned.length < 4 || VAGUE_ADJECTIVE_RE.test(cleaned)) continue;

      const hit = clusters.find((c) => diceSimilarity(c.representative, cleaned) >= 0.42);
      if (hit) {
        hit.windowSet.add(winIdx);
        // 保留信息更完整但不过长的表述
        if (cleaned.length > hit.representative.length && cleaned.length <= 80) {
          hit.representative = cleaned;
        }
      } else {
        clusters.push({ representative: cleaned, windowSet: new Set([winIdx]) });
      }
    }
  });

  clusters.sort((a, b) => b.windowSet.size - a.windowSet.size);

  const generalDevices: string[] = [];
  const quarantinedQuirks: QuarantinedQuirk[] = [];

  for (const c of clusters) {
    const hits = c.windowSet.size;
    if (hits >= quorum && generalDevices.length < 10) {
      generalDevices.push(c.representative);
    } else {
      quarantinedQuirks.push({ text: c.representative, hits, totalWindows: n });
    }
  }

  // 保底：若所有候选都被判孤例（样本风格极分散），至少保留前 2 条并在 quarantined 里仍可追溯
  if (generalDevices.length === 0 && quarantinedQuirks.length > 0) {
    generalDevices.push(...quarantinedQuirks.slice(0, 2).map((q) => q.text));
  }

  // 禁用词按出现频次排序去重
  const bannedFreq = new Map<string, number>();
  for (const ext of extractions) {
    for (const w of ext.banned) {
      const t = w.trim();
      if (!t) continue;
      bannedFreq.set(t, (bannedFreq.get(t) ?? 0) + 1);
    }
  }
  const banned = [...bannedFreq.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([w]) => w)
    .slice(0, 20);

  // 样段池：每个场景类型最多保留 2 段，去重并限制总长
  const byScene = new Map<SceneType, StyleExemplar[]>();
  for (const ext of extractions) {
    for (const ex of ext.exemplars) {
      const text = ex.text.trim();
      if (text.length < 40 || text.length > 350) continue;
      const list = byScene.get(ex.sceneType) ?? [];
      if (list.length >= 2) continue;
      if (list.some((existing) => diceSimilarity(existing.text, text) >= 0.7)) continue;
      list.push({ sceneType: ex.sceneType, text, note: ex.note.trim() });
      byScene.set(ex.sceneType, list);
    }
  }

  const exemplars: StyleExemplar[] = [];
  for (const sc of SCENE_TYPES) {
    const list = byScene.get(sc);
    if (list) exemplars.push(...list);
  }

  return { generalDevices, quarantinedQuirks, banned, exemplars, quorum };
}

/**
 * 按当前章节场景类型挑出最匹配的 1~2 段 exemplar。
 */
export function selectExemplarsForScenes(
  exemplars: StyleExemplar[],
  sceneTypes: SceneType[] = [],
  maxCount = 2,
): StyleExemplar[] {
  if (exemplars.length === 0) return [];
  const picked: StyleExemplar[] = [];
  const used = new Set<number>();

  for (const sc of sceneTypes) {
    const idx = exemplars.findIndex((e, i) => !used.has(i) && e.sceneType === sc);
    if (idx >= 0) {
      picked.push(exemplars[idx]);
      used.add(idx);
      if (picked.length >= maxCount) return picked;
    }
  }

  for (let i = 0; i < exemplars.length && picked.length < maxCount; i++) {
    if (!used.has(i)) {
      picked.push(exemplars[i]);
      used.add(i);
    }
  }
  return picked;
}

/**
 * 统一风格卡渲染器：assembler.ts（真实正文生成）与 runStyleBenchmarks（试金石盲测）
 * 共用这一个函数，保证所测即所得。
 */
export function renderStyleCardPrompt(
  profile: Pick<
    ResolvedStyleProfile,
    "effectiveDna" | "effectiveDevices" | "effectiveBanned" | "exemplars"
  > & { label?: string },
  sceneTypes: SceneType[] = [],
  maxExemplars = 2,
): string {
  const dna = profile.effectiveDna;
  const chosen = selectExemplarsForScenes(profile.exemplars, sceneTypes, maxExemplars);

  const lines: string[] = [
    "【边界声明】以下风格指导仅用于控制叙述声口、句长、节奏、对话密度与留白，",
    "严禁借此修改任何事件、人物决策、世界事实或 POV 信息边界，严禁复用样段里的专名与情节。",
    "",
    "### 节奏基线",
    `- 句长目标：约 ${dna.avgSentenceChars[0]}~${dna.avgSentenceChars[1]} 字/句`,
    `- 对话占比：约 ${Math.round(dna.dialogueRatio[0] * 100)}%~${Math.round(dna.dialogueRatio[1] * 100)}%`,
    `- 段落控制：单段尽量不超过 ${dna.paragraphMaxChars} 字`,
  ];

  if (profile.effectiveDevices.length > 0) {
    lines.push("", "### 可执行技法");
    for (const d of profile.effectiveDevices) {
      lines.push(`- ${d}`);
    }
  }

  if (profile.effectiveBanned.length > 0) {
    lines.push("", `### 禁用表达：${profile.effectiveBanned.join("、")}`);
  }

  if (chosen.length > 0) {
    lines.push("", "### 同场景语感样段（只模仿句法与呼吸感，禁止抄内容）");
    for (const ex of chosen) {
      lines.push(`[${SCENE_TYPE_LABELS[ex.sceneType]}]${ex.note ? `（${ex.note}）` : ""}`);
      lines.push(ex.text);
      lines.push("");
    }
  }

  return lines.join("\n").trim();
}

function buildWindowExtractionMessages(win: SampledWindow): ChatMessage[] {
  const sceneHelp = SCENE_TYPES.map((s) => `${s}(${SCENE_TYPE_LABELS[s]})`).join(" / ");
  return [
    {
      role: "system",
      content:
        "你是文学风格编译器。你只提取「怎么写」（句法、节奏、叙述距离、意象、对白质感），\n" +
        "绝不提取「写什么」（剧情、世界观、金手指、人物设定、具体桥段）。\n\n" +
        "硬性规则：\n" +
        "1. devices 必须是可执行的动作级指令（如「用动作与物象替代情绪直白说明」「对话不带情绪副词修饰」），" +
        "禁止空洞形容词（如「文笔流畅」「描写细腻」「节奏紧凑」）。\n" +
        "2. exemplars 从原文中截取 1~2 段最具语感代表性的短片段（60~320 字），必须做**实体脱敏**：" +
        "把原文里特有的人名、地名、门派/机构名替换成中性代称（如「他」「老者」「窄巷」「府衙」），避免后续生成串戏。\n" +
        `3. sceneType 只能从以下 7 类枚举中选择：${sceneHelp}。\n` +
        "4. 只输出严格 JSON，不要 markdown 代码块。",
    },
    {
      role: "user",
      content: [
        `## 采样片段（${win.label}）`,
        `- 统计参考：句均 ${win.metrics.avgSentenceChars} 字，对话占比 ${Math.round(win.metrics.dialogueRatio * 100)}%，P90 段长 ${win.metrics.paragraphP90Chars} 字`,
        "",
        "## 原文",
        win.text,
        "",
        "## 输出格式",
        '{"devices":["动作级技法"],"banned":["破坏该风格的禁用词"],"exemplars":[{"sceneType":"TENSION","text":"脱敏后的 60~320 字样段","note":"示范要点"}]}',
      ].join("\n"),
    },
  ];
}

export type CompileStyleCardResult = {
  draftCard: StyleCard;
  quarantinedQuirks: QuarantinedQuirk[];
  quorum: number;
  stats: {
    totalChars: number;
    chapterCount: number;
    windowsSampled: number;
    usage: Usage;
  };
};

/**
 * 从上传的文章/成书离线编译 Style Card 草案（Map-Reduce 跨章共识）。
 * 产出的 draftCard 应先经由 HITL 清洗台确认后再调用 saveCard() 落盘。
 */
export async function compileStyleCardFromText(args: {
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
}): Promise<CompileStyleCardResult> {
  const { totalChars, chapterCount, windows } = sampleCrossChapterWindows(args.rawText, {
    maxWindows: args.maxWindows ?? 6,
  });
  if (windows.length === 0) {
    throw new Error("样文有效内容过短（至少需要 120 字以上）");
  }

  const dna = deriveStyleDna(args.rawText, windows);
  const roleCfg = resolveRoleConfig(args.cfg, "style");

  const extractions: WindowExtraction[] = [];
  let totalUsage: Usage = { promptTokens: 0, completionTokens: 0 };

  // 有界并发（每次最多 3 路）避免触发中转站 429
  const batchSize = 3;
  for (let i = 0; i < windows.length; i += batchSize) {
    const batch = windows.slice(i, i + batchSize);
    const results = await Promise.all(
      batch.map((w) =>
        callStructured({
          cfg: roleCfg,
          messages: buildWindowExtractionMessages(w),
          schema: WindowExtractionSchema,
          runId: args.runId,
          temperature: 0.3,
          signal: args.signal,
        }),
      ),
    );
    for (const r of results) {
      extractions.push(r.data);
      totalUsage = {
        promptTokens: totalUsage.promptTokens + r.usage.promptTokens,
        completionTokens: totalUsage.completionTokens + r.usage.completionTokens,
      };
    }
  }

  const merged = mergeWindowExtractions(extractions, windows.length);

  // 若模型未能抽出有效样段，用第一个窗口的前 260 字保底
  const exemplars: StyleExemplar[] =
    merged.exemplars.length > 0
      ? merged.exemplars
      : [
          {
            sceneType: "DESCRIPTION",
            text: windows[0].text.slice(0, 260).trim(),
            note: "系统兜底摘录，请在审核台手动脱敏或替换",
          },
        ];

  const ts = nowIso();
  const draftCard = StyleCardSchema.parse({
    schemaVersion: 1,
    kind: "style",
    serialNumber: crypto.randomUUID(),
    id: args.id,
    version: args.version,
    derivedFrom: args.derivedFrom ?? null,
    meta: {
      name: args.name,
      description: args.description ?? "",
      author: args.author ?? "local",
      tags: args.tags ?? [],
      testedModels: [roleCfg.model],
      origin: "imported",
      sourceInfo: {
        title: args.sourceTitle ?? "",
        totalChars,
        windowsSampled: windows.length,
      },
    },
    dna,
    devices: merged.generalDevices.length ? merged.generalDevices : ["短句驱动，减少抽象情绪说明"],
    banned: merged.banned,
    exemplars,
    conflictsWith: [],
    benchmarks: [],
    createdAt: ts,
    updatedAt: ts,
  });

  // 离线编译产出也必须过一次安全 Lint，防原文夹带指令污染卡片
  const lintErrors = lintCardSecurity(draftCard).filter((i) => i.severity === "error");
  if (lintErrors.length > 0) {
    throw new Error(
      `编译结果命中安全拦截，请检查样文内容：${lintErrors.map((e) => e.message).join("；")}`,
    );
  }

  return {
    draftCard,
    quarantinedQuirks: merged.quarantinedQuirks,
    quorum: merged.quorum,
    stats: {
      totalChars,
      chapterCount,
      windowsSampled: windows.length,
      usage: totalUsage,
    },
  };
}

/**
 * 试金石 A/B 对照运行器。
 *
 * 支持用户自定义试金石大纲（经 CustomBenchmarkInputSchema 严格限长：大纲 ≤600 字，试写 ≤500 字，最多 3 组），
 * 不传时默认使用 3 组内置中性白描大纲。
 */
export async function runStyleBenchmarks(args: {
  cfg: ModelConfig;
  card: StyleCard;
  customBenchmarks?: CustomBenchmarkInput[];
  runId?: string | null;
  signal?: AbortSignal;
}): Promise<{ results: StyleBenchmarkResult[]; usage: Usage }> {
  const inputs = args.customBenchmarks?.length
    ? z.array(CustomBenchmarkInputSchema).min(1).max(3).parse(args.customBenchmarks)
    : DEFAULT_STYLE_BENCHMARKS;

  const draftCfg = resolveRoleConfig(args.cfg, "draft");
  let totalUsage: Usage = { promptTokens: 0, completionTokens: 0 };
  const results: StyleBenchmarkResult[] = [];

  for (const bench of inputs) {
    const baseMessages: ChatMessage[] = [
      {
        role: "system",
        content:
          "你是小说写作引擎。严格按照给定事件大纲写一段正文，不要加标题、不要解释、不要扩写未提及的新设定。",
      },
      {
        role: "user",
        content: `请根据以下事件大纲写约 ${bench.targetChars} 字的正文：\n\n${bench.outline}`,
      },
    ];

    const stylePrompt = renderStyleCardPrompt(
      {
        effectiveDna: args.card.dna,
        effectiveDevices: args.card.devices,
        effectiveBanned: args.card.banned,
        exemplars: args.card.exemplars,
      },
      [bench.sceneType],
      1,
    );

    const styledMessages: ChatMessage[] = [
      {
        role: "system",
        content:
          "你是小说写作引擎。严格按照给定事件大纲写一段正文，同时遵守风格卡的语感与节奏要求。不要加标题、不要解释。",
      },
      {
        role: "user",
        content: [
          "## 风格卡指导",
          stylePrompt,
          "",
          `## 事件大纲（写约 ${bench.targetChars} 字，严禁改动事实或引入样段里的专名）`,
          bench.outline,
        ].join("\n"),
      },
    ];

    const [baseRes, styledRes] = await Promise.all([
      callChat(draftCfg, baseMessages, {
        runId: args.runId,
        temperature: 0.7,
        maxTokens: Math.min(1200, bench.targetChars * 3),
        signal: args.signal,
      }),
      callChat(draftCfg, styledMessages, {
        runId: args.runId,
        temperature: 0.7,
        maxTokens: Math.min(1200, bench.targetChars * 3),
        signal: args.signal,
      }),
    ]);

    totalUsage = {
      promptTokens: totalUsage.promptTokens + baseRes.usage.promptTokens + styledRes.usage.promptTokens,
      completionTokens:
        totalUsage.completionTokens + baseRes.usage.completionTokens + styledRes.usage.completionTokens,
    };

    const baselineText = baseRes.text.trim();
    const styledText = styledRes.text.trim();
    const baselineEval = evaluateStyleDeviation(baselineText, args.card.dna);
    const styledEval = evaluateStyleDeviation(styledText, args.card.dna);

    results.push({
      id: bench.id,
      title: bench.title,
      sceneType: bench.sceneType,
      outline: bench.outline,
      baselineText: baselineText.slice(0, 1200),
      styledText: styledText.slice(0, 1200),
      baselineScore: baselineEval.score,
      styledScore: styledEval.score,
      model: draftCfg.model,
      createdAt: nowIso(),
    });
  }

  return { results, usage: totalUsage };
}
