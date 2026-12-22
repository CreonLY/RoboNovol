import {
  validateSafeRegex,
  type SlopLexicalRule,
  type SlopPatternRule,
  type SlopRulePack,
} from "./schema";

/**
 * 三层确定性 De-Slop（去 AI 味）扫描器（0 Token，精确到段落号）。
 *
 *   L1 词汇黑名单      ：命中高频油腻套语即记分
 *   L2 句式频次阈值    ：单章允许偶用 maxPerChapter 次，超额段落精准标红
 *   L3 跨章 n-gram 复读：比对近 5 章正文，剔除人名/线索专名后抓出跨章高频复读短语
 */

export type SlopFinding = {
  layer: "L1" | "L2" | "L3";
  ruleId: string;
  label: string;
  matchedText: string;
  paragraphIndex: number;
  weight: number;
  note: string;
};

export type DirtyParagraph = {
  paragraphIndex: number;
  score: number;
  findings: SlopFinding[];
};

export type SlopReport = {
  score: number;
  findings: SlopFinding[];
  dirtyParagraphs: DirtyParagraph[];
  summary: string;
};

export function splitParagraphs(text: string): string[] {
  return text
    .replace(/\r\n/g, "\n")
    .split(/\n+/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
}

export function joinParagraphs(paragraphs: string[]): string {
  return paragraphs.join("\n\n");
}

/** 提取纯连续汉字片段上的 5 字滑窗短语，用于 L3 跨章复读检测 */
function extractCjkShingles(text: string, size = 5): Set<string> {
  const out = new Set<string>();
  const segments = text.match(/[\u4e00-\u9fff]{5,}/g) ?? [];
  for (const seg of segments) {
    // 步长 1 避免跨章偏移 1 个字导致滑窗错位漏检
    for (let i = 0; i <= seg.length - size; i += 1) {
      out.add(seg.slice(i, i + size));
    }
  }
  return out;
}

const COMMON_FILLER_SHINGLE_RE = /^(的时候|了一会儿|没有说话|什么也没|转过头来|点点头说|摇了摇头|站起身来|深吸一口)/;

export function detectSlop(args: {
  text: string;
  packs: SlopRulePack[];
  /** 可选：来自当前风格卡的额外禁用词 */
  extraBanned?: string[];
  /** 项目级白名单（命中也不告警） */
  whitelist?: string[];
  /** 近若干章历史正文（用于 L3 跨章复读检测） */
  recentChapterTexts?: string[];
  /** 专名保护清单（人名、线索标题，L3 自动豁免） */
  protectedTerms?: string[];
}): SlopReport {
  const paragraphs = splitParagraphs(args.text);
  if (paragraphs.length === 0) {
    return { score: 0, findings: [], dirtyParagraphs: [], summary: "正文为空" };
  }

  const whitelist = new Set((args.whitelist ?? []).map((w) => w.trim()).filter(Boolean));

  // 合并多包词表与句式规则（按 phrase / id 去重，保留较高权重）
  const lexicalMap = new Map<string, SlopLexicalRule>();
  const patternMap = new Map<string, SlopPatternRule>();

  for (const pack of args.packs) {
    for (const lex of pack.lexical) {
      const p = lex.phrase.trim();
      if (!p || whitelist.has(p)) continue;
      const prev = lexicalMap.get(p);
      if (!prev || lex.weight > prev.weight) lexicalMap.set(p, lex);
    }
    for (const pat of pack.patterns) {
      if (whitelist.has(pat.id) || whitelist.has(pat.name)) continue;
      const prev = patternMap.get(pat.id);
      if (!prev || pat.weight > prev.weight) patternMap.set(pat.id, pat);
    }
  }
  for (const raw of args.extraBanned ?? []) {
    const p = raw.trim();
    if (!p || whitelist.has(p) || lexicalMap.has(p)) continue;
    lexicalMap.set(p, { phrase: p, weight: 2, note: "风格卡禁用词" });
  }

  const findings: SlopFinding[] = [];

  // ── L1：词汇黑名单 ───────────────────────────────────────────────────
  for (let pIdx = 0; pIdx < paragraphs.length; pIdx++) {
    const para = paragraphs[pIdx];
    for (const lex of lexicalMap.values()) {
      if (para.includes(lex.phrase)) {
        findings.push({
          layer: "L1",
          ruleId: `lex:${lex.phrase}`,
          label: `套语「${lex.phrase}」`,
          matchedText: lex.phrase,
          paragraphIndex: pIdx,
          weight: lex.weight,
          note: lex.note || "高频 AI 词汇",
        });
      }
    }
  }

  // ── L2：句式频次阈值（单章计数，仅标红超额段落） ──────────────────────
  for (const rule of patternMap.values()) {
    const checked = validateSafeRegex(rule.pattern, rule.flags);
    if (!checked.ok) continue;

    const hits: Array<{ paragraphIndex: number; matchedText: string }> = [];
    for (let pIdx = 0; pIdx < paragraphs.length; pIdx++) {
      const para = paragraphs[pIdx];
      checked.regex.lastIndex = 0;
      let m: RegExpExecArray | null;
      let guard = 0;
      while ((m = checked.regex.exec(para)) !== null && guard < 20) {
        guard += 1;
        if (m[0]) hits.push({ paragraphIndex: pIdx, matchedText: m[0] });
        if (m.index === checked.regex.lastIndex) checked.regex.lastIndex += 1;
      }
    }

    if (hits.length > rule.maxPerChapter) {
      // 保留前 maxPerChapter 次作为正常使用，只把超额部分标红到具体段落
      const excess = hits.slice(rule.maxPerChapter);
      const seenInPara = new Set<number>();
      for (const h of excess) {
        if (seenInPara.has(h.paragraphIndex)) continue;
        seenInPara.add(h.paragraphIndex);
        findings.push({
          layer: "L2",
          ruleId: `pat:${rule.id}`,
          label: `${rule.name}（本章 ${hits.length} 次 > 上限 ${rule.maxPerChapter}）`,
          matchedText: h.matchedText,
          paragraphIndex: h.paragraphIndex,
          weight: rule.weight,
          note: rule.note || "高频重复句式",
        });
      }
    }
  }

  // ── L3：跨章 n-gram 复读检测 ─────────────────────────────────────────
  const recent = (args.recentChapterTexts ?? []).filter((t) => t.trim().length > 100).slice(-5);
  if (recent.length >= 2) {
    const protectedList = [
      ...(args.protectedTerms ?? []),
      ...whitelist,
    ].filter((t) => t.length >= 2);

    const priorDocFreq = new Map<string, number>();
    for (const chText of recent) {
      const set = extractCjkShingles(chText, 5);
      for (const sh of set) {
        priorDocFreq.set(sh, (priorDocFreq.get(sh) ?? 0) + 1);
      }
    }

    const echoed = new Set<string>();
    for (let pIdx = 0; pIdx < paragraphs.length && echoed.size < 4; pIdx++) {
      const para = paragraphs[pIdx];
      const curr = extractCjkShingles(para, 5);
      for (const sh of curr) {
        if (echoed.has(sh)) continue;
        const df = priorDocFreq.get(sh) ?? 0;
        if (df < 2) continue; // 至少在近 2 个以上历史章节出现过才算跨章复读
        if (COMMON_FILLER_SHINGLE_RE.test(sh)) continue;
        if (protectedList.some((term) => sh.includes(term) || term.includes(sh))) continue;
        echoed.add(sh);
        findings.push({
          layer: "L3",
          ruleId: `echo:${sh}`,
          label: `跨章复读「${sh}」`,
          matchedText: sh,
          paragraphIndex: pIdx,
          weight: 2,
          note: `近 ${recent.length} 章内已出现 ${df} 章，建议换一种具体写法`,
        });
        break; // 单段最多标 1 条 L3，防噪音刷屏
      }
    }
  }

  // 汇总脏段落
  const byPara = new Map<number, DirtyParagraph>();
  let totalScore = 0;
  for (const f of findings) {
    totalScore += f.weight;
    const entry = byPara.get(f.paragraphIndex) ?? {
      paragraphIndex: f.paragraphIndex,
      score: 0,
      findings: [],
    };
    entry.score += f.weight;
    entry.findings.push(f);
    byPara.set(f.paragraphIndex, entry);
  }

  const dirtyParagraphs = [...byPara.values()].sort(
    (a, b) => b.score - a.score || a.paragraphIndex - b.paragraphIndex,
  );

  const l1 = findings.filter((f) => f.layer === "L1").length;
  const l2 = findings.filter((f) => f.layer === "L2").length;
  const l3 = findings.filter((f) => f.layer === "L3").length;
  const summary =
    findings.length === 0
      ? "未检出明显 AI 套语或高频复读"
      : `Slop 评分 ${totalScore}（L1 词表 ${l1} / L2 句式超频 ${l2} / L3 跨章复读 ${l3}，涉及 ${dirtyParagraphs.length} 段）`;

  return { score: totalScore, findings, dirtyParagraphs, summary };
}

/** 供局部手术守卫使用：计算单段文本在 L1 + 单段 L2 上的局部 Slop 分。 */
export function scoreSingleParagraphSlop(args: {
  paragraph: string;
  packs: SlopRulePack[];
  extraBanned?: string[];
  whitelist?: string[];
}): number {
  const whitelist = new Set((args.whitelist ?? []).map((w) => w.trim()).filter(Boolean));
  let score = 0;

  const seenLex = new Set<string>();
  for (const pack of args.packs) {
    for (const lex of pack.lexical) {
      const p = lex.phrase.trim();
      if (!p || whitelist.has(p) || seenLex.has(p)) continue;
      seenLex.add(p);
      if (args.paragraph.includes(p)) score += lex.weight;
    }
    for (const pat of pack.patterns) {
      if (whitelist.has(pat.id)) continue;
      const checked = validateSafeRegex(pat.pattern, pat.flags);
      if (!checked.ok) continue;
      checked.regex.lastIndex = 0;
      const m = args.paragraph.match(checked.regex);
      if (m && m.length > 0) score += pat.weight * m.length;
    }
  }
  for (const raw of args.extraBanned ?? []) {
    const p = raw.trim();
    if (!p || whitelist.has(p) || seenLex.has(p)) continue;
    seenLex.add(p);
    if (args.paragraph.includes(p)) score += 2;
  }
  return score;
}
