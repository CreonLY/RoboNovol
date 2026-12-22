import type { StyleDna } from "./schema";

/**
 * 纯代码风格分析器（零 Token、完全确定性、毫秒级运行）。
 *
 * 承担三项职责：
 *   1. 离线制卡：从上传的成书/样文中计算客观 Style DNA，并做跨章分层抽样（供 Map-Reduce 编译）。
 *   2. 试金石跑分：对「裸跑基线 vs 挂卡试写」给出可复现的 DNA 吻合分。
 *   3. 运行时验收：接入 critic-core.ts，对生成正文做零成本风格偏离告警（只 warn 不阻断）。
 */

export type StyleMetrics = {
  totalChars: number;
  sentenceCount: number;
  avgSentenceChars: number;
  sentenceP25: number;
  sentenceP50: number;
  sentenceP75: number;
  dialogueRatio: number;
  paragraphCount: number;
  avgParagraphChars: number;
  paragraphP90Chars: number;
  maxParagraphChars: number;
  fourCharPer100Chars: number;
  exclamationPer1000Chars: number;
  ellipsisPer1000Chars: number;
  crutchCounts: Record<string, number>;
};

const COMMON_CRUTCHES = [
  "不禁",
  "竟然",
  "居然",
  "仿佛",
  "顿时",
  "骤然",
  "猛地",
  "冷哼",
  "嘴角勾起",
  "瞳孔一缩",
  "倒吸一口凉气",
  "空气仿佛凝固",
];

function round(n: number, digits = 2): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
  return sorted[idx];
}

export function analyzeTextStyle(rawText: string): StyleMetrics {
  const normalized = rawText.replace(/\r\n/g, "\n").trim();
  const nonWs = normalized.replace(/\s/g, "");
  const totalChars = nonWs.length;

  if (totalChars === 0) {
    return {
      totalChars: 0,
      sentenceCount: 0,
      avgSentenceChars: 0,
      sentenceP25: 0,
      sentenceP50: 0,
      sentenceP75: 0,
      dialogueRatio: 0,
      paragraphCount: 0,
      avgParagraphChars: 0,
      paragraphP90Chars: 0,
      maxParagraphChars: 0,
      fourCharPer100Chars: 0,
      exclamationPer1000Chars: 0,
      ellipsisPer1000Chars: 0,
      crutchCounts: {},
    };
  }

  // 段落统计
  const paragraphs = normalized
    .split(/\n+/)
    .map((p) => p.replace(/\s/g, ""))
    .filter((p) => p.length > 0);
  const paraLens = paragraphs.map((p) => p.length).sort((a, b) => a - b);
  const avgParagraphChars = paraLens.length
    ? round(paraLens.reduce((s, n) => s + n, 0) / paraLens.length, 1)
    : 0;
  const paragraphP90Chars = percentile(paraLens, 0.9);
  const maxParagraphChars = paraLens[paraLens.length - 1] ?? 0;

  // 句子统计（按中英文句末标点与换行切分）
  const sentences = normalized
    .split(/[。！？!?]+|\n+/)
    .map((s) => s.replace(/[\s「」『』“”"‘’']/g, ""))
    .filter((s) => s.length >= 2);
  const sentLens = sentences.map((s) => s.length).sort((a, b) => a - b);
  const avgSentenceChars = sentLens.length
    ? round(sentLens.reduce((s, n) => s + n, 0) / sentLens.length, 1)
    : totalChars;

  // 对话占比（兼容中文双引号、直角引号、英文双引号）
  const dialogueMatches = normalized.match(/「[^」\n]*」|『[^』\n]*』|“[^”\n]*”|"[^"\n]*"/g) ?? [];
  const dialogueChars = dialogueMatches.reduce(
    (sum, m) => sum + m.replace(/[\s「」『』“”"]/g, "").length,
    0,
  );
  const dialogueRatio = round(Math.min(1, dialogueChars / totalChars), 3);

  // 四字格密度（标点/空白夹出的 4 字中文短语，衡量文风华丽度 vs 白描度）
  const fourCharMatches = normalized.match(/(?:^|[\s，,。！？!?；;：:、——「」『』“”])[\u4e00-\u9fff]{4}(?=$|[\s，,。！？!?；;：:、——「」『』“”])/g) ?? [];
  const fourCharPer100Chars = round((fourCharMatches.length / totalChars) * 100, 2);

  // 情绪标点密度
  const exclamations = (normalized.match(/[！!]/g) ?? []).length;
  const ellipses = (normalized.match(/……|\.{3,}|…/g) ?? []).length;
  const exclamationPer1000Chars = round((exclamations / totalChars) * 1000, 2);
  const ellipsisPer1000Chars = round((ellipses / totalChars) * 1000, 2);

  // 高频套语/口癖计数
  const crutchCounts: Record<string, number> = {};
  for (const word of COMMON_CRUTCHES) {
    const count = normalized.split(word).length - 1;
    if (count > 0) crutchCounts[word] = count;
  }

  return {
    totalChars,
    sentenceCount: sentLens.length,
    avgSentenceChars,
    sentenceP25: percentile(sentLens, 0.25),
    sentenceP50: percentile(sentLens, 0.5),
    sentenceP75: percentile(sentLens, 0.75),
    dialogueRatio,
    paragraphCount: paraLens.length,
    avgParagraphChars,
    paragraphP90Chars,
    maxParagraphChars,
    fourCharPer100Chars,
    exclamationPer1000Chars,
    ellipsisPer1000Chars,
    crutchCounts,
  };
}

export type SampledWindow = {
  index: number;
  label: string;
  text: string;
  metrics: StyleMetrics;
};

const CHAPTER_HEADING_RE =
  /^[ \t　]*(?:第[零一二三四五六七八九十百千万两\d]+[章节回卷][^\n]*|Chapter\s+\d+[^\n]*)$/gim;

/** 按章节标题切分成书；无明显章标题时按等长块切分。 */
export function splitIntoChapters(rawText: string): Array<{ label: string; text: string }> {
  const normalized = rawText.replace(/\r\n/g, "\n").trim();
  if (!normalized) return [];

  const matches = [...normalized.matchAll(CHAPTER_HEADING_RE)];
  if (matches.length >= 2) {
    const sections: Array<{ label: string; text: string }> = [];
    for (let i = 0; i < matches.length; i++) {
      const start = matches[i].index ?? 0;
      const end = i + 1 < matches.length ? (matches[i + 1].index ?? normalized.length) : normalized.length;
      const heading = matches[i][0].trim();
      const body = normalized.slice(start + matches[i][0].length, end).trim();
      if (body.length >= 120) {
        sections.push({ label: heading.slice(0, 32), text: body });
      }
    }
    if (sections.length >= 2) return sections;
  }

  // 无章节标记：按约 2500 字切块
  const chunkSize = 2500;
  const blocks: Array<{ label: string; text: string }> = [];
  let cursor = 0;
  let seq = 1;
  while (cursor < normalized.length) {
    let end = Math.min(normalized.length, cursor + chunkSize);
    if (end < normalized.length) {
      const nl = normalized.lastIndexOf("\n", end);
      if (nl > cursor + chunkSize * 0.6) end = nl;
    }
    const piece = normalized.slice(cursor, end).trim();
    if (piece.length >= 120) {
      blocks.push({ label: `片段 ${seq}`, text: piece });
      seq += 1;
    }
    cursor = end;
  }
  return blocks;
}

function sliceMeatyWindow(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  // 跳过开头 10% 常见寒暄/过渡，取中段最具代表性的窗口，对齐到换行边界
  const startRaw = Math.floor((text.length - maxChars) * 0.3);
  const startNl = text.indexOf("\n", startRaw);
  const start = startNl >= 0 && startNl < startRaw + 200 ? startNl + 1 : startRaw;
  const endRaw = Math.min(text.length, start + maxChars);
  const endNl = text.lastIndexOf("\n", endRaw);
  const end = endNl > start + maxChars * 0.7 ? endNl : endRaw;
  return text.slice(start, end).trim();
}

/**
 * 跨章分层抽样：从前、中、后均匀抽取互不相邻的窗口，供 Map-Reduce 共识编译使用。
 * 无论上传 3000 字还是 100 万字成书，送入 LLM 的总字数都严格受控。
 */
export function sampleCrossChapterWindows(
  rawText: string,
  opts: { maxWindows?: number; windowChars?: number } = {},
): {
  totalChars: number;
  chapterCount: number;
  windows: SampledWindow[];
} {
  const maxWindows = Math.min(10, Math.max(1, opts.maxWindows ?? 6));
  const windowChars = Math.min(2600, Math.max(600, opts.windowChars ?? 1600));
  const totalChars = rawText.replace(/\s/g, "").length;

  const chapters = splitIntoChapters(rawText);
  if (chapters.length === 0) {
    return { totalChars, chapterCount: 0, windows: [] };
  }

  // 章节足够多时，跳过过短的楔子/感言
  const eligible =
    chapters.length >= 5
      ? chapters.filter((c) => c.text.replace(/\s/g, "").length >= 500)
      : chapters;
  const pool = eligible.length >= 2 ? eligible : chapters;

  const pickedIndices: number[] = [];
  if (pool.length <= maxWindows) {
    for (let i = 0; i < pool.length; i++) pickedIndices.push(i);
  } else {
    // 均匀跨度取样，避开纯首尾序章
    const startIdx = pool.length >= 8 ? 1 : 0;
    const endIdx = pool.length >= 8 ? pool.length - 2 : pool.length - 1;
    const span = endIdx - startIdx;
    for (let k = 0; k < maxWindows; k++) {
      const idx = startIdx + Math.round((k * span) / (maxWindows - 1));
      if (!pickedIndices.includes(idx)) pickedIndices.push(idx);
    }
  }

  const windows: SampledWindow[] = pickedIndices.map((idx, seq) => {
    const ch = pool[idx];
    const snippet = sliceMeatyWindow(ch.text, windowChars);
    return {
      index: seq,
      label: ch.label,
      text: snippet,
      metrics: analyzeTextStyle(snippet),
    };
  });

  return { totalChars, chapterCount: chapters.length, windows };
}

/**
 * 从全文（优先结合跨章窗口分布）推导出风格 DNA 区间。
 */
export function deriveStyleDna(rawText: string, windows: SampledWindow[] = []): StyleDna {
  const overall = analyzeTextStyle(rawText);

  if (windows.length >= 3) {
    const sentAvgs = windows.map((w) => w.metrics.avgSentenceChars).sort((a, b) => a - b);
    const dlgRatios = windows.map((w) => w.metrics.dialogueRatio).sort((a, b) => a - b);
    const paraP90s = windows.map((w) => w.metrics.paragraphP90Chars).sort((a, b) => a - b);
    const fourChars = windows.map((w) => w.metrics.fourCharPer100Chars).sort((a, b) => a - b);
    const excls = windows.map((w) => w.metrics.exclamationPer1000Chars).sort((a, b) => a - b);

    const sMin = Math.max(4, round(percentile(sentAvgs, 0.2), 1));
    const sMax = Math.max(sMin + 3, round(percentile(sentAvgs, 0.8), 1));

    const dMin = round(Math.max(0, percentile(dlgRatios, 0.2)), 2);
    const dMax = round(Math.min(1, Math.max(dMin + 0.08, percentile(dlgRatios, 0.8))), 2);

    const pMax = Math.min(800, Math.max(40, Math.round(percentile(paraP90s, 0.85) * 1.1)));
    const fMin = round(Math.max(0, percentile(fourChars, 0.2)), 2);
    const fMax = round(Math.max(fMin + 0.5, percentile(fourChars, 0.8)), 2);
    const exMax = round(Math.min(100, Math.max(2, percentile(excls, 0.85) * 1.25)), 1);

    return {
      avgSentenceChars: [sMin, sMax],
      dialogueRatio: [dMin, dMax],
      paragraphMaxChars: pMax,
      fourCharPer100Chars: [fMin, fMax],
      exclamationPer1000Max: exMax,
    };
  }

  // 单篇短样文兜底：围绕全文实测值张开合理区间
  const sMin = Math.max(4, round(overall.avgSentenceChars * 0.75, 1));
  const sMax = Math.max(sMin + 4, round(overall.avgSentenceChars * 1.25, 1));
  const dMin = round(Math.max(0, overall.dialogueRatio - 0.1), 2);
  const dMax = round(Math.min(1, overall.dialogueRatio + 0.1), 2);
  const pMax = Math.min(800, Math.max(50, Math.round(overall.paragraphP90Chars * 1.15)));
  const fMin = round(Math.max(0, overall.fourCharPer100Chars * 0.6), 2);
  const fMax = round(Math.max(fMin + 0.8, overall.fourCharPer100Chars * 1.5), 2);
  const exMax = round(Math.min(100, Math.max(3, overall.exclamationPer1000Chars * 1.3 + 1)), 1);

  return {
    avgSentenceChars: [sMin, sMax],
    dialogueRatio: [dMin, dMax],
    paragraphMaxChars: pMax,
    fourCharPer100Chars: [fMin, fMax],
    exclamationPer1000Max: exMax,
  };
}

export type StyleDeviationItem = {
  metric: string;
  label: string;
  actual: number;
  expected: string;
  status: "pass" | "warn";
  message: string;
};

export type StyleEvaluation = {
  metrics: StyleMetrics;
  /** 0~100 的风格 DNA 吻合分（纯代码确定性计算，用于试金石对比与告警参考） */
  score: number;
  deviations: StyleDeviationItem[];
};

/**
 * 纯代码风格偏离判定（对应 design.md D4：卡带区间 + 项目容差，只告警、不阻断）。
 */
export function evaluateStyleDeviation(
  text: string,
  dna: StyleDna,
  tolerance = 0.15,
): StyleEvaluation {
  const metrics = analyzeTextStyle(text);
  const t = Math.max(0, Math.min(0.5, tolerance));
  const deviations: StyleDeviationItem[] = [];
  let penalty = 0;

  // 1) 平均句长
  {
    const [min, max] = dna.avgSentenceChars;
    const lo = round(min * (1 - t), 1);
    const hi = round(max * (1 + t), 1);
    const ok = metrics.avgSentenceChars >= lo && metrics.avgSentenceChars <= hi;
    if (!ok) {
      const dist =
        metrics.avgSentenceChars < lo
          ? (lo - metrics.avgSentenceChars) / Math.max(1, lo)
          : (metrics.avgSentenceChars - hi) / Math.max(1, hi);
      penalty += Math.min(35, Math.round(dist * 70) + 10);
    }
    deviations.push({
      metric: "avgSentenceChars",
      label: "句均字数",
      actual: metrics.avgSentenceChars,
      expected: `${lo}~${hi} 字`,
      status: ok ? "pass" : "warn",
      message: ok
        ? `句均 ${metrics.avgSentenceChars} 字（符合 ${lo}~${hi}）`
        : `句均 ${metrics.avgSentenceChars} 字，偏离目标区间 ${lo}~${hi}`,
    });
  }

  // 2) 对话占比（保留 0.03 绝对保底避免 0 下界过度敏感）
  {
    const [min, max] = dna.dialogueRatio;
    const lo = round(Math.max(0, min * (1 - t) - 0.02), 2);
    const hi = round(Math.min(1, max * (1 + t) + 0.02), 2);
    const ok = metrics.dialogueRatio >= lo && metrics.dialogueRatio <= hi;
    if (!ok) {
      const dist =
        metrics.dialogueRatio < lo ? lo - metrics.dialogueRatio : metrics.dialogueRatio - hi;
      penalty += Math.min(30, Math.round(dist * 100) + 8);
    }
    deviations.push({
      metric: "dialogueRatio",
      label: "对话占比",
      actual: metrics.dialogueRatio,
      expected: `${Math.round(lo * 100)}%~${Math.round(hi * 100)}%`,
      status: ok ? "pass" : "warn",
      message: ok
        ? `对话占比 ${Math.round(metrics.dialogueRatio * 100)}%（符合）`
        : `对话占比 ${Math.round(metrics.dialogueRatio * 100)}%，偏离目标 ${Math.round(lo * 100)}%~${Math.round(hi * 100)}%`,
    });
  }

  // 3) 段落长度（看 P90，避免偶发单段稍长就误报）
  {
    const hi = Math.round(dna.paragraphMaxChars * (1 + t));
    const ok = metrics.paragraphP90Chars <= hi;
    if (!ok) {
      const dist = (metrics.paragraphP90Chars - hi) / Math.max(1, hi);
      penalty += Math.min(25, Math.round(dist * 60) + 8);
    }
    deviations.push({
      metric: "paragraphMaxChars",
      label: "段落长度(P90)",
      actual: metrics.paragraphP90Chars,
      expected: `≤${hi} 字`,
      status: ok ? "pass" : "warn",
      message: ok
        ? `P90 段长 ${metrics.paragraphP90Chars} 字（≤${hi}）`
        : `P90 段长 ${metrics.paragraphP90Chars} 字，超过上限 ${hi} 字`,
    });
  }

  // 4) 可选：感叹号密度
  if (dna.exclamationPer1000Max !== undefined) {
    const hi = round(dna.exclamationPer1000Max * (1 + t), 1);
    const ok = metrics.exclamationPer1000Chars <= hi;
    if (!ok) penalty += 10;
    deviations.push({
      metric: "exclamationPer1000Max",
      label: "感叹号密度",
      actual: metrics.exclamationPer1000Chars,
      expected: `≤${hi}/千字`,
      status: ok ? "pass" : "warn",
      message: ok
        ? `感叹号 ${metrics.exclamationPer1000Chars}/千字（克制）`
        : `感叹号 ${metrics.exclamationPer1000Chars}/千字，超过上限 ${hi}/千字`,
    });
  }

  const score = Math.max(0, Math.min(100, 100 - penalty));
  return { metrics, score, deviations };
}
